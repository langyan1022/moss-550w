"""MOSS 550W Unified 18-Tag Emotion Engine (Pure Leaf Module).

Single source of truth for the 18 curated 550W emotions across 5 families
(``core``, ``warmth``, ``joy``, ``wonder``, ``gravity``):
  - inline emotion markup stripping (``[emo:playful]``, ``[emotion:warm]``, ``[whisper]``)
  - semantic Chinese + English turn emotion analysis with negation guards & personality bias
  - voice prosody modulation (speed clamped to 0.82..1.28, warm voice, vocal cue, streaming style)
  - read-only catalog export for ``GET /api/voice/emotions`` & BenBen 18 moods.

Pure leaf module: ZERO imports from ``brain.*``, ``core``, or ``serve``.
"""

from __future__ import annotations

import re
from typing import Any, Sequence

from cognitive_utils import redact_secrets
from semantic_intent import SemanticSimilarity, is_semantic_story_request

EMOTION_FAMILIES: tuple[dict[str, str], ...] = (
    {"id": "core", "label_zh": "核心 / 理性", "label_en": "CORE / RATIONAL", "state": "data"},
    {"id": "warmth", "label_zh": "温暖 / 共情", "label_en": "WARMTH / EMPATHY", "state": "ok"},
    {"id": "joy", "label_zh": "喜悦 / 幽默", "label_en": "JOY / HUMOR", "state": "ok"},
    {"id": "wonder", "label_zh": "好奇 / 惊叹", "label_en": "WONDER / AWE", "state": "data"},
    {"id": "gravity", "label_zh": "严肃 / 警觉", "label_en": "GRAVITY / ALERT", "state": "warn"},
)

_EMOTION_FIELDS = (
    "id", "code", "family", "label_zh", "label_en", "state",
    "voice_category", "speed_scale", "warm_voice", "vocal_cue", "streaming_style", "benben_mood",
)

_EMOTION_ROWS: tuple[tuple[Any, ...], ...] = (
    # Core / Rational
    ("calm",        "EMO-01", "core",    "沉稳",     "CALM",        "data", "reply",  1.00, False, "",              "neutral",     "idle"),
    ("focused",     "EMO-02", "core",    "专注",     "FOCUSED",     "data", "reply",  1.02, False, "",              "focused",     "focused"),
    ("analytical",  "EMO-03", "core",    "推演",     "ANALYTICAL",  "data", "reply",  0.98, False, "",              "analytical",  "thinking"),
    ("whisper",     "EMO-04", "core",    "轻声",     "WHISPER",     "idle", "warm",   0.92, True,  "",              "whisper",     "whisper"),
    # Warmth / Empathy
    ("warm",        "EMO-05", "warmth",  "温和",     "WARM",        "ok",   "warm",   0.96, True,  "",              "gentle",      "comfort"),
    ("empathetic",  "EMO-06", "warmth",  "共情",     "EMPATHETIC",  "data", "warm",   0.94, True,  "",              "empathetic",  "comfort"),
    ("encouraging", "EMO-07", "warmth",  "鼓劲",     "ENCOURAGING", "ok",   "warm",   1.02, True,  "",              "encouraging", "proud"),
    ("proud",       "EMO-08", "warmth",  "自豪",     "PROUD",       "ok",   "reply",  1.03, False, "",              "proud",       "proud"),
    # Joy / Humor
    ("happy",       "EMO-09", "joy",     "愉悦",     "HAPPY",       "ok",   "reply",  1.05, False, "",              "cheerful",    "happy"),
    ("amused",      "EMO-10", "joy",     "忍俊不禁", "AMUSED",      "ok",   "reply",  1.04, False, "[laughter]",    "amused",      "happy"),
    ("playful",     "EMO-11", "joy",     "俏皮",     "PLAYFUL",     "ok",   "reply",  1.06, False, "",              "playful",     "playful"),
    ("sarcastic",   "EMO-12", "joy",     "冷幽默",   "SARCASTIC",   "warn", "reply",  0.97, False, "",              "deadpan",     "sarcastic"),
    # Wonder / Awe
    ("curious",     "EMO-13", "wonder",  "好奇",     "CURIOUS",     "data", "reply",  1.03, False, "[question-yi]", "curious",     "curious"),
    ("surprised",   "EMO-14", "wonder",  "惊喜",     "SURPRISED",   "warn", "reply",  1.07, False, "[surprise-wa]", "surprised",   "surprised"),
    ("awe",         "EMO-15", "wonder",  "震撼",     "AWE",         "data", "warm",   0.93, True,  "",              "awe",         "awe"),
    # Gravity / Alert
    ("somber",      "EMO-16", "gravity", "凝重",     "SOMBER",      "warn", "warm",   0.90, True,  "[sigh]",        "somber",      "grieved"),
    ("alert",       "EMO-17", "gravity", "警觉",     "ALERT",       "warn", "notice", 1.04, False, "",              "serious",     "alert"),
    ("urgent",      "EMO-18", "gravity", "紧急",     "URGENT",      "crit", "notice", 1.10, False, "",              "urgent",      "alert"),
)

EMOTION_CATALOG: dict[str, dict[str, Any]] = {
    row[0]: dict(zip(_EMOTION_FIELDS, row)) for row in _EMOTION_ROWS
}
EMOTION_IDS: tuple[str, ...] = tuple(EMOTION_CATALOG.keys())

_EMOTION_ALIASES: dict[str, str] = {
    "neutral": "calm", "idle": "calm", "thinking": "analytical",
    "gentle": "warm", "comfort": "empathetic", "empathy": "empathetic",
    "encourage": "encouraging", "cheerful": "happy", "joy": "happy",
    "deadpan": "sarcastic", "ironic": "sarcastic", "grieved": "somber",
    "solemn": "somber", "serious": "alert", "critical": "urgent",
}
_CODE_TO_ID: dict[str, str] = {row[1].lower(): row[0] for row in _EMOTION_ROWS}

# Split fenced code blocks and inline code spans so markup stripping never touches code.
_CODE_SPLIT_RE = re.compile(r"(```[\s\S]*?```|`[^`\n]+`)")
# Prefixed explicit tags: [emo:playful], [emotion:warm], [emo=EMO-11]
_PREFIXED_TAG_RE = re.compile(r"\[(?:emo|emotion)\s*[:=]\s*([A-Za-z0-9_-]{2,24})\s*\](?!\s*[\(\[])", re.IGNORECASE)
# Standalone bare canonical IDs like [whisper] (never matching Markdown links [id](url) or OmniVoice cues)
_BARE_TAG_RE = re.compile(rf"\[({'|'.join(re.escape(eid) for eid in EMOTION_IDS)})\](?!\s*[\(\[])", re.IGNORECASE)

# Clause punctuation defines the scope of a denied state and isolates short turns.
_CLAUSE_BOUNDARY_RE = re.compile(r"[，。！？；,.!?;\n]+|\b(?:but|yet)\b|但是", re.IGNORECASE)
_NEGATION_RE = re.compile(
    r"(?<![得撑受扛睡])(?:并非|并未|并不|不再|无需|不用|没有|[没不](?![住起下着]))"
    r"|(?:^|[，。！？；,.!?;\n])\s*(?:请\s*)?别"
    r"|\b(?:not|never|no|hardly|barely|(?:do|does|did|is|are|was|were)n['’]t)\b",
    re.IGNORECASE,
)
_POLARITY_SENSITIVE = frozenset({"empathetic", "somber", "alert", "urgent"})

# Bilingual meaning anchors shared by the BGE and local embedding spaces.
_AFFECT_PROTOTYPES: dict[str, tuple[str, ...]] = {
    "calm": (
        "平常对话，语气平静，没有明显情绪变化。",
        "收到，照原来的安排做就行。",
        "你好，今天怎么样？我们随便聊聊。",
        "A matter-of-fact conversation and a routine acknowledgment.",
    ),
    "focused": (
        "按步骤执行，逐项检查清单，专注解决当前问题。",
        "把任务拆成步骤，集中注意力排查问题。",
        "Work through the checklist and verify each step.",
    ),
    "analytical": (
        "分析原理和因果，比较各方案的数据指标和权衡。",
        "根据假设和证据推导结论，解释算法与架构。",
        "Evaluate the assumptions, tradeoffs, and underlying mechanism.",
    ),
    "whisper": (
        "压低音量低声耳语，轻声细语。",
        "嘘，小声一点，别吵醒周围的人。",
        "Keep your voice down, say it in a hush and whisper.",
    ),
    "warm": (
        "温柔地问候和关照，亲切地表达谢意。",
        "辛苦了，记得休息，照顾好自己。",
        "温和地陪伴与耐心倾听，体贴地安抚对方。",
        "Good night, take care, and thank you for being here.",
    ),
    "empathetic": (
        "我觉得难过、委屈，心里很不好受。",
        "工作太累了，最近身心疲惫，快撑不住了。",
        "我理解你受的苦，别苛责自己，先缓缓。",
        "承接对方的压力和挫败，安慰疲惫、焦虑或伤心的人。",
        "I'm exhausted and overwhelmed. I feel hurt and could use some support.",
        "I understand how painful and draining this feels; take a breath and rest.",
    ),
    "encouraging": (
        "加油，别放弃，你一定能做到。",
        "考试前有些担心，相信自己的准备，尽力就好。",
        "Keep going. You can do this, and I'm rooting for you.",
    ),
    "proud": (
        "终于成功了，庆祝团队取得的成就。",
        "真为你的成绩感到自豪，恭喜做得出色！",
        "We did it! Congratulations on a milestone worth being proud of.",
    ),
    "happy": (
        "太开心了，听到好消息心情特别好！",
        "我今天过得很愉快，觉得高兴和满足。",
        "I'm happy and delighted to hear the good news.",
    ),
    "amused": (
        "哈哈，好好笑，你这个笑话真有趣。",
        "这可把我逗乐了，忍不住笑出了声。",
        "Haha, that's hilarious! I can't stop laughing.",
    ),
    "playful": (
        "嘿嘿，猜猜我准备了什么小惊喜，逗你玩呢。",
        "调皮地开个善意的玩笑，留一个彩蛋。",
        "Playful banter, teasing with a wink and a little mischief.",
    ),
    "sarcastic": (
        "故意反话正说，带着调侃和冷幽默。",
        "呵，真是个绝妙的主意，又把麻烦留给我了。",
        "Oh, brilliant, what could possibly go wrong? Dry, ironic sarcasm.",
    ),
    "curious": (
        "我很好奇这是为什么，想弄懂其中的来龙去脉。",
        "咦，这很有意思，接下来会发生什么？",
        "I'm curious how this works and want to explore it.",
    ),
    "surprised": (
        "哇，居然是这样，出乎意料！",
        "这真让人吃惊，没想到会发生这种事。",
        "Whoa, I didn't see that coming. What an unexpected surprise!",
    ),
    "awe": (
        "宏伟壮丽的景象让我震撼，心里充满敬畏。",
        "浩瀚宇宙与无垠星空，美得令人屏息。",
        "An immense, breathtaking sight fills me with wonder and awe.",
    ),
    "somber": (
        "得知故人去世，心情悲痛沉重，为逝者哀悼。",
        "唉，这个消息令人惋惜，真让人遗憾。",
        "A solemn farewell and deep grief after the loss of someone dear.",
    ),
    "alert": (
        "警告，安全风险或设备异常，需要提高警惕。",
        "操作失败，出现错误，检查故障和网络连接。",
        "Warning: a failure or safety concern requires attention.",
    ),
    "urgent": (
        "情况紧急，突发事故，必须立刻采取行动。",
        "服务宕机，紧急响应并立即恢复，这是最高优先级。",
        "Emergency! Immediate action is needed to contain a critical outage.",
    ),
}
_AFFECT_ANCHORS = {
    eid: (*prototypes, EMOTION_CATALOG[eid]["label_zh"], EMOTION_CATALOG[eid]["label_en"])
    for eid, prototypes in _AFFECT_PROTOTYPES.items()
}

_TOOL_HINTS: dict[str, tuple[str, float]] = {
    "web_search": ("curious", 0.14), "search_web": ("curious", 0.14),
    "local_overview": ("analytical", 0.16), "get_weather": ("calm", 0.10),
    "save_draft": ("focused", 0.22), "run_desktop": ("focused", 0.22),
    "organize_file": ("focused", 0.20), "play_audio": ("happy", 0.16),
    "search_media": ("curious", 0.10), "calendar": ("focused", 0.18), "timer": ("focused", 0.18),
}
_SOURCE_HINTS: dict[str, tuple[str, float]] = {
    "calendar": ("focused", 0.18), "timer": ("focused", 0.18), "notes": ("focused", 0.16),
    "desktop": ("focused", 0.18), "context": ("analytical", 0.14), "media": ("happy", 0.12),
    "narration": ("warm", 0.16),
}
_PERSONALITY_BIASES: dict[str, tuple[tuple[str, float], ...]] = {
    "sassy": (("sarcastic", 0.24), ("playful", 0.16)),
    "warm": (("warm", 0.26), ("empathetic", 0.14)),
    "rational": (("analytical", 0.22), ("focused", 0.16)),
    "lively": (("playful", 0.18), ("happy", 0.14)),
    "partner": (("calm", 0.06), ("warm", 0.04)),
}


def normalize_emotion_id(raw: Any) -> str | None:
    """Normalize an emotion ID, code (``EMO-01``), or alias to a canonical 18-tag ID."""
    if not isinstance(raw, str):
        return None
    token = raw.strip().lower().replace(" ", "_")
    if not token:
        return None
    if token in EMOTION_CATALOG:
        return token
    if token in _CODE_TO_ID:
        return _CODE_TO_ID[token]
    return _EMOTION_ALIASES.get(token)


def get_emotion(emotion_id: Any) -> dict[str, Any] | None:
    """Return a fresh copy of the canonical emotion metadata dict, or ``None``."""
    nid = normalize_emotion_id(emotion_id)
    return dict(EMOTION_CATALOG[nid]) if nid else None


def list_emotion_catalog() -> dict[str, Any]:
    """Return an immutable-safe JSON snapshot of all 5 families and 18 curated emotions."""
    return {
        "count": len(EMOTION_CATALOG),
        "families": [dict(fam) for fam in EMOTION_FAMILIES],
        "emotions": [dict(EMOTION_CATALOG[eid]) for eid in EMOTION_IDS],
    }


def _strip_tags_in_segment(segment: str, pattern: re.Pattern[str], state: dict[str, Any]) -> str:
    """Remove matched valid emotion tags line-by-line while preserving Markdown indentation."""
    out_lines: list[str] = []
    for line in segment.split("\n"):
        line_changed = False

        def _repl(match: re.Match[str]) -> str:
            nonlocal line_changed
            nid = normalize_emotion_id(match.group(1))
            if not nid:
                return match.group(0)
            if state["tag"] is None:
                state["tag"] = nid
            state["changed"] = True
            line_changed = True
            return ""

        new_line = pattern.sub(_repl, line)
        if line_changed:
            lead_ws = len(line) - len(line.lstrip(" \t"))
            new_line = re.sub(r"[ \t]{2,}", " ", new_line)
            new_line = re.sub(r"[ \t]+([，。！？；：、,.!?;:])", r"\1", new_line)
            if lead_ws == 0:
                new_line = new_line.lstrip(" \t")
            new_line = new_line.rstrip(" \t")
        out_lines.append(new_line)
    return "\n".join(out_lines)


def strip_emotion_markup(text: str, *, streaming: bool = False) -> tuple[str, str | None]:
    """Parse and cleanly strip optional inline emotion tags outside code blocks/markdown links.

    Returns ``(clean_text, explicit_tag_id | None)``. When no emotion markup is
    present, returns the exact input string untouched. Streaming previews hold an
    unfinished bracket suffix until it can be distinguished from markup.
    """
    if not isinstance(text, str) or "[" not in text:
        return (text if isinstance(text, str) else ""), None

    parts = _CODE_SPLIT_RE.split(text)
    state: dict[str, Any] = {"tag": None, "changed": False}
    out_parts: list[str] = []
    for idx, part in enumerate(parts):
        if idx % 2 == 1:
            out_parts.append(part)
            continue
        if streaming and idx == len(parts) - 1 and (opening := part.rfind("[")) > part.rfind("]"):
            part = part[:opening]
        seg_state = {"tag": state["tag"], "changed": False}
        seg = _strip_tags_in_segment(part, _PREFIXED_TAG_RE, seg_state)
        seg = _strip_tags_in_segment(seg, _BARE_TAG_RE, seg_state)
        if seg_state["changed"]:
            state["changed"] = True
            if state["tag"] is None:
                state["tag"] = seg_state["tag"]
        out_parts.append(seg)

    if not state["changed"]:
        return ("".join(out_parts) if streaming else text), None
    return "".join(out_parts).strip(), state["tag"]


def _semantic_evidence(text: str) -> dict[str, float]:
    redacted = redact_secrets(text)
    for placeholder in ("[REDACTED]", "[REDACTED_KEY]", "[REDACTED_TOKEN]"):
        redacted = redacted.replace(placeholder, " ")
    prose = " ".join(_CODE_SPLIT_RE.split(redacted[:1000])[::2])
    clauses = tuple(dict.fromkeys(part.strip() for part in _CLAUSE_BOUNDARY_RE.split(prose) if part.strip()))[:6]
    evidence = dict.fromkeys(EMOTION_IDS, 0.0)
    if not clauses:
        return evidence
    # Score the whole utterance with full weight; sub-clauses carry attenuated secondary weight
    # so short ambiguous fragments never override a clear full-utterance emotion.
    whole_text = prose.strip()
    weighted_samples: list[tuple[str, float]] = [(whole_text, 1.0)] if whole_text else []
    if len(clauses) > 1:
        weighted_samples.extend((cl, 0.58) for cl in clauses if cl != whole_text)
    for sample, scale in weighted_samples:
        similarity = SemanticSimilarity(sample)
        negated = _NEGATION_RE.search(sample) is not None
        ranked = sorted(
            ((similarity.best(prototypes), eid) for eid, prototypes in _AFFECT_ANCHORS.items()
             if not (negated and eid in _POLARITY_SENSITIVE)),
            reverse=True,
        )
        affinity, eid = ranked[0]
        top_family = EMOTION_CATALOG[eid]["family"]
        rival = next((score for score, other in ranked[1:] if EMOTION_CATALOG[other]["family"] != top_family), ranked[1][0])
        floor, margin = (0.51, 0.012) if similarity.neural else (0.07, 0.025)
        threshold = max(floor, rival + margin)
        if eid != "calm" and affinity >= threshold:
            weight = min(0.57, 0.21 + 1.25 * (affinity - threshold)) * scale
            evidence[eid] = max(evidence[eid], weight)
    return evidence


def analyze_turn_emotion(
    user_text: str,
    reply_text: str,
    *,
    personality_id: str = "partner",
    source: str = "",
    status: str = "replied",
    tools: Sequence[str] = (),
    existing_tag: str | None = None,
) -> dict[str, Any]:
    """Infer the 18-tag emotion payload for a completed turn."""
    u_raw, r_raw = str(user_text or ""), str(reply_text or "")
    r_clean, inline_tag = strip_emotion_markup(r_raw)
    explicit_id = normalize_emotion_id(existing_tag) or inline_tag

    scores = {eid: 0.0 for eid in EMOTION_IDS}
    scores["calm"] = 0.18
    if explicit_id is None:
        u_negated = _NEGATION_RE.search(u_raw) is not None
        u_ev = _semantic_evidence(u_raw)
        r_ev = _semantic_evidence(r_clean)
        for eid in EMOTION_IDS:
            u_sig = u_ev[eid]
            r_sig = 0.0 if (u_negated and eid in _POLARITY_SENSITIVE) else r_ev[eid]
            if eid in ("empathetic", "somber") and u_sig > 0:
                scores[eid] += u_sig * 1.25 + r_sig * 0.85
            elif eid == "warm" and (u_ev["empathetic"] > 0 or u_ev["somber"] > 0):
                scores[eid] += u_sig + r_sig * 0.65
            else:
                scores[eid] += u_sig + r_sig

    exclamations = r_clean.count("!") + r_clean.count("！") + u_raw.count("!") + u_raw.count("！")
    if exclamations >= 3 and scores["urgent"] > 0:
        scores["urgent"] += 0.16
        scores["surprised"] += 0.10
    elif exclamations >= 1:
        scores["happy"] += 0.05
    if (u_raw.count("?") + u_raw.count("？")) >= 2:
        scores["curious"] += 0.16
    if "```" in r_clean or len(re.findall(r"(?m)^\s*(?:\d+\.|[-*])\s+", r_clean)) >= 3:
        scores["analytical"] += 0.16
        scores["focused"] += 0.10

    for tool in tools or ():
        hint = _TOOL_HINTS.get(str(tool or "").strip().lower())
        if hint:
            scores[hint[0]] += hint[1]
    src_hint = _SOURCE_HINTS.get(str(source or "").strip().lower())
    if src_hint:
        scores[src_hint[0]] += src_hint[1]

    st = str(status or "replied").strip().lower()
    if st == "error":
        floor = max(scores.values()) + 0.35
        if scores["urgent"] >= 0.45:
            scores["urgent"] = max(scores["urgent"] + 0.45, floor + 0.15)
        scores["alert"] = max(scores["alert"] + 0.72, floor)

    pid = str(personality_id or "partner").strip().lower()
    high_gravity = st == "error" or scores["urgent"] >= 0.50 or scores["alert"] >= 0.50
    high_distress = scores["empathetic"] >= 0.44 or scores["somber"] >= 0.44
    for eid, bias in _PERSONALITY_BIASES.get(pid, ()):
        if high_gravity or (high_distress and eid in ("sarcastic", "playful", "happy")):
            continue
        scores[eid] += bias

    if explicit_id:
        scores[explicit_id] = max(scores[explicit_id] + 0.95, max(scores.values()) + 0.50)

    ranked = sorted(EMOTION_IDS, key=lambda eid: (-scores[eid], EMOTION_IDS.index(eid)))
    primary_id = ranked[0]
    top_score = scores[primary_id]
    secondary = [eid for eid in ranked[1:] if scores[eid] >= 0.24][:2]

    if explicit_id == primary_id:
        intensity = min(0.96, 0.78 + min(0.18, (top_score - 0.95) * 0.25))
    elif st == "error":
        intensity = 0.88 if primary_id == "urgent" else 0.80
    else:
        intensity = 0.40 + min(0.55, top_score * 0.52)

    entry = EMOTION_CATALOG[primary_id]
    voice_category = entry["voice_category"]
    if (
        st != "error"
        and len(r_clean) >= 45
        and primary_id not in ("urgent", "alert", "amused", "sarcastic")
        and is_semantic_story_request(u_raw)
    ):
        voice_category = "verse-warm" if entry["warm_voice"] else "verse"
    return {
        "id": entry["id"], "code": entry["code"], "family": entry["family"],
        "label_zh": entry["label_zh"], "label_en": entry["label_en"], "state": entry["state"],
        "intensity": round(max(0.35, min(0.98, float(intensity))), 2),
        "voice_category": voice_category, "speed_scale": entry["speed_scale"],
        "warm_voice": entry["warm_voice"], "vocal_cue": entry["vocal_cue"],
        "streaming_style": entry["streaming_style"], "benben_mood": entry["benben_mood"],
        "secondary": secondary,
    }


def resolve_voice_prosody(
    category: str,
    emotion_id: str | None,
    base_speed: float,
) -> dict[str, Any]:
    """Resolve speed (clamped 0.82..1.28), warm-voice routing, style, and vocal cue for TTS."""
    cat = str(category or "reply").strip().lower()
    warm_voice = cat in ("warm", "verse-warm")
    speed = float(base_speed)
    entry = get_emotion(emotion_id)
    if entry is None:
        return {
            "speed": round(max(0.82, min(1.28, speed)), 3),
            "warm_voice": warm_voice,
            "emotion_id": None,
            "streaming_style": "",
            "vocal_cue": "",
        }
    return {
        "speed": round(max(0.82, min(1.28, speed * float(entry["speed_scale"]))), 3),
        "warm_voice": bool(warm_voice or entry["warm_voice"]),
        "emotion_id": entry["id"],
        "streaming_style": str(entry["streaming_style"] or ""),
        "vocal_cue": str(entry["vocal_cue"] or ""),
    }
