"""Offline isolated verification suite for MOSS v9.2 Slice 1:
  1. Backend route architecture subtraction:
     - brain_cognition_routes.py exists (<= 500L) exporting install_brain_cognition_routes(app, core)
     - brain_iot_routes.py slimmed (<= 550L) and delegates Cognition routes for 100% backward compatibility
     - All Cognition + IoT routes register properly; zero bare except / blocking time.sleep
  2. Static line-limit & gate wiring (monotonic >= / <= assertions only):
     - FILE_LINE_LIMITS has >= 22 entries including brain_iot_routes.py <= 580, voice_output.py <= 980,
       fui/public/js/telemetry.js <= 780, fui/public/js/mobile/tactical-ui.js <= 780,
       fui/public/js/hud-popups.js <= 1100
     - serve.py ADMIN_WRITE_PATHS includes /api/voice/backends/probe; release_gate.py wires this suite
  3. voice_backends.py async DNS offload (v9.1 Nit 1), probe_backend(), and get_smart_turn_status():
     - Leaf module hygiene (zero brain/core/serve imports)
     - synthesize_streaming_local offloads validate_streaming_tts_url via asyncio.wait_for(asyncio.to_thread(...))
       without blocking the event loop and converts TimeoutError to clean RuntimeError
     - probe_backend covers omnivoice, auto, streaming_local (200 OK, 405->/health fallback, 302 redirect block,
       500 secret redaction, SSRF rejection on 169.254.169.254), cloud_tts, realtime_live (zero sk-* leak)
     - describe()["smart_turn"] matches {ready: bool, model: str, runtime: "onnxruntime"|"unavailable"} with zero path leak
  4. HTTP RBAC on POST /api/voice/backends/probe (C-role 403, CS-role 200/400) & GET /api/voice/backends smart_turn.
"""

from __future__ import annotations

import ast
import asyncio
import json
from pathlib import Path
import re
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
from unittest.mock import patch

from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer
from pydantic import SecretStr

ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from brain_cognition_routes import install_brain_cognition_routes  # noqa: E402
from brain_iot_routes import install_brain_iot_routes  # noqa: E402
import gate_static_audit  # noqa: E402
from model_catalog import Profile  # noqa: E402
import release_gate  # noqa: E402
from voice_backends import SpeechBackendRegistry, get_smart_turn_status  # noqa: E402
from voice_output import MossSpeech  # noqa: E402
from voice_routes import install_voice_routes  # noqa: E402

FAKE_SECRET = "sk-v92-probe-secret-token-abcdef1234567890"


def _check(cond: bool, msg: str) -> None:
    if not cond:
        raise AssertionError(f"CHECK FAILED: {msg}")


def _audit_ast_hygiene(rel: str, *, forbidden_roots: set[str] | None = None) -> ast.Module:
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
    return tree


def _collect_route_paths(app: web.Application) -> set[tuple[str, str]]:
    out: set[tuple[str, str]] = set()
    for res in app.router.resources():
        info = res.get_info()
        path = info.get("path") or info.get("formatter") or ""
        for route in res:
            out.add((route.method, path))
    return out


def test_route_split_and_static_gates() -> None:
    cog_path = ROOT / "brain_cognition_routes.py"
    iot_path = ROOT / "brain_iot_routes.py"
    _check(cog_path.is_file(), "brain_cognition_routes.py does not exist")
    _check(iot_path.is_file(), "brain_iot_routes.py does not exist")

    cog_lines = len(cog_path.read_text(encoding="utf-8").splitlines())
    iot_lines = len(iot_path.read_text(encoding="utf-8").splitlines())
    _check(cog_lines <= 500, f"brain_cognition_routes.py exceeds 500L limit: {cog_lines}L")
    _check(iot_lines <= 550, f"brain_iot_routes.py exceeds 550L limit: {iot_lines}L")

    _audit_ast_hygiene("brain_cognition_routes.py")
    _audit_ast_hygiene("brain_iot_routes.py")
    _audit_ast_hygiene("voice_routes.py")
    vb_tree = _audit_ast_hygiene("voice_backends.py", forbidden_roots={"brain", "core", "serve"})

    # Verify synthesize_streaming_local AST uses asyncio.wait_for + asyncio.to_thread + validate_streaming_tts_url
    synth_node = None
    for node in ast.walk(vb_tree):
        if isinstance(node, ast.AsyncFunctionDef) and node.name == "synthesize_streaming_local":
            synth_node = node
            break
    _check(synth_node is not None, "synthesize_streaming_local not found in voice_backends.py")
    synth_calls = {
        (n.func.attr if isinstance(n.func, ast.Attribute) else (n.func.id if isinstance(n.func, ast.Name) else ""))
        for n in ast.walk(synth_node)
        if isinstance(n, ast.Call)
    }
    _check("wait_for" in synth_calls and "to_thread" in synth_calls, f"Missing async DNS offload calls: {synth_calls}")
    _check(
        any(isinstance(n, ast.Name) and n.id == "validate_streaming_tts_url" for n in ast.walk(synth_node)),
        "synthesize_streaming_local must pass validate_streaming_tts_url to asyncio.to_thread",
    )

    # Verify direct registration via install_brain_cognition_routes(app, core)
    dummy_core = SimpleNamespace(DEFAULT_OWNER="MOSS")
    cog_app = web.Application()
    install_brain_cognition_routes(cog_app, dummy_core)
    cog_routes = _collect_route_paths(cog_app)
    expected_cognition = {
        ("GET", "/api/rsi"),
        ("POST", "/api/rsi/iterate"),
        ("POST", "/api/rsi/eval"),
        ("DELETE", "/api/rsi/lessons/{lesson_id}"),
        ("GET", "/api/sag"),
        ("POST", "/api/sag/ingest"),
        ("POST", "/api/sag/query"),
        ("POST", "/api/sag/invalidate"),
        ("GET", "/api/brain/overview"),
        ("GET", "/api/brain/traces"),
        ("POST", "/api/brain/consolidate"),
        ("GET", "/api/soul"),
        ("POST", "/api/soul/profile"),
        ("DELETE", "/api/soul/profile/{key}"),
        ("POST", "/api/soul/beliefs"),
        ("DELETE", "/api/soul/beliefs/{belief_id}"),
        ("POST", "/api/soul/distill"),
        ("GET", "/api/soul/export"),
        ("POST", "/api/proactive/config"),
        ("POST", "/api/proactive/digest/flush"),
        ("POST", "/api/proactive/bandit/reset"),
        ("POST", "/api/proactive/briefing"),
        ("POST", "/api/proactive/alerts/{alert_id}/dismiss"),
        ("GET", "/api/push/vapid-key"),
        ("POST", "/api/push/subscribe"),
        ("POST", "/api/push/unsubscribe"),
        ("POST", "/api/push/test"),
        ("POST", "/api/push/feedback"),
        ("POST", "/api/context/vision-to-sag"),
    }
    _check(expected_cognition <= cog_routes, f"Missing cognition routes: {expected_cognition - cog_routes}")

    # Verify install_brain_iot_routes registers BOTH Cognition and IoT/Hardware/Jobs/MCP/UIA routes
    full_app = web.Application()
    install_brain_iot_routes(
        full_app,
        dummy_core,
        asyncio.Event(),
        device_status=None,
        prepare_window_image=None,
        recognize_capture=None,
        image_max_json=8 * 1024 * 1024,
        window_image_provider="kimi",
        read_json_dict=None,
        lan_host_list=(),
        port=18221,
        tls_port=0,
    )
    full_routes = _collect_route_paths(full_app)
    expected_iot = {
        ("GET", "/api/mcp/servers"),
        ("POST", "/api/mcp/test"),
        ("GET", "/api/mcp/elicitations"),
        ("GET", "/api/mcp/progress"),
        ("GET", "/api/jobs"),
        ("GET", "/api/watchers"),
        ("GET", "/api/skills"),
        ("GET", "/api/routines"),
        ("GET", "/api/iot/config"),
        ("GET", "/api/ha/entities"),
        ("POST", "/api/ha/service"),
        ("GET", "/api/hardware/moss/stream"),
        ("POST", "/api/hardware/moss/command"),
        ("POST", "/api/hardware/moss/telemetry"),
        ("POST", "/api/hardware/moss/audio"),
        ("POST", "/api/iot/ha-mcp-discover"),
        ("GET", "/api/desktop/uia"),
        ("GET", "/api/desktop/som"),
        ("POST", "/api/desktop/uia/action"),
    }
    _check(expected_cognition <= full_routes, f"IoT installer missing cognition routes: {expected_cognition - full_routes}")
    _check(expected_iot <= full_routes, f"IoT installer missing IoT routes: {expected_iot - full_routes}")

    # Verify FILE_LINE_LIMITS monotonic counts & upper bounds
    limits = release_gate.FILE_LINE_LIMITS
    _check(len(limits) >= 22, f"Expected >= 22 FILE_LINE_LIMITS, got {len(limits)}")
    expected_bounds = {
        "brain_iot_routes.py": 580,
        "voice_output.py": 980,
        "fui/public/js/telemetry.js": 780,
        "fui/public/js/mobile/tactical-ui.js": 780,
        "fui/public/js/hud-popups.js": 1100,
    }
    for rel, max_lim in expected_bounds.items():
        val = limits.get(rel)
        _check(isinstance(val, int) and 0 < val <= max_lim, f"Bad FILE_LINE_LIMITS[{rel!r}]: {val} (expected <= {max_lim})")

    # Verify serve.py RBAC, voice_routes.py route literal, release_gate.py Stage 2 wiring
    serve_src = (ROOT / "serve.py").read_text(encoding="utf-8")
    _check('"/api/voice/backends/probe"' in serve_src, 'serve.py ADMIN_WRITE_PATHS missing "/api/voice/backends/probe"')
    vr_src = (ROOT / "voice_routes.py").read_text(encoding="utf-8")
    vr_routes = set(re.findall(r"web\.(?:get|post|put|delete|patch)\(\s*r?['\"]([^'\"]+)['\"]", vr_src))
    _check("/api/voice/backends/probe" in vr_routes, "voice_routes.py missing literal /api/voice/backends/probe")
    rg_src = (ROOT / "release_gate.py").read_text(encoding="utf-8")
    _check("verify_v92_arch_and_voice_probe.py" in rg_src, "release_gate.py Stage 2 missing verify_v92_arch_and_voice_probe.py")


async def test_async_dns_offload_and_smart_turn() -> None:
    # 1. Smart Turn status schema & zero path leak
    st = get_smart_turn_status()
    _check(isinstance(st, dict), f"smart_turn must be dict: {st}")
    _check(isinstance(st.get("ready"), bool), f"smart_turn.ready must be bool: {st}")
    _check(isinstance(st.get("model"), str) and st["model"].startswith("smart-turn"), f"Bad smart_turn.model: {st}")
    _check(st.get("runtime") in ("onnxruntime", "unavailable"), f"Bad smart_turn.runtime: {st}")
    st_json = json.dumps(st, ensure_ascii=False)
    _check(":\\" not in st_json and "/" not in st_json, f"Filesystem path leaked in smart_turn: {st_json}")

    with tempfile.TemporaryDirectory(prefix="v92-dns-") as td:
        # 2. Verify slow resolver runs in worker thread (does NOT block event loop) AND triggers RuntimeError on timeout
        ticks = [0]
        release_evt = threading.Event()

        def slow_resolver(_host: str) -> list[str]:
            release_evt.wait(timeout=1.5)
            return ["127.0.0.1"]

        reg = SpeechBackendRegistry(Path(td), url_resolver=slow_resolver)
        reg._streaming_url = "http://tts-slow.local:9880/tts"

        desc = reg.describe()
        _check("smart_turn" in desc and desc["smart_turn"] == st, f"describe() missing/mismatched smart_turn: {desc}")

        async def _ticker():
            for _ in range(6):
                await asyncio.sleep(0.02)
                ticks[0] += 1

        tick_task = asyncio.create_task(_ticker())
        try:
            await reg.synthesize_streaming_local("测试超时", timeout=0.18, dns_timeout=0.18)
        except RuntimeError as exc:
            _check("超时" in str(exc) or "timeout" in str(exc).lower(), f"Expected clean timeout RuntimeError, got: {exc}")
        else:
            raise AssertionError("Expected RuntimeError on slow DNS timeout")
        finally:
            release_evt.set()
            await tick_task

        _check(ticks[0] >= 3, f"Event loop was blocked during sync DNS resolution! ticks={ticks[0]}")

        # 3. Verify custom fast resolver succeeds in worker thread (different thread ID from main thread)
        resolver_threads: list[int] = []

        def tracking_resolver(_host: str) -> list[str]:
            resolver_threads.append(threading.get_ident())
            time.sleep(0.01)
            return ["127.0.0.1"]

        reg2 = SpeechBackendRegistry(Path(td), url_resolver=tracking_resolver)
        reg2._streaming_url = "http://tts-fast.local:9880/tts"
        probe_res = await reg2.probe_backend("streaming_local", timeout=0.4)
        _check(probe_res["backend"] == "streaming_local", f"Bad probe backend: {probe_res}")
        _check(
            resolver_threads and resolver_threads[0] != threading.get_ident(),
            "Expected validate_streaming_tts_url resolver to execute off the main event-loop thread",
        )


async def test_probe_backend_all_modes_and_http_rbac() -> None:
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

    # Mock local streaming TTS server covering: 200 OK, 405->/health fallback, 302 redirect, 500 secret leak
    tts_app = web.Application()
    tts_app.add_routes([
        web.get("/ok", lambda _r: web.json_response({"status": "ok"})),
        web.post("/tts-only-post", lambda _r: web.Response(status=200)),
        web.get("/health", lambda _r: web.json_response({"healthy": True})),
        web.get("/redir", lambda _r: web.HTTPFound("/ok")),
        web.get("/fail500", lambda _r: web.Response(status=500, text=f"upstream failed with {FAKE_SECRET}")),
    ])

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

    with tempfile.TemporaryDirectory(prefix="v92-probe-") as td:
        data_dir = Path(td)
        async with TestServer(tts_app) as tts_srv:
            base_tts = f"http://127.0.0.1:{tts_srv.port}"

            reg = SpeechBackendRegistry(data_dir, profiles_fn=fake_profiles)
            reg.register_status_callback("omnivoice", lambda: {"warm": True, "worker_alive": True})

            # A. Direct probe_backend checks
            p_omni = await reg.probe_backend("omnivoice")
            _check(
                p_omni["ok"] is True and p_omni["backend"] == "omnivoice"
                and isinstance(p_omni["latency_ms"], int) and p_omni.get("warm") is True
                and "resident_gpu_backend" in p_omni and isinstance(p_omni["detail"], str),
                f"Bad omnivoice probe: {p_omni}",
            )

            p_auto_omni = await reg.probe_backend("auto")
            _check(
                p_auto_omni["ok"] is True and p_auto_omni["backend"] == "auto"
                and p_auto_omni.get("resolved_backend") == "omnivoice",
                f"Bad auto->omnivoice probe: {p_auto_omni}",
            )

            p_ok = await reg.probe_backend("streaming_local", streaming_url=f"{base_tts}/ok")
            _check(p_ok["ok"] is True and p_ok["backend"] == "streaming_local" and p_ok["latency_ms"] >= 0, f"Bad /ok probe: {p_ok}")

            # POST-only /tts-only-post returns 405 on GET -> automatically falls back to /health -> 200 OK
            p_fallback = await reg.probe_backend("streaming_local", streaming_url=f"{base_tts}/tts-only-post")
            _check(p_fallback["ok"] is True, f"Expected /health fallback on 405, got: {p_fallback}")

            # 302 redirect MUST NOT be followed
            p_redir = await reg.probe_backend("streaming_local", streaming_url=f"{base_tts}/redir")
            _check(p_redir["ok"] is False and "重定向" in p_redir["detail"], f"Expected redirect rejection: {p_redir}")

            # 500 error body containing sk-* MUST be redacted
            p_err = await reg.probe_backend("streaming_local", streaming_url=f"{base_tts}/fail500")
            _check(p_err["ok"] is False and FAKE_SECRET not in json.dumps(p_err, ensure_ascii=False), f"Secret leaked in error probe: {p_err}")

            # SSRF URL MUST raise ValueError
            try:
                await reg.probe_backend("streaming_local", streaming_url="http://169.254.169.254/latest/meta-data/")
            except ValueError:
                pass
            else:
                raise AssertionError("Expected ValueError for SSRF metadata URL in probe_backend")

            # Cloud TTS & Realtime LIVE (configured vs unconfigured, zero sk-* leak)
            for bid in ("cloud_tts", "realtime_live"):
                p_cld = await reg.probe_backend(bid)
                raw_cld = json.dumps(p_cld, ensure_ascii=False)
                _check(p_cld["ok"] is True and p_cld["backend"] == bid and FAKE_SECRET not in raw_cld, f"Bad {bid} probe: {p_cld}")
                p_off = await reg.probe_backend(bid, profiles_fn=empty_profiles)
                _check(p_off["ok"] is False and p_off["backend"] == bid, f"Expected ok=False when unconfigured ({bid}): {p_off}")

            # Auto with configured streaming_url routes probe to streaming_local
            await reg.switch_backend(active="auto", streaming_url=f"{base_tts}/ok", has_streaming_url=True)
            p_auto_stream = await reg.probe_backend("auto")
            _check(
                p_auto_stream["ok"] is True and p_auto_stream["backend"] == "auto"
                and p_auto_stream.get("resolved_backend") == "streaming_local",
                f"Bad auto->streaming_local probe: {p_auto_stream}",
            )

            # B. HTTP RBAC on POST /api/voice/backends/probe & GET /api/voice/backends smart_turn
            speech = MossSpeech(data_dir / "speech", backend_registry=reg)
            role_box = {"role": "C"}

            @web.middleware
            async def auth_mw(request, handler):
                role = role_box["role"]
                request["moss_identity"] = {"code": "MOSS" if role == "CS" else "U002", "role": role, "is_admin": role == "CS"}
                return await handler(request)

            app = web.Application(middlewares=[auth_mw])
            app["moss_realtime_profiles_fn"] = fake_profiles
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
                async with TestServer(app) as srv:
                    async with TestClient(srv) as client:
                        # C-role GET /api/voice/backends -> 200, includes smart_turn, zero secret leak
                        role_box["role"] = "C"
                        r_get = await client.get("/api/voice/backends")
                        _check(r_get.status == 200, f"GET /api/voice/backends expected 200, got {r_get.status}")
                        raw_get = await r_get.text()
                        _check(FAKE_SECRET not in raw_get, "Secret leaked in GET /api/voice/backends!")
                        body_get = json.loads(raw_get)
                        st_get = body_get.get("smart_turn")
                        _check(
                            isinstance(st_get, dict) and isinstance(st_get.get("ready"), bool)
                            and st_get.get("runtime") in ("onnxruntime", "unavailable"),
                            f"GET /api/voice/backends missing valid smart_turn: {body_get}",
                        )

                        # C-role POST /api/voice/backends/probe -> 403
                        r_c_probe = await client.post("/api/voice/backends/probe", json={"backend": "omnivoice"})
                        _check(r_c_probe.status == 403, f"C POST /api/voice/backends/probe expected 403, got {r_c_probe.status}")
                        err_c = await r_c_probe.json()
                        _check(err_c.get("required_role") == "CS", f"Bad C 403 body: {err_c}")

                        # CS-role POST /api/voice/backends/probe -> 200 for valid backends, 400 for invalid/SSRF
                        role_box["role"] = "CS"
                        r_cs_omni = await client.post("/api/voice/backends/probe", json={"backend": "omnivoice"})
                        _check(r_cs_omni.status == 200, f"CS omnivoice probe expected 200, got {r_cs_omni.status}")
                        d_omni = await r_cs_omni.json()
                        _check(d_omni["ok"] is True and d_omni["backend"] == "omnivoice", f"Bad CS omnivoice probe: {d_omni}")

                        r_cs_stream = await client.post(
                            "/api/voice/backends/probe",
                            json={"backend": "streaming_local", "streaming_url": f"{base_tts}/ok"},
                        )
                        _check(r_cs_stream.status == 200, f"CS streaming_local probe expected 200, got {r_cs_stream.status}")
                        d_stream = await r_cs_stream.json()
                        _check(d_stream["ok"] is True and d_stream["backend"] == "streaming_local", f"Bad CS stream probe: {d_stream}")

                        r_cs_cld = await client.post("/api/voice/backends/probe", json={"backend": "cloud_tts"})
                        _check(r_cs_cld.status == 200, f"CS cloud_tts probe expected 200, got {r_cs_cld.status}")
                        txt_cld = await r_cs_cld.text()
                        _check(FAKE_SECRET not in txt_cld, "Secret leaked in cloud_tts HTTP probe!")

                        r_cs_ssrf = await client.post(
                            "/api/voice/backends/probe",
                            json={"backend": "streaming_local", "streaming_url": "http://169.254.169.254/latest/meta-data/"},
                        )
                        _check(r_cs_ssrf.status == 400, f"SSRF probe expected 400, got {r_cs_ssrf.status}")

                        r_cs_bad = await client.post("/api/voice/backends/probe", json={"backend": "nonexistent_engine"})
                        _check(r_cs_bad.status == 400, f"Invalid backend probe expected 400, got {r_cs_bad.status}")

                        config_path = data_dir / "cpu-onnx-tts.json"
                        config_path.write_text(json.dumps({
                            "model_type": "zipvoice", "model_dir": "fixture",
                            "reference_text": "",
                        }), encoding="utf-8")
                        model_dir = data_dir / "fixture"
                        model_dir.mkdir()
                        for name in ("encoder.int8.onnx", "decoder.int8.onnx", "tokens.txt", "lexicon.txt", "vocos_24khz.onnx"):
                            (model_dir / name).touch()
                        with patch.object(reg, "_persist", side_effect=OSError("fixture write failure")):
                            failed_switch = await client.post("/api/voice/backends", json={"active": "cpu_onnx"})
                        assert failed_switch.status == 500 and reg.active == "auto"
                        assert json.loads(reg.config_path.read_text(encoding="utf-8"))["active"] == "auto"
                        switched = await client.post("/api/voice/backends", json={"active": "cpu_onnx"})
                        assert switched.status == 200 and (await switched.json())["active"] == "cpu_onnx"
                        assert SpeechBackendRegistry(data_dir).active == "cpu_onnx"

                        p_cpu = await client.post("/api/voice/backends/probe", json={"backend": "cpu_onnx"})
                        result = await p_cpu.json()
                        assert p_cpu.status == 200 and not result["ok"], result
                        assert result["code"] == "missing_reference_text" and result["vram_mib"] == 0, result
                        missing = await client.post("/api/speak", json={"text": "The meter is calibrated."})
                        result = await missing.json()
                        assert missing.status == 503 and result["code"] == "missing_reference_text", result
                        assert not result["ok"] and result.get("error"), result

                        wav = (ROOT / "static" / "music-ack.wav").read_bytes()
                        with patch.object(reg, "synthesize_cpu_onnx", return_value=wav) as synth:
                            spoken = await client.post("/api/speak", json={"text": "The meter is calibrated."})
                            assert spoken.status == 200 and spoken.headers["X-MOSS-Voice"] == "CPU-ONNX"
                            assert await spoken.read() == wav
                            batch = await client.post("/api/speak-batch", json={"texts": ["First item.", "Second item."]})
                            assert batch.status == 200 and batch.headers["X-MOSS-Synthesis"] == "cpu_onnx"
                            assert batch.headers["X-MOSS-Voice"] == "CPU-ONNX"
                            await batch.read()
                            assert synth.await_count == 3 and speech.worker is None

                        await reg.switch_backend(active="auto", streaming_url="", has_streaming_url=True)
                        with (
                            patch.object(reg, "_cpu_onnx_status", return_value={"ok": True, "model_type": "zipvoice"}),
                            patch.object(reg, "synthesize_cpu_onnx", return_value=wav) as synth,
                            patch.object(speech, "_render_many", side_effect=RuntimeError("fixture engine unavailable")),
                        ):
                            short = await client.post("/api/speak", json={"text": "Short response."})
                            assert short.status == 503 and synth.await_count == 0
                            await short.read()
                            reading = await client.post("/api/speak", json={
                                "text": "The next paragraph describes how the stage microphones are calibrated and records all measured results.",
                            })
                            assert reading.status == 200 and reading.headers["X-MOSS-Voice"] == "CPU-ONNX"
                            assert await reading.read() == wav and synth.await_count == 1

                        await reg.switch_backend(streaming_url=f"{base_tts}/ok", has_streaming_url=True)
                        pressure = {"local_gpu_llm_active": True, "free_vram_mib": 512}
                        with (
                            patch.object(reg, "_cpu_onnx_status", return_value={"ok": True, "model_type": "zipvoice"}),
                            patch.object(reg, "_routing_inputs", return_value=pressure),
                            patch.object(reg, "synthesize_cpu_onnx", return_value=wav) as synth,
                            patch.object(reg, "synthesize_streaming_local", return_value=wav) as streaming,
                            patch.object(speech, "_render_many", return_value=([wav], "single")) as omni,
                        ):
                            short = await client.post("/api/speak", json={"text": "Short response."})
                            assert short.status == 200 and short.headers["X-MOSS-Voice"] == "OmniVoice"
                            assert await short.read() == wav and synth.await_count == 0
                            assert omni.await_args.kwargs["synthesis_device"] == "cpu"
                            long = await client.post("/api/speak", json={
                                "text": "The last paragraph summarizes the inspection and describes all equipment measured during the trial.",
                            })
                            assert long.status == 200 and long.headers["X-MOSS-Voice"] == "CPU-ONNX"
                            assert await long.read() == wav and synth.await_count == omni.await_count == 1
                            streaming.assert_not_awaited()

                            await reg.switch_backend(active="omnivoice")
                            short = await client.post("/api/speak", json={"text": "Short response."})
                            assert short.status == 200 and short.headers["X-MOSS-Voice"] == "OmniVoice"
                            assert await short.read() == wav and synth.await_count == 1
                            assert omni.await_args.kwargs["synthesis_device"] == "cpu"

                            synth.side_effect = RuntimeError("fixture CPU ONNX synthesis failed")
                            reading = await client.post("/api/speak", json={"text": (
                                "The final inspection covers every sensor on deck and records the serial number of each device."
                            )})
                            assert reading.status == 200 and reading.headers["X-MOSS-Voice"] == "OmniVoice"
                            assert await reading.read() == wav and synth.await_count == 2
                            assert omni.await_args.kwargs["synthesis_device"] == "cpu"

                            pressure["free_vram_mib"] = 2400
                            normal = await client.post("/api/speak", json={"text": "Short response."})
                            assert normal.status == 200 and normal.headers["X-MOSS-Voice"] == "OmniVoice"
                            assert await normal.read() == wav
                            assert "synthesis_device" not in omni.await_args.kwargs
                            streaming.assert_not_awaited()
            finally:
                await speech.close()


def main() -> None:
    test_route_split_and_static_gates()
    asyncio.run(test_async_dns_offload_and_smart_turn())
    asyncio.run(test_probe_backend_all_modes_and_http_rbac())
    print("V92_ARCH_AND_VOICE_PROBE_OK")


if __name__ == "__main__":
    main()
