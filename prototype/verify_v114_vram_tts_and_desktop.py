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
    for module in ("cpu_tts_router.py", "cpu_onnx_tts_engine.py"):
        assert module in LEAF_NO_BRAIN_MODULES
        content = (ROOT / module).read_text(encoding="utf-8")
        if module == "cpu_onnx_tts_engine.py":
            assert len(content.splitlines()) <= 260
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


def main() -> None:
    verify_leaf_boundary()
    verify_routing()
    with TemporaryDirectory(prefix="moss-v114-") as work:
        root = Path(work)
        model_dir = verify_discovery(root)
        verify_cpu_synthesis(root, model_dir)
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
