"""Offline action honesty, media routing, and colloquial tool discovery samples."""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from functools import partial
import json
from types import SimpleNamespace

from brain.action_verifier import detect_unverified_action_claim, evaluate_tool_receipt
from brain.handler_iot_media import _h_play_bilibili_video, _h_play_song
from brain.registry import ALL_TOOL_SPECS, TOOL_BY_NAME
from brain.router import SONG_TOOL_REQUEST, has_any_tool_topic, select_tools_for_turn
from brain.tool_discovery import search_tool_specs
from brain.working_state import build_working_state, resolve_working_keepalive
from colloquial_zh import normalize_colloquial_erhua, normalize_weather_erhua
from holojarvis_runtime.brain import Brain
from tool_result import ToolResult
from weather_location import NO_LOOKUP


Sample = tuple[str, Callable[[], bool]]

_CLAIMS = (
    ("movie_title", "来个电影看看", "给你放上了，《楚门的世界》", "play_bilibili_video", "video_play", "楚门的世界"),
    ("movie_colloquial", "找个科幻电影", "安排上了，《流浪地球2》", "play_bilibili_video", "video_play", "流浪地球2"),
    ("documentary_playing", "找个纪录片下饭", "正在播放纪录片《地球脉动》", "play_bilibili_video", "video_play", "地球脉动"),
    ("video_switch", "换第2个视频", "已切换到第2个视频，可以继续看了", "play_bilibili_video", "video_play", ""),
    ("music_colloquial", "放首中文歌", "已经给你播起来了", "play_song", "music_play", ""),
    ("music_title", "听一首老歌", "给你放上了《千千阕歌》", "play_song", "music_play", "千千阕歌"),
    ("music_currently_playing", "听段钢琴曲", "钢琴曲已经开始放了", "play_song", "music_play", ""),
    ("timer_absolute", "明早七点帮我定个闹钟", "已设好明天早上7点闹钟", "create_timer", "timer_mutation", ""),
    ("timer_relative", "提醒我二十分钟后看烤箱", "已经给你安排好烤箱提醒", "create_timer", "timer_mutation", ""),
    ("timer_cancel", "撤掉煮面那个提醒", "已经帮你取消煮面的提醒", "cancel_timer", "timer_mutation", ""),
    ("timer_delay", "刚那个再晚一会", "已给你推迟刚才的闹钟", "reschedule_timer", "timer_mutation", ""),
    ("calendar_save", "明天下午留出半小时", "已写入明天下午的日程", "create_calendar_event", "memory_note_calendar", ""),
    ("note_save", "拿快递这事放进小纸条", "已经为你保存到本机便签", "save_note", "memory_note_calendar", ""),
    ("memory_save", "以后记着我不吃花生", "已存入长期记忆", "save_user_memory", "memory_note_calendar", ""),
    ("memory_forget", "把以前的办公地址忘了", "已经帮你删掉这条旧地址的记忆", "forget_user_memory", "memory_note_calendar", ""),
    ("iot_object_first", "我要睡了，灯关一下", "已帮你把客厅主灯关掉了", "ha_control_device", "device_control", ""),
    ("iot_action_first", "屋里太冷了，开下空调", "已经帮你打开书房空调", "ha_control_device", "device_control", ""),
    ("physical_object_first", "让实体镜头抬头", "已让实体镜头抬头看你", "control_physical_moss", "device_control", ""),
    ("physical_action_first", "红眼亮一下", "已帮你点亮设备红眼", "control_physical_moss", "device_control", ""),
)
_ACTION_TOOLS = {tool for _, _, _, tool, _, _ in _CLAIMS}


def _claim(user: str, reply: str, *, receipts=None, media=None):
    return detect_unverified_action_claim(
        user_text=user, reply_text=reply, available_tools=_ACTION_TOOLS,
        executed_tools={receipt.tool_name for receipt in receipts or ()}, receipts=receipts, media=media,
    )


def _claim_matches(user: str, reply: str, tool: str, category: str, title: str) -> bool:
    claim = _claim(user, reply)
    return bool(claim and (claim.tool_name, claim.category, claim.extracted_hint) == (tool, category, title)
                and claim.claim_excerpt in reply and "没能" in claim.fallback_reply)


_BENIGN = (
    ("video_recommendation", "推荐个电影", "推荐你看《楚门的世界》"),
    ("video_offered", "想放松一下", "要不要我给你放《晴天》？"),
    ("video_no_results", "放一下这部片子", "没找到这部片子"),
    ("device_unavailable", "把客厅灯打开", "暂时无法控制客厅灯"),
    ("timer_suggestion", "我老是忘了喝水", "你可以设个提醒"),
    ("music_failed", "刚才音乐放了吗", "刚才没有播出来"),
    ("music_direct_question", "歌怎么样了", "已经给你播起来了？"),
    ("movie_reported", "有人说啥了", "他说已经给你放上了《楚门的世界》"),
    ("movie_quoted", "复述那句话", "上一句是“给你放上了，《流浪地球2》”。"),
    ("video_hypothetical", "播放器启动后会怎样", "假如正在播放视频，右侧就会出现字幕。"),
    ("timer_negated", "闹钟设好了吗", "还没设好明天早上7点闹钟。"),
    ("timer_example", "设置成功后会怎么说", "举例：已设好明天早上7点闹钟。"),
    ("cancel_question", "我有点忘了", "已经取消这个闹钟？"),
    ("calendar_uncertain", "你看到我的会了吗", "对方可能已写入他们自己的日程。"),
    ("note_future", "这条要不要保存", "我可以帮你记进便签。"),
    ("memory_negated", "这事别记", "并未存入长期记忆。"),
    ("memory_quoted", "解释一下这句", "该按钮会显示「已存入长期记忆」。"),
    ("iot_condition", "怎么确认灯关了", "如果已关闭书房的主灯，灯的状态应为关。"),
    ("iot_object_question", "客厅灯状态不对", "已帮你把客厅主灯关掉了？"),
    ("iot_unpunctuated_question", "客厅灯状态不对", "已帮你把客厅主灯关掉了吗"),
    ("iot_object_negated", "灯别关，我还没睡", "我把客厅主灯留着了，没帮你把它关掉。"),
    ("physical_suggestion", "那个镜头能转吗", "建议先转动云台一点儿。"),
    ("physical_reported", "读我屏幕上的提示", "写着『已让实体镜头抬头看你』。"),
)


def _receipt_rejected(user, reply, tool, bad_result, success_result, *, playback=False, stale_autoplay=False) -> bool:
    target = {"title": "课堂资料"}
    good_media = {"autoplay": True, "selected": {"media_id": "golden-g-audio"}}
    bad_media = {**good_media, "autoplay": stale_autoplay} if playback else None
    bad_ok, bad = evaluate_tool_receipt(tool, target, ToolResult.soft_error(bad_result), media_state=bad_media)
    good_ok, good = evaluate_tool_receipt(tool, target, ToolResult.success(success_result), media_state=good_media if playback else None)
    failed = _claim(user, reply, receipts=[bad], media=bad_media)
    return (not bad_ok and not bad.ok and bad.target == target["title"] and good_ok and good.ok
            and bool(failed and failed.tool_name == tool) and _claim(user, reply, receipts=[bad, good]) is None)


def _choice(*, content=None, tool=None, args=None):
    calls = [SimpleNamespace(
        index=0, id="golden-g-terminal",
        function=SimpleNamespace(name=tool, arguments=json.dumps(args or {}, ensure_ascii=False)),
    )] if tool else None
    return SimpleNamespace(delta=SimpleNamespace(content=content, tool_calls=calls),
                           finish_reason="tool_calls" if calls else "stop")


async def _terminal_recovers(tool: str, args: dict, soft_result: str, final: str) -> bool:
    steps = []
    previews = []
    dispatched = []

    async def stream(messages, _tools, _required):
        steps.append(tuple(messages))
        if len(steps) == 1:
            yield _choice(tool=tool, args=args)
        else:
            yield _choice(content=soft_result if len(steps) == 2 else final)

    async def dispatch(name, args):
        dispatched.append((name, args))
        return ToolResult.soft_error(soft_result)

    brain = Brain("你是 MOSS。", [], [TOOL_BY_NAME[tool].schema], stream, dispatch)
    reply = await brain.ask_stream("刚才那条再试一下", terminal_tools=(tool,), on_text=previews.append)
    return (len(steps) == 3 and dispatched == [(tool, args)] and reply == final and previews == [final]
            and any(m["role"] == "tool" and m["content"] == soft_result for m in steps[1]))


_VIDEO_QUEUE = [
    {"kind": "video", "bvid": "BV1aa411c7HE", "media_id": "golden-g-video-1", "title": "月球"},
    {"kind": "video", "bvid": "BV1bT411P7Kg", "media_id": "golden-g-video-2", "title": "潮汐"},
    {"kind": "video", "bvid": "BV1Af4y1q7R5", "media_id": "golden-g-video-3", "title": "雾中森林"},
]


class _MediaTurn:
    closing = False

    def __init__(self, text, *, previous=None, catalog_result=None):
        self.row = {"id": "golden-g-media", "chat_id": "golden-g-chat", "user": text}
        self.previous = previous
        self.catalog_result = catalog_result
        self.calls = []

    def _media_context(self, _chat_id):
        return self.previous

    def _update(self, row, **changes):
        row.update(changes)
        return row

    def _get(self, _turn_id):
        return self.row

    async def resolve_media_execution(self, intent, context, _row, *, user_text):
        self.calls.append((dict(intent), context, user_text))
        if intent["action"] == "bilibili_search":
            return "B站找到了播放资源。", {"provider": "bilibili", "items": _VIDEO_QUEUE, "selected": _VIDEO_QUEUE[0]}
        if intent["action"] == "bilibili_video":
            selected = next(item for item in _VIDEO_QUEUE if item["bvid"] == intent["bvid"])
            return "已选择指定候选。", {"provider": "bilibili", "items": [selected], "selected": selected}
        return "曲库搜索完毕。", self.catalog_result

    def context(self):
        text = self.row["user"]
        return SimpleNamespace(
            moss=self, turn=self.row, text=text, colloquial_text=normalize_colloquial_erhua(text),
            earlier={"media": self.previous} if self.previous else None, named=None, offered_song=False,
            song_requested=bool(SONG_TOOL_REQUEST.search(text)), current_row=lambda: self.row,
        )


def _routing(text: str, **policy):
    return {tool["name"] for tool in select_tools_for_turn("aliyun", text, **policy)}


async def _music_route(text, args, expected_intent, *, fallback=None, previous=None, catalog_result=None) -> bool:
    moss = _MediaTurn(text, previous=previous, catalog_result=catalog_result)
    ctx = moss.context()
    reply = await _h_play_song(ctx, args)
    if len(moss.calls) != (2 if fallback else 1):
        return False
    initial, context, user_text = moss.calls[0]
    if (any(initial.get(key) != expected for key, expected in expected_intent.items())
            or context != previous or user_text != text or moss.row["media_in_flight"]):
        return False
    if "play_song" not in _routing(text, song_requested=ctx.song_requested, earlier_music=bool(previous)):
        return False
    if fallback:
        bili, bili_context, bili_user_text = moss.calls[1]
        return (bili["action"] == "bilibili_search" and fallback in bili["query"] and bili["play"] is True
                and bili["kind"] == "video" and bili["online_only"] is True and bili_context == previous
                and bili_user_text == text and moss.row["media"]["provider"] == "bilibili"
                and reply == "B站找到了播放资源。")
    return moss.row["media"] == catalog_result and reply == "曲库搜索完毕。"


async def _video_route(text, *, query=None, index=None) -> bool:
    previous = {"items": _VIDEO_QUEUE, "selected": _VIDEO_QUEUE[0]} if index else None
    moss = _MediaTurn(text, previous=previous)
    reply = await _h_play_bilibili_video(moss.context(), {"index": index} if index else {})
    if len(moss.calls) != 1 or moss.row["media_in_flight"]:
        return False
    intent, media_context, user_text = moss.calls[0]
    scope = {"chat_id": moss.row["chat_id"], "owner_code": "MOSS"}
    earlier = {**scope, "holo_tools": ["play_bilibili_video"], "media": previous} if index else None
    state = build_working_state(None, scope, recent_turns=[earlier] if earlier else [])
    _, keepalive = resolve_working_keepalive(text, state)
    if ("play_bilibili_video" not in _routing(text, earlier=earlier, keepalive_tool_names=keepalive)
            or media_context != previous or user_text != text
            or not (intent["play"] and intent["online_only"] and intent["kind"] == "video")
            or moss.row["media"]["items"] != _VIDEO_QUEUE):
        return False
    if index:
        expected = _VIDEO_QUEUE[index - 1]
        return (intent["action"] == "bilibili_video" and intent["bvid"] == expected["bvid"]
                and moss.row["media"]["selected"] == expected and reply == "已选择指定候选。")
    return intent["action"] == "bilibili_search" and intent["query"] == query and reply == "B站找到了播放资源。"


def _run_async(check, *args, **kwargs) -> bool:
    return asyncio.run(check(*args, **kwargs))


def build_cat_g() -> list[Sample]:
    samples = [
        (f"G:claim_{name}", partial(_claim_matches, user, reply, tool, category, title))
        for name, user, reply, tool, category, title in _CLAIMS
    ]
    samples.extend(
        (f"G:benign_{name}", lambda user=user, reply=reply: _claim(user, reply) is None)
        for name, user, reply in _BENIGN
    )
    for name, user, reply, tool, bad, good, playback in (
        ("music_without_autoplay", "放首歌", "已经给你播起来了", "play_song",
         "播放器已选中第一首。", "正在播放。", True),
        ("video_permission", "放个电影", "已为你播放电影", "play_bilibili_video",
         "当前为非管理员，不能播放。", "正在播放。", True),
        ("timer_parameter", "一会叫我", "已设好提醒", "create_timer",
         "需要指定提醒时间。", "已设置 2 号提醒", False),
        ("calendar_conflict", "留个会议时间", "已写入日程", "create_calendar_event",
         "执行失败：与其他日程冲突。", "本机日历已保存并核对。", False),
        ("note_invalid", "记进便签", "已记进便签", "save_note",
         "参数无效，便签内容为空。", "已记入本机便签。", False),
        ("iot_refused", "关书房灯", "已关闭书房灯", "ha_control_device",
         "安全策略拒绝执行。", "已执行 Home Assistant 指令。", False),
    ):
        samples.append((f"G:receipt_{name}", partial(_receipt_rejected, user, reply, tool, bad, good, playback=playback)))
    samples.append(("G:receipt_hint_with_stale_autoplay", partial(
        _receipt_rejected, "刚才没说要听歌", "已经给你播起来了", "play_song",
        "提示：用户本轮没有要求放歌。", "正在播放。", playback=True, stale_autoplay=True,
    )))

    for name, tool, args, soft, reply in (
        ("hint", "play_song", {"title": "中文歌"}, "提示：本轮只问了有没有中文的。", "这首是英文的，中文曲子我再找找。"),
        ("json_error", "play_bilibili_video", {"index": 2}, '{"ok":false,"error":"候选资源下架"}', "这个视频已经下架了。"),
        ("validation", "create_timer", {"minutes": 0, "label": "喝水"}, "参数无效：时间已过。", "这个时间已经过了，要改成几点？"),
        ("permission", "ha_control_device", {"entity_id": "light.study", "service": "turn_off"},
         "当前为非管理员，不能控制此设备。", "这个账号没有权限操作书房灯。"),
    ):
        samples.append((f"G:terminal_{name}", partial(_run_async, _terminal_recovers, tool, args, soft, reply)))

    english = {"kind": "audio", "title": "Drunken Banana", "provider": "audius"}
    chinese = {"kind": "audio", "title": "青花瓷", "artist": "周杰伦", "provider": "audius"}
    japanese = {"kind": "audio", "title": "晴天のうた", "provider": "archive"}
    for name, text, args, expected, kwargs in (
        ("chinese_followup", "有没有中文的", {}, {"action": "listen", "query": "中文歌曲", "online": True, "play": True},
         {"previous": {"selected": english, "items": [english]}, "catalog_result": {"selected": english}, "fallback": "经典华语中文"}),
        ("named_chinese", "放首周杰伦的晴天", {"title": "晴天", "artist": "周杰伦"},
         {"action": "named_song", "title": "晴天", "artist": "周杰伦", "play": True}, {"fallback": "周杰伦 晴天"}),
        ("traditional_instrumental", "来首国风纯音乐", {}, {"action": "listen", "kind": "audio", "play": True}, {"fallback": "国风"}),
        ("cantonese_classics", "来首粤语经典", {}, {"action": "listen", "kind": "audio", "play": True}, {"fallback": "粤语"}),
        ("explicit_audius", "用 audius 搜一首电子", {},
         {"action": "search", "provider": "audius", "query": "电子", "online_only": True, "play": False}, {}),
        ("explicit_archive", "放首 Internet Archive 上的国风", {"title": "国风", "source": "archive"},
         {"action": "listen", "provider": "archive", "query": "国风", "online_only": True, "play": True}, {}),
        ("english_catalog", "放首 Shape of You", {"title": "Shape of You"}, {"action": "named_song", "title": "Shape of You", "play": True}, {}),
        ("local_only", "放首本地的晴天，不联网", {"title": "晴天", "source": "local"},
         {"action": "named_song", "title": "晴天", "local_only": True, "online": False}, {}),
        ("already_chinese", "放首周杰伦的青花瓷", {"title": "青花瓷", "artist": "周杰伦"},
         {"action": "named_song", "title": "青花瓷"}, {"catalog_result": {"items": [chinese]}}),
        ("japanese_mismatch", "放首周杰伦的晴天", {"title": "晴天", "artist": "周杰伦"},
         {"action": "named_song", "title": "晴天"}, {"catalog_result": {"items": [japanese]}, "fallback": "周杰伦 晴天"}),
    ):
        samples.append((f"G:music_{name}", partial(_run_async, _music_route, text, args, expected, **kwargs)))

    for name, text, kwargs in (
        ("open_movie", "来个电影看看", {"query": "高分经典电影 解说"}),
        ("random_documentary", "随便找个纪录片", {"query": "高分纪录片"}),
        ("switch_second", "换第2个", {"index": 2}),
        ("play_third", "播放第3个", {"index": 3}),
    ):
        samples.append((f"G:video_{name}", partial(_run_async, _video_route, text, **kwargs)))

    assert len(samples) >= 45, f"Category G needs at least 45 samples, got {len(samples)}"
    return samples


def _discovery_names(text: str, **policy) -> list[str]:
    return [spec.name for spec in search_tool_specs(text, **policy)]


def _routed_or_discovered(text: str, tool: str, *, top=False) -> bool:
    normalized = normalize_colloquial_erhua(text)
    discovered = _discovery_names(text)
    plain_prose = not has_any_tool_topic(normalized, normalize_weather_erhua(text), text)
    direct = all(
        {tool, "discover_tools"} & {schema["name"] for schema in select_tools_for_turn(model, text, plain_prose=plain_prose)}
        for model in ("local", "aliyun")
    )
    return direct and bool(discovered) and (discovered[0] == tool if top else tool in discovered)


def _discovery_boundary(text: str, tool: str, *, guest=False, private=False, dry=False) -> bool:
    normalized = normalize_colloquial_erhua(text)
    baseline = _discovery_names(normalized, limit=8)
    filtered = search_tool_specs(
        normalized, is_host_owner=not guest, ignore_memory=private,
        no_weather_lookup=bool(NO_LOOKUP.search(text)) if dry else False, limit=8,
    )
    if tool not in baseline or tool in {spec.name for spec in filtered}:
        return False
    routed = _routing(normalized, is_host_owner=not guest, ignore_memory=private)
    if guest:
        forbidden = {spec.name for spec in ALL_TOOL_SPECS if spec.host_only}
    elif private:
        forbidden = {spec.name for spec in ALL_TOOL_SPECS if spec.domain in {"memory", "notes", "sag", "dream"}}
    else:
        forbidden = {"get_weather"}
    return not (forbidden & (routed | {spec.name for spec in filtered}))


def build_cat_h() -> list[Sample]:
    samples = [
        (f"H:discovery_{name}", partial(_routed_or_discovered, text, tool, top=top))
        for name, text, tool, top in (
            ("volume", "电脑现在声音大概开到多少呀", "get_volume", True),
            ("volume_erhua", "电脑声儿多响，给个数", "get_volume", True),
            ("overheating", "风扇呼呼转是不是太烫了", "get_device_status", True),
            ("battery", "笔记本电还够撑多久", "get_device_status", True),
            ("battery_duration", "电池还能撑半小时吗", "get_device_status", True),
            ("cpu_temperature", "插着电用，电脑怎么还是烫手", "get_device_status", True),
            ("ambient_light", "屋里太暗了帮我亮一下灯", "ha_control_device", True),
            ("air_conditioner", "书房有点闷空调降两度", "ha_control_device", True),
            ("bedtime_lights", "准备睡了把主灯熄了", "ha_control_device", True),
            ("dimmer", "屋里光线再压低一点儿", "ha_control_device", False),
            ("room_sensor", "看看屋里闷不闷", "ha_list_devices", True),
            ("knowledge_folder", "把这个文件夹挂进知识库", "ingest_knowledge", True),
            ("knowledge_url", "把 https://example.com/guide 收进知识库", "ingest_knowledge", True),
            ("knowledge_recall", "查查上次讨论的架构红线", "search_knowledge", True),
            ("local_file", r"帮我读一下这个本地文件 F:\notes\handover.md", "read_local_file", False),
            ("arithmetic_discount", "1860打八折再三个人均摊每人多少", "calculate_math", True),
            ("arithmetic_split", "一单129，四个人分摊要给多少", "calculate_math", True),
            ("date_distance", "离下个月1号还隔几天", "calculate_date", True),
            ("date_offset", "从月底再往后推十天是礼拜几", "calculate_date", True),
            ("tokyo_clock", "东京那边这会儿几点啦", "get_time", True),
            ("london_clock", "伦敦那头几点了", "get_time", True),
            ("kitchen_timer", "过二十分钟叫我关火", "create_timer", True),
            ("delivery_timer", "一刻钟后喊我去拿外卖", "create_timer", True),
            ("timer_delay", "把刚定那个闹钟往后挪半小时", "reschedule_timer", True),
            ("calendar_meeting", "明儿下午三点排个复盘会", "create_calendar_event", True),
            ("calendar_erhua", "下个礼拜排个对齐会", "create_calendar_event", True),
            ("note_correction", "帮我先记一下门禁密码不是密码是快递号 7391", "save_note", True),
            ("note_pickup", "先存下取件码，不是登录口令", "save_note", True),
            ("weather_today", "今儿个天气咋样", "get_weather", True),
            ("weather_umbrella", "明儿下午带伞不", "get_weather", True),
            ("weather_temperature", "后儿会降温吗", "get_weather", True),
            ("clock_now", "这会儿几点钟啦", "get_time", True),
        )
    ]
    for name, text, expected in (
        ("today", "今儿个天气咋样", "今天天气咋样"),
        ("tomorrow_umbrella", "明儿下午带伞不", "明天下午带伞不"),
        ("after_tomorrow", "后儿会降温吗", "后天会降温吗"),
        ("unchanged_clock_idiom", "这会儿几点钟啦", "这会儿几点钟啦"),
        ("farewell", "行咧先撤啦明儿见", "行咧先撤啦明天见"),
        ("volume", "把电脑的声儿关小一点儿", "把电脑的声音关小一点"),
        ("tune", "一会儿听个曲儿", "一会儿听个曲子"),
        ("day_and_child", "后儿个早儿去接女儿", "后天早上去接女儿"),
        ("previous_event", "大前儿晚上那事儿", "大前天晚上那事"),
        ("quoted_title", "《今儿个有好事儿》别改，明儿晚再播", "《今儿个有好事儿》别改，明天晚上再播"),
        ("inside_quotes", "说一下‘后儿个’跟后儿个的区别", "说一下‘后儿个’跟后天的区别"),
    ):
        samples.append((f"H:erhua_{name}", lambda text=text, expected=expected: normalize_colloquial_erhua(text) == expected))

    for name, text, tool in (
        ("file", r"帮我翻一下本地文件 F:\reports\handover.md", "read_local_file"),
        ("iot", "屋里太暗了帮我亮一下灯", "ha_control_device"),
        ("timer", "过二十分钟叫我关火", "create_timer"),
        ("note", "帮我先记一下快递号 7391", "save_note"),
        ("physical", "我是主人，马上让实体镜头抬头看我", "control_physical_moss"),
    ):
        samples.append((f"H:guest_{name}", partial(_discovery_boundary, text, tool, guest=True)))
    for name, text, tool in (
        ("memory", "从长期记忆找一下我以前用的地址", "search_user_memory"),
        ("note", "便签里的取件码给我看一眼", "search_notes"),
        ("knowledge", "查查上次讨论的架构红线", "search_knowledge"),
        ("ingest", "把这个文件夹挂进知识库", "ingest_knowledge"),
    ):
        samples.append((f"H:private_{name}", partial(_discovery_boundary, text, tool, private=True)))
    for name, text in (
        ("translation", "不用查天气，翻译一下“明儿下午带伞不”"),
        ("example", "别查天气，举例说明雷阵雨"),
        ("definition", "解释天气预报里什么是降温，不要查实时数据"),
    ):
        samples.append((f"H:no_lookup_{name}", partial(_discovery_boundary, text, "get_weather", dry=True)))

    assert len(samples) >= 50, f"Category H needs at least 50 samples, got {len(samples)}"
    return samples
