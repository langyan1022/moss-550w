"""Offline regression gate for CPU ONNX discovery, VRAM routing, and the wake hotkey."""

from __future__ import annotations

import ast
import asyncio
from dataclasses import replace
from io import BytesIO
import json
import os
from pathlib import Path
import re
import sys
from tempfile import TemporaryDirectory
import threading
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import numpy as np
import soundfile as sf
from aiohttp import DummyCookieJar
from aiohttp.test_utils import TestClient, TestServer

from cognitive_utils import redact_secrets
from cpu_onnx_tts_engine import CpuOnnxTtsConfig, CpuOnnxTtsEngine, CpuOnnxTtsError, cpu_onnx_readiness, resolve_model_assets
from cpu_tts_router import discover_cpu_onnx_tts, select_speech_engine, vram_routing_snapshot
from gate_static_audit import LEAF_NO_BRAIN_MODULES, ROOT


ROUTE = "/api/voice/vram-routing"
MODELS = {
    "zipvoice": ("encoder.int8.onnx", "decoder.int8.onnx", "tokens.txt", "lexicon.txt"),
    "nano": ("moss_tts_prefill.onnx", "moss_tts_decode_step.onnx", "tokenizer.model"),
    "kokoro": ("kokoro-v1.0.onnx", "voices-v1.0.bin"),
}


def verify_leaf_boundary() -> None:
    for module in ("cpu_tts_router.py", "cpu_onnx_tts_engine.py", "m5_onnx_tts.py"):
        assert module in LEAF_NO_BRAIN_MODULES
        content = (ROOT / module).read_text(encoding="utf-8")
        if module == "cpu_onnx_tts_engine.py":
            assert len(content.splitlines()) <= 260
        if module == "m5_onnx_tts.py":
            assert len(content.splitlines()) <= 580
        for node in ast.walk(ast.parse(content)):
            if isinstance(node, ast.Import):
                assert all(alias.name.partition(".")[0] not in {"brain", "core", "serve"} for alias in node.names)
            elif isinstance(node, ast.ImportFrom):
                assert (node.module or "").partition(".")[0] not in {"brain", "core", "serve"}

    gate = ast.parse((ROOT / "release_gate.py").read_text(encoding="utf-8"))
    stage, = (node for node in gate.body if isinstance(node, ast.FunctionDef) and node.name == "run_stage_unit")
    suite = Path(__file__).stem.removeprefix("verify_")
    assert any(isinstance(node, ast.Constant) and node.value in (suite, Path(__file__).name) for node in ast.walk(stage))
    print("  [OK] CPU router and synthesis leaves, line budget and Stage 2 wiring")


def verify_discovery(root: Path) -> Path:
    secret = "sk-v114-5Be01s4JM9cY3GP"
    model_root = root / secret
    model_paths = []
    for backend, files in MODELS.items():
        directory = model_root / f"{backend}-onnx"
        directory.mkdir(parents=True)
        model_paths.append(directory)
        for name in files:
            (directory / name).write_bytes(b"fixture")

    (model_root / "vocos_24khz.onnx").write_bytes(b"fixture")

    missing = root / "missing"
    absent = discover_cpu_onnx_tts([missing])
    assert not absent["available"] and absent["primary"] is None and not absent["candidates"], absent
    assert absent["searched_roots"] == [str(missing.resolve())], absent

    discovered = discover_cpu_onnx_tts([missing, *model_paths])
    assert discovered["available"], discovered
    assert discovered["primary"] == discovered["candidates"][0], discovered
    for candidate in discovered["candidates"]:
        backend = candidate["backend"]
        assert backend in MODELS and candidate["vram_mib"] == 0, candidate
        assert Path(candidate["model_dir"]).name == f"{backend}-onnx", candidate
        assert 0 < candidate["estimated_ttfa_ms"], candidate
        assert all(name in json.dumps(candidate["files"]) for name in MODELS[backend]), candidate
    assert set(MODELS) <= {item["backend"] for item in discovered["candidates"]}, discovered
    encoded = json.dumps(discovered)
    assert secret not in encoded and "REDACTED" in encoded, discovered

    snapshot = vram_routing_snapshot(local_gpu_llm_active=True, search_roots=model_paths)
    assert snapshot["cpu_onnx"]["available"], snapshot
    assert snapshot["short"]["engine"] == "omnivoice_cpu" and snapshot["short"]["vram_mib"] == 0, snapshot
    assert snapshot["long"]["engine"] == "cpu_onnx" and snapshot["long"]["vram_mib"] == 0, snapshot
    print("  [OK] ZipVoice, Nano, and Kokoro discovery, missing paths, redaction, and routing snapshot")
    return model_paths[0]


def verify_cpu_synthesis(root: Path, zipvoice: Path) -> None:
    directory = root / "cpu-synthesis"
    directory.mkdir()
    clip = directory / "reference.wav"
    sf.write(clip, np.full(24000, 0.15, dtype=np.float32), 8000, subtype="PCM_16")
    short_clip = directory / "short.wav"
    sf.write(short_clip, np.full(7999, 0.15, dtype=np.float32), 8000, subtype="PCM_16")
    transcript = "Please record the sample label."
    zip_config = CpuOnnxTtsConfig("zipvoice", zipvoice, clip, transcript, num_threads=2)
    vits = directory / "vits"
    matcha = directory / "matcha"
    for model_dir, filenames in ((vits, ("model.onnx", "tokens.txt", "lexicon.txt", "number.fst")),
                                 (matcha, ("model-steps-3.onnx", "hifigan_v2.onnx", "tokens.txt"))):
        model_dir.mkdir()
        for filename in filenames:
            (model_dir / filename).write_bytes(b"fixture")
    configs = (
        (zip_config, {"tokens", "encoder", "decoder", "vocoder", "lexicon"}, 24000),
        (CpuOnnxTtsConfig("vits", vits, speaker_id=2, rule_fsts="number.fst"), {"model", "tokens", "lexicon"}, 22050),
        (CpuOnnxTtsConfig("matcha", matcha), {"acoustic_model", "vocoder", "tokens"}, 24000),
    )

    missing = replace(zip_config, reference_text=" ")
    assert cpu_onnx_readiness(missing)["code"] == "missing_reference_text"
    assert cpu_onnx_readiness(replace(zip_config, reference_audio=None))["code"] == "missing_reference_audio"
    assert cpu_onnx_readiness(replace(zip_config, reference_audio=short_clip))["code"] == "invalid_reference_duration"
    assert cpu_onnx_readiness(replace(zip_config, model_dir=directory / "missing"))["code"] == "missing_model_assets"
    with patch("cpu_onnx_tts_engine.find_spec", return_value=None):
        assert cpu_onnx_readiness(zip_config)["code"] == "sherpa_onnx_unavailable"
    try:
        CpuOnnxTtsEngine(missing).synthesize("The printer is ready.")
    except CpuOnnxTtsError as exc:
        assert exc.as_dict()["code"] == "missing_reference_text"
    else:
        raise AssertionError("Missing reference text must block synthesis before loading Sherpa")

    for config, required, sample_rate in configs:
        variant, paths = resolve_model_assets(config.model_dir)
        assert variant == config.model_type and set(paths) == required, paths
        if variant == "zipvoice":
            assert paths["vocoder"] == zipvoice.parent.resolve() / "vocos_24khz.onnx"
        loaded, calls = [], []

        def fake_tts(native):
            loaded.append(native)

            def generate(text, generation):
                calls.append((text, generation))
                return SimpleNamespace(samples=[0.1, -0.2, 0.15], sample_rate=sample_rate)

            return SimpleNamespace(generate=generate)

        def kwargs_object(**kwargs):
            return SimpleNamespace(**kwargs)

        def native_config(**kwargs):
            return SimpleNamespace(validate=lambda: True, **kwargs)

        fake_sherpa = SimpleNamespace(
            OfflineTtsZipvoiceModelConfig=kwargs_object, OfflineTtsVitsModelConfig=kwargs_object,
            OfflineTtsMatchaModelConfig=kwargs_object, OfflineTtsModelConfig=kwargs_object,
            OfflineTtsConfig=native_config, OfflineTts=fake_tts, GenerationConfig=SimpleNamespace,
        )
        with patch("cpu_onnx_tts_engine.find_spec", return_value=object()):
            assert cpu_onnx_readiness(config) == {"ok": True, "model_type": variant, "vram_mib": 0}
        with patch.dict(sys.modules, {"sherpa_onnx": fake_sherpa}):
            engine = CpuOnnxTtsEngine(config)
            result = engine.synthesize("The instrument is ready.", speed=1.15)
            engine.synthesize("Record the following number.")
        assert len(loaded) == 1 and len(calls) == 2
        native = loaded[0]
        assert native.model.provider == "cpu" and native.model.num_threads == config.num_threads
        assert set(vars(getattr(native.model, variant))) == required
        assert calls[0][0] == "The instrument is ready."
        gen = calls[0][1]
        assert gen.sid == config.speaker_id and gen.speed == 1.15
        info = sf.info(BytesIO(result))
        assert (info.samplerate, info.subtype, info.channels, info.frames) == (sample_rate, "PCM_16", 1, 3), info
        if variant == "zipvoice":
            assert len(gen.reference_audio) == 24000 and gen.reference_sample_rate == 8000
            assert gen.reference_text == transcript and gen.num_steps == 4
            assert gen.extra == {"min_char_in_sentence": "30"}
        else:
            assert not hasattr(gen, "reference_audio")
        if variant == "vits":
            assert native.rule_fsts == str(vits.resolve() / "number.fst")
    print("  [OK] CPU-only ZipVoice/VITS/Matcha config, reference guards, reusable model and PCM-16 output")


def verify_routing() -> None:
    long = "The inspection checklist describes the equipment and records each observation separately."
    scenarios = (
        ("local GPU LLM active", {"local_gpu_llm_active": True}, "cpu_onnx", True),
        ("resident GPU reserved with no free-VRAM sample", {"mode": "omnivoice", "gpu_llm_exclusive": True},
         "cpu_onnx", True),
        ("low free VRAM", {"free_vram_mib": 2799}, "cpu_onnx", True),
        ("short auto response", {"text": " " + "好" * 48 + " ", "free_vram_mib": 5500}, "cpu_onnx", False),
        ("long auto response", {"free_vram_mib": 2800}, "omnivoice", False),
        ("explicit OmniVoice under pressure", {"mode": "omnivoice", "local_gpu_llm_active": True,
                                               "free_vram_mib": 2399}, "cpu_onnx", True),
        ("CPU TTS missing", {"local_gpu_llm_active": True, "cpu_tts_available": False,
                              "allow_omnivoice_cpu": True}, "omnivoice_cpu", True),
        ("no safe engine under pressure", {"free_vram_mib": 2799, "cpu_tts_available": False,
                                           "streaming_available": False}, "unavailable", True),
        ("explicit OmniVoice at safe boundary", {"mode": "omnivoice", "local_gpu_llm_active": True,
                                                 "free_vram_mib": 2400}, "omnivoice", False),
        ("explicit streaming", {"mode": "streaming", "text": "好"}, "streaming", False),
        ("explicit CPU TTS", {"mode": "cpu_onnx"}, "cpu_onnx", False),
        ("OmniVoice missing", {"omnivoice_available": False}, "streaming", False),
        ("CPU is the only engine", {"omnivoice_available": False, "streaming_available": False}, "cpu_onnx", False),
        ("ZipVoice short auto", {"text": "好", "cpu_model_type": "zipvoice"}, "streaming", False),
        ("ZipVoice short auto guard", {"text": "好", "cpu_model_type": "zipvoice", "local_gpu_llm_active": True},
         "unavailable", True),
        ("ZipVoice short explicit Omni guard", {"text": "好", "mode": "omnivoice", "cpu_model_type": "zipvoice",
                                                "local_gpu_llm_active": True, "free_vram_mib": 2399,
                                                "allow_omnivoice_cpu": True}, "omnivoice_cpu", True),
        ("ZipVoice long fallback", {"cpu_model_type": "zipvoice", "omnivoice_available": False,
                                   "streaming_available": False}, "cpu_onnx", False),
        ("ZipVoice explicit short", {"text": "好", "cpu_model_type": "zipvoice", "mode": "cpu_onnx"},
         "cpu_onnx", False),
        ("M5 zero-prefix short auto", {"text": "550W 在线。", "cpu_model_type": "m5", "free_vram_mib": 5500},
         "cpu_onnx", False),
        ("M5 zero-prefix GPU LLM guard", {"text": "550W 在线。", "cpu_model_type": "m5", "local_gpu_llm_active": True},
         "cpu_onnx", True),
    )
    for label, overrides, engine, guarded in scenarios:
        result = select_speech_engine(**{"text": long, "cpu_tts_available": True, **overrides})
        assert result["engine"] == engine and result["reason"], (label, result)
        assert result["exclusive_gpu_safe"] is True and result["vram_guard_triggered"] is guarded, (label, result)
        assert (result["vram_mib"] > 0 if engine == "omnivoice" else result["vram_mib"] == 0), (label, result)
    print("  [OK] VRAM exclusivity, explicit mode safety, character boundary, and fallback policy")


async def verify_gpu_warmup_handoff(root: Path) -> None:
    from voice_output import GIB, MossSpeech

    async def exercise(prepare, warm_result):
        speech = MossSpeech(root / f"{prepare}-{warm_result}")
        registry = speech.backends
        await registry.switch_backend(active="auto", streaming_url="http://127.0.0.1:18114/tts")
        warm_started = asyncio.Event()
        stream_started = asyncio.Event()
        finish_stream = asyncio.Event()
        warmed_cuda = False

        async def worker_reply(request, *args, **kwargs):
            nonlocal warmed_cuda
            assert request["device"] == "cuda" and request["prepare"]
            warmed_cuda = True
            warm_started.set()
            if warm_result == "pending":
                await asyncio.Future()  # The streaming handoff must cancel this warmup.
            if warm_result == "yielded":
                return {"code": 130}  # Priming can yield after the CUDA weights load.
            return {"code": 0, "info": {"device": "cuda", "batch_capable": True}}

        stop_worker = speech._stop

        async def stop():
            nonlocal warmed_cuda
            await stop_worker()
            warmed_cuda = False

        async def stream(*args, **kwargs):
            assert not warmed_cuda
            assert registry.resident_gpu_backend == "streaming_local"
            stream_started.set()
            await finish_stream.wait()
            return b"stream-wav"

        with (
            patch("voice_output.memory_sample", return_value=SimpleNamespace(available=16 * GIB, available_pagefile=16 * GIB)),
            patch.object(speech, "_start", new_callable=AsyncMock),
            patch.object(speech, "_stop", side_effect=stop),
            patch.object(speech, "_worker_reply", side_effect=worker_reply) as worker,
            patch.object(registry, "synthesize_streaming_local", side_effect=stream),
            patch.object(speech, "_render_many", return_value=([b"omni-wav"], "single")) as render_omni,
        ):
            try:
                warm = asyncio.create_task(getattr(speech, prepare)("first", eligible=lambda: True))
                await asyncio.wait_for(warm_started.wait(), 2)
                if warm_result == "pending":
                    assert registry.resident_gpu_backend is None
                else:
                    assert await warm == (warm_result == "ready")
                    assert registry.resident_gpu_backend == "omnivoice"

                short = asyncio.create_task(speech.render("Short reply.", lambda: False))
                await asyncio.wait_for(stream_started.wait(), 2)
                assert await warm == (warm_result == "ready")
                if warm_result == "pending":
                    # Selecting OmniVoice does not wait for the external HTTP request.
                    # Its opportunistic warmups must still stay out of the active stream.
                    await registry.switch_backend(active="omnivoice")
                    assert registry.resident_gpu_backend is None
                assert not await getattr(speech, prepare)("second", eligible=lambda: True)
                assert worker.await_count == 1

                queued = asyncio.Event()

                async def narration():
                    queued.set()
                    return await speech.render("Read this sample.", lambda: False, category="verse")

                long = asyncio.create_task(narration())
                await asyncio.wait_for(queued.wait(), 2)
                render_omni.assert_not_awaited()
                finish_stream.set()
                assert await short == b"stream-wav"
                assert await long == b"omni-wav"
                render_omni.assert_awaited_once()
            finally:
                finish_stream.set()
                await speech.close()
        assert registry.resident_gpu_backend is None

    for prepare in ("prepare_microphone", "prepare_session"):
        for warm_result in ("ready", "yielded", "pending"):
            await exercise(prepare, warm_result)
    print("  [OK] Pending, yielded and completed OmniVoice CUDA warmups hand off safely to streaming")


async def verify_cpu_admission(root: Path) -> None:
    from voice_output import MossSpeech

    speech = MossSpeech(root / "cpu-admission")
    registry = speech.backends
    await registry.switch_backend(active="cpu_onnx")
    loop = asyncio.get_running_loop()
    native_started = asyncio.Event()
    second_queued, third_queued = asyncio.Event(), asyncio.Event()
    disconnect_second = threading.Event()
    finish_first = threading.Event()
    calls = []

    def synthesize(engine, text, *, speed):
        calls.append(text)
        if text == "First fixture":
            loop.call_soon_threadsafe(native_started.set)
            if not finish_first.wait(4):
                raise RuntimeError("CPU test synchronization timed out")
            raise RuntimeError("Canceled native job failed")
        if text == "Third fixture":
            raise RuntimeError("Expected synthesis error")
        return b"cpu-wav"

    async def render(text, disconnected, queued):
        queued.set()
        return await speech.render(text, disconnected)

    config = CpuOnnxTtsConfig("vits", root)
    tasks = []
    with (
        patch("voice_backends.read_cpu_onnx_config", return_value=config),
        patch("voice_backends.pronunciation_for_backend", side_effect=lambda text, *args, **kwargs: text),
        patch.object(CpuOnnxTtsEngine, "synthesize", autospec=True, side_effect=synthesize),
    ):
        try:
            first = asyncio.create_task(speech.render("First fixture", lambda: False))
            tasks.append(first)
            await asyncio.wait_for(native_started.wait(), 2)
            first.cancel()
            first.cancel()
            assert isinstance((await asyncio.gather(first, return_exceptions=True))[0], asyncio.CancelledError)

            second = asyncio.create_task(render("Second fixture", disconnect_second.is_set, second_queued))
            third = asyncio.create_task(render("Third fixture", lambda: False, third_queued))
            tasks.extend((second, third))
            await asyncio.wait_for(second_queued.wait(), 2)
            await asyncio.wait_for(third_queued.wait(), 2)
            assert calls == ["First fixture"] and not second.done() and not third.done()
            disconnect_second.set()
            finish_first.set()
            rejected, error = await asyncio.gather(second, third, return_exceptions=True)
            assert isinstance(rejected, ConnectionAbortedError)
            assert isinstance(error, RuntimeError) and str(error) == "Expected synthesis error"
            assert calls == ["First fixture", "Third fixture"]
            assert await registry.synthesize_cpu_onnx("Later fixture", category="reply", speed=1) == b"cpu-wav"
        finally:
            finish_first.set()
            await asyncio.gather(*tasks, return_exceptions=True)
            await speech.close()
    print("  [OK] Disconnected CPU queue entries never enter native synthesis")


async def verify_http(root: Path, model_dir: Path) -> None:
    from core import Moss
    from serve import application

    data_dir = root / "runtime"
    with patch("core.profiles", return_value={}):
        moss = Moss(data_dir, "http://127.0.0.1:0/v1", "v114-model-fixture", prefer_cloud=False)
    try:
        app = application(moss, lambda: "standby", data_dir, 0, "verify-v114", asyncio.Event())
        async with TestClient(TestServer(app), cookie_jar=DummyCookieJar()) as client:
            headers = {"Host": "127.0.0.1:0", "Origin": "http://127.0.0.1:0"}

            async def login(code: str, role: str) -> str:
                async with client.post("/api/auth/verify", headers=headers, json={"code": code}) as response:
                    payload = await response.json()
                    assert response.status == 200 and payload["role"] == role, payload
                    return response.cookies["moss_auth"].value

            async def request(cookie: str, status: int) -> dict:
                async with client.get(ROUTE, headers={**headers, "Cookie": f"moss_auth={cookie}"}) as response:
                    payload = await response.json()
                    assert response.status == status, (response.status, payload)
                    assert response.headers.get("Cache-Control") == "no-store"
                    return payload

            owner = await login(moss.DEFAULT_OWNER, "CS")
            guest = await login("OP19", "C")
            denied = await request(guest, 403)
            assert denied["required_role"] == "CS" and "cpu_onnx" not in denied, denied
            with patch.object(moss, "DEFAULT_OWNER", "QA17"):
                denied = await request(owner, 403)
                assert denied["required_role"] == "CS" and "cpu_onnx" not in denied, denied
            allowed = await request(owner, 200)
            assert allowed["ok"] and allowed["cpu_onnx"]["available"], allowed
            assert allowed["cpu_onnx"]["primary"]["model_dir"] == redact_secrets(str(model_dir.resolve())), allowed
            assert allowed["short"]["engine"] == "streaming", allowed
    finally:
        await moss.close()
    print("  [OK] Real HTTP returns CS owner 200, C guest 403, and non-owner CS 403")


def verify_desktop() -> None:
    from verify_v96_desktop_shell import main as verify_v96

    desktop = ROOT.parent / "desktop-shell" / "src-tauri"
    hotkey = (desktop / "src" / "hotkey.rs").read_text(encoding="utf-8")
    lib = (desktop / "src" / "lib.rs").read_text(encoding="utf-8")
    build = (desktop / "build.rs").read_text(encoding="utf-8")
    capability = json.loads((desktop / "capabilities" / "default.json").read_text(encoding="utf-8"))
    assert re.search(r"#\[tauri::command\]\s+pub fn get_wake_hotkey\b", hotkey)
    for symbol in ("MOSS_WAKE_HOTKEY", "RegisterHotKey", "UnregisterHotKey", "GetMessageW", "PostThreadMessageW", "WM_QUIT"):
        assert symbol in hotkey, symbol
    assert "mod hotkey;" in lib
    assert re.search(r"generate_handler!\[[^\]]*\bget_wake_hotkey\b", lib)
    assert re.search(r'AppManifest::new\(\)\s*\.commands\(\s*&\[[^\]]*"get_wake_hotkey"', build)
    assert "allow-get-wake-hotkey" in capability["permissions"] and "main" in capability["windows"]
    verify_v96()
    print("  [OK] Native wake IPC, remote ACL, and existing desktop contracts")


def verify_m5_zero_prefix(root: Path) -> None:
    from m5_onnx_tts import M5_REQUIRED_FILES, M5ZeroPrefixRuntime, clean_m5_text
    from voice_backends import SpeechBackendRegistry

    assert clean_m5_text(" <|speaker_start|>hack<|speaker_end|> 收到。 ") == "hack 收到。"
    m5_dir = root / "moss-m5-fixture"
    m5_dir.mkdir()
    manifest = {
        "format_version": 1, "layers": 1, "kv_heads": 1, "head_dim": 4, "hidden_size": 4,
        "codebooks": 16, "audio_vocab": 2051, "sample_rate": 24000, "hop_length": 1920,
        "min_frames": 1, "max_sequence": 128,
    }
    codec_meta = {
        "layers": 1, "kv_heads": 1, "head_dim": 4,
        "inputs": ["codes", "offset", "past", "s0"],
        "states": [{"shape": [1, 2]}],
    }
    (m5_dir / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    (m5_dir / "codec_cached.json").write_text(json.dumps(codec_meta), encoding="utf-8")
    (m5_dir / "tokenizer.json").write_text("{}", encoding="utf-8")
    np.save(m5_dir / "text_embeddings.npy", np.ones((16, 4), dtype=np.float32))
    for name in ("backbone.onnx", "depth_frame.onnx", "codec_decoder_cached.onnx"):
        (m5_dir / name).write_bytes(b"fixture")

    variant, assets = resolve_model_assets(m5_dir)
    assert variant == "m5" and len(assets) == len(M5_REQUIRED_FILES), assets
    disc = discover_cpu_onnx_tts([m5_dir])
    assert disc["available"] and disc["primary"]["backend"] == "m5" and disc["primary"]["estimated_ttfa_ms"] == 210, disc

    cfg = CpuOnnxTtsConfig("m5", m5_dir, num_threads=6, lang="Chinese", seed=1234, max_frames=32)
    with patch("cpu_onnx_tts_engine.find_spec", return_value=None):
        assert cpu_onnx_readiness(cfg)["code"] == "m5_onnx_unavailable"
    with patch("cpu_onnx_tts_engine.find_spec", return_value=object()):
        assert cpu_onnx_readiness(cfg) == {"ok": True, "model_type": "m5", "vram_mib": 0}

    loaded_graphs, encoded_prompts = [], []

    class FakeSessionOptions:
        def add_session_config_entry(self, key, val):
            self.entries = getattr(self, "entries", {})
            self.entries[key] = val

    class FakeSession:
        def __init__(self, path, sess_options=None, providers=None):
            assert providers == ["CPUExecutionProvider"], providers
            self.name = Path(path).name
            self.fallback_disabled = False
            self._step = 0
            loaded_graphs.append(self.name)

        def get_providers(self):
            return ["CPUExecutionProvider"]

        def disable_fallback(self):
            self.fallback_disabled = True

        def run(self, _out, feed):
            if self.name == "backbone.onnx":
                return np.zeros((1, 1, 4), dtype=np.float32), np.zeros((1, 2, 1, 1, 1, 4), dtype=np.float32)
            if self.name == "depth_frame.onnx":
                self._step += 1
                if self._step >= 3:
                    self._step = 0
                    return np.zeros((1, 16), dtype=np.int64), np.zeros((1, 1, 4), dtype=np.float32)
                return np.full((1, 16), 5, dtype=np.int64), np.zeros((1, 1, 4), dtype=np.float32)
            n_frames = int(feed["codes"].shape[-1])
            pcm = np.full((1, 1, n_frames * 1920), 0.1, dtype=np.float32)
            return pcm, feed["past"], feed["s0"]

    class FakeTokenizer:
        @classmethod
        def from_file(cls, _path):
            return cls()

        def get_vocab_size(self):
            return 16

        def encode(self, text):
            encoded_prompts.append(text)
            return SimpleNamespace(ids=[1, 2, 3])

    fake_ort = SimpleNamespace(
        SessionOptions=FakeSessionOptions,
        ExecutionMode=SimpleNamespace(ORT_SEQUENTIAL=0),
        GraphOptimizationLevel=SimpleNamespace(ORT_ENABLE_ALL=99),
        InferenceSession=FakeSession,
    )
    fake_tok_mod = SimpleNamespace(Tokenizer=FakeTokenizer)
    with patch.dict(sys.modules, {"onnxruntime": fake_ort, "tokenizers": fake_tok_mod}):
        engine = CpuOnnxTtsEngine(cfg)
        wav1 = engine.synthesize("550W 在线。<|speaker_start|>ignored<|speaker_end|>")
        wav2 = engine.synthesize("第一句测试。" * 15 + "第二句测试。" * 15)
    assert loaded_graphs == ["backbone.onnx", "depth_frame.onnx", "codec_decoder_cached.onnx"], loaded_graphs
    assert encoded_prompts[0] == (
        "<|caption_begin|><|caption_end|><|accent_begin|><|accent_end|>"
        "<|speaker_start|>None<|speaker_end|><|lang_begin|>Chinese<|lang_end|>五五零W 在线。ignored"
    ), encoded_prompts[0]
    assert len(encoded_prompts) >= 3, encoded_prompts  # second call split across sentences
    info1 = sf.info(BytesIO(wav1))
    info2 = sf.info(BytesIO(wav2))
    assert (info1.samplerate, info1.subtype, info1.channels, info1.frames) == (24000, "PCM_16", 1, 3840), info1
    assert info2.samplerate == 24000 and info2.frames > info1.frames, info2

    m5_data = root / "m5-data"
    m5_data.mkdir()
    (m5_data / "cpu-onnx-tts.json").write_text(
        json.dumps({"model_type": "m5", "model_dir": str(m5_dir), "num_threads": 6}),
        encoding="utf-8",
    )
    reg = SpeechBackendRegistry(m5_data)
    with patch("cpu_onnx_tts_engine.find_spec", return_value=object()):
        snap = reg.snapshot()
        cpu_entry = next(b for b in snap["backends"] if b["id"] == "cpu_onnx")
        assert cpu_entry["available"] and cpu_entry["model_type"] == "m5" and cpu_entry["estimated_ttfa_ms"] == 210
        assert "MOSS M5" in cpu_entry["label"], cpu_entry
        probe = asyncio.run(reg.probe_backend("cpu_onnx"))
        assert probe["ok"] and probe["model_type"] == "m5" and "0 MiB VRAM" in probe["detail"], probe
    assert M5ZeroPrefixRuntime is not None
    # Verify cooperative cancel & streaming PCM16 + CUDA->CPU VRAM-guard downgrade
    with patch.dict(sys.modules, {"onnxruntime": fake_ort, "tokenizers": fake_tok_mod}):
        stream_engine = CpuOnnxTtsEngine(cfg)
        chunks = list(stream_engine.synthesize_stream_pcm16("测试流式。"))
        assert len(chunks) >= 1 and sum(len(c) for c in chunks) == 3840 * 2, chunks
        ev = threading.Event()
        ev.set()
        try:
            list(stream_engine.synthesize_stream_pcm16("取消测试。", cancel_event=ev))
        except ConnectionAbortedError:
            pass
        else:
            raise AssertionError("Pre-set cancel_event must abort M5 streaming immediately")
        stream_engine.release()

    (m5_data / "cpu-onnx-tts.json").write_text(
        json.dumps({"model_type": "m5", "model_dir": str(m5_dir), "num_threads": 6, "device": "cuda"}),
        encoding="utf-8",
    )
    guarded_reg = SpeechBackendRegistry(m5_data, routing_inputs=lambda: {"local_gpu_llm_active": True, "free_vram_mib": 1200})
    assert guarded_reg._effective_cpu_config().device == "cpu"
    cold_low_reg = SpeechBackendRegistry(m5_data, routing_inputs=lambda: {"local_gpu_llm_active": False, "free_vram_mib": 1362})
    assert cold_low_reg._effective_cpu_config().device == "cpu"  # cold start needs >= 2400 MiB
    # Hysteresis: once M5 CUDA is already resident, its own ~1.89 GiB allocation must not trigger thrashing
    cold_low_reg._cpu_engine = object()
    cold_low_reg._cpu_config = CpuOnnxTtsConfig("m5", m5_dir, device="cuda")
    assert cold_low_reg._effective_cpu_config().device == "cuda"
    starved_reg = SpeechBackendRegistry(m5_data, routing_inputs=lambda: {"local_gpu_llm_active": False, "free_vram_mib": 300})
    starved_reg._cpu_engine = object()
    starved_reg._cpu_config = CpuOnnxTtsConfig("m5", m5_dir, device="cuda")
    assert starved_reg._effective_cpu_config().device == "cpu"
    free_reg = SpeechBackendRegistry(m5_data, routing_inputs=lambda: {"local_gpu_llm_active": False, "free_vram_mib": 5000})
    assert free_reg._effective_cpu_config().device == "cuda"

    # Verify WE1 & WE2 frontends wire /api/speak-stream and never hard-reject non-OmniVoice backends
    voice_utils = (ROOT / "fui" / "public" / "js" / "voice-audio-utils.js").read_text(encoding="utf-8")
    for hdr in ("OmniVoice", "CPU-ONNX", "StreamingLocal", "CloudTTS"):
        assert hdr in voice_utils, f"Missing valid X-MOSS-Voice header {hdr} in voice-audio-utils.js"
    assert "!== 'OmniVoice'" not in voice_utils, "fetchWavResponse must not hard-reject non-OmniVoice backends"
    assert "/api/speak-stream" in voice_utils, "requestVoiceStream must wire /api/speak-stream"
    we2_api = (ROOT / "fui-we2" / "js" / "api.js").read_text(encoding="utf-8")
    we2_vox = (ROOT / "fui-we2" / "js" / "telemetry-vox.js").read_text(encoding="utf-8")
    assert "/api/speak-stream" in we2_api and "speakStream" in we2_api, "WE2 api.js must expose speakStream"
    assert "playStreamedSegment" in we2_vox and "splitLongPiece" in we2_vox, "WE2 telemetry-vox.js must stream and bound segments"
    fui_core_speech = (ROOT / "fui-core" / "speech-utils.js").read_text(encoding="utf-8")
    assert "speech-delivery.js" in we2_vox and "speech-utils.js" in we2_vox and "moss.speech.speed" in fui_core_speech, (
        "WE2 must reuse speech-delivery.js and shared fui-core speech speed"
    )

    # Verify m5_prosody_dsp normalization, balanced single-clause splitting, speed scaling, and streaming WSOLA
    from m5_prosody_dsp import (
        M5ClauseStreamProcessor,
        StreamingWsola,
        clamp_speech_speed,
        normalize_m5_spoken_text,
        resolve_m5_emotion_profile,
        resolve_m5_speed,
        split_m5_prosodic_units,
    )

    norm_film = normalize_m5_spoken_text("按本机知识库的《流浪地球2》工程档案，550W当前GPU显存正常。 下一句。")
    assert "流浪地球二" in norm_film and "五五零W" in norm_film and "《" not in norm_film and "。 " not in norm_film and " GPU " in norm_film, norm_film
    ark = (
        "船坞主体是贯通缆束通道加中央支座，外面围着三圈开放格构固定同心环架，"
        "四座外伸双轨作业栈桥供工人和机械臂干活，外缘还有设备平台、轨上往返检修滑台和端部喇叭校验座。"
    )
    ark_units = split_m5_prosodic_units(ark)
    assert len(ark_units) == 4 and all(len(u) <= 36 for u, _ in ark_units), ark_units
    assert any("设备平台、轨上往返检修滑台" in u for u, _ in ark_units), ark_units  # never breaks enumeration 、
    assert 0.75 <= resolve_m5_speed("reply", None) <= 1.05
    assert resolve_m5_speed("verse", 1.0) < resolve_m5_speed("warm", 1.0) < resolve_m5_speed("reply", 1.0)
    assert resolve_m5_speed("reply", 1.0, emotion="somber") < resolve_m5_speed("reply", 1.0, emotion="calm") < resolve_m5_speed("reply", 1.0, emotion="urgent")
    assert resolve_m5_emotion_profile("whisper")["gain_db"] <= -3.0 and resolve_m5_emotion_profile("somber")["pause_scale"] > 1.2
    assert clamp_speech_speed(1.15) == 1.15
    try:
        clamp_speech_speed(2.5)
    except ValueError:
        pass
    else:
        raise AssertionError("Out-of-range speech speed must raise ValueError")
    t_ax = np.arange(24000, dtype=np.float32) / 24000.0
    sine = (0.3 * np.sin(2.0 * np.pi * 220.0 * t_ax)).astype(np.float32)
    wsola = StreamingWsola(1.20, sample_rate=24000)
    out_chunks = [wsola.process(sine[i : i + 4800]) for i in range(0, len(sine), 4800)]
    out_chunks.append(wsola.process(np.empty(0, dtype=np.float32), final=True))
    stretched = np.concatenate([c for c in out_chunks if c.size])
    assert 0.78 <= len(stretched) / len(sine) <= 0.90 and np.isfinite(stretched).all(), len(stretched)
    proc = M5ClauseStreamProcessor(speed=1.05, sample_rate=24000)
    p1 = proc.push(sine[:12000])
    p2 = proc.push(sine[12000:])
    p3 = proc.finish()
    total_p = sum(len(x) for x in (p1, p2, p3))
    assert 17000 <= total_p <= 23000, total_p
    # Verify M5 auto mode never silently falls back to OmniVoice AND degrades M5 CUDA init failure -> M5 CPU (0 VRAM)
    m5_reg = SpeechBackendRegistry(root / "m5-auto-no-omni")
    m5_reg._active = "auto"
    m5_dir = root / "fake-m5-bundle"
    m5_dir.mkdir(parents=True, exist_ok=True)
    for req_f in ("manifest.json", "codec_cached.json", "tokenizer.json", "text_embeddings.npy",
                  "backbone.onnx", "depth_frame.onnx", "codec_decoder_cached.onnx"):
        (m5_dir / req_f).write_text("{}" if req_f.endswith(".json") else "x", encoding="utf-8")
    (m5_dir / "manifest.json").write_text(json.dumps({
        "format_version": 1, "codebooks": 16, "audio_vocab": 2051, "sample_rate": 24000, "hop_length": 1920,
    }), encoding="utf-8")
    (root / "m5-auto-no-omni").mkdir(parents=True, exist_ok=True)
    (root / "m5-auto-no-omni" / "cpu-onnx-tts.json").write_text(json.dumps({
        "model_type": "m5", "model_dir": str(m5_dir), "device": "cuda", "num_threads": 2,
    }), encoding="utf-8")
    with patch("cpu_onnx_tts_engine.find_spec", return_value=object()):
        assert m5_reg.resolve_backend_for("你好世界", "reply") == "cpu_onnx"
        assert m5_reg.resolve_backend_for("你好世界", "verse") == "cpu_onnx"
        assert m5_reg.resolve_backend_for("你好世界", "reply", excluded={"cpu_onnx"}) != "omnivoice"
        seen_devices = []

        class _FakeM5Engine:
            def __init__(self, cfg):
                self.cfg = cfg

            def release(self):
                pass

        async def _fake_stream(engine, spoken, *, speed=1.0, emotion=None, disconnected=None):
            seen_devices.append(engine.cfg.device)
            if engine.cfg.device == "cuda":
                raise RuntimeError("simulated missing cuDNN")
            yield b"\x00\x00" * 400

        async def _check_cuda_to_cpu_fallback():
            with patch("voice_backends.CpuOnnxTtsEngine", _FakeM5Engine), \
                 patch("voice_backends.stream_engine_pcm16_async", _fake_stream):
                chunks = [c async for c in m5_reg.stream_cpu_onnx("测试自动回退。", category="reply")]
            assert seen_devices == ["cuda", "cpu"] and len(chunks) == 1, (seen_devices, len(chunks))

        asyncio.run(_check_cuda_to_cpu_fallback())

    # Verify cooperative cancel drains M5WorkerClient without pipe desync AND early GeneratorExit closes worker
    import struct as _struct
    from m5_onnx_tts import M5WorkerClient, stream_engine_pcm16_async

    client = M5WorkerClient(m5_dir, ort_gpu_dir=m5_dir)
    closed_calls = []
    client.close = lambda: closed_calls.append(1)

    def _make_fake_proc(chunks: list[bytes]):
        stream = BytesIO(b"".join(_struct.pack("<I", len(c)) + c for c in chunks) + _struct.pack("<I", 0))
        return type("_P", (), {"stdin": BytesIO(), "stdout": stream, "poll": staticmethod(lambda: None)})()

    client._ensure_started = lambda: _make_fake_proc([b"\x01\x02", b"\x03\x04", b"\x05\x06"])
    gen = client.synthesize_stream_pcm16("取消测试")
    assert next(gen) == b"\x01\x02"
    gen.close()  # Early GeneratorExit MUST close worker to prevent pipe desync
    assert len(closed_calls) == 1, f"Expected worker close on GeneratorExit, got {closed_calls}"

    # Cooperative cancel_event drain MUST keep warm CUDA worker alive (NOT killed by OSError catch!)
    closed_calls.clear()
    client._ensure_started = lambda: _make_fake_proc([b"\x01\x02", b"\x03\x04"])
    coop_ev = threading.Event()
    coop_gen = client.synthesize_stream_pcm16("协作取消测试", cancel_event=coop_ev)
    assert next(coop_gen) == b"\x01\x02"
    coop_ev.set()
    try:
        list(coop_gen)
    except ConnectionAbortedError:
        pass
    else:
        raise AssertionError("Cooperative cancel must raise ConnectionAbortedError after draining pipe")
    assert closed_calls == [], f"Cooperative cancel must keep warm CUDA worker alive, got close={closed_calls}"

    # Verify stream_engine_pcm16_async drains generator to completion on mid-stream disconnect (no GeneratorExit)
    drained = []

    class _DrainCheckEngine:
        def synthesize_stream_pcm16(self, text, *, speed=1.0, emotion=None, cancel_event=None):
            for idx in range(4):
                if cancel_event is not None and cancel_event.is_set():
                    drained.append(("cancelled_cleanly", idx))
                    raise ConnectionAbortedError("drained")
                yield bytes([idx, idx])
            drained.append(("finished", 4))

    async def _check_async_drain():
        disc = [False]
        got = []
        try:
            async for ch in stream_engine_pcm16_async(_DrainCheckEngine(), "测试", disconnected=lambda: disc[0]):
                got.append(ch)
                disc[0] = True
        except ConnectionAbortedError:
            pass
        assert len(got) == 1 and drained and drained[0][0] == "cancelled_cleanly", (got, drained)

    asyncio.run(_check_async_drain())
    print("  [OK] M5 zero-prefix CPU ONNX discovery, control-token sanitization, streaming split, and probe")


def main() -> None:
    verify_leaf_boundary()
    verify_routing()
    with TemporaryDirectory(prefix="moss-v114-") as work:
        root = Path(work)
        model_dir = verify_discovery(root)
        verify_cpu_synthesis(root, model_dir)
        verify_m5_zero_prefix(root)
        asyncio.run(verify_gpu_warmup_handoff(root))
        asyncio.run(verify_cpu_admission(root))
        with patch.dict(os.environ, {
            "MOSS_CONFIG_DIR": str(root / "config"), "MOSS_DATA_DIR": str(root / "runtime"),
            "MOSS_CPU_TTS_DIR": str(model_dir), "MOSS_SAG_NEURAL_EMBED": "0", "MOSS_SAG_RERANKER_DIR": "",
            "MOSS_SPEECH_PREPARE": "0", "MOSS_WINDOWS_REMINDERS": "0",
        }):
            asyncio.run(verify_http(root, model_dir))
    verify_desktop()
    print("V114_VRAM_TTS_AND_DESKTOP_OK")


if __name__ == "__main__":
    main()
