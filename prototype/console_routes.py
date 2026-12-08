"""Readonly status, device telemetry, weather, OCR, notes, log-stream, and SSE routes."""
import asyncio
import json
import os
from pathlib import Path
from time import perf_counter
from urllib.parse import urlsplit

import aiohttp
from aiohttp import web
from pydantic import ValidationError

from assistant_notes import NoteConflict, NoteUpdate, NoteWrite
from city_catalog import city_catalog, selected_city
from context_tools import MAX_CAPTURE_BYTES, recognize_capture
from request_security import bind_session_check
from tactical_modes import (
    apply_mode as apply_tactical_mode,
    get_mode as get_tactical_mode,
    list_modes as list_tactical_modes,
)
from weather_location import browser_position


def configured_position(identifier):
    """Resolve a catalog city identifier to normalized weather coordinates."""
    entry = selected_city(identifier)
    if not entry:
        raise ValueError("找不到所选城市，请重新选择。")
    return {
        "name": entry["name"],
        "latitude": entry["latitude"],
        "longitude": entry["longitude"],
        "kind": "configured",
        "parent": entry["city"] or entry["province"],
    }


def install_console_routes(
    app,
    moss,
    stopped,
    *,
    local_engine,
    qwen_backend,
    vulkan_device,
    allow_cpu,
    speech_standby_seconds,
    speech_session_warm,
    speech,
    device_status,
    current_weather,
    backend_log,
    runtime,
    runtime_subscribers,
    subscribers_by_owner,
    wake,
    payloads,
    req_owner,
    state_response,
    fui_public,
):
    """Register readonly state/health, device, weather, OCR, notes, draft, log-stream, and SSE routes."""
    last_dev_log = [0.0]

    async def state(request):
        return state_response(owner_code=req_owner(request), headers={"Cache-Control": "no-store"})

    async def health(request):
        return web.json_response({"status": "ok", "ok": True}, headers={"Cache-Control": "no-store"})

    async def health_diagnostics(request):
        if (request.get("moss_identity") or {}).get("role") != "CS":
            raise web.HTTPForbidden()
        return web.json_response({
            "app": "moss-local-chat", "status": "ok", "ok": True, "pid": os.getpid(), "model": moss.model_name, "model_id": moss.model_id,
            "personality_id": moss.personality_id,
            "agent_mode": "holojarvis", "local_engine": local_engine(),
            "qwen_backend": qwen_backend, "vulkan_device": vulkan_device, "allow_cpu": allow_cpu,
            "speech_standby_seconds": speech_standby_seconds,
            "speech_session_warm": speech_session_warm,
            "speech_session_warm_ready": bool(getattr(speech, "session_warm_ready", False)),
            "provider_health": moss.provider_health.snapshot(),
            "memory_backend": "mem0" if moss.index else "sqlite",
            "memory_url": moss.index.url if moss.index else None,
        }, headers={"Cache-Control": "no-store"})

    async def device_readings(request):
        sample = await device_status.read()
        now_t = perf_counter()
        if backend_log.subscribers and now_t - last_dev_log[0] >= 4.5:
            last_dev_log[0] = now_t
            cpu = sample.get("cpu_percent")
            gpu = sample.get("gpu") or {}
            mem = sample.get("memory") or {}
            parts = []
            if cpu is not None:
                parts.append(f"CPU {cpu:.0f}%")
            if gpu.get("percent") is not None:
                gt = f"/{gpu['temperature_c']:.0f}C" if gpu.get("temperature_c") is not None else ""
                parts.append(f"GPU {gpu['percent']:.0f}%{gt}")
            if mem.get("available") is not None and mem.get("total"):
                parts.append(f"RAM {mem['available']/(1024**3):.1f}/{mem['total']/(1024**3):.0f}G")
            if parts:
                backend_log.emit(" · ".join(parts), source="DEV", level="info", write_file=False)
        return web.json_response(sample, headers={"Cache-Control": "no-store"})

    async def cities(request):
        if "id" not in request.query:
            return web.json_response(city_catalog())
        entry = selected_city(request.query["id"])
        if not entry:
            return web.json_response({"error": "找不到所选城市。"}, status=404)
        return web.json_response({"city": entry})

    async def weather_readings(request):
        if request.headers.get("Origin") != f"{request.scheme}://{request.host}":
            raise web.HTTPForbidden()
        headers = {"Cache-Control": "no-store"}
        try:
            body = await request.json()
            city_request = isinstance(body, dict) and body.keys() == {"city_id"}
            location = configured_position(body["city_id"]) if city_request else browser_position(body)
        except ValueError as error:
            return web.json_response({"error": str(error)}, status=400, headers=headers)
        try:
            reading = await current_weather.read(location)
        except (aiohttp.ClientError, TimeoutError, ValueError, OverflowError):
            return web.json_response({"error": "当前位置天气暂时无法读取。"}, status=502, headers=headers)
        if city_request:
            reading = {**reading, "city_id": body["city_id"]}
        return web.json_response(reading, headers=headers)

    async def models(request):
        return web.json_response({"models": moss.model_list(), "selected": moss.model_id})

    async def ocr(request):
        try:
            data = await request.clone(client_max_size=MAX_CAPTURE_BYTES).read()
            return web.json_response({"text": await recognize_capture(data)}, headers={"Cache-Control": "no-store"})
        except ValueError as error:
            return web.json_response({"error": str(error)}, status=400)
        except (OSError, RuntimeError, TimeoutError):
            return web.json_response({"error": "本机没有完成文字识别。"}, status=503)

    async def notes(request):
        try:
            if request.method == "GET":
                archive = request.query.get("archived", "0")
                before = request.query.get("before", "0")
                if archive not in {"0", "1"} or not before.isascii() or not before.isdecimal() or len(before) > 19:
                    raise ValueError("便签列表参数无效。")
                cursor = int(before)
                if cursor >= 2**63:
                    raise ValueError("便签列表参数无效。")
                result = moss.notes.page(request.query.get("q", ""), archived=archive == "1", before=cursor)
                return web.json_response(result, headers={"Cache-Control": "no-store"})
            body = await request.json()
            note_id = request.match_info.get("note_id")
            with moss._db_lock, moss.db:
                if note_id:
                    key = int(note_id)
                    if not 0 < key < 2**63:
                        raise ValueError("找不到这条便签。")
                    item = moss.notes.update(key, NoteUpdate.model_validate(body))
                else:
                    item = moss.notes.add(NoteWrite.model_validate(body).text)
            archived = isinstance(body, dict) and bool(note_id) and body.get("action") == "archive"
            moss.sync_note_sag(item, archived=archived)
            return web.json_response({"item": item}, status=200 if note_id else 201)
        except ValidationError:
            return web.json_response({"error": "请提供有效的便签和操作，正文可填写 1 至 1200 个字符。"}, status=400)
        except NoteConflict as error:
            return web.json_response({"error": str(error)}, status=409)
        except ValueError as error:
            return web.json_response({"error": str(error)}, status=400)

    async def stream_session_current(session_is_current, stream):
        if session_is_current is None or session_is_current():
            return True
        await stream.write(b"event: auth-required\ndata: {}\n\n")
        return False

    async def backend_log_stream(request):
        stream = web.StreamResponse(headers={
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache", "X-Accel-Buffering": "no",
        })
        await stream.prepare(request)
        ident = request.get("moss_identity") or {}
        session_is_current = bind_session_check(request, ident)
        if ident.get("role") and ident.get("role") != "CS":
            # Prevent leaking host logs/paths/SAG/RSI/HA telemetry to C-operators while keeping 3D canvas EventSource healthy.
            anon_frame = json.dumps({
                "time": int(perf_counter() * 1000),
                "source": "CORE",
                "text": "LINK · RESTRICTED C-MODE",
                "level": "info",
            }, ensure_ascii=False)
            try:
                await stream.write(f"data: {anon_frame}\n\n".encode("utf-8"))
                while not stopped.is_set() and await stream_session_current(session_is_current, stream):
                    try:
                        await asyncio.wait_for(stopped.wait(), 15)
                    except TimeoutError:
                        await stream.write(b": keep-alive\n\n")
            except (ConnectionError, aiohttp.ClientConnectionError):
                pass
            return stream
        signal = asyncio.Event()
        backend_log.bind_loop()
        backend_log.subscribe(signal)
        cursor = backend_log.attach(request.headers.get("Last-Event-ID", ""))
        try:
            while not stopped.is_set() and await stream_session_current(session_is_current, stream):
                signal.clear()
                for cursor, frame in backend_log.pending(cursor):
                    if not await stream_session_current(session_is_current, stream):
                        return stream
                    await stream.write(frame)
                try:
                    await asyncio.wait_for(signal.wait(), 15)
                except TimeoutError:
                    await stream.write(b": keep-alive\n\n")
        except (ConnectionError, aiohttp.ClientConnectionError):
            pass
        finally:
            backend_log.unsubscribe(signal)
        return stream

    async def runtime_log_source(request):
        return web.json_response(backend_log.source_info(), headers={"Cache-Control": "no-store"})

    async def runtime_stream(request):
        referer_path = urlsplit(request.headers.get("Referer", "")).path
        if request.query.get("mode") == "tail" or (fui_public is not None and referer_path == "/"):
            return await backend_log_stream(request)
        ident = request.get("moss_identity") or {}
        if ident.get("role") and ident.get("role") != "CS":
            return web.json_response(
                {"error": "当前为 C 级普通权限，Runtime 日志流仅 CS 管理员可访问。",
                 "required_role": "CS", "role": ident.get("role", "C")},
                status=403, headers={"Cache-Control": "no-store"},
            )
        stream = web.StreamResponse(headers={
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache", "X-Accel-Buffering": "no",
        })
        await stream.prepare(request)
        session_is_current = bind_session_check(request, ident)
        signal = asyncio.Event()
        cursor = runtime.attach(request.headers.get("Last-Event-ID", ""))
        runtime_subscribers.add(signal)
        try:
            while not stopped.is_set() and await stream_session_current(session_is_current, stream):
                signal.clear()
                for cursor, frame in runtime.pending(cursor):
                    if not await stream_session_current(session_is_current, stream):
                        return stream
                    await stream.write(frame)
                try:
                    await asyncio.wait_for(signal.wait(), 15)
                except TimeoutError:
                    await stream.write(b": keep-alive\n\n")
        except (ConnectionError, aiohttp.ClientConnectionError):
            pass
        finally:
            runtime.detach()
            runtime_subscribers.discard(signal)
        return stream

    async def event_stream(request):
        stream_owner = req_owner(request)
        stream = web.StreamResponse(headers={
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache", "X-Accel-Buffering": "no",
        })
        await stream.prepare(request)
        signal = asyncio.Event()
        owner_subs = subscribers_by_owner.setdefault(stream_owner, set())
        owner_subs.add(signal)
        is_host = stream_owner == moss.DEFAULT_OWNER
        moss.pulse.subscribers.add(signal)
        sent_alert_ids: set[int] = set()
        wake_notifications = (
            request.path == "/api/events"
            and request.query.get("wake") == "1"
            and is_host
        )
        if wake_notifications:
            wake.pages[signal] = request.transport
        previous_wake = None
        last_sent_rev = None
        last_sent_payload = None
        session_is_current = bind_session_check(request, request.get("moss_identity") or {})
        try:
            while not stopped.is_set() and await stream_session_current(session_is_current, stream):
                signal.clear()
                offer = wake.offer if wake_notifications else None
                if offer and not offer.shown.is_set() and offer.ticket != previous_wake:
                    await stream.write(f"event: wake-offer\ndata: {offer.ticket}\n\n".encode("ascii"))
                    previous_wake = offer.ticket
                pending_alerts = moss.pulse.alerts_for(owner_code=stream_owner, active_only=True, limit=5)
                if not pending_alerts:
                    pending_alerts = [
                        al for al in list(moss.pulse.alerts)
                        if not al.get("dismissed") and al.get("owner_code", moss.DEFAULT_OWNER) == stream_owner
                    ][-5:]
                for al in pending_alerts:
                    aid = int(al.get("id") or 0)
                    if aid and aid not in sent_alert_ids:
                        sent_alert_ids.add(aid)
                        al_json = json.dumps(al, ensure_ascii=False)
                        await stream.write(f"event: brain-alert\ndata: {al_json}\n\n".encode("utf-8"))
                active_ids = {int(al.get("id") or 0) for al in pending_alerts if al.get("id")}
                cleared_ids = sorted(sent_alert_ids - active_ids)
                if cleared_ids:
                    for cid in cleared_ids:
                        sent_alert_ids.discard(cid)
                    sync_json = json.dumps({"dismissed_ids": cleared_ids}, ensure_ascii=False)
                    await stream.write(f"event: brain-alert-sync\ndata: {sync_json}\n\n".encode("utf-8"))
                revision, payload = payloads.read(owner_code=stream_owner)
                if revision != last_sent_rev or payload != last_sent_payload:
                    last_sent_rev = revision
                    last_sent_payload = payload
                    await stream.write(f"id: {revision}\nevent: state\ndata: ".encode("ascii") + payload + b"\n\n")
                try:
                    await asyncio.wait_for(signal.wait(), 15)
                except TimeoutError:
                    await stream.write(b": keep-alive\n\n")
        except (ConnectionError, aiohttp.ClientConnectionError):
            pass
        finally:
            owner_subs.discard(signal)
            if not owner_subs:
                subscribers_by_owner.pop(stream_owner, None)
            moss.pulse.subscribers.discard(signal)
            wake.pages.pop(signal, None)
        return stream

    async def file(request):
        owner = req_owner(request)
        name = request.match_info["name"]
        if Path(name).name != name:
            raise web.HTTPNotFound()
        turn_id = Path(name).stem
        owner_row = moss.db.execute(
            "SELECT c.owner_code FROM turns t JOIN chats c ON c.id = t.chat_id WHERE t.id=?",
            (turn_id,),
        ).fetchone()
        if owner_row and moss.normalize_owner(owner_row[0]) != owner:
            raise web.HTTPForbidden()
        try:
            content = moss.read_draft(name)
        except (KeyError, ValueError, FileNotFoundError):
            raise web.HTTPNotFound()
        return web.Response(
            body=content, content_type="text/plain",
            charset="utf-8", headers={"X-Content-Type-Options": "nosniff"},
        )

    def _req_is_admin(request) -> bool:
        ident = request.get("moss_identity")
        if isinstance(ident, dict):
            return ident.get("role") == "CS"
        auth_check = request.app.get("moss_auth_check")
        if auth_check:
            ok, resolved = auth_check(request)
            return bool(ok and isinstance(resolved, dict) and resolved.get("role") == "CS")
        return False

    async def tactical_mode_get(request):
        owner = req_owner(request)
        is_admin = _req_is_admin(request)
        mode = get_tactical_mode(moss.db, owner, db_lock=getattr(moss, "_db_lock", None))
        return web.json_response(
            {"mode": mode, "modes": list_tactical_modes(), "is_admin": is_admin},
            headers={"Cache-Control": "no-store"},
        )

    async def tactical_mode_post(request):
        owner = req_owner(request)
        is_admin = _req_is_admin(request)
        headers = {"Cache-Control": "no-store"}
        try:
            body = await request.json()
        except (ValueError, UnicodeDecodeError):
            return web.json_response({"error": "请求体必须是合法 JSON。"}, status=400, headers=headers)
        if not isinstance(body, dict):
            return web.json_response({"error": "请求体必须是 JSON 对象。"}, status=400, headers=headers)
        try:
            result = await apply_tactical_mode(moss, body.get("mode"), owner_code=owner, is_admin=is_admin)
        except ValueError as error:
            return web.json_response({"error": str(error)}, status=400, headers=headers)
        return web.json_response(result, headers=headers)

    app.add_routes([
        web.get("/api/health", health),
        web.get("/api/health/diagnostics", health_diagnostics),
        web.get("/api/state", state),
        web.get("/api/tactical-mode", tactical_mode_get),
        web.post("/api/tactical-mode", tactical_mode_post),
        web.get("/api/device-status", device_readings),
        web.get("/api/runtime-log/stream", backend_log_stream),
        web.get("/api/runtime-log/source", runtime_log_source),
        web.get("/api/cities", cities),
        web.post("/api/weather/current", weather_readings),
        web.post("/api/context/ocr", ocr),
        web.get("/api/notes", notes),
        web.post("/api/notes", notes),
        web.post(r"/api/notes/{note_id:[0-9]{1,19}}", notes),
        web.get("/api/events", event_stream),
        web.get("/api/models", models),
        web.get("/drafts/{name}", file),
        web.get("/conversation/runtime-log", runtime_stream),
    ])
