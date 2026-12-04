"""Cognition console routes for proactive alerts and Web Push."""

from aiohttp import web


def install_brain_proactive_routes(
    app, moss, *, device_status, json_resp, err_resp, owner_for, read_dict, read_optional_dict,
):
    async def proactive_config(request):
        owner = owner_for(request)
        try:
            body = await request.json()
            if not isinstance(body, dict):
                raise ValueError("需要配置对象")
            return json_resp({"config": moss.pulse.update_config(body), "pulse": moss.pulse.status_snapshot(owner_code=owner)})
        except (ValueError, TypeError) as exc:
            return err_resp(str(exc), 400)

    async def proactive_digest_flush(request):
        owner = owner_for(request)
        try:
            body = await read_optional_dict(request)
        except (ValueError, UnicodeDecodeError) as exc:
            return err_resp(str(exc), 400)
        res = moss.pulse.flush_quiet_digest(owner_code=owner, deliver=bool(body.get("deliver", True)))
        return json_resp({"flushed_count": res["flushed_count"], "alert": res["alert"], "pulse": moss.pulse.status_snapshot(owner_code=owner)})

    async def proactive_bandit_reset(request):
        owner = owner_for(request)
        try:
            body = await read_optional_dict(request)
        except (ValueError, UnicodeDecodeError) as exc:
            return err_resp(str(exc), 400)
        raw_kind = body.get("kind")
        kind = str(raw_kind).strip() if isinstance(raw_kind, str) and raw_kind.strip() else None
        return json_resp({"reset_count": moss.pulse.reset_bandit(kind=kind), "kind": kind, "pulse": moss.pulse.status_snapshot(owner_code=owner)})

    async def proactive_briefing(request):
        sample = await device_status.read() if device_status is not None else {}
        wm_snap = moss.consolidator.latest_snapshot()
        return json_resp(moss.pulse.generate_briefing(
            device_sample=sample, timers_count=len(moss.timers.snapshot()),
            notes_count=len((moss.notes.page("", archived=False, before=0, limit=50)).get("items") or []),
            rsi_active=moss.rsi.status_snapshot()["active_count"], sag_events=moss.sag.status_snapshot()["event_count"],
            world_model=(wm_snap or {}).get("world_model"),
        ))

    async def proactive_dismiss(request):
        aid = int(request.match_info["alert_id"])
        owner = owner_for(request)
        accepted = bool((await read_optional_dict(request, silent=True)).get("accepted"))
        ok = moss.pulse.dismiss_alert(aid, owner_code=owner, accepted=accepted)
        result = {"dismissed": ok, "accepted": accepted}
        if (request.get("moss_identity") or {}).get("role") == "CS":
            result["pulse"] = moss.pulse.status_snapshot(owner_code=owner)
        return json_resp(result)

    async def push_vapid_key(request):
        owner = owner_for(request)
        return json_resp({"enabled": True, "publicKey": moss.webpush.public_key, "subscriptions": moss.webpush.subscription_count(owner_code=owner), "owner_code": owner})

    async def push_subscribe(request):
        owner = owner_for(request)
        try:
            body = await read_dict(request)
            if body.get("owner_code") is not None and str(body["owner_code"]) != owner:
                return err_resp("授权身份已切换", 409)
            sub = body.get("subscription") if isinstance(body.get("subscription"), dict) else body
            return json_resp(moss.webpush.subscribe(
                sub, owner_code=owner, user_agent=request.headers.get("User-Agent", ""),
                rebind=body.get("rebind") is True,
            ))
        except ValueError as exc:
            return err_resp(str(exc), 400)

    async def push_unsubscribe(request):
        owner = owner_for(request)
        try:
            body = await read_dict(request)
            if body.get("owner_code") is not None and str(body["owner_code"]) != owner:
                return err_resp("授权身份已切换", 409)
            ok = moss.webpush.unsubscribe(str(body.get("endpoint") or ""), owner_code=owner)
            return json_resp({"unsubscribed": ok, "count": moss.webpush.subscription_count(owner_code=owner)})
        except ValueError as exc:
            return err_resp(str(exc), 400)

    async def push_test(request):
        owner = owner_for(request)
        body = await read_optional_dict(request, silent=True)
        payload = {
            "title": str(body.get("title") or "MOSS 550W 系统测试推送")[:80],
            "body": str(body.get("body") or "后台 Web Push 通道已就绪，熄屏或切离页面时同样可接收提醒。")[:240],
            "kind": "test_push", "level": "info", "url": "/mobile",
        }
        return json_resp(await moss.webpush.send_async(payload, owner_code=owner))

    async def push_feedback(request):
        try:
            body = await read_dict(request)
        except ValueError as exc:
            return err_resp(str(exc), 400)
        try:
            aid = int(body.get("alert_id") or 0)
        except (TypeError, ValueError):
            aid = 0
        if aid <= 0:
            return err_resp("需要有效的 alert_id", 400)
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
                return err_resp("推送反馈签名无效", 403)
        elif auth_check:
            ident_owner = moss.normalize_owner(ident.get("code")) if (ident and ident.get("code")) else ""
            if not ident or (ident.get("role") != "CS" and ident_owner != owner):
                return err_resp("缺少推送反馈签名或匹配操作员会话", 403)
        accepted = bool(body.get("accepted"))
        ok = moss.pulse.dismiss_alert(aid, owner_code=owner, accepted=accepted)
        moss.notify_owner(owner) if hasattr(moss, "notify_owner") else moss._notify(owner)
        return json_resp({"dismissed": ok, "accepted": accepted})

    app.add_routes([
        web.post("/api/proactive/config", proactive_config), web.post("/api/proactive/digest/flush", proactive_digest_flush),
        web.post("/api/proactive/bandit/reset", proactive_bandit_reset), web.post("/api/proactive/briefing", proactive_briefing),
        web.post(r"/api/proactive/alerts/{alert_id:[0-9]{1,9}}/dismiss", proactive_dismiss, name="proactive_alert_dismiss"),
        web.get("/api/push/vapid-key", push_vapid_key),
        web.post("/api/push/subscribe", push_subscribe), web.post("/api/push/unsubscribe", push_unsubscribe),
        web.post("/api/push/test", push_test), web.post("/api/push/feedback", push_feedback),
    ])
