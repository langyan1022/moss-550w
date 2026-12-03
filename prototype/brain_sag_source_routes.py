"""CS-owner HTTP routes for SAG knowledge folders, URL clipping, and BGE 512d vector reindexing."""

from __future__ import annotations

import asyncio
from functools import wraps

from aiohttp import web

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
    """Register the seven CS-owner-only /api/brain/sag/* endpoints."""

    def _sag_owner_only(handler):
        @wraps(handler)
        async def authorized(request):
            ident = request.get("moss_identity")
            auth_check = request.app.get("moss_auth_check")
            if ident is None and auth_check:
                ok, resolved = auth_check(request)
                ident = resolved if ok else None
            if not isinstance(ident, dict) or ident.get("role") != "CS" or ident.get("code") != moss.DEFAULT_OWNER:
                return err_resp("SAG 知识源管理需要 CS 管理员授权。", 403, required_role="CS")
            try:
                return await handler(request, moss.normalize_owner(ident["code"]))
            except (ValueError, TypeError, OSError) as exc:
                return err_resp(str(exc), 400)
        return authorized

    @_sag_owner_only
    async def sag_sources(request, owner):
        return json_resp(await asyncio.to_thread(get_sag_sources_overview, moss.sag, owner_code=owner))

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
        return json_resp(await asyncio.to_thread(sync_knowledge_folder, sag, folder["id"], owner_code=owner))

    @_sag_owner_only
    async def sag_folder_sync(request, owner):
        folder_id = int(request.match_info["folder_id"])
        try:
            return json_resp(await asyncio.to_thread(sync_knowledge_folder, moss.sag, folder_id, owner_code=owner))
        except KeyError:
            return err_resp("未找到知识文件夹。", 404)

    @_sag_owner_only
    async def sag_folders_sync_all(request, owner):
        return json_resp(await asyncio.to_thread(sync_all_knowledge_folders, moss.sag, owner_code=owner))

    @_sag_owner_only
    async def sag_folder_remove(request, owner):
        folder_id = int(request.match_info["folder_id"])
        try:
            return json_resp(await asyncio.to_thread(remove_knowledge_folder, moss.sag, folder_id, owner_code=owner))
        except KeyError:
            return err_resp("未找到知识文件夹。", 404)

    @_sag_owner_only
    async def sag_clip_url(request, owner):
        body = await read_dict(request)
        url = body.get("url")
        if not isinstance(url, str) or not url.strip():
            raise ValueError("需要 url 字符串。")
        result = await ingest_url_to_sag(moss.sag, url, title=str(body.get("title") or ""), owner_code=owner)
        return json_resp(result, status=200 if result["ok"] else 400)

    @_sag_owner_only
    async def sag_reindex(request, owner):
        body = await read_optional_dict(request)
        return json_resp(await asyncio.to_thread(
            reindex_neural_vectors, moss.sag, owner_code=owner, limit=int(body.get("limit", 500)),
        ))

    app.add_routes([
        web.get("/api/brain/sag/sources", sag_sources),
        web.post("/api/brain/sag/folders", sag_folder_add),
        web.post(r"/api/brain/sag/folders/{folder_id:[0-9]{1,18}}/sync", sag_folder_sync),
        web.post("/api/brain/sag/folders/sync-all", sag_folders_sync_all),
        web.delete(r"/api/brain/sag/folders/{folder_id:[0-9]{1,18}}", sag_folder_remove),
        web.post("/api/brain/sag/clip-url", sag_clip_url),
        web.post("/api/brain/sag/reindex", sag_reindex),
    ])
