"""Cognition, Memory, Soul, RSI, SAG, Proactive Pulse, Web Push, and Vision-to-SAG HTTP routes.

Extracted from ``brain_iot_routes.py`` in v9.2 to keep route modules cohesive and well below line limits.
"""

from __future__ import annotations

import asyncio
from functools import partial
import json
import os
from pathlib import Path
import tempfile

from aiohttp import web

from brain_overview import build_brain_overview
from brain_proactive_routes import install_brain_proactive_routes
from brain_sag_source_routes import install_brain_sag_source_routes
from cognitive_utils import is_sensitive_fs_path
from mission_presets import apply_mission_preset, get_mission_presets_snapshot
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

    overview_payload = partial(
        build_brain_overview, moss, lan_host_list=lan_host_list, port=port, tls_port=tls_port,
    )

    async def brain_overview(request):
        ident = request.get("moss_identity") or {}
        return _json(overview_payload(is_admin=ident.get("role", "CS") == "CS", owner_code=ident.get("code") or moss.DEFAULT_OWNER))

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
        owner = _owner(request)
        options = await _read_optional_dict(request, silent=True)
        result = await moss.consolidator.run_consolidation_async(
            trigger="api", owner_code=owner, enable_llm=options.get("llm_distill") is True,
        )
        return _json({"consolidation": result, "overview": overview_payload(owner_code=owner)})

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
        return _json({"consolidation": result, "soul": moss.soul.snapshot(), "overview": overview_payload()})

    async def soul_export_md(request):
        bundle = moss.soul.export_markdown_bundle()
        combined = "\n\n---\n\n".join(bundle[name] for name in ("SOUL.md", "BELIEFS.md", "USER.md", "MEMORY.md"))
        return _json({"files": bundle, "combined_markdown": combined})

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
        web.get("/api/rsi", rsi_status), web.post("/api/rsi/iterate", rsi_iterate), web.post("/api/rsi/eval", rsi_eval),
        web.delete(r"/api/rsi/lessons/{lesson_id:[0-9]{1,9}}", rsi_retire), web.get("/api/sag", sag_status),
        web.post("/api/sag/ingest", sag_ingest), web.post("/api/sag/query", sag_query), web.post("/api/sag/invalidate", sag_invalidate),
        web.get("/api/brain/overview", brain_overview), web.get("/api/brain/traces", brain_traces),
        web.get("/api/brain/emotions/timeline", brain_emotions_timeline), web.get("/api/system/readiness", system_readiness),
        web.get("/api/system/presets", system_presets_get), web.post("/api/system/presets", system_presets_post),
        web.post("/api/brain/consolidate", brain_consolidate), web.get("/api/soul", soul_snapshot),
        web.post("/api/soul/profile", soul_profile_upsert), web.delete(r"/api/soul/profile/{key:.+}", soul_profile_delete),
        web.post("/api/soul/beliefs", soul_belief_upsert), web.delete(r"/api/soul/beliefs/{belief_id:[0-9]{1,9}}", soul_belief_delete),
        web.post("/api/soul/distill", soul_distill_now), web.get("/api/soul/export", soul_export_md),
        web.post("/api/context/vision-to-sag", vision_to_sag),
    ])
    install_brain_proactive_routes(
        app, moss, device_status=device_status, json_resp=_json, err_resp=_err,
        owner_for=_owner, read_dict=read_dict, read_optional_dict=_read_optional_dict,
    )
    install_brain_sag_source_routes(app, moss, json_resp=_json, err_resp=_err, read_dict=read_dict, read_optional_dict=_read_optional_dict)
