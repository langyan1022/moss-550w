"""MOSS Lightweight SQLite SAG (Semantic-Aware Graph / SQL-Retrieval Augmented Generation).

Combines three complementary retrieval primitives inside MOSS's existing SQLite database
(zero external Docker/Milvus/Neo4j daemons, 0 MiB GPU VRAM, 100% covered by backup_profile.py):

  1. Dense Vector Recall (NumPy L2-normalized float32[256] semantic-hashed + concept-projected embeddings,
     with optional pluggable external embedding upgrade — <2ms over 10k events on CPU).
  2. Lexical + SQLite FTS5 Recall (exact Chinese/English phrase & bigram matching).
  3. Query-Time Dynamic Hyperedges (Event-Entity SQL JOIN):
     Instead of an expensive static offline GraphRAG build, every atomic event (note, RSI lesson,
     ingested document chunk, or saved fact) is linked to lightweight typed entities in SQLite.
     At query time, seed events expand 1-2 hops via shared entities to surface multi-hop evidence chains
     with full explainability (showing exactly which entity bridged the clues).
"""

from __future__ import annotations

from contextlib import nullcontext
from pathlib import Path
import re
import sqlite3
import threading

from doc_extract import chunk_document_text, extract_document_text
from cognitive_utils import (  # noqa: F401
    REDACT_PATTERNS as _REDACT_PATTERNS,
    SAG_PUBLIC_SOURCES,
    delete_sag_events,
    is_sensitive_fs_path,
    normalize_owner_code,
    redact_secrets as _redact_secrets,
)
from sag_embedding import (  # noqa: F401
    ASCII_TERM_RE,
    CONCEPT_CLUSTERS,
    NEURAL_MODEL,
    NEURAL_VECTOR_DIM,
    PERSON_RE,
    PROJECT_RE,
    QUOTED_RE,
    STOP_BIGRAMS,
    STOP_ENTITIES,
    VECTOR_DIM,
    _BGE_FAILED,
    _BGE_LOCK,
    _BGE_SESS,
    _BGE_TOK,
    _PROJECT_STOP_PREFIX,
    _char_ngrams,
    _fts_tokens,
    _get_bge_embedder,
    _norm,
    _norm_iso_ts,
    _now_iso,
    _recency_boost,
    _resolve_bge_dir,
    build_search_scope_clauses,
    embed_text_local,
    embed_text_neural,
    extract_entities,
    filter_auto_recall_hits,
    format_auto_recall_evidence,
    format_search_evidence,
    rank_hyperedge_candidates,
    score_sag_candidates,
)
from sag_sources import _replace_document_chunks, ensure_sag_source_tables
from sag_reranker import RERANK_TOP_K, build_citation_anchor, rerank_sag_hits


class SAGKnowledgeBase:
    """SQLite Hybrid Neural(BGE+sqlite-vec) + 256d + FTS5 + Bi-Temporal Hyperedge Knowledge Engine."""

    def __init__(self, db: sqlite3.Connection, *, db_lock: threading.RLock | None = None, on_event=None):
        self.db = db
        self.on_event = on_event
        self._lock = db_lock or threading.RLock()
        self._folder_sync_lock = threading.Lock()
        self._fts_ready = False
        self._vec_ready = False
        self._init_schema()

    def _init_schema(self):
        try:
            import sqlite_vec

            self.db.enable_load_extension(True)
            sqlite_vec.load(self.db)
            self._vec_ready = True
        except Exception:
            self._vec_ready = False
        with self._lock, self.db:
            self.db.executescript("""
                CREATE TABLE IF NOT EXISTS sag_events (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    source TEXT NOT NULL DEFAULT 'doc',
                    source_ref TEXT NOT NULL DEFAULT '',
                    title TEXT NOT NULL DEFAULT '',
                    content TEXT NOT NULL,
                    fts_tokens TEXT NOT NULL DEFAULT '',
                    embedding BLOB NOT NULL,
                    embed_model TEXT NOT NULL DEFAULT 'local-sag-256d',
                    importance REAL NOT NULL DEFAULT 1.0,
                    access_count INTEGER NOT NULL DEFAULT 0,
                    last_accessed_at TEXT NOT NULL DEFAULT '',
                    pointer_ref TEXT NOT NULL DEFAULT '',
                    owner_code TEXT NOT NULL DEFAULT 'MOSS',
                    valid_from TEXT NOT NULL DEFAULT '',
                    valid_to TEXT NOT NULL DEFAULT '',
                    asserted_from TEXT NOT NULL DEFAULT '',
                    asserted_to TEXT NOT NULL DEFAULT '',
                    invalidated_by_id INTEGER,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS sag_event_revisions (
                    rev_id INTEGER PRIMARY KEY AUTOINCREMENT,
                    event_id INTEGER NOT NULL,
                    title TEXT NOT NULL,
                    content TEXT NOT NULL,
                    valid_from TEXT NOT NULL DEFAULT '',
                    valid_to TEXT NOT NULL DEFAULT '',
                    asserted_from TEXT NOT NULL DEFAULT '',
                    asserted_to TEXT NOT NULL DEFAULT ''
                );
                CREATE INDEX IF NOT EXISTS idx_sag_rev_eid ON sag_event_revisions(event_id, rev_id DESC);
                CREATE TABLE IF NOT EXISTS sag_entities (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    canonical TEXT NOT NULL UNIQUE,
                    display_name TEXT NOT NULL,
                    kind TEXT NOT NULL DEFAULT 'topic'
                );
                CREATE TABLE IF NOT EXISTS sag_event_entities (
                    event_id INTEGER NOT NULL REFERENCES sag_events(id) ON DELETE CASCADE,
                    entity_id INTEGER NOT NULL REFERENCES sag_entities(id) ON DELETE CASCADE,
                    weight REAL NOT NULL DEFAULT 1.0,
                    PRIMARY KEY (event_id, entity_id)
                );
                CREATE INDEX IF NOT EXISTS idx_sag_ee_entity ON sag_event_entities(entity_id);
            """)
            cols = {row[1] for row in self.db.execute("PRAGMA table_info(sag_events)")}
            for col_name, col_def in (
                ("importance", "REAL NOT NULL DEFAULT 1.0"),
                ("access_count", "INTEGER NOT NULL DEFAULT 0"),
                ("last_accessed_at", "TEXT NOT NULL DEFAULT ''"),
                ("pointer_ref", "TEXT NOT NULL DEFAULT ''"),
                ("owner_code", "TEXT NOT NULL DEFAULT 'MOSS'"),
                ("valid_from", "TEXT NOT NULL DEFAULT ''"),
                ("valid_to", "TEXT NOT NULL DEFAULT ''"),
                ("asserted_from", "TEXT NOT NULL DEFAULT ''"),
                ("asserted_to", "TEXT NOT NULL DEFAULT ''"),
                ("invalidated_by_id", "INTEGER"),
                ("chunk_idx", "INTEGER NOT NULL DEFAULT -1"),
            ):
                if col_name not in cols:
                    self.db.execute(f"ALTER TABLE sag_events ADD COLUMN {col_name} {col_def}")
            self.db.execute("CREATE INDEX IF NOT EXISTS idx_sag_owner ON sag_events(owner_code, source)")
            self.db.execute("CREATE INDEX IF NOT EXISTS idx_sag_valid ON sag_events(valid_to, valid_from)")
            self.db.execute("CREATE UNIQUE INDEX IF NOT EXISTS idx_sag_source_chunks "
                            "ON sag_events(owner_code, source_ref, source, chunk_idx) WHERE source_ref != ''")
            self.db.execute("DROP INDEX IF EXISTS idx_sag_source_ref")
            ensure_sag_source_tables(self.db)
            try:
                self.db.execute(
                    "CREATE VIRTUAL TABLE IF NOT EXISTS sag_events_fts USING fts5(event_id UNINDEXED, tokens)"
                )
                self._fts_ready = True
            except sqlite3.OperationalError:
                self._fts_ready = False
            if self._vec_ready:
                try:
                    self.db.execute(
                        f"CREATE VIRTUAL TABLE IF NOT EXISTS sag_vec_events USING vec0("
                        f"event_id integer primary key, owner_code text partition key, "
                        f"embedding float[{NEURAL_VECTOR_DIM}] distance_metric=cosine)"
                    )
                except sqlite3.OperationalError:
                    self._vec_ready = False

    def _log(self, text: str, level: str = "info"):
        if self.on_event is not None:
            try:
                self.on_event(text, source="SAG", level=level)
            except Exception:
                pass

    @staticmethod
    def _norm_owner(owner_code: str | None) -> str:
        return normalize_owner_code(owner_code)

    @classmethod
    def _scope_ref(cls, owner_code: str | None, source_ref: str) -> str:
        ref = str(source_ref or "").strip()
        if not ref:
            return ""
        owner = cls._norm_owner(owner_code)
        if owner == "MOSS":
            return ref
        prefix = f"op:{owner}:"
        return ref if ref.startswith(prefix) else f"{prefix}{ref}"

    def upsert_event(
        self,
        *,
        content: str,
        title: str = "",
        source: str = "doc",
        source_ref: str = "",
        importance: float = 1.0,
        pointer_ref: str = "",
        owner_code: str = "MOSS",
        valid_from: str = "",
        valid_to: str = "",
        chunk_idx: int = -1,
    ) -> dict:
        text = _redact_secrets(str(content or "").strip())
        if not text:
            raise ValueError("知识条目正文不能为空。")
        title_clean = _redact_secrets(str(title or text[:36]).strip())[:120]
        full_text = f"{title_clean}\n{text}" if title_clean and title_clean not in text else text
        vec = embed_text_local(full_text)
        nvec = embed_text_neural(full_text) if self._vec_ready else None
        tokens = _fts_tokens(full_text)
        entities = extract_entities(full_text)
        imp = max(0.4, min(1.8, float(importance or 1.0)))
        ptr = str(pointer_ref or "").strip()[:80]
        owner = self._norm_owner(owner_code)
        scoped_ref = self._scope_ref(owner, source_ref) if chunk_idx == -1 else str(source_ref or "").strip()
        now = _now_iso()
        vf = _norm_iso_ts(valid_from) if valid_from else now
        vt = _norm_iso_ts(valid_to) if valid_to else ""

        with self._lock, (nullcontext() if self.db.in_transaction else self.db):
            existing = None
            if scoped_ref:
                existing = self.db.execute(
                    "SELECT id FROM sag_events WHERE owner_code=? AND source_ref=? AND source=? AND chunk_idx=?",
                    (owner, scoped_ref, source, chunk_idx),
                ).fetchone()
                if existing is None and owner == "MOSS" and chunk_idx == -1:
                    existing = self.db.execute(
                        "SELECT id FROM sag_events WHERE source=? AND source_ref=? AND chunk_idx=-1",
                        (source, scoped_ref),
                    ).fetchone()
            if existing:
                event_id = existing[0]
                prev_row = self.db.execute(
                    "SELECT title, content, valid_from, valid_to, asserted_from FROM sag_events WHERE id=?",
                    (event_id,),
                ).fetchone()
                if prev_row and (prev_row[0] != title_clean or prev_row[1] != text[:4000]):
                    self.db.execute(
                        """INSERT INTO sag_event_revisions
                           (event_id, title, content, valid_from, valid_to, asserted_from, asserted_to)
                           VALUES (?, ?, ?, ?, ?, ?, ?)""",
                        (event_id, prev_row[0], prev_row[1], prev_row[2], prev_row[3], prev_row[4] or now, now),
                    )
                self.db.execute(
                    """UPDATE sag_events
                       SET title=?, content=?, fts_tokens=?, embedding=?, importance=?, pointer_ref=?, owner_code=?,
                           embed_model='local-sag-256d',
                           valid_from=CASE WHEN ?!='' THEN ? ELSE COALESCE(NULLIF(valid_from,''), ?) END,
                           valid_to=?, asserted_from=?, asserted_to='', updated_at=?
                       WHERE id=?""",
                    (title_clean, text[:4000], tokens, vec.tobytes(), imp, ptr, owner,
                     valid_from, vf, now, vt, now, now, event_id),
                )
                self.db.execute("DELETE FROM sag_event_entities WHERE event_id=?", (event_id,))
                if self._fts_ready:
                    self.db.execute("DELETE FROM sag_events_fts WHERE event_id=?", (event_id,))
            else:
                cur = self.db.execute(
                    """INSERT INTO sag_events
                       (source, source_ref, chunk_idx, title, content, fts_tokens, embedding, importance, pointer_ref, owner_code,
                        valid_from, valid_to, asserted_from, asserted_to, created_at, updated_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?)""",
                    (source, scoped_ref, chunk_idx, title_clean, text[:4000], tokens, vec.tobytes(), imp, ptr, owner,
                     vf, vt, now, now, now),
                )
                event_id = cur.lastrowid

            if self._fts_ready and tokens:
                self.db.execute("INSERT INTO sag_events_fts(event_id, tokens) VALUES (?, ?)", (event_id, tokens))
            if self._vec_ready and (existing or nvec is not None):
                self._write_neural_vector(event_id, owner, nvec.tobytes() if nvec is not None else None)

            entity_names = []
            for display, kind, weight in entities:
                canonical = display.casefold()
                self.db.execute(
                    "INSERT OR IGNORE INTO sag_entities(canonical, display_name, kind) VALUES (?, ?, ?)",
                    (canonical, display, kind),
                )
                ent_id = self.db.execute(
                    "SELECT id FROM sag_entities WHERE canonical=?", (canonical,)
                ).fetchone()[0]
                self.db.execute(
                    "INSERT OR REPLACE INTO sag_event_entities(event_id, entity_id, weight) VALUES (?, ?, ?)",
                    (event_id, ent_id, weight),
                )
                entity_names.append(display)

        self._log(f"Indexed E#{event_id} [{source}:{owner}] ({len(entity_names)} entities): {title_clean[:48]}", level="info")
        return {"id": event_id, "source": source, "title": title_clean, "entities": entity_names, "owner_code": owner}

    def delete_by_source_ref(self, source: str, source_ref: str, *, owner_code: str | None = None) -> int:
        """Delete SAG events (plus FTS and hyperedge links) matching (source, source_ref[, owner_code])."""
        src = str(source or "").strip()
        raw_ref = str(source_ref or "").strip()
        if not src or not raw_ref:
            return 0
        with self._lock, (nullcontext() if self.db.in_transaction else self.db):
            if owner_code is not None:
                owner = self._norm_owner(owner_code)
                scoped_ref = self._scope_ref(owner, raw_ref)
                rows = self.db.execute(
                    "SELECT id FROM sag_events WHERE source=? AND COALESCE(owner_code, 'MOSS')=? AND source_ref IN (?, ?)",
                    (src, owner, raw_ref, scoped_ref),
                ).fetchall()
            else:
                rows = self.db.execute(
                    "SELECT id FROM sag_events WHERE source=? AND source_ref=?",
                    (src, raw_ref),
                ).fetchall()
            if not rows:
                return 0
            return delete_sag_events(self.db, [r[0] for r in rows], fts_ready=self._fts_ready, prune_entities=True)

    def purge_by_source_ref(self, source_ref: str, *, owner_code: str = "MOSS") -> int:
        raw_ref = str(source_ref or "").strip()
        if not raw_ref:
            return 0
        owner = self._norm_owner(owner_code)
        with self._lock:
            ids = self.db.execute(
                "SELECT id FROM sag_events WHERE COALESCE(owner_code, 'MOSS')=? AND source_ref IN (?, ?)",
                (owner, raw_ref, self._scope_ref(owner, raw_ref)),
            ).fetchall()
            return delete_sag_events(self.db, [row[0] for row in ids], fts_ready=self._fts_ready)

    def _purge_legacy_file_chunks(self, filename: str, *, owner_code: str) -> int:
        # Early file ingestion used just the basename and numeric chunk suffix as its identity.
        prefix = f"{filename}#"
        with self._lock:
            ids = self.db.execute(
                "SELECT id FROM sag_events WHERE source='file' AND chunk_idx=-1 "
                "AND COALESCE(owner_code, 'MOSS')=? AND substr(source_ref, 1, ?)=? "
                "AND length(source_ref)>? AND substr(source_ref, ?) NOT GLOB '*[^0-9]*'",
                (self._norm_owner(owner_code), len(prefix), prefix, len(prefix), len(prefix) + 1),
            ).fetchall()
            return delete_sag_events(self.db, [row[0] for row in ids], fts_ready=self._fts_ready)

    def ingest_file(
        self, file_path: str | Path, *, max_chunks: int = 40, owner_code: str = "MOSS", title: str = "",
    ) -> list[dict]:
        """Replace the chunks of a local document with a structure-aware extraction."""
        path = Path(file_path).expanduser().resolve()
        if is_sensitive_fs_path(path, block_token_substr=True):
            raise ValueError("出于安全与隐私保护，拒绝导入敏感凭据或数据库文件。")
        if not path.is_file():
            raise ValueError(f"找不到文件：{path}")
        doc_title = title.strip() or path.name
        with self._folder_sync_lock:
            text = extract_document_text(path, max_chars=120000)
            chunks = chunk_document_text(text, title=doc_title, max_chunks=max_chunks)
            return _replace_document_chunks(
                self, chunks, title=doc_title, source="file", source_ref=str(path), owner_code=owner_code, legacy_filename=path.name,
            )

    def invalidate_event(
        self,
        event_id: int,
        *,
        invalidated_by_id: int | None = None,
        valid_to: str | None = None,
    ) -> bool:
        """Bi-temporal non-destructive invalidation: close fact interval & purge stale ANN vector entry."""
        if invalidated_by_id is not None and int(invalidated_by_id) == int(event_id):
            raise ValueError("invalidated_by_id 不能指向当前事件自身")
        ts = str(valid_to or _now_iso()).strip()
        now = _now_iso()
        with self._lock, (nullcontext() if self.db.in_transaction else self.db):
            cur = self.db.execute(
                """UPDATE sag_events
                   SET valid_to=?, asserted_to=?, invalidated_by_id=?, updated_at=?
                   WHERE id=? AND COALESCE(valid_to, '') = ''""",
                (ts, now, invalidated_by_id, now, int(event_id)),
            )
            if cur.rowcount > 0 and self._vec_ready:
                try:
                    self.db.execute("DELETE FROM sag_vec_events WHERE event_id=?", (int(event_id),))
                except sqlite3.Error:
                    pass
        if cur.rowcount > 0:
            self._log(f"Invalidated E#{event_id} (valid_to={ts}, by={invalidated_by_id})", level="info")
            return True
        return False

    async def backfill_neural_async(self, *, batch_size: int = 32, max_total: int = 512, initial_delay_sec: float = 12.0) -> int:
        """Chunked startup neural backfill yielding between batches so startup/event-loop stay responsive."""
        if not self._vec_ready or _resolve_bge_dir() is None:
            return 0
        import asyncio as _asyncio

        if initial_delay_sec > 0:
            await _asyncio.sleep(initial_delay_sec)
        total = 0
        while total < max_total:
            added = await _asyncio.to_thread(self.backfill_neural_vectors, limit=batch_size)
            total += added
            if added < batch_size:
                break
            await _asyncio.sleep(0.25)
        if total:
            self._log(f"Async startup BGE backfill indexed {total} event(s)", level="ok")
        return total

    def _write_neural_vector(self, event_id: int, owner: str, embedding: bytes | None) -> bool:
        try:
            self.db.execute("DELETE FROM sag_vec_events WHERE event_id=?", (event_id,))
            if embedding is not None:
                self.db.execute(
                    "INSERT INTO sag_vec_events(event_id, owner_code, embedding) VALUES (?, ?, ?)",
                    (event_id, owner, embedding),
                )
                self.db.execute("UPDATE sag_events SET embed_model=? WHERE id=?", (NEURAL_MODEL, event_id))
        except sqlite3.Error:
            return False
        return embedding is not None

    def backfill_neural_vectors(
        self, limit: int = 120, *, owner_code: str | None = None, include_inactive: bool = False,
    ) -> int:
        """Backfill 512-d BGE vectors for rows with missing or legacy embeddings."""
        if not self._vec_ready or _resolve_bge_dir() is None:
            return 0
        owner = self._norm_owner(owner_code) if owner_code is not None else None
        where = (
            "WHERE (se.embed_model='local-sag-256d' OR "
            "NOT EXISTS (SELECT 1 FROM sag_vec_events sv WHERE sv.event_id=se.id)) "
        )
        active_only = " AND COALESCE(valid_to, '')='' AND COALESCE(asserted_to, '')=''" if not include_inactive else ""
        where += active_only
        params: list = []
        if owner is not None:
            where += " AND COALESCE(se.owner_code, 'MOSS')=?"
            params.append(owner)
        with self._lock:
            rows = self.db.execute(
                f"SELECT se.id, se.title, se.content, COALESCE(se.owner_code, 'MOSS') FROM sag_events se {where} ORDER BY se.id DESC LIMIT ?",
                (*params, int(limit)),
            ).fetchall()
        prepared_vecs = []
        for eid, title, content, own in rows:
            txt = f"{title}\n{content}" if title and title not in content else content
            nvec = embed_text_neural(txt)
            if nvec is None:
                break
            prepared_vecs.append((eid, title, content, own, nvec.tobytes()))
        if not prepared_vecs:
            return 0
        inserted = 0
        with self._lock, (nullcontext() if self.db.in_transaction else self.db):
            for eid, title, content, own, emb_bytes in prepared_vecs:
                still_current = self.db.execute(
                    "SELECT 1 FROM sag_events WHERE id=? AND title=? AND content=? AND owner_code=?" + active_only,
                    (eid, title, content, own),
                ).fetchone()
                if still_current and self._write_neural_vector(eid, own, emb_bytes):
                    inserted += 1
        return inserted

    def _touch_events(self, hit_ids: list[int]) -> None:
        if not hit_ids:
            return
        stamp = _now_iso()
        try:
            with self._lock, self.db:
                for hid in hit_ids:
                    self.db.execute(
                        "UPDATE sag_events SET access_count=access_count+1, last_accessed_at=? WHERE id=?",
                        (stamp, hid),
                    )
        except sqlite3.Error:
            pass

    def search(
        self,
        query: str,
        *,
        limit: int = 6,
        hops: int = 1,
        touch: bool = True,
        owner_code: str = "MOSS",
        include_public: bool = True,
        as_of: str | None = None,
        as_of_asserted: str | None = None,
        include_invalidated: bool = False,
    ) -> dict:
        """Hybrid Neural(BGE+sqlite-vec) + 256d + FTS5 + RRF + Bi-Temporal Dynamic Hyperedge Retrieval."""
        q = str(query or "").strip()
        if not q:
            return {"query": q, "direct": [], "hyperedge": [], "evidence_text": ""}
        owner = self._norm_owner(owner_code)
        owner_clause, owner_clause_se, owner_params, temporal_clause, temporal_clause_se, temporal_params = build_search_scope_clauses(
            owner,
            include_public=include_public,
            as_of=as_of,
            as_of_asserted=as_of_asserted,
            include_invalidated=include_invalidated,
        )
        q_vec = embed_text_local(q)
        q_nvec = embed_text_neural(q) if self._vec_ready else None
        q_entities = {display.casefold() for display, _, _ in extract_entities(q)}

        with self._lock:
            rows = self.db.execute(
                f"""SELECT id, source, title, content, embedding, updated_at, importance, access_count, pointer_ref, source_ref
                    FROM sag_events WHERE {owner_clause} AND {temporal_clause} ORDER BY id DESC LIMIT 2000""",
                owner_params + temporal_params,
            ).fetchall()
            if not include_invalidated and as_of_asserted:
                assert_ts = _norm_iso_ts(as_of_asserted)
                check_ts = _norm_iso_ts(as_of) if as_of else _now_iso()
                seen_rev_eids = {int(r[0]) for r in rows}
                rev_rows = self.db.execute(
                    f"""SELECT rev.event_id, se.source, rev.title, rev.content,
                               se.updated_at, se.importance, se.access_count, se.pointer_ref, se.source_ref
                        FROM sag_event_revisions rev
                        JOIN sag_events se ON se.id = rev.event_id
                        WHERE {owner_clause_se}
                          AND COALESCE(NULLIF(rev.valid_from,''), '') <= ?
                          AND (COALESCE(rev.valid_to, '') = '' OR rev.valid_to > ?)
                          AND COALESCE(rev.asserted_from, '') <= ?
                          AND (COALESCE(rev.asserted_to, '') = '' OR rev.asserted_to > ?)
                        ORDER BY rev.rev_id DESC LIMIT 500""",
                    owner_params + (check_ts, check_ts, assert_ts, assert_ts),
                ).fetchall()
                for rev_eid, rsrc, rtitle, rcont, rupd, rimp, racc, rptr, rref in rev_rows:
                    eid_i = int(rev_eid)
                    if eid_i in seen_rev_eids:
                        continue
                    seen_rev_eids.add(eid_i)
                    full_rev = f"{rtitle}\n{rcont}" if rtitle and rtitle not in rcont else rcont
                    rows.append((eid_i, rsrc, rtitle, rcont, embed_text_local(full_rev).tobytes(), rupd, rimp, racc, rptr, rref))
            if not rows:
                return {"query": q, "direct": [], "hyperedge": [], "evidence_text": ""}

            # 0. Neural Vector KNN via sqlite-vec (partitioned by owner_code)
            neural_scores: dict[int, float] = {}
            if self._vec_ready and q_nvec is not None and not as_of_asserted:
                q_blob = q_nvec.tobytes()
                part_owners = [owner] if (owner == "MOSS" or not include_public) else [owner, "MOSS"]
                for po in part_owners:
                    try:
                        knn_rows = self.db.execute(
                            f"SELECT event_id, distance FROM sag_vec_events WHERE embedding MATCH ? AND owner_code = ? "
                            f"AND event_id IN (SELECT id FROM sag_events WHERE {owner_clause} AND {temporal_clause}) AND k = 32",
                            (q_blob, po) + owner_params + temporal_params,
                        ).fetchall()
                        for eid_raw, dist in knn_rows:
                            sim = max(0.0, 1.0 - float(dist if dist is not None else 1.0))
                            eid_i = int(eid_raw)
                            if sim > neural_scores.get(eid_i, 0.0):
                                neural_scores[eid_i] = sim
                    except sqlite3.Error:
                        pass

            # 1. FTS5 lexical candidate scores scoped inside owner + temporal partition
            fts_scores: dict[int, float] = {}
            if self._fts_ready and not as_of_asserted:
                q_terms = [t for t in dict.fromkeys(_char_ngrams(q)) if t not in STOP_BIGRAMS][:20]
                if q_terms:
                    match_expr = " OR ".join(f'"{t.replace(chr(34), "")}"' for t in q_terms if t.strip())
                    try:
                        for eid, rank in self.db.execute(
                            f"""SELECT f.event_id, bm25(sag_events_fts)
                                FROM sag_events_fts f
                                JOIN sag_events se ON se.id = f.event_id
                                WHERE sag_events_fts MATCH ? AND {owner_clause_se} AND {temporal_clause_se}
                                ORDER BY bm25(sag_events_fts) LIMIT 40""",
                            (match_expr,) + owner_params + temporal_params,
                        ).fetchall():
                            pos = max(0.0, float(-rank))
                            fts_scores[int(eid)] = pos / (1.0 + pos)
                    except sqlite3.OperationalError as exc:
                        self._log(f"FTS5 query error: {exc}", level="warn")

            # 2. Direct entity match scores (scoped by owner + temporal partition)
            ent_scores: dict[int, list[str]] = {}
            if q_entities and not as_of_asserted:
                placeholders = ",".join("?" for _ in q_entities)
                for eid, disp in self.db.execute(
                    f"""SELECT ee.event_id, ent.display_name
                        FROM sag_event_entities ee
                        JOIN sag_entities ent ON ent.id = ee.entity_id
                        JOIN sag_events se ON se.id = ee.event_id
                        WHERE ent.canonical IN ({placeholders}) AND {owner_clause_se} AND {temporal_clause_se}""",
                    tuple(q_entities) + owner_params + temporal_params,
                ).fetchall():
                    ent_scores.setdefault(int(eid), []).append(disp)

            # Ensure high-signal candidates outside the latest 2000-row window are still loaded
            loaded_ids = {r[0] for r in rows}
            extra_ids = [cid for cid in (*neural_scores.keys(), *fts_scores.keys(), *ent_scores.keys()) if cid not in loaded_ids][:120]
            if extra_ids:
                ph_extra = ",".join("?" for _ in extra_ids)
                rows.extend(
                    self.db.execute(
                        f"""SELECT id, source, title, content, embedding, updated_at, importance, access_count, pointer_ref, source_ref
                            FROM sag_events WHERE id IN ({ph_extra}) AND {owner_clause} AND {temporal_clause}""",
                        tuple(extra_ids) + owner_params + temporal_params,
                    ).fetchall()
                )
            allowed_loaded = {int(r[0]) for r in rows}
            neural_scores = {k: v for k, v in neural_scores.items() if k in allowed_loaded}

        # 3. Vectorized 256d + Neural 512d + FTS5 + Entity + RRF Scoring
        by_id, candidates = score_sag_candidates(
            rows, q_vec, neural_scores, fts_scores, ent_scores, limit=max(limit, 2 * RERANK_TOP_K),
        )
        direct_limit = max(1, (limit + 1) // 2)
        direct_hits = rerank_sag_hits(q, candidates, query_vector=q_nvec)[:direct_limit]
        seed_ids = {r["id"] for r in direct_hits}

        # 4. Query-Time SQL Dynamic Hyperedge Expansion (degree-dampened 1-to-2 hop chaining)
        hyper_hits: list[dict] = []
        if hops >= 1 and seed_ids:
            max_hyper = max(1, limit - len(direct_hits))

            def _expand_hop(frontier_scores: dict[int, float], exclude_ids: set[int]) -> list[tuple[int, float, list[str]]]:
                if not frontier_scores:
                    return []
                seed_ph = ",".join("?" for _ in frontier_scores)
                if not include_invalidated and as_of_asserted:
                    assert_ts = _norm_iso_ts(as_of_asserted)
                    check_ts = _norm_iso_ts(as_of) if as_of else _now_iso()
                    linked = self.db.execute(
                        f"""SELECT ee2.event_id, ent.id, ent.display_name, ent.kind, ee2.weight, ee1.event_id,
                                   se.source, COALESCE(rev.title, se.title), COALESCE(rev.content, se.content),
                                   se.updated_at, se.importance, se.access_count, se.pointer_ref, se.source_ref
                            FROM sag_event_entities ee1
                            JOIN sag_event_entities ee2 ON ee1.entity_id = ee2.entity_id
                            JOIN sag_entities ent ON ent.id = ee1.entity_id
                            JOIN sag_events se ON se.id = ee2.event_id
                            LEFT JOIN sag_event_revisions rev ON rev.rev_id = (
                                SELECT MAX(r2.rev_id) FROM sag_event_revisions r2
                                WHERE r2.event_id = se.id
                                  AND COALESCE(NULLIF(r2.valid_from,''), '') <= ?
                                  AND (COALESCE(r2.valid_to, '') = '' OR r2.valid_to > ?)
                                  AND COALESCE(r2.asserted_from, '') <= ?
                                  AND (COALESCE(r2.asserted_to, '') = '' OR r2.asserted_to > ?)
                            )
                            WHERE ee1.event_id IN ({seed_ph}) AND ee2.event_id NOT IN ({seed_ph})
                              AND {owner_clause_se}
                              AND ({temporal_clause_se} OR rev.rev_id IS NOT NULL)""",
                        (check_ts, check_ts, assert_ts, assert_ts)
                        + tuple(frontier_scores.keys())
                        + tuple(frontier_scores.keys())
                        + owner_params
                        + temporal_params,
                    ).fetchall()
                else:
                    linked = self.db.execute(
                        f"""SELECT ee2.event_id, ent.id, ent.display_name, ent.kind, ee2.weight, ee1.event_id,
                                   se.source, se.title, se.content, se.updated_at, se.importance, se.access_count,
                                   se.pointer_ref, se.source_ref
                            FROM sag_event_entities ee1
                            JOIN sag_event_entities ee2 ON ee1.entity_id = ee2.entity_id
                            JOIN sag_entities ent ON ent.id = ee1.entity_id
                            JOIN sag_events se ON se.id = ee2.event_id
                            WHERE ee1.event_id IN ({seed_ph}) AND ee2.event_id NOT IN ({seed_ph}) AND {owner_clause_se} AND {temporal_clause_se}""",
                        tuple(frontier_scores.keys()) + tuple(frontier_scores.keys()) + owner_params + temporal_params,
                    ).fetchall()
                linked = [r for r in linked if r[0] not in exclude_ids]
                for target_id, _, _, _, _, _, ms, mtitle, mcont, mupd, mimp, macc, mptr, mref in linked:
                    tid = int(target_id)
                    if tid not in by_id:
                        by_id[tid] = {
                            "id": tid, "source": ms, "title": mtitle, "content": mcont,
                            "updated_at": mupd, "vec_sim": 0.0,
                            "score": round(0.15 * _recency_boost(mupd, mimp, macc), 3),
                            "matched_entities": [], "pointer_ref": mptr or "",
                            "source_ref": mref,
                            "importance": float(mimp or 1.0), "access_count": int(macc or 0),
                        }
                ent_ids = sorted({int(r[1]) for r in linked})
                deg_map: dict[int, int] = {}
                if ent_ids:
                    ph_e = ",".join("?" for _ in ent_ids)
                    for ent_i, deg in self.db.execute(
                        f"SELECT entity_id, COUNT(*) FROM sag_event_entities WHERE entity_id IN ({ph_e}) GROUP BY entity_id",
                        tuple(ent_ids),
                    ).fetchall():
                        deg_map[int(ent_i)] = int(deg or 1)
                return rank_hyperedge_candidates(linked, by_id, frontier_scores, deg_map)

            frontier1 = {item["id"]: float(item["score"] or 0.15) for item in direct_hits}
            seen_hyper = set(seed_ids)
            with self._lock:
                hop1_ranked = _expand_hop(frontier1, seen_hyper)
            hop1_budget = max(1, max_hyper - max(1, max_hyper // 3)) if (int(hops) >= 2 and max_hyper >= 2) else max_hyper
            hop1_overflow: list[tuple[int, float, list[str]]] = []
            frontier2: dict[int, float] = {}
            for tid, hscore, via in hop1_ranked:
                if len(hyper_hits) >= hop1_budget:
                    hop1_overflow.append((tid, hscore, via))
                    continue
                seen_hyper.add(tid)
                frontier2[tid] = hscore * 0.48
                hyper_hits.append({**by_id[tid], "hop": 1, "via_entities": via[:4], "hop_score": round(hscore, 3)})
            if int(hops) >= 2 and len(hyper_hits) < max_hyper and frontier2:
                with self._lock:
                    hop2_ranked = _expand_hop(dict(list(frontier2.items())[:6]), seen_hyper)
                for tid, hscore, via in hop2_ranked:
                    if tid in seen_hyper:
                        continue
                    seen_hyper.add(tid)
                    hyper_hits.append({**by_id[tid], "hop": 2, "via_entities": via[:4], "hop_score": round(hscore, 3)})
            for tid, hscore, via in hop1_overflow:
                if tid in seen_hyper:
                    continue
                seen_hyper.add(tid)
                hyper_hits.append({**by_id[tid], "hop": 1, "via_entities": via[:4], "hop_score": round(hscore, 3)})
            if len(hyper_hits) > hop1_budget:
                head_hits = hyper_hits[:hop1_budget]
                tail_hits = sorted(hyper_hits[hop1_budget:], key=lambda x: (-x["hop_score"], x["hop"], -x["id"]))
                hyper_hits = head_hits + tail_hits[: max(0, max_hyper - len(head_hits))]

        if touch and (direct_hits or hyper_hits):
            self._touch_events([item["id"] for item in direct_hits] + [item["id"] for item in hyper_hits])

        for item in (*direct_hits, *hyper_hits):
            item["citation_anchor"] = build_citation_anchor(item)
            item.pop("source_ref", None)
        return {
            "query": q,
            "direct": direct_hits,
            "hyperedge": hyper_hits,
            "evidence_text": format_search_evidence(direct_hits, hyper_hits),
        }

    def auto_recall(
        self,
        query: str,
        *,
        allow_private: bool = True,
        exclude_sources: set[str] | tuple[str, ...] = (),
        limit: int = 3,
        min_score: float = 0.34,
        max_chars: int = 420,
        owner_code: str = "MOSS",
    ) -> dict:
        """Precision-gated automatic SAG recall with adaptive 2-hop expansion for relational queries."""
        q_str = str(query or "")
        q_ents = extract_entities(q_str)
        use_hops = 2 if (len(q_ents) >= 2 or re.search(r"关联|关系|影响|冲突|为什么|原因|谁负责|衔接", q_str)) else 1
        raw = self.search(query, limit=max(4, limit * 2), hops=use_hops, touch=False, owner_code=owner_code, include_public=True)
        direct, hyper = filter_auto_recall_hits(
            raw,
            allow_private=allow_private,
            exclude_sources=exclude_sources,
            limit=limit,
            min_score=min_score,
        )
        if not direct and not hyper:
            return {"items": [], "evidence_text": ""}

        # Touch only items that genuinely pass the precision gate
        self._touch_events([x["id"] for x in (*direct, *hyper)])
        chosen, evidence_text = format_auto_recall_evidence([*direct, *hyper], max_chars=max_chars)
        return {"items": chosen, "evidence_text": evidence_text}

    def prune_cold_events(self, max_events: int = 2500, *, owner_code: str | None = None) -> int:
        """Retire lowest-salience stale episode/doc entries strictly within the target owner partition over budget."""
        outside_mounts = """NOT EXISTS (
            SELECT 1 FROM sag_folder_files f JOIN sag_knowledge_folders d ON d.id=f.folder_id
            WHERE f.abs_path=sag_events.source_ref AND d.owner_code=COALESCE(sag_events.owner_code, 'MOSS')
        )"""
        with self._lock:
            if owner_code is not None:
                owner = self._norm_owner(owner_code)
                owner_counts = self.db.execute(
                    f"SELECT COALESCE(owner_code, 'MOSS'), COUNT(*) FROM sag_events "
                    f"WHERE COALESCE(owner_code, 'MOSS')=? AND {outside_mounts} GROUP BY COALESCE(owner_code, 'MOSS')",
                    (owner,),
                ).fetchall()
            else:
                owner_counts = self.db.execute(
                    f"SELECT COALESCE(owner_code, 'MOSS'), COUNT(*) FROM sag_events "
                    f"WHERE {outside_mounts} GROUP BY COALESCE(owner_code, 'MOSS')"
                ).fetchall()
            victims: list[int] = []
            for own, total in owner_counts:
                if int(total or 0) <= max_events:
                    continue
                excess = int(total) - max_events
                rows = self.db.execute(
                    f"""SELECT id FROM sag_events
                       WHERE COALESCE(owner_code, 'MOSS')=? AND source IN ('episode', 'doc', 'file')
                       AND {outside_mounts}
                       ORDER BY importance ASC, access_count ASC, id ASC LIMIT ?""",
                    (own, excess),
                ).fetchall()
                victims.extend(int(r[0]) for r in rows)
            if not victims:
                return 0
            return delete_sag_events(self.db, victims, fts_ready=self._fts_ready, prune_entities=True)

    def purge_owner(self, owner_code: str) -> int:
        """Delete all SAG events, FTS rows, and orphan entities belonging to an operator."""
        owner = self._norm_owner(owner_code)
        with self._lock:
            rows = self.db.execute(
                "SELECT id FROM sag_events WHERE COALESCE(owner_code, 'MOSS')=?",
                (owner,),
            ).fetchall()
            if not rows:
                return 0
            eids = [int(r[0]) for r in rows]
            return delete_sag_events(self.db, eids, fts_ready=self._fts_ready, prune_entities=True)

    def status_snapshot(self, *, owner_code: str | None = None) -> dict:
        if owner_code is not None:
            owner = self._norm_owner(owner_code)
            params: tuple = (owner,)
            ev_where = " WHERE COALESCE(owner_code, 'MOSS')=?"
            ee_join = " JOIN sag_events ev ON ev.id = ee.event_id WHERE COALESCE(ev.owner_code, 'MOSS')=?"
            entity_count = self.db.execute(
                f"SELECT COUNT(DISTINCT ee.entity_id) FROM sag_event_entities ee{ee_join}", params
            ).fetchone()[0]
            edge_count = self.db.execute(
                f"SELECT COUNT(*) FROM sag_event_entities ee{ee_join}", params
            ).fetchone()[0]
        else:
            params = ()
            ev_where = ""
            ee_join = ""
            entity_count = self.db.execute("SELECT COUNT(*) FROM sag_entities").fetchone()[0]
            edge_count = self.db.execute("SELECT COUNT(*) FROM sag_event_entities").fetchone()[0]

        event_count = self.db.execute(f"SELECT COUNT(*) FROM sag_events{ev_where}", params).fetchone()[0]
        top_entities = [
            {"name": r[0], "kind": r[1], "degree": r[2]}
            for r in self.db.execute(
                f"""SELECT ent.display_name, ent.kind, COUNT(ee.event_id) AS deg
                    FROM sag_entities ent
                    JOIN sag_event_entities ee ON ee.entity_id = ent.id{ee_join}
                    GROUP BY ent.id ORDER BY deg DESC, ent.id DESC LIMIT 12""",
                params,
            ).fetchall()
        ]
        recent = [
            {"id": r[0], "source": r[1], "title": r[2], "updated_at": r[3], "owner_code": r[4]}
            for r in self.db.execute(
                f"SELECT id, source, title, updated_at, COALESCE(owner_code, 'MOSS') "
                f"FROM sag_events{ev_where} ORDER BY id DESC LIMIT 10",
                params,
            ).fetchall()
        ]
        invalidated_count = self.db.execute(
            "SELECT COUNT(*) FROM sag_events WHERE COALESCE(valid_to, '') != ''"
        ).fetchone()[0]
        return {
            "engine": "SQLite-SAG v7 (BGE-512d sqlite-vec + 256d + FTS5 + RRF + Bi-Temporal)",
            "vector_dim": VECTOR_DIM,
            "neural_vector_dim": NEURAL_VECTOR_DIM if (self._vec_ready and _resolve_bge_dir() is not None) else 0,
            "sqlite_vec_enabled": self._vec_ready,
            "neural_enabled": bool(self._vec_ready and _resolve_bge_dir() is not None),
            "fts5_enabled": self._fts_ready,
            "invalidated_count": int(invalidated_count or 0),
            "gpu_vram_mb": 0,
            "owner_code": self._norm_owner(owner_code) if owner_code is not None else "ALL",
            "event_count": event_count,
            "entity_count": entity_count,
            "edge_count": edge_count,
            "top_entities": top_entities,
            "recent_events": recent,
        }
