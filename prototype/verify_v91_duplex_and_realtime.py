"""Offline isolated verification suite for MOSS v9.1 Slice H1:
  1. Static architecture & gate wiring:
     - voice_backends.py in LEAF_NO_BRAIN_MODULES (17 leaf modules), zero brain/core/serve imports,
       zero bare except:, zero blocking time.sleep in async def
     - serve.py <= 850L with /api/voice/backends in ADMIN_WRITE_PATHS
     - release_gate.py <= 1000L with Stage 2 verify_v91_duplex_and_realtime.py + verify-duplex-policy.cjs
     - Literal route registration in voice_routes.py (/api/voice/backends GET/POST, /ws/realtime-duplex GET)
  2. SpeechBackendRegistry VRAM mutual exclusion, persistence, smart 'auto' routing & SSRF defense:
     - Default omnivoice 100% parity; switch releases old GPU backend, clears cache, persists to voice-backend.json
     - 'auto' routes short reply (<= 90 chars) to streaming_local when configured, long text / media / reading /
       recite / narration / verse to omnivoice, with GPU mutex transitions
     - SSRF validation blocks 169.254.169.254, 100.100.100.200, 0.0.0.0, fe80::1, metadata.google.internal,
       public plaintext http://8.8.8.8, file://, credentials in URL; allows loopback, RFC1918 LAN, public HTTPS
  3. pronunciation_for_backend thin format adapter sharing the 144K Mandarin lexicon
  4. HTTP /api/voice/backends & RBAC isolation (C-level GET 200 zero secrets, C-level POST 403, CS POST 200/400)
  5. RealtimeDuplexBridge (/ws/realtime-duplex) with Mock upstream:
     - Handshake session.update + ready(epoch=1), PCM16 upload forwarding, audio/caption epoch tagging
     - Upstream input_audio_buffer.speech_started & client interrupt increment monotonic output_epoch
     - Safe function_call callback + secret redaction + conversation.item.create + response.create continuation
     - C-level RBAC blocks host-only (query_calendar/list_timers) & write/unlisted tools; CS allows safe whitelist
     - Graceful offline/unconfigured fallback with zero secret leak
"""

from __future__ import annotations

import ast
import asyncio
import base64
import io
import json
from pathlib import Path
import re
import sys
import tempfile
from unittest.mock import AsyncMock, patch
import wave

import aiohttp
from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer
from pydantic import SecretStr

ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import gate_static_audit  # noqa: E402
from model_catalog import Profile  # noqa: E402
from realtime_duplex_bridge import (  # noqa: E402
    DEFAULT_REALTIME_MODEL,
    RealtimeDuplexBridge,
    allowed_realtime_tools,
    public_realtime_status,
)
import release_gate  # noqa: E402
from voice import pronunciation  # noqa: E402
from voice_backends import (  # noqa: E402
    SpeechBackendRegistry,
    pronunciation_for_backend,
    validate_streaming_tts_url,
)
from voice_output import MossSpeech  # noqa: E402
from voice_routes import install_voice_routes  # noqa: E402


FAKE_SECRET = "sk-v91-super-secret-token-9876543210abcdef"


def _check(cond: bool, msg: str) -> None:
    if not cond:
        raise AssertionError(f"CHECK FAILED: {msg}")


def _make_wav(marker: int = 1, samples: int = 240) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setparams((1, 2, 16000, 0, "NONE", ""))
        frame = (marker & 0xFF).to_bytes(1, "little") + b"\x00"
        wf.writeframes(frame * samples)
    return buf.getvalue()


def _audit_ast_hygiene(rel: str, *, forbidden_roots: set[str] | None = None) -> None:
    pf = ROOT / rel
    tree = ast.parse(pf.read_text(encoding="utf-8"), filename=str(pf))
    for node in ast.walk(tree):
        if isinstance(node, ast.ExceptHandler) and node.type is None:
            raise AssertionError(f"Bare except in {rel}:{node.lineno}")
        if forbidden_roots:
            if isinstance(node, ast.Import):
                for alias in node.names:
                    pkg = alias.name.split(".", 1)[0]
                    _check(pkg not in forbidden_roots, f"Forbidden import {alias.name} in {rel}:{node.lineno}")
            elif isinstance(node, ast.ImportFrom):
                pkg = (node.module or "").split(".", 1)[0]
                _check(pkg not in forbidden_roots, f"Forbidden from-import {node.module} in {rel}:{node.lineno}")
    visitor = gate_static_audit._AsyncSleepVisitor()
    visitor.visit(tree)
    _check(not visitor.hits, f"Blocking time.sleep in async def in {rel}: {visitor.hits}")


def test_static_architecture_and_gates() -> None:
    _audit_ast_hygiene("voice_backends.py", forbidden_roots={"brain", "core", "serve"})
    _audit_ast_hygiene("realtime_duplex_bridge.py")
    _audit_ast_hygiene("voice_output.py")
    _audit_ast_hygiene("voice_routes.py")

    leaves = release_gate.LEAF_NO_BRAIN_MODULES
    _check("voice_backends.py" in leaves, "voice_backends.py missing from LEAF_NO_BRAIN_MODULES")
    _check(len(leaves) >= 17, f"Expected >= 17 LEAF_NO_BRAIN_MODULES, got {len(leaves)}")

    serve_src = (ROOT / "serve.py").read_text(encoding="utf-8")
    serve_lines = len(serve_src.splitlines())
    _check(serve_lines <= 850, f"serve.py exceeds 850L limit: {serve_lines}L")
    _check('"/api/voice/backends"' in serve_src, 'serve.py ADMIN_WRITE_PATHS missing "/api/voice/backends"')

    rg_src = (ROOT / "release_gate.py").read_text(encoding="utf-8")
    rg_lines = len(rg_src.splitlines())
    _check(rg_lines <= 1000, f"release_gate.py exceeds 1000L limit: {rg_lines}L")
    _check("verify_v91_duplex_and_realtime.py" in rg_src, "release_gate.py missing verify_v91_duplex_and_realtime.py")
    _check("verify-duplex-policy.cjs" in rg_src, "release_gate.py missing verify-duplex-policy.cjs")

    vr_src = (ROOT / "voice_routes.py").read_text(encoding="utf-8")
    routes = set(re.findall(r"web\.(?:get|post|put|delete|patch)\(\s*r?['\"]([^'\"]+)['\"]", vr_src))
    _check("/api/voice/backends" in routes, "voice_routes.py missing literal /api/voice/backends")
    _check("/ws/realtime-duplex" in routes, "voice_routes.py missing literal /ws/realtime-duplex")

    # Enforce leaf rejection in isolated temp dir
    with tempfile.TemporaryDirectory(prefix="v91-leaf-check-") as td:
        r = Path(td)
        (r / "voice_backends.py").write_text("from brain import registry\n", encoding="utf-8")
        try:
            release_gate.audit_python_architecture(root=r, check_line_limits=False)
        except RuntimeError as exc:
            _check("voice_backends.py:1 forbidden import from 'brain'" in str(exc), str(exc))
        else:
            raise AssertionError("Expected voice_backends.py brain import rejection")


def test_ssrf_and_pronunciation_adapter() -> None:
    # Allowed URLs
    for ok_url in (
        "",
        "http://127.0.0.1:9880/tts",
        "http://localhost:9880/tts/",
        "http://[::1]:9880/tts",
        "http://192.168.1.42:9880/tts",
        "http://10.0.0.5:8080/tts",
        "https://8.8.8.8/tts",
    ):
        cleaned = validate_streaming_tts_url(ok_url)
        _check(cleaned == ok_url.rstrip("/"), f"Expected valid URL {ok_url!r}, got {cleaned!r}")

    # Resolver-backed hostname tests (public HTTPS allowed, public HTTP rejected, metadata IP rejected)
    _check(
        validate_streaming_tts_url("https://tts.example.com/speak", resolver=lambda _h: ["93.184.216.34"])
        == "https://tts.example.com/speak",
        "Public HTTPS hostname should pass",
    )
    for bad_url, resolver in (
        ("http://169.254.169.254/latest/meta-data/", None),
        ("https://169.254.169.254/latest/meta-data/", None),
        ("http://100.100.100.200/latest/meta-data/", None),
        ("http://0.0.0.0:9880/tts", None),
        ("http://[fe80::1]:9880/tts", None),
        ("http://[fd00:ec2::254]/latest/meta-data/", None),
        ("http://8.8.8.8/tts", None),
        ("http://metadata.google.internal/computeMetadata/v1/", None),
        ("https://metadata.google.internal/computeMetadata/v1/", None),
        ("file:///etc/passwd", None),
        ("ftp://127.0.0.1/tts", None),
        ("http://user:pass@127.0.0.1:9880/tts", None),
        ("http://tts.example.com/speak", lambda _h: ["93.184.216.34"]),
        ("https://rebind.example.com/speak", lambda _h: ["169.254.169.254"]),
        ("https://unresolved.invalid/speak", lambda _h: []),
    ):
        try:
            validate_streaming_tts_url(bad_url, resolver=resolver)
        except ValueError:
            pass
        else:
            raise AssertionError(f"Expected SSRF/validation rejection for {bad_url!r}")

    # Pronunciation adapter across backends sharing 144K Mandarin lexicon
    omni_out = pronunciation_for_backend("勤奋好学，电量 80%。", "omnivoice", category="reply")
    _check("勤奋HAO4学" in omni_out and "百分之八十" in omni_out, f"Unexpected omnivoice output: {omni_out}")
    _check(
        pronunciation_for_backend("银行行长", "omnivoice", category="media")
        == pronunciation.apply_pronunciations("银行行长", model="omnivoice"),
        "omnivoice adapter must match apply_pronunciations verbatim",
    )

    stream_out = pronunciation_for_backend("勤奋好学，银行行长。", "streaming_local", category="reply")
    _check("勤奋[hao4]学" in stream_out and "银[hang2][hang2][zhang3]" in stream_out, f"Bad streaming_local output: {stream_out}")

    cloud_out = pronunciation_for_backend("550W 勤奋好学，电量 80%。", "cloud_tts", category="reply")
    _check("五五零 W" in cloud_out and "百分之八十" in cloud_out and "HAO4" not in cloud_out, f"Bad cloud_tts output: {cloud_out}")


async def test_registry_vram_mutex_auto_and_persistence() -> None:
    with tempfile.TemporaryDirectory(prefix="v91-registry-") as td:
        data_dir = Path(td)
        fake_profiles = lambda: {
            "aliyun": Profile(
                "aliyun",
                "阿里云百炼",
                "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
                "qwen4-max",
                SecretStr(FAKE_SECRET),
            )
        }
        reg = SpeechBackendRegistry(data_dir, profiles_fn=fake_profiles)
        _check(reg.active == "omnivoice", f"Default backend must be omnivoice, got {reg.active}")

        released: list[str] = []
        cache_clears = [0]

        async def release_omni():
            released.append("omnivoice")

        async def release_stream():
            released.append("streaming_local")

        reg.register_release_callback("omnivoice", release_omni)
        reg.register_release_callback("streaming_local", release_stream)
        reg.register_cache_clear_callback(lambda: cache_clears.__setitem__(0, cache_clears[0] + 1))

        # Cannot switch to streaming_local without URL
        try:
            await reg.switch_backend(active="streaming_local")
        except ValueError:
            pass
        else:
            raise AssertionError("Expected rejection when switching to streaming_local without URL")

        # Mark omnivoice resident, then switch to streaming_local -> must release omnivoice & clear cache & persist
        reg.mark_gpu_resident("omnivoice")
        snap = await reg.switch_backend(
            active="streaming_local",
            streaming_url="http://127.0.0.1:9880/tts",
            has_streaming_url=True,
        )
        _check(snap["active"] == "streaming_local", f"Expected streaming_local, got {snap['active']}")
        _check("omnivoice" in released, f"Expected omnivoice VRAM release callback, got {released}")
        _check(cache_clears[0] == 1, f"Expected cache clear on switch, got {cache_clears[0]}")
        _check((data_dir / "voice-backend.json").is_file(), "voice-backend.json not persisted")
        _check(FAKE_SECRET not in json.dumps(snap, ensure_ascii=False), "Secret leaked in snapshot!")

        # Persistence reload check
        reg2 = SpeechBackendRegistry(data_dir, profiles_fn=fake_profiles)
        _check(reg2.active == "streaming_local", f"Reloaded active mismatch: {reg2.active}")
        _check(reg2.streaming_url == "http://127.0.0.1:9880/tts", f"Reloaded URL mismatch: {reg2.streaming_url}")

        # Smart 'auto' routing policy checks
        await reg.switch_backend(active="auto")
        _check(reg.resolve_backend_for("你好，今天天气不错。", "reply") == "streaming_local", "Short reply should route to streaming_local")
        _check(reg.resolve_backend_for("一" * 91, "reply") == "omnivoice", "Long reply (>90 chars) must route to omnivoice")
        for hi_fi_cat in ("reading", "recite", "narration", "media", "verse", "verse-warm"):
            _check(reg.resolve_backend_for("短句测试", hi_fi_cat) == "omnivoice", f"Category {hi_fi_cat} must route to omnivoice")

        # Verify MossSpeech + auto mode enforces strict VRAM mutex across short reply <-> long/media reply
        speech = MossSpeech(data_dir / "speech", backend_registry=reg)
        omni_unloads = [0]
        stream_unloads = [0]
        orig_unload = speech.unload_for_backend_switch

        async def track_omni_unload():
            omni_unloads[0] += 1
            await orig_unload()

        reg.register_release_callback("omnivoice", track_omni_unload)
        reg.register_release_callback("streaming_local", lambda: stream_unloads.__setitem__(0, stream_unloads[0] + 1))

        worker_calls: list[list[str]] = []
        stream_calls: list[str] = []

        async def fake_worker(req, cancel, disconnected, timeout, cancel_event=None):
            lines = list(req["lines_text"])
            worker_calls.append(lines)
            return {
                "code": 0,
                "info": {
                    "mode": "single",
                    "batch_capable": True,
                    "imports_s": 0.0,
                    "load_seconds": 0.0,
                    "generation_seconds": 0.01,
                    "load_durations_s": {},
                },
                "audios_b64": [base64.b64encode(_make_wav(marker=7)).decode("ascii") for _ in lines],
            }

        async def fake_stream_tts(text, *, category="reply", speed=1.0, timeout=20.0, http_client=None):
            stream_calls.append(text)
            return _make_wav(marker=9)

        with (
            patch.object(speech, "_start", AsyncMock()),
            patch.object(speech, "_worker_reply", fake_worker),
            patch.object(reg, "synthesize_streaming_local", fake_stream_tts),
        ):
            # 1) Short reply -> streaming_local
            wav1 = await speech.render("收到，马上处理。", lambda: False, category="reply")
            _check(wav1[:4] == b"RIFF" and len(stream_calls) == 1, "Auto short reply did not use streaming_local")
            _check(reg.resident_gpu_backend == "streaming_local", f"Expected resident streaming_local, got {reg.resident_gpu_backend}")

            # 2) Long text / verse -> must release streaming_local and switch to omnivoice
            wav2 = await speech.render("春眠不觉晓，处处闻啼鸟。", lambda: False, category="verse")
            _check(wav2[:4] == b"RIFF" and len(worker_calls) == 1, "Auto verse did not route to omnivoice")
            _check(stream_unloads[0] == 1, f"Expected streaming_local release on transition, got {stream_unloads[0]}")
            _check(reg.resident_gpu_backend == "omnivoice", f"Expected resident omnivoice, got {reg.resident_gpu_backend}")

            # 3) Next short reply -> must release omnivoice and switch back to streaming_local
            wav3 = await speech.render("好的。", lambda: False, category="reply")
            _check(wav3[:4] == b"RIFF" and len(stream_calls) == 2, "Second auto short reply did not use streaming_local")
            _check(omni_unloads[0] == 1, f"Expected omnivoice release on transition, got {omni_unloads[0]}")
            _check(reg.resident_gpu_backend == "streaming_local", f"Expected resident streaming_local, got {reg.resident_gpu_backend}")

        # Clearing streaming_url makes auto fall back to omnivoice
        await reg.switch_backend(active="auto", streaming_url="", has_streaming_url=True)
        _check(reg.resolve_backend_for("你好", "reply") == "omnivoice", "Auto without streaming_url must fall back to omnivoice")
        await speech.close()


class _FakeUpstreamWS:
    """In-memory mock upstream Realtime WebSocket for deterministic full-duplex tests."""

    def __init__(self, script_fn):
        self.sent: list[dict] = []
        self._incoming: asyncio.Queue[dict | None] = asyncio.Queue()
        self.closed = False
        self._script_fn = script_fn

    def push_event(self, event: dict) -> None:
        self._incoming.put_nowait(event)

    def end_stream(self) -> None:
        self._incoming.put_nowait(None)

    async def send_json(self, payload: dict) -> None:
        self.sent.append(payload)
        if self._script_fn is not None:
            res = self._script_fn(self, payload)
            if asyncio.iscoroutine(res):
                await res

    async def close(self) -> None:
        self.closed = True
        self._incoming.put_nowait(None)

    def __aiter__(self):
        return self

    async def __anext__(self):
        item = await self._incoming.get()
        if item is None:
            raise StopAsyncIteration
        return item


class _DummyVoice:
    async def close(self):
        return None

    async def stream_reset(self, _sid):
        return None


async def _read_json_dict(request):
    body = await request.json()
    if not isinstance(body, dict):
        raise ValueError("请求体必须是 JSON 对象。")
    return body


async def test_http_backends_and_realtime_ws_e2e() -> None:
    with tempfile.TemporaryDirectory(prefix="v91-http-ws-") as td:
        data_dir = Path(td)
        fake_profiles = lambda: {
            "aliyun": Profile(
                "aliyun",
                "阿里云百炼",
                "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
                "qwen4-max",
                SecretStr(FAKE_SECRET),
            )
        }
        empty_profiles = lambda: {
            "aliyun": Profile(
                "aliyun",
                "阿里云百炼",
                "https://dashscope.aliyuncs.com/compatible-mode/v1",
                "qwen4-max",
                SecretStr(""),
                "缺少可用凭据",
            )
        }

        rt_status = public_realtime_status(fake_profiles)
        _check(rt_status["available"] is True, f"Expected available realtime status: {rt_status}")
        _check(rt_status["model"] == DEFAULT_REALTIME_MODEL, f"Wrong model: {rt_status}")
        _check(rt_status["host"] == "token-plan.cn-beijing.maas.aliyuncs.com", f"Wrong host: {rt_status}")
        _check(FAKE_SECRET not in json.dumps(rt_status), "Secret leaked in public_realtime_status!")

        reg = SpeechBackendRegistry(data_dir, profiles_fn=fake_profiles)
        speech = MossSpeech(data_dir / "speech", backend_registry=reg)
        role_box = {"role": "C"}
        tool_invocations: list[tuple[str, dict, str]] = []
        upstream_box: dict[str, _FakeUpstreamWS] = {}
        captured_ws_urls: list[tuple[str, dict]] = []

        def fake_tool_exec(name: str, args: dict, *, role: str, owner_code: str):
            tool_invocations.append((name, args, role))
            if name == "get_time":
                return f"现在是 14:30（debug token={FAKE_SECRET}）"
            if name == "query_calendar":
                return "今天 15:00 有星环架构评审。"
            return f"ok:{name}"

        def upstream_script(ws: _FakeUpstreamWS, payload: dict) -> None:
            t = payload.get("type")
            if t == "input_audio_buffer.append":
                # Simulate initial assistant audio + caption at epoch 1
                if not any(m.get("type") == "response.cancel" for m in ws.sent):
                    ws.push_event({"type": "response.created", "response": {"id": "response-old"}})
                    ws.push_event({"type": "response.audio.delta", "response_id": "response-old",
                                   "delta": base64.b64encode(b"\x01\x02" * 80).decode("ascii")})
                    ws.push_event({"type": "response.audio_transcript.delta", "response_id": "response-old", "delta": "正在为你查询"})
                    # Trigger server VAD barge-in -> epoch increments to 2
                    ws.push_event({"type": "input_audio_buffer.speech_started"})
                    ws.push_event({"type": "response.created", "response": {"id": "response-current"}})
                    ws.push_event({"type": "response.audio_transcript.delta", "response_id": "response-old", "delta": "延迟到达的字幕"})
                    ws.push_event({"type": "response.audio_transcript.delta", "response_id": "response-current", "delta": "已切换新话题"})
                    # Trigger safe tool call + host-only tool call + forbidden write tool call
                    ws.push_event({
                        "type": "response.function_call_arguments.done",
                        "response_id": "response-current",
                        "call_id": "call_time_1",
                        "name": "get_time",
                        "arguments": json.dumps({"location": ""}),
                    })
                    ws.push_event({
                        "type": "response.function_call_arguments.done",
                        "response_id": "response-current",
                        "call_id": "call_cal_2",
                        "name": "query_calendar",
                        "arguments": json.dumps({"day": "today"}),
                    })
                    ws.push_event({
                        "type": "response.function_call_arguments.done",
                        "response_id": "response-current",
                        "call_id": "call_write_3",
                        "name": "perform_ui_action",
                        "arguments": json.dumps({"action": "invoke", "target_name": "Delete"}),
                    })

        async def mock_upstream_factory(ws_url: str, headers: dict):
            captured_ws_urls.append((ws_url, dict(headers)))
            ws = _FakeUpstreamWS(upstream_script)
            upstream_box["last"] = ws
            return ws

        @web.middleware
        async def auth_mw(request, handler):
            role = role_box["role"]
            request["moss_identity"] = {
                "code": "MOSS" if role == "CS" else "U002",
                "role": role,
                "is_admin": role == "CS",
            }
            return await handler(request)

        app = web.Application(middlewares=[auth_mw])
        rt_cfg = {"profiles_fn": fake_profiles, "use_mock": True}

        def _rt_profiles():
            return rt_cfg["profiles_fn"]()

        def _auth_check(_request):
            role = role_box["role"]
            return role_box.get("session_current", True), {"code": "MOSS" if role == "CS" else "U002", "role": role}

        app["moss_auth_check"] = _auth_check
        app["moss_realtime_profiles_fn"] = _rt_profiles
        app["moss_realtime_ws_factory"] = mock_upstream_factory
        app["moss_realtime_tool_executor"] = fake_tool_exec
        install_voice_routes(
            app,
            voice=_DummyVoice(),
            speech=speech,
            read_json_dict=_read_json_dict,
            speech_prepare=False,
            speech_mic_warm=False,
            speech_mic_warm_on_activity=False,
            speech_session_warm=False,
            can_warm_microphone=lambda: False,
            root_dir=ROOT,
        )

        try:
            async with TestServer(app) as server:
                async with TestClient(server) as client:
                    # 1. C-level GET /api/voice/backends -> 200, zero secrets, can_edit=False
                    role_box["role"] = "C"
                    r_get = await client.get("/api/voice/backends")
                    _check(r_get.status == 200, f"GET /api/voice/backends expected 200, got {r_get.status}")
                    raw_text = await r_get.text()
                    _check(FAKE_SECRET not in raw_text, "API secret leaked in GET /api/voice/backends!")
                    data_c = json.loads(raw_text)
                    _check(data_c["active"] == "omnivoice" and data_c["can_edit"] is False, f"Bad C GET payload: {data_c}")
                    _check(data_c["realtime_live"]["available"] is True, f"Expected realtime available: {data_c}")
                    _check({"omnivoice", "auto", "streaming_local", "cloud_tts"} <= {b["id"] for b in data_c["backends"]}, "Missing backends")

                    # 2. C-level POST /api/voice/backends -> 403
                    r_post_c = await client.post("/api/voice/backends", json={"active": "auto"})
                    _check(r_post_c.status == 403, f"C POST /api/voice/backends expected 403, got {r_post_c.status}")
                    err_c = await r_post_c.json()
                    _check(err_c["required_role"] == "CS", f"Bad 403 body: {err_c}")

                    # 3. CS-level POST /api/voice/backends SSRF blocked (400), valid succeeds (200)
                    role_box["role"] = "CS"
                    r_ssrf = await client.post(
                        "/api/voice/backends",
                        json={"active": "streaming_local", "streaming_url": "http://169.254.169.254/latest/meta-data/"},
                    )
                    _check(r_ssrf.status == 400, f"Expected 400 for SSRF URL, got {r_ssrf.status}")

                    r_ok = await client.post(
                        "/api/voice/backends",
                        json={"active": "auto", "streaming_url": "http://127.0.0.1:9880/tts"},
                    )
                    _check(r_ok.status == 200, f"Expected 200 for CS valid switch, got {r_ok.status}")
                    ok_body = await r_ok.json()
                    _check(ok_body["active"] == "auto" and ok_body["streaming_url"] == "http://127.0.0.1:9880/tts", f"Bad CS switch: {ok_body}")

                    # 4. Realtime LIVE WebSocket as C operator: epoch bump + RBAC blocks query_calendar & perform_ui_action
                    role_box["role"] = "C"
                    tool_invocations.clear()
                    async with client.ws_connect("/ws/realtime-duplex") as ws:
                        ready_msg = await ws.receive_json(timeout=5)
                        _check(ready_msg["type"] == "ready" and ready_msg["epoch"] == 1, f"Bad ready: {ready_msg}")
                        _check("query_calendar" not in ready_msg["tools"] and "list_timers" not in ready_msg["tools"], f"C leaked host tools: {ready_msg['tools']}")
                        _check("get_time" in ready_msg["tools"], f"C missing get_time: {ready_msg['tools']}")

                        # Verify upstream WSS URL construction
                        ws_url, ws_hdrs = captured_ws_urls[-1]
                        _check(
                            ws_url == f"wss://token-plan.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime?model={DEFAULT_REALTIME_MODEL}",
                            f"Bad upstream ws_url: {ws_url}",
                        )
                        _check(ws_hdrs.get("Authorization") == f"Bearer {FAKE_SECRET}", "Missing Bearer auth header to upstream")

                        # Send binary PCM16 chunk -> triggers mock upstream sequence
                        await ws.send_bytes(b"\x10\x00" * 320)

                        collected: list[dict] = []
                        while len(collected) < 10:
                            collected.append(await ws.receive_json(timeout=5))

                        # Verify audio & first caption at epoch 1, then speech_started -> epoch 2, then second caption at epoch 2
                        types = [(m["type"], m.get("epoch")) for m in collected]
                        _check(("audio", 1) in types, f"Missing audio@epoch1: {types}")
                        _check(("caption", 1) in types, f"Missing caption@epoch1: {types}")
                        _check(("epoch", 2) in types, f"Missing epoch@2 on speech_started: {types}")
                        _check(("caption", 2) in types, f"Missing caption@epoch2 after barge-in: {types}")
                        _check([(m.get("response_id"), m.get("delta")) for m in collected if m["type"] == "caption"]
                               == [("response-old", "正在为你查询"), ("response-current", "已切换新话题")],
                               "Caption delivery must be scoped to the response and epoch")

                        # Verify get_time executed & redacted, query_calendar RBAC-blocked, perform_ui_action not-whitelisted
                        tool_msgs = [m for m in collected if m["type"] == "tool"]
                        _check(any(m["name"] == "get_time" and m["status"] == "done" and FAKE_SECRET not in m.get("summary", "") for m in tool_msgs), f"Bad get_time tool msgs: {tool_msgs}")
                        _check(any(m["name"] == "query_calendar" and m["status"] == "blocked" and m.get("reason") == "rbac_denied" for m in tool_msgs), f"C must block query_calendar: {tool_msgs}")
                        _check(any(m["name"] == "perform_ui_action" and m["status"] == "blocked" and m.get("reason") == "not_whitelisted" for m in tool_msgs), f"Must block write tool: {tool_msgs}")
                        _check([n for n, _, _ in tool_invocations] == ["get_time"], f"Only get_time should execute for C, got {tool_invocations}")

                        # Verify upstream received conversation.item.create (redacted!) + response.create
                        up_sent = upstream_box["last"].sent
                        item_creates = [p for p in up_sent if p.get("type") == "conversation.item.create"]
                        resp_creates = [p for p in up_sent if p.get("type") == "response.create"]
                        _check(len(item_creates) == 3 and len(resp_creates) == 3, f"Expected 3 tool continuations, got items={len(item_creates)}, resp={len(resp_creates)}")
                        _check(FAKE_SECRET not in json.dumps(item_creates, ensure_ascii=False), "Secret leaked to upstream tool output!")

                        # Client interrupt increments epoch -> 3 and sends response.cancel upstream
                        await ws.send_json({"op": "interrupt"})
                        ep3 = await ws.receive_json(timeout=5)
                        _check(ep3["type"] == "epoch" and ep3["epoch"] == 3 and ep3["reason"] == "client_interrupt", f"Bad client interrupt: {ep3}")
                        await ws.send_json({"op": "close"})

                    # Verify upstream got response.cancel
                    _check(any(p.get("type") == "response.cancel" for p in upstream_box["last"].sent), "Client interrupt did not forward response.cancel")

                    # 5. Realtime LIVE WebSocket as CS admin: query_calendar executes, perform_ui_action still blocked
                    role_box["role"] = "CS"
                    tool_invocations.clear()
                    async with client.ws_connect("/ws/realtime-duplex") as ws_cs:
                        ready_cs = await ws_cs.receive_json(timeout=5)
                        _check(ready_cs["type"] == "ready" and "query_calendar" in ready_cs["tools"] and "list_timers" in ready_cs["tools"], f"CS missing host safe tools: {ready_cs}")
                        await ws_cs.send_bytes(b"\x20\x00" * 160)
                        cs_msgs = [await ws_cs.receive_json(timeout=5) for _ in range(11)]
                        _check(
                            [n for n, _, _ in tool_invocations] == ["get_time", "query_calendar"],
                            f"CS should execute get_time + query_calendar only, got {tool_invocations}",
                        )
                        _check(
                            any(m.get("type") == "tool" and m.get("name") == "perform_ui_action" and m.get("status") == "blocked" for m in cs_msgs),
                            f"CS must still block non-whitelisted write tool: {cs_msgs}",
                        )
                        await ws_cs.send_json({"op": "close"})

                    # Existing LIVE sessions must stop as soon as the shared auth check revokes them.
                    tool_invocations.clear()
                    async with client.ws_connect("/ws/realtime-duplex") as revoked:
                        _check((await revoked.receive_json(timeout=5))["type"] == "ready", "Missing CS session")
                        role_box["session_current"] = False
                        idle_close = await revoked.receive(timeout=4)
                        _check(idle_close.type is aiohttp.WSMsgType.CLOSE and idle_close.data == 1008,
                               f"Idle revoked session remained open: {idle_close}")
                        _check(not tool_invocations, "Revoked idle session executed a tool")
                    role_box["session_current"] = True

                    async with client.ws_connect("/ws/realtime-duplex") as revoked:
                        _check((await revoked.receive_json(timeout=5))["type"] == "ready", "Missing CS session")
                        upstream = upstream_box["last"]
                        upstream.push_event({"type": "response.created", "response": {"id": "pending"}})
                        _check((await revoked.receive_json(timeout=5))["type"] == "response_started", "Missing pending reply")
                        role_box["session_current"] = False
                        upstream.push_event({
                            "type": "response.function_call_arguments.done", "response_id": "pending",
                            "call_id": "pending-read", "name": "query_calendar", "arguments": "{}",
                        })
                        closed = await revoked.receive(timeout=4)
                        _check(closed.type is aiohttp.WSMsgType.CLOSE and closed.data == 1008,
                               f"Revoked connection accepted pending events: {closed}")
                        _check(not tool_invocations, "Revoked CS session executed a pending tool")
                    role_box["session_current"] = True

                    # 6. Unconfigured Aliyun credentials -> graceful error + fallback_local=True, zero crash
                    unconf_app = web.Application(middlewares=[auth_mw])
                    unconf_app["moss_realtime_profiles_fn"] = empty_profiles
                    install_voice_routes(
                        unconf_app,
                        voice=_DummyVoice(),
                        speech=speech,
                        read_json_dict=_read_json_dict,
                        speech_prepare=False,
                        speech_mic_warm=False,
                        speech_mic_warm_on_activity=False,
                        speech_session_warm=False,
                        can_warm_microphone=lambda: False,
                        root_dir=ROOT,
                    )
                    async with TestServer(unconf_app) as unconf_server:
                        async with TestClient(unconf_server) as unconf_client:
                            async with unconf_client.ws_connect("/ws/realtime-duplex") as ws_unconf:
                                err_msg = await ws_unconf.receive_json(timeout=5)
                                _check(err_msg["type"] == "error" and err_msg.get("code") == "unconfigured" and err_msg.get("fallback_local") is True, f"Bad unconfigured msg: {err_msg}")
        finally:
            await speech.close()


def main() -> None:
    test_static_architecture_and_gates()
    test_ssrf_and_pronunciation_adapter()
    asyncio.run(test_registry_vram_mutex_auto_and_persistence())
    asyncio.run(test_http_backends_and_realtime_ws_e2e())
    _check("query_calendar" in allowed_realtime_tools("CS") and "query_calendar" not in allowed_realtime_tools("C"), "RBAC helper drift")
    print("V91_DUPLEX_AND_REALTIME_OK")


if __name__ == "__main__":
    main()
