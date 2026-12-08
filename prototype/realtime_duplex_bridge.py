"""Full-duplex Token Plan Realtime WebSocket bridge (/ws/realtime-duplex <-> qwen-audio-3.0-realtime-plus).

Bridges browser PCM16 audio & control messages to Aliyun Token Plan / DashScope
Realtime WebSocket with:
  - Automatic decrypted credential lookup via ``model_catalog.profiles().get("aliyun")``
    (zero hardcoded keys, zero plaintext key logging or exposure);
  - Session-level monotonic ``output_epoch`` guard (incremented immediately on upstream
    ``input_audio_buffer.speech_started`` or client ``interrupt``);
  - Role-enforced read-only tool callback execution on ``response.function_call_arguments.done``
    (strict whitelist + C-operator exclusion of host/write tools + ``redact_secrets``)
    continuing the live stream via ``conversation.item.create`` + ``response.create``;
  - Injectable ``upstream_ws_factory`` & ``tool_executor`` for deterministic offline verification.
"""

from __future__ import annotations

import asyncio
import base64
from collections import deque
from contextlib import nullcontext, suppress
from dataclasses import dataclass, field
from datetime import date, datetime, time as dt_time, timedelta
import inspect
import json
from typing import Any, Callable
from urllib.parse import urlsplit

import aiohttp
from aiohttp import web
import numpy as np

from brain.math_date_tools import _safe_int, world_clock_reply
from brain.registry import HOST_ONLY_TOOL_NAMES, TOOL_BY_NAME
from brain.weather_flow import get_weather as lookup_weather_forecast
from brain.web_tools import run_news_headlines, run_web_search
from cognitive_utils import normalize_owner_code, redact_secrets
from device_status import DEFAULT_DEVICE_CACHE, GIB
from local_calendar import calendar_list_reply, list_events as list_calendar_events
from local_overview import local_clock_reply
import model_catalog
from personality import personality_prompt


DEFAULT_REALTIME_MODEL = "qwen-audio-3.0-realtime-plus"
DEFAULT_REALTIME_VOICE = "longanqian"
DEFAULT_REALTIME_INSTRUCTIONS = (
    "你是 MOSS（550W），正在与操作员进行自然、简洁、低延迟的中文全双工实时语音对话。"
    "回复请口语化、简短直接，必要时调用安全只读工具查证事实，切勿编造或泄露任何密钥与敏感信息。"
)

# Strict read-only safe tool whitelist permitted over Realtime LIVE channel
REALTIME_SAFE_TOOLS: frozenset[str] = frozenset(
    {
        "get_time",
        "get_weather",
        "web_search",
        "get_news_headlines",
        "get_device_status",
        "query_calendar",
        "list_timers",
    }
)
# Subset of REALTIME_SAFE_TOOLS restricted to CS host administrators only
REALTIME_HOST_ONLY_TOOLS: frozenset[str] = frozenset({"query_calendar", "list_timers"}) | HOST_ONLY_TOOL_NAMES

MAX_BINARY_CHUNK_BYTES = 640_000
MAX_TOOL_OUTPUT_CHARS = 2000
_MAX_PENDING_TOOL_CALLS = 8
_SESSION_SETUP_TIMEOUT_S = 8
_WS_TERMINAL_TYPES = (aiohttp.WSMsgType.CLOSE, aiohttp.WSMsgType.CLOSING, aiohttp.WSMsgType.CLOSED, aiohttp.WSMsgType.ERROR)
_PCM_BYTES_PER_MS = 32  # 16 kHz mono PCM16
_VAD_FRAME_BYTES = 10 * _PCM_BYTES_PER_MS
_VOICEPRINT_WINDOW_BYTES = 550 * _PCM_BYTES_PER_MS
_VAD_SILENCE_MS = 500
_VOICE_RMS_SQUARED = (0.004 * 32768) ** 2


class _LiveVoiceprintUplink:
    def __init__(self, voiceprint: Any) -> None:
        self.voiceprint = voiceprint
        self.tail = b""
        self.candidate = bytearray()
        self.voiced_bytes = 0
        self.silent_bytes = 0
        self.allowed: bool | None = None

    def reset_burst(self) -> None:
        self.candidate.clear()
        self.voiced_bytes = 0
        self.silent_bytes = 0
        self.allowed = None

    async def filter(self, pcm: bytes) -> tuple[bytearray, list[str]]:
        pcm = self.tail + pcm
        frame_end = len(pcm) - len(pcm) % _VAD_FRAME_BYTES
        self.tail = pcm[frame_end:]
        approved = bytearray()
        rejected = []
        for offset in range(0, frame_end, _VAD_FRAME_BYTES):
            frame = pcm[offset:offset + _VAD_FRAME_BYTES]
            samples = np.frombuffer(frame, dtype="<i2").astype(np.float32)
            voiced = float(np.mean(samples ** 2)) >= _VOICE_RMS_SQUARED
            if voiced:
                self.silent_bytes = 0
            elif self.candidate or self.allowed is not None:
                self.silent_bytes += len(frame)
            burst_ended = self.silent_bytes >= _VAD_SILENCE_MS * _PCM_BYTES_PER_MS
            if self.allowed is None and (voiced or self.candidate):
                self.candidate.extend(frame)
                if voiced:
                    self.voiced_bytes += len(frame)
                if self.voiced_bytes >= _VOICEPRINT_WINDOW_BYTES or burst_ended:
                    check = await asyncio.to_thread(
                        self.voiceprint.verify_audio, bytes(self.candidate), is_pcm16=True,
                    )
                    self.allowed = bool(check["allowed"])
                    if self.allowed:
                        approved.extend(self.candidate)
                    else:
                        rejected.append(check["reason"])
                    self.candidate.clear()
            elif self.allowed:
                approved.extend(frame)
            if burst_ended:
                self.reset_burst()
        return approved, rejected


def allowed_realtime_tools(role: str) -> frozenset[str]:
    """Return the exact tool names allowed for the given operator role ('CS' vs 'C')."""
    if str(role or "C").strip().upper() == "CS":
        return REALTIME_SAFE_TOOLS
    return REALTIME_SAFE_TOOLS - REALTIME_HOST_ONLY_TOOLS


def build_realtime_tool_schemas(role: str) -> list[dict[str, Any]]:
    """Build OpenAI/DashScope Realtime function tool schemas filtered by RBAC role."""
    allowed_names = sorted(allowed_realtime_tools(role))
    tools: list[dict[str, Any]] = []
    for name in allowed_names:
        spec = TOOL_BY_NAME.get(name)
        if spec is None:
            continue
        tools.append(
            {
                "type": "function",
                "name": spec.name,
                "description": spec.schema.get("description", ""),
                "parameters": spec.schema.get("input_schema", {"type": "object", "properties": {}}),
            }
        )
    return tools


def _resolve_realtime_credentials(
    profiles_fn: Callable[[], dict] | None = None,
    *,
    model: str = DEFAULT_REALTIME_MODEL,
) -> tuple[str, str, str, str]:
    """Resolve (ws_url, api_key, host, reason) from model_catalog aliyun profile without leaking secrets."""
    try:
        fn = profiles_fn or model_catalog.profiles
        prof = (fn() or {}).get("aliyun")
    except Exception:
        return "", "", "", "无法读取阿里云百炼模型配置"
    if prof is None:
        return "", "", "", "未配置阿里云百炼模型提供方"
    url = str(getattr(prof, "url", "") or "").strip()
    if not url or not model_catalog.allowed("aliyun", url):
        return "", "", "", "阿里云百炼服务地址未通过官方 HTTPS 域名校验"
    host = (urlsplit(url).hostname or "").strip().lower()
    if not host:
        return "", "", "", "阿里云百炼服务主机名无效"
    secret_obj = getattr(prof, "secret", None)
    api_key = secret_obj.get_secret_value() if hasattr(secret_obj, "get_secret_value") else str(secret_obj or "")
    api_key = api_key.strip()
    if not api_key:
        reason = str(getattr(prof, "reason", "") or "缺少阿里云百炼 API Key")
        return "", "", host, reason
    safe_model = str(model or DEFAULT_REALTIME_MODEL).strip() or DEFAULT_REALTIME_MODEL
    ws_url = f"wss://{host}/api-ws/v1/realtime?model={safe_model}"
    return ws_url, api_key, host, ""


def public_realtime_status(
    profiles_fn: Callable[[], dict] | None = None,
    *,
    model: str = DEFAULT_REALTIME_MODEL,
) -> dict[str, Any]:
    """Return non-secret Realtime LIVE availability metadata for /api/voice/backends."""
    ws_url, api_key, host, _ = _resolve_realtime_credentials(profiles_fn, model=model)
    return {
        "available": bool(ws_url and api_key and host),
        "model": str(model or DEFAULT_REALTIME_MODEL),
        "host": host if (ws_url and api_key) else "",
    }


async def _default_execute_safe_tool(
    name: str,
    args: dict[str, Any],
    *,
    moss: Any = None,
    owner_code: str = "MOSS",
    is_host_owner: bool = False,
) -> str:
    """Execute one already-authorized safe read-only tool and return plain text."""
    _ = owner_code
    if name == "get_time":
        loc = str(args.get("location") or "").strip()
        return world_clock_reply(loc) if loc else local_clock_reply()

    if name == "get_weather":
        city = str(args.get("city") or "").strip()
        period = str(args.get("period") or "current").strip() or "current"
        if not city:
            return "请告知需要查询天气的城市名称。"
        reply, _ctx = await lookup_weather_forecast(city, period)
        return str(reply or "暂时无法查询该城市天气。")

    if name == "web_search":
        query = str(args.get("query") or "").strip()
        if not query:
            return "请提供需要检索的关键词。"
        return str(await run_web_search(query))

    if name == "get_news_headlines":
        category = str(args.get("category") or "china").strip() or "china"
        count = max(1, min(10, _safe_int(args.get("count"), 5)))
        return str(await run_news_headlines(category=category, count=count))

    if name == "get_device_status":
        sample = await DEFAULT_DEVICE_CACHE.read()
        parts: list[str] = []
        cpu_pct = sample.get("cpu_percent")
        if cpu_pct is not None:
            parts.append(f"CPU 负载 {cpu_pct:.0f}%")
        gpu = sample.get("gpu") or {}
        if gpu.get("percent") is not None:
            parts.append(f"GPU {gpu.get('name') or ''} 负载 {gpu['percent']:.0f}%")
        mem = sample.get("memory") or {}
        if mem.get("available") is not None and mem.get("total"):
            parts.append(f"可用内存 {mem['available'] / GIB:.1f} / {mem['total'] / GIB:.1f} GiB")
        bat = sample.get("battery") or {}
        if bat.get("present") is not False and bat.get("percent") is not None:
            parts.append(f"电量 {bat['percent']:.0f}%")
        return "；".join(parts) + "。" if parts else "暂时无法读取硬件状态。"

    if name == "query_calendar":
        if not is_host_owner:
            return "当前为非管理员授权身份，不能读取主机个人日程。"
        if moss is None or not hasattr(moss, "db"):
            return "当前会话未挂载本机日历服务。"
        day_key = str(args.get("day") or "today").strip()
        today_d = date.today()
        if day_key == "this_week":
            start_d = today_d - timedelta(days=today_d.weekday())
            end_d = start_d + timedelta(days=7)
            detail = f"本周（{start_d.isoformat()} 至 {(end_d - timedelta(days=1)).isoformat()}）"
        elif day_key == "next_week":
            start_d = today_d - timedelta(days=today_d.weekday()) + timedelta(days=7)
            end_d = start_d + timedelta(days=7)
            detail = f"下周（{start_d.isoformat()} 至 {(end_d - timedelta(days=1)).isoformat()}）"
        elif day_key == "next_7_days":
            start_d = today_d
            end_d = today_d + timedelta(days=7)
            detail = f"未来 7 天（{start_d.isoformat()} 至 {(end_d - timedelta(days=1)).isoformat()}）"
        else:
            offset = {"today": 0, "tomorrow": 1, "day_after_tomorrow": 2}.get(day_key, 0)
            label = {"today": "今天", "tomorrow": "明天", "day_after_tomorrow": "后天"}.get(day_key, "今天")
            start_d = today_d + timedelta(days=offset)
            end_d = start_d + timedelta(days=1)
            detail = f"{label}（{start_d.isoformat()}）"
        start_ts = int(datetime.combine(start_d, dt_time.min).astimezone().timestamp())
        end_ts = int(datetime.combine(end_d, dt_time.min).astimezone().timestamp())
        intent_cal = {"start": start_ts, "end": end_ts, "detail": detail}
        with getattr(moss, "_db_lock", nullcontext()):
            events = list_calendar_events(moss.db, intent_cal)
        return calendar_list_reply(intent_cal, events)

    if name == "list_timers":
        if not is_host_owner:
            return "当前为非管理员授权身份，不能读取主机个人待办提醒。"
        if moss is None or not hasattr(moss, "timers"):
            return "当前会话未挂载本机提醒服务。"
        with getattr(moss, "_db_lock", nullcontext()):
            return str(moss.timers.execute({"action": "list"}))

    return "工具未在实时语音安全白名单中，已拒绝执行。"


def _decode_upstream_event(msg: Any) -> dict[str, Any] | None:
    """Normalize an aiohttp WSMessage, JSON string, or dict from upstream into a dict."""
    if isinstance(msg, dict):
        return msg
    if isinstance(msg, str):
        try:
            parsed = json.loads(msg)
            return parsed if isinstance(parsed, dict) else None
        except ValueError:
            return None
    msg_type = getattr(msg, "type", None)
    if msg_type == aiohttp.WSMsgType.TEXT:
        try:
            parsed = json.loads(msg.data)
            return parsed if isinstance(parsed, dict) else None
        except (TypeError, ValueError):
            return None
    return None


def _upstream_error_message(event: dict[str, Any]) -> str:
    error = event.get("error")
    message = error.get("message") if isinstance(error, dict) else error
    return redact_secrets(str(message or "云端实时通道异常"))[:300]


@dataclass
class _LiveResponse:
    response_id: str
    epoch: int
    tool_calls: deque[dict[str, Any]] = field(default_factory=deque)
    pending_tools: int = 0
    has_tool_output: bool = False
    provider_done: bool = False


class RealtimeDuplexBridge:
    """Full-duplex gateway bridging /ws/realtime-duplex to qwen-audio-3.0-realtime-plus."""

    def __init__(
        self,
        *,
        moss: Any = None,
        voiceprint: Any = None,
        owner_code: str = "MOSS",
        role: str = "C",
        upstream_ws_factory: Callable[..., Any] | None = None,
        tool_executor: Callable[..., Any] | None = None,
        profiles_fn: Callable[[], dict] | None = None,
        session_is_current: Callable[[], bool] | None = None,
        model: str = DEFAULT_REALTIME_MODEL,
        voice_name: str = DEFAULT_REALTIME_VOICE,
        instructions: str = DEFAULT_REALTIME_INSTRUCTIONS,
    ) -> None:
        self.moss = moss
        self.voiceprint = voiceprint
        self.owner_code = normalize_owner_code(owner_code)
        self.role = str(role or "C").strip().upper()
        self.is_host_owner = self.role == "CS"
        self._upstream_ws_factory = upstream_ws_factory
        self._tool_executor = tool_executor
        self._profiles_fn = profiles_fn
        self._session_is_current = session_is_current
        self.model = str(model or DEFAULT_REALTIME_MODEL).strip() or DEFAULT_REALTIME_MODEL
        self.voice_name = str(voice_name or DEFAULT_REALTIME_VOICE).strip() or DEFAULT_REALTIME_VOICE
        self.instructions = str(instructions or DEFAULT_REALTIME_INSTRUCTIONS)
        self.output_epoch: int = 1
        self._response: _LiveResponse | None = None
        self._seen_responses: set[str] = set()
        self._seen_response_order: deque[str] = deque()
        self._epoch_lock = asyncio.Lock()
        self._tool_work_ready = asyncio.Event()

    async def _send_browser(self, browser_ws: web.WebSocketResponse, payload: dict[str, Any]) -> None:
        if browser_ws.closed or await self._close_revoked(browser_ws):
            return
        await browser_ws.send_json(payload)

    async def _close_revoked(self, browser_ws: web.WebSocketResponse) -> bool:
        if self._session_is_current is None or self._session_is_current():
            return False
        if not browser_ws.closed:
            await browser_ws.close(code=1008, message=b"session_revoked")
        return True

    async def _watch_session(self, browser_ws: web.WebSocketResponse) -> None:
        while not browser_ws.closed:
            await asyncio.sleep(1)
            if await self._close_revoked(browser_ws):
                return

    async def _send_upstream(self, upstream_ws: Any, payload: dict[str, Any]) -> None:
        if getattr(upstream_ws, "closed", False):
            return
        await upstream_ws.send_json(payload)

    async def bump_epoch(self, browser_ws: web.WebSocketResponse, *, reason: str) -> int:
        """Monotonically increment session output_epoch and notify browser immediately."""
        async with self._epoch_lock:
            self.output_epoch += 1
            self._response = None
            epoch = self.output_epoch
        await self._send_browser(browser_ws, {"type": "epoch", "epoch": epoch, "reason": reason})
        return epoch

    def _build_instructions(self) -> str:
        parts = [self.instructions]
        if self.moss is not None:
            preset_id = getattr(self.moss, "personality_id", "")
            if preset_id:
                try:
                    parts.append(personality_prompt(preset_id))
                except Exception:
                    pass
            soul = getattr(self.moss, "soul", None)
            if self.is_host_owner and soul is not None and hasattr(soul, "list_profile"):
                try:
                    traits = soul.list_profile(limit=5, owner_code=self.owner_code) or []
                    brief = "；".join(
                        f"{t.get('key')}={redact_secrets(str(t.get('value') or ''))[:40]}"
                        for t in traits if t.get("key") and t.get("value")
                    )[:240]
                    if brief:
                        parts.append(f"操作员核心画像（参考，勿机械复读）：{brief}。")
                except Exception:
                    pass
        return "\n".join(p for p in parts if p)

    def _session_update_payload(self) -> dict[str, Any]:
        return {
            "type": "session.update",
            "session": {
                "modalities": ["text", "audio"],
                "instructions": self._build_instructions(),
                "voice": self.voice_name,
                "input_audio_format": "pcm",
                "output_audio_format": "pcm",
                "input_audio_transcription": {"model": "gummy-realtime-v1"},
                "turn_detection": {
                    "type": "server_vad",
                    "threshold": 0.5,
                    "prefix_padding_ms": 300,
                    "silence_duration_ms": _VAD_SILENCE_MS,
                },
                "tools": build_realtime_tool_schemas(self.role),
                "tool_choice": "auto",
            },
        }

    async def _configure_upstream(self, upstream_ws: Any, browser_ws: web.WebSocketResponse) -> bool:
        async def wait_for_ack() -> None:
            try:
                async with asyncio.timeout(_SESSION_SETUP_TIMEOUT_S):
                    await self._send_upstream(upstream_ws, self._session_update_payload())
                    async for raw_msg in upstream_ws:
                        if getattr(raw_msg, "type", None) in _WS_TERMINAL_TYPES:
                            break
                        event = _decode_upstream_event(raw_msg) or {}
                        if event.get("type") == "session.updated":
                            return
                        if event.get("type") == "error":
                            raise RuntimeError(_upstream_error_message(event))
            except TimeoutError as exc:
                raise TimeoutError("等待云端确认实时语音会话超时") from exc
            raise ConnectionError("云端实时通道在确认会话前已关闭")

        async def wait_for_browser_close() -> None:
            # The microphone protocol starts after ready. Consume only to notice an early disconnect.
            async for _ in browser_ws:
                if await self._close_revoked(browser_ws):
                    return

        setup = asyncio.create_task(wait_for_ack())
        browser_close = asyncio.create_task(wait_for_browser_close())
        tasks = (setup, browser_close)
        try:
            done, _pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            if browser_close in done:
                browser_close.result()
                return False
            setup.result()
            return True
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)

    async def _handle_function_call(
        self,
        upstream_ws: Any,
        browser_ws: web.WebSocketResponse,
        response: _LiveResponse,
        event: dict[str, Any],
    ) -> bool:
        call_id = str(event.get("call_id") or "").strip()
        name = str(event.get("name") or "").strip()
        raw_args = event.get("arguments")

        def response_active() -> bool:
            return not browser_ws.closed and self._response is response

        if not call_id or not name or not response_active() or await self._close_revoked(browser_ws):
            return False

        async def report(status: str, **fields) -> None:
            if response_active():
                await self._send_browser(browser_ws, {
                    "type": "tool", "epoch": response.epoch, "response_id": response.response_id,
                    "name": name, "call_id": call_id, "status": status, **fields,
                })

        if name not in REALTIME_SAFE_TOOLS:
            output_text = "工具未在实时语音安全白名单中，已拒绝执行。"
            await report("blocked", reason="not_whitelisted")
        elif not self.is_host_owner and name in REALTIME_HOST_ONLY_TOOLS:
            output_text = "当前为 C 级普通权限，禁止调用主机个人数据或系统工具。"
            await report("blocked", reason="rbac_denied")
        else:
            parsed_args: dict[str, Any] = {}
            if isinstance(raw_args, dict):
                parsed_args = raw_args
            elif isinstance(raw_args, str) and raw_args.strip():
                try:
                    loaded = json.loads(raw_args)
                    if isinstance(loaded, dict):
                        parsed_args = loaded
                except ValueError:
                    parsed_args = {}

            await report("running")
            if not response_active() or await self._close_revoked(browser_ws):
                return False
            try:
                if self._tool_executor is not None:
                    res = self._tool_executor(name, parsed_args, role=self.role, owner_code=self.owner_code)
                    if inspect.isawaitable(res):
                        res = await res
                    raw_out = str(res or "")
                else:
                    raw_out = await _default_execute_safe_tool(
                        name,
                        parsed_args,
                        moss=self.moss,
                        owner_code=self.owner_code,
                        is_host_owner=self.is_host_owner,
                    )
                output_text = redact_secrets(raw_out)[:MAX_TOOL_OUTPUT_CHARS]
                await report("done", summary=output_text[:240])
            except (ValueError, RuntimeError, OSError, TimeoutError, aiohttp.ClientError) as exc:
                safe_err = redact_secrets(str(exc) or type(exc).__name__)[:240]
                output_text = f"工具调用失败：{safe_err}"
                await report("error", error=safe_err)

        if not response_active() or await self._close_revoked(browser_ws):
            return False
        await self._send_upstream(
            upstream_ws,
            {
                "type": "conversation.item.create",
                "item": {
                    "type": "function_call_output",
                    "call_id": call_id,
                    "output": redact_secrets(output_text)[:MAX_TOOL_OUTPUT_CHARS],
                },
            },
        )
        return True

    async def _process_tool_calls(self, upstream_ws: Any, browser_ws: web.WebSocketResponse) -> None:
        while not browser_ws.closed:
            await self._tool_work_ready.wait()
            self._tool_work_ready.clear()
            response = self._response
            if response is None:
                continue
            while self._response is response and response.tool_calls and not browser_ws.closed:
                call = response.tool_calls.popleft()
                if await self._handle_function_call(upstream_ws, browser_ws, response, call):
                    response.has_tool_output = True
                response.pending_tools -= 1
            if self._response is not response or not response.provider_done or browser_ws.closed:
                continue
            await self._send_browser(browser_ws, {
                "type": "response_ended", "epoch": response.epoch, "response_id": response.response_id,
            })
            if self._response is response:
                self._response = None
                if response.has_tool_output and not browser_ws.closed and not await self._close_revoked(browser_ws):
                    await self._send_upstream(upstream_ws, {"type": "response.create"})

    async def _pump_upstream(self, upstream_ws: Any, browser_ws: web.WebSocketResponse) -> None:
        tasks = (
            asyncio.create_task(self._read_upstream(upstream_ws, browser_ws)),
            asyncio.create_task(self._process_tool_calls(upstream_ws, browser_ws)),
        )
        try:
            done, _pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            for task in done:
                task.result()
        finally:
            self._response = None
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)

    async def _read_upstream(self, upstream_ws: Any, browser_ws: web.WebSocketResponse) -> None:
        async for raw_msg in upstream_ws:
            if await self._close_revoked(browser_ws):
                return
            event = _decode_upstream_event(raw_msg)
            if event is None:
                if getattr(raw_msg, "type", None) in _WS_TERMINAL_TYPES:
                    break
                continue
            ev_type = str(event.get("type") or "").strip()
            if not ev_type:
                continue
            payload_response = event.get("response")
            if not isinstance(payload_response, dict):
                payload_response = {}
            response_id = event.get("response_id") or payload_response.get("id")
            response = self._response
            if response is not None and (response_id != response.response_id or response.provider_done):
                response = None
            scope = {"epoch": self.output_epoch, "response_id": response_id}

            if ev_type == "input_audio_buffer.speech_started":
                await self.bump_epoch(browser_ws, reason="speech_started")
            elif ev_type == "response.created":
                if not isinstance(response_id, str) or not response_id or response_id in self._seen_responses:
                    continue
                if len(self._seen_response_order) >= 128:
                    self._seen_responses.discard(self._seen_response_order.popleft())
                self._seen_responses.add(response_id)
                self._seen_response_order.append(response_id)
                self._response = _LiveResponse(response_id, self.output_epoch)
                await self._send_browser(browser_ws, {"type": "response_started", **scope})
            elif ev_type == "response.done" and response is not None:
                if payload_response.get("status") in (None, "completed") and (response.pending_tools or response.has_tool_output):
                    # Keep the browser scope open until all results can be published and the provider can continue.
                    response.provider_done = True
                    self._tool_work_ready.set()
                else:
                    self._response = None
                    await self._send_browser(browser_ws, {"type": "response_ended", **scope})
            elif ev_type in ("response.audio.delta", "response.output_audio.delta"):
                delta = event.get("delta")
                if response is not None and isinstance(delta, str) and delta:
                    await self._send_browser(
                        browser_ws,
                        {"type": "audio", **scope, "audio": delta, "sample_rate": 24000},
                    )
            elif ev_type in (
                "response.audio_transcript.delta",
                "response.output_audio_transcript.delta",
                "response.text.delta",
            ):
                delta = event.get("delta")
                if response is not None and isinstance(delta, str) and delta:
                    await self._send_browser(
                        browser_ws,
                        {
                            "type": "caption",
                            **scope,
                            "role": "assistant",
                            "delta": delta,
                            "final": False,
                        },
                    )
            elif ev_type in (
                "response.audio_transcript.done",
                "response.output_audio_transcript.done",
                "response.text.done",
            ):
                if response is None:
                    continue
                text = str(event.get("transcript") or event.get("text") or "")
                await self._send_browser(
                    browser_ws,
                    {
                        "type": "caption",
                        **scope,
                        "role": "assistant",
                        "text": text,
                        "final": True,
                    },
                )
            elif ev_type == "conversation.item.input_audio_transcription.completed":
                text = str(event.get("transcript") or "")
                if text:
                    await self._send_browser(
                        browser_ws,
                        {
                            "type": "transcript",
                            "epoch": self.output_epoch,
                            "role": "user",
                            "text": text,
                            "final": True,
                        },
                    )
            elif ev_type == "response.function_call_arguments.done" and response is not None:
                if response.pending_tools >= _MAX_PENDING_TOOL_CALLS:
                    raise RuntimeError("Too many pending realtime tool calls")
                response.tool_calls.append(event)
                response.pending_tools += 1
                self._tool_work_ready.set()
            elif ev_type == "error":
                await self._send_browser(
                    browser_ws,
                    {"type": "error", "epoch": self.output_epoch, "error": _upstream_error_message(event)},
                )

    async def _pump_browser(self, browser_ws: web.WebSocketResponse, upstream_ws: Any) -> None:
        voice_gate = None
        sent_ungated_audio = False

        async def sync_voice_gate():
            nonlocal voice_gate, sent_ungated_audio
            if self.voiceprint is None or not await asyncio.to_thread(self.voiceprint.is_active):
                voice_gate = None
            elif voice_gate is None:
                if sent_ungated_audio:
                    await self._send_upstream(upstream_ws, {"type": "input_audio_buffer.clear"})
                    sent_ungated_audio = False
                voice_gate = _LiveVoiceprintUplink(self.voiceprint)
            return voice_gate

        async def append_audio(audio):
            nonlocal sent_ungated_audio
            gate = await sync_voice_gate()
            if await self._close_revoked(browser_ws):
                return
            if gate is None and isinstance(audio, str):
                sent_ungated_audio = True
                await self._send_upstream(upstream_ws, {"type": "input_audio_buffer.append", "audio": audio})
                return
            try:
                chunk = base64.b64decode(audio, validate=True) if isinstance(audio, str) else audio
                if len(chunk) > MAX_BINARY_CHUNK_BYTES:
                    raise ValueError("音频分片过大")
            except ValueError as err:
                await self._send_browser(browser_ws, {"type": "error", "epoch": self.output_epoch, "error": str(err)})
                return
            chunk = chunk[:len(chunk) - len(chunk) % 2]
            if gate is not None:
                chunk, rejected = await gate.filter(chunk)
                if await self._close_revoked(browser_ws):
                    return
                for reason in rejected:
                    await self._send_browser(browser_ws, {"type": "voiceprint_rejected", "reason": reason})
            elif chunk:
                sent_ungated_audio = True
            for offset in range(0, len(chunk), MAX_BINARY_CHUNK_BYTES):
                encoded = base64.b64encode(chunk[offset:offset + MAX_BINARY_CHUNK_BYTES]).decode("ascii")
                await self._send_upstream(upstream_ws, {"type": "input_audio_buffer.append", "audio": encoded})

        async for msg in browser_ws:
            if await self._close_revoked(browser_ws):
                return
            if msg.type == web.WSMsgType.BINARY:
                chunk = bytes(msg.data)
                if chunk:
                    await append_audio(chunk)
            elif msg.type == web.WSMsgType.TEXT:
                try:
                    cmd = json.loads(msg.data)
                    if not isinstance(cmd, dict):
                        raise ValueError("需要 JSON 控制消息")
                except ValueError as err:
                    await self._send_browser(
                        browser_ws, {"type": "error", "epoch": self.output_epoch, "error": str(err)}
                    )
                    continue
                op = str(cmd.get("op") or cmd.get("type") or "").strip().lower()
                if op == "ping":
                    await self._send_browser(
                        browser_ws, {"type": "pong", "epoch": self.output_epoch, "seq": cmd.get("seq")}
                    )
                elif op == "interrupt":
                    await self.bump_epoch(browser_ws, reason="client_interrupt")
                    await self._send_upstream(upstream_ws, {"type": "response.cancel"})
                elif op == "audio":
                    b64 = cmd.get("audio")
                    if isinstance(b64, str) and b64:
                        await append_audio(b64)
                elif op == "commit":
                    gate = await sync_voice_gate()
                    if await self._close_revoked(browser_ws):
                        return
                    if gate is not None:
                        if not gate.allowed:
                            continue
                        gate.reset_burst()
                        gate.tail = b""
                    await self._send_upstream(upstream_ws, {"type": "input_audio_buffer.commit"})
                    await self._send_upstream(upstream_ws, {"type": "response.create"})
                elif op == "text":
                    user_text = str(cmd.get("text") or "").strip()
                    if user_text:
                        await self._send_upstream(
                            upstream_ws,
                            {
                                "type": "conversation.item.create",
                                "item": {
                                    "type": "message",
                                    "role": "user",
                                    "content": [{"type": "input_text", "text": user_text[:1000]}],
                                },
                            },
                        )
                        await self._send_upstream(upstream_ws, {"type": "response.create"})
                elif op == "close":
                    break
                else:
                    await self._send_browser(
                        browser_ws,
                        {"type": "error", "epoch": self.output_epoch, "error": f"未知实时控制指令: {op}"},
                    )
            elif msg.type in (web.WSMsgType.CLOSE, web.WSMsgType.CLOSING, web.WSMsgType.CLOSED, web.WSMsgType.ERROR):
                break

    async def handle_websocket(self, request: web.Request) -> web.WebSocketResponse:
        """Accept browser /ws/realtime-duplex WebSocket and bridge to cloud Realtime LIVE."""
        browser_ws = web.WebSocketResponse(max_msg_size=1_048_576, heartbeat=25.0)
        await browser_ws.prepare(request)
        if await self._close_revoked(browser_ws):
            return browser_ws

        ws_url, api_key, host, reason = _resolve_realtime_credentials(self._profiles_fn, model=self.model)
        if self._upstream_ws_factory is None and (not ws_url or not api_key):
            await self._send_browser(
                browser_ws,
                {
                    "type": "error",
                    "epoch": self.output_epoch,
                    "code": "unconfigured",
                    "fallback_local": True,
                    "error": redact_secrets(reason or "未配置阿里云百炼 Token Plan 凭据，已保持本地全双工模式。"),
                },
            )
            await browser_ws.close(code=1000, message=b"unconfigured")
            return browser_ws

        if self._upstream_ws_factory is not None and not ws_url:
            host = host or "mock.realtime.local"
            ws_url = f"wss://{host}/api-ws/v1/realtime?model={self.model}"

        headers = {"Authorization": f"Bearer {api_key}"} if api_key else {}
        session: aiohttp.ClientSession | None = None
        upstream_ws: Any = None
        try:
            if self._upstream_ws_factory is not None:
                cand = self._upstream_ws_factory(ws_url, headers)
                upstream_ws = await cand if inspect.isawaitable(cand) else cand
            else:
                session = aiohttp.ClientSession(trust_env=False, timeout=aiohttp.ClientTimeout(total=30))
                upstream_ws = await session.ws_connect(ws_url, headers=headers, heartbeat=25.0, max_msg_size=4_194_304)

            if await self._close_revoked(browser_ws):
                return browser_ws
            if not await self._configure_upstream(upstream_ws, browser_ws):
                return browser_ws
            await self._send_browser(
                browser_ws,
                {
                    "type": "ready",
                    "epoch": self.output_epoch,
                    "model": self.model,
                    "host": host,
                    "role": self.role,
                    "tools": sorted(allowed_realtime_tools(self.role)),
                },
            )

            tasks = {
                asyncio.create_task(self._pump_upstream(upstream_ws, browser_ws)),
                asyncio.create_task(self._pump_browser(browser_ws, upstream_ws)),
            }
            if self._session_is_current is not None:
                tasks.add(asyncio.create_task(self._watch_session(browser_ws)))
            try:
                _done, pending = await asyncio.wait(
                    tasks,
                    return_when=asyncio.FIRST_COMPLETED,
                )
                for task in pending:
                    task.cancel()
                await asyncio.gather(*pending, return_exceptions=True)
                for task in _done:
                    if not task.cancelled():
                        exc = task.exception()
                        if exc is not None and not isinstance(exc, (ConnectionError, aiohttp.ClientConnectionError)):
                            await self._send_browser(
                                browser_ws,
                                {
                                    "type": "error",
                                    "epoch": self.output_epoch,
                                    "code": "stream_error",
                                    "fallback_local": True,
                                    "error": redact_secrets(str(exc) or type(exc).__name__)[:300],
                                },
                            )
            finally:
                for task in tasks:
                    if not task.done():
                        task.cancel()
                        with suppress(asyncio.CancelledError, Exception):
                            await task
        except (OSError, TimeoutError, aiohttp.ClientError, RuntimeError, ValueError) as exc:
            await self._send_browser(
                browser_ws,
                {
                    "type": "error",
                    "epoch": self.output_epoch,
                    "code": "upstream_unavailable",
                    "fallback_local": True,
                    "error": redact_secrets(str(exc) or "云端实时语音连接失败")[:300],
                },
            )
        finally:
            if upstream_ws is not None:
                close_fn = getattr(upstream_ws, "close", None)
                if callable(close_fn):
                    with suppress(Exception):
                        res = close_fn()
                        if inspect.isawaitable(res):
                            await res
            if session is not None:
                with suppress(Exception):
                    await session.close()
            if not browser_ws.closed:
                with suppress(Exception):
                    await browser_ws.close()
        return browser_ws
