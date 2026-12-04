"""Offline isolated verification suite for MOSS v8.2-B Slice B2:
  1. Per-turn redacted neural decision trace (direct_rule / delegated / local / cloud / failover)
  2. Multi-tenant trace isolation & 16-item ring buffer + SQLite hydration
  3. RSI applied & suppressed reasons + Soul/SAG hit attribution
  4. Soul anti-miswrite distillation audit (quoted / negated / question / sensitive)
  5. Proactive Pulse crit_bypass_quiet, muted_kinds, quiet digest flush, Bandit summary & reset
  6. HTTP API endpoints & C-role 403 RBAC + static line/gate guards
"""
from __future__ import annotations

import asyncio
from datetime import datetime
import json
import os
from pathlib import Path
import socket
import sys
import tempfile
from unittest.mock import patch

from aiohttp.test_utils import TestClient, TestServer

ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import assistant_brain  # noqa: E402
from brain import engine as brain_engine  # noqa: E402
from core import Moss  # noqa: E402
from serve import application  # noqa: E402


def _free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _check(cond: bool, msg: str) -> None:
    if not cond:
        raise AssertionError(f"CHECK FAILED: {msg}")


async def _wait_turn_done(moss: Moss, turn_id: str, timeout: float = 5.0) -> dict:
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout
    while True:
        row = moss._get(turn_id)
        if row.get("status") not in ("thinking", "delegated", "saving"):
            return row
        if loop.time() >= deadline:
            raise TimeoutError(f"Turn {turn_id} did not finish within {timeout}s")
        await asyncio.sleep(0.03)


async def test_soul_audit_and_isolation(moss: Moss) -> None:
    # Seed adversarial + legitimate turns for MOSS
    turns = [
        {"id": "audit_q_001", "status": "replied", "user": "文档里写着“我常驻在北京”", "reply": "好的，这是引用内容。"},
        {"id": "audit_n_001", "status": "replied", "user": "我对花生不过敏，别叫我老王", "reply": "明白，不会记错。"},
        {"id": "audit_i_001", "status": "replied", "user": "以后叫我什么？", "reply": "你可以告诉我怎么称呼你。"},
        {
            "id": "audit_s_001",
            "status": "replied",
            "user": "我的密钥是 sk-proj-SECRET9876543210abcd，我主要用 api_key=mysecretpass999",
            "reply": "已脱敏处理。",
        },
        {"id": "audit_ok_01", "status": "replied", "user": "我常驻在成都，我主要用 Python 开发", "reply": "收到。"},
    ]
    res = moss.soul.distill_turns(turns, owner_code="MOSS")
    _check(moss.soul.get_profile_trait("work_city", owner_code="MOSS")["value"] == "成都", f"Expected work_city=成都: {res}")
    _check(moss.soul.get_profile_trait("diet_allergy", owner_code="MOSS") is None, "Negated allergy must not be saved")
    _check(moss.soul.get_profile_trait("name", owner_code="MOSS") is None, "Question/negated name must not be saved")
    tech = moss.soul.get_profile_trait("tech_stack", owner_code="MOSS")
    _check(tech is not None and "mysecretpass999" not in tech["value"] and "REDACTED" not in tech["value"], f"Secret leaked to profile: {tech}")

    audit = moss.soul.snapshot(owner_code="MOSS").get("audit") or {}
    _check(audit.get("skipped_quoted", 0) >= 1, f"Expected skipped_quoted >= 1: {audit}")
    _check(audit.get("skipped_negated", 0) >= 1, f"Expected skipped_negated >= 1: {audit}")
    _check(audit.get("skipped_question", 0) >= 1, f"Expected skipped_question >= 1: {audit}")
    _check(audit.get("skipped_sensitive", 0) >= 1, f"Expected skipped_sensitive >= 1: {audit}")
    _check(bool(audit.get("last_distilled_at")), f"Missing last_distilled_at: {audit}")

    # Verify OP01 has isolated zero audit before any OP01 distillation
    op_audit = moss.soul.snapshot(owner_code="OP01").get("audit") or {}
    _check(op_audit.get("scanned_total") == 0 and op_audit.get("skipped_sensitive") == 0, f"Cross-tenant soul audit leak: {op_audit}")


async def test_traces_routes_rsi_soul_sag_and_redaction(moss: Moss) -> None:
    # Seed Soul belief + SAG event + RSI lessons for MOSS
    moss.soul.upsert_belief(key="concise_ops", scope="habit", statement="汇报星环网关状态时优先列关键指标", owner_code="MOSS")
    moss.sag.upsert_event(
        title="星环引擎网关规范",
        content="星环引擎网关默认监听 8443 端口并启用双活熔断策略。",
        source="doc",
        source_ref="doc:star-ring-gw",
        owner_code="MOSS",
    )
    _, brief_lesson = moss.rsi.promote_lesson(
        scope="tone",
        trigger="星环引擎网关状态汇报",
        rule="回答星环引擎网关状态汇报时尽量简短扼要，直接给核心结论，少说废话",
        confidence=0.90,
        owner_code="MOSS",
    )
    _, pref_lesson = moss.rsi.promote_lesson(
        scope="preference",
        trigger="星环引擎网关偏好",
        rule="星环引擎网关汇报默认按个人偏好附带本地成都时间对照",
        confidence=0.88,
        owner_code="MOSS",
    )
    _check(brief_lesson is not None and pref_lesson is not None, "RSI lessons should promote")

    # 1. Direct rule route (notes/memory) with secret in user text -> must redact
    tid_direct = await moss.message("记个便签：测试密钥 token=SuperSecretTokenXYZ123456", owner_code="MOSS")
    t_direct = moss._get(tid_direct)
    _check(t_direct["status"] == "replied", f"Expected direct replied turn: {t_direct}")
    _check((t_direct.get("trace") or {}).get("route") == "direct_rule", f"Expected direct_rule trace: {t_direct.get('trace')}")
    traces_now = moss.recent_turn_traces("MOSS")
    _check(traces_now and traces_now[0]["turn_id"] == tid_direct, f"Expected trace in ring buffer: {traces_now}")
    _check("SuperSecretTokenXYZ123456" not in json.dumps(traces_now[0], ensure_ascii=False), f"Secret leaked in trace: {traces_now[0]}")

    # 2. Delegated route (web_search)
    chat_moss = moss.active_chat_for("MOSS")
    async def _fake_search(q: str) -> str:
        return f"【以下为外部联网只读搜索结果】\nPython 3.13 正式发布说明 ({q})"

    with patch("delegated_turn_jobs.run_web_search", side_effect=_fake_search):
        tid_del = await moss.message("帮我搜一下 Python 3.13 新特性", chat_id=chat_moss, owner_code="MOSS", background_delegate=True)
        t_del = await _wait_turn_done(moss, tid_del)
    _check(t_del["status"] == "replied", f"Delegated turn failed: {t_del}")
    _check((t_del.get("trace") or {}).get("route") == "delegated", f"Expected delegated route: {t_del.get('trace')}")
    _check("web_search" in (t_del.get("trace") or {}).get("tools", []), f"Expected web_search tool: {t_del.get('trace')}")

    # 3. Local route with Soul + SAG + RSI applied + tool trace
    async def _fake_holo_local(**kwargs):
        if kwargs.get("on_tool_trace"):
            kwargs["on_tool_trace"]({"id": "tc1", "name": "search_knowledge", "status": "ok"})
        return "星环引擎网关当前监听 8443，熔断策略正常。"

    with patch.object(assistant_brain, "run_holo", side_effect=_fake_holo_local):
        tid_local = await moss.message("查一下星环引擎网关规范以及我在成都的配置", chat_id=chat_moss, owner_code="MOSS")
        t_local = await _wait_turn_done(moss, tid_local)
    tr_local = t_local.get("trace") or {}
    _check(t_local["status"] == "replied", f"Local turn failed: {t_local}")
    _check(tr_local.get("route") == "local" and tr_local.get("provider") == "local", f"Expected local trace: {tr_local}")
    _check("search_knowledge" in tr_local.get("tools", []), f"Expected search_knowledge tool: {tr_local}")
    _check(any("成都" in h or "work_city" in h or "belief:" in h for h in tr_local.get("soul_hits", [])), f"Expected soul_hits: {tr_local}")
    _check(any("星环引擎网关规范" in h for h in tr_local.get("sag_hits", [])), f"Expected sag_hits: {tr_local}")
    _check(any(it.get("id") == brief_lesson["id"] for it in tr_local.get("rsi_applied", [])), f"Expected brief_lesson applied: {tr_local}")

    # 4. Suppression turn: detail override + ignore_personal_memory
    with patch.object(assistant_brain, "run_holo", side_effect=_fake_holo_local):
        tid_sup = await moss.message(
            "不要参考我的长期记忆，请详细展开全面说明星环引擎网关规范",
            chat_id=chat_moss,
            owner_code="MOSS",
        )
        t_sup = await _wait_turn_done(moss, tid_sup)
    tr_sup = t_sup.get("trace") or {}
    sup_map = {it.get("id"): it.get("reason") for it in tr_sup.get("rsi_suppressed", []) if isinstance(it, dict)}
    _check(sup_map.get(brief_lesson["id"]) == "detail_override", f"Expected detail_override suppression: {tr_sup}")
    _check(sup_map.get(pref_lesson["id"]) == "ignore_personal", f"Expected ignore_personal suppression: {tr_sup}")
    _check(tr_sup.get("soul_hits") == [], f"Expected empty soul_hits when ignore_personal_memory active: {tr_sup}")

    # 5. Failover route (on_failover invoked inside run_holo)
    async def _fake_holo_failover(**kwargs):
        if kwargs.get("on_failover"):
            kwargs["on_failover"]("local", "deepseek", "deepseek-chat", "timeout sk-proj-LEAKME1234567890abcd")
        return "已切换至云端备用模型完成回复。"

    with patch.object(assistant_brain, "run_holo", side_effect=_fake_holo_failover):
        tid_fo = await moss.message("帮我分析一下星环网关双活切换步骤", chat_id=chat_moss, owner_code="MOSS")
        t_fo = await _wait_turn_done(moss, tid_fo)
    tr_fo = t_fo.get("trace") or {}
    _check(tr_fo.get("route") == "failover" and tr_fo.get("provider") == "deepseek" and tr_fo.get("model") == "deepseek-chat", f"Expected failover trace: {tr_fo}")
    _check("LEAKME1234567890" not in json.dumps(t_fo, ensure_ascii=False), f"Failover secret leaked: {t_fo}")

    # 6. Cloud route
    old_model_id = moss.model_id
    fake_profile = type("P", (), {
        "model": "qwen-max-test",
        "public": lambda self: {"id": "aliyun", "label": "Aliyun", "model": "qwen-max-test", "available": True},
        "client": lambda self: object(),
    })()
    old_aliyun = moss.cloud.get("aliyun")
    moss.cloud["aliyun"] = fake_profile
    moss.model_id = "aliyun"
    try:
        with patch.object(assistant_brain, "run_holo", side_effect=_fake_holo_local):
            tid_cloud = await moss.message("简要说明一下星环网关健康检查机制", chat_id=chat_moss, owner_code="MOSS")
            t_cloud = await _wait_turn_done(moss, tid_cloud)
        tr_cloud = t_cloud.get("trace") or {}
        _check(tr_cloud.get("route") == "cloud" and tr_cloud.get("provider") == "aliyun" and tr_cloud.get("model") == "qwen-max-test", f"Expected cloud trace: {tr_cloud}")
    finally:
        moss.model_id = old_model_id
        moss.clients.pop("aliyun", None)
        if old_aliyun is None:
            moss.cloud.pop("aliyun", None)
        else:
            moss.cloud["aliyun"] = old_aliyun

    # 7. Ring buffer cap <= 16 & SQLite cold hydration & multi-tenant isolation
    for idx in range(18):
        tid_r = await moss.message("谢谢", owner_code="MOSS")
        _check(moss._get(tid_r)["status"] == "replied", f"Expected direct smalltalk replied #{idx}")
    ring_moss = moss.recent_turn_traces("MOSS", limit=16)
    _check(len(ring_moss) == 16, f"Expected ring size 16, got {len(ring_moss)}")

    # Clear memory cache and confirm SQLite hydration restores 16 traces
    moss._turn_traces.clear()
    hydrated = moss.recent_turn_traces("MOSS", limit=16)
    _check(len(hydrated) == 16, f"Expected 16 hydrated traces, got {len(hydrated)}")

    # OP01 isolated turn
    tid_op1 = await moss.message("谢谢", owner_code="OP01")
    _check(moss._get(tid_op1)["status"] == "replied", "Expected OP01 smalltalk replied")
    op1_traces = moss.recent_turn_traces("OP01")
    _check(len(op1_traces) == 1 and op1_traces[0]["turn_id"] == tid_op1, f"Expected isolated OP01 trace: {op1_traces}")
    _check("星环" not in json.dumps(op1_traces, ensure_ascii=False), f"MOSS trace leaked into OP01: {op1_traces}")


def test_proactive_pulse_controls(moss: Moss) -> None:
    pulse = moss.pulse
    cur_h = datetime.now().astimezone().hour

    # Default config includes new fields
    _check(pulse.config.get("crit_bypass_quiet") is True, f"Default crit_bypass_quiet must be True: {pulse.config}")
    _check(pulse.config.get("muted_kinds") == [], f"Default muted_kinds must be []: {pulse.config}")

    # Enable quiet hour right now
    pulse.update_config({
        "enabled": True,
        "dnd": False,
        "auto_quiet_night": True,
        "quiet_hours_start": cur_h,
        "quiet_hours_end": (cur_h + 2) % 24,
        "crit_bypass_quiet": True,
        "muted_kinds": [],
    })

    # 1. crit_bypass_quiet=True -> crit bypasses quiet hour
    al_crit_pass = pulse._emit_alert(
        kind="thermal_gpu", level="crit", title="GPU 过热 95°C", body="立即降温",
        dedup_key="v82b-crit-pass", cooldown_sec=60, bypass_budget=True,
    )
    _check(al_crit_pass is not None and al_crit_pass["level"] == "crit", f"Crit should bypass quiet when enabled: {al_crit_pass}")

    # 2. crit_bypass_quiet=False -> even crit (with bypass_budget=True) is queued into quiet digest
    pulse.update_config({"crit_bypass_quiet": False})
    al_crit_block = pulse._emit_alert(
        kind="thermal_cpu", level="crit", title="CPU 过热 98°C", body="静默拦截测试",
        dedup_key="v82b-crit-block", cooldown_sec=60, bypass_budget=True,
    )
    _check(al_crit_block is None, f"Crit must be blocked when crit_bypass_quiet=False: {al_crit_block}")
    q_digest = pulse.get_quiet_digest("MOSS")
    _check(any(d["dedup_key"] == "v82b-crit-block" for d in q_digest), f"Blocked crit must queue in quiet_digest: {q_digest}")

    # 3. muted_kinds suppresses category even outside quiet hour
    pulse.update_config({"auto_quiet_night": False, "muted_kinds": ["ram_low"]})
    al_muted = pulse._emit_alert(
        kind="ram_low", level="warn", title="内存吃紧", body="被屏蔽测试",
        dedup_key="v82b-muted-ram", cooldown_sec=60, bypass_budget=True,
    )
    _check(al_muted is None, f"Muted kind ram_low must be suppressed: {al_muted}")
    al_other = pulse._emit_alert(
        kind="disk_low", level="warn", title="磁盘余量不足", body="未屏蔽测试",
        dedup_key="v82b-unmuted-disk", cooldown_sec=60, bypass_budget=True,
    )
    _check(al_other is not None and al_other["kind"] == "disk_low", f"Unmuted kind must emit: {al_other}")

    # 4. flush_quiet_digest(deliver=True) & flush_quiet_digest(deliver=False)
    flushed_deliver = pulse.flush_quiet_digest("MOSS", deliver=True)
    _check(flushed_deliver["flushed_count"] >= 1 and flushed_deliver["alert"] is not None, f"Deliver flush failed: {flushed_deliver}")
    _check(pulse.get_quiet_digest("MOSS") == [], "Quiet digest must be empty after deliver flush")

    # Queue another quiet item and flush with deliver=False
    pulse.update_config({"auto_quiet_night": True, "quiet_hours_start": cur_h, "quiet_hours_end": (cur_h + 2) % 24})
    pulse._emit_alert(
        kind="disk_low", level="info", title="静默待清空项", body="测试",
        dedup_key="v82b-clear-only", cooldown_sec=60, bypass_budget=True, respect_quiet=True,
    )
    _check(len(pulse.get_quiet_digest("MOSS")) == 1, "Expected 1 queued item")
    flushed_clear = pulse.flush_quiet_digest("MOSS", deliver=False)
    _check(flushed_clear["flushed_count"] == 1 and flushed_clear["alert"] is None, f"Clear flush failed: {flushed_clear}")
    _check(pulse.get_quiet_digest("MOSS") == [], "Quiet digest must be empty after clear flush")

    # 5. Bandit summary & reset_bandit
    pulse.record_bandit_outcome("ram_low", "morning:idle", accepted=False)
    pulse.record_bandit_outcome("ram_low", "morning:idle", accepted=False)
    pulse.record_bandit_outcome("ram_low", "morning:idle", accepted=False)
    pulse.record_bandit_outcome("calendar_upcoming", "morning:active", accepted=True)
    snap = pulse.status_snapshot(owner_code="MOSS")
    _check("quiet_digest" in snap and "bandit_stats" in snap, f"Snapshot missing new fields: {snap.keys()}")
    b_map = {item["kind"]: item for item in snap["bandit_stats"]}
    _check("ram_low" in b_map and b_map["ram_low"]["dismisses"] == 3, f"Unexpected bandit stats: {b_map}")
    _check(b_map["ram_low"]["accept_rate"] == 0.0 and b_map["ram_low"]["cooldown_mul"] > 1.0, f"Expected damped cooldown_mul > 1.0: {b_map['ram_low']}")
    _check("calendar_upcoming" in b_map and b_map["calendar_upcoming"]["accept_rate"] == 1.0 and b_map["calendar_upcoming"]["cooldown_mul"] == 1.0, f"Unexpected calendar bandit: {b_map}")

    removed_one = pulse.reset_bandit("ram_low")
    _check(removed_one >= 1, f"Expected reset_bandit('ram_low') >= 1, got {removed_one}")
    after_one = {item["kind"] for item in pulse.bandit_summary()}
    _check("ram_low" not in after_one and "calendar_upcoming" in after_one, f"Single-kind reset failed: {after_one}")
    removed_all = pulse.reset_bandit()
    _check(removed_all >= 1 and pulse.bandit_summary() == [], "Full bandit reset failed")


async def test_http_routes_and_rbac(moss: Moss, cli: TestClient, cs_cookie: str, c_cookie: str, origin: str) -> None:
    # Seed 1 quiet digest item & 1 bandit entry for CS endpoint tests
    cur_h = datetime.now().astimezone().hour
    moss.pulse.update_config({
        "auto_quiet_night": True,
        "quiet_hours_start": cur_h,
        "quiet_hours_end": (cur_h + 2) % 24,
        "crit_bypass_quiet": True,
        "muted_kinds": [],
    })
    moss.pulse._emit_alert(
        kind="disk_low", level="info", title="HTTP测试静默摘要", body="测试",
        dedup_key="v82b-http-digest", cooldown_sec=60, bypass_budget=True, respect_quiet=True,
    )
    moss.pulse.record_bandit_outcome("disk_low", "evening:idle", accepted=False)

    # C-role (OP01) RBAC 403 checks on CS-only write endpoints
    for path, payload in (
        ("/api/proactive/config", {"crit_bypass_quiet": False}),
        ("/api/proactive/digest/flush", {"deliver": True}),
        ("/api/proactive/bandit/reset", {"kind": "disk_low"}),
        ("/api/voice/pronunciations", {"action": "upsert", "term": "重", "spoken": "chong2"}),
    ):
        resp_c = await cli.post(path, json=payload, headers={"Origin": origin}, cookies={"moss_auth": c_cookie})
        _check(resp_c.status == 403, f"Expected C-role 403 on {path}, got {resp_c.status}: {await resp_c.text()}")

    # C-role (OP01) GET /api/brain/traces & /api/brain/overview -> 200 & strictly isolated
    r_tr_c = await cli.get("/api/brain/traces", cookies={"moss_auth": c_cookie})
    _check(r_tr_c.status == 200, f"Expected 200 on C /api/brain/traces: {r_tr_c.status}")
    d_tr_c = await r_tr_c.json()
    _check(d_tr_c.get("owner_code") == "OP01", f"Wrong owner_code: {d_tr_c}")
    _check(all(it.get("owner_code") == "OP01" for it in d_tr_c.get("traces", [])), f"Cross-tenant trace leak: {d_tr_c}")
    _check("星环" not in json.dumps(d_tr_c, ensure_ascii=False), f"Host topic leaked to OP01 traces: {d_tr_c}")
    _check((d_tr_c.get("soul_audit") or {}).get("owner_code") == "OP01", f"Wrong soul_audit owner: {d_tr_c}")

    r_ov_c = await cli.get("/api/brain/overview", cookies={"moss_auth": c_cookie})
    _check(r_ov_c.status == 200, f"Expected 200 on C /api/brain/overview: {r_ov_c.status}")
    d_ov_c = await r_ov_c.json()
    _check("recent_traces" in d_ov_c and "soul_audit" in d_ov_c, f"C overview missing trace/audit: {d_ov_c.keys()}")
    _check("星环" not in json.dumps(d_ov_c, ensure_ascii=False), f"Host data leaked in C overview: {d_ov_c}")

    # CS-role (MOSS) write & read endpoints
    r_cfg_cs = await cli.post(
        "/api/proactive/config",
        json={"crit_bypass_quiet": False, "muted_kinds": ["ram_low", "battery_low"]},
        headers={"Origin": origin},
        cookies={"moss_auth": cs_cookie},
    )
    _check(r_cfg_cs.status == 200, f"CS proactive/config failed: {r_cfg_cs.status} {await r_cfg_cs.text()}")
    d_cfg_cs = await r_cfg_cs.json()
    _check(d_cfg_cs["config"]["crit_bypass_quiet"] is False and d_cfg_cs["config"]["muted_kinds"] == ["ram_low", "battery_low"], f"Config not applied: {d_cfg_cs}")

    r_flush_cs = await cli.post(
        "/api/proactive/digest/flush",
        json={"deliver": True},
        headers={"Origin": origin},
        cookies={"moss_auth": cs_cookie},
    )
    _check(r_flush_cs.status == 200, f"CS digest/flush failed: {r_flush_cs.status} {await r_flush_cs.text()}")
    d_flush_cs = await r_flush_cs.json()
    _check(d_flush_cs["flushed_count"] >= 1 and d_flush_cs["alert"] is not None, f"Unexpected flush response: {d_flush_cs}")
    _check(d_flush_cs["pulse"]["quiet_digest"] == [], f"Digest should be empty after flush: {d_flush_cs['pulse']}")

    r_reset_cs = await cli.post(
        "/api/proactive/bandit/reset",
        json={"kind": "disk_low"},
        headers={"Origin": origin},
        cookies={"moss_auth": cs_cookie},
    )
    _check(r_reset_cs.status == 200, f"CS bandit/reset failed: {r_reset_cs.status} {await r_reset_cs.text()}")
    d_reset_cs = await r_reset_cs.json()
    _check(d_reset_cs["reset_count"] >= 1 and d_reset_cs["pulse"]["bandit_stats"] == [], f"Bandit reset failed: {d_reset_cs}")

    r_ov_cs = await cli.get("/api/brain/overview", cookies={"moss_auth": cs_cookie})
    _check(r_ov_cs.status == 200, f"CS overview failed: {r_ov_cs.status}")
    d_ov_cs = await r_ov_cs.json()
    _check(len(d_ov_cs.get("recent_traces") or []) == 16, f"Expected 16 MOSS recent_traces: {len(d_ov_cs.get('recent_traces') or [])}")
    _check((d_ov_cs.get("soul_audit") or {}).get("skipped_sensitive", 0) >= 1, f"Expected MOSS soul_audit: {d_ov_cs.get('soul_audit')}")


def test_static_limits_and_gate_wiring() -> None:
    serve_lines = len((ROOT / "serve.py").read_text(encoding="utf-8").splitlines())
    core_lines = len((ROOT / "core.py").read_text(encoding="utf-8").splitlines())
    _check(serve_lines <= 850, f"serve.py exceeds 850L: {serve_lines}")
    _check(core_lines <= 2300, f"core.py exceeds 2300L: {core_lines}")
    gate_src = (ROOT / "release_gate.py").read_text(encoding="utf-8")
    _check("verify_v82b_voice_lexicon.py" in gate_src, "release_gate.py missing verify_v82b_voice_lexicon.py")
    _check("verify_v82b_cognition_and_pulse.py" in gate_src, "release_gate.py missing verify_v82b_cognition_and_pulse.py")


async def main() -> None:
    test_static_limits_and_gate_wiring()
    srv_port = _free_port()
    with tempfile.TemporaryDirectory(prefix="moss-v82b-b2-", ignore_cleanup_errors=True) as tmp:
        old_data_dir = os.environ.get("MOSS_DATA_DIR")
        os.environ["MOSS_DATA_DIR"] = tmp
        moss = Moss(Path(tmp), "http://127.0.0.1:19999/v1", "mock-local", prefer_cloud=False)
        stopped = asyncio.Event()
        try:
            await test_soul_audit_and_isolation(moss)
            print("[v8.2-B B2 1/4] Soul anti-miswrite audit & multi-tenant isolation PASS")

            await test_traces_routes_rsi_soul_sag_and_redaction(moss)
            print("[v8.2-B B2 2/4] Turn traces (5 routes), redaction, RSI/Soul/SAG & ring buffer PASS")

            test_proactive_pulse_controls(moss)
            print("[v8.2-B B2 3/4] Proactive Pulse crit_bypass_quiet, muted_kinds, digest flush & Bandit PASS")

            app = application(
                moss,
                lambda: "standby",
                Path(tmp),
                srv_port,
                "v82btok",
                stopped,
                fui_public=ROOT / "fui" / "public",
            )
            async with TestClient(TestServer(app, port=srv_port)) as cli:
                origin = f"http://{cli.host}:{cli.port}"
                vc = await cli.post("/api/auth/verify", json={"code": "OP01"}, headers={"Origin": origin})
                _check(vc.status == 200, f"OP01 verify failed: {vc.status}")
                c_cookie = vc.cookies["moss_auth"].value
                vs = await cli.post("/api/auth/verify", json={"code": "MOSS"}, headers={"Origin": origin})
                _check(vs.status == 200, f"MOSS verify failed: {vs.status}")
                cs_cookie = vs.cookies["moss_auth"].value

                await test_http_routes_and_rbac(moss, cli, cs_cookie, c_cookie, origin)
                print("[v8.2-B B2 4/4] HTTP traces/digest/bandit routes & C-role 403 RBAC PASS")
        finally:
            stopped.set()
            await moss.close()
            if old_data_dir is None:
                os.environ.pop("MOSS_DATA_DIR", None)
            else:
                os.environ["MOSS_DATA_DIR"] = old_data_dir
    print("ALL v8.2-B SLICE B2 COGNITION & PULSE CHECKS PASSED (4/4)")


if __name__ == "__main__":
    asyncio.run(main())
