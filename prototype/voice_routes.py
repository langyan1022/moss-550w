"""Voice WebSocket, ASR streaming, turn-check, and OmniVoice TTS HTTP routes."""
import asyncio
from dataclasses import dataclass, field
import json
from pathlib import Path
import re
from time import monotonic
from uuid import uuid4

import aiohttp
from aiohttp import web

from cognitive_utils import redact_secrets
from cpu_onnx_tts_engine import CpuOnnxTtsError
from emotion_tags import list_emotion_catalog, normalize_emotion_id
from m5_prosody_dsp import clamp_speech_speed, resolve_m5_speed
from realtime_duplex_bridge import RealtimeDuplexBridge, public_realtime_status
from request_security import bind_session_check, is_trusted_loopback
from voice.pronunciation import entry_key, lexicon_stats, load_entries, save_entries
from voice_input import LocalVoice, MAX_STREAM_CHUNK_BYTES
from voice_output import SPEECH_RATES, SpeechInputError


_STREAM_PCM_LIMIT = 960_000
_STREAM_SESSION_LIMIT = 16
_STREAM_SESSION_IDLE_SECONDS = 300.0
_VOICE_HEADER = {"streaming_local": "StreamingLocal", "cloud_tts": "CloudTTS", "cpu_onnx": "CPU-ONNX"}
_ORIG_LOCAL_TRANSCRIBE = LocalVoice.transcribe
_ORIG_LOCAL_STREAM_COMMIT = LocalVoice.stream_commit


@dataclass
class _StreamSession:
    owner_code: str
    expires_at: float
    pcm: bytearray = field(default_factory=bytearray)


def _append_stream_pcm(buffer: bytearray, pcm: bytes) -> None:
    excess = len(buffer) + len(pcm) - _STREAM_PCM_LIMIT
    if excess > 0:
        del buffer[:excess]
    buffer.extend(pcm[-_STREAM_PCM_LIMIT:])


def _voiceprint_rejection(check: dict, *, include_scores: bool) -> dict:
    result = {
        "text": "",
        "voiceprint_rejected": True,
        "voiceprint_reason": check["reason"],
    }
    if include_scores:
        result.update(voiceprint_score=check["score"], voiceprint_threshold=check["threshold"])
    return result


def install_voice_routes(
    app,
    *,
    voice,
    speech,
    read_json_dict,
    speech_prepare: bool,
    speech_mic_warm: bool,
    speech_mic_warm_on_activity: bool,
    speech_session_warm: bool,
    can_warm_microphone,
    root_dir: Path,
    moss=None,
    realtime_ws_factory=None,
):
    """Register voice WebSocket, streaming ASR, turn detection, and TTS routes plus shutdown hooks."""
    stream_sessions: dict[str, _StreamSession] = {}
    stream_locks = tuple(asyncio.Lock() for _ in range(_STREAM_SESSION_LIMIT))

    def stream_lock(sid):
        return stream_locks[hash(sid) % len(stream_locks)]

    def stream_owner(request):
        code = str(_resolve_identity(request).get("code") or "")
        if not code or code == "GUEST":
            raise web.HTTPForbidden()
        return code

    def require_stream_session(request, sid):
        now = monotonic()
        session = stream_sessions.get(sid)
        if session is None or session.expires_at <= now:
            stream_sessions.pop(sid, None)
            raise web.HTTPNotFound()
        if session.owner_code != stream_owner(request):
            raise web.HTTPForbidden()
        session.expires_at = now + _STREAM_SESSION_IDLE_SECONDS
        return session

    async def check_voiceprint(audio, *, is_pcm16, preview):
        vp = getattr(moss, "voiceprint", None)
        if vp is None:
            return None

        def verify_if_active():
            if vp.is_active():
                return vp.verify_audio(bytes(audio), is_pcm16=is_pcm16, record_event=not preview)
            return None

        return await asyncio.to_thread(verify_if_active)

    async def commit_stream(sid, pcm, *, preview, include_scores):
        check = await check_voiceprint(pcm, is_pcm16=True, preview=preview)
        if check is not None and not check["allowed"]:
            if not preview:
                try:
                    await voice.stream_reset(sid)
                except (ValueError, TimeoutError, OSError):
                    pass
            return _voiceprint_rejection(check, include_scores=include_scores)
        if check is not None and check["gated"]:
            # The recognizer has its own session limit. Replay the approved ring in supported chunks.
            await voice.stream_reset(sid)
            for start in range(0, len(pcm), MAX_STREAM_CHUNK_BYTES):
                await voice.stream_chunk(sid, bytes(pcm[start:start + MAX_STREAM_CHUNK_BYTES]))
        use_atomic = (
            isinstance(voice, LocalVoice)
            and type(voice).stream_commit is _ORIG_LOCAL_STREAM_COMMIT
            and "stream_commit" not in getattr(voice, "__dict__", {})
        )
        if use_atomic:
            text, acoustics = await voice.stream_commit_with_meta(sid, preview=preview)
        else:
            text = await voice.stream_commit(sid, preview=preview)
            pop_fn = getattr(voice, "pop_last_acoustics", None)
            acoustics = pop_fn() if (not preview and text and callable(pop_fn)) else None
        res = {"text": text}
        if not preview and text and isinstance(acoustics, dict):
            res["acoustics"] = acoustics
        return res

    async def voice_ws(request):
        """Full-duplex binary PCM16 voice WebSocket (/ws/voice): single upload drives VAD, Smart-Turn, and ASR."""
        from voice.smart_turn import predict_turn_completion

        ws = web.WebSocketResponse(max_msg_size=1_048_576, heartbeat=25.0)
        await ws.prepare(request)
        session_is_current = bind_session_check(request, _resolve_identity(request))
        sid = f"ws:{uuid4().hex}"
        ring_pcm = bytearray()
        last_chunk_at = 0.0

        async def _ws_send(payload: dict) -> None:
            if ws.closed:
                raise ConnectionResetError("ws closed")
            if session_is_current is not None and not session_is_current():
                await ws.close(code=1008, message=b"session_revoked")
                raise ConnectionResetError("ws session revoked")
            await ws.send_json(payload)

        try:
            async for msg in ws:
                if session_is_current is not None and not session_is_current():
                    await ws.close(code=1008, message=b"session_revoked")
                    break
                if msg.type == web.WSMsgType.BINARY:
                    chunk = bytes(msg.data)
                    if not chunk:
                        continue
                    if len(chunk) > MAX_STREAM_CHUNK_BYTES:
                        await _ws_send({"type": "error", "error": "音频分片过大"})
                        continue
                    if len(chunk) % 2:
                        chunk = chunk[:-1]
                    if not chunk:
                        continue
                    now = monotonic()
                    if now - last_chunk_at > _STREAM_SESSION_IDLE_SECONDS:
                        ring_pcm.clear()
                    try:
                        await voice.stream_chunk(sid, chunk)
                    except (ValueError, TimeoutError, OSError) as err:
                        await _ws_send({"type": "error", "error": str(err) or "流式语音分片失败"})
                    else:
                        _append_stream_pcm(ring_pcm, chunk)
                        last_chunk_at = now
                elif msg.type == web.WSMsgType.TEXT:
                    try:
                        cmd = json.loads(msg.data)
                        if not isinstance(cmd, dict):
                            raise ValueError("需要 JSON 控制消息")
                    except ValueError as err:
                        await _ws_send({"type": "error", "error": str(err)})
                        continue
                    op = str(cmd.get("op") or "").strip()
                    seq = cmd.get("seq")
                    if op == "ping":
                        await _ws_send({"type": "pong", "seq": seq})
                    elif op == "reset":
                        ring_pcm.clear()
                        try:
                            await voice.stream_reset(sid)
                        except (ValueError, TimeoutError, OSError):
                            pass
                        await _ws_send({"type": "reset", "seq": seq, "ok": True})
                    elif op == "vad_check":
                        try:
                            vad_res = await voice.stream_vad(sid)
                        except (ValueError, TimeoutError, OSError) as err:
                            await _ws_send({"type": "error", "seq": seq, "error": str(err) or "VAD 检查失败"})
                            continue
                        await _ws_send({"type": "vad", "seq": seq, **vad_res})
                    elif op == "turn_check":
                        tail = bytes(ring_pcm[-256_000:])
                        try:
                            res = await asyncio.to_thread(predict_turn_completion, tail)
                        except (ValueError, OSError, RuntimeError) as err:
                            res = {"available": False, "complete": False, "probability": 0.5, "error": str(err)}
                        await _ws_send({"type": "turn_check", "seq": seq, **res})
                    elif op in {"preview", "commit"}:
                        is_prev = op == "preview" or bool(cmd.get("preview"))
                        if monotonic() - last_chunk_at > _STREAM_SESSION_IDLE_SECONDS:
                            ring_pcm.clear()
                        try:
                            result = await commit_stream(sid, ring_pcm, preview=is_prev, include_scores=_is_cs_admin(request))
                        except (ValueError, TimeoutError, OSError) as err:
                            await _ws_send({
                                "type": "error",
                                "seq": seq,
                                "op": op,
                                "fallback_http": True,
                                "error": str(err) or "流式语音提交失败",
                            })
                            continue
                        finally:
                            if not is_prev:
                                ring_pcm.clear()
                        await _ws_send({"type": "preview" if is_prev else "final", "seq": seq, **result})
                    else:
                        await _ws_send({"type": "error", "seq": seq, "error": f"未知控制指令: {op}"})
        except (ConnectionError, RuntimeError, aiohttp.ClientConnectionError):
            pass
        finally:
            try:
                await voice.stream_reset(sid)
            except Exception:
                pass
        return ws

    async def prepare_voice(request):
        try:
            await voice.prepare()
            return web.Response(status=204)
        except (ValueError, TimeoutError, OSError) as error:
            return web.json_response({"error": str(error) or "本机语音识别准备超时"}, status=503)

    async def transcribe(request):
        try:
            preview = request.headers.get("X-MOSS-ASR-Preview") == "1"
            audio_bytes = await request.read()
            check = await check_voiceprint(audio_bytes, is_pcm16=False, preview=preview)
            if check is not None and not check["allowed"]:
                return web.json_response(_voiceprint_rejection(check, include_scores=_is_cs_admin(request)))
            use_atomic = (
                isinstance(voice, LocalVoice)
                and type(voice).transcribe is _ORIG_LOCAL_TRANSCRIBE
                and "transcribe" not in getattr(voice, "__dict__", {})
            )
            if use_atomic:
                text, acoustics = await voice.transcribe_with_meta(audio_bytes, preview=preview)
            else:
                text = await voice.transcribe(audio_bytes, preview=preview)
                pop_fn = getattr(voice, "pop_last_acoustics", None)
                acoustics = pop_fn() if (not preview and text and callable(pop_fn)) else None
            result = {"text": text}
            if not preview and text and isinstance(acoustics, dict):
                result["acoustics"] = acoustics
            if preview and check is not None and check["gated"]:
                result["voiceprint_checked"] = True
            return web.json_response(result)
        except (ValueError, TimeoutError, OSError) as error:
            return web.json_response({"error": str(error) or "本机语音识别超时"}, status=422)

    async def transcribe_stream_start(request):
        owner = stream_owner(request)
        now = monotonic()
        for sid, session in tuple(stream_sessions.items()):
            if session.expires_at <= now and not stream_lock(sid).locked():
                del stream_sessions[sid]
        if len(stream_sessions) >= _STREAM_SESSION_LIMIT:
            idle = (sid for sid, session in stream_sessions.items() if not session.pcm and not stream_lock(sid).locked())
            oldest = min(idle, key=lambda sid: stream_sessions[sid].expires_at, default=None)
            if oldest is None:
                raise web.HTTPTooManyRequests()
            del stream_sessions[oldest]
        sid = uuid4().hex
        stream_sessions[sid] = _StreamSession(owner, now + _STREAM_SESSION_IDLE_SECONDS)
        return web.json_response({"session": sid}, headers={"Cache-Control": "no-store"})

    async def transcribe_stream_chunk(request):
        try:
            sid = (request.query.get("session") or request.headers.get("X-MOSS-ASR-Session") or "").strip()
            pcm = await request.read()
            async with stream_lock(sid):
                session = require_stream_session(request, sid)
                pcm = pcm[:len(pcm) - len(pcm) % 2]
                res = await voice.stream_chunk(sid, pcm)
                _append_stream_pcm(session.pcm, pcm)
            return web.json_response({"session": sid, **res}, headers={"Cache-Control": "no-store"})
        except (ValueError, TimeoutError, OSError) as error:
            return web.json_response({"error": str(error) or "流式语音分片失败"}, status=422)

    async def transcribe_stream_commit(request):
        try:
            body = await read_json_dict(request)
            sid = str(body.get("session") or "").strip()
            preview = bool(body.get("preview"))
            async with stream_lock(sid):
                session = require_stream_session(request, sid)
                try:
                    result = await commit_stream(sid, session.pcm, preview=preview, include_scores=_is_cs_admin(request))
                finally:
                    if not preview:
                        session.pcm.clear()
            return web.json_response({"session": sid, **result}, headers={"Cache-Control": "no-store"})
        except (ValueError, TimeoutError, OSError) as error:
            return web.json_response({"error": str(error) or "流式语音提交超时"}, status=422)

    async def transcribe_stream_reset(request):
        try:
            body = await read_json_dict(request)
            sid = str(body.get("session") or "").strip()
            async with stream_lock(sid):
                require_stream_session(request, sid).pcm.clear()
                await voice.stream_reset(sid)
            return web.json_response({"ok": True, "session": sid}, headers={"Cache-Control": "no-store"})
        except (ValueError, TimeoutError, OSError) as error:
            return web.json_response({"error": str(error) or "流式重置失败"}, status=400)

    async def transcribe_turn_check(request):
        from voice.smart_turn import predict_turn_completion

        try:
            pcm = await request.read()
            if len(pcm) > 640_000:
                pcm = pcm[-256_000:]
            res = await asyncio.to_thread(predict_turn_completion, pcm)
            return web.json_response(res, headers={"Cache-Control": "no-store"})
        except (ValueError, OSError, RuntimeError) as error:
            return web.json_response(
                {"available": False, "complete": False, "probability": 0.5, "error": str(error)},
                status=200,
                headers={"Cache-Control": "no-store"},
            )

    async def stop_speech(app):
        await speech.close()

    async def close_voice(app):
        await voice.close()

    async def prepare_speech(request):
        try:
            body = await request.json()
            if body == {}:
                if speech_prepare:
                    await speech.prepare_imports()
            elif isinstance(body, dict) and set(body) in ({"mic"}, {"mic", "release"}):
                key = body["mic"]
                if (not isinstance(key, str) or not re.fullmatch(r"[0-9a-f]{32}", key)
                        or ("release" in body and body["release"] is not True)):
                    raise ValueError("无效的麦克风语音准备请求")
                if speech_mic_warm:
                    if body.get("release"):
                        await speech.release_microphone(key)
                    elif not speech_mic_warm_on_activity or request.headers.get("X-MOSS-Voice-Activity") == "1":
                        ready = await speech.prepare_microphone(key, eligible=can_warm_microphone,
                                                                prime=not speech_mic_warm_on_activity)
                        if speech_mic_warm_on_activity:
                            return web.Response(status=204, headers={"X-MOSS-Mic-Prepared": "1" if ready else "0"})
            elif isinstance(body, dict) and set(body) in ({"session"}, {"session", "release"}):
                key = body["session"]
                if (not isinstance(key, str) or not re.fullmatch(r"[0-9a-f]{32}", key)
                        or ("release" in body and body["release"] is not True)):
                    raise ValueError("无效的会话语音预热请求")
                if body.get("release"):
                    if hasattr(speech, "release_session"):
                        await speech.release_session(key, force_stop=False)
                elif speech_session_warm and hasattr(speech, "prepare_session"):
                    ready = await speech.prepare_session(key, eligible=can_warm_microphone, prime=True)
                    return web.Response(status=204, headers={"X-MOSS-Session-Prepared": "1" if ready else "0"})
                else:
                    return web.Response(status=204, headers={"X-MOSS-Session-Prepared": "0"})
            else:
                raise ValueError("语音进程准备请求只接受空对象、麦克风标识或会话标识")
            return web.Response(status=204)
        except (ValueError, UnicodeDecodeError) as exc:
            return web.json_response({"error": str(exc)}, status=400)
        except (OSError, RuntimeError):
            return web.json_response({"error": "未能提前启动语音进程"}, status=503)

    async def speak(request):
        try:
            body = await request.json()
            transport = request.transport
            if not isinstance(body, dict):
                raise SpeechInputError("需要播报文本")
            category = body.get("category", "reply")
            if not isinstance(category, str) or category not in SPEECH_RATES:
                return web.json_response({"error": "未知播报语气"}, status=400)
            room_amount = body.get("room_amount", 100)
            if type(room_amount) is not int or not 0 <= room_amount <= 150:
                raise SpeechInputError("空间感需为 0 至 150 的整数百分比")
            room = {"room_amount": room_amount} if room_amount != 100 else {}
            raw_emotion = body.get("emotion")
            emotion = normalize_emotion_id(raw_emotion) if isinstance(raw_emotion, str) else None
            raw_speed = body.get("speed")
            extra = {
                **room,
                **({"emotion": emotion} if emotion else {}),
                **({"speed": raw_speed} if raw_speed is not None else {}),
            }
            scoped_turn = body.get("local_matcha_turn")
            session_is_current = None
            if scoped_turn is not None:
                if (request.path != "/api/speak" or category not in {"reply", "warm"}
                        or not isinstance(scoped_turn, str) or not 0 < len(scoped_turn) <= 64):
                    raise SpeechInputError("本机增量播报请求参数无效")
                ident = _resolve_identity(request)
                if not is_trusted_loopback(request) or ident.get("role") != "CS":
                    return web.Response(status=403)
                if not getattr(moss, "local_matcha_schedule_ready", lambda: False)():
                    return web.Response(status=409)
                try:
                    turn = moss._get(scoped_turn)
                except ValueError:
                    return web.Response(status=404)
                if moss.chat_owner(turn.get("chat_id")) != ident.get("code"):
                    return web.Response(status=403)
                if (turn.get("chat_id") != moss.active_chat_for(ident.get("code"))
                        or turn.get("status") not in {"thinking", "replied"} or turn.get("source") != "holo"
                        or not isinstance(turn.get("local_matcha_schedule"), dict)):
                    return web.Response(status=409)
                session_is_current = bind_session_check(request, ident)
                extra["require_two_step_matcha"] = True
            headers = {"Cache-Control": "no-store", "X-MOSS-Voice": "OmniVoice", "X-MOSS-Delivery": category}
            if emotion:
                headers["X-MOSS-Emotion"] = emotion

            def disconnected():
                if transport is None or transport.is_closing():
                    return True
                if scoped_turn is None:
                    return False
                if session_is_current is not None and not session_is_current():
                    return True
                try:
                    current = moss._get(scoped_turn)
                except ValueError:
                    return True
                return (moss.model_id != "local" or speech.backends.active != "cpu_onnx"
                        or current.get("chat_id") != moss.active_chat_for(ident.get("code"))
                        or current.get("status") not in {"thinking", "replied"}
                        or not isinstance(current.get("local_matcha_schedule"), dict))

            if request.path == "/api/speak-batch":
                waves, mode = await speech.render_batch(body.get("texts"), disconnected, category=category, **extra)
                backend_used = getattr(speech, "_last_rendered_backend", "omnivoice")
                headers["X-MOSS-Voice"] = _VOICE_HEADER.get(backend_used, "OmniVoice")
                multipart = aiohttp.MultipartWriter("form-data")
                for index, data in enumerate(waves):
                    part = multipart.append(data, {"Content-Type": "audio/wav"})
                    part.set_content_disposition("form-data", name=str(index), filename=f"{index}.wav")
                headers["X-MOSS-Synthesis"] = mode
                headers["X-MOSS-Batch-Capable"] = "1" if speech.batch_capable else "0"
                return web.Response(body=multipart, headers=headers)
            timings = {}
            binary = await speech.render(body.get("text"), disconnected, category=category,
                                         cached_only=category == "media" and body.get("prefer_cached") is True,
                                         timings=timings, **extra)
            backend_used = "cpu_onnx" if scoped_turn is not None else getattr(speech, "_last_rendered_backend", "omnivoice")
            headers["X-MOSS-Voice"] = _VOICE_HEADER.get(backend_used, "OmniVoice")
            headers["Server-Timing"] = ", ".join(f"{name};dur={duration:.1f}" for name, duration in timings.items())
            headers["X-MOSS-Batch-Capable"] = "1" if speech.batch_capable else "0"
            if binary is None:
                headers.update({"Content-Type": "audio/wav", "X-MOSS-Announcement": "short"})
                return web.FileResponse(root_dir / "static/music-ack.wav", headers=headers)
            return web.Response(body=binary, content_type="audio/wav", headers=headers)
        except (SpeechInputError, json.JSONDecodeError, UnicodeDecodeError) as exc:
            return web.json_response({"error": str(exc)}, status=400)
        except ConnectionAbortedError:
            return web.Response(status=204)
        except CpuOnnxTtsError as exc:
            return web.json_response({**exc.as_dict(), "error": str(exc)}, status=503)
        except (ValueError, RuntimeError, OSError, TimeoutError) as exc:
            return web.json_response({"error": str(exc) or "本机语音合成超时"}, status=503)

    async def speak_stream(request):
        """Stream 24 kHz mono PCM16 chunks incrementally for low-latency M5 playback."""
        try:
            body = await request.json()
            transport = request.transport
            if not isinstance(body, dict):
                raise SpeechInputError("需要播报文本")
            category = body.get("category", "reply")
            if not isinstance(category, str) or category not in SPEECH_RATES:
                return web.json_response({"error": "未知播报语气"}, status=400)
            room_amount = body.get("room_amount", 100)
            if type(room_amount) is not int or not 0 <= room_amount <= 150:
                raise SpeechInputError("空间感需为 0 至 150 的整数百分比")
            raw_emotion = body.get("emotion")
            emotion = normalize_emotion_id(raw_emotion) if isinstance(raw_emotion, str) else None
            raw_speed = body.get("speed")
            try:
                user_speed = None if raw_speed is None else clamp_speech_speed(raw_speed)
            except ValueError as exc:
                raise SpeechInputError(str(exc)) from exc
            eff_speed = resolve_m5_speed(category, user_speed, emotion=emotion)
            disconnected = lambda: transport is None or transport.is_closing()
            stream_iter = speech.render_stream(
                body.get("text"), disconnected, category=category, room_amount=room_amount,
                emotion=emotion, speed=user_speed,
            )
            first_chunk = await stream_iter.__anext__()
            headers = {
                "Cache-Control": "no-store",
                "Content-Type": "application/octet-stream",
                "X-MOSS-Voice": "CPU-ONNX",
                "X-MOSS-Delivery": category,
                "X-MOSS-Sample-Rate": "24000",
                "X-MOSS-Channels": "1",
                "X-MOSS-Stream-Format": "pcm_s16le",
                "X-MOSS-Speed": f"{eff_speed:.2f}",
            }
            if emotion:
                headers["X-MOSS-Emotion"] = emotion
            resp = web.StreamResponse(status=200, headers=headers)
            await resp.prepare(request)
            await resp.write(first_chunk)
            try:
                async for chunk in stream_iter:
                    if disconnected():
                        break
                    await resp.write(chunk)
            except (ConnectionResetError, ConnectionAbortedError, aiohttp.ClientConnectionError):
                pass
            finally:
                await stream_iter.aclose()
            with_eof = not disconnected()
            if with_eof:
                await resp.write_eof()
            return resp
        except LookupError:
            return web.json_response({"error": "当前语音引擎不支持流式分块输出", "code": "stream_unavailable"}, status=409)
        except (SpeechInputError, json.JSONDecodeError, UnicodeDecodeError) as exc:
            return web.json_response({"error": str(exc)}, status=400)
        except (ConnectionAbortedError, StopAsyncIteration):
            return web.Response(status=204)
        except CpuOnnxTtsError as exc:
            return web.json_response({**exc.as_dict(), "error": str(exc)}, status=503)
        except (ValueError, RuntimeError, OSError, TimeoutError) as exc:
            return web.json_response({"error": str(exc) or "流式语音合成失败"}, status=503)

    pronunciation_lock = asyncio.Lock()

    def _resolve_identity(request) -> dict:
        ident = request.get("moss_identity")
        if isinstance(ident, dict) and ident.get("role"):
            return ident
        auth_check = request.app.get("moss_auth_check")
        if callable(auth_check):
            ok, resolved = auth_check(request)
            if ok and isinstance(resolved, dict):
                return resolved
            return {"code": "GUEST", "role": "C"}
        return {"code": "MOSS", "role": "CS"}

    def _is_cs_admin(request) -> bool:
        return _resolve_identity(request).get("role") == "CS"

    if moss is not None and speech is not None and getattr(moss, "speech", None) is None:
        moss.speech = speech

    if hasattr(getattr(speech, "backends", None), "register_status_callback"):
        speech.backends.register_status_callback(
            "omnivoice",
            lambda: {
                "warm": bool(getattr(speech, "session_warm_ready", False)),
                "worker_alive": bool(
                    getattr(speech, "worker", None) is not None
                    and getattr(speech.worker, "returncode", 1) is None
                ),
            },
        )

    async def get_voice_backends(request):
        try:
            pfn = request.app.get("moss_realtime_profiles_fn")
            rt_info = await asyncio.to_thread(public_realtime_status, pfn)
            snap = speech.backends.snapshot(realtime_info=rt_info, can_edit=_is_cs_admin(request))
            return web.json_response(snap, headers={"Cache-Control": "no-store"})
        except (ValueError, OSError) as exc:
            return web.json_response(
                {"error": redact_secrets(str(exc))},
                status=500,
                headers={"Cache-Control": "no-store"},
            )

    async def update_voice_backends(request):
        if not _is_cs_admin(request):
            role = _resolve_identity(request).get("role", "C")
            return web.json_response(
                {
                    "error": "当前为 C 级普通权限，修改语音引擎配置需 CS 管理员授权。",
                    "required_role": "CS",
                    "role": role,
                },
                status=403,
                headers={"Cache-Control": "no-store"},
            )
        try:
            body = await read_json_dict(request)
            has_url = "streaming_url" in body
            raw_url = body.get("streaming_url") if has_url else None
            if has_url and raw_url is not None and not isinstance(raw_url, str):
                raise ValueError("streaming_url 必须是字符串。")
            raw_active = body.get("active")
            if raw_active is not None and not isinstance(raw_active, str):
                raise ValueError("active 必须是字符串。")
            await speech.backends.switch_backend(
                active=raw_active,
                streaming_url=raw_url,
                has_streaming_url=has_url,
            )
            if moss is not None and hasattr(moss, "_notify"):
                moss._notify()
            pfn = request.app.get("moss_realtime_profiles_fn")
            rt_info = await asyncio.to_thread(public_realtime_status, pfn)
            snap = speech.backends.snapshot(realtime_info=rt_info, can_edit=True)
            return web.json_response(snap, headers={"Cache-Control": "no-store"})
        except (ValueError, UnicodeDecodeError) as exc:
            return web.json_response(
                {"error": redact_secrets(str(exc))},
                status=400,
                headers={"Cache-Control": "no-store"},
            )
        except OSError as exc:
            return web.json_response(
                {"error": redact_secrets(str(exc) or "保存语音引擎配置失败")},
                status=500,
                headers={"Cache-Control": "no-store"},
            )

    async def probe_voice_backends(request):
        if not _is_cs_admin(request):
            role = _resolve_identity(request).get("role", "C")
            return web.json_response(
                {
                    "error": "当前为 C 级普通权限，探测语音引擎连通性需 CS 管理员授权。",
                    "required_role": "CS",
                    "role": role,
                },
                status=403,
                headers={"Cache-Control": "no-store"},
            )
        try:
            raw_text = (await request.text()).strip()
            if not raw_text:
                body = {}
            else:
                body = json.loads(raw_text)
                if not isinstance(body, dict):
                    raise ValueError("请求体必须是 JSON 对象。")
            raw_backend = body.get("backend")
            if raw_backend is not None and not isinstance(raw_backend, str):
                raise ValueError("backend 必须是字符串。")
            has_url = "streaming_url" in body
            raw_url = body.get("streaming_url") if has_url else None
            if has_url and raw_url is not None and not isinstance(raw_url, str):
                raise ValueError("streaming_url 必须是字符串。")
            raw_timeout = 3.0 if body.get("timeout") is None else body.get("timeout")
            try:
                probe_timeout = max(0.2, min(3.0, float(raw_timeout)))
            except (TypeError, ValueError) as exc:
                raise ValueError("timeout 必须是有效数字。") from exc
            pfn = request.app.get("moss_realtime_profiles_fn")
            result = await speech.backends.probe_backend(
                raw_backend,
                streaming_url=raw_url if has_url else None,
                timeout=probe_timeout,
                profiles_fn=pfn,
            )
            return web.json_response(result, headers={"Cache-Control": "no-store"})
        except (ValueError, UnicodeDecodeError) as exc:
            return web.json_response(
                {"error": redact_secrets(str(exc))},
                status=400,
                headers={"Cache-Control": "no-store"},
            )
        except OSError as exc:
            return web.json_response(
                {"error": redact_secrets(str(exc) or "探测语音引擎失败")},
                status=500,
                headers={"Cache-Control": "no-store"},
            )

    async def realtime_duplex_ws(request):
        ident = _resolve_identity(request)
        bridge = RealtimeDuplexBridge(
            moss=moss,
            voiceprint=getattr(moss, "voiceprint", None),
            owner_code=str(ident.get("code") or "MOSS"),
            role=str(ident.get("role") or "C"),
            upstream_ws_factory=realtime_ws_factory or request.app.get("moss_realtime_ws_factory"),
            tool_executor=request.app.get("moss_realtime_tool_executor"),
            profiles_fn=request.app.get("moss_realtime_profiles_fn"),
            session_is_current=bind_session_check(request, ident),
        )
        return await bridge.handle_websocket(request)

    async def list_pronunciations(request):
        try:
            def _load():
                entries = load_entries()
                return entries, lexicon_stats(entries)

            entries, stats = await asyncio.to_thread(_load)
            return web.json_response(
                {"entries": entries, "stats": stats, "can_edit": _is_cs_admin(request)},
                headers={"Cache-Control": "no-store"},
            )
        except (ValueError, OSError) as exc:
            return web.json_response({"error": str(exc)}, status=500, headers={"Cache-Control": "no-store"})

    async def preview_pronunciation(request):
        try:
            body = await read_json_dict(request)
            text = body.get("text")
            category = body.get("category", "reply")
            if category in (None, ""):
                category = "reply"
            result = await asyncio.to_thread(speech.preview_pronunciation, text, category)
            return web.json_response(result, headers={"Cache-Control": "no-store"})
        except (SpeechInputError, ValueError, UnicodeDecodeError) as exc:
            return web.json_response({"error": str(exc)}, status=400, headers={"Cache-Control": "no-store"})

    async def mutate_pronunciations(request):
        if not _is_cs_admin(request):
            ident = request.get("moss_identity")
            role = ident.get("role", "C") if isinstance(ident, dict) else "C"
            return web.json_response(
                {
                    "error": "当前为 C 级普通权限，修改发音词典需 CS 管理员授权。",
                    "required_role": "CS",
                    "role": role,
                },
                status=403,
                headers={"Cache-Control": "no-store"},
            )
        try:
            body = await read_json_dict(request)
            action = str(body.get("action") or "").strip().lower()
            if action not in ("upsert", "delete"):
                raise ValueError("action 仅支持 upsert 或 delete。")
            raw_term = body.get("term")
            if not isinstance(raw_term, str) or not raw_term.strip():
                raise ValueError("term 不能为空。")
            raw_model = body.get("model")
            model = None if raw_model in (None, "") else raw_model
            if model is not None and not isinstance(model, str):
                raise ValueError("model 必须是字符串。")
            raw_spoken = body.get("spoken")
            if action == "upsert" and (not isinstance(raw_spoken, str) or not raw_spoken.strip()):
                raise ValueError("spoken 不能为空。")

            def _apply_mutation():
                entries = load_entries()
                target = entry_key(raw_term, model)
                if action == "upsert":
                    new_entry = {"term": raw_term.strip(), "spoken": raw_spoken.strip()}
                    if model is not None:
                        new_entry["model"] = model
                    updated = []
                    replaced = False
                    for item in entries:
                        if entry_key(item["term"], item.get("model")) == target:
                            updated.append(new_entry)
                            replaced = True
                        else:
                            updated.append(item)
                    if not replaced:
                        updated.append(new_entry)
                    saved = save_entries(updated)
                else:
                    remaining = [
                        item for item in entries
                        if entry_key(item["term"], item.get("model")) != target
                    ]
                    if len(remaining) == len(entries):
                        raise LookupError(f"未找到发音词条：{raw_term.strip()}")
                    saved = save_entries(remaining)
                speech.invalidate_pronunciation_cache()
                return saved, lexicon_stats(saved)

            async with pronunciation_lock:
                saved, stats = await asyncio.to_thread(_apply_mutation)
            return web.json_response(
                {"entries": saved, "stats": stats, "can_edit": True},
                headers={"Cache-Control": "no-store"},
            )
        except LookupError as exc:
            return web.json_response({"error": str(exc)}, status=404, headers={"Cache-Control": "no-store"})
        except (ValueError, UnicodeDecodeError) as exc:
            return web.json_response({"error": str(exc)}, status=400, headers={"Cache-Control": "no-store"})
        except OSError as exc:
            return web.json_response({"error": str(exc) or "写入发音词典失败"}, status=500, headers={"Cache-Control": "no-store"})

    async def get_voice_emotions(request):
        return web.json_response(list_emotion_catalog(), headers={"Cache-Control": "no-store"})

    app.on_shutdown.append(stop_speech)
    app.on_cleanup.append(close_voice)
    app.add_routes([
        web.post("/api/prepare-voice", prepare_voice),
        web.post("/api/transcribe", transcribe),
        web.post("/api/transcribe/stream/start", transcribe_stream_start),
        web.post("/api/transcribe/stream/chunk", transcribe_stream_chunk),
        web.post("/api/transcribe/stream/commit", transcribe_stream_commit),
        web.post("/api/transcribe/stream/reset", transcribe_stream_reset),
        web.post("/api/transcribe/turn-check", transcribe_turn_check),
        web.get("/ws/voice", voice_ws),
        web.get("/ws/realtime-duplex", realtime_duplex_ws),
        web.post("/api/speak", speak),
        web.post("/api/speak-stream", speak_stream),
        web.post("/api/speak-batch", speak),
        web.post("/api/prepare-speech", prepare_speech),
        web.get("/api/voice/emotions", get_voice_emotions),
        web.get("/api/voice/backends", get_voice_backends),
        web.post("/api/voice/backends", update_voice_backends),
        web.post("/api/voice/backends/probe", probe_voice_backends),
        web.get("/api/voice/pronunciations", list_pronunciations),
        web.post("/api/voice/pronunciations/preview", preview_pronunciation),
        web.post("/api/voice/pronunciations", mutate_pronunciations),
    ])
