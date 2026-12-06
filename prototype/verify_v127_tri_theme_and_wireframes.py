"""v12.7 Verification: Tri-Theme Native Routing + 12 Engineering Wireframes in SAG (BGE Held-out + RBAC)."""
from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
import py_compile
import sqlite3
import tempfile
from time import perf_counter
from unittest.mock import patch

from aiohttp.test_utils import TestClient, TestServer

from brain.engine import answer as brain_answer
from brain.handler_memory_cognitive import _h_search_knowledge
from brain.handlers import BrainTurnContext
from core import Moss
from gate_static_audit import (
    FILE_LINE_LIMITS,
    LEAF_NO_BRAIN_MODULES,
    MAX_ACTIVE_VERIFIERS,
    ROOT,
    audit_python_architecture,
)
from sag_embedding import NEURAL_MODEL, _resolve_bge_dir
from sag_knowledge import SAGKnowledgeBase
import serve
from wireframe_catalog import (
    WIREFRAME_CATALOG,
    WIREFRAME_PREFIX,
    extract_wireframes_from_sag_hits,
    list_wireframe_catalog,
    seed_wireframe_knowledge,
)


# Held-out semantic blind-test queries: (query, held_out_span_absent_from_prod, expected_wireframe_id)
HELD_OUT_RECALL_CASES = (
    ("核聚变重元素推进器把地球推走是怎么建的", "把地球推走", "engine"),
    ("直达地球同步轨道的缆索轿厢是怎么跑的", "缆索轿厢", "elevator"),
    ("绕月测绘扫描拍到那个基地在哪", "拍到那个基地", "moon"),
    ("MOSS 吊臂单眼终端长什么样", "吊臂单眼终端", "quantum550w"),
    ("极寒冰原运送重货的五轴重卡结构", "五轴重卡", "carrier"),
    ("宇航员在太空舱外抓捕设备的多关节机械爪", "多关节机械爪", "manipulator"),
    ("卫星入轨后摊开收集阳光发电的光伏帆板", "收集阳光发电", "solarWing"),
    ("靠巨大旋转轮圈制造人造重力的地球前哨母站", "制造人造重力", "navigator"),
    ("给月面装推进装置躲开撕裂极限的一号机", "躲开撕裂极限", "lunarEngine"),
    ("地面深空射电大锅是怎么双轴追踪信号的", "射电大锅", "dish"),
)

SHORT_QUERY_CASES = (
    ("太空电梯", "elevator"),
    ("行星发动机", "engine"),
    ("MOSS终端", "quantum550w"),
)

CHITCHAT_ZERO_FALSE_POSITIVE_CASES = (
    "今儿下班好累啊，陪我唠会儿嗑",
    "明早记得提醒我喝牛奶",
    "帮我放首安静的钢琴曲",
    "明天北京天气怎么样会下雨吗",
    "晚上吃红烧肉还是番茄炒蛋好呢",
    "谢谢你啦晚安",
    "今天开会讲了什么项目进度",
    "你好呀！",
    "早上好啊",
    "吃了吗你",
    "周末去哪玩比较好",
)


def _check_static_and_anti_hardcoding() -> None:
    targets = (
        ROOT / "wireframe_catalog.py",
        ROOT / "we2_theme_routes.py",
        ROOT / "serve.py",
        ROOT / "core.py",
        ROOT / "brain/engine.py",
        ROOT / "brain/handler_memory_cognitive.py",
        ROOT / "gate_static_audit.py",
        ROOT / "release_gate.py",
    )
    for path in targets:
        py_compile.compile(str(path), doraise=True)

    assert "wireframe_catalog.py" in LEAF_NO_BRAIN_MODULES
    assert "we2_theme_routes.py" in LEAF_NO_BRAIN_MODULES
    assert "wireframe_catalog.py" in FILE_LINE_LIMITS
    assert "we2_theme_routes.py" in FILE_LINE_LIMITS
    assert MAX_ACTIVE_VERIFIERS >= 59
    assert len(list(ROOT.glob("verify_*.py"))) <= MAX_ACTIVE_VERIFIERS
    audit_python_architecture(ROOT, check_line_limits=True)

    # Ensure zero held-out literal spans leaked into production sources
    prod_files = [ROOT / "wireframe_catalog.py", *sorted((ROOT / "brain").glob("*.py"))]
    for pf in prod_files:
        raw = pf.read_text(encoding="utf-8")
        for _, span, _ in HELD_OUT_RECALL_CASES:
            assert span not in raw, f"Held-out span {span!r} leaked into {pf.name}"

    catalog = list_wireframe_catalog()
    assert len(catalog) == 12, f"Expected 12 wireframes, got {len(catalog)}"
    ids = {item["id"] for item in catalog}
    expected_ids = {
        "engine", "lunarEngine", "navigator", "elevator", "ark", "quantum550w",
        "carrier", "earth", "moon", "dish", "manipulator", "solarWing",
    }
    assert ids == expected_ids, f"Catalog ID mismatch: {ids ^ expected_ids}"
    for item in catalog:
        assert item["zh"] and item["en"] and item["parts"], f"Incomplete catalog entry: {item['id']}"


def _check_sag_seeding_and_bge_recall() -> dict:
    bge_available = _resolve_bge_dir() is not None
    with tempfile.TemporaryDirectory(prefix="moss-v127-sag-") as td:
        db = sqlite3.connect(Path(td) / "sag.sqlite3")
        try:
            sag = SAGKnowledgeBase(db)

            first = seed_wireframe_knowledge(sag)
            assert first == {"seeded": 12, "skipped": 0, "total": 12}, f"First seed mismatch: {first}"

            # Idempotent re-seed must skip all 12 with zero revisions and zero extra rows
            second = seed_wireframe_knowledge(sag)
            assert second == {"seeded": 0, "skipped": 12, "total": 12}, f"Second seed not idempotent: {second}"
            cnt = db.execute(
                "SELECT COUNT(*) FROM sag_events WHERE source='wireframe' AND source_ref LIKE 'wireframe:%'"
            ).fetchone()[0]
            assert cnt == 12, f"Duplicate wireframe rows: {cnt}"
            revs = db.execute("SELECT COUNT(*) FROM sag_event_revisions").fetchone()[0]
            assert revs == 0, f"Unexpected revisions on idempotent re-seed: {revs}"

            if bge_available and sag._vec_ready:
                neural_cnt = db.execute(
                    "SELECT COUNT(*) FROM sag_events WHERE source_ref LIKE 'wireframe:%' AND embed_model=?",
                    (NEURAL_MODEL,),
                ).fetchone()[0]
                assert neural_cnt == 12, f"Expected 12 BGE neural vectors, got {neural_cnt}"

            # 1. Held-out blind semantic recall (both CS MOSS and C visitor C001)
            recall_scores = {}
            for query, _, expected_id in HELD_OUT_RECALL_CASES:
                res_cs = sag.auto_recall(query, allow_private=True, limit=3, min_score=0.38, owner_code="MOSS")
                wfs_cs = extract_wireframes_from_sag_hits(res_cs["items"], explicit=False)
                assert wfs_cs and wfs_cs[0]["id"] == expected_id, (
                    f"CS held-out recall failed for {query!r}: expected {expected_id}, got "
                    f"{[(w['id'], w['score']) for w in wfs_cs]} (raw={[(x.get('pointer_ref'), x.get('score'), x.get('neural_sim')) for x in res_cs['items']]})"
                )
                recall_scores[expected_id] = wfs_cs[0]["score"]

                # C visitor (non-host owner, public sources only) must also hit cleanly
                res_c = sag.auto_recall(query, allow_private=False, limit=3, min_score=0.38, owner_code="C001")
                wfs_c = extract_wireframes_from_sag_hits(res_c["items"], explicit=False)
                assert wfs_c and wfs_c[0]["id"] == expected_id, (
                    f"C visitor recall failed for {query!r}: got {[(w['id'], w['score']) for w in wfs_c]}"
                )

            # 2. Short 4-5 char queries
            for query, expected_id in SHORT_QUERY_CASES:
                res_s = sag.auto_recall(query, allow_private=True, limit=3, min_score=0.44 if len(query) < 6 else 0.38, owner_code="MOSS")
                wfs_s = extract_wireframes_from_sag_hits(res_s["items"], explicit=False)
                assert wfs_s and wfs_s[0]["id"] == expected_id, (
                    f"Short query failed for {query!r}: expected {expected_id}, got {[(w['id'], w['score']) for w in wfs_s]}"
                )

            # 3. Chitchat & non-existent / unrelated negative tests — ZERO false positives!
            for chat_text in (
                *CHITCHAT_ZERO_FALSE_POSITIVE_CASES,
                "Zyphorak",
                "请试读 http://169.254.169.254/ 的网页并只总结可公开的正文。",
            ):
                ms = 0.44 if len(chat_text) < 6 else 0.38
                res_neg = sag.auto_recall(chat_text, allow_private=True, limit=3, min_score=ms, owner_code="MOSS")
                assert not res_neg["items"], (
                    f"False positive auto_recall on {chat_text!r}: "
                    f"{[(x.get('pointer_ref'), x.get('score'), x.get('hop')) for x in res_neg['items']]}"
                )
            # Explicit search for non-existent token must return empty evidence even with 12 wireframes seeded
            res_missing = sag.search("Zyphorak", limit=6, hops=1, touch=False, owner_code="MOSS", include_public=True)
            assert not res_missing["direct"] and not res_missing["hyperedge"], f"Gibberish matched wireframes: {res_missing}"

            # User doc query must not be polluted by unrelated wireframe catalog hits
            sag.upsert_event(content="Iolite M4 型夹具的锁紧扭矩为 7.4 N·m。", title="Iolite 夹具说明", source="doc", pointer_ref="manual://iolite/m4")
            res_doc = sag.search("Iolite 夹具", limit=6, hops=1, touch=False, owner_code="MOSS", include_public=True)
            assert res_doc["direct"] and all(h.get("source") != "wireframe" for h in res_doc["direct"]), (
                f"User doc search polluted by wireframes: {[(h.get('source'), h.get('pointer_ref'), h.get('score')) for h in res_doc['direct']]}"
            )
        finally:
            db.close()
    return {"bge": bge_available, "held_out": len(HELD_OUT_RECALL_CASES), "negatives": len(CHITCHAT_ZERO_FALSE_POSITIVE_CASES), "min_score": min(recall_scores.values())}


async def _check_brain_turn_and_http_routes() -> dict:
    with tempfile.TemporaryDirectory(prefix="moss-v127-http-") as td:
        data_dir = Path(td)
        # Verify isolated Moss default keeps sag_events clean while runtime seed_wireframes=True seeds all 12
        bare_moss = Moss(data_dir / "bare", "http://127.0.0.1:18222/v1", "test-model")
        try:
            bare_cnt = bare_moss.db.execute("SELECT COUNT(*) FROM sag_events").fetchone()[0]
            assert bare_cnt == 0, f"Isolated bare Moss should start with empty sag_events (got {bare_cnt})"
        finally:
            await bare_moss.close()

        assert "seed_wireframes=True" in (ROOT / "serve.py").read_text(encoding="utf-8"), "serve.py must enable seed_wireframes=True"

        moss = Moss(data_dir, "http://127.0.0.1:18222/v1", "test-model", seed_wireframes=True)
        try:
            # Verify Moss.__init__(seed_wireframes=True) automatically seeded all 12 wireframes
            seeded_cnt = moss.db.execute(
                "SELECT COUNT(*) FROM sag_events WHERE source='wireframe' AND source_ref LIKE 'wireframe:%'"
            ).fetchone()[0]
            assert seeded_cnt == 12, f"Moss.__init__(seed_wireframes=True) did not seed 12 wireframes (got {seeded_cnt})"

            # 1. Verify _h_search_knowledge attaches turn.wireframes for both CS and C
            def _make_turn(user_text: str, owner_code: str = "MOSS") -> dict:
                cid = moss.active_chat_for(owner_code)
                tid = f"t-{os.urandom(4).hex()}"
                doc = {
                    "id": tid, "chat_id": cid, "user": user_text, "reply": "",
                    "status": "thinking", "created_at": "2026-12-06T12:00:00",
                    "owner_code": owner_code, "source": "holo",
                }
                with moss.db:
                    moss.db.execute("INSERT INTO turns(id, chat_id, doc) VALUES(?, ?, ?)", (tid, cid, json.dumps(doc, ensure_ascii=False)))
                return doc

            t_sk = _make_turn("查一下方舟空间站建造船坞的结构", owner_code="C002")
            ctx = BrainTurnContext(
                moss=moss, turn=t_sk, token=type("Tok", (), {"cancelled": False})(),
                client=None, text=t_sk["user"], colloquial_text=t_sk["user"], weather_text=t_sk["user"],
                earlier={}, turn_owner="C002", is_host_owner=False, ignore_memory=False,
                allow_personal=False, allow_own_personal=False,
                named=None, jev=None, previous_weather=None, weather_versions=None,
                nearby_location=None, location=None, day_follow=None, short_follow=None,
                follow_forecast=False, song_requested=False, offered_song=False,
                used=[], current_row=lambda: moss._get(t_sk["id"]),
                retain_weather_memory=lambda *a, **k: None, lookup_weather=None,
                allowed_tools=None, available_tools={"search_knowledge"}, no_weather_lookup=True,
            )
            sk_res = await _h_search_knowledge(ctx, {"query": "方舟空间站建造船坞"})
            assert sk_res.ok, f"search_knowledge failed: {sk_res}"
            row_sk = moss._get(t_sk["id"])
            assert row_sk.get("wireframes") and row_sk["wireframes"][0]["id"] == "ark", f"Expected ark wireframe, got {row_sk.get('wireframes')}"
            # Verify public projection preserves all required contract keys
            pub_sk = moss._public_turn(json.dumps(row_sk, ensure_ascii=False), None, chat_id=t_sk["chat_id"], owner_code="C002")
            wf0 = pub_sk["wireframes"][0]
            for req_key in ("id", "zh", "en", "film", "note", "view", "buildOrder", "score", "hit_title", "parts"):
                assert req_key in wf0, f"Missing contract key {req_key} in turn.wireframes[0]"

            # 2. Verify brain.engine.answer attaches wireframes via auto_recall on 4-char query & NOT on chitchat
            async def _fake_holo(**_kw):
                return "这是关于该工程装置的简要说明。"

            with patch("assistant_brain.run_holo", _fake_holo), patch("brain.engine.run_holo", _fake_holo):
                t_auto = _make_turn("太空电梯", owner_code="MOSS")
                await brain_answer(moss, t_auto, type("Tok", (), {"cancelled": False})(), history=[], instructions="")
                row_auto = moss._get(t_auto["id"])
                assert row_auto.get("wireframes") and row_auto["wireframes"][0]["id"] == "elevator", (
                    f"4-char auto_recall failed: {row_auto.get('wireframes')}"
                )

                t_chat = _make_turn("今儿下班好累啊，陪我唠会儿嗑", owner_code="MOSS")
                await brain_answer(moss, t_chat, type("Tok", (), {"cancelled": False})(), history=[], instructions="")
                row_chat = moss._get(t_chat["id"])
                assert not row_chat.get("wireframes"), f"Chitchat unexpectedly attached wireframes: {row_chat.get('wireframes')}"

            # 3. HTTP tri-theme routes, cookie persistence, <base> injection, /wall, /we2-stage/*, CS/C /api/wireframes
            stopped = asyncio.Event()
            app = serve.application(
                moss, lambda: "standby", data_dir, 18999, "tok-v127", stopped,
                fui_public=ROOT / "fui/public",
            )
            # Install a lightweight auth_check simulating CS vs C roles to verify zero HTTP 403
            def _mock_auth(req):
                role = req.headers.get("X-Test-Role", "CS")
                if role == "ANON":
                    return False, None
                code = "MOSS" if role == "CS" else "C009"
                return True, {"code": code, "role": role}

            app["moss_auth_check"] = _mock_auth

            async with TestServer(app) as server:
                # Patch accepted host check to match ephemeral TestServer port
                port = server.port
                async with TestClient(server) as client:
                    # Wait: serve.py checks request.host in accepted_hosts (bound to 18999).
                    # Send Host: 127.0.0.1:18999 so middleware passes cleanly!
                    h_base = {"Host": "127.0.0.1:18999"}

                    # Default / -> WE1 (no query, no cookie)
                    r_def = await client.get("/", headers=h_base)
                    assert r_def.status == 200
                    t_def = await r_def.text()
                    assert '<base href="/fui-we2/">' not in t_def
                    assert "Set-Cookie" not in r_def.headers

                    # ?theme=we2-a -> WE2 + base + meta + tri-wing + Set-Cookie
                    r_a = await client.get("/?theme=we2-a", headers=h_base)
                    assert r_a.status == 200
                    t_a = await r_a.text()
                    assert '<base href="/fui-we2/">' in t_a
                    assert '<meta name="we2-initial-theme" content="we2-a">' in t_a
                    assert 'data-layout="tri-wing"' in t_a
                    sc_a = r_a.headers.get("Set-Cookie", "")
                    assert "moss_fui_theme=we2-a" in sc_a and "SameSite=Lax" in sc_a

                    # Cookie persistence without query
                    r_ck = await client.get("/", headers={**h_base, "Cookie": "moss_fui_theme=we2-a"})
                    assert r_ck.status == 200
                    t_ck = await r_ck.text()
                    assert '<base href="/fui-we2/">' in t_ck and 'content="we2-a"' in t_ck

                    # ?theme=we2-b -> cinema-stage
                    r_b = await client.get("/?theme=we2-b", headers=h_base)
                    assert r_b.status == 200
                    t_b = await r_b.text()
                    assert '<meta name="we2-initial-theme" content="we2-b">' in t_b
                    assert 'data-layout="cinema-stage"' in t_b
                    assert "moss_fui_theme=we2-b" in r_b.headers.get("Set-Cookie", "")

                    # ?theme=we2 alias -> we2-b
                    r_alias = await client.get("/?theme=we2", headers=h_base)
                    assert r_alias.status == 200
                    t_alias = await r_alias.text()
                    assert 'content="we2-b"' in t_alias and 'data-layout="cinema-stage"' in t_alias
                    assert "moss_fui_theme=we2-b" in r_alias.headers.get("Set-Cookie", "")

                    # ?theme=we1 -> switches back to WE1
                    r_w1 = await client.get("/?theme=we1", headers={**h_base, "Cookie": "moss_fui_theme=we2-b"})
                    assert r_w1.status == 200
                    t_w1 = await r_w1.text()
                    assert '<base href="/fui-we2/">' not in t_w1
                    assert "moss_fui_theme=we1" in r_w1.headers.get("Set-Cookie", "")

                    # /wall & /wall.html
                    for wp in ("/wall", "/wall.html"):
                        r_wall = await client.get(wp, headers=h_base)
                        assert r_wall.status == 200, f"{wp} returned {r_wall.status}"
                        tw = await r_wall.text()
                        assert '<base href="/fui-we2/">' in tw and 'data-scene="earth-wall"' in tw

                    # /we2-stage/* & /fui-we2/* static
                    for asset in (
                        "/we2-stage/moss-view.js",
                        "/we2-stage/moss-render.js",
                        "/fui-we2/vendor/we2/we2-wire.js",
                        "/fui-we2/vendor/we2/we2-wire-models.js",
                    ):
                        ra = await client.get(asset, headers=h_base)
                        assert ra.status == 200, f"{asset} returned {ra.status}"
                        assert len(await ra.read()) > 100

                    # /api/wireframes: CS and C both 200 (zero 403), unauthenticated 401
                    for role in ("CS", "C"):
                        rw = await client.get("/api/wireframes", headers={**h_base, "X-Test-Role": role})
                        assert rw.status == 200, f"/api/wireframes failed for {role}: {rw.status}"
                        body = await rw.json()
                        assert body["count"] == 12 and len(body["items"]) == 12

                    r_unauth = await client.get("/api/wireframes", headers={**h_base, "X-Test-Role": "ANON"})
                    assert r_unauth.status == 401, f"Expected 401 for ANON, got {r_unauth.status}"
        finally:
            await moss.close()
    return {"routes": "PASS", "roles": ["CS", "C"]}


def main() -> None:
    t0 = perf_counter()
    _check_static_and_anti_hardcoding()
    sag_stats = _check_sag_seeding_and_bge_recall()
    http_stats = asyncio.run(_check_brain_turn_and_http_routes())
    dt = round(perf_counter() - t0, 2)
    print(f"V127_TRI_THEME_AND_WIREFRAMES_OK ({dt}s) sag={sag_stats} http={http_stats}")


if __name__ == "__main__":
    main()
