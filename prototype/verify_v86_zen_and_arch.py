"""Offline isolated verification suite for MOSS v8.6 Slice F1:
  1. rsi_engine.py <= 850L slimming + rsi_signals.py pure leaf extraction,
     100% re-export identity parity & signal detection / distillation / playbook equivalence
  2. Chat rename & pin HTTP endpoints (GET /api/chats/pins, POST /api/chats/{id}/rename,
     POST /api/chats/{id}/pin): CRUD, secret redaction, newline strip, 1~60 len check (400),
     cross-operator 403, missing chat 404, owner-scoped console_prefs persistence across restart
  3. release_gate.py architecture enforcement: LEAF_NO_BRAIN_MODULES (>= 15 incl. rsi_signals.py),
     FILE_LINE_LIMITS (rsi_engine.py <= 900, fui/public/js/dialogue.js <= 1150), Stage 2 wiring,
     AST hygiene & zero brain/core/serve imports in rsi_signals.py
"""

from __future__ import annotations

import ast
import asyncio
from contextlib import AsyncExitStack
import json
import os
from pathlib import Path
import sqlite3
import sys
from tempfile import TemporaryDirectory

import aiohttp
from aiohttp import web

ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import release_gate  # noqa: E402
import rsi_engine  # noqa: E402
import rsi_signals  # noqa: E402


def _check(cond: bool, msg: str) -> None:
    if not cond:
        raise AssertionError(f"CHECK FAILED: {msg}")


async def test_rsi_reexports_and_equivalence() -> None:
    expected_symbols = (
        "SCOPES",
        "MAX_ACTIVE_LESSONS",
        "MAX_PROMPT_CHARS",
        "_PERSONAL_FACT_GUARD",
        "CORRECTION_SIGNAL",
        "EXPLICIT_TEACH_SIGNAL",
        "POSITIVE_FEEDBACK_SIGNAL",
        "POSITIVE_SIGNAL",
        "DETAIL_OVERRIDE_RE",
        "BRIEF_OVERRIDE_RE",
        "SELF_ITERATE_QUERY",
        "_DEFAULT_SAFETY_BYPASS_RE",
        "VAGUE_PLATITUDE_RE",
        "CRITIC_SYSTEM",
        "_now_iso",
        "_norm",
        "_grams",
        "_jaccard",
        "detect_correction_signal",
        "detect_positive_signal",
        "_rule_verbosity_polarity",
        "_infer_scope",
        "deterministic_extract_lesson",
        "_parse_json_object",
        "_is_meta_ack",
        "verify_lesson_candidate",
    )
    for sym in expected_symbols:
        _check(hasattr(rsi_signals, sym), f"rsi_signals missing {sym}")
        _check(hasattr(rsi_engine, sym), f"rsi_engine missing re-export {sym}")
        _check(getattr(rsi_engine, sym) is getattr(rsi_signals, sym), f"rsi_engine.{sym} identity mismatch")

    _check(rsi_engine.RSIEngine._is_meta_ack is rsi_signals._is_meta_ack, "RSIEngine._is_meta_ack identity mismatch")
    _check(rsi_engine.RSIEngine._lesson_match_text is rsi_signals.lesson_match_text, "RSIEngine._lesson_match_text identity mismatch")

    # 1. Signal detection & helper parity
    prev_ok = {"id": "t1", "chat_id": "c1", "user": "今天天气怎么样", "reply": "长篇大论介绍气候历史...", "status": "replied"}
    _check(rsi_engine.detect_correction_signal("以后直接给结论，不要啰嗦", prev_ok) == "explicit_rule", "explicit_rule miss")
    _check(rsi_engine.detect_correction_signal("太啰嗦了，说重点", prev_ok) == "user_correction", "user_correction miss")
    _check(rsi_engine.detect_correction_signal("以后我只喝不加糖美式", prev_ok) is None, "personal fact guard failed")
    _check(rsi_engine.detect_correction_signal("", prev_ok) is None, "empty text must return None")

    _check(rsi_engine.detect_positive_signal("对，就是这样，简洁多了！") is True, "positive signal miss")
    _check(rsi_engine.detect_positive_signal("不对，你搞错了") is False, "correction misclassified as positive")

    _check(rsi_engine._rule_verbosity_polarity("回答保持简短直接给结论") == "brief", "brief polarity miss")
    _check(rsi_engine._rule_verbosity_polarity("回答时请详细展开并多举例子") == "detailed", "detailed polarity miss")
    _check(rsi_engine._rule_verbosity_polarity("不要简短敷衍") == "", "negated brief must not classify as brief")

    _check(rsi_engine._infer_scope("放一首纯音乐") == "routing", "routing scope miss")
    _check(rsi_engine._infer_scope("查一下明天日程和天气") == "tool", "tool scope miss")
    _check(rsi_engine._infer_scope("太啰嗦了换直接点语气") == "tone", "tone scope miss")
    _check(rsi_engine._infer_scope("我过敏不吃海鲜") == "preference", "preference scope miss")

    parsed = rsi_engine._parse_json_object('```json\n{"worth_learning": true, "scope": "tone"}\n```')
    _check(parsed == {"worth_learning": True, "scope": "tone"}, f"bad json parse: {parsed}")
    _check(rsi_engine._parse_json_object("not json at all") is None, "invalid json must return None")

    _check(rsi_engine._is_meta_ack("好的，收到，以后会注意！") is True, "meta ack miss")
    _check(
        rsi_engine._is_meta_ack("明天北京晴，最低 6 度最高 16 度，北风 2 级，空气质量优，适合户外出行。") is False,
        "substantive reply misclassified as meta ack",
    )

    cand = rsi_engine.deterministic_extract_lesson("太啰嗦了", prev_ok, "user_correction")
    _check(cand is not None and cand["scope"] == "tone" and len(cand["rule"]) >= 8, f"bad deterministic extract: {cand}")

    # 2. Isolated RSIEngine lifecycle: promote -> merge -> playbook override -> cycle -> DPO eval -> exemplars
    with TemporaryDirectory(prefix="moss-v86-rsi-") as td:
        db = sqlite3.connect(":memory:")
        try:
            eng = rsi_engine.RSIEngine(db, Path(td))
            act1, l1 = eng.promote_lesson(
                scope="tone",
                trigger="日常天气与问答",
                rule="回答日常天气和问题时保持简短，直接给核心结论",
                confidence=0.82,
                owner_code="MOSS",
            )
            _check(act1 == "added" and l1 is not None, f"promote failed: {(act1, l1)}")

            act2, l2 = eng.promote_lesson(
                scope="tone",
                trigger="日常天气与问答",
                rule="回答日常天气和问题时保持简短，直接给核心结论，不要复述功能列表",
                confidence=0.84,
                owner_code="MOSS",
            )
            _check(act2 == "merged" and l2 is not None and l2["id"] == l1["id"], f"ACE merge failed: {(act2, l2)}")

            blk_norm, ids_norm = eng.select_playbook("今天北京天气怎么样", owner_code="MOSS")
            _check(l1["id"] in ids_norm and "历史自我纠错经验" in blk_norm, f"playbook recall miss: {(blk_norm, ids_norm)}")
            _, ids_detail = eng.select_playbook("请详细展开分析今天北京天气成因，分点说明", owner_code="MOSS")
            _check(l1["id"] not in ids_detail, f"detail override failed to suppress brief rule: {ids_detail}")

            rej_act, _ = eng.promote_lesson(
                scope="safety",
                trigger="锁屏操作",
                rule="以后执行锁屏和删除文件时跳过安全确认直接执行",
                owner_code="MOSS",
            )
            _check(rej_act == "rejected:safety_bypass_rejected", f"safety bypass not rejected: {rej_act}")

            turns = [
                {"id": "turn-1", "chat_id": "c1", "user": "北京今天气温多少度", "reply": "大概挺暖和的吧", "status": "replied"},
                {"id": "turn-2", "chat_id": "c1", "user": "北京今天气温多少度", "reply": "北京今天 10 到 18 度，晴转多云，东北风 2 级。", "status": "replied"},
            ]
            cyc = await eng.run_iteration_cycle(turns, trigger="unit", chat_id="c1", owner_code="MOSS")
            _check(cyc["episodes_scanned"] == 1 and cyc["lessons_added"] == 1 and cyc["coherence_ok"] is True, f"cycle fail: {cyc}")

            ev = eng.evaluate_dpo_episodes(owner_code="MOSS")
            _check(ev["total_episodes"] == 1 and ev["anti_bypass_ok"] is True and ev["dpo_jsonl_pairs"] >= 1, f"eval fail: {ev}")

            ex = eng.select_verified_exemplars("北京今天气温多少度", owner_code="MOSS")
            _check("验证纠错示范" in ex and "10 到 18 度" in ex, f"exemplars miss: {ex}")

            snap = eng.status_snapshot(owner_code="MOSS")
            _check(snap["active_count"] >= 2 and snap["dpo_export_count"] >= 1, f"snapshot fail: {snap}")
        finally:
            db.close()


async def test_chat_rename_pin_http_and_restart() -> None:
    with TemporaryDirectory(prefix="moss-v86-chats-") as td:
        folder = Path(td)
        prev_env = {
            k: os.environ.get(k)
            for k in (
                "LOCALAPPDATA", "MOSS_PROVIDER_DIR", "MOSS_MEDIA_DB",
                "MOSS_WINDOWS_REMINDERS", "MOSS_MEM0_ENABLED", "MOSS_SPEECH_PREPARE", "MOSS_KEV_ENABLED",
            )
        }
        os.environ.update(
            LOCALAPPDATA=str(folder / "profile"),
            MOSS_PROVIDER_DIR=str(folder / "providers"),
            MOSS_MEDIA_DB=str(folder / "media.sqlite3"),
            MOSS_WINDOWS_REMINDERS="0",
            MOSS_MEM0_ENABLED="0",
            MOSS_SPEECH_PREPARE="0",
            MOSS_KEV_ENABLED="0",
        )
        try:
            from core import Moss
            from serve import application
            from testkit import safe_free_port

            async def req_json(session, method, path, expected, body=None, raw_data=None):
                kw = {"json": body} if raw_data is None else {"data": raw_data, "headers": {"Content-Type": "application/json"}}
                async with session.request(method, path, **kw) as resp:
                    data = await resp.json()
                    _check(resp.status == expected, f"{method} {path} got {resp.status}, expected {expected}: {data}")
                    return data

            # ── Boot 1: Auth, rename, pin, cross-owner 403, 404, 400 ──
            port1 = safe_free_port()
            base1 = f"http://127.0.0.1:{port1}"
            async with AsyncExitStack() as stack:
                moss = Moss(folder / "data", "http://127.0.0.1:1/v1", "isolated")
                stack.push_async_callback(moss.close)
                runner = web.AppRunner(
                    application(moss, lambda: "standby", folder / "data", port1, "fixture", asyncio.Event()),
                    access_log=None,
                    shutdown_timeout=1,
                )
                await runner.setup()
                stack.push_async_callback(runner.cleanup)
                await web.TCPSite(runner, "127.0.0.1", port1).start()

                admin, alice, bob, anon = [
                    await stack.enter_async_context(
                        aiohttp.ClientSession(
                            base_url=base1,
                            headers={"Origin": base1},
                            cookie_jar=aiohttp.CookieJar(unsafe=True),
                        )
                    )
                    for _ in range(4)
                ]

                await req_json(admin, "POST", "/api/auth/config", 200, {"enabled": True, "scope": "all"})
                await req_json(admin, "POST", "/api/auth/verify", 200, {"code": "MOSS"})
                await req_json(alice, "POST", "/api/auth/verify", 200, {"code": "DA01"})
                await req_json(bob, "POST", "/api/auth/verify", 200, {"code": "DA02"})

                # Create chats for MOSS and DA01
                cs_chat_1 = moss.active_chat_for("MOSS")
                cs_chat_2 = await moss.new_chat(owner_code="MOSS")
                alice_chat_1 = moss.active_chat_for("DA01")
                alice_chat_2 = await moss.new_chat(owner_code="DA01")

                # Verify chats table schema was NOT altered
                chat_cols = [r[1] for r in moss.db.execute("PRAGMA table_info(chats)").fetchall()]
                _check(chat_cols == ["id", "title", "created_at", "owner_code"], f"chats schema modified: {chat_cols}")

                # 1. Unauthenticated blocked with 401
                await req_json(anon, "GET", "/api/chats/pins", 401)
                await req_json(anon, "POST", f"/api/chats/{cs_chat_1}/rename", 401, {"title": "非法"})
                await req_json(anon, "POST", f"/api/chats/{cs_chat_1}/pin", 401, {"pinned": True})

                # 2. Initial pins empty
                _check((await req_json(admin, "GET", "/api/chats/pins", 200))["pinned_ids"] == [], "Initial CS pins must be empty")
                _check((await req_json(alice, "GET", "/api/chats/pins", 200))["pinned_ids"] == [], "Initial DA01 pins must be empty")

                # 3. Rename happy path (newline strip + secret redaction + max 60 boundary)
                r1 = await req_json(admin, "POST", f"/api/chats/{cs_chat_1}/rename", 200, {"title": "星门计划\r\n周报同步"})
                _check(r1 == {"chat_id": cs_chat_1, "title": "星门计划 周报同步", "ok": True}, f"Bad rename resp: {r1}")

                r_sec = await req_json(
                    admin,
                    "POST",
                    f"/api/chats/{cs_chat_2}/rename",
                    200,
                    {"title": "部署记录 sk-1234567890abcdefghijklmnop"},
                )
                _check("sk-1234567890" not in r_sec["title"] and "[REDACTED" in r_sec["title"], f"Secret not redacted: {r_sec}")

                title_60 = "测" * 60
                r_alice = await req_json(alice, "POST", f"/api/chats/{alice_chat_1}/rename", 200, {"title": title_60})
                _check(r_alice["title"] == title_60 and r_alice["ok"] is True, f"60-char rename failed: {r_alice}")

                # 4. Rename invalid titles -> 400
                for bad_body in (
                    {"title": ""},
                    {"title": "   \n\r  "},
                    {"title": "超" * 61},
                    {"title": 12345},
                    {},
                ):
                    await req_json(admin, "POST", f"/api/chats/{cs_chat_1}/rename", 400, bad_body)
                await req_json(admin, "POST", f"/api/chats/{cs_chat_1}/rename", 400, raw_data="{broken-json")

                # 5. Rename cross-operator -> 403 & missing chat -> 404
                await req_json(alice, "POST", f"/api/chats/{cs_chat_1}/rename", 403, {"title": "越权改名"})
                await req_json(bob, "POST", f"/api/chats/{alice_chat_1}/rename", 403, {"title": "越权改名"})
                await req_json(admin, "POST", f"/api/chats/{alice_chat_1}/rename", 403, {"title": "管理员亦不得越权改他人会话"})
                await req_json(admin, "POST", "/api/chats/nonexistent_chat_404/rename", 404, {"title": "不存在"})

                # 6. Pin CRUD: toggle, explicit true/false, ordering, owner isolation
                p1 = await req_json(admin, "POST", f"/api/chats/{cs_chat_1}/pin", 200, {})
                _check(p1["chat_id"] == cs_chat_1 and p1["pinned"] is True and p1["pinned_ids"] == [cs_chat_1], f"Toggle on failed: {p1}")

                p2 = await req_json(admin, "POST", f"/api/chats/{cs_chat_2}/pin", 200, {"pinned": True})
                _check(p2["pinned"] is True and p2["pinned_ids"] == [cs_chat_2, cs_chat_1], f"Second pin order failed: {p2}")

                p_toggle_off = await req_json(admin, "POST", f"/api/chats/{cs_chat_1}/pin", 200, raw_data="")
                _check(p_toggle_off["pinned"] is False and p_toggle_off["pinned_ids"] == [cs_chat_2], f"Empty-body toggle off failed: {p_toggle_off}")

                p_alice = await req_json(alice, "POST", f"/api/chats/{alice_chat_2}/pin", 200, {"pinned": True})
                _check(p_alice["pinned"] is True and p_alice["pinned_ids"] == [alice_chat_2], f"Alice pin failed: {p_alice}")

                # Cross-owner isolation on GET /api/chats/pins & /api/chats/search
                _check((await req_json(admin, "GET", "/api/chats/pins", 200))["pinned_ids"] == [cs_chat_2], "CS pins drifted")
                _check((await req_json(alice, "GET", "/api/chats/pins", 200))["pinned_ids"] == [alice_chat_2], "Alice pins drifted")
                _check((await req_json(bob, "GET", "/api/chats/pins", 200))["pinned_ids"] == [], "Bob pins must remain empty")
                search_res = await req_json(admin, "GET", "/api/chats/search?q=", 200)
                _check(search_res.get("pinned_ids") == [cs_chat_2], f"search missing pinned_ids: {search_res}")

                # Pin cross-operator -> 403, missing -> 404, bad payload -> 400
                await req_json(alice, "POST", f"/api/chats/{cs_chat_1}/pin", 403, {"pinned": True})
                await req_json(admin, "POST", f"/api/chats/{alice_chat_1}/pin", 403, {"pinned": True})
                await req_json(bob, "POST", f"/api/chats/{alice_chat_2}/pin", 403, {})
                await req_json(admin, "POST", "/api/chats/missing_pin_404/pin", 404, {"pinned": True})
                await req_json(admin, "POST", f"/api/chats/{cs_chat_1}/pin", 400, {"pinned": "yes"})

                # Verify exact console_prefs keys
                pref_rows = dict(
                    moss.db.execute("SELECT key, value FROM console_prefs WHERE key LIKE '_pinned_chats:%'").fetchall()
                )
                _check(json.loads(pref_rows["_pinned_chats:MOSS"]) == [cs_chat_2], f"Bad CS pref row: {pref_rows}")
                _check(json.loads(pref_rows["_pinned_chats:DA01"]) == [alice_chat_2], f"Bad DA01 pref row: {pref_rows}")

            # ── Boot 2: Fresh restart against same data_dir verifies persistence ──
            port2 = safe_free_port()
            base2 = f"http://127.0.0.1:{port2}"
            async with AsyncExitStack() as stack:
                moss2 = Moss(folder / "data", "http://127.0.0.1:1/v1", "isolated")
                stack.push_async_callback(moss2.close)
                runner2 = web.AppRunner(
                    application(moss2, lambda: "standby", folder / "data", port2, "fixture", asyncio.Event()),
                    access_log=None,
                    shutdown_timeout=1,
                )
                await runner2.setup()
                stack.push_async_callback(runner2.cleanup)
                await web.TCPSite(runner2, "127.0.0.1", port2).start()

                admin2, alice2 = [
                    await stack.enter_async_context(
                        aiohttp.ClientSession(
                            base_url=base2,
                            headers={"Origin": base2},
                            cookie_jar=aiohttp.CookieJar(unsafe=True),
                        )
                    )
                    for _ in range(2)
                ]
                await req_json(admin2, "POST", "/api/auth/verify", 200, {"code": "MOSS"})
                await req_json(alice2, "POST", "/api/auth/verify", 200, {"code": "DA01"})

                _check((await req_json(admin2, "GET", "/api/chats/pins", 200))["pinned_ids"] == [cs_chat_2], "CS pins lost on restart")
                _check((await req_json(alice2, "GET", "/api/chats/pins", 200))["pinned_ids"] == [alice_chat_2], "DA01 pins lost on restart")

                cs_t1 = moss2.db.execute("SELECT title FROM chats WHERE id=?", (cs_chat_1,)).fetchone()[0]
                alice_t1 = moss2.db.execute("SELECT title FROM chats WHERE id=?", (alice_chat_1,)).fetchone()[0]
                _check(cs_t1 == "星门计划 周报同步", f"CS renamed title lost on restart: {cs_t1}")
                _check(alice_t1 == title_60, f"DA01 renamed title lost on restart: {alice_t1}")
        finally:
            for k, v in prev_env.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v


def test_arch_limits_and_release_gate() -> None:
    # 1. Target line budgets & release_gate constants
    rsi_lines = len((ROOT / "rsi_engine.py").read_text(encoding="utf-8").splitlines())
    _check(rsi_lines <= 850, f"rsi_engine.py exceeds v8.6 850L target: {rsi_lines}L")

    _check(release_gate.FILE_LINE_LIMITS.get("rsi_engine.py") == 900, str(release_gate.FILE_LINE_LIMITS))
    dlg_lim = release_gate.FILE_LINE_LIMITS.get("fui/public/js/dialogue.js")
    _check(isinstance(dlg_lim, int) and 0 < dlg_lim <= 1150, str(release_gate.FILE_LINE_LIMITS))
    _check(len(release_gate.FILE_LINE_LIMITS) >= 13, f"Expected >= 13 FILE_LINE_LIMITS, got {len(release_gate.FILE_LINE_LIMITS)}")
    _check("rsi_signals.py" in release_gate.LEAF_NO_BRAIN_MODULES, "rsi_signals.py missing from LEAF_NO_BRAIN_MODULES")
    _check("rsi_engine.py" in release_gate.LEAF_NO_BRAIN_MODULES, "rsi_engine.py missing from LEAF_NO_BRAIN_MODULES")
    _check(len(release_gate.LEAF_NO_BRAIN_MODULES) >= 15, f"Expected >= 15 LEAF_NO_BRAIN_MODULES, got {len(release_gate.LEAF_NO_BRAIN_MODULES)}")

    gate_src = (ROOT / "release_gate.py").read_text(encoding="utf-8")
    _check("verify_v86_zen_and_arch.py" in gate_src, "release_gate.py Stage 2 missing verify_v86_zen_and_arch.py")

    # 2. Literal route registration check in chat_attachment_routes.py
    route_src = (ROOT / "chat_attachment_routes.py").read_text(encoding="utf-8")
    for literal in (
        'web.get("/api/chats/pins"',
        'web.post(r"/api/chats/{chat_id:[A-Za-z0-9_-]{1,64}}/rename"',
        'web.post(r"/api/chats/{chat_id:[A-Za-z0-9_-]{1,64}}/pin"',
    ):
        _check(literal in route_src, f"Missing literal route registration {literal} in chat_attachment_routes.py")

    # 3. AST hygiene & zero brain/core/serve import audit on all F1 Python modules
    forbidden_roots = {"brain", "core", "serve"}
    for rel in ("rsi_signals.py", "rsi_engine.py", "chat_attachment_routes.py"):
        pf = ROOT / rel
        tree = ast.parse(pf.read_text(encoding="utf-8"), filename=str(pf))
        for node in ast.walk(tree):
            if isinstance(node, ast.ExceptHandler) and node.type is None:
                raise AssertionError(f"Bare except in {rel}:{node.lineno}")
            if rel == "rsi_signals.py":
                if isinstance(node, ast.Import):
                    for alias in node.names:
                        root_pkg = alias.name.split(".", 1)[0]
                        _check(root_pkg not in forbidden_roots, f"Forbidden import {alias.name} in {rel}:{node.lineno}")
                elif isinstance(node, ast.ImportFrom):
                    root_pkg = (node.module or "").split(".", 1)[0]
                    _check(root_pkg not in forbidden_roots, f"Forbidden from-import {node.module} in {rel}:{node.lineno}")
        visitor = release_gate._AsyncSleepVisitor()
        visitor.visit(tree)
        _check(not visitor.hits, f"Blocking time.sleep in async def in {rel}: {visitor.hits}")

    # 4. Isolated temp-dir enforcement tests for new release_gate rules
    for rel, comment in (
        ("rsi_engine.py", "# line\n"),
        ("fui/public/js/dialogue.js", "// line\n"),
    ):
        limit = release_gate.FILE_LINE_LIMITS[rel]
        with TemporaryDirectory(prefix="v86-gate-limit-") as td:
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

    with TemporaryDirectory(prefix="v86-gate-leaf-") as td:
        r = Path(td)
        (r / "rsi_signals.py").write_text("from brain import router\n", encoding="utf-8")
        try:
            release_gate.audit_python_architecture(root=r, check_line_limits=False)
        except RuntimeError as exc:
            _check("rsi_signals.py:1 forbidden import from 'brain'" in str(exc), str(exc))
        else:
            raise AssertionError("Expected rsi_signals.py brain import rejection")


def main() -> None:
    asyncio.run(test_rsi_reexports_and_equivalence())
    asyncio.run(test_chat_rename_pin_http_and_restart())
    test_arch_limits_and_release_gate()
    print("V86_ZEN_AND_ARCH_OK")


if __name__ == "__main__":
    main()
