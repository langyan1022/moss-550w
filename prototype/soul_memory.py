"""MOSS Soul & Layered Memory Architecture (inspired by dsh-agent-soul / dsh-agentsoul).

Provides a single SQLite-backed source of truth bridging:
  1. Soul Constitution (immutable priority hierarchy: Truth & Tool Receipts > Safety > Efficiency > Persona)
  2. Evolved Beliefs (graduated from verified high-efficacy RSI lessons or user-confirmed rules)
  3. Structured User Persona Profile (durable attributes/preferences separated from the 12-slot exact memories list)
  4. Conversational Episodic & Persona Distillation (with strict credential/API-key redaction & turn back-pointers)
  5. Human-readable Markdown bundle export (SOUL.md / USER.md / BELIEFS.md / MEMORY.md)
"""

from __future__ import annotations

from contextlib import nullcontext
import hashlib
import json
import sqlite3

from cognitive_utils import (
    SAFETY_BYPASS_RE,
    delete_sag_events,
    normalize_owner_code,
    redact_secrets,
)
from memory_store import memories as read_active_memories, other_person_query
from sag_knowledge import CONCEPT_CLUSTERS, SAGKnowledgeBase
from soul_distiller import (
    CONSTITUTION_PRINCIPLES,
    MAX_ACTIVE_BELIEFS,
    MAX_PROFILE_TRAITS,
    MAX_PROMPT_CHARS,
    MULTI_VALUE_PROFILE_KEYS,
    PROFILE_CATEGORIES,
    SOUL_SCHEMA_SQL,
    _ATTACHMENT_TAIL_RE,
    _BELIEF_COLS,
    _DISTILL_RULES,
    _EPISODIC_CUE_RE,
    _INTERROGATIVES,
    _NEGATED_PREFIX_RE,
    _NEGATED_TURN_RE,
    _PROFILE_COLS,
    _QUESTION_RE,
    _QUOTED_SEG_RE,
    _SENSITIVE_PATTERNS,
    _SKIP_DISTILL_SOURCES,
    _norm_key,
    _now_iso,
    _parse_iso,
    extract_turn_distillation,
    format_audit_snapshot,
    format_soul_sections,
    match_episode_refs,
    merge_multi_value_trait,
    rank_profile_traits,
    redact_sensitive_text,
    render_markdown_bundle,
    select_stale_profile_keys,
)


class SoulEngine:
    """Unified Soul, User Profile, Graduated Beliefs & Privacy-Safe Distillation Engine."""

    def __init__(self, db: sqlite3.Connection, sag: SAGKnowledgeBase, on_log=None, db_lock=None):
        self.db = db
        self.sag = sag
        self.on_log = on_log
        self._lock = db_lock or getattr(sag, "_lock", None) or nullcontext()
        self._init_schema()

    def _init_schema(self):
        with self._lock, self.db:
            self.db.executescript(SOUL_SCHEMA_SQL)
            for table, col_def in (
                ("soul_profile", "TEXT NOT NULL DEFAULT 'MOSS'"),
                ("soul_beliefs", "TEXT NOT NULL DEFAULT 'MOSS'"),
                ("soul_distilled_turns", "TEXT NOT NULL DEFAULT 'MOSS'"),
            ):
                cols = {row[1] for row in self.db.execute(f"PRAGMA table_info({table})").fetchall()}
                if "owner_code" not in cols:
                    self.db.execute(f"ALTER TABLE {table} ADD COLUMN owner_code {col_def}")
            self.db.execute("CREATE INDEX IF NOT EXISTS idx_soul_profile_owner ON soul_profile(owner_code, updated_at DESC)")
            self.db.execute("CREATE INDEX IF NOT EXISTS idx_soul_beliefs_owner ON soul_beliefs(owner_code, status)")
            now = _now_iso()
            for key, scope, stmt in CONSTITUTION_PRINCIPLES:
                self.db.execute(
                    """INSERT OR IGNORE INTO soul_beliefs
                       (key, scope, statement, evidence_count, status, pinned, confidence, owner_code, created_at, updated_at)
                       VALUES (?, ?, ?, 99, 'active', 1, 1.0, 'MOSS', ?, ?)""",
                    (key, scope, stmt, now, now),
                )

    @staticmethod
    def _norm_owner(owner_code: str | None) -> str:
        return normalize_owner_code(owner_code)

    @classmethod
    def _storage_key(cls, owner_code: str | None, key: str) -> tuple[str, str, str]:
        owner = cls._norm_owner(owner_code)
        raw = str(key or "").strip()
        prefix = f"op:{owner}:"
        if owner != "MOSS" and raw.casefold().startswith(prefix.casefold()):
            raw = raw[len(prefix):]
        norm_k = _norm_key(raw)
        if not norm_k:
            return owner, "", ""
        skey = norm_k if owner == "MOSS" else f"{prefix}{norm_k}"
        return owner, norm_k, skey

    @classmethod
    def _public_key(cls, stored_key: str, owner_code: str | None) -> str:
        owner = cls._norm_owner(owner_code)
        if owner != "MOSS":
            prefix = f"op:{owner}:"
            if str(stored_key).startswith(prefix):
                return str(stored_key)[len(prefix):]
        return str(stored_key)

    def _log(self, text: str, level: str = "info"):
        if self.on_log is not None:
            try:
                self.on_log(text, source="SOUL", level=level)
            except Exception:
                pass

    def upsert_profile(
        self,
        *,
        key: str,
        value: str,
        category: str = "preference",
        confidence: float = 0.88,
        salience: float = 1.0,
        source: str = "user_edit",
        source_ref: str = "",
        sync_sag: bool = True,
        owner_code: str = "MOSS",
        source_updated_at: str = "",
    ) -> dict:
        clean_val = redact_sensitive_text(str(value or "").strip())[:240]
        if len(clean_val) < 1:
            raise ValueError("画像特征值不能为空。")
        if SAFETY_BYPASS_RE.search(clean_val):
            raise ValueError("拒绝写入试图绕过安全限制的内容。")
        owner, norm_k, skey = self._storage_key(owner_code, key)
        if not norm_k:
            raise ValueError("画像字段 key 不能为空。")
        cat = category if category in PROFILE_CATEGORIES else "preference"
        conf = max(0.3, min(1.0, float(confidence)))
        sal = max(0.2, min(2.0, float(salience)))
        now = _now_iso()

        with self._lock:
            existing = self.db.execute("SELECT source, updated_at FROM soul_profile WHERE key=?", (skey,)).fetchone()
            if existing and existing[0] == "user_edit" and source != "user_edit":
                # Protect explicit Soul tab user edits from heuristic distill guesses or older memory snapshots
                allow_mirror = source == "memory_mirror" and source_ref.startswith("memory:") and source_updated_at
                if not allow_mirror:
                    return self.get_profile_trait(norm_k, owner_code=owner)
                existing_dt = _parse_iso(existing[1] or "")
                mirror_dt = _parse_iso(source_updated_at)
                if not existing_dt or not mirror_dt or mirror_dt <= existing_dt:
                    return self.get_profile_trait(norm_k, owner_code=owner)

            with (nullcontext() if self.db.in_transaction else self.db):
                self.db.execute(
                    """INSERT INTO soul_profile
                       (key, value, category, confidence, salience, source, source_ref, owner_code, created_at, updated_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                       ON CONFLICT(key) DO UPDATE SET
                         value=excluded.value,
                         category=excluded.category,
                         confidence=MAX(soul_profile.confidence, excluded.confidence),
                         salience=excluded.salience,
                         source=excluded.source,
                         source_ref=CASE WHEN excluded.source_ref != '' THEN excluded.source_ref ELSE soul_profile.source_ref END,
                         owner_code=excluded.owner_code,
                         updated_at=excluded.updated_at""",
                    (skey, clean_val, cat, conf, sal, source[:24], source_ref[:80], owner, now, now),
                )
        if sync_sag:
            try:
                self.sag.upsert_event(
                    content=f"用户画像 [{cat}] {norm_k}：{clean_val}",
                    title=f"画像 · {norm_k}",
                    source="profile",
                    source_ref=f"profile:{norm_k}",
                    importance=min(1.5, sal + 0.1),
                    pointer_ref=source_ref,
                    owner_code=owner,
                )
            except Exception:
                pass
        return self.get_profile_trait(norm_k, owner_code=owner)

    def get_profile_trait(self, key: str, *, owner_code: str = "MOSS") -> dict | None:
        owner, norm_k, skey = self._storage_key(owner_code, key)
        if not skey:
            return None
        with self._lock:
            row = self.db.execute(
                """SELECT key, value, category, confidence, salience, source, source_ref, access_count, created_at, updated_at, last_used_at, COALESCE(owner_code, 'MOSS')
                   FROM soul_profile WHERE key=? AND COALESCE(owner_code, 'MOSS')=?""",
                (skey, owner),
            ).fetchone()
        if not row:
            return None
        item = dict(zip(_PROFILE_COLS, row))
        item["key"] = norm_k
        return item

    def list_profile(self, limit: int = MAX_PROFILE_TRAITS, *, owner_code: str = "MOSS") -> list[dict]:
        owner = self._norm_owner(owner_code)
        with self._lock:
            rows = self.db.execute(
                """SELECT key, value, category, confidence, salience, source, source_ref, access_count, created_at, updated_at, last_used_at, COALESCE(owner_code, 'MOSS')
                   FROM soul_profile WHERE COALESCE(owner_code, 'MOSS')=?
                   ORDER BY salience DESC, confidence DESC, access_count DESC, updated_at DESC LIMIT ?""",
                (owner, limit),
            ).fetchall()
        out = []
        for row in rows:
            item = dict(zip(_PROFILE_COLS, row))
            item["key"] = self._public_key(item["key"], owner)
            out.append(item)
        return out

    def delete_profile(self, key: str, *, owner_code: str = "MOSS") -> bool:
        owner, norm_k, skey = self._storage_key(owner_code, key)
        if not skey:
            return False
        with self._lock, self.db:
            cur = self.db.execute(
                "DELETE FROM soul_profile WHERE key=? AND COALESCE(owner_code, 'MOSS')=?",
                (skey, owner),
            )
        self.sag.delete_by_source_ref("profile", f"profile:{norm_k}", owner_code=owner)
        return cur.rowcount > 0

    def upsert_belief(
        self,
        *,
        key: str = "",
        scope: str = "habit",
        statement: str,
        evidence_count: int = 1,
        confidence: float = 0.85,
        source_lesson_id: int | None = None,
        status: str = "active",
        owner_code: str = "MOSS",
    ) -> dict:
        clean_stmt = redact_sensitive_text(str(statement or "").strip())[:220]
        if len(clean_stmt) < 4:
            raise ValueError("信念/原则内容至少 4 个字符。")
        if SAFETY_BYPASS_RE.search(clean_stmt):
            raise ValueError("安全护栏拒绝写入绕过确认或越权的信念规则。")
        owner = self._norm_owner(owner_code)
        raw_key = str(key or "").strip() or f"belief_{hashlib.sha256(clean_stmt.encode('utf-8')).hexdigest()[:10]}"
        _, norm_k, skey = self._storage_key(owner, raw_key)
        if any(ck == norm_k for ck, _, _ in CONSTITUTION_PRINCIPLES):
            raise ValueError("内置底层宪法原则（Constitution）受保护，不能覆写或移除。")
        now = _now_iso()
        st = status if status in {"active", "retired"} else "active"
        conf = max(0.3, min(1.0, float(confidence)))

        with self._lock:
            row = self.db.execute("SELECT id, pinned FROM soul_beliefs WHERE key=?", (skey,)).fetchone()
            if row and row[1] == 1:
                raise ValueError("内置底层宪法原则（Constitution）受保护，不能覆写或移除。")

            with (nullcontext() if self.db.in_transaction else self.db):
                if row:
                    self.db.execute(
                        """UPDATE soul_beliefs
                           SET scope=?, statement=?, evidence_count=MAX(evidence_count, ?), status=?, confidence=?, owner_code=?, updated_at=?
                           WHERE id=?""",
                        (scope[:24], clean_stmt, int(evidence_count), st, conf, owner, now, row[0]),
                    )
                    bid = row[0]
                else:
                    cur = self.db.execute(
                        """INSERT INTO soul_beliefs
                           (key, scope, statement, evidence_count, status, pinned, source_lesson_id, confidence, owner_code, created_at, updated_at)
                           VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)""",
                        (skey, scope[:24], clean_stmt, int(evidence_count), st, source_lesson_id, conf, owner, now, now),
                    )
                    bid = cur.lastrowid
        return self.get_belief(bid)

    def get_belief(self, belief_id: int, *, owner_code: str | None = None) -> dict | None:
        with self._lock:
            row = self.db.execute(
                """SELECT id, key, scope, statement, evidence_count, status, pinned, source_lesson_id, confidence, created_at, updated_at, COALESCE(owner_code, 'MOSS')
                   FROM soul_beliefs WHERE id=?""",
                (belief_id,),
            ).fetchone()
        if not row:
            return None
        item = dict(zip(_BELIEF_COLS, row))
        if owner_code is not None:
            owner = self._norm_owner(owner_code)
            if item["owner_code"] != owner and not (item["scope"] == "constitution" and item["pinned"]):
                return None
        item["key"] = self._public_key(item["key"], item["owner_code"])
        return item

    def list_beliefs(self, *, status: str | None = None, limit: int = 32, owner_code: str = "MOSS") -> list[dict]:
        owner = self._norm_owner(owner_code)
        owner_clause = (
            "COALESCE(owner_code, 'MOSS')='MOSS'"
            if owner == "MOSS"
            else "(COALESCE(owner_code, 'MOSS')=? OR (scope='constitution' AND pinned=1))"
        )
        args: tuple = () if owner == "MOSS" else (owner,)
        with self._lock:
            if status:
                rows = self.db.execute(
                    f"""SELECT id, key, scope, statement, evidence_count, status, pinned, source_lesson_id, confidence, created_at, updated_at, COALESCE(owner_code, 'MOSS')
                       FROM soul_beliefs WHERE {owner_clause} AND status=?
                       ORDER BY pinned DESC, evidence_count DESC, confidence DESC, id DESC LIMIT ?""",
                    (*args, status, limit),
                ).fetchall()
            else:
                rows = self.db.execute(
                    f"""SELECT id, key, scope, statement, evidence_count, status, pinned, source_lesson_id, confidence, created_at, updated_at, COALESCE(owner_code, 'MOSS')
                       FROM soul_beliefs WHERE {owner_clause}
                       ORDER BY pinned DESC, CASE status WHEN 'active' THEN 0 ELSE 1 END, evidence_count DESC, id DESC LIMIT ?""",
                    (*args, limit),
                ).fetchall()
        out = []
        for row in rows:
            item = dict(zip(_BELIEF_COLS, row))
            item["key"] = self._public_key(item["key"], item["owner_code"])
            out.append(item)
        return out

    def set_belief_status(self, belief_id: int, status: str, *, owner_code: str | None = None) -> dict | None:
        with self._lock:
            row = self.db.execute("SELECT pinned, COALESCE(owner_code, 'MOSS') FROM soul_beliefs WHERE id=?", (belief_id,)).fetchone()
            if not row or (owner_code is not None and row[1] != self._norm_owner(owner_code)):
                raise ValueError("找不到该条信念规则。")
            if row[0] == 1:
                raise ValueError("内置底层宪法原则不可停用。")
            clean_status = str(status or "").strip().lower()
            if clean_status not in {"active", "retired"}:
                raise ValueError("信念状态仅支持 active 或 retired。")
            with self.db:
                self.db.execute("UPDATE soul_beliefs SET status=?, updated_at=? WHERE id=?", (clean_status, _now_iso(), belief_id))
        return self.get_belief(belief_id)

    def delete_belief(self, belief_id: int, *, owner_code: str | None = None) -> bool:
        with self._lock:
            row = self.db.execute("SELECT pinned, COALESCE(owner_code, 'MOSS') FROM soul_beliefs WHERE id=?", (belief_id,)).fetchone()
            if not row or (owner_code is not None and row[1] != self._norm_owner(owner_code)):
                return False
            if row[0] == 1:
                raise ValueError("内置底层宪法原则不可删除。")
            with self.db:
                cur = self.db.execute("DELETE FROM soul_beliefs WHERE id=? AND pinned=0", (belief_id,))
        return cur.rowcount > 0

    def graduate_beliefs_from_rsi(self, *, owner_code: str = "MOSS") -> int:
        """Promote battle-tested RSI lessons (helped >= 2, zero failures) into permanent Soul Beliefs."""
        owner = self._norm_owner(owner_code)
        try:
            candidates = self.db.execute(
                """SELECT id, scope, rule, helped_count, confidence
                   FROM rsi_lessons
                   WHERE COALESCE(owner_code, 'MOSS')=? AND status='active' AND helped_count >= 2 AND failed_count = 0 AND confidence >= 0.80
                   ORDER BY helped_count DESC, confidence DESC LIMIT 12""",
                (owner,),
            ).fetchall()
        except sqlite3.OperationalError:
            try:
                candidates = self.db.execute(
                    """SELECT id, scope, rule, helped_count, confidence
                       FROM rsi_lessons
                       WHERE status='active' AND helped_count >= 2 AND failed_count = 0 AND confidence >= 0.80
                       ORDER BY helped_count DESC, confidence DESC LIMIT 12"""
                ).fetchall() if owner == "MOSS" else []
            except sqlite3.OperationalError:
                return 0
        graduated = 0
        for lid, scope, rule, helped, conf in candidates:
            existing = self.db.execute(
                "SELECT id FROM soul_beliefs WHERE source_lesson_id=? AND COALESCE(owner_code, 'MOSS')=?",
                (lid, owner),
            ).fetchone()
            self.upsert_belief(
                key=f"rsi_l{lid}",
                scope=f"belief.{scope}",
                statement=str(rule),
                evidence_count=int(helped),
                confidence=float(conf),
                source_lesson_id=int(lid),
                status="active",
                owner_code=owner,
            )
            if not existing:
                graduated += 1
        if graduated:
            self._log(f"Graduated {graduated} proven RSI lesson(s) [{owner}] into Soul Beliefs", level="ok")
        return graduated

    def sync_memories_to_sag_and_profile(self, *, owner_code: str = "MOSS") -> dict:
        """Single Source of Truth maintenance: clean duplicate mem:* refs, prune orphans, and sync live memories."""
        owner = self._norm_owner(owner_code)
        cleaned_duplicates = 0
        if owner == "MOSS":
            dup_ids = [
                int(r[0]) for r in self.db.execute(
                    "SELECT id FROM sag_events WHERE source='memory' AND source_ref LIKE 'mem:%' AND COALESCE(owner_code, 'MOSS')='MOSS'"
                ).fetchall()
            ]
            cleaned_duplicates = delete_sag_events(self.db, dup_ids, fts_ready=self.sag._fts_ready, prune_entities=True)

        active = read_active_memories(self.db, owner_code=owner)
        active_refs = {f"memory:{m['id']}" for m in active}
        scoped_active_refs = {self.sag._scope_ref(owner, ref) for ref in active_refs}

        # Prune orphaned memory / note / rsi events in SAG whose upstream row was deleted.
        pruned_orphans = 0
        sag_mem_refs = self.db.execute(
            "SELECT source_ref FROM sag_events WHERE source='memory' AND COALESCE(owner_code, 'MOSS')=?",
            (owner,),
        ).fetchall()
        for (ref,) in sag_mem_refs:
            if ref not in scoped_active_refs and ref not in active_refs:
                pruned_orphans += self.sag.delete_by_source_ref("memory", ref, owner_code=owner)

        if owner == "MOSS":
            try:
                active_note_refs = {f"note:{r[0]}" for r in self.db.execute("SELECT id FROM assistant_notes WHERE archived=0").fetchall()}
                for (ref,) in self.db.execute(
                    "SELECT source_ref FROM sag_events WHERE source='note' AND source_ref LIKE 'note:%' AND COALESCE(owner_code, 'MOSS')='MOSS'"
                ).fetchall():
                    if ref not in active_note_refs:
                        pruned_orphans += self.sag.delete_by_source_ref("note", ref, owner_code="MOSS")
            except sqlite3.OperationalError:
                pass

        try:
            active_rsi_refs = {
                f"rsi:{r[0]}"
                for r in self.db.execute(
                    "SELECT id FROM rsi_lessons WHERE status='active' AND COALESCE(owner_code, 'MOSS')=?",
                    (owner,),
                ).fetchall()
            }
            scoped_rsi_refs = {self.sag._scope_ref(owner, r) for r in active_rsi_refs}
            for (ref,) in self.db.execute(
                "SELECT source_ref FROM sag_events WHERE source='rsi' AND COALESCE(owner_code, 'MOSS')=?",
                (owner,),
            ).fetchall():
                if ref not in scoped_rsi_refs and ref not in active_rsi_refs:
                    pruned_orphans += self.sag.delete_by_source_ref("rsi", ref, owner_code=owner)
        except sqlite3.OperationalError:
            pass

        # Prune orphaned profile mirrors whose underlying memory was deleted (keep manual user_edit/distill traits).
        for row in self.db.execute(
            "SELECT key, source_ref FROM soul_profile WHERE source='memory_mirror' AND COALESCE(owner_code, 'MOSS')=?",
            (owner,),
        ).fetchall():
            if row[1] and row[1] not in active_refs:
                self.delete_profile(self._public_key(row[0], owner), owner_code=owner)

        synced_sag = 0
        for m in active:
            ref = f"memory:{m['id']}"
            scoped_ref = self.sag._scope_ref(owner, ref)
            text = redact_sensitive_text(m["text"])
            if not text:
                continue
            row = self.db.execute(
                "SELECT content FROM sag_events WHERE source='memory' AND COALESCE(owner_code, 'MOSS')=? AND source_ref IN (?, ?)",
                (owner, ref, scoped_ref),
            ).fetchone()
            if row is None or row[0] != text:
                self.sag.upsert_event(
                    content=text,
                    title=f"长期记忆 · {text[:32]}",
                    source="memory",
                    source_ref=ref,
                    importance=1.25,
                    pointer_ref=ref,
                    owner_code=owner,
                )
                synced_sag += 1
            topic = m.get("topic") or ""
            if topic == "name" or topic.startswith("preference."):
                trait_key = topic if topic != "name" else "preferred_name"
                self.upsert_profile(
                    key=trait_key,
                    value=text,
                    category="identity" if topic == "name" else "preference",
                    confidence=0.92,
                    salience=1.15,
                    source="memory_mirror",
                    source_ref=ref,
                    sync_sag=False,
                    owner_code=owner,
                    source_updated_at=str(m.get("updated_at") or ""),
                )

        return {"cleaned_duplicates": cleaned_duplicates, "pruned_orphans": pruned_orphans, "synced_sag": synced_sag}

    def distill_turns(self, turns: list[dict] | None = None, *, limit: int = 40, owner_code: str = "MOSS") -> dict:
        """Deterministically distill Persona traits and Episodic events from completed turns with redaction + turn pointers."""
        owner = self._norm_owner(owner_code)
        if turns is None:
            try:
                rows = self.db.execute(
                    "SELECT t.id, t.doc FROM turns t LEFT JOIN chats c ON c.id = t.chat_id "
                    "WHERE COALESCE(c.owner_code, 'MOSS')=? ORDER BY t.rowid DESC LIMIT ?",
                    (owner, limit),
                ).fetchall()
            except sqlite3.OperationalError:
                return {"scanned": 0, "traits_updated": 0, "episodes_indexed": 0}
            turns = []
            for tid, raw_doc in reversed(rows):
                try:
                    doc = json.loads(raw_doc)
                    doc.setdefault("id", tid)
                    turns.append(doc)
                except (TypeError, json.JSONDecodeError):
                    continue

        cand_ids = [str(t.get("id") or "") for t in turns if t.get("id")]
        done_ids: set[str] = set()
        if cand_ids:
            ph = ",".join("?" for _ in cand_ids)
            done_ids = {
                r[0]
                for r in self.db.execute(f"SELECT turn_id FROM soul_distilled_turns WHERE turn_id IN ({ph})", tuple(cand_ids)).fetchall()
            }
        scanned = traits_updated = episodes_indexed = 0
        skipped_quoted = skipped_negated = skipped_question = skipped_sensitive = 0
        now = _now_iso()

        for turn in turns:
            tid = str(turn.get("id") or "")
            if not tid or tid in done_ids:
                continue
            extracted = extract_turn_distillation(turn)
            if extracted is None:
                continue
            scanned += 1
            skipped_quoted += extracted["skipped_quoted"]
            skipped_negated += extracted["skipped_negated"]
            skipped_question += extracted["skipped_question"]
            skipped_sensitive += extracted["skipped_sensitive"]

            short_ptr = extracted["short_ptr"]
            turn_traits_before = traits_updated
            for trait_key, cat, val in extracted["traits"]:
                prev = self.get_profile_trait(trait_key, owner_code=owner)
                if prev and prev.get("source") == "user_edit":
                    continue
                merged_val = merge_multi_value_trait(trait_key, val, prev.get("value") if prev else None)
                self.upsert_profile(
                    key=trait_key,
                    value=merged_val,
                    category=cat,
                    confidence=0.84,
                    salience=1.08,
                    source="distill",
                    source_ref=short_ptr,
                    sync_sag=True,
                    owner_code=owner,
                )
                traits_updated += 1
            if traits_updated == turn_traits_before and not extracted["turn_negated"] and extracted["has_negated_turn_cue"]:
                skipped_negated += 1

            ep = extracted["episode"]
            if ep:
                self.sag.upsert_event(
                    content=ep["content"],
                    title=ep["title"],
                    source="episode",
                    source_ref=ep["source_ref"],
                    importance=0.95,
                    pointer_ref=ep["pointer_ref"],
                    owner_code=owner,
                )
                episodes_indexed += 1

            with self._lock, self.db:
                self.db.execute(
                    "INSERT OR IGNORE INTO soul_distilled_turns(turn_id, owner_code, distilled_at) VALUES (?, ?, ?)",
                    (tid, owner, now),
                )

        if scanned or skipped_quoted or skipped_negated or skipped_question or skipped_sensitive:
            with self._lock, self.db:
                self.db.execute(
                    """INSERT INTO soul_distill_audit
                       (owner_code, scanned_total, traits_updated_total, episodes_indexed_total,
                        skipped_quoted, skipped_negated, skipped_question, skipped_sensitive, last_distilled_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                       ON CONFLICT(owner_code) DO UPDATE SET
                         scanned_total = soul_distill_audit.scanned_total + excluded.scanned_total,
                         traits_updated_total = soul_distill_audit.traits_updated_total + excluded.traits_updated_total,
                         episodes_indexed_total = soul_distill_audit.episodes_indexed_total + excluded.episodes_indexed_total,
                         skipped_quoted = soul_distill_audit.skipped_quoted + excluded.skipped_quoted,
                         skipped_negated = soul_distill_audit.skipped_negated + excluded.skipped_negated,
                         skipped_question = soul_distill_audit.skipped_question + excluded.skipped_question,
                         skipped_sensitive = soul_distill_audit.skipped_sensitive + excluded.skipped_sensitive,
                         last_distilled_at = excluded.last_distilled_at""",
                    (
                        owner, scanned, traits_updated, episodes_indexed,
                        skipped_quoted, skipped_negated, skipped_question, skipped_sensitive, now,
                    ),
                )

        if traits_updated or episodes_indexed:
            self._log(f"Distilled {scanned} turn(s) [{owner}]: +{traits_updated} profile, +{episodes_indexed} episode(s)", level="info")
        return {
            "scanned": scanned,
            "traits_updated": traits_updated,
            "episodes_indexed": episodes_indexed,
            "skipped_quoted": skipped_quoted,
            "skipped_negated": skipped_negated,
            "skipped_question": skipped_question,
            "skipped_sensitive": skipped_sensitive,
            "audit": self.audit_snapshot(owner_code=owner),
        }

    def audit_snapshot(self, *, owner_code: str = "MOSS") -> dict:
        """Return cumulative anti-miswrite distillation audit summary strictly scoped to owner_code."""
        owner = self._norm_owner(owner_code)
        try:
            row = self.db.execute(
                """SELECT scanned_total, traits_updated_total, episodes_indexed_total,
                          skipped_quoted, skipped_negated, skipped_question, skipped_sensitive, last_distilled_at
                   FROM soul_distill_audit WHERE owner_code=?""",
                (owner,),
            ).fetchone()
        except sqlite3.OperationalError:
            row = None
        return format_audit_snapshot(owner, row)

    def invalidate_episodes_matching(self, keyword_or_text: str, *, owner_code: str = "MOSS") -> int:
        """Delete outdated SAG episode summaries that mention a forgotten or superseded fact."""
        owner = self._norm_owner(owner_code)
        rows = self.db.execute(
            "SELECT source_ref, title, content FROM sag_events WHERE source='episode' AND COALESCE(owner_code, 'MOSS')=?",
            (owner,),
        ).fetchall()
        removed = 0
        for sref in match_episode_refs(keyword_or_text, rows):
            removed += self.sag.delete_by_source_ref("episode", sref, owner_code=owner)
        return removed

    def prune_stale_profile_traits(self, *, max_traits: int = MAX_PROFILE_TRAITS, owner_code: str = "MOSS") -> int:
        """Retire lowest-salience auto-distilled traits when exceeding max_traits."""
        owner = self._norm_owner(owner_code)
        rows = self.db.execute(
            """SELECT key, salience, access_count, source, updated_at
               FROM soul_profile WHERE COALESCE(owner_code, 'MOSS')=?""",
            (owner,),
        ).fetchall()
        victims = select_stale_profile_keys(rows, max_traits)
        if not victims:
            return 0
        ph = ",".join("?" for _ in victims)
        with self._lock, self.db:
            self.db.execute(
                f"DELETE FROM soul_profile WHERE COALESCE(owner_code, 'MOSS')=? AND key IN ({ph})",
                (owner, *victims),
            )
        prof_refs = [f"profile:{k}" for k in victims]
        ref_ph = ",".join("?" for _ in prof_refs)
        with self._lock:
            stale_sids = [
                int(r[0]) for r in self.db.execute(
                    f"SELECT id FROM sag_events WHERE source='profile' AND COALESCE(owner_code, 'MOSS')=? AND source_ref IN ({ref_ph})",
                    (owner, *prof_refs),
                ).fetchall()
            ]
            if stale_sids:
                delete_sag_events(self.db, stale_sids, fts_ready=self.sag._fts_ready, prune_entities=True)
        return len(victims)

    def run_maintenance(self, recent_turns: list[dict] | None = None, *, owner_code: str = "MOSS") -> dict:
        """Run full Soul SSoT sync, RSI belief graduation, and privacy-safe turn distillation."""
        owner = self._norm_owner(owner_code)
        sync_stats = self.sync_memories_to_sag_and_profile(owner_code=owner)
        graduated = self.graduate_beliefs_from_rsi(owner_code=owner)
        distilled = self.distill_turns(recent_turns, owner_code=owner)
        pruned = self.prune_stale_profile_traits(owner_code=owner)
        return {**sync_stats, "beliefs_graduated": graduated, "traits_pruned": pruned, **distilled}

    def build_soul_sections(
        self,
        question: str,
        *,
        allow_personal: bool = True,
        already_injected_memory_ids: set[str] | None = None,
        owner_code: str = "MOSS",
        max_chars: int = MAX_PROMPT_CHARS,
    ) -> tuple[str, str]:
        """Split Soul output into (prefix-stable Constitution+Beliefs, query-ranked User Profile)."""
        owner = self._norm_owner(owner_code)
        beliefs = self.list_beliefs(status="active", limit=16, owner_code=owner)
        traits = self.list_profile(limit=18, owner_code=owner) if allow_personal else []
        static_out, profile_out, selected_keys = format_soul_sections(
            beliefs,
            traits,
            question,
            allow_personal=allow_personal,
            already_injected_memory_ids=already_injected_memory_ids,
            max_chars=max_chars,
        )
        if selected_keys:
            stamp = _now_iso()
            with self._lock, self.db:
                for sk in selected_keys:
                    _, _, skey = self._storage_key(owner, sk)
                    self.db.execute(
                        "UPDATE soul_profile SET access_count=access_count+1, last_used_at=? WHERE key=?",
                        (stamp, skey),
                    )
        return static_out, profile_out

    def build_soul_prompt(
        self,
        question: str,
        *,
        allow_personal: bool = True,
        already_injected_memory_ids: set[str] | None = None,
        owner_code: str = "MOSS",
        max_chars: int = MAX_PROMPT_CHARS,
    ) -> str:
        """Build a compact Constitution + Evolved Beliefs + Salience-Weighted User Profile prompt block."""
        static_out, profile_out = self.build_soul_sections(
            question,
            allow_personal=allow_personal,
            already_injected_memory_ids=already_injected_memory_ids,
            owner_code=owner_code,
            max_chars=max_chars,
        )
        out = "\n".join(filter(None, (static_out, profile_out)))
        budget_chars = max(80, min(MAX_PROMPT_CHARS, int(max_chars or MAX_PROMPT_CHARS)))
        return out[:budget_chars] if len(out) > budget_chars else out

    def export_markdown_bundle(self, *, owner_code: str = "MOSS") -> dict[str, str]:
        """Render clean, redacted SOUL.md / USER.md / BELIEFS.md / MEMORY.md snapshots."""
        owner = self._norm_owner(owner_code)
        beliefs = self.list_beliefs(status="active", limit=32, owner_code=owner)
        traits = self.list_profile(limit=48, owner_code=owner)
        mems = read_active_memories(self.db, owner_code=owner)
        return render_markdown_bundle(beliefs, traits, mems)

    def snapshot(self, *, owner_code: str = "MOSS") -> dict:
        owner = self._norm_owner(owner_code)
        profile = self.list_profile(limit=MAX_PROFILE_TRAITS, owner_code=owner)
        beliefs = self.list_beliefs(limit=32, owner_code=owner)
        mems = read_active_memories(self.db, owner_code=owner)
        return {
            "owner_code": owner,
            "profile": profile,
            "beliefs": beliefs,
            "memories": mems,
            "markdown": self.export_markdown_bundle(owner_code=owner),
            "audit": self.audit_snapshot(owner_code=owner),
            "stats": {
                "profile_count": len(profile),
                "active_beliefs": sum(1 for b in beliefs if b["status"] == "active"),
                "constitution_count": sum(1 for b in beliefs if b["scope"] == "constitution"),
                "memory_count": len(mems),
            },
        }
