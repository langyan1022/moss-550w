"""Compact, privacy-filtered context for continuing a recent tool task."""
from __future__ import annotations

from dataclasses import dataclass
import re

from brain.registry import HOST_ONLY_TOOL_NAMES
from cognitive_utils import redact_secrets


@dataclass(frozen=True)
class WorkingState:
    block_text: str
    active_domains: frozenset[str]
    keepalive_tool_names: frozenset[str]


_DOMAIN_TOOLS = {
    "media_video": frozenset({"play_bilibili_video"}),
    "media_audio": frozenset({"play_song", "manage_music_pref", "set_music_sleep_timer"}),
    "weather": frozenset({"get_weather"}),
    "timers": frozenset({"list_timers", "reschedule_timer", "cancel_timer", "create_timer"}),
    "calendar": frozenset({"query_calendar", "reschedule_calendar_event", "cancel_calendar_event", "create_calendar_event"}),
    "notes": frozenset({"search_notes", "manage_note", "save_note"}),
    "iot": frozenset({"ha_list_devices", "ha_control_device"}),
    "news_web": frozenset({"fetch_web_page", "web_search", "get_news_headlines"}),
    "sag": frozenset({"search_knowledge", "recall_turn_context", "search_user_memory"}),
    "files": frozenset({"list_local_directory", "read_local_file"}),
}
_TOUCHED_TOOLS = {
    "timers": _DOMAIN_TOOLS["timers"] | {"create_recurring_task", "list_recurring_tasks"},
    "calendar": _DOMAIN_TOOLS["calendar"],
    "notes": _DOMAIN_TOOLS["notes"],
    "iot": _DOMAIN_TOOLS["iot"],
    "news_web": _DOMAIN_TOOLS["news_web"],
    "sag": _DOMAIN_TOOLS["sag"] | {
        "save_user_memory", "forget_user_memory", "ingest_knowledge", "consolidate_world_model",
    },
    "files": _DOMAIN_TOOLS["files"],
}
_LABELS = {
    "timers": "提醒", "calendar": "日程", "notes": "便签", "iot": "家居",
    "news_web": "资讯", "sag": "知识", "files": "文件",
}
_HOST_ONLY_DOMAINS = frozenset({"timers", "calendar", "notes", "iot", "files", "sag"})


def _clean(value: object, limit: int = 72) -> str:
    """Bound one quoted result and remove control characters and credentials."""
    plain = re.sub(r"\s+", " ", redact_secrets(str(value or ""))).strip()
    return plain[:limit].rstrip()


def _tool_names(row: dict) -> set[str]:
    names = {name for name in row.get("holo_tools") or () if isinstance(name, str)}
    for entry in row.get("tool_trace") or ():
        if isinstance(entry, dict) and isinstance(entry.get("name"), str):
            names.add(entry["name"])
    return names


def _result_snippet(row: dict, names: set[str]) -> str:
    for entry in reversed(row.get("tool_trace") or ()):
        if not isinstance(entry, dict) or entry.get("name") not in names:
            continue
        if entry.get("status") in {"error", "stuck_blocked"}:
            continue
        for key in ("result", "output", "summary"):
            if entry.get(key):
                return _clean(entry[key])
    return _clean(row.get("reply"))


def _media_line(media: dict) -> tuple[str, str] | None:
    selected = media.get("selected") if isinstance(media.get("selected"), dict) else {}
    items = media.get("items") if isinstance(media.get("items"), list) else []
    if not selected and not items:
        return None
    selected = selected or (items[0] if isinstance(items[0], dict) else {})
    is_video = media.get("play_mode") == "video" or selected.get("kind") == "video"
    domain = "media_video" if is_video else "media_audio"
    title = _clean(selected.get("title") or media.get("query") or "未命名", 44)
    mode = _clean(media.get("play_mode") or ("video" if is_video else "audio"), 12)
    bvid = _clean(selected.get("bvid"), 20) if is_video else ""
    suffix = f" · {bvid}" if bvid else ""
    if is_video and len(items) > 1:
        cands = "｜".join(
            f"{i}.{_clean(it.get('title'), 14)}({_clean(it.get('bvid'), 14)})"
            for i, it in enumerate(items[:6], 1) if isinstance(it, dict)
        )
        return domain, f"视频：已选《{title}》{suffix} · 候选[{cands}]。"
    return domain, f"{'视频' if is_video else '音乐'}：已选《{title}》{suffix} · 模式 {mode} · 候选 {len(items)} 个。"


def build_working_state(
    moss, turn, *, recent_turns: list[dict], configured_location=None,
    browser_location=None, is_host_owner: bool = True, ignore_memory: bool = False,
) -> WorkingState:
    """Summarize at most four previous turns from the current chat.

    ``moss._recent_turns`` yields newest first. A supplied row with another chat or
    owner is ignored even if a caller accidentally mixes histories.
    """
    chat_id = turn.get("chat_id") if isinstance(turn, dict) else None
    owner = turn.get("owner_code") if isinstance(turn, dict) else None
    rows = []
    for row in (recent_turns or ())[:4]:
        if not isinstance(row, dict):
            continue
        if chat_id and row.get("chat_id") not in (None, chat_id):
            continue
        if not is_host_owner and row.get("owner_code") == "MOSS":
            continue
        if owner and row.get("owner_code") not in (None, owner):
            continue
        rows.append(row)
    if not rows:
        return WorkingState("", frozenset(), frozenset())

    domains: set[str] = set()
    lines: list[str] = []
    for row in rows:
        media = row.get("media")
        if isinstance(media, dict) and not ({"media_video", "media_audio"} & domains):
            media_state = _media_line(media)
            if media_state:
                domain, line = media_state
                domains.add(domain)
                lines.append(line)
                break

    for row in rows:
        weather = row.get("weather") or row.get("_weather_retry")
        if not isinstance(weather, dict):
            continue
        kind = weather.get("location_kind") or weather.get("kind")
        if kind == "configured" and (ignore_memory or not is_host_owner):
            continue
        city = weather.get("city") or weather.get("name")
        configured_name = (configured_location or {}).get("name")
        if (ignore_memory or not is_host_owner) and configured_name and city == configured_name:
            continue
        if not city and kind == "configured" and is_host_owner and not ignore_memory:
            city = configured_name
        if not city and kind == "browser":
            city = (browser_location or {}).get("name")
        period = weather.get("period") or "current"
        domains.add("weather")
        lines.append(f"天气：最近查询 {_clean(city or '未指定地点', 30)} · 时段 {_clean(period, 16)}。")
        break

    for row in rows[:3]:
        touched = _tool_names(row)
        for domain, tool_names in _TOUCHED_TOOLS.items():
            if domain in domains or not (touched & tool_names):
                continue
            if domain in _HOST_ONLY_DOMAINS and not is_host_owner:
                continue
            if ignore_memory and domain in {"notes", "sag"}:
                continue
            domains.add(domain)
            hidden = {"notes", "sag"} if ignore_memory else set()
            if not is_host_owner:
                hidden.update(_HOST_ONLY_DOMAINS)
            unsafe_mixed_row = any(touched & _TOUCHED_TOOLS[d] for d in hidden)
            snippet = "" if unsafe_mixed_row else _result_snippet(row, touched & tool_names)
            lines.append(f"{_LABELS[domain]}：最近结果「{snippet}」。" if snippet else f"{_LABELS[domain]}：最近操作可继续处理。")

    if not domains:
        return WorkingState("", frozenset(), frozenset())
    keepalive = set().union(*(_DOMAIN_TOOLS[domain] for domain in domains))
    if not is_host_owner:
        keepalive.difference_update(HOST_ONLY_TOOL_NAMES)
    if ignore_memory:
        keepalive.discard("manage_music_pref")
    block = "\n".join([
        "【当前会话活跃工作态】",
        *lines[:4],
        "对“刚才/那个/第2条”等短句承接以上结果，执行前用对应工具核实。",
    ])
    return WorkingState(block, frozenset(domains), frozenset(keepalive))


_CONTINUATION_RE = re.compile(r"换|再|改|取消|删|推迟|延后|提前|第[一二三四五六七八九十\d]|刚才|那个|展开|调|暗|亮|低|高|停|继续")


def resolve_working_keepalive(plain: str, working_state: WorkingState, *, is_farewell: bool = False) -> tuple[bool, frozenset[str]]:
    """Return whether the turn continues an active working domain and its keepalive tool names."""
    continuation = bool(working_state.active_domains and not is_farewell and (len(plain) <= 28 or _CONTINUATION_RE.search(plain)))
    return continuation, (working_state.keepalive_tool_names if continuation else frozenset())
