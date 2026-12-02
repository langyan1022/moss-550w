"""Real-audio stress cases for the comprehensive MOSS ASR verifier.

Every speech case goes through LocalVoice, which runs the local SenseVoice Small
int8 recognizer and Silero VAD. The source WAVs are committed voice assets.
"""
from __future__ import annotations

import io
from pathlib import Path
from time import perf_counter
import wave

import numpy as np

from voice_input import LocalVoice


SAMPLE_RATE = 16_000
Case = tuple[str, bool, str]


def _load_audio(path: Path) -> np.ndarray:
    with wave.open(str(path), "rb") as source:
        channels, rate, width = source.getnchannels(), source.getframerate(), source.getsampwidth()
        raw = source.readframes(source.getnframes())
    if width != 2:
        raise ValueError(f"Expected PCM16 WAV: {path}")
    audio = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0
    if channels > 1:
        audio = audio.reshape(-1, channels).mean(axis=1)
    if rate != SAMPLE_RATE:
        positions = np.arange(max(1, round(len(audio) * SAMPLE_RATE / rate))) * rate / SAMPLE_RATE
        audio = np.interp(positions, np.arange(len(audio)), audio).astype(np.float32)
    return audio


def _wav(audio: np.ndarray) -> bytes:
    samples = np.clip(np.round(audio * 32767.0), -32768, 32767).astype("<i2")
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as output:
        output.setnchannels(1)
        output.setsampwidth(2)
        output.setframerate(SAMPLE_RATE)
        output.writeframes(samples.tobytes())
    return buffer.getvalue()


def _pcm(audio: np.ndarray) -> bytes:
    return np.clip(np.round(audio * 32767.0), -32768, 32767).astype("<i2").tobytes()


def _speed(audio: np.ndarray, rate: float) -> np.ndarray:
    """Linear-resampling speech speed perturbation (pitch changes with speed)."""
    positions = np.arange(max(1, round(len(audio) / rate))) * rate
    return np.interp(positions, np.arange(len(audio)), audio).astype(np.float32)


def _noise_at_snr(audio: np.ndarray, snr_db: float, rng: np.random.Generator) -> np.ndarray:
    noise = rng.normal(0.0, 1.0, len(audio)).astype(np.float32)
    speech_rms = float(np.sqrt(np.mean(np.square(audio, dtype=np.float64))))
    noise_rms = float(np.sqrt(np.mean(np.square(noise, dtype=np.float64))))
    scale = speech_rms / (10.0 ** (snr_db / 20.0) * noise_rms)
    return np.clip(audio + noise * scale, -0.98, 0.98).astype(np.float32)


def _noise_traps(rng: np.random.Generator) -> list[tuple[str, np.ndarray]]:
    count = 2 * SAMPLE_RATE
    time = np.arange(count, dtype=np.float32) / SAMPLE_RATE
    silence = np.zeros(count, dtype=np.float32)
    hum = (0.05 * np.sin(2 * np.pi * 50 * time)).astype(np.float32)
    beep = np.zeros(count, dtype=np.float32)
    beep[SAMPLE_RATE // 2 : SAMPLE_RATE] = 0.08 * np.sin(2 * np.pi * 1000 * time[: SAMPLE_RATE // 2])
    clicks = np.zeros(count, dtype=np.float32)
    for at in (SAMPLE_RATE // 4, SAMPLE_RATE, 7 * SAMPLE_RATE // 4):
        clicks[at : at + 120] = rng.normal(0, 0.25, 120)
    white = rng.normal(0, 1, count).astype(np.float32)
    brown = np.cumsum(white, dtype=np.float64)
    brown -= np.linspace(brown[0], brown[-1], count)
    brown = (brown / max(float(np.std(brown)), 1e-6) * 0.007).astype(np.float32)
    frequencies = np.fft.rfftfreq(count, d=1 / SAMPLE_RATE)
    pink_spectrum = np.fft.rfft(white) / np.sqrt(np.maximum(frequencies, 1.0))
    pink = np.fft.irfft(pink_spectrum, n=count).astype(np.float32)
    pink *= 0.007 / max(float(np.std(pink)), 1e-6)
    return [("silence", silence), ("hum_50hz", hum), ("sine_1khz", beep),
            ("burst_clicks", clicks), ("brown_noise", brown), ("pink_noise", pink)]


async def run_acoustic_stress(root: Path) -> tuple[list[Case], dict]:
    """Return exactly 40 real-input results plus measured recognition latency."""
    rng = np.random.default_rng(550_1012)
    results: list[Case] = []
    latencies_ms: list[float] = []
    lines = root / "voice" / "lines"
    sources = [
        ("confirm_draft", "confirm-draft.wav", ("草稿", "保存", "准备", "确认")),
        ("file_organized", "file-organized.wav", ("文件", "归", "理", "对话", "位置")),
        ("good_morning", "good-morning.wav", ("早", "安", "上好")),
        ("saved_draft", "saved-draft.wav", ("存", "草稿", "已", "好")),
    ]
    audio = {key: _load_audio(lines / name) for key, name, _ in sources}
    expected = {key: words for key, _, words in sources}

    voice = LocalVoice()

    async def recognize(samples: np.ndarray) -> tuple[str, float]:
        started = perf_counter()
        transcript = await voice.transcribe(_wav(samples))
        elapsed_ms = (perf_counter() - started) * 1000.0
        latencies_ms.append(elapsed_ms)
        return transcript, elapsed_ms

    def add(name: str, transcript: str, ms: float, words: tuple[str, ...] | None) -> None:
        ok = bool(transcript and any(word in transcript for word in words)) if words else transcript == ""
        results.append((f"G10:{len(results) + 1:02d}_{name}", ok,
                        f"{ms:.0f}ms -> {transcript!r}; expected={words if words else 'silence'}"))

    try:
        await voice.prepare()

        # 16 cases: original and quiet speech from four independent recorded lines.
        for key, _, words in sources:
            for db in (0, -12, -18, -24):
                transcript, ms = await recognize(audio[key] * (10.0 ** (db / 20.0)))
                add(f"{key}_{db:+d}db", transcript, ms, words)

        # One longer, independent source recording from the voice reference set.
        reference = _load_audio(root / "voice" / "reference.wav")
        transcript, ms = await recognize(reference)
        results.append(("G10:17_reference_normal", bool(transcript and any(c.isalnum() for c in transcript)),
                        f"{ms:.0f}ms -> {transcript!r}"))

        # Eight cases at measured full-clip signal-to-noise ratios.
        for key, _, words in sources:
            for snr in (12, 8):
                transcript, ms = await recognize(_noise_at_snr(audio[key], snr, rng))
                add(f"{key}_snr_plus{snr}db", transcript, ms, words)

        # Four linearly resampled slow/fast variants.
        for key in ("good_morning", "file_organized"):
            for rate in (0.88, 1.15):
                transcript, ms = await recognize(_speed(audio[key], rate))
                add(f"{key}_speed_{rate:.2f}x", transcript, ms, expected[key])

        # Two loud +6 dB recordings with a soft saturation bound at ±0.98.
        for key in ("confirm_draft", "file_organized"):
            clipped = np.clip(np.tanh(audio[key] * (10.0 ** (6 / 20))), -0.98, 0.98)
            transcript, ms = await recognize(clipped)
            add(f"{key}_plus6db_soft_clipped", transcript, ms, expected[key])

        # Two spoken clauses separated by an explicit 150 ms gap.
        hello = _load_audio(lines / "hello.wav")
        acknowledge = _load_audio(lines / "acknowledge.wav")
        clauses = np.concatenate((hello, np.zeros(round(0.15 * SAMPLE_RATE), dtype=np.float32), acknowledge))
        transcript, ms = await recognize(clauses)
        has_greeting = any(word in transcript for word in ("你好", "MOSS", "莫斯", "在"))
        has_ack = any(word in transcript for word in ("收到", "明白", "知道", "好的", "嗯")) or transcript.count("好") >= 2
        results.append(("G10:32_two_clause_150ms_gap", has_greeting and has_ack,
                        f"{ms:.0f}ms -> {transcript!r}; greeting={has_greeting}, ack={has_ack}"))

        # Six zero-hallucination traps; all still use the real LocalVoice path.
        for name, samples in _noise_traps(rng):
            transcript, ms = await recognize(samples)
            add(f"trap_{name}", transcript, ms, None)

        # Consecutive turns in the same streaming session exercise reset + VAD.
        session = "g10-consecutive-turns"
        await voice.stream_chunk(session, _pcm(hello))
        vad = await voice.stream_vad(session)
        started = perf_counter()
        turn_one = await voice.stream_commit(session, preview=False)
        latencies_ms.append((perf_counter() - started) * 1000.0)
        await voice.stream_reset(session)
        await voice.stream_chunk(session, _pcm(acknowledge))
        started = perf_counter()
        turn_two = await voice.stream_commit(session, preview=False)
        latencies_ms.append((perf_counter() - started) * 1000.0)
        results.append(("G10:39_stream_vad_first_turn", bool(vad.get("speech")),
                        f"stream_vad={vad!r}"))
        first_ok = bool(turn_one and any(word in turn_one for word in ("你好", "好", "在", "MOSS", "莫斯")))
        second_ok = bool(turn_two and any(word in turn_two for word in ("好", "收到", "明白", "知道", "嗯")))
        results.append(("G10:40_stream_reset_second_turn", first_ok and second_ok,
                        f"turn1={turn_one!r}, turn2={turn_two!r}"))
    finally:
        await voice.close()

    assert len(results) == 40, f"Expected 40 G10 cases, got {len(results)}"
    stats = {
        "real_acoustic_cases": len(results),
        "real_acoustic_inferences": len(latencies_ms),
        "real_acoustic_avg_ms": round(sum(latencies_ms) / len(latencies_ms), 1),
        "real_acoustic_max_ms": round(max(latencies_ms), 1),
    }
    return results, stats
