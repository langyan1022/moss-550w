"""Build the owner-scoped cognition overview used by the console routes."""

import json


def build_brain_overview(
    moss, *, lan_host_list, port, tls_port, is_admin: bool = True, owner_code: str = "MOSS",
) -> dict:
    norm_own = moss.normalize_owner(owner_code)
    diag = moss.self_diagnostics(owner_code=norm_own)
    recent_traces = moss.recent_turn_traces(owner_code=norm_own, limit=16)
    soul_audit = moss.soul.audit_snapshot(owner_code=norm_own)
    if not is_admin:
        iot_snap = moss.iot.status_snapshot()
        return {
            "rsi": {"active_count": 0, "retired_count": 0, "episode_count": 0, "dpo_export_count": 0, "lessons": []},
            "sag": {"event_count": 0, "entity_count": 0, "edge_count": 0},
            "soul": {"beliefs": 0, "profile": 0}, "soul_audit": soul_audit, "recent_traces": recent_traces,
            "pulse": {"enabled": False, "alerts": []}, "world_model": None,
            "jobs": [], "watchers": [], "skills": [], "routines": [],
            "music_prefs": {"liked": 0, "disliked": 0},
            "iot": {"ha_enabled": bool((iot_snap.get("config") or {}).get("ha_enabled")), "restricted": True},
            "self_diagnostics": diag, "mobile_url": "", "lan_urls": [],
        }
    turns_counted = prompt_tokens = completion_tokens = total_tokens = reply_ms_cnt = 0
    reply_ms_sum = 0.0
    try:
        rows = moss.db.execute(
            "SELECT t.doc FROM turns t LEFT JOIN chats c ON c.id = t.chat_id "
            "WHERE COALESCE(c.owner_code, 'MOSS')=? ORDER BY t.rowid DESC LIMIT 40",
            (norm_own,),
        ).fetchall()
        for (raw_doc,) in rows:
            doc = json.loads(raw_doc)
            tu = doc.get("token_usage")
            if isinstance(tu, dict):
                turns_counted += 1
                prompt_tokens += int(tu.get("prompt") or 0)
                completion_tokens += int(tu.get("completion") or 0)
                total_tokens += int(tu.get("total") or 0)
            rm = doc.get("reply_ms")
            if isinstance(rm, (int, float)) and rm > 0:
                reply_ms_sum += float(rm)
                reply_ms_cnt += 1
    except Exception:
        pass
    soul_snap = moss.soul.snapshot(owner_code=norm_own)
    mobile_url = (
        f"https://{lan_host_list[0]}:{tls_port}/mobile" if (lan_host_list and tls_port)
        else f"http://{lan_host_list[0]}:{port}/mobile" if lan_host_list
        else f"http://127.0.0.1:{port}/mobile"
    )
    lan_urls = ([f"https://{h}:{tls_port}/" for h in lan_host_list] if tls_port else []) + [
        f"http://{h}:{port}/" for h in lan_host_list
    ]
    return {
        "rsi": moss.rsi.status_snapshot(), "sag": moss.sag.status_snapshot(),
        "soul": soul_snap["stats"], "soul_audit": soul_snap["audit"], "recent_traces": recent_traces,
        "pulse": moss.pulse.status_snapshot(owner_code=norm_own),
        "world_model": moss.consolidator.latest_snapshot(),
        "jobs": moss.jobs.list_jobs(), "watchers": moss.jobs.list_watchers(),
        "skills": moss.jobs.list_skills(), "routines": moss.routines.list_tasks(),
        "music_prefs": moss.music_prefs.snapshot(), "iot": moss.iot.status_snapshot(),
        "provider_health": moss.provider_health.snapshot(),
        "telemetry_totals": {
            "turns_counted": turns_counted, "prompt_tokens": prompt_tokens,
            "completion_tokens": completion_tokens, "total_tokens": total_tokens,
            "avg_reply_ms": round(reply_ms_sum / reply_ms_cnt) if reply_ms_cnt else 0,
        },
        "self_diagnostics": diag, "mobile_url": mobile_url, "lan_urls": lan_urls,
    }
