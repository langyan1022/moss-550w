"""Discover local CPU ONNX assets and select speech engines within the 8 GiB policy."""

from __future__ import annotations

import json
import os
from pathlib import Path

from cognitive_utils import redact_secrets
from cpu_onnx_tts_engine import CpuOnnxTtsConfig, CpuOnnxTtsError, cpu_onnx_readiness, resolve_model_assets


PROTOTYPE = Path(__file__).resolve().parent
VOICE_TRIALS = PROTOTYPE.parent.parent / "tts" / "voice-trials"
CPU_TTS_DEFAULT_CONFIG = PROTOTYPE / "cpu-onnx-tts.default.json"
DEFAULT_ROOTS = (
    PROTOTYPE / "data" / "models" / "moss-m5-r336-onnx",
    PROTOTYPE / "data" / "models" / "moss-m5-r335-onnx",
    PROTOTYPE / "data" / "models" / "moss-m5-r331-onnx",
    PROTOTYPE / "data" / "models" / "moss-solo-onnx",
    VOICE_TRIALS / "zipvoice-model" / "sherpa-onnx-zipvoice-distill-int8-zh-en-emilia",
    VOICE_TRIALS / "nano-model" / "models" / "MOSS-TTS-Nano-100M-ONNX",
    PROTOTYPE / "data" / "models" / "kokoro-onnx",
    PROTOTYPE / "data" / "models" / "zipvoice-onnx",
)
# ZipVoice is non-streaming. The host cold benchmark includes model initialization.
ESTIMATED_TTFA_MS = {"m5": 210, "zipvoice": 8814, "nano": 650, "kokoro": 350}
OMNIVOICE_MIN_VRAM_MIB = 2400
AUTO_MIN_FREE_VRAM_MIB = 2800
AUTO_SHORT_REPLY_MAX_CHARS = 90
EXPLICIT_MODES = frozenset({"cpu_onnx", "omnivoice", "streaming"})


def read_cpu_onnx_config(data_dir: Path) -> CpuOnnxTtsConfig:
    path = data_dir / "cpu-onnx-tts.json"
    if not path.is_file():
        path = CPU_TTS_DEFAULT_CONFIG
    try:
        config = json.loads(path.read_text(encoding="utf-8"))
        model_dir = (path.parent / config.pop("model_dir")).resolve()
        reference = config.pop("reference_audio", None)
        reference_audio = (path.parent / reference).resolve() if reference else None
        rules = config.pop("rule_fsts", "")
        rule_fsts = ",".join(str((path.parent / rule.strip()).resolve()) for rule in rules.split(",") if rule.strip())
        ort_gpu = config.pop("ort_gpu_dir", "")
        ort_gpu_dir = str((path.parent / ort_gpu).resolve()) if isinstance(ort_gpu, str) and ort_gpu.strip() else ""
        return CpuOnnxTtsConfig(
            model_dir=model_dir, reference_audio=reference_audio, rule_fsts=rule_fsts,
            ort_gpu_dir=ort_gpu_dir, **config,
        )
    except (OSError, ValueError, KeyError, TypeError, AttributeError, RuntimeError) as exc:
        raise CpuOnnxTtsError("invalid_cpu_onnx_config", "CPU ONNX TTS 配置无效。") from exc


def cpu_onnx_status(data_dir: Path) -> dict:
    try:
        return cpu_onnx_readiness(read_cpu_onnx_config(data_dir))
    except CpuOnnxTtsError as exc:
        return {"vram_mib": 0, **exc.as_dict()}


def _model_files(files: dict[str, Path]) -> tuple[str, list[Path]] | None:
    """Recognize additional inventory layouts that do not use Sherpa."""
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
        sherpa = resolve_model_assets(model_dir)
        model = (sherpa[0], list(sherpa[1].values())) if sherpa else _model_files(files)
        if model is None:
            return None, [path for path in entries if path.is_dir()]
        backend, model_files = model
    except (OSError, ValueError):
        return None, []

    format_path = redact_secrets if redact_paths else str
    return {
        "backend": backend,
        "model_dir": format_path(str(model_dir)),
        "files": [format_path(str(path)) for path in model_files],
        "vram_mib": 0,
        "estimated_ttfa_ms": ESTIMATED_TTFA_MS.get(backend),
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
    gpu_llm_exclusive: bool = False,
    free_vram_mib: float | None = None, cpu_tts_available: bool = False,
    omnivoice_available: bool = True, streaming_available: bool = True, short_char_limit: int = 48,
    cpu_model_type: str | None = None, background: bool = False, cloud_available: bool = False,
    prefer_short_backend: bool = True, allow_omnivoice_cpu: bool = False,
) -> dict:
    """Apply routing policy without sending guarded requests to a GPU engine."""
    mode = mode.strip().lower()
    short = not background and len(text.strip()) <= short_char_limit
    cpu_eligible = cpu_tts_available and (not short or cpu_model_type != "zipvoice" or mode == "cpu_onnx")
    explicit_guard = (
        mode == "omnivoice" and (gpu_llm_exclusive or (
            local_gpu_llm_active and free_vram_mib is not None and free_vram_mib < OMNIVOICE_MIN_VRAM_MIB
        ))
    )
    low_vram = free_vram_mib is not None and free_vram_mib < AUTO_MIN_FREE_VRAM_MIB
    if explicit_guard or (mode == "auto" and (local_gpu_llm_active or low_vram)):
        reason = "local_gpu_llm_active" if local_gpu_llm_active else "low_free_vram"
        if explicit_guard:
            reason = "gpu_llm_exclusive" if gpu_llm_exclusive else "insufficient_vram_for_explicit_omnivoice"
        if cpu_eligible:
            return _decision("cpu_onnx", reason, guard=True)
        if mode == "auto" and short and cloud_available:
            return _decision("cloud_tts", reason, guard=True)
        if allow_omnivoice_cpu and omnivoice_available:
            return _decision("omnivoice_cpu", reason, guard=True)
        return _decision("unavailable", "no_zero_vram_engine_available", guard=True)

    if mode in EXPLICIT_MODES:
        return _decision(mode, "explicit_mode")
    if mode != "auto":
        raise ValueError("Unsupported speech engine mode")
    if short and prefer_short_backend:
        if cpu_eligible:
            return _decision("cpu_onnx", "short_utterance")
        if streaming_available:
            return _decision("streaming", "short_utterance")
        if cloud_available:
            return _decision("cloud_tts", "short_utterance")
    if omnivoice_available:
        return _decision("omnivoice", "high_fidelity")
    if streaming_available:
        return _decision("streaming", "omnivoice_unavailable")
    if cpu_eligible:
        return _decision("cpu_onnx", "omnivoice_and_streaming_unavailable")
    return _decision("unavailable", "no_engine_available")


def vram_routing_snapshot(*, local_gpu_llm_active=False, free_vram_mib=None, search_roots=None, data_dir=None) -> dict:
    discovery = discover_cpu_onnx_tts(search_roots)
    inputs = {"local_gpu_llm_active": local_gpu_llm_active, "free_vram_mib": free_vram_mib}
    status = None if data_dir is None else cpu_onnx_status(data_dir)
    if status is not None:
        discovery["configured"] = status
    cpu_policy = {"cpu_tts_available": status["ok"] if status is not None else discovery["available"],
                  "allow_omnivoice_cpu": True,
                  "cpu_model_type": (status or {}).get("model_type", (discovery["primary"] or {}).get("backend"))}
    return {
        "cpu_onnx": discovery,
        "inputs": {**inputs, "sample": True},
        "short": select_speech_engine(text="收到。", short_char_limit=AUTO_SHORT_REPLY_MAX_CHARS, **cpu_policy, **inputs),
        "long": select_speech_engine(
            text="This long sample represents a speech request for high-fidelity narration.",
            background=True, **cpu_policy, **inputs,
        ),
    }
