"""Chat action, personality, image-question, draft handoff, and timer HTTP routes."""
from __future__ import annotations

import asyncio
import hmac
import re

from aiohttp import web

from request_security import is_trusted_loopback

from console_routes import configured_position
from delegated_turn_jobs import DelegatedJobLimit
from jev_handoff import DRAFT_HANDOFF_ENABLED
from weather_location import browser_position


_HEX32_RE = re.compile(r"[0-9a-f]{32}")


def install_chat_action_routes(
    app,
    moss,
    *,
    handoffs,
    speech,
    token: str,
    req_owner,
    state_response,
    read_json_dict,
    prepare_window_image,
    image_max_json: int,
    window_image_provider: str,
):
    """Register core chat action, personality, timer, image-question, and handoff endpoints."""

    async def jev_handoff(request):
        if request.headers.get("Origin") != f"{request.scheme}://{request.host}":
            raise web.HTTPForbidden()
        if not DRAFT_HANDOFF_ENABLED:
            return web.json_response({"status": "refused", "error": "本机草稿窗不可用。"}, status=503)
        try:
            result = await handoffs.submit(await request.json())
        except ValueError as error:
            return web.json_response({"status": "refused", "error": str(error)}, status=400)
        code = {"filled": 200, "refused": 409, "uncertain": 503}[result["status"]]
        return web.json_response(result, status=code, headers={"Cache-Control": "no-store"})

    async def close_handoffs(_app):
        await handoffs.close()

    async def personality_endpoint(request):
        from personality import personality_list
        owner = req_owner(request)
        if request.method == "GET":
            return web.json_response(
                {"selected": moss.owner_personality(owner), "personalities": personality_list()},
                headers={"Cache-Control": "no-store"},
            )
        try:
            body = await request.json()
            preset_id = body.get("id") if isinstance(body, dict) else None
            await moss.select_personality(preset_id, owner_code=owner)
        except (ValueError, KeyError) as exc:
            return web.json_response({"error": str(exc)}, status=400)
        return state_response(owner_code=owner)

    async def image_question(request):
        owner = req_owner(request)
        try:
            body = await request.clone(client_max_size=image_max_json).json()
            if not isinstance(body, dict) or body.get("model_id") != window_image_provider:
                raise ValueError("请核对窗口画面的百炼提交目标。")
            chat_id, source_id, text = (body.get(key) for key in ("chat_id", "turn_id", "text"))
            if not all(isinstance(value, str) and value.strip() for value in (chat_id, source_id, text)):
                raise ValueError("请提供窗口画面来源和问题。")
            if len(text) > 1200 or len(text.encode("utf-8")) > 2700:
                raise ValueError("请输入一条不超过 1200 个字符、2700 字节的问题。")
            moss.require_chat_owner(chat_id, owner)
            if chat_id != moss.active_chat_for(owner) or not moss.model_available(window_image_provider):
                raise ValueError("请打开当前对话并核对百炼模型是否可用。")
            image, size = await asyncio.to_thread(prepare_window_image, body.get("image"))
            if not await moss.message(text, chat_id, image_context=(source_id, image, size), owner_code=owner,
                                      trusted_loopback=is_trusted_loopback(request)):
                raise ValueError("请输入针对画面的问题。")
            return state_response(owner_code=owner, headers={"Cache-Control": "no-store"})
        except web.HTTPRequestEntityTooLarge:
            return web.json_response({"error": "截图超出 8 MiB，请选择较小的窗口。"}, status=413)
        except PermissionError as error:
            return web.json_response({"error": str(error)}, status=403)
        except (ValueError, KeyError) as error:
            return web.json_response({"error": str(error)}, status=409)

    async def timer_dismiss(request):
        try:
            body = await request.json()
            with moss._db_lock, moss.db:
                moss.timers.dismiss(body.get("id") if isinstance(body, dict) else None)
                moss.db.execute("UPDATE state SET revision=revision+1 WHERE id=1")
            moss._notify()
            await moss.sync_reminders()
            return web.json_response({"ok": True})
        except ValueError as error:
            return web.json_response({"error": str(error)}, status=400)

    async def timer_notification(request):
        try:
            body = await read_json_dict(request)
        except ValueError:
            raise web.HTTPBadRequest()
        supplied = body.get("token")
        if not isinstance(supplied, str) or not supplied.isascii() or not hmac.compare_digest(supplied, token):
            raise web.HTTPForbidden()
        key, delivered = body.get("id"), body.get("delivered", False)
        generation = body.get("generation", 0)
        if (type(key) is not int or not 0 < key < 2**63 or type(delivered) is not bool
                or type(generation) is not int or not 0 <= generation < 2**63):
            raise web.HTTPBadRequest()
        with moss._db_lock, moss.db:
            item = moss.timers.notification(key, delivered=delivered, generation=generation)
        return web.json_response({"timer": item})

    def _parse_delegation_args(body: dict):
        has_weather = "background_weather" in body or "weather_request_id" in body
        has_delegate = "background_delegate" in body or "delegate_request_id" in body
        if not (has_weather or has_delegate):
            return {}, None
        w_enabled = body.get("background_weather", False)
        d_enabled = body.get("background_delegate", False)
        if has_weather and (type(w_enabled) is not bool or ("weather_request_id" in body and not w_enabled)):
            return None, web.json_response({"error": "天气委派选项无效。"}, status=400)
        if has_delegate and (type(d_enabled) is not bool or ("delegate_request_id" in body and not d_enabled)):
            return None, web.json_response({"error": "后台委派选项无效。"}, status=400)
        chat_id = body.get("chat_id")
        out = {}
        if w_enabled:
            w_req_id = body.get("weather_request_id")
            if not isinstance(chat_id, str) or not chat_id or not isinstance(w_req_id, str) or not _HEX32_RE.fullmatch(w_req_id):
                return None, web.json_response({"error": "后台天气查询需要对话和有效的请求编号。"}, status=400)
            out["background_weather"] = True
            out["weather_request_id"] = w_req_id
        if d_enabled:
            d_req_id = body.get("delegate_request_id")
            if not isinstance(chat_id, str) or not chat_id or not isinstance(d_req_id, str) or not _HEX32_RE.fullmatch(d_req_id):
                return None, web.json_response({"error": "后台委派查询需要对话和有效的请求编号。"}, status=400)
            if w_enabled and out["weather_request_id"] != d_req_id:
                return None, web.json_response({"error": "委派请求编号不一致。"}, status=400)
            out["background_delegate"] = True
            out["delegate_request_id"] = d_req_id
        return out, None

    async def action(request):
        transport_owner = None
        owner = req_owner(request)
        try:
            body = await request.json()
            verb = request.match_info["verb"]
            if not isinstance(body, dict):
                raise ValueError("需要 JSON 对象")
            if verb == "new-chat":
                await moss.new_chat(owner_code=owner)
            elif verb in {"cancel-weather", "cancel-delegated"}:
                chat_id, turn_id = body.get("chat_id"), body.get("turn_id")
                if not isinstance(chat_id, str) or not chat_id or not isinstance(turn_id, str) or not _HEX32_RE.fullmatch(turn_id):
                    err = "请指定天气查询所属的对话和轮次。" if verb == "cancel-weather" else "请指定后台任务所属的对话和轮次。"
                    return web.json_response({"error": err}, status=400)
                try:
                    if verb == "cancel-weather":
                        await moss.cancel_weather(turn_id, chat_id=chat_id, owner_code=owner)
                    else:
                        await moss.cancel_delegated(turn_id, chat_id=chat_id, owner_code=owner)
                except KeyError:
                    err = "这段对话中找不到该天气查询。" if verb == "cancel-weather" else "这段对话中找不到该后台查询。"
                    return web.json_response({"error": err}, status=404)
            elif verb == "transport-result":
                moss.finish_transport(body, owner_code=owner)
            elif verb in {"media-select", "media-event"}:
                chat, turn, media = (body.get(k) for k in ("chat_id", "turn_id", "media_id"))
                if not all(isinstance(k, str) and k for k in (chat, turn, media)):
                    raise ValueError("缺少对话、轮次或媒体标识")
                moss.require_chat_owner(chat, owner)
                if verb == "media-select":
                    selected = await moss.select_media(chat, turn, media, body.get("index"), owner_code=owner)
                    return state_response(owner_code=owner, headers={"X-Moss-Media-Turn": selected})
                else:
                    event, play_id = body.get("event"), body.get("play_id")
                    recover = body.get("recover") is True and event == "failed"
                    if recover and "position_s" in body:
                        def connected():
                            transport = request.transport
                            return transport is not None and not transport.is_closing()
                        if chat == moss.active_chat_for(owner) and await moss.resume_failed_track(chat, turn, media, play_id, body["position_s"], connected):
                            return state_response(owner_code=owner)
                        return web.json_response({"ok": True})
                    moss.record_playback(chat, turn, media, event, play_id, body.get("started_at_us"), owner_code=owner)
                    if recover:
                        if await moss.recover_failed_track(chat, turn, media):
                            return state_response(owner_code=owner)
                    return web.json_response({"ok": True})
            else:
                fields = {
                    "message": "text", "approve": "turn_id", "cancel": "turn_id", "select-model": "id",
                    "remember": "text", "forget": "id", "switch-chat": "id", "select-personality": "id",
                }
                arg = body.get(fields[verb])
                if not isinstance(arg, str) or not arg.strip():
                    raise ValueError("缺少文字或操作标识")
                delegate_args = {}
                if verb == "message":
                    delegate_args, err_resp = _parse_delegation_args(body)
                    if err_resp is not None:
                        return err_resp
                    if not body.get("chat_id"):
                        if any(field in body for field in ("reply_context_turn", "reply_context_goal", "reply_context_request_id")):
                            raise ValueError("请指定拟回复所属的对话。")
                        if "window_context" in body:
                            raise ValueError("请指定窗口文字所属的对话。")
                    if "window_context" in body and not isinstance(body["window_context"], dict):
                        raise ValueError("请提供有效的窗口文字来源。")
                position = (browser_position(body["browser_location"])
                            if verb == "message" and "browser_location" in body else None)
                configured = (configured_position(body["preferred_city_id"])
                              if verb == "message" and "preferred_city_id" in body else None)
                if verb == "message" and body.get("chat_id"):
                    transport_owner = await moss.message(
                        arg,
                        chat_id=body["chat_id"],
                        player=body.get("player"),
                        transport_request_id=body.get("transport_request_id"),
                        queued_player=body.get("queued_player"),
                        reply_context_turn=body.get("reply_context_turn"),
                        reply_context_goal=body.get("reply_context_goal"),
                        reply_context_request_id=body.get("reply_context_request_id"),
                        window_context=body.get("window_context"),
                        voice_acoustics=body.get("voice_acoustics"),
                        browser_location=position,
                        configured_location=configured,
                        owner_code=owner,
                        trusted_loopback=is_trusted_loopback(request),
                        **delegate_args,
                    )
                elif verb == "message":
                    await moss.message(
                        arg, voice_acoustics=body.get("voice_acoustics"),
                        browser_location=position, configured_location=configured, owner_code=owner,
                        trusted_loopback=is_trusted_loopback(request),
                    )
                elif verb in {"approve", "cancel"}:
                    draft_only = body.get("pending_draft_only") is True
                    calendar_only = body.get("pending_calendar_only") is True
                    if draft_only and calendar_only:
                        raise ValueError("语音决定只能对应一项待确认操作。")
                    if "conversation_only" in body:
                        chat_id = body.get("chat_id")
                        if (verb != "cancel" or set(body) != {"turn_id", "chat_id", "conversation_only"}
                                or body["conversation_only"] is not True or not isinstance(chat_id, str) or not chat_id):
                            raise ValueError("请指定当前对话及要结束的回复轮次。")
                        await moss.cancel(arg, conversation_only=True, chat_id=chat_id, owner_code=owner)
                    else:
                        await getattr(moss, verb)(arg, pending_draft_only=draft_only, pending_calendar_only=calendar_only, owner_code=owner)
                elif verb in {"remember", "forget", "switch-chat", "select-personality"}:
                    await getattr(moss, verb.replace("-", "_"))(arg, owner_code=owner)
                else:
                    if verb == "select-model" and arg == "local":
                        await speech.release_microphone()
                        if hasattr(speech, "release_session"):
                            await speech.release_session(force_stop=True)
                        if hasattr(speech, "idle"):
                            await speech.idle()
                    await getattr(moss, verb.replace("-", "_"))(arg)
        except PermissionError as exc:
            return web.json_response({"error": str(exc)}, status=403)
        except DelegatedJobLimit as exc:
            return web.json_response({"error": str(exc)}, status=429)
        except (ValueError, KeyError) as exc:
            return web.json_response({"error": str(exc)}, status=409)
        return state_response(transport_owner=transport_owner, owner_code=owner)

    app.on_shutdown.append(close_handoffs)
    app.add_routes([
        web.post("/api/context/image-question", image_question),
        web.post("/api/context/jev-handoff", jev_handoff),
        web.post("/api/timer-dismiss", timer_dismiss),
        web.post("/api/timer-notification", timer_notification),
        web.get("/api/personality", personality_endpoint),
        web.post("/api/personality", personality_endpoint),
        web.post(
            "/api/{verb:message|approve|cancel|cancel-weather|cancel-delegated|remember|forget|new-chat|switch-chat|select-model|select-personality|media-select|media-event|transport-result}",
            action,
        ),
    ])
