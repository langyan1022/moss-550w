"""Offline regression gate for CPU ONNX discovery, VRAM routing, and the wake hotkey."""

from __future__ import annotations

import ast
import asyncio
import json
import os
from pathlib import Path
import re
from tempfile import TemporaryDirectory
from unittest.mock import patch

from aiohttp import DummyCookieJar
from aiohttp.test_utils import TestClient, TestServer

from cognitive_utils import redact_secrets
from cpu_tts_router import discover_cpu_onnx_tts, select_speech_engine, vram_routing_snapshot
from gate_static_audit import LEAF_NO_BRAIN_MODULES, ROOT


ROUTE = "/api/voice/vram-routing"
MODELS = {
    "zipvoice": ("encoder.int8.onnx", "decoder.int8.onnx", "tokens.txt", "lexicon.txt"),
    "nano": ("moss_tts_prefill.onnx", "moss_tts_decode_step.onnx", "tokenizer.model"),
    "kokoro": ("kokoro-v1.0.onnx", "voices-v1.0.bin"),
}


def verify_leaf_boundary() -> None:
    module = "cpu_tts_router.py"
    assert module in LEAF_NO_BRAIN_MODULES
    source = ast.parse((ROOT / module).read_text(encoding="utf-8"))
    for node in ast.walk(source):
        if isinstance(node, ast.Import):
            assert all(alias.name.partition(".")[0] != "brain" for alias in node.names)
        elif isinstance(node, ast.ImportFrom):
            assert (node.module or "").partition(".")[0] != "brain"

    gate = ast.parse((ROOT / "release_gate.py").read_text(encoding="utf-8"))
    stage, = (node for node in gate.body if isinstance(node, ast.FunctionDef) and node.name == "run_stage_unit")
    suite = Path(__file__).stem.removeprefix("verify_")
    assert any(isinstance(node, ast.Constant) and node.value in (suite, Path(__file__).name) for node in ast.walk(stage))
    print("  [OK] CPU router leaf and Stage 2 wiring")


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
    for sample in ("short", "long"):
        assert snapshot[sample]["engine"] == "cpu_onnx" and snapshot[sample]["vram_mib"] == 0, snapshot
    print("  [OK] ZipVoice, Nano, and Kokoro discovery, missing paths, redaction, and routing snapshot")
    return model_paths[0]


def verify_routing() -> None:
    long = "The inspection checklist describes the equipment and records each observation separately."
    scenarios = (
        ("local GPU LLM active", {"local_gpu_llm_active": True}, "cpu_onnx", True),
        ("low free VRAM", {"free_vram_mib": 2799}, "cpu_onnx", True),
        ("short auto response", {"text": " " + "好" * 48 + " ", "free_vram_mib": 5500}, "cpu_onnx", False),
        ("long auto response", {"free_vram_mib": 2800}, "omnivoice", False),
        ("explicit OmniVoice under pressure", {"mode": "omnivoice", "local_gpu_llm_active": True,
                                               "free_vram_mib": 2399}, "cpu_onnx", True),
        ("CPU TTS missing", {"local_gpu_llm_active": True, "cpu_tts_available": False}, "streaming", True),
        ("no safe engine under pressure", {"free_vram_mib": 2799, "cpu_tts_available": False,
                                           "streaming_available": False}, "unavailable", True),
        ("explicit OmniVoice at safe boundary", {"mode": "omnivoice", "local_gpu_llm_active": True,
                                                 "free_vram_mib": 2400}, "omnivoice", False),
        ("explicit streaming", {"mode": "streaming", "text": "好"}, "streaming", False),
        ("explicit CPU TTS", {"mode": "cpu_onnx"}, "cpu_onnx", False),
        ("OmniVoice missing", {"omnivoice_available": False}, "streaming", False),
        ("CPU is the only engine", {"omnivoice_available": False, "streaming_available": False}, "cpu_onnx", False),
    )
    for label, overrides, engine, guarded in scenarios:
        result = select_speech_engine(**{"text": long, "cpu_tts_available": True, **overrides})
        assert result["engine"] == engine and result["reason"], (label, result)
        assert result["exclusive_gpu_safe"] is True and result["vram_guard_triggered"] is guarded, (label, result)
        assert (result["vram_mib"] > 0 if engine == "omnivoice" else result["vram_mib"] == 0), (label, result)
    print("  [OK] VRAM exclusivity, explicit mode safety, character boundary, and fallback policy")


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
            assert allowed["short"]["engine"] == "cpu_onnx", allowed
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
