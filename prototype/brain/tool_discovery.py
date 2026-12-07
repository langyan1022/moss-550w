"""Permission-aware semantic search over the tool registry for mid-turn disclosure."""
from __future__ import annotations

from collections import Counter
from functools import lru_cache
from math import log
import re
from typing import NamedTuple
import unicodedata

import numpy as np

from brain.registry import ALL_TOOL_SPECS, HOST_ONLY_TOOL_NAMES, ToolSpec
from colloquial_zh import normalize_colloquial_erhua
from sag_embedding import NEURAL_VECTOR_DIM, STOP_BIGRAMS, STOP_ENTITIES, embed_text_local, embed_text_neural


_WORDS = re.compile(r"[a-z0-9_]+|[\u3400-\u9fff]+")
# Function characters are weak signals even when rare in the registry vocabulary.
_STOP_CHARACTERS = frozenset("了的地得吗呀呢么嘛个这那我你他她也都就还要把在又再很太不为给跟有")
_CONVERSATION_CONTEXTS = (
    "你好，我们随便聊聊近况吧。",
    "和朋友问好、寒暄或开玩笑。",
    "分享个人感觉、趣事或生活体会。",
    "说说自己对某个东西的感受和看法。",
    "晚安，再见，先聊到这儿回头再聊。",
    "我先睡了，拜拜，明天见。",
)


class _Ranking(NamedTuple):
    rows: tuple[tuple[float, int], ...]
    should_disclose: bool


def _terms(text: str) -> Counter[str]:
    out: Counter[str] = Counter()
    for match in _WORDS.finditer(text.casefold()):
        word = match.group()
        if "\u3400" <= word[0] <= "\u9fff":
            out.update(word)
            out.update(gram for gram in (word[i:i + 2] for i in range(len(word) - 1)) if gram not in STOP_BIGRAMS)
        else:
            out[word] += 1
    return out


def _clean(query: str) -> str:
    return normalize_colloquial_erhua(unicodedata.normalize("NFKC", str(query or ""))).strip()


@lru_cache(maxsize=1)
def _documents():
    descriptions = tuple(spec.schema["description"] for spec in ALL_TOOL_SPECS)
    texts = tuple(
        f"{description} {spec.name} {spec.domain} "
        + " ".join(prop.get("description", "") for prop in spec.schema["input_schema"]["properties"].values())
        for spec, description in zip(ALL_TOOL_SPECS, descriptions)
    )
    docs = tuple(_terms(text) for text in texts)
    lengths = tuple(sum(doc.values()) for doc in docs)
    document_frequency = Counter(token for doc in docs for token in doc)
    idf = {token: log(1 + (len(docs) - df + 0.5) / (df + 0.5)) for token, df in document_frequency.items()}
    return descriptions, texts, docs, lengths, idf


@lru_cache(maxsize=2)
def _ensure_index(embedder) -> tuple[np.ndarray, np.ndarray] | None:
    descriptions, texts, *_ = _documents()
    matrices = []
    for documents in (descriptions, texts):
        vectors = [embedder(text) for text in documents]
        if any(vector is None for vector in vectors):
            return None
        matrices.append(np.stack(vectors))
    return matrices[0], matrices[1]


@lru_cache(maxsize=1)
def _conversation_index() -> np.ndarray:
    vectors = [embed_text_neural(text) for text in _CONVERSATION_CONTEXTS]
    selected = [vector for vector in vectors if vector is not None]
    return np.stack(selected) if selected else np.empty((0, NEURAL_VECTOR_DIM), dtype=np.float32)


def _bm25(clean: str) -> np.ndarray:
    _, _, docs, lengths, idf = _documents()
    avg_length = sum(lengths) / len(lengths)
    terms = {
        token: 0.25 if len(token) == 1 else 1.0
        for token in _terms(clean)
        if token not in _STOP_CHARACTERS and token not in STOP_ENTITIES and not token.isdecimal()
    }
    return np.asarray([
        sum(
            weight * idf[token] * frequency * 2.2 / (frequency + 1.2 * (0.25 + 0.75 * length / avg_length))
            for token, weight in terms.items() if (frequency := doc.get(token, 0))
        )
        for doc, length in zip(docs, lengths)
    ])


@lru_cache(maxsize=256)
def _rank(clean: str) -> _Ranking:
    query = embed_text_neural(clean)
    index = _ensure_index(embed_text_neural) if query is not None else None
    neural = index is not None
    if index is None:
        query = embed_text_local(clean)
        index = _ensure_index(embed_text_local)
    assert index is not None and query is not None
    summaries, full = index
    lexical = _bm25(clean)
    if neural:
        scaled_lexical = lexical / (lexical + 5.5)
        semantic = 0.70 * (summaries @ query) + 0.30 * (full @ query)
        scores = semantic + 0.29 * scaled_lexical
        floor, disclosure = 0.50, 0.55
    else:
        scaled_lexical = lexical / (lexical + 3.0)
        # Restrict the influence of hash collisions unless lexical evidence agrees.
        semantic = 0.65 * (summaries @ query) + 0.35 * (full @ query)
        agreement = np.maximum(0.0, semantic) * lexical / (lexical + 1.0)
        scores = 0.30 * (semantic + agreement) + 0.65 * scaled_lexical
        floor, disclosure = 0.13, 0.27
    rows = tuple(sorted(
        ((float(score), idx) for idx, score in enumerate(scores) if score >= floor),
        key=lambda row: (-row[0], row[1]),
    ))
    best = next((idx for _, idx in rows if ALL_TOOL_SPECS[idx].name != "discover_tools"), None)
    should_disclose = best is not None and scores[best] >= (0.52 if neural else disclosure)
    if best is not None and not neural and not should_disclose and scores[best] >= 0.23:
        # The hash fallback benefits from agreement between related tool descriptions.
        domain = ALL_TOOL_SPECS[best].domain
        should_disclose = any(
            idx != best and score >= scores[best] * 0.75 and ALL_TOOL_SPECS[idx].domain == domain
            for score, idx in rows
        )
    if should_disclose and neural:
        # Reject conversational matches: moderate scores need a clear margin above banter.
        conversational = (_conversation_index() @ query).max(initial=0.0)
        margin = 0.0 if scores[best] >= disclosure else 0.04
        should_disclose = scores[best] >= conversational + margin
    return _Ranking(rows, bool(should_disclose))


def has_discovery_alias(text: str) -> bool:
    """Compatibility hint based on the best score from the registry index."""
    clean = _clean(text)
    if not clean:
        return False
    return _rank(clean).should_disclose


def search_tool_specs(
    query: str,
    *,
    is_host_owner: bool = True,
    ignore_memory: bool = False,
    allowed_tools: set[str] | frozenset[str] | None = None,
    exclude_names: set[str] | frozenset[str] = frozenset(),
    no_weather_lookup: bool = False,
    limit: int = 5,
    relative_score: float = 0.0,
) -> list[ToolSpec]:
    """Rank permitted ToolSpecs by normalized embedding similarity plus BM25."""
    clean = _clean(query)
    if not clean:
        return []
    excluded = set(exclude_names) | {"discover_tools"}
    if ignore_memory:
        # The briefing handler already projects a public diagnostics-only response.
        excluded.update(spec.name for spec in ALL_TOOL_SPECS if spec.domain in {"memory", "notes", "sag", "dream"})
    if no_weather_lookup:
        excluded.add("get_weather")
    if not is_host_owner:
        excluded.update(HOST_ONLY_TOOL_NAMES)
    permitted = [
        (score, spec) for score, idx in _rank(clean).rows
        if (spec := ALL_TOOL_SPECS[idx]).name not in excluded
        and (allowed_tools is None or spec.name in allowed_tools)
    ]
    if not permitted:
        return []
    minimum = permitted[0][0] * relative_score
    ranked = [spec for score, spec in permitted if score >= minimum]
    return ranked[:max(1, min(8, int(limit)))]
