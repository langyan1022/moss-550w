"""Offline isolated verification suite for MOSS v9.0 Slice G1:
  1. soul_memory.py <= 780L slimming + soul_distiller.py pure leaf extraction,
     100% identity re-export parity, distillation / ranking / markdown / pruning equivalence, zero brain/core/serve imports
  2. brain/engine.py <= 780L slimming + brain/trace_builder.py extraction,
     100% identity re-export parity, 5-route trace sanitization, RSI trace & budget trimming equivalence, zero core/serve imports
  3. release_gate.py <= 950L slimming + gate_static_audit.py extraction,
     100% identity re-export parity, >= 18 FILE_LINE_LIMITS (incl. .py/.js/.css), >= 16 LEAF_NO_BRAIN_MODULES (incl. soul_distiller.py),
     Stage 2 wiring & AST hygiene
"""

from __future__ import annotations

import ast
from pathlib import Path
import sqlite3
import sys
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from brain import engine as brain_engine  # noqa: E402
from brain import trace_builder  # noqa: E402
import gate_static_audit  # noqa: E402
from memory_store import install_schema as install_memory_schema  # noqa: E402
import release_gate  # noqa: E402
from sag_knowledge import SAGKnowledgeBase  # noqa: E402
import soul_distiller  # noqa: E402
import soul_memory  # noqa: E402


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
    visitor = release_gate._AsyncSleepVisitor()
    visitor.visit(tree)
    _check(not visitor.hits, f"Blocking time.sleep in async def in {rel}: {visitor.hits}")


def test_soul_memory_split_and_equivalence() -> None:
    sm_lines = len((ROOT / "soul_memory.py").read_text(encoding="utf-8").splitlines())
    _check(sm_lines <= 780, f"soul_memory.py exceeds v9.0 780L target: {sm_lines}L")

    expected_symbols = (
        "PROFILE_CATEGORIES",
        "MULTI_VALUE_PROFILE_KEYS",
        "MAX_PROMPT_CHARS",
        "MAX_ACTIVE_BELIEFS",
        "MAX_PROFILE_TRAITS",
        "CONSTITUTION_PRINCIPLES",
        "SOUL_SCHEMA_SQL",
        "_DISTILL_RULES",
        "_EPISODIC_CUE_RE",
        "_QUOTED_SEG_RE",
        "_NEGATED_PREFIX_RE",
        "_NEGATED_TURN_RE",
        "_SENSITIVE_PATTERNS",
        "_now_iso",
        "redact_sensitive_text",
        "_parse_iso",
        "_norm_key",
        "merge_multi_value_trait",
        "extract_turn_distillation",
        "format_audit_snapshot",
        "match_episode_refs",
        "select_stale_profile_keys",
        "rank_profile_traits",
        "format_soul_sections",
        "render_markdown_bundle",
    )
    for sym in expected_symbols:
        _check(hasattr(soul_distiller, sym), f"soul_distiller missing {sym}")
        _check(hasattr(soul_memory, sym), f"soul_memory missing re-export {sym}")
        _check(getattr(soul_memory, sym) is getattr(soul_distiller, sym), f"soul_memory.{sym} identity mismatch")

    _audit_ast_hygiene("soul_distiller.py", forbidden_roots={"brain", "core", "serve"})
    _audit_ast_hygiene("soul_memory.py", forbidden_roots={"brain", "core", "serve"})

    # Pure extractor + anti-miswrite checks
    ext_ok = soul_memory.extract_turn_distillation({
        "id": "turn-a001",
        "status": "replied",
        "user": "我常驻在上海，我平时喜欢喝美式，下周三评审星环方案。",
        "reply": "记住了，下周三评审星环方案前我会提醒你。",
    })
    _check(ext_ok is not None, "extract_turn_distillation returned None for valid turn")
    trait_map = {k: v for k, _, v in ext_ok["traits"]}
    _check(trait_map.get("work_city") == "上海" and trait_map.get("drink_pref") == "美式", f"Bad traits: {ext_ok}")
    _check(ext_ok["episode"] is not None and "turn:turn-a00" in ext_ok["episode"]["content"], f"Missing episode: {ext_ok}")

    ext_quoted = soul_memory.extract_turn_distillation({
        "id": "turn-q001",
        "status": "replied",
        "user": "文档里写着“我住在火星”只是示例",
        "reply": "明白。",
    })
    _check(ext_quoted is not None and ext_quoted["skipped_quoted"] == 1 and not ext_quoted["traits"], f"Quoted guard failed: {ext_quoted}")

    ext_neg = soul_memory.extract_turn_distillation({
        "id": "turn-n001",
        "status": "replied",
        "user": "我对花生不过敏了",
        "reply": "好的。",
    })
    _check(ext_neg is not None and ext_neg["skipped_negated"] >= 1 and not ext_neg["traits"], f"Negation guard failed: {ext_neg}")

    ext_sec = soul_memory.extract_turn_distillation({
        "id": "turn-s001",
        "status": "replied",
        "user": "以后叫我 sk-secret1234567890abcdef",
        "reply": "已脱敏。",
    })
    _check(ext_sec is not None and ext_sec["skipped_sensitive"] >= 1 and not ext_sec["traits"], f"Secret guard failed: {ext_sec}")

    # Full SoulEngine isolated :memory: lifecycle
    db = sqlite3.connect(":memory:")
    try:
        install_memory_schema(db)
        sag = SAGKnowledgeBase(db)
        soul = soul_memory.SoulEngine(db, sag)
        soul.upsert_profile(key="work_city", value="北京", category="location", source="user_edit", owner_code="MOSS")
        stats = soul.distill_turns([
            {
                "id": "t-live-01",
                "status": "replied",
                "user": "我住在广州，我平时喜欢喝拿铁，下周二推进星门系统评审。",
                "reply": "收到，已记下星门系统评审安排。",
            },
            {
                "id": "t-live-02",
                "status": "replied",
                "user": "我平时喜欢喝乌龙茶。",
                "reply": "好的。",
            },
        ], owner_code="MOSS")
        _check(stats["scanned"] == 2 and stats["episodes_indexed"] == 1, f"Unexpected distill stats: {stats}")
        # user_edit work_city must NOT be overwritten by distill
        _check(soul.get_profile_trait("work_city", owner_code="MOSS")["value"] == "北京", "user_edit protection failed")
        drink = soul.get_profile_trait("drink_pref", owner_code="MOSS")["value"]
        _check("拿铁" in drink and "乌龙茶" in drink, f"Multi-value trait merge failed: {drink}")

        static_blk, prof_blk = soul.build_soul_sections("下午喝什么咖啡好？", owner_code="MOSS")
        _check("Soul Constitution" in static_blk and "drink_pref" in prof_blk, f"Sections mismatch: {(static_blk, prof_blk)}")
        bundle = soul.export_markdown_bundle(owner_code="MOSS")
        _check(set(bundle.keys()) == {"SOUL.md", "BELIEFS.md", "USER.md", "MEMORY.md"}, f"Bad bundle keys: {bundle.keys()}")
        _check("拿铁" in bundle["USER.md"], "USER.md missing distilled trait")

        removed = soul.invalidate_episodes_matching("星门系统", owner_code="MOSS")
        _check(removed >= 1, f"Expected >= 1 invalidated episode, got {removed}")
    finally:
        db.close()


def test_brain_engine_split_and_equivalence() -> None:
    eng_lines = len((ROOT / "brain" / "engine.py").read_text(encoding="utf-8").splitlines())
    _check(eng_lines <= 780, f"brain/engine.py exceeds v9.0 780L target: {eng_lines}L")

    expected_symbols = (
        "_DIRECT_RULE_SOURCES",
        "_PERSONAL_TOOLS",
        "_extract_soul_hits",
        "sanitize_turn_trace",
        "_make_direct_trace",
        "_fit_lines_budget",
        "_fit_memory_json_budget",
        "collect_world_model_lines",
        "build_rsi_trace",
        "assemble_system_prompt",
        "build_turn_trace",
        "collect_compilable_tools",
    )
    for sym in expected_symbols:
        _check(hasattr(trace_builder, sym), f"brain.trace_builder missing {sym}")
        _check(hasattr(brain_engine, sym), f"brain.engine missing re-export {sym}")
        _check(getattr(brain_engine, sym) is getattr(trace_builder, sym), f"brain.engine.{sym} identity mismatch")

    _audit_ast_hygiene("brain/trace_builder.py", forbidden_roots={"core", "serve"})
    _audit_ast_hygiene("brain/engine.py", forbidden_roots={"core", "serve"})

    # 1. All 5 route types + redaction in sanitize_turn_trace
    tr_del = brain_engine.sanitize_turn_trace({}, {"delegated_job": {"kind": "web_search"}, "reply_ms": 12.34, "holo_tools": ["web_search"]})
    _check(tr_del["route"] == "delegated" and tr_del["provider"] == "delegated:web_search" and tr_del["reply_ms"] == 12.3, str(tr_del))

    tr_dir = brain_engine.sanitize_turn_trace({}, {"source": "timer", "holo_tools": ["set_timer", "set_timer"]})
    _check(tr_dir["route"] == "direct_rule" and tr_dir["tools"] == ["set_timer"], str(tr_dir))

    tr_fo = brain_engine.sanitize_turn_trace(
        {"soul_hits": ["drink:sk-secret1234567890abcdef"]},
        {"failover_provider": {"to": "deepseek", "model": "deepseek-chat"}},
    )
    _check(tr_fo["route"] == "failover" and tr_fo["provider"] == "deepseek" and "sk-secret" not in tr_fo["soul_hits"][0], str(tr_fo))

    tr_loc = brain_engine.sanitize_turn_trace({}, {"model_id": "local", "model": "qwen35-4b"})
    _check(tr_loc["route"] == "local" and tr_loc["provider"] == "local", str(tr_loc))

    tr_cld = brain_engine.sanitize_turn_trace({}, {"model_id": "kimi", "model": "kimi-k2.6"})
    _check(tr_cld["route"] == "cloud" and tr_cld["provider"] == "kimi", str(tr_cld))

    # 2. Soul hits extraction & JSON budget fitting
    hits = brain_engine._extract_soul_hits(
        "【550W 核心准则】\n- 准则A\n【长期协作信念（Soul Beliefs）】\n- 回复直接给结论",
        "【用户画像档案】\n- work_city: 上海",
    )
    _check("belief:回复直接给结论" in hits and "work_city: 上海" in hits, f"Bad soul hits: {hits}")

    trimmed_json = brain_engine._fit_memory_json_budget('记忆列表: ["第一条记忆", "第二条记忆", "第三条很长的记忆内容"]', 28)
    _check(trimmed_json.startswith("记忆列表: [") and trimmed_json.endswith("]"), f"JSON budget trim corrupted: {trimmed_json}")

    # 3. RSI trace & compilable tools
    lessons = [
        {"id": 1, "scope": "tone", "rule": "回答保持简短直接给结论"},
        {"id": 2, "scope": "preference", "rule": "偏好纯黑美式"},
        {"id": 3, "scope": "fact", "rule": "先查本地知识库"},
    ]
    applied, suppressed = brain_engine.build_rsi_trace(
        lessons,
        kept_rsi_ids=[3],
        playbook_ids=[1, 3],
        text="请详细展开分析架构原因",
        literal_repeat=False,
        required=None,
        allow_own_personal=False,
    )
    _check(len(applied) == 1 and applied[0]["id"] == 3, f"Bad applied trace: {applied}")
    sup_reasons = {it["id"]: it["reason"] for it in suppressed}
    _check(sup_reasons.get(1) == "detail_override" and sup_reasons.get(2) == "ignore_personal", f"Bad suppressed trace: {suppressed}")

    comp = brain_engine.collect_compilable_tools(
        [{"name": "web_search", "status": "ok"}, {"name": "search_notes", "status": "error"}],
        used=["web_search", "search_notes", "get_weather"],
        allowlist={"web_search", "search_notes", "get_weather"},
    )
    _check(comp == ["web_search", "get_weather"], f"Bad compilable tools: {comp}")


def test_release_gate_split_and_v90_rules() -> None:
    rg_lines = len((ROOT / "release_gate.py").read_text(encoding="utf-8").splitlines())
    _check(rg_lines <= 950, f"release_gate.py exceeds v9.0 950L target: {rg_lines}L")

    expected_symbols = (
        "ROOT",
        "FUI_PUBLIC",
        "FUI_LINT",
        "LEAF_NO_BRAIN_MODULES",
        "FILE_LINE_LIMITS",
        "collect_core_py_files",
        "run_cmd",
        "_AsyncSleepVisitor",
        "audit_python_architecture",
        "_strip_js_comments_and_strings",
        "_JS_STATIC_IMPORT_RE",
        "_JS_DYNAMIC_IMPORT_RE",
        "_JS_FORBIDDEN_EVAL_RE",
        "audit_js_esm_hygiene",
        "_js_dom_scope",
        "audit_js_contracts",
        "check_i18n_parity",
        "audit_i18n",
        "run_stage_static",
    )
    for sym in expected_symbols:
        _check(hasattr(gate_static_audit, sym), f"gate_static_audit missing {sym}")
        _check(hasattr(release_gate, sym), f"release_gate missing re-export {sym}")
        _check(getattr(release_gate, sym) is getattr(gate_static_audit, sym), f"release_gate.{sym} identity mismatch")

    _audit_ast_hygiene("gate_static_audit.py")
    _audit_ast_hygiene("release_gate.py")

    # Monotonic count & upper-bound checks (>= 18 limits, >= 16 leaf modules)
    limits = release_gate.FILE_LINE_LIMITS
    leaves = release_gate.LEAF_NO_BRAIN_MODULES
    _check(len(limits) >= 18, f"Expected >= 18 FILE_LINE_LIMITS, got {len(limits)}")
    _check(len(leaves) >= 16, f"Expected >= 16 LEAF_NO_BRAIN_MODULES, got {len(leaves)}")
    _check("soul_distiller.py" in leaves, "soul_distiller.py missing from LEAF_NO_BRAIN_MODULES")

    expected_upper_bounds = {
        "soul_memory.py": 850,
        "brain/engine.py": 850,
        "release_gate.py": 1000,
        "fui/public/js/app.js": 1050,
        "fui/public/js/mobile.js": 1150,
        "fui/public/js/modals.js": 1000,
        "fui/public/styles/console.css": 3500,
    }
    for rel, upper in expected_upper_bounds.items():
        val = limits.get(rel)
        _check(isinstance(val, int) and 0 < val <= upper, f"Limit for {rel} expected 0 < limit <= {upper}, got {val}")

    gate_src = (ROOT / "release_gate.py").read_text(encoding="utf-8")
    _check("verify_v90_arch_consolidation.py" in gate_src, "release_gate.py Stage 2 missing verify_v90_arch_consolidation.py")

    # Temp-dir enforcement across .py, .js, and .css limits
    for rel in (
        "soul_memory.py",
        "brain/engine.py",
        "release_gate.py",
        "fui/public/js/app.js",
        "fui/public/js/mobile.js",
        "fui/public/js/modals.js",
        "fui/public/styles/console.css",
    ):
        limit = limits[rel]
        comment = "/* line */\n" if rel.endswith(".css") else ("// line\n" if rel.endswith(".js") else "# line\n")
        with TemporaryDirectory(prefix="v90-limit-ok-") as td:
            r = Path(td)
            target = r / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(comment * limit, encoding="utf-8")
            ok_res = release_gate.audit_python_architecture(root=r, check_line_limits=True)
            _check(ok_res["violations"] == 0 and ok_res["line_limits_checked"] >= 1, f"Exact-limit pass failed for {rel}: {ok_res}")
        with TemporaryDirectory(prefix="v90-limit-fail-") as td:
            r = Path(td)
            target = r / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(comment * (limit + 1), encoding="utf-8")
            try:
                release_gate.audit_python_architecture(root=r, check_line_limits=True)
            except RuntimeError as exc:
                _check(f"{rel}:{limit + 1} exceeds line limit ({limit + 1} > {limit})" in str(exc), str(exc))
            else:
                raise AssertionError(f"Expected {rel} > {limit} gate failure")

    # Temp-dir enforcement for soul_distiller.py leaf zero-brain import rule
    with TemporaryDirectory(prefix="v90-leaf-fail-") as td:
        r = Path(td)
        (r / "soul_distiller.py").write_text("from brain import router\n", encoding="utf-8")
        try:
            release_gate.audit_python_architecture(root=r, check_line_limits=False)
        except RuntimeError as exc:
            _check("soul_distiller.py:1 forbidden import from 'brain'" in str(exc), str(exc))
        else:
            raise AssertionError("Expected soul_distiller.py brain import rejection")


def main() -> None:
    test_soul_memory_split_and_equivalence()
    test_brain_engine_split_and_equivalence()
    test_release_gate_split_and_v90_rules()
    print("V90_ARCH_CONSOLIDATION_OK")


if __name__ == "__main__":
    main()
