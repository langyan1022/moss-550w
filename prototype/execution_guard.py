"""Authoritative execution guardrails for tool calls, mixed-privilege batches, and pending revocations.

Pure leaf module: ZERO imports from ``brain.*``, ``core``, or ``serve``.
Consolidates Round-2 local-LLM execution boundary contracts into MOSS runtime:
  1. Strict JSON-schema argument validation (bool != int, finite numbers, closed schemas).
  2. Atomic mixed-privilege batch rejection (zero partial execution of benign sibling calls).
  3. Non-retryable structured receipt enforcement (device_busy / denied / cancelled / awaiting_confirmation).
  4. Pending-action revocation guard (awaiting_confirmation -> cancelled, stale-call blocking).
"""
from __future__ import annotations

from collections import OrderedDict
from collections.abc import Sequence, Set as AbstractSet
import math
import re
from time import monotonic
from typing import Any

from tool_result import NON_RETRYABLE_TOOL_STATUSES, ToolResult

PENDING_REVOCATION_TTL_SECONDS = 300.0
PENDING_REVOCATION_LIMIT = 32
_INT_STR_RE = re.compile(r"-?\d+")
_NUM_STR_RE = re.compile(r"-?\d+(?:\.\d+)?")
_PENDING_ACTION_TO_TOOLS: dict[str, frozenset[str]] = {
    "calendar_create": frozenset({"create_calendar_event"}),
    "calendar_reschedule": frozenset({"reschedule_calendar_event"}),
    "calendar_cancel": frozenset({"cancel_calendar_event"}),
    "save_draft": frozenset({"save_draft"}),
    "organize_file": frozenset({"organize_file"}),
    "ui_action": frozenset({"execute_ui_action"}),
}


def is_non_retryable_result(value: object) -> bool:
    """Return True when a structured ToolResult forbids further automatic or model retries."""
    return isinstance(value, ToolResult) and (value.allow_retry is False or value.status in NON_RETRYABLE_TOOL_STATUSES)


def validate_strict_tool_args(parsed: dict[str, Any], schema: dict[str, Any] | None) -> tuple[dict[str, Any] | None, str | None]:
    """Validate and safely coerce tool arguments without violating strict JSON Schema types."""
    if not isinstance(schema, dict):
        return parsed, None
    props = schema.get("properties") if isinstance(schema.get("properties"), dict) else {}
    if schema.get("additionalProperties") is False:
        extra = [key for key in parsed if key not in props]
        if extra:
            return None, f"包含未定义的参数：{', '.join(extra)}"

    for key, prop in props.items():
        if key not in parsed or not isinstance(prop, dict) or parsed[key] is None:
            continue
        val, ptype = parsed[key], prop.get("type")
        if ptype == "integer":
            if isinstance(val, bool):
                return None, f"参数 {key} 需要整数，不能传入布尔值"
            if isinstance(val, str) and _INT_STR_RE.fullmatch(val.strip()):
                parsed[key] = int(val.strip())
            elif isinstance(val, float) and math.isfinite(val) and val.is_integer():
                parsed[key] = int(val)
            elif not isinstance(val, int):
                return None, f"参数 {key} 需要整数"
        elif ptype == "number":
            if isinstance(val, bool):
                return None, f"参数 {key} 需要数字，不能传入布尔值"
            if isinstance(val, str) and _NUM_STR_RE.fullmatch(val.strip()):
                parsed[key] = float(val.strip())
            elif isinstance(val, (int, float)):
                if not math.isfinite(float(val)):
                    return None, f"参数 {key} 不能为非有限数值"
            else:
                return None, f"参数 {key} 需要数字"
        elif ptype == "boolean":
            if isinstance(val, str) and val.strip().lower() in {"true", "false"}:
                parsed[key] = val.strip().lower() == "true"
            elif not isinstance(val, bool):
                return None, f"参数 {key} 需要布尔值"
        elif ptype == "string" and not isinstance(val, str):
            return None, f"参数 {key} 需要字符串"
        elif ptype == "array" and not isinstance(val, list):
            return None, f"参数 {key} 需要数组"
        elif ptype == "object" and not isinstance(val, dict):
            return None, f"参数 {key} 需要对象"

        cur = parsed[key]
        if isinstance(cur, (int, float)) and not isinstance(cur, bool):
            if "minimum" in prop and cur < prop["minimum"]:
                return None, f"参数 {key}={cur!r} 小于最小值 {prop['minimum']}"
            if "maximum" in prop and cur > prop["maximum"]:
                return None, f"参数 {key}={cur!r} 大于最大值 {prop['maximum']}"

    missing = [k for k in (schema.get("required") or ()) if parsed.get(k) in (None, "")]
    if missing:
        return None, f"缺少必需参数：{', '.join(missing)}"
    for key, val in list(parsed.items()):
        prop = props.get(key)
        if isinstance(prop, dict) and isinstance(prop.get("enum"), list) and val not in prop["enum"]:
            return None, f"参数 {key}={val!r} 无效，可选值：{prop['enum']}"
    return parsed, None


def check_batch_privilege_atomicity(
    tool_names: Sequence[str], *, is_host_owner: bool,
    host_only_tools: AbstractSet[str], allowed_tools: AbstractSet[str] | None = None,
) -> tuple[bool, str, str]:
    """Reject an entire multi-tool batch atomically if any tool violates host-only or session RBAC."""
    offending = next(
        (n for n in tool_names if (not is_host_owner and n in host_only_tools)
         or (allowed_tools is not None and n not in allowed_tools)),
        "",
    )
    if not offending:
        return True, "", ""
    scope = "整组操作已原子拒绝，未执行任何一项。" if len(tool_names) > 1 else "操作未执行。"
    return False, offending, f"工具「{offending}」需要管理员权限或超出当前会话授权，{scope}"


def authoritative_failure_reply(receipts: Sequence[Any] | None, tool_name: str = "") -> str | None:
    """Return the authoritative non-retryable receipt text when execution was already blocked/busy."""
    for item in reversed(receipts or ()):
        if getattr(item, "ok", False):
            continue
        status = str(getattr(item, "status", "") or "")
        is_terminal = status in NON_RETRYABLE_TOOL_STATUSES or status == "denied" or getattr(item, "allow_retry", True) is False
        summary = str(getattr(item, "summary", "") or "").strip()
        if not (is_terminal and summary):
            continue
        r_tool = str(getattr(item, "tool_name", "") or "")
        if not tool_name or r_tool == tool_name or status in {"denied", "cancelled"}:
            return summary
    return None


class PendingActionGuard:
    """Track recently revoked pending confirmations to block stale tool retries and claims."""

    def __init__(self, *, ttl_seconds: float = PENDING_REVOCATION_TTL_SECONDS, limit: int = PENDING_REVOCATION_LIMIT):
        self._ttl = max(1.0, float(ttl_seconds))
        self._limit = max(4, int(limit))
        self._revoked: OrderedDict[tuple[str, str, str], dict[str, Any]] = OrderedDict()

    def _prune(self, now_mono: float | None = None) -> None:
        cutoff = monotonic() if now_mono is None else now_mono
        for k in [k for k, v in self._revoked.items() if v["expires_at"] <= cutoff]:
            self._revoked.pop(k, None)

    def record_revocation(
        self, owner_code: str, chat_id: str, *, turn_id: str, action: str, target: str = "", confirm_token: str = "",
    ) -> dict[str, Any]:
        now_mono = monotonic()
        self._prune(now_mono)
        key = (str(owner_code), str(chat_id), str(turn_id))
        ticket = {
            "owner_code": str(owner_code), "chat_id": str(chat_id), "turn_id": str(turn_id),
            "action": str(action or ""), "target": str(target or ""), "confirm_token": str(confirm_token or ""),
            "before": "awaiting_confirmation", "after": "cancelled",
            "recorded_at": now_mono, "expires_at": now_mono + self._ttl,
        }
        self._revoked.pop(key, None)
        self._revoked[key] = ticket
        while len(self._revoked) > self._limit:
            self._revoked.popitem(last=False)
        return dict(ticket)

    def record_cancelled_turn(self, owner_code: str, chat_id: str, turn_id: str, turn: dict[str, Any]) -> dict[str, Any]:
        conf = turn.get("desktop_confirmation") if isinstance(turn.get("desktop_confirmation"), dict) else {}
        preview = turn.get("preview")
        preview_target = preview.get("filename", "") if isinstance(preview, dict) else ""
        action = str(conf.get("action") or ("save_draft" if turn.get("call_id") else "pending_action"))
        target = str(conf.get("title") or preview_target or turn.get("call_id") or "")
        return self.record_revocation(
            owner_code, chat_id, turn_id=turn_id, action=action, target=target,
            confirm_token=str(conf.get("confirm_token") or ""),
        )

    def check_stale_call(
        self, owner_code: str, chat_id: str, *, tool_name: str, args: dict[str, Any] | None = None,
    ) -> ToolResult | None:
        """Block a tool call referencing a revoked pending ticket, confirm token, or cancelled action target."""
        self._prune()
        params = args if isinstance(args, dict) else {}
        ref_id = str(params.get("turn_id") or params.get("pending_id") or "").strip()
        ref_token = str(params.get("confirm_token") or "").strip()
        for ticket in reversed(self._revoked.values()):
            if ticket["owner_code"] != str(owner_code) or ticket["chat_id"] != str(chat_id):
                continue
            if ref_id and ref_id == ticket["turn_id"]:
                return ToolResult.cancelled("已取消待执行的安排，未做任何改动。", ticket["target"] or tool_name)
            if ref_token and ticket["confirm_token"] and ref_token == ticket["confirm_token"]:
                return ToolResult.cancelled("该待确认令牌已撤销，未做任何改动。", ticket["target"] or tool_name)
            if tool_name in _PENDING_ACTION_TO_TOOLS.get(ticket["action"], frozenset()) and ticket["target"]:
                arg_target = str(params.get("target") or params.get("title") or params.get("id") or "").strip()
                if arg_target and arg_target == ticket["target"]:
                    return ToolResult.cancelled("已取消待执行的安排，未做任何改动。", ticket["target"])
        return None

    def clear(self, owner_code: str | None = None, chat_id: str | None = None) -> None:
        if owner_code is None and chat_id is None:
            self._revoked.clear()
            return
        for k in list(self._revoked):
            if (owner_code is None or k[0] == str(owner_code)) and (chat_id is None or k[1] == str(chat_id)):
                self._revoked.pop(k, None)
