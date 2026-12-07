"""Detect completed action claims that lack a tool receipt in this turn."""
from __future__ import annotations

from dataclasses import dataclass
from collections.abc import Awaitable, Callable, Sequence
import re
from typing import Any

from brain.registry import IDEMPOTENT_READONLY_TOOLS, tools_with_effect
from execution_guard import authoritative_failure_reply
from semantic_intent import detect_semantic_action_claim, is_semantic_action_request
from tool_result import ToolResult, tool_result_ok


@dataclass(frozen=True)
class ActionClaimViolation:
    tool_name: str
    category: str
    claim_excerpt: str
    extracted_hint: str = ""
    fallback_reply: str = ""


@dataclass(frozen=True)
class TurnActionReceipt:
    tool_name: str
    ok: bool
    summary: str
    target: str = ""
    status: str = "executed"
    allow_retry: bool = True


_TITLE = re.compile(r"《([^《》\n]{1,40})》")
_MEDIA_TOOLS = frozenset({"play_song", "play_bilibili_video"})
_ON_MISSING_RECEIPT = {
    "play_song": ("music_play", "这次没能启动音乐播放，播放器没有收到播放回执。"),
    "play_bilibili_video": ("video_play", "这次没能启动视频播放，播放器没有收到播放回执。"),
    "create_timer": ("timer_mutation", "这次没能创建提醒或闹钟，请再试一次。"),
    "cancel_timer": ("timer_mutation", "这次没能取消提醒或闹钟，请再试一次。"),
    "reschedule_timer": ("timer_mutation", "这次没能调整提醒或闹钟，请再试一次。"),
    "create_calendar_event": ("memory_note_calendar", "这次没能创建日程，请再试一次。"),
    "reschedule_calendar_event": ("memory_note_calendar", "这次没能调整日程，请再试一次。"),
    "cancel_calendar_event": ("memory_note_calendar", "这次没能取消日程，请再试一次。"),
    "save_note": ("memory_note_calendar", "这次没能保存便签，请再试一次。"),
    "manage_note": ("memory_note_calendar", "这次没能处理那条便签，请再试一次。"),
    "ingest_knowledge": ("memory_note_calendar", "这次没能把资料存入知识库，请再试一次。"),
    "save_user_memory": ("memory_note_calendar", "这次没能保存长期记忆，请再试一次。"),
    "forget_user_memory": ("memory_note_calendar", "这次没能删除那条记忆，请再试一次。"),
    "ha_control_device": ("device_control", "这次没能完成设备控制，请再试一次。"),
    "control_physical_moss": ("device_control", "这次没能完成实体设备控制，请再试一次。"),
}


def has_action_receipt(tool_name: str, result_text: object) -> bool:
    """Legacy entry point for checking a structured execution result."""
    return tool_result_ok(result_text) is True


def _playback_receipt(media: dict | None) -> bool:
    media = media or {}
    return bool(media.get("autoplay") and (media.get("selected") or {}).get("media_id"))


def detect_unverified_action_claim(
    *, user_text: str, reply_text: str, available_tools: list[dict] | set[str],
    executed_tools: list[str] | set[str], media: dict | None = None,
    receipts: list[TurnActionReceipt] | None = None,
) -> ActionClaimViolation | None:
    """Return the first high-confidence action claim without its matching receipt."""
    done = ({receipt.tool_name for receipt in receipts if receipt.ok}
            if receipts is not None else set(executed_tools))
    attempted = {receipt.tool_name for receipt in receipts} if receipts is not None else done
    if receipts is None and (media or {}).get("selected"):
        done.update(_MEDIA_TOOLS)
    note_creation = tools_with_effect(resource="notes", effect="create")
    note_mutations = tools_with_effect(resource="notes", effect="mutate")
    memory_mutations = tools_with_effect(resource="memory", effect="mutate")
    sibling_writes = (
        note_creation | note_mutations | memory_mutations
        | {"ingest_knowledge", "create_calendar_event", "reschedule_calendar_event",
           "create_timer", "reschedule_timer"}
    )
    readonly_or_recorded = bool((done & sibling_writes) or (attempted & IDEMPOTENT_READONLY_TOOLS))
    claim = detect_semantic_action_claim(
        user_text, reply_text, available_tools, done,
        protect_note_write=readonly_or_recorded,
        protect_memory_write=readonly_or_recorded,
        note_creation_tools=note_creation,
        note_mutation_tools=note_mutations,
        memory_mutation_tools=memory_mutations,
    )
    if claim is None:
        return None
    category, fallback = _ON_MISSING_RECEIPT[claim.tool_name]
    title = _TITLE.search(reply_text)
    hint = title[1].strip() if title else ""
    return ActionClaimViolation(claim.tool_name, category, claim.excerpt, hint, fallback)


def build_corrective_retry_prompt(violation: ActionClaimViolation) -> str:
    """Make one forced-tool retry explicit without treating a prior claim as proof."""
    hint = f" 目标线索：《{violation.extracted_hint}》。" if violation.extracted_hint else ""
    return (
        f"纠正上一条回复：你声称“{violation.claim_excerpt}”，但本轮没有 {violation.tool_name} 的真实执行回执。"
        f"请依据前面的用户原话立即调用 {violation.tool_name} 完成操作。{hint}"
        "只有工具成功并返回结果后才能说已完成；若仍无法执行，明确说明未完成。"
    )


async def verify_or_retry_action_claim(
    *, user_text: str, reply_text: str, available_tools: list[dict] | set[str],
    executed_tools: list[str] | set[str], history: Sequence[dict[str, Any]],
    holo_fn: Callable[..., Awaitable[str]], run_kwargs: dict[str, Any],
    media_getter: Callable[[], dict | None], clear_preview: Callable[[], None],
    enabled: bool, receipts: list[TurnActionReceipt] | None = None,
) -> tuple[str, str | None]:
    """Correct one unsupported claim; return an honest fallback on failed execution."""
    if not enabled:
        return reply_text, None
    violation = detect_unverified_action_claim(
        user_text=user_text, reply_text=reply_text, available_tools=available_tools,
        executed_tools=executed_tools, media=media_getter(), receipts=receipts,
    )
    if violation is None:
        return reply_text, None
    clear_preview()
    terminal_failure = authoritative_failure_reply(receipts, violation.tool_name)
    if terminal_failure is not None:
        return terminal_failure, violation.tool_name
    if violation.tool_name == "ingest_knowledge":
        # Ingestion can read external or local sources and make persistent changes.
        # A completion claim is never permission to synthesize an ingestion call.
        results = receipts or ()
        searched = next((receipt.summary for receipt in reversed(results)
                         if receipt.tool_name == "search_knowledge" and receipt.ok and receipt.summary.strip()), "")
        attempted_ingest = any(receipt.tool_name == "ingest_knowledge" for receipt in results)
        return (searched if searched and not attempted_ingest else violation.fallback_reply), violation.tool_name
    done_tools = {r.tool_name for r in receipts if r.ok} if receipts is not None else set(executed_tools)
    note_creation = violation.tool_name in tools_with_effect(resource="notes", effect="create")
    if not is_semantic_action_request(
        user_text, violation.tool_name, done_tools=done_tools, note_creation=note_creation,
        note_mutation_tools=tools_with_effect(resource="notes", effect="mutate") if note_creation else (),
    ):
        return violation.fallback_reply, violation.tool_name

    dispatched = False

    async def dispatch_correction(name, args):
        nonlocal dispatched
        if name != violation.tool_name or dispatched:
            return ToolResult.denied("本次纠错只能调用指定工具一次。", name)
        dispatched = True
        return await run_kwargs["dispatch"](name, args)

    receipt_start = len(receipts or ())
    retry_kwargs = {
        **run_kwargs,
        "tools": [schema for schema in run_kwargs.get("tools", ()) if schema["name"] == violation.tool_name],
        "dispatch": dispatch_correction,
        "required_tool": violation.tool_name,
        "history": [*history, {"role": "user", "content": user_text}, {"role": "assistant", "content": reply_text}],
        "text": build_corrective_retry_prompt(violation),
        "on_text": None,
        "stream_prose": False,
    }
    corrected = ""
    try:
        corrected = await holo_fn(**retry_kwargs)
    except Exception:
        pass
    media_after = media_getter() or {}
    retry_receipts = receipts[receipt_start:] if receipts is not None else ()
    receipt = next((r for r in reversed(retry_receipts) if r.tool_name == violation.tool_name and r.ok), None)
    receipt_ok = (receipt is not None if receipts is not None
                  else violation.tool_name in set(executed_tools) - done_tools)
    if violation.tool_name in _MEDIA_TOOLS:
        receipt_ok = receipt_ok and _playback_receipt(media_after)
    if not receipt_ok:
        return violation.fallback_reply, violation.tool_name
    verified_reply = receipt.summary if receipt else violation.fallback_reply
    if not corrected or (isinstance(corrected, ToolResult) and not corrected.ok):
        return verified_reply, violation.tool_name
    still_violated = not isinstance(corrected, ToolResult) and detect_unverified_action_claim(
        user_text=user_text, reply_text=corrected, available_tools=available_tools,
        executed_tools=executed_tools, media=media_after, receipts=receipts,
    )
    return (verified_reply if still_violated else corrected), violation.tool_name


def evaluate_tool_receipt(
    name: str,
    args: dict | None,
    res_text: object,
    *,
    media_state: dict | None = None,
    redact=lambda value: str(value),
) -> tuple[bool, TurnActionReceipt]:
    """Compute whether a tool call yielded a verified action receipt."""
    ok = res_text.ok if isinstance(res_text, ToolResult) else has_action_receipt(name, res_text)
    if name in _MEDIA_TOOLS:
        ok = ok and _playback_receipt(media_state)
    target = res_text.target if isinstance(res_text, ToolResult) else ""
    if not target:
        target = next((str((args or {})[key]) for key in ("entity_id", "target_name", "bvid", "title", "query", "id") if (args or {}).get(key)), "")
    status = res_text.status if isinstance(res_text, ToolResult) else ("executed" if ok else "failed")
    allow_retry = res_text.allow_retry if isinstance(res_text, ToolResult) else True
    return ok, TurnActionReceipt(name, ok, redact(str(res_text))[:120], redact(target)[:80], status=status, allow_retry=allow_retry)
