"""Domain-grouped Brain tool dispatchers and registry facade."""
from __future__ import annotations

from dataclasses import dataclass, field
import json
from typing import Any, Callable

from device_status import DEFAULT_DEVICE_CACHE  # noqa: F401
from holojarvis_runtime.brain import RUNTIME_TOOL_UNLOCK
from tool_result import ToolResult
from brain.tool_discovery import search_tool_specs
from brain.handler_core import (
    _device_cache,
    _h_calculate_date,
    _h_calculate_math,
    _h_draft_chat_reply,
    _h_fetch_web_page,
    _h_get_device_status,
    _h_get_news_headlines,
    _h_get_time,
    _h_get_volume,
    _h_get_weather,
    _h_list_capabilities,
    _h_list_local_directory,
    _h_read_local_file,
    _h_web_search,
)
from brain.handler_iot_media import (
    _h_control_physical_moss,
    _h_ha_control_device,
    _h_ha_list_devices,
    _h_ha_mcp_call,
    _h_inspect_desktop_ui,
    _h_list_media_catalog,
    _h_manage_music_pref,
    _h_mcp_call_tool,
    _h_perform_ui_action,
    _h_play_bilibili_video,
    _h_play_song,
    _h_set_music_sleep_timer,
)
from brain.handler_memory_cognitive import (
    _PRIVATE_SKILL_TOOLS,
    _SAFE_SKILL_UNLOCK_ALLOWLIST,
    _h_consolidate_world_model,
    _h_forget_user_memory,
    _h_get_situational_briefing,
    _h_ingest_knowledge,
    _h_recall_turn_context,
    _h_record_self_lesson,
    _h_render_fui_widget,
    _h_review_self_lessons,
    _h_run_custom_skill,
    _h_save_custom_skill,
    _h_save_user_memory,
    _h_search_knowledge,
    _h_search_user_memory,
    _h_submit_background_job,
)
from brain.handler_productivity import (
    _find_future_calendar_event,
    _h_cancel_calendar_event,
    _h_cancel_timer,
    _h_create_calendar_event,
    _h_create_recurring_task,
    _h_create_timer,
    _h_delete_recurring_task,
    _h_list_recurring_tasks,
    _h_list_timers,
    _h_manage_note,
    _h_query_calendar,
    _h_reschedule_calendar_event,
    _h_reschedule_timer,
    _h_save_note,
    _h_search_notes,
    _resolve_timer_id,
)


@dataclass
class BrainTurnContext:
    """Per-turn execution context passed to every Brain tool handler."""

    moss: Any
    turn: dict
    token: Any
    client: Any
    text: str
    colloquial_text: str
    weather_text: str
    earlier: dict
    turn_owner: str
    is_host_owner: bool
    ignore_memory: bool
    allow_personal: bool
    named: Any
    jev: Any
    previous_weather: dict | None
    weather_versions: dict | None
    nearby_location: dict | None
    location: dict | None
    day_follow: Any
    short_follow: Any
    follow_forecast: bool
    song_requested: bool
    offered_song: bool
    used: list[str]
    current_row: Callable[[], dict]
    retain_weather_memory: Callable[..., None]
    lookup_weather: Callable[..., Any]
    allow_own_personal: bool = True
    web_search_calls: int = 0
    allowed_tools: set[str] | frozenset[str] | None = None
    unlocked_tools: set[str] = field(default_factory=set)
    available_tools: set[str] = field(default_factory=set)
    no_weather_lookup: bool = False
    _extra: dict = field(default_factory=dict)


async def _h_discover_tools(ctx: BrainTurnContext, args: dict) -> ToolResult:
    """Reveal and attach permitted tool schemas without changing the existing prefix."""
    try:
        limit = max(1, min(8, int(args.get("limit", 5))))
    except (TypeError, ValueError):
        limit = 5
    specs = search_tool_specs(
        str(args.get("query") or ""), limit=limit,
        is_host_owner=ctx.is_host_owner, ignore_memory=ctx.ignore_memory,
        allowed_tools=ctx.allowed_tools, exclude_names=ctx.available_tools,
        no_weather_lookup=ctx.no_weather_lookup,
    )
    unlock_fn = RUNTIME_TOOL_UNLOCK.get(None)
    unlocked = unlock_fn([spec.schema for spec in specs]) if unlock_fn and specs else []
    ctx.unlocked_tools.update(unlocked)
    ctx.available_tools.update(unlocked)
    by_name = {spec.name: spec for spec in specs}
    items = []
    for name in unlocked:
        spec = by_name.get(name)
        if spec is None:
            continue
        schema = spec.schema["input_schema"]
        items.append({
            "name": name,
            "description": spec.schema["description"][:105],
            "parameters": list(schema["properties"])[:6],
            "required": schema["required"],
        })
    text = json.dumps({"unlocked_tools": items, "next": "可在本轮下一步立即调用以上工具。"}, ensure_ascii=False)
    if not unlocked:
        return ToolResult.noop(text)
    return ToolResult.success(text, target=", ".join(unlocked))


TOOL_HANDLERS: dict[str, Callable[[BrainTurnContext, dict], Any]] = {
    "discover_tools": _h_discover_tools,
    "get_time": _h_get_time,
    "get_volume": _h_get_volume,
    "list_timers": _h_list_timers,
    "create_timer": _h_create_timer,
    "reschedule_timer": _h_reschedule_timer,
    "cancel_timer": _h_cancel_timer,
    "web_search": _h_web_search,
    "fetch_web_page": _h_fetch_web_page,
    "get_news_headlines": _h_get_news_headlines,
    "calculate_math": _h_calculate_math,
    "calculate_date": _h_calculate_date,
    "read_local_file": _h_read_local_file,
    "list_local_directory": _h_list_local_directory,
    "save_note": _h_save_note,
    "search_notes": _h_search_notes,
    "manage_note": _h_manage_note,
    "save_user_memory": _h_save_user_memory,
    "forget_user_memory": _h_forget_user_memory,
    "search_user_memory": _h_search_user_memory,
    "recall_turn_context": _h_recall_turn_context,
    "record_self_lesson": _h_record_self_lesson,
    "review_self_lessons": _h_review_self_lessons,
    "search_knowledge": _h_search_knowledge,
    "ingest_knowledge": _h_ingest_knowledge,
    "get_situational_briefing": _h_get_situational_briefing,
    "consolidate_world_model": _h_consolidate_world_model,
    "submit_background_job": _h_submit_background_job,
    "render_fui_widget": _h_render_fui_widget,
    "save_custom_skill": _h_save_custom_skill,
    "run_custom_skill": _h_run_custom_skill,
    "create_recurring_task": _h_create_recurring_task,
    "list_recurring_tasks": _h_list_recurring_tasks,
    "delete_recurring_task": _h_delete_recurring_task,
    "ha_list_devices": _h_ha_list_devices,
    "ha_control_device": _h_ha_control_device,
    "ha_mcp_call": _h_ha_mcp_call,
    "mcp_call_tool": _h_mcp_call_tool,
    "control_physical_moss": _h_control_physical_moss,
    "inspect_desktop_ui": _h_inspect_desktop_ui,
    "perform_ui_action": _h_perform_ui_action,
    "manage_music_pref": _h_manage_music_pref,
    "set_music_sleep_timer": _h_set_music_sleep_timer,
    "query_calendar": _h_query_calendar,
    "create_calendar_event": _h_create_calendar_event,
    "reschedule_calendar_event": _h_reschedule_calendar_event,
    "cancel_calendar_event": _h_cancel_calendar_event,
    "list_media_catalog": _h_list_media_catalog,
    "list_capabilities": _h_list_capabilities,
    "get_weather": _h_get_weather,
    "get_device_status": _h_get_device_status,
    "draft_chat_reply": _h_draft_chat_reply,
    "play_song": _h_play_song,
    "play_bilibili_video": _h_play_bilibili_video,
}

__all__ = [
    "BrainTurnContext",
    "DEFAULT_DEVICE_CACHE",
    "TOOL_HANDLERS",
    "_PRIVATE_SKILL_TOOLS",
    "_SAFE_SKILL_UNLOCK_ALLOWLIST",
    "_device_cache",
    "_find_future_calendar_event",
    "_h_calculate_date",
    "_h_calculate_math",
    "_h_cancel_calendar_event",
    "_h_cancel_timer",
    "_h_consolidate_world_model",
    "_h_control_physical_moss",
    "_h_create_calendar_event",
    "_h_create_recurring_task",
    "_h_create_timer",
    "_h_delete_recurring_task",
    "_h_draft_chat_reply",
    "_h_discover_tools",
    "_h_fetch_web_page",
    "_h_forget_user_memory",
    "_h_get_device_status",
    "_h_get_news_headlines",
    "_h_get_situational_briefing",
    "_h_get_time",
    "_h_get_volume",
    "_h_get_weather",
    "_h_ha_control_device",
    "_h_ha_list_devices",
    "_h_ha_mcp_call",
    "_h_ingest_knowledge",
    "_h_inspect_desktop_ui",
    "_h_list_capabilities",
    "_h_list_local_directory",
    "_h_list_media_catalog",
    "_h_list_recurring_tasks",
    "_h_list_timers",
    "_h_manage_music_pref",
    "_h_manage_note",
    "_h_mcp_call_tool",
    "_h_perform_ui_action",
    "_h_play_bilibili_video",
    "_h_play_song",
    "_h_query_calendar",
    "_h_read_local_file",
    "_h_recall_turn_context",
    "_h_record_self_lesson",
    "_h_render_fui_widget",
    "_h_reschedule_calendar_event",
    "_h_reschedule_timer",
    "_h_review_self_lessons",
    "_h_run_custom_skill",
    "_h_save_custom_skill",
    "_h_save_note",
    "_h_save_user_memory",
    "_h_search_knowledge",
    "_h_search_notes",
    "_h_search_user_memory",
    "_h_set_music_sleep_timer",
    "_h_submit_background_job",
    "_h_web_search",
    "_resolve_timer_id",
]
