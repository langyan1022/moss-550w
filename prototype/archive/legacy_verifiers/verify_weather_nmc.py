"""Offline contracts for authoritative NMC weather and independent fallbacks."""

import asyncio
from copy import deepcopy
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import re
from types import SimpleNamespace
from unittest.mock import patch

import aiohttp
from aiohttp import web

from brain import engine, handler_core, weather_flow
from city_catalog import city_catalog, domestic_city_entry, named_domestic_city, selected_city
from everyday import readback_source
from fui_routes import IP_CITY_CACHE_SECONDS, fetch_console_forecast, install_fui, parse_pconline_ip_city
from testkit import safe_free_port
from weather_nmc import (_CACHE, AUTHORITY, SOURCE, fetch_nmc_weather,
                         find_nmc_station, parse_nmc_weather)


def sample_nmc():
    return {
        "code": 0,
        "data": {
            "real": {
                "station": {"code": "Wqsps", "province": "北京市", "city": "北京"},
                "publish_time": "2026-12-03 07:35",
                "weather": {"temperature": 22.5, "feelst": 23.2, "humidity": 66,
                            "rain": 0.3, "info": "多云"},
                "wind": {"speed": 2.5, "direct": "东南风", "power": "3级"},
                "warn": {"issuecontent": "雷电黄色预警", "alert": "雷电预警"},
            },
            "air": {"aqi": 52, "text": "良"},
            "predict": {"detail": [{
                "date": "2026-12-03",
                "day": {"weather": {"info": "多云", "temperature": "26"},
                        "wind": {"direct": "南风", "power": "3级"}},
                "night": {"weather": {"info": "小雨", "temperature": "19"},
                          "wind": {"direct": "北风", "power": "微风"}},
            }]},
        },
    }


def sample_meteo():
    return {
        "source": "Open-Meteo", "latitude": 39.9, "longitude": 116.41,
        "timezone": "Asia/Shanghai", "sampled_at": "2026-12-03T07:30:00+08:00",
        "current": {"temperature": 14, "apparent_temperature": 12, "humidity": 30,
                    "wind_speed": 8, "condition": "晴", "code": 0,
                    "time": "2026-12-03T07:30", "precipitation_probability": 15},
        "days": [{"date": "2026-12-03", "temperature_min": 15,
                  "temperature_max": 27, "precipitation_probability": 20}],
        "hourly": [{"time": "2026-12-03T08:00", "temperature": 21,
                    "precipitation_probability": 15}],
    }


class FakeResponse:
    def __init__(self, payload):
        self.payload = payload

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_):
        return False

    def raise_for_status(self):
        return None

    async def json(self):
        return self.payload


class FakeClient:
    def __init__(self):
        self.urls = []

    def get(self, url, **_):
        self.urls.append(url)
        if url.endswith("/province/all"):
            return FakeResponse([{"code": "ABJ", "name": "北京市"}])
        if url.endswith("/province/ABJ"):
            return FakeResponse([{"code": "fElIR", "city": "海淀", "province": "北京市"}])
        raise AssertionError(url)


class FakeGuangdong(FakeClient):
    def get(self, url, **_):
        self.urls.append(url)
        if url.endswith("/province/all"):
            return FakeResponse([{"code": "AGD", "name": "广东省"}, {"code": "ABJ", "name": "北京市"}])
        if url.endswith("/province/AGD"):
            return FakeResponse([{"code": "AhpEU", "city": "深圳", "province": "广东省"}])
        raise AssertionError(url)


async def test_station_lookup():
    assert (await find_nmc_station("北京市", 39.9, 116.41))["code"] == "Wqsps"
    assert (await find_nmc_station(latitude=39.90, longitude=116.41))["code"] == "Wqsps"
    client = FakeClient()
    _CACHE.clear()
    station = await find_nmc_station("北京市海淀区", 39.98, 116.30, client=client)
    assert station["code"] == "fElIR" and station["city"] == "海淀", station
    assert len(client.urls) == 2, client.urls
    _CACHE.clear()
    guangdong = FakeGuangdong()
    nearest = await find_nmc_station("深圳市南山区", 22.53, 113.93, client=guangdong)
    assert nearest["code"] == "AhpEU" and len(guangdong.urls) == 2, (nearest, guangdong.urls)
    assert await find_nmc_station("北京", 40.7, -74.0) is None
    assert await fetch_nmc_weather(city_name="北京", latitude=40.7, longitude=-74.0) is None


def test_parser():
    parsed = parse_nmc_weather(sample_nmc(), 39.9, 116.41)
    current = parsed["current"]
    assert parsed["source"] == SOURCE and parsed["authority"] == AUTHORITY
    assert current["temperature"] == 22.5 and current["apparent_temperature"] == 23.2
    assert current["humidity"] == 66 and current["wind_speed"] == 9.0
    assert (current["wind_dir"], current["wind_power"]) == ("东南风", "3级")
    assert current["condition"] == "多云" and current["code"] == 2
    assert current["rain"] == 0.3 and current["station_name"] == "北京市北京"
    assert parsed["alert"] == "雷电黄色预警" and parsed["aqi"] == 52 and parsed["aqi_text"] == "良"
    assert parsed["days"][0] == {
        "date": "2026-12-03", "condition": "多云", "condition_day": "多云",
        "condition_night": "小雨", "code": 2, "temperature_min": 19.0,
        "temperature_max": 26.0, "wind": {"day": "南风 3级", "night": "北风 微风"},
    }

    sentinel = deepcopy(sample_nmc())
    real = sentinel["data"]["real"]
    real["weather"].update(temperature=9999, feelst="9999.0", humidity="-", rain="", info="-")
    real["wind"].update(speed="9999", direct="-", power="")
    real["warn"].update(issuecontent="9999", alert="-")
    sentinel["data"]["air"].update(aqi=9999.0, text="-")
    sentinel["data"]["predict"]["detail"][0]["night"]["weather"]["temperature"] = "9999"
    # A sentinel-only observation cannot claim an authoritative current reading.
    assert parse_nmc_weather(sentinel) is None
    sentinel["data"]["real"]["weather"]["temperature"] = 10
    cleaned = parse_nmc_weather(sentinel)
    assert cleaned["current"]["temperature"] == 10
    assert all(cleaned["current"][key] is None for key in
               ("apparent_temperature", "humidity", "wind_speed", "wind_dir", "wind_power", "rain", "condition", "code", "alert", "aqi", "aqi_text"))
    assert cleaned["days"][0]["temperature_min"] is None


def test_city_retry_and_particle_layers():
    city = named_domestic_city("郑州")
    assert city and city["parent"] == "河南省", city
    requested = ("郑州", "合肥", "太原", "南昌", "贵阳", "昆明", "兰州", "银川", "西宁", "呼和浩特", "乌鲁木齐", "拉萨",
                 "海口", "长春", "哈尔滨", "沈阳", "济南", "福州", "南宁", "石家庄", "长沙", "武汉", "成都", "重庆", "西安",
                 "南京", "苏州", "天津", "青岛", "厦门", "大连", "宁波", "无锡", "佛山", "东莞")
    for name in requested:
        matches = [entry for entry in city_catalog()["domestic"]
                   if entry["city"].removesuffix("市") == name and not entry["district"]]
        assert len(matches) == 1 and selected_city(matches[0]["id"]), name
    assert any(selected_city(entry["id"]) and entry["latitude"] == city["latitude"]
               for entry in city_catalog()["domestic"]
               if entry["city"].removesuffix("市") == "郑州" and not entry["district"])
    assert all(weather_flow.WEATHER_RETRY_REPLY.fullmatch(text)
               for text in ("再试试呢", "再试试", "再查查", "再查一下"))
    assert weather_flow.WEATHER_CLARIFICATION_LIFETIME == timedelta(seconds=90)

    styles = Path(__file__).resolve().parent / "fui" / "public" / "styles"
    matrix = (styles / "console-emotion-think.css").read_text(encoding="utf-8")
    stage = (styles / "console.css").read_text(encoding="utf-8")
    def block(css, selector):
        match = re.search(r"(?m)^" + re.escape(selector) + r"\s*\{([^{}]*)\}", css)
        assert match, selector
        return match.group(1)
    assert "z-index: auto" in block(matrix, ".moss-think-matrix")
    assert "z-index: 1" in block(matrix, ".moss-think-matrix__canvas")
    assert "z-index: 6" in block(matrix, ".moss-think-matrix__head")
    assert "z-index: 6" in block(matrix, ".moss-think-matrix__meta")
    assert "z-index: 2" in block(stage, ".moss-stage__canvas")
    assert "translateX(182px)" in stage


async def test_http_ip_city():
    assert IP_CITY_CACHE_SECONDS == 6 * 60 * 60
    entry = domestic_city_entry("郑州市", "河南省")
    assert entry and selected_city(entry["id"]) == entry
    raw = json.dumps({"ip": "192.0.2.17", "city": "郑州市", "pro": "河南省"}, ensure_ascii=False).encode("gb18030")
    city = parse_pconline_ip_city(raw)
    assert city == {"city": "郑州", "province": "河南省", "latitude": entry["latitude"],
                    "longitude": entry["longitude"], "backend_id": entry["id"], "source": "ip"}
    assert "192.0.2.17" not in json.dumps(city)
    for invalid in (b"offline", json.dumps({"city": "郑州", "pro": "错误省"}).encode("gb18030")):
        try:
            parse_pconline_ip_city(invalid)
        except ValueError:
            pass
        else:
            raise AssertionError("Unresolvable IP city was accepted")

    calls = []
    async def resolved():
        calls.append(True)
        return city

    async def failed():
        raise TimeoutError("offline fixture")

    async def route_with(provider, expected):
        app = web.Application()
        install_fui(app, Path(__file__).resolve().parent / "fui" / "public")
        runner = web.AppRunner(app, access_log=None)
        port = safe_free_port()
        try:
            with patch("fui_routes.fetch_local_city", provider):
                await runner.setup()
                await web.TCPSite(runner, "127.0.0.1", port).start()
                async with aiohttp.ClientSession() as client:
                    for _ in range(2):
                        async with client.get(f"http://127.0.0.1:{port}/fui/local-city") as response:
                            assert response.status == expected
                            result = await response.json()
                            if expected == 200:
                                assert result == city
                            else:
                                assert "error" in result
        finally:
            await runner.cleanup()

    await route_with(resolved, 200)
    assert len(calls) == 1, calls
    await route_with(failed, 502)


async def test_failed_weather_retry_with_configured_city():
    selected = domestic_city_entry("郑州", "河南省")
    configured = {"name": "郑州", "kind": "configured", "latitude": selected["latitude"],
                  "longitude": selected["longitude"]}
    offered, changes = weather_flow.weather_result(
        weather_flow.WEATHER_TEMPORARILY_UNAVAILABLE, None, "", "day_after_tomorrow",
        location=configured,
    )
    assert offered == weather_flow.WEATHER_RETRY_OFFER
    assert datetime.fromisoformat(changes["_weather_retry"]["expires_at"]) > datetime.now(timezone.utc) + timedelta(minutes=29)
    previous = {"id": "first", "chat_id": "weather-chat", "user": "查一下后天的天气",
                "reply": offered, "status": "replied", **changes}
    turn = {"id": "retry", "chat_id": "weather-chat", "user": "再试试呢", "status": "thinking",
            "created_at": datetime.now(timezone.utc).isoformat()}
    assert weather_flow.weather_retry_intent(previous, turn) == "retry"
    calls = []
    context = {"city": "郑州", "period": "day_after_tomorrow", "date": "2026-12-05",
               "source": "中国气象局 NMC", "latitude": selected["latitude"],
               "longitude": selected["longitude"], "location_kind": "configured"}

    async def forecast(city, period, *, location=None, previous=None, **_):
        calls.append((city, period, location))
        assert location and location["name"] == "郑州"
        return "郑州后天多云，气温 8 至 16 °C。", context

    class MossStub:
        closing = False
        def __init__(self):
            self.row = turn.copy()
        def _recent_turns(self, *_args, **_kwargs):
            return iter((previous,))
        def chat_owner(self, *_args):
            return "MOSS"
        def _memory_provenance(self, *_args, **_kwargs):
            return {}
        def _memory_current(self, *_args, **_kwargs):
            return True
        def _get(self, *_args):
            return self.row
        def _update(self, row, **changes):
            row.update(changes)
            return row

    moss = MossStub()
    with patch("assistant_brain.get_weather", forecast):
        reply = await engine.answer(moss, turn, SimpleNamespace(cancelled=False), history=[], instructions="",
                                    configured_location=configured)
    assert reply.startswith("郑州后天多云") and "城市" not in reply
    assert calls == [("", "day_after_tomorrow", configured)] and moss.row["weather"]["city"] == "郑州"

    row = {"status": "thinking"}
    calls.clear()
    ctx = SimpleNamespace(
        text="再试试呢", weather_text="再试试呢", earlier=previous, previous_weather=None,
        day_follow=None, short_follow=None, follow_forecast=False, nearby_location=configured,
        location=None, weather_versions={}, used=[], current_row=lambda: row,
        retain_weather_memory=lambda _versions, **changes: row.update(changes),
        lookup_weather=lambda city, period, versions, **kwargs: forecast(city, period, **kwargs),
    )
    tool_reply = await handler_core._h_get_weather(ctx, {"city": "", "period": "current"})
    assert tool_reply.startswith("郑州后天多云") and calls == [("", "day_after_tomorrow", configured)]
    assert row["weather"]["city"] == "郑州"

    private_turn = {"id": "private", "chat_id": "other-chat", "user": "查一下后天的天气", "status": "thinking",
                    "created_at": datetime.now(timezone.utc).isoformat()}
    private_moss = MossStub()
    private_moss.row = private_turn.copy()
    private_moss._recent_turns = lambda *_args, **_kwargs: iter(())
    with patch.object(engine, "ignore_personal_memory", return_value=True):
        private_reply = await engine.answer(private_moss, private_turn, SimpleNamespace(cancelled=False),
                                            history=[], instructions="", configured_location=configured)
    assert "地点" in private_reply and "郑州" not in private_reply
    assert not private_moss.row.get("weather")


async def test_passive_configured_city_context():
    configured = {"name": "郑州", "kind": "configured"}
    row = {}
    captured = []

    async def model_fixture(**request):
        captured.append(request["system"])
        return "你在郑州。"

    class MossStub:
        model_id = "aliyun"
        model_name = "fixture"
        closing = False
        rsi = SimpleNamespace(select_playbook=lambda *_args, **_kwargs: ("", []))

        def _recent_turns(self, *_args, **_kwargs):
            return iter(())

        def chat_owner(self, *_args):
            return "MOSS"

        def _get(self, *_args):
            return row

        def _update(self, current, **changes):
            current.update(changes)
            return current

        def model_client(self):
            return object()

        def failover_candidates(self):
            return []

    with (patch("assistant_brain.run_holo", model_fixture),
          patch.object(engine, "collect_world_model_lines", return_value=[])):
        for index, question in enumerate(("你猜我在哪个城市", "离北京多远", "周末适合去哪玩")):
            turn = {"id": f"city-{index}", "chat_id": "city-guess-chat", "user": question,
                    "status": "thinking", "created_at": datetime.now(timezone.utc).isoformat()}
            row = turn.copy()
            assert not engine.WEATHER_TOPIC.search(question), question
            reply = await engine.answer(MossStub(), turn, SimpleNamespace(cancelled=False),
                                        history=[], instructions="", configured_location=configured)
            assert reply == "你在郑州。"
            assert captured[-1].endswith("\n当前环境位置：用户所在城市为郑州。"), captured[-1]
        turn = {"id": "city-private", "chat_id": "city-guess-chat", "user": "你猜我在哪个城市",
                "status": "thinking", "created_at": datetime.now(timezone.utc).isoformat()}
        row = turn.copy()
        with patch.object(engine, "ignore_personal_memory", return_value=True):
            await engine.answer(MossStub(), turn, SimpleNamespace(cancelled=False),
                                history=[], instructions="", configured_location=configured)
    assert len(captured) == 4 and "当前环境位置" not in captured[-1], captured[-1]


async def test_route_blend():
    official = parse_nmc_weather(sample_nmc(), 39.9, 116.41)

    async def meteo(*_):
        return sample_meteo()

    async def nmc(**_):
        return deepcopy(official)

    with patch("fui_routes._fetch_open_meteo_forecast", meteo), patch("fui_routes.fetch_nmc_weather", nmc):
        blended = await fetch_console_forecast(39.9, 116.41, "北京")
    assert blended["source"] == SOURCE and blended["authority"] == AUTHORITY
    assert blended["current"]["temperature"] == 22.5
    assert blended["current"]["humidity"] == 66
    assert blended["current"]["precipitation_probability"] == 15
    assert blended["current"]["station_name"] == "北京市北京"
    assert blended["aqi"] == 52 and blended["alert"] == "雷电黄色预警"
    assert blended["days"] == sample_meteo()["days"] and blended["hourly"] == sample_meteo()["hourly"]

    async def broken(*_):
        raise TimeoutError("fixture failure")

    with patch("fui_routes._fetch_open_meteo_forecast", broken), patch("fui_routes.fetch_nmc_weather", nmc):
        fallback = await fetch_console_forecast(39.9, 116.41, "北京")
    assert fallback["source"] == SOURCE and fallback["current"]["temperature"] == 22.5
    assert fallback["days"] == official["days"] and fallback["hourly"] == []

    async def no_nmc(**_):
        return None

    with patch("fui_routes._fetch_open_meteo_forecast", meteo), patch("fui_routes.fetch_nmc_weather", no_nmc):
        overseas = await fetch_console_forecast(40.7, -74.0)
    assert overseas["source"] == "Open-Meteo"

    with patch("fui_routes._fetch_open_meteo_forecast", broken), patch("fui_routes.fetch_nmc_weather", no_nmc):
        try:
            await fetch_console_forecast(40.7, -74.0)
        except ValueError:
            pass
        else:
            raise AssertionError("Both providers failed without a service error")


async def test_http_city_query():
    calls = []

    async def fixture(latitude, longitude, city_name=None):
        calls.append((latitude, longitude, city_name))
        return parse_nmc_weather(sample_nmc(), latitude, longitude)

    app = web.Application()
    install_fui(app, Path(__file__).resolve().parent / "fui" / "public")
    runner = web.AppRunner(app, access_log=None)
    port = safe_free_port()
    try:
        with patch("fui_routes.fetch_console_forecast", fixture):
            await runner.setup()
            await web.TCPSite(runner, "127.0.0.1", port).start()
            async with aiohttp.ClientSession() as client:
                async with client.get(f"http://127.0.0.1:{port}/fui/local-weather",
                                      params={"lat": "39.90", "lon": "116.41", "city": "北京"}) as response:
                    assert response.status == 200
                    reading = await response.json()
                    assert reading["source"] == SOURCE and reading["current"]["temperature"] == 22.5
                async with client.get(f"http://127.0.0.1:{port}/fui/local-weather",
                                      params={"lat": "39.90", "lon": "116.41", "city": "海淀区"}) as response:
                    assert response.status == 200
                async with client.get(f"http://127.0.0.1:{port}/fui/local-weather",
                                      params={"lat": "999", "lon": "116.41"}) as response:
                    assert response.status == 400
        assert calls == [(39.9, 116.41, "北京"), (39.9, 116.41, "海淀区")], calls
    finally:
        await runner.cleanup()


def test_verified_readback():
    turn = {"status": "replied", "source": "holo", "holo_tools": ["get_weather"],
            "reply": "北京 22.5 °C。", "weather": {"source": SOURCE, "simple": True,
                                                     "city": "北京", "date": "2026-12-03"}}
    assert readback_source(turn) is turn


async def test_spoken_weather_flow():
    official = parse_nmc_weather(sample_nmc(), 39.9, 116.41)
    place = {"name": "北京", "kind": "city", "latitude": 39.9, "longitude": 116.41}
    raw_open = {"latitude": 39.9, "longitude": 116.41,
                "current": {"time": "2026-12-03T08:00", "temperature_2m": 14,
                            "precipitation": 0, "wind_speed_10m": 8, "weather_code": 0},
                "daily": {"time": ["2026-12-03"], "temperature_2m_min": [15],
                          "temperature_2m_max": [27], "weather_code": [0],
                          "precipitation_probability_max": [10]}}

    class FlowResponse:
        async def __aenter__(self):
            if FlowClient.broken:
                raise TimeoutError("Open-Meteo fixture unavailable")
            return self

        async def __aexit__(self, *_):
            return False

        def raise_for_status(self):
            return None

        async def json(self):
            return raw_open

    class FlowClient:
        broken = False

        def __init__(self, **_):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *_):
            return False

        def get(self, *_args, **_kwargs):
            return FlowResponse()

    async def nmc(**_):
        return deepcopy(official)

    with (patch.object(weather_flow.aiohttp, "ClientSession", FlowClient),
          patch.object(weather_flow, "_REAL_CLIENT_SESSION", FlowClient),
          patch.object(weather_flow, "fetch_nmc_weather", nmc)):
        current_reply, current_context = await weather_flow.fetch_weather("北京", "current", place)
        assert current_context["source"] == SOURCE and current_context["authority"] == AUTHORITY
        assert current_context["temperature"] == 22.5 and current_context["humidity"] == 66
        assert current_context["official_alert"] == "雷电黄色预警" and current_context["aqi"] == 52
        assert all(text in current_reply for text in ("气温 22.5 °C", "湿度 66", "空气质量指数 52", "雷电黄色预警")), current_reply
        FlowClient.broken = True
        forecast_reply, forecast_context = await weather_flow.fetch_weather("北京", "today", place)
        assert forecast_context["source"] == SOURCE and forecast_context["authority"] == AUTHORITY
        assert forecast_context["temperature_min"] == 19 and forecast_context["temperature_max"] == 26
        assert "2026-12-03" in forecast_reply and "雷电黄色预警" in forecast_reply


async def run():
    await test_station_lookup()
    test_parser()
    test_city_retry_and_particle_layers()
    await test_http_ip_city()
    await test_failed_weather_retry_with_configured_city()
    await test_passive_configured_city_context()
    await test_route_blend()
    await test_http_city_query()
    test_verified_readback()
    await test_spoken_weather_flow()
    print("verify_weather_nmc: PASS (station, parser, city/IP route, retry, configured-city prompt, particle layers, fallback, readback, spoken flow)")


if __name__ == "__main__":
    asyncio.run(run())
