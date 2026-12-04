"""Offline v10.24 Brain turns with scripted model output and local state."""

from __future__ import annotations

from copy import deepcopy
from dataclasses import dataclass
from pathlib import Path
import json
import tempfile
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import httpx
from openai import APIStatusError

from assistant_brain import answer
from brain.handlers import TOOL_HANDLERS, _h_discover_tools
from brain.tool_discovery import _Ranking, search_tool_specs
from tool_result import ToolResult
from brain.registry import ALL_TOOL_SPECS, CLOUD_CORE_TOOLS, HOST_ONLY_TOOL_NAMES, TOOL_BY_NAME
from brain.trace_builder import assemble_system_prompt
from core import Moss
from holojarvis_runtime.brain import Brain, RUNTIME_TOOL_UNLOCK


@dataclass(frozen=True)
class Call:
    tool: str
    args: dict


def _choice(step: Call | str, index: int):
    calls = None
    if isinstance(step, Call):
        calls = [SimpleNamespace(
            index=0, id=f"call-{index}",
            function=SimpleNamespace(name=step.tool, arguments=json.dumps(step.args, ensure_ascii=False)),
        )]
    return SimpleNamespace(
        delta=SimpleNamespace(content=None if calls else step, tool_calls=calls),
        finish_reason="tool_calls" if calls else "stop",
    )


class ModelScript:
    """The fake provider receives real OpenAI-style messages and schema options."""

    def __init__(self, steps: list[Call | str]):
        self._steps = iter(steps)
        self.frames: list[tuple[list, list, str | None]] = []
        self.chat = SimpleNamespace(completions=SimpleNamespace(create=self._create))

    async def stream(self, messages, tools, required):
        self.frames.append((deepcopy(messages), deepcopy(tools), required))
        step = next(self._steps, None)
        assert step is not None, f"Unexpected model request {len(self.frames)}: {required}"
        yield _choice(step, len(self.frames))

    async def _create(self, *, messages, tools=(), tool_choice=None, **_):
        required = tool_choice["function"]["name"] if isinstance(tool_choice, dict) else None
        return _ModelStream(self.stream(messages, tools, required))


class _ModelStream:
    def __init__(self, choices):
        self.choices = choices

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_):
        await self.choices.aclose()

    async def __aiter__(self):
        async for choice in self.choices:
            yield SimpleNamespace(choices=[choice])


def _schema(name: str) -> dict:
    return TOOL_BY_NAME[name].schema


def _names(schemas) -> list[str]:
    return [item["function"]["name"] for item in schemas]


def _tool_results(messages) -> list[str]:
    return [message["content"] for message in messages if message["role"] == "tool"]


def _system(frame) -> str:
    return frame[0][0]["content"]


class _Rows(list):
    async def run(self, name, check, *args, **kwargs):
        try:
            await check(*args, **kwargs)
        except Exception as exc:
            self.append((f"G13:{name}", False, f"{type(exc).__name__}: {exc}"))
        else:
            self.append((f"G13:{name}", True, ""))


class _OfflineMoss(Moss):
    """Keep SQLite, routing, handlers, trace and receipt logic in the turn path."""

    model_name = "offline-v1024"

    def __init__(self, root: Path):
        super().__init__(root, "http://127.0.0.1:0/v1", self.model_name, prefer_cloud=False)
        self.model_id = "aliyun"
        self.prior = []
        self.script: ModelScript | None = None
        self.previews: list[str] = []
        self.turn_sequence = 0

    def model_client(self, provider_id=None):
        assert self.script is not None
        return self.script

    def failover_candidates(self, exclude_id=None):
        return []

    def _recent_turns(self, *_args, **_kwargs):
        return iter(self.prior)

    def _media_context(self, _chat_id=None):
        return next((item["media"] for item in self.prior if "media" in item), None)

    def _update(self, turn, pending=None, **changes):
        if "partial_reply" in changes:
            self.previews.append(changes["partial_reply"])
        return super()._update(turn, pending=pending, **changes)

    async def sync_reminders(self):
        # The real timer is stored and read back in SQLite. Skip the Windows task scheduler.
        return None

    async def turn(self, user, steps, *, prior=(), owner="MOSS", **kwargs):
        self.turn_sequence += 1
        self.script = ModelScript(steps)
        chat_id = self.active_chat_for(owner)
        self.prior = [{"chat_id": chat_id, "owner_code": owner, **item} for item in prior]
        self.previews.clear()
        row = {
            "id": f"g13-{self.turn_sequence}", "chat_id": chat_id, "owner_code": owner,
            "user": user, "status": "thinking", "created_at": "2026-11-24T08:00:00+00:00",
        }
        self._ephemeral_turns[row["id"]] = row
        try:
            reply = await answer(self, row, SimpleNamespace(cancelled=False), history=[], instructions="", **kwargs)
            return reply, self._get(row["id"]), self.script.frames
        finally:
            self._ephemeral_turns.pop(row["id"], None)


async def _unlock(query, tool, args, result, prefix):
    script = ModelScript([Call("discover_tools", {"query": query, "limit": 1}), Call(tool, args), result])
    ctx = SimpleNamespace(
        available_tools=set(prefix), unlocked_tools=set(), allowed_tools={*prefix, tool},
        is_host_owner=True, ignore_memory=False, no_weather_lookup=False,
    )
    dispatched = []

    async def dispatch(name, call_args):
        dispatched.append((name, call_args))
        if name == "discover_tools":
            return await _h_discover_tools(ctx, call_args)
        return ToolResult.success(result)

    traces = []
    before = RUNTIME_TOOL_UNLOCK.get()
    brain = Brain("sys", [], [_schema(name) for name in prefix], script.stream, dispatch, on_tool_trace=traces.append)
    assert await brain.ask_stream(query) == result
    assert len(script.frames) == 3, script.frames
    assert RUNTIME_TOOL_UNLOCK.get() is before
    old, new = script.frames[0][1], script.frames[1][1]
    assert _names(old) == list(prefix) and _names(new) == [*prefix, tool], _names(new)
    assert new[:len(old)] == old and script.frames[2][1] == new
    assert dispatched == [("discover_tools", {"query": query, "limit": 1}), (tool, args)]
    assert ctx.unlocked_tools == {tool}
    disclosure, actual = _tool_results(script.frames[-1][0])
    assert [entry["name"] for entry in json.loads(disclosure)["unlocked_tools"]] == [tool]
    assert actual == result and any(t["name"] == tool and t["status"] == "ok" for t in traces)


async def _discovery_policy(query, tool, **policy):
    script = ModelScript([
        Call("discover_tools", {"query": query, "limit": 8}), Call(tool, {}),
        "这个请求需要相应的访问权限。",
    ])
    ctx = SimpleNamespace(
        **({"is_host_owner": True, "ignore_memory": False, "no_weather_lookup": False} | policy),
        available_tools={"discover_tools"}, unlocked_tools=set(), allowed_tools={tool},
    )

    async def dispatch(name, args):
        assert name == "discover_tools", f"Disallowed tool dispatched: {name}"
        return await _h_discover_tools(ctx, args)

    brain = Brain("sys", [], [_schema("discover_tools")], script.stream, dispatch)
    assert await brain.ask_stream(query) == "这个请求需要相应的访问权限。"
    assert not ctx.unlocked_tools
    assert all(_names(frame[1]) == ["discover_tools"] for frame in script.frames)
    discovery, blocked = _tool_results(script.frames[-1][0])
    assert not json.loads(discovery)["unlocked_tools"] and "不在本轮可用列表中" in blocked, blocked


async def _engine_unlock(moss, user, query, tool, args, expected):
    with patch("brain.engine.select_tools_for_turn", return_value=[_schema("discover_tools")]):
        reply, row, frames = await moss.turn(
            user, [Call("discover_tools", {"query": query, "limit": 1}), Call(tool, args), f"核对结果：{expected}。"],
            allowed_tools={"discover_tools", tool},
        )
    assert len(frames) == 3 and reply == f"核对结果：{expected}。"
    original, expanded = frames[0][1], frames[1][1]
    assert _names(original) == ["discover_tools"] and _names(expanded) == ["discover_tools", tool]
    assert expanded[:len(original)] == original and frames[2][1] == expanded
    assert _system(frames[0]) == _system(frames[1])
    discovery, output = _tool_results(frames[-1][0])
    assert [entry["name"] for entry in json.loads(discovery)["unlocked_tools"]] == [tool]
    assert expected in output and row["holo_tools"] == ["discover_tools", tool], output


async def _discovery_ranks_permitted_tools():
    scores = {"read_local_file": 0.98, "get_weather": 0.88, "get_volume": 0.64, "get_time": 0.50}
    indices = {spec.name: index for index, spec in enumerate(ALL_TOOL_SPECS)}
    ranking = _Ranking(tuple((score, indices[name]) for name, score in scores.items()), True)
    with patch("brain.tool_discovery._rank", return_value=ranking):
        results = search_tool_specs(
            "check the available device readings", is_host_owner=False,
            allowed_tools={"read_local_file", "get_volume", "get_time"},
            relative_score=0.84, limit=2,
        )
    assert [spec.name for spec in results] == ["get_volume"]


async def _engine_rejects_undisclosed_tool(moss):
    handler = AsyncMock(return_value=ToolResult.success("Volume read."))

    async def provider(*, dispatch, **kwargs):
        assert [schema["name"] for schema in kwargs["tools"]] == ["discover_tools"]
        blocked = await dispatch("get_volume", {})
        assert isinstance(blocked, ToolResult) and blocked.status == "denied"
        assert blocked.target == "get_volume" and "discover_tools" in blocked
        return "准备查询。"

    with (
        patch("assistant_brain.run_holo", side_effect=provider),
        patch("brain.engine.select_tools_for_turn", return_value=[_schema("discover_tools")]),
        patch.dict(TOOL_HANDLERS, {"get_volume": handler}),
    ):
        reply, row, _ = await moss.turn(
            "当前音量读数是多少", [], allowed_tools={"discover_tools", "get_volume"},
        )
    handler.assert_not_awaited()
    assert reply == "准备查询。" and not row.get("holo_tools")


async def _engine_refreshes_failover_tools(moss):
    discovery = _schema("discover_tools")
    cloud = ModelScript([
        Call("calculate_math", {"expression": "3 * 7"}),
        Call("get_device_status", {}),
        Call("discover_tools", {"query": "get_volume", "limit": 1}),
        Call("get_volume", {}),
        "读数已经核对。",
    ])
    create = ModelScript._create
    status = AsyncMock(return_value=ToolResult.success("Device status read."))
    volume = AsyncMock(return_value=ToolResult.success("Volume read."))

    async def interrupt_local(script, **kwargs):
        if script is moss.script and script.frames:
            raise RuntimeError("The local provider stopped.")
        return await create(script, **kwargs)

    def provider_tools(provider_id, *_args, **_kwargs):
        return [discovery, _schema("get_volume" if provider_id == "local" else "calculate_math")]

    with (
        patch.object(moss, "model_id", "local"),
        patch.object(moss, "cascade_candidates", return_value=[("aliyun", "offline-cloud", cloud)]),
        patch.object(ModelScript, "_create", interrupt_local),
        patch("brain.engine.select_tools_for_turn", side_effect=provider_tools),
        patch.dict(TOOL_HANDLERS, {"get_device_status": status, "get_volume": volume}),
    ):
        reply, row, local_frames = await moss.turn(
            "核对机器读数并帮我算一笔账",
            [Call("discover_tools", {"query": "get_device_status", "limit": 1})],
            allowed_tools={"discover_tools", "get_volume", "get_device_status", "calculate_math"},
        )
    assert _names(local_frames[0][1]) == ["discover_tools", "get_volume"]
    assert _names(cloud.frames[0][1]) == ["discover_tools", "calculate_math", "get_device_status"]
    assert _names(cloud.frames[-1][1]) == ["discover_tools", "calculate_math", "get_device_status", "get_volume"]
    assert reply == "读数已经核对。" and "calculate_math" in row["holo_tools"]
    status.assert_awaited_once()
    volume.assert_awaited_once()


async def _engine_refreshes_cloud_stream(moss):
    backup = ModelScript([Call("calculate_math", {"expression": "3 * 7"}), "两个读数已经核对。"])
    volume = AsyncMock(return_value=ToolResult.success("Volume reading: 47."))
    create = ModelScript._create
    response = httpx.Response(402, request=httpx.Request("POST", "https://example.invalid/v1/chat/completions"))

    async def reject_next_primary_request(script, **kwargs):
        if script is moss.script and script.frames:
            raise APIStatusError("Primary unavailable.", response=response, body=None)
        return await create(script, **kwargs)

    def provider_tools(provider_id, *_args, **_kwargs):
        return [_schema("get_volume" if provider_id == "aliyun" else "calculate_math")]

    with (
        patch.object(moss, "failover_candidates", return_value=[("deepseek", "offline-backup", backup)]),
        patch.object(ModelScript, "_create", reject_next_primary_request),
        patch("brain.engine.select_tools_for_turn", side_effect=provider_tools),
        patch.dict(TOOL_HANDLERS, {"get_volume": volume}),
    ):
        reply, row, primary_frames = await moss.turn(
            "核对读数和合计", [Call("get_volume", {})], allowed_tools={"get_volume", "calculate_math"},
        )
    assert len(primary_frames) == 1 and _names(primary_frames[0][1]) == ["get_volume"]
    assert len(backup.frames) == 2
    first_backup = backup.frames[0]
    assert _names(first_backup[1]) == ["calculate_math"] and "calculate_math" in _system(first_backup)
    volume_call = next(message["tool_calls"][0] for message in first_backup[0] if message.get("tool_calls"))
    receipt = next(message for message in first_backup[0] if message["role"] == "tool")
    assert receipt["tool_call_id"] == volume_call["id"] and receipt["content"] == "Volume reading: 47."
    assert reply == "两个读数已经核对。" and row["holo_tools"] == ["get_volume", "calculate_math"]
    assert row["failover_provider"]["to"] == "deepseek"
    volume.assert_awaited_once()


async def _engine_accepts_skill_disclosure(moss):
    skill = {
        "id": 1, "name": "音量巡检", "prompt": "核对设备读数",
        "required_tools": ["get_volume", "get_device_status"],
    }
    volume = AsyncMock(return_value=ToolResult.success("Volume read."))
    with (
        patch.object(moss.jobs, "list_skills", return_value=[skill]),
        patch.object(moss.jobs, "mark_skill_used"),
        patch("brain.engine.select_tools_for_turn", return_value=[_schema("run_custom_skill")]),
        patch.dict(TOOL_HANDLERS, {"get_volume": volume}),
    ):
        reply, row, frames = await moss.turn(
            "执行音量巡检",
            [Call("run_custom_skill", {"name_or_id": "1"}), Call("get_volume", {}), "音量读数已经核对。"],
            allowed_tools={"run_custom_skill", "get_volume"},
        )
    assert _names(frames[1][1]) == ["run_custom_skill", "get_volume"]
    assert reply == "音量读数已经核对。" and row["holo_tools"] == ["run_custom_skill", "get_volume"]
    volume.assert_awaited_once()


_QUEUE = [
    {"media_id": f"bili_BV{suffix}", "bvid": f"BV{suffix}", "kind": "video", "provider": "bilibili",
     "title": title, "embed_kind": "bilibili"}
    for suffix, title in (("18j411T7Dp", "楚门的世界"), ("1GJ411x7h7", "流浪地球2"), ("1xx411c7mD", "城市地理"))
]
_VIDEO = {"items": _QUEUE, "selected": _QUEUE[0], "autoplay": True, "play_mode": "video"}
_AUDIO_ITEM = {"kind": "audio", "title": "Evening Signals", "media_id": "audius-evening", "provider": "audius"}
_AUDIO = {"items": [_AUDIO_ITEM], "selected": _AUDIO_ITEM, "autoplay": True, "play_mode": "audio"}


_ACTION_CASES = (
    ("movie", "来个电影看看", "给你放上了，《楚门的世界》。", "play_bilibili_video",
     {"query": "楚门的世界"}, "已在 B 站找到", "这次没能启动视频播放"),
    ("song", "放首中文歌", "已经给你播起来了。", "play_song",
     {"title": "晴天"}, "已在 B 站找到", "这次没能启动音乐播放"),
    ("timer", "设个提醒", "已帮你设好十分钟提醒。", "create_timer",
     {"minutes": 10, "label": "起身喝水"}, "提醒已经记下。", "这次没能创建提醒"),
    ("device", "关掉书房灯", "已帮你关掉书房灯。", "ha_control_device",
     {"entity_id": "light.study", "service": "turn_off"}, "书房灯已处理。", "这次没能完成设备控制"),
    ("note", "记进便签", "已帮你记进便签。", "save_note",
     {"text": "给阳台的薄荷换盆"}, "薄荷换盆已经记下。", "这次没能保存便签"),
)


async def _action_retry(moss, case, outcome):
    key, user, lie, tool, valid_args, success, failure = case
    args = dict(valid_args)
    if outcome == "soft_error":
        args.update({
            "create_timer": {"minutes": 0}, "save_note": {"text": " "},
            "ha_control_device": {"data_json": "[]"},
        }.get(tool, {}))
    media = AsyncMock(return_value={"items": _QUEUE})
    catalog = AsyncMock(wraps=moss.media.execute)
    if outcome == "soft_error":
        media.side_effect = RuntimeError("执行失败：播放器暂不可用。")
        if tool == "play_song":
            catalog = AsyncMock(return_value=("执行失败：曲库暂不可用。", {"items": [], "selected": None}))
    ha = AsyncMock(return_value={"entity_id": "light.study", "service": "turn_off"})
    action_rows = lambda: (
        len(moss.timers.snapshot()),
        len(moss.notes.page()["items"]),
    )
    prior_rows = action_rows()
    steps = [lie, lie, lie] if outcome == "no_call" else [lie, Call(tool, args), success if outcome == "verified" else lie]
    with (
        patch.object(moss.bilibili, "search_videos", media),
        patch.object(moss.media, "execute", catalog),
        patch.object(moss.iot, "ha_call_service", ha),
    ):
        reply, row, frames = await moss.turn(user, steps)
    assert len(frames) >= 2 and frames[0][2] is None and frames[1][2] == tool, (user, reply, [f[2] for f in frames])
    retry_messages = frames[1][0]
    assert {"role": "user", "content": user} in retry_messages
    assert {"role": "assistant", "content": lie} in retry_messages
    assert tool in retry_messages[-1]["content"] and "真实执行回执" in retry_messages[-1]["content"]
    assert lie not in moss.previews and row["trace"]["self_corrected_tool"] == tool
    if outcome == "verified":
        assert reply.startswith(success) and row.get("holo_tools") == [tool], (reply, row.get("holo_tools"))
        if key in {"movie", "song"}:
            assert media.await_count == 1 and row["media"]["autoplay"] is True and row["media"]["selected"] == _QUEUE[0]
        elif key == "device":
            ha.assert_awaited_once_with("light.study", "turn_off", {})
        elif key == "timer":
            assert action_rows()[0] == prior_rows[0] + 1
        elif key == "note":
            assert action_rows()[1] == prior_rows[1] + 1
    else:
        assert reply.startswith(failure) and not row.get("holo_tools"), (reply, row.get("holo_tools"))
        assert not (row.get("media") or {}).get("selected") and action_rows() == prior_rows
        ha.assert_not_awaited()
        if outcome == "soft_error":
            assert len(frames) == 3 and _tool_results(frames[-1][0]), [f[2] for f in frames]
        else:
            assert len(frames) == 3 and frames[-1][2] == tool


async def _terminal_recovery(user, tool, args, soft_result, recovery):
    script = ModelScript([Call(tool, args), str(soft_result), recovery])
    trace = []
    previews = []
    dispatch = AsyncMock(return_value=soft_result)
    brain = Brain("sys", [], [_schema(tool)], script.stream, dispatch, on_tool_trace=trace.append)
    reply = await brain.ask_stream(user, terminal_tools={tool}, on_text=previews.append)
    assert reply == recovery and len(script.frames) == 3, (reply, len(script.frames))
    assert soft_result in _tool_results(script.frames[1][0])
    assert all(soft_result not in text and "提示：" not in text for text in previews), previews
    assert previews and previews[-1] == recovery
    assert trace[-1]["error"] == "soft_failure", trace
    dispatch.assert_awaited_once_with(tool, args)


async def _stuck(user, tool, args, variants, outcomes, expected):
    script = ModelScript([*(Call(tool, body) for body in variants + [args, args, args]), expected])
    trace = []
    dispatch = AsyncMock(side_effect=outcomes)
    brain = Brain("sys", [], [_schema(tool)], script.stream, dispatch, on_tool_trace=trace.append)
    reply = await brain.ask_stream(user)
    assert reply == expected
    assert len(script.frames) == len(variants) + 4
    blocked = [t for t in trace if t.get("error") == "stuck_loop_guard"]
    if isinstance(outcomes[-1], ToolResult) and outcomes[-1].ok:
        assert [call.args[1] for call in dispatch.await_args_list] == [*variants, args] and not blocked, trace
        previous = _tool_results(script.frames[-2][0])
        assert previous[-2:] == [outcomes[-1]] * 2, previous
        assert not script.frames[-1][1], script.frames[-1][1]
    else:
        actual = _tool_results(script.frames[-1][0])
        assert dispatch.await_count == len(variants) + 2 and len(blocked) == 1, trace
        assert len(actual) == len(variants) + 3 and actual[-1].startswith("【防死循环熔断】"), actual


async def _continuation(moss, user, prior, wanted, snippet):
    reply, _, frames = await moss.turn(user, ["我接着核对刚才的结果。"], prior=[prior])
    assert reply == "我接着核对刚才的结果。" and len(frames) == 1
    system = _system(frames[0])
    assert "【当前会话活跃工作态】" in system and snippet in system, system[-500:]
    assert set(wanted) <= set(_names(frames[0][1])), _names(frames[0][1])


async def _weak_continuation_keeps_tool(moss):
    prior = {"holo_tools": ["list_timers"], "reply": "准备茶水的提醒还有五分钟。"}
    expected = "目前还有一条整理讲义的提醒。"

    async def list_timers(ctx, _args):
        assert ctx.current_row()["conversation_replaceable"] is False
        return ToolResult.success(expected)

    with (
        patch.object(moss, "_update", wraps=moss._update) as updates,
        patch.dict(TOOL_HANDLERS, {"list_timers": list_timers}),
    ):
        reply, row, frames = await moss.turn("还有别的吗？", [Call("list_timers", {}), expected], prior=[prior])
    replaceability = [call.kwargs["conversation_replaceable"] for call in updates.call_args_list
                      if "conversation_replaceable" in call.kwargs]
    assert replaceability == [True, False], replaceability
    assert "list_timers" in _names(frames[0][1]) and row["holo_tools"] == ["list_timers"], row
    assert reply == expected, reply


async def _private_continuation(moss, user, owner, forbidden, private):
    visible = {"holo_tools": ["get_news_headlines"], "reply": "公共新闻：研究船回港"}
    reply, row, frames = await moss.turn(
        user, ["我可以接着说公开的新闻。"], owner=owner,
        prior=[*private, visible], configured_location={"name": "宿舍定位标记"} if owner == "MOSS" else None,
    )
    assert "公开的新闻" in reply and len(frames) == 1
    assert not (set(_names(frames[0][1])) & forbidden), _names(frames[0][1])
    system = _system(frames[0])
    assert "研究船回港" in system and all(
        marker not in system for marker in ("便签私密标记", "知识私密标记", "其他用户标记", "宿舍定位标记")
    ), system[-600:]
    assert not row.get("_used_personal_context")


async def _pick_queue(moss, user, index):
    item = _QUEUE[index - 1]
    lookup = AsyncMock(return_value={"items": [item]})
    search = AsyncMock(side_effect=AssertionError("Queue selection must not search again"))
    with patch.object(moss.bilibili, "lookup_bvid", lookup), patch.object(moss.bilibili, "search_videos", search):
        reply, row, frames = await moss.turn(
            user, [Call("play_bilibili_video", {"index": index})], prior=[{"media": _VIDEO}],
        )
    lookup.assert_awaited_once_with(item["bvid"], page=1, start_s=0)
    search.assert_not_awaited()
    candidate_list = "｜".join(f"{i}.{option['title']}({option['bvid']})" for i, option in enumerate(_QUEUE, 1))
    assert f"候选[{candidate_list}]" in _system(frames[0]), _system(frames[0])[-500:]
    assert row["media"]["items"] == _QUEUE and row["media"]["selected"] == item and row["media"]["autoplay"]
    assert item["title"] in reply and row["holo_tools"] == ["play_bilibili_video"]


async def _chinese_music(moss, user, args, query, prior):
    media = AsyncMock(return_value={"items": [_QUEUE[2]]})
    with patch.object(moss.bilibili, "search_videos", media):
        reply, row, _ = await moss.turn(
            user, [Call("play_song", args), "已为你播放《城市地理》。"], prior=prior,
        )
    media.assert_awaited_once_with(query, limit=6)
    assert row["holo_tools"] == ["play_song"], (reply, row.get("holo_tools"))
    assert row["media_actions"] == ["bilibili_search"] and row["media"]["selected"] == _QUEUE[2] and row["media"]["autoplay"]
    assert "城市地理" in reply


async def _no_bilibili(moss, user, args):
    media = AsyncMock(side_effect=AssertionError("Bilibili must not run for this music request"))
    with patch.object(moss.bilibili, "search_videos", media):
        reply, row, frames = await moss.turn(
            user, [Call("play_song", args), "这会儿没找到合适的音乐。"],
        )
    media.assert_not_awaited()
    assert not (row.get("media") or {}).get("selected") and not row.get("holo_tools"), reply
    assert any(t["name"] == "play_song" for t in row["tool_trace"])
    assert _tool_results(frames[-1][0]) or "当前媒体索引里没有" in reply or "曲库" in reply, reply


def _sag_contents(moss, ref):
    return moss.db.execute("SELECT content FROM sag_events WHERE source_ref=? ORDER BY id", (ref,)).fetchall()


async def _knowledge_url(moss, path, marker):
    url = f"https://example.com/{path}"
    fetch = AsyncMock(return_value={"title": marker, "url": url, "text": f"## 摘要\n{marker}记录了适用于现场的流程规则。"})
    with patch("sag_sources.web_tools.fetch_web_page", fetch):
        reply, row, frames = await moss.turn(
            f"把 {url} 收进知识库", [Call("ingest_knowledge", {"url": url}), "网页剪藏已核对。"],
        )
    fetch.assert_awaited_once()
    assert fetch.await_args.args[0] == url
    assert "已剪藏" in _tool_results(frames[-1][0])[0] and reply == "网页剪藏已核对。"
    assert row["holo_tools"] == ["ingest_knowledge"] and any(marker in content for content, in _sag_contents(moss, url))


async def _knowledge_folder(moss, root, suffix, filename, marker):
    folder = root / suffix
    folder.mkdir()
    doc = folder / filename
    doc.write_text(f"{marker}\n\n{marker.lstrip('# ')}用于核对现场工艺的基准参数。", encoding="utf-8")
    reply, row, frames = await moss.turn(
        "把这份目录挂载进知识库", [Call("ingest_knowledge", {"folder_path": str(folder)}), "目录入库已核对。"],
    )
    assert "新增 1" in _tool_results(frames[-1][0])[0] and reply == "目录入库已核对。"
    assert row["holo_tools"] == ["ingest_knowledge"]
    assert any(marker.lstrip("# ") in content for content, in _sag_contents(moss, str(doc.resolve())))


async def _cloud_budget(moss, user, provider, expected, owner):
    original = moss.model_id
    moss.model_id = provider
    try:
        _, _, frames = await moss.turn(user, ["我可以帮你接着处理。"], owner=owner)
    finally:
        moss.model_id = original
    assert len(frames) == 1 and frames[0][2] is None
    prompt, schemas = _system(frames[0]), frames[0][1]
    names = set(_names(schemas))
    core = {schema["name"] for schema in CLOUD_CORE_TOOLS}
    assert 0 < len(core) <= 9 and "discover_tools" in core
    assert expected <= names and names - core == expected - core, names
    if owner != "MOSS":
        assert not names & HOST_ONLY_TOOL_NAMES, names
    schema_chars = len(json.dumps(schemas, ensure_ascii=False, separators=(",", ":")))
    assert len(prompt) + schema_chars <= 9500, (provider, len(prompt), schema_chars)


async def _core_budget():
    # The provider-independent cloud budget uses serialized characters as a token proxy.
    block_names = ("eff_pers personality_block eff_soul_static soul_static_block eff_soul_profile "
                   "soul_profile_block eff_sag sag_auto_block eff_playbook playbook_block exemplar_block "
                   "eff_wm wm_full eff_instructions instructions").split()
    prompt = assemble_system_prompt(
        "aliyun", list(CLOUD_CORE_TOOLS), personality_id="partner", is_host_owner=True,
        blocks=dict.fromkeys(block_names, ""), cadence="", one_action=False, length=None, text="你好",
    )
    script = ModelScript(["收到。"])
    brain = Brain(prompt, [], CLOUD_CORE_TOOLS, script.stream, None)
    assert await brain.ask_stream("你好") == "收到。"
    packed = json.dumps(script.frames[0][1], ensure_ascii=False, separators=(",", ":"))
    assert len(CLOUD_CORE_TOOLS) <= 9 and len(_system(script.frames[0])) + len(packed) <= 9500


async def run_group13_v1020_v1023_cognition() -> list[tuple[str, bool, str]]:
    rows = _Rows()
    for name, query, tool, args, result, prefix in (
        ("volume", "电脑声音现在几格", "get_volume", {}, "主音量 37%。", ("discover_tools", "get_time")),
        ("sensor", "看看屋里湿度", "ha_list_devices", {"domain": "sensor"}, "室内湿度为 48%。", ("get_time", "discover_tools")),
        ("hardware", "风扇烫不烫，查电脑状态", "get_device_status", {}, "处理器温度 57°C。", ("web_search", "discover_tools", "get_time")),
        ("date", "往后推十天是哪天", "calculate_date", {"operation": "offset", "base_date": "2026-11-24", "offset_days": 10},
         "十天后是 2026 年 12 月 4 日。", ("discover_tools", "web_search")),
        ("math", "这三笔账款做精确计算", "calculate_math", {"expression": "1860*0.8/3"}, "每人 496 元。", ("get_time", "web_search", "discover_tools")),
        ("news", "有哪些新闻头条", "get_news_headlines", {}, "研究船今天回港。", ("web_search", "discover_tools")),
    ):
        await rows.run(f"unlock_{name}", _unlock, query, tool, args, result, prefix)
    for name, query, tool, policy in (
        ("guest_file", "给我打开这台电脑上的文件", "read_local_file", {"is_host_owner": False}),
        ("guest_iot", "把书房灯关了", "ha_control_device", {"is_host_owner": False}),
        ("guest_timer", "帮我过二十分钟设提醒", "create_timer", {"is_host_owner": False}),
        ("private_note", "搜索我昨天记下的便签", "search_notes", {"ignore_memory": True}),
        ("private_sag", "查知识库里的架构红线", "search_knowledge", {"ignore_memory": True}),
        ("no_lookup", "猜猜明天天气，不要查询", "get_weather", {"no_weather_lookup": True}),
    ):
        await rows.run(f"discover_policy_{name}", _discovery_policy, query, tool, **policy)
    await rows.run("discover_rank_permitted", _discovery_ranks_permitted_tools)

    for key, user, tool, args, error, recovery in (
        ("music_hint", "今天刚下班，累得不想说话", "play_song", {},
         ToolResult.soft_error("提示：用户没有要求放歌，请自然回应。"), "忙完这一天已经很不容易了。"),
        ("music_catalog", "换首国语歌", "play_song", {"title": "南方"},
         ToolResult.soft_error("未找到名为《南方》的曲目。"), "这首暂时没找到。"),
        ("music_codec", "上一首能换个能播的版本吗", "play_song", {"title": "Blue"},
         ToolResult.invalid("不支持这个音频格式。"), "这个版本播不了。"),
        ("music_json", "试试那首爵士", "play_song", {}, '{"ok":false,"error":"播放缓存不可用"}', "这首现在无法播放。"),
        ("video_hint", "先别播放，我要开会", "play_bilibili_video", {"query": "纪录片"},
         ToolResult.soft_error("提示：用户本轮取消播放。"), "好，先不播放。"),
        ("video_network", "再试试高清的", "play_bilibili_video", {"query": "高清纪录片"},
         ToolResult.failed("网络请求失败：暂时离线。"), "网络这会儿没通。"),
        ("video_unavailable", "上个视频还有吗", "play_bilibili_video", {"index": 2},
         ToolResult.soft_error("暂未找到可播放视频。"), "这个视频目前找不到了。"),
        ("video_policy", "打开那个需要额外权限的片子", "play_bilibili_video", {"index": 3},
         ToolResult.denied("安全策略拒绝访问。"), "这个视频现在无法访问。"),
        ("draft_hint", "先让我自己试着回", "draft_chat_reply", None,
         ToolResult.soft_error("提示：拟回复不应直接发送。"), "好，你先来。"),
    ):
        if args is None:
            # Supply the actual required argument from the registry without touching a chat backend.
            args = dict.fromkeys(_schema(tool)["input_schema"].get("required", ()), "我先自己回复。")
        await rows.run(f"terminal_{key}", _terminal_recovery, user, tool, args, error, recovery)

    for key, user, tool, args, variants, outcomes, expected in (
        ("iot_error", "把工作间风扇关了", "ha_control_device", {"entity_id": "fan.workshop", "service": "turn_off"}, [],
         [{"ok": False, "error": "设备离线"}] * 2, "工作间风扇离线，暂时关不了。"),
        ("weather_timeout", "这两天山里有没有暴雨", "get_weather", {"city": "黄山", "period": "three_days"}, [],
         [ToolResult.failed("请求超时，天气服务没应答。")] * 2, "天气服务超时，没查到结果。"),
        ("web_failure", "刚才的公告再读一遍", "fetch_web_page", {"url": "https://example.com/notice"}, [],
         [RuntimeError("离线"), RuntimeError("离线")], "现在读不到公告原文。"),
        ("file_denied", "把归档清单原文念一下", "read_local_file", {"path": r"C:\closed\archive.txt"}, [],
         [ToolResult.denied("拒绝读取该文件。")] * 2, "这份归档清单当前无法读取。"),
        ("timer_spin", "提醒一条就好", "create_timer", {"minutes": 20, "label": "关火"}, [],
         [ToolResult.success("已设置 5 号提醒")] * 2, "关火的提醒已经记下。"),
        ("iot_spin", "台灯亮度设成三成", "ha_control_device",
         {"entity_id": "light.desk", "service": "turn_on", "data_json": '{"brightness_pct":30}'}, [],
         [ToolResult.success("已执行 Home Assistant 指令。")] * 2, "台灯调到三成了。"),
        ("note_spin", "记这一条，不要再重复了", "save_note", {"text": "停车位记作 A17"}, [],
         [ToolResult.success("已记入本机便签。")] * 2, "停车位已经记下。"),
        ("signature_isolation", "书房灯不行再试客厅灯", "ha_control_device",
         {"entity_id": "light.living_room", "service": "turn_off"}, [{"entity_id": "light.study", "service": "turn_off"}],
         [ToolResult.soft_error("设备不存在。"), ToolResult.success("已执行 Home Assistant 指令。"),
          ToolResult.success("已执行 Home Assistant 指令。")], "书房灯找不到，客厅灯已处理。"),
    ):
        await rows.run(f"stuck_{key}", _stuck, user, tool, args, variants, outcomes, expected)

    with (
        tempfile.TemporaryDirectory(prefix="moss-g13-") as temp,
        patch("sag_knowledge.embed_text_neural", return_value=None),
        patch("aiohttp.ClientSession._request", side_effect=AssertionError("G13 must not request the network")),
        patch("httpx.AsyncClient.send", side_effect=AssertionError("G13 must not request the network")),
    ):
        root = Path(temp)
        moss = _OfflineMoss(root / "data")
        try:
            # Only the provider-facing fetch is substituted. The handler and resolver remain real.
            with (
                patch.object(moss.online_music, "is_isolated", return_value=False),
                patch.object(moss.online_music, "is_active", return_value=False),
            ):
                await rows.run("engine_unlock_math", _engine_unlock, moss, "一共要付多少来着", "数学计算", "calculate_math",
                               {"expression": "512.5 * 0.8"}, "410")
                await rows.run("engine_unlock_date", _engine_unlock, moss, "帮我核对一下那天", "日期计算", "calculate_date",
                               {"operation": "offset", "base_date": "2026-11-24", "offset_days": 10}, "2026-12-04")
                await rows.run("engine_rejects_undisclosed", _engine_rejects_undisclosed_tool, moss)
                await rows.run("engine_failover_tools", _engine_refreshes_failover_tools, moss)
                await rows.run("engine_failover_cloud_stream", _engine_refreshes_cloud_stream, moss)
                await rows.run("engine_skill_disclosure", _engine_accepts_skill_disclosure, moss)
                for case in _ACTION_CASES:
                    for outcome in ("verified", "soft_error", "no_call"):
                        await rows.run(f"retry_{case[0]}_{outcome}", _action_retry, moss, case, outcome)
                for key, user, prior, wanted, snippet in (
                    ("video", "还有那几部吗", {"media": _VIDEO}, {"play_bilibili_video"}, "楚门的世界"),
                    ("audio", "再来首差不多的", {"media": _AUDIO}, {"play_song"}, "Evening Signals"),
                    ("weather", "再讲讲出门那段",
                     {"weather": {"city": "北京", "period": "today", "location_kind": "named"}},
                     {"get_weather"}, "最近查询 北京"),
                    ("timer", "推迟半小时", {"holo_tools": ["create_timer"], "reply": "5 号关烤炉提醒"},
                     {"reschedule_timer", "cancel_timer"}, "5 号关烤炉提醒"),
                    ("calendar", "改到后天下午", {"holo_tools": ["create_calendar_event"], "reply": "设备复盘会"},
                     {"reschedule_calendar_event", "cancel_calendar_event"}, "设备复盘会"),
                    ("note", "删掉刚才那条", {"holo_tools": ["save_note"], "reply": "快递件记录"},
                     {"search_notes", "manage_note"}, "快递件记录"),
                    ("iot", "再调暗一点", {"holo_tools": ["ha_control_device"], "reply": "窗边小灯 60%"},
                     {"ha_control_device"}, "窗边小灯 60%"),
                    ("news", "展开第2条", {"holo_tools": ["get_news_headlines"], "reply": "1. 潮汐监测 2. 新桥试运营"},
                     {"fetch_web_page", "web_search"}, "新桥试运营"),
                    ("sag", "原文是什么", {"holo_tools": ["search_knowledge"], "reply": "泵组检修红线"},
                     {"search_knowledge", "recall_turn_context"}, "泵组检修红线"),
                    ("file", "再试试呢", {"holo_tools": ["read_local_file"], "reply": "采购比价清单"},
                     {"read_local_file", "list_local_directory"}, "采购比价清单"),
                ):
                    await rows.run(f"working_{key}", _continuation, moss, user, prior, wanted, snippet)
                await rows.run("working_weak_continuation_tool", _weak_continuation_keeps_tool, moss)
                private_names = {s.name for s in ALL_TOOL_SPECS if s.domain in {"notes", "memory", "sag", "dream"}}
                private_rows = [
                    {"holo_tools": ["save_note"], "reply": "便签私密标记",
                     "weather": {"city": "宿舍定位标记", "period": "today", "location_kind": "configured"}},
                    {"holo_tools": ["search_knowledge"], "reply": "知识私密标记"},
                ]
                await rows.run("working_ignore_memory", _private_continuation, moss, "不要使用我的个人记忆，继续说", "MOSS",
                               private_names, private_rows)
                await rows.run("working_guest", _private_continuation, moss, "展开刚才的公开消息", "GUEST",
                               HOST_ONLY_TOOL_NAMES, [{"owner_code": "MOSS", "holo_tools": ["create_timer"], "reply": "其他用户标记"}, *private_rows])
                for user, index in (("换第2个", 2), ("再换第3个", 3), ("播放第1个", 1)):
                    await rows.run(f"video_queue_{index}", _pick_queue, moss, user, index)
                for key, user, args, query, prior in (
                    ("language_followup", "有没有中文的", {}, "经典华语中文 歌曲 完整版", [{"media": _AUDIO}]),
                    ("cantonese", "来首粤语经典", {}, "粤语 歌曲 完整版", []),
                    ("artist_title", "放首周杰伦的晴天", {"title": "晴天", "artist": "周杰伦"}, "周杰伦 晴天 歌曲 完整版", []),
                ):
                    await rows.run(f"music_fallback_{key}", _chinese_music, moss, user, args, query, prior)
                await rows.run("music_english_no_fallback", _no_bilibili, moss, "放首 Shape of You", {"title": "Shape of You"})
                await rows.run("music_explicit_provider_no_fallback", _no_bilibili, moss, "用 audius 搜一首中文电子",
                               {"source": "audius", "title": "中文电子"})

            for path, marker in (("handbook", "海边设备检修手册"), ("handbook/safety", "雨季断电记录")):
                await rows.run(f"ingest_url_{path}", _knowledge_url, moss, path, marker)
            for folder, filename, marker in (
                ("calibration", "reference.md", "# 探针校验"),
                ("maintenance", "service.txt", "传动带更换步骤"),
                ("workshop", "设备交接.md", "计量室交接模板"),
            ):
                await rows.run(f"ingest_folder_{folder}", _knowledge_folder, moss, root, folder, filename, marker)
            await rows.run("cloud_core_budget", _core_budget)
            for key, user, provider, extra, owner in (
                ("math", "计算 125.5 * 8", "aliyun", {"calculate_math"}, "MOSS"),
                ("device", "电脑的 CPU 负载是多少", "deepseek", {"get_device_status"}, "MOSS"),
                ("news_guest", "今天新闻头条", "kimi", {"get_news_headlines", "fetch_web_page"}, "GUEST"),
                ("notes", "查一下便签里的购物记录", "aliyun", {"search_notes", "manage_note"}, "MOSS"),
            ):
                await rows.run(f"cloud_budget_{key}", _cloud_budget, moss, user, provider, extra, owner)
        finally:
            await moss.close()

    assert len(rows) >= 60, f"G13 sample floor: {len(rows)}"
    return rows
