"""Offline isolated verification suite for MOSS v9.3 Slice 1:
  1. Static architecture & 25-entry FILE_LINE_LIMITS (monotonic >= / <= assertions only):
     - FILE_LINE_LIMITS >= 25 entries including brain-deck.js <= 880, voice.js <= 880,
       proactive_pulse.py <= 920, core_state_mixin.py <= 920, voice_backends.py <= 920
     - voice_backends.py stays in LEAF_NO_BRAIN_MODULES with zero brain/core/serve imports
     - AST hygiene (zero bare except / zero blocking time.sleep in async def) & release_gate Stage 2 wiring
  2. Real Smart-Turn v3.2 CPU ONNX Probe (voice_backends.py + voice_routes.py):
     - probe_backend("smart_turn") returns valid schema & latency_ms with zero path/secret leaks
     - Offloaded via asyncio.wait_for(asyncio.to_thread(...)) so event loop is never blocked and timeout degrades cleanly
     - Unavailable state returns ok=False cleanly without raising
     - HTTP POST /api/voice/backends/probe {"backend": "smart_turn"} enforces CS-only RBAC (C=403, CS=200)
  3. Cross-Device SSE voice_backend Broadcast (core_state_mixin.py + voice_routes.py):
     - state()["voice_backend"] exposes compact read-only {active, resident_gpu_backend, smart_turn_ready}
       with safe fallback when speech/registry is absent or mocked (zero secrets)
     - POST /api/voice/backends updates state["voice_backend"] and calls moss._notify(), pushing instant
       SSE state updates to both Desktop (CS) and Mobile (C) listeners without reconnect.
"""

from __future__ import annotations

import ast
import asyncio
import json
import os
from pathlib import Path
import socket
import sys
import tempfile
import threading
from types import SimpleNamespace
from unittest.mock import patch

from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer
from pydantic import SecretStr

ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from core import Moss  # noqa: E402
import gate_static_audit  # noqa: E402
from model_catalog import Profile  # noqa: E402
import release_gate  # noqa: E402
from serve import application  # noqa: E402
import voice_backends  # noqa: E402
from voice_backends import SpeechBackendRegistry, get_smart_turn_status  # noqa: E402
from voice_output import MossSpeech  # noqa: E402
from voice_routes import install_voice_routes  # noqa: E402

FAKE_SECRET = "sk-v93-smartturn-secret-token-xyz987654321"


def _check(cond: bool, msg: str) -> None:
    if not cond:
        raise AssertionError(f"CHECK FAILED: {msg}")


def _free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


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


def test_arch_limits_and_leaf_hygiene() -> None:
    limits = release_gate.FILE_LINE_LIMITS
    _check(len(limits) >= 25, f"Expected >= 25 FILE_LINE_LIMITS entries, got {len(limits)}")

    expected_bounds = {
        "fui/public/js/brain-deck.js": 880,
        "fui/public/js/voice.js": 880,
        "proactive_pulse.py": 920,
        "core_state_mixin.py": 920,
        "voice_backends.py": 920,
    }
    for rel, max_lim in expected_bounds.items():
        val = limits.get(rel)
        _check(isinstance(val, int) and 0 < val <= max_lim, f"Bad FILE_LINE_LIMITS[{rel!r}]: {val} (expected <= {max_lim})")

    for rel in ("proactive_pulse.py", "core_state_mixin.py", "voice_backends.py"):
        cnt = len((ROOT / rel).read_text(encoding="utf-8").splitlines())
        lim = limits[rel]
        _check(cnt <= lim, f"{rel} has {cnt}L > limit {lim}L")

    _check("voice_backends.py" in release_gate.LEAF_NO_BRAIN_MODULES, "voice_backends.py missing from LEAF_NO_BRAIN_MODULES")
    _audit_ast_hygiene("core_state_mixin.py")
    _audit_ast_hygiene("voice_routes.py")
    _audit_ast_hygiene("gate_static_audit.py")
    _audit_ast_hygiene("voice_backends.py", forbidden_roots={"brain", "core", "serve"})

    rg_src = (ROOT / "release_gate.py").read_text(encoding="utf-8")
    _check("verify_v93_voice_hud_and_arch.py" in rg_src, "release_gate.py Stage 2 missing verify_v93_voice_hud_and_arch.py")

    # Isolated temp-dir enforcement on new backend limits
    for rel in ("core_state_mixin.py", "voice_backends.py"):
        lim = limits[rel]
        with tempfile.TemporaryDirectory(prefix="v93-gate-lim-") as td:
            r = Path(td)
            (r / rel).write_text("# line\n" * (lim + 1), encoding="utf-8")
            try:
                release_gate.audit_python_architecture(root=r, check_line_limits=True)
            except RuntimeError as exc:
                _check(f"{rel}:{lim + 1} exceeds line limit ({lim + 1} > {lim})" in str(exc), str(exc))
            else:
                raise AssertionError(f"Expected {rel} > {lim} failure")


def _assert_smart_turn_probe_schema(payload: dict) -> None:
    _check(isinstance(payload, dict), f"Probe response must be dict: {payload}")
    _check(isinstance(payload.get("ok"), bool), f"ok must be bool: {payload}")
    _check(payload.get("backend") == "smart_turn", f"backend must be smart_turn: {payload}")
    _check(isinstance(payload.get("latency_ms"), int) and payload["latency_ms"] >= 0, f"Bad latency_ms: {payload}")
    _check(isinstance(payload.get("detail"), str) and bool(payload["detail"].strip()), f"Empty detail: {payload}")
    _check("resident_gpu_backend" in payload, f"Missing resident_gpu_backend: {payload}")
    blob = json.dumps(payload, ensure_ascii=False)
    _check(":\\" not in blob and "/" not in blob, f"Filesystem path leaked in smart_turn probe: {blob}")
    _check(FAKE_SECRET not in blob and "sk-" not in blob, f"Secret leaked in smart_turn probe: {blob}")


async def test_smart_turn_probe_and_rbac() -> None:
    fake_profiles = lambda: {
        "aliyun": Profile(
            "aliyun",
            "阿里云百炼",
            "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
            "qwen4-max",
            SecretStr(FAKE_SECRET),
        )
    }

    with tempfile.TemporaryDirectory(prefix="v93-st-probe-") as td:
        data_dir = Path(td)
        reg = SpeechBackendRegistry(data_dir, profiles_fn=fake_profiles)

        # 1. Real Smart-Turn v3.2 CPU ONNX probe on current machine
        st_status = get_smart_turn_status()
        res = await reg.probe_backend("smart_turn", timeout=3.0)
        _assert_smart_turn_probe_schema(res)
        if st_status["ready"]:
            _check(res["ok"] is True, f"Expected ok=True when Smart-Turn ONNX is ready: {res}")
            _check("ONNX ready" in res["detail"] and "0 MiB VRAM" in res["detail"], f"Bad ready detail: {res}")
        else:
            _check(res["ok"] is False, f"Expected ok=False when Smart-Turn ONNX is unavailable: {res}")

        # 2. Verify non-blocking worker-thread offload & clean timeout degradation
        ticks = [0]
        release_evt = threading.Event()

        def _slow_probe():
            release_evt.wait(timeout=1.5)
            return {"ok": True, "model": "smart-turn-v3.2-cpu", "runtime": "onnxruntime", "inference_ms": 10, "detail": "ok"}

        async def _ticker():
            for _ in range(6):
                await asyncio.sleep(0.02)
                ticks[0] += 1

        tick_task = asyncio.create_task(_ticker())
        with patch.object(voice_backends, "_probe_smart_turn_sync", side_effect=_slow_probe):
            try:
                res_to = await reg.probe_backend("smart_turn", timeout=0.15)
            finally:
                release_evt.set()
                await tick_task
        _assert_smart_turn_probe_schema(res_to)
        _check(res_to["ok"] is False and "超时" in res_to["detail"], f"Expected timeout degradation: {res_to}")
        _check(ticks[0] >= 3, f"Event loop blocked during smart_turn probe! ticks={ticks[0]}")

        # 3. Graceful unavailable fallback without raising
        with patch.object(
            voice_backends,
            "get_smart_turn_status",
            return_value={"ready": False, "model": "smart-turn-v3.2-cpu", "runtime": "unavailable"},
        ):
            res_off = await reg.probe_backend("smart_turn")
        _assert_smart_turn_probe_schema(res_off)
        _check(res_off["ok"] is False, f"Expected ok=False when unavailable: {res_off}")

        # 4. HTTP RBAC on POST /api/voice/backends/probe {"backend": "smart_turn"} + notify hook
        speech = MossSpeech(data_dir / "speech", backend_registry=reg)
        role_box = {"role": "C"}
        notify_calls: list[int] = []
        dummy_moss = SimpleNamespace(speech=None, _notify=lambda owner=None: notify_calls.append(1))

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

        @web.middleware
        async def auth_mw(request, handler):
            role = role_box["role"]
            request["moss_identity"] = {"code": "MOSS" if role == "CS" else "OP02", "role": role, "is_admin": role == "CS"}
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
            moss=dummy_moss,
        )
        _check(dummy_moss.speech is speech, "install_voice_routes should bind moss.speech for SSE snapshot sync")

        try:
            async with TestServer(app) as srv:
                async with TestClient(srv) as client:
                    # C-role -> 403
                    role_box["role"] = "C"
                    r_c = await client.post("/api/voice/backends/probe", json={"backend": "smart_turn"})
                    _check(r_c.status == 403, f"C smart_turn probe expected 403, got {r_c.status}")
                    _check((await r_c.json()).get("required_role") == "CS", "Missing required_role=CS on 403")

                    # CS-role -> 200
                    role_box["role"] = "CS"
                    r_cs = await client.post("/api/voice/backends/probe", json={"backend": "smart_turn"})
                    _check(r_cs.status == 200, f"CS smart_turn probe expected 200, got {r_cs.status}")
                    _assert_smart_turn_probe_schema(await r_cs.json())

                    # CS POST /api/voice/backends triggers moss._notify()
                    r_sw = await client.post("/api/voice/backends", json={"active": "auto"})
                    _check(r_sw.status == 200, f"CS switch expected 200, got {r_sw.status}")
                    _check(len(notify_calls) >= 1, f"Expected moss._notify() call after backend switch, got {notify_calls}")
        finally:
            await speech.close()


async def _read_next_sse_state(stream, predicate, *, timeout: float = 3.0) -> dict:
    async with asyncio.timeout(timeout):
        async for raw_line in stream:
            if raw_line.startswith(b"data: "):
                try:
                    payload = json.loads(raw_line[6:])
                except json.JSONDecodeError:
                    continue
                if isinstance(payload, dict) and "voice_backend" in payload and predicate(payload):
                    return payload
    raise AssertionError("SSE stream closed before matching state event arrived")


async def test_cross_device_sse_voice_backend_sync() -> None:
    srv_port = _free_port()
    with tempfile.TemporaryDirectory(prefix="moss-v93-sse-", ignore_cleanup_errors=True) as tmp:
        folder = Path(tmp)
        env_patch = {
            "MOSS_DATA_DIR": str(folder),
            "LOCALAPPDATA": str(folder / "profile"),
            "MOSS_PROVIDER_DIR": str(folder / "providers"),
            "MOSS_MEDIA_DB": str(folder / "media.sqlite3"),
            "MOSS_WINDOWS_REMINDERS": "0",
            "MOSS_MEM0_ENABLED": "0",
            "MOSS_SPEECH_PREPARE": "0",
            "MOSS_KEV_ENABLED": "0",
        }
        with patch.dict(os.environ, env_patch):
            moss = Moss(folder / "data", "http://127.0.0.1:19999/v1", "mock-local", prefer_cloud=False)
            stopped = asyncio.Event()
            try:
                # 1. Safe fallback when moss.speech is absent
                vb_absent = moss.state().get("voice_backend")
                _check(
                    isinstance(vb_absent, dict)
                    and vb_absent.get("active") == "omnivoice"
                    and vb_absent.get("resident_gpu_backend") is None
                    and isinstance(vb_absent.get("smart_turn_ready"), bool),
                    f"Bad fallback voice_backend when speech absent: {vb_absent}",
                )

                # 2. Safe support for mocked speech.backend_registry
                moss.speech = SimpleNamespace(
                    backend_registry=SimpleNamespace(
                        active="cloud_tts",
                        resident_gpu_backend="omnivoice",
                        smart_turn_ready=True,
                    )
                )
                vb_mock = moss.state().get("voice_backend")
                _check(
                    vb_mock == {"active": "cloud_tts", "resident_gpu_backend": "omnivoice", "smart_turn_ready": True},
                    f"Bad mocked backend_registry summary: {vb_mock}",
                )
                moss.speech = None

                # 3. Full serve.application() multi-client SSE broadcast (Desktop CS + Mobile C)
                app = application(
                    moss, lambda: "standby", folder / "data", srv_port, "v93tok", stopped,
                    fui_public=ROOT / "fui" / "public",
                )
                async with TestClient(TestServer(app, port=srv_port)) as cli:
                    origin = f"http://{cli.host}:{cli.port}"
                    r_cfg = await cli.post("/api/auth/config", json={"enabled": True, "scope": "all"}, headers={"Origin": origin})
                    _check(r_cfg.status == 200, f"auth config failed: {r_cfg.status}")

                    vs = await cli.post("/api/auth/verify", json={"code": "MOSS"}, headers={"Origin": origin})
                    cs_cookie = vs.cookies["moss_auth"].value

                    vc = await cli.post("/api/auth/verify", json={"code": "OP01"}, headers={"Origin": origin})
                    c_cookie = vc.cookies["moss_auth"].value

                    # C-role cannot mutate voice backends
                    r_c_mut = await cli.post(
                        "/api/voice/backends",
                        json={"active": "auto"},
                        headers={"Origin": origin},
                        cookies={"moss_auth": c_cookie},
                    )
                    _check(r_c_mut.status == 403, f"C POST /api/voice/backends expected 403, got {r_c_mut.status}")

                    # Open simultaneous Desktop (CS) & Mobile (C) SSE streams
                    async with (
                        cli.get("/api/events", cookies={"moss_auth": cs_cookie}) as sse_cs,
                        cli.get("/api/events", cookies={"moss_auth": c_cookie}) as sse_c,
                    ):
                        _check(sse_cs.status == 200 and sse_c.status == 200, "SSE streams failed to open")
                        init_cs, init_c = await asyncio.gather(
                            _read_next_sse_state(sse_cs.content, lambda s: s["voice_backend"].get("active") == "omnivoice"),
                            _read_next_sse_state(sse_c.content, lambda s: s["voice_backend"].get("active") == "omnivoice"),
                        )
                        _check("streaming_url" not in init_cs["voice_backend"], f"Unexpected URL field: {init_cs['voice_backend']}")
                        _check("streaming_url" not in init_c["voice_backend"], f"Unexpected URL field: {init_c['voice_backend']}")

                        # Switch backend via CS POST -> both SSE streams receive active='auto' immediately
                        r_upd = await cli.post(
                            "/api/voice/backends",
                            json={"active": "auto", "streaming_url": "http://127.0.0.1:19880/tts"},
                            headers={"Origin": origin},
                            cookies={"moss_auth": cs_cookie},
                        )
                        _check(r_upd.status == 200, f"CS POST /api/voice/backends failed: {r_upd.status}")

                        upd_cs, upd_c = await asyncio.gather(
                            _read_next_sse_state(sse_cs.content, lambda s: s["voice_backend"].get("active") == "auto"),
                            _read_next_sse_state(sse_c.content, lambda s: s["voice_backend"].get("active") == "auto"),
                        )
                        _check(upd_cs["voice_backend"]["active"] == "auto", f"Desktop SSE missed update: {upd_cs['voice_backend']}")
                        _check(upd_c["voice_backend"]["active"] == "auto", f"Mobile SSE missed update: {upd_c['voice_backend']}")
                        _check("19880" not in json.dumps(upd_c["voice_backend"]), "streaming_url leaked into SSE voice_backend!")

                        # Verify GET /api/state reflects the same updated snapshot
                        st_get = await (await cli.get("/api/state", cookies={"moss_auth": c_cookie})).json()
                        _check(st_get.get("voice_backend", {}).get("active") == "auto", f"GET /api/state stale: {st_get.get('voice_backend')}")
            finally:
                stopped.set()
                moss._notify()
                await moss.close()


def main() -> None:
    test_arch_limits_and_leaf_hygiene()
    print("[v9.3 Slice 1 1/3] 25 FILE_LINE_LIMITS, LEAF_NO_BRAIN_MODULES & AST hygiene PASS")
    asyncio.run(test_smart_turn_probe_and_rbac())
    print("[v9.3 Slice 1 2/3] Smart-Turn v3.2 CPU ONNX probe, async offload & CS RBAC PASS")
    asyncio.run(test_cross_device_sse_voice_backend_sync())
    print("[v9.3 Slice 1 3/3] Cross-device SSE voice_backend broadcast & fallback PASS")
    print("V93_VOICE_HUD_AND_ARCH_OK")


if __name__ == "__main__":
    main()
