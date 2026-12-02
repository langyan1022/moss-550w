"""Pure disk-cache, fingerprinting, and WAV validation helpers for MOSS speech output.

Extracted from ``voice_output.py`` in v9.7 to keep speech synthesis orchestration slim
and isolate deterministic filesystem/WAV utilities in a zero-brain leaf module.

Pure leaf module: ZERO imports from ``brain.*``, ``core``, or ``serve``.
"""

from __future__ import annotations

from contextlib import suppress
import hashlib
from io import BytesIO
from pathlib import Path
import re
from typing import Callable, Iterable, Sequence
from uuid import uuid4
import wave

ANNOUNCEMENT_CACHE_LIMIT = 48
STATUS_REPLY_CACHE_LIMIT = 32

STATUS_VOICE_FILES = (
    "reference.wav", "pronunciation.py", "pronunciations.json", "spoken_numbers.py",
    "managed_worker.py", "clone_omnivoice.py", "omni_room.py", "weight_snapshot.py",
    "gpu-weight-registration.json", "stock_voice_prompt.py",
    "reference-seeds/registration.json", "reference-seeds/neutral-cpu.pt",
)

RECORDED_LINES = {
    ("warm", "我在。"): "here.wav",
    ("reply", "你好。"): "hello.wav",
    ("reply", "早上好。"): "good-morning.wav",
    ("reply", "早安。"): "morning-peace.wav",
    ("reply", "中午好。"): "good-noon.wav",
    ("reply", "下午好。"): "good-afternoon.wav",
    ("reply", "晚上好。"): "good-evening.wav",
    ("reply", "晚安。"): "good-night.wav",
    ("reply", "不客气。"): "welcome.wav",
    ("reply", "好，先到这里。"): "done.wav",
    ("reply", "[sigh]"): "sigh.wav",
    ("reply", "[laughter]"): "laughter.wav",
    ("confirm", "草稿准备好了，现在保存吗？"): "confirm-draft.wav",
    ("reply", "已保存。"): "saved-draft.wav",
    ("notice", "这次没能完成。详情在对话里。"): "action-incomplete.wav",
    ("reply", "文件已归类，位置在对话里。"): "file-organized.wav",
    ("reply", "便签在对话里。"): "note-shown.wav",
    ("reply", "好的。"): "acknowledge.wav",
}

_DIGIT = r"[一二三四五六七八九]"
_LEVEL = rf"百分之(?:零|一百|{_DIGIT}?十{_DIGIT}?|{_DIGIT})"
_SUPPLY = r"(?:已接电(?:，正在充电)?|未接电|使用电池)"
_BATTERY = rf"电量 ?{_LEVEL}(?:，{_SUPPLY}|（{_SUPPLY}）)。"
_VOLUME = rf"系统音量(?:为 ?)?{_LEVEL}(?:，(?:当前)?[已未]静音)?。"
STATUS_REPLY = re.compile(rf"(?:{_BATTERY}(?:\n?{_VOLUME})?|{_VOLUME}(?:\n?{_BATTERY})?)")


def is_status_reply_text(text: str) -> bool:
    """Return True if *text* matches the canonical spoken battery/volume status format."""
    return isinstance(text, str) and STATUS_REPLY.fullmatch(text) is not None


def is_valid_wav_header(data: bytes) -> bool:
    """Fast structural RIFF/WAVE header check for newly synthesized PCM WAV payloads."""
    return isinstance(data, (bytes, bytearray)) and len(data) >= 45 and data[:4] == b"RIFF" and data[8:12] == b"WAVE"


def is_valid_wav_bytes(data: bytes) -> bool:
    """Validate RIFF length, WAVE header, and complete PCM frame readability."""
    if not is_valid_wav_header(data) or len(data) != int.from_bytes(data[4:8], "little") + 8:
        return False
    try:
        with wave.open(BytesIO(data), "rb") as audio:
            frames = audio.getnframes()
            return frames > 0 and len(audio.readframes(frames)) == frames * audio.getnchannels() * audio.getsampwidth()
    except (EOFError, wave.Error):
        return False


def atomic_write_and_prune(
    directory: Path, target_path: Path, data: bytes, *,
    max_files: int, glob_pattern: str = "*.wav", unique_staging: bool = False,
) -> None:
    """Atomically write *data* to *target_path* via a staging file and LRU-prune oldest files."""
    directory.mkdir(parents=True, exist_ok=True)
    staging = (directory / f"{uuid4().hex}.partial") if unique_staging else target_path.with_suffix(".partial")
    try:
        staging.write_bytes(data)
        staging.replace(target_path)
    finally:
        staging.unlink(missing_ok=True)
    if max_files < 0:
        return
    entries: list[tuple[int, Path]] = []
    for candidate in directory.glob(glob_pattern):
        with suppress(OSError):
            entries.append((candidate.stat().st_mtime_ns, candidate))
    entries.sort(key=lambda item: item[0], reverse=True)
    for _, old in entries[max_files:]:
        old.unlink(missing_ok=True)


def compute_files_stamp(files: Iterable[Path]) -> tuple[tuple[Path, int, int], ...] | None:
    """Capture ``(path, size, mtime_ns)`` metadata tuple for cache invalidation, or ``None`` on OSError."""
    try:
        return tuple((path, info.st_size, info.st_mtime_ns) for path in files for info in (path.stat(),))
    except OSError:
        return None


def compute_files_fingerprint(stamp: Sequence[tuple[Path, int, int]]) -> str | None:
    """Compute a stable SHA-256 hex digest over the byte contents of all stamped files."""
    fingerprint = hashlib.sha256()
    try:
        for path, _, _ in stamp:
            fingerprint.update(hashlib.sha256(path.read_bytes()).digest())
    except OSError:
        return None
    return fingerprint.hexdigest()


def status_voice_files(studio: Path, root: Path, lexicon_path: Path, *, registration_env: str | None = None) -> tuple[Path, ...]:
    """Build the ordered tuple of voice asset files contributing to the status-reply cache stamp."""
    files = [
        studio / "models/models--k2-fsa--OmniVoice/refs/main",
        *(lexicon_path if name == "pronunciations.json" else root / name for name in STATUS_VOICE_FILES),
    ]
    if registration_env:
        files.append(Path(registration_env))
    neutral_cuda = root / "reference-seeds/neutral-cuda.pt"
    if neutral_cuda.is_file():
        files.append(neutral_cuda)
    return tuple(files)


def status_reply_cache_key(
    fingerprint_hex: str, category: str, text: str, room_amount: int, *,
    steps: int, rate: float, registered_ref: str = "1",
) -> str:
    """Compute the SHA-256 disk cache stem for a spoken status reply."""
    material = ("status-reply-v1", fingerprint_hex, category, text, str(room_amount),
                str(steps), str(rate), str(registered_ref))
    return hashlib.sha256("\0".join(material).encode("utf-8")).hexdigest()


def resolve_status_cache_path(
    status_dir: Path, key: tuple, *, get_stamp: Callable[[], tuple[tuple[Path, int, int], ...] | None],
    cached_fingerprint: tuple[tuple[tuple[Path, int, int], ...], str] | None,
    steps: int, rate: float, registered_ref: str = "1",
) -> tuple[Path | None, tuple[tuple[Path, int, int], ...] | None, tuple[tuple[tuple[Path, int, int], ...], str] | None]:
    """Resolve the disk WAV cache path for a 3-tuple or 4-tuple speech key, preserving TOCTOU safety."""
    category, text, room_amount = key[:3]
    if (len(key) > 3 and key[3]) or category != "reply" or not is_status_reply_text(text):
        return None, None, cached_fingerprint
    stamp = get_stamp()
    if stamp is None:
        return None, None, cached_fingerprint
    fp_cache = cached_fingerprint
    if not fp_cache or fp_cache[0] != stamp:
        digest_hex = compute_files_fingerprint(stamp)
        if digest_hex is None or get_stamp() != stamp:
            return None, None, cached_fingerprint
        fp_cache = (stamp, digest_hex)
    stem = status_reply_cache_key(
        fp_cache[1], category, text, room_amount, steps=steps, rate=rate, registered_ref=registered_ref,
    )
    return status_dir / f"{stem}.wav", stamp, fp_cache


def announcement_cache_path(
    announcements_dir: Path, *, ref_file: Path, root: Path, lexicon_path: Path,
    text: str, room_amount: int, steps: int, media_rate: float,
) -> Path:
    """Compute the disk WAV cache path for a media announcement clip."""
    room_version = f"steps{steps}-room1" if room_amount == 100 else f"steps{steps}-room-percent{room_amount}"
    version = [ref_file.read_text(encoding="utf-8").strip(), text, room_version, str(media_rate)]
    for name in ("clone_omnivoice.py", "reference.wav", "pronunciations.json", "omni_room.py"):
        path = lexicon_path if name == "pronunciations.json" else root / name
        version.append(str(path.stat().st_mtime_ns))
    return announcements_dir / f"{hashlib.sha256(chr(0).join(version).encode('utf-8')).hexdigest()}.wav"


def record_worker_timings(timings: dict, info: dict, worker_ms: float) -> None:
    """Populate *timings* milliseconds map from an OmniVoice worker reply info dict."""
    timings["worker"] = worker_ms
    for src, dst in (("imports_s", "imports"), ("load_seconds", "load"), ("generation_seconds", "generate")):
        timings[dst] = info[src] * 1000
    timings["mix"] = info.get("room_s", 0) * 1000
    for src, dst in (("room_import_s", "room_import"), ("room_wait_s", "room_wait")):
        if src in info:
            timings[dst] = info[src] * 1000
    load_durs = info["load_durations_s"]
    for src, dst in (("load_checkpoint_and_codec_s", "checkpoint"), ("place_generator_s", "place_model"),
                     ("reference_prompt_s", "reference"), ("place_decoder_s", "place_codec")):
        if src in load_durs:
            timings[dst] = load_durs[src] * 1000
