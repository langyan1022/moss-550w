"""Structured tool receipts that remain strings at the model and JSON boundaries."""
from __future__ import annotations

import json
from collections.abc import Mapping


class ToolResult(str):
    """Display text with the execution outcome and the affected target."""

    __slots__ = ("ok", "status", "target")

    ok: bool
    status: str
    target: str

    def __new__(cls, text: str, status: str = "executed", target: str = "") -> ToolResult:
        if status not in {"executed", "soft_error", "denied", "invalid_args", "failed", "noop"}:
            raise ValueError(f"Unknown tool status: {status}")
        result = super().__new__(cls, text)
        result.ok = status == "executed"
        result.status = status
        result.target = target
        return result

    @classmethod
    def success(cls, text: str, target: str = "") -> ToolResult:
        return cls(text, "executed", target)

    @classmethod
    def soft_error(cls, text: str, target: str = "") -> ToolResult:
        return cls(text, "soft_error", target)

    @classmethod
    def denied(cls, text: str, target: str = "") -> ToolResult:
        return cls(text, "denied", target)

    @classmethod
    def invalid(cls, text: str, target: str = "") -> ToolResult:
        return cls(text, "invalid_args", target)

    @classmethod
    def failed(cls, text: str, target: str = "") -> ToolResult:
        return cls(text, "failed", target)

    @classmethod
    def noop(cls, text: str, target: str = "") -> ToolResult:
        return cls(text, "noop", target)


def tool_result_ok(value: object) -> bool | None:
    """Read explicit receipt status from a tool result or an external JSON object."""
    if isinstance(value, ToolResult):
        return value.ok
    if isinstance(value, str) and value.lstrip().startswith("{"):
        try:
            value = json.loads(value)
        except json.JSONDecodeError:
            return None
    if not isinstance(value, Mapping):
        return None
    ok, success, is_error = value.get("ok"), value.get("success"), value.get("isError")
    if ok is False or success is False or is_error is True or value.get("error"):
        return False
    if ok is True or success is True or is_error is False:
        return True
    return None
