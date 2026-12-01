"""Zero-latency deterministic follow-up suggestion engine for completed MOSS turns.

Leaf module: MUST NOT import ``brain.*`` or ``core`` to keep dependencies strictly acyclic.
Reuses ``cognitive_utils.redact_secrets`` and ``cognitive_utils.TOOL_DISPLAY_NAMES``.
"""
from __future__ import annotations

import re

from cognitive_utils import TOOL_DISPLAY_NAMES, redact_secrets

VALID_KINDS = frozenset({
    "weather", "search", "news", "media", "calendar", "memory", "system", "general",
})

_SKIP_SOURCES = frozenset({
    "acknowledgement", "readback", "readback_unavailable", "transport",
})

_TRIVIAL_REPLIES = frozenset({
    "好的。", "好。", "不客气。", "不用谢。", "收到。", "明白了。",
})

_ADMIN_WRITE_RE = re.compile(
    r"(?:记[到为成]?便签|记[为到]?备忘|存[为成]?备忘|保存备忘|新建备忘|整理便签|查看(?:近期)?便签|"
    r"设(?:一个|个)?(?:出行)?提醒|补设提醒|新建提醒|定个?闹钟|查看(?:今日|明天)?日程|新建日程|加到日程|查看提醒列表|"
    r"系统设置|修改设置|告警阈值|本机硬件体检|硬件体检|态势简报|"
    r"做梦整理|夜间整合|记忆整合|沉淀(?:为)?技能|新建周期任务|周期任务|保存草稿|存为草稿|智能家居)"
)

_NORM_RE = re.compile(r"[\s，,。\.！？!?；;：:、\"'“”‘’《》【】\[\]\(\)（）\-—_]+")

_NEWS_CAT_LABELS = {
    "china": ("国内要闻", "帮我看看今天的国内新闻"),
    "tech": ("科技新闻", "帮我看看今天的科技新闻"),
    "finance": ("财经要闻", "帮我看看今天的财经新闻"),
    "world": ("国际要闻", "帮我看看今天的国际新闻"),
    "hot": ("今日热搜", "帮我看看今日热搜榜"),
    "scroll": ("即时滚动", "帮我看看实时滚动新闻"),
}

_WEATHER_TOOLS = frozenset({"get_weather"})
_SEARCH_TOOLS = frozenset({"web_search", "fetch_web_page"})
_NEWS_TOOLS = frozenset({"get_news_headlines"})
_MEDIA_TOOLS = frozenset({"play_song", "list_media_catalog", "manage_music_pref", "set_music_sleep_timer"})
_CALENDAR_TIMER_TOOLS = frozenset({
    "list_timers", "create_timer", "reschedule_timer", "cancel_timer",
    "query_calendar", "create_calendar_event", "reschedule_calendar_event", "cancel_calendar_event",
})
_DEVICE_TOOLS = frozenset({"get_device_status", "get_volume", "get_situational_briefing"})
_MEMORY_TOOLS = frozenset({
    "save_note", "search_notes", "manage_note",
    "save_user_memory", "search_user_memory", "forget_user_memory",
    "search_knowledge", "ingest_knowledge", "consolidate_world_model",
    "review_self_lessons", "record_self_lesson",
})
_IOT_TOOLS = frozenset({"ha_list_devices", "ha_control_device", "ha_mcp_call", "control_physical_moss"})


def _norm(text: str) -> str:
    return _NORM_RE.sub("", str(text or "")).casefold()


def _clean_entity(raw: str, max_len: int = 12) -> str:
    text = redact_secrets(str(raw or "")).replace("\n", " ").strip(" 《》“”\"'「」『』,，:：")
    text = re.sub(r"\s+", " ", text)
    if not text or "[REDACTED" in text:
        return ""
    return text[:max_len].strip()


def _sanitize_chip(label: str, prompt: str, kind: str) -> dict | None:
    clean_label = re.sub(r"\s+", " ", redact_secrets(str(label or ""))).strip()
    clean_prompt = re.sub(r"\s+", " ", redact_secrets(str(prompt or ""))).strip()
    clean_kind = str(kind or "general").strip().lower()
    if clean_kind not in VALID_KINDS:
        clean_kind = "general"
    if not clean_label or not clean_prompt:
        return None
    if len(clean_label) > 12:
        clean_label = clean_label[:12].rstrip()
    if len(clean_prompt) > 80:
        clean_prompt = clean_prompt[:80].rstrip()
    return {"label": clean_label, "prompt": clean_prompt, "kind": clean_kind}


def _is_redundant_with_user(label: str, prompt: str, user_text: str) -> bool:
    u_norm = _norm(user_text)
    if not u_norm:
        return False
    p_norm = _norm(prompt)
    l_norm = _norm(label)
    if p_norm == u_norm or l_norm == u_norm:
        return True
    if len(l_norm) >= 3 and l_norm in u_norm:
        return True
    if len(u_norm) >= 4 and (u_norm in p_norm or p_norm in u_norm):
        return True
    # Intent-level echo guards so we never suggest what the user just asked.
    if any(k in label for k in ("穿衣", "带伞")) and re.search(r"穿衣|穿什么|怎么穿|带伞|下雨|降雨", user_text):
        return True
    if "明天" in label and re.search(r"明天|明儿|明日", user_text) and "提醒" not in label:
        return True
    if "后天" in label and re.search(r"后天|后儿", user_text):
        return True
    if ("三天" in label or "未来三天" in label) and re.search(r"三天|3天|未来几天|一周", user_text):
        return True
    if any(k in label for k in ("精简", "提炼", "要点")) and re.search(r"精简|提炼|要点|总结成|简短", user_text):
        return True
    if any(k in label for k in ("展开", "深入")) and re.search(r"展开|详细|深入", user_text):
        return True
    if "例子" in label and re.search(r"举例|举个例子|示例|案例", user_text):
        return True
    if "停播" in label and re.search(r"睡眠定时|定时停播|定时关闭|分钟后停", user_text):
        return True
    if "硬件体检" in label and re.search(r"体检|硬件状态|电脑状态|资源状态", user_text):
        return True
    return False


def _collect_tools(turn: dict) -> list[str]:
    seen: list[str] = []
    trace = turn.get("trace") if isinstance(turn.get("trace"), dict) else {}
    raw_sources = [
        trace.get("tools") or (),
        turn.get("holo_tools") or (),
        (
            tr.get("name")
            for tr in (turn.get("tool_trace") or ())
            if isinstance(tr, dict) and tr.get("name")
        ),
    ]
    for group in raw_sources:
        for item in group:
            name = str(item or "").strip()
            if name and name not in seen:
                seen.append(name)
    return seen


def _weather_candidates(turn: dict, user_text: str) -> list[tuple[str, str, str, bool]]:
    weather = turn.get("weather") if isinstance(turn.get("weather"), dict) else {}
    wjob = turn.get("weather_job") if isinstance(turn.get("weather_job"), dict) else {}
    city = _clean_entity(weather.get("city") or wjob.get("city") or "", max_len=8)
    period = str(weather.get("period") or wjob.get("period") or "current").strip()
    focus = {str(x) for x in (weather.get("focus") or wjob.get("focus") or ())}
    c_pfx = city or ""

    out: list[tuple[str, str, str, bool]] = []
    if period in ("current", "today"):
        out.append(("明天天气", f"查一下{c_pfx}明天的天气", "weather", False))
        out.append(("后天天气", f"查一下{c_pfx}后天的天气", "weather", False))
    elif period == "tomorrow":
        out.append(("后天天气", f"查一下{c_pfx}后天的天气", "weather", False))
        out.append(("三天预报", f"查一下{c_pfx}未来三天的天气", "weather", False))
    elif period == "day_after_tomorrow":
        out.append(("三天预报", f"查一下{c_pfx}未来三天的天气", "weather", False))
        out.append(("明天天气", f"查一下{c_pfx}明天的天气", "weather", False))
    else:
        out.append(("明天天气", f"查一下{c_pfx}明天的天气", "weather", False))
        out.append(("后天天气", f"查一下{c_pfx}后天的天气", "weather", False))

    if not (focus & {"clothing", "rain", "umbrella"}):
        day_word = "今天" if period in ("current", "today") else "明天"
        out.append(("穿衣与带伞", f"{c_pfx}{day_word}穿什么合适，需要带伞吗？", "weather", False))
    else:
        out.append(("风力与湿度", f"{c_pfx}接下来风力和湿度怎么样？", "weather", False))

    out.append(("设出行提醒", f"帮我设一个明天早上8点查看{c_pfx}天气的提醒", "calendar", True))
    out.append(("未来三天", f"查一下{c_pfx}未来三天天气趋势", "weather", False))
    return out


def _news_candidates(turn: dict, user_text: str) -> list[tuple[str, str, str, bool]]:
    djob = turn.get("delegated_job") if isinstance(turn.get("delegated_job"), dict) else {}
    cat = str(djob.get("category") or "").strip().lower()
    if not cat:
        if re.search(r"科技|AI|数码|人工智能", user_text, re.I):
            cat = "tech"
        elif re.search(r"财经|金融|股市|经济", user_text):
            cat = "finance"
        elif re.search(r"国际|全球|海外", user_text):
            cat = "world"
        elif re.search(r"热搜|热点", user_text):
            cat = "hot"
        else:
            cat = "china"
    alt_order = ("tech", "finance", "world", "hot", "china")
    alt_cats = [c for c in alt_order if c != cat]
    alt1_label, alt1_prompt = _NEWS_CAT_LABELS[alt_cats[0]]
    alt2_label, alt2_prompt = _NEWS_CAT_LABELS[alt_cats[1]]
    return [
        ("深入第一条", "帮我把刚才第一条新闻展开讲讲核心要点", "news", False),
        (alt1_label, alt1_prompt, "news", False),
        ("记为备忘", "把刚才的新闻要点帮我记到便签里", "memory", True),
        (alt2_label, alt2_prompt, "news", False),
    ]


def _search_candidates(turn: dict) -> list[tuple[str, str, str, bool]]:
    djob = turn.get("delegated_job") if isinstance(turn.get("delegated_job"), dict) else {}
    topic = _clean_entity(djob.get("query") or djob.get("label") or "", max_len=12)
    if topic:
        return [
            ("深入展开", f"帮我深入展开讲讲关于「{topic}」的关键细节", "search", False),
            ("记为备忘", f"把刚才关于「{topic}」的要点记到便签里", "memory", True),
            ("对比优缺点", f"帮我对比分析一下「{topic}」的优缺点", "search", False),
            ("提炼3条要点", f"把刚才关于「{topic}」的结论提炼成3条要点", "search", False),
        ]
    return [
        ("深入展开", "帮我深入展开讲讲刚才的检索重点", "search", False),
        ("记为备忘", "把刚才的搜索要点帮我记到便签里", "memory", True),
        ("对比优缺点", "帮我对比分析一下刚才提到方案的优缺点", "search", False),
        ("提炼3条要点", "把刚才的搜索结果精简总结成3条核心结论", "search", False),
    ]


def _media_candidates(turn: dict) -> list[tuple[str, str, str, bool]]:
    media = turn.get("media") if isinstance(turn.get("media"), dict) else {}
    selected = media.get("selected") if isinstance(media.get("selected"), dict) else {}
    artist = _clean_entity(selected.get("artist") or "", max_len=10)
    has_sleep = bool(turn.get("sleep_timer"))
    out: list[tuple[str, str, str, bool]] = []
    if artist:
        out.append(("同类推荐", f"再推荐一首和{artist}风格相近的歌", "media", False))
    else:
        out.append(("同类推荐", "再帮我推荐一首风格相近的歌", "media", False))
    if not has_sleep:
        out.append(("30分钟停播", "帮我开一个30分钟的音乐睡眠定时", "media", False))
    out.append(("换下一首", "帮我换一首歌播放", "media", False))
    out.append(("介绍这首歌", "简单介绍一下刚才这首歌的背景", "media", False))
    return out


def _calendar_timer_candidates(turn: dict, source: str) -> list[tuple[str, str, str, bool]]:
    out: list[tuple[str, str, str, bool]] = []
    if source == "timer":
        out.append(("查看今日日程", "查一下我今天的日程安排", "calendar", True))
        out.append(("补设提醒", "帮我再设一个30分钟后的提醒", "calendar", True))
        out.append(("查看提醒列表", "看看我现在有哪些待办提醒", "calendar", True))
    else:
        out.append(("补设提醒", "帮我为接下来的日程设一个提前提醒", "calendar", True))
        out.append(("查看提醒列表", "看看我现在有哪些待办提醒", "calendar", True))
        out.append(("查看明日日程", "查一下我明天的日程安排", "calendar", True))
    out.append(("整理时间安排", "帮我把接下来的安排整理成清晰清单", "general", False))
    out.append(("查看当前时间", "现在几点了？", "general", False))
    return out


def _device_candidates() -> list[tuple[str, str, str, bool]]:
    return [
        ("本机硬件体检", "帮我做一次完整的本机硬件与资源状态体检", "system", True),
        ("性能优化建议", "根据刚才的硬件状态，给我几条实用的优化建议", "system", False),
        ("态势简报", "帮我生成一份当前的态势简报", "system", True),
        ("排查高占用", "平时遇到电脑资源占用偏高一般怎么排查？", "general", False),
    ]


def _memory_soul_sag_candidates(has_sag: bool, has_soul: bool) -> list[tuple[str, str, str, bool]]:
    out: list[tuple[str, str, str, bool]] = []
    if has_sag:
        out.append(("展开关联知识", "结合知识库里刚才命中的相关记录，帮我再展开讲讲", "memory", False))
    if has_soul:
        out.append(("核对我的偏好", "帮我看看你现在记住了哪些关于我的偏好", "memory", False))
    out.append(("做梦整理记忆", "帮我执行一次记忆整合梳理近期知识", "memory", True))
    out.append(("查看近期便签", "帮我看看最近的便签记录", "memory", True))
    out.append(("提炼核心要点", "把上面的重点帮我总结成3条清晰结论", "general", False))
    out.append(("展开讲讲", "把刚才的内容再展开详细讲讲", "general", False))
    return out


def _iot_candidates() -> list[tuple[str, str, str, bool]]:
    return [
        ("查看家居状态", "帮我看看家里智能设备的当前状态", "system", True),
        ("节能联动建议", "给我几条实用的家居场景节能建议", "general", False),
        ("提炼要点", "把刚才的操作结果总结一下", "general", False),
    ]


def _general_candidates(tools: list[str]) -> list[tuple[str, str, str, bool]]:
    out: list[tuple[str, str, str, bool]] = []
    # If an uncategorized tool ran, acknowledge its human-readable label from TOOL_DISPLAY_NAMES.
    for tname in tools:
        display = TOOL_DISPLAY_NAMES.get(tname)
        if display and tname in {"calculate_math", "calculate_date"}:
            out.append(("验证推导过程", f"把刚才「{display}」的推导步骤列给我看", "general", False))
            break
    out.extend([
        ("展开讲讲", "把刚才的回答再展开详细讲讲", "general", False),
        ("提炼3条要点", "帮我把上面的内容提炼成3条核心要点", "general", False),
        ("记为备忘", "把刚才的重点帮我记到便签里", "memory", True),
        ("举个例子", "能结合一个具体例子说明一下吗？", "general", False),
    ])
    return out


def build_turn_suggestions(turn: dict, *, is_admin: bool = True) -> list[dict]:
    """Deterministically build 0~3 redacted, role-filtered follow-up chips for a finished turn."""
    if not isinstance(turn, dict):
        return []
    if turn.get("status") != "replied":
        return []
    reply_text = str(turn.get("reply") or "").strip()
    if not reply_text:
        return []
    source = str(turn.get("source") or "").strip()
    if source in _SKIP_SOURCES:
        return []
    if source == "smalltalk" and (reply_text in _TRIVIAL_REPLIES or len(reply_text) <= 8):
        return []

    user_text = redact_secrets(str(turn.get("user") or "")).strip()
    tools = _collect_tools(turn)
    tool_set = set(tools)
    djob = turn.get("delegated_job") if isinstance(turn.get("delegated_job"), dict) else {}
    wjob = turn.get("weather_job") if isinstance(turn.get("weather_job"), dict) else {}
    trace = turn.get("trace") if isinstance(turn.get("trace"), dict) else {}
    local_overview = turn.get("local_overview") if isinstance(turn.get("local_overview"), list) else []
    overview_kinds = {str(it.get("kind") or "") for it in local_overview if isinstance(it, dict)}

    has_weather = bool(
        turn.get("weather")
        or wjob
        or djob.get("kind") == "weather"
        or (tool_set & _WEATHER_TOOLS)
        or "weather" in overview_kinds
    )
    has_news = bool(djob.get("kind") == "news" or (tool_set & _NEWS_TOOLS))
    has_search = bool(djob.get("kind") == "web_search" or (tool_set & _SEARCH_TOOLS))
    has_media = bool(
        source == "media"
        or turn.get("sleep_timer")
        or (isinstance(turn.get("media"), dict) and (turn["media"].get("items") or turn["media"].get("selected")))
        or (tool_set & _MEDIA_TOOLS)
    )
    has_calendar_timer = bool(
        source in {"calendar", "timer"}
        or turn.get("calendar_receipt")
        or (tool_set & _CALENDAR_TIMER_TOOLS)
        or (overview_kinds & {"calendar", "reminders"})
    )
    has_device = bool(
        source == "desktop"
        or (tool_set & _DEVICE_TOOLS)
        or (overview_kinds & {"cpu", "memory", "battery", "disk", "uptime", "device", "volume"})
    )
    has_iot = bool(tool_set & _IOT_TOOLS)
    has_soul = bool(trace.get("soul_hits"))
    has_sag = bool(trace.get("sag_hits"))
    has_memory = bool(source in {"memory", "notes"} or has_soul or has_sag or (tool_set & _MEMORY_TOOLS))

    raw_candidates: list[tuple[str, str, str, bool]] = []
    if has_weather:
        raw_candidates.extend(_weather_candidates(turn, user_text))
    elif has_news:
        raw_candidates.extend(_news_candidates(turn, user_text))
    elif has_search:
        raw_candidates.extend(_search_candidates(turn))
    elif has_media:
        raw_candidates.extend(_media_candidates(turn))
    elif has_calendar_timer:
        raw_candidates.extend(_calendar_timer_candidates(turn, source))
    elif has_device:
        raw_candidates.extend(_device_candidates())
    elif has_iot:
        raw_candidates.extend(_iot_candidates())
    elif has_memory:
        raw_candidates.extend(_memory_soul_sag_candidates(has_sag=has_sag, has_soul=has_soul))
    elif len(reply_text) >= 10:
        raw_candidates.extend(_general_candidates(tools))

    # Secondary enrichment if primary candidates after role/dedup filtering are scarce.
    if has_weather and has_calendar_timer:
        raw_candidates.extend(_calendar_timer_candidates(turn, source))

    results: list[dict] = []
    seen_labels: set[str] = set()
    seen_prompts: set[str] = set()
    for label, prompt, kind, admin_only in raw_candidates:
        if not is_admin:
            if admin_only:
                continue
            if _ADMIN_WRITE_RE.search(label) or _ADMIN_WRITE_RE.search(prompt):
                continue
        chip = _sanitize_chip(label, prompt, kind)
        if not chip:
            continue
        if _is_redundant_with_user(chip["label"], chip["prompt"], user_text):
            continue
        l_key = _norm(chip["label"])
        p_key = _norm(chip["prompt"])
        if not l_key or l_key in seen_labels or p_key in seen_prompts:
            continue
        seen_labels.add(l_key)
        seen_prompts.add(p_key)
        results.append(chip)
        if len(results) >= 3:
            break
    return results
