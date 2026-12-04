"""MOSS Windows UI Automation (IUIAutomation via comtypes) + Visual SoM Fallback Advisor.

Provides fast (~15-40ms), zero-VRAM structural introspection of the active Windows foreground
window so MOSS can locate buttons, text fields, tabs, and menus without relying exclusively on
raw pixel OCR, while explicitly flagging Electron/custom-rendered windows for Visual SoM fallback.
"""

from __future__ import annotations

import asyncio
from collections import deque
from contextlib import contextmanager
import ctypes
from ctypes import wintypes
import math
from secrets import token_urlsafe
import threading
from time import monotonic
from typing import Any

import comtypes
import comtypes.client
import psutil
import pythoncom
import win32gui
import win32process


_CONTROL_TYPE_NAMES: dict[int, str] = {
    50000: "Button",
    50001: "Calendar",
    50002: "CheckBox",
    50003: "ComboBox",
    50004: "Edit",
    50005: "Hyperlink",
    50006: "Image",
    50007: "ListItem",
    50008: "List",
    50009: "Menu",
    50010: "MenuBar",
    50011: "MenuItem",
    50012: "ProgressBar",
    50013: "RadioButton",
    50014: "ScrollBar",
    50015: "Slider",
    50016: "Spinner",
    50017: "StatusBar",
    50018: "Tab",
    50019: "TabItem",
    50020: "Text",
    50021: "ToolBar",
    50022: "ToolTip",
    50023: "Tree",
    50024: "TreeItem",
    50025: "Custom",
    50026: "Group",
    50027: "Thumb",
    50028: "DataGrid",
    50029: "DataItem",
    50030: "Document",
    50031: "SplitButton",
    50032: "Window",
    50033: "Pane",
    50034: "Header",
    50035: "HeaderItem",
    50036: "Table",
    50037: "TitleBar",
    50038: "Separator",
}

_INTERACTIVE_TYPES = frozenset({
    50000, 50002, 50003, 50004, 50005, 50007, 50011, 50013, 50015, 50019, 50024, 50030, 50031,
})

_UIA_MODULE = None
_UIA_LOCK = threading.RLock()
UI_ACTIONS = frozenset({"invoke", "set_value", "toggle", "focus", "click_coords"})
_UI_CONFIRM_LOCK = threading.Lock()
_UI_CONFIRM_TOKENS: dict[str, tuple[float, tuple[str, str, str]]] = {}


def _ui_confirmation_key(action: str, target_name: str, window_title: str) -> tuple[str, str, str]:
    return action.strip().lower(), target_name.strip(), window_title.strip()


def issue_ui_confirm_token(action: str, target_name: str, window_title: str, ttl_sec: float = 60) -> str:
    key = _ui_confirmation_key(action, target_name, window_title)
    if key[0] not in UI_ACTIONS or not key[1] or not key[2]:
        raise ValueError("确认需要有效动作、控件名称和窗口标题。")
    now = monotonic()
    token = token_urlsafe(32)
    with _UI_CONFIRM_LOCK:
        for expired in [item for item, (deadline, _) in _UI_CONFIRM_TOKENS.items() if deadline <= now]:
            del _UI_CONFIRM_TOKENS[expired]
        if len(_UI_CONFIRM_TOKENS) >= 128:
            del _UI_CONFIRM_TOKENS[next(iter(_UI_CONFIRM_TOKENS))]
        _UI_CONFIRM_TOKENS[token] = (now + ttl_sec, key)
    return token


def consume_ui_confirm_token(token: str, action: str, target_name: str, window_title: str) -> bool:
    key = _ui_confirmation_key(action, target_name, window_title)
    with _UI_CONFIRM_LOCK:
        entry = _UI_CONFIRM_TOKENS.get(token)
        if entry is None:
            return False
        deadline, expected = entry
        if deadline <= monotonic():
            del _UI_CONFIRM_TOKENS[token]
            return False
        if expected != key:
            return False
        del _UI_CONFIRM_TOKENS[token]
        return True


def _require_ui_confirmation(token: str, act: str, target: str, hwnd: int) -> dict[str, Any] | None:
    title = win32gui.GetWindowText(hwnd).strip() if hwnd and win32gui.IsWindow(hwnd) else ""
    if token and title and consume_ui_confirm_token(token, act, target, title):
        return None
    return {
        "ok": False, "requires_confirmation": True,
        "error": "安全策略拦截：高危桌面控件操作需明确确认。",
        "pending_action": {"action": act, "target_name": target, "window_title": title},
    }


@contextmanager
def _com_sta_guard():
    """Initialize STA COM only when needed, never uninitializing an external MTA thread."""
    should_uninit = False
    try:
        pythoncom.CoInitializeEx(pythoncom.COINIT_APARTMENTTHREADED)
        should_uninit = True
    except pythoncom.com_error as exc:
        hr = getattr(exc, "hresult", None)
        if hr is None and exc.args:
            hr = exc.args[0]
        if hr != -2147417850:  # RPC_E_CHANGED_MODE
            raise
    try:
        yield
    finally:
        if should_uninit:
            pythoncom.CoUninitialize()


def _parse_finite_int(value: Any, label: str, *, integer_only: bool = False) -> int | None:
    if value is None or value == "":
        return None
    if isinstance(value, bool):
        raise ValueError(f"{label} 不能为布尔值")
    if isinstance(value, str):
        s = value.strip()
        if not s:
            return None
        try:
            num = float(s) if not integer_only else float(int(s))
        except (ValueError, TypeError, OverflowError) as exc:
            raise ValueError(f"{label} 必须是有效数值") from exc
    elif isinstance(value, (int, float)):
        num = float(value)
    else:
        raise ValueError(f"{label} 类型无效")
    if not math.isfinite(num) or abs(num) > 1_000_000:
        raise ValueError(f"{label} 必须是有限范围内整数")
    if integer_only and not num.is_integer():
        raise ValueError(f"{label} 必须是整数")
    return int(round(num))


def _virtual_screen_rect() -> list[int]:
    user32 = ctypes.windll.user32
    vx = int(user32.GetSystemMetrics(76) or 0)
    vy = int(user32.GetSystemMetrics(77) or 0)
    vw = int(user32.GetSystemMetrics(78) or 0) or 1920
    vh = int(user32.GetSystemMetrics(79) or 0) or 1080
    return [vx, vy, vx + vw, vy + vh]


def _get_uia_instance():
    global _UIA_MODULE
    with _UIA_LOCK:
        if _UIA_MODULE is None:
            _UIA_MODULE = comtypes.client.GetModule("UIAutomationCore.dll")
        return comtypes.client.CreateObject(
            _UIA_MODULE.CUIAutomation._reg_clsid_,
            interface=_UIA_MODULE.IUIAutomation,
        )


def _safe_rect(el) -> list[int] | None:
    try:
        rc = el.CurrentBoundingRectangle
        w = int(rc.right - rc.left)
        h = int(rc.bottom - rc.top)
        if w <= 0 or h <= 0:
            return None
        return [int(rc.left), int(rc.top), int(rc.right), int(rc.bottom)]
    except Exception:
        return None


def _inspect_foreground_uia_com(*, max_elements: int, max_depth: int, foreground_allowed=None) -> dict[str, Any]:
    hwnd = int(ctypes.windll.user32.GetForegroundWindow() or 0)
    if foreground_allowed is not None and not hwnd:
        return {"ok": False}
    fallback_root = False
    pid = 0
    proc_name = ""
    if hwnd:
        _, pid = win32process.GetWindowThreadProcessId(hwnd)
        try:
            proc_name = psutil.Process(int(pid)).name()
        except Exception:
            proc_name = ""
        native_title = win32gui.GetWindowText(hwnd) if foreground_allowed is not None else ""
        if foreground_allowed is not None:
            if not foreground_allowed(native_title, proc_name):
                return {"ok": False, "sensitive_window": True}
            if not proc_name:
                return {"ok": False}
        uia = _get_uia_instance()
        root = uia.ElementFromHandle(hwnd)
        title = str(getattr(root, "CurrentName", "") or native_title).strip()
        if foreground_allowed is not None:
            if not foreground_allowed(title, proc_name) or bool(root.CurrentIsPassword):
                return {"ok": False, "sensitive_window": True}
        else:
            title = title[:120]
        eff_max_depth = max(1, int(max_depth))
    else:
        fallback_root = True
        proc_name = "Desktop"
        uia = _get_uia_instance()
        root = uia.GetRootElement()
        title = "Desktop Root (Visible Windows)"
        eff_max_depth = min(2, max(1, int(max_depth)))

    win_rect = _safe_rect(root) or _virtual_screen_rect()
    walker = uia.ControlViewWalker

    elements: list[dict[str, Any]] = []
    interactive_count = 0
    queue = deque([(root, 0)])
    seen_nodes = 0
    max_visit = max(80, int(max_elements) * 6)

    while queue and len(elements) < max_elements and seen_nodes < max_visit:
        node, depth = queue.popleft()
        seen_nodes += 1
        if depth > 0:
            try:
                ctype = int(node.CurrentControlType)
                offscreen = bool(node.CurrentIsOffscreen)
                if foreground_allowed is not None and not offscreen and bool(node.CurrentIsPassword):
                    return {"ok": False, "sensitive_window": True}
                name = str(node.CurrentName or "").strip()
                auto_id = str(node.CurrentAutomationId or "").strip()
                rect = _safe_rect(node)
                if not offscreen and rect and (name or auto_id or ctype in _INTERACTIVE_TYPES):
                    is_inter = ctype in _INTERACTIVE_TYPES
                    if is_inter:
                        interactive_count += 1
                    if name or auto_id:
                        elements.append({
                            "id": len(elements) + 1,
                            "control_type": _CONTROL_TYPE_NAMES.get(ctype, f"Type({ctype})"),
                            "name": name if foreground_allowed is not None else name[:80],
                            "automation_id": auto_id if foreground_allowed is not None else auto_id[:48],
                            "interactive": is_inter,
                            "rect": rect,
                            "center": [(rect[0] + rect[2]) // 2, (rect[1] + rect[3]) // 2],
                        })
            except Exception:
                pass

        if depth >= eff_max_depth:
            continue
        try:
            child = walker.GetFirstChildElement(node)
            sib_guard = 0
            while child is not None and sib_guard < 40:
                queue.append((child, depth + 1))
                child = walker.GetNextSiblingElement(child)
                sib_guard += 1
        except Exception:
            continue

    if foreground_allowed is not None:
        active = int(ctypes.windll.user32.GetForegroundWindow() or 0)
        if active != hwnd or win32gui.GetWindowText(hwnd) != native_title:
            return {"ok": False}
    win_w = max(0, win_rect[2] - win_rect[0])
    win_h = max(0, win_rect[3] - win_rect[1])
    som_recommended = bool(interactive_count <= 2 and win_w >= 300 and win_h >= 200)

    header = (
        f"桌面顶层窗口（回退扫描）：{title}（尺寸 {win_w}x{win_h}）"
        if fallback_root
        else f"前景窗口：{title or '未知标题'}（进程 {proc_name or pid}，尺寸 {win_w}x{win_h}）"
    )
    lines = [header]
    if elements:
        lines.append(f"UIA 可见控件（共 {len(elements)} 项，交互控件 {interactive_count} 项）：")
        for el in elements[:20]:
            aid = f" #{el['automation_id']}" if el["automation_id"] else ""
            lines.append(
                f"- [U#{el['id']} {el['control_type']}{aid}] \"{el['name']}\" @ ({el['center'][0]}, {el['center'][1]})"
            )
    else:
        lines.append("未能从 UIA 树提取出命名控件。")
    if som_recommended:
        lines.append("提示：该窗口交互节点较少（可能为自绘/WebGL/Electron 界面），建议结合视觉 SoM 截图识别兜底。")

    return {
        "ok": True,
        "hwnd": hwnd,
        "pid": int(pid),
        "process": proc_name,
        "title": title,
        "rect": win_rect,
        "fallback_root": fallback_root,
        "interactive_count": interactive_count,
        "som_fallback_recommended": som_recommended,
        "elements": elements,
        "summary_text": "\n".join(lines),
    }


def inspect_foreground_uia_sync(*, max_elements: int = 36, max_depth: int = 5, foreground_allowed=None) -> dict[str, Any]:
    """Synchronously capture the Windows foreground window UI Automation accessibility tree."""
    with _UIA_LOCK, _com_sta_guard():
        try:
            return _inspect_foreground_uia_com(max_elements=max_elements, max_depth=max_depth,
                                               foreground_allowed=foreground_allowed)
        except Exception as exc:
            return {
                "ok": False,
                "error": str(exc) or "Windows UIA 采集失败。",
                "elements": [],
                "som_fallback_recommended": True,
            }


async def inspect_foreground_uia(*, max_elements: int = 36, max_depth: int = 5) -> dict[str, Any]:
    return await asyncio.to_thread(inspect_foreground_uia_sync, max_elements=max_elements, max_depth=max_depth)


def inspect_foreground_window(*, foreground_allowed) -> dict[str, Any]:
    """Inspect only a foreground window that passes the given privacy guard."""
    return inspect_foreground_uia_sync(foreground_allowed=foreground_allowed)


def capture_foreground_keyframe(hwnd: int | None, *, foreground_allowed) -> dict[str, Any]:
    """Capture only the guarded window, keeping dimensions and discarding pixels."""
    if not hwnd or win32gui.GetForegroundWindow() != hwnd:
        return {}
    _, pid = win32process.GetWindowThreadProcessId(hwnd)
    title = win32gui.GetWindowText(hwnd)
    if not foreground_allowed(title, psutil.Process(pid).name()):
        return {}
    from PIL import ImageGrab

    with ImageGrab.grab(window=hwnd) as frame:
        if win32gui.GetForegroundWindow() != hwnd or win32gui.GetWindowText(hwnd) != title:
            return {}
        return {"width": frame.width, "height": frame.height}


_DESTRUCTIVE_UI_RE = None
_LAST_SOM_MARKS: list[dict[str, Any]] = []
_LAST_SOM_STATE: dict[str, Any] = {"hwnd": 0, "ts": 0.0, "marks": []}


def _is_destructive_ui_target(name: str, value: str = "", auto_id: str = "") -> bool:
    global _DESTRUCTIVE_UI_RE
    if _DESTRUCTIVE_UI_RE is None:
        import re as _re
        _DESTRUCTIVE_UI_RE = _re.compile(
            r"删除|清空|回收站|格式化|卸载|付款|转账|关机|重启|注销|delete|remove|format|uninstall|shutdown|restart|pay",
            _re.I,
        )
    return bool(_DESTRUCTIVE_UI_RE.search(f"{name} {value} {auto_id}"))


def _click_screen_coords(x: int, y: int) -> None:
    user32 = ctypes.windll.user32
    user32.SetCursorPos(int(x), int(y))
    user32.mouse_event(0x0002, 0, 0, 0, 0)  # MOUSEEVENTF_LEFTDOWN
    user32.mouse_event(0x0004, 0, 0, 0, 0)  # MOUSEEVENTF_LEFTUP


def _element_info_at_point_sync(cx: int, cy: int) -> tuple[str, str]:
    with _UIA_LOCK, _com_sta_guard():
        try:
            uia = _get_uia_instance()
            el = uia.ElementFromPoint(wintypes.POINT(int(cx), int(cy)))
            if el is None:
                return ("", "")
            nm = str(getattr(el, "CurrentName", "") or "").strip()
            aid = str(getattr(el, "CurrentAutomationId", "") or "").strip()
            return (nm, aid)
        except Exception:
            return ("", "")


def _perform_ui_action_com(
    *,
    act: str,
    tgt: str,
    ctype_filter: str,
    val: str,
    confirm_token: str,
) -> dict[str, Any]:
    uia = _get_uia_instance()
    hwnd = int(ctypes.windll.user32.GetForegroundWindow() or 0)
    if not hwnd:
        return {"ok": False, "error": "未检测到前景窗口，无法执行 UIA 操作。"}
    root = uia.ElementFromHandle(hwnd)
    walker = uia.ControlViewWalker
    queue = deque([(root, 0)])
    seen = 0
    matched_node = None
    matched_rect = None
    matched_name = ""
    matched_aid = ""
    while queue and seen < 240:
        node, depth = queue.popleft()
        seen += 1
        if depth > 0:
            try:
                nm = str(node.CurrentName or "").strip()
                aid = str(node.CurrentAutomationId or "").strip()
                ct = _CONTROL_TYPE_NAMES.get(int(node.CurrentControlType), "").lower()
                rc = _safe_rect(node)
                name_ok = bool(tgt) and (tgt.casefold() in nm.casefold() or tgt.casefold() == aid.casefold())
                type_ok = (not ctype_filter) or (ctype_filter == ct)
                if rc and not bool(node.CurrentIsOffscreen) and name_ok and type_ok:
                    matched_node = node
                    matched_rect = rc
                    matched_name = nm or aid
                    matched_aid = aid
                    if nm.casefold() == tgt.casefold():
                        break
            except Exception:
                pass
        if depth >= 5:
            continue
        try:
            child = walker.GetFirstChildElement(node)
            sib = 0
            while child is not None and sib < 40:
                queue.append((child, depth + 1))
                child = walker.GetNextSiblingElement(child)
                sib += 1
        except Exception:
            continue

    if matched_node is None:
        return {"ok": False, "error": f"前景窗口中未找到匹配控件「{tgt}」。", "som_fallback_recommended": True}
    if act != "focus" and (_is_destructive_ui_target(matched_name, val, matched_aid) or _is_destructive_ui_target(tgt)):
        pending = _require_ui_confirmation(confirm_token, act, matched_name or matched_aid, hwnd)
        if pending:
            return pending
        if win32gui.GetForegroundWindow() != hwnd:
            return {"ok": False, "error": "前景窗口已在操作前切换，已中止操作。"}
    cx, cy = (matched_rect[0] + matched_rect[2]) // 2, (matched_rect[1] + matched_rect[3]) // 2
    method = "focus"
    if act == "focus":
        matched_node.SetFocus()
    elif act == "set_value":
        pat = matched_node.GetCurrentPattern(10002)  # UIA_ValuePatternId
        if pat:
            vpat = pat.QueryInterface(_UIA_MODULE.IUIAutomationValuePattern)
            vpat.SetValue(val)
            method = "uia_value_pattern"
        else:
            return {"ok": False, "error": f"控件「{matched_name}」不支持 ValuePattern 写入。"}
    elif act == "toggle":
        pat = matched_node.GetCurrentPattern(10015)  # UIA_TogglePatternId
        if pat:
            tpat = pat.QueryInterface(_UIA_MODULE.IUIAutomationTogglePattern)
            tpat.Toggle()
            method = "uia_toggle_pattern"
        else:
            _click_screen_coords(cx, cy)
            method = "coords_fallback"
    else:  # invoke
        pat = matched_node.GetCurrentPattern(10000)  # UIA_InvokePatternId
        if pat:
            ipat = pat.QueryInterface(_UIA_MODULE.IUIAutomationInvokePattern)
            ipat.Invoke()
            method = "uia_invoke_pattern"
        else:
            _click_screen_coords(cx, cy)
            method = "coords_fallback"
    return {"ok": True, "action": act, "method": method, "target": matched_name, "center": [cx, cy]}


def build_visual_som_overlay_sync(*, max_marks: int = 20, screenshot_b64: str = "") -> dict[str, Any]:
    """Capture foreground window bitmap and render numbered Set-of-Mark bounding boxes for multimodal fallback."""
    global _LAST_SOM_MARKS
    import base64 as _b64
    import io as _io
    from PIL import Image, ImageGrab
    from window_image import draw_som_markers

    uia_res = inspect_foreground_uia_sync(max_elements=max(12, int(max_marks) * 2), max_depth=5)
    win_rect = uia_res.get("rect") or _virtual_screen_rect()
    ox, oy = int(win_rect[0]), int(win_rect[1])
    ww = max(64, int(win_rect[2]) - ox)
    wh = max(64, int(win_rect[3]) - oy)
    png_bytes = b""
    if screenshot_b64:
        try:
            png_bytes = _b64.b64decode(screenshot_b64, validate=True)
        except Exception:
            png_bytes = b""
    if not png_bytes:
        try:
            img = ImageGrab.grab(bbox=(ox, oy, ox + ww, oy + wh), all_screens=True)
            buf = _io.BytesIO()
            img.save(buf, format="PNG")
            png_bytes = buf.getvalue()
        except Exception:
            fallback_img = Image.new("RGB", (min(1280, max(320, ww)), min(800, max(240, wh))), (18, 22, 28))
            buf = _io.BytesIO()
            fallback_img.save(buf, format="PNG")
            png_bytes = buf.getvalue()
    raw_marks = [el for el in (uia_res.get("elements") or ()) if el.get("rect")][:max_marks]
    annotated_png, marks = draw_som_markers(png_bytes, raw_marks, origin_x=ox, origin_y=oy)
    with _UIA_LOCK:
        _LAST_SOM_MARKS = marks
        _LAST_SOM_STATE["hwnd"] = int(uia_res.get("hwnd") or 0)
        _LAST_SOM_STATE["ts"] = monotonic()
        _LAST_SOM_STATE["marks"] = marks
    return {
        "ok": True,
        "title": uia_res.get("title") or "",
        "process": uia_res.get("process") or "",
        "rect": win_rect,
        "som_count": len(marks),
        "marks": marks,
        "som_image_b64": _b64.b64encode(annotated_png).decode("ascii"),
    }


async def build_visual_som_overlay(*, max_marks: int = 20, screenshot_b64: str = "") -> dict[str, Any]:
    return await asyncio.to_thread(build_visual_som_overlay_sync, max_marks=max_marks, screenshot_b64=screenshot_b64)


def perform_ui_action_sync(
    *,
    action: str,
    target_name: str = "",
    control_type: str = "",
    value: str = "",
    som_id: int | None = None,
    x: int | None = None,
    y: int | None = None,
    confirm_token: str = "",
) -> dict[str, Any]:
    """Execute a guarded Windows UIA pattern action (Invoke/Value/Toggle/Focus) or clamped SoM coord click."""
    act = str(action or "invoke").strip().lower()
    if act not in UI_ACTIONS:
        return {"ok": False, "error": f"不支持的 UI 动作：{act}"}
    tgt = str(target_name or "").strip()
    ctype_filter = str(control_type or "").strip().lower()
    val = str(value or "")
    som_num = _parse_finite_int(som_id, "som_id", integer_only=True)
    if act not in {"focus", "click_coords"} and not confirm_token and tgt and _is_destructive_ui_target(tgt, val):
        hwnd = int(ctypes.windll.user32.GetForegroundWindow() or 0)
        return _require_ui_confirmation("", act, tgt, hwnd)

    if act == "click_coords" or (som_num is not None and not tgt):
        if act in {"set_value", "toggle", "focus"} and not tgt and som_num is not None:
            with _UIA_LOCK:
                snap = inspect_foreground_uia_sync(max_elements=36, max_depth=5)
                cur_hwnd = int(snap.get("hwnd") or 0)
                hit = None
                if (
                    _LAST_SOM_STATE.get("hwnd") == cur_hwnd
                    and (monotonic() - float(_LAST_SOM_STATE.get("ts") or 0.0)) <= 60.0
                ):
                    hit = next((m for m in _LAST_SOM_STATE.get("marks", ()) if int(m.get("som_id") or 0) == som_num), None)
                if hit and (hit.get("name") or hit.get("automation_id")):
                    tgt = str(hit.get("name") or hit.get("automation_id"))
                else:
                    el_hit = next((e for e in snap.get("elements", []) if int(e.get("id") or 0) == som_num), None)
                    if el_hit and (el_hit.get("name") or el_hit.get("automation_id")):
                        tgt = str(el_hit.get("name") or el_hit.get("automation_id"))
                    elif act == "focus" and hit and hit.get("center"):
                        fx, fy = int(hit["center"][0]), int(hit["center"][1])
                        with _com_sta_guard():
                            try:
                                uia = _get_uia_instance()
                                el_pt = uia.ElementFromPoint(wintypes.POINT(fx, fy))
                                if el_pt is not None:
                                    el_pt.SetFocus()
                                    return {
                                        "ok": True,
                                        "action": "focus",
                                        "method": "uia_point_focus",
                                        "target": hit.get("name") or f"SoM#{som_num}",
                                        "center": [fx, fy],
                                    }
                            except Exception:
                                pass
                        return {"ok": False, "error": f"SoM 编号 #{som_num} 未找到可聚焦的桌面控件。"}
                    else:
                        return {"ok": False, "error": f"SoM 编号 #{som_num} 无法直接用于 {act} 模式操作。"}
        else:
            cx = _parse_finite_int(x, "x 坐标")
            cy = _parse_finite_int(y, "y 坐标")
            explicit_coords = (som_num is None) and (cx is not None and cy is not None)
            resolved_name = tgt or "coords"
            resolved_aid = ""
            snap = inspect_foreground_uia_sync(max_elements=36, max_depth=5)
            cur_hwnd = int(snap.get("hwnd") or 0)
            if som_num is not None:
                hit = None
                with _UIA_LOCK:
                    state_valid = (
                        _LAST_SOM_STATE.get("hwnd") == cur_hwnd
                        and (monotonic() - float(_LAST_SOM_STATE.get("ts") or 0.0)) <= 60.0
                    )
                    if state_valid:
                        hit = next((m for m in _LAST_SOM_STATE.get("marks", ()) if int(m.get("som_id") or 0) == som_num), None)
                if hit is not None:
                    cx, cy = int(hit["center"][0]), int(hit["center"][1])
                    resolved_name = hit.get("name") or f"SoM#{som_num}"
                    resolved_aid = str(hit.get("automation_id") or "")
                else:
                    el_hit = next((e for e in snap.get("elements", []) if int(e.get("id") or 0) == som_num), None)
                    if el_hit:
                        cx, cy = int(el_hit["center"][0]), int(el_hit["center"][1])
                        resolved_name = el_hit.get("name") or f"U#{som_num}"
                        resolved_aid = str(el_hit.get("automation_id") or "")
            if cx is None or cy is None:
                return {"ok": False, "error": "缺少可用的坐标或 SoM 编号。"}
            rc = snap.get("rect") or _virtual_screen_rect()
            if rc[2] > rc[0] and rc[3] > rc[1]:
                margin = 4 if explicit_coords else 0
                if cx < int(rc[0]) - margin or cx >= int(rc[2]) + margin or cy < int(rc[1]) - margin or cy >= int(rc[3]) + margin:
                    return {"ok": False, "error": f"目标坐标 ({cx}, {cy}) 超出前景窗口范围 {rc}，已拒绝点击。"}
                cx = max(int(rc[0]), min(int(rc[2]) - 1, int(cx)))
                cy = max(int(rc[1]), min(int(rc[3]) - 1, int(cy)))
            if act != "focus":
                pt_name, pt_aid = _element_info_at_point_sync(cx, cy)
                if (_is_destructive_ui_target(pt_name, val, pt_aid)
                        or _is_destructive_ui_target(resolved_name, tgt, resolved_aid)):
                    pending = _require_ui_confirmation(confirm_token, act, pt_name or pt_aid or resolved_name, cur_hwnd)
                    if pending:
                        return pending
            if act in {"click_coords", "invoke"}:
                cur_fg = int(ctypes.windll.user32.GetForegroundWindow() or 0)
                if cur_hwnd and cur_fg and cur_fg != cur_hwnd:
                    return {"ok": False, "error": "前景窗口已在操作前切换，已中止点击以防误触。"}
                _click_screen_coords(int(cx), int(cy))
                return {"ok": True, "action": act, "method": "som_coords", "target": resolved_name, "center": [int(cx), int(cy)]}
            return {"ok": False, "error": f"动作 {act} 不支持纯坐标回退。"}

    with _UIA_LOCK, _com_sta_guard():
        try:
            return _perform_ui_action_com(
                act=act,
                tgt=tgt,
                ctype_filter=ctype_filter,
                val=val,
                confirm_token=confirm_token,
            )
        except Exception as exc:
            return {"ok": False, "error": str(exc) or "Windows UIA 操作执行失败。"}


async def perform_ui_action(**kwargs) -> dict[str, Any]:
    return await asyncio.to_thread(perform_ui_action_sync, **kwargs)
