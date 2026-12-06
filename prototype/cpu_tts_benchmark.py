"""Measure local ONNX graph loading with the CPU execution provider."""

from __future__ import annotations

import json
from pathlib import Path
from time import perf_counter

import cpu_tts_router
from cognitive_utils import redact_secrets


CPU_PROVIDER = "CPUExecutionProvider"
PREFERRED_GRAPHS = frozenset({
    "backbone.onnx",
    "depth_frame.onnx",
    "codec_decoder_cached.onnx",
    "encoder.int8.onnx",
    "decoder.int8.onnx",
    "moss_tts_prefill.onnx",
    "moss_tts_decode_step.onnx",
})


def _file_size(path: Path) -> int:
    try:
        return path.stat().st_size
    except OSError:
        return 0


def _load_graph(ort, path: Path) -> dict:
    report = {"path": redact_secrets(str(path)), "ok": False}
    started = perf_counter()
    session = None
    try:
        session = ort.InferenceSession(str(path), providers=[CPU_PROVIDER])
        load_ms = round((perf_counter() - started) * 1000, 2)
        providers = list(session.get_providers())
        report.update(
            load_ms=load_ms,
            providers=providers,
            inputs=[item.name for item in session.get_inputs()],
            outputs=[item.name for item in session.get_outputs()],
            ok=providers == [CPU_PROVIDER],
        )
    except Exception as exc:
        report["error"] = redact_secrets(str(exc))
    finally:
        del session
    return report


def benchmark_cpu_onnx_tts(
    *, search_roots=None, load_sessions: bool = True, max_graphs_per_candidate: int = 2,
) -> dict:
    """Report disk size and CPU load results for each discovered local TTS model."""
    if max_graphs_per_candidate < 0:
        raise ValueError("max_graphs_per_candidate must be non-negative")
    discovery = cpu_tts_router.discover_cpu_onnx_tts(search_roots, redact_paths=False)
    try:
        import onnxruntime as ort
    except (ImportError, OSError):
        ort = None

    candidates = []
    for candidate in discovery["candidates"]:
        files = [Path(path) for path in candidate["files"]]
        graphs = []
        if load_sessions and ort is not None:
            graph_paths = sorted(
                (path for path in files if path.suffix.lower() == ".onnx"),
                key=lambda path: path.name.lower() not in PREFERRED_GRAPHS,
            )
            graphs = [_load_graph(ort, path) for path in graph_paths[:max_graphs_per_candidate]]
        candidates.append({
            "backend": candidate["backend"],
            "model_dir": redact_secrets(str(candidate["model_dir"])),
            "files": [redact_secrets(str(path)) for path in files],
            "total_mb": sum(_file_size(path) for path in files) / (1024 ** 2),
            "graphs": graphs,
            "ready": bool(graphs) and all(graph["ok"] for graph in graphs),
        })
    return {
        "ok": True,
        "onnxruntime_available": ort is not None,
        "provider_policy": CPU_PROVIDER,
        "gpu_vram_mib": 0,
        "candidates": candidates,
        "ready_count": sum(candidate["ready"] for candidate in candidates),
    }


if __name__ == "__main__":
    print(json.dumps(benchmark_cpu_onnx_tts(), ensure_ascii=False, indent=2))
