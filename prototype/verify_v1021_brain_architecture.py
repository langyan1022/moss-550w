"""Offline v10.21 regression checks for discovery, continuity, and tool receipts."""
from __future__ import annotations

import asyncio
import json
from pathlib import Path
import sys
from time import perf_counter
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from brain.action_verifier import detect_unverified_action_claim, evaluate_tool_receipt  # noqa: E402
from brain.handlers import _h_discover_tools  # noqa: E402
from brain.registry import (  # noqa: E402
    ALL_TOOL_SPECS, DISCOVER_TOOLS, HOST_ONLY_TOOL_NAMES, TOOL_BY_NAME,
)
from brain.router import select_tools_for_turn  # noqa: E402
from brain.tool_discovery import search_tool_specs  # noqa: E402
from tool_result import ToolResult  # noqa: E402
from brain.working_state import build_working_state  # noqa: E402
from holojarvis_runtime.brain import Brain, RUNTIME_TOOL_UNLOCK  # noqa: E402


def _check(condition: bool, label: str, detail: object = "") -> None:
    if not condition:
        raise AssertionError(f"{label}: {detail}")


def _names(schemas: list[dict]) -> set[str]:
    return {schema["name"] for schema in schemas}


def _choice(*, content: str | None = None, call: tuple[str, str, dict] | None = None):
    tool_calls = None
    if call:
        call_id, name, args = call
        tool_calls = [SimpleNamespace(
            index=0, id=call_id,
            function=SimpleNamespace(name=name, arguments=json.dumps(args, ensure_ascii=False)),
        )]
    return SimpleNamespace(
        delta=SimpleNamespace(content=content, tool_calls=tool_calls),
        finish_reason="tool_calls" if call else "stop",
    )


def _discovery_ctx(**changes):
    fields = dict(
        is_host_owner=True, ignore_memory=False, allowed_tools=None,
        available_tools={"discover_tools"}, unlocked_tools=set(), no_weather_lookup=False,
    )
    fields.update(changes)
    return SimpleNamespace(**fields)


def test_discovery_search_and_policy() -> None:
    examples = (
        ("看看屋里湿度合不合适", "ha_list_devices"),
        ("给我做个参数对比小面板", "render_fui_widget"),
        ("电脑现在声音多大", "get_volume"),
        ("让实体镜头看我", "control_physical_moss"),
        ("找个电影看片", "play_bilibili_video"),
        ("把这套工作流做成技能", "save_custom_skill"),
        ("每天例行查一下", "create_recurring_task"),
    )
    for query, expected in examples:
        found = search_tool_specs(query, limit=5)
        _check(found and found[0].name == expected, "discovery ranking", (query, [s.name for s in found]))
        _check("discover_tools" not in {s.name for s in found}, "self discovery", query)
    humid = {s.name for s in search_tool_specs("湿度 开关灯", limit=2)}
    _check({"ha_list_devices", "ha_control_device"} <= humid, "IoT discovery", humid)

    guest = search_tool_specs("打开客厅灯、查日程和便签", is_host_owner=False, limit=8)
    _check(not ({s.name for s in guest} & HOST_ONLY_TOOL_NAMES), "guest discovery RBAC", guest)
    private = search_tool_specs("便签 记忆 知识库 梦境", ignore_memory=True, limit=8)
    _check(not {s.domain for s in private} & {"memory", "notes", "sag", "dream"},
           "memory disabled discovery", private)
    dry = search_tool_specs("明天天气", no_weather_lookup=True, limit=8)
    _check("get_weather" not in {s.name for s in dry}, "NO_LOOKUP discovery", dry)
    allowed = search_tool_specs("电脑声音多大", allowed_tools={"get_volume"}, limit=8)
    _check([s.name for s in allowed] == ["get_volume"], "allowlist discovery", allowed)
    excluded = search_tool_specs("电脑声音多大", exclude_names={"get_volume"}, limit=8)
    _check("get_volume" not in {s.name for s in excluded}, "already unlocked exclusion", excluded)

    _check(TOOL_BY_NAME["discover_tools"].is_readonly
           and TOOL_BY_NAME["discover_tools"].parallel_safe
           and TOOL_BY_NAME["discover_tools"].cloud_core,
           "discovery ToolSpec flags")
    _check(DISCOVER_TOOLS["input_schema"]["required"] == ["query"], "discovery schema")
    _check(len(ALL_TOOL_SPECS) >= 54, "monotonic tool count", len(ALL_TOOL_SPECS))

    search_tool_specs("湿度")  # Warm the local vectors before timing query work.
    started = perf_counter()
    for _ in range(256):
        search_tool_specs("湿度 开关灯", limit=2)
    mean_ms = (perf_counter() - started) * 1000 / 256
    _check(mean_ms < 2.0, "warm discovery latency under 2 ms", round(mean_ms, 3))
    print(f"  [OK] discovery_search_policy ({len(examples)} aliases, {mean_ms:.3f} ms/query)")


async def test_discovery_handler_and_brain_loop() -> None:
    for query, expected in (
        ("看看屋里湿度合不合适", "ha_list_devices"),
        ("给我做个参数对比小面板", "render_fui_widget"),
        ("电脑现在声音多大", "get_volume"),
        ("让实体镜头看我", "control_physical_moss"),
    ):
        async def unused_dispatch(_name, _args):
            return "unused"

        brain = Brain("sys", [], [DISCOVER_TOOLS], None, unused_dispatch)
        prefix = list(brain._tools)
        ctx = _discovery_ctx()
        token = RUNTIME_TOOL_UNLOCK.set(brain.unlock_tools)
        try:
            result = json.loads(await _h_discover_tools(ctx, {"query": query, "limit": 5}))
        finally:
            RUNTIME_TOOL_UNLOCK.reset(token)
        names = {item["name"] for item in result["unlocked_tools"]}
        _check(expected in names and expected in ctx.unlocked_tools, "handler unlock", (query, names))
        _check(expected in ctx.available_tools and expected in brain._tool_names,
               "handler available view", (query, names))
        _check(brain._tools[:len(prefix)] == prefix, "append-only tool prefix", query)
        _check(all(item["description"] and isinstance(item["parameters"], list)
                   for item in result["unlocked_tools"]), "discovery result shape", result)

    for query, changes, forbidden in (
        ("打开客厅灯", {"is_host_owner": False}, HOST_ONLY_TOOL_NAMES),
        ("便签 记忆 知识库", {"ignore_memory": True},
         {s.name for s in ALL_TOOL_SPECS if s.domain in {"memory", "notes", "sag", "dream"}}),
        ("明天天气", {"no_weather_lookup": True}, {"get_weather"}),
    ):
        brain = Brain("sys", [], [DISCOVER_TOOLS], None, unused_dispatch)
        ctx = _discovery_ctx(**changes)
        token = RUNTIME_TOOL_UNLOCK.set(brain.unlock_tools)
        try:
            await _h_discover_tools(ctx, {"query": query, "limit": 8})
        finally:
            RUNTIME_TOOL_UNLOCK.reset(token)
        _check(not (ctx.unlocked_tools & forbidden), "handler privacy policy", (query, ctx.unlocked_tools))

    ctx = _discovery_ctx()
    steps: list[set[str]] = []
    dispatch_names: list[str] = []

    async def stream_once(_messages, tools, _required):
        steps.append(_names([tool["function"] for tool in tools]))
        n = len(steps)
        if n == 1:
            _check(steps[-1] == {"discover_tools"}, "initial minimal tools", steps[-1])
            yield _choice(call=("discover", "discover_tools", {"query": "湿度 开关灯", "limit": 2}))
        elif n == 2:
            _check({"discover_tools", "ha_list_devices", "ha_control_device"} <= steps[-1],
                   "same-turn schema append", steps[-1])
            yield _choice(call=("sensor", "ha_list_devices", {"domain": "sensor"}))
        else:
            yield _choice(content="屋里湿度 48%，处于舒适范围。")

    async def dispatch(name, args):
        dispatch_names.append(name)
        if name == "discover_tools":
            return await _h_discover_tools(ctx, args)
        _check(name == "ha_list_devices" and args.get("domain") == "sensor",
               "unlocked tool call", (name, args))
        return ToolResult.success("客厅湿度传感器：48%")

    brain = Brain("sys", [], [DISCOVER_TOOLS], stream_once, dispatch)
    initial_prefix = list(brain._tools)
    answer = await brain.ask_stream("看看屋里湿度")
    _check(dispatch_names == ["discover_tools", "ha_list_devices"], "single-turn discover and act", dispatch_names)
    _check(len(steps) == 3 and "48%" in answer, "single-turn answer", (steps, answer))
    _check(brain._tools[:len(initial_prefix)] == initial_prefix, "KV prefix preserved", brain._tools)
    print("  [OK] discovery_handler_and_single_turn_loop")


def test_router_and_working_state() -> None:
    for query, expected in (
        ("看看屋里湿度合不合适", "ha_list_devices"),
        ("给我做个参数对比小面板", "render_fui_widget"),
        ("电脑现在声音多大", "get_volume"),
        ("让实体镜头看我", "control_physical_moss"),
    ):
        offered = _names(select_tools_for_turn("local", query, plain_prose=True))
        _check(expected in offered or "discover_tools" in offered,
               "local colloquial discovery fallback", (query, offered))

    cases = (
        ("media_video", "换第2个", {"media": {
            "selected": {"kind": "video", "title": "流浪地球", "bvid": "BV1234567890"},
            "items": [{"title": "流浪地球"}, {"title": "第二条"}], "play_mode": "video",
        }}, {"play_bilibili_video"}, "流浪地球"),
        ("timers", "推迟半小时", {"holo_tools": ["create_timer"],
            "tool_trace": [{"name": "create_timer", "status": "ok", "result": "3号喝水提醒已设置"}]},
         {"list_timers", "reschedule_timer", "cancel_timer", "create_timer"}, "喝水提醒"),
        ("calendar", "改到后天", {"holo_tools": ["create_calendar_event"],
            "tool_trace": [{"name": "create_calendar_event", "status": "ok", "result": "周五项目会议"}]},
         {"query_calendar", "reschedule_calendar_event", "cancel_calendar_event", "create_calendar_event"}, "项目会议"),
        ("notes", "删掉刚才那条", {"holo_tools": ["save_note"],
            "tool_trace": [{"name": "save_note", "status": "ok", "result": "采购清单便签"}]},
         {"search_notes", "manage_note", "save_note"}, "采购清单"),
        ("iot", "再调暗一点", {"holo_tools": ["ha_list_devices"],
            "tool_trace": [{"name": "ha_list_devices", "status": "ok", "result": "客厅灯亮度50%"}]},
         {"ha_list_devices", "ha_control_device"}, "客厅灯"),
        ("news_web", "展开第2条", {"holo_tools": ["get_news_headlines"],
            "tool_trace": [{"name": "get_news_headlines", "status": "ok", "result": "第2条：卫星新闻"}]},
         {"fetch_web_page", "web_search", "get_news_headlines"}, "卫星新闻"),
    )
    turn = {"chat_id": "v1021", "owner_code": "MOSS"}
    for domain, followup, prior, management, snippet in cases:
        prior.update(chat_id="v1021", owner_code="MOSS")
        state = build_working_state(None, turn, recent_turns=[prior])
        _check(domain in state.active_domains and snippet in state.block_text,
               "working state continuity", (domain, state))
        _check(3 <= len(state.block_text.splitlines()) <= 6, "bounded state lines", state.block_text)
        _check(management <= state.keepalive_tool_names, "state management tools", (domain, state))
        offered = _names(select_tools_for_turn(
            "local", followup, plain_prose=True,
            keepalive_tool_names=state.keepalive_tool_names,
        ))
        _check(management <= offered, "local follow-up management", (domain, offered))
    print(f"  [OK] local_router_and_working_state ({len(cases)} domains)")


def test_remaining_working_domains() -> None:
    turn = {"chat_id": "v1021", "owner_code": "MOSS"}
    cases = (
        ("media_audio", "再放一首", {"media": {
            "selected": {"kind": "audio", "title": "夜曲"},
            "items": [{"title": "夜曲"}, {"title": "晴天"}], "play_mode": "audio",
        }}, {"play_song", "manage_music_pref", "set_music_sleep_timer"}, "夜曲"),
        ("weather", "再看后天", {"weather": {"city": "杭州", "period": "tomorrow"}},
         {"get_weather"}, "杭州 · 时段 tomorrow"),
        ("sag", "展开刚才那条", {"holo_tools": ["search_knowledge"], "reply": "项目架构约束已找到"},
         {"search_knowledge", "recall_turn_context", "search_user_memory"}, "架构约束"),
        ("files", "再读那个", {"holo_tools": ["read_local_file"], "reply": "报告正文已读取"},
         {"list_local_directory", "read_local_file"}, "报告正文"),
    )
    for domain, followup, prior, management, snippet in cases:
        prior.update(chat_id="v1021", owner_code="MOSS")
        state = build_working_state(None, turn, recent_turns=[prior])
        offered = _names(select_tools_for_turn(
            "local", followup, plain_prose=True,
            keepalive_tool_names=state.keepalive_tool_names,
        ))
        _check(domain in state.active_domains and snippet in state.block_text,
               "remaining state context", (domain, state))
        _check(management <= state.keepalive_tool_names and management <= offered,
               "remaining state keepalive", (domain, management, offered))
    print(f"  [OK] remaining_working_domains ({len(cases)} domains)")


def test_working_state_privacy() -> None:
    private_rows = [
        {"chat_id": "v1021", "owner_code": "MOSS", "holo_tools": ["save_note"],
         "reply": "私人住址是松林路9号"},
        {"chat_id": "v1021", "owner_code": "MOSS", "holo_tools": ["search_knowledge"],
         "reply": "私人的知识记录"},
        {"chat_id": "v1021", "owner_code": "MOSS", "weather": {
            "city": "私人住址", "period": "today", "location_kind": "configured",
        }},
        {"chat_id": "v1021", "owner_code": "MOSS", "media": {
            "selected": {"kind": "video", "title": "公开影片", "bvid": "BV1111111111"},
            "items": [{"title": "公开影片"}], "play_mode": "video",
        }},
    ]
    state = build_working_state(
        None, {"chat_id": "v1021", "owner_code": "MOSS"}, recent_turns=private_rows,
        configured_location={"name": "私人住址"}, ignore_memory=True,
    )
    _check(state.active_domains == {"media_video"}, "ignore_memory domains", state)
    _check(not ({"search_notes", "manage_note", "save_note", "search_knowledge",
                 "search_user_memory", "recall_turn_context"} & state.keepalive_tool_names),
           "ignore_memory keepalive", state)
    _check("私人" not in state.block_text and "公开影片" in state.block_text,
           "ignore_memory text", state.block_text)

    guest = build_working_state(
        None, {"chat_id": "v1021", "owner_code": "GUEST"}, recent_turns=[
            {"chat_id": "v1021", "owner_code": "MOSS", "holo_tools": ["create_timer"],
             "reply": "主人的秘密提醒"},
            {"chat_id": "v1021", "owner_code": "GUEST",
             "holo_tools": ["create_timer", "query_calendar", "save_note", "ha_control_device",
                            "read_local_file", "get_news_headlines"],
             "reply": "秘密文件在桌面"},
            {"chat_id": "another-chat", "owner_code": "GUEST", "holo_tools": ["play_song"],
             "reply": "别的会话秘密"},
        ], is_host_owner=False,
    )
    _check(guest.active_domains == {"news_web"}, "guest host domain isolation", guest)
    _check(not ({"create_timer", "query_calendar", "save_note", "ha_control_device",
                 "read_local_file"} & guest.keepalive_tool_names), "guest host tool isolation", guest)
    _check("秘密" not in guest.block_text, "guest host text isolation", guest.block_text)
    _check(build_working_state(None, {"chat_id": "empty"}, recent_turns=[]).block_text == "",
           "inactive state empty")
    print("  [OK] working_state_privacy")


def test_working_state_scope_and_cleanup() -> None:
    turn = {"chat_id": "cleanup", "owner_code": "MOSS", "created_at": "2026-11-03T08:30:00+00:00"}
    ordinary = {**turn, "status": "replied", "holo_tools": ["get_news_headlines"], "reply": "West pier traffic notice"}
    legacy = {key: value for key, value in ordinary.items() if key != "owner_code"}
    unknown_chat = {key: value for key, value in ordinary.items() if key != "chat_id"}
    owner_store = SimpleNamespace(chat_owner=lambda _chat: "MOSS")

    _check(not build_working_state(None, turn, recent_turns=[legacy, unknown_chat]).block_text,
           "unattributed history is excluded")
    _check(build_working_state(owner_store, turn, recent_turns=[legacy]).active_domains == {"news_web"},
           "legacy chat rows inherit their stored operator")
    _check(not build_working_state(owner_store, {**turn, "owner_code": "GUEST"},
                                  recent_turns=[legacy]).block_text, "current operator must own stored chat")

    interrupted = [{**ordinary, "status": status} for status in ("thinking", "cancelled", "error")]
    late = {**ordinary, "delegated_job": {"late": True}}
    _check(not build_working_state(None, turn, recent_turns=[*interrupted, late]).active_domains,
           "interrupted and archived-late rows do not offer continuation")
    failed = {**ordinary, "tool_trace": [{"name": "get_news_headlines", "status": "error"}]}
    _check(not build_working_state(None, turn, recent_turns=[failed]).active_domains,
           "failed structured tool trace does not create state")
    _check("get_news_headlines" not in _names(select_tools_for_turn("local", "细讲刚才第二条", earlier=failed)),
           "router does not reconstruct working-state tools outside the scoped projection")

    memory = {**ordinary, "_memory_versions": {"record": "old"}, "_used_personal_context": True}
    available_versions = {"record": "old"}
    owner_store._memory_provenance = lambda row, field, **_kwargs: (
        row[field] if row[field] == available_versions else None
    )
    _check("West pier" in build_working_state(owner_store, turn, recent_turns=[memory]).block_text,
           "current memory-backed evidence is available to its operator")
    _check(not build_working_state(owner_store, turn, recent_turns=[memory], ignore_memory=True).block_text,
           "an opt-out also excludes private evidence on otherwise public tools")
    available_versions.clear()
    _check(not build_working_state(owner_store, turn, recent_turns=[memory]).block_text,
           "deleted memory does not reappear through working state")

    media = {**ordinary, "media": {"selected": {"title": "Observatory feed", "kind": "video"}}}
    declined = {**ordinary, "media_declined": True}
    state = build_working_state(None, turn, recent_turns=[declined, media])
    _check("play_bilibili_video" not in state.keepalive_tool_names and "Observatory feed" not in state.block_text,
           "declined media clears prior media state", state)
    retry = {**ordinary, "_weather_retry": {"city": "Austin", "expires_at": "2026-11-03T08:25:00+00:00"}}
    _check("weather" not in build_working_state(None, turn, recent_turns=[retry]).active_domains,
           "expired weather retry is cleared")
    retry["_weather_retry"]["expires_at"] = "2026-11-03T08:35:00+00:00"
    _check("weather" in build_working_state(None, turn, recent_turns=[retry]).active_domains,
           "unexpired weather retry is retained")
    print("  [OK] working_state_scope_and_cleanup")


async def test_stuck_detector() -> None:
    calls = 0
    traces: list[dict] = []
    streams = 0
    tool = {"name": "ha_control_device", "description": "control a device",
            "input_schema": {"type": "object", "properties": {"entity_id": {"type": "string"}}}}

    async def stream_once(_messages, _tools, _required):
        nonlocal streams
        streams += 1
        if streams <= 3:
            yield _choice(call=(f"fail-{streams}", "ha_control_device", {"entity_id": "light.missing"}))
        else:
            yield _choice(content="设备未找到，尚未打开灯。")

    async def dispatch(_name, _args):
        nonlocal calls
        calls += 1
        return {"ok": False, "error": "设备未找到"}

    brain = Brain("sys", [], [tool], stream_once, dispatch, on_tool_trace=traces.append)
    reply = await brain.ask_stream("打开客厅灯")
    breaker = [trace for trace in traces if trace.get("error") == "stuck_loop_guard"]
    _check(calls == 2 and streams == 4, "third failing call intercepted", (calls, streams))
    _check(len(breaker) == 1 and breaker[0]["status"] in {"error", "stuck_blocked"},
           "stuck trace", traces)
    _check(any("防死循环熔断" in str(msg.get("content")) for msg in brain._messages
               if msg.get("role") == "tool"), "breaker result", brain._messages)
    _check("尚未打开" in reply, "honest stuck answer", reply)
    print("  [OK] stuck_detector (2 dispatches, 3 identical calls)")


def test_action_receipts() -> None:
    tool, target = "ha_control_device", "light.living_room"
    _, failed = evaluate_tool_receipt(tool, {}, ToolResult.failed("设备未找到", target))
    _, passed = evaluate_tool_receipt(tool, {}, ToolResult.success("已执行指令", target))
    claim = dict(user_text="打开客厅灯", reply_text="已帮你打开客厅灯。",
                 available_tools={"ha_control_device"}, executed_tools={"ha_control_device"})
    violation = detect_unverified_action_claim(**claim, receipts=[failed])
    _check(violation is not None and violation.tool_name == "ha_control_device",
           "failed receipt cannot verify action", violation)
    _check(detect_unverified_action_claim(
        **claim, receipts=[passed]
    ) is None, "successful receipt verifies action")
    _check(detect_unverified_action_claim(**claim) is None, "legacy executed_tools compatibility")

    media_claim = dict(user_text="放个电影", reply_text="给你放上了《流浪地球》。",
                       available_tools={"play_bilibili_video"}, executed_tools={"play_bilibili_video"},
                       media={"selected": {"title": "流浪地球"}, "items": [{"title": "流浪地球"}]})
    _, missing_media = evaluate_tool_receipt("play_bilibili_video", {}, ToolResult.soft_error("没有播放项"))
    media_violation = detect_unverified_action_claim(**media_claim, receipts=[missing_media])
    _check(media_violation is not None and media_violation.tool_name == "play_bilibili_video",
           "failed media receipt cannot verify playback", media_violation)
    print("  [OK] action_receipts_and_legacy_compatibility")


async def main() -> None:
    test_discovery_search_and_policy()
    await test_discovery_handler_and_brain_loop()
    test_router_and_working_state()
    test_remaining_working_domains()
    test_working_state_privacy()
    test_working_state_scope_and_cleanup()
    await test_stuck_detector()
    test_action_receipts()
    print("V1021_BRAIN_ARCHITECTURE_OK")


if __name__ == "__main__":
    asyncio.run(main())
