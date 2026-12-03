"""Central Meteorological Observatory observations and station lookup.

NMC's public province catalogue is cached for a day; each station observation is
cached for ten minutes. No API key or persistent location data is needed.
"""

from __future__ import annotations

import asyncio
from math import asin, cos, isfinite, radians, sin, sqrt
from time import monotonic

import aiohttp


SOURCE = "中国气象局 NMC"
AUTHORITY = "中国气象局中央气象台"
BASE = "https://www.nmc.cn/rest"
PROVINCE_TTL = 24 * 60 * 60
WEATHER_TTL = 10 * 60
MAX_STATION_DISTANCE_KM = 45

# (latitude, longitude, NMC station code, city, province)
MAJOR_STATIONS = (
    (39.90, 116.41, "Wqsps", "北京", "北京市"),
    (39.13, 117.20, "yqSjH", "天津", "天津市"),
    (31.23, 121.47, "WwcJd", "上海", "上海市"),
    (29.56, 106.55, "UkfaS", "重庆", "重庆市"),
    (23.13, 113.27, "DwzZf", "广州", "广东省"),
    (22.54, 114.06, "AhpEU", "深圳", "广东省"),
    (32.06, 118.80, "CxOWZ", "南京", "江苏省"),
    (31.30, 120.59, "lqYjK", "苏州", "江苏省"),
    (30.27, 120.15, "HIieJ", "杭州", "浙江省"),
    (30.57, 104.07, "yGYHR", "成都", "四川省"),
    (30.59, 114.31, "bSpCz", "武汉", "湖北省"),
    (28.23, 112.94, "sgkrL", "长沙", "湖南省"),
    (36.07, 120.38, "Jrsbf", "青岛", "山东省"),
    (36.65, 117.12, "VITKz", "济南", "山东省"),
    (34.75, 113.63, "YVItN", "郑州", "河南省"),
    (34.34, 108.94, "RfjCI", "西安", "陕西省"),
    (24.48, 118.09, "gDCDS", "厦门", "福建省"),
    (26.08, 119.30, "djeOy", "福州", "福建省"),
    (41.81, 123.43, "xasvS", "沈阳", "辽宁省"),
    (43.82, 125.32, "mxFBj", "长春", "吉林省"),
    (45.76, 126.64, "pzXOG", "哈尔滨", "黑龙江省"),
    (38.04, 114.51, "uJQqI", "石家庄", "河北省"),
    (37.87, 112.55, "jmHMK", "太原", "山西省"),
    (31.82, 117.23, "xqcji", "合肥", "安徽省"),
    (28.68, 115.86, "JmxCz", "南昌", "江西省"),
    (20.04, 110.20, "vmEKa", "海口", "海南省"),
    (22.82, 108.37, "dvHfb", "南宁", "广西壮族自治区"),
    (26.65, 106.63, "SKMHP", "贵阳", "贵州省"),
    (25.04, 102.71, "IayMy", "昆明", "云南省"),
    (36.06, 103.83, "ARkZA", "兰州", "甘肃省"),
    (43.83, 87.62, "lIPam", "乌鲁木齐", "新疆维吾尔自治区"),
)

_CACHE: dict[str, tuple[float, object]] = {}
_EMPTY = {"", "-", "9999", "9999.0"}


def _clean(value):
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, str):
        value = value.strip()
        return None if value in _EMPTY else value
    if isinstance(value, (int, float)):
        return None if not isfinite(value) or value == 9999 else value
    return None


def _number(value):
    value = _clean(value)
    if value is None:
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if isfinite(number) and number != 9999 else None


def _name(value):
    return str(value or "").strip().replace(" ", "").removesuffix("市").removesuffix("区").removesuffix("县").removesuffix("旗")


def _in_china(latitude, longitude):
    if latitude is None or longitude is None:
        return True
    try:
        lat, lon = float(latitude), float(longitude)
    except (TypeError, ValueError):
        return False
    return isfinite(lat) and isfinite(lon) and 18 <= lat <= 54 and 73 <= lon <= 136


def _distance_km(a_lat, a_lon, b_lat, b_lon):
    dlat, dlon = radians(b_lat - a_lat), radians(b_lon - a_lon)
    arc = sin(dlat / 2) ** 2 + cos(radians(a_lat)) * cos(radians(b_lat)) * sin(dlon / 2) ** 2
    return 12742 * asin(min(1, sqrt(arc)))


def _built_in(row):
    lat, lon, code, city, province = row
    return {"code": code, "city": city, "province": province, "latitude": lat, "longitude": lon}


def _nearby(latitude, longitude):
    if latitude is None or longitude is None:
        return None
    try:
        lat, lon = float(latitude), float(longitude)
    except (TypeError, ValueError):
        return None
    row = min(MAJOR_STATIONS, key=lambda item: _distance_km(lat, lon, item[0], item[1]))
    return _built_in(row) if _distance_km(lat, lon, row[0], row[1]) <= MAX_STATION_DISTANCE_KM else None


async def _get_json(client, url, ttl):
    entry = _CACHE.get(url)
    if entry and entry[0] > monotonic():
        return entry[1]
    async with client.get(url, allow_redirects=False) as response:
        response.raise_for_status()
        payload = await response.json()
    _CACHE[url] = (monotonic() + ttl, payload)
    return payload


async def _find_station(city_name, latitude, longitude, client):
    query = _name(city_name)
    nearest = _nearby(latitude, longitude)
    if query:
        for row in MAJOR_STATIONS:
            if query == _name(row[3]):
                return _built_in(row)
        provinces = await _get_json(client, f"{BASE}/province/all", PROVINCE_TTL)
        if not isinstance(provinces, list):
            return nearest
        prioritized = [province for province in provinces if isinstance(province, dict) and
                       (query.startswith(_name(province.get("name"))) or
                        (nearest and province.get("name") == nearest["province"]))]
        remaining = [province for province in provinces if isinstance(province, dict) and province not in prioritized]
        for index, batch in enumerate((prioritized, remaining)):
            if not batch:
                continue
            lists = await asyncio.gather(*(_get_json(client, f"{BASE}/province/{province['code']}", PROVINCE_TTL)
                                           for province in batch if province.get("code")), return_exceptions=True)
            matches = [station for listing in lists if isinstance(listing, list)
                       for station in listing if isinstance(station, dict) and station.get("code")
                       and (query == _name(station.get("city")) or
                            query.endswith(_name(station.get("city"))) and len(_name(station.get("city"))) >= 2)]
            if matches:
                matched = matches[0]
                return {"code": matched["code"], "city": matched.get("city"),
                        "province": matched.get("province"), "latitude": latitude, "longitude": longitude}
            if index == 0 and nearest:
                return nearest
    return nearest


async def find_nmc_station(city_name=None, latitude=None, longitude=None, *, client=None):
    """Resolve a NMC station by city/district name or a nearby known point."""
    if not _in_china(latitude, longitude):
        return None
    try:
        if client is not None:
            return await _find_station(city_name, latitude, longitude, client)
        async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=5), trust_env=True) as session:
            return await _find_station(city_name, latitude, longitude, session)
    except (aiohttp.ClientError, TimeoutError, ValueError, TypeError, KeyError, OSError):
        return _nearby(latitude, longitude)


_WMO = {
    "晴": 0, "多云": 2, "阴": 3, "雾": 45, "浓雾": 48, "霾": 45,
    "阵雨": 80, "雷阵雨": 95, "小雨": 61, "中雨": 63, "大雨": 65,
    "暴雨": 65, "大暴雨": 82, "特大暴雨": 82, "冻雨": 66,
    "雨夹雪": 68, "阵雪": 85, "小雪": 71, "中雪": 73,
    "大雪": 75, "暴雪": 86, "沙尘暴": 45, "扬沙": 45, "浮尘": 45,
}


def _weather_code(condition):
    if not condition:
        return None
    if condition in _WMO:
        return _WMO[condition]
    for key in ("雷阵雨", "雨夹雪", "暴雪", "暴雨", "阵雪", "阵雨", "大雪", "中雪", "小雪", "大雨", "中雨", "小雨", "多云", "晴", "阴", "雾", "霾"):
        if key in condition:
            return _WMO[key]
    return None


def _wind(part):
    wind = part.get("wind") if isinstance(part, dict) else None
    if not isinstance(wind, dict):
        return None
    bits = [_clean(wind.get(key)) for key in ("direct", "power")]
    return " ".join(str(bit) for bit in bits if bit is not None) or None


def parse_nmc_weather(raw_json, latitude=None, longitude=None):
    """Normalize official real-time readings and forecast, excluding sentinels."""
    if not isinstance(raw_json, dict) or raw_json.get("code") not in (None, 0):
        return None
    data = raw_json.get("data")
    if not isinstance(data, dict):
        return None
    real, predict, air = (data.get(key) if isinstance(data.get(key), dict) else {} for key in ("real", "predict", "air"))
    weather = real.get("weather") if isinstance(real.get("weather"), dict) else {}
    wind = real.get("wind") if isinstance(real.get("wind"), dict) else {}
    station = real.get("station") if isinstance(real.get("station"), dict) else {}
    warn = real.get("warn") if isinstance(real.get("warn"), dict) else {}
    condition = _clean(weather.get("info"))
    speed = _number(wind.get("speed"))
    alert = _clean(warn.get("issuecontent")) or _clean(warn.get("alert"))
    aqi = _number(air.get("aqi"))
    aqi = int(aqi) if aqi is not None and aqi.is_integer() else aqi
    aqi_text = _clean(air.get("text"))
    station_name = "".join(str(part) for part in (_clean(station.get("province")), _clean(station.get("city"))) if part)
    current = {
        "temperature": _number(weather.get("temperature")),
        "apparent_temperature": _number(weather.get("feelst")),
        "humidity": _number(weather.get("humidity")),
        "wind_speed": round(speed * 3.6, 1) if speed is not None else None,
        "wind_dir": _clean(wind.get("direct")), "wind_power": _clean(wind.get("power")),
        "condition": condition, "code": _weather_code(condition),
        "rain": _number(weather.get("rain")),
        "publish_time": _clean(real.get("publish_time")),
        "station_name": station_name or None,
        "alert": alert, "aqi": aqi, "aqi_text": aqi_text,
    }
    days = []
    for detail in predict.get("detail") or []:
        if not isinstance(detail, dict):
            continue
        day = detail.get("day") if isinstance(detail.get("day"), dict) else {}
        night = detail.get("night") if isinstance(detail.get("night"), dict) else {}
        day_weather = day.get("weather") if isinstance(day.get("weather"), dict) else {}
        night_weather = night.get("weather") if isinstance(night.get("weather"), dict) else {}
        day_condition = _clean(day_weather.get("info"))
        night_condition = _clean(night_weather.get("info"))
        days.append({
            "date": _clean(detail.get("date")),
            "condition": day_condition or night_condition,
            "condition_day": day_condition, "condition_night": night_condition,
            "code": _weather_code(day_condition or night_condition),
            "temperature_min": _number(night_weather.get("temperature")),
            "temperature_max": _number(day_weather.get("temperature")),
            "wind": {"day": _wind(day), "night": _wind(night)},
        })
    if not any(current.get(key) is not None for key in ("temperature", "humidity", "wind_speed", "condition")):
        return None
    return {"source": SOURCE, "authority": AUTHORITY, "latitude": latitude, "longitude": longitude,
            "current": current, "alert": alert, "aqi": aqi, "aqi_text": aqi_text, "days": days}


async def fetch_nmc_weather(*, city_name=None, latitude=None, longitude=None, timeout=5.0):
    """Read NMC weather, returning None for misses and provider failures."""
    if not _in_china(latitude, longitude):
        return None
    try:
        async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=timeout), trust_env=True) as client:
            station = await find_nmc_station(city_name, latitude, longitude, client=client)
            if not station:
                return None
            raw = await _get_json(client, f"{BASE}/weather?stationid={station['code']}", WEATHER_TTL)
            parsed = parse_nmc_weather(raw, latitude, longitude)
            if parsed and not parsed["current"].get("station_name"):
                parsed["current"]["station_name"] = f"{station['province']}{station['city']}"
            return parsed
    except (aiohttp.ClientError, TimeoutError, ValueError, TypeError, KeyError, OSError):
        return None
