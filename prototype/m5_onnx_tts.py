"""Zero-prefix CPU ONNX runtime for native MOSS M5-TTS-50M exports (0 MiB VRAM).

Pure leaf service module (zero imports from ``brain.*``, ``core``, or ``serve``).
Loads only the three zero-prefix graphs (``backbone.onnx``, ``depth_frame.onnx``,
``codec_decoder_cached.onnx``) plus ``text_embeddings.npy`` (mmap) and ``tokenizer.json``,
skipping ``codec_encoder.onnx`` and reference-audio prefill entirely.
"""

from __future__ import annotations

import json
from pathlib import Path
import re
from typing import Iterator

import numpy as np


M5_REQUIRED_FILES: tuple[str, ...] = (
    "manifest.json", "codec_cached.json", "tokenizer.json", "text_embeddings.npy",
    "backbone.onnx", "depth_frame.onnx", "codec_decoder_cached.onnx",
)
M5_EXPECTED_MANIFEST: dict[str, int | float] = {
    "format_version": 1, "codebooks": 16, "audio_vocab": 2051, "sample_rate": 24000, "hop_length": 1920,
}
_CONTROL_TOKENS: tuple[str, ...] = (
    "<|caption_begin|>", "<|caption_end|>", "<|lang_begin|>", "<|lang_end|>",
    "<|accent_begin|>", "<|accent_end|>", "<|speaker_start|>", "<|speaker_end|>",
)
_SENTENCE_SPLIT_RE = re.compile(r"(?<=[。！？!?；;\n])\s*")
_LONG_TEXT_SPLIT_THRESHOLD = 120
_SEGMENT_PAUSE_SAMPLES = 1440  # 60 ms at 24 kHz between split long-text sentences


def resolve_m5_assets(root: Path) -> dict[str, Path] | None:
    """Resolve a complete zero-prefix M5 ONNX bundle without loading weights."""
    assets: dict[str, Path] = {}
    for filename in M5_REQUIRED_FILES:
        path = root / filename
        if not path.is_file():
            return None
        key = filename.rsplit(".", 1)[0]
        assets[key] = path
    return assets


def clean_m5_text(text: str) -> str:
    """Strip reserved M5 conditioning control tokens and surrounding whitespace."""
    cleaned = str(text or "")
    for token in _CONTROL_TOKENS:
        if token in cleaned:
            cleaned = cleaned.replace(token, "")
    return cleaned.strip()


def _split_long_text(text: str, limit: int = _LONG_TEXT_SPLIT_THRESHOLD) -> list[str]:
    if len(text) <= limit:
        return [text]
    parts = [seg.strip() for seg in _SENTENCE_SPLIT_RE.split(text) if seg and seg.strip()]
    if len(parts) <= 1:
        return [text]
    grouped: list[str] = []
    buf = ""
    for part in parts:
        if buf and len(buf) + len(part) > limit:
            grouped.append(buf)
            buf = part
        else:
            buf = f"{buf}{part}" if buf else part
    if buf:
        grouped.append(buf)
    return grouped or [text]


def _build_prompt(text: str, lang: str) -> str:
    clean_lang = clean_m5_text(lang)
    if clean_lang.lower() in {"none", "null"}:
        clean_lang = ""
    return (
        "<|caption_begin|><|caption_end|><|accent_begin|><|accent_end|>"
        "<|speaker_start|>None<|speaker_end|>"
        f"<|lang_begin|>{clean_lang}<|lang_end|>{text}"
    )


def _create_cpu_session(ort, path: Path, options):
    session = ort.InferenceSession(str(path), sess_options=options, providers=["CPUExecutionProvider"])
    active = session.get_providers()
    if not active or active[0] != "CPUExecutionProvider":
        raise RuntimeError(f"{path.name}: expected CPUExecutionProvider, got {active}")
    if hasattr(session, "disable_fallback"):
        session.disable_fallback()
    return session


class M5ZeroPrefixRuntime:
    """Stateful CPU-only M5 zero-prefix synthesizer (single-caller serialized by engine lock)."""

    def __init__(
        self, assets: dict[str, Path], *, num_threads: int = 6, lang: str = "Chinese",
        seed: int = 1234, max_frames: int = 360, ort_module=None, tokenizer_cls=None,
    ) -> None:
        if ort_module is None:
            import onnxruntime as ort_module
        if tokenizer_cls is None:
            from tokenizers import Tokenizer as tokenizer_cls

        meta = json.loads(assets["manifest"].read_text(encoding="utf-8"))
        for key, expected in M5_EXPECTED_MANIFEST.items():
            if meta.get(key) != expected:
                raise ValueError(f"Unsupported M5 manifest field {key}={meta.get(key)!r}")
        self.meta = meta
        self.sample_rate = int(meta["sample_rate"])
        self.codec_meta = json.loads(assets["codec_cached"].read_text(encoding="utf-8"))
        self.lang = clean_m5_text(lang)
        self.seed = int(seed)
        self.max_frames = max(int(meta.get("min_frames", 6)) + 1, int(max_frames))

        options = ort_module.SessionOptions()
        options.intra_op_num_threads = int(num_threads)
        options.inter_op_num_threads = 1
        options.execution_mode = ort_module.ExecutionMode.ORT_SEQUENTIAL
        options.graph_optimization_level = ort_module.GraphOptimizationLevel.ORT_ENABLE_ALL
        options.add_session_config_entry("session.intra_op.allow_spinning", "0")
        options.add_session_config_entry("session.inter_op.allow_spinning", "0")

        self._backbone = _create_cpu_session(ort_module, assets["backbone"], options)
        self._depth = _create_cpu_session(ort_module, assets["depth_frame"], options)
        self._decoder = _create_cpu_session(ort_module, assets["codec_decoder_cached"], options)

        self._text_emb = np.load(assets["text_embeddings"], mmap_mode="r", allow_pickle=False)
        if self._text_emb.dtype != np.float32 or self._text_emb.ndim != 2 or self._text_emb.shape[1] != int(meta["hidden_size"]):
            raise ValueError("Invalid M5 text_embeddings.npy shape or dtype")
        self._tokenizer = tokenizer_cls.from_file(str(assets["tokenizer"]))
        if self._tokenizer.get_vocab_size() != self._text_emb.shape[0]:
            raise ValueError("M5 tokenizer and text_embeddings vocabulary sizes differ")

    def synthesize_stream(
        self, text: str, *, seed: int | None = None, first_frames: int = 2, chunk_frames: int = 4,
    ) -> Iterator[np.ndarray]:
        """Yield 24 kHz mono float32 PCM chunks incrementally on pure CPU."""
        cleaned = clean_m5_text(text)
        if not cleaned:
            raise ValueError("Empty text after stripping reserved M5 control tokens")

        meta = self.meta
        cmeta = self.codec_meta
        ids = np.array(self._tokenizer.encode(_build_prompt(cleaned, self.lang)).ids, dtype=np.int64)
        max_seq = int(meta.get("max_sequence", 2048))
        frame_budget = min(self.max_frames, max_seq - int(ids.shape[0]))
        if frame_budget <= int(meta.get("min_frames", 6)):
            raise ValueError("Input text exceeds M5 maximum sequence length")

        hidden = np.ascontiguousarray(self._text_emb[ids][None], dtype=np.float32)
        past = np.empty((meta["layers"], 2, 1, meta["kv_heads"], 0, meta["head_dim"]), dtype=np.float32)
        positions = np.arange(hidden.shape[1], dtype=np.int64)[None]
        c_offset = 0
        c_past = np.zeros((cmeta["layers"], 2, 1, cmeta["kv_heads"], 0, cmeta["head_dim"]), dtype=np.float32)
        c_states = [np.zeros(spec["shape"], dtype=np.float32) for spec in cmeta["states"]]
        rng = np.random.default_rng(self.seed if seed is None else int(seed))
        tiny = np.finfo(np.float32).tiny
        min_frames = int(meta.get("min_frames", 6))
        audio_vocab = int(meta["audio_vocab"])

        buf: list[np.ndarray] = []
        decoded = 0
        emitted_any = False

        def decode_slice(codes_slice: list[np.ndarray]) -> np.ndarray:
            nonlocal c_offset, c_past, c_states
            chunk_c = np.ascontiguousarray(np.stack(codes_slice, axis=0).T[None], dtype=np.int64)
            feed = dict(zip(cmeta["inputs"], [chunk_c, np.array([c_offset], dtype=np.int64), c_past, *c_states]))
            pcm, c_past, *c_states = self._decoder.run(None, feed)
            c_offset += int(chunk_c.shape[-1])
            pcm1d = np.asarray(pcm, dtype=np.float32).reshape(-1)
            if not pcm1d.size or not np.isfinite(pcm1d).all():
                raise RuntimeError("M5 codec decoder returned non-finite or empty PCM")
            return pcm1d

        for idx in range(frame_budget):
            last, past = self._backbone.run(None, {"hidden": hidden, "positions": positions, "past": past})
            noise = np.maximum(rng.exponential(size=(16, 1, audio_vocab)).astype(np.float32), tiny)
            codes, hidden = self._depth.run(
                None,
                {"hidden": last, "noise": noise, "allow_eos": np.array([idx > min_frames])},
            )
            positions = np.array([[positions[0, -1] + 1]], dtype=np.int64)
            if np.all(codes == 0):
                break
            buf.append(np.clip(codes[0] - 1, 0, 2047))
            need = first_frames if not emitted_any else chunk_frames
            if len(buf) - decoded >= need:
                emitted_any = True
                yield decode_slice(buf[decoded:])
                decoded = len(buf)

        if len(buf) > decoded:
            emitted_any = True
            yield decode_slice(buf[decoded:])

        if not emitted_any:
            raise RuntimeError("M5 zero-prefix synthesis produced no audio frames")

    def synthesize_pcm(self, text: str, *, seed: int | None = None) -> tuple[np.ndarray, int]:
        """Synthesize full mono float32 PCM (splitting only very long multi-sentence paragraphs)."""
        cleaned = clean_m5_text(text)
        if not cleaned:
            raise ValueError("Empty text after stripping reserved M5 control tokens")
        segments = _split_long_text(cleaned)
        waves: list[np.ndarray] = []
        pause = np.zeros(_SEGMENT_PAUSE_SAMPLES, dtype=np.float32)
        for index, seg in enumerate(segments):
            seg_seed = None if seed is None else int(seed) + index
            if index > 0:
                waves.append(pause)
            waves.extend(self.synthesize_stream(seg, seed=seg_seed))
        samples = np.concatenate(waves).astype(np.float32, copy=False)
        samples = np.clip(samples, -1.0, 32767.0 / 32768.0)
        return samples, self.sample_rate
