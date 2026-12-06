"""IoT, Home Assistant, Hardware-MOSS, Jobs, Watchers, Skills, Routines, MCP, and Desktop-UIA routes.

Delegates Cognition / Memory / Soul / RSI / SAG / Proactive / Push / Vision-to-SAG registration to
``brain_cognition_routes.install_brain_cognition_routes`` for 100% backward compatibility.
"""

from __future__ import annotations

import asyncio
import json

import aiohttp
from aiohttp import web

from brain_cognition_routes import install_brain_cognition_routes
from request_security import is_trusted_loopback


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
    """Register IoT/Hardware/Jobs/Skills/Routines/MCP/Desktop-UIA routes and Cognition routes."""
    install_brain_cognition_routes(
        app,
        moss,
        device_status=device_status,
        prepare_window_image=prepare_window_image,
        recognize_capture=recognize_capture,
        image_max_json=image_max_json,
        window_image_provider=window_image_provider,
        read_json_dict=read_json_dict,
        lan_host_list=lan_host_list,
        port=port,
        tls_port=tls_port,
    )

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
            authenticated = request.get("moss_identity", {}).get("device") is True
            sensors = moss.iot.ingest_hardware_telemetry(body, authenticated=authenticated)
            return web.json_response({"sensors": sensors}, headers={"Cache-Control": "no-store"})
        except (ValueError, TypeError) as exc:
            return web.json_response({"error": str(exc)}, status=400)

    async def hardware_moss_token(request):
        res = moss.iot.rotate_hw_token()
        return web.json_response(res, headers={"Cache-Control": "no-store"})

    async def hardware_moss_stream(request):
        authenticated = request.get("moss_identity", {}).get("device") is True
        role = request.query.get("role", "device" if authenticated else "monitor")
        if role == "device" and not authenticated:
            raise web.HTTPForbidden()
        stream = web.StreamResponse(headers={
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache", "X-Accel-Buffering": "no",
        })
        await stream.prepare(request)
        sig = asyncio.Event()
        moss.iot.subscribe_hardware(sig, role=role)
        sent_seq = -1
        try:
            while not stopped.is_set():
                sig.clear()
                if moss.iot.hw_seq != sent_seq:
                    sent_seq = moss.iot.hw_seq
                    payload = json.dumps(moss.iot.hardware_frame_snapshot(), ensure_ascii=False)
                    await stream.write(f"id: {sent_seq}\nevent: hw-frame\ndata: {payload}\n\n".encode("utf-8"))
                try:
                    await asyncio.wait_for(sig.wait(), 15)
                except TimeoutError:
                    await stream.write(b": keep-alive\n\n")
        except (ConnectionError, aiohttp.ClientConnectionError):
            pass
        finally:
            moss.iot.unsubscribe_hardware(sig)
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

    async def desktop_window_read_handler(request):
        headers = {"Cache-Control": "no-store"}
        ident = request.get("moss_identity")
        if (not is_trusted_loopback(request) or not isinstance(ident, dict) or ident.get("authorized") is not True
                or ident.get("role") != "CS" or ident.get("code") != moss.DEFAULT_OWNER):
            return web.json_response({"error": "只能在本机管理员对话中查看窗口正文。"}, status=403, headers=headers)
        text = moss.window_read_text_for(ident["code"], request.match_info["turn_id"])
        if text is None:
            return web.json_response({"error": "这段窗口正文已不可用。"}, status=404, headers=headers)
        return web.json_response({"text": text}, headers=headers)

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

    async def desktop_uia_confirm_handler(request):
        from desktop_uia import issue_ui_confirm_token

        if (request.get("moss_identity") or {}).get("role") != "CS":
            raise web.HTTPForbidden()
        try:
            body = await read_json_dict(request)
            token = issue_ui_confirm_token(
                str(body.get("action") or ""),
                str(body.get("target_name") or ""),
                str(body.get("window_title") or ""),
            )
        except (ValueError, TypeError) as exc:
            return web.json_response({"ok": False, "error": str(exc)}, status=400, headers={"Cache-Control": "no-store"})
        return web.json_response({"ok": True, "confirm_token": token}, headers={"Cache-Control": "no-store"})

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
                confirm_token=str(body.get("confirm_token") or ""),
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
        pcm = pcm[-960_000:]
        voiceprint = getattr(moss, "voiceprint", None)
        if voiceprint is not None:
            def allowed_audio():
                return not voiceprint.is_active() or voiceprint.verify_audio(pcm, is_pcm16=True)["allowed"]

            if not await asyncio.to_thread(allowed_audio):
                return web.json_response(
                    {"ok": False, "voiceprint_rejected": True, "text": ""}, headers={"Cache-Control": "no-store"},
                )
        turn_res = await asyncio.to_thread(predict_turn_completion, pcm[-256_000:])
        transcript = ""
        voice_svc = request.app.get("moss_voice_service")
        if voice_svc is not None and turn_res.get("complete") and len(pcm) >= 4000:
            try:
                import io as _io, wave as _wave
                buf = _io.BytesIO()
                with _wave.open(buf, "wb") as w:
                    w.setnchannels(1); w.setsampwidth(2); w.setframerate(16000)
                    w.writeframes(pcm)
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
        web.get(r"/api/desktop/window-read/{turn_id:[0-9a-f]{32}}", desktop_window_read_handler, allow_head=False),
        web.get("/api/desktop/uia", desktop_uia_handler),
        web.get("/api/desktop/som", desktop_som_handler),
        web.post("/api/desktop/ui/confirm", desktop_uia_confirm_handler),
        web.post("/api/desktop/uia/action", desktop_uia_action_handler),
    ])
