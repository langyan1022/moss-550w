"""Run named-city forecasts independently of the active desktop conversation slot."""
import asyncio
from dataclasses import dataclass
from functools import cache
import logging
import re
from time import monotonic

from brain.prompts import DAY_FOLLOWUP
from brain.registry import ab
from brain.weather_flow import WEATHER_TEMPORARILY_UNAVAILABLE, get_weather, weather_result
from city_catalog import city_catalog
from colloquial_zh import normalize_weather_erhua
from memory_store import now
from weather_forecast import forecast_focus
from weather_location import (BROWSER_REFERENCE, LOCATION_REFERENCE, NO_LOOKUP, OUTSIDE_FORECAST_DAY,
                              forecast_details, period_from, place_text)
from weather_places import district_matches, known_city


class WeatherJobLimit(RuntimeError):
    pass


@dataclass(frozen=True)
class Forecast:
    city: str
    period: str
    part: str | None = None
    focus: tuple[str, ...] = ()

    def record(self):
        return {"kind": "weather", "status": "pending", "city": self.city, "period": self.period,
                "part_of_day": self.part, "focus": list(self.focus)}


_CITY_EDIT = re.compile(r"(?:换成|换到|改成|改查|那(?:么)?)([\u3400-\u9fff]{2,12}?)(?:的呢|呢|怎么样|如何)?")


@cache
def _catalog_city_names():
    return {row["city"].removesuffix("特别行政区") for group in city_catalog().values() for row in group}


def _explicit_place(name):
    if not name:
        return False
    districts = district_matches(name)
    if len(districts) > 1 or (not name.endswith(("市", "区", "县", "旗")) and len(district_matches(name + "区")) > 1):
        return False
    return bool(districts or known_city(name) or name in _catalog_city_names())


def _named_forecast(text):
    name, part, _ = forecast_details(text)
    if not name:
        # The international picker also supplies recognized place names. Preserve
        # ordinary foreground disambiguation for free text outside both catalogs.
        candidate = re.sub(r"^那(?:么)?", "", text)
        name = place_text(candidate.replace(part, "", 1) if part else candidate)
    if not _explicit_place(name):
        return None
    focus = tuple(forecast_focus(text))
    period = period_from(text, "today" if part or focus else "current")
    return Forecast(name, period, part, focus)


def identify_forecast(text, prior):
    text = normalize_weather_erhua(text.strip()).strip("。！？!? ")
    if (not text or NO_LOOKUP.search(text) or OUTSIDE_FORECAST_DAY.search(text)
            or BROWSER_REFERENCE.search(text) or LOCATION_REFERENCE.search(text)):
        return None
    named = _named_forecast(text)
    if named:
        return named
    day = DAY_FOLLOWUP.fullmatch(text)
    city = _CITY_EDIT.fullmatch(text)
    if not day and not city:
        return None
    if not prior or prior.get("weather_choices") or prior.get("status") not in ("delegated", "replied"):
        return None
    job = prior.get("weather_job")
    if job and job["status"] in ("pending", "completed"):
        anchor = Forecast(job["city"], job["period"], job.get("part_of_day"), tuple(job.get("focus", ())))
    elif prior.get("weather") and not prior.get("_weather_memory_versions"):
        # Inherit only a city explicitly supplied by the user, never a saved or GPS location.
        anchor = _named_forecast(prior["user"])
    else:
        return None
    if anchor is None:
        return None
    if day:
        return Forecast(anchor.city, period_from(text, anchor.period), anchor.part, anchor.focus)
    name = city[1]
    if _explicit_place(name):
        return Forecast(name, anchor.period, anchor.part, anchor.focus)
    return None


class DesktopWeatherJobs:
    def __init__(self, moss):
        self.moss = moss
        self.running = {}

    def replay(self, turn_id, chat_id, user):
        if not re.fullmatch(r"[0-9a-f]{32}", turn_id):
            raise ValueError("天气请求编号必须是 32 位小写十六进制。")
        try:
            turn = self.moss._get(turn_id)
        except ValueError:
            return False
        if turn.get("chat_id") == chat_id and turn.get("weather_job") and turn["user"] == user:
            return True
        raise ValueError("天气请求编号与本轮内容不匹配。")

    def start(self, turn, forecast):
        # The standalone service has one asyncio loop. No yield between reservation and insertion.
        key = (turn["chat_id"], turn["id"])
        if key in self.running:
            raise ValueError("这轮天气查询仍在结束。")
        if len(self.running) >= 4:
            raise WeatherJobLimit("正在查询的天气任务已满，请稍后重试。")
        turn.update(source="holo", status="delegated", weather_job=forecast.record())
        with self.moss.db:
            self.moss._insert_turn(turn)
        task = asyncio.create_task(self._run(key, forecast))
        self.running[key] = task
        task.add_done_callback(lambda _: self.running.pop(key, None))
        self.moss._notify(self.moss.chat_owner(turn["chat_id"]))

    def finish(self, key, status, job_status, **changes):
        chat_id, tid = key
        with self.moss._db_lock:
            try:
                turn = self.moss._get(tid)
            except ValueError:
                # The operator or chat can be removed while the forecast is in flight.
                return
            if (turn["chat_id"] != chat_id or turn["status"] != "delegated"
                    or (turn.get("weather_job") or {}).get("status") != "pending"):
                return
            latest = self.moss.db.execute("SELECT id FROM turns WHERE chat_id=? ORDER BY rowid DESC LIMIT 1",
                                          (chat_id,)).fetchone()
            job = {**turn["weather_job"], "status": job_status, "late": latest[0] != tid}
            self.moss._update(turn, status=status, weather_job=job, **changes)

    async def _run(self, key, forecast):
        start = monotonic()
        try:
            try:
                async with asyncio.timeout(25):
                    reply, context = await ab("get_weather", get_weather)(
                        forecast.city, forecast.period, part_of_day=forecast.part, question="、".join(forecast.focus))
            except TimeoutError:
                reply, context = WEATHER_TEMPORARILY_UNAVAILABLE, None
            elapsed = round((monotonic() - start) * 1000, 1)
            reply, data = weather_result(reply, context, forecast.city, forecast.period,
                                         part_of_day=forecast.part, focus=forecast.focus)
            if context is None:
                self.finish(key, "error", "failed", error=reply, reply_ms=elapsed, **data)
                return
            self.finish(key, "replied", "completed", reply=reply, replied_at=now(), reply_ms=elapsed,
                        holo_tools=["get_weather"], **data)
        except Exception:
            logging.getLogger(__name__).exception("Weather query failed for turn %s", key[1])
            self.finish(key, "error", "failed", error="天气查询未完成，请稍后重试。")

    def cancel(self, tid, chat_id, owner):
        self.moss.require_chat_owner(chat_id, owner)
        try:
            turn = self.moss._get(tid)
        except ValueError as exc:
            raise KeyError("在这段对话中没有找到天气查询。") from exc
        if turn["chat_id"] != chat_id or not turn.get("weather_job"):
            raise KeyError("在这段对话中没有找到天气查询。")
        if turn["weather_job"]["status"] == "pending":
            key = (chat_id, tid)
            self.finish(key, "cancelled", "cancelled")
            task = self.running.get(key)
            if task:
                task.cancel()
        return tid

    async def close(self):
        tasks = tuple(self.running.items())
        for key, task in tasks:
            self.finish(key, "error", "failed", error="服务已退出，这次天气查询已中断。")
            task.cancel()
        await asyncio.gather(*(task for _, task in tasks), return_exceptions=True)
