import asyncio
import json
from math import isfinite
from time import monotonic

import aiohttp
from aiohttp import web

from city_catalog import domestic_city_entry
from weather_current import CACHE_CELLS, CACHE_SECONDS, CURRENT_FIELDS, FORECAST_URL, describe_current
from weather_nmc import fetch_nmc_weather


DAILY_FIELDS = {"code": "weather_code", "temperature_min": "temperature_2m_min",
                "temperature_max": "temperature_2m_max", "precipitation_probability": "precipitation_probability_max",
                "wind_speed": "wind_speed_10m_max"}
HOURLY_FIELDS = {"code": "weather_code", "temperature": "temperature_2m",
                 "precipitation_probability": "precipitation_probability", "wind_speed": "wind_speed_10m"}
IP_CITY_URL = "https://whois.pconline.com.cn/ipJson.jsp?json=true"
IP_CITY_CACHE_SECONDS = 6 * 60 * 60


def parse_pconline_ip_city(payload: bytes):
    """Read a PConline city without retaining or returning its IP address."""
    try:
        record = json.loads(payload.decode("gb18030", errors="replace"))
    except (UnicodeError, ValueError, TypeError) as exc:
        raise ValueError("无法解析 IP 城市。") from exc
    if not isinstance(record, dict):
        raise ValueError("无法解析 IP 城市。")
    entry = domestic_city_entry(record.get("city"), record.get("pro"))
    if entry is None:
        raise ValueError("无法识别 IP 城市。")
    return {"city": entry["city"].removesuffix("市"), "province": entry["province"],
            "latitude": entry["latitude"], "longitude": entry["longitude"],
            "backend_id": entry["id"], "source": "ip"}


async def fetch_local_city():
    async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=4), trust_env=True) as client:
        async with client.get(IP_CITY_URL, allow_redirects=False) as response:
            response.raise_for_status()
            return parse_pconline_ip_city(await response.read())


def forecast_rows(series, time_key, fields):
    def value(field, index):
        items = series.get(field, [])
        return items[index] if index < len(items) else None

    return [{time_key: stamp, **{key: value(field, index) for key, field in fields.items()}}
            for index, stamp in enumerate(series.get("time", []))]


async def _fetch_open_meteo_forecast(latitude, longitude):
    params = {"latitude": str(latitude), "longitude": str(longitude), "timezone": "auto", "forecast_days": "3",
              "current": ",".join([*CURRENT_FIELDS.values(), "weather_code", "precipitation"]),
              "daily": ",".join(DAILY_FIELDS.values()), "hourly": ",".join(HOURLY_FIELDS.values())}
    async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=8), trust_env=True) as client:
        async with client.get(FORECAST_URL, params=params, allow_redirects=False) as response:
            response.raise_for_status()
            raw = await response.json()

    reading = describe_current(raw, latitude, longitude)
    current = raw["current"]
    days = forecast_rows(raw.get("daily", {}), "date", DAILY_FIELDS)
    hourly = [row for row in forecast_rows(raw.get("hourly", {}), "time", HOURLY_FIELDS)
              if row["time"] >= current["time"]][:12]
    probability = (hourly or days or [{}])[0].get("precipitation_probability")
    return {"source": "Open-Meteo", "latitude": latitude, "longitude": longitude,
            "timezone": reading["time_zone"], "sampled_at": reading["sampled_at"],
            "current": {**{key: reading.get(key) for key in (*CURRENT_FIELDS, "code", "condition")},
                        "time": current["time"], "precipitation": current.get("precipitation"),
                        "precipitation_probability": probability}, "days": days, "hourly": hourly}


async def fetch_console_forecast(latitude, longitude, city_name=None):
    meteo, official = await asyncio.gather(
        _fetch_open_meteo_forecast(latitude, longitude),
        fetch_nmc_weather(city_name=city_name, latitude=latitude, longitude=longitude),
        return_exceptions=True,
    )
    if isinstance(meteo, BaseException):
        meteo = None
    if isinstance(official, BaseException):
        official = None
    if official and isinstance(official.get("current"), dict):
        current = official["current"]
        result = meteo or {"latitude": latitude, "longitude": longitude, "timezone": "Asia/Shanghai",
                           "sampled_at": current.get("publish_time"), "current": {},
                           "days": official.get("days") or [], "hourly": []}
        result["current"] = {**result["current"], **{key: value for key, value in current.items() if value is not None}}
        if not meteo and official.get("days"):
            for key in ("condition", "code"):
                if result["current"].get(key) is None and official["days"][0].get(key) is not None:
                    result["current"][key] = official["days"][0][key]
                    result["current"]["condition_source"] = "daily_forecast"
        if current.get("publish_time"):
            result["current"]["time"] = current["publish_time"].replace(" ", "T")
            result["sampled_at"] = current["publish_time"]
        if current.get("rain") is not None:
            result["current"]["precipitation"] = current["rain"]
        result.update(source="中国气象局 NMC", authority="中国气象局中央气象台",
                      alert=official.get("alert"), aqi=official.get("aqi"),
                      aqi_text=official.get("aqi_text"))
        return result
    if meteo:
        return meteo
    raise ValueError("天气服务暂时无法读取。")


def install_fui(app, public):
    cache = {}
    ip_cache = (0, None)
    ip_lock = asyncio.Lock()

    async def local_city(request):
        nonlocal ip_cache
        async with ip_lock:
            expires, city = ip_cache
            if expires <= monotonic():
                try:
                    city = await fetch_local_city()
                except (aiohttp.ClientError, TimeoutError, OSError, ValueError, TypeError):
                    return web.json_response({"error": "本地城市暂时无法识别。"}, status=502)
                ip_cache = (monotonic() + IP_CITY_CACHE_SECONDS, city)
        return web.json_response(city, headers={"Cache-Control": "no-store"})

    async def weather(request):
        try:
            lat, lon = (float(request.query[axis]) for axis in ("lat", "lon"))
            if not isfinite(lat) or not isfinite(lon) or abs(lat) > 90 or abs(lon) > 180:
                raise ValueError
        except (KeyError, ValueError):
            return web.json_response({"error": "无效的经纬度。"}, status=400)
        city = (request.query.get("city") or "").strip()[:80]
        cell = (round(lat, 2), round(lon, 2), city)
        expires, reading = cache.get(cell, (0, None))
        if expires <= monotonic():
            try:
                reading = await fetch_console_forecast(*cell)
            except (aiohttp.ClientError, TimeoutError, ValueError, TypeError, KeyError, OverflowError):
                return web.json_response({"error": "当前位置天气暂时无法读取。"}, status=502)
            if len(cache) >= CACHE_CELLS:
                cache.pop(next(iter(cache)))
            cache[cell] = (monotonic() + CACHE_SECONDS, reading)
        return web.json_response(reading, headers={"Cache-Control": "no-store"})

    async def portrait_model(request):
        return web.FileResponse(public / "vendor/models/selfie_segmenter.tflite",
                                headers={"Cache-Control": "public, max-age=86400"})

    async def web_manifest(request):
        return web.FileResponse(
            public / "manifest.webmanifest",
            headers={"Content-Type": "application/manifest+json; charset=utf-8", "Cache-Control": "no-cache"},
        )

    async def service_worker(request):
        return web.FileResponse(
            public / "sw.js",
            headers={
                "Content-Type": "application/javascript; charset=utf-8",
                "Service-Worker-Allowed": "/",
                "Cache-Control": "no-cache",
            },
        )

    app.add_routes([web.get("/fui/local-city", local_city), web.get("/fui/local-weather", weather),
                    web.get("/fui/model/selfie_segmenter.tflite", portrait_model),
                    web.get("/manifest.webmanifest", web_manifest), web.get("/sw.js", service_worker),
                    *(web.static(f"/{name}", public / name) for name in ("js", "styles", "vendor"))])
