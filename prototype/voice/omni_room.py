"""Add short, centered reflections to a local OmniVoice WAV or in-memory PCM stream."""
import io
import shutil
from functools import lru_cache
from pathlib import Path
import wave

import numpy as np
try:
    from scipy import signal
    from scipy.io import wavfile
except ImportError:
    signal = None
    wavfile = None


def _fft_convolve(a: np.ndarray, b: np.ndarray) -> np.ndarray:
    if signal is not None:
        return signal.fftconvolve(a, b, mode="full")
    out_len = len(a) + len(b) - 1
    n_fft = 1 << (out_len - 1).bit_length()
    return np.fft.irfft(np.fft.rfft(a, n_fft) * np.fft.rfft(b, n_fft), n_fft)[:out_len]


def _bandpass_ir(impulse: np.ndarray, rate: int, lo_hz: float = 135.0, hi_hz: float = 4600.0) -> np.ndarray:
    hi = min(hi_hz, 0.43 * rate)
    if signal is not None:
        band = signal.butter(2, [lo_hz, hi], fs=rate, btype="bandpass", output="sos")
        return signal.sosfilt(band, impulse)
    spec = np.fft.rfft(impulse)
    freqs = np.fft.rfftfreq(len(impulse), d=1.0 / rate)
    hp = 1.0 / np.sqrt(1.0 + np.power(lo_hz / np.maximum(freqs, 1e-3), 4.0))
    hp[0] = 0.0
    lp = 1.0 / np.sqrt(1.0 + np.power(freqs / hi, 4.0))
    return np.fft.irfft(spec * hp * lp, n=len(impulse))


def _write_wav_bytes(rate: int, pcm_i16: np.ndarray) -> bytes:
    buf = io.BytesIO()
    if wavfile is not None:
        wavfile.write(buf, int(rate), pcm_i16)
        return buf.getvalue()
    channels = 1 if pcm_i16.ndim == 1 else int(pcm_i16.shape[1])
    with wave.open(buf, "wb") as handle:
        handle.setparams((channels, 2, int(rate), 0, "NONE", "not compressed"))
        handle.writeframes(np.ascontiguousarray(pcm_i16, dtype="<i2").tobytes())
    return buf.getvalue()


def _read_wav_bytes(wav_bytes: bytes) -> tuple[int, np.ndarray]:
    if wavfile is not None:
        rate, raw = wavfile.read(io.BytesIO(wav_bytes))
        return int(rate), raw
    with wave.open(io.BytesIO(wav_bytes), "rb") as handle:
        rate = handle.getframerate()
        ch = handle.getnchannels()
        sw = handle.getsampwidth()
        raw_b = handle.readframes(handle.getnframes())
    if sw != 2:
        raise ValueError(f"Unsupported PCM sample width: {sw}")
    arr = np.frombuffer(raw_b, dtype="<i2")
    if ch > 1:
        arr = arr.reshape(-1, ch)
    return int(rate), arr


def _gated_power(samples, rate):
    """K-weighted, gated power for matching mono and stereo program loudness."""
    a = 10 ** (4 / 40)
    omega = 2 * np.pi * 1500 / rate
    c = np.cos(omega)
    t = np.sqrt(2 * a) * np.sin(omega)
    b = a * np.array([a + 1 + (a - 1) * c + t, -2 * (a - 1 + (a + 1) * c),
                      a + 1 + (a - 1) * c - t])
    den = [a + 1 - (a - 1) * c + t, 2 * (a - 1 - (a + 1) * c), a + 1 - (a - 1) * c - t]
    if signal is None:
        return float(np.mean(np.square(samples).sum(axis=1)))
    weighted = signal.lfilter(b, den, samples, axis=0)
    # 38 Hz second-order high-pass with Q=0.5.
    k = np.tan(np.pi * 38 / rate)
    weighted = signal.lfilter([1, -2, 1], [(1+k)**2, 2*(k*k-1), (1-k)**2], weighted, axis=0)
    power = np.square(weighted).sum(axis=1)
    window = round(0.4 * rate)
    if len(power) < window:
        return float(power.mean())
    running = np.r_[0, np.cumsum(power)]
    block_start = np.arange(0, len(power) - window + 1, round(0.1 * rate))
    blocks = (running[block_start + window] - running[block_start]) / window
    audible = blocks[blocks > 10 ** ((-70 + 0.691) / 10)]
    if not audible.size:
        return float(power.mean())
    return float(audible[audible > 0.1 * audible.mean()].mean())


@lru_cache(maxsize=4)
def _reflections(rate):
    """Synthetic stereo impulse response. Silence at the input produces silence."""
    length = round(0.42 * rate)
    middle = np.zeros(length)
    side = np.zeros(length)
    for delay, gain in [(0.013, 0.19), (0.022, 0.13), (0.034, -0.10), (0.048, 0.08)]:
        middle[round(delay * rate)] = gain
    side[round(0.019 * rate)] = 0.0055
    side[round(0.037 * rate)] = -0.005

    rng = np.random.default_rng(550)
    start = round(0.031 * rate)
    t = np.arange(length - start) / rate
    envelope = np.minimum(t / 0.009, 1) * 0.001 ** (t / 0.36)
    for impulse, level in [(middle, 0.20), (side, 0.0055)]:
        diffuse = rng.standard_normal(len(t)) * envelope
        impulse[start:] += level * diffuse / np.linalg.norm(diffuse)
    return _bandpass_ir(middle, rate), _bandpass_ir(side, rate)


def _mix_room_samples(audio: np.ndarray, rate: int, amount: float) -> np.ndarray:
    """Apply centered reflections and loudness-matched stereo mix in RAM."""
    if not 0 <= amount <= 2:
        raise ValueError("amount must be between 0 and 2")
    arr = np.asarray(audio, dtype=np.float64)
    if arr.ndim == 1:
        arr = arr[:, None]
    if not len(arr) or arr.shape[1] not in (1, 2) or rate < 8000:
        raise ValueError("Expected a nonempty mono or stereo PCM array sampled at 8 kHz or above")
    if amount == 0:
        peak = np.max(np.abs(arr))
        if peak > 0.98:
            arr = arr * (0.98 / peak)
        return np.rint(arr * 32767).astype("<i2")

    middle_ir, side_ir = _reflections(rate)
    mono = arr.mean(axis=1)
    middle = signal.oaconvolve(mono, middle_ir) if signal is not None else _fft_convolve(mono, middle_ir)
    side = signal.oaconvolve(mono, side_ir) if signal is not None else _fft_convolve(mono, side_ir)
    stereo = amount * np.column_stack((middle + side, middle - side))
    stereo[:len(arr)] += arr
    # Compare how both signals play through a stereo output, where mono is sent to both sides.
    source_power = _gated_power(arr, rate) * (2 if arr.shape[1] == 1 else 1)
    output_power = _gated_power(stereo, rate)
    if output_power > 0:
        stereo *= np.sqrt(source_power / output_power)
    peak = np.max(np.abs(stereo))
    if peak > 0.98:
        stereo *= 0.98 / peak
    return np.rint(stereo * 32767).astype("<i2")


def apply_room_pcm(samples: np.ndarray, rate: int, amount: float = 1.0) -> bytes:
    """Zero-disk in-memory stereo room mix returning complete RIFF/WAVE bytes."""
    pcm_i16 = _mix_room_samples(samples, int(rate), float(amount))
    return _write_wav_bytes(int(rate), pcm_i16)


def apply_room_wav_bytes(wav_bytes: bytes, amount: float = 1.0) -> bytes:
    """Apply centered MOSS room acoustics directly to in-memory RIFF/WAVE bytes."""
    if not wav_bytes or amount <= 1e-4:
        return wav_bytes
    rate, raw = _read_wav_bytes(wav_bytes)
    audio = raw.astype(np.float64)
    if raw.dtype.kind in "iu":
        scale = 2 ** (8 * raw.dtype.itemsize - 1)
        audio = (audio - (scale if raw.dtype.kind == "u" else 0)) / scale
    return apply_room_pcm(audio, int(rate), float(amount))


class StreamingRoomConvolver:
    """Stateful overlap-add mono room convolver sharing the exact _reflections IR."""

    def __init__(self, rate: int = 24000, amount: float = 1.0) -> None:
        self.rate = int(rate)
        self.amount = max(0.0, min(2.0, float(amount)))
        self._bypass = self.amount <= 1e-4
        if not self._bypass:
            middle_ir, _ = _reflections(self.rate)
            self._ir = np.asarray(middle_ir, dtype=np.float32)
            ir_energy = float(np.dot(self._ir, self._ir))
            self._gain = float(1.0 / np.sqrt(1.0 + (self.amount ** 2) * ir_energy))
            self._tail = np.zeros(len(self._ir) - 1, dtype=np.float32)
        else:
            self._ir = np.empty(0, dtype=np.float32)
            self._gain = 1.0
            self._tail = np.empty(0, dtype=np.float32)

    def push_pcm16(self, raw: bytes) -> bytes:
        if self._bypass or not raw:
            return raw
        n = len(raw) // 2
        if n <= 0:
            return b""
        dry = np.frombuffer(raw[: n * 2], dtype="<i2").astype(np.float32) / 32768.0
        wet_full = _fft_convolve(dry, self._ir).astype(np.float32, copy=False)
        tail_len = len(self._tail)
        take = min(n, tail_len)
        wet_full[:take] += self._tail[:take]
        out = (dry + self.amount * wet_full[:n]) * self._gain
        new_tail = np.zeros(tail_len, dtype=np.float32)
        if n < tail_len:
            new_tail[: tail_len - n] = self._tail[n:]
        rem = wet_full[n : n + tail_len]
        new_tail[: len(rem)] += rem
        self._tail = new_tail
        clipped = np.clip(out, -0.98, 0.98)
        return np.rint(clipped * 32767.0).astype("<i2", copy=False).tobytes()

    def finish_pcm16(self) -> bytes:
        if self._bypass or not self._tail.size:
            return b""
        tail = (self.amount * self._tail) * self._gain
        self._tail = np.zeros_like(self._tail)
        # Keep audible decay tail cleanly without trailing dead silence.
        nz = np.flatnonzero(np.abs(tail) >= 0.0012)
        if not nz.size:
            return b""
        end = min(len(tail), int(nz[-1]) + 240)
        out = tail[:end].copy()
        fade = min(240, len(out) // 3)
        if fade > 1:
            out[-fade:] *= np.linspace(1.0, 0.0, fade, dtype=np.float32)
        clipped = np.clip(out, -0.98, 0.98)
        return np.rint(clipped * 32767.0).astype("<i2", copy=False).tobytes()


def apply_room(source: Path, target: Path, amount: float = 1.0):
    """Render a PCM WAV. 0 keeps the source bytes, 1 is the light preset, 2 the maximum."""
    source, target = Path(source), Path(target)
    if not 0 <= amount <= 2:
        raise ValueError("amount must be between 0 and 2")
    if amount == 0:
        if source.resolve() != target.resolve():
            shutil.copyfile(source, target)
        return

    rate, raw = wavfile.read(source)
    audio = raw.astype(np.float64)
    if raw.dtype.kind in "iu":
        scale = 2 ** (8 * raw.dtype.itemsize - 1)
        audio = (audio - (scale if raw.dtype.kind == "u" else 0)) / scale
    wavfile.write(target, rate, _mix_room_samples(audio, rate, amount))
