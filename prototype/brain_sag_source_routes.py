"""CS-owner HTTP routes for SAG knowledge sources and Hermes."""

from __future__ import annotations

import asyncio
from functools import wraps

from aiohttp import web

import hermes_bridge
from hermes_interop import memory_mirror_status, sync_memory_markdown_mirror, sync_skills_mirror
from sag_sources import (
    add_knowledge_folder,
    get_sag_sources_overview,
    ingest_url_to_sag,
    reindex_neural_vectors,
    remove_knowledge_folder,
    sync_all_knowledge_folders,
    sync_knowledge_folder,
)


def install_brain_sag_source_routes(app, moss, *, json_resp, err_resp, read_dict, read_optional_dict):
    """Register CS-owner-only knowledge source and interop endpoints."""

    def _owner_only(handler):
        @wraps(handler)
        async def authorized(request):
            ident = request.get("moss_identity")
            auth_check = request.app.get("moss_auth_check")
            if ident is None and auth_check:
                ok, resolved = auth_check(request)
                ident = resolved if ok else None
            if not isinstance(ident, dict) or ident.get("role") != "CS" or ident.get("code") != moss.DEFAULT_OWNER:
                return err_resp("此操作需要 CS 管理员授权。", 403, required_role="CS")
            try:
                return await handler(request, moss.normalize_owner(ident["code"]))
            except (ValueError, TypeError, OSError) as exc:
                return err_resp(str(exc), 400)
        return authorized

    @_owner_only
    async def sag_sources(request, owner):
        overview = await asyncio.to_thread(get_sag_sources_overview, moss.sag, owner_code=owner)
        return json_resp({**overview, "watcher": moss.sag_folder_watcher.status()})

    @_owner_only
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
        return json_resp(await asyncio.to_thread(sync_knowledge_folder, sag, folder["id"], owner_code=owner))

    @_owner_only
    async def sag_folder_sync(request, owner):
        folder_id = int(request.match_info["folder_id"])
        try:
            return json_resp(await asyncio.to_thread(sync_knowledge_folder, moss.sag, folder_id, owner_code=owner))
        except KeyError:
            return err_resp("未找到知识文件夹。", 404)

    @_owner_only
    async def sag_folders_sync_all(request, owner):
        return json_resp(await asyncio.to_thread(sync_all_knowledge_folders, moss.sag, owner_code=owner))

    @_owner_only
    async def sag_folder_remove(request, owner):
        folder_id = int(request.match_info["folder_id"])
        try:
            return json_resp(await asyncio.to_thread(remove_knowledge_folder, moss.sag, folder_id, owner_code=owner))
        except KeyError:
            return err_resp("未找到知识文件夹。", 404)

    @_owner_only
    async def sag_clip_url(request, owner):
        body = await read_dict(request)
        url = body.get("url")
        if not isinstance(url, str) or not url.strip():
            raise ValueError("需要 url 字符串。")
        result = await ingest_url_to_sag(moss.sag, url, title=str(body.get("title") or ""), owner_code=owner)
        return json_resp(result, status=200 if result["ok"] else 400)

    @_owner_only
    async def sag_reindex(request, owner):
        body = await read_optional_dict(request)
        return json_resp(await asyncio.to_thread(
            reindex_neural_vectors, moss.sag, owner_code=owner, limit=int(body.get("limit", 500)),
        ))

    @_owner_only
    async def hermes_status(request, owner):
        try:
            status = await asyncio.to_thread(memory_mirror_status, moss.drafts.parent, owner_code=owner)
        except (ValueError, OSError, RuntimeError):
            return err_resp("无法读取 Hermes 镜像。", 500)
        return json_resp(status)

    def sync_hermes(owner):
        data_dir = moss.drafts.parent
        with moss._db_lock:
            bundle = moss.soul.export_markdown_bundle(owner_code=owner)
            skills = moss.jobs.list_skills()
        return {
            "memory": sync_memory_markdown_mirror(data_dir, bundle, owner_code=owner),
            "skills": sync_skills_mirror(data_dir, skills, owner_code=owner),
        }

    @_owner_only
    async def hermes_sync(request, owner):
        try:
            summary = await asyncio.to_thread(sync_hermes, owner)
        except (ValueError, TypeError, OSError, RuntimeError):
            return err_resp("无法同步 Hermes 镜像。", 500)
        return json_resp(summary)

    @_owner_only
    async def bridge_status(request, owner):
        with moss._db_lock:
            config = hermes_bridge.get_config(moss.db, db_lock=moss._db_lock)
            proposals = hermes_bridge.list_skill_proposals(moss.db, owner, db_lock=moss._db_lock, status="pending")
        return json_resp({**hermes_bridge.public_config(config), "pending_proposals": proposals})

    @_owner_only
    async def bridge_config(request, owner):
        body = await read_dict(request)
        return json_resp(await hermes_bridge.save_config(moss.db, body, db_lock=moss._db_lock))

    @_owner_only
    async def bridge_probe(request, owner):
        config = hermes_bridge.get_config(moss.db, db_lock=moss._db_lock)
        return json_resp(await hermes_bridge.probe_hermes_health(config))

    @_owner_only
    async def bridge_delegate(request, owner):
        body = await read_dict(request)
        prompt = body.get("prompt")
        context_summary = body.get("context_summary", "")
        skill_hint = body.get("skill_hint", "")
        ingest_sag = body.get("ingest_sag")
        if not isinstance(prompt, str) or not prompt.strip():
            raise ValueError("需要非空的 prompt 字符串。")
        if not isinstance(context_summary, str) or not isinstance(skill_hint, str):
            raise ValueError("context_summary 和 skill_hint 必须为字符串。")
        if ingest_sag is not None and not isinstance(ingest_sag, bool):
            raise ValueError("ingest_sag 必须为布尔值。")
        return json_resp(await moss.jobs.delegate_hermes(
            prompt, context_summary=context_summary, skill_hint=skill_hint, ingest_sag=ingest_sag,
            owner_code=owner, data_dir=moss.drafts.parent,
        ))

    @_owner_only
    async def bridge_approve(request, owner):
        try:
            result = await asyncio.to_thread(
                hermes_bridge.approve_skill_proposal, moss.db, int(request.match_info["proposal_id"]),
                moss.jobs, moss.drafts.parent, owner, db_lock=moss._db_lock,
            )
        except KeyError:
            return err_resp("未找到技能提案。", 404)
        except (OSError, RuntimeError):
            return err_resp("无法批准技能提案。", 500)
        return json_resp(result)

    @_owner_only
    async def bridge_reject(request, owner):
        try:
            result = hermes_bridge.reject_skill_proposal(
                moss.db, int(request.match_info["proposal_id"]), owner, db_lock=moss._db_lock,
            )
        except KeyError:
            return err_resp("未找到技能提案。", 404)
        return json_resp(result)

    app.add_routes([
        web.get("/api/brain/sag/sources", sag_sources),
        web.post("/api/brain/sag/folders", sag_folder_add),
        web.post(r"/api/brain/sag/folders/{folder_id:[0-9]{1,18}}/sync", sag_folder_sync),
        web.post("/api/brain/sag/folders/sync-all", sag_folders_sync_all),
        web.delete(r"/api/brain/sag/folders/{folder_id:[0-9]{1,18}}", sag_folder_remove),
        web.post("/api/brain/sag/clip-url", sag_clip_url),
        web.post("/api/brain/sag/reindex", sag_reindex),
        web.get("/api/brain/hermes-interop", hermes_status),
        web.post("/api/brain/hermes-interop/sync", hermes_sync),
        web.get("/api/brain/hermes-bridge", bridge_status),
        web.post("/api/brain/hermes-bridge/config", bridge_config),
        web.post("/api/brain/hermes-bridge/probe", bridge_probe),
        web.post("/api/brain/hermes-bridge/delegate", bridge_delegate),
        web.post(r"/api/brain/hermes-bridge/proposals/{proposal_id:[0-9]{1,18}}/approve", bridge_approve),
        web.post(r"/api/brain/hermes-bridge/proposals/{proposal_id:[0-9]{1,18}}/reject", bridge_reject),
    ])
