"""Pure leaf text normalization, entity extraction, local/neural embeddings & RRF scoring helpers for MOSS SAG.

Zero imports from brain.*, core, or serve — safe for independent testing and reuse across SAG, Soul, RSI, and Router.
"""

from __future__ import annotations

from datetime import datetime, timezone
import hashlib
import math
import os
from pathlib import Path
import re
import threading
import unicodedata

import numpy as np

from cognitive_utils import SAG_PUBLIC_SOURCES, redact_secrets as _redact_secrets
from sag_reranker import build_citation_anchor


VECTOR_DIM = 256
NEURAL_VECTOR_DIM = 512
NEURAL_MODEL = "bge-small-zh-v1.5"

_BGE_LOCK = threading.Lock()
_BGE_SESS = None
_BGE_TOK = None
_BGE_FAILED = False

# Semantic concept clusters bridge synonyms across Chinese/English without requiring a heavy GPU embedder.
CONCEPT_CLUSTERS: dict[str, tuple[str, ...]] = {
    "饮品与饮食偏好": ("美式", "咖啡", "拿铁", "黑咖", "不加糖", "无糖", "少冰", "去冰", "奶茶", "下午茶", "果茶", "点心", "早餐", "午饭", "晚饭", "甜品", "忌口", "不吃", "清淡", "点菜", "外卖", "香菜"),
    "过敏与健康禁忌": ("过敏", "青霉素", "花生", "坚果", "海鲜", "乳糖", "燕麦", "植物奶", "麸质", "忌口", "不能吃", "避开", "哮喘", "药物", "用药", "看病"),
    "音乐与曲库偏好": ("歌曲", "音乐", "歌单", "曲库", "歌手", "助眠", "纯音乐", "轻音乐", "班得瑞", "刘德华", "刀郎", "流行", "国风", "无损", "navidrome", "jamendo"),
    "硬件与算力环境": ("gpu", "cpu", "显卡", "内存", "显存", "vram", "cuda", "rtx", "3070", "温度", "风扇", "卡顿", "延迟", "语音合成", "omnivoice", "树莓派"),
    "项目与日程协作": ("项目", "评审", "会议", "日程", "排期", "截止", "ddl", "汇报", "方案", "预算", "需求", "上线", "发布", "周报", "分工", "红线", "星门", "星环"),
    "AI大脑与自我迭代": ("rsi", "sag", "rag", "向量", "知识库", "图谱", "记忆", "纠错", "自我迭代", "学习", "微调", "dpo", "lora", "提示词", "模型"),
    "出行与位置天气": ("北京", "上海", "深圳", "广州", "杭州", "成都", "郑州", "出差", "航班", "高铁", "火车", "靠窗", "过道", "天气", "下雨", "带伞"),
    "软件研发与工具": ("python", "rust", "golang", "docker", "sqlite", "网关", "后端", "前端", "部署", "代码", "端口", "固件", "雷达"),
    "家居与实体控制": ("home assistant", "客厅", "书房", "主灯", "台灯", "空调", "舵机", "云台", "红眼", "h50"),
}

STOP_BIGRAMS = {
    "什么", "怎么", "为什么", "这个", "那个", "一下", "一个", "我们", "你们", "他们", "可以", "需要",
    "已经", "目前", "现在", "今天", "明天", "昨天", "刚才", "以及", "因为", "所以", "如果", "但是",
    "就是", "还是", "或者", "然后", "时候", "地方", "东西", "事情", "问题", "办法", "结果", "内容",
    "请问", "帮我", "给我", "告诉", "知道", "没有", "不要", "可以吗", "怎么样", "多少", "关于", "一下吧",
}

STOP_ENTITIES = STOP_BIGRAMS | {
    "moss", "the", "and", "for", "with", "that", "this", "from", "have",
}

QUOTED_RE = re.compile(r"[《「『\"“]([^《》「」『』\"“”\n]{2,32})[》」』\"”]")
PERSON_RE = re.compile(
    r"(?:老[王李张刘陈杨黄赵周吴徐孙马朱胡林郭何高罗郑梁谢宋唐许邓冯韩曹曾彭萧蔡潘田董袁于余叶蒋杜苏魏程吕丁任沈姚卢姜崔钟谭陆汪范金石廖贾夏韦傅方白邹孟熊秦邱江尹薛闫段雷侯龙史陶黎贺顾毛郝龚邵万钱严覃武戴莫孔向汤]"
    r"|[\u4e00-\u9fff]{1,2}(?:总|工|经理|主任|博士|教授|老师|医生|姐|哥|叔|姨))"
)
PROJECT_RE = re.compile(
    r"([\u4e00-\u9fffA-Za-z0-9]{2,6}?)(项目|方案|系统|引擎|模型|计划|评审会?|会议|架构|平台|接口|协议|任务|歌单|合同|预算|报告)"
)
_PROJECT_STOP_PREFIX = re.compile(r"^(?:.*?(?:负责|推进|启动|开发|部署|参加|安排|提交|关于|针对|的|了|在|为|对|把|将|给|与|和|及|跟|由))")
ASCII_TERM_RE = re.compile(r"\b([A-Za-z][A-Za-z0-9_.\-]{1,24})\b")


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _norm_iso_ts(ts: str) -> str:
    """Normalize arbitrary ISO date/timestamp strings to comparable UTC +00:00 ISO format."""
    raw = str(ts or "").strip()
    if not raw:
        return ""
    try:
        dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        else:
            dt = dt.astimezone(timezone.utc)
        return dt.isoformat(timespec="seconds")
    except ValueError:
        return raw


def _recency_boost(updated_at: str, importance: float, access_count: int) -> float:
    """Smooth time-decay + access-frequency reinforcement multiplier (1.0 when brand new & standard importance)."""
    imp = max(0.4, min(1.8, float(importance or 1.0)))
    age_days = 0.0
    if updated_at:
        try:
            dt = datetime.fromisoformat(str(updated_at).replace("Z", "+00:00"))
            dt = dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
            age_days = max(0.0, (datetime.now(timezone.utc) - dt).total_seconds() / 86400.0)
        except ValueError:
            age_days = 0.0
    half_scale = 28.0 * imp
    decay = 0.70 + 0.30 * math.exp(-age_days / half_scale)
    rehearsal = 1.0 + min(0.28, 0.04 * math.log1p(max(0, int(access_count or 0))))
    return decay * rehearsal * (0.85 + 0.15 * imp)


def _norm(text: str) -> str:
    return unicodedata.normalize("NFKC", str(text or "")).strip().casefold()


def _char_ngrams(text: str) -> list[str]:
    clean = re.sub(r"[\s，。！？、；：,.!?;:()（）\[\]【】\"'“”‘’《》「」/\\|]+", "", _norm(text))
    grams = []
    if len(clean) == 1:
        grams.append(clean)
    for n in (2, 3):
        for i in range(max(0, len(clean) - n + 1)):
            grams.append(clean[i:i + n])
    for tok in re.findall(r"[a-z0-9]{2,}", _norm(text)):
        grams.append(tok)
    return grams


def _fts_tokens(text: str) -> str:
    """Space-separated bi/trigrams + ASCII words so SQLite FTS5 unicode61 indexes long Chinese documents."""
    grams = _char_ngrams(text)
    seen = []
    used = set()
    for g in grams:
        if g in STOP_BIGRAMS or g in used:
            continue
        used.add(g)
        seen.append(g)
        if len(seen) >= 2000:
            break
    return " ".join(seen)


def extract_entities(text: str) -> list[tuple[str, str, float]]:
    """Extract lightweight typed entities + semantic concept hubs for SQL dynamic hyperedges."""
    raw = str(text or "").strip()
    low = _norm(raw)
    found: dict[str, tuple[str, str, float]] = {}

    def add(name: str, kind: str, weight: float):
        clean = unicodedata.normalize("NFKC", name).strip()
        key = clean.casefold()
        if len(clean) < 2 or key in STOP_ENTITIES:
            return
        prev = found.get(key)
        if prev is None or weight > prev[2]:
            found[key] = (clean, kind, weight)

    for m in QUOTED_RE.finditer(raw):
        add(m.group(1), "topic", 1.25)
    for m in PERSON_RE.finditer(raw):
        add(m.group(0), "person", 1.35)
    for m in PROJECT_RE.finditer(raw):
        stem = _PROJECT_STOP_PREFIX.sub("", m.group(1)).strip()
        if len(stem) >= 2:
            add(stem + m.group(2), "project", 1.25)
    for m in ASCII_TERM_RE.finditer(raw):
        term = m.group(1)
        if len(term) >= 2 and term.casefold() not in STOP_ENTITIES:
            add(term.upper() if len(term) <= 5 else term, "topic", 1.05)

    for concept, triggers in CONCEPT_CLUSTERS.items():
        hits = sum(1 for kw in triggers if kw in low)
        if hits >= 1:
            add(concept, "concept", min(1.3, 0.85 + 0.15 * hits))
            for kw in triggers:
                if kw in low and len(kw) >= 2:
                    add(kw, "keyword", 0.95)

    return list(found.values())[:24]


def embed_text_local(text: str) -> np.ndarray:
    """Fast CPU 256-d L2-normalized semantic-hashed + concept-cluster dense vector."""
    vec = np.zeros(VECTOR_DIM, dtype=np.float32)
    low = _norm(text)

    def scatter(token: str, weight: float):
        digest = hashlib.blake2b(token.encode("utf-8"), digest_size=8).digest()
        idx1 = int.from_bytes(digest[:2], "little") % VECTOR_DIM
        idx2 = int.from_bytes(digest[2:4], "little") % VECTOR_DIM
        s1 = 1.0 if (digest[4] & 1) else -1.0
        s2 = 1.0 if (digest[5] & 1) else -1.0
        vec[idx1] += s1 * weight
        vec[idx2] += s2 * (weight * 0.6)

    for gram in _char_ngrams(text):
        if gram in STOP_BIGRAMS:
            continue
        scatter(f"g:{gram}", 1.0 if len(gram) == 2 else 1.25)

    for display, kind, weight in extract_entities(text):
        scatter(f"e:{kind}:{display.casefold()}", weight * 2.2)

    for concept, triggers in CONCEPT_CLUSTERS.items():
        if any(kw in low for kw in triggers):
            scatter(f"c:{concept}", 2.8)

    norm = float(np.linalg.norm(vec))
    if norm > 1e-8:
        vec /= norm
    return vec


def _resolve_bge_dir() -> Path | None:
    if os.environ.get("MOSS_SAG_NEURAL_EMBED", "1") == "0":
        return None
    env_dir = os.environ.get("MOSS_SAG_BGE_DIR", "").strip()
    cands = ([Path(env_dir)] if env_dir else []) + [
        Path(__file__).resolve().parent / "data/models/bge-small-zh-v1.5-onnx",
        Path(__file__).resolve().parent / "models/bge-small-zh-v1.5-onnx",
    ]
    for d in cands:
        if (d / "model_int8.onnx").is_file() and (d / "tokenizer.json").is_file():
            return d
    return None


def _get_bge_embedder():
    global _BGE_SESS, _BGE_TOK, _BGE_FAILED
    if _BGE_FAILED or os.environ.get("MOSS_SAG_NEURAL_EMBED", "1") == "0":
        return None, None
    with _BGE_LOCK:
        if _BGE_SESS is not None and _BGE_TOK is not None:
            return _BGE_SESS, _BGE_TOK
        if _BGE_FAILED:
            return None, None
        model_dir = _resolve_bge_dir()
        if model_dir is None:
            return None, None
        try:
            import onnxruntime as ort
            from tokenizers import Tokenizer

            tok = Tokenizer.from_file(str(model_dir / "tokenizer.json"))
            tok.enable_truncation(max_length=256)
            tok.enable_padding(length=None)
            opts = ort.SessionOptions()
            opts.intra_op_num_threads = 2
            opts.inter_op_num_threads = 1
            sess = ort.InferenceSession(
                str(model_dir / "model_int8.onnx"),
                sess_options=opts,
                providers=["CPUExecutionProvider"],
            )
            _BGE_SESS = sess
            _BGE_TOK = tok
            return _BGE_SESS, _BGE_TOK
        except Exception:
            _BGE_FAILED = True
            return None, None


def embed_text_neural(text: str) -> np.ndarray | None:
    """Fast CPU 512-d L2-normalized BGE-small-zh-v1.5 int8 ONNX embedding (~2-4ms, 0 VRAM)."""
    vectors = embed_texts_neural((text,))
    return vectors[0] if vectors is not None else None


def embed_texts_neural(texts: tuple[str, ...]) -> np.ndarray | None:
    """Encode a bounded batch of passages with the same CPU BGE model as single-text recall."""
    sess, tok = _get_bge_embedder()
    if sess is None or tok is None:
        return None
    clean = [_redact_secrets(str(text or "").strip())[:1000] for text in texts]
    if not clean or not all(clean):
        return None
    try:
        encoded = [tok.encode(clean[0])] if len(clean) == 1 else tok.encode_batch(clean)
        out = sess.run(None, {
            "input_ids": np.array([enc.ids for enc in encoded], dtype=np.int64),
            "attention_mask": np.array([enc.attention_mask for enc in encoded], dtype=np.int64),
            "token_type_ids": np.array([enc.type_ids for enc in encoded], dtype=np.int64),
        })[0]
        vectors = np.asarray(out[:, 0, :], dtype=np.float32)
        norms = np.linalg.norm(vectors, axis=1, keepdims=True)
        if vectors.shape != (len(clean), NEURAL_VECTOR_DIM) or not np.isfinite(norms).all() or np.any(norms <= 1e-8):
            return None
        return vectors / norms
    except Exception:
        return None


def build_search_scope_clauses(
    owner: str,
    *,
    include_public: bool,
    as_of: str | None,
    as_of_asserted: str | None,
    include_invalidated: bool,
) -> tuple[str, str, tuple, str, str, tuple]:
    """Build parameterized SQL owner and bi-temporal filter predicates for SAG queries."""
    if owner == "MOSS":
        owner_clause = "COALESCE(owner_code, 'MOSS')='MOSS'"
        owner_params: tuple = ()
    elif include_public:
        pub_ph = ",".join("?" for _ in SAG_PUBLIC_SOURCES)
        owner_clause = f"(COALESCE(owner_code, 'MOSS')=? OR (COALESCE(owner_code, 'MOSS')='MOSS' AND source IN ({pub_ph})))"
        owner_params = (owner, *sorted(SAG_PUBLIC_SOURCES))
    else:
        owner_clause = "COALESCE(owner_code, 'MOSS')=?"
        owner_params = (owner,)

    if include_invalidated:
        temporal_clause = "1=1"
        temporal_params: tuple = ()
        temporal_clause_se = "1=1"
    else:
        check_ts = _norm_iso_ts(as_of) if as_of else _now_iso()
        temporal_clause = "(COALESCE(NULLIF(valid_from,''), '') <= ? AND (COALESCE(valid_to, '') = '' OR valid_to > ?))"
        temporal_clause_se = "(COALESCE(NULLIF(se.valid_from,''), '') <= ? AND (COALESCE(se.valid_to, '') = '' OR se.valid_to > ?))"
        temporal_params = (check_ts, check_ts)
        if as_of_asserted:
            assert_ts = _norm_iso_ts(as_of_asserted)
            temporal_clause += " AND (COALESCE(NULLIF(asserted_from,''), created_at) <= ? AND (COALESCE(asserted_to, '') = '' OR asserted_to > ?))"
            temporal_clause_se += " AND (COALESCE(NULLIF(se.asserted_from,''), se.created_at) <= ? AND (COALESCE(se.asserted_to, '') = '' OR se.asserted_to > ?))"
            temporal_params = (*temporal_params, assert_ts, assert_ts)

    owner_clause_se = owner_clause.replace("COALESCE(owner_code", "COALESCE(se.owner_code").replace("source IN", "se.source IN")
    return owner_clause, owner_clause_se, owner_params, temporal_clause, temporal_clause_se, temporal_params


def score_sag_candidates(
    rows: list,
    q_vec: np.ndarray,
    neural_scores: dict[int, float],
    fts_scores: dict[int, float],
    ent_scores: dict[int, list[str]],
    *,
    limit: int,
) -> tuple[dict[int, dict], list[dict]]:
    """Vectorized 256d + Neural 512d + FTS5 + Entity + RRF candidate fusion and ranking."""
    exp_bytes = VECTOR_DIM * 4
    valid_indices = [idx for idx, row in enumerate(rows) if isinstance(row[4], (bytes, bytearray, memoryview)) and len(row[4]) == exp_bytes]
    vec_sims = [0.0] * len(rows)
    if valid_indices:
        mat = np.frombuffer(b"".join(bytes(rows[idx][4]) for idx in valid_indices), dtype=np.float32).reshape(len(valid_indices), VECTOR_DIM)
        sims = mat @ q_vec
        for pos, row_idx in enumerate(valid_indices):
            vec_sims[row_idx] = float(sims[pos])

    rrf_k = 45.0
    rrf_map: dict[int, float] = {}
    local_ranked = sorted(((int(rows[i][0]), vec_sims[i]) for i in range(len(rows)) if vec_sims[i] > 0.05), key=lambda x: -x[1])
    for rk, (eid_i, _) in enumerate(local_ranked[:40], 1):
        rrf_map[eid_i] = rrf_map.get(eid_i, 0.0) + 1.0 / (rrf_k + rk)
    for rk, (eid_i, sim_v) in enumerate(sorted(neural_scores.items(), key=lambda x: -x[1])[:40], 1):
        if sim_v >= 0.48:
            rrf_map[eid_i] = rrf_map.get(eid_i, 0.0) + 1.35 / (rrf_k + rk)
    for rk, (eid_i, _) in enumerate(sorted(fts_scores.items(), key=lambda x: -x[1])[:40], 1):
        rrf_map[eid_i] = rrf_map.get(eid_i, 0.0) + 1.0 / (rrf_k + rk)
    for rk, (eid_i, _) in enumerate(sorted(ent_scores.items(), key=lambda x: -len(x[1]))[:40], 1):
        rrf_map[eid_i] = rrf_map.get(eid_i, 0.0) + 1.1 / (rrf_k + rk)
    max_rrf = (1.0 + 1.35 + 1.0 + 1.1) / (rrf_k + 1.0)

    by_id: dict[int, dict] = {}
    scored: list[dict] = []
    for idx, row in enumerate(rows):
        eid, source, title, content, _emb_blob, updated_at, importance, access_count, pointer_ref = row[:9]
        vec_sim = vec_sims[idx]
        n_sim = neural_scores.get(eid, 0.0)
        fts_s = fts_scores.get(eid, 0.0)
        matched_ents = ent_scores.get(eid, [])
        ent_s = min(1.0, 0.38 * len(matched_ents))
        rrf_norm = min(1.0, rrf_map.get(eid, 0.0) / max_rrf) if max_rrf > 0 else 0.0
        legacy_base = 0.56 * max(0.0, vec_sim) + 0.24 * fts_s + 0.20 * ent_s
        n_cal = min(1.0, max(0.0, (n_sim - 0.44) / 0.24)) if n_sim >= 0.48 else 0.0
        neural_base = (0.65 * n_cal + 0.25 * rrf_norm + 0.10 * max(fts_s, ent_s)) if n_cal > 0 else 0.0
        base_score = max(legacy_base, neural_base)
        hybrid = base_score * _recency_boost(updated_at, importance, access_count)
        rec = {
            "id": eid, "source": source, "title": title, "content": content,
            "updated_at": updated_at, "vec_sim": round(vec_sim, 3),
            "neural_sim": round(n_sim, 3),
            "score": round(hybrid, 3), "matched_entities": matched_ents,
            "pointer_ref": pointer_ref or "", "importance": float(importance or 1.0),
            "access_count": int(access_count or 0),
        }
        if len(row) > 9:
            rec["source_ref"] = row[9]
        by_id[eid] = rec
        if source == "wireframe":
            if neural_scores:
                admitted = (n_sim >= 0.545 and base_score >= 0.36) or (
                    vec_sim >= 0.20 and fts_s >= 0.70 and base_score >= 0.28
                )
            else:
                admitted = base_score >= 0.22 and (fts_s >= 0.65 or vec_sim >= 0.18 or bool(matched_ents))
        else:
            admitted = base_score >= 0.14 or bool(matched_ents)
        if admitted:
            scored.append(rec)

    scored.sort(key=lambda r: (-r["score"], -r["id"]))
    direct_limit = max(1, (limit + 1) // 2)
    return by_id, scored[:direct_limit]


def rank_hyperedge_candidates(
    linked: list,
    by_id: dict[int, dict],
    frontier_scores: dict[int, float],
    deg_map: dict[int, int],
) -> list[tuple[int, float, list[str]]]:
    """Aggregate degree-dampened multi-hop hyperedge scores from joined event-entity rows."""
    agg: dict[int, dict] = {}
    for target_id, ent_id, disp, kind, weight, src_id, *_ in linked:
        tid = int(target_id)
        if tid not in by_id:
            continue
        seed_score = max(0.08, float(frontier_scores.get(int(src_id), 0.15)))
        kind_mul = 1.25 if kind in {"person", "project", "topic"} else 0.78
        deg_damp = 1.0 / max(1.0, math.log1p(deg_map.get(int(ent_id), 1)))
        delta = seed_score * float(weight) * kind_mul * deg_damp * 0.65
        entry = agg.setdefault(tid, {"score": 0.0, "via": []})
        entry["score"] += delta
        if disp not in entry["via"]:
            entry["via"].append(disp)
    return sorted(((tid, info["score"], info["via"]) for tid, info in agg.items()), key=lambda x: -x[1])


def format_search_evidence(direct_hits: list[dict], hyper_hits: list[dict]) -> str:
    lines = []
    if direct_hits:
        lines.append("【SAG 直接命中知识】")
        for item in direct_hits:
            ptr = f" ptr={item['pointer_ref']}" if item.get("pointer_ref") else ""
            citation = item.get("citation_anchor") or build_citation_anchor(item)
            lines.append(
                f"- [E#{item['id']}/{item['source']}{ptr} 相关度{item['score']:.2f}] "
                f"{citation} {item['title']}：{item['content'][:220]}"
            )
    if hyper_hits:
        lines.append("【SAG 动态超边多跳关联线索】")
        for item in hyper_hits:
            via = "、".join(item["via_entities"])
            ptr = f" ptr={item['pointer_ref']}" if item.get("pointer_ref") else ""
            citation = item.get("citation_anchor") or build_citation_anchor(item)
            lines.append(
                f"- [E#{item['id']}/{item['source']}{ptr} 经由实体「{via}」关联] "
                f"{citation} {item['title']}：{item['content'][:220]}"
            )
    return "\n".join(lines)


def filter_auto_recall_hits(
    raw: dict,
    *,
    allow_private: bool,
    exclude_sources: set[str] | tuple[str, ...],
    limit: int,
    min_score: float,
) -> tuple[list[dict], list[dict]]:
    excluded = set(exclude_sources or ())

    def _eligible(item: dict, is_hyper: bool = False) -> bool:
        src = item.get("source")
        if src in excluded:
            return False
        if not allow_private and src not in SAG_PUBLIC_SOURCES:
            return False
        sc = float(item.get("hop_score" if is_hyper else "score") or 0.0)
        has_entity = bool(item.get("matched_entities") or item.get("via_entities"))
        if is_hyper:
            return sc >= max(0.24, min_score * 0.72) or (bool(item.get("via_entities")) and sc >= 0.18)
        return sc >= min_score or (has_entity and sc >= max(0.24, min_score * 0.7))

    direct = [x for x in (raw.get("direct") or []) if _eligible(x, False)][:limit]
    seen_ids = {x["id"] for x in direct}
    has_seed = bool(direct) or any(
        (allow_private or x.get("source") in SAG_PUBLIC_SOURCES)
        and (
            float(x.get("score") or 0.0) >= min_score
            or (bool(x.get("matched_entities")) and float(x.get("score") or 0.0) >= max(0.24, min_score * 0.7))
        )
        for x in (raw.get("direct") or [])
    )
    hyper = (
        [x for x in (raw.get("hyperedge") or []) if x["id"] not in seen_ids and _eligible(x, True)][:max(1, limit - len(direct))]
        if has_seed else []
    )
    return direct, hyper


def format_auto_recall_evidence(items: list[dict], *, max_chars: int) -> tuple[list[dict], str]:
    lines = ["【本机 SAG 知识与关联线索参考（可结合 recall_turn_context 核查细节）】"]
    used = len(lines[0])
    chosen = []
    for item in items:
        via = f" · 经由「{'、'.join(item['via_entities'])}」" if item.get("via_entities") else ""
        ptr = f" ptr={item['pointer_ref']}" if item.get("pointer_ref") else ""
        snippet = str(item.get("content") or "").replace("\n", " ").strip()[:130]
        citation = item.get("citation_anchor") or build_citation_anchor(item)
        prefix = f"- [E#{item['id']}/{item['source']}{ptr}{via}] {citation} {item['title']}："
        available = max_chars - used - len(prefix) - 1
        if available <= 0:
            break
        line = prefix + snippet[:available]
        lines.append(line)
        used += len(line) + 1
        chosen.append(item)
    if not chosen:
        return [], ""
    return chosen, "\n".join(lines)
