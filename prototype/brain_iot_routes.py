import asyncio
import json
import os
from pathlib import Path
import tempfile

import aiohttp
from aiohttp import web

from cognitive_utils import is_sensitive_fs_path


def install_brain_iot_routes(
    app,
    moss,
    stopped,
    *,
    device_status,
    prepare_window_image,
    recognize_capture,
    image_max_json,
    window_image_provider,
    read_json_dict,
    lan_host_list,
    port,
    tls_port,
):
    """Register Brain/Soul/RSI/SAG/Proactive/Jobs/Skills/Routines and IoT/Hardware routes."""

    async def rsi_status(request):
        return web.json_response(moss.rsi.status_snapshot(), headers={"Cache-Control": "no-store"})

    async def rsi_iterate(request):
        cycle = await moss.run_rsi_cycle(trigger="api")
        return web.json_response({"cycle": cycle, "status": moss.rsi.status_snapshot()},
                                 headers={"Cache-Control": "no-store"})

    async def rsi_eval(request):
        ev = moss.rsi.evaluate_dpo_episodes(owner_code=moss.DEFAULT_OWNER)
        return web.json_response({"eval": ev, "status": moss.rsi.status_snapshot()},
                                 headers={"Cache-Control": "no-store"})

    async def rsi_retire(request):
        lesson_id = int(request.match_info["lesson_id"])
        ok = moss.rsi.retire_lesson(lesson_id, reason="api_delete")
        if not ok:
            return web.json_response({"error": "未找到生效中的经验规则"}, status=404)
        return web.json_response({"retired": lesson_id, "status": moss.rsi.status_snapshot()},
                                 headers={"Cache-Control": "no-store"})

    async def sag_status(request):
        return web.json_response(moss.sag.status_snapshot(), headers={"Cache-Control": "no-store"})

    def _validate_sag_ingest_path(raw_path: str) -> Path:
        raw = str(raw_path or "").strip()
        if not raw:
            raise ValueError("需要 file_path 路径")
        p = Path(raw).expanduser().resolve()
        if is_sensitive_fs_path(p, block_token_substr=True):
            raise ValueError("出于安全与隐私保护，拒绝导入敏感凭据或数据库文件。")
        data_root = moss.drafts.parent.resolve()
        if p.is_relative_to(data_root / "tls"):
            raise ValueError("禁止导入 TLS 证书目录文件。")
        allowed_roots = [
            data_root,
            Path(__file__).resolve().parent,
            Path(__file__).resolve().parent.parent / "docs",
            Path(tempfile.gettempdir()).resolve(),
        ]
        for folder in ("Documents", "Desktop", "Downloads"):
            allowed_roots.append((Path.home() / folder).resolve())
        extra_roots = os.environ.get("MOSS_SAG_ALLOWED_ROOTS", "")
        for seg in extra_roots.split(os.pathsep):
            if seg.strip():
                allowed_roots.append(Path(seg.strip()).expanduser().resolve())
        if not any(p == root or root in p.parents for root in allowed_roots):
            raise ValueError("出于安全限制，仅允许导入工作区、data 目录、临时目录或个人文档目录下的文件。")
        if not p.is_file():
            raise ValueError(f"找不到文件：{p}")
        if p.stat().st_size > 5 * 1024 * 1024:
            raise ValueError("单个知识导入文件不得超过 5 MB。")
        return p

    async def sag_ingest(request):
        try:
            body = await request.json()
            if not isinstance(body, dict):
                raise ValueError("需要 JSON 对象")
            if body.get("file_path"):
                safe_path = _validate_sag_ingest_path(body["file_path"])
                created = await asyncio.to_thread(moss.sag.ingest_file, safe_path)
                return web.json_response({"ingested": len(created), "items": created, "status": moss.sag.status_snapshot()},
                                         headers={"Cache-Control": "no-store"})
            ev = moss.sag.upsert_event(
                content=str(body.get("content") or ""),
                title=str(body.get("title") or ""),
                source=str(body.get("source") or "doc"),
                source_ref=str(body.get("source_ref") or ""),
            )
            return web.json_response({"event": ev, "status": moss.sag.status_snapshot()},
                                     headers={"Cache-Control": "no-store"})
        except (ValueError, UnicodeDecodeError) as exc:
            return web.json_response({"error": str(exc)}, status=400)

    async def sag_query(request):
        try:
            body = await request.json()
            if not isinstance(body, dict) or not isinstance(body.get("query"), str):
                raise ValueError("需要 query 字符串")
            res = moss.sag.search(
                body["query"],
                limit=int(body.get("limit", 6)),
                hops=int(body.get("hops", 1)),
                touch=False,
                as_of=str(body.get("as_of") or "").strip() or None,
                as_of_asserted=str(body.get("as_of_asserted") or "").strip() or None,
                include_invalidated=bool(body.get("include_invalidated", False)),
            )
            return web.json_response(res, headers={"Cache-Control": "no-store"})
        except (ValueError, TypeError) as exc:
            return web.json_response({"error": str(exc)}, status=400)

    async def sag_invalidate(request):
        try:
            body = await read_json_dict(request)
            eid = int(body.get("event_id") or 0)
            if eid <= 0:
                raise ValueError("需要合法的 event_id")
            by_id = int(body["invalidated_by_id"]) if body.get("invalidated_by_id") is not None else None
            valid_to = str(body.get("valid_to") or "").strip() or None
            ok = moss.sag.invalidate_event(eid, invalidated_by_id=by_id, valid_to=valid_to)
            payload = {"invalidated": ok, "sag": moss.sag.status_snapshot()}
            if not ok:
                payload["error"] = f"未找到知识事件 #{eid}"
            return web.json_response(payload, status=200 if ok else 404, headers={"Cache-Control": "no-store"})
        except (ValueError, TypeError) as exc:
            return web.json_response({"error": str(exc)}, status=400)

    def _brain_overview_payload(*, is_admin: bool = True, owner_code: str = "MOSS"):
        norm_own = moss.normalize_owner(owner_code)
        diag = moss.self_diagnostics(owner_code=norm_own)
        recent_traces = moss.recent_turn_traces(owner_code=norm_own, limit=16)
        soul_audit = moss.soul.audit_snapshot(owner_code=norm_own)
        if not is_admin:
            iot_snap = moss.iot.status_snapshot()
            return {
                "rsi": {"active_count": 0, "retired_count": 0, "episode_count": 0, "dpo_export_count": 0, "lessons": []},
                "sag": {"event_count": 0, "entity_count": 0, "edge_count": 0},
                "soul": {"beliefs": 0, "profile": 0},
                "soul_audit": soul_audit,
                "recent_traces": recent_traces,
                "pulse": {"enabled": False, "alerts": []},
                "world_model": None,
                "jobs": [],
                "watchers": [],
                "skills": [],
                "routines": [],
                "music_prefs": {"liked": 0, "disliked": 0},
                "iot": {"ha_enabled": bool((iot_snap.get("config") or {}).get("ha_enabled")), "restricted": True},
                "self_diagnostics": diag,
                "mobile_url": "",
                "lan_urls": [],
            }
        turns_counted = 0
        prompt_tokens = 0
        completion_tokens = 0
        total_tokens = 0
        reply_ms_sum = 0
        reply_ms_cnt = 0
        try:
            for (raw_doc,) in moss.db.execute(
                "SELECT t.doc FROM turns t LEFT JOIN chats c ON c.id = t.chat_id "
                "WHERE COALESCE(c.owner_code, 'MOSS')=? ORDER BY t.rowid DESC LIMIT 40",
                (norm_own,),
            ).fetchall():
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
        return {
            "rsi": moss.rsi.status_snapshot(),
            "sag": moss.sag.status_snapshot(),
            "soul": soul_snap["stats"],
            "soul_audit": soul_snap["audit"],
            "recent_traces": recent_traces,
            "pulse": moss.pulse.status_snapshot(owner_code=norm_own),
            "world_model": moss.consolidator.latest_snapshot(),
            "jobs": moss.jobs.list_jobs(),
            "watchers": moss.jobs.list_watchers(),
            "skills": moss.jobs.list_skills(),
            "routines": moss.routines.list_tasks(),
            "music_prefs": moss.music_prefs.snapshot(),
            "iot": moss.iot.status_snapshot(),
            "provider_health": moss.provider_health.snapshot(),
            "telemetry_totals": {
                "turns_counted": turns_counted,
                "prompt_tokens": prompt_tokens,
                "completion_tokens": completion_tokens,
                "total_tokens": total_tokens,
                "avg_reply_ms": round(reply_ms_sum / reply_ms_cnt) if reply_ms_cnt else 0,
            },
            "self_diagnostics": diag,
            "mobile_url": (f"https://{lan_host_list[0]}:{tls_port}/mobile" if (lan_host_list and tls_port)
                           else f"http://{lan_host_list[0]}:{port}/mobile" if lan_host_list
                           else f"http://127.0.0.1:{port}/mobile"),
            "lan_urls": ([f"https://{h}:{tls_port}/" for h in lan_host_list] if tls_port else [])
                        + [f"http://{h}:{port}/" for h in lan_host_list],
        }

    async def iot_config(request):
        if request.method == "GET":
            return web.json_response(moss.iot.status_snapshot(), headers={"Cache-Control": "no-store"})
        try:
            body = await request.json()
            if not isinstance(body, dict):
                raise ValueError("需要配置对象")
            cfg = moss.iot.update_config(body)
            return web.json_response({"config": cfg, "iot": moss.iot.status_snapshot()}, headers={"Cache-Control": "no-store"})
        except (ValueError, TypeError) as exc:
            return web.json_response({"error": str(exc)}, status=400)

    async def ha_entities(request):
        dom = request.query.get("domain", "")
        return web.json_response(await moss.iot.ha_list_entities(dom), headers={"Cache-Control": "no-store"})

    async def ha_service(request):
        try:
            body = await read_json_dict(request)
            res = await moss.iot.ha_call_service(
                str(body.get("entity_id") or ""),
                str(body.get("service") or ""),
                body.get("data") if isinstance(body.get("data"), dict) else None,
            )
            return web.json_response(res, headers={"Cache-Control": "no-store"})
        except (ValueError, TypeError) as exc:
            return web.json_response({"error": str(exc)}, status=400)

    async def hardware_moss_command(request):
        try:
            body = await request.json()
            if not isinstance(body, dict):
                raise ValueError("需要控制帧参数")
            frame = moss.iot.push_hardware_frame(
                mode=body.get("mode"),
                yaw_deg=body.get("yaw_deg"),
                pitch_deg=body.get("pitch_deg"),
                gesture=body.get("gesture"),
                screen_headline=body.get("screen_headline"),
                screen_line1=body.get("screen_line1"),
                screen_line2=body.get("screen_line2"),
                screen_level=body.get("screen_level"),
            )
            return web.json_response({"frame": frame}, headers={"Cache-Control": "no-store"})
        except (ValueError, TypeError) as exc:
            return web.json_response({"error": str(exc)}, status=400)

    async def hardware_moss_telemetry(request):
        try:
            body = await request.json()
            if not isinstance(body, dict):
                raise ValueError("需要遥测 JSON 对象")
            sensors = moss.iot.ingest_hardware_telemetry(body)
            return web.json_response({"sensors": sensors}, headers={"Cache-Control": "no-store"})
        except (ValueError, TypeError) as exc:
            return web.json_response({"error": str(exc)}, status=400)

    async def hardware_moss_token(request):
        res = moss.iot.rotate_hw_token()
        return web.json_response(res, headers={"Cache-Control": "no-store"})

    async def hardware_moss_stream(request):
        stream = web.StreamResponse(headers={
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache", "X-Accel-Buffering": "no",
        })
        await stream.prepare(request)
        sig = asyncio.Event()
        moss.iot.hw_subscribers.add(sig)
        sent_seq = -1
        try:
            while not stopped.is_set():
                sig.clear()
                if moss.iot.hw_seq != sent_seq:
                    sent_seq = moss.iot.hw_seq
                    payload = json.dumps(moss.iot.hw_state, ensure_ascii=False)
                    await stream.write(f"id: {sent_seq}\nevent: hw-frame\ndata: {payload}\n\n".encode("utf-8"))
                try:
                    await asyncio.wait_for(sig.wait(), 15)
                except TimeoutError:
                    await stream.write(b": keep-alive\n\n")
        except (ConnectionError, aiohttp.ClientConnectionError):
            pass
        finally:
            moss.iot.hw_subscribers.discard(sig)
        return stream

    async def jobs_handler(request):
        from assistant_brain import run_web_search
        if request.method == "GET":
            return web.json_response({"jobs": moss.jobs.list_jobs()}, headers={"Cache-Control": "no-store"})
        try:
            body = await request.json()
            if not isinstance(body, dict):
                raise ValueError("需要任务参数对象")
            kind = str(body.get("kind") or "web_research")
            title = str(body.get("title") or body.get("topic") or body.get("path") or kind).strip()
            params = {"topic": str(body.get("topic") or title)} if kind == "web_research" else {"path": str(body.get("path") or "")}
            use_cloud = moss.model_id != "local" and moss.model_available(moss.model_id)
            job = moss.jobs.submit_job(
                kind=kind,
                title=title,
                params=params,
                search_fn=run_web_search if kind == "web_research" else None,
                llm_client=moss.model_client() if use_cloud else None,
                llm_model=moss.model_name if use_cloud else "",
            )
            return web.json_response({"job": job, "jobs": moss.jobs.list_jobs()}, headers={"Cache-Control": "no-store"})
        except (ValueError, TypeError) as exc:
            return web.json_response({"error": str(exc)}, status=400)

    async def watchers_handler(request):
        if request.method == "GET":
            return web.json_response({"watchers": moss.jobs.list_watchers()}, headers={"Cache-Control": "no-store"})
        if request.method == "DELETE":
            wid = int(request.match_info["watcher_id"])
            ok = moss.jobs.delete_watcher(wid)
            return web.json_response({"deleted": ok, "watchers": moss.jobs.list_watchers()}, headers={"Cache-Control": "no-store"})
        try:
            body = await read_json_dict(request)
            w = moss.jobs.add_watcher(
                name=str(body.get("name") or ""),
                file_path=str(body.get("file_path") or ""),
                pattern=str(body.get("pattern") or ""),
            )
            return web.json_response({"watcher": w, "watchers": moss.jobs.list_watchers()}, headers={"Cache-Control": "no-store"})
        except (ValueError, TypeError) as exc:
            return web.json_response({"error": str(exc)}, status=400)

    async def skills_handler(request):
        if request.method == "GET":
            return web.json_response({"skills": moss.jobs.list_skills()}, headers={"Cache-Control": "no-store"})
        if request.method == "DELETE":
            sid = int(request.match_info["skill_id"])
            ok = moss.jobs.delete_skill(sid)
            return web.json_response({"deleted": ok, "skills": moss.jobs.list_skills()}, headers={"Cache-Control": "no-store"})
        try:
            body = await read_json_dict(request)
            if body.get("mark_used"):
                moss.jobs.mark_skill_used(int(body["mark_used"]))
                return web.json_response({"skills": moss.jobs.list_skills()}, headers={"Cache-Control": "no-store"})
            sk = moss.jobs.save_skill(
                name=str(body.get("name") or ""),
                description=str(body.get("description") or ""),
                prompt=str(body.get("prompt") or ""),
                category=str(body.get("category") or "custom"),
                required_tools=body.get("required_tools") if isinstance(body.get("required_tools"), list) else None,
                steps=body.get("steps") if isinstance(body.get("steps"), list) else None,
            )
            return web.json_response({"skill": sk, "skills": moss.jobs.list_skills()}, headers={"Cache-Control": "no-store"})
        except (ValueError, TypeError) as exc:
            return web.json_response({"error": str(exc)}, status=400)

    async def routines_handler(request):
        if request.method == "GET":
            return web.json_response({"routines": moss.routines.list_tasks()}, headers={"Cache-Control": "no-store"})
        if request.method == "DELETE":
            rid = request.match_info.get("routine_id", "")
            removed = moss.routines.delete_task(rid)
            if not removed:
                raise web.HTTPNotFound()
            return web.json_response({"deleted": removed, "routines": moss.routines.list_tasks()}, headers={"Cache-Control": "no-store"})
        try:
            body = await request.json()
            if not isinstance(body, dict):
                raise ValueError("需要 JSON 对象")
            if request.path.endswith("/toggle"):
                rid = request.match_info.get("routine_id", "")
                updated = moss.routines.toggle_task(rid, bool(body.get("enabled", True)))
                if not updated:
                    raise web.HTTPNotFound()
                return web.json_response({"routine": updated, "routines": moss.routines.list_tasks()}, headers={"Cache-Control": "no-store"})
            created = moss.routines.create_task(
                name=str(body.get("name") or ""),
                schedule=str(body.get("schedule") or ""),
                action_kind=str(body.get("action_kind") or "reminder"),
                payload=str(body.get("payload") or ""),
            )
            return web.json_response({"routine": created, "routines": moss.routines.list_tasks()}, headers={"Cache-Control": "no-store"})
        except (ValueError, TypeError) as exc:
            return web.json_response({"error": str(exc)}, status=400)

    async def brain_overview(request):
        ident = request.get("moss_identity") or {}
        is_admin = ident.get("role", "CS") == "CS"
        owner = ident.get("code") or moss.DEFAULT_OWNER
        return web.json_response(
            _brain_overview_payload(is_admin=is_admin, owner_code=owner),
            headers={"Cache-Control": "no-store"},
        )

    async def brain_traces(request):
        ident = request.get("moss_identity") or {}
        owner = moss.normalize_owner(ident.get("code") or moss.DEFAULT_OWNER)
        limit = 16
        if "limit" in request.query:
            try:
                limit = max(1, min(16, int(request.query["limit"])))
            except ValueError:
                pass
        traces = moss.recent_turn_traces(owner_code=owner, limit=limit)
        return web.json_response(
            {
                "owner_code": owner,
                "traces": traces,
                "recent_traces": traces,
                "soul_audit": moss.soul.audit_snapshot(owner_code=owner),
            },
            headers={"Cache-Control": "no-store"},
        )

    async def brain_consolidate(request):
        result = await moss.consolidator.run_consolidation_async(trigger="api")
        return web.json_response({"consolidation": result, "overview": _brain_overview_payload()},
                                 headers={"Cache-Control": "no-store"})

    async def soul_snapshot(request):
        return web.json_response(moss.soul.snapshot(), headers={"Cache-Control": "no-store"})

    async def soul_profile_upsert(request):
        try:
            body = await request.json()
            if not isinstance(body, dict):
                raise ValueError("需要画像对象")
            trait = moss.soul.upsert_profile(
                key=str(body.get("key") or ""),
                value=str(body.get("value") or ""),
                category=str(body.get("category") or "preference"),
                confidence=float(body.get("confidence", 0.92)),
                salience=float(body.get("salience", 1.1)),
                source="user_edit",
            )
            return web.json_response({"trait": trait, "soul": moss.soul.snapshot()}, headers={"Cache-Control": "no-store"})
        except (ValueError, TypeError) as exc:
            return web.json_response({"error": str(exc)}, status=400)

    async def soul_profile_delete(request):
        key = request.match_info.get("key", "")
        removed = moss.soul.delete_profile(key)
        if not removed:
            return web.json_response({"error": "未找到该用户画像字段。", "removed": False}, status=404)
        return web.json_response({"removed": True, "soul": moss.soul.snapshot()}, headers={"Cache-Control": "no-store"})

    async def soul_belief_upsert(request):
        try:
            body = await read_json_dict(request)
            if "id" in body and body.get("status"):
                raw_id = body.get("id")
                if isinstance(raw_id, bool):
                    raise ValueError("信念编号无效。")
                belief = moss.soul.set_belief_status(int(raw_id), str(body["status"]))
            else:
                belief = moss.soul.upsert_belief(
                    key=str(body.get("key") or ""),
                    scope=str(body.get("scope") or "habit"),
                    statement=str(body.get("statement") or ""),
                    confidence=float(body.get("confidence", 0.88)),
                )
            return web.json_response({"belief": belief, "soul": moss.soul.snapshot()}, headers={"Cache-Control": "no-store"})
        except (ValueError, TypeError) as exc:
            return web.json_response({"error": str(exc)}, status=400)

    async def soul_belief_delete(request):
        try:
            bid = int(request.match_info["belief_id"])
            removed = moss.soul.delete_belief(bid)
            if not removed:
                return web.json_response({"error": "未找到该条信念规则。", "removed": False}, status=404)
            return web.json_response({"removed": True, "soul": moss.soul.snapshot()}, headers={"Cache-Control": "no-store"})
        except (ValueError, TypeError) as exc:
            return web.json_response({"error": str(exc)}, status=400)

    async def soul_distill_now(request):
        result = await moss.consolidator.run_consolidation_async(trigger="soul_ui")
        return web.json_response(
            {"consolidation": result, "soul": moss.soul.snapshot(), "overview": _brain_overview_payload()},
            headers={"Cache-Control": "no-store"},
        )

    async def soul_export_md(request):
        bundle = moss.soul.export_markdown_bundle()
        combined = "\n\n---\n\n".join(bundle[name] for name in ("SOUL.md", "BELIEFS.md", "USER.md", "MEMORY.md"))
        return web.json_response({"files": bundle, "combined_markdown": combined}, headers={"Cache-Control": "no-store"})

    async def proactive_config(request):
        ident = request.get("moss_identity") or {}
        owner = moss.normalize_owner(ident.get("code") or moss.DEFAULT_OWNER)
        try:
            body = await request.json()
            if not isinstance(body, dict):
                raise ValueError("需要配置对象")
            cfg = moss.pulse.update_config(body)
            return web.json_response({"config": cfg, "pulse": moss.pulse.status_snapshot(owner_code=owner)},
                                     headers={"Cache-Control": "no-store"})
        except (ValueError, TypeError) as exc:
            return web.json_response({"error": str(exc)}, status=400)

    async def proactive_digest_flush(request):
        ident = request.get("moss_identity") or {}
        owner = moss.normalize_owner(ident.get("code") or moss.DEFAULT_OWNER)
        try:
            raw_text = (await request.text()).strip()
            body = json.loads(raw_text) if raw_text else {}
            if not isinstance(body, dict):
                raise ValueError("请求体必须是 JSON 对象。")
        except (ValueError, UnicodeDecodeError) as exc:
            return web.json_response({"error": str(exc)}, status=400)
        deliver = bool(body.get("deliver", True))
        res = moss.pulse.flush_quiet_digest(owner_code=owner, deliver=deliver)
        return web.json_response(
            {
                "flushed_count": res["flushed_count"],
                "alert": res["alert"],
                "pulse": moss.pulse.status_snapshot(owner_code=owner),
            },
            headers={"Cache-Control": "no-store"},
        )

    async def proactive_bandit_reset(request):
        ident = request.get("moss_identity") or {}
        owner = moss.normalize_owner(ident.get("code") or moss.DEFAULT_OWNER)
        try:
            raw_text = (await request.text()).strip()
            body = json.loads(raw_text) if raw_text else {}
            if not isinstance(body, dict):
                raise ValueError("请求体必须是 JSON 对象。")
        except (ValueError, UnicodeDecodeError) as exc:
            return web.json_response({"error": str(exc)}, status=400)
        raw_kind = body.get("kind")
        kind = str(raw_kind).strip() if isinstance(raw_kind, str) and raw_kind.strip() else None
        reset_count = moss.pulse.reset_bandit(kind=kind)
        return web.json_response(
            {
                "reset_count": reset_count,
                "kind": kind,
                "pulse": moss.pulse.status_snapshot(owner_code=owner),
            },
            headers={"Cache-Control": "no-store"},
        )

    async def proactive_briefing(request):
        sample = await device_status.read()
        wm_snap = moss.consolidator.latest_snapshot()
        brief = moss.pulse.generate_briefing(
            device_sample=sample,
            timers_count=len(moss.timers.snapshot()),
            notes_count=len((moss.notes.page("", archived=False, before=0, limit=50)).get("items") or []),
            rsi_active=moss.rsi.status_snapshot()["active_count"],
            sag_events=moss.sag.status_snapshot()["event_count"],
            world_model=(wm_snap or {}).get("world_model"),
        )
        return web.json_response(brief, headers={"Cache-Control": "no-store"})

    async def proactive_dismiss(request):
        aid = int(request.match_info["alert_id"])
        ident = request.get("moss_identity") or {}
        owner = moss.normalize_owner(ident.get("code") or moss.DEFAULT_OWNER)
        accepted = False
        try:
            body = await request.json()
            if isinstance(body, dict):
                accepted = bool(body.get("accepted"))
        except Exception:
            pass
        ok = moss.pulse.dismiss_alert(aid, owner_code=owner, accepted=accepted)
        return web.json_response({"dismissed": ok, "accepted": accepted, "pulse": moss.pulse.status_snapshot(owner_code=owner)},
                                 headers={"Cache-Control": "no-store"})

    async def push_vapid_key(request):
        ident = request.get("moss_identity") or {}
        owner = moss.normalize_owner(ident.get("code") or moss.DEFAULT_OWNER)
        return web.json_response(
            {
                "enabled": True,
                "publicKey": moss.webpush.public_key,
                "subscriptions": moss.webpush.subscription_count(owner_code=owner),
                "owner_code": owner,
            },
            headers={"Cache-Control": "no-store"},
        )

    async def push_subscribe(request):
        ident = request.get("moss_identity") or {}
        owner = moss.normalize_owner(ident.get("code") or moss.DEFAULT_OWNER)
        try:
            body = await read_json_dict(request)
            sub = body.get("subscription") if isinstance(body.get("subscription"), dict) else body
            res = moss.webpush.subscribe(
                sub,
                owner_code=owner,
                user_agent=request.headers.get("User-Agent", ""),
            )
            return web.json_response(res, headers={"Cache-Control": "no-store"})
        except ValueError as exc:
            return web.json_response({"error": str(exc)}, status=400)

    async def push_unsubscribe(request):
        ident = request.get("moss_identity") or {}
        owner = moss.normalize_owner(ident.get("code") or moss.DEFAULT_OWNER)
        try:
            body = await read_json_dict(request)
            ep = str(body.get("endpoint") or "")
            ok = moss.webpush.unsubscribe(ep, owner_code=owner)
            return web.json_response({"unsubscribed": ok, "count": moss.webpush.subscription_count(owner_code=owner)},
                                     headers={"Cache-Control": "no-store"})
        except ValueError as exc:
            return web.json_response({"error": str(exc)}, status=400)

    async def push_test(request):
        ident = request.get("moss_identity") or {}
        owner = moss.normalize_owner(ident.get("code") or moss.DEFAULT_OWNER)
        body = {}
        try:
            body = await request.json()
            if not isinstance(body, dict):
                body = {}
        except Exception:
            pass
        payload = {
            "title": str(body.get("title") or "MOSS 550W 系统测试推送")[:80],
            "body": str(body.get("body") or "后台 Web Push 通道已就绪，熄屏或切离页面时同样可接收提醒。")[:240],
            "kind": "test_push",
            "level": "info",
            "url": "/mobile",
        }
        res = await moss.webpush.send_async(payload, owner_code=owner)
        return web.json_response(res, headers={"Cache-Control": "no-store"})

    async def push_feedback(request):
        try:
            body = await read_json_dict(request)
        except ValueError as exc:
            return web.json_response({"error": str(exc)}, status=400)
        try:
            aid = int(body.get("alert_id") or 0)
        except (TypeError, ValueError):
            aid = 0
        if aid <= 0:
            return web.json_response({"error": "需要有效的 alert_id"}, status=400)
        owner = moss.normalize_owner(str(body.get("owner_code") or moss.DEFAULT_OWNER))
        token = str(body.get("token") or "").strip()
        ident = request.get("moss_identity")
        auth_check = request.app.get("moss_auth_check")
        if not ident and auth_check:
            ok_auth, resolved_ident = auth_check(request)
            if ok_auth and isinstance(resolved_ident, dict):
                ident = resolved_ident
        if token:
            if not moss.webpush.verify_action_token(token, aid, owner_code=owner):
                return web.json_response({"error": "推送反馈签名无效"}, status=403)
        elif auth_check:
            ident_owner = moss.normalize_owner(ident.get("code")) if (ident and ident.get("code")) else ""
            if not ident or (ident.get("role") != "CS" and ident_owner != owner):
                return web.json_response({"error": "缺少推送反馈签名或匹配操作员会话"}, status=403)
        accepted = bool(body.get("accepted"))
        ok = moss.pulse.dismiss_alert(aid, owner_code=owner, accepted=accepted)
        moss.notify_owner(owner) if hasattr(moss, "notify_owner") else moss._notify(owner)
        return web.json_response({"dismissed": ok, "accepted": accepted}, headers={"Cache-Control": "no-store"})

    async def vision_to_sag(request):
        from window_image import answer_image
        try:
            body = await request.clone(client_max_size=image_max_json).json()
            if not isinstance(body, dict) or not isinstance(body.get("image"), str):
                raise ValueError("请提供 base64 PNG 图像数据")
            png_bytes, _size = await asyncio.to_thread(prepare_window_image, body["image"])
            custom_title = str(body.get("title") or "").strip()[:60]
            prompt = str(body.get("prompt") or (
                "请简洁提取画面中的核心事实信息（如单号、人名、项目名、日期、书名、待办、关键数字或白板要点），"
                "输出 2 到 4 句结构化中文摘要，便于知识库检索。"
            ))[:400]
            method = "ocr"
            summary = ""
            if moss.model_available(window_image_provider):
                try:
                    client = moss.model_client(window_image_provider)
                    model_name = moss.cloud[window_image_provider].model
                    summary = await answer_image(client, model_name, png_bytes, prompt, None)
                    method = f"vision:{model_name}"
                except Exception:
                    summary = ""
            if not summary.strip():
                summary = (await recognize_capture(png_bytes)).strip()
                method = "local_ocr"
            if not summary.strip():
                return web.json_response({"error": "未能从画面中提取出有效文字或事实信息。"}, status=422)
            ev = moss.sag.upsert_event(
                content=summary,
                title=custom_title or f"镜头识图 · {summary[:28]}",
                source="vision",
            )
            return web.json_response(
                {"method": method, "summary": summary, "event": ev, "sag": moss.sag.status_snapshot()},
                headers={"Cache-Control": "no-store"},
            )
        except web.HTTPRequestEntityTooLarge:
            return web.json_response({"error": "图像超出大小限制"}, status=413)
        except (RuntimeError, TimeoutError) as exc:
            return web.json_response({"error": str(exc) or "本机文字识别服务暂不可用。"}, status=503)
        except (OSError, ValueError, KeyError) as exc:
            return web.json_response({"error": str(exc) or "图像格式无效或无法读取。"}, status=400)

    async def mcp_servers_handler(request):
        from mcp_configured import MCP_DATA, delete_server, public_servers, upsert_server

        tok = MCP_DATA.set(moss.drafts.parent) if MCP_DATA.get() is None else None
        try:
            if request.method == "GET":
                return web.json_response({"servers": public_servers()}, headers={"Cache-Control": "no-store"})
            if request.method == "DELETE":
                name = request.match_info.get("server_name", "")
                ok = delete_server(name)
                return web.json_response({"deleted": ok, "servers": public_servers()},
                                         status=200 if ok else 404, headers={"Cache-Control": "no-store"})
            try:
                body = await read_json_dict(request)
                name = str(body.get("name") or "").strip()
                cfg = body.get("config") if isinstance(body.get("config"), dict) else {
                    k: v for k, v in body.items() if k != "name"
                }
                servers = upsert_server(name, cfg)
                return web.json_response({"servers": servers}, headers={"Cache-Control": "no-store"})
            except ValueError as exc:
                return web.json_response({"error": str(exc)}, status=400)
        finally:
            if tok is not None:
                MCP_DATA.reset(tok)

    async def mcp_test_handler(request):
        from mcp_configured import MCP_DATA, probe_server
        from mcp_modern import ACTIVE_MCP_BROKER, ACTIVE_MCP_PROGRESS

        tok = MCP_DATA.set(moss.drafts.parent) if MCP_DATA.get() is None else None
        try:
            body = await read_json_dict(request)
            name = str(body.get("name") or "").strip()
            if not name:
                raise ValueError("需要 MCP 服务名称 name")
            b_tok = ACTIVE_MCP_BROKER.set(moss.mcp_broker)
            p_tok = ACTIVE_MCP_PROGRESS.set(moss.mcp_progress)
            try:
                res = await probe_server(name)
            finally:
                ACTIVE_MCP_PROGRESS.reset(p_tok)
                ACTIVE_MCP_BROKER.reset(b_tok)
            return web.json_response(res, headers={"Cache-Control": "no-store"})
        except (ValueError, RuntimeError, TimeoutError, OSError, ExceptionGroup) as exc:
            return web.json_response({"ok": False, "error": str(exc) or "MCP 探测失败"}, status=400)
        finally:
            if tok is not None:
                MCP_DATA.reset(tok)

    async def mcp_elicitations_handler(request):
        if request.method == "GET":
            return web.json_response({"items": moss.mcp_broker.list_pending()}, headers={"Cache-Control": "no-store"})
        elicit_id = request.match_info.get("elicit_id", "")
        try:
            body = await read_json_dict(request)
            action = str(body.get("action") or "accept").strip().lower()
            content = body.get("content") if isinstance(body.get("content"), dict) else None
            ok = moss.mcp_broker.resolve(elicit_id, action, content)
            return web.json_response({"resolved": ok, "items": moss.mcp_broker.list_pending()},
                                     status=200 if ok else 404, headers={"Cache-Control": "no-store"})
        except ValueError as exc:
            return web.json_response({"error": str(exc)}, status=400)

    async def mcp_progress_handler(request):
        return web.json_response({"tasks": moss.mcp_progress.snapshot()}, headers={"Cache-Control": "no-store"})

    async def desktop_uia_handler(request):
        from desktop_uia import inspect_foreground_uia

        limit = 30
        try:
            if "limit" in request.query:
                limit = max(5, min(50, int(request.query["limit"])))
        except ValueError:
            pass
        res = await inspect_foreground_uia(max_elements=limit)
        return web.json_response(res, status=200 if res.get("ok") else 422, headers={"Cache-Control": "no-store"})

    async def desktop_som_handler(request):
        from desktop_uia import build_visual_som_overlay

        max_marks = 20
        try:
            if "limit" in request.query:
                max_marks = max(4, min(24, int(request.query["limit"])))
        except ValueError:
            pass
        res = await build_visual_som_overlay(max_marks=max_marks)
        return web.json_response(res, status=200 if res.get("ok") else 422, headers={"Cache-Control": "no-store"})

    async def desktop_uia_action_handler(request):
        from desktop_uia import perform_ui_action

        try:
            body = await read_json_dict(request)
            res = await perform_ui_action(
                action=str(body.get("action") or "invoke"),
                target_name=str(body.get("target_name") or ""),
                control_type=str(body.get("control_type") or ""),
                value=str(body.get("value") or ""),
                som_id=body.get("som_id"),
                x=body.get("x"),
                y=body.get("y"),
                confirmed=bool(body.get("confirmed")),
            )
        except (ValueError, TypeError, OverflowError) as exc:
            return web.json_response({"ok": False, "error": str(exc)}, status=400, headers={"Cache-Control": "no-store"})
        status = 200 if res.get("ok") else (403 if res.get("requires_confirmation") else 422)
        return web.json_response(res, status=status, headers={"Cache-Control": "no-store"})

    async def ha_mcp_discover_handler(request):
        url = ""
        try:
            body = await request.json()
            if isinstance(body, dict):
                url = str(body.get("mcp_url") or "")
        except Exception:
            pass
        res = await moss.iot.ha_mcp_discover(mcp_url=url)
        return web.json_response(res, status=200 if res.get("ok") else 502, headers={"Cache-Control": "no-store"})

    async def hardware_moss_audio_handler(request):
        import base64 as _b64
        from voice.smart_turn import predict_turn_completion

        room = str(request.query.get("room") or "study").strip()[:32]
        pcm = await request.read()
        if not pcm or len(pcm) < 1600:
            return web.json_response({"error": "卫星音频分片过短"}, status=400)
        if len(pcm) % 2:
            pcm = pcm[:-1]
        turn_res = await asyncio.to_thread(predict_turn_completion, pcm[-256_000:])
        transcript = ""
        voice_svc = request.app.get("moss_voice_service")
        if voice_svc is not None and turn_res.get("complete") and len(pcm) >= 4000:
            try:
                import io as _io, wave as _wave
                buf = _io.BytesIO()
                with _wave.open(buf, "wb") as w:
                    w.setnchannels(1); w.setsampwidth(2); w.setframerate(16000)
                    w.writeframes(pcm[-480_000:])
                transcript = (await voice_svc.transcribe(buf.getvalue()) or "").strip()
            except Exception:
                transcript = ""
        utterance_done = bool(turn_res.get("complete"))
        sat = moss.iot.record_satellite_audio(
            room=room,
            transcript=transcript,
            vad_active=not utterance_done,
        )
        reply_text = ""
        audio_b64 = ""
        should_dispatch = utterance_done and bool(transcript) and request.query.get("dispatch", "1") != "0"
        if should_dispatch:
            try:
                turn_id = await moss.message(transcript, owner_code=moss.DEFAULT_OWNER)
                slot = moss._slot(moss.DEFAULT_OWNER) if hasattr(moss, "_slot") else None
                job = getattr(slot, "job", None)
                if job is not None and not job.done():
                    try:
                        await asyncio.wait_for(asyncio.shield(job), timeout=12.0)
                    except (TimeoutError, Exception):
                        pass
                st = moss.state(owner_code=moss.DEFAULT_OWNER)
                turns = st.get("turns") or []
                latest_turn = next((t for t in reversed(turns) if t.get("id") == turn_id), None) or {}
                reply_text = str(latest_turn.get("reply") or "").strip()
                if reply_text:
                    moss.iot.push_hardware_frame(
                        mode="speaking",
                        screen_headline="MOSS REPLY",
                        screen_line1=f"Q:{transcript[:42]}",
                        screen_line2=reply_text[:44],
                    )
                    speech_svc = request.app.get("moss_speech_service")
                    if speech_svc is not None and request.query.get("tts") == "1":
                        try:
                            wav_bytes = await speech_svc.render(reply_text, lambda: False, category="reply")
                            if wav_bytes:
                                audio_b64 = _b64.b64encode(wav_bytes).decode("ascii")
                        except Exception:
                            audio_b64 = ""
            except Exception:
                reply_text = ""
        return web.json_response(
            {
                "room": sat.get("room"),
                "transcript": transcript,
                "turn_check": turn_res,
                "satellite": sat,
                "reply": reply_text,
                "audio_b64": audio_b64,
            },
            headers={"Cache-Control": "no-store"},
        )

    app.add_routes([
        web.get("/api/mcp/servers", mcp_servers_handler),
        web.post("/api/mcp/servers", mcp_servers_handler),
        web.delete(r"/api/mcp/servers/{server_name:[\w\-.]{1,48}}", mcp_servers_handler),
        web.post("/api/mcp/test", mcp_test_handler),
        web.get("/api/mcp/elicitations", mcp_elicitations_handler),
        web.post(r"/api/mcp/elicitations/{elicit_id:elicit-[A-Za-z0-9]{4,32}}", mcp_elicitations_handler),
        web.get("/api/mcp/progress", mcp_progress_handler),
        web.get("/api/rsi", rsi_status),
        web.post("/api/rsi/iterate", rsi_iterate),
        web.post("/api/rsi/eval", rsi_eval),
        web.delete(r"/api/rsi/lessons/{lesson_id:[0-9]{1,9}}", rsi_retire),
        web.get("/api/sag", sag_status),
        web.post("/api/sag/ingest", sag_ingest),
        web.post("/api/sag/query", sag_query),
        web.post("/api/sag/invalidate", sag_invalidate),
        web.get("/api/brain/overview", brain_overview),
        web.get("/api/brain/traces", brain_traces),
        web.post("/api/brain/consolidate", brain_consolidate),
        web.get("/api/soul", soul_snapshot),
        web.post("/api/soul/profile", soul_profile_upsert),
        web.delete(r"/api/soul/profile/{key:.+}", soul_profile_delete),
        web.post("/api/soul/beliefs", soul_belief_upsert),
        web.delete(r"/api/soul/beliefs/{belief_id:[0-9]{1,9}}", soul_belief_delete),
        web.post("/api/soul/distill", soul_distill_now),
        web.get("/api/soul/export", soul_export_md),
        web.post("/api/proactive/config", proactive_config),
        web.post("/api/proactive/digest/flush", proactive_digest_flush),
        web.post("/api/proactive/bandit/reset", proactive_bandit_reset),
        web.post("/api/proactive/briefing", proactive_briefing),
        web.post(r"/api/proactive/alerts/{alert_id:[0-9]{1,9}}/dismiss", proactive_dismiss),
        web.get("/api/push/vapid-key", push_vapid_key),
        web.post("/api/push/subscribe", push_subscribe),
        web.post("/api/push/unsubscribe", push_unsubscribe),
        web.post("/api/push/test", push_test),
        web.post("/api/push/feedback", push_feedback),
        web.post("/api/context/vision-to-sag", vision_to_sag),
        web.get("/api/jobs", jobs_handler),
        web.post("/api/jobs", jobs_handler),
        web.get("/api/watchers", watchers_handler),
        web.post("/api/watchers", watchers_handler),
        web.delete(r"/api/watchers/{watcher_id:[0-9]{1,9}}", watchers_handler),
        web.get("/api/skills", skills_handler),
        web.post("/api/skills", skills_handler),
        web.delete(r"/api/skills/{skill_id:[0-9]{1,9}}", skills_handler),
        web.get("/api/routines", routines_handler),
        web.post("/api/routines", routines_handler),
        web.delete(r"/api/routines/{routine_id:[A-Za-z0-9_-]{1,32}}", routines_handler),
        web.post(r"/api/routines/{routine_id:[A-Za-z0-9_-]{1,32}}/toggle", routines_handler),
        web.get("/api/iot/config", iot_config),
        web.post("/api/iot/config", iot_config),
        web.get("/api/ha/entities", ha_entities),
        web.post("/api/ha/service", ha_service),
        web.get("/api/hardware/moss/stream", hardware_moss_stream),
        web.post("/api/hardware/moss/token", hardware_moss_token),
        web.post("/api/hardware/moss/command", hardware_moss_command),
        web.post("/api/hardware/moss/telemetry", hardware_moss_telemetry),
        web.post("/api/hardware/moss/audio", hardware_moss_audio_handler),
        web.post("/api/iot/ha-mcp-discover", ha_mcp_discover_handler),
        web.get("/api/desktop/uia", desktop_uia_handler),
        web.get("/api/desktop/som", desktop_som_handler),
        web.post("/api/desktop/uia/action", desktop_uia_action_handler),
    ])
