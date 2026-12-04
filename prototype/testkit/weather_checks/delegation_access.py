"""Exercise the desktop weather endpoints with real authorization cookies and an isolated database."""
import argparse
import asyncio
from contextlib import AsyncExitStack
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch
from uuid import uuid4

import aiohttp
from aiohttp import web


async def run(folder):
    os.environ.update(LOCALAPPDATA=str(folder / "profile"), MOSS_PROVIDER_DIR=str(folder / "providers"),
                      MOSS_MEDIA_DB=str(folder / "media.sqlite3"), MOSS_WINDOWS_REMINDERS="0",
                      MOSS_MEM0_ENABLED="0", MOSS_SPEECH_PREPARE="0", MOSS_KEV_ENABLED="0")
    from core import Moss
    from serve import application
    from testkit import safe_free_port

    port = safe_free_port()
    base = f"http://127.0.0.1:{port}"
    checks = {}
    queries = []

    async def delayed_forecast(city, period, place, **kwargs):
        queries.append((city, period))
        await asyncio.Event().wait()

    async def check(label, session, method, path, expected, body=None):
        async with session.request(method, path, json=body) as response:
            data = await response.json()
            assert response.status == expected, (label, response.status, data.get("error"))
            checks[label] = response.status
            return data

    async def sse_snapshot(session):
        async with asyncio.timeout(5), session.get("/api/events") as stream:
            stream.raise_for_status()
            while True:
                frame = await stream.content.readuntil(b"\n\n")
                if b"event: state\n" in frame:
                    return json.loads(frame.split(b"\ndata: ", 1)[1])

    async with AsyncExitStack() as stack:
        moss = Moss(folder / "data", "http://127.0.0.1:1/v1", "isolated")
        stack.push_async_callback(moss.close)
        runner = web.AppRunner(application(moss, lambda: "standby", folder / "data", port,
                                           "fixture", asyncio.Event()), access_log=None, shutdown_timeout=1)
        await runner.setup()
        stack.push_async_callback(runner.cleanup)
        await web.TCPSite(runner, "127.0.0.1", port).start()
        stack.enter_context(patch("assistant_brain.fetch_weather", delayed_forecast))
        clients = [await stack.enter_async_context(aiohttp.ClientSession(
            base_url=base, headers={"Origin": base}, cookie_jar=aiohttp.CookieJar(unsafe=True))) for _ in range(4)]
        admin, alice, bob, anonymous = clients
        await check("auth_scope_all", admin, "POST", "/api/auth/config", 200, {"enabled": True, "scope": "all"})
        identity = await check("sign_in_first", alice, "POST", "/api/auth/verify", 200, {"code": "QA01"})
        second = await check("sign_in_second", bob, "POST", "/api/auth/verify", 200, {"code": "QA02"})
        assert identity["role"] == second["role"] == "C"
        chat, other_chat = identity["last_chat_id"], second["last_chat_id"]
        assert chat != other_chat
        tid = uuid4().hex
        msg = {"text": "查东京明天的天气", "chat_id": chat, "weather_request_id": tid, "background_weather": True}
        cancel = {"chat_id": chat, "turn_id": tid}
        for endpoint, payload in (("message", msg), ("cancel-weather", cancel)):
            await check("anonymous_" + endpoint, anonymous, "POST", "/api/" + endpoint, 401, payload)
        for label, changes in (("missing_chat", {"chat_id": ""}), ("invalid_id", {"weather_request_id": "invalid"}),
                               ("invalid_flag", {"background_weather": "true"})):
            await check(label, alice, "POST", "/api/message", 400, {**msg, **changes})
        await check("invalid_cancel", alice, "POST", "/api/cancel-weather", 400, {"turn_id": tid})
        state = await check("submit_owned", alice, "POST", "/api/message", 200, msg)
        assert [(t["id"], t["status"]) for t in state["turns"]] == [(tid, "delegated")]
        await check("duplicate_pending", alice, "POST", "/api/message", 200, msg)
        await check("conflicting_payload", alice, "POST", "/api/message", 409, {**msg, "text": "查北京天气"})
        for label, session in (("other", bob), ("admin", admin)):
            await check(label + "_cannot_submit", session, "POST", "/api/message", 403, {**msg, "owner_code": "QA01"})
            await check(label + "_cannot_cancel", session, "POST", "/api/cancel-weather", 403, {**cancel, "owner_code": "QA01"})
            snapshot = await check(label + "_state", session, "GET", "/api/state", 200)
            assert tid not in json.dumps(snapshot) and tid not in json.dumps(await sse_snapshot(session))
            checks[label + "_sse_private"] = True
        await check("other_chat_hides_turn", bob, "POST", "/api/cancel-weather", 404, {**cancel, "chat_id": other_chat})
        await check("disable_owner", admin, "POST", "/api/auth/users", 200, {"code": "QA01", "disabled": True})
        await check("revoked_cookie", alice, "POST", "/api/cancel-weather", 401, cancel)
        await check("reenable_owner", admin, "POST", "/api/auth/users", 200, {"code": "QA01", "disabled": False})
        await check("reenabled_cookie_remains_revoked", alice, "POST", "/api/cancel-weather", 401, cancel)
        renewed = await check("sign_in_reenabled_owner", alice, "POST", "/api/auth/verify", 200, {"code": "QA01"})
        assert renewed["code"] == identity["code"] and renewed["last_chat_id"] == chat
        for label in ("cancel_owned", "cancel_again"):
            state = await check(label, alice, "POST", "/api/cancel-weather", 200, cancel)
            assert state["turns"][0]["weather_job"]["status"] == "cancelled"
        state = await check("duplicate_cancelled", alice, "POST", "/api/message", 200, msg)
        assert len(state["turns"]) == 1 and state["turns"][0]["status"] == "cancelled"
        assert len(queries) == 1, queries
    return {"passed": True, "checks": checks, "forecast_calls": len(queries)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="moss-weather-access-") as tmp:
        result = asyncio.run(run(Path(tmp)))
    report = json.dumps(result, indent=2, ensure_ascii=False)
    if args.output:
        args.output.write_text(report + "\n", encoding="utf-8")
    print(report)
