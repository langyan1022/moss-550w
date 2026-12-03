"""Offline v10.20 regression tests for action claims and forced-tool recovery."""
from __future__ import annotations

import asyncio
from dataclasses import FrozenInstanceError
from datetime import datetime, timezone
from pathlib import Path
import sys
from types import SimpleNamespace
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import assistant_brain  # noqa: E402
from brain.action_verifier import (  # noqa: E402
    ActionClaimViolation,
    build_corrective_retry_prompt,
    detect_unverified_action_claim,
)
from brain.engine import answer  # noqa: E402
from brain.handler_iot_media import _h_play_bilibili_video  # noqa: E402
from media_intent_parser import PLAY_CLAIM, verified_media_answer  # noqa: E402
from tool_result import ToolResult  # noqa: E402


def _check(condition: bool, message: str) -> None:
    if not condition:
        raise AssertionError(message)


def _detect(reply: str, tools: set[str] | list[dict], *, user: str = "请帮我办一下",
            done: set[str] | list[str] | None = None, media: dict | None = None):
    return detect_unverified_action_claim(
        user_text=user, reply_text=reply, available_tools=tools,
        executed_tools=done if done is not None else set(), media=media,
    )


def test_exact_reproduction_and_contract() -> None:
    violation = _detect(
        "给你放上了，《楚门的世界》金凯瑞主演那部，慢慢看。",
        [{"name": "play_bilibili_video"}, {"name": "play_song"}], user="来个电影看看",
    )
    _check(isinstance(violation, ActionClaimViolation), "Production claim was not detected")
    _check(violation.tool_name == "play_bilibili_video", f"Wrong tool: {violation}")
    _check(violation.category == "video_play", f"Wrong category: {violation}")
    _check(violation.extracted_hint == "楚门的世界", f"Title hint missing: {violation}")
    _check(0 < len(violation.claim_excerpt) <= 48, f"Claim excerpt limit: {violation}")
    _check(violation.fallback_reply and "给你放上了" not in violation.fallback_reply,
           f"Fallback must be honest: {violation}")
    correction = build_corrective_retry_prompt(violation)
    _check("play_bilibili_video" in correction and "楚门的世界" in correction,
           f"Correction lacks tool or title: {correction}")
    try:
        violation.tool_name = "play_song"
    except FrozenInstanceError:
        pass
    else:
        raise AssertionError("ActionClaimViolation must be frozen")
    print("  [OK] exact_reproduction_and_contract")


def test_all_action_categories() -> None:
    cases = (
        ("给你播上了《流浪地球》", "来个电影看看", "play_bilibili_video", "video_play"),
        ("给你放上了《夜曲》", "放首歌", "play_song", "music_play"),
        ("已帮你设好十分钟提醒", "十分钟后提醒我", "create_timer", "timer_mutation"),
        ("已为你取消喝水闹钟", "取消喝水闹钟", "cancel_timer", "timer_mutation"),
        ("已给你推迟喝水提醒", "推迟喝水提醒", "reschedule_timer", "timer_mutation"),
        ("已帮你添加明天的日程", "明天排日程", "create_calendar_event", "memory_note_calendar"),
        ("已为你写入购物便签", "记购物便签", "save_note", "memory_note_calendar"),
        ("已给你存入长期记忆", "记住我的偏好", "save_user_memory", "memory_note_calendar"),
        ("已帮你删除这条记忆", "忘掉这条记忆", "forget_user_memory", "memory_note_calendar"),
        ("已帮你打开客厅主灯", "打开客厅主灯", "ha_control_device", "device_control"),
        ("已为你点亮机箱灯", "点亮机箱灯", "control_physical_moss", "device_control"),
    )
    for reply, user, tool, category in cases:
        violation = _detect(reply, {tool}, user=user)
        _check(violation is not None and violation.tool_name == tool and violation.category == category,
               f"Missed {tool}: {reply!r} => {violation}")
        _check(_detect(reply, {tool}, user=user, done={tool}) is None,
               f"Executed {tool} must suppress violation")
        _check(_detect(reply, {"get_time"}, user=user) is None,
               f"Unavailable {tool} must not trigger")
    music = _detect("给你放上了《夜曲》", {"play_song", "play_bilibili_video"}, user="放首歌")
    _check(music is not None and music.tool_name == "play_song", f"Music disambiguation failed: {music}")
    only_song = _detect("给你放上了《楚门的世界》", {"play_song"}, user="来个电影看看")
    _check(only_song is not None and only_song.tool_name == "play_song", f"Only available playback tool missed: {only_song}")
    _check(_detect("给你放上了《夜曲》", {"play_song"}, user="放首歌",
                   media={"selected": {"title": "夜曲"}}) is None,
           "Selected media must suppress duplicate recovery")
    _check(_detect("", {"play_song"}, user="放首歌") is None, "Empty reply must be ignored")
    print(f"  [OK] all_action_categories ({len(cases)} claims)")


def test_zero_false_positives() -> None:
    ordinary = (
        "推荐你看《楚门的世界》，要我帮你搜着放吗？",
        "要不要我给你放《楚门的世界》？",
        "需要我帮你找部片子吗？",
        "你可以去看《楚门的世界》。",
        "没找到这部片子。",
        "没能给你放上《楚门的世界》。",
        "无法播放《楚门的世界》。",
        "还没给你放《楚门的世界》。",
        "暂未找到可播放的视频。",
        "如果给你放上了《楚门的世界》，你会想看吗？",
        "如果我给你放上了《楚门的世界》，你会想看吗？",
        "上轮模型说给你放上了《楚门的世界》，但没有调用工具。",
        '这个错误回复是"给你放上了《楚门的世界》"，应该纠正。',
        "《楚门的世界》是金凯瑞主演的一部电影。",
        "今天想聊点什么？",
    )
    for reply in ordinary:
        _check(_detect(reply, {"play_bilibili_video", "play_song"}, user="来个电影看看") is None,
               f"Benign reply misclassified: {reply!r}")
    _check(_detect("已帮你打开客厅主灯了吗？", {"ha_control_device"}) is None,
           "Question must not become device claim")
    print(f"  [OK] zero_false_positives ({len(ordinary) + 1} replies)")


def test_play_claim_and_media_filter() -> None:
    claims = (
        "给你放上了，《楚门的世界》", "给你播上了", "帮你放上《楚门的世界》",
        "安排上了，《楚门的世界》", "给你打开了《楚门的世界》", "已经放上",
        "放起来了", "点开了《楚门的世界》", "载入了《楚门的世界》",
        "加载了《楚门的世界》",
    )
    for reply in claims:
        _check(PLAY_CLAIM.search(reply) is not None, f"PLAY_CLAIM missed {reply!r}")
        _check(verified_media_answer(reply) == "本轮没有收到播放器的播放回执。",
               f"Unverified media claim leaked: {reply!r}")
    benign = (
        "推荐你看《楚门的世界》", "你可以听听《夜曲》", "要不要给你放《楚门的世界》？",
    )
    for reply in benign:
        _check(PLAY_CLAIM.search(reply) is None, f"Benign PLAY_CLAIM false positive: {reply!r}")
        _check(verified_media_answer(reply) == reply, f"Benign reply rewritten: {reply!r}")
    for reply in (
        "如果我给你放上了《楚门的世界》，你会想看吗？",
        '这个错误回复是"给你放上了《楚门的世界》"，应该纠正。',
    ):
        _check(verified_media_answer(reply) == reply, f"Hypothetical/quoted reply rewritten: {reply!r}")
    print(f"  [OK] play_claim_and_media_filter ({len(claims)} claims, {len(benign)} benign)")


class _MossFixture:
    model_id = "aliyun"
    model_name = "qwen4-max-fixture"
    closing = False
    start_local = None
    personality_id = "partner"
    soul = None
    sag = None
    rsi = SimpleNamespace(select_playbook=lambda *_a, **_k: ("", []))

    def __init__(self, text: str):
        self.row = {
            "id": "turn-v1020", "chat_id": "chat-v1020", "user": text,
            "status": "thinking", "created_at": datetime.now(timezone.utc).isoformat(),
        }
        self.media_calls: list[dict] = []

    def _recent_turns(self, *_a, **_k):
        return iter(())

    def chat_owner(self, *_a):
        return "MOSS"

    def _get(self, *_a):
        return self.row

    def _update(self, row, **changes):
        row.update(changes)
        return row

    def model_client(self):
        return object()

    def failover_candidates(self):
        return []

    def _media_context(self, *_a):
        return None

    async def resolve_media_execution(self, intent, _context, _turn, *, user_text=""):
        self.media_calls.append({"intent": dict(intent), "user_text": user_text})
        title = "楚门的世界" if "楚门" in (intent.get("query") or "") else "高分电影精选"
        selected = {
            "media_id": "bili_BV18j411T7Dp", "kind": "video", "provider": "bilibili",
            "embed_kind": "bilibili", "bvid": "BV18j411T7Dp", "title": title,
        }
        view = {
            "provider": "bilibili", "kind": "video", "items": [selected],
            "selected": selected, "autoplay": bool(intent.get("play", True)), "play_mode": "video",
        }
        return f"已在 VID-02 播放器中为你打开《{title}》。", view


async def test_engine_forced_retry_executes_handler() -> None:
    moss = _MossFixture("来个电影看看")
    calls: list[dict] = []
    lie = "给你放上了，《楚门的世界》金凯瑞主演那部，慢慢看。"

    async def fake_holo(**kwargs):
        calls.append(kwargs)
        if len(calls) == 1:
            _check(kwargs.get("required_tool") is None, "First pass must be ordinary")
            _check("play_bilibili_video" in {t["name"] for t in kwargs["tools"]},
                   "Open-ended movie request must expose video tool")
            return lie
        _check(kwargs.get("required_tool") == "play_bilibili_video", "Retry must force video tool")
        _check(any(m.get("role") == "user" and m.get("content") == "来个电影看看"
                   for m in kwargs["history"]), "Retry lost original request")
        _check(any(m.get("role") == "assistant" and m.get("content") == lie
                   for m in kwargs["history"]), "Retry lost original model reply")
        _check("楚门的世界" in kwargs["text"] and "play_bilibili_video" in kwargs["text"],
               "Corrective retry lost title or tool name")
        _check("play_bilibili_video" in kwargs["terminal_tools"], "Video tool must stay terminal")
        return await kwargs["dispatch"]("play_bilibili_video", {"query": "楚门的世界"})

    with patch.object(assistant_brain, "run_holo", side_effect=fake_holo):
        reply = await answer(moss, moss.row, SimpleNamespace(cancelled=False), history=[], instructions="")
    _check(len(calls) == 2, f"Expected exactly one retry, got {len(calls)}")
    _check(len(moss.media_calls) == 1, f"Expected real media execution: {moss.media_calls}")
    _check(moss.media_calls[0]["intent"]["action"] == "bilibili_search", "Wrong media action")
    _check(moss.row.get("holo_tools") == ["play_bilibili_video"], f"Tool receipt missing: {moss.row}")
    media = moss.row.get("media") or {}
    _check(media.get("autoplay") is True and (media.get("selected") or {}).get("title") == "楚门的世界",
           f"Verified playback state missing: {media}")
    _check(reply.startswith("已在 VID-02 播放器") and "给你放上了" not in reply,
           f"Expected verified handler reply: {reply!r}")
    _check((moss.row.get("trace") or {}).get("self_corrected_tool") == "play_bilibili_video",
           f"Trace correction metadata missing: {moss.row.get('trace')}")
    print("  [OK] engine_forced_retry_executes_handler")


async def test_engine_double_failure_is_honest() -> None:
    moss = _MossFixture("来个电影看看")
    calls: list[dict] = []
    lie = "给你放上了，《楚门的世界》金凯瑞主演那部，慢慢看。"

    async def fake_holo(**kwargs):
        calls.append(kwargs)
        return lie

    with patch.object(assistant_brain, "run_holo", side_effect=fake_holo):
        reply = await answer(moss, moss.row, SimpleNamespace(cancelled=False), history=[], instructions="")
    _check(len(calls) == 2 and calls[1].get("required_tool") == "play_bilibili_video",
           f"Expected one forced retry only: {[c.get('required_tool') for c in calls]}")
    expected = _detect(lie, {"play_bilibili_video"}, user="来个电影看看")
    _check(expected is not None and reply == expected.fallback_reply and "给你放上了" not in reply,
           f"Unverified playback claim leaked: {reply!r}")
    _check(not moss.media_calls and not (moss.row.get("media") or {}).get("selected"),
           "Double failure must not invent media")
    print("  [OK] engine_double_failure_is_honest")


async def test_invalid_mutation_receipt_is_honest() -> None:
    moss = _MossFixture("十分钟后提醒我")
    calls: list[dict] = []
    lie = "已帮你设好十分钟提醒。"

    async def fake_holo(**kwargs):
        calls.append(kwargs)
        if len(calls) == 1:
            return lie
        _check(kwargs.get("required_tool") == "create_timer", "Retry must force timer tool")
        validation = await kwargs["dispatch"]("create_timer", {})
        _check(isinstance(validation, ToolResult) and validation.status == "invalid_args"
               and "需要有效的分钟数" in validation, f"Expected failed validation: {validation}")
        return lie

    with patch.object(assistant_brain, "run_holo", side_effect=fake_holo):
        reply = await answer(moss, moss.row, SimpleNamespace(cancelled=False), history=[], instructions="")
    _check(len(calls) == 2 and "已帮你设好" not in reply, f"Invalid timer falsely claimed success: {reply!r}")
    _check("create_timer" not in (moss.row.get("holo_tools") or []), "Validation is not an action receipt")
    print("  [OK] invalid_mutation_receipt_is_honest")


async def test_empty_query_smart_video_fallback() -> None:
    for request, expected in (
        ("来个电影看看", "高分经典电影 解说"),
        ("来个纪录片", "高分纪录片"),
        ("找点视频看", "热门精选视频"),
    ):
        moss = _MossFixture(request)
        ctx = SimpleNamespace(moss=moss, turn=moss.row, text=request, current_row=lambda: moss.row)
        reply = await _h_play_bilibili_video(ctx, {"query": "", "bvid": ""})
        _check(len(moss.media_calls) == 1, f"Fallback did not execute media for {request!r}")
        _check(moss.media_calls[0]["intent"].get("query") == expected,
               f"Wrong query for {request!r}: {moss.media_calls}")
        _check((moss.row.get("media") or {}).get("autoplay") is True and "播放器" in reply,
               f"Fallback did not populate playback: {moss.row}")
    print("  [OK] empty_query_smart_video_fallback")


async def main() -> None:
    test_exact_reproduction_and_contract()
    test_all_action_categories()
    test_zero_false_positives()
    test_play_claim_and_media_filter()
    await test_engine_forced_retry_executes_handler()
    await test_engine_double_failure_is_honest()
    await test_invalid_mutation_receipt_is_honest()
    await test_empty_query_smart_video_fallback()
    print("V1020_ACTION_VERIFIER_OK")


if __name__ == "__main__":
    asyncio.run(main())
