"""CPU-only CAM++ speaker verification for the local ASR gate."""
from __future__ import annotations

from datetime import datetime, timezone
from hashlib import file_digest
import io
import json
import os
from pathlib import Path
import sqlite3
from threading import Lock, RLock
import wave

import numpy as np

from cognitive_utils import redact_secrets

STRICTNESS_THRESHOLDS = {"loose": 0.42, "standard": 0.54, "strict": 0.66}
MAX_VOICEPRINT_SAMPLES = 8
MIN_ENROLL_SPEECH_SEC = 0.55
MIN_VERIFY_SPEECH_SEC = 0.25
CPU_PROVIDER = "CPUExecutionProvider"

_SAMPLE_RATE = 16000
_FRAME_SIZE = 400
_HOP_SIZE = 160
_FFT_SIZE = 512
_MEL_BINS = 80
_EMBEDDING_SIZE = 192
_MAX_WAV_SECONDS = 60
_POVEY = np.hanning(_FRAME_SIZE).astype(np.float32) ** 0.85


def _mel_filters() -> np.ndarray:
    knots = np.linspace(1127 * np.log1p(20 / 700), 1127 * np.log1p(7600 / 700), _MEL_BINS + 2)
    bins = (1127 * np.log1p(np.fft.rfftfreq(_FFT_SIZE, 1 / _SAMPLE_RATE) / 700))[:, None]
    rising = (bins - knots[:-2]) / (knots[1:-1] - knots[:-2])
    falling = (knots[2:] - bins) / (knots[2:] - knots[1:-1])
    return np.maximum(0, np.minimum(rising, falling)).astype(np.float32)


_MEL_FILTERS = _mel_filters()


def pcm16_bytes_to_float32(raw_bytes: bytes) -> np.ndarray:
    if len(raw_bytes) % 2:
        raise ValueError("Invalid PCM16 audio length")
    return np.frombuffer(raw_bytes, dtype="<i2").astype(np.float32) / 32768


def _validate_wav_length(frames: int, sample_rate: int) -> None:
    if sample_rate <= 0 or not 0 <= frames <= sample_rate * _MAX_WAV_SECONDS:
        raise ValueError("Invalid WAV duration")


def _read_wave(raw_bytes: bytes) -> tuple[np.ndarray, int]:
    with wave.open(io.BytesIO(raw_bytes), "rb") as source:
        channels, width, rate = source.getnchannels(), source.getsampwidth(), source.getframerate()
        frames = source.getnframes()
        _validate_wav_length(frames, rate)
        data = source.readframes(frames)
    if len(data) != frames * channels * width:
        raise ValueError("Truncated WAV audio")
    if width == 1:
        samples = np.frombuffer(data, dtype=np.uint8).astype(np.float32) - 128
    elif width == 3:
        low, mid, high = np.frombuffer(data, dtype=np.uint8).reshape(-1, 3).astype(np.int32).T
        samples = ((low | (mid << 8) | (high << 16)) ^ 0x800000) - 0x800000
    else:
        samples = np.frombuffer(data, dtype=f"<i{width}")
    mono = samples.reshape(-1, channels).mean(axis=1, dtype=np.float32)
    return mono / np.float32(1 << (8 * width - 1)), rate


def _read_wav(raw_bytes: bytes) -> np.ndarray:
    try:
        samples, rate = _read_wave(raw_bytes)
    except (EOFError, wave.Error):
        try:
            import soundfile

            with soundfile.SoundFile(io.BytesIO(raw_bytes)) as source:
                if source.format not in {"WAV", "WAVEX", "RF64"}:
                    raise ValueError("Expected WAV audio")
                rate = source.samplerate
                _validate_wav_length(source.frames, rate)
                samples = source.read(dtype="float32", always_2d=True).mean(axis=1)
        except (ImportError, OSError, RuntimeError) as error:
            raise ValueError("Invalid WAV audio") from error
    if not np.isfinite(samples).all():
        raise ValueError("Invalid WAV samples")
    np.clip(samples, -1, 1, out=samples)
    if rate != _SAMPLE_RATE and samples.size:
        count = round(samples.size * _SAMPLE_RATE / rate)
        positions = np.arange(count) * (rate / _SAMPLE_RATE)
        samples = np.interp(positions, np.arange(samples.size), samples).astype(np.float32)
    return samples


def extract_fbank80(raw_bytes: bytes, *, is_pcm16: bool = False) -> tuple[np.ndarray, float]:
    """Return a (1, T, 80) CAM++ feature tensor and the voiced duration in seconds."""
    samples = pcm16_bytes_to_float32(raw_bytes) if is_pcm16 else _read_wav(raw_bytes)
    hops = samples[:samples.size - samples.size % _HOP_SIZE].reshape(-1, _HOP_SIZE)
    if hops.size:
        rms = np.sqrt(np.mean((hops - hops.mean(axis=1, keepdims=True)) ** 2, axis=1))
        floor = min(float(np.percentile(rms, 20)) * 2.5, float(rms.max()) * 0.15)
        samples = hops[rms > max(0.002, floor)].reshape(-1)
    else:
        samples = hops.reshape(-1)
    speech_sec = samples.size / _SAMPLE_RATE
    if samples.size < _FRAME_SIZE:
        return np.empty((1, 0, _MEL_BINS), dtype=np.float32), speech_sec

    frames = np.lib.stride_tricks.sliding_window_view(samples, _FRAME_SIZE)[::_HOP_SIZE].copy()
    frames -= frames.mean(axis=1, keepdims=True)
    frames[:, 1:] -= 0.97 * frames[:, :-1]
    frames[:, 0] *= 1 - 0.97
    spectrum = np.fft.rfft(frames * (_POVEY * 32768), n=_FFT_SIZE)
    power = (spectrum.real ** 2 + spectrum.imag ** 2).astype(np.float32)
    features = np.log(np.maximum(power @ _MEL_FILTERS, 1e-10))
    features -= features.mean(axis=0)
    return features[None, :, :], speech_sec


def _discover_model() -> Path | None:
    root = Path(__file__).resolve().parent
    override = os.environ.get("MOSS_VOICEPRINT_MODEL")
    candidates = [root / "data/models/campplus-zh.onnx"]
    if override:
        candidates.insert(0, Path(override))
    for path in candidates:
        try:
            path = path.expanduser()
            if path.is_file():
                return path.resolve()
        except (OSError, RuntimeError, ValueError):
            continue
    return None


def _unit_embedding(value) -> np.ndarray:
    vector = np.asarray(value, dtype=np.float32).reshape(-1)
    if vector.size != _EMBEDDING_SIZE or not np.isfinite(vector).all():
        raise ValueError("Invalid voiceprint embedding")
    norm = np.linalg.norm(vector.astype(np.float64))
    if norm <= 0:
        raise ValueError("Empty voiceprint embedding")
    return (vector / norm).astype(np.float32)


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


class VoiceprintGate:
    def __init__(self, db: sqlite3.Connection, *, db_lock=None, embedder=None):
        self.db = db
        self._db_lock = db_lock if db_lock is not None else RLock()
        self._embedder = embedder
        self._model_lock = Lock()
        self._model_path = None
        self._model_sha256 = ""
        self._session = None
        self._last_event = None
        with self._db_lock, self.db:
            self.db.execute("""CREATE TABLE IF NOT EXISTS voiceprint_config (
                id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL DEFAULT 1,
                strictness TEXT NOT NULL DEFAULT 'standard', updated_at TEXT NOT NULL
            )""")
            self.db.execute("""CREATE TABLE IF NOT EXISTS voiceprint_samples (
                id INTEGER PRIMARY KEY AUTOINCREMENT, owner_code TEXT NOT NULL DEFAULT 'MOSS',
                label TEXT NOT NULL DEFAULT '', duration_sec REAL NOT NULL,
                embedding_json TEXT NOT NULL, created_at TEXT NOT NULL, model_sha256 TEXT NOT NULL DEFAULT ''
            )""")
            self.db.execute("INSERT OR IGNORE INTO voiceprint_config(id, updated_at) VALUES (1, ?)", (_now(),))
            columns = {row[1] for row in self.db.execute("PRAGMA table_info(voiceprint_samples)")}
            if "model_sha256" not in columns:
                self.db.execute("ALTER TABLE voiceprint_samples ADD COLUMN model_sha256 TEXT NOT NULL DEFAULT ''")

    @property
    def model_available(self) -> bool:
        if self._embedder is not None:
            return True
        with self._model_lock:
            if self._session is None:
                self._model_path = _discover_model()
                if self._model_path is not None:
                    try:
                        import onnxruntime

                        session = onnxruntime.InferenceSession(str(self._model_path), providers=[CPU_PROVIDER])
                        if session.get_providers() == [CPU_PROVIDER]:
                            with self._model_path.open("rb") as model:
                                self._model_sha256 = file_digest(model, "sha256").hexdigest()[:16]
                            self._session = session
                    except Exception:
                        # An optional native dependency or unusable model must leave ASR available.
                        self._session = None
            return self._session is not None

    def _config(self) -> tuple[bool, str]:
        enabled, strictness = self.db.execute("SELECT enabled, strictness FROM voiceprint_config WHERE id=1").fetchone()
        return bool(enabled), strictness

    def _sample_count(self) -> int:
        return self.db.execute("SELECT COUNT(*) FROM voiceprint_samples").fetchone()[0]

    def is_active(self) -> bool:
        with self._db_lock:
            enabled, _ = self._config()
            enrolled = enabled and self._sample_count() > 0
        return enrolled and self.model_available

    def _embed(self, features: np.ndarray) -> np.ndarray:
        try:
            if self._embedder is not None:
                output = self._embedder(features)
            else:
                output = self._session.run(None, {self._session.get_inputs()[0].name: features})[0]
            return _unit_embedding(output)
        except Exception as error:
            raise ValueError("Voiceprint inference failed") from error

    def status(self) -> dict:
        available = self.model_available
        fields = ("id", "label", "duration_sec", "created_at", "model_sha256")
        with self._db_lock:
            enabled, strictness = self._config()
            rows = self.db.execute("SELECT id, label, duration_sec, created_at, model_sha256 FROM voiceprint_samples ORDER BY id")
            samples = [dict(zip(fields, row)) for row in rows]
            last_event = self._last_event.copy() if self._last_event is not None else None
        model_path = ""
        if self._model_path is not None:
            model_path = redact_secrets(str(self._model_path))
            model_path = "[REDACTED]/campplus-zh.onnx" if Path(model_path).name == "campplus-zh.onnx" else "[REDACTED]"
        return {
            "model_available": available,
            "model_path": model_path,
            "model_sha256": self._model_sha256,
            "model_mismatch": any(
                self._model_sha256 and sample["model_sha256"] not in ("", self._model_sha256) for sample in samples
            ),
            "vram_mib": 0,
            "provider_policy": CPU_PROVIDER,
            "enabled": enabled,
            "active": enabled and bool(samples) and available,
            "degraded": enabled and bool(samples) and not available,
            "strictness": strictness,
            "threshold": STRICTNESS_THRESHOLDS[strictness],
            "thresholds": dict(STRICTNESS_THRESHOLDS),
            "sample_count": len(samples),
            "max_samples": MAX_VOICEPRINT_SAMPLES,
            "samples": samples,
            "last_event": last_event,
        }

    def configure(self, *, enabled: bool | None = None, strictness: str | None = None) -> dict:
        if enabled is not None and not isinstance(enabled, bool):
            raise ValueError("Voiceprint enabled must be a boolean")
        if strictness is not None and (
            not isinstance(strictness, str) or strictness not in STRICTNESS_THRESHOLDS
        ):
            raise ValueError("Invalid voiceprint strictness")
        with self._db_lock, self.db:
            self.db.execute("""UPDATE voiceprint_config SET enabled=COALESCE(?, enabled),
                strictness=COALESCE(?, strictness), updated_at=? WHERE id=1""", (enabled, strictness, _now()))
        return self.status()

    def enroll_audio(self, raw_bytes: bytes, *, is_pcm16: bool = False, label: str = "") -> dict:
        if not self.model_available:
            raise ValueError("Voiceprint model unavailable")
        with self._db_lock:
            if self._sample_count() >= MAX_VOICEPRINT_SAMPLES:
                raise ValueError("Voiceprint sample limit reached")
        features, speech_sec = extract_fbank80(raw_bytes, is_pcm16=is_pcm16)
        if speech_sec < MIN_ENROLL_SPEECH_SEC:
            raise ValueError("Voiceprint enrollment audio is too short")
        embedding = self._embed(features)
        duration, created_at = round(speech_sec, 2), _now()
        with self._db_lock, self.db:
            cursor = self.db.execute("""INSERT INTO voiceprint_samples(
                label, duration_sec, embedding_json, created_at, model_sha256)
                SELECT ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM voiceprint_samples) < ?""",
                (label, duration, json.dumps(embedding.tolist()), created_at, self._model_sha256, MAX_VOICEPRINT_SAMPLES))
            if not cursor.rowcount:
                raise ValueError("Voiceprint sample limit reached")
            sample = {"id": cursor.lastrowid, "label": label, "duration_sec": duration, "created_at": created_at,
                      "model_sha256": self._model_sha256}
        return {"ok": True, "sample": sample, "status": self.status()}

    def delete_sample(self, sample_id: int) -> dict | None:
        with self._db_lock, self.db:
            deleted = self.db.execute("DELETE FROM voiceprint_samples WHERE id=?", (sample_id,)).rowcount
        return self.status() if deleted else None

    def clear_samples(self) -> dict:
        with self._db_lock, self.db:
            self.db.execute("DELETE FROM voiceprint_samples")
            self._last_event = None
        return self.status()

    def verify_audio(self, raw_bytes: bytes, *, is_pcm16: bool = False, record_event: bool = True) -> dict:
        with self._db_lock:
            enabled, strictness = self._config()
            rows = self.db.execute("SELECT embedding_json, model_sha256 FROM voiceprint_samples").fetchall()
        threshold = STRICTNESS_THRESHOLDS[strictness]
        if not rows or not enabled or not self.model_available:
            reason = "open" if not rows else "disabled" if not enabled else "model_unavailable"
            return dict(allowed=True, gated=False, reason=reason, score=None, threshold=threshold)
        result = dict(allowed=False, gated=True, reason="too_short", score=0.0, threshold=threshold)
        compatible = [encoded for encoded, model_hash in rows if model_hash in ("", self._model_sha256)]
        if not compatible:
            result["reason"] = "model_mismatch"
        else:
            try:
                features, speech_sec = extract_fbank80(raw_bytes, is_pcm16=is_pcm16)
            except ValueError:
                result["reason"] = "invalid_audio"
            else:
                if speech_sec >= MIN_VERIFY_SPEECH_SEC:
                    try:
                        embedding = self._embed(features)
                    except ValueError:
                        result["reason"] = "inference_error"
                    else:
                        samples = np.asarray([json.loads(encoded) for encoded in compatible], dtype=np.float32)
                        centroid = samples.mean(axis=0)
                        norm = np.linalg.norm(centroid)
                        centroid_cosine = np.dot(embedding, centroid / norm) if norm > 1e-12 else 0.0
                        best_cosine = (samples @ embedding).max()
                        score = round(float(np.clip(0.65 * centroid_cosine + 0.35 * best_cosine, -1, 1)), 4)
                        allowed = score >= threshold
                        result.update(allowed=allowed, reason="matched" if allowed else "mismatch",
                                      score=score, speech_sec=round(speech_sec, 2))
        if record_event:
            with self._db_lock:
                self._last_event = dict(result, created_at=_now())
        return result
