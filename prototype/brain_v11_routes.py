"""Host-owner HTTP routes for screen companion, heartbeat and voice routing."""

from __future__ import annotations

import asyncio
from functools import partial, wraps

from aiohttp import web

import heartbeat_rules
import screen_companion
from cognitive_utils import redact_secrets
from cpu_tts_benchmark import benchmark_cpu_onnx_tts
from cpu_tts_router import vram_routing_snapshot
from model_endpoint import describe_model_endpoint
from sleep_llm_distiller import set_sleep_distill_preference, sleep_distill_preference
from system_readiness import build_system_readiness


VOICEPRINT_AUDIO_TYPES = ("audio/wav", "application/octet-stream")
VOICEPRINT_AUDIO_LIMIT = 1_572_864


def install_brain_v11_routes(app, moss, *, read_dict, device_status):
    def respond(payload, status=200):
        return web.json_response(payload, status=status, headers={"Cache-Control": "no-store"})

    def owner_only(handler):
        @wraps(handler)
        async def authorized(request):
            ident = request.get("moss_identity")
            if not isinstance(ident, dict) or ident.get("role") != "CS" or ident.get("code") != moss.DEFAULT_OWNER:
                return respond({"error": "此操作需要 CS 管理员授权。", "required_role": "CS"}, 403)
            try:
                return await handler(request, ident["code"])
            except (TypeError, ValueError) as exc:
                return respond({"error": redact_secrets(str(exc))}, 400)
            except KeyError:
                return respond({"error": "未找到心跳规则。"}, 404)
            except OSError:
                return respond({"error": "无法更新心跳规则镜像。"}, 500)
        return authorized

    @owner_only
    async def voice_vram_routing(request, owner):
        backends = getattr(getattr(moss, "speech", None), "backends", None)
        snapshot = await asyncio.to_thread(vram_routing_snapshot, data_dir=getattr(backends, "data_dir", None))
        if request.query.get("probe") == "1":
            snapshot["cpu_onnx_probe"] = await asyncio.to_thread(benchmark_cpu_onnx_tts)
        return respond({"ok": True, **snapshot})

    async def voiceprint_audio(request):
        if request.content_type not in VOICEPRINT_AUDIO_TYPES:
            raise web.HTTPUnsupportedMediaType()
        if (request.content_length or 0) > VOICEPRINT_AUDIO_LIMIT:
            raise web.HTTPRequestEntityTooLarge(max_size=VOICEPRINT_AUDIO_LIMIT, actual_size=request.content_length)
        audio = await request.clone(client_max_size=VOICEPRINT_AUDIO_LIMIT + 1).read()
        return audio, request.content_type == "application/octet-stream"

    @owner_only
    async def voiceprint_status(request, owner):
        return respond(await asyncio.to_thread(moss.voiceprint.status))

    @owner_only
    async def voiceprint_config(request, owner):
        body = await read_dict(request)
        return respond(await asyncio.to_thread(
            moss.voiceprint.configure, enabled=body.get("enabled"), strictness=body.get("strictness"),
        ))

    @owner_only
    async def voiceprint_enroll(request, owner):
        audio, is_pcm16 = await voiceprint_audio(request)
        return respond(await asyncio.to_thread(
            moss.voiceprint.enroll_audio, audio, is_pcm16=is_pcm16, label=request.query.get("label", ""),
        ))

    @owner_only
    async def voiceprint_verify(request, owner):
        audio, is_pcm16 = await voiceprint_audio(request)
        vp = moss.voiceprint
        result = await asyncio.to_thread(vp.verify_audio, audio, is_pcm16=is_pcm16, record_event=True)
        return respond({"ok": True, **result, "status": await asyncio.to_thread(vp.status)})

    @owner_only
    async def voiceprint_delete(request, owner):
        status = await asyncio.to_thread(moss.voiceprint.delete_sample, int(request.match_info["sample_id"]))
        return respond(status) if status is not None else respond({"error": "Voiceprint sample not found"}, 404)

    @owner_only
    async def voiceprint_clear(request, owner):
        return respond(await asyncio.to_thread(moss.voiceprint.clear_samples))

    def screen_target():
        provider = moss.model_id
        if provider == "local":
            url = moss.local_base
        else:
            url = getattr(moss.cloud.get(provider), "url", "")
        return {"provider": provider, **describe_model_endpoint(url, moss.model_name)}

    @owner_only
    async def screen_status(request, owner):
        config = screen_companion.get_screen_companion_config(moss.db, moss._db_lock)
        return respond({"ok": True, **config, "target": screen_target()})

    @owner_only
    async def screen_config(request, owner):
        body = await read_dict(request)
        config = screen_companion.update_screen_companion_config(moss.db, moss._db_lock, body)
        return respond({"ok": True, **config, "target": screen_target()})

    async def sleep_distill_settings(request):
        ident = request.get("moss_identity") or {}
        owner = ident.get("code")
        if not owner or ident.get("role") not in {"C", "CS"}:
            return respond({"error": "此操作需要登录。"}, 403)
        try:
            if request.method == "POST":
                body = await read_dict(request)
                if set(body) != {"enabled"}:
                    raise ValueError("请求体必须提供 enabled 布尔值。")
                settings = set_sleep_distill_preference(moss.db, owner, body["enabled"], db_lock=moss._db_lock)
            else:
                settings = sleep_distill_preference(moss.db, owner, db_lock=moss._db_lock)
        except (TypeError, ValueError) as exc:
            return respond({"error": redact_secrets(str(exc))}, 400)
        return respond({"ok": True, **settings})

    @owner_only
    async def heartbeat_status(request, owner):
        rules = heartbeat_rules.list_heartbeat_rules(moss.db, owner, db_lock=moss._db_lock)
        return respond({"ok": True, "rules": rules})

    @owner_only
    async def heartbeat_save(request, owner):
        body = await read_dict(request)
        rule = await asyncio.to_thread(
            heartbeat_rules.save_heartbeat_rule, moss.db, owner, body,
            db_lock=moss._db_lock, data_dir=moss.drafts.parent,
        )
        return respond({"ok": True, "rule": rule})

    @owner_only
    async def heartbeat_delete(request, owner):
        deleted = await asyncio.to_thread(
            heartbeat_rules.delete_heartbeat_rule, moss.db, owner, int(request.match_info["rule_id"]),
            db_lock=moss._db_lock, data_dir=moss.drafts.parent,
        )
        if not deleted:
            return respond({"error": "未找到心跳规则。"}, 404)
        return respond({"ok": True})

    @owner_only
    async def heartbeat_run(request, owner):
        body = await read_dict(request) if request.can_read_body else {}
        force, dry_run = body.get("force", False), body.get("dry_run", False)
        if not isinstance(force, bool) or not isinstance(dry_run, bool):
            raise ValueError("force 和 dry_run 必须为布尔值。")
        rule_id = int(request.match_info["rule_id"])
        rules = heartbeat_rules.list_heartbeat_rules(moss.db, owner, db_lock=moss._db_lock)
        rule = next((item for item in rules if item["id"] == rule_id), None)
        if rule is None:
            return respond({"error": "未找到心跳规则。"}, 404)
        hardware = await device_status.read() if rule["kind"] == "hardware_guard" else None
        inputs = dict(sag=moss.sag, watcher=moss.sag_folder_watcher, pulse_config=moss.pulse.config,
                      force=force, readiness=partial(build_system_readiness, moss), hardware=hardware)
        if dry_run:
            result = await asyncio.to_thread(heartbeat_rules.evaluate_heartbeat_rule, rule, db=moss.db, **inputs)
            return respond({**result, "rule": rule})
        result = await asyncio.to_thread(
            heartbeat_rules.run_heartbeat_rule, moss.db, owner, rule_id, db_lock=moss._db_lock,
            **inputs,
        )
        if result is None:
            return respond({"error": "未找到心跳规则。"}, 404)
        return respond(result)

    app.add_routes([
        web.get("/api/voice/vram-routing", voice_vram_routing),
        web.get("/api/voice/voiceprint", voiceprint_status),
        web.post("/api/voice/voiceprint/config", voiceprint_config),
        web.post("/api/voice/voiceprint/enroll", voiceprint_enroll),
        web.post("/api/voice/voiceprint/verify", voiceprint_verify),
        web.delete(r"/api/voice/voiceprint/samples/{sample_id:[0-9]{1,18}}", voiceprint_delete),
        web.delete("/api/voice/voiceprint/samples", voiceprint_clear),
        web.get("/api/brain/screen-companion", screen_status),
        web.post("/api/brain/screen-companion/config", screen_config),
        web.get("/api/brain/sleep-distill", sleep_distill_settings),
        web.post("/api/brain/sleep-distill/config", sleep_distill_settings),
        web.get("/api/brain/heartbeat", heartbeat_status),
        web.post("/api/brain/heartbeat/rules", heartbeat_save),
        web.delete(r"/api/brain/heartbeat/rules/{rule_id:[0-9]{1,18}}", heartbeat_delete),
        web.post(r"/api/brain/heartbeat/rules/{rule_id:[0-9]{1,18}}/run", heartbeat_run, name="brain_heartbeat_run"),
    ])
