"""Detect completed action claims that lack a tool receipt in this turn."""
from __future__ import annotations

from dataclasses import dataclass
from collections.abc import Awaitable, Callable, Sequence
import re
from typing import Any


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


_TITLE = re.compile(r"《([^《》\n]{1,40})》")
_VIDEO_TOPIC = re.compile(r"视频|电影|film|movie|纪录片|动漫|动画|番剧|vlog|B\s*站|哔哩哔哩|片子|影片|解说", re.I)
_PLAYBACK_CLAIM = re.compile(
    r"给你(?:放|播)(?:上了|了)|给你打开了|帮你(?:放|播)上(?:了)?|帮你打开了|"
    r"(?:给你)?安排上了[，, ]?《|已经放上|已(?:经)?为你播放|已为你打开|"
    r"正在播放|开始放了|放起来了|播起来了|开播了|"
    r"(?:点开|加载|载入)了《|已在\s*B\s*站找到.{0,18}视频|"
    r"正在加载第\s*\d+\s*个|已切换到第\s*\d+\s*个视频",
    re.I,
)
_PREFIX_BLOCK = re.compile(
    r"没(?:有|能|法|找到)?|未曾|并未|尚未|还没|暂未|无法|不能|不会|"
    r"不可能|不是|别|不要|禁止|切勿|如果|假如|假设|要是|比如|例如|"
    r"举例|可能|也许|是否|能否|能不能|要不要|要我|需要我|你可以|"
    r"推荐|建议|请问|怎么|为什么|所谓|声称|说|回复是|示例|例子|表述|描述|写着|写成"
)
_CLAUSE_BREAK = "，,。；;！!？?\n"
_ACTION_RECEIPTS = {
    "create_timer": re.compile(r"^已设置\s+\d+\s*号提醒"),
    "cancel_timer": re.compile(r"^(?:已取消(?:全部|\s+\d+)|\d+\s*号提醒已取消)"),
    "reschedule_timer": re.compile(r"^已改期\s+\d+\s*号提醒"),
    "create_calendar_event": re.compile(r"^本机日历已保存并核对"),
    "save_note": re.compile(r"^已记入本机便签"),
    "save_user_memory": re.compile(r"^(?:已写入长期记忆|已更新长期记忆|长期记忆已存在)"),
    "forget_user_memory": re.compile(r"^已从长期记忆和知识库彻底删除"),
    "ha_control_device": re.compile(r"^已执行 Home Assistant 指令"),
    "control_physical_moss": re.compile(r"^已向实体 550W 协议桥.+下发第"),
}
_CLAIM_RULES = (
    ("create_timer", "timer_mutation", r"已(?:经)?(?:帮你|为你|给你)?(?:设好|定好|创建|加上|安排好)[^。！？!?；;\n]{0,10}(?:提醒|闹钟|倒计时)", "这次没能创建提醒或闹钟，请再试一次。"),
    ("cancel_timer", "timer_mutation", r"已(?:经)?(?:帮你|为你|给你)?(?:取消|删掉|删除)[^。！？!?；;\n]{0,10}(?:提醒|闹钟|倒计时)", "这次没能取消提醒或闹钟，请再试一次。"),
    ("reschedule_timer", "timer_mutation", r"已(?:经)?(?:帮你|为你|给你)?(?:推迟|延后|改期|调整)[^。！？!?；;\n]{0,10}(?:提醒|闹钟|倒计时)", "这次没能调整提醒或闹钟，请再试一次。"),
    ("create_calendar_event", "memory_note_calendar", r"已(?:经)?(?:帮你|为你|给你)?(?:记入|写入|添加|创建|安排进)[^。！？!?；;\n]{0,10}(?:日程|日历)", "这次没能创建日程，请再试一次。"),
    ("save_note", "memory_note_calendar", r"已(?:经)?(?:帮你|为你|给你)?(?:记入|写入|存进|保存到|记进)[^。！？!?；;\n]{0,8}(?:便签|备忘)", "这次没能保存便签，请再试一次。"),
    ("save_user_memory", "memory_note_calendar", r"已(?:经)?(?:帮你|为你|给你)?(?:存入|写入|记录到)[^。！？!?；;\n]{0,8}长期记忆", "这次没能保存长期记忆，请再试一次。"),
    ("forget_user_memory", "memory_note_calendar", r"已(?:经)?(?:帮你|为你|给你)?(?:忘掉|删掉|删除|清除)[^。！？!?；;\n]{0,8}(?:这条|该)?记忆", "这次没能删除那条记忆，请再试一次。"),
    ("ha_control_device", "device_control",
     r"已(?:经)?(?:帮你|为你|给你)?(?:"
     r"(?:打开|开启|关掉|关闭|调到|调暗|调亮)[^。！？!?；;\n]{0,10}(?:灯|台灯|主灯|空调|风扇|窗帘|插座|开关)|"
     r"(?:把|将)[^，,。！？!?；;\n]{0,10}(?:灯|空调|风扇|窗帘|插座|开关)\s*(?:打开|开启|开了|关掉|关闭|关了|熄了|调到|调暗|调亮))",
     "这次没能完成设备控制，请再试一次。"),
    ("control_physical_moss", "device_control",
     r"已(?:经)?(?:帮你|为你|给你)?(?:"
     r"(?:转动|抬头|点头|摇头|切换|点亮)[^。！？!?；;\n]{0,10}(?:云台|舵机|镜头|红眼|机箱灯|实体小屏)|"
     r"(?:让|把|将)[^，,。！？!?；;\n]{0,10}(?:实体镜头|云台|舵机|红眼|机箱灯|实体小屏)\s*(?:转动|抬头|点头|摇头|切换|点亮))",
     "这次没能完成实体设备控制，请再试一次。"),
)
_COMPILED_RULES = tuple((tool, category, re.compile(pattern), fallback) for tool, category, pattern, fallback in _CLAIM_RULES)


def _is_asserted(reply: str, match: re.Match[str]) -> bool:
    """Reject quoted, negated, hypothetical, and interrogative uses of a phrase."""
    before = reply[:match.start()]
    if any(before.rfind(opening) > before.rfind(closing) for opening, closing in (("“", "”"), ("「", "」"), ("『", "』"))):
        return False
    if any(before.count(mark) % 2 for mark in ('"', "'", "`")):
        return False
    clause_start = max((before.rfind(mark) for mark in _CLAUSE_BREAK), default=-1) + 1
    if _PREFIX_BLOCK.search(reply[clause_start:match.start()]):
        return False
    next_break = min((pos for mark in _CLAUSE_BREAK if (pos := reply.find(mark, match.end())) >= 0), default=len(reply))
    if next_break < len(reply) and reply[next_break] in "？?":
        return False
    if re.search(r"(?:吗|么|了没|没有)$", reply[match.end():next_break].rstrip()):
        return False
    return True


def _violation(tool: str, category: str, match: re.Match[str], reply: str, fallback: str) -> ActionClaimViolation:
    title = _TITLE.search(reply)
    return ActionClaimViolation(tool, category, match.group(0).strip()[:48], title.group(1).strip() if title else "", fallback)


def has_action_receipt(tool_name: str, result_text: str) -> bool:
    """Require a mutation receipt, not merely a handler's validation message."""
    pattern = _ACTION_RECEIPTS.get(tool_name)
    return pattern is None or bool(pattern.search(result_text.strip()))


def detect_unverified_action_claim(
    *, user_text: str, reply_text: str, available_tools: list[dict] | set[str],
    executed_tools: list[str] | set[str], media: dict | None = None,
    receipts: list[TurnActionReceipt] | None = None,
) -> ActionClaimViolation | None:
    """Return the first high-confidence action claim without its matching receipt."""
    avail = set(available_tools) if isinstance(available_tools, set) else {t["name"] for t in available_tools if isinstance(t, dict) and t.get("name")}
    done = ({receipt.tool_name for receipt in receipts if receipt.ok}
            if receipts is not None else set(executed_tools))
    if not reply_text or not avail:
        return None

    video_topic = bool(_VIDEO_TOPIC.search(f"{user_text or ''}\n{reply_text}"))
    if receipts is not None or not (media or {}).get("selected"):
        for match in _PLAYBACK_CLAIM.finditer(reply_text):
            if not _is_asserted(reply_text, match):
                continue
            if "play_bilibili_video" in avail and "play_bilibili_video" not in done and (video_topic or "play_song" not in avail):
                return _violation("play_bilibili_video", "video_play", match, reply_text, "这次没能启动视频播放，播放器没有收到播放回执。")
            if "play_song" in avail and "play_song" not in done and (not video_topic or "play_bilibili_video" not in avail):
                return _violation("play_song", "music_play", match, reply_text, "这次没能启动音乐播放，播放器没有收到播放回执。")

    for tool, category, pattern, fallback in _COMPILED_RULES:
        if tool in avail and tool not in done:
            for match in pattern.finditer(reply_text):
                if _is_asserted(reply_text, match):
                    return _violation(tool, category, match, reply_text, fallback)
    return None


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
    retry_kwargs = {
        **run_kwargs,
        "required_tool": violation.tool_name,
        "history": [*history, {"role": "user", "content": user_text}, {"role": "assistant", "content": reply_text}],
        "text": build_corrective_retry_prompt(violation),
        "on_text": None,
        "stream_prose": False,
    }
    try:
        corrected = await holo_fn(**retry_kwargs)
    except Exception:
        return violation.fallback_reply, violation.tool_name
    media_after = media_getter() or {}
    receipt_ok = (any(r.tool_name == violation.tool_name and r.ok for r in receipts)
                  if receipts is not None else violation.tool_name in executed_tools)
    if violation.category in {"video_play", "music_play"}:
        receipt_ok = receipt_ok and bool(media_after.get("selected") and media_after.get("autoplay"))
    still_violated = detect_unverified_action_claim(
        user_text=user_text, reply_text=corrected, available_tools=available_tools,
        executed_tools=executed_tools, media=media_after, receipts=receipts,
    )
    return (corrected if receipt_ok and still_violated is None else violation.fallback_reply), violation.tool_name


_SOFT_ERROR_PREFIXES = (
    "提示：", "当前为非管理员", "安全策略", "args_json ", "调用或查看 MCP", "mode=call ",
    "需要指定", "参数无效", "执行失败：", "未找到名为", "未知的", "不支持",
)


def evaluate_tool_receipt(
    name: str,
    args: dict | None,
    res_text: object,
    *,
    media_state: dict | None = None,
    redact=lambda value: str(value),
) -> tuple[bool, TurnActionReceipt]:
    """Compute whether a tool call yielded a verified action receipt."""
    stripped = res_text.lstrip() if isinstance(res_text, str) else ""
    soft_failed = bool(isinstance(res_text, str) and (stripped.startswith(_SOFT_ERROR_PREFIXES) or "MCP 未能完成这次请求" in stripped))
    ok = not soft_failed and has_action_receipt(name, res_text if isinstance(res_text, str) else "")
    if name in {"play_song", "play_bilibili_video"}:
        media = media_state or {}
        ok = ok and bool(media.get("autoplay") and (media.get("selected") or {}).get("media_id"))
    target = next((str((args or {}).get(k)) for k in ("entity_id", "target_name", "bvid", "title", "query", "id") if (args or {}).get(k)), "")
    return ok, TurnActionReceipt(name, bool(ok), redact(str(res_text))[:120], redact(target)[:80])
