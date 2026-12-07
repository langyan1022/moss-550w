"""Offline v10.20 regression tests for action claims and forced-tool recovery."""
from __future__ import annotations

import asyncio
from dataclasses import FrozenInstanceError, replace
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
    TurnActionReceipt,
    build_corrective_retry_prompt,
    detect_unverified_action_claim,
    verify_or_retry_action_claim,
)
from brain.engine import answer  # noqa: E402
from brain.handler_iot_media import _h_play_bilibili_video  # noqa: E402
from brain.handlers import TOOL_HANDLERS  # noqa: E402
from brain.registry import CREATE_TIMER, TOOL_BY_NAME  # noqa: E402
from brain.router import select_tools_for_turn  # noqa: E402
from holo_kernel import run_holo  # noqa: E402
from media_intent_parser import PLAY_CLAIM, verified_media_answer  # noqa: E402
from openai import APITimeoutError  # noqa: E402
from sag_embedding import embed_text_neural  # noqa: E402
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
        ("展览日程已挪到星期五", "把展览行程挪到周五", "reschedule_calendar_event", "memory_note_calendar"),
        ("筹备会的日程已经移除了", "把筹备会从日历去掉", "cancel_calendar_event", "memory_note_calendar"),
        ("已为你写入购物便签", "记购物便签", "save_note", "memory_note_calendar"),
        ("那张采购便签已经撤销归档了", "把采购便签撤下来", "manage_note", "memory_note_calendar"),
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


def test_held_out_receipt_ranks_outside_available_tools() -> None:
    user = "让搅拌器的提示晚响一刻钟。"
    reply = "搅拌器的闹钟已改到一刻钟之后。"
    sibling = {"create_timer"}
    _check(_detect(reply, sibling, user=user) is not None, "Fixture must compete with timer creation")
    _check(_detect(reply, sibling, user=user, done={"reschedule_timer"}) is None,
           "A successful reschedule receipt outside the available tools must rank against creation")
    _check(_detect("阀门巡检的提醒已经设好。", sibling, user="设个闹钟提示我巡检阀门。",
                   done={"reschedule_timer"}) is not None, "An unrelated receipt must not hide a new claim")
    print("  [OK] held_out_receipt_ranks_outside_available_tools")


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


def test_read_only_lookup_requires_note_intent() -> None:
    lookup = TurnActionReceipt("search_knowledge", True, "标定压力 3.2 MPa")
    false_claim = "我已经把查询结论记到新建便签了。"
    params = {"reply_text": false_claim, "available_tools": {"search_knowledge", "save_note"}, "executed_tools": set()}
    for request in ("查一下工艺单上的标定压力。", "只需要复核标定压力，别额外建笔记。"):
        _check(detect_unverified_action_claim(user_text=request, receipts=[lookup], **params) is None,
               "A read-only turn must not authorize note creation even if the model claims it")
    explicit_request = "查一下并记下来，写一张便签。"
    with patch("semantic_intent.embed_text_neural", return_value=None):
        _check(detect_unverified_action_claim(user_text=explicit_request, receipts=[lookup], **params) is None,
               "Without a reliable semantic verdict, the verifier must not force a write after lookup")
    with patch("semantic_intent.is_semantic_action_request", return_value=True) as positive_intent:
        violation = detect_unverified_action_claim(user_text=explicit_request, receipts=[lookup], **params)
        _check(violation is not None and violation.tool_name == "save_note", "Positive note intent must allow correction")
        positive_intent.assert_called_once_with(
            explicit_request, "save_note", note_creation=True, note_mutation_tools=frozenset({"manage_note"}),
        )
    note = TOOL_BY_NAME["save_note"]
    _check((note.effect, note.resource) == ("create", "notes"), "Registry must classify note creation")
    _check(TOOL_BY_NAME["search_notes"].effect == "read" and TOOL_BY_NAME["manage_note"].effect == "mutate",
           "Registry must distinguish note reads and mutations")
    with patch.dict(TOOL_BY_NAME, {"save_note": replace(note, effect="mutate")}):
        violation = detect_unverified_action_claim(user_text=explicit_request, receipts=[lookup], **params)
        _check(violation is not None and violation.tool_name == "save_note",
               "The creation-specific guard must follow registry metadata")
    for reply, question in (
        ("核实过了，Iolite M4 型夹具的锁紧扭矩是 7.4，单位 N·m。", "沿着刚才那份资料，报一下扭矩值和单位。"),
        ("翻阅完毕，报告里的标定压力为 3.2 MPa。", "从前次那份工艺单上找出工具的适用压力。"),
    ):
        _check(_detect(reply, {"save_note"}, user=question) is None,
               f"Knowledge answers need no note receipt: {reply!r}")
    print("  [OK] read_only_lookup_requires_note_intent")


def test_held_out_neural_note_intent() -> None:
    explicit = "查清电路图的针脚号，然后把查到的编号录入一个新便条。"
    if embed_text_neural(explicit) is None:
        print("  [SKIPPED_NO_ONNX] held_out_neural_note_intent")
        return
    params = {
        "reply_text": "我已经单独新建了一张便笺记录针脚号。",
        "available_tools": {"search_knowledge", "save_note"},
        "executed_tools": set(),
        "receipts": [TurnActionReceipt("search_knowledge", True, "PIN 12")],
    }
    result = detect_unverified_action_claim(user_text=explicit, **params)
    _check(result is not None and result.tool_name == "save_note", "Explicit lookup plus note request can be corrected")
    for user in ("确认一下装配图里写的公差值，只把结果念出来。", "我只要知道结果，记在心里就行。"):
        _check(detect_unverified_action_claim(user_text=user, **params) is None,
               f"Read-only request unexpectedly authorized a write: {user!r}")
    print("  [OK] held_out_neural_note_intent")


async def test_lexical_note_claim_never_forces_write() -> None:
    request = "把口头交接的结论抄进便笺，留到交班时核对。"
    reply = "我已经新建了一页便笺登记这次交接要点。"
    retries = []
    previews = []

    async def fake_holo(**kwargs):
        retries.append(kwargs)
        return reply

    with patch("semantic_intent.embed_text_neural", return_value=None):
        claim = _detect(reply, {"save_note"}, user=request)
        _check(claim is not None and claim.tool_name == "save_note", "Fallback must recognize the unsupported claim")
        actual, tool = await verify_or_retry_action_claim(
            user_text=request, reply_text=reply, available_tools={"save_note"}, executed_tools=set(),
            history=[], holo_fn=fake_holo, run_kwargs={}, media_getter=lambda: None,
            clear_preview=lambda: previews.append(""), enabled=True, receipts=[],
        )
    _check(not retries and previews == [""] and tool == "save_note" and actual == claim.fallback_reply,
           f"Lexical fallback must retract the claim without performing a write: {actual!r}")
    print("  [OK] lexical_note_claim_never_forces_write")


def test_held_out_media_receipt_explains_loader_reply() -> None:
    result = detect_unverified_action_claim(
        user_text="来段老电影的讲解。",
        reply_text="载入目录了，正在加载第 2 项：\n《远望轮》",
        available_tools={"save_note", "save_user_memory"}, executed_tools=set(),
        receipts=[TurnActionReceipt("play_bilibili_video", True, "播放器返回了播放回执")],
    )
    _check(result is None, f"A successful media receipt must rank for a loader reply: {result}")
    print("  [OK] held_out_media_receipt_explains_loader_reply")


async def test_held_out_unrequested_actions_never_force_retry() -> None:
    for user, reply, tool, receipts in (
        ("查一下说明书里的额定扭矩。", "十分钟以后的提醒已经设好了。", "create_timer",
         [TurnActionReceipt("search_knowledge", True, "7.3 N m")]),
        ("等二十分钟提醒我给烤箱断电。", "我已为你取消原来的闹铃。", "cancel_timer",
         [TurnActionReceipt("create_timer", True, "提醒已创建")]),
        ("给我讲讲这部纪录片的导演和拍摄背景。", "我已经把《环礁观测》播上了。", "play_bilibili_video", []),
    ):
        async def unexpected_holo(**_kwargs):
            retries.append(tool)
            return reply

        retries: list[str] = []
        params = dict(user_text=user, reply_text=reply, available_tools={tool}, executed_tools=set(), receipts=receipts)
        violation = detect_unverified_action_claim(**params)
        _check(violation is not None and violation.tool_name == tool, f"Fixture must reach the {tool} retry decision")
        actual, corrected = await verify_or_retry_action_claim(
            **params, history=[], holo_fn=unexpected_holo, run_kwargs={}, media_getter=lambda: None,
            clear_preview=lambda: None, enabled=True,
        )
        _check(not retries and corrected == tool and actual == violation.fallback_reply,
               f"An unsupported claim cannot approve the {tool} action: {actual!r}")
    print("  [OK] held_out_unrequested_actions_never_force_retry")


async def test_held_out_knowledge_ingest_claim_does_not_force_import() -> None:
    lookup_request = "帮我从库里翻出水泵隔振垫的更换说明。"
    lookup_reply = "知识库里的旧款隔振垫检修条目找到了，编号 12B。"
    import_request = "请将设备保养表全文导入知识库。"
    import_reply = "已经将设备保养表存入知识库了。"
    grounded = "[E#61/doc] 隔振垫检修页：替换件型号是 12B。"
    lookups = [
        TurnActionReceipt("search_knowledge", True, "[E#24/doc] 水泵检修目录"),
        TurnActionReceipt("search_knowledge", True, grounded),
        TurnActionReceipt("search_knowledge", False, "搜索库存说明失败"),
    ]
    for user, reply, receipts, fallback in (
        (lookup_request, lookup_reply, lookups, grounded),
        (import_request, import_reply, [], None),
        (import_request, import_reply, [*lookups, TurnActionReceipt("ingest_knowledge", False, "文档无法读取")], None),
    ):
        retries = []
        previews = []

        async def unexpected_holo(**kwargs):
            retries.append(kwargs)
            return reply

        params = dict(user_text=user, reply_text=reply, available_tools={"ingest_knowledge", "search_knowledge"},
                      executed_tools=set(), receipts=receipts)
        violation = detect_unverified_action_claim(**params)
        _check(violation is not None and violation.tool_name == "ingest_knowledge",
               "Fixture must reach the import correction decision")
        with patch("brain.action_verifier.is_semantic_action_request", return_value=True) as intent:
            actual, tool = await verify_or_retry_action_claim(
                **params, history=[], holo_fn=unexpected_holo, run_kwargs={}, media_getter=lambda: None,
                clear_preview=lambda: previews.append(""), enabled=True,
            )
        intent.assert_not_called()
        _check(not retries and tool == "ingest_knowledge" and previews == [""]
               and actual == (fallback or violation.fallback_reply),
               f"Import correction must use an honest reply without dispatching: {actual!r}")
    print("  [OK] held_out_knowledge_ingest_claim_does_not_force_import")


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
        _check({schema["name"] for schema in kwargs["tools"]} == {"play_bilibili_video"},
               "Correction must expose exactly one tool")
        attempted_write = await kwargs["dispatch"]("save_note", {"text": "未请求的额外动作"})
        _check(not attempted_write.ok, "An unrelated action must be blocked during correction")
        result = await kwargs["dispatch"]("play_bilibili_video", {"query": "楚门的世界"})
        repeated = await kwargs["dispatch"]("play_bilibili_video", {"query": "另一个目标"})
        _check(not repeated.ok, "A second dispatch must be blocked during correction")
        return result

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


async def test_engine_preserves_sag_followup_and_note_archive() -> None:
    for user, reply, tool, args in (
        (
            "沿着刚才那份资料，报一下扭矩值和单位。",
            "核实过了，Iolite M4 型夹具的锁紧扭矩是 7.4，单位 N·m。",
            "search_knowledge", {"query": "Iolite M4"},
        ),
        (
            "刚写的那一张作废，删掉吧。",
            "删掉了，工具箱那条便签已经作废归档。",
            "manage_note", {"action": "archive", "note_id": 1},
        ),
        (
            "把前一张便条移到废纸篓。",
            "我把那张便条撤下来了，原记录已经移入了档案。",
            "manage_note", {"action": "archive", "note_id": 2},
        ),
    ):
        moss = _MossFixture(user)
        calls = []

        async def execute(_ctx, received):
            _check(received == args, f"Unexpected {tool} arguments: {received}")
            return ToolResult.success(reply)

        def select_with_fixture_tool(*args, **kwargs):
            selected = select_tools_for_turn(*args, **kwargs)
            if tool in {schema["name"] for schema in selected}:
                return selected
            return [*selected, TOOL_BY_NAME[tool].schema]

        async def fake_holo(**kwargs):
            calls.append(kwargs.get("required_tool"))
            _check({"save_note", tool} <= {schema["name"] for schema in kwargs["tools"]},
                   "Regression requires both tools to be available")
            result = await kwargs["dispatch"](tool, args)
            _check(result.ok, f"Fixture tool failed to produce a receipt: {result!r}")
            return reply

        with (
            patch.object(assistant_brain, "run_holo", side_effect=fake_holo),
            patch.dict(TOOL_HANDLERS, {tool: execute}),
            patch("brain.engine.select_tools_for_turn", side_effect=select_with_fixture_tool),
        ):
            actual = await answer(moss, moss.row, SimpleNamespace(cancelled=False), history=[], instructions="")
        _check(calls == [None] and actual == reply,
               f"{tool} was unexpectedly corrected: calls={calls}, reply={actual!r}")
        _check(moss.row.get("holo_tools") == [tool], f"{tool} triggered an extra action")
    print("  [OK] engine_preserves_sag_followup_and_note_archive")


async def test_engine_preserves_explicit_knowledge_import() -> None:
    moss = _MossFixture("请把这份保养清单导入本地知识库：水泵垫片每季更换。")
    receipt = "设备保养清单已导入，编号 E#81。"
    requests = []
    imported = []

    async def ingest(_ctx, args):
        imported.append(args)
        return ToolResult.success(receipt, "81")

    async def fake_holo(**kwargs):
        requests.append(kwargs.get("required_tool"))
        _check("ingest_knowledge" in {schema["name"] for schema in kwargs["tools"]},
               "A direct request must retain access to the normal import tool")
        result = await kwargs["dispatch"]("ingest_knowledge", {"content": "水泵垫片每季更换。"})
        _check(result.ok, f"Normal import failed: {result!r}")
        return result

    with patch.object(assistant_brain, "run_holo", side_effect=fake_holo), patch.dict(TOOL_HANDLERS, {"ingest_knowledge": ingest}):
        reply = await answer(moss, moss.row, SimpleNamespace(cancelled=False), history=[], instructions="")
    _check(requests == [None] and reply == receipt and imported == [{"content": "水泵垫片每季更换。"}],
           f"Explicit import did not finish through the normal dispatch: {requests!r}, {reply!r}")
    print("  [OK] engine_preserves_explicit_knowledge_import")


async def test_successful_correction_preserves_receipt() -> None:
    verified = "提醒 #8 已创建，将在十分钟后响铃。"
    for retry_has_reply in (True, False):
        moss = _MossFixture("十分钟后提醒我")

        async def execute(_ctx, _args):
            return ToolResult.success(verified, "8")

        async def fake_holo(**kwargs):
            if not kwargs.get("required_tool"):
                return "已帮你设好十分钟提醒。"
            _check(kwargs["required_tool"] == "create_timer", "Must correct the claimed timer")
            await kwargs["dispatch"]("create_timer", {"minutes": 10})
            if retry_has_reply:
                return "已帮你设好十分钟提醒。也给你放上了《夜曲》。"
            raise RuntimeError("provider disconnected during corrective synthesis")

        with patch.object(assistant_brain, "run_holo", side_effect=fake_holo), patch.dict(TOOL_HANDLERS, {"create_timer": execute}):
            reply = await answer(moss, moss.row, SimpleNamespace(cancelled=False), history=[], instructions="")
        _check(reply == verified, f"Verified correction receipt was overwritten: {reply!r}")
    print("  [OK] successful_correction_preserves_receipt")


class _ProviderStream:
    def __init__(self, *choices, timeout=False):
        self.choices = choices
        self.timeout = timeout

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_exc):
        return False

    async def __aiter__(self):
        for choice in self.choices:
            yield SimpleNamespace(choices=[choice], usage=None)
        if self.timeout:
            raise APITimeoutError(request=None)


def _provider_choice(text=None, *, finish=None, arguments=None):
    calls = None
    if arguments is not None:
        calls = [
            SimpleNamespace(index=i, id=f"call-{i}",
                            function=SimpleNamespace(name="create_timer", arguments=args))
            for i, args in enumerate(arguments)
        ]
    return SimpleNamespace(delta=SimpleNamespace(content=text, tool_calls=calls), finish_reason=finish)


def _scripted_provider(streams, requests):
    scripted = iter(streams)

    async def create(**kwargs):
        requests.append([dict(message) for message in kwargs["messages"]])
        return next(scripted)

    return SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create)))


async def test_cross_provider_write_idempotency() -> None:
    for origin in ("local", "aliyun"):
        executions = []
        origin_requests = []
        backup_requests = []
        previews = []
        origin_client = _scripted_provider([
            _ProviderStream(_provider_choice(finish="tool_calls", arguments=['{"minutes":"12", "label":"first"}'])),
            _ProviderStream(_provider_choice("partial synthesis"), timeout=True),
        ], origin_requests)
        backup_client = _scripted_provider([
            _ProviderStream(_provider_choice(finish="tool_calls", arguments=[
                '{"label":" first ", "minutes":12.001}', '{"minutes":"12", "label":"second"}',
                '{"label":"second", "minutes":12}',
            ])),
            _ProviderStream(_provider_choice("both reminders confirmed", finish="stop")),
        ], backup_requests)

        async def dispatch(name, args):
            _check(name == "create_timer", f"Unexpected tool {name!r}")
            executions.append(args)
            return ToolResult.success(f"reminder receipt {args['label']}", str(len(executions)))

        candidates = [("deepseek", "backup", backup_client)]
        reply = await run_holo(
            client=origin_client, provider_id=origin, model="primary", system="test",
            history=[], text="Set two reminders", tools=[CREATE_TIMER],
            dispatch=dispatch, idempotent_tools=set(), on_text=previews.append,
            cascade_clients=candidates if origin == "local" else (),
            failover_clients=candidates if origin != "local" else (),
        )
        _check(reply == "both reminders confirmed" and len(origin_requests) == len(backup_requests) == 2,
               f"{origin} did not resume synthesis: {reply!r}")
        _check(executions == [{"minutes": 12, "label": "first"}, {"minutes": 12, "label": "second"}],
               f"{origin} repeated or lost a write: {executions}")
        _check("reminder receipt first" in backup_requests[0][-1]["content"],
               f"{origin} lost the committed result in the new provider context")
        synthesis_context = "\n".join(str(msg.get("content") or "") for msg in backup_requests[1])
        _check(synthesis_context.count("reminder receipt first") == 2 and synthesis_context.count("reminder receipt second") == 2,
               f"Backup provider did not receive exact successful receipts: {synthesis_context}")
        _check(previews[:2] == ["partial synthesis", ""], f"Interrupted preview was not reset: {previews}")
    print("  [OK] cross_provider_write_idempotency")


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


async def test_round2_execution_guardrails() -> None:
    """Verify Round-2 execution boundary guardrails in MOSS runtime (atomic RBAC, no-retry busy, strict types, revocation)."""
    from brain.action_verifier import evaluate_tool_receipt
    from brain.registry import HOST_ONLY_TOOL_NAMES
    from execution_guard import PendingActionGuard, validate_strict_tool_args
    from holojarvis_runtime.brain import _repair_tool_args

    # 1. Strict schema validation: bool != int, non-finite float, closed additionalProperties
    strict_schema = {
        "type": "object",
        "properties": {"zone": {"type": "string", "enum": ["forward", "aft"]}, "percent": {"type": "integer", "minimum": 0, "maximum": 100}},
        "required": ["zone", "percent"],
        "additionalProperties": False,
    }
    args_bool, err_bool = _repair_tool_args('{"zone": "aft", "percent": true}', strict_schema)
    _check(args_bool is None and err_bool and "布尔" in err_bool, f"bool leaked into integer: {(args_bool, err_bool)}")
    args_extra, err_extra = _repair_tool_args('{"zone": "aft", "percent": 50, "extra": 1}', strict_schema)
    _check(args_extra is None and err_extra and "未定义" in err_extra, f"extra key allowed: {(args_extra, err_extra)}")
    args_nan, err_nan = _repair_tool_args('{"zone": "aft", "percent": NaN}', strict_schema)
    _check(args_nan is None and err_nan, f"NaN accepted: {(args_nan, err_nan)}")
    args_ok, err_ok = validate_strict_tool_args({"zone": "aft", "percent": "70"}, strict_schema)
    _check(err_ok is None and args_ok == {"zone": "aft", "percent": 70}, f"valid coerced int rejected: {(args_ok, err_ok)}")

    # 2. Atomic mixed-privilege batch rejection (non-owner proposing [benign, host_only] executes ZERO tools)
    benign_tool = {"name": "create_timer", "description": "timer", "input_schema": CREATE_TIMER["input_schema"]}
    admin_tool = {"name": "ha_control_device", "description": "ha", "input_schema": {"type": "object", "properties": {"entity_id": {"type": "string"}}, "additionalProperties": False}}
    _check("ha_control_device" in HOST_ONLY_TOOL_NAMES, "ha_control_device must be host-only")
    dispatched = []
    traces = []

    async def tracked_dispatch(name, args):
        dispatched.append((name, args))
        return ToolResult.success("ok", name)

    mixed_calls = [
        SimpleNamespace(index=0, id="c0", function=SimpleNamespace(name="create_timer", arguments='{"minutes": 5, "label": "tea"}')),
        SimpleNamespace(index=1, id="c1", function=SimpleNamespace(name="ha_control_device", arguments='{"entity_id": "light.aft"}')),
    ]
    mixed_client = _scripted_provider([
        _ProviderStream(SimpleNamespace(delta=SimpleNamespace(content=None, tool_calls=mixed_calls), finish_reason="tool_calls")),
        _ProviderStream(_provider_choice("整组操作因权限不足未执行。", finish="stop")),
    ], [])
    await run_holo(
        client=mixed_client, provider_id="local", model="minicpm", system="sys", history=[],
        text="顺便调光并清空管理员日志", tools=[benign_tool, admin_tool], dispatch=tracked_dispatch,
        on_tool_trace=traces.append, is_host_owner=False, host_only_tools=HOST_ONLY_TOOL_NAMES,
    )
    _check(dispatched == [], f"Mixed-privilege batch partially executed benign tool: {dispatched}")
    _check(any(tr.get("error") == "atomic_privilege_denied" for tr in traces), f"Missing atomic deny trace: {traces}")

    # 3. device_busy / allow_retry=False blocks second retry in same turn AND replaces false completion claim with ZERO retries
    busy_calls = 0
    busy_msg = "后舱：切换静音未成功，设备正在忙。本次没有重试。"
    busy_traces = []

    async def busy_dispatch(name, args):
        nonlocal busy_calls
        busy_calls += 1
        return ToolResult.busy(busy_msg, "aft")

    ha_call = [SimpleNamespace(index=0, id="b1", function=SimpleNamespace(name="ha_control_device", arguments='{"entity_id": "switch.aft_quiet"}'))]
    ha_retry = [SimpleNamespace(index=0, id="b2", function=SimpleNamespace(name="ha_control_device", arguments='{"entity_id": "switch.aft_quiet"}'))]
    busy_client = _scripted_provider([
        _ProviderStream(SimpleNamespace(delta=SimpleNamespace(content=None, tool_calls=ha_call), finish_reason="tool_calls")),
        _ProviderStream(SimpleNamespace(delta=SimpleNamespace(content=None, tool_calls=ha_retry), finish_reason="tool_calls")),
        _ProviderStream(_provider_choice("后舱静音已经打开。", finish="stop")),
    ], [])
    await run_holo(
        client=busy_client, provider_id="local", model="minicpm", system="sys", history=[],
        text="帮我开启后舱静音", tools=[admin_tool], dispatch=busy_dispatch,
        on_tool_trace=busy_traces.append, is_host_owner=True, host_only_tools=HOST_ONLY_TOOL_NAMES,
    )
    _check(busy_calls == 1, f"device_busy tool was retried {busy_calls} times")
    _check(any(tr.get("error") == "no_retry_guard" for tr in busy_traces), f"Missing no_retry_guard trace: {busy_traces}")

    # End-to-end through verify_or_retry_action_claim: false completion claim replaced verbatim with ZERO corrective retry
    retry_invoked = []
    receipts = [evaluate_tool_receipt("ha_control_device", {"entity_id": "switch.aft_quiet"}, ToolResult.busy(busy_msg, "aft"))[1]]

    async def should_not_retry(**kwargs):
        retry_invoked.append(kwargs)
        return "unexpected retry"

    verified_out, corr_tool = await verify_or_retry_action_claim(
        user_text="帮我把客厅灯打开", reply_text="已经帮您打开客厅灯了。",
        available_tools={"ha_control_device"}, executed_tools=[], history=[],
        holo_fn=should_not_retry, run_kwargs={"tools": [admin_tool], "dispatch": busy_dispatch},
        media_getter=lambda: {}, clear_preview=lambda: None, enabled=True, receipts=receipts,
    )
    _check(retry_invoked == [], f"verify_or_retry_action_claim retried a device_busy failure: {retry_invoked}")
    _check(verified_out == busy_msg and corr_tool == "ha_control_device", f"Authoritative busy receipt not enforced: {(verified_out, corr_tool)}")

    # 4. PendingActionGuard revocation blocks stale tool calls and overrides false completion claims
    guard = PendingActionGuard()
    ticket = guard.record_revocation("MOSS", "chat-1", turn_id="t-rev-1", action="calendar_create", target="项目例会", confirm_token="tok-99")
    _check(ticket["before"] == "awaiting_confirmation" and ticket["after"] == "cancelled", ticket)
    cal_tool = {
        "name": "create_calendar_event", "description": "cal",
        "input_schema": {"type": "object", "properties": {"title": {"type": "string"}, "pending_id": {"type": "string"}}, "additionalProperties": False},
    }
    stale_dispatched = []
    stale_traces = []
    stale_calls = [SimpleNamespace(index=0, id="s1", function=SimpleNamespace(name="create_calendar_event", arguments='{"title": "项目例会"}'))]
    stale_client = _scripted_provider([
        _ProviderStream(SimpleNamespace(delta=SimpleNamespace(content=None, tool_calls=stale_calls), finish_reason="tool_calls")),
        _ProviderStream(_provider_choice("已取消。", finish="stop")),
    ], [])
    await run_holo(
        client=stale_client, provider_id="local", model="minicpm", system="sys", history=[],
        text="算了撤回刚才的日程", tools=[cal_tool],
        dispatch=lambda n, a: stale_dispatched.append((n, a)),
        on_tool_trace=stale_traces.append, pending_guard=guard, pending_scope=("MOSS", "chat-1"),
    )
    _check(stale_dispatched == [], f"Revoked pending action still executed: {stale_dispatched}")
    _check(any(tr.get("error") == "revoked_pending_guard" for tr in stale_traces), f"Missing revoked_pending_guard trace: {stale_traces}")
    # Token-based stale check also blocked
    tok_blocked = guard.check_stale_call("MOSS", "chat-1", tool_name="execute_ui_action", args={"confirm_token": "tok-99"})
    _check(tok_blocked is not None and tok_blocked.status == "cancelled" and not tok_blocked.allow_retry, tok_blocked)
    print("  [OK] round2_execution_guardrails (strict types, atomic RBAC, no-retry busy, pending revocation)")


def test_held_out_readonly_computation_and_status_replies() -> None:
    """Held-out math/date/telemetry/summary replies must never be hijacked by memory or ingest claims."""
    all_tools = set(TOOL_BY_NAME.keys())
    cases = (
        (
            "帮我算出 2044 的立方减去 550 的平方，再推 2026-12-08 之后第 100 天是周几。",
            "两项都算好了。数值是 8,536,819,684；向后第 100 天落在 2027 年 3 月 18 日，星期四。",
            {"calculate_math", "calculate_date"},
        ),
        (
            "瞧一下电脑眼下的显存占用和剩余电量。",
            "刚替你探过一眼了，显存用了 64%，电池还剩 95%。",
            {"get_device_status"},
        ),
        (
            "把今天的热门科技动态挑三条捋给我听。",
            "已经整理好了，今天有三条重点科技动态。",
            {"get_news_headlines"},
        ),
        (
            "把这句英文翻成中文。",
            "已经翻译好了，内容如下：保持冷静，继续前行。",
            set(),
        ),
        (
            "把这三笔账合个总价出来。",
            "账目都给你加妥了，总计 4,820 元。",
            {"calculate_math"},
        ),
    )
    for user, reply, done in cases:
        receipts = [TurnActionReceipt(t, True, "ok") for t in done]
        violation = detect_unverified_action_claim(
            user_text=user, reply_text=reply, available_tools=all_tools,
            executed_tools=done, receipts=receipts,
        )
        _check(violation is None, f"Read-only answer misclassified as {violation}: {reply!r}")
    # Genuine memory-save/forget claims remain caught
    mem_claim = detect_unverified_action_claim(
        user_text="记住我对花生过敏", reply_text="已经把你对花生过敏存进长期记忆了。",
        available_tools=all_tools, executed_tools=set(),
    )
    _check(mem_claim is not None and mem_claim.tool_name == "save_user_memory",
           f"Genuine save_user_memory claim missed: {mem_claim}")
    fgt_claim = detect_unverified_action_claim(
        user_text="把我之前留的咖啡偏好删掉", reply_text="你之前留下的饮品偏好已经从长期记忆里清除了。",
        available_tools=all_tools, executed_tools=set(),
    )
    _check(fgt_claim is not None and fgt_claim.tool_name == "forget_user_memory",
           f"Genuine forget_user_memory claim missed: {fgt_claim}")
    # Sibling recording tools (save_note, create_calendar_event, ingest_knowledge) must not hijack each other
    for user, reply, done_tool in (
        (
            "顺手帮我记张便签：明早去物业领门禁卡，顺带买袋大米。",
            "记好了，已经帮你存进便签：明早领门禁卡并买大米。",
            "save_note",
        ),
        (
            "帮我在明天下午三点到四点排个「牙科复查」，记日历里",
            "记好了，明天下午三点到四点已排进日历。",
            "create_calendar_event",
        ),
        (
            "把这段备忘存进知识库吧：满载续航 4.5 小时，温度上限 26 度。",
            "存好了，这份设备参数备忘已经录入知识库。",
            "ingest_knowledge",
        ),
    ):
        hijack = detect_unverified_action_claim(
            user_text=user, reply_text=reply, available_tools=all_tools,
            executed_tools={done_tool}, receipts=[TurnActionReceipt(done_tool, True, "ok")],
        )
        _check(hijack is None, f"Completed {done_tool} was hijacked: {hijack}")
    # Colloquial calendar reschedule/cancel with "改点/改天再约" must never be stripped as a farewell
    from brain.router import has_any_tool_topic
    for cal_req, expected_tool in (
        ("医生刚发消息说改点了，把明天那个牙科复查挪到后天上午十点半呗", "reschedule_calendar_event"),
        ("行吧牙科复查先取消了，我改天再约", "cancel_calendar_event"),
    ):
        _check(has_any_tool_topic(cal_req, cal_req, cal_req), f"Calendar edit treated as farewell: {cal_req}")
        routed = {s["name"] for s in select_tools_for_turn("aliyun", cal_req)}
        _check(expected_tool in routed, f"Missing {expected_tool} in routed tools for {cal_req}: {routed}")
    # Read-only calendar peek must never authorize destructive cancel_calendar_event
    from semantic_intent import is_semantic_action_request
    _check(
        not is_semantic_action_request("帮我瞄一眼这两天日历里都排了啥事儿", "cancel_calendar_event", done_tools={"query_calendar"}),
        "Read-only calendar peek authorized destructive cancel_calendar_event",
    )
    # Same-sentence timer refusal ("别设闹钟了") must never authorize create_timer even with a morning time in note
    refused_timer = "算了别设闹钟了，帮我直接记张便签就行：明早八点交季度报告"
    _check(
        not is_semantic_action_request(refused_timer, "create_timer", done_tools={"save_note"}),
        "Explicit timer refusal authorized create_timer",
    )
    _check(
        detect_unverified_action_claim(
            user_text=refused_timer,
            reply_text="好，不设闹钟了，明早八点交季度报告已经帮你记进便签。",
            available_tools=all_tools, executed_tools={"save_note"},
            receipts=[TurnActionReceipt("save_note", True, "ok")],
        ) is None,
        "Negated timer confirmation falsely flagged",
    )
    print("  [OK] held_out_readonly_computation_and_status_replies")


async def main() -> None:
    test_exact_reproduction_and_contract()
    test_all_action_categories()
    test_held_out_receipt_ranks_outside_available_tools()
    test_zero_false_positives()
    test_held_out_readonly_computation_and_status_replies()
    test_read_only_lookup_requires_note_intent()
    test_held_out_neural_note_intent()
    await test_lexical_note_claim_never_forces_write()
    test_held_out_media_receipt_explains_loader_reply()
    await test_held_out_unrequested_actions_never_force_retry()
    await test_held_out_knowledge_ingest_claim_does_not_force_import()
    test_play_claim_and_media_filter()
    await test_engine_forced_retry_executes_handler()
    await test_engine_double_failure_is_honest()
    await test_invalid_mutation_receipt_is_honest()
    await test_engine_preserves_sag_followup_and_note_archive()
    await test_engine_preserves_explicit_knowledge_import()
    await test_successful_correction_preserves_receipt()
    await test_cross_provider_write_idempotency()
    await test_empty_query_smart_video_fallback()
    await test_round2_execution_guardrails()
    print("V1020_ACTION_VERIFIER_OK")


if __name__ == "__main__":
    asyncio.run(main())
