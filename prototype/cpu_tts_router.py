"""Discover local CPU ONNX assets and select speech engines within the 8 GiB policy."""

from __future__ import annotations

import os
from pathlib import Path

from cognitive_utils import redact_secrets


PROTOTYPE = Path(__file__).resolve().parent
VOICE_TRIALS = PROTOTYPE.parent.parent / "tts" / "voice-trials"
DEFAULT_ROOTS = (
    VOICE_TRIALS / "zipvoice-model" / "sherpa-onnx-zipvoice-distill-int8-zh-en-emilia",
    VOICE_TRIALS / "nano-model" / "models" / "MOSS-TTS-Nano-100M-ONNX",
    PROTOTYPE / "data" / "models" / "kokoro-onnx",
    PROTOTYPE / "data" / "models" / "zipvoice-onnx",
)
ESTIMATED_TTFA_MS = {"zipvoice": 900, "nano": 650, "kokoro": 350}
OMNIVOICE_MIN_VRAM_MIB = 2400
AUTO_MIN_FREE_VRAM_MIB = 2800
EXPLICIT_MODES = frozenset({"cpu_onnx", "omnivoice", "streaming"})


def _model_files(files: dict[str, Path]) -> tuple[str, list[Path]] | None:
    """Identify supported export layouts by their graph and companion files."""
    zipvoice_graphs = {
        name for name in files if name.endswith(".onnx")
        and name.startswith(("encoder.", "decoder.", "encoder_", "decoder_"))
    }
    if (
        {"tokens.txt", "lexicon.txt"} <= files.keys()
        and any(name.startswith("encoder") for name in zipvoice_graphs)
        and any(name.startswith("decoder") for name in zipvoice_graphs)
    ):
        assets = zipvoice_graphs | {"tokens.txt", "lexicon.txt", "vocos_24khz.onnx"}
        return "zipvoice", [path for name, path in files.items() if name in assets]

    nano_graphs = {"moss_tts_prefill.onnx", "moss_tts_decode_step.onnx"}
    if (nano_graphs | {"tokenizer.model"}) <= files.keys():
        return "nano", [
            path for name, path in files.items()
            if name.startswith("moss_tts_") or name in {
                "tokenizer.model", "tts_browser_onnx_meta.json", "browser_poc_manifest.json",
            }
        ]

    kokoro_graphs = {
        name for name in files if name.endswith(".onnx") and name.startswith(("kokoro", "model."))
    }
    voice_packs = {name for name in files if name.startswith("voices") and name.endswith(".bin")}
    if kokoro_graphs and voice_packs:
        assets = kokoro_graphs | voice_packs | {"tokens.txt", "lexicon-us-en.txt", "lexicon-zh.txt"}
        return "kokoro", [path for name, path in files.items() if name in assets]
    return None


def _scan_model_dir(model_dir: Path, *, redact_paths: bool) -> tuple[dict | None, list[Path]]:
    try:
        entries = sorted(model_dir.iterdir(), key=lambda path: path.name.casefold())
        files = {path.name.casefold(): path for path in entries if path.is_file()}
        model = _model_files(files)
        if model is None:
            return None, [path for path in entries if path.is_dir()]
        backend, model_files = model
        if backend == "zipvoice" and "vocos_24khz.onnx" not in files:
            vocoder = model_dir.parent / "vocos_24khz.onnx"
            if vocoder.is_file():
                model_files.append(vocoder)
    except (OSError, ValueError):
        return None, []

    format_path = redact_secrets if redact_paths else str
    return {
        "backend": backend,
        "model_dir": format_path(str(model_dir)),
        "files": [format_path(str(path)) for path in model_files],
        "vram_mib": 0,
        "estimated_ttfa_ms": ESTIMATED_TTFA_MS[backend],
    }, []


def discover_cpu_onnx_tts(search_roots=None, *, redact_paths: bool = True) -> dict:
    """List model assets without loading weights. Raw paths are for filesystem callers."""
    if search_roots is None:
        configured = os.environ.get("MOSS_CPU_TTS_DIR", "").split(os.pathsep)
        search_roots = (*filter(None, configured), *DEFAULT_ROOTS)
    elif isinstance(search_roots, (str, os.PathLike)):
        search_roots = (search_roots,)

    roots = dict.fromkeys(Path(root) for root in search_roots if root)
    format_path = redact_secrets if redact_paths else str
    searched_roots = []
    candidates = []
    seen_models = set()
    for root in roots:
        try:
            root = root.expanduser().resolve()
        except (OSError, RuntimeError, ValueError):
            searched_roots.append(format_path(str(root)))
            continue
        searched_roots.append(format_path(str(root)))
        candidate, children = _scan_model_dir(root, redact_paths=redact_paths)
        for model_dir in children or [root]:
            if model_dir in seen_models:
                continue
            seen_models.add(model_dir)
            found = candidate if model_dir == root else _scan_model_dir(model_dir, redact_paths=redact_paths)[0]
            if found is not None:
                candidates.append(found)

    return {
        "available": bool(candidates),
        "primary": candidates[0] if candidates else None,
        "candidates": candidates,
        "searched_roots": searched_roots,
    }


def _decision(engine: str, reason: str, *, guard: bool = False) -> dict:
    return {
        "engine": engine,
        "vram_mib": OMNIVOICE_MIN_VRAM_MIB if engine == "omnivoice" else 0,
        "reason": reason,
        "exclusive_gpu_safe": True,
        "vram_guard_triggered": guard,
    }


def select_speech_engine(
    *, text: str, mode: str = "auto", local_gpu_llm_active: bool = False,
    free_vram_mib: float | None = None, cpu_tts_available: bool = False,
    omnivoice_available: bool = True, streaming_available: bool = True, short_char_limit: int = 48,
) -> dict:
    """Apply routing policy. Streaming must consume zero VRAM on this host."""
    mode = mode.strip().lower()
    explicit_guard = (
        mode == "omnivoice" and local_gpu_llm_active
        and free_vram_mib is not None and free_vram_mib < OMNIVOICE_MIN_VRAM_MIB
    )
    low_vram = free_vram_mib is not None and free_vram_mib < AUTO_MIN_FREE_VRAM_MIB
    if explicit_guard or (mode == "auto" and (local_gpu_llm_active or low_vram)):
        reason = "local_gpu_llm_active" if local_gpu_llm_active else "low_free_vram"
        if explicit_guard:
            reason = "insufficient_vram_for_explicit_omnivoice"
        if cpu_tts_available:
            return _decision("cpu_onnx", reason, guard=True)
        if streaming_available:
            return _decision("streaming", reason, guard=True)
        return _decision("unavailable", "no_zero_vram_engine_available", guard=True)

    if mode in EXPLICIT_MODES:
        return _decision(mode, "explicit_mode")
    if mode != "auto":
        raise ValueError("Unsupported speech engine mode")
    if len(text.strip()) <= short_char_limit:
        if cpu_tts_available:
            return _decision("cpu_onnx", "short_utterance")
        if streaming_available:
            return _decision("streaming", "short_utterance")
    if omnivoice_available:
        return _decision("omnivoice", "high_fidelity")
    if streaming_available:
        return _decision("streaming", "omnivoice_unavailable")
    if cpu_tts_available:
        return _decision("cpu_onnx", "omnivoice_and_streaming_unavailable")
    return _decision("unavailable", "no_engine_available")


def vram_routing_snapshot(*, local_gpu_llm_active=False, free_vram_mib=None, search_roots=None) -> dict:
    discovery = discover_cpu_onnx_tts(search_roots)
    inputs = {"local_gpu_llm_active": local_gpu_llm_active, "free_vram_mib": free_vram_mib}
    return {
        "cpu_onnx": discovery,
        "inputs": {**inputs, "sample": True},
        "short": select_speech_engine(text="收到。", cpu_tts_available=discovery["available"], **inputs),
        "long": select_speech_engine(
            text="This long sample represents a speech request for high-fidelity narration.",
            cpu_tts_available=discovery["available"], **inputs,
        ),
    }
