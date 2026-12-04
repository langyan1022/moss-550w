"""Exercise foreground conversation and out-of-order weather results on the production FUI."""

import asyncio
from contextlib import AsyncExitStack
from datetime import datetime
import io
import json
import math
import os
from pathlib import Path
import re
import sqlite3
import struct
import sys
from time import perf_counter
from unittest.mock import patch
from urllib.parse import unquote, urlsplit
import wave

import aiohttp
from aiohttp import web
from playwright.async_api import async_playwright, expect

from testkit import ROOT, open_browser, safe_free_port


TOKYO = "查东京明天的天气"
LATER = "那后天呢？"
LOST = "查东京今天的天气"
NOW = "给我说一句晚安"
ANSWER = "晚安，明天见。"
INIT = """
sessionStorage.setItem('moss-fui.opened','1');
localStorage.setItem('moss-fui.badge.v1.MOSS',JSON.stringify({showAfterOpening:false,speakGreeting:false}));
localStorage.setItem('moss-fui.tts','on');
localStorage.setItem('moss.voice.enabled','on');
window.weatherSpeech=[];
window.weatherSse=[];
const NativeSource=window.EventSource;
window.EventSource=class extends NativeSource {
  constructor(url,opts) {
    super(url,opts);
    if(new URL(url,location.href).pathname==='/api/events') {
      for(const kind of ['open','error','state'])
        this.addEventListener(kind, e => weatherSse.push({kind, ids:kind==='state' ?
          JSON.parse(e.data).turns.map(t=>[t.id,t.status]) : null}));
    }
  }
};
for(const kind of ['pending','start','stop','end','error'])
  window.addEventListener('moss-speech-'+kind, e=>weatherSpeech.push({kind,id:e.detail?.id,time:performance.now()}));
"""


def speaker_wav():
    data = io.BytesIO()
    with wave.open(data, "wb") as wav:
        wav.setparams((1, 2, 8000, 0, "NONE", "not compressed"))
        wav.writeframes(b"".join(struct.pack("<h", round(2300 * math.sin(i / 7))) for i in range(9600)))
    return data.getvalue()


async def run():
    folder = ROOT / "runs" / datetime.now().strftime("weather-delegation-browser-%Y%m%d-%H%M%S-%f")
    folder.mkdir(parents=True)
    data = folder / "data"
    port = safe_free_port()
    base = f"http://127.0.0.1:{port}"
    report = {"passed": False, "port": port, "cases": [], "unexpected": [], "posts": [], "speech": []}
    print(folder, flush=True)
    os.environ.update(
        LOCALAPPDATA=str(folder / "profile"), MOSS_PROVIDER_DIR=str(folder / "providers"),
        MOSS_MEDIA_DB=str(folder / "media.sqlite3"), MOSS_MEM0_ENABLED="0", MOSS_WINDOWS_REMINDERS="0",
        MOSS_KEV_ENABLED="0", MOSS_SPEECH_PREPARE="0", MOSS_SPEECH_STANDBY="0",
        MOSS_SPEECH_SESSION_WARM="0", MOSS_SPEECH_MIC_WARM="0",
    )
    from core import Moss
    from local_media.library import MediaLibrary
    from model_catalog import SPECS
    from serve import application
    from testkit.weather_checks.browser_location import sample_forecast
    from weather_forecast import format_weather

    checking = True
    def audit(name, args):
        if not checking:
            return
        if name == "sqlite3.connect":
            raw = os.fsdecode(args[0])
            file_path = unquote(raw.removeprefix("file:").split("?")[0])
            if re.match(r"^/+[A-Za-z]:/", file_path):
                file_path = file_path.lstrip("/")
            if raw != ":memory:" and not Path(file_path).resolve().is_relative_to(folder):
                report["unexpected"].append("database: " + raw)
                raise PermissionError("The fixture permits only its own SQLite databases")
        if name == "socket.connect":
            target = args[1]
            if not (isinstance(target, tuple) and target[:2] == ("127.0.0.1", port)):
                report["unexpected"].append("network: " + str(target))
                raise PermissionError("The fixture permits only its own listener")
    sys.addaudithook(audit)
    MediaLibrary(folder / "media.sqlite3")
    for _, prefixes, _, _ in SPECS.values():
        for prefix in prefixes:
            os.environ[prefix + "_BASE_URL"] = "http://127.0.0.1:9/v1"
            os.environ[prefix + "_API_KEY"] = "fixture-only"

    calls = []
    async def forecast(city, period, place, *, part_of_day=None, question=""):
        call = {"period": period, "question": question, "release": asyncio.Event(), "returned": asyncio.Event()}
        calls.append(call)
        try:
            try:
                await call["release"].wait()
            except asyncio.CancelledError:
                # Emulate a provider that has already received its payload when cancellation arrives.
                pass
            return format_weather(sample_forecast(), place or {"name": city or "东京", "latitude": 35.68, "longitude": 139.69},
                                  period, part_of_day, question)
        finally:
            call["returned"].set()

    async def answer(**kw):
        assert kw["text"] == NOW, kw["text"]
        return ANSWER

    async def until(read, description, timeout=10):
        deadline = perf_counter() + timeout
        while perf_counter() < deadline:
            value = await read()
            if value:
                return value
            await asyncio.sleep(.04)
        raise AssertionError("Timed out: " + description)

    def read_turn(turn_id):
        with sqlite3.connect(f"file:{(data/'session.sqlite3').as_posix()}?mode=ro", uri=True) as db:
            row = db.execute("SELECT doc FROM turns WHERE id=?", (turn_id,)).fetchone()
        return None if not row else json.loads(row[0])

    try:
        async with AsyncExitStack() as stack:
            stack.enter_context(patch("assistant_brain.fetch_weather", forecast))
            stack.enter_context(patch("assistant_brain.run_holo", answer))
            moss = Moss(data, "http://127.0.0.1:9/v1", "fixture-only", prefer_cloud=False)
            stack.push_async_callback(moss.close)
            stopped = asyncio.Event()
            app = application(moss, lambda: "standby", data, port, "fixture", stopped, fui_public=ROOT / "fui/public")
            live_streams = set()
            allow_stream = asyncio.Event()
            allow_stream.set()
            stall = {"next": False, "id": None}
            handler_committed = asyncio.Event()
            allow_ack = asyncio.Event()

            @web.middleware
            async def track_weather_stream(request, handler):
                if request.path=="/api/message" and stall["next"]:
                    stall["next"] = False
                    response = await handler(request)
                    assert response.status==200
                    stall["id"] = (await request.json())["weather_request_id"]
                    handler_committed.set()
                    # DB commit and SSE have happened, but no POST headers or bytes reach Edge.
                    await allow_ack.wait()
                    return response
                if request.path!="/api/events":
                    return await handler(request)
                await allow_stream.wait()
                transport = request.transport
                live_streams.add(transport)
                try:
                    return await handler(request)
                finally:
                    live_streams.discard(transport)
            app.middlewares.insert(0,track_weather_stream)
            runner = web.AppRunner(app, access_log=None, shutdown_timeout=1)
            await runner.setup()
            stack.push_async_callback(runner.cleanup)
            await web.TCPSite(runner, "127.0.0.1", port).start()
            pw = await stack.enter_async_context(async_playwright())
            browser = await open_browser(pw)
            stack.push_async_callback(browser.close)
            context = await browser.new_context(service_workers="block", reduced_motion="reduce", viewport={"width": 1440,"height": 900})
            await context.add_init_script(INIT)
            wav = speaker_wav()
            fault = {"next":None, "blinded":False, "reads_rejected":0}
            response_lost = asyncio.Event()

            async def route_request(route):
                url = urlsplit(route.request.url)
                if url.scheme in {"http", "https"} and (url.hostname != "127.0.0.1" or url.port != port):
                    return await route.abort()
                if url.path=="/api/state" and fault["blinded"]:
                    fault["reads_rejected"]+=1
                    return await route.fulfill(status=503,json={"error":"fixture: link temporarily unavailable"})
                if url.path=="/api/message" and fault["next"]:
                    mode = fault["next"]
                    fault["next"] = None
                    if mode=="unconfirmed":
                        fault["blinded"] = True
                        allow_stream.clear()
                        for transport in tuple(live_streams):
                            if transport:
                                transport.abort()
                    upstream = await route.fetch(max_retries=0)
                    assert upstream.status==200
                    receipt = await upstream.json()
                    fault["committed"] = receipt["turns"][-1]["id"]
                    await upstream.dispose()
                    await route.abort("connectionreset")
                    response_lost.set()
                    return
                if url.path in {"/api/speak", "/api/speak-batch"}:
                    report["speech"].append(route.request.post_data_json)
                    if url.path.endswith("-batch"):
                        return await route.fulfill(status=404)
                    return await route.fulfill(body=wav, headers={"Content-Type": "audio/wav", "X-MOSS-Voice":"OmniVoice"})
                if url.path in {"/fui/local-weather", "/api/prepare-speech", "/api/prepare-listening",
                                "/api/device-status", "/api/local-weather"}:
                    return await route.fulfill(json={})
                return await route.continue_()
            await context.route("**/*", route_request)
            page = await context.new_page()
            page.set_default_timeout(10000)
            page.on("pageerror", lambda error: report["unexpected"].append("page: " + str(error)))
            page.on("request", lambda request: report["posts"].append(request.post_data_json)
                    if request.method == "POST" and urlsplit(request.url).path == "/api/message" else None)
            await page.goto(base + "/?skipOpening=1&scene=off", wait_until="domcontentloaded")
            await page.wait_for_function("document.body.dataset.backend === 'live'")
            assert await page.locator('script[src*="js/app.js"]').count() == 1
            if not await page.locator("#comms-input").is_visible():
                await page.locator("#comms-drawer-tab").click()
            admin = await stack.enter_async_context(aiohttp.ClientSession(base_url=base, headers={"Origin":base}))
            guest = await stack.enter_async_context(aiohttp.ClientSession(base_url=base, headers={"Origin":base},
                                                                         cookie_jar=aiohttp.CookieJar(unsafe=True)))

            async def api(method, path, payload=None, *, client=admin):
                async with client.request(method,path,json=payload) as r:
                    return r.status, await r.json()

            async def latest_state():
                status, state = await api("GET","/api/state")
                assert status == 200
                return state

            async def send(text):
                await page.locator("#comms-input").fill(text)
                async with page.expect_response(lambda response: urlsplit(response.url).path=="/api/message" and
                                                response.request.method=="POST") as accepted:
                    await page.locator("#comms-send").click()
                resp = await accepted.value
                state = await resp.json()
                assert resp.status == 200, state
                return next(turn for turn in reversed(state["turns"]) if turn["user"] == text)

            async def pending(text):
                n = len(calls)
                posts_at_start = len(report["posts"])
                await page.locator("#comms-input").fill(text)
                await page.locator("#comms-send").click()
                async def started():
                    return calls[n] if len(calls) > n and len(report["posts"])>posts_at_start else None
                call = await until(started, "weather provider entry")
                message = report["posts"][-1]
                turn = read_turn(message["weather_request_id"])
                assert turn["status"] == "delegated" and turn["weather_job"]["status"] == "pending", turn
                assert not call["release"].is_set() and not call["returned"].is_set()
                assert message.get("background_weather") is True and re.fullmatch("[0-9a-f]{32}",message.get("weather_request_id","")), message
                row = page.locator(f'li[data-from="assistant"][data-turn-id="{turn["id"]}"]')
                await expect(row.locator('button[data-cancel-weather]')).to_be_visible()
                return turn, call, row

            async def settled(turn_id, expected):
                async def check():
                    turn = read_turn(turn_id)
                    return turn if turn and turn.get("status")==expected else None
                return await until(check, turn_id+" -> "+expected)

            def marks(events, turn_id):
                return [e["kind"] for e in events if e["id"] == turn_id]

            async def close_fixture():
                allow_ack.set()
                allow_stream.set()
                for call in calls:
                    call["release"].set()
                stopped.set()
                moss._notify()
            stack.push_async_callback(close_fixture)

            first, slow, first_row = await pending(TOKYO)
            request = report["posts"][-1].copy()
            chat = request["chat_id"]
            retry_status, retry = await api("POST","/api/message",request)
            assert retry_status==200 and [t["id"] for t in retry["turns"] if t["user"]==TOKYO]==[first["id"]]
            assert len(calls)==1
            asked_at = perf_counter()
            second = await send(NOW)
            accepted_ms = round((perf_counter()-asked_at)*1000)
            fresh = await settled(second["id"], "replied")
            replied_ms = round((perf_counter()-asked_at)*1000)
            assert fresh["reply"] == ANSWER and not slow["returned"].is_set()
            await expect(page.locator(f'li[data-from="assistant"][data-turn-id="{second["id"]}"]')).to_contain_text(ANSWER)
            await page.wait_for_function("id=>weatherSpeech.some(e=>e.kind==='start'&&e.id===id)",arg=second["id"])
            before = await page.evaluate("weatherSpeech.length")
            slow["release"].set()
            result = await settled(first["id"], "replied")
            await expect(first_row).to_have_attribute("data-weather-status","completed")
            await expect(first_row).to_contain_text("东京")
            assert result["weather"]["period"]=="tomorrow" and result["weather_job"]["status"]=="completed"
            assert read_turn(second["id"])["reply"] == ANSWER
            await page.wait_for_function("id=>weatherSpeech.some(e=>e.kind==='end'&&e.id===id)",arg=second["id"])
            playback = await page.evaluate("n=>weatherSpeech.slice(n)",before)
            assert not marks(playback,first["id"]) and "stop" not in marks(playback,second["id"]), playback
            await page.reload(wait_until="domcontentloaded")
            await page.wait_for_function("document.body.dataset.backend==='live'")
            await expect(first_row).to_have_attribute("data-weather-status","completed")
            await expect(first_row).to_contain_text("东京")
            await asyncio.sleep(.4)
            replay = await page.evaluate("weatherSpeech")
            assert not marks(replay,first["id"]) and not marks(replay,second["id"]), replay
            report["cases"].append({"case":"overlap and retry; separate SQLite rows; late result silent; refresh silent",
                                    "weather_turn":first["id"],"foreground_turn":second["id"],"date":result["weather"]["date"],
                                    "foreground_accept_ms":accepted_ms,"foreground_reply_ms":replied_ms,
                                    "events_during_delivery":playback,"refresh_events":replay})

            older, one, _ = await pending(TOKYO)
            newer, two, _ = await pending(LATER)
            two["release"].set()
            b = await settled(newer["id"], "replied")
            assert not one["returned"].is_set()
            one["release"].set()
            a = await settled(older["id"], "replied")
            assert [a["weather"]["period"], b["weather"]["period"]] == ["tomorrow","day_after_tomorrow"]
            assert a["weather"]["date"] != b["weather"]["date"]
            report["cases"].append({"case":"same city; later date completes first","dates":[a["weather"]["date"],b["weather"]["date"]]})

            cancelled, blocked, card = await pending(TOKYO)
            cancel_body = {"chat_id": chat,"turn_id":cancelled["id"]}
            status, identity = await api("POST","/api/auth/verify",{"code":"QA26"},client=guest)
            assert status==200 and identity["role"]=="C",identity
            _, visitor = await api("GET","/api/state",client=guest)
            assert visitor["chat_id"]!=chat and not any(t["id"]==cancelled["id"] for t in visitor["turns"])
            for client, wrong_chat in ((guest,chat),(admin,visitor["chat_id"])):
                denied, _ = await api("POST","/api/cancel-weather",{**cancel_body,"chat_id":wrong_chat},client=client)
                assert 400 <= denied < 500 and read_turn(cancelled["id"])["status"]=="delegated"
            async with page.expect_response(lambda response:urlsplit(response.url).path=="/api/cancel-weather") as stopped_job:
                await card.locator("button[data-cancel-weather]").click()
            assert (await stopped_job.value).status == 200
            blocked["release"].set()
            await asyncio.wait_for(blocked["returned"].wait(),3)
            ended = await settled(cancelled["id"],"cancelled")
            await expect(card.locator("button[data-cancel-weather]")).to_have_count(0)
            assert ended["weather_job"]["status"]=="cancelled" and not ended.get("weather"), ended
            status, again = await api("POST","/api/message",report["posts"][-1])
            assert status==200
            assert [t["id"] for t in again["turns"] if t["id"]==cancelled["id"]]==[cancelled["id"]]
            assert len(calls)==4 and read_turn(cancelled["id"])["status"]=="cancelled"
            report["cases"].append({"case":"cancel ignores late provider; replay deduplicated; chat/owner isolation",
                                    "turn":cancelled["id"], "calls_total":len(calls)})

            away, last, old_card = await pending(TOKYO)
            status, new_chat = await api("POST","/api/new-chat",{})
            assert status==200 and new_chat["chat_id"]!=chat
            await expect(old_card).to_have_count(0)
            denied,_ = await api("POST","/api/cancel-weather",{"chat_id":new_chat["chat_id"],"turn_id":away["id"]})
            assert 400<=denied<500 and read_turn(away["id"])["status"]=="delegated"
            last["release"].set()
            saved = await settled(away["id"],"replied")
            assert saved["weather"]["period"]=="tomorrow" and not (await latest_state())["turns"]
            status, _ = await api("POST","/api/switch-chat",{"id":chat})
            assert status==200
            await expect(old_card).to_have_attribute("data-weather-status","completed")
            assert not marks(await page.evaluate("weatherSpeech"),away["id"])
            assert read_turn(cancelled["id"])["status"]=="cancelled" and not read_turn(cancelled["id"]).get("weather")
            report["cases"].append({"case":"late result stays in its inactive chat and is silent on reopening",
                                    "turn":away["id"],"original_chat":chat,"other_chat":new_chat["chat_id"]})

            async def drop_post(mode):
                response_lost.clear()
                fault["next"] = mode
                await page.locator("#comms-input").fill(LOST)
                await page.locator("#comms-send").click()
                await asyncio.wait_for(response_lost.wait(),5)
                turn_id = fault["committed"]
                assert read_turn(turn_id)["status"]=="delegated"
                return turn_id

            # Delivered request, lost response. A live authoritative receipt resolves it without another POST.
            before_posts, before_calls = len(report["posts"]), len(calls)
            confirmed = await drop_post("confirmed")
            await expect(page.locator("#comms-input")).to_have_value("")
            assert len(report["posts"])==before_posts+1 and len(calls)==before_calls+1
            calls[-1]["release"].set()
            await settled(confirmed,"replied")
            confirmed_row=page.locator(f'li[data-from="assistant"][data-turn-id="{confirmed}"]')
            await expect(confirmed_row).to_have_attribute("data-weather-status","completed")
            report["cases"].append({"case":"POST reached server; response dropped; authoritative state acknowledged",
                                    "turn":confirmed,"message_posts":1,"provider_calls":1})

            # Lose both the ACK and the SSE socket. While the state fallback is unreachable,
            # a user retries the retained draft. This must reuse the original idempotency key.
            before_posts, before_calls = len(report["posts"]), len(calls)
            await page.wait_for_function("weatherSse.some(e=>e.kind==='open')")
            sse_start=await page.evaluate("weatherSse.length")
            unconfirmed = await drop_post("unconfirmed")
            saved_request = report["posts"][-1]
            assert saved_request["weather_request_id"]==unconfirmed
            await page.wait_for_function("i=>weatherSse.slice(i).some(e=>e.kind==='error')",arg=sse_start)
            await expect(page.locator("#comms-error")).to_be_visible()
            await expect(page.locator("#comms-input")).to_have_value(LOST)
            await page.wait_for_function("document.body.dataset.backend==='live'", timeout=15000)
            await expect(page.locator("#comms-send")).to_be_enabled()
            async with page.expect_response(lambda r:urlsplit(r.url).path=="/api/message") as resent:
                await page.locator("#comms-send").click()
            assert (await resent.value).status==200
            retry_request = report["posts"][-1]
            assert saved_request["weather_request_id"]==retry_request["weather_request_id"]
            assert len(report["posts"])==before_posts+2 and len(calls)==before_calls+1
            await expect(page.locator("#comms-input")).to_have_value("")
            row=page.locator(f'li[data-from="assistant"][data-turn-id="{unconfirmed}"]')
            await expect(row).to_have_attribute("data-weather-status","pending")
            calls[-1]["release"].set()
            await settled(unconfirmed,"replied")
            await expect(row).to_have_attribute("data-weather-status","pending")
            fault["blinded"]=False
            allow_stream.set()
            await expect(row).to_have_attribute("data-weather-status","completed")
            await page.wait_for_function("""([i,id])=>weatherSse.slice(i).some(e=>e.kind==='open') &&
                weatherSse.slice(i).some(e=>e.ids?.some(([tid,s])=>tid===id && s==='replied'))""",arg=[sse_start,unconfirmed])
            await expect(row).to_have_count(1)
            state=await latest_state()
            assert len([t for t in state["turns"] if t["id"]==unconfirmed])==1
            assert fault["reads_rejected"]>0
            report["cases"].append({"case":"lost POST response and TCP/SSE; manual resend; reopened SSE delivers final",
                                    "turn":unconfirmed,"message_posts":2,"provider_calls":1,"blocked_state_reads":fault["reads_rejected"],
                                    "sse":[e["kind"] for e in (await page.evaluate("i=>weatherSse.slice(i)",sse_start))]})

            # A genuine incomplete HTTP exchange: even the headers have not been sent. The app
            # must finish its submit from the authoritative SSE receipt, without a fetch error or retry.
            observed_acks = []
            aborted_requests = []
            def watch_ack(response):
                if urlsplit(response.url).path=="/api/message" and response.request.method=="POST":
                    observed_acks.append(response.request.post_data_json.get("weather_request_id"))
            page.on("response",watch_ack)
            page.on("requestfailed", lambda req: aborted_requests.append((req.post_data_json.get("weather_request_id"),req.failure))
                    if req.method=="POST" and urlsplit(req.url).path=="/api/message" else None)
            start_calls = len(calls)
            stall["next"] = True
            started_at = perf_counter()
            await page.locator("#comms-input").fill(TOKYO)
            await page.locator("#comms-send").click()
            await asyncio.wait_for(handler_committed.wait(),5)
            held = stall["id"]
            assert read_turn(held)["status"]=="delegated" and len(calls)==start_calls+1
            await page.wait_for_function("id=>weatherSse.some(e=>e.ids?.some(([tid,s])=>tid===id&&s==='delegated'))",arg=held)
            await expect(page.locator("#comms-input")).to_have_value("")
            await expect(page.locator("#comms-error")).to_be_hidden()
            submitted = await send(NOW)
            foreground = await settled(submitted["id"],"replied")
            elapsed_ms = round((perf_counter()-started_at)*1000)
            assert foreground["reply"]==ANSWER and held not in observed_acks
            assert not calls[-1]["returned"].is_set() and not allow_ack.is_set()
            calls[-1]["release"].set()
            await settled(held,"replied")
            card = page.locator(f'li[data-from="assistant"][data-turn-id="{held}"]')
            await expect(card).to_have_attribute("data-weather-status","completed")
            typed = "这行草稿应保留"
            await page.locator("#comms-input").fill(typed)
            assert held not in observed_acks
            async def redundant_fetch_aborted():
                return next((failure for tid,failure in aborted_requests if tid==held), None)
            aborted = await until(redundant_fetch_aborted,"SSE releases the redundant HTTP connection")
            allow_ack.set()
            await expect(card).to_have_attribute("data-weather-status","completed")
            await expect(page.locator("#comms-input")).to_have_value(typed)
            await expect(page.locator(f'li[data-from="assistant"][data-turn-id="{foreground["id"]}"]')).to_contain_text(ANSWER)
            assert len(calls)==start_calls+1 and len([t for t in (await latest_state())["turns"] if t["id"]==held])==1
            report["cases"].append({"case":"hanging POST with no headers; SSE frees composer while socket remains pending",
                                    "weather_turn":held,"foreground_turn":foreground["id"],"foreground_saved_ms_from_weather_submit":elapsed_ms,
                                    "provider_calls":1,"redundant_fetch":aborted,"draft_and_completed_rows_preserved":True})
            assert not report["unexpected"], report["unexpected"]
            report["passed"] = True
    finally:
        checking = False
        (folder/"result.json").write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf-8")
        print(folder/"result.json",report["passed"],flush=True)


if __name__ == "__main__":
    asyncio.run(run())
