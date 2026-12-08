import atexit
import base64
import hashlib
import io
import json
import os
import re
import struct
import subprocess
import sys
import threading
import wave
from pathlib import Path

import numpy as np

try:
    from voice.asr_acoustics import extract_voice_acoustics
except ImportError:
    from asr_acoustics import extract_voice_acoustics


STUDIO = Path(os.getenv("VOICESTUDIO_ROOT", r"E:\VoiceStudio"))
SAMPLE_RATE = 16000
MAX_SECONDS = 30
MAX_WAV_BYTES = SAMPLE_RATE * MAX_SECONDS * 2 + 4096
_lock = threading.Lock()
_process = None


def _read_pcm(wav_bytes):
    if not 44 <= len(wav_bytes) <= MAX_WAV_BYTES:
        raise ValueError("请提供 30 秒以内的 WAV 录音。")
    try:
        with wave.open(io.BytesIO(wav_bytes), "rb") as wav:
            if (wav.getframerate(), wav.getnchannels(), wav.getsampwidth(), wav.getcomptype()) != (
                SAMPLE_RATE, 1, 2, "NONE"
            ):
                raise ValueError("录音格式应为 16 kHz 单声道 PCM16 WAV。")
            frames = wav.getnframes()
            if not SAMPLE_RATE // 8 <= frames <= SAMPLE_RATE * MAX_SECONDS:
                raise ValueError("录音过短或超过 30 秒。")
            pcm = wav.readframes(frames)
    except (wave.Error, EOFError, struct.error, RuntimeError) as error:
        raise ValueError("WAV 录音格式无效。") from error
    if len(pcm) != frames * 2:
        raise ValueError("录音数据不完整。")
    samples = np.frombuffer(pcm, dtype="<i2").astype(np.float32)
    # 用 20 毫秒检查短句，避免前后停顿影响对轻声说话的判断。
    blocks = samples[: len(samples) // 320 * 320].reshape(-1, 320)
    if blocks.std(axis=1).max() < 30:
        raise ValueError("没有检测到声音，请靠近麦克风再说一次。")
    return pcm


def _stop():
    global _process
    process, _process = _process, None
    if process is None:
        return
    try:
        process.stdin.close()
    except BrokenPipeError:
        pass
    try:
        process.wait(timeout=3)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait()
    finally:
        if getattr(process, "stdout", None) is not None:
            process.stdout.close()


def close():
    with _lock:
        _stop()


def _ensure_recognizer():
    global _process
    if _process is None or _process.poll() is not None:
        _stop()
        _process = subprocess.Popen(
            [STUDIO / "project/.venv/Scripts/python.exe", Path(__file__).resolve(), "--worker"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            env={**os.environ, "HF_HUB_OFFLINE": "1", "PYTHONUTF8": "1",
                 "PYTHONIOENCODING": "utf-8", "PYTHONUNBUFFERED": "1"},
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        try:
            if _process.stdout.readline().rstrip() != b"ready":
                raise RuntimeError("本机语音识别模型初始化失败，请查看服务日志。")
        except (OSError, RuntimeError):
            _stop()
            raise
    return _process


def prepare():
    with _lock:
        _ensure_recognizer()


def transcribe(wav_bytes: bytes, *, preview: bool = False) -> str | None:
    pcm = _read_pcm(wav_bytes)
    if not _lock.acquire(blocking=not preview):
        return None
    try:
        process = _ensure_recognizer()
        try:
            process.stdin.write(base64.b64encode(pcm) + b"\n")
            process.stdin.flush()
            reply = process.stdout.readline()
            if not reply:
                raise RuntimeError("本机语音识别进程已退出，请查看服务日志。")
            text = json.loads(reply.decode("utf-8"))
        except (OSError, RuntimeError, ValueError):
            _stop()
            raise
    finally:
        _lock.release()
    if not text:
        raise ValueError("没有识别到语音，请再说一次。")
    return text


def _load_recognizer(models, sdk):
    # 仅在识别进程启动时核对本地 k2-fsa 发布的中英粤日韩 int8 权重和词表。
    sense = models / "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17"
    if sense.is_dir() and hasattr(sdk.OfflineRecognizer, "from_sense_voice"):
        try:
            for name, digest in (
                ("model.int8.onnx","c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51"),
                ("tokens.txt","f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc"),
            ):
                with (sense / name).open("rb") as source:
                    if hashlib.file_digest(source, "sha256").hexdigest() != digest:
                        raise ValueError(f"{name} 校验未通过")
            recognizer = sdk.OfflineRecognizer.from_sense_voice(
                model=str(sense / "model.int8.onnx"), tokens=str(sense / "tokens.txt"),
                language="auto", use_itn=True, provider="cpu", num_threads=3,
            )
            print("ASR ready | SenseVoice Small int8 | CPU", file=sys.stderr, flush=True)
            return recognizer
        except (OSError, RuntimeError, ValueError) as error:
            print(f"ASR | SenseVoice 无法载入：{error}，切换到 Whisper。", file=sys.stderr, flush=True)

    cache = models / "models--csukuangfj--sherpa-onnx-whisper-tiny"
    model = cache / "snapshots" / (cache / "refs/main").read_text(encoding="utf-8").strip()
    recognizer = sdk.OfflineRecognizer.from_whisper(
        encoder=str(model / "tiny-encoder.int8.onnx"), decoder=str(model / "tiny-decoder.int8.onnx"),
        tokens=str(model / "tiny-tokens.txt"), language="zh", task="transcribe",
        provider="cpu", num_threads=3,
    )
    print("ASR ready | Whisper tiny int8 | CPU", file=sys.stderr, flush=True)
    return recognizer


_KANA_ONLY_NOISE_RE = re.compile(r"^[ぁ-んァ-ヶー。．.!?！？\s]+$")
_EN_FILLER_NOISE_RE = re.compile(r"^(?:hello|yeah|yes|oh|uh|um|hmm|hm|ah|the|okay|ok|bye|thank you|thanks)[.!?\s]*$", re.I)


def prepare_speech_segment(
    samples: np.ndarray,
    timestamps: list[dict],
    *,
    sample_rate: int = SAMPLE_RATE,
    pad_ms: int = 240,
) -> np.ndarray:
    """Trim leading/trailing non-speech silence with safe padding and apply clip-safe soft AGC for quiet speech."""
    arr = np.asarray(samples, dtype=np.float32).reshape(-1)
    if arr.size == 0:
        return arr
    if timestamps:
        pad = int(sample_rate * max(0, pad_ms) / 1000)
        start = max(0, int(timestamps[0].get("start", 0)) - pad)
        end = min(arr.size, int(timestamps[-1].get("end", arr.size)) + pad)
        if end - start >= sample_rate // 10:
            arr = arr[start:end]
    peak = float(np.abs(arr).max()) if arr.size else 0.0
    if 0.002 <= peak < 0.25:
        soft_gain = min(3.5, 0.35 / max(peak, 0.01))
        arr = np.clip(arr * soft_gain, -0.98, 0.98).astype(np.float32)
    return arr


def _spoken_text(result, clear_voice):
    text = result.text.strip()
    if not any(c.isalnum() for c in text):
        return ""
    event = result.event.strip("<|> ").casefold()
    lang = result.lang.strip("<|> ").casefold()
    if lang == "nospeech" or event in {"bgm", "sing", "sneeze", "breath", "cough", "nospeech"}:
        return ""
    if event in {"applause", "laughter", "cry", "crying"}:
        plain_chars = re.sub(r"[\s，。！？!?、,.~～…]+", "", text)
        if len(plain_chars) <= 2 or not clear_voice():
            return ""
    # Suppress brief lone Japanese kana noise emitted by auto-language SenseVoice on room clicks/sighs.
    if len(text) <= 4 and _KANA_ONLY_NOISE_RE.match(text) and not clear_voice():
        return ""
    # A few uncertain frames can make the decoder emit a perfectly plausible
    # English interjection. Confirm these acoustically, including with Whisper
    # where event and language tags may be empty.
    if len(text) <= 32 and text.isascii() and 0 < len(re.findall(r"[a-zA-Z]+", text)) <= 3 and not clear_voice():
        return ""
    if lang != "zh" and _EN_FILLER_NOISE_RE.match(text) and not clear_voice():
        return ""
    return text


def _vad_backend():
    if os.environ.get("MOSS_ASR_LEAF_VAD", "1") == "1":
        import asr_silero_vad

        if asr_silero_vad.available():
            return asr_silero_vad

    from faster_whisper import vad

    return vad


def _worker():
    from time import monotonic as _mono
    output = os.fdopen(os.dup(sys.stdout.fileno()), "w", encoding="utf-8", buffering=1)
    os.dup2(sys.stderr.fileno(), sys.stdout.fileno())
    import sherpa_onnx

    backend = _vad_backend()
    recognizer = _load_recognizer(STUDIO / "models", sherpa_onnx)
    vad = backend.VadOptions(threshold=0.45, min_speech_duration_ms=64, min_silence_duration_ms=160, speech_pad_ms=64)
    confirmed_vad = backend.VadOptions(threshold=0.72, min_speech_duration_ms=96, min_silence_duration_ms=96, speech_pad_ms=0)
    backend.get_vad_model()
    stream_buffers: dict[str, tuple[bytearray, float]] = {}
    max_pcm_bytes = SAMPLE_RATE * MAX_SECONDS * 2
    print(f"ASR VAD | {backend.__name__}", file=sys.stderr, flush=True)
    print("ready", file=output, flush=True)
    for line in sys.stdin.buffer:
        stripped = line.strip()
        if not stripped:
            continue
        with_meta = False
        if stripped.startswith(b"{"):
            try:
                cmd = json.loads(stripped.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError):
                print('""', file=output, flush=True)
                continue
            op = cmd.get("op")
            with_meta = bool(cmd.get("with_meta"))
            sid = str(cmd.get("session") or "default")[:64]
            now_m = _mono()
            stale = [k for k, (_, ts) in stream_buffers.items() if now_m - ts > 300.0]
            for k in stale:
                stream_buffers.pop(k, None)
            if op == "stream_reset":
                stream_buffers.pop(sid, None)
                print('""', file=output, flush=True)
                continue
            if op == "stream_vad":
                entry = stream_buffers.get(sid)
                pcm = bytes(entry[0]) if entry else b""
                pcm_tail = pcm[-48_000:]
                if len(pcm_tail) % 2:
                    pcm_tail = pcm_tail[:-1]
                has_speech = False
                if len(pcm_tail) >= 3200:
                    s_arr = np.frombuffer(pcm_tail, dtype="<i2").astype(np.float32) / 32768
                    s_gain = min(6.0, 0.20 / max(float(np.abs(s_arr).max()), 0.001))
                    has_speech = bool(backend.get_speech_timestamps(s_arr * max(s_gain, 1.0), vad, sampling_rate=SAMPLE_RATE))
                print(json.dumps({"speech": has_speech, "buffered_bytes": len(pcm)}), file=output, flush=True)
                continue
            if op == "stream_chunk":
                try:
                    chunk = base64.b64decode(cmd.get("b64") or "", validate=True)
                except (ValueError, TypeError):
                    buf_prev = stream_buffers.get(sid)
                    print(json.dumps({"buffered_bytes": len(buf_prev[0]) if buf_prev else 0, "error": "invalid_audio_b64"}), file=output, flush=True)
                    continue
                if sid not in stream_buffers and len(stream_buffers) >= 16:
                    oldest_k = min(stream_buffers.items(), key=lambda kv: kv[1][1])[0]
                    stream_buffers.pop(oldest_k, None)
                buf, _ = stream_buffers.get(sid, (bytearray(), now_m))
                if chunk:
                    buf.extend(chunk)
                    if len(buf) > max_pcm_bytes:
                        del buf[:-max_pcm_bytes]
                stream_buffers[sid] = (buf, now_m)
                print(json.dumps({"buffered_bytes": len(buf)}), file=output, flush=True)
                continue
            if op == "transcribe":
                try:
                    pcm = base64.b64decode(cmd.get("b64") or "", validate=True)
                except (ValueError, TypeError):
                    print(json.dumps({"text": "", "acoustics": None}) if with_meta else '""', file=output, flush=True)
                    continue
                if len(pcm) % 2:
                    pcm = pcm[:-1]
            elif op == "stream_commit":
                is_preview = bool(cmd.get("preview"))
                entry = stream_buffers.get(sid) if is_preview else stream_buffers.pop(sid, None)
                pcm = bytes(entry[0]) if entry else b""
                if len(pcm) % 2:
                    pcm = pcm[:-1]
                if not pcm:
                    print(json.dumps({"text": "", "acoustics": None}) if with_meta else '""', file=output, flush=True)
                    continue
            else:
                print('""', file=output, flush=True)
                continue
        else:
            try:
                pcm = base64.b64decode(stripped, validate=True)
            except (ValueError, TypeError):
                print('""', file=output, flush=True)
                continue
            if len(pcm) % 2:
                pcm = pcm[:-1]
        if len(pcm) < 2:
            print(json.dumps({"text": "", "acoustics": None}) if with_meta else '""', file=output, flush=True)
            continue
        samples = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768
        # Silero 检测人声区间并带 240ms 安全缓冲裁切前后静音，同时对轻声输入做防削波软增益归一化。
        gain = min(6.0, 0.20 / max(np.abs(samples).max(), 0.001))
        normalized = samples * max(gain, 1.0)
        speech_ts = backend.get_speech_timestamps(normalized, vad, sampling_rate=SAMPLE_RATE)
        if not speech_ts:
            print(json.dumps({"text": "", "acoustics": None}) if with_meta else '""', file=output, flush=True)
            continue
        decode_samples = prepare_speech_segment(samples, speech_ts, sample_rate=SAMPLE_RATE)
        stream = recognizer.create_stream()
        stream.accept_waveform(SAMPLE_RATE, decode_samples)
        recognizer.decode_stream(stream)
        text = _spoken_text(stream.result, lambda: backend.get_speech_timestamps(normalized, confirmed_vad, sampling_rate=SAMPLE_RATE))
        if with_meta:
            acoustics = extract_voice_acoustics(stream.result, samples, speech_ts, text, sample_rate=SAMPLE_RATE) if text else None
            print(json.dumps({"text": text, "acoustics": acoustics}, ensure_ascii=False), file=output, flush=True)
        else:
            print(json.dumps(text, ensure_ascii=False), file=output, flush=True)


if __name__ == "__main__" and sys.argv[1:] == ["--worker"]:
    _worker()
else:
    atexit.register(close)
