"""Local, permission-aware search over the tool registry for mid-turn disclosure."""
from __future__ import annotations

from collections import Counter, defaultdict
from math import log
import re
import unicodedata

import numpy as np

from brain.registry import ALL_TOOL_SPECS, HOST_ONLY_TOOL_NAMES, ToolSpec
from colloquial_zh import normalize_colloquial_erhua
from sag_embedding import embed_text_local


_WORDS = re.compile(r"[a-z0-9_]+|[\u3400-\u9fff]+")
_ALIASES: tuple[tuple[re.Pattern[str], tuple[tuple[str, float], ...]], ...] = tuple(
    (re.compile(pattern, re.I), matches) for pattern, matches in (
        (r"视频|电影|看片|b站|bilibili|纪录片|番剧|短片", (("play_bilibili_video", 18.0),)),
        (r"音量|声音|响度|静音|volume", (("get_volume", 18.0),)),
        (r"风扇.{0,10}(?:发热|烫|狂转|满转)|(?:电脑|笔记本|主机).{0,10}(?:烫手|太烫|过热)|"
         r"(?:笔记本电|电池|电量).{0,6}(?:撑|能用|续航)", (("get_device_status", 21.0),)),
        (r"湿度|温湿度|屋里|家居|智能家居|传感器|设备状态", (("ha_list_devices", 19.0), ("ha_control_device", 11.0))),
        (r"灯|空调|冷气|亮度|调暗|调亮|开关灯", (("ha_control_device", 19.0), ("ha_list_devices", 16.0))),
        (r"天气|(?:带|拿)伞(?:不|吗|么|呀|吧|[?？]|$)|会降温(?:不|吗|么|呀|吧|[?？]|$)", (("get_weather", 19.0),)),
        (r"(?:那边|那头|现在|这会儿).{0,5}几点|几点钟|时差", (("get_time", 18.0),)),
        (r"折后|打[一二三四五六七八九十\d.]+折|均摊|分摊", (("calculate_math", 20.0),)),
        (r"相差几天|隔了?几天|往[前后]推.{0,8}天", (("calculate_date", 20.0),)),
        (r"对比表|对比.*面板|计算器|看板|指标卡|小面板|交互组件", (("render_fui_widget", 20.0),)),
        (r"云台|舵机|红眼|实体镜头|实体.*看我|硬件动作", (("control_physical_moss", 20.0),)),
        (r"技能|工作流|快捷指令", (("run_custom_skill", 17.0), ("save_custom_skill", 15.0))),
        (r"周期|每天|每日|每周|例行|定期", (("create_recurring_task", 17.0), ("list_recurring_tasks", 14.0))),
        (r"提醒|倒计时|闹钟", (("create_timer", 16.0), ("list_timers", 14.0))),
        (r"(?:分钟|小时|钟头|刻钟)(?:后)?.{0,4}(?:叫我|喊我|通知我)", (("create_timer", 19.0),)),
        (r"(?:提醒|闹钟|倒计时).{0,12}(?:推迟|延后|提前|往后挪|往前挪)|(?:推迟|延后|提前).{0,8}(?:提醒|闹钟|倒计时)",
         (("reschedule_timer", 23.0),)),
        (r"日程|日历|会议安排", (("query_calendar", 16.0), ("create_calendar_event", 14.0))),
        (r"(?:排|约)(?:个|一场|个时间).{0,8}(?:会|碰头|复盘)", (("create_calendar_event", 19.0),)),
        (r"便签|备忘|笔记", (("search_notes", 16.0), ("save_note", 14.0))),
        (r"(?:帮我|先|顺手)记(?:一下|下来|一条)|先存下", (("save_note", 19.0),)),
        (r"新闻|热搜|头条", (("get_news_headlines", 17.0), ("fetch_web_page", 10.0))),
        (r"网页|网址|链接|web", (("web_search", 15.0), ("fetch_web_page", 14.0))),
        (r"文件夹|目录|本地文件", (("list_local_directory", 16.0), ("read_local_file", 15.0))),
        (r"(?:挂进|收进|同步到|录入|存入).{0,8}(?:知识库|资料库|文档库)", (("ingest_knowledge", 27.0),)),
        (r"(?:查查|找找|查一下|还记得).{0,16}(?:架构红线|项目规范|讨论结论)|"
         r"(?:上次|之前|先前).{0,12}(?:聊过|讨论|说过).{0,10}(?:红线|规范|结论|分工)", (("search_knowledge", 20.0),)),
        (r"歌曲|音乐|电台|放歌|点歌", (("play_song", 17.0), ("manage_music_pref", 11.0))),
    )
)
_DOCS: tuple[Counter[str], ...] | None = None
_LENGTHS: tuple[int, ...] = ()
_IDF: dict[str, float] = {}
_VECTORS: np.ndarray | None = None


def has_discovery_alias(text: str) -> bool:
    """Cheap hint that a colloquial turn needs a capability despite router regex misses."""
    clean = normalize_colloquial_erhua(text)
    return any(pattern.search(clean) for pattern, _ in _ALIASES)


def _terms(text: str) -> Counter[str]:
    low = unicodedata.normalize("NFKC", text).casefold()
    out: Counter[str] = Counter()
    for match in _WORDS.finditer(low):
        word = match.group()
        if "\u3400" <= word[0] <= "\u9fff":
            out.update(word[i:i + 2] for i in range(len(word) - 1))
        else:
            out[word] += 1
    return out


def _ensure_index() -> None:
    global _DOCS, _LENGTHS, _IDF, _VECTORS
    if _DOCS is not None:
        return
    texts = tuple(
        f"{spec.name.replace('_', ' ')} {spec.domain} {spec.schema['description']} "
        + " ".join(prop.get("description", "") for prop in spec.schema["input_schema"]["properties"].values())
        for spec in ALL_TOOL_SPECS
    )
    docs = tuple(_terms(text) for text in texts)
    sizes = tuple(sum(doc.values()) for doc in docs)
    document_frequency = Counter(token for doc in docs for token in doc)
    n = len(docs)
    _IDF = {token: log(1 + (n - df + 0.5) / (df + 0.5)) for token, df in document_frequency.items()}
    _VECTORS = np.stack([embed_text_local(text) for text in texts])
    _LENGTHS, _DOCS = sizes, docs


def search_tool_specs(
    query: str,
    *,
    is_host_owner: bool = True,
    ignore_memory: bool = False,
    allowed_tools: set[str] | frozenset[str] | None = None,
    exclude_names: set[str] | frozenset[str] = frozenset(),
    no_weather_lookup: bool = False,
    limit: int = 5,
) -> list[ToolSpec]:
    """Rank permitted tools using BM25, Chinese bigrams, local vectors and aliases."""
    clean = normalize_colloquial_erhua(unicodedata.normalize("NFKC", str(query or ""))).strip()
    if not clean:
        return []
    _ensure_index()
    assert _DOCS is not None and _VECTORS is not None
    terms = _terms(clean)
    avg_size = sum(_LENGTHS) / max(1, len(_LENGTHS))
    scores = defaultdict(float)
    for idx, doc in enumerate(_DOCS):
        size = _LENGTHS[idx]
        for term in terms:
            freq = doc.get(term, 0)
            if freq:
                scores[idx] += _IDF[term] * freq * 2.2 / (freq + 1.2 * (0.25 + 0.75 * size / avg_size))
    semantic = _VECTORS @ embed_text_local(clean)
    alias_scores: dict[str, float] = defaultdict(float)
    for pattern, matched_tools in _ALIASES:
        if pattern.search(clean):
            for name, weight in matched_tools:
                alias_scores[name] = max(alias_scores[name], weight)

    excluded = set(exclude_names) | {"discover_tools"}
    if ignore_memory:
        excluded.update(spec.name for spec in ALL_TOOL_SPECS if spec.domain in {"memory", "notes", "sag", "dream"})
        excluded.add("get_situational_briefing")
    if no_weather_lookup:
        excluded.add("get_weather")
    ranked: list[tuple[float, int, ToolSpec]] = []
    for idx, spec in enumerate(ALL_TOOL_SPECS):
        if (spec.name in excluded or not is_host_owner and spec.name in HOST_ONLY_TOOL_NAMES
                or allowed_tools is not None and spec.name not in allowed_tools):
            continue
        similarity = max(0.0, float(semantic[idx]))
        if not alias_scores[spec.name] and not scores[idx] and similarity < 0.32:
            continue
        score = scores[idx] + similarity * 2.5 + alias_scores[spec.name]
        if score >= 0.7:
            ranked.append((score, idx, spec))
    ranked.sort(key=lambda row: (-row[0], row[1]))
    best = ranked[0][0] if ranked else 0.0
    return [spec for score, _, spec in ranked if score >= best * 0.25][:max(1, min(8, int(limit)))]
