"""Zero-dependency Chinese prosody normalization, balanced clause chunking, and streaming WSOLA DSP for M5 TTS.

Pure leaf service module (zero imports from ``brain.*``, ``core``, or ``serve``).
Aligns arbitrary MOSS replies to M5 R331's <=38-char training window while providing:
  - Clean Markdown, book-title, bare-digit, punctuation, and ZH/EN spacing normalization;
  - Balanced single-clause prosodic segmentation (never splitting Chinese enumeration ``、``
    unless a single clause exceeds ``hard_max``);
  - Official 2400-sample codec lookahead tail trim, edge silence trim, and mid-clause pause clamping;
  - Stateful pitch-preserving streaming WSOLA time-scale modification (0.75x - 1.35x).
"""

from __future__ import annotations

import math
import re

import numpy as np


DEFAULT_M5_USER_SPEED = 1.00
MIN_SPEECH_SPEED = 0.75
MAX_SPEECH_SPEED = 1.35
# R336b speaks natively at ~3.99 chars/s; 0.92 base scale calibrates UI 1.00x to unhurried ~3.9 chars/s without WSOLA smearing.
_M5_BASE_CADENCE_SCALE = 0.92
_M5_MASTER_GAIN_DB = 8.2
_M5_CATEGORY_MULTIPLIERS: dict[str, float] = {
    "reply": 1.00, "confirm": 1.00, "notice": 1.00, "media": 1.02,
    "warm": 0.96, "verse": 0.94, "verse-warm": 0.92,
}
# 18 UI emotions -> (neural_caption_bucket, speed_scale, pause_scale, gain_db, tilt, room_scale)
_M5_EMOTION_PROFILES: dict[str, tuple[str, float, float, float, float, float]] = {
    "calm": ("calm", 1.00, 1.00, 0.4, 0.08, 1.00), "focused": ("calm", 1.02, 0.96, 0.7, 0.12, 0.95),
    "analytical": ("calm", 0.99, 1.04, 0.4, 0.08, 1.00), "whisper": ("warm", 0.94, 1.24, -5.0, -0.16, 0.42),
    "warm": ("warm", 0.96, 1.16, 0.0, -0.02, 0.95), "empathetic": ("warm", 0.95, 1.20, -0.3, -0.04, 0.95),
    "encouraging": ("warm", 1.01, 1.02, 0.8, 0.06, 1.00), "proud": ("happy", 1.03, 0.96, 1.1, 0.14, 1.00),
    "happy": ("happy", 1.04, 0.90, 1.4, 0.18, 0.95), "amused": ("happy", 1.03, 0.92, 1.1, 0.14, 0.95),
    "playful": ("happy", 1.05, 0.88, 1.2, 0.16, 0.92), "sarcastic": ("sarcastic", 0.97, 1.18, 0.6, 0.12, 0.95),
    "curious": ("happy", 1.03, 0.94, 0.9, 0.12, 0.95), "surprised": ("happy", 1.06, 0.86, 1.5, 0.18, 0.92),
    "awe": ("somber", 0.94, 1.22, -0.2, -0.02, 1.26), "somber": ("somber", 0.92, 1.26, -1.0, -0.06, 1.20),
    "alert": ("urgent", 1.04, 0.84, 1.6, 0.18, 0.82), "urgent": ("urgent", 1.07, 0.78, 2.4, 0.24, 0.74),
    "story": ("story", 0.95, 1.14, 0.5, 0.04, 1.12),
}

_CONTROL_TOKENS: tuple[str, ...] = (
    "<|caption_begin|>", "<|caption_end|>", "<|lang_begin|>", "<|lang_end|>",
    "<|accent_begin|>", "<|accent_end|>", "<|speaker_start|>", "<|speaker_end|>",
)
_CN_DIGITS = "零一二三四五六七八九"
_CN_DIGIT_TRANS = str.maketrans("0123456789", _CN_DIGITS)
_ZH_ORDINALS = (
    "", "第一", "第二", "第三", "第四", "第五", "第六", "第七", "第八", "第九", "第十",
    "第十一", "第十二", "第十三", "第十四", "第十五", "第十六", "第十七", "第十八", "第十九", "第二十",
)

_MD_LINK_RE = re.compile(r"\[([^\]]+)\]\([^)]*\)")
_URL_RE = re.compile(r"https?://\S+")
_STAGE_DIR_RE = re.compile(
    r"[（(]\s*(?:笑|轻笑|微笑|大笑|窃笑|叹气|摊手|拍拍|抱抱|挥手|眨眼|点头|摇头|鼓掌|耸肩|擦汗)\s*[）)]"
    r"|\*\s*(?:笑|轻笑|微笑|大笑|叹气|摊手|拍拍|抱抱|鼓掌|耸肩)\s*\*"
)
_EMOJI_RE = re.compile(r"[\U0001F300-\U0001FAFF\u2600-\u27BF]+")
_MD_NOISE_RE = re.compile(r"[*#`_>|《》「」『』【】\[\]]")
_ORDINAL_PREFIX_RE = re.compile(r"(^|\n)\s*([1-9]|1[0-9]|20)\.\s+")
_BULLET_PREFIX_RE = re.compile(r"(^|\n)\s*[-•·]\s+")
_DASH_ELLIPSIS_RE = re.compile(r"\s*(?:——|—|--|……|\.{3,})\s*")
_TILDE_END_RE = re.compile(r"[~～]+(?=$|\s|\n)")
_TILDE_MID_RE = re.compile(r"[~～]+")
_CN_QUOTED_RE = re.compile(r'"([\u3400-\u9fff][^"\n]{0,40})"')
_CN_DIGIT_CODE_RE = re.compile(r"(?<![A-Za-z0-9.])(\d{2,4})([A-Za-z])(?=$|[\u4e00-\u9fff，。！？；：、\s])")
_BARE_CN_DIGITS_RE = re.compile(r"(?<=[\u4e00-\u9fff])(\d{1,4})(?=[\u4e00-\u9fff，。！？；：、]|$)")
_CN_SPACE_AFTER_PUNCT_RE = re.compile(r"(?<=[，。！？；：、])\s+")
_CN_SPACE_BETWEEN_HAN_RE = re.compile(r"(?<=[\u4e00-\u9fff])\s+(?=[\u4e00-\u9fff])")
_HAN_BEFORE_LATIN_RE = re.compile(r"(?<=[\u4e00-\u9fff])([A-Za-z]{2,}[A-Za-z0-9._-]*)")
_LATIN_BEFORE_HAN_RE = re.compile(r"([A-Za-z]{2,}[A-Za-z0-9._-]*)(?=[\u4e00-\u9fff])")
_SENTENCE_SPLIT_RE = re.compile(r"(?<=[。！？!?；;\n])")
_COMMA_SPLIT_RE = re.compile(r"(?<=[，,])")
_ENUM_SPLIT_RE = re.compile(r"(?<=、)")
_SAFE_BREAK_CHARS = frozenset("的在把将和与供让向从并而但且或来去到给用为把按由以对")


def clamp_speech_speed(value: float | int | None, *, default: float = DEFAULT_M5_USER_SPEED) -> float:
    """Validate and clamp a user speech-speed multiplier to [0.75, 1.35]."""
    if value is None:
        return default
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError("语速需为 0.75 至 1.35 之间的数字")
    num = float(value)
    if not math.isfinite(num) or not (MIN_SPEECH_SPEED <= num <= MAX_SPEECH_SPEED):
        raise ValueError("语速需为 0.75 至 1.35 之间的数字")
    return round(num, 3)


def resolve_m5_emotion_profile(emotion: str | None = None, category: str = "reply") -> dict[str, float | str]:
    """Map any of MOSS's 18 emotions + category onto a canonical M5 neural bucket and acoustic profile."""
    key, cat = str(emotion or "").strip().lower(), str(category or "reply").strip().lower()
    is_story_cat = cat in ("verse", "verse-warm") and key in ("", "calm", "focused", "analytical", "warm")
    row = _M5_EMOTION_PROFILES["story"] if is_story_cat else (_M5_EMOTION_PROFILES.get(key) or _M5_EMOTION_PROFILES["warm" if cat == "warm" else "calm"])
    return {"bucket": row[0], "speed_scale": row[1], "pause_scale": row[2], "gain_db": row[3], "tilt": row[4], "room_scale": row[5]}


def resolve_m5_speed(category: str = "reply", user_speed: float | None = None, emotion: str | None = None) -> float:
    """Compute effective M5 WSOLA rate combining user speed (default 1.00x), base calibration, category, and emotion."""
    base = DEFAULT_M5_USER_SPEED if user_speed is None else clamp_speech_speed(user_speed)
    cat_key, emo_key = str(category or "reply").strip().lower(), str(emotion or "").strip().lower()
    is_story_cat = cat_key in ("verse", "verse-warm") and emo_key in ("calm", "focused", "analytical", "warm")
    mult = _M5_EMOTION_PROFILES["story"][1] if is_story_cat else (_M5_EMOTION_PROFILES[emo_key][1] if emo_key in _M5_EMOTION_PROFILES else _M5_CATEGORY_MULTIPLIERS.get(cat_key, 1.00))
    return round(max(0.68, min(MAX_SPEECH_SPEED, base * _M5_BASE_CADENCE_SCALE * mult)), 3)


def _cn_small_number(raw: str) -> str:
    n = int(raw)
    if 0 <= n <= 9:
        return _CN_DIGITS[n]
    if 10 <= n <= 19:
        return "十" + ("" if n == 10 else _CN_DIGITS[n - 10])
    if 20 <= n <= 99:
        tens, ones = divmod(n, 10)
        return _CN_DIGITS[tens] + "十" + ("" if ones == 0 else _CN_DIGITS[ones])
    return raw.translate(_CN_DIGIT_TRANS)


def normalize_m5_spoken_text(text: str) -> str:
    """Clean control tokens, Markdown, brackets, bare digits, and ZH/EN spacing for M5."""
    s = str(text or "").replace("\r\n", "\n").replace("\r", "\n")
    for token in _CONTROL_TOKENS:
        if token in s:
            s = s.replace(token, "")
    s = _MD_LINK_RE.sub(r"\1", s)
    s = _URL_RE.sub("", s)
    s = _STAGE_DIR_RE.sub("", s)
    s = _EMOJI_RE.sub("", s)
    s = _ORDINAL_PREFIX_RE.sub(lambda m: f"{m.group(1)}{_ZH_ORDINALS[int(m.group(2))]}，", s)
    s = _BULLET_PREFIX_RE.sub(r"\1", s)
    s = _MD_NOISE_RE.sub("", s)
    s = _CN_QUOTED_RE.sub(r"\1", s)
    s = _DASH_ELLIPSIS_RE.sub("，", s)
    s = s.replace("：", "，").replace(":", "，")
    s = _TILDE_END_RE.sub("。", s)
    s = _TILDE_MID_RE.sub("，", s)
    s = _CN_DIGIT_CODE_RE.sub(lambda m: m.group(1).translate(_CN_DIGIT_TRANS) + m.group(2), s)
    s = _BARE_CN_DIGITS_RE.sub(lambda m: _cn_small_number(m.group(1)), s)
    s = _CN_SPACE_AFTER_PUNCT_RE.sub("", s)
    s = _CN_SPACE_BETWEEN_HAN_RE.sub("", s)
    s = _HAN_BEFORE_LATIN_RE.sub(r" \1", s)
    s = _LATIN_BEFORE_HAN_RE.sub(r"\1 ", s)
    s = re.sub(r"[ \t]{2,}", " ", s)
    s = re.sub(r"[，,]{2,}", "，", s)
    s = re.sub(r"([。！？!?])[，,]+", r"\1", s)
    s = re.sub(r"(?<=[^，。！？!?；;\n])\n+(?=[^\s])", "。", s)
    s = s.replace("\n", "")
    return s.strip()


def _split_overlong_clause(clause: str, hard_max: int) -> list[str]:
    if len(clause) <= hard_max:
        return [clause]
    parts = [p.strip() for p in _ENUM_SPLIT_RE.split(clause) if p and p.strip()]
    grouped: list[str] = []
    buf = ""
    for part in parts:
        if buf and len(buf) + len(part) > hard_max:
            grouped.append(buf)
            buf = part
        else:
            buf = f"{buf}{part}" if buf else part
    if buf:
        grouped.append(buf)
    result: list[str] = []
    for piece in grouped:
        rem = piece.strip()
        while len(rem) > hard_max:
            lo = max(8, hard_max // 2)
            hi = min(len(rem) - 4, hard_max)
            cut = hi
            for pos in range(hi, lo - 1, -1):
                if rem[pos - 1] == " " or rem[pos] in _SAFE_BREAK_CHARS:
                    cut = pos
                    break
            head, rem = rem[:cut].strip(), rem[cut:].strip()
            if head:
                result.append(head)
        if rem:
            result.append(rem)
    return result or [clause]


def split_m5_prosodic_units(
    text: str, *, soft_max: int = 28, hard_max: int = 36, min_clause: int = 9,
) -> list[tuple[str, str]]:
    """Split text into single-clause 10–36 char prosodic units aligned to M5's training horizon.

    Returns ``(unit_text, boundary_kind)`` pairs where ``boundary_kind`` is ``'period'`` or ``'comma'``.
    Never breaks on Chinese enumeration ``、`` unless a single clause exceeds ``hard_max``.
    """
    norm = normalize_m5_spoken_text(text)
    if not norm:
        return []
    sentences = [s.strip() for s in _SENTENCE_SPLIT_RE.split(norm) if s and s.strip()]
    merged_sents: list[str] = []
    for s in sentences:
        if merged_sents and (len(s) <= 8 or len(merged_sents[-1]) <= 6) and len(merged_sents[-1]) + len(s) <= soft_max:
            merged_sents[-1] += s
        else:
            merged_sents.append(s)
    units: list[tuple[str, str]] = []
    for sent in merged_sents:
        if len(sent) <= soft_max and "，" not in sent and "," not in sent:
            units.append((sent, "period"))
            continue
        clauses = [c.strip() for c in _COMMA_SPLIT_RE.split(sent) if c and c.strip()]
        if len(clauses) <= 1:
            pieces = _split_overlong_clause(sent, hard_max)
            for idx, piece in enumerate(pieces):
                units.append((piece, "period" if idx == len(pieces) - 1 else "comma"))
            continue
        buf = ""
        for cl in clauses:
            if not buf:
                buf = cl
            elif len(buf) < min_clause and len(buf) + len(cl) <= hard_max:
                buf += cl
            elif len(cl) < min_clause and len(buf) + len(cl) <= soft_max:
                buf += cl
            else:
                units.append((buf, "comma"))
                buf = cl
        if buf:
            if units and len(buf) < 8 and units[-1][1] == "comma" and len(units[-1][0]) + len(buf) <= hard_max:
                units[-1] = (units[-1][0] + buf, "period")
            else:
                units.append((buf, "period"))
    final: list[tuple[str, str]] = []
    for txt, kind in units:
        if len(txt) <= hard_max:
            final.append((txt, kind))
        else:
            subs = _split_overlong_clause(txt, hard_max)
            for idx, piece in enumerate(subs):
                final.append((piece, kind if idx == len(subs) - 1 else "comma"))
    return final


def inter_unit_pause_samples(
    boundary_kind: str, *, speed: float = 1.0, sample_rate: int = 24000, pause_scale: float = 1.0,
) -> int:
    """Return calibrated inter-clause / inter-sentence breath pause samples scaled by speed and emotion."""
    base_s = 0.345 if boundary_kind == "period" else 0.195
    eff_s = max(0.105, min(0.500, (base_s * max(0.70, min(1.45, float(pause_scale)))) / max(0.68, min(1.30, float(speed)))))
    return int(round(sample_rate * eff_s))


class StreamingWsola:
    """Stateful pitch-preserving streaming WSOLA time-scale modifier (24 kHz mono float32)."""

    def __init__(self, rate: float, *, sample_rate: int = 24000) -> None:
        self.rate = float(rate)
        self.sample_rate = int(sample_rate)
        self.bypass = abs(self.rate - 1.0) < 0.01
        self.win = int(round(sample_rate * 0.032))  # 768 samples (32 ms)
        self.syn_hop = self.win // 2                # 384 samples (16 ms)
        self.ana_hop = max(1, int(round(self.syn_hop * self.rate)))
        self.search = int(round(sample_rate * 0.008))  # ±8 ms pitch search (192 samples)
        self.hann = np.hanning(self.win).astype(np.float32)
        self._in = np.empty(0, dtype=np.float32)
        self._ola = np.zeros(self.win, dtype=np.float32)
        self._norm = np.zeros(self.win, dtype=np.float32)
        self._ana_pos = 0
        self._prev_nat = 0
        self._started = False

    def _emit_step(self, frame: np.ndarray) -> np.ndarray:
        self._ola += frame * self.hann
        self._norm += self.hann
        out = self._ola[: self.syn_hop] / np.maximum(self._norm[: self.syn_hop], 1e-4)
        self._ola[: self.syn_hop] = self._ola[self.syn_hop :]
        self._ola[self.syn_hop :] = 0.0
        self._norm[: self.syn_hop] = self._norm[self.syn_hop :]
        self._norm[self.syn_hop :] = 0.0
        return out

    def process(self, chunk: np.ndarray, *, final: bool = False) -> np.ndarray:
        if chunk.size:
            self._in = np.concatenate((self._in, chunk.astype(np.float32, copy=False)))
        if self.bypass:
            if not self._in.size:
                return np.empty(0, dtype=np.float32)
            out, self._in = self._in, np.empty(0, dtype=np.float32)
            return out
        pieces: list[np.ndarray] = []
        need_right = self.win + (0 if final else self.search)
        while self._ana_pos + need_right <= self._in.size:
            if not self._started:
                best = 0
                self._started = True
            else:
                lo = max(0, self._ana_pos - self.search)
                hi = min(self._in.size - self.win, self._ana_pos + self.search)
                ref_end = min(self._in.size, self._prev_nat + self.syn_hop)
                ref = self._in[self._prev_nat : ref_end] if self._prev_nat < ref_end else np.empty(0, np.float32)
                best = self._ana_pos
                if hi > lo and ref.size == self.syn_hop:
                    span = self._in[lo : hi + self.syn_hop]
                    if span.size >= self.syn_hop:
                        win_view = np.lib.stride_tricks.sliding_window_view(span, self.syn_hop)[::2]
                        dots = win_view @ ref
                        norms = np.sqrt(np.einsum("ij,ij->i", win_view, win_view)) + 1e-8
                        best = lo + int(np.argmax(dots / norms)) * 2
            pieces.append(self._emit_step(self._in[best : best + self.win]))
            self._prev_nat = best + self.syn_hop
            self._ana_pos += self.ana_hop
            drop = min(self._ana_pos - self.search, self._prev_nat)
            if drop > self.win * 2:
                self._in = self._in[drop:]
                self._ana_pos -= drop
                self._prev_nat -= drop
        if final:
            if not self._started and self._in.size:
                pieces.append(self._in)
                self._in = np.empty(0, dtype=np.float32)
            elif self._started:
                rem = self._norm[: self.syn_hop] > 1e-4
                if np.any(rem):
                    tail = self._ola[: self.syn_hop] / np.maximum(self._norm[: self.syn_hop], 1e-4)
                    pieces.append(tail)
                self._in = np.empty(0, dtype=np.float32)
        if not pieces:
            return np.empty(0, dtype=np.float32)
        return np.clip(np.concatenate(pieces), -1.0, 32767.0 / 32768.0)


class M5ClauseStreamProcessor:
    """Streaming per-clause post-processor: 100 ms tail holdback, silence/pause clamp, WSOLA, edge fade."""

    def __init__(
        self, *, speed: float = 1.0, sample_rate: int = 24000,
        trim_codec_tail: int = 2400, max_internal_pause_ms: int = 340,
        gain_db: float = 0.0, tilt: float = 0.0,
    ) -> None:
        self.sr = int(sample_rate)
        self.trim_tail = max(0, int(trim_codec_tail))
        self._frame_n = int(round(self.sr * 0.01))  # 10 ms frame = 240 samples
        self._max_sil_frames = max(8, int(round(max_internal_pause_ms / 10)))
        self._keep_lead_frames = 5  # 50 ms soft-consonant attack lead
        self._wsola = StreamingWsola(speed, sample_rate=self.sr)
        self._gain = float(10.0 ** ((_M5_MASTER_GAIN_DB + max(-8.0, min(3.0, float(gain_db)))) / 20.0))
        self._tilt = max(-0.35, min(0.28, float(tilt)))
        self._prev_x = 0.0
        self._hold = np.empty(0, dtype=np.float32)
        self._frame_rem = np.empty(0, dtype=np.float32)
        self._lead_buf: list[np.ndarray] = []
        self._seen_voice = False
        self._sil_run = 0
        self._total_in = 0
        self._faded_in = False

    def _filter_silence(self, samples: np.ndarray, *, final: bool = False) -> np.ndarray:
        if samples.size:
            self._frame_rem = np.concatenate((self._frame_rem, samples))
        out_frames: list[np.ndarray] = []
        n_full = self._frame_rem.size // self._frame_n
        if n_full > 0:
            body = self._frame_rem[: n_full * self._frame_n]
            self._frame_rem = self._frame_rem[n_full * self._frame_n :]
            for idx in range(n_full):
                fr = body[idx * self._frame_n : (idx + 1) * self._frame_n]
                rms = float(np.sqrt(np.mean(fr * fr)))
                voiced = rms >= (0.0050 if not self._seen_voice else 0.0085)
                if not self._seen_voice:
                    if voiced:
                        self._seen_voice = True
                        out_frames.extend(self._lead_buf[-self._keep_lead_frames :])
                        self._lead_buf.clear()
                        out_frames.append(fr)
                        self._sil_run = 0
                    else:
                        self._lead_buf.append(fr)
                        if len(self._lead_buf) > 40:
                            self._lead_buf.pop(0)
                else:
                    if voiced:
                        self._sil_run = 0
                        out_frames.append(fr)
                    else:
                        self._sil_run += 1
                        if self._sil_run <= self._max_sil_frames:
                            out_frames.append(fr)
        if final:
            if not self._seen_voice and self._lead_buf:
                out_frames.extend(self._lead_buf)
                self._lead_buf.clear()
            if self._frame_rem.size:
                out_frames.append(self._frame_rem)
                self._frame_rem = np.empty(0, dtype=np.float32)
            if self._seen_voice:
                while len(out_frames) > 4 and float(np.sqrt(np.mean(out_frames[-1] * out_frames[-1]))) < 0.006:
                    out_frames.pop()
        return np.concatenate(out_frames) if out_frames else np.empty(0, dtype=np.float32)

    def _apply_fade(self, pcm: np.ndarray, *, final: bool = False) -> np.ndarray:
        if not pcm.size:
            return pcm
        out = pcm
        if abs(self._tilt) > 1e-3 or abs(self._gain - 1.0) > 1e-3:
            out = out.copy()
            if abs(self._tilt) > 1e-3:
                prev = np.empty_like(out)
                prev[0], prev[1:] = self._prev_x, out[:-1]
                self._prev_x = float(out[-1])
                out = out + self._tilt * (out - prev)
            if abs(self._gain - 1.0) > 1e-3:
                out = out * self._gain
            out = (0.95 * np.tanh(out / 0.95)).astype(np.float32, copy=False)
        fade = min(120, out.size // 4)  # 5 ms click-free ramp
        if not self._faded_in and fade > 1:
            out = out.copy() if out is pcm else out
            out[:fade] *= np.linspace(0.0, 1.0, fade, dtype=np.float32)
            self._faded_in = True
        if final and fade > 1:
            out = out.copy() if out is pcm else out
            out[-fade:] *= np.linspace(1.0, 0.0, fade, dtype=np.float32)
        return out

    def push(self, chunk: np.ndarray) -> np.ndarray:
        arr = np.asarray(chunk, dtype=np.float32).reshape(-1)
        if not arr.size:
            return np.empty(0, dtype=np.float32)
        self._total_in += arr.size
        self._hold = np.concatenate((self._hold, arr))
        if self._hold.size <= self.trim_tail:
            return np.empty(0, dtype=np.float32)
        ready = self._hold[: -self.trim_tail] if self.trim_tail else self._hold
        self._hold = self._hold[-self.trim_tail :] if self.trim_tail else np.empty(0, dtype=np.float32)
        cleaned = self._filter_silence(ready, final=False)
        stretched = self._wsola.process(cleaned, final=False)
        return self._apply_fade(stretched, final=False)

    def finish(self) -> np.ndarray:
        # Trim only silent codec lookahead; preserve voiced vowel decay on short clauses.
        rem = self._hold
        if self._total_in > self.trim_tail * 2 and rem.size >= self._frame_n * 2:
            n_f = rem.size // self._frame_n
            rms_f = np.sqrt(np.mean(rem[: n_f * self._frame_n].reshape(n_f, self._frame_n) ** 2, axis=1))
            voiced = np.flatnonzero(rms_f >= 0.012)
            rem = rem[: min(n_f, int(voiced[-1]) + 4) * self._frame_n] if voiced.size else np.empty(0, dtype=np.float32)
        self._hold = np.empty(0, dtype=np.float32)
        cleaned = self._filter_silence(rem, final=True)
        stretched = self._wsola.process(cleaned, final=True)
        return self._apply_fade(stretched, final=True)
