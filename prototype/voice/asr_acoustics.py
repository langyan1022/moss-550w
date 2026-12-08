"""Pure acoustic paralinguistic extraction & prompt-injection-safe formatter for SenseVoice ASR.

Leaf helper using only stdlib + numpy so it runs inside both the main MOSS runtime
and the isolated VoiceStudio ASR worker subprocess.
"""

from __future__ import annotations

import math
import re
from typing import Any

import numpy as np


ALLOWED_EMOTIONS: dict[str, str] = {
    "happy": "情绪偏开心/明快",
    "sad": "情绪偏低落/沮丧",
    "angry": "语气偏焦躁/不满",
    "fearful": "语气略紧张/担忧",
    "disgusted": "语气偏排斥/反感",
    "surprised": "语气偏惊讶",
    "neutral": "",
}
ALLOWED_EVENTS: dict[str, str] = {
    "laughter": "伴随轻笑/笑声",
    "sigh": "伴随叹气",
    "crying": "略带哭腔",
    "applause": "伴随掌声",
    "speech": "",
}
_EVENT_ALIASES: dict[str, str] = {"cry": "crying", "laugh": "laughter"}
ALLOWED_PACES: dict[str, str] = {
    "fast": "语速偏快",
    "slow": "语速偏慢",
    "normal": "",
}
ALLOWED_ENERGIES: dict[str, str] = {
    "loud": "音量偏高/强调感强",
    "quiet": "声音偏轻/压低音量",
    "normal": "",
}
ALLOWED_LANGS: frozenset[str] = frozenset({"zh", "en", "yue", "ja", "ko"})
_ASCII_WORD_RE = re.compile(r"[A-Za-z0-9]+")


def _clean_tag(raw: Any) -> str:
    return str(raw or "").strip().strip("<|> ").casefold()


def _spoken_units(text: str) -> int:
    han = sum(1 for ch in text if "\u3400" <= ch <= "\u9fff")
    words = _ASCII_WORD_RE.findall(text)
    return han + sum(max(1, (len(w) + 1) // 2) for w in words)


def extract_voice_acoustics(
    result: Any,
    raw_samples: np.ndarray,
    speech_ts: list[dict] | None,
    text: str,
    *,
    sample_rate: int = 16000,
) -> dict[str, Any]:
    """Extract structured emotion, paralinguistic event, pace, energy, and hesitation cues."""
    emo_raw = _clean_tag(getattr(result, "emotion", ""))
    emotion = emo_raw if emo_raw in ALLOWED_EMOTIONS else "neutral"
    ev_raw = _EVENT_ALIASES.get(_clean_tag(getattr(result, "event", "")), _clean_tag(getattr(result, "event", "")))
    event = ev_raw if ev_raw in ALLOWED_EVENTS else "speech"
    lang_raw = _clean_tag(getattr(result, "lang", ""))
    lang = lang_raw if lang_raw in ALLOWED_LANGS else ""

    arr = np.asarray(raw_samples, dtype=np.float32).reshape(-1)
    segs = [s for s in (speech_ts or ()) if isinstance(s, dict) and int(s.get("end", 0)) > int(s.get("start", 0))]
    if segs and arr.size:
        active_samples = sum(max(0, min(arr.size, int(s["end"])) - max(0, int(s["start"]))) for s in segs)
        span_samples = max(1, min(arr.size, int(segs[-1]["end"])) - max(0, int(segs[0]["start"])))
        slices = [arr[max(0, int(s["start"])):min(arr.size, int(s["end"]))] for s in segs]
        voiced = np.concatenate([sl for sl in slices if sl.size]) if slices else arr
    else:
        active_samples = arr.size
        span_samples = max(1, arr.size)
        voiced = arr

    duration_s = round(active_samples / max(1, int(sample_rate)), 2)
    units = _spoken_units(text)
    cps = (units / duration_s) if duration_s >= 0.45 and units >= 3 else 0.0
    pace = "fast" if cps >= 5.8 else ("slow" if 0.1 < cps <= 2.6 else "normal")

    rms = float(np.sqrt(np.mean(voiced * voiced))) if voiced.size else 0.0
    rms_dbfs = round(20.0 * math.log10(max(rms, 1e-6)), 1)
    energy = "loud" if rms_dbfs >= -14.0 else ("quiet" if rms_dbfs <= -32.0 else "normal")

    pause_ratio = max(0.0, min(1.0, 1.0 - (active_samples / span_samples)))
    hesitant = bool(len(segs) >= 2 and duration_s >= 1.0 and pause_ratio >= 0.30)

    payload: dict[str, Any] = {
        "emotion": emotion,
        "event": event,
        "lang": lang,
        "pace": pace,
        "energy": energy,
        "hesitant": hesitant,
        "duration_s": duration_s,
    }
    payload["summary"] = summarize_voice_acoustics(payload)
    return payload


def sanitize_voice_acoustics(raw: Any) -> dict[str, Any] | None:
    """Strictly validate client-forwarded acoustic metadata against closed enums (zero prompt injection)."""
    if not isinstance(raw, dict):
        return None
    emotion = _clean_tag(raw.get("emotion"))
    if emotion not in ALLOWED_EMOTIONS:
        emotion = "neutral"
    event_raw = _clean_tag(raw.get("event"))
    event = _EVENT_ALIASES.get(event_raw, event_raw)
    if event not in ALLOWED_EVENTS:
        event = "speech"
    lang = _clean_tag(raw.get("lang"))
    if lang not in ALLOWED_LANGS:
        lang = ""
    pace = _clean_tag(raw.get("pace"))
    if pace not in ALLOWED_PACES:
        pace = "normal"
    energy = _clean_tag(raw.get("energy"))
    if energy not in ALLOWED_ENERGIES:
        energy = "normal"
    hesitant = raw.get("hesitant") is True
    raw_dur = raw.get("duration_s")
    duration_s = round(max(0.0, min(60.0, float(raw_dur))), 2) if isinstance(raw_dur, (int, float)) and math.isfinite(raw_dur) else 0.0
    cleaned: dict[str, Any] = {
        "emotion": emotion,
        "event": event,
        "lang": lang,
        "pace": pace,
        "energy": energy,
        "hesitant": hesitant,
        "duration_s": duration_s,
    }
    cleaned["summary"] = summarize_voice_acoustics(cleaned)
    return cleaned


def summarize_voice_acoustics(acoustics: dict[str, Any] | None) -> str:
    """Build a concise trusted Chinese description solely from validated enum fields."""
    if not isinstance(acoustics, dict):
        return ""
    parts = [
        ALLOWED_EMOTIONS.get(str(acoustics.get("emotion") or ""), ""),
        ALLOWED_EVENTS.get(str(acoustics.get("event") or ""), ""),
        ALLOWED_PACES.get(str(acoustics.get("pace") or ""), ""),
        ALLOWED_ENERGIES.get(str(acoustics.get("energy") or ""), ""),
        "句中略有停顿/犹豫" if acoustics.get("hesitant") is True else "",
    ]
    return "、".join(p for p in parts if p)


def format_voice_acoustics_prompt(acoustics: dict[str, Any] | None) -> str:
    """Render a compact system-prompt line from sanitized acoustics (empty when not from mic)."""
    clean = sanitize_voice_acoustics(acoustics)
    if not clean:
        return ""
    summary = clean.get("summary") or ""
    if not summary:
        return "本轮用户输入来自实时麦克风语音（声学语气平稳自然），请保持口语化自然回应。"
    return (
        f"本轮用户输入来自实时麦克风语音（声学副语言感知：{summary}；"
        "请结合字面含义自然体察对方情绪与语气回应，切勿机械复述或点破该声学标注）。"
    )
