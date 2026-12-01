"""MOSS 550W Unified 18-Tag Emotion Engine (Pure Leaf Module).

Single source of truth for the 18 curated 550W emotions across 5 families
(``core``, ``warmth``, ``joy``, ``wonder``, ``gravity``):
  - inline emotion markup stripping (``[emo:playful]``, ``[emotion:warm]``, ``[whisper]``)
  - deterministic Chinese + English turn emotion analysis with negation guards & personality bias
  - voice prosody modulation (speed clamped to 0.82..1.28, warm voice, vocal cue, streaming style)
  - read-only catalog export for ``GET /api/voice/emotions`` & BenBen 18 moods.

Pure leaf module: ZERO imports from ``brain.*``, ``core``, or ``serve``.
"""

from __future__ import annotations

import re
from typing import Any, Sequence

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

# Negation guards: mask negated distress/urgency clauses before lexical scoring
_NEGATED_DISTRESS_RE = re.compile(
    r"(?:一点也不|一点都没|并不|并没有|早就?不|不再|不算|才不|绝不|并非|没(?:有)?|不|别|无需|不用)"
    r"(?:觉得|感到|太|很|怎么|那么|算|再)?"
    r"(?:累|疲惫|疲劳|难过|伤心|委屈|焦虑|抑郁|崩溃|崩了|沮丧|失落|害怕|担心|紧张|郁闷|烦躁|难受|心累|痛苦)"
    r"|\b(?:not|never|no\s+longer|don'?t\s+feel|hardly|barely)\s+(?:feeling\s+)?(?:very\s+|so\s+|too\s+)?"
    r"(?:sad|tired|exhausted|anxious|depressed|worried|upset|stressed|overwhelmed|burnt\s+out|down|lonely)\b",
    re.IGNORECASE,
)
_NEGATED_URGENCY_RE = re.compile(
    r"(?:不|别|没|没有|无需|不用|并非)(?:太|很)?(?:着急|急|紧急|紧张|慌|报错|异常|故障|危险)"
    r"|\b(?:not|no|never)\s+(?:urgent|critical|emergency|an\s+error|failing)\b",
    re.IGNORECASE,
)

# Lexical scoring rules: (emotion_id, user_weight, reply_weight, regex)
_LEXICAL_RULES: tuple[tuple[str, float, float, re.Pattern[str]], ...] = (
    ("urgent", 0.56, 0.52, re.compile(
        r"紧急|火急|十万火急|刻不容缓|危急|救命|宕机|断电|着火|失火|线上崩了|立刻处理|马上处理|赶紧处理"
        r"|\b(?:urgent|emergency|sev0|p0|critical\s+outage|asap|right\s+now|mayday)\b", re.I)),
    ("alert", 0.42, 0.46, re.compile(
        r"警告|警觉|异常|风险|报错|失败|故障|漏洞|越权|拦截|注意安全|危险|拒绝访问|未授权|超时|中断"
        r"|\b(?:alert|warning|caution|error|failed|failure|vulnerability|unauthorized|anomaly|timeout)\b", re.I)),
    ("somber", 0.44, 0.46, re.compile(
        r"凝重|沉重|遗憾|惋惜|哀悼|悲伤|悲痛|逝去|离世|惨痛|沉痛|唉[。！!,\s]|叹了?口气|节哀|\[sigh\]"
        r"|\b(?:somber|solemn|grief|mourn|regret|tragic|heavy\s+heart)\b", re.I)),
    ("whisper", 0.52, 0.52, re.compile(
        r"轻声|小声|悄悄(?:话|说|告诉)?|低声|压低声音|嘘[。！!,\s]?|夜深了|别吵醒|睡着了|静悄悄"
        r"|\b(?:whisper|quietly|softly|hush|secretly|tiptoe)\b", re.I)),
    ("empathetic", 0.46, 0.44, re.compile(
        r"好累|累死了|太累了|疲惫|心累|难过|伤心|委屈|压力好?大|焦虑|抑郁|崩溃|撑不住|失眠|被骂|受挫|不好受"
        r"|熬得够呛|辛苦一天|先歇会儿|抱抱|我懂你|别自责|先缓一?缓|陪着你|接住你"
        r"|\b(?:exhausted|overwhelmed|stressed|heartbroken|burnt\s+out|depressed|anxious|i\s+hear\s+you|rough\s+day)\b", re.I)),
    ("encouraging", 0.40, 0.48, re.compile(
        r"加油|你可以的|稳住|相信你|一定行|别放弃|顶住|打气|撑过去|你能做到|继续冲|放手去做|没问题的"
        r"|\b(?:you\s+got\s+this|keep\s+going|believe\s+in\s+you|don'?t\s+give\s+up|stay\s+strong|cheer\s+up|rooting\s+for\s+you)\b", re.I)),
    ("proud", 0.44, 0.46, re.compile(
        r"太棒了|做到了|成功上线|全绿|全通过|拿下了|通关了|完美交付|干得漂亮|真出色|破纪录|满分|自豪|骄傲|恭喜"
        r"|\b(?:proud|nailed\s+it|well\s+done|congrats|congratulations|milestone|shipped\s+it|all\s+green)\b", re.I)),
    ("warm", 0.36, 0.40, re.compile(
        r"晚安|早安|早上好|辛苦了|保重|多休息|喝口水|慢点走|路上小心|温暖|温和|不客气|谢谢你?|多谢|感谢|照顾好自己"
        r"|\b(?:good\s+night|good\s+morning|take\s+care|rest\s+well|thank\s+you|you'?re\s+welcome|warmly|gentle)\b", re.I)),
    ("amused", 0.46, 0.48, re.compile(
        r"哈哈+|笑死|太逗了?|好笑|绷不住|忍俊不禁|段子|笑话|搞笑|乐死|笑喷|哈哈哈|\[laughter\]"
        r"|\b(?:haha+|lol|lmao|hilarious|amused|cracking\s+up|funny)\b", re.I)),
    ("playful", 0.42, 0.44, re.compile(
        r"俏皮|皮一下|逗你|卖萌|猜猜看|小彩蛋|彩蛋|好玩|耍宝|嘿嘿|嘻嘻|开个玩笑|捉弄|调皮"
        r"|\b(?:playful|cheeky|tease|mischief|just\s+kidding|wink)\b", re.I)),
    ("sarcastic", 0.44, 0.46, re.compile(
        r"冷幽默|嘴硬|行吧行吧|又指望我|别太感动|算你识相|真有你的|墨菲定律|阴阳怪气|得了吧|呵呵|傲娇|勉强答应"
        r"|\b(?:sarcastic|deadpan|ironic|oh\s+brilliant|sure\s+sure|try\s+not\s+to\s+tear\s+up)\b", re.I)),
    ("happy", 0.38, 0.40, re.compile(
        r"开心|高兴|真好|太好了|好爽|愉快|好消息|顺心|乐呵|舒坦|美滋滋|真不错|太赞了"
        r"|\b(?:happy|glad|awesome|delighted|wonderful|great\s+news|cheerful)\b", re.I)),
    ("awe", 0.48, 0.48, re.compile(
        r"震撼|壮观|浩瀚|星辰大海|星海|宏大|史诗级?|敬畏|不可思议|壮丽|波澜壮阔|奇迹|穹顶之上|宇宙尺度"
        r"|\b(?:breathtaking|magnificent|staggering|awe(?:-inspiring)?|majestic|cosmic\s+scale|profound\s+wonder)\b", re.I)),
    ("surprised", 0.46, 0.46, re.compile(
        r"居然|竟然|哇塞?|天呐|天哪|不会吧|真的假的|没想到|意外惊喜|惊讶|惊喜|震惊|卧槽|居然能|\[surprise-wa\]"
        r"|\b(?:whoa|wow|no\s+way|surprised|unexpected|astonishing|unbelievable)\b", re.I)),
    ("curious", 0.36, 0.38, re.compile(
        r"好奇|为什么|怎么回事|难道|猜测|探索|有意思|想知道|原理是什么|咦[？?,\s]?|\[question-yi\]"
        r"|\b(?:curious|wonder|how\s+come|intriguing|what\s+if|why\s+does)\b", re.I)),
    ("analytical", 0.36, 0.40, re.compile(
        r"分析|推演|概率|原理|对比|权衡|架构|算法|因果|公式|假设|指标|基准|量化|逻辑|推导|时间复杂度|根因"
        r"|\b(?:analy[sz]e|analytical|architecture|probability|trade-?off|benchmark|hypothesis|root\s+cause|metrics)\b", re.I)),
    ("focused", 0.34, 0.38, re.compile(
        r"专注|聚焦|步骤|清单|执行|排障|重构|核对|已保存|已归类|日程|提醒|任务|检查项|逐项|定位问题"
        r"|\b(?:focused|checklist|execute|step\s+by\s+step|verify|refactor|debugging|scheduled)\b", re.I)),
)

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


def strip_emotion_markup(text: str) -> tuple[str, str | None]:
    """Parse and cleanly strip optional inline emotion tags outside code blocks/markdown links.

    Returns ``(clean_text, explicit_tag_id | None)``. When no emotion markup is
    present, returns the exact input string untouched.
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
        seg_state = {"tag": state["tag"], "changed": False}
        seg = _strip_tags_in_segment(part, _PREFIXED_TAG_RE, seg_state)
        seg = _strip_tags_in_segment(seg, _BARE_TAG_RE, seg_state)
        if seg_state["changed"]:
            state["changed"] = True
            if state["tag"] is None:
                state["tag"] = seg_state["tag"]
        out_parts.append(seg)

    if not state["changed"]:
        return text, None
    return "".join(out_parts).strip(), state["tag"]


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

    u_guarded = _NEGATED_URGENCY_RE.sub(" ", _NEGATED_DISTRESS_RE.sub(" ", u_raw))
    r_guarded = _NEGATED_URGENCY_RE.sub(" ", _NEGATED_DISTRESS_RE.sub(" ", r_clean))

    scores: dict[str, float] = {eid: 0.0 for eid in EMOTION_IDS}
    scores["calm"] = 0.18

    for eid, u_w, r_w, pattern in _LEXICAL_RULES:
        u_hits = len(pattern.findall(u_guarded))
        r_hits = len(pattern.findall(r_guarded))
        if u_hits:
            scores[eid] += u_w + min(0.28, (u_hits - 1) * 0.12)
        if r_hits:
            scores[eid] += r_w + min(0.28, (r_hits - 1) * 0.12)

    exclamations = r_clean.count("!") + r_clean.count("！") + u_raw.count("!") + u_raw.count("！")
    if exclamations >= 3 and not _NEGATED_URGENCY_RE.search(u_raw):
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
    return {
        "id": entry["id"], "code": entry["code"], "family": entry["family"],
        "label_zh": entry["label_zh"], "label_en": entry["label_en"], "state": entry["state"],
        "intensity": round(max(0.35, min(0.98, float(intensity))), 2),
        "voice_category": entry["voice_category"], "speed_scale": entry["speed_scale"],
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
