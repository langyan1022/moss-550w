"""Semantic tool selection and deterministic turn protocol handling."""
from __future__ import annotations

from collections import defaultdict
import re

from brain.prompts import is_emotion_vent, is_farewell
from brain.registry import ALL_TOOL_SPECS, CLOUD_CORE_TOOLS, DISCOVER_TOOLS, TOOL_BY_NAME
from brain.tool_discovery import has_discovery_alias, search_tool_specs
from brain.weather_flow import WEATHER_TOPIC
from brain.working_state import build_working_state, resolve_working_keepalive
from media_chat import NEGATION
from rsi_engine import detect_correction_signal
from sag_embedding import QUOTED_RE
from weather_location import NO_LOOKUP, forecast_reference


_LOCAL_ALWAYS = tuple(spec.name for spec in ALL_TOOL_SPECS if spec.local_always)
_LOCAL_TOOL_ORDER_INDEX = {spec.name: i for i, spec in enumerate(ALL_TOOL_SPECS)}
_PRIVATE_DOMAINS = frozenset({"memory", "notes", "sag", "dream"})
# Once a domain is retrieved, its related operations let the model disambiguate
# the action and use a read tool before changing an existing object.
_RELATED_DOMAINS = frozenset({"calendar", "files", "iot", "memory", "notes", "rsi", "routines", "skills", "timers", "desktop_uia"})
_LINKED_TOOLS = {
    "get_news_headlines": ("fetch_web_page", "web_search"),
    "fetch_web_page": ("web_search",),
    "recall_turn_context": ("search_knowledge",),
    "search_knowledge": ("search_user_memory",),
}
_DOMAIN_TOOLS = defaultdict(list)
for _spec in ALL_TOOL_SPECS:
    if _spec.domain in _RELATED_DOMAINS:
        _DOMAIN_TOOLS[_spec.domain].append(_spec.name)

_AUDIO_TOOLS = ("play_song", "manage_music_pref", "set_music_sleep_timer")


# The legacy facade and media handler use this explicit-play predicate.
SONG_TOOL_REQUEST = re.compile(
    r"(?:^(?:(?:算了|好吧|行吧|那就|那|先|再|顺便|我说|我是说|请问|请你?|麻烦你?|帮我|给我|现在)[\s，,、]*)*"
    r"(?:播放|点歌|播(?:放|一首|首|一下)?|放(?:一首|首|点|一下)?|(?:我想|我要|想|要)?听|(?:再|先)?来(?:一首|首|点)|"
    r"(?:打开|收听|开启).{0,10}(?:电台|广播电台|收音机|fm)|"
    r"(?:找找|搜(?:索)?).{0,24}(?:来听|来放|能听的)?(?:歌|音乐|曲子|音频|电台)|"
    r"推荐.{0,18}(?:好听的|轻|纯|舒缓|助眠)?(?:歌|歌曲|音乐|曲子|电台)(?!.{0,24}(?:对比|区别|差异|优缺点|分析|比较|历史|原理|介绍))))|"
    r"(?:放(?:一?首|点)|来(?:一?首|点)|听(?:一?首|个|点)).{0,18}(?:歌|音乐|曲子|纯音乐|助眠|舒缓|轻音乐|电台)|"
    r"\b(?:audius|navidrome|jamendo|radio\s*browser)\b",
    re.IGNORECASE,
)
DIET_CADENCE_ONLY_TOPIC = re.compile(r"^(?:今天|中午|晚上|明早)?(?:该|应该)?吃(?:点儿?)?(?:啥|什么)[？?呢]?$")

URL_TOPIC = re.compile(r"https?://[^\s<>]+", re.I)
_FILE_PATH = re.compile(
    r"(?:\b[A-Z]:[\\/]|\\\\[\w.-]+\\|(?<![:/0-9A-Z])/(?=[^/\s]+(?:/|\.[A-Z][A-Z0-9]*\b)))[^\s，；。<>]+",
    re.I,
)
_TURN_POINTER = re.compile(r"\bturn:[a-f0-9]{4,}\b|\bE#\d+\b", re.I)
_ISO_DATE = re.compile(r"(?<![0-9])\d{4}([/-])\d{1,2}\1\d{1,2}(?![0-9])")
_MATH_EXPRESSION = re.compile(r"(?<![0-9A-Za-z])\d+(?:\.\d+)?\s*[+*×÷/−-]\s*[-−]?\d")
_BILIBILI_REF = re.compile(r"(?<![0-9A-Za-z])BV[0-9A-Za-z]{10}(?![0-9A-Za-z])", re.I)
COMPOUND_OTHER_INTENT = re.compile(
    r"顺便|顺带|并且|同时|然后|接着|还要|另外|以及|并(?=\s*(?:放|播|查|记|搜|算|开|关))"
    r"|(?<=[、，,;；])\s*(?=(?:请|帮我|给我)?(?:再|还|也)(?:提醒|设|定|记|查|搜|算|开|关|放|播|听|控|写))"
)
_CLAUSE_DELIMITER = re.compile(r"[、，,;；。！？!?]+")
_LEADING_VOCATIVE = re.compile(
    r"^(?:(?:MOSS|莫斯|摩斯|你好|您好|早安|早上好|下午好|晚上好|哈喽|嗨|嘿|喂)[呀啊呢吧]*[，,、\s!！:：]*)+",
    re.I,
)
_CONCEPTUAL_COMPARISON = re.compile(r"对比|区别|差异|优缺点|分析|比较|为什么|原理|科普|介绍|什么是")


class _SemanticTopic:
    """Expose the legacy .search() predicate for semantic topics on the public facade."""

    def __init__(self, *names: str):
        self.names = frozenset(names)

    def search(self, text: str) -> bool:
        if not has_discovery_alias(text):
            return False
        return not self.names or any(spec.name in self.names for spec in search_tool_specs(text, limit=3))


TOOL_SUBJECT = _SemanticTopic()
CALENDAR_TOPIC = _SemanticTopic(*_DOMAIN_TOOLS["calendar"])
DATE_CALC_TOPIC = _SemanticTopic("calculate_date")
MEDIA_CATALOG_TOPIC = _SemanticTopic("list_media_catalog")
MEMORY_TOPIC = _SemanticTopic(*_DOMAIN_TOOLS["memory"])
WEB_SEARCH_TOPIC = _SemanticTopic("web_search")


def _protocol_tools(text: str) -> list[str]:
    names = []
    if _BILIBILI_REF.search(text):
        if not NEGATION.search(text):
            names.append("play_bilibili_video")
    elif URL_TOPIC.search(text):
        names.append("fetch_web_page")
    non_url = URL_TOPIC.sub("", text)
    if _FILE_PATH.search(non_url):
        names.extend(_DOMAIN_TOOLS["files"])
    if _TURN_POINTER.search(text):
        names.append("recall_turn_context")
    if _MATH_EXPRESSION.search(_ISO_DATE.sub("", non_url)):
        names.append("calculate_math")
    return names


def _clauses(text: str) -> list[str]:
    # Treat names in quotes as entities even when a title contains a conjunction.
    pieces = QUOTED_RE.split(_LEADING_VOCATIVE.sub("", text).strip())
    clauses: list[str] = []
    tail = ""
    for index, piece in enumerate(pieces):
        if index % 2:
            tail += f"《{piece}》"
            continue
        fragments = _CLAUSE_DELIMITER.split(COMPOUND_OTHER_INTENT.sub("；", piece))
        tail += fragments[0]
        if len(fragments) > 1:
            clauses.extend([tail, *fragments[1:-1]])
            tail = fragments[-1]
    return [clause.strip() for clause in (*clauses, tail) if clause.strip()]


def is_compound_request(colloquial_text: str, weather_text: str = "", *, song_title: str = "") -> bool:
    """Distinguish conjunctions between actions from titles and complete weather follow-ups."""
    text = _LEADING_VOCATIVE.sub("", str(colloquial_text or "")).strip()
    weather = _LEADING_VOCATIVE.sub("", str(weather_text or text)).strip()
    if song_title:
        text = text.replace(song_title, "《曲名》", 1)
        weather = weather.replace(song_title, "《曲名》", 1)
    if forecast_reference(weather)[1]:
        return False
    if COMPOUND_OTHER_INTENT.search(QUOTED_RE.sub("《曲名》", text)):
        return True
    clauses = _clauses(text)
    if len(clauses) < 2:
        return False
    domains = set()
    for clause in clauses:
        protocol = _protocol_tools(clause)
        if protocol:
            domains.update(TOOL_BY_NAME[name].domain for name in protocol)
        elif has_discovery_alias(clause):
            domains.update(spec.domain for spec in search_tool_specs(clause, limit=1))
        elif SONG_TOOL_REQUEST.search(clause) and not _CONCEPTUAL_COMPARISON.search(clause):
            domains.add("media")
    return len(domains) >= 2


def has_any_tool_topic(colloquial_text: str, weather_text: str, text: str, earlier: dict | None = None) -> bool:
    if (_protocol_tools(colloquial_text) or detect_correction_signal(text, earlier)
            or SONG_TOOL_REQUEST.search(colloquial_text) and not _CONCEPTUAL_COMPARISON.search(colloquial_text)):
        return True
    if is_farewell(text) or is_emotion_vent(text):
        return False
    return bool(WEATHER_TOPIC.search(weather_text) or has_discovery_alias(colloquial_text))


def _related(name: str) -> tuple[str, ...]:
    return (*_DOMAIN_TOOLS.get(TOOL_BY_NAME[name].domain, ()), *_LINKED_TOOLS.get(name, ()))


def select_tools_for_turn(
    model_id: str,
    text: str,
    *,
    earlier: dict | None = None,
    required: dict | None = None,
    ignore_memory: bool = False,
    is_host_owner: bool = True,
    song_requested: bool = False,
    follow_play_hint: bool = False,
    earlier_music: bool = False,
    day_follow: bool = False,
    previous_weather: dict | None = None,
    literal_repeat: bool = False,
    compound_request: bool = False,
    one_action: bool = False,
    length=None,
    plain_prose: bool = False,
    allowed_tools: set[str] | frozenset[str] | None = None,
    keepalive_tool_names: frozenset[str] | set[str] = frozenset(),
) -> list[dict]:
    """Assemble tool schemas from semantic retrieval, the cloud core and active working state."""
    no_weather = bool(NO_LOOKUP.search(text) or day_follow and not previous_weather)

    def permitted(name: str) -> bool:
        spec = TOOL_BY_NAME.get(name)
        return (
            (allowed_tools is None or name in allowed_tools)
            and (not spec or is_host_owner or not spec.host_only)
            and (not ignore_memory or not spec or spec.domain not in _PRIVATE_DOMAINS)
            and (not no_weather or name != "get_weather")
        )

    if required and not compound_request:
        if not permitted(required["name"]):
            return []
        return [required, DISCOVER_TOOLS] if model_id != "local" and permitted("discover_tools") else [required]
    if literal_repeat or one_action:
        return []

    local = model_id == "local"
    compound_request = compound_request or bool(COMPOUND_OTHER_INTENT.search(QUOTED_RE.sub("", text)))
    farewell = is_farewell(text)
    vent = is_emotion_vent(text)
    if (plain_prose and not (required or compound_request or keepalive_tool_names)
            and (farewell or (vent and not _protocol_tools(text) and not has_discovery_alias(text)))):
        return []
    if not keepalive_tool_names and earlier:
        state = build_working_state(
            None, {}, recent_turns=[earlier], is_host_owner=is_host_owner, ignore_memory=ignore_memory,
        )
        _, keepalive_tool_names = resolve_working_keepalive(text, state, is_farewell=farewell)
    conceptual = bool(_CONCEPTUAL_COMPARISON.search(text))
    video_continuation = "play_bilibili_video" in keepalive_tool_names
    explicit_audio = not video_continuation and (
        song_requested or earlier_music and (follow_play_hint or len(text) <= 28) and not vent and not conceptual
    )
    exclude = set(_AUDIO_TOOLS) if conceptual and not song_requested else set()
    if explicit_audio and not compound_request:
        best = search_tool_specs(text, limit=1)
        if _BILIBILI_REF.search(text) or best and best[0].name == "play_bilibili_video":
            explicit_audio = False
        else:
            exclude.add("play_bilibili_video")
    if not song_requested and NEGATION.search(text):
        exclude.update({"play_song", "play_bilibili_video"})

    clauses = _clauses(text) if compound_request else [text]
    clauses = clauses or [text]
    explicit: list[str] = []
    primary: list[str] = []
    alternatives: list[str] = []
    for clause in clauses:
        protocol = _protocol_tools(clause)
        explicit.extend(protocol)
        if clause != text and not conceptual and not NEGATION.search(clause) and SONG_TOOL_REQUEST.search(clause):
            explicit.extend(_AUDIO_TOOLS)
        if "calculate_math" in protocol or not has_discovery_alias(clause):
            continue
        retrieved = search_tool_specs(
            clause, is_host_owner=is_host_owner, ignore_memory=ignore_memory,
            exclude_names=exclude, no_weather_lookup=no_weather, limit=2 if local else 1, relative_score=0.84,
        )
        if retrieved:
            primary.append(retrieved[0].name)
            alternatives.extend(spec.name for spec in retrieved[1:])
    if WEATHER_TOPIC.search(text) or day_follow and previous_weather:
        explicit.append("get_weather")
    if explicit_audio:
        explicit.extend(_AUDIO_TOOLS)
    if detect_correction_signal(text, earlier):
        explicit.append("record_self_lesson")
    keepalive = sorted(keepalive_tool_names, key=lambda name: _LOCAL_TOOL_ORDER_INDEX.get(name, len(ALL_TOOL_SPECS)))
    matched = bool(explicit or primary or keepalive or required or has_discovery_alias(text))
    prose_without_tools = plain_prose and not (compound_request or matched)
    if prose_without_tools and (local or length):
        return []

    if local:
        base = [*_LOCAL_ALWAYS]
        # Discovery lets the model recover from uncertain or missing local retrieval.
        if not prose_without_tools:
            base.append("discover_tools")
    else:
        base = [schema["name"] for schema in CLOUD_CORE_TOOLS
                if schema is not DISCOVER_TOOLS or not prose_without_tools or allowed_tools is not None]
    if compound_request and not local:
        base.append("calculate_math")

    related = [other for name in (*explicit, *primary, *alternatives) for other in _related(name)]
    direct = [required["name"]] if required and permitted(required["name"]) else []
    extras = [*explicit, *primary, *keepalive, *alternatives, *related]
    # Keep the cloud prefix stable and reserve local space for late discovery.
    if local:
        discovery = ["discover_tools"] if "discover_tools" in base else []
        ranked = [*direct, *discovery, *extras, *base]
    else:
        ranked = [*direct, *base, *extras]
    names = [name for name in dict.fromkeys(ranked) if permitted(name) and name not in exclude]
    if local:
        names = sorted(names[:10], key=lambda name: _LOCAL_TOOL_ORDER_INDEX.get(name, len(ALL_TOOL_SPECS)))
    return [required if required and required["name"] == name else TOOL_BY_NAME[name].schema for name in names]
