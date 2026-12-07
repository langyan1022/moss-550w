"""Core utility, web, weather, device status, capabilities, and reply-draft Brain tool handlers."""
from __future__ import annotations

import asyncio
import re
from typing import TYPE_CHECKING

from brain.math_date_tools import (
    _safe_int,
    run_calculate_date,
    run_calculate_math,
    run_list_local_directory,
    run_read_local_file,
    world_clock_reply,
)
from brain.registry import ab as _ab
from brain.weather_flow import WEATHER_TOPIC, simple_forecast, weather_result
from brain.web_tools import run_fetch_web_page, run_news_headlines, run_web_search
from desktop_actions import run_desktop
from device_status import (
    DEFAULT_DEVICE_CACHE,
    DeviceStatusCache,
    GIB,
    cpu_percent as calc_cpu_percent,
    cpu_ticks,
    hardware_snapshot,
)
from jev_reply import draft_reply
from local_overview import local_clock_reply
from tool_result import ToolResult
from weather_forecast import WEATHER_DAYS
from weather_location import (
    FORECAST_RANGE_REPLY,
    NO_LOOKUP,
    OUTSIDE_FORECAST_DAY,
    districts,
    mentioned_district,
    period_from,
)

if TYPE_CHECKING:
    from brain.handlers import BrainTurnContext


def _device_cache() -> DeviceStatusCache:
    """Resolve the shared device status cache, honoring optional test monkeypatches."""
    return _ab("_DEVICE_CACHE", DEFAULT_DEVICE_CACHE)


async def _h_get_time(ctx: BrainTurnContext, args: dict) -> ToolResult:
    loc = str(args.get("location") or "").strip()
    if loc:
        return world_clock_reply(loc)
    return ToolResult.success(_ab("local_clock_reply", local_clock_reply)(), target="local")


async def _h_get_volume(ctx: BrainTurnContext, args: dict) -> ToolResult:
    return ToolResult.success(await run_desktop({"action": "get_volume"}), target="system_volume")


async def _h_calculate_math(ctx: BrainTurnContext, args: dict) -> ToolResult:
    return run_calculate_math(str(args.get("expression") or ""))


async def _h_calculate_date(ctx: BrainTurnContext, args: dict) -> ToolResult:
    return run_calculate_date(
        operation=str(args.get("operation") or "offset"),
        base_date=str(args.get("base_date") or ""),
        target_date=str(args.get("target_date") or ""),
        offset_days=_safe_int(args.get("offset_days"), 0),
    )


async def _h_read_local_file(ctx: BrainTurnContext, args: dict) -> ToolResult:
    if not ctx.is_host_owner:
        return ToolResult.denied("当前为非管理员授权身份，不能读取主机本地文件。")
    return await asyncio.to_thread(run_read_local_file, str(args.get("path") or ""))


async def _h_list_local_directory(ctx: BrainTurnContext, args: dict) -> ToolResult:
    if not ctx.is_host_owner:
        return ToolResult.denied("当前为非管理员授权身份，不能读取主机本地目录。")
    return await asyncio.to_thread(run_list_local_directory, str(args.get("path") or ""))


async def _h_web_search(ctx: BrainTurnContext, args: dict) -> ToolResult:
    ctx.web_search_calls += 1
    if ctx.web_search_calls > 2:
        return ToolResult.noop("本轮已执行两次联网检索，请基于已有结果直接整理回复或说明信息不足，不要继续重复搜索。")
    return await run_web_search(str(args.get("query") or ""))


async def _h_fetch_web_page(ctx: BrainTurnContext, args: dict) -> ToolResult:
    return await run_fetch_web_page(str(args.get("url") or ""))


async def _h_get_news_headlines(ctx: BrainTurnContext, args: dict) -> ToolResult:
    return await run_news_headlines(
        category=str(args.get("category") or "china"),
        count=_safe_int(args.get("count"), 5),
    )


async def _h_get_device_status(ctx: BrainTurnContext, args: dict) -> ToolResult:
    sample = await _device_cache().read()
    cpu_pct = sample.get("cpu_percent")
    if cpu_pct is None:
        t1 = await asyncio.to_thread(cpu_ticks)
        await asyncio.sleep(0.22)
        t2 = await asyncio.to_thread(cpu_ticks)
        cpu_pct = calc_cpu_percent(t1, t2) if t1 and t2 else None
    cpu_info = sample.get("cpu")
    gpu_info = sample.get("gpu")
    if cpu_info is None and gpu_info is None:
        hw_snap = await asyncio.to_thread(hardware_snapshot)
        cpu_info = hw_snap.get("cpu")
        gpu_info = hw_snap.get("gpu")
    parts = []
    if cpu_pct is not None:
        ct = f"（{cpu_info['temperature_c']:.1f}°C）" if (cpu_info or {}).get("temperature_c") is not None else ""
        parts.append(f"CPU 负载 {cpu_pct:.0f}%{ct}")
    elif (cpu_info or {}).get("temperature_c") is not None:
        parts.append(f"CPU 温度 {cpu_info['temperature_c']:.1f}°C")
    gpu = gpu_info or {}
    if gpu.get("percent") is not None:
        gt = f"（{gpu['temperature_c']:.1f}°C）" if gpu.get("temperature_c") is not None else ""
        vram_used, vram_total, vram_free = gpu.get("used_vram_mib"), gpu.get("total_vram_mib"), gpu.get("free_vram_mib")
        vram_txt = ""
        if vram_used is not None and vram_total:
            vram_pct = round((vram_used / vram_total) * 100)
            free_part = f"，剩余 {vram_free:.0f} MiB" if vram_free is not None else ""
            vram_txt = f"，显存 {vram_used/1024:.2f} / {vram_total/1024:.2f} GiB（{vram_pct}%，已用 {vram_used:.0f} MiB{free_part}）"
        elif vram_free is not None:
            vram_txt = f"，剩余显存 {vram_free:.0f} MiB"
        parts.append(f"GPU {gpu.get('name') or ''} 负载 {gpu['percent']:.0f}%{gt}{vram_txt}")
    mem = sample.get("memory") or {}
    if mem.get("available") is not None and mem.get("total"):
        parts.append(f"可用内存 {mem['available']/GIB:.1f} / {mem['total']/GIB:.1f} GiB")
    bat = sample.get("battery") or {}
    if bat.get("present") is not False and bat.get("percent") is not None:
        parts.append(f"电量 {bat['percent']:.0f}%（{'已接电' if bat.get('ac') else '电池供电'}）")
    disk = sample.get("disk") or {}
    if disk.get("free") is not None and disk.get("total"):
        parts.append(f"磁盘 {disk.get('drive', '')} 剩余 {disk['free']/GIB:.1f} / {disk['total']/GIB:.1f} GiB")
    if not parts:
        return ToolResult.failed("暂时无法读取硬件状态。")
    return ToolResult.success("；".join(parts) + "。")


async def _h_list_capabilities(ctx: BrainTurnContext, args: dict) -> ToolResult:
    moss = ctx.moss
    if not ctx.is_host_owner:
        base_caps = (
            "可以播放开放曲库、中文与国际音乐电台、公共曲库媒体，以及 B站视频检索与 VID-02 站内播放（支持电影解说、纪录片、科普与 BV 链接）、"
            "实时联网搜索公开资讯、读指定公网网页、"
            "查时间、区县天气与日历换算、精确数学计算、管理你自己的长期个人记忆，以及生成交互式 FUI 计算器/对比看板组件。"
            "当前为 C 级普通操作员权限，主机管理员便签、提醒、本机日程、本机文件、智能家居与系统控制已按安全隔离规则禁用。"
        )
    else:
        base_caps = (
            "可以播放本机或 NAS 的音乐和视频、在线开源曲库（Audius、Internet Archive）、中文与国际音乐电台、私有 Navidrome 曲库，以及 B站视频检索与 VID-02 站内播放（支持电影解说、纪录片、科普与 BV 分P选集）、查看曲库分类和歌手、实时联网搜索公开资讯、查时间、区县天气，设置、查询或取消提醒与本机日程。"
            "也可以打开应用和网页、用浏览器搜索、调整系统音量和静音状态、查看硬件遥测与目录、预览文件分类、读写便签、保存草稿和长期记忆。"
            "窗口识别和剪贴板里的文字可以编辑后拟回复。你还可以让我朗诵诗词，用停顿标记控制节奏。"
            "可以查询和控制 Windows 当前系统播放器。"
            "设置中可启用本地唤醒。可以说“列出 MCP 工具”，也可以在确认后归类或回收指定文件、锁屏、睡眠或执行 PowerShell。"
        )
    try:
        diag = moss.self_diagnostics(ctx.turn_owner)
        br = diag.get("brain") or {}
        sub = diag.get("subsystems") or {}
        cog = diag.get("cognition") or {}
        backups = "、".join(br.get("healthy_backups") or ()) or "无"
        om_srcs = "、".join(sub.get("online_music_sources") or ()) if sub.get("online_music_active") else "已关闭或隔离"
        dev_snap = await _device_cache().read()
        cpu_s = f"CPU {dev_snap['cpu_percent']:.0f}%" if isinstance(dev_snap.get("cpu_percent"), (int, float)) else ""
        mem_d = dev_snap.get("memory") or {}
        ram_s = f"可用内存 {mem_d['available']/GIB:.1f} GiB" if isinstance(mem_d.get("available"), (int, float)) else ""
        hw_s = " / ".join(x for x in (cpu_s, ram_s) if x) or "硬件采样待更新"
        if ctx.is_host_owner:
            cog_s = (
                f"长期记忆 {cog.get('memories', 0)} 条、Soul 画像 {cog.get('soul_traits', 0)} 项、"
                f"RSI 规则 {cog.get('rsi_active_lessons', 0)} 条、SAG 节点 {cog.get('sag_events', 0)} 条"
            )
        else:
            cog_s = f"当前授权身份 {ctx.turn_owner} 独立记忆 {cog.get('memories', 0)} 条（已与管理员数据完全隔离）"
        bili_isolated = bool(
            sub.get("online_music_isolated")
            or (hasattr(moss, "bilibili") and callable(getattr(moss.bilibili, "is_isolated", None)) and moss.bilibili.is_isolated())
        )
        bili_s = "已关闭（离线隔离）" if bili_isolated else "B站（bilibili.com，支持检索、分P选集与 VID-02 站内播放）"
        self_line = (
            f"\n当前 550W 自感知状态：主脑模型 {br.get('active_model')}（{br.get('active_provider')}，"
            f"{'在线可用' if br.get('provider_available') else '凭据未就绪'}），"
            f"健康热备 {backups}，记忆后端 {br.get('memory_backend')}，{cog_s}；"
            f"在线曲库：{om_srcs}；在线视频源：{bili_s}；Home Assistant：{sub.get('home_assistant_mode')}；本机状态：{hw_s}。"
        )
        return ToolResult.success(base_caps + self_line)
    except Exception:
        return ToolResult.success(base_caps)


async def _h_get_weather(ctx: BrainTurnContext, args: dict) -> ToolResult:
    row = ctx.current_row()
    city = args.get("city", "")
    if not isinstance(city, str):
        city = ""
    city = city.strip()
    if re.fullmatch(
        r"(?:今儿个?|今个|明儿个?|明个|后儿个?|后个|大后儿个?|大后儿|昨儿个?|昨个|前儿个?|前个|"
        r"今天|明天|后天|大后天|昨天|前天|这儿|这里|那儿|那里|哪儿|本地|当地|当前位置|我这儿?)",
        city,
    ):
        city = ""
    topic = WEATHER_TOPIC.search(ctx.weather_text)
    referring = ctx.previous_weather and (ctx.day_follow or ctx.short_follow or ctx.follow_forecast)
    earlier = ctx.earlier or {}
    earlier_weather = bool(
        earlier.get("weather") or earlier.get("_weather_retry")
        or "get_weather" in (earlier.get("holo_tools") or [])
        or WEATHER_TOPIC.search((earlier.get("user") or "") + (earlier.get("reply") or ""))
    )
    retrying = earlier_weather and re.search(r"(?:再|重)(?:试|查|看|来)|重试|重新查|试一下|试试", ctx.text)
    if NO_LOOKUP.search(ctx.text):
        return ToolResult.noop("本轮没有要求查询天气。")
    grounded_city = city.removesuffix("市")
    place_names = (str((ctx.location or {}).get("name") or ""), str((ctx.nearby_location or {}).get("name") or ""))
    if not (topic or referring or retrying) and city and not (
        grounded_city in ctx.text or any(grounded_city in name for name in place_names)
    ):
        # A model-supplied city with no basis in this turn or its location is a stray call.
        return ToolResult.noop("本轮没有要求查询天气。")
    if topic:
        city = mentioned_district(ctx.weather_text) or city
    period = args.get("period", "current")
    if OUTSIDE_FORECAST_DAY.search(ctx.weather_text):
        return ToolResult.soft_error(FORECAST_RANGE_REPLY, target=city)
    explicit_days = [value for label, value in WEATHER_DAYS.items() if label in ctx.weather_text]
    if len(explicit_days) == 1:
        period = explicit_days[0]
    elif retrying and (earlier.get("_weather_retry") or {}).get("period"):
        period = earlier["_weather_retry"]["period"]
    if referring:
        if ctx.follow_forecast:
            city = ctx.previous_weather["city"]
            default = ctx.previous_weather["period"]
            period = period_from(ctx.text, "today" if default == "current" and "带伞" in ctx.text else default)
        elif ctx.day_follow:
            if ctx.previous_weather["city"]:
                city = ctx.previous_weather["city"]
            elif not city or city.removesuffix("市") not in ctx.previous_weather["previous_reply"]:
                return ToolResult.soft_error("要查哪个城市的天气？")
            if ctx.day_follow[1] == "现在":
                period = "current"
        elif not topic and not explicit_days:
            if not city or city.removesuffix("市") not in ctx.text:
                return ToolResult.soft_error("请提供要查询的城市名。")
            period = ctx.previous_weather["period"]
    selected_place = ctx.location or (ctx.nearby_location if not city and (retrying or not referring) else None)
    if ctx.day_follow and ctx.previous_weather and "latitude" in ctx.previous_weather:
        selected_place = {
            "name": ctx.previous_weather["city"],
            "kind": ctx.previous_weather.get("location_kind", "city"),
            "parent": ctx.previous_weather.get("parent"),
            "latitude": ctx.previous_weather["latitude"],
            "longitude": ctx.previous_weather["longitude"],
        }
    lookup_previous = ctx.previous_weather if ctx.previous_weather and not selected_place and len(districts(city)) > 1 else None
    source_versions = (ctx.weather_versions or {}) if referring or lookup_previous else {}
    versions = {**(row.get("_memory_versions") or {}), **source_versions}
    ctx.retain_weather_memory(source_versions)
    reply, context = await ctx.lookup_weather(city, period, versions, location=selected_place, previous=lookup_previous)
    ctx.current_row()
    reply, changes = weather_result(
        reply, context, city, period, location=selected_place,
        previous=lookup_previous, simple=simple_forecast(ctx.text, city, ctx.previous_weather),
    )
    if context or "_weather_retry" in changes:
        ctx.used.append("get_weather")
        changes["holo_tools"] = list(ctx.used)
    if city or selected_place:
        ctx.retain_weather_memory(versions, _weather_memory_versions=versions, **changes)
    if "weather" in changes:
        return ToolResult.success(reply, target=city)
    if "_weather_retry" in changes:
        return ToolResult.failed(reply, target=city)
    return ToolResult.soft_error(reply, target=city)


async def _h_draft_chat_reply(ctx: BrainTurnContext, args: dict) -> ToolResult:
    if ctx.jev is None:
        return ToolResult.invalid("本轮没有对应的拟回复上下文。")
    reply, meta = await _ab("draft_reply", draft_reply)(ctx.jev, ctx.client, ctx.moss.model_name, provider_id=ctx.moss.model_id)
    ctx.moss._update(ctx.current_row(), jev=meta)
    if meta.get("selector") == "awaiting_message":
        return ToolResult.soft_error(reply)
    return ToolResult.success(reply, target="chat_reply")
