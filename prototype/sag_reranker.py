"""Bounded CPU reranking and source citations for SAG search evidence."""

from __future__ import annotations

from functools import lru_cache
import os
from pathlib import Path, PureWindowsPath
import re
from urllib.parse import urlsplit

import numpy as np

from cognitive_utils import redact_secrets
from doc_extract import SUPPORTED_DOC_EXTS, _DOCUMENT_BOUNDARY_RE, _SENTENCE_END_RE

RERANK_TOP_K = 8
_CHUNK_SUFFIX = re.compile(r"\s*#\d+$")
_PAGE_POINTER = re.compile(r"page:(\d+)(?:#chunk:\d+)?$")
_HEADING_MARKUP = re.compile(r"^#{1,6}[ \t]+|[ \t]+#+$")
_PARAGRAPH_OR_SENTENCE = re.compile(rf"\n+|{_SENTENCE_END_RE.pattern}|[;；]")
_SOURCE_LABELS = {
    "note": "便签",
    "memory": "长期记忆",
    "sleep_llm": "长期记忆",
    "episode": "对话记录",
    "rsi": "复盘经验",
    "vision": "镜头识图",
    "research_job": "后台研究",
    "attach": "附件",
}


def _citation_text(text) -> str:
    return " ".join(redact_secrets(str(text or "")).split()).replace("[", "［").replace("]", "］")[:120]


def _source_ref(hit: dict, meta: dict) -> str:
    ref = str(hit.get("source_ref") or meta.get("source_ref") or "")
    parts = ref.split(":", 2)
    return parts[2] if len(parts) == 3 and parts[0] == "op" else ref


def _document_provenance(hit: dict, meta: dict, ref: str) -> tuple[str, str, str]:
    title = _CHUNK_SUFFIX.sub("", str(hit.get("title") or ""))
    explicit_name = hit.get("filename") or meta.get("filename") or meta.get("file_name")
    path = PureWindowsPath(_CHUNK_SUFFIX.sub("", str(explicit_name or ref or meta.get("path") or "")))
    if not explicit_name and path.suffix.casefold() not in SUPPORTED_DOC_EXTS:
        path = PureWindowsPath(title.rsplit(" · ", 1)[-1])
    filename = path.name if explicit_name or path.suffix.casefold() in SUPPORTED_DOC_EXTS else ""

    pointer = str(hit.get("pointer_ref") or meta.get("pointer_ref") or "")
    page_pointer = _PAGE_POINTER.fullmatch(pointer)
    page = str(hit.get("page") or meta.get("page") or (page_pointer[1] if page_pointer else ""))
    heading = str(hit.get("heading") or meta.get("heading") or "")
    if not page or not heading:
        for marker in _DOCUMENT_BOUNDARY_RE.finditer(str(hit.get("content") or "")):
            page = page or marker["page"] or ""
            heading = heading or marker["heading"] or ""
            if page and heading:
                break
    # Existing ingested chunks have their leading structural marker in the title/pointer.
    if not heading and pointer.startswith("chunk:") and " · " in title:
        heading = title.rsplit(" · ", 1)[0]
    heading = _HEADING_MARKUP.sub("", heading.strip()).strip()
    return filename, page if page.isdecimal() and len(page) <= 9 else "", heading


def build_citation_anchor(hit: dict) -> str:
    """Return a display-safe source label without local paths or URL credentials."""
    meta = hit.get("metadata") or {}
    if not isinstance(meta, dict):
        meta = {}
    source = str(hit.get("source") or meta.get("source") or "")
    ref = _source_ref(hit, meta)
    if source == "web":
        try:
            url = urlsplit(str(hit.get("url") or meta.get("url") or ref or hit.get("title") or ""))
            hostname = (url.hostname or "") if url.scheme in {"http", "https"} else ""
        except ValueError:
            hostname = ""
        return f"[出处: 网页剪藏 · {_citation_text(hostname)}]" if hostname else "[出处: 网页剪藏]"
    if source in _SOURCE_LABELS:
        return f"[出处: {_SOURCE_LABELS[source]}]"

    filename, page, heading = _document_provenance(hit, meta, ref)
    label = _citation_text(filename) or "本机知识库"
    if page:
        label += f" · 第 {int(page)} 页"
    elif heading:
        label += f" · # {_citation_text(heading)}"
    return f"[出处: {label}]"


@lru_cache(maxsize=4)
def _cross_encoder(configured: str):
    models = Path(__file__).resolve().parent / "data" / "models"
    directories = [Path(configured).expanduser()] if configured else []
    directories.extend(sorted(models.glob("bge-reranker-*")))
    for directory in directories:
        model, tokenizer = directory / "model_int8.onnx", directory / "tokenizer.json"
        if not model.is_file() or not tokenizer.is_file():
            continue
        try:
            import onnxruntime as ort
            from tokenizers import Tokenizer

            tok = Tokenizer.from_file(str(tokenizer))
            tok.enable_truncation(max_length=512)
            tok.enable_padding()
            opts = ort.SessionOptions()
            opts.intra_op_num_threads = 2
            opts.inter_op_num_threads = 1
            session = ort.InferenceSession(str(model), sess_options=opts, providers=["CPUExecutionProvider"])
            return session, tok
        except Exception:
            # The optional model may be incompatible or unavailable in a restricted runtime.
            continue
    return None


def _cross_encoder_scores(query: str, hits: list[dict]) -> np.ndarray | None:
    encoder = _cross_encoder(os.environ.get("MOSS_SAG_RERANKER_DIR", "").strip())
    if encoder is None:
        return None
    session, tok = encoder
    try:
        pairs = [(query[:512], f"{hit.get('title') or ''}\n{hit.get('content') or ''}"[:2200]) for hit in hits]
        encoded = tok.encode_batch(pairs)
        fields = {"input_ids": "ids", "attention_mask": "attention_mask", "token_type_ids": "type_ids"}
        tensors = {
            node.name: np.asarray([getattr(item, fields[node.name]) for item in encoded], dtype=np.int64)
            for node in session.get_inputs()
        }
        scores = np.asarray(session.run(None, tensors)[0], dtype=np.float32).reshape(-1)
        if scores.shape == (len(hits),) and np.isfinite(scores).all():
            return scores
    except Exception:
        pass
    return None


def _sentence_parts(text: str) -> list[str]:
    parts = []
    for sentence in _PARAGRAPH_OR_SENTENCE.split(text[:4000]):
        sentence = sentence.strip()
        # Overlapping windows retain evidence near the end of an unpunctuated paragraph.
        for start in range(0, len(sentence), 180):
            parts.append(sentence[start:start + 220])
            if start + 220 >= len(sentence):
                break
    return parts


@lru_cache(maxsize=2048)
def _cached_embedding(embed, text: str) -> np.ndarray:
    return embed(text)


@lru_cache(maxsize=512)
def _cached_neural_passages(embed, passages: tuple[str, ...]) -> np.ndarray | None:
    return embed(passages)


def rerank_sag_hits(
    query: str, hits: list[dict], *, top_k: int = RERANK_TOP_K, query_vector: np.ndarray | None = None,
) -> list[dict]:
    """Reorder the candidate prefix, preserving first-stage scores and the untouched tail."""
    size = max(0, int(top_k))
    candidates = hits[:size]
    if len(candidates) <= 1 or not query.strip():
        return list(hits)

    # sag_embedding also formats citations. Load the existing embedding primitives on demand.
    from sag_embedding import (
        STOP_BIGRAMS, _char_ngrams, _norm, _recency_boost, embed_text_local, embed_texts_neural, extract_entities,
    )

    def salience(hit: dict) -> float:
        return _recency_boost(hit.get("updated_at"), hit.get("importance", 1.0), hit.get("access_count", 0))

    cross_scores = _cross_encoder_scores(query, candidates)
    if cross_scores is not None:
        relevance = 1.0 / (1.0 + np.exp(-np.clip(cross_scores, -50.0, 50.0)))
        ranked = sorted(zip(relevance, candidates), key=lambda item: float(item[0]) * salience(item[1]), reverse=True)
        return [hit for _, hit in ranked] + hits[size:]

    parts = tuple(_sentence_parts(query)[:3])
    if not parts:
        return list(hits)
    terms = tuple(dict.fromkeys(term for term in _char_ngrams(query[:512]) if term not in STOP_BIGRAMS))[:80]
    entities = {_norm(name) for name, _, _ in extract_entities(query[:512])}

    def coverage(text: str) -> float:
        normalized = _norm(text)
        return sum(term in normalized for term in terms) / len(terms) if terms else 0.0

    def evidence(hit: dict) -> tuple[tuple[str, ...], float]:
        passages = _sentence_parts(str(hit.get("content") or "")) or [str(hit.get("title") or "")]
        term_scores = [coverage(part) for part in passages]
        best = max(range(len(passages)), key=term_scores.__getitem__)
        if len(passages) > 5:
            # Sample throughout long chunks so zero-overlap passages can still win on semantics.
            end = len(passages) - 1
            indices = sorted({0, end // 3, 2 * end // 3, end, best})
            passages = [passages[idx] for idx in indices]
        return tuple(dict.fromkeys(passages)), term_scores[best]

    def local_vectors(passages: tuple[str, ...]) -> np.ndarray:
        return np.stack([_cached_embedding(embed_text_local, part) for part in passages])

    selected = [evidence(hit) for hit in candidates]
    q_vectors = None
    doc_vectors = []
    if os.environ.get("MOSS_SAG_NEURAL_EMBED", "1") != "0":
        q_vectors = query_vector[None, :] if len(parts) == 1 and query_vector is not None else _cached_neural_passages(
            embed_texts_neural, parts,
        )
        if q_vectors is not None:
            doc_vectors = [_cached_neural_passages(embed_texts_neural, passages) for passages, _ in selected]
    if q_vectors is None or any(matrix is None for matrix in doc_vectors):
        q_vectors = local_vectors(parts)
        doc_vectors = [local_vectors(passages) for passages, _ in selected]

    prior_peak = max(float(hit.get("score") or 0.0) for hit in candidates) or 1.0

    def score(idx: int) -> float:
        hit = candidates[idx]
        similarities = q_vectors @ doc_vectors[idx].T
        maxsim = float(np.maximum(similarities.max(axis=1), 0).mean())
        overlap = len(entities & {_norm(name) for name in hit.get("matched_entities") or ()}) / max(1, len(entities))
        heading = str(hit.get("heading") or hit.get("title") or "")
        prior = float(hit.get("score") or 0.0) / prior_peak
        relevance = 0.66 * maxsim + 0.19 * selected[idx][1] + 0.08 * max(coverage(heading), overlap) + 0.07 * prior
        return relevance * salience(hit)

    ranked_ids = sorted(range(len(candidates)), key=score, reverse=True)
    return [candidates[idx] for idx in ranked_ids] + hits[size:]
