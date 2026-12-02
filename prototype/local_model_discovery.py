"""Choose the newest supported local 4B Qwen GGUF without changing CLI flags."""

from __future__ import annotations

import os
from pathlib import Path
import re


_GENERATIONS = (
    (re.compile(r"qwen[-_ ]*4[-_ ]*4b(?![a-z0-9])"), "moss-chat-qwen4-4b"),
    (re.compile(r"qwen[-_ ]*3[.]8[-_ ]*4b(?![a-z0-9])"), "moss-chat-qwen38-4b"),
    (re.compile(r"qwen[-_ ]*3[.]6[-_ ]*4b(?![a-z0-9])"), "moss-chat-qwen36-4b"),
    (re.compile(r"qwen[-_ ]*3[.]5[-_ ]*4b(?![a-z0-9])"), None),
)
_QUANTIZATIONS = ("q4_k_m", "q5_k_m", "q6_k", "q8_0")
_MAX_SCAN_DEPTH = 5


def _generation(filename: str) -> tuple[int, str | None] | None:
    name = filename.casefold()
    for priority, (pattern, alias) in enumerate(_GENERATIONS):
        if pattern.search(name):
            return priority, alias
    return None


def _rank(path: Path) -> tuple[int, int, str] | None:
    match = _generation(path.name)
    if match is None or path.suffix.casefold() != ".gguf":
        return None
    name = path.stem.casefold().replace("-", "_")
    quant = next((i for i, marker in enumerate(_QUANTIZATIONS) if marker in name), len(_QUANTIZATIONS))
    return match[0], quant, str(path).casefold()


def _iter_gguf(root: Path):
    if not root.is_dir():
        return
    for current, dirs, filenames in os.walk(root):
        depth = len(Path(current).relative_to(root).parts)
        if depth >= _MAX_SCAN_DEPTH:
            dirs.clear()
        for filename in filenames:
            if filename.casefold().endswith(".gguf"):
                yield Path(current) / filename


def resolve_local_model_spec(
    default_weights: Path,
    default_model: str = "moss-chat-qwen35-4b",
    search_roots=None,
) -> tuple[Path, str]:
    """Return ``(weights, alias)`` with explicit weights ahead of a bounded scan."""
    selected = None
    override = os.environ.get("MOSS_LOCAL_WEIGHTS", "").strip()
    if override:
        candidate = Path(os.path.expandvars(override)).expanduser()
        if candidate.is_file():
            selected = candidate
    if selected is None:
        roots = search_roots if search_roots is not None else (
            Path.home() / ".lmstudio" / "models", Path("F:/moss/models")
        )
        ranked = ((rank, path) for root in roots for path in _iter_gguf(Path(root))
                  if (rank := _rank(path)) is not None)
        selected = min(ranked, default=((99, 99, ""), Path(default_weights)))[1]
    generation = _generation(selected.name)
    inferred_alias = generation[1] if generation and generation[1] else default_model
    return selected, os.environ.get("MOSS_LOCAL_MODEL", "").strip() or inferred_alias
