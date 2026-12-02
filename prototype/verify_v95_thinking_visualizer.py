"""Offline isolated verification suite for MOSS v9.5 Slice 1:
  1. Architecture & line-limit gates: FILE_LINE_LIMITS >= 27 (stage.js <= 920,
     core_state_mixin.py <= 920, core.py <= 1900), AST hygiene & Stage 2 wiring
  2. Real-time 6-stage thinking telemetry (_set_thinking_stage, live_ops.thinking,
     turn.thinking_stage): all 6 phases, zero SQLite churn, secret redaction,
     multi-tenant owner isolation, real _run() lifecycle & error/cancel cleanup
  3. Enriched Cognitive Trace (build_turn_trace & sanitize_turn_trace): compact
     emotion summary + 6-stage synapse activation booleans (with & without
     tools / memory / emotion)
"""

from __future__ import annotations

import ast
import asyncio
import json
import os
from pathlib import Path
import sys
import tempfile
from unittest.mock import patch
from uuid import uuid4

ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import assistant_brain  # noqa: E402
from brain import trace_builder  # noqa: E402
import core as core_mod  # noqa: E402
from core import Moss, THINKING_PHASES  # noqa: E402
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
    _check(len(limits) >= 27, f"Expected FILE_LINE_LIMITS >= 27, got {len(limits)}")

    for rel, max_lim in (
        ("fui/public/js/stage.js", 920),
        ("core_state_mixin.py", 920),
        ("core.py", 1900),
    ):
        val = limits.get(rel)
        _check(isinstance(val, int) and 0 < val <= max_lim, f"Bad FILE_LINE_LIMITS[{rel!r}]: {val} (expected <= {max_lim})")

    # Verify actual file line counts obey tightened ceilings
    core_lines = len((ROOT / "core.py").read_text(encoding="utf-8").splitlines())
    mixin_lines = len((ROOT / "core_state_mixin.py").read_text(encoding="utf-8").splitlines())
    stage_lines = len((ROOT / "fui/public/js/stage.js").read_text(encoding="utf-8").splitlines())
    _check(core_lines <= 1850, f"core.py exceeds 1850L target: {core_lines}L")
    _check(mixin_lines <= 920, f"core_state_mixin.py exceeds 920L limit: {mixin_lines}L")
    _check(stage_lines <= limits["fui/public/js/stage.js"], f"stage.js exceeds limit: {stage_lines}L > {limits['fui/public/js/stage.js']}L")

    # Verify release_gate.py Stage 2 wiring
    gate_src = (ROOT / "release_gate.py").read_text(encoding="utf-8")
    _check("verify_v95_thinking_visualizer.py" in gate_src, "release_gate.py Stage 2 missing verify_v95_thinking_visualizer.py")

    # AST hygiene on all touched Python modules
    _audit_ast_hygiene("core.py")
    _audit_ast_hygiene("core_state_mixin.py")
    _audit_ast_hygiene("brain/trace_builder.py", forbidden_roots={"core", "serve"})
    _audit_ast_hygiene("gate_static_audit.py")

    # Isolated temp-dir enforcement of stage.js line limit
    stage_lim = limits["fui/public/js/stage.js"]
    with tempfile.TemporaryDirectory(prefix="v95-gate-stage-") as td:
        r = Path(td)
        st_js = r / "fui" / "public" / "js" / "stage.js"
        st_js.parent.mkdir(parents=True, exist_ok=True)
        st_js.write_text("// line\n" * (stage_lim + 1), encoding="utf-8")
        try:
            gate_static_audit.audit_python_architecture(root=r, check_line_limits=True)
        except RuntimeError as exc:
            _check(
                f"fui/public/js/stage.js:{stage_lim + 1} exceeds line limit ({stage_lim + 1} > {stage_lim})" in str(exc),
                str(exc),
            )
        else:
            raise AssertionError(f"Expected stage.js > {stage_lim} limit failure")


def test_trace_builder_emotion_and_stages() -> None:
    expected_stage_keys = {"perceive", "memory", "route", "tools", "synthesize", "affect"}
    expected_emo_keys = {"id", "code", "label_zh", "label_en", "state", "intensity"}

    # 1. Rich trace: tools + memory (Soul + SAG + RSI) + emotion (with secret & out-of-range intensity)
    rich_emo = {
        "id": "analytical",
        "code": "EMO-03",
        "label_zh": "理性推演",
        "label_en": "Analytical sk-proj-SECRETEMO1234567890",
        "state": "data",
        "intensity": 1.42,
        "extra_ignored": "should-not-appear",
    }
    tr_rich = trace_builder.build_turn_trace(
        moss_model_id="local",
        moss_model_name="qwen35-4b",
        is_local_model=True,
        failover_info=None,
        tool_trace_list=[{"id": "t1", "name": "search_knowledge", "status": "ok"}],
        used=["search_knowledge"],
        allow_own_personal=True,
        eff_soul_static="【长期协作信念（Soul Beliefs）】\n- 直接给结论",
        soul_static_block="",
        eff_soul_profile="",
        soul_profile_block="",
        eff_sag="[E#7/doc] 量子拓扑规范",
        sag_auto_block="",
        sag_hit_items=[{"id": 7, "source": "doc", "title": "量子拓扑规范"}],
        rsi_applied_trace=[{"id": 1, "scope": "tone", "rule": "简短清晰"}],
        rsi_suppressed_trace=[],
        emotion=rich_emo,
    )
    _check(set(tr_rich["stages"].keys()) == expected_stage_keys, f"Bad stages keys: {tr_rich['stages']}")
    _check(
        tr_rich["stages"] == {
            "perceive": True, "memory": True, "route": True,
            "tools": True, "synthesize": True, "affect": True,
        },
        f"Unexpected rich stages: {tr_rich['stages']}",
    )
    emo_out = tr_rich.get("emotion")
    _check(isinstance(emo_out, dict) and set(emo_out.keys()) == expected_emo_keys, f"Bad compact emotion: {emo_out}")
    _check(emo_out["id"] == "analytical" and emo_out["code"] == "EMO-03" and emo_out["intensity"] == 1.0, f"Bad emotion values: {emo_out}")
    _check("SECRETEMO1234567890" not in json.dumps(emo_out, ensure_ascii=False), f"Secret leaked in trace emotion: {emo_out}")

    # 2. Minimal trace: NO tools, NO memory, NO emotion
    tr_min = trace_builder.build_turn_trace(
        moss_model_id="aliyun",
        moss_model_name="qwen3-max",
        is_local_model=False,
        failover_info=None,
        tool_trace_list=[],
        used=[],
        allow_own_personal=False,
        eff_soul_static="",
        soul_static_block="",
        eff_soul_profile="",
        soul_profile_block="",
        eff_sag="",
        sag_auto_block="",
        sag_hit_items=[],
        rsi_applied_trace=[],
        rsi_suppressed_trace=[],
    )
    _check(
        tr_min["stages"] == {
            "perceive": True, "memory": False, "route": True,
            "tools": False, "synthesize": True, "affect": False,
        },
        f"Unexpected minimal stages: {tr_min['stages']}",
    )
    _check(tr_min.get("emotion") is None, f"Expected no emotion on minimal trace: {tr_min}")

    # 3. Fallback extraction via turn={"emotion": ...} + memory via RSI only
    tr_turn_emo = trace_builder.build_turn_trace(
        moss_model_id="local",
        moss_model_name="qwen35-4b",
        is_local_model=True,
        failover_info=None,
        tool_trace_list=[],
        used=[],
        allow_own_personal=True,
        eff_soul_static="",
        soul_static_block="",
        eff_soul_profile="",
        soul_profile_block="",
        eff_sag="",
        sag_auto_block="",
        sag_hit_items=[],
        rsi_applied_trace=[{"id": 2, "scope": "fact", "rule": "核对配置"}],
        rsi_suppressed_trace=[],
        turn={"emotion": {"id": "warm", "code": "EMO-05", "label_zh": "温暖", "label_en": "Warm", "state": "ok", "intensity": 0.72}},
    )
    _check(
        tr_turn_emo["stages"] == {
            "perceive": True, "memory": True, "route": True,
            "tools": False, "synthesize": True, "affect": True,
        },
        f"Bad turn-fallback stages: {tr_turn_emo['stages']}",
    )
    _check((tr_turn_emo.get("emotion") or {}).get("id") == "warm", f"Missing fallback emotion: {tr_turn_emo}")

    # 4. sanitize_turn_trace with turn emotion & tools
    tr_san = trace_builder.sanitize_turn_trace(
        {"sag_hits": ["E#1/doc 规范"]},
        {
            "model_id": "local",
            "model": "qwen35-4b",
            "holo_tools": ["get_weather"],
            "emotion": {"id": "curious", "code": "EMO-13", "label_zh": "好奇", "label_en": "Curious", "state": "data", "intensity": 0.65},
        },
    )
    _check(
        tr_san["stages"] == {
            "perceive": True, "memory": True, "route": True,
            "tools": True, "synthesize": True, "affect": True,
        },
        f"Bad sanitize_turn_trace stages: {tr_san}",
    )
    _check((tr_san.get("emotion") or {}).get("code") == "EMO-13", f"Bad sanitize_turn_trace emotion: {tr_san}")

    tr_san_no_emo = trace_builder.sanitize_turn_trace({}, {"source": "smalltalk"})
    _check(
        tr_san_no_emo["stages"] == {
            "perceive": True, "memory": False, "route": True,
            "tools": False, "synthesize": True, "affect": False,
        } and tr_san_no_emo.get("emotion") is None,
        f"Bad direct_rule sanitize_turn_trace: {tr_san_no_emo}",
    )


async def test_thinking_stage_telemetry_and_isolation() -> None:
    _check(
        THINKING_PHASES == ("perceive", "memory", "route", "tools", "synthesize", "affect"),
        f"Unexpected THINKING_PHASES: {THINKING_PHASES}",
    )

    with tempfile.TemporaryDirectory(prefix="moss-v95-think-", ignore_cleanup_errors=True) as tmp:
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
                # 1. Idle state: live_ops omits "thinking" (live_ops.get("thinking") is None)
                idle_m = moss.state(owner_code="MOSS")["live_ops"]
                idle_c = moss.state(owner_code="OP01")["live_ops"]
                _check("thinking" not in idle_m and idle_m.get("thinking") is None, f"Idle MOSS live_ops should omit thinking: {idle_m}")
                _check("thinking" not in idle_c and idle_c.get("thinking") is None, f"Idle OP01 live_ops should omit thinking: {idle_c}")

                # 2. Direct _set_thinking_stage across all 6 phases + zero SQLite revision churn + redaction + isolation
                chat_m = moss.active_chat_for("MOSS")
                chat_c = moss.active_chat_for("OP01")
                tid_m = uuid4().hex
                moss._insert_turn({
                    "id": tid_m, "chat_id": chat_m, "user": "分析量子拓扑链路",
                    "status": "thinking", "reply": None, "source": "holo",
                    "model_id": "local", "model": "mock-local",
                    "created_at": core_mod.now(), "replied_at": None, "receipt": None,
                })
                rev_before = moss.db.execute("SELECT revision FROM state WHERE id=1").fetchone()[0]
                notified_owners: list[str | None] = []
                moss.on_owner_change = lambda o: notified_owners.append(o)

                secret_val = "sk-proj-THINKSECRET9876543210abcd"
                for idx, phase in enumerate(THINKING_PHASES):
                    moss._set_thinking_stage(
                        tid_m,
                        phase,
                        detail=f"stage-{phase} {secret_val}",
                        route="local",
                        model="mock-local",
                        memory_hits=3 if phase == "memory" else 0,
                        active_tools=["search_knowledge"] if phase == "tools" else None,
                    )
                    st_m = moss.state(owner_code="MOSS")
                    th_m = st_m["live_ops"].get("thinking")
                    _check(isinstance(th_m, dict), f"Missing live_ops.thinking at phase={phase}: {st_m['live_ops']}")
                    _check(th_m["turn_id"] == tid_m and th_m["phase"] == phase, f"Phase mismatch: {th_m}")
                    _check(isinstance(th_m["elapsed_ms"], int) and th_m["elapsed_ms"] >= 0, f"Bad elapsed_ms: {th_m}")
                    _check(th_m["route"] == "local" and th_m["model"] == "mock-local", f"Bad route/model: {th_m}")
                    _check(secret_val not in json.dumps(th_m, ensure_ascii=False), f"Secret leaked in live_ops.thinking: {th_m}")
                    if idx >= 1:
                        _check(th_m["memory_hits"] == 3, f"memory_hits should persist after memory phase: {th_m}")
                    if idx >= 3:
                        _check("search_knowledge" in th_m["active_tools"], f"active_tools missing after tools phase: {th_m}")

                    # Inline turn.thinking_stage in snapshot
                    t_snap = next(t for t in st_m["turns"] if t["id"] == tid_m)
                    t_stage = t_snap.get("thinking_stage")
                    _check(isinstance(t_stage, dict) and t_stage.get("phase") == phase, f"Bad turn.thinking_stage: {t_stage}")
                    _check(secret_val not in json.dumps(t_stage, ensure_ascii=False), f"Secret leaked in turn.thinking_stage: {t_stage}")

                    # Strict owner isolation: OP01 sees None and zero MOSS data
                    st_c = moss.state(owner_code="OP01")
                    _check("thinking" not in st_c["live_ops"] and st_c["live_ops"].get("thinking") is None, f"MOSS thinking leaked to OP01: {st_c['live_ops']}")

                rev_after = moss.db.execute("SELECT revision FROM state WHERE id=1").fetchone()[0]
                _check(rev_after == rev_before, f"_set_thinking_stage must not churn SQLite revision ({rev_before} -> {rev_after})")
                _check(len(notified_owners) == 6 and all(o == "MOSS" for o in notified_owners), f"Expected 6 MOSS notifications: {notified_owners}")

                # Redundant same-phase/same-payload call should not spam _notify
                moss._set_thinking_stage(tid_m, "affect", detail=f"stage-affect {secret_val}", route="local", model="mock-local")
                _check(len(notified_owners) == 6, f"Duplicate stage update should not re-notify: {len(notified_owners)}")

                # Error transition clears thinking state cleanly
                moss._update(moss._get(tid_m), status="error", error="模拟中断")
                st_m_err = moss.state(owner_code="MOSS")
                _check("thinking" not in st_m_err["live_ops"] and st_m_err["live_ops"].get("thinking") is None, f"Error turn did not clear live_ops.thinking: {st_m_err['live_ops']}")
                _check(tid_m not in moss._thinking_stages, "Error turn leaked into _thinking_stages")
                err_snap = next(t for t in st_m_err["turns"] if t["id"] == tid_m)
                _check("thinking_stage" not in err_snap, f"Error turn still has thinking_stage: {err_snap}")

                # 3. Full live _run() lifecycle via moss.message() -> verify all 6 phases observed & cleared on completion
                observed_phases: list[str] = []
                tool_gate = asyncio.Event()
                tool_release = asyncio.Event()

                def _watch_owner(o):
                    if o != "MOSS":
                        return
                    for st in moss._thinking_stages.values():
                        if st.get("owner") == "MOSS":
                            ph = st.get("phase")
                            if ph and (not observed_phases or observed_phases[-1] != ph):
                                observed_phases.append(ph)

                moss.on_owner_change = _watch_owner

                async def _fake_holo(**kwargs):
                    if kwargs.get("on_tool_trace"):
                        kwargs["on_tool_trace"]({"id": "tc-v95", "name": "search_knowledge", "status": "running", "ms": 0})
                    tool_gate.set()
                    await tool_release.wait()
                    if kwargs.get("on_tool_trace"):
                        kwargs["on_tool_trace"]({"id": "tc-v95", "name": "search_knowledge", "status": "ok", "ms": 15})
                    if kwargs.get("on_text"):
                        kwargs["on_text"]("已完成六阶段认知推演。")
                    return "已完成六阶段认知推演，所有神经突触指标正常。"

                with patch.object(assistant_brain, "run_holo", side_effect=_fake_holo):
                    tid_live = await moss.message("帮我全面检查量子链路状态", chat_id=chat_m, owner_code="MOSS")
                    await asyncio.wait_for(tool_gate.wait(), 3.0)

                    # Mid-flight: live_ops.thinking is active in "tools" phase for MOSS, None for OP01
                    mid_m = moss.state(owner_code="MOSS")
                    mid_th = mid_m["live_ops"].get("thinking")
                    _check(isinstance(mid_th, dict) and mid_th["turn_id"] == tid_live and mid_th["phase"] == "tools", f"Expected mid-flight tools phase: {mid_th}")
                    _check("search_knowledge" in mid_th["active_tools"], f"Expected active_tools in mid-flight: {mid_th}")
                    _check(moss.state(owner_code="OP01")["live_ops"].get("thinking") is None, "Mid-flight MOSS thinking leaked to OP01")

                    tool_release.set()
                    async with asyncio.timeout(5.0):
                        while moss._get(tid_live).get("status") in ("thinking", "saving"):
                            await asyncio.sleep(0.02)

                for required_phase in THINKING_PHASES:
                    _check(required_phase in observed_phases, f"Missing phase {required_phase!r} in live sequence: {observed_phases}")

                # Post-completion: thinking cleared, trace enriched with emotion & stages
                done_m = moss.state(owner_code="MOSS")
                _check("thinking" not in done_m["live_ops"] and done_m["live_ops"].get("thinking") is None, f"Completed turn did not clear live_ops.thinking: {done_m['live_ops']}")
                _check(tid_live not in moss._thinking_stages, "Completed turn remained in _thinking_stages")
                done_turn = next(t for t in done_m["turns"] if t["id"] == tid_live)
                _check("thinking_stage" not in done_turn, f"Completed turn still has thinking_stage: {done_turn}")
                done_trace = done_turn.get("trace") or {}
                _check(isinstance(done_trace.get("emotion"), dict) and bool(done_trace["emotion"].get("id")), f"Completed turn trace missing emotion: {done_trace}")
                _check(
                    done_trace.get("stages") == {
                        "perceive": True,
                        "memory": bool(done_trace.get("soul_hits") or done_trace.get("sag_hits") or done_trace.get("rsi_applied")),
                        "route": True,
                        "tools": True,
                        "synthesize": True,
                        "affect": True,
                    },
                    f"Completed turn trace stages mismatch: {done_trace}",
                )

                # Ring buffer recent_turn_traces also carries emotion & stages
                ring = moss.recent_turn_traces("MOSS", limit=5)
                rec = next(r for r in ring if r["turn_id"] == tid_live)
                _check(isinstance(rec.get("emotion"), dict) and isinstance(rec.get("stages"), dict), f"Ring trace missing emotion/stages: {rec}")

                # 4. OP01 active turn is isolated from MOSS
                tid_c = uuid4().hex
                moss._insert_turn({
                    "id": tid_c, "chat_id": chat_c, "user": "OP01 私有思考",
                    "status": "thinking", "reply": None, "source": "holo",
                    "model_id": "local", "model": "mock-local",
                    "created_at": core_mod.now(), "replied_at": None, "receipt": None,
                })
                moss._set_thinking_stage(tid_c, "route", detail="OP01 路由", owner_code="OP01")
                _check((moss.state(owner_code="OP01")["live_ops"].get("thinking") or {}).get("turn_id") == tid_c, "OP01 missing own thinking stage")
                _check(moss.state(owner_code="MOSS")["live_ops"].get("thinking") is None, "OP01 thinking leaked to MOSS")
                moss._update(moss._get(tid_c), status="cancelled")
                _check(moss.state(owner_code="OP01")["live_ops"].get("thinking") is None and tid_c not in moss._thinking_stages, "Cancelled OP01 turn not cleared")
            finally:
                await moss.close()


def main() -> None:
    test_arch_gates_and_line_limits()
    print("[v9.5 Slice 1 1/3] 27 FILE_LINE_LIMITS (stage.js <= 920), AST hygiene & Stage 2 wiring PASS")
    test_trace_builder_emotion_and_stages()
    print("[v9.5 Slice 1 2/3] build_turn_trace & sanitize_turn_trace emotion + 6-stage synapses PASS")
    asyncio.run(test_thinking_stage_telemetry_and_isolation())
    print("[v9.5 Slice 1 3/3] 6-stage thinking telemetry, redaction, owner isolation & live _run lifecycle PASS")
    print("V95_THINKING_VISUALIZER_OK")


if __name__ == "__main__":
    main()
