"""Offline isolated verification suite for MOSS v8.3 Slice C1:
  1. core_state_mixin extraction, symbol re-exports & monkeypatch compatibility + zero-cycle / AST hygiene
  2. turn_suggestions deterministic follow-up engine: all domains, dedup, redaction, C/CS RBAC filtering
  3. state.live_ops multi-tenant isolation & real-time tool_trace / delegations / failover projection (core + HTTP)
  4. release_gate.py tightened line limits (core.py <= 1900, brain-deck.js <= 1150) & Stage 2 wiring
"""
from __future__ import annotations

import ast
import asyncio
import json
import os
from pathlib import Path
import socket
import sys
import tempfile
from unittest.mock import patch
from uuid import uuid4

from aiohttp.test_utils import TestClient, TestServer

ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import assistant_brain  # noqa: E402
import core as core_mod  # noqa: E402
from core import Moss  # noqa: E402
from core_state_mixin import _MossStateMixin  # noqa: E402
import release_gate  # noqa: E402
from serve import application  # noqa: E402
from turn_suggestions import VALID_KINDS, _ADMIN_WRITE_RE, build_turn_suggestions  # noqa: E402


def _free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _check(cond: bool, msg: str) -> None:
    if not cond:
        raise AssertionError(f"CHECK FAILED: {msg}")


def _assert_valid_chips(chips: list[dict], *, is_admin: bool, secret: str = "") -> None:
    _check(isinstance(chips, list) and 0 <= len(chips) <= 3, f"Invalid suggestions count: {chips}")
    seen_labels: set[str] = set()
    for ch in chips:
        _check(set(ch.keys()) == {"label", "prompt", "kind"}, f"Invalid chip schema: {ch}")
        _check(1 <= len(ch["label"]) <= 12, f"Chip label length out of bounds: {ch}")
        _check(bool(ch["prompt"].strip()), f"Empty chip prompt: {ch}")
        _check(ch["kind"] in VALID_KINDS, f"Invalid chip kind: {ch}")
        _check(ch["label"] not in seen_labels, f"Duplicate chip label: {chips}")
        seen_labels.add(ch["label"])
        blob = f"{ch['label']} {ch['prompt']}"
        if secret:
            _check(secret not in blob, f"Secret leaked into suggestion chip: {ch}")
        if not is_admin:
            _check(not _ADMIN_WRITE_RE.search(blob), f"Admin write chip leaked to C-role: {ch}")


def test_mixin_arch_and_line_limits() -> None:
    # 1. Inheritance & method/symbol compatibility
    _check(issubclass(Moss, _MossStateMixin), "Moss must inherit _MossStateMixin")
    for attr in (
        "_turn_rows", "_public_turn", "_state_metadata", "state", "_live_ops",
        "_history", "_recover", "_trace_ring_entry", "_record_turn_trace", "recent_turn_traces",
    ):
        _check(hasattr(Moss, attr), f"Moss missing state mixin method: {attr}")
    for sym in (
        "ACTIVE", "HISTORY_FOLLOWUP", "HISTORY_OMISSION", "history_excerpt",
        "summarize_omitted_turns", "memory_instructions", "memory_versions",
        "valid_memory_versions", "_RunSlot",
    ):
        _check(hasattr(core_mod, sym), f"core.py missing re-exported symbol: {sym}")

    # 2. Line count & release_gate limits
    core_lines = len((ROOT / "core.py").read_text(encoding="utf-8").splitlines())
    _check(core_lines <= 1850, f"core.py exceeds v8.3 1850L target: {core_lines}L")
    core_limit = release_gate.FILE_LINE_LIMITS.get("core.py")
    _check(
        isinstance(core_limit, int) and 0 < core_limit <= 1900,
        f"Expected core.py limit in (0, 1900]: {release_gate.FILE_LINE_LIMITS}",
    )
    deck_limit = release_gate.FILE_LINE_LIMITS.get("fui/public/js/brain-deck.js")
    _check(
        isinstance(deck_limit, int) and 0 < deck_limit <= 1150,
        f"Expected brain-deck.js limit in (0, 1150]: {release_gate.FILE_LINE_LIMITS}",
    )
    _check("turn_suggestions.py" in release_gate.LEAF_NO_BRAIN_MODULES, "turn_suggestions.py must be in LEAF_NO_BRAIN_MODULES")
    gate_src = (ROOT / "release_gate.py").read_text(encoding="utf-8")
    _check("verify_v83_neural_ux_and_arch.py" in gate_src, "release_gate.py Stage 2 missing verify_v83_neural_ux_and_arch.py")

    # 3. AST hygiene on C1 Python files + zero brain.* import in turn_suggestions.py
    for rel in ("core.py", "core_state_mixin.py", "turn_suggestions.py"):
        pf = ROOT / rel
        tree = ast.parse(pf.read_text(encoding="utf-8"), filename=str(pf))
        for node in ast.walk(tree):
            if isinstance(node, ast.ExceptHandler) and node.type is None:
                raise AssertionError(f"Bare except in {rel}:{node.lineno}")
            if rel == "turn_suggestions.py":
                if isinstance(node, ast.Import):
                    for al in node.names:
                        _check(not (al.name == "brain" or al.name.startswith("brain.") or al.name == "core"),
                               f"Forbidden import {al.name} in turn_suggestions.py")
                elif isinstance(node, ast.ImportFrom):
                    mod = node.module or ""
                    _check(not (mod == "brain" or mod.startswith("brain.") or mod == "core"),
                           f"Forbidden from-import {mod} in turn_suggestions.py")
        visitor = release_gate._AsyncSleepVisitor()
        visitor.visit(tree)
        _check(not visitor.hits, f"Blocking time.sleep in async def in {rel}: {visitor.hits}")

    # 4. Isolated temp-dir enforcement of new release_gate limits & turn_suggestions leaf rule
    with tempfile.TemporaryDirectory(prefix="v83-gate-check-") as td:
        r = Path(td)
        (r / "core.py").write_text("# line\n" * (core_limit + 1), encoding="utf-8")
        try:
            release_gate.audit_python_architecture(root=r, check_line_limits=True)
        except RuntimeError as exc:
            _check(f"core.py:{core_limit + 1} exceeds line limit ({core_limit + 1} > {core_limit})" in str(exc), str(exc))
        else:
            raise AssertionError(f"Expected core.py > {core_limit} limit failure")

    with tempfile.TemporaryDirectory(prefix="v83-gate-deck-") as td:
        r = Path(td)
        deck = r / "fui" / "public" / "js" / "brain-deck.js"
        deck.parent.mkdir(parents=True, exist_ok=True)
        deck.write_text("// line\n" * (deck_limit + 1), encoding="utf-8")
        try:
            release_gate.audit_python_architecture(root=r, check_line_limits=True)
        except RuntimeError as exc:
            _check(
                f"fui/public/js/brain-deck.js:{deck_limit + 1} exceeds line limit ({deck_limit + 1} > {deck_limit})" in str(exc),
                str(exc),
            )
        else:
            raise AssertionError(f"Expected brain-deck.js > {deck_limit} limit failure")

    with tempfile.TemporaryDirectory(prefix="v83-gate-leaf-") as td:
        r = Path(td)
        (r / "turn_suggestions.py").write_text("from brain import engine\n", encoding="utf-8")
        try:
            release_gate.audit_python_architecture(root=r, check_line_limits=False)
        except RuntimeError as exc:
            _check("turn_suggestions.py:1 forbidden import from 'brain'" in str(exc), str(exc))
        else:
            raise AssertionError("Expected turn_suggestions.py brain import rejection")


def test_turn_suggestions_domains_and_rbac() -> None:
    secret = "sk-proj-SUGGESTSECRET9876543210"

    # Non-replied / empty / trivial turns -> []
    for bad in (
        {"status": "thinking", "reply": "正在思考", "user": "查天气"},
        {"status": "delegated", "reply": None, "user": "查东京天气"},
        {"status": "pending", "reply": "待确认", "user": "保存草稿"},
        {"status": "error", "reply": "", "error": "boom", "user": "查天气"},
        {"status": "replied", "reply": "   ", "user": "查天气"},
        {"status": "replied", "reply": "好的。", "source": "acknowledgement", "user": "好"},
        {"status": "replied", "reply": "不客气。", "source": "smalltalk", "user": "谢谢"},
    ):
        _check(build_turn_suggestions(bad, is_admin=True) == [], f"Expected empty suggestions for {bad}")

    # 1. Weather (tomorrow) -> suggests 后天/穿衣; dedups 明天; C-role gets no admin reminder chip
    w_turn = {
        "status": "replied",
        "user": "查东京明天的天气",
        "reply": "东京明天晴，12到21度。",
        "weather": {"city": "东京", "period": "tomorrow", "focus": []},
        "weather_job": {"city": "东京", "period": "tomorrow", "status": "completed"},
    }
    w_cs = build_turn_suggestions(w_turn, is_admin=True)
    w_c = build_turn_suggestions(w_turn, is_admin=False)
    _assert_valid_chips(w_cs, is_admin=True)
    _assert_valid_chips(w_c, is_admin=False)
    _check(any("后天" in ch["label"] for ch in w_cs), f"Expected day-after-tomorrow chip: {w_cs}")
    _check(any("穿衣" in ch["label"] for ch in w_cs), f"Expected clothing chip: {w_cs}")
    _check(all("明天天气" not in ch["label"] for ch in w_cs), f"Must not echo tomorrow weather: {w_cs}")
    _check(len(w_c) >= 2 and all("提醒" not in ch["prompt"] for ch in w_c), f"C-role weather chips invalid: {w_c}")

    # Weather dedup when user already asked 后天 + 穿衣
    w_dup = {
        "status": "replied",
        "user": "上海后天天气怎么样，穿什么合适带伞吗？",
        "reply": "上海后天小雨，建议带伞穿外套。",
        "weather": {"city": "上海", "period": "day_after_tomorrow", "focus": ["clothing", "rain"]},
    }
    w_dup_chips = build_turn_suggestions(w_dup, is_admin=True)
    _assert_valid_chips(w_dup_chips, is_admin=True)
    _check(all("后天" not in ch["label"] and "穿衣" not in ch["label"] for ch in w_dup_chips), f"Dedup failed: {w_dup_chips}")

    # 2. Web search with secret in query -> redacted, CS gets 记为备忘, C does not
    s_turn = {
        "status": "replied",
        "user": f"帮我搜一下 Python 3.13 {secret}",
        "reply": "联网检索摘要：Python 3.13 引入自由线程实验特性。",
        "delegated_job": {"kind": "web_search", "query": f"Python 3.13 {secret}", "label": f"Python 3.13 {secret}"},
        "holo_tools": ["web_search"],
    }
    s_cs = build_turn_suggestions(s_turn, is_admin=True)
    s_c = build_turn_suggestions(s_turn, is_admin=False)
    _assert_valid_chips(s_cs, is_admin=True, secret=secret)
    _assert_valid_chips(s_c, is_admin=False, secret=secret)
    _check(any(ch["label"] == "记为备忘" for ch in s_cs), f"Expected CS save-note chip: {s_cs}")
    _check(all("便签" not in ch["prompt"] and "备忘" not in ch["label"] for ch in s_c), f"C-role leaked memo chip: {s_c}")

    # 3. News -> 深入第一条 + alt category + CS memo
    n_turn = {
        "status": "replied",
        "user": "帮我看看今天的科技新闻",
        "reply": "科技数码资讯速览：1. 芯片新工艺突破...",
        "delegated_job": {"kind": "news", "category": "tech", "label": "科技数码资讯"},
        "holo_tools": ["get_news_headlines"],
    }
    n_cs = build_turn_suggestions(n_turn, is_admin=True)
    n_c = build_turn_suggestions(n_turn, is_admin=False)
    _assert_valid_chips(n_cs, is_admin=True)
    _assert_valid_chips(n_c, is_admin=False)
    _check(any("第一条" in ch["label"] for ch in n_cs), f"Expected expand-first news chip: {n_cs}")
    _check(all("科技新闻" not in ch["label"] for ch in n_cs), f"Must not repeat tech news: {n_cs}")

    # 4. Media / music -> 同类推荐 + 30分钟停播
    m_turn = {
        "status": "replied",
        "user": "放一首刀郎的歌",
        "reply": "已开始播放《西海情歌》。",
        "source": "media",
        "media": {"selected": {"title": "西海情歌", "artist": "刀郎", "kind": "audio"}, "items": [{}]},
    }
    m_chips = build_turn_suggestions(m_turn, is_admin=False)
    _assert_valid_chips(m_chips, is_admin=False)
    _check(any("同类推荐" == ch["label"] and "刀郎" in ch["prompt"] for ch in m_chips), f"Expected artist similar chip: {m_chips}")
    _check(any("停播" in ch["label"] for ch in m_chips), f"Expected sleep timer chip: {m_chips}")

    # 5. Calendar / Timers -> CS gets calendar/timer ops, C gets strictly non-admin chips
    c_turn = {
        "status": "replied",
        "user": "查一下今天的日程",
        "reply": "今天下午3点有项目评审会。",
        "source": "calendar",
    }
    c_cs = build_turn_suggestions(c_turn, is_admin=True)
    c_c = build_turn_suggestions(c_turn, is_admin=False)
    _assert_valid_chips(c_cs, is_admin=True)
    _assert_valid_chips(c_c, is_admin=False)
    _check(any("提醒" in ch["label"] for ch in c_cs), f"Expected CS reminder chip: {c_cs}")
    _check(len(c_c) >= 1, f"Expected safe C fallback chips: {c_c}")

    # 6. Device status -> CS gets 硬件体检/优化建议, C excludes 硬件体检/态势简报
    d_turn = {
        "status": "replied",
        "user": "现在CPU占用高吗",
        "reply": "当前 CPU 占用 38%，内存占用 62%。",
        "source": "context",
        "local_overview": [{"kind": "cpu", "reply": "CPU 38%"}],
    }
    d_cs = build_turn_suggestions(d_turn, is_admin=True)
    d_c = build_turn_suggestions(d_turn, is_admin=False)
    _assert_valid_chips(d_cs, is_admin=True)
    _assert_valid_chips(d_c, is_admin=False)
    _check(any("硬件体检" in ch["label"] for ch in d_cs), f"Expected CS hardware checkup chip: {d_cs}")
    _check(any("优化" in ch["label"] for ch in d_c), f"Expected safe C optimization advice chip: {d_c}")

    # 7. Soul / SAG / General -> CS can get 做梦整理记忆/记为备忘, C strictly excludes both
    mem_turn = {
        "status": "replied",
        "user": "回顾一下星环网关架构规范",
        "reply": "根据知识图谱记录，星环网关监听 8443 端口并采用双活熔断。",
        "source": "holo",
        "trace": {"soul_hits": ["belief:简洁汇报"], "sag_hits": ["E#1/doc 星环网关"]},
    }
    mem_cs = build_turn_suggestions(mem_turn, is_admin=True)
    mem_c = build_turn_suggestions(mem_turn, is_admin=False)
    _assert_valid_chips(mem_cs, is_admin=True)
    _assert_valid_chips(mem_c, is_admin=False)
    _check(any("做梦整理" in ch["label"] for ch in mem_cs), f"Expected CS dream consolidate chip: {mem_cs}")
    _check(all("做梦" not in ch["label"] and "整合" not in ch["prompt"] for ch in mem_c), f"C-role leaked dream chip: {mem_c}")

    gen_turn = {
        "status": "replied",
        "user": "解释一下什么是熔断器模式",
        "reply": "熔断器模式在下游持续失败时快速短路请求，防止级联雪崩，待冷却后半开探测恢复。",
        "source": "holo",
    }
    gen_cs = build_turn_suggestions(gen_turn, is_admin=True)
    gen_c = build_turn_suggestions(gen_turn, is_admin=False)
    _assert_valid_chips(gen_cs, is_admin=True)
    _assert_valid_chips(gen_c, is_admin=False)
    _check(len(gen_cs) == 3 and len(gen_c) == 3, f"Expected 3 general chips: cs={gen_cs} c={gen_c}")


async def test_live_ops_isolation_and_monkeypatch() -> None:
    srv_port = _free_port()
    with tempfile.TemporaryDirectory(prefix="moss-v83-c1-", ignore_cleanup_errors=True) as tmp:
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
            stopped = asyncio.Event()
            try:
                # 1. Verify monkeypatch compatibility via sys.modules["core"] in _MossStateMixin
                called_custom_summary = []

                def _custom_summarize(omitted, max_bytes=620):
                    called_custom_summary.append(len(omitted))
                    return "CUSTOM_SUMMARY_MARKER"

                chat_m = moss.active_chat_for("MOSS")
                for idx in range(7):
                    moss._insert_turn({
                        "id": uuid4().hex, "chat_id": chat_m, "user": f"第{idx}轮测试消息" + "x" * 10,
                        "status": "replied", "reply": f"第{idx}轮详细答复内容用于触发历史裁剪摘要" + "y" * 20,
                        "source": "holo", "created_at": core_mod.now(), "replied_at": core_mod.now(), "receipt": None,
                    })
                probe_id = uuid4().hex
                moss._insert_turn({
                    "id": probe_id, "chat_id": chat_m, "user": "继续聊刚才的话题",
                    "status": "thinking", "reply": None, "source": "holo",
                    "created_at": core_mod.now(), "replied_at": None, "receipt": None,
                })
                with patch.object(core_mod, "summarize_omitted_turns", side_effect=_custom_summarize):
                    hist, _ = moss._history(moss._get(probe_id))
                _check(bool(called_custom_summary), "core.summarize_omitted_turns monkeypatch was bypassed!")
                _check(any("CUSTOM_SUMMARY_MARKER" in m["content"] for m in hist), f"Custom summary not injected: {hist}")
                moss._update(moss._get(probe_id), status="replied", reply="好的，我们继续深入探讨这个话题的架构细节。", replied_at=core_mod.now())

                # 2. HTTP + multi-tenant live_ops (active_delegations + active_tools + failover) & turn.suggestions
                app = application(
                    moss, lambda: "standby", folder / "data", srv_port, "v83tok", stopped,
                    fui_public=ROOT / "fui" / "public",
                )
                search_gates: dict[str, tuple[asyncio.Event, asyncio.Event]] = {}
                holo_started = asyncio.Event()
                holo_release = asyncio.Event()

                async def _gated_search(query: str) -> str:
                    started, release = search_gates.setdefault(query, (asyncio.Event(), asyncio.Event()))
                    started.set()
                    await release.wait()
                    return f"【以下为外部联网只读搜索结果】\n{query} 检索摘要完成。"

                async def _gated_holo(**kwargs):
                    if kwargs.get("on_tool_trace"):
                        kwargs["on_tool_trace"]({"id": "tc-1", "name": "web_search", "status": "ok", "ms": 42})
                        kwargs["on_tool_trace"]({"id": "tc-2", "name": "search_knowledge", "status": "running", "ms": 0})
                    if kwargs.get("on_failover"):
                        kwargs["on_failover"]("local", "deepseek", "deepseek-chat", "timeout token=sk-liveopsSECRET999999")
                    holo_started.set()
                    await holo_release.wait()
                    if kwargs.get("on_tool_trace"):
                        kwargs["on_tool_trace"]({"id": "tc-2", "name": "search_knowledge", "status": "ok", "ms": 18})
                    return "已完成多工具分析与知识图谱交叉验证，所有指标处于健康区间。"

                async with TestClient(TestServer(app, port=srv_port)) as cli:
                    origin = f"http://{cli.host}:{cli.port}"
                    r_cfg = await cli.post("/api/auth/config", json={"enabled": True, "scope": "all"}, headers={"Origin": origin})
                    _check(r_cfg.status == 200, f"auth config failed: {r_cfg.status}")

                    vs = await cli.post("/api/auth/verify", json={"code": "MOSS"}, headers={"Origin": origin})
                    cs_cookie = vs.cookies["moss_auth"].value
                    cs_chat = (await vs.json())["last_chat_id"]

                    vc = await cli.post("/api/auth/verify", json={"code": "OP01"}, headers={"Origin": origin})
                    c_cookie = vc.cookies["moss_auth"].value
                    c_chat = (await vc.json())["last_chat_id"]

                    with patch("brain.web_tools.run_web_search", side_effect=_gated_search), \
                         patch.object(assistant_brain, "run_holo", side_effect=_gated_holo):
                        # Start 1 delegated web_search for MOSS and 1 for OP01
                        tid_del_m = uuid4().hex
                        r_dm = await cli.post(
                            "/api/message",
                            json={"text": "帮我搜一下 量子卫星进展", "chat_id": cs_chat, "background_delegate": True, "delegate_request_id": tid_del_m},
                            headers={"Origin": origin}, cookies={"moss_auth": cs_cookie},
                        )
                        _check(r_dm.status == 200, f"MOSS delegate failed: {r_dm.status}")
                        await asyncio.wait_for(search_gates.setdefault("量子卫星进展", (asyncio.Event(), asyncio.Event()))[0].wait(), 3)

                        tid_del_c = uuid4().hex
                        r_dc = await cli.post(
                            "/api/message",
                            json={"text": "帮我搜一下 太空电梯材料", "chat_id": c_chat, "background_delegate": True, "delegate_request_id": tid_del_c},
                            headers={"Origin": origin}, cookies={"moss_auth": c_cookie},
                        )
                        _check(r_dc.status == 200, f"OP01 delegate failed: {r_dc.status}")
                        await asyncio.wait_for(search_gates.setdefault("太空电梯材料", (asyncio.Event(), asyncio.Event()))[0].wait(), 3)

                        # Start active foreground thinking turn for MOSS (with live tool_trace + failover)
                        r_fg = await cli.post(
                            "/api/message",
                            json={"text": "综合分析一下当前星环系统的健康状态", "chat_id": cs_chat},
                            headers={"Origin": origin}, cookies={"moss_auth": cs_cookie},
                        )
                        _check(r_fg.status == 200, f"MOSS fg message failed: {r_fg.status}")
                        await asyncio.wait_for(holo_started.wait(), 3)

                        # Inspect MOSS GET /api/state
                        st_m = await (await cli.get("/api/state", cookies={"moss_auth": cs_cookie})).json()
                        ops_m = st_m.get("live_ops") or {}
                        _check(ops_m.get("delegation_limit") == 4, f"Bad delegation_limit: {ops_m}")
                        del_m = ops_m.get("active_delegations") or []
                        _check(len(del_m) == 1 and del_m[0]["turn_id"] == tid_del_m and del_m[0]["kind"] == "web_search",
                               f"MOSS active_delegations mismatch: {del_m}")
                        _check("太空电梯" not in json.dumps(ops_m, ensure_ascii=False), f"OP01 delegation leaked to MOSS: {ops_m}")

                        tools_m = ops_m.get("active_tools") or []
                        _check(len(tools_m) == 2, f"Expected 2 active tools: {tools_m}")
                        _check(tools_m[0]["name"] == "web_search" and tools_m[0]["label"] == "实时联网搜索" and tools_m[0]["status"] == "ok" and tools_m[0]["ms"] == 42,
                               f"Unexpected tool[0]: {tools_m[0]}")
                        _check(tools_m[1]["name"] == "search_knowledge" and tools_m[1]["status"] == "running",
                               f"Unexpected tool[1]: {tools_m[1]}")

                        fo_m = ops_m.get("failover")
                        _check(isinstance(fo_m, dict) and fo_m["from"] == "local" and fo_m["to"] == "deepseek" and fo_m["model"] == "deepseek-chat",
                               f"Unexpected failover: {fo_m}")
                        _check("sk-liveopsSECRET999999" not in json.dumps(fo_m, ensure_ascii=False), f"Secret leaked in failover: {fo_m}")

                        # Thinking & delegated turns must NOT carry suggestions
                        thinking_t = st_m["turns"][-1]
                        _check("suggestions" not in thinking_t, f"Thinking turn must not carry suggestions: {thinking_t}")
                        _check(all(tr.get("label") for tr in (thinking_t.get("tool_trace") or [])), f"tool_trace missing label: {thinking_t.get('tool_trace')}")

                        # Inspect OP01 GET /api/state -> strict isolation!
                        st_c = await (await cli.get("/api/state", cookies={"moss_auth": c_cookie})).json()
                        ops_c = st_c.get("live_ops") or {}
                        _check(ops_c.get("delegation_limit") == 4, f"Bad C delegation_limit: {ops_c}")
                        del_c = ops_c.get("active_delegations") or []
                        _check(len(del_c) == 1 and del_c[0]["turn_id"] == tid_del_c, f"OP01 active_delegations mismatch: {del_c}")
                        _check("量子卫星" not in json.dumps(ops_c, ensure_ascii=False), f"MOSS delegation leaked to OP01: {ops_c}")
                        _check(ops_c.get("active_tools") == [] and ops_c.get("failover") is None,
                               f"MOSS active tools/failover leaked to OP01: {ops_c}")

                        # Release all gates and wait for completion
                        holo_release.set()
                        search_gates["量子卫星进展"][1].set()
                        search_gates["太空电梯材料"][1].set()
                        async with asyncio.timeout(5):
                            while (
                                moss._get(tid_del_m)["status"] == "delegated"
                                or moss._get(tid_del_c)["status"] == "delegated"
                                or moss.has_thinking_turn()
                            ):
                                await asyncio.sleep(0.03)

                        # Post-completion: live_ops clear & completed turns carry RBAC-filtered suggestions
                        st_m_after = await (await cli.get("/api/state", cookies={"moss_auth": cs_cookie})).json()
                        _check(st_m_after["live_ops"] == {
                            "active_delegations": [], "delegation_limit": 4, "active_tools": [], "failover": None
                        }, f"MOSS live_ops not cleared: {st_m_after['live_ops']}")
                        done_del_m = next(t for t in st_m_after["turns"] if t["id"] == tid_del_m)
                        _assert_valid_chips(done_del_m.get("suggestions") or [], is_admin=True)
                        _check(any(ch["label"] == "记为备忘" for ch in done_del_m["suggestions"]), f"CS search turn missing save-note chip: {done_del_m['suggestions']}")

                        st_c_after = await (await cli.get("/api/state", cookies={"moss_auth": c_cookie})).json()
                        _check(st_c_after["live_ops"] == {
                            "active_delegations": [], "delegation_limit": 4, "active_tools": [], "failover": None
                        }, f"OP01 live_ops not cleared: {st_c_after['live_ops']}")
                        done_del_c = next(t for t in st_c_after["turns"] if t["id"] == tid_del_c)
                        _assert_valid_chips(done_del_c.get("suggestions") or [], is_admin=False)
                        _check(len(done_del_c["suggestions"]) >= 2, f"OP01 search turn missing safe chips: {done_del_c['suggestions']}")
            finally:
                stopped.set()
                await moss.close()


def main() -> None:
    test_mixin_arch_and_line_limits()
    print("[v8.3 C1 1/3] core_state_mixin, AST hygiene & tightened release_gate line limits PASS")
    test_turn_suggestions_domains_and_rbac()
    print("[v8.3 C1 2/3] turn_suggestions full domains, dedup, redaction & C/CS RBAC PASS")
    asyncio.run(test_live_ops_isolation_and_monkeypatch())
    print("[v8.3 C1 3/3] live_ops multi-tenant isolation, HTTP projection & monkeypatch compat PASS")
    print("V83_NEURAL_UX_AND_ARCH_OK")


if __name__ == "__main__":
    main()
