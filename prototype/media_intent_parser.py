"""Parse explicit media commands and resolve references against an existing queue.

Leaf module extracted from `media_chat.py` (zero imports from brain.* / core / serve / aiohttp).
All public symbols are re-exported verbatim by `media_chat.py` for 100% backwards compatibility.
"""

from __future__ import annotations

import json
from pathlib import Path
import re
import sys
import unicodedata
from urllib.parse import parse_qs, urlsplit

from colloquial_zh import normalize_colloquial_erhua
from local_media.library import SOURCE_ISSUES, browser_audio_supported, compact, describe_sources, track_key, version_label
from local_media.subtitles import subtitle_time
from media_transport import DIRECT_PLAY, PLAY_CLAIM, followup_song, recover_artist_request as _recover_artist, verified_media_answer

KINDS = {"音频": "audio", "歌曲": "audio", "音乐": "audio", "歌": "audio",
         "视频": "video", "影片": "video", "电影": "video", "图片": "image", "照片": "image", "图像": "image"}
LABELS = {"audio": "音频", "video": "视频", "image": "图片"}


class _MediaTerms(tuple):
    """Match media metadata labels and keep the legacy search interface."""

    def search(self, text):
        return next((term for term in self if term in text), None)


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
MEDIA_REF = _MediaTerms(("歌", "曲", "音轨", "专辑", "采样率", "片段", "版本", "选中", "候选", "刚才听"))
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
_AUDIO_NOUN = r"歌曲|音乐|曲子|歌"
_AUDIO_VERB = r"播(?:放)?|放|来|(?:我想|我要|想|要)?听|选|挑"
_QUANTITY = r"一?[首手个点些]"
_PARTICLE = r"(?:好了|吧|呗|呀|啊)?"
_MOMENT = r"此时此刻|这个时候|这会儿|现在|此刻|眼下|当下"
_PLAY_UNSPECIFIED = re.compile(
    r"(?P<taste>(?:(?:请|帮我)\s*)?(?:按(?:照)?|照着?|根据)"
    r"我(?:(?:平时)?的(?:音乐|听歌)?(?:偏好|喜好|口味)|平时(?:爱|喜欢)听的)[，,\s]*)?"
    + PLAY_PREFIX
    + rf"(?P<verb>换(?:成|到)?|切(?:换)?(?:成|到)?|再来|{_AUDIO_VERB})?\s*(?P<quantity>{_QUANTITY})?\s*"
    + rf"(?P<contextual>(?:(?:适合|合适)(?:{_MOMENT})(?:听)?|(?:{_MOMENT})(?:适合|合适)?听)的?)?"
    + r"(?P<local>(?:本地|本机)的?)?(?P<target>[^，,；;。！？?\n《》“”]{0,24}?)"
    + rf"(?P<noun>{_AUDIO_NOUN})?(?:听(?:听|一下))?{_PARTICLE}"
)


class _SongForm:
    """Legacy names for views of the common audio command grammar."""

    def __init__(self, accepts):
        self.accepts = accepts

    def fullmatch(self, value):
        match = _PLAY_UNSPECIFIED.fullmatch(value)
        return match if self.matches(match) else None

    def matches(self, match):
        return bool(match and self.accepts(match))


SONG_PICK = _SongForm(lambda m: m["verb"] and m["quantity"] in {"首", "一首", "手", "一手", "个", "一个"} and m["noun"] and not m["target"] and not m["local"])
SONG_BACKGROUND = _SongForm(lambda m: m["verb"] and m["quantity"] in {"点", "一点", "些", "一些"} and m["noun"] and not m["target"] and not m["local"])
SONG_SWITCH = _SongForm(lambda m: m["verb"] in {"换", "再来"} and m["quantity"] in {"首", "一首"} and not m["target"] and not m["local"])
MUSIC_TASTE_PICK = _SongForm(lambda m: m["taste"] and m["verb"] and m["quantity"] in {"首", "一首"} and not m["target"])
LOCAL_PLAY_ANY = _SongForm(lambda m: m["local"] and m["verb"] and m["noun"] and not m["target"])
ARTIST_ANY_SONG = re.compile(
    r"(?:(?:就|那就|那|我想听|想听|我要听)\s*)?"
    r"(?P<artist>[^《》“”‘’「」『』\n，,；;。！？?]{1,64}?)的(?:是|歌曲|歌|音乐)?[，,：:\s]*"
    + ANY_SONG + _PARTICLE
)
ARTIST_PICK = re.compile(
    r"(?:(?:那|就)\s*)?" + PLAY_PREFIX
    + r"(?P<play>(?:再)?(?:来|放|播(?:放)?|(?:我想|我要|想|要)?听|选|挑)\s*(?:一[首手]|首)\s*)?"
    r"(?P<artist>[^《》“”‘’「」『』\n，,；;。！？?]{1,64}?)的(?:吧|呗|呀|啊|就行|也行)?"
)
TRACK_LABEL = re.compile(r"(?:(?:请|帮我)?(?P<verb>播放|试听|我想听|我听|搜索|查找)\s*)?"
                         r"(?P<title>[^·•\n，,。！？?]{1,72}?)\s+[·•]\s+(?P<artist>[^·•\n，,。！？?]{1,48})")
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
CALM_MOOD_RE = _MediaTerms(("助眠", "睡前", "睡眠", "催眠", "安静", "舒缓", "放松", "解压", "疗愈", "轻音乐"))
CALM_EXCLUDE_KEYWORDS = ("鼓", "锣", "战", "摇滚", "进行曲", "DJ", "劲爆", "冲锋")
CALM_PREFER_KEYWORDS = ("班得瑞", "钢琴", "吉他", "古筝", "长笛", "催眠", "雨", "月光", "风", "梦", "夜", "温柔", "秋", "春", "海")
MOOD_CATEGORIES = (
    (_MediaTerms((*CALM_MOOD_RE, "纯音乐", "钢琴", "钢琴曲", "背景音乐", "白噪音")), "2-纯音乐", "纯音乐"),
    (_MediaTerms(("国风", "古风", "中国风")), "3-国风", "国风"),
    (_MediaTerms(("流行",)), "1-流行", "流行"),
    (_MediaTerms(("儿歌", "童谣", "儿童歌")), "4-儿歌", "儿歌"),
)
def _mood_category(match):
    if not match or not match["verb"] or match["taste"]:
        return None
    label = match["target"] + (match["noun"] or "")
    # A category can stand alone or qualify an explicit media noun.
    for terms, folder, category in MOOD_CATEGORIES:
        for term in terms:
            if label.startswith(term) and label[len(term):].removeprefix("的") in {
                "", "歌", "歌曲", "音乐", "曲子", "纯音乐", "轻音乐", "背景音乐", "钢琴", "钢琴曲",
            }:
                return term, folder, category
    return None


MOOD_SONG_REQUEST = _SongForm(_mood_category)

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


def recover_artist_request(text, turns, chat_id, latest_start=None):
    return _recover_artist(text, turns, chat_id, latest_start, classify=classify)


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


BILI_ID = r"BV[0-9A-Za-z]{10}"
BILI_REFERENCE = re.compile(
    rf"(?P<url>(?i:https?://(?:www\.|m\.)?bilibili\.com/video/)(?P<url_id>{BILI_ID})(?![0-9A-Za-z])[^\s<>]*)"
    rf"|(?<![0-9A-Za-z/])(?P<bvid>{BILI_ID})(?![0-9A-Za-z])"
)
BILI_SITE_RE = re.compile(
    r"(?:(?:去|在|到|从)\s*)?(?:(?<![A-Za-z])[Bb]站|哔哩哔哩|(?<![A-Za-z])bilibili(?![A-Za-z]))(?:上|里(?:面)?|中)?(?:的)?",
    re.IGNORECASE,
)
BILI_VERBS = ("搜索", "搜一下", "检索", "找一下", "找找", "查一下", "查找", "看一下", "看看",
              "播放", "播一下", "放一下", "打开", "搜", "找", "查", "看", "播", "放", "来")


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


def parse_bilibili_request(text: str) -> dict | None:
    raw = unicodedata.normalize("NFKC", str(text or "")).strip()
    if not raw or len(raw) > 240:
        return None
    base = {"kind": "video", "online": True, "online_only": True}
    if reference := BILI_REFERENCE.search(raw):
        rest = (raw[:reference.start()] + " " + raw[reference.end():]).strip(" 。！!《》\"'")
        rest = BILI_SITE_RE.sub(" ", rest, count=1).strip()
        command = re.fullmatch(PLAY_PREFIX + r"(?:播放|打开|观看|搜(?:索)?|看(?:一下)?|放|播)?\s*(?:这个)?(?:视频)?", rest)
        if not command:
            return None
        result = {**base, "action": "bilibili_video", "bvid": reference["url_id"] or reference["bvid"], "play": True}
        if reference["url"]:
            query = parse_qs(urlsplit(reference["url"].rstrip(".,;!?。，；！？）》」】)")).query)
            page = query.get("p", [""])[0].strip()
            return {**result, "page": max(1, int(page)) if page.isdecimal() else 1,
                    "start_s": _parse_bili_time(query.get("t", [""])[0])}
        return result
    value = raw.rstrip("。！!").strip()
    if NEGATION.search(value) or QUESTION.search(value) or not BILI_SITE_RE.search(value):
        return None
    command = BILI_SITE_RE.sub(" ", value, count=1).strip()
    command = re.sub(r"^(?:(?:请(?:你|您)?|帮我|麻烦(?:你)?|给我|替我|我想|我要|想|要|去|在|到|从)\s*)*", "", command)
    search_only = command.startswith("只")
    command = command.removeprefix("只").strip()
    verb = next((verb for verb in BILI_VERBS if command.startswith(verb)), None)
    if not verb:
        return None
    query = re.sub(r"^(?:一?[个条部段]|关于|有关)\s*", "", command[len(verb):].strip())
    query = re.sub(r"(?:放一下|播一下|播放一下|播放|看看|看一下|只看看)?(?:好了|吧|呗|啊|呀)?$", "", query)
    query = re.sub(r"(?:相关的?|的)?(?:短视频|视频|影片)$", "", query.strip())
    quoted = query.startswith("《") and query.endswith("》")
    query = query.strip(" ：:、，,\"'《》")
    if not query or (not quoted and (query in BILI_VERBS or any(mark in query for mark in "，,；;。"))):
        return None
    return {**base, "action": "bilibili_search", "query": query, "play": not search_only}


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
        if intent and (intent["action"] in {"named_song", "track_label"}
                       or intent["action"] in {"listen", "search", "select"} and intent.get("kind") == "audio"
                       or intent["action"] == "select" and intent.get("delegated")):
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
    if not text.rstrip().endswith(("?", "？")):
        title = re.fullmatch(PLAY_PREFIX + r"(?P<verb>播放|播|放|来|(?:我想|我要|想|要)?[听看]|打开|观看)\s*"
                             r"(?:(?P<kind>歌曲|音频|视频|电影|影片)|一?[首个部])?\s*"
                             r"(?:(?P<artist>[^《》\n，,；;。！？?]{1,64})的\s*)?《(?P<title>[^《》\n]{1,100})》" + _PARTICLE, value)
        if title and title["title"].strip():
            name, verb = title["title"].strip(), title["verb"]
            if title["kind"] in {"视频", "电影", "影片"} or verb.endswith("看") or verb == "打开":
                return {"action": "watch", "kind": "video", "query": name, "online": False}
            artist = (title["artist"] or "").strip()
            return {"action": "track_label" if artist else "named_song", "title": name, "artist": artist,
                    "play": True, "mode": "track"}
    watch = re.fullmatch(PLAY_PREFIX + r"(?:播放|打开|我想看|我要看|想看)\s*(?:本地(?:视频|电影|影片)\s*|(?:视频|电影|影片)[\s：:]+)(.+)", value)
    if watch and not (QUESTION.search(text) or NEGATION.search(text)):
        return {"action": "watch", "kind": "video", "query": watch[1].strip(" 《》"), "online": False}
    videos = focused and context and any(item.get("kind") == "video" for item in context.get("items", []))
    if videos and not QUESTION.search(text) and not NEGATION.search(value):
        pick = re.fullmatch(PLAY_PREFIX + r"(?:播放|打开|看|切(?:换)?到?|换[成到]?)?\s*"
                            r"(?:第\s*(\d{1,3}|[零一二两三四五六七八九十]{1,3})|([上下])\s*一?)\s*[个条部]\s*(?:视频|影片|电影)?", value)
        if pick and pick[1]:
            return {"action": "select", "index": ordinal_number(pick[1]), "play": True, "mode": "track"}
        if pick:
            return {"action": "select", "offset": -1 if pick[2] == "上" else 1, "play": True, "mode": "video"}
    if not (QUESTION.search(text) or NEGATION.search(value)):
        if intent := _audio_pick(value, context or {}, focused):
            return intent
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
    segment = re.sub(r"^(?:(?:请|麻烦|帮我|替我|只查本地|仅查本地|只在本地|只搜本地|不要联网|不联网|本地|允许联网|联网)[\s，,、]*)+", "", value)
    search = re.match(r"^(?:搜索|检索|查找|找找|找一下|找|搜|查)\s*(.*)$", segment)
    local_only = any(token in value for token in ("别联网", "不要联网", "不联网", "只查本地", "只搜本地", "只在本地", "仅查本地"))
    if (search or local_only) and not any(mark in segment for mark in "，,；;。"):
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


def _audio_pick(value, context, focused):
    command = _PLAY_UNSPECIFIED.fullmatch(value)
    random_song = "随机" in value
    recent = bool(context.get("browser_playback"))
    listen = {"action": "listen", "kind": "audio", "query": "", "online": False, "mode": "track"}
    if category := _mood_category(command):
        term, folder, label = category
        calm = bool(CALM_MOOD_RE.search(term))
        return {**listen, "folder_hint": folder, "category_label": label, "random_song": True, "avoid_recent_song": recent,
                "exclude_keywords": CALM_EXCLUDE_KEYWORDS if calm else (),
                "prefer_keywords": CALM_PREFER_KEYWORDS if calm else ()}
    pick = SONG_PICK.matches(command)
    if not random_song and ((pick and command["contextual"]) or MUSIC_TASTE_PICK.matches(command)):
        return {**listen, "contextual_pick": True}
    any_song = pick or SONG_BACKGROUND.matches(command) or bool(re.fullmatch(PLAY_PREFIX + ANY_SONG + _PARTICLE, value))
    listen.update(avoid_recent_song=recent, random_song=random_song)
    if LOCAL_PLAY_ANY.matches(command):
        return {**listen, "local_only": True}
    if random_song and any_song and context.get("_music_preference_versions"):
        return listen
    if focused and context:
        audio = [item for item in context.get("items", ()) if item.get("kind") == "audio"
                 and item.get("source_kind") in {"local", "nas", "online"}]
        choose = re.fullmatch(PLAY_PREFIX + r"(?:(?:你(?:来|帮我|给我)?|帮我)(?:选|挑|决定)(?:一首|一个)?歌?"
                              r"|(?:随便|随意)(?:放|来|播|选|挑)(?:一?首|一个)歌?"
                              r"|(?:换|再来)(?:一?首|一?个)歌?)" + _PARTICLE, value)
        switch_song = SONG_SWITCH.matches(command)
        if (choose or any_song or switch_song) and audio:
            query = compact(context.get("query") or "")
            artist_scope = query and all(compact(item.get("artist") or "") == query for item in audio)
            fallback_local = bool(any_song or switch_song) and not artist_scope
            change = "换" in value or (recent and (any_song or "再来" in value))
            return {"action": "select", "delegated": True, "change_track": change, "require_different": "换" in value,
                    "fallback_local": fallback_local, "avoid_recent_song": fallback_local and change,
                    "random_song": random_song, "play": True, "mode": "track"}
    explicit_noun = command and command["verb"] and not command["target"] and command["noun"]
    return listen if any_song or explicit_noun else None
