"""Unified asynchronous turn delegation for weather, web search, and news headlines."""
from __future__ import annotations

import asyncio
from dataclasses import dataclass
from functools import cache
import logging
import re
import sys
from time import monotonic

from assistant_timers import COMPOUND_OTHER_ACTION
from brain.prompts import DAY_FOLLOWUP
from brain import weather_flow as _weather_flow_mod
from brain import web_tools as _web_tools_mod
from brain.weather_flow import WEATHER_TEMPORARILY_UNAVAILABLE, get_weather, weather_result
from brain.web_tools import run_news_headlines, run_web_search
from city_catalog import city_catalog
from cognitive_utils import redact_secrets
from colloquial_zh import normalize_weather_erhua
from media_chat import NEGATION, QUESTION, classify as classify_media
from memory_store import now
from online_music import parse_online_music_request
from weather_forecast import forecast_focus
from weather_location import (
    BROWSER_REFERENCE,
    LOCATION_REFERENCE,
    NO_LOOKUP,
    OUTSIDE_FORECAST_DAY,
    forecast_details,
    period_from,
    place_text,
)
from weather_places import district_matches, known_city


MAX_CONCURRENT_JOBS = 4
JOB_TIMEOUT_SECONDS = 25

_ORIG_GET_WEATHER = get_weather
_ORIG_WEB_SEARCH = run_web_search
_ORIG_NEWS_HEADLINES = run_news_headlines

_PERIOD_LABELS = {
    "current": "",
    "today": "今天",
    "tomorrow": "明天",
    "day_after_tomorrow": "后天",
    "three_days": "三天",
}
_NEWS_CATEGORY_LABELS = {
    "china": "国内要闻",
    "scroll": "即时滚动新闻",
    "world": "国际要闻",
    "finance": "财经要闻",
    "tech": "科技数码资讯",
    "hot": "今日热点热搜榜",
}
_CN_NUM = {"一": 1, "二": 2, "两": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9, "十": 10}


class DelegatedJobLimit(RuntimeError):
    pass


WeatherJobLimit = DelegatedJobLimit


def _weather_label(city: str, period: str, part: str | None = None) -> str:
    label = f"{city}{_PERIOD_LABELS.get(period, '')}{part or ''}".strip()
    return redact_secrets(label or city)[:24]


def _short_label(text: str, limit: int = 24) -> str:
    clean = " ".join(redact_secrets(text).split())
    if len(clean) <= limit:
        return clean
    return clean[: max(1, limit - 1)] + "…"


@dataclass(frozen=True)
class Forecast:
    city: str
    period: str
    part: str | None = None
    focus: tuple[str, ...] = ()
    kind: str = "weather"

    def record(self):
        return {
            "kind": "weather",
            "status": "pending",
            "city": self.city,
            "period": self.period,
            "part_of_day": self.part,
            "focus": list(self.focus),
        }

    def delegated_record(self):
        return {
            "kind": "weather",
            "status": "pending",
            "label": _weather_label(self.city, self.period, self.part),
            "late": False,
        }


@dataclass(frozen=True)
class WebSearchJob:
    query: str
    label: str = ""
    kind: str = "web_search"

    def delegated_record(self):
        return {
            "kind": "web_search",
            "status": "pending",
            "label": _short_label(self.label or self.query),
            "query": self.query,
            "late": False,
        }


@dataclass(frozen=True)
class NewsJob:
    category: str = "china"
    count: int = 5
    label: str = ""
    kind: str = "news"

    def delegated_record(self):
        return {
            "kind": "news",
            "status": "pending",
            "label": _short_label(self.label or _NEWS_CATEGORY_LABELS.get(self.category, "实时新闻")),
            "category": self.category,
            "count": self.count,
            "late": False,
        }


DelegatedSpec = Forecast | WebSearchJob | NewsJob

_CITY_EDIT = re.compile(r"(?:换成|换到|改成|改查|那(?:么)?)([\u3400-\u9fff]{2,12}?)(?:的呢|呢|怎么样|如何)?")

_COMPOUND_CLAUSE = re.compile(
    r"顺便|顺带|并且|而且|另外|同时|然后|接着|再帮我|再给我|"
    r"并(?:帮|给|把|发|写|存|记|定|翻译|整理|总结|分析|对比|比较|提醒|播放|打开|查|搜|看)"
)
_CAPABILITY_OR_SYNTHESIS = re.compile(
    r"^(?:你)?(?:能|可以|会|支持)(?:不能|不可以|不会|不支持)?|^(?:如果|假如|要是)|"
    r"翻译(?:成|为)?|写一篇|写成|生成|改写|润色|对比|比较|分析(?:一下)?|帮我决定|推荐我|"
    r"总结成|整理成|发给|记到|存到|定个?闹钟|设个?提醒|提醒我|建个?日程|加到日程|写成草稿|保存成|保存为|下载"
)
_LOCAL_OR_PERSONAL_CTX = re.compile(
    r"https?://|www\.|我的|我(?:刚才|之前|上次|昨天|平时|喜欢|讨厌|记得)|"
    r"本机|本地|电脑|桌面|文件|目录|硬盘|[A-Za-z]:\\|"
    r"备忘|便签|笔记|日程|提醒|闹钟|定时|草稿|记忆|聊天记录|对话记录|刚才|上一轮|前面说|"
    r"截图|屏幕|窗口|剪贴板|歌(?:曲|单)?|音乐|曲库|曲子|音轨|专辑|播放|听歌|音量|音箱|"
    r"视频|电影|字幕|台词|媒体库|歌手|电台|广播|收音机|"
    r"知识库|图谱|画像|信念|经验|准则|专属技能|技能|周期任务|例行任务|"
    r"\bmcp\b|\b(?:audius|navidrome|subsonic|jamendo|radiobrowser)\b|"
    r"空调|客厅|卧室|台灯|开关|智能家居|天气|气温|温度|预报|下雨|带伞|"
    r"(?:现在|当前|当地|今天|明天)?(?:几点|星期几|礼拜几|几号)|"
    r"(?:北京|上海|东京|纽约|伦敦|巴黎|当前|现在)时间|CPU|内存|显卡|电量",
    re.I,
)
_DEICTIC_QUERY = re.compile(
    r"^(?:这|那|它|他|她|我|你|这个|那个|这事|这件事|那件事|上面|下面|前面|后面|刚才|刚刚|一下|一下子|东西|内容)$"
)

_NEWS_MOD = (
    r"(?:最?新|最近|近期|今天|今日|当下|实时|即时|热门|热点|国内|中国|国际|全球|海外|世界|"
    r"财经|经济|金融|股市|科技|数码|AI|人工智能|互联网|滚动|头条)"
)
_NEWS_NOUN = r"(?:新闻(?:速览|头条|资讯|快讯|热点|热搜)?|要闻|热搜(?:榜)?|热点(?:新闻|榜单|资讯)?|头条(?:新闻|热榜)?|资讯|快讯)"
_NEWS_REQUEST_RE = re.compile(
    rf"^(?:(?:请|麻烦你?|帮我|给我)\s*)*"
    rf"(?:查一?查|查一下|查询一下|查询|查下|查看|看看|看一看|看一下|看下|来点|播报一下|播报|速览)\s*"
    rf"(?:(?:(?P<count>[1-9]|10|[一二两三四五六七八九十])\s*条)?\s*)"
    rf"(?P<mods>(?:{_NEWS_MOD}|的|\s)*)"
    rf"(?P<noun>{_NEWS_NOUN})"
    rf"(?:\s*(?:速览|列表|榜|榜单|吧|呀|呢|啊))?$",
    re.I,
)
_NEWS_DIRECT_RE = re.compile(
    rf"^(?P<mods>(?:{_NEWS_MOD}|的|\s)+)(?P<noun>{_NEWS_NOUN})(?:\s*(?:速览|榜|榜单))?$"
    rf"|^(?:新闻速览|热搜榜|今日热搜|今日热点|今日要闻)$",
    re.I,
)
_WEB_SEARCH_RE = re.compile(
    r"^(?:(?:请|麻烦你?|帮我|给我)\s*)*"
    r"(?:"
    r"(?:去?上网|去?联网|在网上|在线|去网上)?\s*(?:搜一搜|搜一下|搜索一下|搜索|搜下|搜)"
    r"|(?:去?上网|去?联网|在网上|在线|去网上)\s*(?:查一查|查一下|查询一下|查询|查下|查|找一下|找找|找)"
    r")\s*(?:关于)?\s*(?P<query>.+?)\s*(?:吧|呀|啊|谢谢)?$",
    re.I,
)
_EXTERNAL_HEADER_RE = re.compile(r"^【以下为外部联网只读[^】]+】\s*\n?")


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


def _should_yield_to_brain(raw: str) -> bool:
    if not raw or "\n" in raw or "\r" in raw or len(raw) > 120:
        return True
    if COMPOUND_OTHER_ACTION.search(raw) or _COMPOUND_CLAUSE.search(raw):
        return True
    if re.search(r"[。；;]\s*\S", raw):
        return True
    if NEGATION.search(raw) or QUESTION.search(raw):
        return True
    if _CAPABILITY_OR_SYNTHESIS.search(raw) or _LOCAL_OR_PERSONAL_CTX.search(raw):
        return True
    return False


def _news_category(blob: str) -> str:
    if re.search(r"热搜|热点|热榜", blob):
        return "hot"
    if re.search(r"科技|数码|AI|人工智能|互联网", blob, re.I):
        return "tech"
    if re.search(r"财经|经济|金融|股市", blob):
        return "finance"
    if re.search(r"国际|全球|海外|世界", blob):
        return "world"
    if re.search(r"滚动|快讯|即时|实时", blob):
        return "scroll"
    return "china"


def _parse_count(token: str | None) -> int:
    if not token:
        return 5
    if token.isdigit():
        return max(1, min(10, int(token)))
    return _CN_NUM.get(token, 5)


def identify_news(text: str) -> NewsJob | None:
    raw = str(text or "").strip()
    if _should_yield_to_brain(raw):
        return None
    cleaned = raw.rstrip("。！! ").strip()
    m = _NEWS_REQUEST_RE.fullmatch(cleaned) or _NEWS_DIRECT_RE.fullmatch(cleaned)
    if not m:
        return None
    mods = (m.groupdict().get("mods") or "")
    noun = (m.groupdict().get("noun") or cleaned)
    cat = _news_category(f"{mods} {noun}")
    count = _parse_count(m.groupdict().get("count"))
    return NewsJob(category=cat, count=count, label=_NEWS_CATEGORY_LABELS.get(cat, "国内要闻"))


_BARE_TITLE_SEARCH_RE = re.compile(r"^(?:(?:请|麻烦你?|帮我|给我)\s*)*(?:搜索|搜一下|搜一搜|搜下|搜)\s*《[^《》]+》$")


def identify_web_search(text: str) -> WebSearchJob | None:
    raw = str(text or "").strip()
    if _should_yield_to_brain(raw):
        return None
    if parse_online_music_request(raw) or classify_media(raw, None):
        return None
    cleaned = raw.rstrip("。！! ").strip()
    if _BARE_TITLE_SEARCH_RE.fullmatch(cleaned):
        return None
    m = _WEB_SEARCH_RE.fullmatch(cleaned)
    if not m:
        return None
    query = m.group("query").strip(" 《》“”\"'「」『』,，:：")
    query = re.sub(r"\s+", " ", query)
    if len(query) < 2 or _DEICTIC_QUERY.fullmatch(query):
        return None
    return WebSearchJob(query=query, label=_short_label(query))


def identify_delegated_job(
    text: str,
    prior: dict | None = None,
    *,
    kinds: tuple[str, ...] = ("weather", "web_search", "news"),
) -> DelegatedSpec | None:
    if "weather" in kinds:
        forecast = identify_forecast(text, prior)
        if forecast is not None:
            return forecast
    if "news" in kinds:
        news = identify_news(text)
        if news is not None:
            return news
    if "web_search" in kinds:
        search = identify_web_search(text)
        if search is not None:
            return search
    return None


def _resolve_callable(name: str, current_local, orig_fn, mod):
    if current_local is not orig_fn:
        return current_local
    facade = sys.modules.get("assistant_brain")
    if facade is not None:
        facade_fn = getattr(facade, name, None)
        if facade_fn is not None and facade_fn is not orig_fn:
            return facade_fn
    return getattr(mod, name, orig_fn)


def _format_external_reply(raw: str, header: str) -> str:
    text = redact_secrets(str(raw or "").strip())
    if _EXTERNAL_HEADER_RE.match(text):
        body = _EXTERNAL_HEADER_RE.sub("", text, count=1).strip()
        return f"{header}\n{body}" if body else header
    return text


class DelegatedTurnJobs:
    def __init__(self, moss):
        self.moss = moss
        self.running: dict[tuple[str, str], asyncio.Task] = {}
        self._kinds: dict[tuple[str, str], str] = {}

    def replay(self, turn_id, chat_id, user):
        if not re.fullmatch(r"[0-9a-f]{32}", turn_id):
            raise ValueError("请求编号必须是 32 位小写十六进制。")
        try:
            turn = self.moss._get(turn_id)
        except ValueError:
            return False
        has_job = bool(turn.get("delegated_job") or turn.get("weather_job"))
        if turn.get("chat_id") == chat_id and has_job and turn["user"] == user:
            return True
        raise ValueError("请求编号与本轮内容不匹配。")

    def start(self, turn, spec: DelegatedSpec):
        # The standalone service has one asyncio loop. No yield between reservation and insertion.
        key = (turn["chat_id"], turn["id"])
        if key in self.running:
            raise ValueError("这轮后台查询仍在结束。")
        if len(self.running) >= MAX_CONCURRENT_JOBS:
            raise DelegatedJobLimit("正在进行的后台查询任务已满，请稍后重试。")
        updates = {
            "source": "holo",
            "status": "delegated",
            "delegated_job": spec.delegated_record(),
        }
        if isinstance(spec, Forecast):
            updates["weather_job"] = spec.record()
        turn.update(updates)
        with self.moss.db:
            self.moss._insert_turn(turn)
        task = asyncio.create_task(self._run(key, spec))
        self.running[key] = task
        self._kinds[key] = spec.kind

        def _cleanup(_done):
            self.running.pop(key, None)
            self._kinds.pop(key, None)

        task.add_done_callback(_cleanup)
        self.moss._notify(self.moss.chat_owner(turn["chat_id"]))

    def finish(self, key, status, job_status, **changes):
        chat_id, tid = key
        with self.moss._db_lock:
            try:
                turn = self.moss._get(tid)
            except ValueError:
                # The operator or chat can be removed while the job is in flight.
                return
            djob = turn.get("delegated_job")
            wjob = turn.get("weather_job")
            delegated_pending = isinstance(djob, dict) and djob.get("status") == "pending"
            weather_pending = isinstance(wjob, dict) and wjob.get("status") == "pending"
            if turn["chat_id"] != chat_id or turn["status"] != "delegated" or not (delegated_pending or weather_pending):
                return
            latest = self.moss.db.execute(
                "SELECT id FROM turns WHERE chat_id=? ORDER BY rowid DESC LIMIT 1",
                (chat_id,),
            ).fetchone()
            is_late = bool(latest and latest[0] != tid)
            patch_fields = dict(changes)
            if isinstance(djob, dict):
                patch_fields["delegated_job"] = {**djob, "status": job_status, "late": is_late}
            elif isinstance(wjob, dict):
                patch_fields["delegated_job"] = {
                    "kind": "weather",
                    "status": job_status,
                    "label": _weather_label(wjob.get("city", ""), wjob.get("period", ""), wjob.get("part_of_day")),
                    "late": is_late,
                }
            if isinstance(wjob, dict):
                patch_fields["weather_job"] = {**wjob, "status": job_status, "late": is_late}
            self.moss._update(turn, status=status, **patch_fields)

    def recover_turn(self, turn):
        chat_id, tid = turn["chat_id"], turn["id"]
        djob = turn.get("delegated_job") if isinstance(turn.get("delegated_job"), dict) else None
        wjob = turn.get("weather_job") if isinstance(turn.get("weather_job"), dict) else None
        kind = (djob or wjob or {}).get("kind") or ("weather" if wjob else "delegated")
        err = {
            "weather": "上次进程结束，天气查询已中断。",
            "web_search": "上次进程结束，联网搜索已中断。",
            "news": "上次进程结束，新闻获取已中断。",
        }.get(kind, "上次进程结束，后台查询已中断。")
        if (djob and djob.get("status") == "pending") or (wjob and wjob.get("status") == "pending"):
            self.finish((chat_id, tid), "error", "failed", error=err)
            return
        with self.moss._db_lock:
            try:
                current = self.moss._get(tid)
            except ValueError:
                return
            if current.get("status") != "delegated":
                return
            latest = self.moss.db.execute(
                "SELECT id FROM turns WHERE chat_id=? ORDER BY rowid DESC LIMIT 1",
                (chat_id,),
            ).fetchone()
            is_late = bool(latest and latest[0] != tid)
            patch_fields = {}
            if isinstance(current.get("delegated_job"), dict):
                patch_fields["delegated_job"] = {**current["delegated_job"], "status": "failed", "late": is_late}
            if isinstance(current.get("weather_job"), dict):
                patch_fields["weather_job"] = {**current["weather_job"], "status": "failed", "late": is_late}
            self.moss._update(current, status="error", error=err, **patch_fields)

    async def _run_weather(self, key, forecast: Forecast, start: float):
        try:
            async with asyncio.timeout(JOB_TIMEOUT_SECONDS):
                weather_fn = _resolve_callable("get_weather", get_weather, _ORIG_GET_WEATHER, _weather_flow_mod)
                reply, context = await weather_fn(
                    forecast.city,
                    forecast.period,
                    part_of_day=forecast.part,
                    question="、".join(forecast.focus),
                )
        except TimeoutError:
            reply, context = WEATHER_TEMPORARILY_UNAVAILABLE, None
        elapsed = round((monotonic() - start) * 1000, 1)
        reply, data = weather_result(
            reply,
            context,
            forecast.city,
            forecast.period,
            part_of_day=forecast.part,
            focus=forecast.focus,
        )
        if context is None:
            self.finish(key, "error", "failed", error=reply, reply_ms=elapsed, **data)
            return
        self.finish(
            key,
            "replied",
            "completed",
            reply=reply,
            replied_at=now(),
            reply_ms=elapsed,
            holo_tools=["get_weather"],
            **data,
        )

    async def _run_web_search(self, key, spec: WebSearchJob, start: float):
        try:
            async with asyncio.timeout(JOB_TIMEOUT_SECONDS):
                search_fn = _resolve_callable("run_web_search", run_web_search, _ORIG_WEB_SEARCH, _web_tools_mod)
                raw = await search_fn(spec.query)
        except TimeoutError:
            elapsed = round((monotonic() - start) * 1000, 1)
            self.finish(key, "error", "failed", error="联网搜索超时，请稍后重试。", reply_ms=elapsed)
            return
        elapsed = round((monotonic() - start) * 1000, 1)
        text = str(raw or "").strip()
        if not text or text.startswith("当前无法连接联网搜索服务"):
            err = redact_secrets(text) if text else "联网搜索暂时不可用，请稍后重试。"
            self.finish(key, "error", "failed", error=err, reply_ms=elapsed)
            return
        if text.startswith("网上没有搜到与"):
            reply = f"网上暂未检索到与「{redact_secrets(spec.query)}」相关的有效公开结果，可以换个关键词再试。"
        else:
            reply = _format_external_reply(text, f"联网检索「{redact_secrets(spec.query)}」摘要：")
        self.finish(
            key,
            "replied",
            "completed",
            reply=reply,
            replied_at=now(),
            reply_ms=elapsed,
            holo_tools=["web_search"],
        )

    async def _run_news(self, key, spec: NewsJob, start: float):
        try:
            async with asyncio.timeout(JOB_TIMEOUT_SECONDS):
                news_fn = _resolve_callable("run_news_headlines", run_news_headlines, _ORIG_NEWS_HEADLINES, _web_tools_mod)
                raw = await news_fn(spec.category, spec.count)
        except TimeoutError:
            elapsed = round((monotonic() - start) * 1000, 1)
            self.finish(key, "error", "failed", error="实时新闻获取超时，请稍后重试。", reply_ms=elapsed)
            return
        elapsed = round((monotonic() - start) * 1000, 1)
        text = str(raw or "").strip()
        if not text or text.startswith(("当前无法连接实时新闻源", "当前实时新闻源暂时未返回条目")):
            err = redact_secrets(text) if text else "实时新闻源暂时不可用，请稍后重试。"
            self.finish(key, "error", "failed", error=err, reply_ms=elapsed)
            return
        label = spec.label or _NEWS_CATEGORY_LABELS.get(spec.category, "国内要闻")
        reply = _format_external_reply(text, f"{label}速览：")
        self.finish(
            key,
            "replied",
            "completed",
            reply=reply,
            replied_at=now(),
            reply_ms=elapsed,
            holo_tools=["get_news_headlines"],
        )

    async def _run(self, key, spec: DelegatedSpec):
        start = monotonic()
        try:
            if isinstance(spec, Forecast):
                await self._run_weather(key, spec, start)
            elif isinstance(spec, WebSearchJob):
                await self._run_web_search(key, spec, start)
            elif isinstance(spec, NewsJob):
                await self._run_news(key, spec, start)
            else:
                self.finish(key, "error", "failed", error="未知的后台查询类型。")
        except asyncio.CancelledError:
            raise
        except Exception:
            logging.getLogger(__name__).exception("Delegated %s job failed for turn %s", spec.kind, key[1])
            err = {
                "weather": "天气查询未完成，请稍后重试。",
                "web_search": "联网搜索未完成，请稍后重试。",
                "news": "新闻获取未完成，请稍后重试。",
            }.get(spec.kind, "后台查询未完成，请稍后重试。")
            self.finish(key, "error", "failed", error=err)

    def cancel(self, tid, chat_id, owner, *, kind_filter: str | None = None):
        self.moss.require_chat_owner(chat_id, owner)
        try:
            turn = self.moss._get(tid)
        except ValueError as exc:
            raise KeyError("在这段对话中没有找到后台查询。") from exc
        djob = turn.get("delegated_job") if isinstance(turn.get("delegated_job"), dict) else None
        wjob = turn.get("weather_job") if isinstance(turn.get("weather_job"), dict) else None
        if turn["chat_id"] != chat_id or not (djob or wjob):
            raise KeyError("在这段对话中没有找到后台查询。")
        if kind_filter == "weather" and not wjob:
            raise KeyError("在这段对话中没有找到天气查询。")
        is_pending = (djob and djob.get("status") == "pending") or (wjob and wjob.get("status") == "pending")
        if is_pending:
            key = (chat_id, tid)
            self.finish(key, "cancelled", "cancelled")
            task = self.running.get(key)
            if task:
                task.cancel()
        return tid

    async def close(self):
        tasks = tuple(self.running.items())
        for key, task in tasks:
            kind = self._kinds.get(key, "delegated")
            err = {
                "weather": "服务已退出，这次天气查询已中断。",
                "web_search": "服务已退出，这次联网搜索已中断。",
                "news": "服务已退出，这次新闻获取已中断。",
            }.get(kind, "服务已退出，这次后台查询已中断。")
            self.finish(key, "error", "failed", error=err)
            task.cancel()
        await asyncio.gather(*(task for _, task in tasks), return_exceptions=True)
