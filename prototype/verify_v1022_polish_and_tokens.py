"""Offline v10.22 regressions for terminal receipts, music, HUD and cloud budget."""
from __future__ import annotations

import asyncio
import json
from pathlib import Path
import re
import sys
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from brain.handler_iot_media import _h_play_song  # noqa: E402
from brain.handlers import _h_discover_tools  # noqa: E402
from brain.registry import CLOUD_CORE_TOOLS, DISCOVER_TOOLS, TOOL_BY_NAME  # noqa: E402
from brain.router import select_tools_for_turn  # noqa: E402
from brain.trace_builder import assemble_system_prompt  # noqa: E402
from holojarvis_runtime.brain import Brain, RUNTIME_TOOL_UNLOCK  # noqa: E402
from tool_result import ToolResult  # noqa: E402


def _check(ok: bool, label: str, detail: object = "") -> None:
    if not ok:
        raise AssertionError(f"{label}: {detail}")


def _choice(*, content: str | None = None, call: tuple[str, str, dict] | None = None):
    calls = None
    if call:
        call_id, name, args = call
        calls = [SimpleNamespace(
            index=0, id=call_id,
            function=SimpleNamespace(name=name, arguments=json.dumps(args, ensure_ascii=False)),
        )]
    return SimpleNamespace(
        delta=SimpleNamespace(content=content, tool_calls=calls),
        finish_reason="tool_calls" if call else "stop",
    )


async def test_terminal_soft_results_continue() -> None:
    tool = {"name": "play_song", "description": "播放歌曲", "input_schema": {
        "type": "object", "properties": {}, "required": [],
    }}
    soft_results = (
        ToolResult.soft_error("提示：用户本轮没有要求放歌，请自然回应。"),
        ToolResult.denied("当前为非管理员，不能播放这首歌。"),
        "【防死循环熔断】请换一种方式回答。",
        ToolResult.denied("安全策略拒绝访问。"),
        ToolResult.invalid("参数无效，请检查输入。"),
        ToolResult.invalid("需要指定歌曲名称。"),
        ToolResult.failed("执行失败：音乐服务不可用。"),
        ToolResult.soft_error("未找到名为这首歌的结果。"),
        ToolResult.invalid("未知的媒体来源。"),
        ToolResult.invalid("不支持这个音频格式。"),
        ToolResult.soft_error("暂未找到可播放曲目。"),
        '{"ok":false,"error":"没有可播放曲目"}',
    )
    for soft in soft_results:
        seen: list[list[dict]] = []

        async def stream_once(messages, _tools, _required):
            seen.append([dict(msg) for msg in messages])
            if len(seen) == 1:
                yield _choice(call=("song", "play_song", {}))
            else:
                _check(any(m.get("role") == "tool" and m.get("content") == soft for m in messages),
                       "soft result reached model", messages)
                yield _choice(content="这会儿没有合适的歌，我再帮你找找。")

        async def dispatch(_name, _args):
            return soft

        brain = Brain("sys", [], [tool], stream_once, dispatch)
        answer = await brain.ask_stream("有没有中文的", terminal_tools=("play_song",))
        _check(len(seen) == 2, "terminal soft result continues", (soft, len(seen)))
        _check(answer == "这会儿没有合适的歌，我再帮你找找。" and "提示：" not in answer
               and "防死循环熔断" not in answer, "no internal receipt leak", answer)
    leaked: list[str] = []
    attempts = 0

    async def echo_then_recover(_messages, _tools, _required):
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            yield _choice(call=("echo", "play_song", {}))
        elif attempts == 2:
            yield _choice(content="提示：用户本轮没有要求放歌。")
        else:
            yield _choice(content="你是想换成中文歌，我再找找。")

    async def internal_hint(_name, _args):
        return ToolResult.soft_error("提示：用户本轮没有要求放歌。")

    guarded = Brain("sys", [], [tool], echo_then_recover, internal_hint)
    recovered = await guarded.ask_stream("有没有中文的", terminal_tools=("play_song",), on_text=leaked.append)
    _check(attempts == 3 and recovered == "你是想换成中文歌，我再找找。"
           and all("提示：" not in text for text in leaked), "echoed hint never reaches preview", (recovered, leaked))
    print(f"  [OK] terminal_soft_results_continue ({len(soft_results) + 1} full Brain loops)")


class _AudioMoss:
    closing = False

    def __init__(self, text: str):
        self.row = {"id": "v1022-audio", "chat_id": "v1022-chat", "user": text}
        self.calls: list[tuple[dict, dict | None]] = []
        selected = {"kind": "audio", "title": "Drunken Banana", "provider": "audius"}
        self.media = {"selected": selected, "items": [selected], "play_mode": "audio"}

    def _media_context(self, _chat_id):
        return self.media

    def _update(self, row, **changes):
        row.update(changes)
        return row

    def _get(self, _turn_id):
        return self.row

    async def resolve_media_execution(self, intent, media_context, _turn, *, user_text=""):
        self.calls.append((dict(intent), media_context))
        return "已找到中文歌曲，正在播放。", {"kind": "audio", "items": [{"kind": "audio", "title": "中文歌曲"}]}


async def test_active_audio_language_followup() -> None:
    text = "有没有中文的"
    moss = _AudioMoss(text)
    ctx = SimpleNamespace(
        moss=moss, turn=moss.row, text=text, colloquial_text=text,
        named=None, earlier={"holo_tools": ["play_song"]},
        song_requested=False, offered_song=False, current_row=lambda: moss.row,
    )
    reply = await _h_play_song(ctx, {"title": "中文"})
    _check(len(moss.calls) == 1, "active audio reaches media resolver", moss.calls)
    intent, media_context = moss.calls[0]
    _check(intent.get("action") == "listen" and intent.get("play") is True,
           "language follow-up plays", intent)
    _check(intent.get("online") is True and re.search(r"中文|华语|国语", str(intent.get("query") or "")),
           "meaningful Chinese online query", intent)
    _check(media_context is moss.media and "提示：" not in reply, "media continuity", (media_context, reply))

    for followup in ("换个华语的", "有粤语吗", "来点轻音乐", "换个女声", "有没有国风的"):
        next_moss = _AudioMoss(followup)
        next_ctx = SimpleNamespace(
            moss=next_moss, turn=next_moss.row, text=followup, colloquial_text=followup,
            named=None, earlier={"holo_tools": ["play_song"]}, song_requested=False,
            offered_song=False, current_row=lambda m=next_moss: m.row,
        )
        await _h_play_song(next_ctx, {})
        _check(len(next_moss.calls) == 1 and next_moss.calls[0][0].get("play") is True
               and next_moss.calls[0][0].get("query"), "music style follow-up", followup)

    switch_moss = _AudioMoss("再换一首")
    switch_ctx = SimpleNamespace(
        moss=switch_moss, turn=switch_moss.row, text="再换一首", colloquial_text="再换一首",
        named=None, earlier={"holo_tools": ["play_song"]}, song_requested=False,
        offered_song=False, current_row=lambda: switch_moss.row,
    )
    await _h_play_song(switch_ctx, {})
    _check(switch_moss.calls[0][0].get("action") == "select"
           and switch_moss.calls[0][0].get("play") is True, "next track follow-up", switch_moss.calls)

    named_moss = _AudioMoss("来点轻音乐")
    named_ctx = SimpleNamespace(
        moss=named_moss, turn=named_moss.row, text="来点轻音乐", colloquial_text="来点轻音乐",
        named={"action": "listen", "kind": "audio", "query": "", "folder_hint": "2-纯音乐"},
        earlier={"holo_tools": ["play_song"]}, song_requested=False, offered_song=False,
        current_row=lambda: named_moss.row,
    )
    await _h_play_song(named_ctx, {})
    _check(named_moss.calls[0][0].get("query") == "轻音乐"
           and named_moss.calls[0][0].get("online") is True, "named category keeps online cue", named_moss.calls)

    vent = "我今天真的累死了"
    moss2 = _AudioMoss(vent)
    ctx2 = SimpleNamespace(
        moss=moss2, turn=moss2.row, text=vent, colloquial_text=vent,
        named=None, earlier={"holo_tools": ["play_song"]},
        song_requested=False, offered_song=False, current_row=lambda: moss2.row,
    )
    stopped = await _h_play_song(ctx2, {})
    _check(not moss2.calls and stopped.startswith("提示："), "emotional vent does not start music", stopped)
    print("  [OK] active_audio_language_followup_and_vent_guard")


def _last_rule(css: str, selector: str) -> dict[str, str]:
    found: dict[str, str] = {}
    for selectors, body in re.findall(r"([^{}]+)\{([^{}]*)\}", css):
        if selector not in (s.strip() for s in selectors.split(",")):
            continue
        found.update({key.strip(): value.strip() for key, _, value in
                      (entry.partition(":") for entry in body.split(";")) if key.strip()})
    return found


def test_fullscreen_hud_flex_contract() -> None:
    css = (ROOT / "fui/public/styles/console-hud.css").read_text(encoding="utf-8")
    for scope in ('.moss-hud-card[data-expanded="true"]', '.moss-hud-card:fullscreen'):
        deck = _last_rule(css, f"{scope} .moss-hud-media-deck")
        wrap = _last_rule(css, f"{scope} .moss-hud-embed-wrap")
        body = _last_rule(css, f"{scope} .moss-hud-card__body")
        _check(deck.get("display") == "flex" and deck.get("flex-direction") == "column"
               and deck.get("flex", "").startswith("1 1") and deck.get("min-height") == "0",
               "media deck expands", (scope, deck))
        _check(wrap.get("flex", "").startswith("1 1") and wrap.get("min-height") == "280px"
               and wrap.get("height") == "auto" and wrap.get("aspect-ratio") == "auto",
               "embed fills stage", (scope, wrap))
        _check(body.get("display") == "flex" and body.get("flex-direction") == "column"
               and (body.get("overflow") == "hidden" or
                    body.get("overflow-x") == "hidden" and body.get("overflow-y") == "auto"),
               "body has one scroll strategy", (scope, body))
    for selector in (".moss-hud-embed-bar", ".moss-hud-bili-pages", ".moss-hud-bili-search"):
        _check(_last_rule(css, selector).get("flex") == "none", "embed controls stay fixed", selector)
    _check(len(css.splitlines()) <= 720, "HUD stylesheet line limit", len(css.splitlines()))
    print("  [OK] fullscreen_hud_flex_contract")


async def test_cloud_core_routing_discovery_and_budget() -> None:
    core_names = {t["name"] for t in CLOUD_CORE_TOOLS}
    expected_core = {"get_time", "get_weather", "web_search", "save_user_memory",
                     "search_user_memory", "search_knowledge", "save_note", "discover_tools"}
    _check(len(CLOUD_CORE_TOOLS) <= 9 and core_names == expected_core,
           "lean cloud core", core_names)
    removed_topics = (
        ("get_news_headlines", "今天有什么新闻头条"),
        ("fetch_web_page", "打开这个网址 https://example.com/news 读正文"),
        ("calculate_math", "计算 125.5 * 8"),
        ("calculate_date", "今天往后推十天是星期几"),
        ("search_notes", "查一下便签里的购物清单"),
        ("create_timer", "十分钟后提醒我喝水"),
        ("get_device_status", "查询 CPU GPU 电脑状态"),
    )
    for name, query in removed_topics:
        _check(name not in core_names, "moved out of cloud core", name)
        offered = {t["name"] for t in select_tools_for_turn("aliyun", query)}
        _check(name in offered, "topic prewarms tool", (name, query, offered))

        brain = Brain("sys", [], [DISCOVER_TOOLS], None, None)
        ctx = SimpleNamespace(
            is_host_owner=True, ignore_memory=False, allowed_tools={name},
            available_tools={"discover_tools"}, unlocked_tools=set(), no_weather_lookup=False,
        )
        token = RUNTIME_TOOL_UNLOCK.set(brain.unlock_tools)
        try:
            result = json.loads(await _h_discover_tools(ctx, {"query": TOOL_BY_NAME[name].schema["description"]}))
        finally:
            RUNTIME_TOOL_UNLOCK.reset(token)
        _check(name in {item["name"] for item in result["unlocked_tools"]}
               and name in brain._tool_names, "runtime discoverability", name)

    block_names = ("eff_pers personality_block eff_soul_static soul_static_block eff_soul_profile "
                   "soul_profile_block eff_sag sag_auto_block eff_playbook playbook_block exemplar_block "
                   "eff_wm wm_full eff_instructions instructions").split()
    prompt = assemble_system_prompt(
        "aliyun", list(CLOUD_CORE_TOOLS), personality_id="partner", is_host_owner=True,
        blocks={key: "" for key in block_names}, cadence="", one_action=False, length=None, text="你好",
    )
    api_tools = Brain(prompt, [], list(CLOUD_CORE_TOOLS), None, None)._tools
    schema_chars = len(json.dumps(api_tools, ensure_ascii=False, separators=(",", ":")))
    total_chars = len(prompt) + schema_chars
    _check(total_chars <= 9500, "plain cloud prompt and core schema budget", total_chars)
    # Multi-step tool-loop compaction: older bulky tool outputs compact on wire without mutating source history
    from holojarvis_runtime.brain import _compact_older_tool_messages
    bulky = "A" * 1800
    orig_msgs = [
        {"role": "user", "content": "查一下"},
        {"role": "tool", "tool_call_id": "t1", "content": bulky},
        {"role": "tool", "tool_call_id": "t2", "content": "B" * 1600},
        {"role": "tool", "tool_call_id": "t3", "content": "C" * 1500},
    ]
    comp = _compact_older_tool_messages(orig_msgs)
    _check(len(comp[1]["content"]) < 500 and "已折叠" in comp[1]["content"], "older tool compacted", len(comp[1]["content"]))
    _check(comp[2]["content"] == orig_msgs[2]["content"] and comp[3]["content"] == orig_msgs[3]["content"], "recent 2 tools preserved")
    _check(orig_msgs[1]["content"] == bulky, "source messages never mutated")
    print(f"  [OK] cloud_core_routing_discovery_and_budget (core={len(core_names)}, "
          f"prompt={len(prompt)}, schema={schema_chars}, total={total_chars})")


async def main() -> None:
    await test_terminal_soft_results_continue()
    await test_active_audio_language_followup()
    test_fullscreen_hud_flex_contract()
    await test_cloud_core_routing_discovery_and_budget()
    print("V1022_POLISH_AND_TOKENS_OK")


if __name__ == "__main__":
    asyncio.run(main())
