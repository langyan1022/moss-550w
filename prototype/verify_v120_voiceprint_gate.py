"""Verify CAM++ voiceprint storage, ASR gating, owner routes, and inline settings."""

from __future__ import annotations

import ast
import asyncio
import base64
from contextlib import closing
from hashlib import sha256
import io
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import RLock
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch
import wave

import numpy as np
from aiohttp import DummyCookieJar
from aiohttp.test_utils import TestClient, TestServer

from gate_static_audit import FILE_LINE_LIMITS, LEAF_NO_BRAIN_MODULES, MAX_ACTIVE_VERIFIERS
from voiceprint_gate import STRICTNESS_THRESHOLDS, VoiceprintGate, _discover_model, extract_fbank80

ROOT = Path(__file__).resolve().parent
API = "/api/voice/voiceprint"
CPU = "CPUExecutionProvider"


def tone_pcm(frequency=260, *, rate=16_000):
    time = np.arange(int(0.8 * rate)) / rate
    phase = 2 * np.pi * (frequency * time + 120 * time ** 2)
    tone = (np.sin(phase) * (0.3 + 0.08 * np.sin(2 * np.pi * 7 * time)) * 32767).astype("<i2")
    return np.pad(tone, int(0.2 * rate)).astype("<i2").tobytes()


def to_wav(pcm, *, rate=16_000, channels=1):
    target = io.BytesIO()
    with wave.open(target, "wb") as wav:
        wav.setparams((channels, 2, rate, 0, "NONE", "not compressed"))
        wav.writeframes(pcm)
    return target.getvalue()


def vector(first, second=0):
    result = np.zeros(192, dtype=np.float32)
    result[:2] = first, second
    return result


def verify_arch_and_features():
    leaf = "voiceprint_gate.py"
    factory = "fui/public/js/settings-voiceprint-panel.js"
    assert leaf in LEAF_NO_BRAIN_MODULES
    for path, implementation_limit, audit_limit in ((leaf, 340, 360), (factory, 240, 260)):
        assert len((ROOT / path).read_text(encoding="utf-8").splitlines()) <= implementation_limit, path
        assert 0 < FILE_LINE_LIMITS[path] <= audit_limit, path
    for node in ast.walk(ast.parse((ROOT / leaf).read_text(encoding="utf-8"))):
        if isinstance(node, ast.Import):
            assert all(alias.name.partition(".")[0] != "brain" for alias in node.names)
        elif isinstance(node, ast.ImportFrom):
            assert (node.module or "").partition(".")[0] != "brain"
    assert len(list(ROOT.glob("verify_*.py"))) <= MAX_ACTIVE_VERIFIERS
    release = ast.parse((ROOT / "release_gate.py").read_text(encoding="utf-8"))
    stage, = (node for node in release.body if isinstance(node, ast.FunctionDef) and node.name == "run_stage_unit")
    suite = Path(__file__).stem.removeprefix("verify_")
    assert any(isinstance(node, ast.Constant) and node.value == suite for node in ast.walk(stage))

    pcm = tone_pcm()
    features, speech_sec = extract_fbank80(pcm, is_pcm16=True)
    assert features.shape[0] == 1 and features.shape[1] > 0 and features.shape[2] == 80
    assert features.dtype == np.float32 and np.isfinite(features).all()
    assert np.allclose(features.mean(axis=1), 0, atol=2e-5)
    assert 0.7 <= speech_sec <= 0.85 < len(pcm) / 32_000, speech_sec
    assert np.allclose(extract_fbank80(to_wav(pcm))[0], features, atol=1e-5)
    stereo = np.repeat(np.frombuffer(tone_pcm(rate=8000), dtype="<i2"), 2).tobytes()
    _, resampled_speech = extract_fbank80(to_wav(stereo, rate=8000, channels=2))
    assert abs(resampled_speech - speech_sec) <= 0.02
    _, silence = extract_fbank80(bytes(32_000), is_pcm16=True)
    assert silence == 0
    print("  [OK] Leaf boundary, line caps, Stage 2 registration, PCM/WAV, CMVN, and VAD")


def verify_store():
    pcm = tone_pcm()
    embed = Mock(side_effect=[vector(4), vector(4, 3), vector(1), vector(-1), *[vector(.6, -.8)] * 3])
    with closing(sqlite3.connect(":memory:")) as db:
        gate = VoiceprintGate(db, db_lock=RLock(), embedder=embed)
        opened = gate.verify_audio(pcm, is_pcm16=True)
        assert opened == {"allowed": True, "gated": False, "reason": "open", "score": None, "threshold": 0.54}
        embed.assert_not_called()

        samples = [gate.enroll_audio(pcm, is_pcm16=True, label=f"Sample {i}") for i in range(2)]
        assert all(item["ok"] for item in samples)
        assert gate.status()["active"] and gate.status()["sample_count"] == 2
        matched = gate.verify_audio(pcm, is_pcm16=True)
        expected = round(0.65 * (1.8 / np.hypot(1.8, .6)) + 0.35, 4)
        assert matched["allowed"] and matched["reason"] == "matched" and matched["score"] == expected
        rejected = gate.verify_audio(pcm, is_pcm16=True, record_event=False)
        assert not rejected["allowed"] and rejected["reason"] == "mismatch"
        assert gate.status()["last_event"]["reason"] == "matched"
        short = gate.verify_audio(bytes(3200), is_pcm16=True)
        assert short["gated"] and not short["allowed"] and short["reason"] == "too_short" and short["score"] == 0
        assert embed.call_count == 4

        columns = [column[1] for column in db.execute("PRAGMA table_info(voiceprint_samples)")]
        assert columns == ["id", "owner_code", "label", "duration_sec", "embedding_json", "created_at", "model_sha256"]
        persisted = db.execute("SELECT embedding_json FROM voiceprint_samples ORDER BY id").fetchall()
        for (stored,), expected_vector in zip(persisted, (vector(1), vector(.8, .6)), strict=True):
            saved = np.asarray(json.loads(stored), dtype=np.float32)
            assert saved.shape == (192,) and np.allclose(saved, expected_vector)
        assert all(b"RIFF" not in line.encode("utf-8") for line in db.iterdump())

        sample_id = samples[1]["sample"]["id"]
        assert gate.delete_sample(sample_id)["sample_count"] == 1
        assert gate.delete_sample(sample_id) is None
        for name, threshold in STRICTNESS_THRESHOLDS.items():
            assert gate.configure(strictness=name)["threshold"] == threshold
            result = gate.verify_audio(pcm, is_pcm16=True)
            assert result["allowed"] == (.6 >= threshold) and result["score"] == .6
        try:
            gate.configure(strictness="invalid")
        except ValueError:
            pass
        else:
            raise AssertionError("Unknown strictness was accepted")
        assert gate.configure(enabled=False)["enabled"] is False
        assert gate.verify_audio(pcm, is_pcm16=True)["reason"] == "disabled"
        assert embed.call_count == 7
        gate.configure(enabled=True)
        with patch.dict(sys.modules, {"onnxruntime": None}):
            unavailable = VoiceprintGate(db, db_lock=RLock())
            assert not unavailable.status()["model_available"] and not unavailable.is_active()
            assert unavailable.status()["degraded"]
            assert unavailable.verify_audio(pcm, is_pcm16=True)["reason"] == "model_unavailable"
        assert gate.clear_samples()["sample_count"] == 0
        assert gate.configure(enabled=True)["active"] is False
        assert gate.verify_audio(pcm, is_pcm16=True)["reason"] == "open"
    print("  [OK] Enrollment, weighted cosine, three thresholds, preview events, deletion, and embedding-only storage")


def verify_cpu_policy(root):
    model = root / "private-model.onnx"
    model.touch()
    session = SimpleNamespace(
        get_providers=lambda: [CPU],
        get_inputs=lambda: [SimpleNamespace(name="features")],
        run=Mock(return_value=[vector(3, 4)[None, :]]),
    )
    load = Mock(return_value=session)
    with (
        closing(sqlite3.connect(":memory:")) as db,
        patch.dict(sys.modules, {"onnxruntime": SimpleNamespace(InferenceSession=load)}),
        patch.dict(os.environ, {"MOSS_VOICEPRINT_MODEL": str(model)}),
    ):
        gate = VoiceprintGate(db, db_lock=RLock())
        assert gate.verify_audio(b"", is_pcm16=True)["reason"] == "open"
        load.assert_not_called()
        status = gate.status()
        assert status["model_available"] and status["vram_mib"] == 0 and status["provider_policy"] == CPU
        assert status["model_path"] and str(model) not in status["model_path"]
        assert gate.enroll_audio(tone_pcm(), is_pcm16=True)["ok"]
        load.assert_called_once_with(str(model.resolve()), providers=[CPU])
        features = session.run.call_args.args[1]["features"]
        assert features.dtype == np.float32 and features.shape[0] == 1 and features.shape[2] == 80
    print("  [OK] Lazy CPU-only provider selection, feature input, and redacted model status")


def verify_model_recovery(root):
    module_path = root / "voiceprint_gate.py"
    model = root / "data" / "models" / "campplus-zh.onnx"
    fixture = SimpleNamespace(
        get_providers=lambda: [CPU],
        get_inputs=lambda: [SimpleNamespace(name="features")],
        run=Mock(return_value=[vector(1)[None, :]]),
    )
    load = Mock(side_effect=[OSError("Model temporarily unavailable"), fixture, fixture])
    with (
        closing(sqlite3.connect(":memory:")) as db,
        patch("voiceprint_gate.__file__", str(module_path)),
        patch.dict(os.environ, {"MOSS_VOICEPRINT_MODEL": ""}),
        patch.dict(sys.modules, {"onnxruntime": SimpleNamespace(InferenceSession=load)}),
    ):
        with db:
            db.execute("""CREATE TABLE voiceprint_samples (
                id INTEGER PRIMARY KEY AUTOINCREMENT, owner_code TEXT NOT NULL DEFAULT 'MOSS',
                label TEXT NOT NULL DEFAULT '', duration_sec REAL NOT NULL,
                embedding_json TEXT NOT NULL, created_at TEXT NOT NULL
            )""")
            db.execute("""INSERT INTO voiceprint_samples(label, duration_sec, embedding_json, created_at)
                VALUES ('legacy', 0.8, ?, '2026-01-01')""", (json.dumps(vector(1).tolist()),))
        gate = VoiceprintGate(db)
        status = gate.status()
        assert status["degraded"] and not status["model_available"] and status["samples"][0]["model_sha256"] == ""
        load.assert_not_called()
        model.parent.mkdir(parents=True)
        model.write_bytes(b"CAM++ version one")
        assert _discover_model() == model.resolve()
        assert gate.status()["degraded"]
        status = gate.status()
        digest = sha256(model.read_bytes()).hexdigest()[:16]
        assert status["active"] and not status["degraded"] and status["model_sha256"] == digest
        assert not status["model_mismatch"]
        gate.delete_sample(1)
        sample = gate.enroll_audio(tone_pcm(), is_pcm16=True)["sample"]
        assert sample["model_sha256"] == digest
        assert db.execute("SELECT model_sha256 FROM voiceprint_samples").fetchone() == (digest,)

        model.write_bytes(b"CAM++ version two")
        replacement = VoiceprintGate(db)
        status = replacement.status()
        assert status["model_mismatch"] and status["model_sha256"] != digest
        assert replacement.verify_audio(tone_pcm(), is_pcm16=True)["reason"] == "model_mismatch"
        fixture.run.assert_called_once()
    print("  [OK] Durable model location, legacy migration, lazy recovery, degraded state, and model fingerprint")


async def verify_http(root):
    from core import Moss
    from serve import application

    matched_pcm, rejected_pcm = tone_pcm(), tone_pcm(2600)
    signatures = [extract_fbank80(pcm, is_pcm16=True)[0] for pcm in (matched_pcm, rejected_pcm)]

    def embed(features):
        index = min(range(len(signatures)), key=lambda i: np.linalg.norm(features - signatures[i]))
        return vector(1 - index, index)

    voice = SimpleNamespace(
        transcribe=AsyncMock(return_value="one-shot ASR"),
        stream_chunk=AsyncMock(return_value={"buffered_bytes": len(matched_pcm)}),
        stream_commit=AsyncMock(return_value="stream ASR"),
        stream_reset=AsyncMock(),
        close=AsyncMock(),
    )
    data = root / "runtime"
    with (
        patch("core.profiles", return_value={}),
        patch("core.VoiceprintGate", side_effect=lambda *args, **kwargs: VoiceprintGate(*args, embedder=embed, **kwargs)),
    ):
        moss = Moss(data, "http://127.0.0.1:0/v1", "v120-model-fixture", prefer_cloud=False)
    try:
        with patch("serve.LocalVoice", return_value=voice):
            app = application(moss, lambda: "standby", data, 0, "verify-v120", asyncio.Event())
        upstream = LiveUpstream()
        app["moss_realtime_ws_factory"] = lambda *_args: upstream
        async with TestClient(TestServer(app), cookie_jar=DummyCookieJar()) as client:
            headers = {"Host": "127.0.0.1:0", "Origin": "http://127.0.0.1:0"}

            async def login(code, role):
                async with client.post("/api/auth/verify", headers=headers, json={"code": code}) as response:
                    payload = await response.json()
                    assert response.status == 200 and payload["role"] == role, payload
                    return response.cookies["moss_auth"].value

            owner = await login(moss.DEFAULT_OWNER, "CS")
            visitor = await login("OP19", "C")

            async def request(method, path, status=200, *, cookie=owner, extra=None, **kwargs):
                req_headers = {**headers, "Cookie": f"moss_auth={cookie}", **(extra or {})}
                async with client.request(method, path, headers=req_headers, **kwargs) as response:
                    assert response.status == status, (method, path, response.status, await response.text())
                    if response.content_type == "application/json":
                        return await response.json()
                    return await response.text()

            await verify_ui_confirmation(request, visitor)

            wav = {"data": to_wav(matched_pcm), "extra": {"Content-Type": "audio/wav"}}
            pcm = {"data": matched_pcm, "extra": {"Content-Type": "application/octet-stream"}}
            config = {"json": {"enabled": True, "strictness": "strict"}}
            routes = [
                ("GET", API, {}),
                ("POST", f"{API}/config", config),
                ("POST", f"{API}/enroll", wav),
                ("POST", f"{API}/verify", pcm),
                ("DELETE", f"{API}/samples/1", {}),
                ("DELETE", f"{API}/samples", {}),
            ]
            for method, path, args in routes:
                denied = await request(method, path, 403, cookie=visitor, **args)
                assert denied["required_role"] == "CS", denied
            assert not (await request("GET", API))["active"]
            assert (await request("POST", f"{API}/config", **config))["threshold"] == .66
            await request("POST", f"{API}/config", 400, json={"strictness": "invalid"})
            await request("POST", f"{API}/enroll", 415, json={})
            await request("POST", f"{API}/enroll", 413, data=bytes(1_572_865), extra=pcm["extra"])
            sample = await request("POST", f"{API}/enroll?label=Owner", **wav)
            assert sample["ok"] and sample["status"]["active"] and sample["sample"]["label"] == "Owner"
            await request("POST", f"{API}/enroll", **pcm)
            assert (await request("POST", f"{API}/verify", **pcm))["allowed"]
            assert (await request("POST", f"{API}/verify", **wav))["allowed"]

            def assert_rejected(payload, *, reason="mismatch", include_scores=True):
                assert payload["text"] == "" and payload["voiceprint_rejected"] is True, payload
                if include_scores:
                    assert payload["voiceprint_score"] == 0 and payload["voiceprint_threshold"] == .66, payload
                else:
                    assert "voiceprint_score" not in payload and "voiceprint_threshold" not in payload, payload
                assert payload["voiceprint_reason"] == reason, payload

            path = "/api/transcribe"
            for preview in ("1", "0"):
                assert_rejected(await request("POST", path, data=to_wav(rejected_pcm), cookie=visitor,
                                              extra={"Content-Type": "audio/wav", "X-MOSS-ASR-Preview": preview}),
                                include_scores=False)
            voice.transcribe.assert_not_awaited()
            assert (await request("POST", path, **wav))["text"] == "one-shot ASR"
            voice.transcribe.assert_awaited_once()
            assert (await request("POST", path, data=wav["data"], extra={
                **wav["extra"], "X-MOSS-ASR-Preview": "1",
            }))["voiceprint_checked"] is True

            stream = f"{path}/stream"
            sid = (await request("POST", f"{stream}/start", json={}))["session"]
            chunk = f"{stream}/chunk?session={sid}"
            commit = f"{stream}/commit"
            reset = f"{stream}/reset"
            for endpoint, args in ((chunk, pcm), (commit, {"json": {"session": sid}}), (reset, {"json": {"session": sid}})):
                await request("POST", endpoint, 403, cookie=visitor, **args)
            await request("POST", f"{stream}/chunk", 404, **pcm)
            await request("POST", commit, 404, json={})
            await request("POST", reset, 404, json={"session": "unknown"})
            voice.stream_chunk.assert_not_awaited()
            voice.stream_reset.assert_not_awaited()
            visitor_sid = (await request("POST", f"{stream}/start", cookie=visitor, json={}))["session"]
            await request("POST", f"{stream}/chunk?session={visitor_sid}", 403, **pcm)
            assert_rejected(await request("POST", commit, cookie=visitor, json={"session": visitor_sid, "preview": True}),
                            reason="too_short", include_scores=False)

            await request("POST", chunk, **{**pcm, "data": rejected_pcm})
            assert_rejected(await request("POST", commit, json={"session": sid, "preview": True}))
            assert_rejected(await request("POST", commit, json={"session": sid}))
            assert_rejected(await request("POST", commit, json={"session": sid}), reason="too_short")
            voice.stream_commit.assert_not_awaited()
            await request("POST", chunk, **pcm)
            await request("POST", f"{stream}/reset", json={"session": sid})
            assert_rejected(await request("POST", commit, json={"session": sid}), reason="too_short")
            await request("POST", chunk, **pcm)
            assert (await request("POST", commit, json={"session": sid}))["text"] == "stream ASR"
            voice.stream_commit.assert_awaited_once_with(sid, preview=False)
            voice.stream_commit.reset_mock()

            async with client.ws_connect("/ws/voice", headers={**headers, "Cookie": f"moss_auth={owner}"}) as ws:
                async def ws_commit(op, seq):
                    await ws.send_json({"op": op, "seq": seq})
                    reply = await ws.receive_json(timeout=3)
                    assert reply["seq"] == seq and reply["type"] == ("preview" if op == "preview" else "final"), reply
                    return reply

                await ws.send_bytes(rejected_pcm)
                assert_rejected(await ws_commit("preview", 1))
                assert_rejected(await ws_commit("commit", 2))
                assert_rejected(await ws_commit("commit", 3), reason="too_short")
                voice.stream_commit.assert_not_awaited()
                await ws.send_bytes(matched_pcm)
                assert (await ws_commit("commit", 4))["text"] == "stream ASR"
                voice.stream_commit.assert_awaited_once()

            async with client.ws_connect("/ws/voice", headers={**headers, "Cookie": f"moss_auth={visitor}"}) as ws:
                await ws.send_bytes(rejected_pcm)
                await ws.send_json({"op": "preview", "seq": 1})
                preview = await ws.receive_json(timeout=3)
                assert preview["seq"] == 1 and preview["type"] == "preview"
                assert_rejected(preview, include_scores=False)

            long_pcm = b"\x02\x01" * 16_000 + b"\x00\x02" * (24 * 16_000)
            with patch.object(moss.voiceprint, "verify_audio", return_value={"allowed": True, "gated": True}) as verify:
                voice.stream_chunk.reset_mock()
                for start in range(0, len(long_pcm), 320_000):
                    await request("POST", chunk, **{**pcm, "data": long_pcm[start:start + 320_000]})
                assert (await request("POST", commit, json={"session": sid}))["text"] == "stream ASR"
                verify.assert_called_once_with(long_pcm, is_pcm16=True, record_event=True)
                replay = [call.args[1] for call in voice.stream_chunk.await_args_list[3:]]
                assert replay and all(len(piece) <= 640_000 for piece in replay) and b"".join(replay) == long_pcm

            with patch("voice_routes.monotonic", return_value=1000.0) as clock:
                expiring = (await request("POST", f"{stream}/start", json={}))["session"]
                clock.return_value = 1301.0
                await request("POST", commit, 404, json={"session": expiring})

            hardware_path = "/api/hardware/moss/audio"
            hw_token = (await request("POST", "/api/hardware/moss/token", json={}))["hw_token"]
            hw = {"Content-Type": "application/octet-stream", "X-MOSS-HW-Token": hw_token}
            with (
                patch("voice.smart_turn.predict_turn_completion", return_value={"complete": True}) as turn_check,
                patch.object(moss, "message", new=AsyncMock(return_value="satellite-turn")) as submit,
            ):
                voice.transcribe.reset_mock()
                denied = await request("POST", hardware_path, cookie="", data=rejected_pcm, extra=hw)
                assert denied == {"ok": False, "voiceprint_rejected": True, "text": ""}
                turn_check.assert_not_called()
                voice.transcribe.assert_not_awaited()
                submit.assert_not_awaited()
                approved = await request("POST", hardware_path, cookie="", data=matched_pcm, extra=hw)
                assert approved["transcript"] == "one-shot ASR"
                voice.transcribe.assert_awaited_once()
                submit.assert_awaited_once_with("one-shot ASR", owner_code=moss.DEFAULT_OWNER)

            await verify_live_pre_gate(client, {**headers, "Cookie": f"moss_auth={owner}"}, upstream, moss.voiceprint)

            sample_path = f"{API}/samples/{sample['sample']['id']}"
            assert (await request("DELETE", sample_path))["sample_count"] == 1
            await request("DELETE", sample_path, 404)
            assert (await request("DELETE", f"{API}/samples"))["sample_count"] == 0
            assert (await request("POST", path, data=to_wav(rejected_pcm),
                                  extra={"Content-Type": "audio/wav"}))["text"] == "one-shot ASR"
    finally:
        await moss.close()
    print("  [OK] HTTP/WS and hardware pre-ASR gate, 25-second PCM replay, and ASR session isolation/expiry")


class LiveUpstream:
    def __init__(self):
        self.events = asyncio.Queue()
        self.events.put_nowait({"type": "session.created"})
        self.send_json = AsyncMock(side_effect=self._send)
        self.close = AsyncMock()

    def _send(self, payload):
        if payload["type"] == "session.update":
            self.events.put_nowait({"type": "session.updated"})

    def __aiter__(self):
        return self

    async def __anext__(self):
        return await self.events.get()

    def audio(self):
        return b"".join(
            base64.b64decode(call.args[0]["audio"]) for call in self.send_json.await_args_list
            if call.args[0]["type"] == "input_audio_buffer.append"
        )


async def verify_live_pre_gate(client, headers, upstream, voiceprint):
    approved_pcm = tone_pcm()[6400:25600]
    rejected_pcm = tone_pcm(2600)[6400:25600]
    with (
        patch.object(voiceprint, "is_active", return_value=True) as active,
        patch.object(voiceprint, "verify_audio", side_effect=[
            {"allowed": False, "reason": "mismatch"}, {"allowed": True, "reason": "matched"},
        ]) as verify,
    ):
        async with client.ws_connect("/ws/realtime-duplex", headers=headers) as ws:
            assert (await ws.receive_json(timeout=3))["type"] == "ready"

            async def drain():
                await ws.send_json({"op": "ping"})
                assert (await ws.receive_json(timeout=3))["type"] == "pong"

            await ws.send_bytes(rejected_pcm[:9600])
            await drain()
            assert upstream.audio() == b""
            verify.assert_not_called()
            await ws.send_json({"op": "audio", "audio": base64.b64encode(rejected_pcm[9600:]).decode("ascii")})
            assert await ws.receive_json(timeout=3) == {"type": "voiceprint_rejected", "reason": "mismatch"}
            await ws.send_bytes(rejected_pcm)
            await ws.send_json({"op": "commit"})
            await drain()
            assert [call.args[0]["type"] for call in upstream.send_json.await_args_list] == ["session.update"]
            verify.assert_called_once_with(rejected_pcm[:17600], is_pcm16=True)

            await ws.send_bytes(bytes(16000))
            await ws.send_bytes(approved_pcm[:9600])
            await drain()
            assert upstream.audio() == b""
            await ws.send_bytes(approved_pcm[9600:])
            await drain()
            assert upstream.audio() == approved_pcm
            assert verify.call_count == 2

            active.return_value = False
            await ws.send_bytes(rejected_pcm)
            await drain()
            assert upstream.audio() == approved_pcm + rejected_pcm
            assert verify.call_count == 2
    print("  [OK] LIVE buffers before verification, blocks rejected binary/JSON speech, and forwards approved bursts")


def verify_settings():
    script = """
import assert from 'node:assert/strict';
import { createSettingsVoiceprintPanel } from './fui/public/js/settings-voiceprint-panel.js';
import { MESSAGES } from './fui/public/js/i18n.js';

assert.deepEqual(Object.keys(MESSAGES.en).sort(), Object.keys(MESSAGES['zh-CN']).sort());

class Element {
  constructor() {
    this.listeners = {};
    this.children = [];
    this.dataset = {};
    this.ownerDocument = { createElement: () => new Element() };
  }
  addEventListener(type, listener) { this.listeners[type] = listener; }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  setAttribute() {}
  async emit(type, target = this) {
    await this.listeners[type]?.({ target, currentTarget: this });
    await new Promise(resolve => setImmediate(resolve));
  }
}

const api = '/api/voice/voiceprint';
const calls = [];
let strictness = 'standard';
let samples = [{ id: 17, label: 'Owner', duration_sec: 1.2, created_at: '2026-01-01T00:00:00Z' }];
const status = () => ({
  enabled: true, strictness, threshold: strictness === 'standard' ? .54 : .66,
  thresholds: { loose: .42, standard: .54, strict: .66 },
  model_available: true, active: samples.length > 0, sample_count: samples.length,
  max_samples: 8, samples, vram_mib: 0, provider_policy: 'CPUExecutionProvider', last_event: null,
});
const fetchImpl = async (url, options = {}) => {
  const method = options.method ?? 'GET';
  calls.push([method, url]);
  if (url === api + '/config') strictness = JSON.parse(options.body).strictness;
  if (url === api + '/samples/17') samples = [];
  return { ok: true, status: 200, json: async () => status() };
};
const controls = () => Object.fromEntries(
  ['status', 'enabled', 'strictness', 'enrollBtn', 'verifyBtn', 'clearBtn', 'samples', 'sampleCount', 'feedback', 'result', 'mic']
    .map(key => [key, new Element()]),
);
const findSampleDelete = el => el.dataset.vpSampleId ? el : el.children.map(findSampleDelete).find(Boolean);

const dom = controls();
let canAccess = true;
const panel = createSettingsVoiceprintPanel({
  dom, canAccess: () => canAccess, fetchImpl,
  recordAudio: async (_seconds, _signal, onMic) => {
    onMic('USB microphone');
    return new Blob([]);
  },
});
await panel.syncVisibility(true);
assert.equal(dom.strictness.value, 'standard');
assert.equal(dom.enabled.checked, true);
await dom.enrollBtn.emit('click');
assert.match(dom.mic.textContent, /USB microphone/);
assert.equal(dom.mic.hidden, false);
dom.strictness.value = 'strict';
await dom.strictness.emit('change');
assert.equal(strictness, 'strict');
const button = findSampleDelete(dom.samples);
assert.ok(button);
button.closest = () => button;
await dom.samples.emit('click', button);
assert.equal(samples.length, 0);
assert.deepEqual(calls, [['GET', api], ['POST', api + '/enroll'], ['POST', api + '/config'], ['DELETE', api + '/samples/17']]);

canAccess = false;
await panel.syncVisibility(true);
await dom.strictness.emit('change');
await dom.samples.emit('click', button);
const visitor = controls();
const visitorPanel = createSettingsVoiceprintPanel({ dom: visitor, canAccess: () => false, fetchImpl });
await visitorPanel.syncVisibility(true);
for (const key of ['enrollBtn', 'verifyBtn', 'clearBtn']) await visitor[key].emit('click');
assert.equal(calls.length, 4, 'visitor requests must remain zero');
"""
    subprocess.run(
        ["node", "--input-type=module", "-"],
        input=script, cwd=ROOT, text=True, encoding="utf-8", check=True, timeout=30,
    )
    print("  [OK] Inline settings show the capture mic, support owner actions, and keep EN/ZH parity")


def verify_live_client_cancellation():
    script = """
import assert from 'node:assert/strict';
import { createRealtimeLiveClient } from './fui/public/js/realtime-live-client.js';

const flush = () => new Promise(resolve => setImmediate(resolve));
globalThis.window = new EventTarget();
globalThis.location = { protocol: 'http:', host: 'localhost' };
globalThis.cancelAnimationFrame = () => {};
globalThis.AudioContext = class {
  state = 'running';
  createAnalyser() { return { connect() {} }; }
  async close() { this.state = 'closed'; }
};
let socket;
globalThis.WebSocket = class {
  static OPEN = 1;
  readyState = 1;
  sent = [];
  constructor() { socket = this; }
  close() { this.closed = true; }
  send(data) { this.sent.push(JSON.parse(data)); }
};
let getUserMediaCalls = 0;
let resolvePermission;
globalThis.navigator.mediaDevices = {
  enumerateDevices: async () => [{ kind: 'audioinput', deviceId: 'usb', label: 'USB microphone' }],
  getUserMedia({ audio }) {
    getUserMediaCalls += 1;
    assert.deepEqual(audio.deviceId, { exact: 'usb' });
    return new Promise(resolve => { resolvePermission = resolve; });
  },
};

const states = [];
const rejected = [];
const toolEvents = [];
const client = createRealtimeLiveClient({
  getMicDeviceId: () => 'usb', onState: info => states.push(info.state),
  onVoiceprintRejected: reason => rejected.push(reason),
  onTool: event => toolEvents.push(event.call_id),
});
const connecting = client.start();
const pendingSocket = socket;
client.stop({ reason: 'meeting_mute' });
assert.equal(await connecting, false);
assert.equal(pendingSocket.closed, true);
assert.equal(getUserMediaCalls, 0);

const openingMic = client.start();
socket.onopen?.();
await flush();
assert.equal(getUserMediaCalls, 0, 'socket open is insufficient to start the microphone');
assert.equal(client.interrupt(), false, 'protocol setup cannot be interrupted as an active reply');
const deliver = event => socket.onmessage({ data: JSON.stringify(event) });
deliver({ type: 'ready', epoch: 1 });
await flush();
assert.equal(getUserMediaCalls, 1);
deliver({ type: 'voiceprint_rejected', reason: 'mismatch' });
assert.deepEqual(rejected, ['mismatch']);
deliver({ type: 'response_started', epoch: 1, response_id: 'original' });
deliver({ type: 'tool', epoch: 1, response_id: 'original', call_id: 'current-start' });
assert.equal(client.interrupt(), true);
assert.equal(socket.sent.at(-1).epoch, 2);
deliver({ type: 'tool', epoch: 1, response_id: 'original', call_id: 'old-epoch' });
deliver({ type: 'response_started', epoch: 2, response_id: 'next' });
deliver({ type: 'tool', epoch: 2, response_id: 'original', call_id: 'wrong-response' });
deliver({ type: 'tool', epoch: 2, response_id: 'next', call_id: 'next-start' });
assert.deepEqual(toolEvents, ['current-start', 'next-start'], 'only the current response can publish tool events');
client.stop({ reason: 'meeting_mute' });
assert.equal(await openingMic, false, 'cancellation settles even while permission is pending');
const restarted = client.start();
const newSocket = socket;
let stoppedTracks = 0;
resolvePermission({ getTracks: () => [{ stop() { stoppedTracks += 1; } }] });
await flush();
assert.equal(stoppedTracks, 1, 'a late microphone stream is released');
assert.ok(!newSocket.closed && client.isActive(), 'old cancellation leaves the new generation alone');
client.dispose();
assert.equal(await restarted, false);
assert.deepEqual(states, ['connecting', 'idle', 'connecting', 'live', 'idle', 'connecting', 'idle']);

const errors = [];
const fallback = createRealtimeLiveClient({ onState: info => { if (info.error) errors.push(info.error); } });
for (const outcome of ['error', 'close']) {
  const start = fallback.start();
  socket.onopen?.();
  if (outcome === 'error') deliver({ type: 'error', error: 'setup rejected', fallback_local: true });
  else socket.onclose({ code: 1000, reason: '' });
  assert.equal(await start, false);
  assert.equal(getUserMediaCalls, 1, 'failed provider setup must not open the microphone');
  assert.equal(fallback.isActive(), false);
}
assert.deepEqual(errors, ['setup rejected', 'WebSocket closed (1000)']);
fallback.dispose();
"""
    subprocess.run(
        ["node", "--input-type=module", "-"], input=script, cwd=ROOT, text=True, encoding="utf-8", check=True, timeout=20,
    )
    print("  [OK] Meeting Mute cancels microphone startup and LIVE ignores interrupted tool events")


async def verify_ui_confirmation(request, visitor):
    import desktop_uia
    from brain.handler_iot_media import _h_perform_ui_action
    from brain.registry import UI_ACTION_TOOL

    properties = UI_ACTION_TOOL["input_schema"]["properties"]
    assert "confirm_token" in properties and "confirmed" not in properties
    pending = {"action": "click_coords", "target_name": "Delete entry", "window_title": "Records"}
    action = {"action": "click_coords", "x": 10, "y": 20, "confirmed": True}
    ctx = SimpleNamespace(is_host_owner=True)
    mint = "/api/desktop/ui/confirm"
    execute = "/api/desktop/uia/action"
    assert (await request("POST", mint, 403, cookie=visitor, json=pending))["required_role"] == "CS"
    await request("POST", mint, 400, json={"action": "click_coords"})
    with (
        patch.object(desktop_uia, "inspect_foreground_uia_sync", return_value={"hwnd": 123, "rect": [0, 0, 200, 200]}),
        patch.object(desktop_uia, "_element_info_at_point_sync", return_value=(pending["target_name"], "delete_entry")),
        patch.object(desktop_uia, "_click_screen_coords") as click,
        patch.object(desktop_uia.win32gui, "IsWindow", return_value=True),
        patch.object(desktop_uia.win32gui, "GetWindowText", return_value=pending["window_title"]),
        patch.object(desktop_uia.ctypes.windll.user32, "GetForegroundWindow", return_value=123),
    ):
        blocked = await _h_perform_ui_action(ctx, action)
        assert not blocked.ok and blocked.status == "soft_error" and blocked.target == pending["target_name"], blocked
        assert (await request("POST", execute, 403, json=action))["pending_action"] == pending
        expired = desktop_uia.issue_ui_confirm_token(**pending, ttl_sec=0)
        assert not desktop_uia.consume_ui_confirm_token(expired, **pending)
        for changed in ({"action": "invoke"}, {"target_name": "Delete account"}, {"window_title": "Other window"}):
            wrong = (await request("POST", mint, json={**pending, **changed}))["confirm_token"]
            assert (await request("POST", execute, 403, json={**action, "confirm_token": wrong}))["requires_confirmation"]
        click.assert_not_called()
        token = (await request("POST", mint, json=pending))["confirm_token"]
        approved = {**action, "confirm_token": token}
        assert (await _h_perform_ui_action(ctx, approved)).ok
        click.assert_called_once_with(10, 20)
        assert (await request("POST", execute, 403, json=approved))["requires_confirmation"]
        click.assert_called_once()
    print("  [OK] CS-only desktop confirmation is scoped to the resolved action, control, and window, expires, and is single-use")


def verify_real_cpu():
    if _discover_model() is None:
        print("  [SKIP] Real CPU inference: CAM++ model file unavailable")
        return
    try:
        import onnxruntime as ort
    except (ImportError, OSError) as exc:
        print(f"  [SKIP] Real CPU inference: ONNX Runtime could not load ({exc})")
        return

    sessions = []
    make_session = ort.InferenceSession

    def session(*args, **kwargs):
        assert kwargs["providers"] == [CPU]
        loaded = make_session(*args, **kwargs)
        sessions.append(loaded)
        return loaded

    wav = (ROOT / "static" / "music-ack.wav").read_bytes()
    with closing(sqlite3.connect(":memory:")) as db, patch.object(ort, "InferenceSession", side_effect=session):
        gate = VoiceprintGate(db, db_lock=RLock())
        assert gate.status()["model_available"], gate.status()
        assert gate.enroll_audio(wav)["ok"]
        stored, = db.execute("SELECT embedding_json FROM voiceprint_samples").fetchone()
        embedding = np.asarray(json.loads(stored))
        assert embedding.shape == (192,) and np.isfinite(embedding).all()
        assert np.isclose(np.linalg.norm(embedding), 1, atol=1e-6)
        assert gate.verify_audio(wav)["score"] > 0.99
        assert len(sessions) == 1 and sessions[0].get_providers() == [CPU]
        assert gate.status()["vram_mib"] == 0 and gate.status()["provider_policy"] == CPU
    print("  [OK] Real CAM++ CPU inference, 192-dim unit vector, self-similarity > 0.99, and 0 MiB VRAM")


def main():
    verify_arch_and_features()
    verify_store()
    with TemporaryDirectory(prefix="moss-v120-") as work:
        root = Path(work)
        verify_cpu_policy(root)
        verify_model_recovery(root)
        with patch.dict(os.environ, {
            "MOSS_CONFIG_DIR": str(root / "config"),
            "MOSS_DATA_DIR": str(root / "runtime"),
            "MOSS_SAG_NEURAL_EMBED": "0",
            "MOSS_SPEECH_PREPARE": "0",
            "MOSS_WINDOWS_REMINDERS": "0",
        }):
            asyncio.run(verify_http(root))
    verify_settings()
    verify_live_client_cancellation()
    verify_real_cpu()
    print("V120_VOICEPRINT_GATE_OK")


if __name__ == "__main__":
    main()
