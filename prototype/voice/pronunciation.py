"""Local, literal pronunciation substitutions shared by the audition engines."""
from bisect import bisect_left, bisect_right
from functools import lru_cache
import ctypes
import gzip
import json
import os
from pathlib import Path
import re
import tempfile
import threading


LEXICON = Path(__file__).with_name("pronunciations.json")
MANDARIN_LEXICON = Path(__file__).with_name("mandarin_pronunciations.json")
MANDARIN_DICTIONARY = Path(__file__).with_name("mandarin_dictionary.json.gz")
HAN_RUN = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff]+")
HORIZONTAL_SPACE = r"[^\S\r\n]"
ASCII_WORD = r"(?a:[A-Za-z0-9_])"
LITERAL_SPAN = re.compile(r"`{3}[\s\S]*?(?:`{3}|$)|`[^`\n]*`|https?://[^\s，。！？；（）]+", re.IGNORECASE)
PINYIN = r"(?:[ZCS]H|[BPMFDTNLGKHJQXZCSRYW])?(?:[AEIOUV]{1,3}(?:NG?|R)?|NG|M)[1-5]"
HINT_START = re.compile(PINYIN)
HINT_END = re.compile(r"(?<![A-Z])" + PINYIN + r"\Z")
_file_lock = threading.Lock()


def _term_form(term):
    term = re.sub(HORIZONTAL_SPACE + "+", " ", term)
    # Treat the engineering style "550 W" and the designation "550W" as one entry.
    return re.sub(r"(?<=[0-9]) (?=[a-zA-Z])", "", term)


def _validate(entries):
    if not isinstance(entries, list):
        raise ValueError("发音词表必须是 JSON 数组。")
    result = []
    seen = set()
    for index, item in enumerate(entries, 1):
        if not isinstance(item, dict) or not {"term", "spoken"} <= set(item) or set(item) - {"term", "spoken", "model"}:
            raise ValueError(f"第 {index} 项需要词语和读音，可指定适用模型。")
        model = item.get("model")
        if model not in (None, "omnivoice", "index", "moss8b", "nano", "zipvoice", "f5", "qwen"):
            raise ValueError(f"第 {index} 项的模型名称无效。")
        values = []
        for field in ("term", "spoken"):
            value = item[field]
            if not isinstance(value, str) or not value.strip():
                raise ValueError(f"第 {index} 项的 {field} 不能为空。")
            if any(ord(char) < 32 and char != "\t" for char in value):
                raise ValueError(f"第 {index} 项的 {field} 必须是单行文本。")
            values.append(value.strip())
        term, spoken = values
        key = (model, _term_form(term).casefold())
        if key in seen:
            raise ValueError(f"第 {index} 项与已有词条重复：{term}")
        seen.add(key)
        entry = {"term": term, "spoken": spoken}
        if model:
            entry["model"] = model
        result.append(entry)
    return result


def load_entries():
    """Read the current UTF-8 JSON list, including files saved with a Windows BOM."""
    try:
        with _file_lock:
            content = LEXICON.read_text(encoding="utf-8-sig")
        data = json.loads(content)
    except (UnicodeError, json.JSONDecodeError) as exc:
        raise ValueError(f"无法读取发音词表，请检查 UTF-8 和 JSON 格式：{exc}") from exc
    return _validate(data)


def save_entries(entries):
    """Publish the entire validated list atomically, keeping the last valid file on failure."""
    checked = _validate(entries)
    with tempfile.NamedTemporaryFile(dir=LEXICON.parent, suffix=".json", delete=False) as temp:
        staged = Path(temp.name)
    try:
        staged.write_text(json.dumps(checked, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        with _file_lock:
            os.replace(staged, LEXICON)
    finally:
        staged.unlink(missing_ok=True)
    return checked


def _literal_pattern(term):
    pieces = []
    for index, char in enumerate(term):
        if char == " ":
            pieces.append(HORIZONTAL_SPACE + "+")
        else:
            if index and term[index - 1] in "0123456789" and char.isascii() and char.isalpha():
                pieces.append(HORIZONTAL_SPACE + "*")
            pieces.append(re.escape(char))
    if re.fullmatch(ASCII_WORD, term[0]):
        pieces.insert(0, "(?<!" + ASCII_WORD + ")")
    if re.fullmatch(ASCII_WORD, term[-1]):
        pieces.append("(?!" + ASCII_WORD + ")")
    return "".join(pieces)


@lru_cache(maxsize=8)
def _compile(rules):
    ordered = sorted(rules, key=lambda item: len(item[0]), reverse=True)
    pattern = "|".join("(" + _literal_pattern(term) + ")" for term, _ in ordered)
    return re.compile(pattern, flags=re.IGNORECASE), tuple(spoken for _, spoken in ordered)


@lru_cache(maxsize=1)
def _mandarin_rules(path, modified_ns, size):
    """Keep a compiled table for the current on-disk revision."""
    entries = _validate(json.loads(path.read_text(encoding="utf-8")))
    return _compile(tuple((entry["term"], entry["spoken"]) for entry in entries))


@lru_cache(maxsize=1)
def _dictionary(path, modified_ns, size):
    with gzip.open(path, "rt", encoding="utf-8") as source:
        tables = json.load(source)
    idioms = tables["idioms"]
    lengths = sorted({len(word) for word in idioms}, reverse=True)
    return tables["words"], idioms, lengths, set(tables["split_words"])


def _word_matches(text, edges, words, split_words, begin, end):
    i, limit = bisect_left(edges, begin), bisect_right(edges, end) - 1
    while i < limit:
        left, right = edges[i], edges[i+1]
        i += 1
        # Some dictionary words are split into two individual characters by ICU.
        # Never take either character out of a longer neighbouring word.
        if i < limit and right == left + 1 and edges[i+1] == right + 1:
            pair = text[left:right+1]
            if pair in split_words:
                yield left, right + 1, words[pair]
                i += 1
                continue
        reading = words.get(text[left:right])
        if reading:
            yield left, right, reading


def _dictionary_matches(text, edges, boundaries, words, idioms, lengths, split_words, begin, end):
    # With no system segmenter, a complete isolated Han run still has reliable edges.
    if edges is None:
        for match in HAN_RUN.finditer(text, begin, end):
            left, right = match.span()
            if _possible_edge(text, left, None) and _possible_edge(text, right, None):
                reading = idioms.get(match[0]) or words.get(match[0])
                if reading:
                    yield left, right, reading
        return
    # Idioms have a fixed written form. ICU can absorb their first or last
    # character into an adjacent word (鲜|为人|知的). Require both boundaries
    # for short expressions and at least one for expressions of four or more.
    cursor = begin
    for run in HAN_RUN.finditer(text, begin, end):
        left = run.start()
        while left < run.end():
            for length in lengths:
                right = left + length
                if right > run.end():
                    continue
                aligned = (left in boundaries) + (right in boundaries)
                if aligned < (1 if length >= 4 else 2):
                    continue
                reading = idioms.get(text[left:right])
                if not reading:
                    continue
                yield from _word_matches(text, edges, words, split_words, cursor, left)
                yield left, right, reading
                cursor = left = right
                break
            else:
                left += 1
    yield from _word_matches(text, edges, words, split_words, cursor, end)


@lru_cache(maxsize=1)
def _system_icu():
    if os.name != "nt":
        return None
    try:
        # LOAD_LIBRARY_SEARCH_SYSTEM32 keeps the Windows word breaker local to the OS.
        lib = ctypes.CDLL("icu.dll", winmode=0x800)
        i32 = ctypes.c_int32
        lib.ubrk_open.argtypes = [i32, ctypes.c_char_p, ctypes.c_void_p, i32, ctypes.POINTER(i32)]
        lib.ubrk_open.restype = ctypes.c_void_p
        lib.ubrk_next.argtypes = [ctypes.c_void_p]
        lib.ubrk_next.restype = i32
        lib.ubrk_close.argtypes = [ctypes.c_void_p]
        lib.ubrk_close.restype = None
        return lib
    except (OSError, AttributeError):
        return None


def _word_boundaries(text):
    lib = _system_icu()
    if lib is None:
        return None
    encoded = text.encode("utf-16-le", errors="surrogatepass")
    buffer = ctypes.create_string_buffer(encoded)
    status = ctypes.c_int32(0)
    iterator = None
    try:
        iterator = lib.ubrk_open(1, b"zh_CN", buffer, len(encoded) // 2, ctypes.byref(status))
        if not iterator or status.value > 0:
            return None
        offsets = {0}
        while (offset := lib.ubrk_next(iterator)) != -1:
            offsets.add(offset)
        if len(encoded) == 2 * len(text):
            return offsets
        boundaries, offset = {0}, 0
        for index, char in enumerate(text, 1):
            offset += 2 if ord(char) > 0xffff else 1
            if offset in offsets:
                boundaries.add(index)
        return boundaries
    except (OSError, ValueError, ctypes.ArgumentError):
        return None
    finally:
        if iterator:
            lib.ubrk_close(iterator)


def _possible_edge(text, position, boundaries):
    if boundaries is not None:
        return position in boundaries
    # Without ICU, keep isolated terms and leave continuous Chinese to the speech model.
    return (position == 0 or position == len(text) or
            not (text[position - 1].isalpha() and not text[position - 1].isascii() and
                 text[position].isalpha() and not text[position].isascii()))


def _mandarin_matches(text, start, stop, literals, rules, boundaries):
    pattern, readings = rules
    if not readings:
        return
    while match := pattern.search(text, start, stop):
        left, right = match.span()
        start = left + 1
        if not _possible_edge(text, left, boundaries):
            continue
        while match and not _possible_edge(text, match.end(), boundaries):
            match = pattern.match(text, left, match.end() - 1)
        if match and not any(a < match.end() and left < b for a, b in literals):
            start = match.end()
            yield left, start, readings[match.lastindex - 1]


def _join_speech(pieces):
    result = []
    previous, previous_kind = "", None
    for value, kind in pieces:
        if not value:
            continue
        # Source text and user substitutions may produce ASCII right beside an inline hint.
        if (previous and (previous_kind, kind) != ("builtin", "builtin") and
                previous[-1].isascii() and previous[-1].isalnum() and value[0].isascii() and value[0].isalnum() and
                (HINT_END.search(previous) or HINT_START.match(value))):
            result.append(" ")
        result.append(value)
        previous, previous_kind = value, kind
    return "".join(result)


def entry_key(term, model=None):
    """Canonical identity key matching _validate's uniqueness rule."""
    return (model, _term_form(term.strip()).casefold())


def lexicon_stats(entries=None):
    """Return counts for user overrides, contextual rules, and the Mandarin dictionary."""
    checked = load_entries() if entries is None else _validate(entries)
    context_count = 0
    if MANDARIN_LEXICON.is_file():
        stamp = MANDARIN_LEXICON.stat()
        _, readings = _mandarin_rules(MANDARIN_LEXICON, stamp.st_mtime_ns, stamp.st_size)
        context_count = len(readings)
    dict_words = 0
    dict_idioms = 0
    if MANDARIN_DICTIONARY.is_file():
        revision = MANDARIN_DICTIONARY.stat()
        words, idioms, _, _ = _dictionary(MANDARIN_DICTIONARY, revision.st_mtime_ns, revision.st_size)
        dict_words = len(words)
        dict_idioms = len(idioms)
    return {
        "user_count": len(checked),
        "context_count": context_count,
        "dict_words": dict_words,
        "dict_idioms": dict_idioms,
    }


def _resolve_pronunciations(text, entries=None, *, model=None, dictionary_exclusions=(), collect_matches=False):
    """Core single-pass matcher shared by apply_pronunciations and inspect_pronunciations."""
    checked = load_entries() if entries is None else _validate(entries)
    active = {}
    for entry in checked:
        scope = entry.get("model")
        if scope is not None and scope != model:
            continue
        term = _term_form(entry["term"])
        key = term.casefold()
        if key not in active or scope is not None:
            active[key] = (term, entry["spoken"])
    user_matches = []
    if active:
        pattern, spoken = _compile(tuple(active.values()))
        user_matches = [(m.start(), m.end(), spoken[m.lastindex - 1]) for m in pattern.finditer(text)]
    if model != "omnivoice":
        if not user_matches:
            return text, [], checked
        chunks = []
        matches = []
        cursor = 0
        for start, stop, replacement in user_matches:
            chunks.append(text[cursor:start])
            chunks.append(replacement)
            if collect_matches:
                matches.append({
                    "term": text[start:stop],
                    "spoken": replacement,
                    "source": "user",
                    "start": start,
                    "end": stop,
                })
            cursor = stop
        chunks.append(text[cursor:])
        return "".join(chunks), matches, checked

    # Keep user matches even when a longer built-in overlaps them, and never
    # scan replacement text. Pick additional phrases only in unclaimed spans.
    pieces = []
    matches = []
    end = 0
    literals = [m.span() for m in LITERAL_SPAN.finditer(text)]
    stamp = MANDARIN_LEXICON.stat()
    rules = _mandarin_rules(MANDARIN_LEXICON, stamp.st_mtime_ns, stamp.st_size)
    boundaries = _word_boundaries(text)
    edges = sorted(boundaries) if boundaries is not None else None
    protected = [*literals, *dictionary_exclusions]

    def append_dictionary_gap(begin, stop):
        if begin == stop or any(a <= begin and stop <= b for a, b in protected):
            pieces.append((text[begin:stop], "source"))
            return
        revision = MANDARIN_DICTIONARY.stat()
        dictionary = _dictionary(MANDARIN_DICTIONARY, revision.st_mtime_ns, revision.st_size)
        cursor = begin
        for left, right, reading in _dictionary_matches(text, edges, boundaries, *dictionary, begin, stop):
            if any(a < right and left < b for a, b in protected):
                continue
            pieces.extend(((text[cursor:left], "source"), (reading, "builtin")))
            if collect_matches:
                matches.append({
                    "term": text[left:right],
                    "spoken": reading,
                    "source": "dictionary",
                    "start": left,
                    "end": right,
                })
            cursor = right
        pieces.append((text[cursor:stop], "source"))

    for start, stop, replacement in [*user_matches, (len(text), len(text), "")]:
        for left, right, reading in _mandarin_matches(text, end, start, literals, rules, boundaries):
            append_dictionary_gap(end, left)
            pieces.append((reading, "builtin"))
            if collect_matches:
                matches.append({
                    "term": text[left:right],
                    "spoken": reading,
                    "source": "context",
                    "start": left,
                    "end": right,
                })
            end = right
        append_dictionary_gap(end, start)
        pieces.append((replacement, "user"))
        if collect_matches and stop > start:
            matches.append({
                "term": text[start:stop],
                "spoken": replacement,
                "source": "user",
                "start": start,
                "end": stop,
            })
        end = stop
    return _join_speech(pieces), matches, checked


def apply_pronunciations(text, entries=None, *, model=None, dictionary_exclusions=()):
    """Replace longest literal matches once, without rescanning generated speech text."""
    spoken, _, _ = _resolve_pronunciations(
        text,
        entries=entries,
        model=model,
        dictionary_exclusions=dictionary_exclusions,
        collect_matches=False,
    )
    return spoken


def inspect_pronunciations(text, model="omnivoice", dictionary_exclusions=(), *, entries=None):
    """Inspect pronunciation matches using the same core matcher as apply_pronunciations."""
    if not isinstance(text, str):
        raise ValueError("待分析文本必须是字符串。")
    spoken, matches, checked = _resolve_pronunciations(
        text,
        entries=entries,
        model=model,
        dictionary_exclusions=dictionary_exclusions,
        collect_matches=True,
    )
    return {
        "original": text,
        "spoken": spoken,
        "changed": spoken != text,
        "matches": matches,
        "stats": lexicon_stats(checked),
    }
