"""Cognition, Memory, Soul, RSI, SAG, Proactive Pulse, Web Push, and Vision-to-SAG HTTP routes.

Extracted from ``brain_iot_routes.py`` in v9.2 to keep route modules cohesive and well below line limits.
"""

from __future__ import annotations

import asyncio
from functools import wraps
import json
import os
from pathlib import Path
import tempfile

from aiohttp import web

from cognitive_utils import is_sensitive_fs_path
from mission_presets import apply_mission_preset, get_mission_presets_snapshot
from sag_sources import (
    add_knowledge_folder,
    get_sag_sources_overview,
    ingest_url_to_sag,
    reindex_neural_vectors,
    remove_knowledge_folder,
    sync_all_knowledge_folders,
    sync_knowledge_folder,
)
from system_readiness import build_system_readiness

_NO_STORE = {"Cache-Control": "no-store"}
_VISION_DEFAULT_PROMPT = (
    "请简洁提取画面中的核心事实信息（如单号、人名、项目名、日期、书名、待办、关键数字或白板要点），"
    "输出 2 到 4 句结构化中文摘要，便于知识库检索。"
)


async def _default_read_json_dict(request) -> dict:
    try:
        body = await request.json()
    except (ValueError, UnicodeDecodeError) as exc:
        raise ValueError("请求体必须是合法 JSON。") from exc
    if not isinstance(body, dict):
        raise ValueError("请求体必须是 JSON 对象。")
    return body


def install_brain_cognition_routes(
    app, core, *, device_status=None, prepare_window_image=None, recognize_capture=None,
    image_max_json: int = 8 * 1024 * 1024, window_image_provider: str = "kimi",
    read_json_dict=None, lan_host_list=(), port: int = 18221, tls_port: int = 0,
):
    """Register RSI, SAG, Brain Overview/Traces/Consolidate, Soul, Proactive Pulse, Push, and Vision-to-SAG routes."""
    moss = core
    read_dict = read_json_dict or _default_read_json_dict

    def _json(payload: dict, *, status: int = 200):
        return web.json_response(payload, status=status, headers=_NO_STORE)

    def _err(msg: str, status: int = 400, **extra):
        return web.json_response({"error": msg, **extra}, status=status)

    def _owner(request) -> str:
        ident = request.get("moss_identity") or {}
        return moss.normalize_owner(ident.get("code") or moss.DEFAULT_OWNER)

    def _sag_owner_only(handler):
        @wraps(handler)
        async def authorized(request):
            ident = request.get("moss_identity")
            auth_check = request.app.get("moss_auth_check")
            if ident is None and auth_check:
                ok, resolved = auth_check(request)
                ident = resolved if ok else None
            if not isinstance(ident, dict) or ident.get("role") != "CS" or ident.get("code") != moss.DEFAULT_OWNER:
                return _err("SAG 知识源管理需要 CS 管理员授权。", 403, required_role="CS")
            try:
                return await handler(request, moss.normalize_owner(ident["code"]))
            except (ValueError, TypeError, OSError) as exc:
                return _err(str(exc), 400)
        return authorized

    async def _read_optional_dict(request, *, silent: bool = False) -> dict:
        try:
            raw_text = (await request.text()).strip()
            body = json.loads(raw_text) if raw_text else {}
            if not isinstance(body, dict):
                raise ValueError("请求体必须是 JSON 对象。")
            return body
        except (ValueError, UnicodeDecodeError):
            if silent:
                return {}
            raise

    async def rsi_status(request):
        return _json(moss.rsi.status_snapshot())

    async def rsi_iterate(request):
        return _json({"cycle": await moss.run_rsi_cycle(trigger="api"), "status": moss.rsi.status_snapshot()})

    async def rsi_eval(request):
        ev = moss.rsi.evaluate_dpo_episodes(owner_code=moss.DEFAULT_OWNER)
        return _json({"eval": ev, "status": moss.rsi.status_snapshot()})

    async def rsi_retire(request):
        lesson_id = int(request.match_info["lesson_id"])
        if not moss.rsi.retire_lesson(lesson_id, reason="api_delete"):
            return _err("未找到生效中的经验规则", 404)
        return _json({"retired": lesson_id, "status": moss.rsi.status_snapshot()})

    async def sag_status(request):
        return _json(moss.sag.status_snapshot())

    @_sag_owner_only
    async def sag_sources(request, owner):
        return _json(await asyncio.to_thread(get_sag_sources_overview, moss.sag, owner_code=owner))

    @_sag_owner_only
    async def sag_folder_add(request, owner):
        body = await read_dict(request)
        recursive = body.get("recursive", True)
        if not isinstance(body.get("path"), str) or not isinstance(recursive, bool):
            raise ValueError("需要 path 字符串和可选的 recursive 布尔值。")
        sag = moss.sag
        folder = await asyncio.to_thread(
            add_knowledge_folder, sag.db, body["path"], label=str(body.get("label") or ""),
            recursive=recursive, owner_code=owner, db_lock=sag._lock,
        )
        return _json(await asyncio.to_thread(sync_knowledge_folder, sag, folder["id"], owner_code=owner))

    @_sag_owner_only
    async def sag_folder_sync(request, owner):
        folder_id = int(request.match_info["folder_id"])
        try:
            return _json(await asyncio.to_thread(sync_knowledge_folder, moss.sag, folder_id, owner_code=owner))
        except KeyError:
            return _err("未找到知识文件夹。", 404)

    @_sag_owner_only
    async def sag_folders_sync_all(request, owner):
        return _json(await asyncio.to_thread(sync_all_knowledge_folders, moss.sag, owner_code=owner))

    @_sag_owner_only
    async def sag_folder_remove(request, owner):
        folder_id = int(request.match_info["folder_id"])
        try:
            return _json(await asyncio.to_thread(remove_knowledge_folder, moss.sag, folder_id, owner_code=owner))
        except KeyError:
            return _err("未找到知识文件夹。", 404)

    @_sag_owner_only
    async def sag_clip_url(request, owner):
        body = await read_dict(request)
        url = body.get("url")
        if not isinstance(url, str) or not url.strip():
            raise ValueError("需要 url 字符串。")
        result = await ingest_url_to_sag(moss.sag, url, title=str(body.get("title") or ""), owner_code=owner)
        return _json(result, status=200 if result["ok"] else 400)

    @_sag_owner_only
    async def sag_reindex(request, owner):
        body = await _read_optional_dict(request)
        return _json(await asyncio.to_thread(
            reindex_neural_vectors, moss.sag, owner_code=owner, limit=int(body.get("limit", 500)),
        ))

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
            *((Path.home() / folder).resolve() for folder in ("Documents", "Desktop", "Downloads")),
            *(Path(seg.strip()).expanduser().resolve() for seg in os.environ.get("MOSS_SAG_ALLOWED_ROOTS", "").split(os.pathsep) if seg.strip()),
        ]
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
                return _json({"ingested": len(created), "items": created, "status": moss.sag.status_snapshot()})
            ev = moss.sag.upsert_event(
                content=str(body.get("content") or ""), title=str(body.get("title") or ""),
                source=str(body.get("source") or "doc"), source_ref=str(body.get("source_ref") or ""),
            )
            return _json({"event": ev, "status": moss.sag.status_snapshot()})
        except (ValueError, UnicodeDecodeError) as exc:
            return _err(str(exc), 400)

    async def sag_query(request):
        try:
            body = await request.json()
            if not isinstance(body, dict) or not isinstance(body.get("query"), str):
                raise ValueError("需要 query 字符串")
            res = moss.sag.search(
                body["query"], limit=int(body.get("limit", 6)), hops=int(body.get("hops", 1)), touch=False,
                as_of=str(body.get("as_of") or "").strip() or None,
                as_of_asserted=str(body.get("as_of_asserted") or "").strip() or None,
                include_invalidated=bool(body.get("include_invalidated", False)),
            )
            return _json(res)
        except (ValueError, TypeError) as exc:
            return _err(str(exc), 400)

    async def sag_invalidate(request):
        try:
            body = await read_dict(request)
            eid = int(body.get("event_id") or 0)
            if eid <= 0:
                raise ValueError("需要合法的 event_id")
            by_id = int(body["invalidated_by_id"]) if body.get("invalidated_by_id") is not None else None
            valid_to = str(body.get("valid_to") or "").strip() or None
            ok = moss.sag.invalidate_event(eid, invalidated_by_id=by_id, valid_to=valid_to)
            payload = {"invalidated": ok, "sag": moss.sag.status_snapshot()}
            if not ok:
                payload["error"] = f"未找到知识事件 #{eid}"
            return _json(payload, status=200 if ok else 404)
        except (ValueError, TypeError) as exc:
            return _err(str(exc), 400)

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

    async def brain_overview(request):
        ident = request.get("moss_identity") or {}
        return _json(_brain_overview_payload(is_admin=ident.get("role", "CS") == "CS", owner_code=ident.get("code") or moss.DEFAULT_OWNER))

    async def system_readiness(request):
        ident = request.get("moss_identity") or {}
        sp = getattr(moss, "speech", None) or request.app.get("moss_speech_service")
        return _json(build_system_readiness(moss, speech=sp, is_admin=ident.get("role", "CS") == "CS"))

    async def system_presets_get(request):
        return _json(get_mission_presets_snapshot(moss, owner_code=_owner(request)))

    async def system_presets_post(request):
        ident = request.get("moss_identity") or {}
        try:
            body = await read_dict(request)
            raw_pid = body.get("preset_id") if "preset_id" in body else body.get("id")
            sp = getattr(moss, "speech", None) or request.app.get("moss_speech_service")
            return _json(await apply_mission_preset(
                moss, raw_pid, owner_code=_owner(request), is_admin=ident.get("role", "CS") == "CS", speech=sp,
            ))
        except (ValueError, TypeError) as exc:
            return _err(str(exc), 400)

    async def brain_traces(request):
        owner = _owner(request)
        limit = 16
        if "limit" in request.query:
            try:
                limit = max(1, min(16, int(request.query["limit"])))
            except ValueError:
                pass
        traces = moss.recent_turn_traces(owner_code=owner, limit=limit)
        return _json({"owner_code": owner, "traces": traces, "recent_traces": traces, "soul_audit": moss.soul.audit_snapshot(owner_code=owner)})

    async def brain_emotions_timeline(request):
        owner = _owner(request)
        chat_id = str(request.query.get("chat_id") or "").strip() or None
        limit = 24
        if "limit" in request.query:
            try:
                limit = max(1, min(60, int(request.query["limit"])))
            except ValueError:
                pass
        try:
            return _json(moss.emotion_timeline_snapshot(owner_code=owner, chat_id=chat_id, limit=limit))
        except PermissionError as exc:
            return _err(str(exc), 403)
        except ValueError as exc:
            return _err(str(exc), 404)

    async def brain_consolidate(request):
        result = await moss.consolidator.run_consolidation_async(trigger="api")
        return _json({"consolidation": result, "overview": _brain_overview_payload()})

    async def soul_snapshot(request):
        return _json(moss.soul.snapshot())

    async def soul_profile_upsert(request):
        try:
            body = await request.json()
            if not isinstance(body, dict):
                raise ValueError("需要画像对象")
            trait = moss.soul.upsert_profile(
                key=str(body.get("key") or ""), value=str(body.get("value") or ""),
                category=str(body.get("category") or "preference"),
                confidence=float(body.get("confidence", 0.92)),
                salience=float(body.get("salience", 1.1)), source="user_edit",
            )
            return _json({"trait": trait, "soul": moss.soul.snapshot()})
        except (ValueError, TypeError) as exc:
            return _err(str(exc), 400)

    async def soul_profile_delete(request):
        if not moss.soul.delete_profile(request.match_info.get("key", "")):
            return _err("未找到该用户画像字段。", 404, removed=False)
        return _json({"removed": True, "soul": moss.soul.snapshot()})

    async def soul_belief_upsert(request):
        try:
            body = await read_dict(request)
            if "id" in body and body.get("status"):
                raw_id = body.get("id")
                if isinstance(raw_id, bool):
                    raise ValueError("信念编号无效。")
                belief = moss.soul.set_belief_status(int(raw_id), str(body["status"]))
            else:
                belief = moss.soul.upsert_belief(
                    key=str(body.get("key") or ""), scope=str(body.get("scope") or "habit"),
                    statement=str(body.get("statement") or ""), confidence=float(body.get("confidence", 0.88)),
                )
            return _json({"belief": belief, "soul": moss.soul.snapshot()})
        except (ValueError, TypeError) as exc:
            return _err(str(exc), 400)

    async def soul_belief_delete(request):
        try:
            if not moss.soul.delete_belief(int(request.match_info["belief_id"])):
                return _err("未找到该条信念规则。", 404, removed=False)
            return _json({"removed": True, "soul": moss.soul.snapshot()})
        except (ValueError, TypeError) as exc:
            return _err(str(exc), 400)

    async def soul_distill_now(request):
        result = await moss.consolidator.run_consolidation_async(trigger="soul_ui")
        return _json({"consolidation": result, "soul": moss.soul.snapshot(), "overview": _brain_overview_payload()})

    async def soul_export_md(request):
        bundle = moss.soul.export_markdown_bundle()
        combined = "\n\n---\n\n".join(bundle[name] for name in ("SOUL.md", "BELIEFS.md", "USER.md", "MEMORY.md"))
        return _json({"files": bundle, "combined_markdown": combined})

    async def proactive_config(request):
        owner = _owner(request)
        try:
            body = await request.json()
            if not isinstance(body, dict):
                raise ValueError("需要配置对象")
            return _json({"config": moss.pulse.update_config(body), "pulse": moss.pulse.status_snapshot(owner_code=owner)})
        except (ValueError, TypeError) as exc:
            return _err(str(exc), 400)

    async def proactive_digest_flush(request):
        owner = _owner(request)
        try:
            body = await _read_optional_dict(request)
        except (ValueError, UnicodeDecodeError) as exc:
            return _err(str(exc), 400)
        res = moss.pulse.flush_quiet_digest(owner_code=owner, deliver=bool(body.get("deliver", True)))
        return _json({"flushed_count": res["flushed_count"], "alert": res["alert"], "pulse": moss.pulse.status_snapshot(owner_code=owner)})

    async def proactive_bandit_reset(request):
        owner = _owner(request)
        try:
            body = await _read_optional_dict(request)
        except (ValueError, UnicodeDecodeError) as exc:
            return _err(str(exc), 400)
        raw_kind = body.get("kind")
        kind = str(raw_kind).strip() if isinstance(raw_kind, str) and raw_kind.strip() else None
        return _json({"reset_count": moss.pulse.reset_bandit(kind=kind), "kind": kind, "pulse": moss.pulse.status_snapshot(owner_code=owner)})

    async def proactive_briefing(request):
        sample = await device_status.read() if device_status is not None else {}
        wm_snap = moss.consolidator.latest_snapshot()
        return _json(moss.pulse.generate_briefing(
            device_sample=sample, timers_count=len(moss.timers.snapshot()),
            notes_count=len((moss.notes.page("", archived=False, before=0, limit=50)).get("items") or []),
            rsi_active=moss.rsi.status_snapshot()["active_count"], sag_events=moss.sag.status_snapshot()["event_count"],
            world_model=(wm_snap or {}).get("world_model"),
        ))

    async def proactive_dismiss(request):
        aid = int(request.match_info["alert_id"])
        owner = _owner(request)
        accepted = bool((await _read_optional_dict(request, silent=True)).get("accepted"))
        ok = moss.pulse.dismiss_alert(aid, owner_code=owner, accepted=accepted)
        return _json({"dismissed": ok, "accepted": accepted, "pulse": moss.pulse.status_snapshot(owner_code=owner)})

    async def push_vapid_key(request):
        owner = _owner(request)
        return _json({"enabled": True, "publicKey": moss.webpush.public_key, "subscriptions": moss.webpush.subscription_count(owner_code=owner), "owner_code": owner})

    async def push_subscribe(request):
        owner = _owner(request)
        try:
            body = await read_dict(request)
            sub = body.get("subscription") if isinstance(body.get("subscription"), dict) else body
            return _json(moss.webpush.subscribe(sub, owner_code=owner, user_agent=request.headers.get("User-Agent", "")))
        except ValueError as exc:
            return _err(str(exc), 400)

    async def push_unsubscribe(request):
        owner = _owner(request)
        try:
            body = await read_dict(request)
            ok = moss.webpush.unsubscribe(str(body.get("endpoint") or ""), owner_code=owner)
            return _json({"unsubscribed": ok, "count": moss.webpush.subscription_count(owner_code=owner)})
        except ValueError as exc:
            return _err(str(exc), 400)

    async def push_test(request):
        owner = _owner(request)
        body = await _read_optional_dict(request, silent=True)
        payload = {
            "title": str(body.get("title") or "MOSS 550W 系统测试推送")[:80],
            "body": str(body.get("body") or "后台 Web Push 通道已就绪，熄屏或切离页面时同样可接收提醒。")[:240],
            "kind": "test_push", "level": "info", "url": "/mobile",
        }
        return _json(await moss.webpush.send_async(payload, owner_code=owner))

    async def push_feedback(request):
        try:
            body = await read_dict(request)
        except ValueError as exc:
            return _err(str(exc), 400)
        try:
            aid = int(body.get("alert_id") or 0)
        except (TypeError, ValueError):
            aid = 0
        if aid <= 0:
            return _err("需要有效的 alert_id", 400)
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
                return _err("推送反馈签名无效", 403)
        elif auth_check:
            ident_owner = moss.normalize_owner(ident.get("code")) if (ident and ident.get("code")) else ""
            if not ident or (ident.get("role") != "CS" and ident_owner != owner):
                return _err("缺少推送反馈签名或匹配操作员会话", 403)
        accepted = bool(body.get("accepted"))
        ok = moss.pulse.dismiss_alert(aid, owner_code=owner, accepted=accepted)
        moss.notify_owner(owner) if hasattr(moss, "notify_owner") else moss._notify(owner)
        return _json({"dismissed": ok, "accepted": accepted})

    async def vision_to_sag(request):
        from window_image import answer_image, prepare_window_image as _default_prepare_img
        from context_tools import recognize_capture as _default_recognize
        prep_fn, ocr_fn = prepare_window_image or _default_prepare_img, recognize_capture or _default_recognize
        try:
            body = await request.clone(client_max_size=image_max_json).json()
            if not isinstance(body, dict) or not isinstance(body.get("image"), str):
                raise ValueError("请提供 base64 PNG 图像数据")
            png_bytes, _size = await asyncio.to_thread(prep_fn, body["image"])
            custom_title = str(body.get("title") or "").strip()[:60]
            prompt = str(body.get("prompt") or _VISION_DEFAULT_PROMPT)[:400]
            method, summary = "ocr", ""
            if moss.model_available(window_image_provider):
                try:
                    client = moss.model_client(window_image_provider)
                    model_name = moss.cloud[window_image_provider].model
                    summary = await answer_image(client, model_name, png_bytes, prompt, None)
                    method = f"vision:{model_name}"
                except Exception:
                    summary = ""
            if not summary.strip():
                summary, method = (await ocr_fn(png_bytes)).strip(), "local_ocr"
            if not summary.strip():
                return _err("未能从画面中提取出有效文字或事实信息。", 422)
            ev = moss.sag.upsert_event(content=summary, title=custom_title or f"镜头识图 · {summary[:28]}", source="vision")
            return _json({"method": method, "summary": summary, "event": ev, "sag": moss.sag.status_snapshot()})
        except web.HTTPRequestEntityTooLarge:
            return _err("图像超出大小限制", 413)
        except (RuntimeError, TimeoutError) as exc:
            return _err(str(exc) or "本机文字识别服务暂不可用。", 503)
        except (OSError, ValueError, KeyError) as exc:
            return _err(str(exc) or "图像格式无效或无法读取。", 400)

    app.add_routes([
        web.get("/api/rsi", rsi_status), web.post("/api/rsi/iterate", rsi_iterate),
        web.post("/api/rsi/eval", rsi_eval), web.delete(r"/api/rsi/lessons/{lesson_id:[0-9]{1,9}}", rsi_retire),
        web.get("/api/sag", sag_status), web.post("/api/sag/ingest", sag_ingest),
        web.post("/api/sag/query", sag_query), web.post("/api/sag/invalidate", sag_invalidate),
        web.get("/api/brain/sag/sources", sag_sources), web.post("/api/brain/sag/folders", sag_folder_add),
        web.post(r"/api/brain/sag/folders/{folder_id:[0-9]{1,18}}/sync", sag_folder_sync),
        web.post("/api/brain/sag/folders/sync-all", sag_folders_sync_all),
        web.delete(r"/api/brain/sag/folders/{folder_id:[0-9]{1,18}}", sag_folder_remove),
        web.post("/api/brain/sag/clip-url", sag_clip_url), web.post("/api/brain/sag/reindex", sag_reindex),
        web.get("/api/brain/overview", brain_overview), web.get("/api/brain/traces", brain_traces),
        web.get("/api/brain/emotions/timeline", brain_emotions_timeline),
        web.get("/api/system/readiness", system_readiness),
        web.get("/api/system/presets", system_presets_get), web.post("/api/system/presets", system_presets_post),
        web.post("/api/brain/consolidate", brain_consolidate),
        web.get("/api/soul", soul_snapshot), web.post("/api/soul/profile", soul_profile_upsert),
        web.delete(r"/api/soul/profile/{key:.+}", soul_profile_delete), web.post("/api/soul/beliefs", soul_belief_upsert),
        web.delete(r"/api/soul/beliefs/{belief_id:[0-9]{1,9}}", soul_belief_delete),
        web.post("/api/soul/distill", soul_distill_now), web.get("/api/soul/export", soul_export_md),
        web.post("/api/proactive/config", proactive_config), web.post("/api/proactive/digest/flush", proactive_digest_flush),
        web.post("/api/proactive/bandit/reset", proactive_bandit_reset), web.post("/api/proactive/briefing", proactive_briefing),
        web.post(r"/api/proactive/alerts/{alert_id:[0-9]{1,9}}/dismiss", proactive_dismiss),
        web.get("/api/push/vapid-key", push_vapid_key), web.post("/api/push/subscribe", push_subscribe),
        web.post("/api/push/unsubscribe", push_unsubscribe), web.post("/api/push/test", push_test),
        web.post("/api/push/feedback", push_feedback), web.post("/api/context/vision-to-sag", vision_to_sag),
    ])
