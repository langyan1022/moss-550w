"""Conservative local ASR hotword & Mandarin homophone corrector for MOSS 550W.

Zero external dependencies: loads the 20,900+ Hanzi -> Mandarin Pinyin dictionary
directly from `fui/public/js/pinyin.js` once into memory, and dynamically indexes
canonical artist/title names from `local_media`'s SQLite catalog.

Design rules:
- NEVER alter literal quotes, explicit repeat requests, or stop-word barge-in phrases.
- Apply fixed MOSS/550W/BenBen & high-confidence SenseVoice command homophone repairs.
- Only rewrite media artist/title homophones inside explicit media commands AND ONLY
  when exact or conservative accent-folded syllables uniquely identify a catalog entry.
"""

from __future__ import annotations

import os
from pathlib import Path
import re
import sqlite3
import unicodedata

ROOT = Path(__file__).resolve().parent
PINYIN_JS = ROOT / "fui" / "public" / "js" / "pinyin.js"
DEFAULT_MEDIA_DB = ROOT / "local_media" / "data" / "media.sqlite3"

LITERAL_GUARD = re.compile(r"复述|逐字|原样|一字不差|照念|[“”「」『』\"]")
MEDIA_TRIGGER = re.compile(r"播放|放一?首|来一?首|点一?首歌?|切到|换一?首|听一?(?:首|听|下)|歌单|专辑|的歌")

# Common everyday Chinese phrases that must NEVER be rewritten as an artist/song name
STOP_PHRASES = frozenset({
    "一首", "一下", "一个", "这个", "那个", "今天", "明天", "后天", "昨天", "刚才",
    "音乐", "歌曲", "纯音", "助眠", "好听", "舒服", "放松", "安静", "随机", "随便",
    "现在", "几点", "天气", "提醒", "便签", "音量", "大声", "小声", "暂停", "继续",
    "下一", "上一", "北京", "上海", "深圳", "广州", "播放", "放首", "来首", "点歌",
})

_PINYIN_CHAR_MAP: dict[str, str] | None = None
_MEDIA_CACHE: dict[str, object] = {"stamp": None, "artists": {}, "titles": {}, "exact": set()}


def _load_pinyin_map() -> dict[str, str]:
    global _PINYIN_CHAR_MAP
    if _PINYIN_CHAR_MAP is not None:
        return _PINYIN_CHAR_MAP
    mapping: dict[str, str] = {}
    if PINYIN_JS.is_file():
        src = PINYIN_JS.read_text(encoding="utf-8", errors="ignore")
        for m in re.finditer(r'"([A-Z]{1,6})"\s*:\s*"([^"]+)"', src):
            syl, chars = m.group(1), m.group(2)
            for ch in chars:
                if ch not in mapping:
                    mapping[ch] = syl
    _PINYIN_CHAR_MAP = mapping
    return mapping


def hanzi_pinyin_key(text: str) -> tuple[str, ...] | None:
    """Return exact Mandarin syllable tuple for a pure Hanzi span, else None."""
    if not text or not re.fullmatch(r"[\u4e00-\u9fff]{2,8}", text):
        return None
    pmap = _load_pinyin_map()
    out = []
    for ch in text:
        syl = pmap.get(ch)
        if not syl:
            return None
        out.append(syl)
    return tuple(out)


def fuzzy_pinyin_key(text: str) -> tuple[str, ...] | None:
    """Fold common southern-accent initials and front/back nasal finals."""
    key = hanzi_pinyin_key(text)
    if key is None:
        return None
    folded = []
    for syl in key:
        syl = re.sub(r"^(?:ZH|CH|SH|L)", lambda m: {"ZH": "Z", "CH": "C", "SH": "S", "L": "N"}[m.group()], syl)
        syl = re.sub(r"(?:ING|ENG|ANG)$", lambda m: {"ING": "IN", "ENG": "EN", "ANG": "AN"}[m.group()], syl)
        folded.append(syl)
    return tuple(folded)


def _index_terms(terms: list[str]) -> dict[tuple[str, ...], frozenset[str]]:
    """Retain every canonical term so collisions remain visible to the fuzzy fallback."""
    bucket: dict[tuple[str, ...], set[str]] = {}
    for raw in terms:
        clean = unicodedata.normalize("NFKC", str(raw or "")).strip()
        # Strip trailing edition parentheticals like "(Live)" or "（现场版）"
        clean = re.sub(r"\s*[（(【\[].*[）)】\]]\s*$", "", clean).strip()
        if not re.fullmatch(r"[\u4e00-\u9fff]{2,6}", clean):
            continue
        if clean in STOP_PHRASES:
            continue
        key = hanzi_pinyin_key(clean)
        if key:
            bucket.setdefault(key, set()).add(clean)
    return {k: frozenset(v) for k, v in bucket.items()}


def _load_media_vocab(media_db: Path | None = None):
    db_path = Path(media_db) if media_db else Path(os.environ.get("MOSS_MEDIA_DB") or DEFAULT_MEDIA_DB)
    if not db_path.is_file():
        return {}, {}, set()
    try:
        st = db_path.stat()
        stamp = (str(db_path.resolve()), st.st_mtime_ns, st.st_size)
    except OSError:
        return {}, {}, set()
    if _MEDIA_CACHE["stamp"] == stamp:
        return _MEDIA_CACHE["artists"], _MEDIA_CACHE["titles"], _MEDIA_CACHE["exact"]
    artists_raw: list[str] = []
    titles_raw: list[str] = []
    try:
        conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=0.5)
        try:
            for (a,) in conn.execute("SELECT DISTINCT artist FROM media WHERE artist != ''"):
                for part in re.split(r"[、,;&/]", str(a or "")):
                    part = part.strip()
                    if part:
                        artists_raw.append(part)
            for (t,) in conn.execute("SELECT DISTINCT title FROM media WHERE kind='audio' AND title != ''"):
                titles_raw.append(str(t or "").strip())
        finally:
            conn.close()
    except sqlite3.Error:
        return {}, {}, set()
    artists_idx = _index_terms(artists_raw)
    titles_idx = _index_terms(titles_raw)
    exact = set().union(*artists_idx.values(), *titles_idx.values()) if artists_idx or titles_idx else set()
    _MEDIA_CACHE.update({"stamp": stamp, "artists": artists_idx, "titles": titles_idx, "exact": exact})
    return artists_idx, titles_idx, exact


def _rewrite_media_spans(text: str, artists_idx: dict, titles_idx: dict, exact: set[str]) -> str:
    """Conservatively repair homophone artist/title spans right after media triggers or before '的'."""
    if not MEDIA_TRIGGER.search(text) or LITERAL_GUARD.search(text) or not (artists_idx or titles_idx):
        return text

    artist_terms = set().union(*artists_idx.values()) if artists_idx else set()
    fuzzy_terms: dict[tuple[str, ...], set[str]] = {}
    for term in exact:
        key = fuzzy_pinyin_key(term)
        if key:
            fuzzy_terms.setdefault(key, set()).add(term)

    def one(terms: frozenset[str] | None) -> str | None:
        return next(iter(terms)) if terms and len(terms) == 1 else None

    def fuzzy_one(cand: str) -> str | None:
        key = fuzzy_pinyin_key(cand)
        matches = fuzzy_terms.get(key, set()) if key else set()
        return next(iter(matches)) if len(matches) == 1 else None

    # 1. Artist before "的" (e.g. "道郎的西海情歌", "屠红刚的精忠报国", "刘得华的冰雨")
    def fix_artist_before_de(m: re.Match) -> str:
        prefix, cand = m.group(1), m.group(2)
        if cand in exact or cand in STOP_PHRASES:
            return m.group(0)
        key = hanzi_pinyin_key(cand)
        canon = one(artists_idx.get(key)) if key else None
        if not canon:
            candidate = fuzzy_one(cand)
            canon = candidate if candidate in artist_terms else None
        # SenseVoice sometimes turns "伦" into "能"; this pair is outside the
        # general fuzzy folds and is allowed only for the matching catalog title.
        if not canon and cand == "周杰能" and "周杰伦" in artist_terms and "请天" not in exact:
            following = text[m.end():]
            sunny = one(titles_idx.get(hanzi_pinyin_key("晴天")))
            artist = one(artists_idx.get(hanzi_pinyin_key("周杰伦")))
            if re.match(r"(?:请天|晴天)(?=$|[吧呀啊吗呢。！？!?,，\s])", following) and sunny == "晴天" and artist == "周杰伦":
                canon = "周杰伦"
        return f"{prefix}{canon}的" if canon else m.group(0)

    out = re.sub(r"(播放|放一?首|来一?首|点一?首歌?|听一?(?:首|听|下)?|换一?首|切到)\s*([\u4e00-\u9fff]{2,4})的", fix_artist_before_de, text)

    # 2. Title right after "<artist>的" or directly after media trigger (2..6 Hanzi)
    def fix_title_after_trigger(m: re.Match) -> str:
        prefix, cand, tail = m.group(1), m.group(2), m.group(3)
        if cand in exact or cand in STOP_PHRASES:
            return m.group(0)
        key = hanzi_pinyin_key(cand)
        if not key:
            return m.group(0)
        canon = one(titles_idx.get(key)) or one(artists_idx.get(key))
        if not canon:
            canon = fuzzy_one(cand)
        return f"{prefix}{canon}{tail}" if canon else m.group(0)

    def title_context(m: re.Match) -> str:
        # A bare "的" is not a music command; require an adjacent artist clause.
        if m.group(1) == "的" and not re.search(
            r"(?:播放|放一?首|来一?首|点一?首歌?|听一?(?:首|听|下)?|换一?首|切到)\s*[\u4e00-\u9fff]{2,4}$",
            out[:m.start()],
        ):
            return m.group(0)
        return fix_title_after_trigger(m)

    out = re.sub(
        r"(播放|放一?首|来一?首|点一?首歌?|切到|换一?首|的)\s*((?:(?!的)[\u4e00-\u9fff]){2,6})(?=$|[吧呀啊吗呢。！？!?,，\s])()",
        title_context,
        out,
    )
    return out


def correct_asr_transcript(
    text: str,
    *,
    media_db: Path | None = None,
    known_artists: list[str] | None = None,
    known_titles: list[str] | None = None,
) -> str:
    """Apply conservative MOSS domain hotword & media homophone corrections to raw ASR output."""
    if not isinstance(text, str) or not text.strip():
        return text
    if LITERAL_GUARD.search(text):
        return text

    out = text

    # Pass A: Core MOSS / 550W / BenBen & high-confidence SenseVoice command homophones
    out = re.sub(
        r"(^|(?<=你好)|(?<=嗨)|(?<=嘿)|(?<=喂)|(?<=叫)|(?<=问一下)|(?<=问)|(?<=跟)|(?<=给)|(?<=让)|(?<=[\s,，]))"
        r"(?:莫斯|磨丝|木丝|默思|摩斯|末斯|默斯|墨斯|魔斯)"
        r"(?=$|[\s,，。！？!?]|现在|帮|今|明|后|放|播|来|给|查|记|提醒|关|开|切|换|说|听|看|读|写|搜|找)",
        r"\1MOSS",
        out,
    )
    out = re.sub(r"(?:五五零|五百五十)\s*[wW]|(?<![A-Za-z0-9])550\s*w(?![A-Za-z0-9])", "550W", out)
    if re.search(r"摸|表情|状态|卖萌|小狗|狗|陪|巡检|小屏|开心|委屈", out):
        out = out.replace("奔奔", "笨笨")
    out = re.sub(r"(?:放手|防首)(?=\s*[\u4e00-\u9fffA-Za-z0-9]{1,8}(?:的歌|吧|的|音乐|曲))", "放首", out)
    out = re.sub(r"点手(?=歌)", "点首", out)
    out = re.sub(r"半个[中终]头", "半个钟头", out)
    out = re.sub(r"太势简报|态势减报", "态势简报", out)
    out = out.replace("夜间作梦", "夜间做梦").replace("一剑整理", "一键整理")

    # Pass A2: Bilibili / Video / Vision / Hardware / Productivity hotwords (context-guarded)
    out = re.sub(r"(?:必站|避站|比站|逼站|[bB]占)(?!起来|着|在|稳|住|队)", "B站", out)
    out = re.sub(r"毕哩毕哩|比利比利|哔哩比哩|毕利毕利", "哔哩哔哩", out)
    if re.search(r"B站|哔哩哔哩|视频|电影|番|播|放|看|全屏|切|换", out, re.I):
        out = re.sub(r"蛋幕|淡幕|但幕", "弹幕", out)
        out = re.sub(r"分[批皮pP](?=$|[\s,，。！？!?]|第|\d|[一二三四五六七八九十]|切|换|播|看|吗|呢|呀|啊|吧)", "分P", out)
        out = re.sub(r"[背备]速", "倍速", out)
        out = re.sub(r"(?:全平|权屏)(?=$|[吧呀啊吗呢。！？!?,，\s]|模式|播放|显示|观看|看)", "全屏", out)
        out = re.sub(r"下一级(?=$|[\s,，。！？!?]|吧|呀|啊)", "下一集", out)
    out = re.sub(r"(?:全平|权屏)(?=模式|播放|退出|显示)", "全屏", out)
    out = re.sub(r"(?:开|进|切到|退出|关闭)\s*(?:全平|权屏)", lambda m: m.group(0)[:-2] + "全屏", out)
    out = re.sub(r"(帮我|给我|用|打开|开一下|来一下|先|再)(\s*)(?:视屏|实屏|食屏|死屏|湿屏)(?!会议|通话|聊天)", r"\1\2识屏", out)
    out = re.sub(r"(?:视屏|实屏|食屏|死屏|湿屏)(?=看看|识别|分析|截|一下)", "识屏", out)
    out = re.sub(r"((?:开|切到|进入|退出|关闭)\s*)大屏(?=模式|播放|显示)", r"\1全屏", out)
    out = re.sub(r"(?:结屏|接屏)(?=$|[\s,，。！？!?]|发|看|识别|分析|一下|保存)", "截屏", out)
    out = re.sub(r"蓄日派|序日派|旭日牌", "旭日派", out)
    out = re.sub(r"数莓派|树梅派", "树莓派", out)
    out = re.sub(r"乡橙派|香城派", "香橙派", out)
    out = re.sub(r"麦克服|迈克风|麦克峰", "麦克风", out)
    out = re.sub(r"全双[攻公]", "全双工", out)
    out = out.replace("换醒词", "唤醒词").replace("指示库", "知识库").replace("职识库", "知识库")
    out = out.replace("智能加居", "智能家居")
    out = re.sub(r"(?:变签|遍签|便迁)(?=$|[\s,，。！？!?]|在|里|中|记|存|查|看|删|打开)", "便签", out)
    if re.search(r"GPU|显卡|渲染|画面|动画|页面|性能|卡顿|掉|3D|8G", out, re.I):
        out = re.sub(r"[真针]率", "帧率", out)
        out = out.replace("现存", "显存")

    # Pass A3: SenseVoice ITN broken punctuation & colloquial command-final "把" -> "吧"
    out = re.sub(r"，[。．]+", "，", out)
    out = re.sub(r"[。．]+，", "。", out)
    out = re.sub(r"([！？!?])[。．]+", r"\1", out)
    out = re.sub(r"^[，,。．]+\s*", "", out)
    out = re.sub(
        r"((?:视频|电影|片子|歌|音乐|第一个|第二个|这个|那个|换一个|来一个|放一个|继续|试试|看看|算了|好|行|成龙的|专注这个|优化这个|用桌面端|用自己的桌面端))把(?=$|[。！？!?])",
        r"\1吧",
        out,
    )

    if MEDIA_TRIGGER.search(out):
        out = re.sub(r"都选[西希]", "都选C", out)

    # Pass B: Dynamic media library exact-syllable artist/title homophone correction
    if MEDIA_TRIGGER.search(out):
        if known_artists is not None or known_titles is not None:
            a_idx = _index_terms(known_artists or [])
            t_idx = _index_terms(known_titles or [])
            exact = set().union(*a_idx.values(), *t_idx.values()) if a_idx or t_idx else set()
        else:
            a_idx, t_idx, exact = _load_media_vocab(media_db)
        out = _rewrite_media_spans(out, a_idx, t_idx, exact)

    return out
