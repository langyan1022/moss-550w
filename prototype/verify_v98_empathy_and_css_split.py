"""Offline isolated verification suite for MOSS v9.8 Slice 1:
  1. Architecture & line-limit gates:
     - FILE_LINE_LIMITS >= 33 (core.py <= 1750, core_thinking_mixin.py <= 300,
       console-neural.css <= 1650, console-emotion-think.css <= 850)
     - Actual line budgets: core.py <= 1650L, core_thinking_mixin.py <= 260L,
       console-neural.css <= 1650L, console-emotion-think.css <= 850L
     - AST hygiene & release_gate.py Stage 2 wiring
  2. CoreThinkingMixin extraction:
     - Moss inherits CoreThinkingMixin
     - THINKING_PHASES & MossCancelToken re-exported verbatim from core.py
     - All extracted thinking & emotion methods present on Moss
  3. Live interactive adaptive empathy injection (closes v9.7 Nit 1):
     - _affective_streak_hint returns "" on < 2 stress turns and ADAPTIVE_STRESS_HINT
       on >= 2 consecutive somber/empathetic/alert/urgent turns
     - Wired into core.py _run(): zero extra tokens on normal turns, adaptive coaching
       appended when stress_streak >= 2, memory provenance unpolluted, multi-tenant
       isolation preserved, deterministic smalltalk unaltered
  4. CSS split HTML linking:
     - Both fui/public/index.html AND fui/public/mobile.html link
       /styles/console-emotion-think.css
"""

from __future__ import annotations

import ast
import asyncio
import os
from pathlib import Path
import sys
import tempfile
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import core as core_mod  # noqa: E402
from core import Moss, MossCancelToken, THINKING_PHASES  # noqa: E402
import core_thinking_mixin  # noqa: E402
from core_thinking_mixin import CoreThinkingMixin  # noqa: E402
from emotion_timeline import ADAPTIVE_STRESS_HINT  # noqa: E402
import gate_static_audit  # noqa: E402
import release_gate  # noqa: E402


def _check(cond: bool, msg: str) -> None:
    if not cond:
        raise AssertionError(f"CHECK FAILED: {msg}")


def _audit_ast_hygiene(rel: str, *, forbidden_roots: set[str] | None = None) -> None:
    pf = ROOT / rel
    tree = ast.parse(pf.read_text(encoding="utf-8"), filename=str(pf))
    for node in ast.walk(tree):
        if isinstance(node, ast.ExceptHandler) and node.type is None:
            raise AssertionError(f"Bare except in {rel}:{node.lineno}")
        if forbidden_roots:
            if isinstance(node, ast.Import):
                for alias in node.names:
                    pkg = alias.name.split(".", 1)[0]
                    _check(pkg not in forbidden_roots, f"Forbidden import {alias.name} in {rel}:{node.lineno}")
            elif isinstance(node, ast.ImportFrom):
                pkg = (node.module or "").split(".", 1)[0]
                _check(pkg not in forbidden_roots, f"Forbidden from-import {node.module} in {rel}:{node.lineno}")
    visitor = gate_static_audit._AsyncSleepVisitor()
    visitor.visit(tree)
    _check(not visitor.hits, f"Blocking time.sleep in async def in {rel}: {visitor.hits}")


def test_arch_gates_and_line_limits() -> None:
    limits = release_gate.FILE_LINE_LIMITS
    _check(len(limits) >= 33, f"Expected FILE_LINE_LIMITS >= 33, got {len(limits)}")

    for rel, max_lim in (
        ("core.py", 1750),
        ("core_thinking_mixin.py", 300),
        ("fui/public/styles/console-neural.css", 1650),
        ("fui/public/styles/console-emotion-think.css", 850),
    ):
        val = limits.get(rel)
        _check(isinstance(val, int) and 0 < val <= max_lim, f"Bad FILE_LINE_LIMITS[{rel!r}]: {val} (expected <= {max_lim})")

    for rel, hard_max in (
        ("core.py", 1650),
        ("core_thinking_mixin.py", 260),
        ("fui/public/styles/console-neural.css", 1650),
        ("fui/public/styles/console-emotion-think.css", 850),
    ):
        p = ROOT / rel
        _check(p.is_file(), f"Required file missing: {rel}")
        cnt = len(p.read_text(encoding="utf-8").splitlines())
        _check(cnt <= hard_max, f"{rel} has {cnt}L > {hard_max}L budget")

    _audit_ast_hygiene("core_thinking_mixin.py", forbidden_roots={"brain", "core", "serve"})
    _audit_ast_hygiene("core.py")
    _audit_ast_hygiene("gate_static_audit.py")

    rg_src = (ROOT / "release_gate.py").read_text(encoding="utf-8")
    _check(
        "verify_v98_empathy_and_css_split.py" in rg_src,
        "release_gate.py Stage 2 missing verify_v98_empathy_and_css_split.py",
    )

    # Isolated temp-dir enforcement of new/tightened line limits
    for rel in (
        "core.py",
        "core_thinking_mixin.py",
        "fui/public/styles/console-neural.css",
        "fui/public/styles/console-emotion-think.css",
    ):
        lim = limits[rel]
        with tempfile.TemporaryDirectory(prefix="v98-lim-") as td:
            r = Path(td)
            target = r / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            comment = "/* line */\n" if rel.endswith(".css") else "# line\n"
            target.write_text(comment * (lim + 1), encoding="utf-8")
            try:
                gate_static_audit.audit_python_architecture(root=r, check_line_limits=True)
            except RuntimeError as exc:
                _check(f"{rel}:{lim + 1} exceeds line limit ({lim + 1} > {lim})" in str(exc), str(exc))
            else:
                raise AssertionError(f"Expected {rel} > {lim} line limit rejection")


def test_thinking_mixin_inheritance_and_exports() -> None:
    _check(issubclass(Moss, CoreThinkingMixin), "Moss must inherit CoreThinkingMixin")
    _check(
        THINKING_PHASES == ("perceive", "memory", "route", "tools", "synthesize", "affect"),
        f"Unexpected THINKING_PHASES: {THINKING_PHASES}",
    )
    _check(core_mod.THINKING_PHASES is core_thinking_mixin.THINKING_PHASES, "core.py must re-export THINKING_PHASES")
    _check(MossCancelToken is core_thinking_mixin.MossCancelToken, "core.py must re-export MossCancelToken")
    for attr in (
        "_apply_turn_emotion",
        "_set_thinking_stage",
        "_clear_thinking_stage",
        "_project_thinking_stage",
        "_turn_thinking_stage",
        "_sync_thinking_stage_from_update",
        "_cleanup_thinking_stage",
    ):
        _check(hasattr(Moss, attr), f"Moss missing CoreThinkingMixin method: {attr}")
        _check(hasattr(CoreThinkingMixin, attr), f"CoreThinkingMixin missing method: {attr}")


def test_css_split_and_html_links() -> None:
    css_rel = "/styles/console-emotion-think.css"
    for html_rel in ("fui/public/index.html", "fui/public/mobile.html"):
        html_path = ROOT / html_rel
        _check(html_path.is_file(), f"Missing HTML file: {html_rel}")
        html_src = html_path.read_text(encoding="utf-8")
        _check(css_rel in html_src, f"{html_rel} must link {css_rel}")
    split_css = (ROOT / "fui/public/styles/console-emotion-think.css").read_text(encoding="utf-8").strip()
    _check(len(split_css) > 100, "console-emotion-think.css appears empty")


def _seed_turn(
    moss: Moss,
    *,
    tid: str,
    chat_id: str,
    user: str,
    reply: str | None = None,
    error: str | None = None,
    status: str = "replied",
) -> None:
    moss._insert_turn({
        "id": tid,
        "chat_id": chat_id,
        "user": user,
        "status": status,
        "reply": reply,
        "error": error,
        "source": "holo",
        "model_id": "local",
        "model": "mock-local",
        "created_at": core_mod.now(),
        "replied_at": core_mod.now(),
        "receipt": None,
    })


async def test_live_interactive_adaptive_empathy_injection() -> None:
    with tempfile.TemporaryDirectory(prefix="moss-v98-empathy-", ignore_cleanup_errors=True) as tmp:
        folder = Path(tmp)
        env_patch = {
            "MOSS_DATA_DIR": str(folder),
            "LOCALAPPDATA": str(folder / "profile"),
            "MOSS_PROVIDER_DIR": str(folder / "providers"),
            "MOSS_MEDIA_DB": str(folder / "media.sqlite3"),
            "MOSS_WINDOWS_REMINDERS": "0",
            "MOSS_MEM0_ENABLED": "0",
            "MOSS_SPEECH_PREPARE": "0",
            "MOSS_KEV_ENABLED": "0",
        }
        with patch.dict(os.environ, env_patch):
            moss = Moss(folder / "data", "http://127.0.0.1:19999/v1", "mock-local", prefer_cloud=False)
            try:
                chat_m = moss.active_chat_for("MOSS")
                chat_c = moss.active_chat_for("OP02")

                captured: list[dict] = []

                async def _fake_holo(m, turn, token, **kw):
                    captured.append({
                        "turn_id": turn["id"],
                        "chat_id": turn["chat_id"],
                        "instructions": kw.get("instructions", ""),
                    })
                    return "好的，我们一步步稳妥处理。"

                # 1. Baseline: 0 stress turns -> hint empty, _run passes ZERO extra instructions
                _check(moss._affective_streak_hint(chat_m, "MOSS") == "", "Expected empty hint on 0 stress turns")
                with patch.object(core_mod, "holo_answer", side_effect=_fake_holo):
                    tid_norm = await moss.message("帮我梳理解耦思路", chat_id=chat_m, owner_code="MOSS")
                    slot_m = moss._slot("MOSS")
                    if slot_m.job:
                        await slot_m.job
                _check(len(captured) == 1 and captured[-1]["instructions"] == "", f"Normal turn must add zero chars: {captured[-1]}")
                _check(moss._get(tid_norm).get("_memory_context") is None, "Normal turn should have no _memory_context")

                # 2. Only 1 stress turn (somber) -> still < 2, hint must stay empty
                _seed_turn(
                    moss,
                    tid="m_stress_1",
                    chat_id=chat_m,
                    user="听说那位前辈离世了，心里很难受",
                    reply="唉，真是沉重而令人惋惜的遗憾。",
                )
                _check(moss._get("m_stress_1")["emotion"]["id"] == "somber", f"Expected somber: {moss._get('m_stress_1')['emotion']}")
                _check(moss._affective_streak_hint(chat_m, "MOSS") == "", "1 stress turn must return empty hint")
                with patch.object(core_mod, "holo_answer", side_effect=_fake_holo):
                    await moss.message("再帮我看一下这份架构清单", chat_id=chat_m, owner_code="MOSS")
                    if moss._slot("MOSS").job:
                        await moss._slot("MOSS").job
                _check(captured[-1]["instructions"] == "", f"Single stress turn must not inject hint: {captured[-1]}")

                # 3. 2 consecutive stress turns (empathetic + urgent) -> hint active & injected in _run
                _seed_turn(
                    moss,
                    tid="m_stress_2",
                    chat_id=chat_m,
                    user="今天太累了好委屈，扛不住了",
                    reply="辛苦一天了，我懂你，先歇会儿。",
                )
                _seed_turn(
                    moss,
                    tid="m_stress_3",
                    chat_id=chat_m,
                    user="紧急！线上崩了立刻处理 P0 宕机！！！",
                    error="连接中断",
                    status="error",
                )
                emo2 = moss._get("m_stress_2")["emotion"]["id"]
                emo3 = moss._get("m_stress_3")["emotion"]["id"]
                _check(emo2 in ("empathetic", "somber") and emo3 in ("alert", "urgent"), f"Bad stress emotions: {(emo2, emo3)}")
                hint_m = moss._affective_streak_hint(chat_m, "MOSS")
                _check(hint_m == ADAPTIVE_STRESS_HINT, f"Expected ADAPTIVE_STRESS_HINT, got {hint_m!r}")

                with patch.object(core_mod, "holo_answer", side_effect=_fake_holo):
                    tid_emp = await moss.message("接下来先修哪个模块最稳妥", chat_id=chat_m, owner_code="MOSS")
                    if moss._slot("MOSS").job:
                        await moss._slot("MOSS").job
                _check(
                    ADAPTIVE_STRESS_HINT in captured[-1]["instructions"],
                    f"Expected adaptive empathy hint in _run instructions: {captured[-1]}",
                )
                _check(
                    moss._get(tid_emp).get("_memory_context") is None,
                    "Transient adaptive empathy hint must not pollute _memory_context",
                )

                # 4. Deterministic smalltalk must remain untouched even during active stress streak
                _seed_turn(moss, tid="m_stress_4", chat_id=chat_m, user="太累了受不了", reply="辛苦了，我懂你。")
                _seed_turn(moss, tid="m_stress_5", chat_id=chat_m, user="告警报错崩溃了", error="服务异常", status="error")
                before_calls = len(captured)
                with patch.object(core_mod, "holo_answer", side_effect=_fake_holo):
                    tid_st = await moss.message("谢谢", chat_id=chat_m, owner_code="MOSS")
                st_turn = moss._get(tid_st)
                _check(
                    st_turn["source"] == "smalltalk" and st_turn["reply"] == "不客气。" and len(captured) == before_calls,
                    f"Deterministic smalltalk altered: {st_turn}",
                )

                # 5. Multi-tenant isolation: OP02 with 0 stress turns gets ZERO hint despite MOSS stress streak
                with patch.object(core_mod, "holo_answer", side_effect=_fake_holo):
                    await moss.message("给我一个学习计划建议", chat_id=chat_c, owner_code="OP02")
                    if moss._slot("OP02").job:
                        await moss._slot("OP02").job
                _check(
                    captured[-1]["chat_id"] == chat_c and captured[-1]["instructions"] == "",
                    f"MOSS stress hint leaked to OP02: {captured[-1]}",
                )

                # 6. OP02 with its own 2 consecutive stress turns receives adaptive empathy hint
                _seed_turn(moss, tid="c_stress_1", chat_id=chat_c, user="太累了好委屈", reply="辛苦一天了，先歇会儿，我懂你。")
                _seed_turn(moss, tid="c_stress_2", chat_id=chat_c, user="紧急故障报错了", error="超时", status="error")
                with patch.object(core_mod, "holo_answer", side_effect=_fake_holo):
                    await moss.message("我现在该怎么安排任务", chat_id=chat_c, owner_code="OP02")
                    if moss._slot("OP02").job:
                        await moss._slot("OP02").job
                _check(
                    captured[-1]["chat_id"] == chat_c and ADAPTIVE_STRESS_HINT in captured[-1]["instructions"],
                    f"OP02 stress streak did not inject adaptive hint: {captured[-1]}",
                )
            finally:
                await moss.close()


def main() -> None:
    test_arch_gates_and_line_limits()
    test_thinking_mixin_inheritance_and_exports()
    test_css_split_and_html_links()
    asyncio.run(test_live_interactive_adaptive_empathy_injection())
    print("V98_EMPATHY_AND_CSS_SPLIT_OK")


if __name__ == "__main__":
    main()
