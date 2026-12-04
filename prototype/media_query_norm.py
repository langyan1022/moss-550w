"""Normalize media queries and interpret explicit track and cue references."""

import re
import unicodedata

KINDS = {"音频": "audio", "歌曲": "audio", "音乐": "audio", "歌": "audio",
         "视频": "video", "影片": "video", "电影": "video", "图片": "image", "照片": "image", "图像": "image"}
FILTER = "|".join(KINDS)
NUMBER = "零一二三四五六七八九十"
ORDINAL = r"(?:第\s*)?(?P<number>\d{1,3}|[零一二两三四五六七八九十]{1,3})\s*(?P<unit>首|个|条|段)?"

QUESTION = re.compile(r"[？?]|吗[。!！]?$|能否|可不可以|能不能|是否|如何|怎么|为什么")
NEGATION = re.compile(r"不(?:要|用|必|许|需要|想|准|再)|别|禁止|先不|暂不")

TRACK_LABEL = re.compile(r"(?:(?:请|帮我)?(?P<verb>播放|试听|我想听|我听|搜索|查找)\s*)?"
                         r"(?P<title>[^·•\n，,。！？?]{1,72}?)\s+[·•]\s+(?P<artist>[^·•\n，,。！？?]{1,48})")
DISCOURSE_LEADIN = re.compile(
    r"^(?:(?:算了|好吧|行吧|那好吧|没事|没关系|对了|顺便|嗯|哎|唉|我说|我是说|我想说|那就|那)\s*[，,、。！!：:\s]*)+"
)

SUBTITLE_SEARCH = re.compile(
    r"^(?:(?:请|帮我|麻烦|给我)\s*)*(?:(?:在|从)(?:本地|我的)?(?:视频库|媒体库|视频|电影)(?:里|中)?\s*)?"
    r"(?:搜(?:索|一下)?|检索|查找|查一下|找(?:一下|一找|找)?)(?:这句|这段|一句|一段)?"
    r"(?:视频|电影)?(?:字幕|台词)(?:里|中)?(?:的)?\s*[：:]?\s*(.+)$")

BILI_SITE_RE = re.compile(
    r"(?:(?:去|在|到|从)\s*)?(?:(?<![A-Za-z])[Bb]站|哔哩哔哩|(?<![A-Za-z])bilibili(?![A-Za-z]))(?:上|里(?:面)?|中)?(?:的)?",
    re.IGNORECASE,
)
BILI_VERBS = ("搜索", "搜一下", "检索", "找一下", "找找", "查一下", "查找", "看一下", "看看",
              "播放", "播一下", "放一下", "打开", "搜", "找", "查", "看", "播", "放", "来")
_VIDEO_PLAY_TAIL = r"(?:放一下|播一下|播放一下|播放|看看|看一下)"


def _parse_bili_time(raw: str) -> int:
    s = str(raw or "").strip().lower()
    try:
        return max(0, int(float(s)))
    except (ValueError, OverflowError):
        seconds = 0
        for unit, scale in (("h", 3600), ("m", 60)):
            if unit in s:
                amount, _, s = s.partition(unit)
                if not amount.isdecimal():
                    return 0
                seconds += int(amount) * scale
        remainder = s.removesuffix("s")
        return seconds + int(remainder or "0") if not s or remainder.isdecimal() else 0

class _MediaTerms(tuple):
    """Match media metadata labels and keep the legacy search interface."""

    def search(self, text):
        return next((term for term in self if term in text), None)


def normalize_media_text(text, trailing="。!"):
    return unicodedata.normalize("NFKC", text).strip().rstrip(trailing).strip()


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
    value = normalize_media_text(text)
    match = TRACK_LABEL.fullmatch(value)
    if not match or NEGATION.search(value) or QUESTION.search(value) or re.search(r"草稿|保存|写入", value):
        return None
    title, artist = match["title"].strip(" 《》“”"), match["artist"].strip()
    if not title or not artist:
        return None
    verb = match["verb"]
    return {"action": "track_label", "title": title, "artist": artist, "mode": "excerpt" if verb == "试听" else "track",
            "play": verb in {"播放", "试听", "我想听", "我听"} or (not verb and bool(context and context.get("items")))}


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


def normalize_bilibili_query(value):
    command = BILI_SITE_RE.sub(" ", value, count=1).strip()
    command = re.sub(r"^(?:(?:请(?:你|您)?|帮我|麻烦(?:你)?|给我|替我|我想|我要|想|要|去|在|到|从)\s*)*", "", command)
    search_only = command.startswith("只")
    command = command.removeprefix("只").strip()
    verb = next((verb for verb in BILI_VERBS if command.startswith(verb)), None)
    if not verb:
        return None
    query = re.sub(r"^(?:一?[个条部段]|关于|有关)\s*", "", command[len(verb):].strip())
    query = re.sub(rf"(?:{_VIDEO_PLAY_TAIL}|只看看)?(?:好了|吧|呗|啊|呀)?$", "", query)
    query = re.sub(r"(?:相关的?|的)?(?:短视频|视频|影片)$", "", query.strip())
    quoted = query.startswith("《") and query.endswith("》")
    query = query.strip(" ：:、，,\"'《》")
    if not query or (not quoted and (query in BILI_VERBS or any(mark in query for mark in "，,；;。"))):
        return None
    return {"query": query, "play": not search_only}


def normalize_local_search(value):
    segment = re.sub(r"^(?:(?:请|麻烦|帮我|替我|只查本地|仅查本地|只在本地|只搜本地|不要联网|不联网|本地|允许联网|联网)[\s，,、]*)+", "", value)
    search = re.match(r"^(?:搜索|检索|查找|找找|找一下|找|搜|查)\s*(.*)$", segment)
    local_only = any(token in value for token in ("别联网", "不要联网", "不联网", "只查本地", "只搜本地", "只在本地", "仅查本地"))
    if (search or local_only) and not any(mark in segment for mark in "，,；;。"):
        segment = search[1].strip() if search else segment
        kind = next((kind for name, kind in KINDS.items() if name in segment), None)
        if kind or "媒体" in segment or "多媒体" in segment:
            play_tail = kind == "video" and re.search(_VIDEO_PLAY_TAIL + "$", segment)
            if play_tail:
                segment = segment[:play_tail.start()].strip()
            segment = re.sub(r"^(?:(?:一下|本地|库里|关于|我的|有没有|与|一?个)\s*)+", "", segment)
            segment = re.sub(r"^(?:多媒体|媒体|" + FILTER + r")\s*[：:、，,]?\s*", "", segment)
            segment = re.sub(r"(?:相关的|相关|的)?(?:多媒体|媒体|" + FILTER + r")$", "", segment)
            segment = segment.strip(" ：:、，,《》「」“”")
            online = bool(re.match(r"^(?:(?:请|麻烦|帮我|替我)\s*)*(?:允许联网|联网)(?:搜索|检索|查找|搜|找)", value)) and not local_only
            out = {"query": segment, "kind": kind, "online": online}
            if play_tail:
                out["play"] = True
            return out
    return None
