"""Turn trace assembly, context budgeting, and prompt section wiring for Brain engine.

Pure helper module under ``brain/`` — strictly forbidden from importing ``core`` or ``serve``.
"""

from __future__ import annotations

import asyncio
import json
import re
import sqlite3

from brain.prompts import ONE_ACTION_GUIDANCE, build_system_prompt
from cognitive_utils import redact_secrets
from mcp_configured import authorized_window_read_configured
from rsi_engine import BRIEF_OVERRIDE_RE, DETAIL_OVERRIDE_RE, _rule_verbosity_polarity
from screen_companion import capture_screen_context, get_screen_companion_config


_DIRECT_RULE_SOURCES = frozenset({
    "memory", "smalltalk", "acknowledgement", "notes", "timer", "calendar",
    "media", "context", "desktop", "readback", "readback_unavailable", "narration", "transport",
})

_PERSONAL_TOOLS = frozenset({
    "search_user_memory", "save_user_memory", "forget_user_memory",
    "search_notes", "save_note", "manage_note", "search_knowledge",
    "recall_turn_context", "get_situational_briefing", "consolidate_world_model",
})


def _extract_soul_hits(static_block: str, profile_block: str) -> list[str]:
    hits: list[str] = []
    in_beliefs = False
    for ln in (static_block or "").splitlines():
        s = ln.strip()
        if "Soul Beliefs" in s or "长期协作信念" in s:
            in_beliefs = True
            continue
        if s.startswith("【"):
            in_beliefs = False
            continue
        if in_beliefs and s.startswith("- "):
            clean = redact_secrets(s[2:].strip())[:48]
            if clean:
                hits.append(f"belief:{clean}")
    for ln in (profile_block or "").splitlines():
        s = ln.strip()
        if s.startswith("- "):
            clean = redact_secrets(s[2:].strip())[:48]
            if clean:
                hits.append(clean)
    return hits[:6]


def _compact_trace_emotion(raw) -> dict | None:
    if not isinstance(raw, dict):
        return None
    eid = redact_secrets(str(raw.get("id") or "")).strip()[:24]
    if not eid:
        return None
    raw_int = raw.get("intensity")
    intensity = round(max(0.0, min(1.0, float(raw_int))), 2) if isinstance(raw_int, (int, float)) else 0.5
    state = redact_secrets(str(raw.get("state") or "data")).strip()[:16] or "data"
    return {
        "id": eid,
        "code": redact_secrets(str(raw.get("code") or "")).strip()[:16],
        "label_zh": redact_secrets(str(raw.get("label_zh") or "")).strip()[:24],
        "label_en": redact_secrets(str(raw.get("label_en") or "")).strip()[:24],
        "state": state,
        "intensity": intensity,
    }


def _build_trace_stages(
    *,
    tools: list,
    soul_hits: list,
    sag_hits: list,
    rsi_applied: list,
    emotion: dict | None,
) -> dict[str, bool]:
    return {
        "perceive": True,
        "memory": bool(soul_hits or sag_hits or rsi_applied),
        "route": True,
        "tools": bool(tools),
        "synthesize": True,
        "affect": bool(emotion),
    }


def sanitize_turn_trace(raw, turn=None) -> dict:
    """Build or sanitize a lightweight redacted turn.trace dict covering all 5 route types."""
    t = turn if isinstance(turn, dict) else {}
    src = raw if isinstance(raw, dict) else {}
    djob = t.get("delegated_job") or t.get("weather_job")
    fp = t.get("failover_provider") if isinstance(t.get("failover_provider"), dict) else None
    route = str(src.get("route") or "").strip()
    provider = str(src.get("provider") or "").strip()
    model = str(src.get("model") or "").strip()
    if not route:
        if isinstance(djob, dict):
            route = "delegated"
            provider = f"delegated:{djob.get('kind') or 'job'}"
            model = ""
        elif (
            t.get("source") in _DIRECT_RULE_SOURCES
            or t.get("reply_source") == "receipt"
            or t.get("weather_clarification")
            or t.get("weather_choices")
            or t.get("browser_position_available")
        ):
            route = "direct_rule"
            provider = "rule"
            model = ""
        elif fp:
            route = "failover"
            provider = str(fp.get("to") or t.get("model_id") or "")
            model = str(fp.get("model") or t.get("model") or "")
        else:
            pid = str(t.get("effective_model_id") or t.get("model_id") or "local")
            route = "local" if pid == "local" else "cloud"
            provider = pid
            model = str(t.get("model") or "")
    ms_val = src.get("reply_ms") if src.get("reply_ms") is not None else t.get("reply_ms")
    reply_ms = round(float(ms_val), 1) if isinstance(ms_val, (int, float)) and ms_val >= 0 else 0.0
    raw_tools = src.get("tools") if isinstance(src.get("tools"), list) else (t.get("holo_tools") or [])

    def _clean_rsi(items):
        out = []
        for it in (items if isinstance(items, list) else [])[:6]:
            if isinstance(it, dict):
                out.append({k: (redact_secrets(str(v))[:60] if isinstance(v, str) else v) for k, v in it.items()})
            elif it:
                out.append(redact_secrets(str(it))[:60])
        return out

    clean_tools = [redact_secrets(str(x))[:40] for x in dict.fromkeys(raw_tools) if x][:8]
    clean_soul = [redact_secrets(str(x))[:48] for x in (src.get("soul_hits") or []) if x][:6]
    clean_sag = [redact_secrets(str(x))[:56] for x in (src.get("sag_hits") or []) if x][:6]
    clean_rsi_applied = _clean_rsi(src.get("rsi_applied"))
    clean_rsi_suppressed = _clean_rsi(src.get("rsi_suppressed"))
    emo_summary = _compact_trace_emotion(t.get("emotion") if isinstance(t.get("emotion"), dict) else src.get("emotion"))
    out = {
        "route": route[:24],
        "provider": redact_secrets(provider)[:40],
        "model": redact_secrets(model)[:64],
        "reply_ms": reply_ms,
        "tools": clean_tools,
        "soul_hits": clean_soul,
        "sag_hits": clean_sag,
        "rsi_applied": clean_rsi_applied,
        "rsi_suppressed": clean_rsi_suppressed,
        "stages": _build_trace_stages(
            tools=clean_tools,
            soul_hits=clean_soul,
            sag_hits=clean_sag,
            rsi_applied=clean_rsi_applied,
            emotion=emo_summary,
        ),
    }
    if emo_summary is not None:
        out["emotion"] = emo_summary
    if src.get("self_corrected_tool"):
        out["self_corrected_tool"] = redact_secrets(str(src["self_corrected_tool"]))[:40]
    return out


def _make_direct_trace(tools: list[str], *, emotion: dict | None = None) -> dict:
    clean_tools = [redact_secrets(str(t))[:40] for t in dict.fromkeys(tools) if t][:8]
    emo_summary = _compact_trace_emotion(emotion)
    out = {
        "route": "direct_rule",
        "provider": "rule",
        "model": "",
        "reply_ms": 0.0,
        "tools": clean_tools,
        "soul_hits": [],
        "sag_hits": [],
        "rsi_applied": [],
        "rsi_suppressed": [],
        "stages": _build_trace_stages(
            tools=clean_tools,
            soul_hits=[],
            sag_hits=[],
            rsi_applied=[],
            emotion=emo_summary,
        ),
    }
    if emo_summary is not None:
        out["emotion"] = emo_summary
    return out


def _fit_lines_budget(block: str, max_chars: int) -> str:
    if not block or len(block) <= max_chars:
        return block
    out_lines = []
    used_len = 0
    for ln in block.splitlines():
        cost = len(ln) + (1 if out_lines else 0)
        if used_len + cost > max_chars:
            if not out_lines:
                out_lines.append(ln[:max_chars])
            break
        out_lines.append(ln)
        used_len += cost
    return "\n".join(out_lines)


def _fit_memory_json_budget(block: str, max_chars: int) -> str:
    if not block or len(block) <= max_chars:
        return block
    search_from = 0
    while True:
        idx = block.find("[", search_from)
        if idx < 0:
            break
        prefix = block[:idx]
        try:
            items, end_idx = json.JSONDecoder().raw_decode(block, idx)
        except Exception:
            search_from = idx + 1
            continue
        suffix = block[end_idx:]
        if isinstance(items, list):
            while items and len(prefix + json.dumps(items, ensure_ascii=False) + suffix) > max_chars:
                items.pop()
            if items:
                return prefix + json.dumps(items, ensure_ascii=False) + suffix
            clean_tail = suffix.lstrip(" ,}]")
            if clean_tail and not clean_tail.startswith('"'):
                return _fit_lines_budget(clean_tail, max_chars)
            if prefix.lstrip().startswith("{"):
                return ""
            return _fit_lines_budget(suffix.lstrip(), max_chars) if suffix.strip() else ""
        search_from = idx + 1
    return _fit_lines_budget(block, max_chars)


def collect_world_model_lines(
    moss,
    text: str,
    *,
    compound_request: bool,
    literal_repeat: bool,
    required,
    allow_own_personal: bool,
    is_host_owner: bool,
    turn_owner: str,
) -> list[str]:
    """Assemble world-model / live-timer / custom-skill hint lines relevant to the current turn."""
    wm_skill_lines: list[str] = []
    if compound_request and not literal_repeat:
        wm_skill_lines.append("多步核对要求：本轮包含多个子请求，请在结束回答前逐项核对是否全部已执行并给出每项结果，切勿遗漏后半句。")
    if not literal_repeat and not required and allow_own_personal:
        try:
            wm_snap = moss.consolidator.latest_snapshot(owner_code=turn_owner) or {}
            wm = wm_snap.get("world_model") or {}
            raw_projs = wm.get("active_projects") or wm.get("projects") or []
            projs = [p if isinstance(p, str) else p.get("name", "") for p in raw_projs[:5]]
            projs = [p for p in projs if p]
            conflicts = [c.get("detail") for c in (wm.get("conflicts") or [])[:2] if isinstance(c, dict) and c.get("detail")]
            collaborators = [str(p) for p in (wm.get("key_collaborators") or [])[:5] if p]
            topics = [str(t) for t in (wm.get("focus_topics") or [])[:6] if t]
            if projs and re.search(r"项目|进度|工作|冲突|周报|日程|安排|计划|总结", text):
                wm_skill_lines.append("个人世界模型活跃项目：" + "、".join(projs))
            if collaborators and re.search(r"谁|联系|协作|同事|负责|汇报|开会|团队", text):
                wm_skill_lines.append("近期关键协作人：" + "、".join(collaborators))
            if topics and re.search(r"关注|方向|重点|周报|总结|工作|领域", text):
                wm_skill_lines.append("近期核心关注主题：" + "、".join(topics))
            clusters = [
                "+".join(str(e) for e in c.get("entities", [])[:4] if e)
                for c in (wm.get("community_clusters") or [])[:3]
                if isinstance(c, dict) and c.get("entities")
            ]
            clusters = [c for c in clusters if c]
            if clusters and re.search(r"关联|聚类|图谱|团队|项目|方向|主题|梳理|周报|总结", text):
                wm_skill_lines.append("知识图谱聚合主题群：" + "；".join(clusters))
            if conflicts and re.search(r"冲突|排期|日程|项目|简报|风险", text):
                wm_skill_lines.append("已检出潜在排期冲突：" + "；".join(conflicts))
            if is_host_owner:
                live_timers = [str(it.get("label") or it.get("id")) for it in (moss.timers.snapshot() or [])[:4] if isinstance(it, dict)]
                if live_timers and re.search(r"项目|提醒|待办|日程|安排|计划|简报", text):
                    wm_skill_lines.append("待执行提醒：" + "、".join(live_timers))
                skills_all = moss.jobs.list_skills()
                if skills_all and re.search(r"技能|流程|早报|晚报|周报|快捷|跑一下|执行一下|skill", text, re.I):
                    wm_skill_lines.append("用户已保存专属技能（可调用 run_custom_skill 执行）：" + "、".join(s["name"] for s in skills_all[:10]))
        except Exception as exc:
            getattr(moss, "sag", None) and moss.sag._log(f"world model injection failed: {exc}", level="warn")
    return wm_skill_lines


def build_rsi_trace(
    active_rsi_lessons: list[dict],
    kept_rsi_ids: list[int],
    playbook_ids: list[int],
    text: str,
    *,
    literal_repeat: bool,
    required,
    allow_own_personal: bool,
) -> tuple[list[dict], list[dict]]:
    """Build (rsi_applied_trace, rsi_suppressed_trace) lists with redacted lesson summaries."""
    lesson_by_id = {int(it["id"]): it for it in active_rsi_lessons if it.get("id") is not None}
    rsi_applied_trace: list[dict] = [
        {
            "id": lid,
            "scope": str((lesson_by_id.get(lid) or {}).get("scope") or "fact"),
            "rule": redact_secrets(str((lesson_by_id.get(lid) or {}).get("rule") or f"L#{lid}"))[:60],
        }
        for lid in kept_rsi_ids[:6]
    ]
    rsi_suppressed_trace: list[dict] = []
    kept_set = set(kept_rsi_ids)
    playbook_set = set(playbook_ids)
    wants_detail = bool(DETAIL_OVERRIDE_RE.search(str(text or "")))
    wants_brief = (not wants_detail) and bool(BRIEF_OVERRIDE_RE.search(str(text or "")))
    for it in active_rsi_lessons:
        lid = it.get("id")
        if lid is None or int(lid) in kept_set:
            continue
        reason = ""
        if literal_repeat:
            reason = "literal_repeat"
        elif required:
            continue
        elif not allow_own_personal and it.get("scope") == "preference":
            reason = "ignore_personal"
        else:
            pol = _rule_verbosity_polarity(str(it.get("rule") or ""))
            if wants_detail and pol == "brief":
                reason = "detail_override"
            elif wants_brief and pol == "detailed":
                reason = "brief_override"
            elif int(lid) in playbook_set:
                reason = "budget_trimmed"
        if reason:
            rsi_suppressed_trace.append({
                "id": int(lid),
                "scope": str(it.get("scope") or "fact"),
                "reason": reason,
                "rule": redact_secrets(str(it.get("rule") or ""))[:60],
            })
            if len(rsi_suppressed_trace) >= 6:
                break
    return rsi_applied_trace, rsi_suppressed_trace


async def collect_screen_context(
    moss, *, is_host_owner: bool, ignore_memory: bool, trusted_loopback: bool = False,
) -> str:
    if not is_host_owner or ignore_memory or authorized_window_read_configured():
        return ""
    db, db_lock = getattr(moss, "db", None), getattr(moss, "_db_lock", None)
    if db is None or db_lock is None:
        return ""
    try:
        config = get_screen_companion_config(db, db_lock)
        if not config["enabled"] or (not trusted_loopback and not config["allow_remote_capture"]):
            return ""
        capture = await asyncio.to_thread(
            capture_screen_context, enabled=True, include_keyframe=config["include_keyframe"],
            max_chars=config["max_chars"], blocked_apps=config["blocked_apps"],
        )
        if capture["captured"] and config == get_screen_companion_config(db, db_lock):
            return capture["context_block"]
    except sqlite3.Error:
        pass
    return ""


def assemble_system_prompt(
    target_model_id: str,
    target_tools: list[dict],
    *,
    personality_id: str,
    is_host_owner: bool,
    blocks: dict[str, str],
    cadence: str,
    one_action: bool,
    length,
    text: str,
    screen_context: str = "",
) -> str:
    """Assemble prefix-stable static + dynamic system prompt tailored to local vs cloud context budget."""
    target_local = target_model_id == "local"
    static_sys = build_system_prompt(
        model_id=target_model_id,
        personality_id=personality_id,
        is_host_owner=is_host_owner,
        available_tools=target_tools,
        static_prefix_only=True,
    )
    dynamic_sys = build_system_prompt(
        model_id=target_model_id,
        personality_id=personality_id,
        is_host_owner=is_host_owner,
        available_tools=target_tools,
        dynamic_tail_only=True,
    )
    exemplar_block = blocks["exemplar_block"]
    return "\n".join(filter(None, (
        static_sys,
        blocks["eff_pers"] if target_local else blocks["personality_block"],
        blocks["eff_soul_static"] if target_local else blocks["soul_static_block"],
        dynamic_sys,
        blocks["eff_soul_profile"] if target_local else blocks["soul_profile_block"],
        blocks["eff_sag"] if target_local else blocks["sag_auto_block"],
        blocks["eff_playbook"] if target_local else blocks["playbook_block"],
        _fit_lines_budget(exemplar_block, 260) if (target_local and exemplar_block) else exemplar_block,
        blocks["eff_wm"] if target_local else blocks["wm_full"],
        blocks["eff_instructions"] if target_local else blocks["instructions"],
        cadence,
        ONE_ACTION_GUIDANCE if one_action else "",
        length.guidance(text) if length else "",
        screen_context if is_host_owner else "",
    )))


def build_turn_trace(
    *,
    moss_model_id: str,
    moss_model_name: str,
    is_local_model: bool,
    failover_info: dict | None,
    tool_trace_list: list[dict],
    used: list[str],
    allow_own_personal: bool,
    eff_soul_static: str,
    soul_static_block: str,
    eff_soul_profile: str,
    soul_profile_block: str,
    eff_sag: str,
    sag_auto_block: str,
    sag_hit_items: list[dict],
    rsi_applied_trace: list[dict],
    rsi_suppressed_trace: list[dict],
    self_corrected_tool: str | None = None,
    emotion: dict | None = None,
    turn: dict | None = None,
) -> dict:
    """Build final redacted turn.trace payload for local / cloud / failover turns."""
    active_soul_static = eff_soul_static if (is_local_model and not failover_info) else soul_static_block
    active_soul_profile = eff_soul_profile if (is_local_model and not failover_info) else soul_profile_block
    soul_hits_trace = _extract_soul_hits(active_soul_static, active_soul_profile) if allow_own_personal else []
    active_sag_text = eff_sag if (is_local_model and not failover_info) else sag_auto_block
    sag_hits_trace: list[str] = []
    if active_sag_text:
        for it in sag_hit_items:
            eid = it.get("id")
            if eid is not None and f"[E#{eid}/" not in active_sag_text:
                continue
            label = redact_secrets(f"E#{eid}/{it.get('source') or 'doc'} {str(it.get('title') or '')[:30]}").strip()
            if label and label not in sag_hits_trace:
                sag_hits_trace.append(label)
            if len(sag_hits_trace) >= 6:
                break
    traced_tools = [
        redact_secrets(str(t))[:40]
        for t in dict.fromkeys([*(str(e.get("name") or "") for e in tool_trace_list if e.get("name")), *used])
        if t
    ][:8]
    if failover_info:
        trace_route = "failover"
        trace_provider = str(failover_info.get("to") or moss_model_id)
        trace_model = str(failover_info.get("model") or moss_model_name)
    elif is_local_model:
        trace_route = "local"
        trace_provider = "local"
        trace_model = str(moss_model_name or "")
    else:
        trace_route = "cloud"
        trace_provider = str(moss_model_id or "cloud")
        trace_model = str(moss_model_name or "")
    raw_emo = emotion if emotion is not None else (turn.get("emotion") if isinstance(turn, dict) else None)
    emo_summary = _compact_trace_emotion(raw_emo)
    out = {
        "route": trace_route,
        "provider": redact_secrets(trace_provider)[:40],
        "model": redact_secrets(trace_model)[:64],
        "reply_ms": 0.0,
        "tools": traced_tools,
        "soul_hits": soul_hits_trace,
        "sag_hits": sag_hits_trace,
        "rsi_applied": rsi_applied_trace,
        "rsi_suppressed": rsi_suppressed_trace,
        "stages": _build_trace_stages(
            tools=traced_tools,
            soul_hits=soul_hits_trace,
            sag_hits=sag_hits_trace,
            rsi_applied=rsi_applied_trace,
            emotion=emo_summary,
        ),
    }
    if emo_summary is not None:
        out["emotion"] = emo_summary
    if self_corrected_tool:
        out["self_corrected_tool"] = self_corrected_tool
    return out


def collect_compilable_tools(tool_trace_list: list[dict], used: list[str], allowlist) -> list[str]:
    """Collect safe, succeeded tool names eligible for RSI multi-tool skill compilation."""
    ok_calls: list[str] = []
    seen_traced: set[str] = set()
    for tr in tool_trace_list:
        tname = str(tr.get("name") or "")
        if not tname:
            continue
        seen_traced.add(tname)
        if tr.get("status") == "ok" and tname in used and tname in allowlist:
            ok_calls.append(tname)
    for tname in used:
        if tname not in seen_traced and tname in allowlist:
            ok_calls.append(tname)
    return ok_calls
