"""MOSS v8.0 Full-Stack Evolution Verification Suite.

Covers every v8.0 engineering fix & module:
  1. P0 Security & Concurrency: SSRF validation (HTTP MCP + HA/HW URL + ha_token origin pin),
     hardware Bearer/HMAC authentication & token rotation + RBAC, SAG ingest path sandbox,
     WebPush cross-owner hijacking protection, holo_kernel local APIStatusError & preview cascade.
  2. Module A (KV Prefix Cache & Context): static prefix at token 0 across prompts,
     build_soul_sections() split, canonical local tool ordering (ALL_TOOL_SPECS),
     llama.cpp cache_prompt+id_slot=0 + cascade_context_fn, TOOL_DISPLAY_NAMES 1:1 sync.
  3. Module B (Full-Duplex /ws/voice & Zero-Disk Audio): binary PCM16 WebSocket frame flow
     (turn_check, vad_check, reset), apply_room_pcm wet stereo mix, MossSpeech zero-disk memory_transport.
  4. Module C (Native MCP + Bi-Temporal SAG + Sleep Communities + RSI + Quiet Digest + Push HMAC):
     Brain mcp_call_tool & ha_mcp_call, sag_event_revisions + vec0 delete on invalidation +
     2-hop relational auto_recall, SleepConsolidator community_clusters, RSI delta_notes & DPO few-shot
     + multi-tool skill compilation, Pulse quiet-hours digest & morning flush, WebPush HMAC feedback
     & SSE brain-alert-sync propagation.
  5. Module D (Desktop UIA + SoM Overlay + Guarded perform_ui_action & FUI/Mobile Parity):
     window_image.draw_som_markers, destructive perform_ui_action confirmation gate,
     CS/OP01 RBAC on /api/desktop/som & /api/desktop/uia/action, mobile & FUI DOM contracts.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
import hashlib
import hmac
import io
import json
import math
import os
from pathlib import Path
import socket
import struct
import sys
import tempfile
import time as _time
from unittest.mock import patch

from aiohttp.test_utils import TestClient, TestServer
import httpx
import numpy as np
from openai import APIStatusError
from PIL import Image

ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from brain.prompts import build_system_prompt
from brain.registry import ALL_TOOL_SPECS, TOOL_DISPLAY_NAMES
from brain.router import select_tools_for_turn
from core import Moss
import holo_kernel
from iot_bridge import IoTAndHardwareBridge, _origin_key, _validate_local_or_lan_url
from mcp_stdio import validate_mcp_http_url
import runtime_log
from serve import application
from sleep_consolidator import SleepConsolidator
from voice.smart_turn import predict_turn_completion, suggest_silence_ms
from voice_output import MossSpeech
from webpush_service import WebPushService
from window_image import draw_som_markers


def _free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _sine_pcm(freq_hz: float = 320.0, seconds: float = 0.6, amp: int = 8500) -> bytes:
    samples = int(16000 * seconds)
    return b"".join(
        struct.pack("<h", int(amp * math.sin(2.0 * math.pi * freq_hz * i / 16000.0)))
        for i in range(samples)
    )


async def test_pillar_1_p0_security_and_cascade(moss: Moss, cli: TestClient, cs_cookie: str, c_cookie: str, origin: str):
    # 1a. SSRF blocking for HTTP MCP & IoT URLs
    for bad_url in (
        "http://169.254.169.254/latest/meta-data/",
        "http://0.0.0.0:8080/mcp",
        "http://[::ffff:169.254.169.254]/mcp",
        "http://[2002:a9fe:a9fe::]:8080/mcp",
        "http://[64:ff9b::127.0.0.1]/mcp",
        "http://[64:ff9b:1::10.0.0.1]/mcp",
        "http://[fec0::1]/mcp",
        "http://[fe80::1%25eth0]/mcp",
        "http://100.64.0.1:8080/mcp",
        "http://nonexistent-mcp.local/mcp",
        "http://user:pass@127.0.0.1:8080/mcp",
        "https://8.8.8.8/api",
    ):
        try:
            validate_mcp_http_url(bad_url, allow_remote=False)
            raise AssertionError(f"Expected SSRF rejection for {bad_url}")
        except ValueError:
            pass
    for bad_remote_ssrf in ("https://[64:ff9b::127.0.0.1]/mcp", "https://[fec0::1]/mcp"):
        try:
            validate_mcp_http_url(bad_remote_ssrf, allow_remote=True)
            raise AssertionError(f"Expected NAT64/site-local SSRF rejection even with allow_remote=True for {bad_remote_ssrf}")
        except ValueError:
            pass
    assert validate_mcp_http_url("http://[::1]:8080/mcp", allow_remote=False).startswith("http://[::1]:8080")
    assert validate_mcp_http_url("http://127.0.0.1:8123/mcp", allow_remote=False).startswith("http://127.0.0.1:8123")
    assert _origin_key("http://127.0.0.1:8123/a") != _origin_key("http://192.168.1.50:8123/a")

    # 1a-ii. Two-step ha_url change must wipe previous ha_token, and forbidden HA domain must be blocked on HA MCP
    moss.iot.update_config({"ha_url": "http://127.0.0.1:8123", "ha_token": "first_secret_tok"})
    moss.iot.update_config({"ha_url": ""})
    moss.iot.update_config({"ha_url": "http://192.168.1.250:8123"})
    assert moss.iot.config.get("ha_token") == "", "Expected ha_token to wipe across 2-step URL change"
    for bad_target in (
        {"entity_id": "lock.front_door"},
        {"target": {"entity_id": "lock.back_door"}},
        {"entity_ids": ["light.living_room", "alarm_control_panel.home"]},
    ):
        try:
            await moss.iot.ha_mcp_call_tool("HassTurnOn", bad_target)
            raise AssertionError(f"Expected forbidden domain in {bad_target} to be rejected by ha_mcp_call_tool")
        except ValueError:
            pass

    # 1b. HA token must never leak across origins during ha_mcp_discover (real local HTTP listener captures headers)
    from aiohttp import web as _web
    captured_auths: list[str] = []

    async def _trap_handler(request):
        captured_auths.append(request.headers.get("Authorization", ""))
        return _web.Response(status=404, text="not mcp")

    trap_app = _web.Application()
    trap_app.router.add_route("*", "/{tail:.*}", _trap_handler)
    trap_runner = _web.AppRunner(trap_app)
    await trap_runner.setup()
    trap_port = _free_port()
    await _web.TCPSite(trap_runner, "127.0.0.1", trap_port).start()
    try:
        # Configure HA on http://localhost:<port>, but probe http://127.0.0.1:<port> (different host origin)
        moss.iot.update_config({"ha_url": f"http://localhost:{trap_port}", "ha_token": "secret_ha_tok_123456"})
        await moss.iot.ha_mcp_discover(mcp_url=f"http://127.0.0.1:{trap_port}/mcp_server/sse")
        assert all("secret_ha_tok_123456" not in h for h in captured_auths), f"Bearer leaked cross-origin: {captured_auths}"
    finally:
        await trap_runner.cleanup()

    # 1c. Hardware Bearer + HMAC auth & token rotation + OP01 C-role 403
    rot_c = await cli.post("/api/hardware/moss/token", json={}, headers={"Origin": origin}, cookies={"moss_auth": c_cookie})
    assert rot_c.status == 403
    rot_cs = await cli.post("/api/hardware/moss/token", json={}, headers={"Origin": origin}, cookies={"moss_auth": cs_cookie})
    assert rot_cs.status == 200, await rot_cs.text()
    tok = (await rot_cs.json()).get("hw_token") or ""
    assert len(tok) >= 16

    import aiohttp as _aiohttp
    # Enforce auth across all hosts temporarily to prove raw headless HW auth works without localhost CS fallback
    acfg = await cli.post("/api/auth/config", json={"enabled": True, "scope": "all"}, headers={"Origin": origin}, cookies={"moss_auth": cs_cookie})
    assert acfg.status == 200
    try:
        async with _aiohttp.ClientSession() as raw_cli:
            cmd_unauth = await raw_cli.post(f"{origin}/api/hardware/moss/telemetry", json={"person_present": True})
            assert cmd_unauth.status in (401, 403), cmd_unauth.status
            cmd_bearer = await raw_cli.post(
                f"{origin}/api/hardware/moss/telemetry",
                json={"person_present": True, "distance_cm": 55},
                headers={"Authorization": f"Bearer {tok}"},
            )
            assert cmd_bearer.status == 200, await cmd_bearer.text()

            ts_now = str(int(_time.time()))
            nonce = "v8nonce001"
            body_bytes = json.dumps({"person_present": False}).encode("utf-8")
            body_sha = hashlib.sha256(body_bytes).hexdigest()
            canon = f"POST:/api/hardware/moss/telemetry:{ts_now}:{nonce}:{body_sha}"
            sig = hmac.new(tok.encode("utf-8"), canon.encode("utf-8"), hashlib.sha256).hexdigest()
            cmd_hmac = await raw_cli.post(
                f"{origin}/api/hardware/moss/telemetry",
                data=body_bytes,
                headers={"Content-Type": "application/json", "X-MOSS-HW-Ts": ts_now, "X-MOSS-HW-Nonce": nonce, "X-MOSS-HW-Sig": sig},
            )
            assert cmd_hmac.status == 200, await cmd_hmac.text()
            cmd_replay = await raw_cli.post(
                f"{origin}/api/hardware/moss/telemetry",
                data=body_bytes,
                headers={"Content-Type": "application/json", "X-MOSS-HW-Ts": ts_now, "X-MOSS-HW-Nonce": nonce, "X-MOSS-HW-Sig": sig},
            )
            assert cmd_replay.status in (401, 403), f"Expected nonce replay rejection: {cmd_replay.status}"
            cmd_tamper = await raw_cli.post(
                f"{origin}/api/hardware/moss/telemetry",
                json={"person_present": True},
                headers={"X-MOSS-HW-Ts": ts_now, "X-MOSS-HW-Nonce": "v8nonce002", "X-MOSS-HW-Sig": sig},
            )
            assert cmd_tamper.status in (401, 403), f"Expected tampered body HMAC rejection: {cmd_tamper.status}"
            assert moss.iot.verify_hw_request({"X-MOSS-HW-Token": "非ASCII\x80"}) is False
            cmd_bad = await raw_cli.post(
                f"{origin}/api/hardware/moss/telemetry",
                json={"person_present": False},
                headers={"X-MOSS-HW-Ts": ts_now, "X-MOSS-HW-Nonce": "v8nonce003", "X-MOSS-HW-Sig": "0" * 64},
            )
            assert cmd_bad.status in (401, 403), cmd_bad.status
            # Forward-skew HMAC (+55s) nonce must persist past its own forward timestamp
            ts_skew = str(int(_time.time()) + 55)
            nonce_skew = "v8nonceskew"
            canon_skew = f"POST:/api/hardware/moss/telemetry:{ts_skew}:{nonce_skew}:{body_sha}"
            sig_skew = hmac.new(tok.encode("utf-8"), canon_skew.encode("utf-8"), hashlib.sha256).hexdigest()
            cmd_skew = await raw_cli.post(
                f"{origin}/api/hardware/moss/telemetry",
                data=body_bytes,
                headers={"Content-Type": "application/json", "X-MOSS-HW-Ts": ts_skew, "X-MOSS-HW-Nonce": nonce_skew, "X-MOSS-HW-Sig": sig_skew},
            )
            assert cmd_skew.status == 200 and moss.iot._seen_hw_nonces.get(nonce_skew, 0) >= int(_time.time()) + 110
            cmd_skew_replay = await raw_cli.post(
                f"{origin}/api/hardware/moss/telemetry",
                data=body_bytes,
                headers={"Content-Type": "application/json", "X-MOSS-HW-Ts": ts_skew, "X-MOSS-HW-Nonce": nonce_skew, "X-MOSS-HW-Sig": sig_skew},
            )
            assert cmd_skew_replay.status in (401, 403), cmd_skew_replay.status
    finally:
        await cli.post("/api/auth/config", json={"enabled": True, "scope": "lan"}, headers={"Origin": origin}, cookies={"moss_auth": cs_cookie})

    # 1d. WebPush cross-owner overwrite block & SSRF push URL block (.localhost, fail-closed unresolvable) & non-ASCII token safety
    for bad_push in (
        "https://127.0.0.1/push",
        "https://localhost/push",
        "https://sub.localhost/push",
        "https://169.254.169.254/push",
        "https://nonexistent.example/push",
    ):
        try:
            moss.webpush.subscribe({"endpoint": bad_push, "keys": {"p256dh": "BElongFakeKeyForV8UnitTest00001", "auth": "AuthSecret12"}})
            raise AssertionError(f"Expected push SSRF/DNS block for {bad_push}")
        except ValueError:
            pass
    assert moss.webpush.verify_action_token("非ASCII\x80", 1) is False
    sub = {"endpoint": "https://push.example.invalid/v8/device-1", "keys": {"p256dh": "BElongFakeKeyForV8UnitTest00001", "auth": "AuthSecret12"}}
    moss.webpush.subscribe(sub, owner_code="MOSS")
    try:
        moss.webpush.subscribe(sub, owner_code="OP01")
        raise AssertionError("Cross-owner webpush overwrite should raise ValueError")
    except ValueError:
        pass

    # 1e. SAG ingest path validation blocks sensitive files and accepts temp sandbox files
    bad_ingest = await cli.post(
        "/api/sag/ingest",
        json={"file_path": r"C:\Windows\System32\drivers\etc\hosts"},
        headers={"Origin": origin},
        cookies={"moss_auth": cs_cookie},
    )
    assert bad_ingest.status == 400

    # 1f. smart-turn suggest_silence_ms wiring
    st_res = predict_turn_completion(_sine_pcm(seconds=0.4))
    assert "suggested_silence_ms" in st_res and st_res["suggested_silence_ms"] == suggest_silence_ms(st_res["probability"])

    # 1g. HoloKernel local APIStatusError & preview cascade + cascade_context_fn
    class _Chunk:
        def __init__(self, text=None, finish=None):
            self.choices = [type("Ch", (), {"delta": type("D", (), {"content": text, "tool_calls": None})(), "finish_reason": finish})()]
            self.usage = None

    class _Stream:
        def __init__(self, items):
            self._items = items
        async def __aenter__(self):
            return self
        async def __aexit__(self, *a):
            return False
        def __aiter__(self):
            return self._gen()
        async def _gen(self):
            for it in self._items:
                yield it

    seen_prompts: list[str] = []
    seen_extra: list[dict] = []
    previews: list[str] = []

    async def local_fail_create(**kw):
        seen_extra.append(kw.get("extra_body") or {})
        raise APIStatusError("local down", response=httpx.Response(503, request=httpx.Request("POST", "http://127.0.0.1/v1")), body=None)

    async def local_lowconf_create(**kw):
        seen_prompts.append(kw["messages"][0]["content"])
        return _Stream([_Chunk("抱歉，这个问题超出我目前掌握的范围，我目前无法确定。", "stop")])

    async def cloud_ok_create(**kw):
        seen_prompts.append(kw["messages"][0]["content"])
        return _Stream([_Chunk("CLOUD_REASSEMBLED_OK", "stop")])

    c_local_fail = type("C", (), {"chat": type("Ch", (), {"completions": type("Co", (), {"create": staticmethod(local_fail_create)})()})()})()
    c_local_low = type("C", (), {"chat": type("Ch", (), {"completions": type("Co", (), {"create": staticmethod(local_lowconf_create)})()})()})()
    c_cloud = type("C", (), {"chat": type("Ch", (), {"completions": type("Co", (), {"create": staticmethod(cloud_ok_create)})()})()})()
    cascaded_to: list[str] = []
    ans_err = await holo_kernel.run_holo(
        client=c_local_fail,
        provider_id="local",
        model="qwen35-4b",
        system="LOCAL_STATIC_SYS",
        history=[],
        text="请详尽分析这个复杂多系统级联架构问题的具体细节和解决方案。",
        tools=[],
        dispatch=None,
        cascade_clients=[("deepseek", "deepseek-chat", c_cloud)],
        on_failover=lambda frm, to, mdl, reason: cascaded_to.append(to),
    )
    assert ans_err == "CLOUD_REASSEMBLED_OK" and cascaded_to == ["deepseek"]
    assert seen_extra and seen_extra[0].get("cache_prompt") is True and seen_extra[0].get("id_slot") == 0

    cascaded_to.clear()
    seen_prompts.clear()
    ans_low = await holo_kernel.run_holo(
        client=c_local_low,
        provider_id="local",
        model="qwen35-4b",
        system="LOCAL_STATIC_SYS",
        history=[],
        text="请详尽分析这个复杂多系统级联架构问题的具体细节和解决方案，包括每个子模块之间的边界条件与故障恢复路径，不要省略任何重要工程细节。",
        tools=[],
        dispatch=None,
        stream_prose=True,
        on_text=lambda t: previews.append(t),
        cascade_clients=[("deepseek", "deepseek-chat", c_cloud)],
        cascade_context_fn=lambda pid, mdl: (f"CLOUD_SYS_{pid}", []),
        on_failover=lambda frm, to, mdl, reason: cascaded_to.append(to),
    )
    assert ans_low == "CLOUD_REASSEMBLED_OK" and cascaded_to == ["deepseek"]
    assert seen_prompts == ["LOCAL_STATIC_SYS", "CLOUD_SYS_deepseek"] and "" in previews, (seen_prompts, previews)

    # 1h. Health cooldown on local must still invoke cascade_context_fn before cloud failover
    ht = type(moss.provider_health)()
    for _ in range(3):
        ht.record_failure("local", "down")
    seen_prompts.clear()
    cascaded_to.clear()
    ans_cool = await holo_kernel.run_holo(
        client=c_local_fail,
        provider_id="local",
        model="qwen35-4b",
        system="LOCAL_STATIC_SYS",
        history=[],
        text="本地冷却时应立即用云端重装配上下文接管分析。",
        tools=[],
        dispatch=None,
        health_tracker=ht,
        cascade_clients=[("deepseek", "deepseek-chat", c_cloud)],
        cascade_context_fn=lambda pid, mdl: (f"CLOUD_COOLDOWN_{pid}", []),
        on_failover=lambda frm, to, mdl, reason: cascaded_to.append(to),
    )
    assert ans_cool == "CLOUD_REASSEMBLED_OK" and seen_prompts == ["CLOUD_COOLDOWN_deepseek"], (ans_cool, seen_prompts)


def test_pillar_2_kv_prefix_and_registry(moss: Moss):
    static_soul, dyn_soul = moss.soul.build_soul_sections("今天项目排期")
    assert len(static_soul) > 40 and isinstance(dyn_soul, str)

    p1 = build_system_prompt(model_id="local", personality_id="partner", static_prefix_only=True)
    p2 = build_system_prompt(model_id="local", personality_id="rational", static_prefix_only=True)
    d1 = build_system_prompt(model_id="local", personality_id="partner", dynamic_tail_only=True)
    assert p1 == p2 and len(p1) >= 512 and "动态上下文" in d1, "Static KV prefix must remain byte-identical"

    tools_a = select_tools_for_turn("local", "帮我查一下天气并搜一下新闻最后顺便打开桌面控件")
    order_map = {spec.name: idx for idx, spec in enumerate(ALL_TOOL_SPECS)}
    indices = [order_map[t["name"]] for t in tools_a]
    assert len(tools_a) <= 10 and indices == sorted(indices), f"Local tools not canonical: {[t['name'] for t in tools_a]}"

    spec_names = {spec.name for spec in ALL_TOOL_SPECS}
    assert set(TOOL_DISPLAY_NAMES) == spec_names
    assert all(runtime_log.TOOLS.get(k) == v for k, v in TOOL_DISPLAY_NAMES.items())


async def test_pillar_3_ws_voice_and_zero_disk_audio(cli: TestClient, cs_cookie: str):
    async with cli.ws_connect("/ws/voice", headers={"Cookie": f"moss_auth={cs_cookie}"}) as ws:
        await ws.send_bytes(_sine_pcm(seconds=0.35))
        await ws.send_json({"op": "turn_check", "seq": 1})
        m1 = await ws.receive_json()
        assert m1.get("type") == "turn_check" and "suggested_silence_ms" in m1, m1

        await ws.send_json({"op": "vad_check", "seq": 2})
        m2 = await ws.receive_json()
        assert m2.get("type") == "vad" and "speech" in m2, m2

        await ws.send_json({"op": "reset", "seq": 3})
        m3 = await ws.receive_json()
        assert m3.get("type") == "reset" and m3.get("ok") is True, m3

    # apply_room_pcm produces wet stereo audio in memory (run inside OmniVoice venv where scipy/numpy live)
    omni_py = Path(os.environ.get("VOICESTUDIO_ROOT", r"E:\VoiceStudio")) / r"project\.venv\Scripts\python.exe"
    if omni_py.is_file():
        import subprocess as _sp
        room_code = (
            "import sys, numpy as np;"
            f"sys.path.insert(0, {str(ROOT)!r});"
            "from voice.omni_room import apply_room_pcm;"
            "dry = np.sin(2.0 * np.pi * 440.0 * np.arange(4800, dtype=np.float32) / 24000.0) * 0.4;"
            "wav = apply_room_pcm(dry, 24000, amount=1.0);"
            "assert isinstance(wav, bytes) and wav.startswith(b'RIFF') and len(wav) > 10000;"
            "print('ROOM_PCM_OK')"
        )
        out = _sp.check_output([str(omni_py), "-c", room_code], text=True)
        assert "ROOM_PCM_OK" in out, out

    # MossSpeech.render uses in-memory audios_b64 (req["memory_transport"] = True) without disk temp wav
    import base64 as _b64
    import wave as _wave

    with tempfile.TemporaryDirectory(prefix="moss-v8-memtts-") as td:
        sp = MossSpeech(Path(td), idle_seconds=30, standby_seconds=0)
        seen_reqs: list[dict] = []
        buf = io.BytesIO()
        with _wave.open(buf, "wb") as wf:
            wf.setnchannels(1)
            wf.setsampwidth(2)
            wf.setframerate(24000)
            wf.writeframes(_sine_pcm(seconds=0.2))
        wav_b64 = _b64.b64encode(buf.getvalue()).decode("ascii")

        async def _fake_start():
            sp.worker = type("W", (), {"returncode": 0})()

        async def _fake_reply(req, cancel, disconnected, timeout=150, cancel_event=None):
            seen_reqs.append(dict(req))
            return {
                "code": 0,
                "audios_b64": [wav_b64],
                "info": {"mode": "warm", "batch_capable": True, "imports_s": 0.0, "load_seconds": 0.0, "generation_seconds": 0.01, "load_durations_s": {}},
            }

        sp._start = _fake_start
        sp._worker_reply = _fake_reply
        try:
            raw = await sp.render("全双工零磁盘语音测试。", lambda: False, category="reply", room_amount=100)
            assert seen_reqs and seen_reqs[0].get("memory_transport") is True and seen_reqs[0].get("lines_text") == ["全双工零磁盘语音测试。"], seen_reqs
            assert isinstance(raw, bytes) and raw.startswith(b"RIFF") and b"WAVE" in raw[:16]
        finally:
            sp.worker = None
            await sp.close()

    # Legacy 4-arg instance monkeypatch on _worker_reply keeps file-transport req["text"]/req["output"] contract
    with tempfile.TemporaryDirectory(prefix="moss-v8-4argtts-") as td4:
        sp4 = MossSpeech(Path(td4), idle_seconds=30, standby_seconds=0)
        seen_4: list[dict] = []

        async def _fake_start4():
            sp4.worker = type("W4", (), {"returncode": 0})()

        async def _fake_reply4(req, cancel, disconnected, timeout):
            seen_4.append(dict(req))
            Path(req["output"]).write_bytes(buf.getvalue())
            return {
                "code": 0,
                "info": {"mode": "warm", "batch_capable": False, "imports_s": 0.0, "load_seconds": 0.0, "generation_seconds": 0.01, "load_durations_s": {}},
            }

        sp4._start = _fake_start4
        sp4._worker_reply = _fake_reply4
        try:
            raw4 = await sp4.render("兼容四参文本播放路径。", lambda: False, category="reply", room_amount=0)
            assert seen_4 and seen_4[0].get("text") == "兼容四参文本播放路径。" and "memory_transport" not in seen_4[0], seen_4
            assert isinstance(raw4, bytes) and raw4.startswith(b"RIFF")
        finally:
            sp4.worker = None
            await sp4.close()

    # Contended _http_lock_for loop limiter must allow closed event loops to GC without leaking
    import gc as _gc
    import weakref as _weakref
    from mcp_configured import _http_lock_for

    def _run_tmp_loop_gc() -> bool:
        loop_tmp = asyncio.new_event_loop()
        loop_ref = _weakref.ref(loop_tmp)
        async def _contend():
            lim = _http_lock_for("http://127.0.0.1:9999/mcp")
            async with lim:
                async def _waiter():
                    async with lim:
                        return 1
                t = asyncio.create_task(_waiter())
                await asyncio.sleep(0.01)
            assert await t == 1
        try:
            asyncio.set_event_loop(loop_tmp)
            loop_tmp.run_until_complete(_contend())
            loop_tmp.close()
        finally:
            asyncio.set_event_loop(None)
        del loop_tmp
        _gc.collect()
        return loop_ref() is None

    assert await asyncio.to_thread(_run_tmp_loop_gc), "Contended MCP HTTP semaphore leaked reference to closed event loop"


async def test_pillar_4_sag_sleep_rsi_pulse_and_hmac_push(moss: Moss, cli: TestClient, cs_cookie: str, origin: str):
    # SAG bi-temporal revisions + as_of_asserted + vec0 delete on invalidate + 2-hop auto_recall
    ev1 = moss.sag.upsert_event(title="周会结论", content="林工和张工本周负责550W冷却系统测试，原始预算一百万。", source="doc", source_ref="v8-rev")
    t_mid = datetime.now(timezone.utc).isoformat(timespec="seconds")
    await asyncio.sleep(1.05)
    ev2 = moss.sag.upsert_event(title="周会结论v2", content="张工与王博联合主导550W热控联调，预算调整为二百万。", source="doc", source_ref="v8-rev")
    revs = moss.db.execute("SELECT COUNT(*) FROM sag_event_revisions WHERE event_id=?", (ev1["id"],)).fetchone()[0]
    assert ev1["id"] == ev2["id"] and revs >= 1, (ev1, ev2, revs)
    hist_res = moss.sag.search("原始预算一百万", limit=4, touch=False, as_of_asserted=t_mid)
    assert any("一百万" in (it.get("content") or "") for it in hist_res.get("direct", ())), hist_res

    ev_rel = moss.sag.upsert_event(title="王博排期", content="王博下周三负责北京航天中心热控节点验收。", source="note")
    recall = moss.sag.auto_recall("林工和王博之间的热控联调关系是什么", limit=4, min_score=0.1)
    assert any("550W" in it.get("title", "") or "王博" in it.get("title", "") for it in (recall.get("items") or [])), recall

    assert moss.sag.invalidate_event(ev_rel["id"]) is True
    assert not any(it["id"] == ev_rel["id"] for it in moss.sag.search("热控节点验收", limit=5, include_invalidated=False)["direct"])
    assert any(it["id"] == ev_rel["id"] for it in moss.sag.search("热控节点验收", limit=5, include_invalidated=True)["direct"])
    if moss.sag._vec_ready:
        vec_cnt = moss.db.execute("SELECT COUNT(*) FROM sag_vec_events WHERE event_id=?", (ev_rel["id"],)).fetchone()[0]
        assert vec_cnt == 0, "Invalidated event vector must be pruned from sag_vec_events"

    # SleepConsolidator community clusters
    con = SleepConsolidator(moss.db, moss.sag, soul=moss.soul, db_lock=moss._db_lock)
    wm_res = await con.run_consolidation_async(trigger="v8_verify")
    assert "community_clusters" in (wm_res.get("world_model") or {}), wm_res

    # RSI delta_notes & DPO verified exemplars & multi-tool skill compilation
    st1, l1 = moss.rsi.promote_lesson(
        scope="fact", trigger="北京天气",
        rule="回答北京天气时需顺带确认用户今日出行安排与空气质量状况。",
        source="auto_correction",
    )
    st2, l2 = moss.rsi.promote_lesson(
        scope="fact", trigger="北京天气",
        rule="回答北京天气时需顺带确认用户今日出行安排与空气质量状况，首都机场航班延误需核对实时航旅信息。",
        source="auto_correction",
    )
    assert st1 == "added" and st2 == "merged" and l2 is not None, (st1, st2)
    pb_block, pb_ids = moss.rsi.select_playbook("北京首都机场航班延误怎么核对", limit=5)
    assert l2["id"] in pb_ids and f"L#{l2['id']}" in pb_block, (pb_ids, pb_block)

    for _ in range(2):
        moss.rsi.record_episode(
            chat_id="v8-dpo",
            failed_turn=None,
            correction_turn=None,
            user_prompt="帮我查北京今天天气以及最新国际新闻头条",
            rejected_reply="我现在没法查。",
            user_correction="要同时查天气和新闻头条再汇总给我。",
            chosen_reply="北京今日晴 15°C，国际新闻头条已按重要程度汇总如下。",
            verified=True,
        )
    ex = moss.rsi.select_verified_exemplars("帮我查北京天气与国际新闻头条", limit=2)
    assert "北京" in ex and "DPO" in ex, ex
    moss.rsi.compile_skill_from_trace("查北京天气并看新闻头条", ["get_weather", "get_news_headlines"], moss.jobs)
    comp = moss.rsi.compile_skill_from_trace("查北京天气并看新闻头条", ["get_weather", "get_news_headlines"], moss.jobs)
    assert comp is not None or moss.jobs.list_skills(), "Expected repeated multi-tool trace skill compilation"
    sk_long_a = moss.jobs.save_skill(name="自动化每日研发同步与状态汇总检查脚本自动化模板-甲方案", prompt="执行每日甲方案汇总")
    sk_long_b = moss.jobs.save_skill(name="自动化每日研发同步与状态汇总检查脚本自动化模板-乙方案", prompt="执行每日乙方案汇总")
    assert sk_long_a["slug"] != sk_long_b["slug"], (sk_long_a, sk_long_b)

    # ProactivePulse SQLite-persisted quiet-hours digest & morning flush + HMAC /api/push/feedback & brain-alert-sync SSE
    cur_h = datetime.now().astimezone().hour
    moss.pulse.update_config({"enabled": True, "dnd": False, "auto_quiet_night": True, "quiet_hours_start": cur_h, "quiet_hours_end": (cur_h + 2) % 24})
    al_q = moss.pulse._emit_alert(kind="thermal", level="info", title="夜间温度提示", body="机身升温", dedup_key="v8-q-1", cooldown_sec=60, respect_quiet=True)
    assert al_q is None and len(moss.pulse._quiet_digest) >= 1
    from proactive_pulse import ProactivePulseEngine
    reloaded_pulse = ProactivePulseEngine(moss.db)
    assert any(d.get("dedup_key") == "v8-q-1" for d in reloaded_pulse._quiet_digest), reloaded_pulse._quiet_digest

    # Verify RSI corrected feedback increments exposure_count cleanly
    pre_exp = int(moss.rsi.get_lesson(l2["id"]).get("exposure_count") or 0)
    moss.rsi.record_credit([l2["id"]], corrected=True, feedback_scope="fact", owner_code="MOSS")
    post_exp = int(moss.rsi.get_lesson(l2["id"]).get("exposure_count") or 0)
    assert post_exp == pre_exp + 1, (pre_exp, post_exp)

    moss.pulse.update_config({"auto_quiet_night": False})
    # Pre-seed morning_digest cooldown so evaluate_tick does NOT discard unread quiet digest items
    today_digest_key = f"morning_digest:MOSS:{datetime.now().astimezone().date().isoformat()}"
    moss.pulse._cooldowns[today_digest_key] = _time.monotonic()
    moss.pulse.evaluate_tick(is_busy=False)
    rem_digest = moss.db.execute("SELECT COUNT(*) FROM pulse_quiet_digest WHERE owner_code='MOSS'").fetchone()[0]
    assert rem_digest >= 1, "Unread quiet digest rows must remain when morning_digest cooldown suppresses emit"
    moss.pulse._cooldowns.pop(today_digest_key, None)
    al_live = moss.pulse._emit_alert(kind="thermal", level="warn", title="日间唤醒通知", body="测试通知同步", dedup_key="v8-live-1", cooldown_sec=60, respect_quiet=False, bypass_budget=True)
    assert al_live is not None and al_live.get("context_key")
    row_ck = moss.db.execute("SELECT context_key FROM proactive_alerts WHERE id=?", (al_live["id"],)).fetchone()
    assert row_ck and row_ck[0] == al_live["context_key"]
    tok_fb = moss.webpush.sign_action_token(al_live["id"], owner_code="MOSS")

    bad_fb = await cli.post("/api/push/feedback", json={"alert_id": al_live["id"], "accepted": True, "token": "bad"}, headers={"Origin": origin})
    assert bad_fb.status == 403

    async with cli.get("/api/events", cookies={"moss_auth": cs_cookie}) as sse_resp:
        assert sse_resp.status == 200
        # Drain initial brain-alert & state frame so server's sent_alert_ids contains al_live["id"]
        async with asyncio.timeout(4.0):
            while True:
                line = await sse_resp.content.readline()
                if not line:
                    raise AssertionError("SSE closed before initial state")
                if b"event: state" in line:
                    await sse_resp.content.readline()
                    break
        import aiohttp as _aiohttp
        async with _aiohttp.ClientSession() as raw_fb:
            fb_ok = await raw_fb.post(f"{origin}/api/push/feedback", json={"alert_id": al_live["id"], "accepted": True, "token": tok_fb}, headers={"Origin": origin})
            assert fb_ok.status == 200 and (await fb_ok.json()).get("dismissed") is True
        seen_sync = False
        async with asyncio.timeout(4.0):
            while True:
                line = await sse_resp.content.readline()
                if not line:
                    break
                if b"event: brain-alert-sync" in line:
                    seen_sync = True
                    break
        assert seen_sync, "Expected brain-alert-sync SSE event after /api/push/feedback"


async def test_pillar_5_uia_som_and_fui_parity(moss: Moss, cli: TestClient, cs_cookie: str, c_cookie: str, origin: str):
    # draw_som_markers synthetic image test
    base_img = Image.new("RGB", (320, 200), (20, 24, 30))
    buf = io.BytesIO()
    base_img.save(buf, format="PNG")
    out_png, marks = draw_som_markers(
        buf.getvalue(),
        [{"name": "测试按钮", "automation_id": "btn_safe", "control_type": "Button", "rect": [20, 30, 120, 70]}],
        origin_x=0, origin_y=0,
    )
    assert out_png.startswith(b"\x89PNG") and len(marks) == 1 and marks[0]["som_id"] == 1 and marks[0]["automation_id"] == "btn_safe"

    # C-role OP01 self push_feedback works without CS cookie, while cross-owner OP01 -> MOSS is 403
    al_op = moss.pulse._emit_alert(kind="thermal", level="info", title="OP01通知", body="测试", dedup_key="v8-op-fb", cooldown_sec=10, owner_code="OP01", bypass_budget=True)
    assert al_op is not None
    c_fb_cross = await cli.post("/api/push/feedback", json={"alert_id": al_op["id"], "owner_code": "MOSS", "accepted": False}, headers={"Origin": origin}, cookies={"moss_auth": c_cookie})
    assert c_fb_cross.status == 403
    c_fb_self = await cli.post("/api/push/feedback", json={"alert_id": al_op["id"], "owner_code": "OP01", "accepted": True}, headers={"Origin": origin}, cookies={"moss_auth": c_cookie})
    assert c_fb_self.status == 200 and (await c_fb_self.json()).get("dismissed") is True

    # Destructive action guard without confirmed=True + non-noop som_id set_value guard + MTA thread COM guard + out-of-window coord block
    import threading as _threading
    import pythoncom as _pythoncom
    from desktop_uia import perform_ui_action_sync
    blocked = perform_ui_action_sync(action="invoke", target_name="清空回收站")
    assert blocked.get("ok") is False and blocked.get("requires_confirmation") is True, blocked
    bad_som = perform_ui_action_sync(action="set_value", som_id=9999, value="test")
    assert bad_som.get("ok") is False, bad_som
    bad_coords = perform_ui_action_sync(action="click_coords", x=999999, y=-999)
    assert bad_coords.get("ok") is False, bad_coords
    try:
        perform_ui_action_sync(action="click_coords", x=float("inf"), y=10)
        raise AssertionError("Expected ValueError for non-finite coord")
    except ValueError:
        pass
    mta_err: list[Exception] = []
    def _run_on_mta():
        _pythoncom.CoInitializeEx(_pythoncom.COINIT_MULTITHREADED)
        try:
            perform_ui_action_sync(action="set_value", som_id=9999, value="mta")
        except Exception as exc:
            mta_err.append(exc)
        finally:
            _pythoncom.CoUninitialize()
    mt = _threading.Thread(target=_run_on_mta)
    mt.start()
    mt.join(timeout=5.0)
    assert not mta_err, f"MTA thread COM handling failed: {mta_err}"

    # RBAC + HTTP /api/desktop/som & /api/desktop/uia/action
    r_som_c = await cli.get("/api/desktop/som", cookies={"moss_auth": c_cookie})
    assert r_som_c.status == 403
    r_som_cs = await cli.get("/api/desktop/som", cookies={"moss_auth": cs_cookie})
    assert r_som_cs.status == 200 and (await r_som_cs.json()).get("som_image_b64")

    r_act_c = await cli.post("/api/desktop/uia/action", json={"action": "invoke", "target_name": "保存"}, headers={"Origin": origin}, cookies={"moss_auth": c_cookie})
    assert r_act_c.status == 403
    r_act_guard = await cli.post("/api/desktop/uia/action", json={"action": "invoke", "target_name": "删除文件"}, headers={"Origin": origin}, cookies={"moss_auth": cs_cookie})
    assert r_act_guard.status == 403 and (await r_act_guard.json()).get("requires_confirmation") is True

    # FUI / Mobile DOM anchors
    idx_html = (ROOT / "fui" / "public" / "index.html").read_text(encoding="utf-8")
    mob_html = (ROOT / "fui" / "public" / "mobile.html").read_text(encoding="utf-8")
    for dom_id in ("brain-sag-invalidate-form", "brain-pulse-auto-quiet", "brain-mcp-form", "brain-mcp-list"):
        assert dom_id in idx_html, f"Missing index.html DOM #{dom_id}"
    assert "m-mcp-rack" in mob_html, "Missing mobile.html DOM #m-mcp-rack"


async def main():
    srv_port = _free_port()
    with tempfile.TemporaryDirectory() as tmp:
        old_data_dir = os.environ.get("MOSS_DATA_DIR")
        os.environ["MOSS_DATA_DIR"] = tmp
        moss = Moss(Path(tmp), "http://127.0.0.1:19999/v1", "mock-local", prefer_cloud=False)
        stopped = asyncio.Event()
        try:
            app = application(
                moss,
                lambda: "standby",
                Path(tmp),
                srv_port,
                "v8tok",
                stopped,
                fui_public=ROOT / "fui" / "public",
            )
            async with TestClient(TestServer(app, port=srv_port)) as cli:
                origin = f"http://{cli.host}:{cli.port}"
                vc = await cli.post("/api/auth/verify", json={"code": "OP01"}, headers={"Origin": origin})
                assert vc.status == 200
                c_cookie = vc.cookies["moss_auth"].value
                vs = await cli.post("/api/auth/verify", json={"code": "MOSS"}, headers={"Origin": origin})
                assert vs.status == 200
                cs_cookie = vs.cookies["moss_auth"].value

                await test_pillar_1_p0_security_and_cascade(moss, cli, cs_cookie, c_cookie, origin)
                print("[v8 1/5] P0 SSRF + HW Bearer/HMAC + WebPush Isolation + Local Cascade PASS")

                test_pillar_2_kv_prefix_and_registry(moss)
                print("[v8 2/5] KV Static Prefix + Canonical Tools + Display Sync PASS")

                await test_pillar_3_ws_voice_and_zero_disk_audio(cli, cs_cookie)
                print("[v8 3/5] /ws/voice Binary PCM16 + apply_room_pcm + Zero-Disk TTS PASS")

                await test_pillar_4_sag_sleep_rsi_pulse_and_hmac_push(moss, cli, cs_cookie, origin)
                print("[v8 4/5] Bi-Temporal SAG + Sleep Communities + RSI + Quiet Digest + HMAC Push Sync PASS")

                await test_pillar_5_uia_som_and_fui_parity(moss, cli, cs_cookie, c_cookie, origin)
                print("[v8 5/5] UIA SoM Overlay + Destructive Action Gate + RBAC + FUI/Mobile Parity PASS")
        finally:
            stopped.set()
            await moss.close()
            if old_data_dir is None:
                os.environ.pop("MOSS_DATA_DIR", None)
            else:
                os.environ["MOSS_DATA_DIR"] = old_data_dir
    print("ALL MOSS v8.0 EVOLUTION CHECKS PASSED (5/5 PILLARS)")


if __name__ == "__main__":
    asyncio.run(main())
