"""Pluggable VRAM-mutually-exclusive speech backend registry & pronunciation adapter.

Pure leaf service module (zero imports from ``brain.*``, ``core``, or ``serve``).
Manages:
  - ``omnivoice`` (default primary local GPU engine — 100% behavior parity),
  - ``auto`` (smart hybrid router: short daily replies -> streaming_local when configured,
    long text / narration / recitation / media -> omnivoice with strict GPU mutex),
  - ``streaming_local`` (pluggable local/LAN/HTTPS streaming HTTP TTS slot such as CosyVoice / Qwen3-TTS),
  - ``cloud_tts`` (optional Token Plan ``qwen-audio-3.0-tts-plus`` cloud TTS).
  - ``cpu_onnx`` (offline Sherpa-ONNX speech with no GPU allocation).
"""

from __future__ import annotations

import asyncio
from dataclasses import replace
from datetime import datetime, timezone
import inspect
import json
import os
from pathlib import Path
import re
import tempfile
from time import perf_counter
from typing import Any, Callable
from urllib.parse import urlsplit

import aiohttp

from cognitive_utils import redact_secrets
from cpu_onnx_tts_engine import CpuOnnxAdmission, CpuOnnxTtsEngine, CpuOnnxTtsError, resolve_model_assets
from cpu_tts_router import AUTO_SHORT_REPLY_MAX_CHARS, ESTIMATED_TTFA_MS, cpu_onnx_status, read_cpu_onnx_config, select_speech_engine
from m5_onnx_tts import stream_engine_pcm16_async
from m5_prosody_dsp import resolve_m5_speed
import model_catalog
from voice.pronunciation import PINYIN, apply_pronunciations, inspect_pronunciations
from voice.spoken_numbers import TOKENS as NUMBER_TOKENS, spoken_numbers
from voice_probe_utils import (
    _classify_ip, _is_valid_wav, _resolve_smart_turn_model_path,
    get_smart_turn_status, probe_smart_turn_sync, validate_streaming_tts_url,
)


DEFAULT_BACKEND_ID = "omnivoice"
DEFAULT_CLOUD_TTS_MODEL = "qwen-audio-3.0-tts-plus"
DEFAULT_REALTIME_LIVE_MODEL = "qwen-audio-3.0-realtime-plus"
DNS_VALIDATE_TIMEOUT_SECONDS = 3.0

VALID_BACKEND_IDS: tuple[str, ...] = ("omnivoice", "auto", "streaming_local", "cloud_tts", "cpu_onnx")
VALID_PROBE_BACKEND_IDS: tuple[str, ...] = (*VALID_BACKEND_IDS, "realtime_live", "smart_turn")
NON_OMNIVOICE_BACKENDS = frozenset({"streaming_local", "cloud_tts", "cpu_onnx"})
LOCAL_GPU_BACKENDS: frozenset[str] = frozenset({"omnivoice", "streaming_local"})
AUTO_READING_CATEGORIES = frozenset({"reading", "recite", "narration", "verse", "verse-warm"})

_PINYIN_SEQ_RE = re.compile(rf"(?<![A-Za-z0-9_])(?:{PINYIN})+(?![A-Za-z0-9_])")
_PINYIN_ONE_RE = re.compile(PINYIN)


def _adapt_pinyin_for_streaming_local(spoken_fragment: str) -> str:
    """Convert OmniVoice inline uppercase pinyin hints (e.g. HANG2ZHANG3) to bracketed lowercase ([hang2][zhang3])."""
    return _PINYIN_SEQ_RE.sub(
        lambda m: "".join(f"[{tok.group(0).lower()}]" for tok in _PINYIN_ONE_RE.finditer(m.group(0))),
        spoken_fragment,
    )


def pronunciation_for_backend(
    text: str,
    backend_id: str = DEFAULT_BACKEND_ID,
    *,
    category: str = "reply",
    dictionary_exclusions: tuple[tuple[int, int], ...] | list[tuple[int, int]] | None = None,
) -> str:
    """Thin pronunciation adapter sharing MOSS's 144K Mandarin lexicon across speech backends."""
    cleaned = str(text or "").strip()
    if not cleaned:
        return ""
    if dictionary_exclusions is None:
        exclusions = [m.span() for m in NUMBER_TOKENS.finditer(cleaned)] if category != "media" else ()
    else:
        exclusions = dictionary_exclusions

    bid = str(backend_id or DEFAULT_BACKEND_ID).strip().lower()
    if bid in ("omnivoice", "auto"):
        spoken = apply_pronunciations(cleaned, model="omnivoice", dictionary_exclusions=exclusions)
        return spoken if category == "media" else spoken_numbers(spoken)

    if bid in ("streaming_local", "cosyvoice"):
        report = inspect_pronunciations(cleaned, model="omnivoice", dictionary_exclusions=exclusions)
        matches = report.get("matches") or []
        if not matches:
            adapted = cleaned
        else:
            parts: list[str] = []
            cursor = 0
            for item in matches:
                start, end = int(item["start"]), int(item["end"])
                if start < cursor:
                    continue
                parts.append(cleaned[cursor:start])
                frag = str(item.get("spoken") or "")
                if item.get("source") in ("context", "dictionary"):
                    frag = _adapt_pinyin_for_streaming_local(frag)
                parts.append(frag)
                cursor = end
            parts.append(cleaned[cursor:])
            adapted = "".join(parts)
        return adapted if category == "media" else spoken_numbers(adapted)

    # Cloud TTS (qwen-audio-3.0-tts-plus) & other natural-Mandarin engines:
    # Apply user lexicon overrides (qwen + global scope) & spoken numbers without raw uppercase pinyin tags.
    spoken = apply_pronunciations(cleaned, model="qwen", dictionary_exclusions=exclusions)
    return spoken if category == "media" else spoken_numbers(spoken)


def _cloud_aliyun_ready(profiles_fn: Callable[[], dict] | None = None) -> tuple[bool, str, str]:
    """Check whether Aliyun Token Plan credentials are configured (returns ready, base_url, api_key)."""
    try:
        fn = profiles_fn or model_catalog.profiles
        prof = (fn() or {}).get("aliyun")
    except Exception:
        return False, "", ""
    if prof is None:
        return False, "", ""
    secret_obj = getattr(prof, "secret", None)
    key = secret_obj.get_secret_value() if hasattr(secret_obj, "get_secret_value") else str(secret_obj or "")
    url = str(getattr(prof, "url", "") or "").strip()
    if not key or not url or not model_catalog.allowed("aliyun", url):
        return False, "", ""
    return True, url, key


def _probe_smart_turn_sync() -> dict[str, Any]:
    return probe_smart_turn_sync(get_smart_turn_status)


class SpeechBackendRegistry:
    """Persistent, VRAM-mutually-exclusive speech backend registry (8GB GPU safe)."""

    def __init__(
        self,
        data_dir: Path | str,
        *,
        profiles_fn: Callable[[], dict] | None = None,
        url_resolver: Callable[[str], list[str]] | None = None,
        routing_inputs: Callable[[], dict] | None = None,
    ) -> None:
        self.data_dir = Path(data_dir)
        self.config_path = self.data_dir / "voice-backend.json"
        self._profiles_fn = profiles_fn
        self._url_resolver = url_resolver
        self._routing_inputs = routing_inputs
        self._lock = asyncio.Lock()
        self._active: str = DEFAULT_BACKEND_ID
        self._streaming_url: str = ""
        self._resident_gpu_backend: str | None = None
        self._omnivoice_warming = False
        self._release_callbacks: dict[str, Callable[[], Any]] = {}
        self._status_callbacks: dict[str, Callable[[], Any]] = {}
        self._cache_clear_callbacks: list[Callable[[], Any]] = []
        self._cpu_engine: CpuOnnxTtsEngine | None = None
        self._cpu_config = None
        self._cpu_admission = CpuOnnxAdmission()
        self._load_persisted()

    @property
    def active(self) -> str:
        return self._active

    @property
    def streaming_url(self) -> str:
        return self._streaming_url

    @property
    def resident_gpu_backend(self) -> str | None:
        return self._resident_gpu_backend

    def register_release_callback(self, backend_id: str, callback: Callable[[], Any]) -> None:
        """Register async or sync callback invoked to free VRAM/resources when leaving backend_id."""
        self._release_callbacks[str(backend_id)] = callback

    def register_status_callback(self, backend_id: str, callback: Callable[[], Any]) -> None:
        """Register lightweight sync/async status callback (must NOT load GPU weights)."""
        self._status_callbacks[str(backend_id)] = callback

    def register_cache_clear_callback(self, callback: Callable[[], Any]) -> None:
        """Register callback to purge in-memory TTS caches upon backend switch."""
        if callback not in self._cache_clear_callbacks:
            self._cache_clear_callbacks.append(callback)

    def mark_gpu_resident(self, backend_id: str | None) -> None:
        """Record which local GPU backend currently holds VRAM (at most one)."""
        if backend_id in LOCAL_GPU_BACKENDS:
            self._resident_gpu_backend = backend_id
        else:
            self._resident_gpu_backend = None

    def reserve_omnivoice_warmup(self) -> bool:
        """Reserve the managed CUDA worker without waiting while its worker lock is held."""
        if self._lock.locked() or self._omnivoice_warming or self._resident_gpu_backend not in (None, "omnivoice"):
            return False
        self._omnivoice_warming = True
        return True

    def finish_omnivoice_warmup(self, may_hold_cuda: bool) -> None:
        self._omnivoice_warming = False
        if may_hold_cuda:
            self.mark_gpu_resident("omnivoice")

    def _load_persisted(self) -> None:
        if not self.config_path.is_file():
            return
        try:
            doc = json.loads(self.config_path.read_text(encoding="utf-8-sig"))
        except (OSError, ValueError):
            return
        if not isinstance(doc, dict):
            return
        raw_url = doc.get("streaming_url")
        if isinstance(raw_url, str) and raw_url.strip():
            try:
                self._streaming_url = validate_streaming_tts_url(raw_url, resolver=self._url_resolver)
            except ValueError:
                self._streaming_url = ""
        raw_active = str(doc.get("active") or DEFAULT_BACKEND_ID).strip().lower()
        if raw_active in VALID_BACKEND_IDS:
            if raw_active == "streaming_local" and not self._streaming_url:
                self._active = DEFAULT_BACKEND_ID
            else:
                self._active = raw_active

    def _persist(self, active: str, streaming_url: str) -> None:
        self.data_dir.mkdir(parents=True, exist_ok=True)
        payload = {
            "active": active,
            "streaming_url": streaming_url,
            "updated_at": datetime.now(timezone.utc).isoformat(),
        }
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            dir=self.data_dir,
            prefix="voice-backend-",
            suffix=".tmp",
            delete=False,
        ) as tmp:
            staged = Path(tmp.name)
            json.dump(payload, tmp, ensure_ascii=False, indent=2)
            tmp.write("\n")
        try:
            os.replace(staged, self.config_path)
        finally:
            staged.unlink(missing_ok=True)

    async def _invoke_callback(self, cb: Callable[[], Any]) -> None:
        res = cb()
        if inspect.isawaitable(res):
            await res

    async def _release_backend(self, backend_id: str) -> None:
        cb = self._release_callbacks.get(backend_id)
        if cb is not None:
            await self._invoke_callback(cb)
        if self._resident_gpu_backend == backend_id:
            self._resident_gpu_backend = None

    async def _clear_caches(self) -> None:
        for cb in tuple(self._cache_clear_callbacks):
            await self._invoke_callback(cb)

    def release_cpu_engine(self) -> None:
        engine, self._cpu_engine, self._cpu_config = self._cpu_engine, None, None
        if engine is not None:
            engine.release()

    def _cpu_holds_cuda(self) -> bool:
        return bool(self._cpu_engine is not None and self._cpu_config is not None and getattr(self._cpu_config, "device", "cpu") == "cuda")

    async def prewarm_m5_if_configured(self) -> bool:
        if self._active not in {"auto", "cpu_onnx"} or not self.cpu_onnx_m5_ready():
            return False
        cfg = self._effective_cpu_config()
        if cfg.model_type != "m5" or cfg.device != "cuda":
            return False
        await self.ensure_gpu_exclusive("cpu_onnx")
        return await asyncio.to_thread(self._ensure_cpu_engine(cfg).prewarm)

    def maybe_unload_idle_m5(self, max_idle_s: float | None = None) -> bool:
        idle_s = float(os.environ.get("MOSS_M5_IDLE_UNLOAD_S", "900")) if max_idle_s is None else float(max_idle_s)
        if not self._cpu_holds_cuda() or not self._cpu_engine.unload_if_idle(idle_s):
            return False
        if self._resident_gpu_backend == "cpu_onnx":
            self._resident_gpu_backend = None
        return True

    async def ensure_gpu_exclusive(self, target_backend: str) -> None:
        """Guarantee at most one GPU speech engine is loaded before rendering on target_backend."""
        target = str(target_backend or DEFAULT_BACKEND_ID).strip().lower()
        async with self._lock:
            prev = "omnivoice" if self._omnivoice_warming else self._resident_gpu_backend
            if prev is not None and prev != target:
                await self._release_backend(prev)
            if target != "cpu_onnx" and self._cpu_holds_cuda():
                await asyncio.to_thread(self.release_cpu_engine)
            if target in LOCAL_GPU_BACKENDS:
                self._resident_gpu_backend = target
            else:
                self._resident_gpu_backend = None

    def _cpu_onnx_status(self) -> dict:
        return cpu_onnx_status(self.data_dir)

    def cpu_onnx_m5_ready(self) -> bool:
        cpu = self._cpu_onnx_status()
        return bool(cpu.get("ok") and cpu.get("model_type") == "m5")

    @staticmethod
    def _is_two_step_matcha(config) -> bool:
        if config.model_type != "matcha":
            return False
        assets = resolve_model_assets(config.model_dir, "matcha")
        return bool(assets and assets[1]["acoustic_model"].resolve().name == "model-steps-2.onnx")

    def matcha_schedule_ready(self) -> bool:
        if self.active != "cpu_onnx":
            return False
        try:
            return self._is_two_step_matcha(read_cpu_onnx_config(self.data_dir)) and self._cpu_onnx_status()["ok"]
        except (CpuOnnxTtsError, OSError, RuntimeError):
            return False

    def permits_zipvoice(self, text: str, category: str) -> bool:
        return (self._active == "cpu_onnx" or category in AUTO_READING_CATEGORIES
                or len(text.strip()) > AUTO_SHORT_REPLY_MAX_CHARS)

    def resolve_backend_for(self, text: str, category: str = "reply", *, excluded=()) -> str:
        """Resolve a render request using the same policy as the routing diagnostics."""
        if self._active not in {"auto", "omnivoice"}:
            return self._active
        signals = self._routing_inputs() if self._routing_inputs else {}
        return self._resolve_policy(
            text, category, self._streaming_url, self._profiles_fn, mode=self._active, excluded=excluded, signals=signals,
        )

    def _resolve_policy(self, text, category, streaming_url, profiles_fn, *, mode="auto", excluded=(), signals=None) -> str:
        cpu = self._cpu_onnx_status()
        cloud_opt_in = mode == "auto" and os.environ.get("MOSS_AUTO_CLOUD_TTS") == "1"
        m5_configured = bool(cpu["ok"] and cpu.get("model_type") == "m5")
        m5_ready = m5_configured and "cpu_onnx" not in excluded
        short_limit = 600 if m5_ready else AUTO_SHORT_REPLY_MAX_CHARS
        omni_ok = not (mode == "auto" and m5_configured) and not {"omnivoice", "omnivoice_cpu"}.intersection(excluded)
        decision = select_speech_engine(
            text=text, mode=mode, short_char_limit=short_limit,
            background=(category in AUTO_READING_CATEGORIES) and not m5_ready,
            cpu_tts_available=cpu["ok"] and "cpu_onnx" not in excluded, cpu_model_type=cpu.get("model_type"),
            streaming_available=bool(streaming_url) and "streaming_local" not in excluded,
            cloud_available=cloud_opt_in and "cloud_tts" not in excluded and _cloud_aliyun_ready(profiles_fn)[0],
            omnivoice_available=omni_ok,
            prefer_short_backend=(category == "reply") or m5_ready, allow_omnivoice_cpu=omni_ok,
            **(signals or {}),
        )["engine"]
        return "streaming_local" if decision == "streaming" else decision

    def _effective_cpu_config(self):
        config = read_cpu_onnx_config(self.data_dir)
        if config.model_type == "m5" and config.device == "cuda":
            signals = self._routing_inputs() if self._routing_inputs else {}
            min_free = 400 if self._cpu_holds_cuda() else 2400
            low_vram = signals.get("free_vram_mib") is not None and signals["free_vram_mib"] < min_free
            if signals.get("local_gpu_llm_active") or signals.get("gpu_llm_exclusive") or low_vram:
                return replace(config, device="cpu")
        return config

    def _ensure_cpu_engine(self, config) -> CpuOnnxTtsEngine:
        if self._cpu_engine is None or self._cpu_config != config:
            if self._cpu_engine is not None:
                self._cpu_engine.release()
            self._cpu_engine, self._cpu_config = CpuOnnxTtsEngine(config), config
        return self._cpu_engine

    @staticmethod
    def _m5_emotion(category: str, emotion: str | None) -> str | None:
        if category in ("verse", "verse-warm") and str(emotion or "").strip().lower() in ("", "calm", "focused", "analytical", "warm"):
            return "story"
        return emotion

    async def synthesize_cpu_onnx(self, text, *, category, speed, permit_zipvoice=True, disconnected=None,
                                  require_two_step_matcha=False, user_speed: float | None = None,
                                  emotion: str | None = None) -> bytes:
        config = self._effective_cpu_config()
        if config.model_type == "m5" and config.device == "cuda":
            await self.ensure_gpu_exclusive("cpu_onnx")

        def submit(force_cpu: bool = False):
            cfg = self._effective_cpu_config()
            cfg = replace(cfg, device="cpu") if (force_cpu and cfg.model_type == "m5") else cfg
            if require_two_step_matcha and (self.active != "cpu_onnx" or not self._is_two_step_matcha(cfg)):
                raise CpuOnnxTtsError("cpu_onnx_route_changed", "两步 Matcha 已不可用。")
            if cfg.model_type == "zipvoice" and not permit_zipvoice:
                raise CpuOnnxTtsError("cpu_onnx_route_changed", "自动短答的 CPU 模型配置已切换。")
            engine = self._ensure_cpu_engine(cfg)
            spoken = pronunciation_for_backend(text, "cpu_onnx", category=category)
            eff_speed = resolve_m5_speed(category, user_speed, emotion=emotion) if cfg.model_type == "m5" else speed
            m5_emo = self._m5_emotion(category, emotion)
            kw = {"speed": eff_speed, **({"emotion": m5_emo} if cfg.model_type == "m5" and m5_emo else {})}
            return asyncio.to_thread(engine.synthesize, spoken, **kw)
        try:
            return await self._cpu_admission.run(submit, disconnected)
        except (RuntimeError, OSError):
            if config.model_type == "m5" and config.device == "cuda":
                await asyncio.to_thread(self.release_cpu_engine)
                return await self._cpu_admission.run(lambda: submit(force_cpu=True), disconnected)
            raise

    async def stream_cpu_onnx(self, text: str, *, category: str, user_speed: float | None = None,
                              emotion: str | None = None, disconnected=None):
        """Stream 24 kHz mono PCM16 chunks incrementally from M5 with < 50 ms cooperative cancel."""
        config = self._effective_cpu_config()
        if config.model_type != "m5":
            raise CpuOnnxTtsError("invalid_model_type", "仅 MOSS M5 零前缀引擎支持流式分块输出。")
        if config.device == "cuda":
            await self.ensure_gpu_exclusive("cpu_onnx")
        spoken = pronunciation_for_backend(text, "cpu_onnx", category=category)
        eff_speed, m5_emo = resolve_m5_speed(category, user_speed, emotion=emotion), self._m5_emotion(category, emotion)
        async with self._cpu_admission._lock:
            if disconnected is not None and disconnected():
                raise ConnectionAbortedError()
            cfg = self._effective_cpu_config()
            for attempt_cfg in ((cfg, replace(cfg, device="cpu")) if cfg.device == "cuda" else (cfg,)):
                emitted = False
                try:
                    async for chunk in stream_engine_pcm16_async(self._ensure_cpu_engine(attempt_cfg), spoken, speed=eff_speed, emotion=m5_emo, disconnected=disconnected):
                        emitted = True
                        yield chunk
                    return
                except (RuntimeError, OSError):
                    if emitted or attempt_cfg.device != "cuda":
                        raise
                    await asyncio.to_thread(self.release_cpu_engine)

    async def switch_backend(
        self,
        *,
        active: str | None = None,
        streaming_url: str | None = None,
        has_streaming_url: bool = False,
    ) -> dict:
        """Validate configuration, enforce VRAM mutual exclusion, clear caches, and persist."""
        async with self._lock:
            new_url = self._streaming_url
            if has_streaming_url or streaming_url is not None:
                try:
                    new_url = await asyncio.wait_for(
                        asyncio.to_thread(
                            validate_streaming_tts_url,
                            streaming_url,
                            resolver=self._url_resolver,
                        ),
                        timeout=DNS_VALIDATE_TIMEOUT_SECONDS,
                    )
                except asyncio.TimeoutError as exc:
                    raise ValueError("流式本地 TTS 地址 DNS 解析超时。") from exc

            new_active = self._active
            if active is not None and str(active).strip() != "":
                cand = str(active).strip().lower()
                if cand not in VALID_BACKEND_IDS:
                    raise ValueError(f"不支持的语音后端：{cand}")
                new_active = cand

            if new_active == "streaming_local" and not new_url:
                raise ValueError("切换到流式本地 TTS 前请先配置合法的本地、局域网或 HTTPS 服务地址。")
            if new_active == "cloud_tts":
                cloud_ok, _, _ = _cloud_aliyun_ready(self._profiles_fn)
                if not cloud_ok:
                    raise ValueError("切换到云端 TTS 需要先在模型提供方中配置阿里云百炼凭据。")

            prev_active = self._active
            prev_url = self._streaming_url
            changed = (new_active != prev_active) or (new_url != prev_url)

            if changed:
                # Release any currently resident / previous GPU backend that is not kept exclusively active
                to_release: list[str] = []
                resident = "omnivoice" if self._omnivoice_warming else self._resident_gpu_backend
                if resident and resident != new_active:
                    to_release.append(resident)
                if prev_active in LOCAL_GPU_BACKENDS and prev_active != new_active and prev_active not in to_release:
                    to_release.append(prev_active)
                for bid in to_release:
                    await self._release_backend(bid)
                if new_active not in {"auto", "cpu_onnx"} and self._cpu_holds_cuda():
                    await asyncio.to_thread(self.release_cpu_engine)

                self._persist(new_active, new_url)
                self._active, self._streaming_url = new_active, new_url
                await self._clear_caches()

            return self.snapshot()

    def snapshot(self, *, realtime_info: dict | None = None, can_edit: bool | None = None) -> dict:
        """Return public non-secret backend registry status for GET/POST /api/voice/backends."""
        cloud_ok, cloud_url, _ = _cloud_aliyun_ready(self._profiles_fn)
        stream_configured = bool(self._streaming_url)
        cpu = self._cpu_onnx_status()
        m5_stream = bool(cpu.get("ok") and cpu.get("model_type") == "m5")
        backends = [
            {"id": "omnivoice", "label": "OmniVoice (本机高保真)", "mode": "local_gpu", "streaming": False, "available": True, "configured": True},
            {"id": "auto", "label": "智能自动 (日常极速 / 朗诵高保真)", "mode": "hybrid_auto", "streaming": stream_configured or m5_stream, "available": True, "configured": True},
            {"id": "streaming_local", "label": "流式本地 TTS (CosyVoice / Qwen3-TTS)", "mode": "local_stream_http", "streaming": True, "available": stream_configured, "configured": stream_configured},
            {"id": "cloud_tts", "label": f"云端 Token Plan TTS ({DEFAULT_CLOUD_TTS_MODEL})", "mode": "cloud_http", "streaming": True, "available": cloud_ok, "configured": cloud_ok},
            {
                "id": "cpu_onnx",
                "label": "离线 CPU ONNX TTS (MOSS M5 零前缀)" if cpu.get("model_type") == "m5" else "离线 CPU ONNX TTS",
                "mode": "local_cpu", "streaming": m5_stream, "available": cpu["ok"],
                "configured": bool(cpu.get("model_type")), "model_type": cpu.get("model_type"),
                "estimated_ttfa_ms": ESTIMATED_TTFA_MS.get(cpu.get("model_type")),
            },
        ]
        rt = dict(realtime_info) if isinstance(realtime_info, dict) else {
            "available": cloud_ok,
            "model": "qwen-audio-3.0-realtime-plus",
            "host": (urlsplit(cloud_url).hostname or "") if cloud_ok else "",
        }
        result: dict[str, Any] = {
            "active": self._active,
            "streaming_url": redact_secrets(self._streaming_url),
            "resident_gpu_backend": self._resident_gpu_backend,
            "backends": backends,
            "realtime_live": {
                "available": bool(rt.get("available")),
                "model": str(rt.get("model") or DEFAULT_REALTIME_LIVE_MODEL),
                "host": str(rt.get("host") or ""),
            },
            "smart_turn": get_smart_turn_status(),
        }
        if can_edit is not None:
            result["can_edit"] = bool(can_edit)
        return result

    def describe(
        self,
        *,
        realtime_info: dict | None = None,
        can_edit: bool | None = None,
    ) -> dict:
        """Alias for snapshot() returning non-secret backend registry & Smart-Turn status."""
        return self.snapshot(realtime_info=realtime_info, can_edit=can_edit)

    async def probe_backend(
        self,
        backend_id: str | None = None,
        *,
        streaming_url: str | None = None,
        http_client: aiohttp.ClientSession | None = None,
        timeout: float = 3.0,
        profiles_fn: Callable[[], dict] | None = None,
    ) -> dict[str, Any]:
        """Lightweight, non-destructive readiness & connectivity probe for any speech backend."""
        t0 = perf_counter()
        raw_bid = self._active if (backend_id is None or str(backend_id).strip() == "") else str(backend_id)
        bid = raw_bid.strip().lower()
        if bid not in VALID_PROBE_BACKEND_IDS:
            raise ValueError(f"不支持的语音引擎探针目标：{bid}")

        probe_timeout = max(0.1, min(3.0, float(timeout if timeout is not None else 3.0)))

        if bid == "auto":
            cand_url = self._streaming_url if streaming_url is None else streaming_url
            effective = self._resolve_policy(".", "reply", str(cand_url or "").strip(), profiles_fn or self._profiles_fn)
            sub = await self.probe_backend(
                effective,
                streaming_url=cand_url if effective == "streaming_local" else None,
                http_client=http_client,
                timeout=probe_timeout,
                profiles_fn=profiles_fn,
            )
            return {
                **sub,
                "backend": "auto",
                "resolved_backend": effective,
                "detail": f"auto -> {effective}: {sub['detail']}",
                "latency_ms": max(int(sub.get("latency_ms") or 0), int(round((perf_counter() - t0) * 1000))),
            }

        if bid == "cpu_onnx":
            cpu = self._cpu_onnx_status()
            ready_detail = (
                "MOSS M5 零前缀纯 CPU 模型已就绪（0 MiB VRAM，~210 ms 首音）。"
                if cpu.get("model_type") == "m5"
                else "离线 CPU ONNX 模型已就绪。"
            )
            return {
                **cpu, "backend": bid, "resident_gpu_backend": self._resident_gpu_backend,
                "detail": cpu.get("detail") or cpu.get("error") or ready_detail,
                "latency_ms": int(round((perf_counter() - t0) * 1000)),
                "estimated_ttfa_ms": ESTIMATED_TTFA_MS.get(cpu.get("model_type")),
            }

        if bid == "omnivoice":
            warm = False
            worker_alive = False
            cb = self._status_callbacks.get("omnivoice")
            if cb is not None:
                try:
                    info = cb()
                    if inspect.isawaitable(info):
                        info = await info
                    if isinstance(info, dict):
                        warm = bool(info.get("warm"))
                        worker_alive = bool(info.get("worker_alive"))
                except Exception:
                    warm = False
                    worker_alive = False
            resident = self._resident_gpu_backend == "omnivoice"
            detail = (
                "OmniVoice 本地引擎就绪（热态常驻）"
                if (warm or resident or worker_alive)
                else "OmniVoice 本地引擎就绪（按需加载，当前未占显存）"
            )
            return {
                "ok": True,
                "backend": "omnivoice",
                "latency_ms": int(round((perf_counter() - t0) * 1000)),
                "detail": detail,
                "warm": bool(warm or resident or worker_alive),
                "resident_gpu_backend": self._resident_gpu_backend,
            }

        if bid in ("cloud_tts", "realtime_live"):
            pfn = profiles_fn or self._profiles_fn
            ready, base_url, _ = _cloud_aliyun_ready(pfn)
            host = (urlsplit(base_url).hostname or "") if ready else ""
            model_name = DEFAULT_CLOUD_TTS_MODEL if bid == "cloud_tts" else DEFAULT_REALTIME_LIVE_MODEL
            detail = (
                redact_secrets(f"已就绪 ({host} · {model_name})")
                if ready
                else "未配置阿里云百炼凭据，请先在模型提供方中配置。"
            )
            return {
                "ok": bool(ready),
                "backend": bid,
                "latency_ms": int(round((perf_counter() - t0) * 1000)),
                "detail": detail,
                "host": host,
                "model": model_name,
                "resident_gpu_backend": self._resident_gpu_backend,
            }

        if bid == "smart_turn":
            try:
                st_res = await asyncio.wait_for(asyncio.to_thread(_probe_smart_turn_sync), timeout=probe_timeout)
            except asyncio.TimeoutError:
                st_meta = get_smart_turn_status()
                return {
                    "ok": False,
                    "backend": "smart_turn",
                    "latency_ms": int(round((perf_counter() - t0) * 1000)),
                    "detail": f"{st_meta['model']} CPU ONNX 探针超时（>{probe_timeout:.1f}s）",
                    "model": st_meta["model"],
                    "runtime": st_meta["runtime"],
                    "resident_gpu_backend": self._resident_gpu_backend,
                }
            wall_ms = int(round((perf_counter() - t0) * 1000))
            infer_ms = int(st_res.get("inference_ms") or 0)
            detail = st_res["detail"]
            if st_res["ok"] and infer_ms <= 0:
                detail = f"{st_res['model']} ONNX ready ({wall_ms}ms, 0 MiB VRAM)"
            return {
                "ok": bool(st_res["ok"]),
                "backend": "smart_turn",
                "latency_ms": infer_ms if (st_res["ok"] and infer_ms > 0) else wall_ms,
                "detail": redact_secrets(detail),
                "model": st_res["model"],
                "runtime": st_res["runtime"],
                "resident_gpu_backend": self._resident_gpu_backend,
            }

        # streaming_local probe: async SSRF/DNS validation + no-redirect HTTP GET
        raw_url = self._streaming_url if streaming_url is None else streaming_url
        try:
            target_url = await asyncio.wait_for(
                asyncio.to_thread(validate_streaming_tts_url, raw_url, resolver=self._url_resolver),
                timeout=probe_timeout,
            )
        except asyncio.TimeoutError:
            return {
                "ok": False,
                "backend": "streaming_local",
                "latency_ms": int(round((perf_counter() - t0) * 1000)),
                "detail": "流式本地 TTS 地址 DNS 解析超时。",
                "resident_gpu_backend": self._resident_gpu_backend,
            }
        if not target_url:
            return {
                "ok": False,
                "backend": "streaming_local",
                "latency_ms": int(round((perf_counter() - t0) * 1000)),
                "detail": "尚未配置流式本地 TTS 服务地址。",
                "resident_gpu_backend": self._resident_gpu_backend,
            }

        parsed = urlsplit(target_url)
        health_url = f"{parsed.scheme}://{parsed.netloc}/health"
        probe_urls = [target_url]
        if parsed.path.rstrip("/") != "/health" and health_url not in probe_urls:
            probe_urls.append(health_url)

        async def _probe_http(session: aiohttp.ClientSession) -> tuple[bool, str]:
            last_status = 0
            last_err = ""
            for idx, candidate in enumerate(probe_urls):
                elapsed = perf_counter() - t0
                rem = max(0.1, probe_timeout - elapsed)
                async with session.get(
                    candidate,
                    allow_redirects=False,
                    timeout=aiohttp.ClientTimeout(total=rem),
                ) as resp:
                    if 200 <= resp.status < 300:
                        return True, f"流式本地 TTS 连通正常 (HTTP {resp.status})"
                    if 300 <= resp.status < 400:
                        return False, f"流式本地 TTS 返回重定向 HTTP {resp.status}（安全策略已拦截）"
                    last_status = resp.status
                    last_err = redact_secrets((await resp.text(errors="replace"))[:160].strip())
                    if idx == 0 and resp.status in (404, 405) and len(probe_urls) > 1:
                        continue
                    break
            suffix = f": {last_err}" if last_err else ""
            return False, redact_secrets(f"流式本地 TTS 返回 HTTP {last_status}{suffix}")

        try:
            if http_client is not None:
                ok, detail = await _probe_http(http_client)
            else:
                async with aiohttp.ClientSession(trust_env=False) as session:
                    ok, detail = await _probe_http(session)
        except (aiohttp.ClientError, asyncio.TimeoutError, OSError) as exc:
            err_msg = redact_secrets(str(exc) or exc.__class__.__name__)
            ok, detail = False, f"流式本地 TTS 连接失败: {err_msg}"

        return {
            "ok": bool(ok),
            "backend": "streaming_local",
            "latency_ms": int(round((perf_counter() - t0) * 1000)),
            "detail": redact_secrets(detail),
            "resident_gpu_backend": self._resident_gpu_backend,
        }

    @staticmethod
    async def _post_wav(
        url: str, payload: dict[str, Any], *, label: str, timeout: float,
        headers: dict[str, str] | None = None, http_client: aiohttp.ClientSession | None = None,
    ) -> bytes:
        async def _post(session: aiohttp.ClientSession) -> bytes:
            async with session.post(url, json=payload, headers=headers, allow_redirects=False, timeout=aiohttp.ClientTimeout(total=timeout)) as resp:
                if resp.status >= 400:
                    raise RuntimeError(f"{label} 返回 HTTP {resp.status}: {redact_secrets((await resp.text(errors='replace'))[:200])}")
                data = await resp.read()
                if not _is_valid_wav(data):
                    raise RuntimeError(f"{label} 未返回有效 WAV 音频。")
                return data
        if http_client is not None:
            return await _post(http_client)
        async with aiohttp.ClientSession(trust_env=False) as session:
            return await _post(session)

    async def synthesize_streaming_local(
        self, text: str, *, category: str = "reply", speed: float = 1.0, emotion: str | None = None,
        style: str | None = None, timeout: float = 20.0, dns_timeout: float = DNS_VALIDATE_TIMEOUT_SECONDS,
        http_client: aiohttp.ClientSession | None = None,
    ) -> bytes:
        """POST adapted text to the configured streaming_local HTTP TTS server (SSRF-safe, no redirects)."""
        eff_dns_timeout = min(DNS_VALIDATE_TIMEOUT_SECONDS, max(0.05, float(dns_timeout)), max(0.05, float(timeout)))
        try:
            target_url = await asyncio.wait_for(asyncio.to_thread(validate_streaming_tts_url, self._streaming_url, resolver=self._url_resolver), timeout=eff_dns_timeout)
        except asyncio.TimeoutError as exc:
            raise RuntimeError("流式本地 TTS 地址 DNS 解析超时。") from exc
        if not target_url:
            raise RuntimeError("尚未配置流式本地 TTS 服务地址。")
        payload: dict[str, Any] = {"text": pronunciation_for_backend(text, "streaming_local", category=category), "category": category, "speed": float(speed), "format": "wav"}
        for k, v in (("emotion", emotion), ("style", style)):
            if isinstance(v, str) and v.strip():
                payload[k] = v.strip()
        return await self._post_wav(target_url, payload, label="流式本地 TTS", timeout=timeout, http_client=http_client)

    async def synthesize_cloud_tts(
        self, text: str, *, category: str = "reply", voice: str = "Cherry", emotion: str | None = None,
        style: str | None = None, timeout: float = 20.0, http_client: aiohttp.ClientSession | None = None,
    ) -> bytes:
        """Synthesize via Aliyun Token Plan qwen-audio-3.0-tts-plus (zero hardcoded secrets)."""
        cloud_ok, base_url, api_key = _cloud_aliyun_ready(self._profiles_fn)
        if not cloud_ok:
            raise RuntimeError("云端 TTS 不可用：未配置阿里云百炼凭据。")
        payload: dict[str, Any] = {"model": DEFAULT_CLOUD_TTS_MODEL, "voice": voice, "input": pronunciation_for_backend(text, "cloud_tts", category=category), "response_format": "wav"}
        for k, v in (("emotion", emotion), ("style", style)):
            if isinstance(v, str) and v.strip():
                payload[k] = v.strip()
        return await self._post_wav(base_url.rstrip("/") + "/audio/speech", payload, label="云端 TTS", timeout=timeout, headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"}, http_client=http_client)
