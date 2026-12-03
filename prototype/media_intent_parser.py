"""Pure media intent parsing, regex classifiers, reference resolution, and context formatting.

Leaf module extracted from `media_chat.py` (zero imports from brain.* / core / serve / aiohttp).
All public symbols are re-exported verbatim by `media_chat.py` for 100% backwards compatibility.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import re
import sys
import unicodedata
from urllib.parse import parse_qs, urlsplit

from colloquial_zh import normalize_colloquial_erhua
from local_media.library import BROWSER_UNSUPPORTED_AUDIO, compact

KINDS = {"音频": "audio", "歌曲": "audio", "音乐": "audio", "歌": "audio",
         "视频": "video", "影片": "video", "电影": "video", "图片": "image", "照片": "image", "图像": "image"}
LABELS = {"audio": "音频", "video": "视频", "image": "图片"}
SOURCE_ISSUES = {"denied": "读取权限受限", "stale": "文件或目录已变化，请更新媒体索引",
                 "new": "尚未建立索引", "partial": "只有部分目录可读", "offline": "当前不可用"}


def describe_sources(problems):
    return "。".join(f"来源 {s['id']} {SOURCE_ISSUES.get(s['state'], '需要更新索引')}" for s in problems) + "。"


FILTER = "|".join(KINDS)
NUMBER = "零一二三四五六七八九十"
ORDINAL = r"(?:第\s*)?(?P<number>\d{1,3}|[零一二两三四五六七八九十]{1,3})\s*(?P<unit>首|个|条|段)?"
REFERENCE = re.compile(r"(?:(?:那就|就|请|帮我|给我|麻烦)\s*)*"
                       r"(?P<verb>切换到|换成|换到|切到|换|播放|试听|预览|选择|选|我想听|我要听|我听|想听|听|放|播)?\s*(?:一下)?"
                       r"(?P<target>上一首|下一首|上首|下首|上一个找到的|上一个|上一段|这个|这首|那首|刚才的|上次的|"
                       + ORDINAL + r")\s*(?:的)?(?P<tail>片段|歌曲|音频|歌)?")
SONG_CORRECTION = re.compile(r"(?:(?:先|暂时)\s*)?(?:不是|不要|别|不用)\s*([^,;。]+?)\s*[,;。]\s*(.+)")
SONG_DENIAL = re.compile(r"(?:(?:还是|那就|先|暂时|请)\s*)*(?:别|不要|不用|不准|不必|请勿)\s*(?:再|自动)?(.+)")
PLAY_REFERENCE_VERBS = {"切换到", "换成", "换到", "切到", "换", "播放", "试听", "我想听", "我要听", "我听", "想听", "听", "放", "播"}
MEDIA_REF = re.compile(r"歌|曲|音轨|专辑|采样率|片段|版本|歌单|选中|候选|刚才选|刚才听")
QUESTION = re.compile(r"[？?]|吗[。!！]?$|能否|可不可以|能不能|是否|如何|怎么|为什么")
NEGATION = re.compile(r"不(?:要|用|必|许|需要|想|准|再)|别|禁止|先不|暂不")
DELEGATED_PICK = r"随便|随意|任意|随机"
PLAY_PREFIX = rf"(?:(?:请|那就|那|先|再|顺便|赶紧|帮我|给我|麻烦|直接|{DELEGATED_PICK})\s*)*"
POLITE_AUDIO_REQUEST = re.compile(
    r"(?:(?:你|您)\s*)?(?:(?:能不能|可不可以|是否能|能否|可以|能|请|麻烦(?:你|您)?)\s*)?"
    rf"(?P<request>(?:帮我|给我)\s*(?:(?:{DELEGATED_PICK})\s*)?(?:播放|播|放|来|选|挑|搜索|查找|找找|搜|找)\s*[^，,；;。！？?\n]+?)"
    r"\s*(?:(?:可以|行)吗|好吗|吗)?"
)
ANY_SONG = r"(?:随便|随意|任意)(?:给我|帮我)?(?:播放|放|来|播|选|挑)?(?:一[首手]|首)(?:歌曲|歌|音乐)?"
SONG_PICK = re.compile(
    PLAY_PREFIX + r"(?:再\s*)?"
    r"(?:来|放|播(?:放)?|(?:我想|我要|想|要)?听|选|挑)\s*(?:一?[首手个]|首|个)\s*"
    r"(?P<contextual>(?:(?:适合|合适)(?:现在|此时此刻|此刻|这个时候|眼下|这会儿|当下)(?:听)?|"
    r"(?:现在|此时此刻|此刻|这个时候|眼下|这会儿|当下)(?:适合|合适)?听)的?)?"
    r"(?:歌曲|歌|音乐|曲子)(?:听(?:听|一下))?(?:吧|呗|呀|啊|好了)?"
)
MUSIC_TASTE_PICK = re.compile(
    r"(?:(?:请|帮我)\s*)?(?:按(?:照)?|照着?|根据)"
    r"我(?:(?:平时)?的(?:音乐|听歌)?(?:偏好|喜好|口味)|平时(?:爱|喜欢)听的)[，,\s]*"
    r"(?:(?:帮我|给我)\s*)?(?:放|播(?:放)?|来|选|挑)\s*(?:一首|首)(?:歌|歌曲|音乐)?(?:吧|呗|呀|啊)?"
)
SONG_BACKGROUND = re.compile(
    r"(?:(?:请|那就|帮我|给我|再|随便|随意|随机)\s*)*"
    r"(?:来|放|播(?:放)?|(?:我想|我要|想|要)?听)\s*(?:一点|点|一些)\s*"
    r"(?:歌曲|歌|音乐|曲子)(?:听(?:听|一下))?(?:吧|呗|呀|啊|好了)?"
)
SONG_SWITCH = re.compile(
    r"(?:(?:请|那就|帮我|给我|再|随机)\s*)*(?:换|再来)\s*(?:一首|首)\s*"
    r"(?P<noun>歌曲|歌|音乐)?(?:吧|呗|呀|啊|好了)?"
)
ARTIST_ANY_SONG = re.compile(
    r"(?:(?:就|那就|那|我想听|想听|我要听)\s*)?"
    r"(?P<artist>[^《》“”‘’「」『』\n，,；;。！？?]{1,64}?)的(?:是|歌曲|歌|音乐)?[，,：:\s]*"
    + ANY_SONG + r"(?:吧|呗|好了|呀|啊)?"
)
ARTIST_PICK = re.compile(
    r"(?:(?:那|就)\s*)?" + PLAY_PREFIX
    + r"(?P<play>(?:再)?(?:来|放|播(?:放)?|(?:我想|我要|想|要)?听|选|挑)\s*(?:一[首手]|首)\s*)?"
    r"(?P<artist>[^《》“”‘’「」『』\n，,；;。！？?]{1,64}?)的(?:吧|呗|呀|啊|就行|也行)?"
)
TRACK_LABEL = re.compile(r"(?:(?:请|帮我)?(?P<verb>播放|试听|我想听|我听|搜索|查找)\s*)?"
                         r"(?P<title>[^·•\n，,。！？?]{1,72}?)\s+[·•]\s+(?P<artist>[^·•\n，,。！？?]{1,48})")
PLAY_CLAIM = re.compile(
    r"(?<!没)(?<!未)(?<!不)(?<!还没)(?<!没能)(?<!暂未)(?<!无法)(?<!没办法)"
    r"(?<!要不要)(?<!要不要我)(?<!需要我)(?<!要我)(?<!让我)(?<!可以)(?<!我能)(?<!如果)(?<!假如)(?<!如果我)(?<!假如我)"
    r"(?<!说)(?<!\")(?<!')(?<!“)(?<!「)(?<!『)"
    r"(?:"
    r"(?:已经|正在|已|刚刚|刚才)(?:为(?:您|你)|帮(?:您|你)|给(?:您|你))?(?:开始|成功)?(?:播放|播出|放了|放上|播上|打开了)|"
    r"(?:播放|播出)(?:了《|成功|完毕)|"
    r"(?:给|帮|为)(?:您|你)(?:放上了?|播上了?|打开了?|放了|播了|播放了|放一?首《|播一?首《)|"
    r"(?:给|帮|为)(?:您|你)?安排上了[，,\s]*《|安排上了[，,\s]*《|"
    r"放起来了|播起来了|开播了|(?:点开|加载|载入)了《|"
    r"已在\s*B\s*站找到.{0,16}视频|正在加载第\s*\d+\s*个|已切换到第\s*\d+\s*个视频"
    r")",
    re.I,
)
DISCOURSE_LEADIN = re.compile(
    r"^(?:(?:算了|好吧|行吧|那好吧|没事|没关系|对了|顺便|嗯|哎|唉|我说|我是说|我想说|那就|那)\s*[，,、。！!：:\s]*)+"
)
CATALOG_QUERY = re.compile(
    r"(?:(?:请问|那(?:么)?|顺便|帮我|给我)?\s*)?"
    r"(?:看看|查一下|查查看|列出|告诉我|说说|介绍一下)?\s*"
    r"(?:(?:你的?|我的?|本机|本地|当前|这里|你这里)(?:的)?)?"
    r"(?:媒体库|多媒体库|曲库|歌库|本地音乐|曲目库|音乐库)"
    r"(?:里(?:面)?|中)?(?:目前|现在|一共|总共|都)?"
    r"(?:都有?(?:哪些|什么|谁的?)(?:歌(?:曲|手|单)?|音乐|分类|内容|曲目)?|有哪些(?:歌手|分类|歌(?:曲|单)?|音乐|曲目)|有多少(?:首(?:歌|曲)?|歌|曲目|歌手))"
    r"(?:呀|啊|呢|吗)?$"
)
LOCAL_PLAY_ANY = re.compile(
    r"(?:(?:请|那就|帮我|给我|麻烦|直接|随便|随意|随机)\s*)*"
    r"(?:播放|放|播|听|来)\s*(?:一?[首点些个]?)?\s*(?:本地|本机)(?:的)?(?:音乐|歌曲|歌|曲子)(?:吧|呗|呀|啊|好了)?"
)
CALM_MOOD_RE = re.compile(r"助眠|睡前|睡眠|催眠|安静|舒缓|放松|解压|疗愈|轻音乐")
CALM_EXCLUDE_KEYWORDS = ("鼓", "锣", "战", "摇滚", "进行曲", "DJ", "劲爆", "冲锋")
CALM_PREFER_KEYWORDS = ("班得瑞", "钢琴", "吉他", "古筝", "长笛", "催眠", "雨", "月光", "风", "梦", "夜", "温柔", "秋", "春", "海")
MOOD_CATEGORIES = (
    (re.compile(r"助眠|睡前|睡眠|催眠|安静|舒缓|放松|解压|疗愈|轻音乐|纯音乐|钢琴曲?|背景音乐|白噪音"), "2-纯音乐", "纯音乐"),
    (re.compile(r"国风|古风|中国风"), "3-国风", "国风"),
    (re.compile(r"流行(?:歌曲?|音乐)?"), "1-流行", "流行"),
    (re.compile(r"儿歌|童谣|儿童歌曲?"), "4-儿歌", "儿歌"),
)
MOOD_SONG_REQUEST = re.compile(
    PLAY_PREFIX + r"(?:再\s*)?"
    r"(?:换(?:成|到)?|切(?:换)?(?:成|到)?|来|放|播(?:放)?|(?:我想|我要|想|要)?听|选|挑)\s*"
    r"(?:一?[首点些个]\s*)?"
    r"(?P<mood>助眠|睡前|睡眠|催眠|安静|舒缓|放松|解压|疗愈|轻音乐|纯音乐|钢琴曲?|背景音乐|白噪音|国风|古风|中国风|流行|儿歌|童谣)"
    r"(?:的)?(?:轻音乐|纯音乐|背景音乐|钢琴曲?|歌曲|歌|音乐|曲子)?(?:听(?:听|一下))?(?:吧|呗|呀|啊|好了)?"
)

SUBTITLE_SEARCH = re.compile(
    r"^(?:(?:请|帮我|麻烦|给我)\s*)*(?:(?:在|从)(?:本地|我的)?(?:视频库|媒体库|视频|电影)(?:里|中)?\s*)?"
    r"(?:搜(?:索|一下)?|检索|查找|查一下|找(?:一下|一找|找)?)(?:这句|这段|一句|一段)?"
    r"(?:视频|电影)?(?:字幕|台词)(?:里|中)?(?:的)?\s*[：:]?\s*(.+)$")
CUE_REFERENCE = re.compile(
    r"(?:(?:那就|就|再|请|帮我|给我|麻烦)\s*)*"
    r"(?P<verb>切换到|换成|换到|播放|打开|看|放|播|预览|选择|选中|选)?\s*"
    r"(?:第\s*(?P<number>\d{1,3}|[零一二两三四五六七八九十]{1,3})\s*(?:段(?:台词|字幕|片段)?|条(?:台词|字幕)?)"
    r"|(?P<offset>[上下])(?:一段(?:台词|字幕|片段)?|一条(?:台词|字幕)|一个片段)"
    r"|(?:这|那|刚才那)段(?:台词|字幕|片段)?)(?:吧|呗|好了)?"
)
FRAME_SEARCH = re.compile(
    r"(?:(?:请|帮我|麻烦)\s*)*(?:(?:搜(?:索)?|检索|查(?:找|一下)?|找(?:一下)?)(?:一下)?(?:本地视频|视频)?|在)\s*"
    r"《(?P<title>[^《》\n]{1,100})》\s*(?:从(?:第)?(?P<start>\d{1,6})\s*秒(?:开始|起)?)?\s*(?:的)?画面"
    r"(?:里(?:面)?|上|中)?(?:的)?\s*(?:(?:查找|查|找|搜索|出现过)?(?:的)?(?:文字|字样)|(?:查找|找|搜索)(?=[“‘「『'\"]))\s*[：:]?\s*"
    r"(?P<query>[^\n]{0,120})")

DIRECT_PLAY = re.compile(r"(?:(?:请|那就|现在|直接|就|赶紧)\s*)+(?:播(?:放)?|放)(?:这(?:一)?首|它)?(?:吧|啊|呀|呗)?"
                         r"(?:[,，。!！\s]+(?:别废话了?|不用再问了?|别问了?|不用问了?))?[。!！]*")


def subtitle_time(seconds):
    minutes, ms = divmod(round(seconds * 1000), 60000)
    hours, minutes = divmod(minutes, 60)
    prefix = f"{hours:d}:" if hours else ""
    return f"{prefix}{minutes:02d}:{ms//1000:02d}.{ms%1000:03d}"


def subtitle_query(text):
    match = (SUBTITLE_SEARCH.fullmatch(text) or re.fullmatch(r"(?:字幕|台词)\s*[：:]\s*(.+)", text)
             or re.fullmatch(r"(?:哪部|哪个)(?:视频|电影)(?:里|中)?(?:出现过|说过|提到过|有)\s*[“‘「《'\"](.+)[”’」》'\"](?:这句台词)?", text)
             or re.fullmatch(r"[“‘「《'\"](.+)[”’」》'\"](?:这句)?(?:台词)?(?:出自|出现在哪|是哪|在哪)(?:哪)?(?:一)?(?:部|个)?(?:视频|电影|片段)(?:里|中|里的台词)?", text))
    return match[1].strip(" \t“”‘’「」《》'\"") if match else ""


def same_media_choice(item, selected):
    return bool(item.get("media_id")) and item["media_id"] == selected.get("media_id") and item.get("subtitle") == selected.get("subtitle")


def cue_list(items):
    return bool(items and all(item.get("kind") == "video" and item.get("subtitle") for item in items))


def track_label(text, context):
    value = unicodedata.normalize("NFKC", text).strip().rstrip("。!").strip()
    match = TRACK_LABEL.fullmatch(value)
    if not match or NEGATION.search(value) or QUESTION.search(value) or re.search(r"草稿|保存|写入", value):
        return None
    title, artist = match["title"].strip(" 《》“”"), match["artist"].strip()
    if not title or not artist:
        return None
    verb = match["verb"]
    return {"action": "track_label", "title": title, "artist": artist, "mode": "excerpt" if verb == "试听" else "track",
            "play": verb in {"播放", "试听", "我想听", "我听"} or (not verb and bool(context and context.get("items")))}


def track_key(text):
    return " ".join(unicodedata.normalize("NFKC", str(text or "")).casefold().split())


def browser_audio_supported(item):
    return Path(item.get("path") or "").suffix.lower() not in BROWSER_UNSUPPORTED_AUDIO


def followup_song(text, context, turns, player=None, queued_player=None, *, identified_audio=None):
    if not turns or not DIRECT_PLAY.fullmatch(text.strip()):
        return None
    chat = turns[-1].get("chat_id")
    for turn in reversed(turns[-4:]):
        if turn.get("chat_id") != chat or turn.get("status") != "replied":
            break
        media = turn.get("media") or {}
        identified = identified_audio if turn is turns[-1] else None
        if identified and "unavailable_ordinal" in identified:
            return {"action": "select", "current": True, "play": True, "mode": "track"}
        selected = identified or media.get("suggested") or media.get("selected")
        if selected and selected.get("kind") == "audio":
            key = selected["media_id"]
            if player and player.get("media_id") == key and player.get("state") in {"playing", "buffering"}:
                state = "正在本页播放" if player["state"] == "playing" else "正在本页缓冲"
                return {"action": "playback_note", "note": f"《{selected['title']}》{state}。", "identified_audio": identified}
            if queued_player and queued_player.get("media_id") == key:
                return {"action": "playback_note", "note": f"《{selected['title']}》正在本页等待开播。", "identified_audio": identified}
            if identified:
                return {"action": "select", "current": True, "play": True, "mode": "track"}
            items = (context or {}).get("items") or []
            index = next((i for i, item in enumerate(items, 1) if item.get("media_id") == key), None)
            if index is not None:
                return {"action": "select", "index": index, "play": True, "mode": "track"}
            return {"action": "named_song", "title": selected["title"], "artist": selected.get("artist", ""),
                    "play": True, "mode": "track"}
        if DIRECT_PLAY.fullmatch(turn["user"].strip()):
            continue
        if not turn.get("source") and len(turn["user"].strip()) <= 80:
            return {"action": "retry_named", "text": turn["user"]}
        break
    return {"action": "playback_note", "note": "这段对话里暂时没有待播放的曲目。"}


def version_label(item, items):
    peers = [p for p in items if track_key(p.get("title")) == track_key(item.get("title"))
             and track_key(p.get("artist")) == track_key(item.get("artist"))]
    if len(peers) < 2 or not item.get("path"):
        return ""
    path = Path(item["path"])
    if sum(Path(p.get("path") or "").name.casefold() == path.name.casefold() for p in peers) > 1:
        return str(Path(path.parent.name) / path.name)
    return path.name


def recover_artist_request(text, turns, chat_id, latest_start=None):
    reactions = {"啥玩意", "什么玩意", "哎", "唉"}
    retry = {"怎么没放", "怎么没播", "怎么没播放", "那就放啊", "那就播啊", "再试一次"}
    def wording(s):
        return s.strip().rstrip("。！？!?…").strip()
    followup = wording(text)
    if followup not in reactions | retry:
        return None
    cutoff = datetime.now(timezone.utc) - timedelta(minutes=30)
    for turn in reversed(turns[-3:]):
        if turn.get("chat_id") != chat_id or turn.get("status") != "replied":
            return None
        try:
            if datetime.fromisoformat(turn["created_at"]) < cutoff:
                return None
        except (KeyError, ValueError, TypeError):
            return None
        original = wording(turn.get("user", ""))
        media = turn.get("media") or {}
        started = (turn.get("browser_playback") or {}).get("event") == "started"
        if turn.get("retried_artist_turn") and followup in retry:
            note = "上次重试已收到开始播放的回执。" if started else "上次重试还没有收到开始播放的回执。"
            return {"action": "playback_note", "note": note}
        if media.get("autoplay") or started or media.get("playback") or turn.get("receipt"):
            return None
        actions = set(turn.get("media_actions") or ())
        tools_used = {entry.get("tool") for entry in turn.get("native_receipts") or ()}
        if actions - {"search"} or tools_used - {"search_media"}:
            return None
        if original in reactions:
            continue
        if not (actions or tools_used) or not media.get("items"):
            return None
        intent = classify(original, None)
        if not intent or intent["action"] != "listen" or not intent.get("artist"):
            return None
        if latest_start and latest_start.get("at"):
            try:
                if datetime.fromisoformat(latest_start["at"]) >= datetime.fromisoformat(turn["created_at"]):
                    return None
            except (TypeError, ValueError):
                return None
        if followup in reactions:
            return {"action": "playback_note", "note": "刚才只收到了歌曲检索结果，播放器没有确认切歌。"}
        return {**intent, "retried_artist_turn": turn["id"]}
    return None


def verified_media_answer(answer, media=None, receipts=()):
    def asserted_play_claim():
        for match in PLAY_CLAIM.finditer(answer):
            before = answer[:match.start()]
            if any(before.rfind(opener) > before.rfind(closer) for opener, closer in (("“", "”"), ("「", "」"), ("『", "』"))):
                continue
            if any(before.count(mark) % 2 for mark in ('"', "'", "`")):
                continue
            clause_start = max((before.rfind(mark) for mark in "，,。；;！!？?\n"), default=-1) + 1
            if re.search(r"如果|假如|假设|要是|比如|例如|没能|无法|还没|暂未|要不要|需要我|推荐|建议|模型说|回复是|例子|示例", before[clause_start:]):
                continue
            return True
        return False

    if not asserted_play_claim() and not re.search(r"(?:源文件|音轨)时长已(?:经)?(?:估算|推算)", answer):
        return answer
    view = media or {}
    played = next((record["result"] for record in receipts if record["tool"] == "play_media"
                   and record["result"].get("status") == "played"), None)
    if played is None and view.get("autoplay") and (view.get("playback") or {}).get("status") == "played":
        played = view["playback"]
    if played:
        return f"测试播放器已播完《{played['title']}》的 {played['clip_s']:g} 秒片段。"
    if view.get("autoplay") and view.get("play_mode") == "track" and view.get("selected"):
        return f"已向浏览器请求播放《{view['selected']['title']}》。"
    return "本轮没有收到播放器的播放回执。"


def ordinal_number(value):
    if value.isdigit():
        return int(value)
    value = value.replace("两", "二")
    if "十" in value:
        tens, _, ones = value.partition("十")
        if len(tens) > 1 or len(ones) > 1 or "十" in ones:
            return 0
        return (NUMBER.index(tens) if tens else 1) * 10 + (NUMBER.index(ones) if ones else 0)
    return NUMBER.index(value) if len(value) == 1 else 0


def reference_position(match):
    if match["number"]:
        return {"index": ordinal_number(match["number"])}
    if match["target"] in {"上一首", "上首", "下一首", "下首"}:
        return {"offset": -1 if match["target"].startswith("上") else 1}
    return {"current": True}


def audio_reference(match):
    return "首" in match["target"] or match["tail"] in {"歌曲", "音频", "歌"} or match["verb"] == "试听"


def selection_intent(match):
    verb, target, unit, tail = (match[key] for key in ("verb", "target", "unit", "tail"))
    mode = "excerpt" if tail == "片段" or unit == "段" or target == "上一段" or verb == "试听" else "track"
    intent = {"action": "select", "play": verb not in {"预览", "选择", "选"}, "mode": mode, **reference_position(match)}
    if audio_reference(match):
        intent["kind"] = "audio"
    return intent


def corrected_song_reference(value, context, focused):
    clauses = SONG_CORRECTION.fullmatch(value)
    if not clauses:
        return None
    first, last = clauses.groups()
    rejected = REFERENCE.fullmatch(first.strip())
    if not rejected or not audio_reference(rejected):
        return None
    final_clause = re.split(r"[,;。]", last)[-1].strip()
    denial = SONG_DENIAL.fullmatch(final_clause)
    if denial:
        denied_text = denial[1].rstrip("?").removesuffix("吗").removesuffix("了").strip()
        target = REFERENCE.fullmatch(denied_text)
        if denied_text in PLAY_REFERENCE_VERBS or (target and audio_reference(target)):
            return {"action": "no_play"}
    if re.match(r"(?:只是问|只问|只是想问)\s*(?:这首|上一首|下一首|第[零一二两三四五六七八九十0-9]+首)", final_clause):
        return {"action": "no_play"}
    requested = REFERENCE.fullmatch(last.rstrip("?").removesuffix("吗").strip())
    if not requested or not audio_reference(requested) or requested["verb"] not in PLAY_REFERENCE_VERBS:
        return None
    if QUESTION.search(last):
        return {"action": "no_play"}
    if not focused:
        return {"action": "playback_note", "note": "当前对话没有可切换的歌曲列表。"}
    rejected_position, requested_position = map(reference_position, (rejected, requested))

    def index(position):
        if "index" in position:
            return position["index"]
        selected = context.get("selected") or {}
        if position.get("current"):
            selected = context.get("suggested") or selected
        return next((n + position.get("offset", 0) for n, item in enumerate(context.get("items") or (), 1)
                     if same_media_choice(item, selected)), None)

    rejected_index = index(rejected_position)
    if rejected_position == requested_position or (rejected_index is not None and rejected_index == index(requested_position)):
        return {"action": "no_play"}
    return selection_intent(requested)


def media_reference(text, context, focused):
    value = unicodedata.normalize("NFKC", text).strip().rstrip("。!").strip()
    items = (context or {}).get("items") or []
    cue = CUE_REFERENCE.fullmatch(value)
    if cue and cue_list(items):
        if not focused or QUESTION.search(text):
            return None
        intent = {"action": "select", "play": cue["verb"] not in {"预览", "选择", "选中", "选"},
                  "mode": "video", "cue_navigation": True}
        if cue["number"]:
            return {**intent, "index": ordinal_number(cue["number"])}
        if cue["offset"]:
            return {**intent, "offset": -1 if cue["offset"] == "上" else 1}
        return {**intent, "current": True}
    music = bool(context and ((context.get("selected") or {}).get("kind") == "audio"
                 or any(i.get("kind") == "audio" for i in context.get("items", ()))))
    focused = bool(focused and music)
    about_name = r"叫(?:什么|啥)(?:名字|歌曲?|曲子)?|名称(?:是)?什么|是(?:什么歌|哪首歌?)|歌名(?:是)?(?:什么|啥)"
    about_artist = r"(?:是)?谁唱的|歌手(?:是)?谁|(?:是)?(?:哪位|哪个)歌手唱的"
    field = f"(?:{about_name}|{about_artist})"
    detail = re.fullmatch(r"(?:那(?:么)?\s*)?(?:只(?:告诉我|问一下))?\s*" + ORDINAL
                          + r"(?:歌曲?)?(?:的)?(?:(?:歌名和歌手|曲名和歌手)(?:分别)?(?:是)?什么|"
                          + field + r"(?:\s*(?:[,;、?]|以及|和|还有)\s*" + field + r")?)"
                          r"(?:[，,]?\s*(?:别|不要|不用)播放)?[?]?", value)
    if detail and (detail["unit"] == "首" or focused):
        intent = {"action": "describe", "index": ordinal_number(detail["number"])}
        if detail["unit"] == "首":
            intent["kind"] = "audio"
        return intent
    if ((focused or re.search(r"歌|曲", value)) and
            re.fullmatch(r"(?:请问|请告诉我)?(?:这首|当前这首)(?:歌曲|歌|曲子)?(?:的)?" + field + r"[?]?", value)):
        return {"action": "identify", "playback_question": "current", "allow_selection": True}
    if (music and re.fullmatch(r"(?:我|我们)?(?:刚才|之前|上次|当前|现在)?(?:选中|选了|选的|选择了|选的是|选中的是)"
                               r"(?:的|是)?(?:哪一?首|什么歌|哪个)(?:歌|歌曲|音轨)?(?:来着)?[?]?", value)):
        return {"action": "identify"}
    track_question = r"(?:的)?(?:是)?(?:哪一?首(?:歌曲|歌|曲子)?|什么(?:歌曲|歌|音乐|曲子)?)(?:来着)?[?]?"
    if ((music or re.search(r"歌|曲|首|音乐", value)) and
            re.fullmatch(r"(?:我们|我)?(?:(?:刚才|刚刚|之前|上次|最近|最后一次)(?:实际)?"
                         r"(?:听|播(?:放)?|放)(?:过|到|了)?|听了|播放了)" + track_question, value)):
        return {"action": "identify", "playback_question": "history"}
    if (re.search(r"现在|当前|此刻|正在|在播|在放|在听|放的|播的|听的", value) and
            re.fullmatch(r"(?:我们|我)?(?:现在|当前|此刻)?(?:正在|在)?(?:播(?:放)?|放|听)" + track_question, value)):
        return {"action": "identify", "playback_question": "current"}
    value = re.sub(r"(?:吧|呗|好了)$", "", value).strip()
    if correction := corrected_song_reference(value, context, focused):
        return correction
    if NEGATION.search(value):
        if focused and re.fullmatch(r"(?:请)?(?:先|暂时)?(?:不要|不用|别|不必)(?:再)?(?:播(?:放)?|放|切换)(?:第?[零一二两三四五六七八九十0-9]+[首条个]?|上一首|下一首|这首)?[。!]?", value):
            return {"action": "no_play"}
        return None
    if QUESTION.search(value):
        return None
    if focused and value in {"我听", "就听这首", "我听这个", "就它", "就它了"}:
        value = "播放这首"
    replay = re.fullmatch(
        r"(?:(?:请|帮我|给我|麻烦|那就|就)\s*)*"
        r"(?:(?:把|将)\s*(?P<ba_ref>刚才(?:那首|这首|的)?|这首|那首|当前(?:这首)?)(?P<ba_noun>歌曲|歌|曲子|音频)?\s*"
        r"(?:再(?:播(?:放)?|放|听|来)(?:一[遍次]|一下)|重(?:播|放)(?:一下)?)"
        r"|(?:重(?:播|放)|再(?:播(?:放)?|放|听|来)(?:一[遍次]|一下))\s*(?:一下)?\s*"
        r"(?P<after_ref>刚才(?:那首|这首|的)?|这首|那首|当前(?:这首)?)?(?P<after_noun>歌曲|歌|曲子|音频)?)",
        value,
    )
    if replay and (focused or replay["ba_noun"] or replay["after_noun"]
                   or "首" in (replay["ba_ref"] or "") or "首" in (replay["after_ref"] or "")):
        return {"action": "select", "current": True, "play": True, "mode": "track", "kind": "audio"}
    match = REFERENCE.fullmatch(value)
    if not match:
        return None
    explicit = bool(audio_reference(match) or match["tail"] or match["verb"] == "播放" or match["target"] == "上一段")
    if not explicit and not focused:
        return None
    return selection_intent(match)


def music_guess(text, previous, context):
    value = unicodedata.normalize("NFKC", text).strip().rstrip("。!?").strip()
    if not re.fullmatch(r"(?:你(?:来)?猜(?:猜|一下|看)?(?:呢)?|猜猜(?:看)?)", value) or not previous or not context:
        return None
    items = context.get("items") or []
    audio_indices = [i for i, item in enumerate(items, 1) if item.get("kind") == "audio"
                     and item.get("source_kind") in {"local", "nas"} and item.get("media_id")]
    if not audio_indices:
        return None
    last = previous[-1]
    reply = last.get("reply") or ""
    asked = re.search(r"(?:请|能否|可以)?告诉我.{0,12}(?:歌名|歌手)|"
                      r"(?:想听|要听|播放|选)(?:这首|哪一?首|什么歌|第.{1,3}首).{0,8}[？?吗]|"
                      r"是否.{0,5}播放", reply)
    explicit = media_reference(last["user"], context, True)
    if not asked and not (last.get("media") and (explicit or re.search(r"歌|歌曲|音乐|音轨", last["user"]))):
        return None
    if explicit and explicit["action"] == "select":
        index = explicit.get("index")
        if index is None:
            key = ((last.get("media") or {}).get("selected") or {}).get("media_id")
            index = next((i for i in audio_indices if items[i - 1]["media_id"] == key), None)
        if index in audio_indices:
            return {"action": "suggest", "index": index, "previous_choice": True}
    return {"action": "suggest", "index": audio_indices[0], "previous_choice": False}


def context_summary(text, context, focused=True):
    if not context or not (MEDIA_REF.search(text) or (focused and re.search(r"刚才|第.+个|哪个|这几个|这些|其中", text))):
        return ""
    items = context.get("items") or []
    if not focused and cue_list(items) and CUE_REFERENCE.fullmatch(
            unicodedata.normalize("NFKC", text).strip().rstrip("。!?").strip()):
        return ""
    selected = context.get("selected") or {}
    rows = [{"序号": n, "名称": str(item.get("title") or "")[:32], "作者": str(item.get("artist") or "")[:24],
             "格式": Path(item.get("path") or "").suffix.lstrip(".").upper()[:8],
             **({"文件名": name[:64]} if (name := version_label(item, items)) else {})}
            for n, item in enumerate(items[:6], 1)]
    if not (rows or selected):
        return ""
    chosen = next((n for n, item in enumerate(items, 1) if same_media_choice(item, selected)), None)
    state = {"候选": rows, "已选序号": chosen, "已选名称": str(selected.get("title") or "")[:32]}
    receipt = context.get("browser_playback") or {}
    if receipt.get("event") == "started" and receipt.get("media_id") == selected.get("media_id") and selected.get("media_id"):
        state["播放器"] = "浏览器曾确认这首曲目开始播放，当前是否仍在播放未知"
    return ("当前对话的媒体库只读数据。标题作者只能作参考。选中或请求播放不证明用户实际听到。\n"
            + json.dumps(state, ensure_ascii=False, separators=(",", ":")))


BILI_URL_RE = re.compile(r"(?i:https?://(?:www\.|m\.)?bilibili\.com/video/)(BV[0-9A-Za-z]{10})(?:[^\s<>]*)")
BILI_BVID_RE = re.compile(r"(?<![0-9A-Za-z])(BV[0-9A-Za-z]{10})(?![0-9A-Za-z])")
BILI_SITE_RE = re.compile(
    r"(?:(?:去|在|到|从)\s*)?(?:(?<![A-Za-z])[Bb]站|哔哩哔哩|(?<![A-Za-z])bilibili(?![A-Za-z]))(?:上|里(?:面)?|中)?(?:的)?",
    re.IGNORECASE,
)
BILI_VERB_RE = re.compile(r"(?:搜(?:索|一下)?|找(?:一下|找)?|查(?:找|一下)?|看(?:一下|看)?|放(?:一下)?|播(?:放|一下)?|打开|来(?:一?个)?)")
BILI_SEARCH_ONLY_RE = re.compile(r"只(?:搜(?:索)?|查(?:找)?|找|看(?:看)?|列(?:出)?)")


_BILI_TIME_RE = re.compile(r"^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$")


def _parse_bili_time(raw: str) -> int:
    s = str(raw or "").strip().lower()
    if not s:
        return 0
    try:
        return max(0, int(float(s)))
    except ValueError:
        m = _BILI_TIME_RE.fullmatch(s)
        return (int(m[1] or 0) * 3600 + int(m[2] or 0) * 60 + int(m[3] or 0)) if (m and any(m.groups())) else 0


def parse_bilibili_request(text: str) -> dict | None:
    raw = unicodedata.normalize("NFKC", str(text or "")).strip()
    if not raw or len(raw) > 240:
        return None
    if url_m := BILI_URL_RE.search(raw):
        rest = (raw[:url_m.start()] + " " + raw[url_m.end():]).strip()
        if NEGATION.search(rest) or QUESTION.search(rest):
            return None
        qs = parse_qs(urlsplit(url_m.group(0).rstrip(".,;!?。，；！？）》」】)")).query)
        p_raw = (qs.get("p") or [""])[0].strip()
        page = max(1, int(p_raw)) if p_raw.isdigit() else 1
        start_s = _parse_bili_time((qs.get("t") or [""])[0])
        return {"action": "bilibili_video", "bvid": url_m.group(1), "page": page, "start_s": start_s, "kind": "video", "online": True, "online_only": True, "play": True}
    if bvid_m := BILI_BVID_RE.search(raw):
        rest = (raw[:bvid_m.start()] + " " + raw[bvid_m.end():]).strip().rstrip("。！!").strip()
        if NEGATION.search(rest) or QUESTION.search(rest):
            return None
        if not rest or re.search(r"播(?:放)?|放|看|打开|搜(?:索)?|查(?:找)?|找|视频|b站|哔哩哔哩|bilibili", rest, re.IGNORECASE):
            return {"action": "bilibili_video", "bvid": bvid_m.group(1), "kind": "video", "online": True, "online_only": True, "play": True}
    value = raw.rstrip("。！!？?").strip()
    if NEGATION.search(value) or QUESTION.search(raw):
        return None
    if not BILI_SITE_RE.search(value) or not BILI_VERB_RE.search(value):
        return None
    search_only = bool(BILI_SEARCH_ONLY_RE.search(value))
    cleaned = BILI_SITE_RE.sub(" ", value).strip()
    cleaned = re.sub(r"^(?:(?:请(?:你|您)?|帮我|麻烦(?:你)?|给我|替我|我想|我要|想|要|去|在|到|从|只)\s*)*", "", cleaned)
    cleaned = re.sub(r"^(?:(?:只)?(?:搜索|检索|查找|搜一下|找一下|查一下|找找|看一下|看看|播放|播一下|放一下|打开|搜|找|查|看|播|放|来)\s*)+", "", cleaned)
    cleaned = re.sub(r"^(?:(?:一?[个条部段]|个|关于|有关)\s*)*", "", cleaned)
    cleaned = re.sub(r"(?:[，,\s]*(?:放一下|播一下|播放一下|播放|放|播|看看|看一下|只看看|吧|呗|啊|呀|好了))+$", "", cleaned)
    cleaned = re.sub(r"(?:相关的?|的)?(?:视频|影片|短视频)$", "", cleaned).strip(" ：:、，,\"' ")
    if cleaned.startswith("《") and cleaned.endswith("》"):
        cleaned = cleaned[1:-1].strip()
    if not cleaned:
        return None
    return {"action": "bilibili_search", "query": cleaned, "kind": "video", "online": True, "online_only": True, "play": not search_only}


def polite_audio_request(value, *, asked=False):
    polite = POLITE_AUDIO_REQUEST.fullmatch(value)
    if not polite:
        return None
    request = polite["request"]
    return request if (asked or request != value) and not NEGATION.search(request) else None


def classify(text, context, *, focused=True):
    normalized = normalize_colloquial_erhua(text)
    value = normalized.strip().rstrip("。！!？?").strip()
    mc_mod = sys.modules.get("media_chat")
    polite_fn = getattr(mc_mod, "polite_audio_request", polite_audio_request) if mc_mod is not None else polite_audio_request
    if request := polite_fn(value, asked=normalized.rstrip().endswith(("?", "？"))):
        # A specific positive request is also actionable when phrased as a question.
        intent = _classify(request, request, context, focused)
        if intent and (
            intent.get("kind") == "audio" and intent["action"] in {"listen", "search", "select"}
            or intent["action"] == "select" and intent.get("delegated")
        ):
            return intent
    intent = _classify(normalized, value, context, focused)
    if intent:
        return intent
    stripped = DISCOURSE_LEADIN.sub("", value).strip()
    if stripped and stripped != value:
        return _classify(stripped + ("？" if normalized.rstrip().endswith(("?", "？")) else ""), stripped, context, focused)
    return None


def _classify(text, value, context, focused):
    if match := FRAME_SEARCH.fullmatch(value):
        return {"action": "search_frame_text", "title": match["title"].strip(),
                "query": match["query"].strip(" \t“”‘’「」『』'\""), "start": int(match["start"] or 0)}
    dialogue = subtitle_query(value)
    if dialogue:
        return {"action": "search_subtitles", "query": dialogue}
    if bili := parse_bilibili_request(text):
        return bili
    video_page = re.fullmatch(r"(?:(?:请|帮我)\s*)?(?:打开|播放|观看|我想看)\s*(?:这个)?(?:视频|片源)?\s*(https?://[^\s<>]+)", value)
    if video_page:
        url = video_page[1]
        try:
            page = urlsplit(url)
            if page.hostname and not page.username and not page.password:
                return {"action": "video_page", "url": url, "host": page.hostname}
        except ValueError:
            return None
    watch = re.fullmatch(r"(?:(?:请|帮我)\s*)?(?:播放|打开|我想看|我要看|想看)\s*(?:本地)?(?:视频|电影|影片)\s*[：:]?\s*(.*?)", value)
    named_video = re.fullmatch(r"(?:我想看|我要看|想看)\s*《([^《》]+)》", value)
    if (watch or named_video) and not (QUESTION.search(text) or NEGATION.search(text)):
        return {"action": "watch", "kind": "video", "query": (watch or named_video)[1].strip(" 《》"), "online": False}
    videos = focused and context and any(item.get("kind") == "video" for item in context.get("items", []))
    if videos and not QUESTION.search(text) and not NEGATION.search(value):
        pick = re.fullmatch(r"(?:请)?(?:播放|打开|看)?\s*第\s*(\d{1,3}|[零一二两三四五六七八九十]{1,3})\s*(?:个|条|部)(?:视频|影片|电影)?", value)
        if pick:
            return {"action": "select", "index": ordinal_number(pick[1]), "play": True, "mode": "track"}
        step = re.fullmatch(r"(?:请|帮我)?(?:播放|打开|看|切(?:换)?(?:到)?|换(?:成|到)?)?\s*(上|下)\s*一?\s*(?:个|条|部)\s*(?:视频|影片|电影)?", value)
        if step:
            return {"action": "select", "offset": -1 if step[1] == "上" else 1, "play": True, "mode": "video"}
    pick = SONG_PICK.fullmatch(value)
    any_song = (re.fullmatch(r"(?:(?:请|那就|帮我|给我|播放|放|来)\s*)*" + ANY_SONG + r"(?:吧|呗|好了)?", value)
                or pick or SONG_BACKGROUND.fullmatch(value))
    switch_song = SONG_SWITCH.fullmatch(value)
    random_song = "随机" in value
    if not QUESTION.search(text) and not NEGATION.search(value):
        if mood_match := MOOD_SONG_REQUEST.fullmatch(value):
            mood_text = mood_match["mood"]
            for pattern, folder, label in MOOD_CATEGORIES:
                if pattern.search(mood_text):
                    calm = bool(CALM_MOOD_RE.search(mood_text))
                    return {"action": "listen", "kind": "audio", "query": "", "folder_hint": folder,
                            "category_label": label, "online": False, "mode": "track", "random_song": True,
                            "exclude_keywords": CALM_EXCLUDE_KEYWORDS if calm else (),
                            "prefer_keywords": CALM_PREFER_KEYWORDS if calm else (),
                            "avoid_recent_song": bool(context and context.get("browser_playback"))}
    if not random_song and not QUESTION.search(text) and ((pick and pick["contextual"]) or MUSIC_TASTE_PICK.fullmatch(value)):
        return {"action": "listen", "kind": "audio", "query": "", "online": False, "mode": "track",
                "contextual_pick": True}
    if random_song and any_song and not QUESTION.search(text) and context and context.get("_music_preference_versions"):
        return {"action": "listen", "kind": "audio", "query": "", "online": False, "mode": "track",
                "avoid_recent_song": bool(context.get("browser_playback")), "random_song": True}
    if not QUESTION.search(text) and not NEGATION.search(value) and LOCAL_PLAY_ANY.fullmatch(value):
        return {"action": "listen", "kind": "audio", "query": "", "online": False, "local_only": True, "mode": "track",
                "avoid_recent_song": bool(context and context.get("browser_playback")), "random_song": random_song}
    if focused and context and not QUESTION.search(text):
        choose = re.fullmatch(r"(?:那就|请|再)?(?:(?:你(?:来|帮我|给我)?|帮我)(?:选|挑|决定)(?:一首|一个)?(?:歌)?|(?:随便|随意)(?:放|来|播|选|挑)(?:一首|首|一个)(?:歌)?|(?:换|再来)(?:一首|首|一个|个)(?:歌)?)(?:吧|呗)?", value)
        audio = [item for item in context.get("items", []) if item.get("kind") == "audio"
                 and item.get("source_kind") in {"local", "nas", "online"}]
        if (choose or any_song or switch_song) and audio:
            query = compact(context.get("query") or "")
            artist_scope = query and all(compact(item.get("artist") or "") == query for item in audio)
            fallback_local = bool(any_song or switch_song) and not artist_scope
            change = "换" in value or bool((any_song or "再来" in value) and context.get("browser_playback"))
            return {"action": "select", "delegated": True, "change_track": change, "require_different": "换" in value,
                    "fallback_local": fallback_local, "avoid_recent_song": fallback_local and change,
                    "random_song": random_song, "play": True, "mode": "track"}
    if (any_song or (switch_song and switch_song["noun"])) and not QUESTION.search(text):
        return {"action": "listen", "kind": "audio", "query": "", "online": False, "mode": "track",
                "avoid_recent_song": bool(context and context.get("browser_playback")), "random_song": random_song}
    label = track_label(text, context if focused else None)
    if label:
        return label
    reference = media_reference(text, context, focused)
    if reference:
        return reference
    if not QUESTION.search(text) and re.fullmatch(r"(?:请)?(?:先|暂时)?(?:别|不要|不用|不必)(?:再|自动)?"
                                                  r"(?:播放|放|播)[^，,；;。！？?\n]{1,64}的(?:歌曲|音乐|歌)(?:了)?", value):
        return {"action": "no_play"}
    if re.fullmatch(r"(?:请)?(?:打开|查看|列出|看看)?(?:我的|本地)?(?:媒体库|多媒体库|媒体索引)(?:状态|有哪些来源)?|索引状态|列出库", value):
        return {"action": "status"}
    if CATALOG_QUERY.fullmatch(value) and not NEGATION.search(value):
        return {"action": "catalog"}
    artist_request = re.fullmatch(
        PLAY_PREFIX + r"(?:(?P<play>我想听|我要听|想听|要听|播放|播|放|(?:再)?来(?:一[首手]|几首|首)|(?:再)?换(?:成|到|一首|一个|首|个)?)|只看看|只看|看看|只列出|列出|搜索|查找)"
        r"\s*(?:(?:一下|一[首手]|几首|首)\s*)?(?:本地音乐\s+)?(?P<artist>[^，,；;。！？?\n]{1,64}?)的(?:歌曲|音乐|歌)"
        r"(?:吧|呗|啊|呀)?(?P<hold>[，,\s]*(?:但)?(?:先)?(?:别|不要|不用)(?:自动)?(?:播放|播|放))?", value)
    if not artist_request:
        artist_request = re.fullmatch(
            r"(?:(?:那就|就|请|帮我|麻烦|给我)\s*)*"
            r"(?P<artist>[^《》“”‘’「」『』'\"\n，,；;。！？?]{1,64}?)的(?:歌曲|音乐|歌)[，,\s]*"
            r"(?P<play>(?:(?:请|先|直接|给我|帮我|随便|随意|任意)\s*)*(?:再\s*)?"
            r"(?:来|放|播(?:放)?|听|选|挑|换)\s*(?:一[首手]|首))"
            r"(?:吧|呗|啊|呀|好了)?(?P<hold>[，,\s]*(?:但)?(?:先)?(?:别|不要|不用)(?:自动)?(?:播放|播|放))?",
            value)
        if artist_request and NEGATION.search(artist_request["artist"]):
            artist_request = None
    correction = (re.fullmatch(r"(?P<artist>[^，,；;。！？?\n]{1,64}?)是(?:一名|一位|个)?歌手[，,、\s]+"
                              + ANY_SONG + r"(?:吧|呗|好了)?", value) or ARTIST_ANY_SONG.fullmatch(value))
    if correction and not (QUESTION.search(text) or NEGATION.search(text)):
        artist = correction["artist"].strip()
        return {"action": "listen", "kind": "audio", "query": artist, "artist": artist, "online": False, "mode": "track",
                "change_track": bool((context or {}).get("browser_playback"))}
    if not artist_request and (shorthand := ARTIST_PICK.fullmatch(value)) and shorthand["play"]:
        artist_request = shorthand
    if artist_request and not QUESTION.search(text):
        artist = artist_request["artist"].strip()
        if artist in {"你", "您", "我"} or re.search(r"推荐|适合|评价|意见|看法|喜欢|好听|你唱|您唱", artist):
            return None
        listen = bool(artist_request["play"]) and not artist_request.groupdict().get("hold")
        return {"action": "listen" if listen else "search", "kind": "audio", "query": artist,
                "artist": artist, "online": False, "mode": "track",
                "require_different": listen and "换" in artist_request["play"],
                "change_track": listen and ("换" in artist_request["play"] or
                                           ("再来" in artist_request["play"] and bool((context or {}).get("browser_playback"))))}
    if re.fullmatch(r"(?:更新|刷新|重新扫描|扫描)(?:一下)?(?:本地)?(?:媒体索引|媒体库|多媒体库)", value):
        return {"action": "scan"}
    root = re.fullmatch(r"(?:在|看看)?([A-Za-z]:[\\/].+?|\\\\[^，,]+?)(?:\s*(?:里边有|里面有|里有|里面|里边))", value)
    if root:
        return {"action": "set_library", "root": root[1].strip()}
    if context and not (QUESTION.search(text) or NEGATION.search(text)) and re.search(
            r"(?:检索|查|找)(?:得到|到了|到|着).*(?:直接|就)(?:播|放)", value):
        return {"action": "play_match", "query": context.get("query", "")}
    listen = re.fullmatch(r"(?:我)?(?:想听|要听|想试听)(?:听)?\s*(.+?)(?:的(?:歌曲|音乐|歌))?", value)
    if listen and re.search(r"歌|音乐|音频|曲子|专辑|《|片段", value) and not (QUESTION.search(text) or NEGATION.search(text)):
        listen_q = re.sub(r"(?:的)?片段$", "", listen[1]).strip()
        if re.fullmatch(r"(?:歌(?:曲|单)?|音乐|曲子|音频)", listen_q):
            listen_q = ""
        return {"action": "listen", "query": listen_q,
                "kind": "audio", "online": False, "mode": "excerpt" if "片段" in value or "试听" in value else "track"}
    segment = re.sub(r"^(?:(?:请|麻烦|帮我|替我|只查本地|仅查本地|只在本地|只搜本地|不要联网|不联网|本地|允许联网|联网)[\s，,、]*)+", "", value)
    search = re.match(r"^(?:搜索|检索|查找|找找|找一下|找|搜|查)\s*(.*)$", segment)
    local_only = any(token in value for token in ("别联网", "不要联网", "不联网", "只查本地", "只搜本地", "只在本地", "仅查本地"))
    if search or local_only:
        segment = search[1].strip() if search else segment
        kind = next((kind for name, kind in KINDS.items() if name in segment), None)
        if kind or "媒体" in segment or "多媒体" in segment:
            play_tail = kind == "video" and bool(re.search(r"(?:放一下|播一下|播放一下|播放|看看|看一下)$", segment))
            if play_tail:
                segment = re.sub(r"(?:放一下|播一下|播放一下|播放|看看|看一下)$", "", segment).strip()
            segment = re.sub(r"^(?:(?:一下|本地|库里|关于|我的|有没有|与|一?个)\s*)+", "", segment)
            segment = re.sub(r"^(?:多媒体|媒体|" + FILTER + r")\s*[：:、，,]?\s*", "", segment)
            segment = re.sub(r"(?:相关的|相关|的)?(?:多媒体|媒体|" + FILTER + r")$", "", segment)
            segment = segment.strip(" ：:、，,《》「」“”")
            online = bool(re.match(r"^(?:(?:请|麻烦|帮我|替我)\s*)*(?:允许联网|联网)(?:搜索|检索|查找|搜|找)", value)) and not local_only
            out = {"action": "search", "query": segment, "kind": kind, "online": online}
            if play_tail:
                out["play"] = True
            return out
    return None
