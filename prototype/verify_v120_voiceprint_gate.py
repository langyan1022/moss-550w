"""Verify CAM++ voiceprint storage, ASR gating, owner routes, and inline settings."""

from __future__ import annotations

import ast
import asyncio
from contextlib import closing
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

from gate_static_audit import FILE_LINE_LIMITS, LEAF_NO_BRAIN_MODULES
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
    assert len(list(ROOT.glob("verify_*.py"))) <= 75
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
        assert columns == ["id", "owner_code", "label", "duration_sec", "embedding_json", "created_at"]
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

            def assert_rejected(payload, *, reason="mismatch"):
                assert payload["text"] == "" and payload["voiceprint_rejected"] is True, payload
                assert payload["voiceprint_score"] == 0 and payload["voiceprint_threshold"] == .66, payload
                assert payload["voiceprint_reason"] == reason, payload

            path = "/api/transcribe"
            for preview in ("1", "0"):
                assert_rejected(await request("POST", path, data=to_wav(rejected_pcm), cookie=visitor,
                                              extra={"Content-Type": "audio/wav", "X-MOSS-ASR-Preview": preview}))
            voice.transcribe.assert_not_awaited()
            assert (await request("POST", path, **wav))["text"] == "one-shot ASR"
            voice.transcribe.assert_awaited_once()

            stream = f"{path}/stream"
            sid = (await request("POST", f"{stream}/start", json={}))["session"]
            chunk = f"{stream}/chunk?session={sid}"
            commit = f"{stream}/commit"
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

            sample_path = f"{API}/samples/{sample['sample']['id']}"
            assert (await request("DELETE", sample_path))["sample_count"] == 1
            await request("DELETE", sample_path, 404)
            assert (await request("DELETE", f"{API}/samples"))["sample_count"] == 0
            assert (await request("POST", path, data=to_wav(rejected_pcm),
                                  extra={"Content-Type": "audio/wav"}))["text"] == "one-shot ASR"
    finally:
        await moss.close()
    print("  [OK] Real HTTP auth, WAV/PCM owner actions, HTTP/WS pre-ASR rejection, and normal ASR on a match")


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
  ['status', 'enabled', 'strictness', 'enrollBtn', 'verifyBtn', 'clearBtn', 'samples', 'sampleCount', 'feedback', 'result']
    .map(key => [key, new Element()]),
);
const findSampleDelete = el => el.dataset.vpSampleId ? el : el.children.map(findSampleDelete).find(Boolean);

const dom = controls();
let canAccess = true;
const panel = createSettingsVoiceprintPanel({ dom, canAccess: () => canAccess, fetchImpl });
await panel.syncVisibility(true);
assert.equal(dom.strictness.value, 'standard');
assert.equal(dom.enabled.checked, true);
dom.strictness.value = 'strict';
await dom.strictness.emit('change');
assert.equal(strictness, 'strict');
const button = findSampleDelete(dom.samples);
assert.ok(button);
button.closest = () => button;
await dom.samples.emit('click', button);
assert.equal(samples.length, 0);
assert.deepEqual(calls, [['GET', api], ['POST', api + '/config'], ['DELETE', api + '/samples/17']]);

canAccess = false;
await panel.syncVisibility(true);
await dom.strictness.emit('change');
await dom.samples.emit('click', button);
const visitor = controls();
const visitorPanel = createSettingsVoiceprintPanel({ dom: visitor, canAccess: () => false, fetchImpl });
await visitorPanel.syncVisibility(true);
for (const key of ['enrollBtn', 'verifyBtn', 'clearBtn']) await visitor[key].emit('click');
assert.equal(calls.length, 3, 'visitor requests must remain zero');
"""
    subprocess.run(
        ["node", "--input-type=module", "-"],
        input=script, cwd=ROOT, text=True, encoding="utf-8", check=True, timeout=30,
    )
    print("  [OK] Node ESM owner load, strictness and deletion, zero visitor fetches, and EN/ZH parity")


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
        with patch.dict(os.environ, {
            "MOSS_CONFIG_DIR": str(root / "config"),
            "MOSS_DATA_DIR": str(root / "runtime"),
            "MOSS_SAG_NEURAL_EMBED": "0",
            "MOSS_SPEECH_PREPARE": "0",
            "MOSS_WINDOWS_REMINDERS": "0",
        }):
            asyncio.run(verify_http(root))
    verify_settings()
    verify_real_cpu()
    print("V120_VOICEPRINT_GATE_OK")


if __name__ == "__main__":
    main()
