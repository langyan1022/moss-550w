"""Zero-prefix ONNX runtime & CUDA-Graph streaming worker for native MOSS M5-TTS-50M.

Pure leaf service module (zero imports from ``brain.*``, ``core``, or ``serve``).
Supports:
  - In-process pure-CPU execution (``device="cpu"``, strict 0 MiB VRAM), and
  - Dedicated subprocess CUDA-Graph + TF32 worker (``device="cuda"``, ~1.89 GiB VRAM,
    ~103–170 ms first 160 ms audio, RTF ~0.57x, instant 0 MiB release on close()).
"""

from __future__ import annotations

import asyncio
import gc
import json
import os
from pathlib import Path
import re
import struct
import subprocess
import sys
import tempfile
from threading import Event, Lock
from time import monotonic
from typing import Iterator
from uuid import uuid4

import numpy as np

from m5_prosody_dsp import (
    M5ClauseStreamProcessor, inter_unit_pause_samples, normalize_m5_spoken_text,
    resolve_m5_emotion_profile, split_m5_prosodic_units,
)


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
def _cuda_dll_dirs() -> tuple[str, ...]:
    env_dirs = [p.strip() for p in os.environ.get("MOSS_CUDA_DLL_DIRS", "").split(os.pathsep) if p.strip()]
    studio = Path(os.environ.get("MOSS_VOICESTUDIO_ROOT") or r"E:\VoiceStudio") / "project" / ".venv" / "Lib" / "site-packages" / "torch" / "lib"
    return (
        *env_dirs, r"C:\Program Files\NVIDIA GPU Computing Toolkit\CUDA\v13.1\bin\x64",
        r"C:\Program Files\NVIDIA GPU Computing Toolkit\CUDA\v12.8\bin",
        str(studio), str(Path(sys.prefix) / "Lib" / "site-packages" / "torch" / "lib"),
    )


_ERR_MARKER = 0xFFFFFFFF


def resolve_m5_assets(root: Path) -> dict[str, Path] | None:
    """Resolve a complete zero-prefix M5 ONNX bundle without loading weights."""
    assets: dict[str, Path] = {}
    for filename in M5_REQUIRED_FILES:
        path = root / filename
        if not path.is_file():
            return None
        assets[filename.rsplit(".", 1)[0]] = path
    return assets


def clean_m5_text(text: str) -> str:
    """Strip reserved M5 conditioning control tokens and surrounding whitespace."""
    cleaned = str(text or "")
    for token in _CONTROL_TOKENS:
        if token in cleaned:
            cleaned = cleaned.replace(token, "")
    return cleaned.strip()


def _split_long_text(text: str, limit: int = 36) -> list[str]:
    units = split_m5_prosodic_units(text, hard_max=limit)
    return [u for u, _ in units] or ([clean_m5_text(text)] if clean_m5_text(text) else [])


def _estimate_spoken_units(text: str) -> int:
    """Count spoken Chinese characters plus compact ASCII word units (punctuation excluded)."""
    han = sum(1 for ch in text if "\u3400" <= ch <= "\u9fff")
    words = re.findall(r"[A-Za-z0-9]+", text)
    return han + sum(max(1, (len(w) + 1) // 2) for w in words)


def _build_prompt(text: str, lang: str, caption: str = "") -> str:
    clean_lang = clean_m5_text(lang)
    if clean_lang.lower() in {"none", "null"}:
        clean_lang = ""
    clean_cap = clean_m5_text(caption)
    return (
        f"<|caption_begin|>{clean_cap}<|caption_end|><|accent_begin|><|accent_end|>"
        "<|speaker_start|>None<|speaker_end|>"
        f"<|lang_begin|>{clean_lang}<|lang_end|>{text}"
    )


def _register_cuda_dlls() -> None:
    if os.name != "nt":
        return
    for folder in _cuda_dll_dirs():
        if os.path.isdir(folder):
            try:
                os.add_dll_directory(folder)
            except OSError:
                pass
            if folder not in os.environ.get("PATH", ""):
                os.environ["PATH"] = f"{folder};{os.environ.get('PATH', '')}"


def _create_session(ort, path: Path, options, providers, expected_provider: str):
    session = ort.InferenceSession(str(path), sess_options=options, providers=providers)
    active = session.get_providers()
    if not active or active[0] != expected_provider:
        raise RuntimeError(f"{path.name}: expected {expected_provider}, got {active}")
    if expected_provider == "CPUExecutionProvider" and hasattr(session, "disable_fallback"):
        session.disable_fallback()
    return session


def _float32_to_pcm16_bytes(samples: np.ndarray) -> bytes:
    clipped = np.clip(samples, -1.0, 32767.0 / 32768.0)
    return np.rint(clipped * 32768.0).astype("<i2", copy=False).tobytes()


class M5ZeroPrefixRuntime:
    """In-process M5 zero-prefix synthesizer (CPU 0-VRAM or CUDA-Graph accelerated)."""

    def __init__(
        self, assets: dict[str, Path], *, num_threads: int = 6, lang: str = "Chinese",
        seed: int = 1234, max_frames: int = 360, device: str = "cpu",
        ort_module=None, tokenizer_cls=None,
    ) -> None:
        if device == "cuda":
            _register_cuda_dlls()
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
        self.device = "cuda" if device == "cuda" else "cpu"

        options = ort_module.SessionOptions()
        options.intra_op_num_threads = 2 if self.device == "cuda" else int(num_threads)
        options.inter_op_num_threads = 1
        options.execution_mode = ort_module.ExecutionMode.ORT_SEQUENTIAL
        options.graph_optimization_level = ort_module.GraphOptimizationLevel.ORT_ENABLE_ALL
        if self.device == "cpu":
            options.add_session_config_entry("session.intra_op.allow_spinning", "0")
            options.add_session_config_entry("session.inter_op.allow_spinning", "0")
            provs_std = provs_df = ["CPUExecutionProvider"]
            expected_p0 = "CPUExecutionProvider"
        else:
            cuda_opts = {"device_id": 0, "use_tf32": 1, "arena_extend_strategy": "kSameAsRequested"}
            provs_std = [("CUDAExecutionProvider", cuda_opts), "CPUExecutionProvider"]
            provs_df = [("CUDAExecutionProvider", {**cuda_opts, "enable_cuda_graph": 1}), "CPUExecutionProvider"]
            expected_p0 = "CUDAExecutionProvider"

        self._ort = ort_module
        self._backbone = _create_session(ort_module, assets["backbone"], options, provs_std, expected_p0)
        self._depth = _create_session(ort_module, assets["depth_frame"], options, provs_df, expected_p0)
        self._decoder = _create_session(ort_module, assets["codec_decoder_cached"], options, provs_std, expected_p0)
        self._io_df = None
        if self.device == "cuda" and hasattr(ort_module, "OrtValue"):
            self._h_ov = ort_module.OrtValue.ortvalue_from_shape_and_type((1, int(meta["hidden_size"])), np.float32, "cuda", 0)
            self._n_ov = ort_module.OrtValue.ortvalue_from_shape_and_type((16, 1, int(meta["audio_vocab"])), np.float32, "cuda", 0)
            self._a_ov = ort_module.OrtValue.ortvalue_from_shape_and_type((1,), np.bool_, "cuda", 0)
            self._c_ov = ort_module.OrtValue.ortvalue_from_shape_and_type((1, 16), np.int64, "cuda", 0)
            self._nh_ov = ort_module.OrtValue.ortvalue_from_shape_and_type((1, 1, int(meta["hidden_size"])), np.float32, "cuda", 0)
            io = self._depth.io_binding()
            io.bind_ortvalue_input("hidden", self._h_ov)
            io.bind_ortvalue_input("noise", self._n_ov)
            io.bind_ortvalue_input("allow_eos", self._a_ov)
            io.bind_ortvalue_output("codes", self._c_ov)
            io.bind_ortvalue_output("next_hidden", self._nh_ov)
            self._io_df = io

        self._text_emb = np.load(assets["text_embeddings"], mmap_mode="r", allow_pickle=False)
        if self._text_emb.dtype != np.float32 or self._text_emb.ndim != 2 or self._text_emb.shape[1] != int(meta["hidden_size"]):
            raise ValueError("Invalid M5 text_embeddings.npy shape or dtype")
        self._tokenizer = tokenizer_cls.from_file(str(assets["tokenizer"]))
        if self._tokenizer.get_vocab_size() != self._text_emb.shape[0]:
            raise ValueError("M5 tokenizer and text_embeddings vocabulary sizes differ")

    def close(self) -> None:
        self._io_df = self._backbone = self._depth = self._decoder = None
        self._h_ov = self._n_ov = self._a_ov = self._c_ov = self._nh_ov = None
        gc.collect()

    def _run_depth(self, last: np.ndarray, noise: np.ndarray, allow_eos: bool) -> tuple[np.ndarray, np.ndarray]:
        if self._io_df is not None:
            self._h_ov.update_inplace(np.ascontiguousarray(last, dtype=np.float32))
            self._n_ov.update_inplace(noise)
            self._a_ov.update_inplace(np.array([allow_eos], dtype=np.bool_))
            self._depth.run_with_iobinding(self._io_df)
            return self._c_ov.numpy(), self._nh_ov.numpy()
        return self._depth.run(None, {"hidden": last, "noise": noise, "allow_eos": np.array([allow_eos])})

    def synthesize_stream(
        self, text: str, *, seed: int | None = None, first_frames: int = 4, chunk_frames: int = 6,
        cancel_event: Event | None = None, caption: str = "",
    ) -> Iterator[np.ndarray]:
        """Yield 24 kHz mono float32 PCM chunks incrementally with per-frame cancellation."""
        cleaned = clean_m5_text(text)
        if not cleaned:
            raise ValueError("Empty text after stripping reserved M5 control tokens")
        meta, cmeta = self.meta, self.codec_meta
        eff_cap = caption if meta.get("emotion_captions") else ""
        ids = np.array(self._tokenizer.encode(_build_prompt(cleaned, self.lang, eff_cap)).ids, dtype=np.int64)
        spoken_units = _estimate_spoken_units(cleaned)
        # Ultra-short clauses (<=6 spoken units) use greedy decoding to prevent Gumbel EOS misses;
        # every clause gets a proportional frame ceiling so runaway loops are structurally impossible.
        greedy_short = 0 < spoken_units <= 6
        clause_cap = max(18, spoken_units * 6 + 14) if spoken_units > 0 else self.max_frames
        frame_budget = min(self.max_frames, int(meta.get("max_sequence", 2048)) - int(ids.shape[0]), clause_cap)
        if frame_budget <= int(meta.get("min_frames", 6)):
            raise ValueError("Input text exceeds M5 maximum sequence length")

        hidden = np.ascontiguousarray(self._text_emb[ids][None], dtype=np.float32)
        past = np.empty((meta["layers"], 2, 1, meta["kv_heads"], 0, meta["head_dim"]), dtype=np.float32)
        positions = np.arange(hidden.shape[1], dtype=np.int64)[None]
        c_offset = 0
        c_past = np.zeros((cmeta["layers"], 2, 1, cmeta["kv_heads"], 0, cmeta["head_dim"]), dtype=np.float32)
        c_states = [np.zeros(spec["shape"], dtype=np.float32) for spec in cmeta["states"]]
        rng = np.random.default_rng(self.seed if seed is None else int(seed))
        tiny, min_frames, audio_vocab = np.finfo(np.float32).tiny, int(meta.get("min_frames", 6)), int(meta["audio_vocab"])
        greedy_noise = np.ones((16, 1, audio_vocab), dtype=np.float32) if greedy_short else None
        buf: list[np.ndarray] = []
        decoded, emitted_any = 0, False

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
            if cancel_event is not None and cancel_event.is_set():
                raise ConnectionAbortedError("M5 synthesis cancelled")
            last, past = self._backbone.run(None, {"hidden": hidden, "positions": positions, "past": past})
            noise = greedy_noise if greedy_noise is not None else np.maximum(
                rng.exponential(size=(16, 1, audio_vocab)).astype(np.float32), tiny,
            )
            codes, hidden = self._run_depth(last, noise, idx > min_frames)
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
            if cancel_event is not None and cancel_event.is_set():
                raise ConnectionAbortedError("M5 synthesis cancelled")
            emitted_any = True
            yield decode_slice(buf[decoded:])
        if not emitted_any:
            raise RuntimeError("M5 zero-prefix synthesis produced no audio frames")

    def _iter_clause_waves(
        self, text: str, *, seed: int | None = None, speed: float = 1.0,
        cancel_event: Event | None = None, emotion: str | None = None,
    ) -> Iterator[np.ndarray]:
        units = split_m5_prosodic_units(normalize_m5_spoken_text(text))
        if not units:
            raise ValueError("Empty text after stripping reserved M5 control tokens")
        prof = resolve_m5_emotion_profile(emotion)
        cap, p_scale, gain_db, tilt = str(prof["bucket"]), float(prof["pause_scale"]), float(prof["gain_db"]), float(prof["tilt"])
        prev_kind = "comma"
        for index, (seg, boundary_kind) in enumerate(units):
            if index > 0:
                pause_n = inter_unit_pause_samples(prev_kind, speed=speed, sample_rate=self.sample_rate, pause_scale=p_scale)
                yield np.zeros(pause_n, dtype=np.float32)
            prev_kind = boundary_kind
            seg_seed = None if seed is None else int(seed) + index
            seg_speed = 1.0 if (_estimate_spoken_units(seg) <= 4 and 0.85 <= speed <= 1.05) else speed
            proc = M5ClauseStreamProcessor(speed=seg_speed, sample_rate=self.sample_rate, gain_db=gain_db, tilt=tilt)
            for chunk in self.synthesize_stream(seg, seed=seg_seed, cancel_event=cancel_event, caption=cap):
                out_pcm = proc.push(chunk)
                if out_pcm.size:
                    yield out_pcm
            tail_pcm = proc.finish()
            if tail_pcm.size:
                yield tail_pcm

    def synthesize_stream_pcm16(
        self, text: str, *, seed: int | None = None, speed: float = 1.0,
        cancel_event: Event | None = None, emotion: str | None = None,
    ) -> Iterator[bytes]:
        for wave in self._iter_clause_waves(text, seed=seed, speed=speed, cancel_event=cancel_event, emotion=emotion):
            yield _float32_to_pcm16_bytes(wave)

    def synthesize_pcm(
        self, text: str, *, seed: int | None = None, speed: float = 1.0,
        cancel_event: Event | None = None, emotion: str | None = None,
    ) -> tuple[np.ndarray, int]:
        waves = list(self._iter_clause_waves(text, seed=seed, speed=speed, cancel_event=cancel_event, emotion=emotion))
        if not waves:
            raise RuntimeError("M5 zero-prefix synthesis produced no audio frames")
        return np.clip(np.concatenate(waves).astype(np.float32, copy=False), -1.0, 32767.0 / 32768.0), self.sample_rate


class M5WorkerClient:
    """Dedicated subprocess CUDA-Graph M5 worker (0 MiB VRAM leak when closed)."""

    def __init__(
        self, model_dir: Path, *, ort_gpu_dir: Path, num_threads: int = 2,
        lang: str = "Chinese", seed: int = 1234, max_frames: int = 360,
    ) -> None:
        self.model_dir = model_dir
        self.ort_gpu_dir = ort_gpu_dir
        self.num_threads, self.lang, self.seed, self.max_frames = int(num_threads), clean_m5_text(lang), int(seed), int(max_frames)
        self.sample_rate, self.device = 24000, "cuda"
        self._proc: subprocess.Popen | None = None
        self._lock, self._last_used = Lock(), 0.0

    def _ensure_started(self) -> subprocess.Popen:
        if self._proc is not None and self._proc.poll() is None:
            self._last_used = monotonic()
            return self._proc
        env = os.environ.copy()
        env["PYTHONUTF8"], env["PYTHONUNBUFFERED"] = "1", "1"
        extra_paths = [str(self.ort_gpu_dir), str(Path(__file__).resolve().parent)]
        prev_pp = env.get("PYTHONPATH", "")
        env["PYTHONPATH"] = os.pathsep.join((*extra_paths, *([prev_pp] if prev_pp else ())))
        dll_dirs = [d for d in _cuda_dll_dirs() if os.path.isdir(d)]
        if dll_dirs:
            env["PATH"] = os.pathsep.join((*dll_dirs, env.get("PATH", "")))
        cmd = [
            sys.executable, "-u", str(Path(__file__).resolve()), "--worker",
            "--model-dir", str(self.model_dir), "--threads", str(self.num_threads),
            "--lang", self.lang, "--seed", str(self.seed), "--max-frames", str(self.max_frames),
        ]
        self._proc = subprocess.Popen(
            cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            env=env, bufsize=0, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        line = self._proc.stdout.readline() if self._proc.stdout else b""
        if not line or not line.startswith(b"READY"):
            self.close()
            raise RuntimeError("M5 CUDA worker failed to initialize")
        self._last_used = monotonic()
        return self._proc

    def prewarm(self) -> bool:
        with self._lock:
            self._ensure_started()
        return True

    def unload_if_idle(self, max_idle_s: float) -> bool:
        if max_idle_s <= 0 or self._proc is None or self._proc.poll() is not None or self._last_used <= 0:
            return False
        if monotonic() - self._last_used < max_idle_s or not self._lock.acquire(blocking=False):
            return False
        try:
            if self._proc is None or self._proc.poll() is not None or monotonic() - self._last_used < max_idle_s:
                return False
            self.close()
            return True
        finally:
            self._lock.release()

    def close(self) -> None:
        proc, self._proc, self._last_used = self._proc, None, 0.0
        if proc is None:
            return
        for act in (lambda: proc.stdin and proc.stdin.close(), lambda: (proc.terminate(), proc.wait(timeout=2.0))):
            try:
                act()
            except (OSError, subprocess.SubprocessError):
                try:
                    proc.kill()
                except OSError:
                    pass

    @staticmethod
    def _read_exact(stream, size: int) -> bytes:
        buf = bytearray()
        while len(buf) < size:
            chunk = stream.read(size - len(buf))
            if not chunk:
                raise RuntimeError("M5 CUDA worker stream closed unexpectedly")
            buf.extend(chunk)
        return bytes(buf)

    def synthesize_stream_pcm16(
        self, text: str, *, seed: int | None = None, speed: float = 1.0,
        cancel_event: Event | None = None, emotion: str | None = None,
    ) -> Iterator[bytes]:
        cleaned = normalize_m5_spoken_text(text)
        if not cleaned:
            raise ValueError("Empty text after stripping reserved M5 control tokens")
        cancel_path = Path(tempfile.gettempdir()) / f"moss-m5-cancel-{uuid4().hex}.flag" if cancel_event is not None else None
        with self._lock:
            proc = self._ensure_started()
            assert proc.stdin is not None and proc.stdout is not None
            payload_req = {"text": cleaned, "seed": self.seed if seed is None else int(seed), "speed": float(speed), "emotion": emotion}
            if cancel_path is not None:
                payload_req["cancel_file"] = str(cancel_path)
            proc.stdin.write((json.dumps(payload_req, ensure_ascii=False) + "\n").encode("utf-8"))
            proc.stdin.flush()
            aborted = completed = False
            touch_list = getattr(cancel_event, "_touch_paths", None)
            if cancel_path is not None and isinstance(touch_list, list):
                touch_list.append(cancel_path)
            def _mark_aborted() -> None:
                nonlocal aborted
                aborted = True
                if cancel_path is not None:
                    cancel_path.touch(exist_ok=True)
            try:
                while True:
                    if cancel_event is not None and cancel_event.is_set() and not aborted:
                        _mark_aborted()
                    (nbytes,) = struct.unpack("<I", self._read_exact(proc.stdout, 4))
                    if nbytes == 0:
                        completed = True
                        break
                    if nbytes == _ERR_MARKER:
                        (elen,) = struct.unpack("<I", self._read_exact(proc.stdout, 4))
                        completed = True
                        raise RuntimeError(self._read_exact(proc.stdout, elen).decode("utf-8", errors="replace") or "M5 CUDA worker error")
                    chunk = self._read_exact(proc.stdout, nbytes)
                    if aborted or (cancel_event is not None and cancel_event.is_set()):
                        _mark_aborted()
                        continue
                    yield chunk
                if aborted:
                    raise ConnectionAbortedError("M5 CUDA synthesis cancelled")
            except ConnectionAbortedError:
                raise
            except (OSError, RuntimeError):
                self.close()
                raise
            finally:
                if cancel_path is not None and isinstance(touch_list, list) and cancel_path in touch_list:
                    touch_list.remove(cancel_path)
                if not completed:
                    self.close()
                self._last_used = monotonic() if self._proc is not None else 0.0
                if cancel_path is not None:
                    cancel_path.unlink(missing_ok=True)

    def synthesize_stream(self, text: str, *, seed: int | None = None, speed: float = 1.0, cancel_event: Event | None = None, emotion: str | None = None) -> Iterator[np.ndarray]:
        for raw in self.synthesize_stream_pcm16(text, seed=seed, speed=speed, cancel_event=cancel_event, emotion=emotion):
            yield np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0

    def synthesize_pcm(self, text: str, *, seed: int | None = None, speed: float = 1.0, cancel_event: Event | None = None, emotion: str | None = None) -> tuple[np.ndarray, int]:
        parts = list(self.synthesize_stream(text, seed=seed, speed=speed, cancel_event=cancel_event, emotion=emotion))
        if not parts:
            raise RuntimeError("M5 CUDA worker returned no audio")
        return np.concatenate(parts).astype(np.float32, copy=False), self.sample_rate


def create_m5_runtime(assets: dict[str, Path], config) -> M5ZeroPrefixRuntime | M5WorkerClient:
    """Create either CUDA-Graph subprocess worker or strict 0-VRAM in-process CPU runtime."""
    device, ort_gpu_raw = str(getattr(config, "device", "cpu") or "cpu").strip().lower(), str(getattr(config, "ort_gpu_dir", "") or "").strip()
    if device == "cuda" and ort_gpu_raw:
        ort_gpu_path = Path(ort_gpu_raw).expanduser()
        if not ort_gpu_path.is_absolute():
            ort_gpu_path = (Path(config.model_dir).expanduser() / ort_gpu_path).resolve()
        if (ort_gpu_path / "onnxruntime").is_dir():
            return M5WorkerClient(assets["manifest"].parent, ort_gpu_dir=ort_gpu_path, num_threads=config.num_threads, lang=config.lang, seed=config.seed, max_frames=config.max_frames)
    return M5ZeroPrefixRuntime(assets, num_threads=config.num_threads, lang=config.lang, seed=config.seed, max_frames=config.max_frames, device="cpu")


async def stream_engine_pcm16_async(engine, text: str, *, speed: float = 1.0, emotion: str | None = None, disconnected=None):
    """Run synchronous M5 PCM16 streaming on a worker thread with cooperative cancel."""
    cancel_ev, queue, loop = Event(), asyncio.Queue(), asyncio.get_running_loop()
    cancel_ev._touch_paths = []  # type: ignore[attr-defined]

    def _trigger_cancel() -> None:
        cancel_ev.set()
        for p in tuple(getattr(cancel_ev, "_touch_paths", ())):
            try: p.touch(exist_ok=True)
            except OSError: pass

    def worker() -> None:
        try:
            for chunk in engine.synthesize_stream_pcm16(text, speed=speed, emotion=emotion, cancel_event=cancel_ev):
                if cancel_ev.is_set() or (disconnected is not None and disconnected()):
                    _trigger_cancel()
                    continue
                loop.call_soon_threadsafe(queue.put_nowait, ("chunk", chunk))
            loop.call_soon_threadsafe(queue.put_nowait, ("done", None))
        except ConnectionAbortedError:
            loop.call_soon_threadsafe(queue.put_nowait, ("abort", None))
        except Exception as exc:
            loop.call_soon_threadsafe(queue.put_nowait, ("err", exc))

    task = asyncio.create_task(asyncio.to_thread(worker))
    try:
        while True:
            if disconnected is not None and disconnected():
                _trigger_cancel()
                raise ConnectionAbortedError()
            kind, payload = await queue.get()
            if kind == "chunk":
                yield payload
            elif kind == "done":
                break
            elif kind == "abort":
                raise ConnectionAbortedError()
            else:
                raise payload
    finally:
        _trigger_cancel()
        await asyncio.gather(task, return_exceptions=True)


def _run_worker_main() -> None:
    import argparse
    ap = argparse.ArgumentParser()
    for flg, kw in (("--worker", {"action": "store_true"}), ("--model-dir", {"required": True}), ("--threads", {"type": int, "default": 2}),
                    ("--lang", {"default": "Chinese"}), ("--seed", {"type": int, "default": 1234}), ("--max-frames", {"type": int, "default": 360})):
        ap.add_argument(flg, **kw)
    args = ap.parse_args()
    assets = resolve_m5_assets(Path(args.model_dir).resolve())
    if assets is None:
        raise SystemExit("Missing M5 assets")
    rt = M5ZeroPrefixRuntime(assets, num_threads=args.threads, lang=args.lang, seed=args.seed, max_frames=args.max_frames, device="cuda")
    for _ in rt.synthesize_stream("你好。"):
        pass
    out = sys.stdout.buffer
    out.write(b"READY\n")
    out.flush()
    for raw_line in sys.stdin.buffer:
        line = raw_line.decode("utf-8", errors="replace").strip()
        if not line:
            continue
        try:
            req = json.loads(line)
            cfile = req.get("cancel_file")
            cancel = type("_C", (), {"is_set": staticmethod(lambda: bool(cfile and os.path.exists(cfile)))})() if cfile else None
            base_seed, req_speed, req_emo = req.get("seed"), float(req.get("speed") or 1.0), req.get("emotion")
            for raw_pcm in rt.synthesize_stream_pcm16(req["text"], seed=base_seed, speed=req_speed, emotion=req_emo, cancel_event=cancel):
                if raw_pcm:
                    out.write(struct.pack("<I", len(raw_pcm)) + raw_pcm); out.flush()
            out.write(struct.pack("<I", 0)); out.flush()
        except ConnectionAbortedError:
            out.write(struct.pack("<I", 0)); out.flush()
        except Exception as exc:
            err = str(exc).encode("utf-8", errors="replace")[:400]
            out.write(struct.pack("<II", _ERR_MARKER, len(err)) + err); out.flush()


if __name__ == "__main__":
    _run_worker_main()
