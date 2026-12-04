"""Offline release contracts for sleep-time distillation, SAG ranking and folder watching."""

from __future__ import annotations

import ast
import asyncio
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

import numpy as np
from aiohttp import CookieJar, web
from aiohttp.test_utils import TestClient, TestServer

from gate_static_audit import LEAF_NO_BRAIN_MODULES, ROOT
from memory_store import now
from sag_embedding import format_auto_recall_evidence, format_search_evidence
from sag_folder_watcher import KnowledgeFolderWatcher
from sag_reranker import rerank_sag_hits
from sag_sources import add_knowledge_folder, sync_knowledge_folder
from sleep_llm_distiller import run_sleep_llm_distillation, set_sleep_distill_preference, sleep_distill_preference


SECRET = "sk-v112-F9u3XtE4JQ5rbL7m"
REPLY_SECRET = "sk-v112-B8Sp3W7fK2gMv9Qd"
FACT = "玄鲸测站的离线备份保存在北侧机柜"
VISITOR = "浮桥承包商的个人消息"
PRIVATE = "跳过记忆的临时便笺"
PROPOSED_RULE = "恢复前先检查离线备份的校验和。"


def verify_leaf_boundary() -> None:
    for module in ("sleep_llm_distiller.py", "sag_reranker.py", "sag_folder_watcher.py"):
        assert module in LEAF_NO_BRAIN_MODULES, module
        imports = []
        for node in ast.walk(ast.parse((ROOT / module).read_text(encoding="utf-8"))):
            if isinstance(node, ast.Import):
                imports.extend(alias.name for alias in node.names)
            elif isinstance(node, ast.ImportFrom):
                imports.append(node.module or "")
        assert all(name.partition(".")[0] != "brain" for name in imports), (module, imports)


def put_turn(db, turn_id: str, user: str, *, owner: str = "MOSS", **fields) -> None:
    with db:
        db.execute("INSERT OR IGNORE INTO chats(id,title,created_at,owner_code) VALUES(?,?,?,?)",
                   (owner, "verifier", now(), owner))
        turn = {"id": turn_id, "status": "replied", "user": user, "reply": "已核对。", **fields}
        db.execute("INSERT INTO turns(id,doc,chat_id) VALUES(?,?,?)",
                   (turn_id, json.dumps(turn, ensure_ascii=False), owner))


async def verify_sleep(moss, data: Path) -> None:
    db = moss.db
    old = moss.sag.upsert_event(content="备用登记本标注南侧旧柜", source="note")
    put_turn(db, "sleep-first", f"{FACT}。接入串 {SECRET}", reply=f"{PROPOSED_RULE} {REPLY_SECRET}")
    put_turn(db, "sleep-guest", f"{VISITOR}。{FACT}。", owner="OP02")
    put_turn(db, "sleep-private", PRIVATE, ignore_memory=True)
    put_turn(db, "sleep-pending", "仍在等待的请求", status="pending")
    calls = []

    async def llm(system: str, prompt: str) -> str:
        calls.append(prompt)
        for forbidden in (SECRET, REPLY_SECRET, PRIVATE, "sleep-pending", "sleep-private"):
            assert forbidden not in system + prompt, forbidden
        expected = next(turn for turn in ("sleep-first", "sleep-repeat", "sleep-guest") if turn in prompt)
        if expected != "sleep-guest":
            assert VISITOR not in prompt and "sleep-guest" not in prompt
        else:
            assert "sleep-first" not in prompt and "sleep-repeat" not in prompt and VISITOR in prompt
        await asyncio.sleep(0)
        extraction = {"facts": [], "lessons": [], "conflicts": []}
        extraction["facts"].append({
            "content": FACT + ("。" if expected == "sleep-repeat" else ""),
            "category": "fact", "confidence": 0.93, "evidence_turn_id": expected, "supersedes": None,
        })
        if expected == "sleep-first":
            extraction["facts"].extend([
                {"content": "置信不足的条目", "category": "fact", "confidence": 0.64,
                 "evidence_turn_id": expected, "supersedes": None},
                {"content": "引用其他指挥员的证据", "category": "fact", "confidence": 0.99,
                 "evidence_turn_id": "sleep-guest", "supersedes": None},
            ])
            extraction["lessons"].append({"trigger": "测站离线恢复", "rule": PROPOSED_RULE,
                                          "confidence": 0.9, "evidence_turn_id": expected})
            extraction["conflicts"].append({"summary": f"两处登记位置不一致 {REPLY_SECRET}",
                                            "existing_hint": f"E#{old['id']}", "new_claim": FACT,
                                            "evidence_turn_id": expected})
        return json.dumps(extraction, ensure_ascii=False)

    kwargs = dict(sag=moss.sag, soul=moss.soul, rsi=moss.rsi, data_dir=data, db_lock=moss._db_lock)
    opted_out = await run_sleep_llm_distillation(db, **kwargs, llm_fn=llm)
    assert opted_out["ok"] and opted_out["skipped"] == "opt_in_required" and not calls, opted_out
    set_sleep_distill_preference(db, "MOSS", True, db_lock=moss._db_lock)
    assert not sleep_distill_preference(db, "OP02", db_lock=moss._db_lock)["enabled"]
    offline = await run_sleep_llm_distillation(db, **kwargs)
    assert offline["ok"] and offline["skipped"] == "endpoint_unconfigured", offline
    first, concurrent = await asyncio.gather(*(
        run_sleep_llm_distillation(db, **kwargs, llm_fn=llm) for _ in range(2)
    ))
    assert first["ok"] and concurrent["ok"] and len(calls) == 1, (first, concurrent)
    assert first["facts_added"] == first["lessons_added"] == first["conflicts_found"] == 1, first
    assert db.execute("SELECT owner_code,content FROM sag_events WHERE source='sleep_llm'").fetchall() == [("MOSS", FACT)]
    assert db.execute("SELECT owner_code,status,rule FROM rsi_lessons WHERE source='sleep_llm'").fetchall() == [
        ("MOSS", "candidate", PROPOSED_RULE),
    ]
    summary, = db.execute("SELECT summary FROM sleep_llm_conflicts WHERE owner_code='MOSS'").fetchone()
    assert "两处登记位置不一致" in summary and REPLY_SECRET not in summary, summary
    assert db.execute("SELECT valid_to FROM sag_events WHERE id=?", (old["id"],)).fetchone() == ("",)

    mirror = data / "hermes_interop" / "moss"
    for name in ("USER.md", "MEMORY.md", "BELIEFS.md"):
        contents = (mirror / name).read_text(encoding="utf-8")
        assert contents.strip() and SECRET not in contents and REPLY_SECRET not in contents
        if name == "BELIEFS.md":
            assert FACT in contents, contents

    put_turn(db, "sleep-repeat", f"再确认一次，{FACT}。")
    repeated = await run_sleep_llm_distillation(db, **kwargs, llm_fn=llm)
    assert repeated["ok"] and repeated["facts_deduplicated"] == 1 and repeated["facts_added"] == 0, repeated
    used, runs = db.execute("SELECT tokens_used,runs FROM sleep_llm_budget").fetchone()
    assert used > 0 and runs == 2, (used, runs)
    guest_opt_out = await run_sleep_llm_distillation(db, **kwargs, llm_fn=llm, owner_code="OP02")
    assert guest_opt_out["skipped"] == "opt_in_required" and len(calls) == 2
    set_sleep_distill_preference(db, "OP02", True, db_lock=moss._db_lock)
    exhausted = await run_sleep_llm_distillation(db, **kwargs, llm_fn=llm, owner_code="OP02", daily_token_budget=used)
    assert exhausted["ok"] and exhausted["skipped"] == "budget_exhausted" and len(calls) == 2, exhausted

    guest = await run_sleep_llm_distillation(db, **kwargs, llm_fn=llm, owner_code="OP02")
    assert guest["ok"] and guest["facts_added"] == 1, guest
    assert db.execute("SELECT owner_code FROM sag_events WHERE source='sleep_llm' ORDER BY owner_code").fetchall() == [
        ("MOSS",), ("OP02",),
    ]
    assert set(db.execute("SELECT owner_code,turn_id FROM sleep_distilled_turns")) == {
        ("MOSS", "sleep-first"), ("MOSS", "sleep-repeat"), ("OP02", "sleep-guest"),
    }
    print("  [OK] redacted owner-scoped distillation, dedup, budget, candidates, conflict journal and Hermes mirrors")


async def verify_consolidation(moss) -> None:
    owner = "OP03"
    evidence_id = "sleep-provider"
    statement = "The astrolabe spindle uses dry-film lubricant."
    put_turn(moss.db, evidence_id, statement, owner=owner)
    mechanical = await moss.consolidator.run_consolidation_async(owner_code=owner)
    assert "sleep_llm" not in mechanical

    calls = []

    async def complete(request):
        body = await request.json()
        assert body["model"] == "sleep-test"
        assert body["response_format"] == {"type": "json_object"}
        assert evidence_id in body["messages"][1]["content"]
        calls.append(body)
        output = {"facts": [{"content": statement, "category": "fact", "confidence": 0.91,
                             "evidence_turn_id": evidence_id, "supersedes": None}], "lessons": [], "conflicts": []}
        content = json.dumps(output) if len(calls) > 1 else "{}"
        return web.json_response({"choices": [{"message": {"content": content}}], "usage": {"total_tokens": 174}})

    provider = web.Application()
    provider.router.add_post("/v1/chat/completions", complete)
    async with TestServer(provider) as upstream:
        used_before, = moss.db.execute("SELECT tokens_used FROM sleep_llm_budget").fetchone()
        with patch.dict(os.environ, {"MOSS_SLEEP_LLM_BASE_URL": str(upstream.make_url("/v1")),
                                     "MOSS_SLEEP_LLM_MODEL": "sleep-test"}):
            skipped = await moss.consolidator.run_consolidation_async(owner_code=owner, enable_llm=True)
            assert skipped["sleep_llm"]["skipped"] == "opt_in_required" and not calls, skipped
            preference = set_sleep_distill_preference(moss.db, owner, True, db_lock=moss._db_lock)
            assert preference["target"] == {
                "kind": "local", "model": "sleep-test", "endpoint": str(upstream.make_url("/")).rstrip("/"),
            }, preference
            malformed = await moss.consolidator.run_consolidation_async(owner_code=owner, enable_llm=True)
            assert malformed["sleep_llm"]["error"] == "invalid_llm_output", malformed
            assert not moss.db.execute("SELECT 1 FROM sleep_distilled_turns WHERE turn_id=?", (evidence_id,)).fetchone()
            retried = await moss.consolidator.run_consolidation_async(owner_code=owner, enable_llm=True)
            assert retried["sleep_llm"]["facts_added"] == 1, retried
        used_after, = moss.db.execute("SELECT tokens_used FROM sleep_llm_budget").fetchone()
    assert len(calls) == 2 and used_after == used_before + 2 * 174, (len(calls), used_before, used_after)
    print("  [OK] opt-in consolidation, OpenAI-compatible JSON transport and retry after malformed output")


async def verify_opt_out_during_distillation(moss) -> None:
    owner = "OP04"
    evidence_id = "sleep-revoked"
    statement = "The bypass valve uses a four millimeter retaining pin."
    put_turn(moss.db, evidence_id, statement, owner=owner)
    lock = moss._db_lock
    set_sleep_distill_preference(moss.db, owner, True, db_lock=lock)

    async def revoke_during_request(_system, prompt):
        assert evidence_id in prompt
        set_sleep_distill_preference(moss.db, owner, False, db_lock=lock)
        return {"facts": [{"content": statement, "category": "fact", "confidence": 0.93,
                           "evidence_turn_id": evidence_id}], "lessons": [], "conflicts": []}

    result = await run_sleep_llm_distillation(
        moss.db, sag=moss.sag, soul=moss.soul, owner_code=owner, db_lock=lock, llm_fn=revoke_during_request,
    )
    assert result["skipped"] == "opt_in_required", result
    assert not moss.db.execute("SELECT 1 FROM sleep_distilled_turns WHERE turn_id=?", (evidence_id,)).fetchone()
    assert not moss.db.execute("SELECT 1 FROM sag_events WHERE owner_code=? AND source='sleep_llm'", (owner,)).fetchone()
    with patch.dict(os.environ, {"MOSS_SLEEP_LLM_BASE_URL": "https://fixture:secret@example.invalid/private?key=token",
                                 "MOSS_SLEEP_LLM_MODEL": "destination-fixture"}):
        target = sleep_distill_preference(moss.db, owner, db_lock=lock)["target"]
    assert target == {"kind": "cloud", "model": "destination-fixture", "endpoint": "https://example.invalid"}
    print("  [OK] revocation discards in-flight distillation and endpoint status omits secrets")


async def verify_scheduled_review_permissions(moss) -> None:
    from brain.registry import TOOL_BY_NAME, scheduled_tool_action_allowed

    assert scheduled_tool_action_allowed("review_self_lessons", {"action": "list"})
    assert scheduled_tool_action_allowed("review_self_lessons", {})
    assert not scheduled_tool_action_allowed("review_self_lessons", {"action": "iterate"})
    assert not scheduled_tool_action_allowed("review_self_lessons", {"action": "retire"})
    actions = ("review_self_lessons", "consolidate_world_model", "play_song")
    schemas = [TOOL_BY_NAME[name].schema for name in actions]

    async def fake_holo(**kwargs):
        dispatch = kwargs["dispatch"]
        for action in ("iterate", "retire"):
            denied = await dispatch("review_self_lessons", {"action": action, "lesson_id": 5})
            assert denied.status == "denied", denied
        listed = await dispatch("review_self_lessons", {"action": "list"})
        assert listed.status != "denied", listed
        previous_reads = latest.call_count
        snapshot = await dispatch("consolidate_world_model", {})
        assert snapshot.ok and str(snapshot) == "已有世界模型快照。", snapshot
        assert latest.call_count == previous_reads + 1
        playback = await dispatch("play_song", {"title": "Night Ferry"})
        assert playback.status == "denied", playback
        return "NO_ALERT"

    with (
        patch("brain.engine.select_tools_for_turn", return_value=schemas),
        patch("assistant_brain.run_holo", side_effect=fake_holo),
        patch.object(moss, "run_rsi_cycle") as iterate,
        patch.object(moss.rsi, "retire_lesson") as retire,
        patch.object(moss.consolidator, "run_consolidation_async") as consolidate,
        patch.object(moss.consolidator, "latest_snapshot", return_value={
            "summary": "已有世界模型快照。", "world_model": {},
        }) as latest,
    ):
        result = await moss.ask_scheduled_prompt("检查已登记的迭代经验。", extra_allowed_tools=list(actions))
        assert result["reply"] == "NO_ALERT", result
    iterate.assert_not_called()
    retire.assert_not_called()
    consolidate.assert_not_called()
    assert all(call.kwargs == {"owner_code": "MOSS"} for call in latest.call_args_list)
    print("  [OK] scheduled capability checks action verbs and denies persistent or playback effects")


def verify_ranking(sag, root: Path) -> None:
    query = "冷光谱仪 暗电流 校准间隔"
    context = (
        "冷光谱仪的运输包装需要吸震支架，避免玻璃窗口沾染颗粒。\n\n"
        "台架运行之前，应登记电源、接地电阻及芯片温度。暗电流曲线随温度变化。\n\n"
        "参考电压的校准间隔由电源组管理，每次更换电路板后单独测量。\n\n"
        "库房门禁由值班人员接管，进入维修区须配戴隔离手套。"
    )
    exact = "[第 4 页]\n冷光谱仪暗电流的校准间隔为 72 小时。"
    distractor = sag.upsert_event(source="doc", title="设备保养与仓储手册", content=context)
    target = sag.upsert_event(source="file", source_ref="report.pdf", title="report.pdf", content=exact)
    candidates = [{**distractor, "content": context, "score": 1.0}, {**target, "content": exact, "score": 0.6}]
    assert rerank_sag_hits(query, candidates)[0]["id"] == target["id"]

    notes = root / "notes.md"
    notes.write_text("# 校准\n\n暗电流校准前需要放置工装并等待温度稳定。", encoding="utf-8")
    sag.ingest_file(notes)
    result = sag.search(query, limit=6, hops=0, touch=False)
    assert result["direct"][0]["id"] == target["id"], result["direct"]
    manual = format_search_evidence(result["direct"], [])
    _, automatic = format_auto_recall_evidence(result["direct"], max_chars=2500)
    for label in ("[出处: report.pdf · 第 4 页]", "[出处: notes.md · # 校准]"):
        assert any(item.get("citation_anchor") == label for item in result["direct"]), result["direct"]
        assert all(label in evidence for evidence in (manual, automatic, result["evidence_text"])), label
    assert str(root) not in manual and all("source_ref" not in hit for hit in result["direct"])
    print("  [OK] sentence-level reranking and PDF/Markdown provenance through SAG and both evidence formatters")


def verify_neural_passages() -> None:
    query = "photovoltaic energy storage"
    match = "A sunlight-powered unit fills a battery"
    distractor = {"id": 1, "content": "Photovoltaic energy storage terminology index", "score": 1.0}
    target = {"id": 2, "content": ("Cabinet plan. Labels. Steel frame. Window rack. Reset pin. " + match), "score": 0.4}

    def vectors(passages):
        matrix = np.zeros((len(passages), 512), dtype=np.float32)
        for idx, passage in enumerate(passages):
            matrix[idx, 0 if passage in (query, match) else 1] = 1.0
        return matrix

    with patch.dict(os.environ, {"MOSS_SAG_NEURAL_EMBED": "1"}), patch("sag_embedding.embed_texts_neural", side_effect=vectors):
        assert rerank_sag_hits(query, [distractor, target])[0]["id"] == 2
    print("  [OK] mocked 512D MaxSim finds a late passage without lexical overlap")


async def verify_watcher(moss, root: Path, data: Path) -> None:
    from serve import application

    folder = root / "observatory"
    folder.mkdir()
    mounted = add_knowledge_folder(moss.db, str(folder), db_lock=moss._db_lock)
    watcher: KnowledgeFolderWatcher = moss.sag_folder_watcher
    with patch("sag_sources.sync_knowledge_folder", wraps=sync_knowledge_folder) as sync:
        watcher.scan_once()
        initial = sync.call_count
        assert watcher.scan_once()["synced_folders"] == 0 and sync.call_count == initial
        path = folder / "instrument.txt"
        path.write_text("Prism encoder serial number DQ140.", encoding="utf-8")
        assert watcher.scan_once()["added_files"] == 1
        path.write_text("Prism encoder serial number VX273 replaces the retired unit.", encoding="utf-8")
        assert watcher.scan_once()["updated_files"] == 1
        current, = moss.db.execute("SELECT content FROM sag_events WHERE source_ref=?", (str(path),)).fetchone()
        assert "VX273" in current and "DQ140" not in current
        path.unlink()
        assert watcher.scan_once()["removed_files"] == 1
        assert watcher.scan_once()["synced_folders"] == 0 and sync.call_count == initial + 3
    assert not moss.db.execute("SELECT 1 FROM sag_folder_files WHERE folder_id=?", (mounted["id"],)).fetchone()
    assert not moss.db.execute("SELECT 1 FROM sag_events WHERE source_ref=?", (str(path),)).fetchone()

    app = application(moss, lambda: "standby", data, 0, "verify-v112", asyncio.Event())
    headers = {"Host": "127.0.0.1:0", "Origin": "http://127.0.0.1:0"}
    async with TestClient(TestServer(app), cookie_jar=CookieJar()) as client:
        for code, expected in (("MOSS", 200), ("OP02", 403)):
            async with client.post("/api/auth/verify", headers=headers, json={"code": code}) as verified:
                assert verified.status == 200, await verified.text()
                cookie = verified.cookies["moss_auth"].value
            async with client.get("/api/brain/sag/sources", headers={**headers, "Cookie": f"moss_auth={cookie}"}) as response:
                payload = await response.json()
                assert response.status == expected, payload
                if expected == 200:
                    status = payload["watcher"]
                    assert status["running"] and status["interval_s"] > 0 and status["last_scan_at"], status
                    assert status["synced_folders"] >= 1 and status["total_changes"] >= 3, status
                else:
                    assert "watcher" not in payload
        guest_headers = {**headers, "Cookie": f"moss_auth={cookie}"}
        async with client.get("/api/brain/sleep-distill", headers=guest_headers) as response:
            settings = await response.json()
            assert response.status == 200 and settings["owner_code"] == "OP02" and settings["enabled"], settings
        async with client.post("/api/brain/sleep-distill/config", headers=guest_headers,
                               json={"enabled": False, "owner_code": "MOSS"}) as response:
            assert response.status == 400, await response.text()
        async with client.post("/api/brain/sleep-distill/config", headers=guest_headers,
                               json={"enabled": False}) as response:
            settings = await response.json()
            assert response.status == 200 and settings["owner_code"] == "OP02" and not settings["enabled"]
        assert sleep_distill_preference(moss.db, "MOSS", db_lock=moss._db_lock)["enabled"]
    assert not watcher.status()["running"]
    print("  [OK] stat-only idle scans, add/update/delete sync, watcher lifecycle and CS/C HTTP permissions")


async def main(root: Path) -> None:
    from core import Moss

    data = root / "runtime"
    moss = Moss(data, "http://127.0.0.1:0/v1", "mock-local", prefer_cloud=False)
    try:
        await verify_sleep(moss, data)
        await verify_consolidation(moss)
        await verify_scheduled_review_permissions(moss)
        await verify_opt_out_during_distillation(moss)
        with patch("sag_reranker._cross_encoder_scores", return_value=None):
            verify_ranking(moss.sag, root)
            verify_neural_passages()
        await verify_watcher(moss, root, data)
    finally:
        await moss.close()


if __name__ == "__main__":
    verify_leaf_boundary()
    with TemporaryDirectory(prefix="moss-v112-") as temp:
        root = Path(temp)
        with patch.dict(os.environ, {
            "MOSS_CONFIG_DIR": str(root / "config"), "MOSS_SAG_NEURAL_EMBED": "0",
            "MOSS_SAG_RERANKER_DIR": "", "MOSS_SLEEP_LLM_BASE_URL": "", "MOSS_SLEEP_LLM_MODEL": "",
        }):
            asyncio.run(main(root))
    print("V112_SLEEP_LLM_AND_RERANKER_OK")
