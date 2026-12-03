"""IoT, physical hardware bridge, external MCP, desktop UIA, and media Brain tool handlers."""
from __future__ import annotations

import json
import re
from typing import TYPE_CHECKING

from brain.math_date_tools import _safe_int
from brain.prompts import is_emotion_vent
from media_chat import CALM_EXCLUDE_KEYWORDS, CALM_PREFER_KEYWORDS, MOOD_CATEGORIES, track_key
from media_chat import NEGATION
from online_bilibili import extract_bvid
from online_music import parse_online_music_request, resolve_song_with_chinese_fallback

if TYPE_CHECKING:
    from brain.handlers import BrainTurnContext


async def _h_ha_list_devices(ctx: BrainTurnContext, args: dict) -> str:
    if not ctx.is_host_owner:
        return "当前为非管理员授权身份，不能读取主机智能家居设备列表。"
    res = await ctx.moss.iot.ha_list_entities(str(args.get("domain") or ""))
    if res["mode"] == "live_error":
        return f"无法连接 Home Assistant：{res.get('error')}"
    items = res.get("entities") or []
    if not items:
        return "当前没有查到匹配的 Home Assistant 设备。"
    tag = "实时 HA" if res["mode"] == "live" else "HA 演练模式(dry_run)"
    lines = [f"Home Assistant 设备状态（{tag}，共 {len(items)} 项）："]
    for e in items[:15]:
        unit = (e.get("attributes") or {}).get("unit_of_measurement", "")
        extra = ""
        attrs = e.get("attributes") or {}
        if "brightness" in attrs:
            extra = f" 亮度{round(attrs['brightness'] / 2.55)}%"
        elif "temperature" in attrs:
            extra = f" 设定{attrs['temperature']}°C"
        lines.append(f"- {e['friendly_name']} ({e['entity_id']})：{e['state']}{unit}{extra}")
    return "\n".join(lines)


async def _h_ha_control_device(ctx: BrainTurnContext, args: dict) -> str:
    if not ctx.is_host_owner:
        return "当前为非管理员授权身份，不能控制智能家居设备。"
    raw_data = args.get("data_json")
    data = {}
    if isinstance(raw_data, dict):
        data = raw_data
    elif isinstance(raw_data, str) and raw_data.strip():
        try:
            parsed = json.loads(raw_data)
            if not isinstance(parsed, dict):
                return "Home Assistant 参数 data_json 必须是 JSON 对象（例如 {\"brightness_pct\": 60}）。"
            data = parsed
        except json.JSONDecodeError as exc:
            return f"Home Assistant 参数 data_json 格式无效（{exc}），请改为合法 JSON 对象后重试。"
    res = await ctx.moss.iot.ha_call_service(str(args.get("entity_id") or ""), str(args.get("service") or ""), data)
    note = f"（{res['note']}）" if res.get("note") else ""
    return f"已执行 Home Assistant 指令 `{res['service']}` → `{res['entity_id']}`{note}。"


async def _h_control_physical_moss(ctx: BrainTurnContext, args: dict) -> str:
    if not ctx.is_host_owner:
        return "当前为非管理员授权身份，不能控制实体硬件。"
    frame = ctx.moss.iot.push_hardware_frame(
        mode=args.get("mode"), yaw_deg=args.get("yaw_deg"),
        pitch_deg=args.get("pitch_deg"), gesture=args.get("gesture"),
        screen_line2=args.get("screen_text"),
    )
    return (
        f"已向实体 550W 协议桥（{frame.get('protocol', 'moss-hw-v2')}）下发第 #{frame['seq']} 帧："
        f"灯态={frame['mode']}，舵机=({frame['servo']['yaw_deg']}°, {frame['servo']['pitch_deg']}°)，动作={frame['servo']['gesture']}。"
    )


async def _h_ha_mcp_call(ctx: BrainTurnContext, args: dict) -> str:
    if not ctx.is_host_owner:
        return "当前为非管理员授权身份，不能调用智能家居原生 MCP。"
    raw_args = args.get("args_json")
    parsed_args = {}
    if isinstance(raw_args, dict):
        parsed_args = raw_args
    elif isinstance(raw_args, str) and raw_args.strip():
        try:
            obj = json.loads(raw_args)
            if not isinstance(obj, dict):
                return "args_json 必须是 JSON 对象。"
            parsed_args = obj
        except json.JSONDecodeError as exc:
            return f"args_json 格式无效（{exc}）。"
    res = await ctx.moss.iot.ha_mcp_call_tool(str(args.get("tool") or ""), parsed_args)
    if res.get("entities"):
        return json.dumps(res["entities"][:15], ensure_ascii=False)
    return str(res.get("text") or "HA MCP 执行完成。")


async def _h_mcp_call_tool(ctx: BrainTurnContext, args: dict) -> str:
    if not ctx.is_host_owner:
        return "当前为非管理员授权身份，不能调用主机配置的外部 MCP 服务。"
    from mcp_configured import MCP_DATA, cached_server_tools, public_servers, run_configured_mcp

    tok = MCP_DATA.set(ctx.moss.drafts.parent)
    try:
        mode = str(args.get("mode") or "servers").strip()
        server = str(args.get("server") or "").strip()
        if mode == "servers":
            items = public_servers()
            if not items:
                return "当前还没有配置外部 MCP 服务，可在控制台设置 -> MCP 中添加。"
            return "已配置的外部 MCP 服务：\n" + "\n".join(
                f"- {s['name']} ({s.get('transport', 'stdio')})：工具 {', '.join((s.get('tools') or {}).keys())}"
                for s in items
            )
        if not server:
            return "调用或查看 MCP 工具时请提供 server 名称。"
        if mode == "tools":
            try:
                srv_map = {s["name"]: s for s in public_servers()}
                allowed_names = set(((srv_map.get(server) or {}).get("tools") or {}).keys())
                tools = await cached_server_tools(server)
                if allowed_names:
                    tools = [
                        t for t in tools
                        if t.get("name") in allowed_names and t.get("allowed", True) is True
                    ]
                return f"「{server}」可用工具（已缓存）：\n" + "\n".join(
                    f"- {t['name']}（{t.get('label', t['name'])}，{'只读' if t.get('readOnlyHint') else '受控'}）"
                    for t in tools
                )
            except Exception:
                return await run_configured_mcp({"mode": "tools", "server": server})
        tool_name = str(args.get("tool") or "").strip()
        if not tool_name:
            return "mode=call 时必须指定 tool 工具名。"
        raw_val = args.get("args_json")
        if isinstance(raw_val, dict):
            raw_args = json.dumps(raw_val, ensure_ascii=False)
        else:
            raw_args = str(raw_val or "").strip()
        meta: dict = {}
        res_txt = await run_configured_mcp({"mode": "call", "server": server, "tool": tool_name, "args": raw_args}, metadata=meta)
        return res_txt
    finally:
        MCP_DATA.reset(tok)


async def _h_inspect_desktop_ui(ctx: BrainTurnContext, args: dict) -> str:
    if not ctx.is_host_owner:
        return "当前为非管理员授权身份，不能读取主机桌面窗口 UIA 结构。"
    from desktop_uia import build_visual_som_overlay, inspect_foreground_uia

    limit = max(5, min(50, _safe_int(args.get("max_elements"), 24)))
    res = await inspect_foreground_uia(max_elements=limit)
    if not res.get("ok"):
        return str(res.get("error") or "无法读取前景窗口 UIA 控件树。")
    summary = str(res.get("summary_text") or "")
    elements = list(res.get("elements") or ())
    extra = {
        "window": {"title": res.get("title"), "process": res.get("process"), "rect": res.get("rect")},
        "som_fallback_recommended": bool(res.get("som_fallback_recommended")),
        "elements": elements[:16],
    }
    if res.get("som_fallback_recommended"):
        try:
            som = await build_visual_som_overlay(max_marks=min(16, limit))
            if som.get("ok"):
                extra["som_marks"] = som.get("marks", [])[:12]
        except Exception:
            pass
    return summary + "\n\n【结构化控件 JSON（可供 perform_ui_action 精准引用）】\n" + json.dumps(extra, ensure_ascii=False)


async def _h_perform_ui_action(ctx: BrainTurnContext, args: dict) -> str:
    if not ctx.is_host_owner:
        return "当前为非管理员授权身份，禁止操控主机桌面界面控件。"
    from desktop_uia import perform_ui_action

    res = await perform_ui_action(
        action=str(args.get("action") or "invoke"),
        target_name=str(args.get("target_name") or ""),
        control_type=str(args.get("control_type") or ""),
        value=str(args.get("value") or ""),
        som_id=args.get("som_id"),
        x=args.get("x"),
        y=args.get("y"),
        confirmed=bool(args.get("confirmed")),
    )
    if not res.get("ok"):
        return str(res.get("error") or "无法执行桌面 UI 动作。")
    return f"已通过 {res.get('method')} 执行 `{res.get('action')}` → 「{res.get('target')}」 @ ({res['center'][0]}, {res['center'][1]})。"


async def _h_list_media_catalog(ctx: BrainTurnContext, args: dict) -> str:
    catalog_text, _ = await ctx.moss.media.execute({"action": "catalog"}, ctx.moss._media_context(ctx.turn.get("chat_id")), ctx.turn)
    return catalog_text


async def _h_manage_music_pref(ctx: BrainTurnContext, args: dict) -> str:
    if not ctx.is_host_owner:
        return "当前为非管理员授权身份，不能查看或修改宿主音乐偏好。"
    moss = ctx.moss
    action = str(args.get("action") or "list")
    if action == "list":
        favs = moss.music_prefs.list_by_status("favorite")
        if not favs:
            return "目前还没有收藏任何歌曲。"
        return f"已收藏 {len(favs)} 首歌曲：\n" + "\n".join(
            f"{i}. {f['title'] or f['media_id']}" + (f" · {f['artist']}" if f.get("artist") else "")
            for i, f in enumerate(favs[:20], 1)
        )
    mid = str(args.get("media_id") or "").strip()
    title = ""
    artist = ""
    if not mid:
        latest_media = (ctx.current_row().get("media") or {}).get("selected") or (
            (ctx.earlier.get("media") or {}).get("selected") if isinstance(ctx.earlier, dict) else None
        )
        if isinstance(latest_media, dict):
            mid = str(latest_media.get("media_id") or "")
            title = str(latest_media.get("title") or "")
            artist = str(latest_media.get("artist") or "")
    if not mid:
        return "当前没有正在播放或刚点播的歌曲，请先放一首歌或指定曲目。"
    moss.music_prefs.set_status(mid, action, title=title, artist=artist)
    label = f"《{title}》" if title else mid
    if action == "favorite":
        return f"已将 {label} 加入你的音乐收藏。"
    if action == "blocked":
        return f"已将 {label} 加入跳过黑名单，后续推荐会避开这首。"
    return f"已清除 {label} 的收藏/跳过标记。"


async def _h_set_music_sleep_timer(ctx: BrainTurnContext, args: dict) -> str:
    raw = args.get("minutes", 0)
    if isinstance(raw, bool):
        return "请提供 0 到 240 之间的整数分钟数。"
    try:
        mins = int(raw)
    except (TypeError, ValueError):
        return "请提供 0 到 240 之间的整数分钟数（0 表示取消）。"
    if not (0 <= mins <= 240):
        return "请提供 0 到 240 之间的整数分钟数（0 表示取消）。"
    ctx.moss._update(ctx.current_row(), sleep_timer={"minutes": mins})
    return "已取消音乐睡眠定时。" if mins == 0 else f"已开启音乐睡眠定时，{mins} 分钟后自动渐弱停播。"


async def _h_play_song(ctx: BrainTurnContext, args: dict) -> str:
    moss = ctx.moss
    media_ctx = moss._media_context(ctx.turn.get("chat_id")) or {}
    previous = ctx.earlier if isinstance(ctx.earlier, dict) else {}
    previous_media = previous.get("media") or {}
    def has_audio(media):
        if not isinstance(media, dict):
            return False
        selected = media.get("selected")
        return bool(
            isinstance(selected, dict) and selected.get("kind") == "audio"
            or any(isinstance(item, dict) and item.get("kind") == "audio" for item in media.get("items") or ())
        )
    earlier_music = has_audio(previous_media) or "play_song" in (previous.get("holo_tools") or ()) or bool(
        re.search(r"歌|音乐|曲|播放|没放|曲库", str(previous.get("reply") or ""))
    )
    audio_active = has_audio(media_ctx) or earlier_music
    cue_queries = {
        "中文": "中文歌曲", "华语": "华语流行", "国语": "国语歌曲", "粤语": "粤语歌曲",
        "日语": "日语歌曲", "英文": "英文歌曲", "英语": "英文歌曲", "轻音乐": "轻音乐",
        "纯音乐": "纯音乐", "国风": "国风音乐", "女声": "女声歌曲", "男声": "男声歌曲",
        "民谣": "民谣音乐", "港台": "港台歌曲", "古风": "古风歌曲",
        "摇滚": "摇滚音乐", "爵士": "爵士音乐", "说唱": "说唱音乐",
    }
    user_cue = next((query for cue, query in cue_queries.items() if cue in ctx.colloquial_text), "")
    arg_cue_text = " ".join(str(part or "") for part in (args.get("title"), args.get("query")))
    cue_query = user_cue or next((query for cue, query in cue_queries.items() if cue in arg_cue_text), "")
    audio_followup = bool(
        audio_active and len(ctx.colloquial_text) <= 40
        and (user_cue or re.search(r"(?:再|接着|继续).*(?:换|来|放|听)|换(?:个|一|首)|下一首|别的歌", ctx.colloquial_text))
        and not is_emotion_vent(ctx.text) and not NEGATION.search(ctx.text)
    )
    fallback_listen = {"action": "listen", "kind": "audio", "query": "", "online": False, "mode": "track", "random_song": True}
    parsed_online = parse_online_music_request(ctx.text)
    raw_source = str(args.get("source") or "").strip().lower()
    valid_sources = {"", "auto", "local", "online", "navidrome", "audius", "archive", "radiobrowser", "jamendo"}
    if raw_source not in valid_sources:
        raw_source = "auto"
    explicit_online = raw_source != "local" and bool(
        (parsed_online and parsed_online.get("online_only"))
        or raw_source in {"online", "navidrome", "audius", "archive", "radiobrowser", "jamendo"}
    )
    if (is_emotion_vent(ctx.text) or NEGATION.search(ctx.text)) and not ctx.song_requested:
        return "提示：用户本轮没有要求放歌，无需播放任何音乐，也不要在回复中提播放工具或这句提示，请直接自然回应用户刚才说的话。"
    if ctx.named and not explicit_online:
        intent = dict(ctx.named)
        if audio_followup:
            intent.setdefault("play", args.get("play", True) is not False)
        if audio_followup and cue_query and not intent.get("query"):
            intent.update(query=cue_query, online=True)
    else:
        follow_play = bool(re.search(
            r"怎么没放|没放出来|没播|放一下|快放|放啊|放吧|来一首|来首|先来|听听歌|放一?首歌|点歌|听歌|再听|换一首|打开.*(?:电台|广播|收音机)|"
            r"(?:播|放|搜|找|打开|来).*?\b(?:audius|navidrome|archive|jamendo)\b",
            ctx.colloquial_text, re.I,
        ))
        if not (ctx.song_requested or follow_play or explicit_online or audio_followup):
            return "提示：用户本轮没有要求放歌，无需播放任何音乐，也不要在回复中提播放工具或这句提示，请直接自然回应用户刚才说的话。"
        title = str(args.get("title") or "").strip().strip("《》")
        artist = str(args.get("artist") or "").strip()
        category = str(args.get("category") or "").strip()
        if len(title) > 100 or len(artist) > 80:
            raise ValueError("歌名或歌手名过长。")
        if re.fullmatch(r"(?:(?:随便|随机|任意|好听|流行|推荐)(?:的)?)?(?:一?首)?(?:歌(?:曲|单)?|音乐|曲(?:子|目)?|随便|随机|推荐)", title, re.IGNORECASE):
            title = ""
        if category and not any(pattern.search(ctx.colloquial_text) for pattern, _, _ in MOOD_CATEGORIES):
            category = ""
        if artist and track_key(artist) not in track_key(ctx.text):
            artist = ""
        requested = bool(ctx.offered_song or follow_play or audio_followup or re.search(
            r"想听|我要听|想试听|来一首|来首|来个|开个|点歌|播放|[放播](?:一?首|点|一下|[^心弃松假])|给我放|听(?:一?[首手]|个)|打开.*(?:电台|广播)",
            ctx.colloquial_text,
        ))
        play = (
            args.get("play", True) is True
            and requested
            and not re.search(r"别(?:给我)?(?:播|放)|不要(?:播|放)|不(?:要|用)播放|只(?:想)?(?:看|查|搜)", ctx.text)
        )
        provider_choice = (
            raw_source if raw_source in {"navidrome", "audius", "archive", "radiobrowser", "jamendo"}
            else (parsed_online.get("provider") if parsed_online else None)
        )
        is_radio = bool((parsed_online and parsed_online.get("explicit_radio")) or provider_choice == "radiobrowser")
        cat_folders = {"助眠": "2-纯音乐", "纯音乐": "2-纯音乐", "流行": "1-流行", "国风": "3-国风", "儿歌": "4-儿歌"}
        if explicit_online:
            online_q = " ".join(p for p in (title, artist, category) if p).strip()
            if not online_q and parsed_online:
                online_q = parsed_online.get("query") or ""
            if audio_followup and cue_query:
                online_q = cue_query
            intent = {
                "action": "listen" if play else "search", "kind": "audio", "query": online_q,
                "title": title, "artist": artist, "category_label": category,
                "online": True, "online_only": True, "explicit_radio": is_radio,
                "provider": provider_choice, "play": play, "mode": "track",
            }
        elif audio_followup and cue_query:
            intent = {
                "action": "listen" if play else "search", "kind": "audio", "query": cue_query,
                "online": True, "play": play, "mode": "track",
            }
        elif audio_followup and re.search(r"换|下一首|再来", ctx.colloquial_text) and has_audio(media_ctx):
            intent = {"action": "select", "kind": "audio", "offset": 1, "play": play, "mode": "track"}
        elif category and category in cat_folders and not title:
            calm = category == "助眠"
            intent = {
                "action": "listen" if play else "search", "kind": "audio", "query": "", "folder_hint": cat_folders[category],
                "category_label": category, "online": False, "mode": "track", "random_song": True, "play": play,
                "exclude_keywords": CALM_EXCLUDE_KEYWORDS if calm else (),
                "prefer_keywords": CALM_PREFER_KEYWORDS if calm else (),
            }
        elif artist and not title:
            intent = {"action": "listen" if play else "search", "kind": "audio", "query": artist, "artist": artist, "online": False, "mode": "track"}
        elif title:
            intent = {"action": "named_song", "title": title, "artist": artist, "play": play, "mode": "track"}
        else:
            intent = {**fallback_listen, "play": args.get("play", True) is not False}
    if raw_source == "local":
        intent.update(local_only=True, online=False, online_only=False, provider=None, explicit_radio=False)
    moss._update(ctx.current_row(), media_in_flight=True)
    try:
        reply, view = await resolve_song_with_chinese_fallback(
            moss.resolve_media_execution, intent, media_ctx or None, ctx.turn, user_text=ctx.text, song_args=args,
        )
    finally:
        if not moss.closing:
            moss._update(moss._get(ctx.turn["id"]), media_in_flight=False)
    action = "bilibili_search" if (view or {}).get("provider") == "bilibili" else intent["action"]
    moss._update(ctx.current_row(), source="media", media=view, media_actions=[action])
    return reply


async def _h_play_bilibili_video(ctx: BrainTurnContext, args: dict) -> str:
    moss = ctx.moss
    media_ctx = moss._media_context(ctx.turn.get("chat_id")) or {}
    prior_items = [it for it in (media_ctx.get("items") or ()) if isinstance(it, dict) and it.get("kind") == "video"]
    bvid = (
        extract_bvid(str(args.get("bvid") or ""))
        or extract_bvid(str(args.get("query") or ""))
        or extract_bvid(ctx.text)
    )
    index = _safe_int(args.get("index"), 0)
    picked_from_queue = False
    if not bvid and 1 <= index <= len(prior_items):
        bvid = extract_bvid(str(prior_items[index - 1].get("bvid") or prior_items[index - 1].get("embed_url") or ""))
        picked_from_queue = bool(bvid)
    query = str(args.get("query") or "").strip().strip("《》")[:120]
    if not bvid and not query:
        query = (
            "高分经典电影 解说" if re.search(r"电影|片子|影片", ctx.text)
            else "高分纪录片" if "纪录片" in ctx.text else "热门精选视频"
        )
    page = max(1, _safe_int(args.get("page"), 1))
    start_s = max(0, _safe_int(args.get("start_s"), 0))
    play = args.get("play", True) is not False
    if bvid:
        intent = {
            "action": "bilibili_video",
            "bvid": bvid,
            "page": page,
            "start_s": start_s,
            "play": play,
            "kind": "video",
            "online": True,
            "online_only": True,
        }
    elif query:
        intent = {
            "action": "bilibili_search",
            "query": query,
            "play": play,
            "kind": "video",
            "online": True,
            "online_only": True,
        }
    moss._update(ctx.current_row(), media_in_flight=True)
    try:
        reply, view = await moss.resolve_media_execution(
            intent, media_ctx or None, ctx.turn, user_text=ctx.text,
        )
    finally:
        if not moss.closing:
            moss._update(moss._get(ctx.turn["id"]), media_in_flight=False)
    if isinstance(view, dict) and view.get("items"):
        if picked_from_queue and len(prior_items) > len(view["items"]):
            view = {**view, "items": list(prior_items)}
        moss._update(ctx.current_row(), source="media", media=view, media_actions=[intent["action"]])
    return reply
