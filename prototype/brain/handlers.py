"""Domain-grouped Brain tool dispatchers — re-export facade & 53-tool registry."""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Callable

from device_status import DEFAULT_DEVICE_CACHE  # noqa: F401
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
    _extra: dict = field(default_factory=dict)


TOOL_HANDLERS: dict[str, Callable[[BrainTurnContext, dict], Any]] = {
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
