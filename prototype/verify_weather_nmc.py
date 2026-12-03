"""Offline contracts for authoritative NMC weather and independent fallbacks."""

import asyncio
from copy import deepcopy
from pathlib import Path
from unittest.mock import patch

import aiohttp
from aiohttp import web

from brain import weather_flow
from everyday import readback_source
from fui_routes import fetch_console_forecast, install_fui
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
    await test_route_blend()
    await test_http_city_query()
    test_verified_readback()
    await test_spoken_weather_flow()
    print("verify_weather_nmc: PASS (station, sentinels, parser, HTTP route, fallback, readback, spoken flow)")


if __name__ == "__main__":
    asyncio.run(run())
