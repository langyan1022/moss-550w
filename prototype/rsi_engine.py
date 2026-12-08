"""MOSS Recursive Self-Improvement (RSI) Engine.

Implements a verifiable, bounded, anti-collapse online + offline RSI loop:
  1. Signal Detection: detects explicit user corrections, repeat failures, and tool friction.
  2. Credit Assignment: tracks applied lessons per turn -> increments helped_count or failed_count,
     auto-retiring lessons that fail to prevent repeat corrections.
  3. Critic & Distillation: extracts structured (scope, trigger, mistake, rule) lessons via LLM
     (when available) with a deterministic rule extractor fallback when offline.
  4. Verifier / Anti-Collapse Gate: rejects vague platitudes, blocks safety-bypass attempts,
     deduplicates/merges overlapping rules, enforces a strict active playbook budget, and exports
     verified preference episodes to data/rsi-dpo-episodes.jsonl for optional local QLoRA/DPO.
  5. Online Playbook Retrieval: injects top relevant active lessons into MOSS Brain turns.
"""

from __future__ import annotations

from contextlib import nullcontext
import json
from pathlib import Path
import re
import sqlite3
import threading

from cognitive_utils import (
    SAFETY_BYPASS_RE,
    delete_sag_events,
    normalize_owner_code,
    redact_secrets as _redact_secrets,
)
from rsi_signals import (
    BRIEF_OVERRIDE_RE,
    CONCEPT_CLUSTERS,
    CORRECTION_SIGNAL,
    CRITIC_SYSTEM,
    DETAIL_OVERRIDE_RE,
    EXPLICIT_TEACH_SIGNAL,
    MAX_ACTIVE_LESSONS,
    MAX_PROMPT_CHARS,
    POSITIVE_FEEDBACK_SIGNAL,
    POSITIVE_SIGNAL,
    SCOPES,
    SELF_ITERATE_QUERY,
    VAGUE_PLATITUDE_RE,
    _DEFAULT_SAFETY_BYPASS_RE,
    _PERSONAL_FACT_GUARD,
    _grams,
    _infer_scope,
    _is_meta_ack,
    _jaccard,
    _norm,
    _now_iso,
    _parse_json_object,
    _rule_verbosity_polarity,
    build_dpo_record,
    count_jsonl_lines,
    detect_correction_signal,
    detect_positive_signal,
    detect_turn_signal,
    deterministic_extract_lesson,
    evaluate_episode_rows,
    find_mergeable_lesson,
    format_compiled_skill_name,
    lesson_match_text,
    merge_lesson_delta,
    normalize_tool_trace,
    rule_matches_turn,
    score_and_format_playbook,
    select_and_format_exemplars,
    verify_lesson_candidate,
)

_LESSON_SELECT_COLS = (
    "id, scope, trigger, mistake, rule, confidence, status, source, "
    "applied_count, helped_count, failed_count, source_turn_id, created_at, updated_at, retired_reason, "
    "COALESCE(exposure_count, 0), COALESCE(owner_code, 'MOSS'), "
    "COALESCE(utility_score, 0.60), COALESCE(delta_notes, '[]')"
)
_LESSON_KEYS = (
    "id", "scope", "trigger", "mistake", "rule", "confidence", "status", "source",
    "applied_count", "helped_count", "failed_count", "source_turn_id", "created_at", "updated_at", "retired_reason",
    "exposure_count", "owner_code", "utility_score", "delta_notes",
)


class RSIEngine:
    """SQLite-backed verifiable self-iteration & self-correction engine for MOSS."""

    def __init__(self, db: sqlite3.Connection, data_dir: Path, on_event=None, *, db_lock: threading.RLock | None = None):
        self.db = db
        self.data_dir = Path(data_dir)
        self.dpo_path = self.data_dir / "rsi-dpo-episodes.jsonl"
        self._db_lock = db_lock or threading.RLock()
        self.on_event = on_event
        self._init_schema()

    def _init_schema(self):
        with self._db_lock, self.db:
            self.db.executescript("""
                CREATE TABLE IF NOT EXISTS rsi_lessons (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    scope TEXT NOT NULL,
                    trigger TEXT NOT NULL,
                    mistake TEXT NOT NULL DEFAULT '',
                    rule TEXT NOT NULL,
                    confidence REAL NOT NULL DEFAULT 0.75,
                    status TEXT NOT NULL DEFAULT 'active',
                    source TEXT NOT NULL DEFAULT 'auto_correction',
                    applied_count INTEGER NOT NULL DEFAULT 0,
                    helped_count INTEGER NOT NULL DEFAULT 0,
                    failed_count INTEGER NOT NULL DEFAULT 0,
                    source_turn_id TEXT NOT NULL DEFAULT '',
                    owner_code TEXT NOT NULL DEFAULT 'MOSS',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    retired_reason TEXT NOT NULL DEFAULT ''
                );
                CREATE TABLE IF NOT EXISTS rsi_episodes (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    chat_id TEXT NOT NULL DEFAULT '',
                    failed_turn_id TEXT NOT NULL DEFAULT '',
                    correction_turn_id TEXT NOT NULL DEFAULT '',
                    user_prompt TEXT NOT NULL,
                    rejected_reply TEXT NOT NULL DEFAULT '',
                    user_correction TEXT NOT NULL DEFAULT '',
                    chosen_reply TEXT NOT NULL DEFAULT '',
                    signal_type TEXT NOT NULL,
                    lesson_id INTEGER,
                    verified INTEGER NOT NULL DEFAULT 0,
                    owner_code TEXT NOT NULL DEFAULT 'MOSS',
                    created_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS rsi_cycles (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    trigger TEXT NOT NULL,
                    episodes_scanned INTEGER NOT NULL DEFAULT 0,
                    lessons_added INTEGER NOT NULL DEFAULT 0,
                    lessons_merged INTEGER NOT NULL DEFAULT 0,
                    lessons_retired INTEGER NOT NULL DEFAULT 0,
                    eval_pass_rate REAL NOT NULL DEFAULT 1.0,
                    summary TEXT NOT NULL DEFAULT '',
                    owner_code TEXT NOT NULL DEFAULT 'MOSS',
                    created_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS rsi_tool_traces (
                    signature TEXT PRIMARY KEY,
                    prompt_sample TEXT NOT NULL,
                    tools_json TEXT NOT NULL,
                    hits INTEGER NOT NULL DEFAULT 1,
                    compiled_skill_id INTEGER,
                    owner_code TEXT NOT NULL DEFAULT 'MOSS',
                    updated_at TEXT NOT NULL
                );
            """)
            for table, col, col_def in (
                ("rsi_lessons", "exposure_count", "INTEGER NOT NULL DEFAULT 0"),
                ("rsi_lessons", "owner_code", "TEXT NOT NULL DEFAULT 'MOSS'"),
                ("rsi_lessons", "utility_score", "REAL NOT NULL DEFAULT 0.60"),
                ("rsi_lessons", "delta_notes", "TEXT NOT NULL DEFAULT '[]'"),
                ("rsi_episodes", "owner_code", "TEXT NOT NULL DEFAULT 'MOSS'"),
                ("rsi_cycles", "owner_code", "TEXT NOT NULL DEFAULT 'MOSS'"),
            ):
                cols = {row[1] for row in self.db.execute(f"PRAGMA table_info({table})").fetchall()}
                if col not in cols:
                    self.db.execute(f"ALTER TABLE {table} ADD COLUMN {col} {col_def}")
            self.db.execute("CREATE INDEX IF NOT EXISTS idx_rsi_lessons_owner ON rsi_lessons(owner_code, status)")
            self.db.execute("CREATE INDEX IF NOT EXISTS idx_rsi_episodes_owner ON rsi_episodes(owner_code, id DESC)")

    @staticmethod
    def _norm_owner(owner_code: str | None) -> str:
        return normalize_owner_code(owner_code)

    def _dpo_path_for(self, owner_code: str | None) -> Path:
        owner = self._norm_owner(owner_code)
        if owner == "MOSS":
            return self.dpo_path
        safe = re.sub(r"[^a-z0-9_-]+", "_", owner.lower()) or "op"
        return self.data_dir / f"rsi-dpo-episodes-{safe}.jsonl"

    def _log(self, text: str, level: str = "info"):
        if self.on_event is not None:
            try:
                self.on_event(text, source="RSI", level=level)
            except Exception:
                pass

    def verify_lesson_candidate(self, candidate: dict) -> tuple[bool, str]:
        """Anti-collapse & safety verifier gate before promoting any rule."""
        return verify_lesson_candidate(candidate)

    def stage_lesson_candidate(self, *, trigger: str, rule: str, confidence: float,
                               source: str, source_turn_id: str, owner_code: str = "MOSS") -> bool:
        """Record an evidence-backed candidate without modifying the active playbook."""
        owner = self._norm_owner(owner_code)
        trigger = _redact_secrets(trigger).strip()[:100]
        rule = _redact_secrets(rule).strip()[:180]
        ok, _ = self.verify_lesson_candidate({"scope": "fact", "trigger": trigger, "rule": rule})
        if not ok:
            return False
        stamp = _now_iso()
        with self._db_lock, (nullcontext() if self.db.in_transaction else self.db):
            cur = self.db.execute(
                """INSERT INTO rsi_lessons
                   (scope, trigger, rule, confidence, status, source, source_turn_id, owner_code, created_at, updated_at)
                   SELECT 'fact', ?, ?, ?, 'candidate', ?, ?, ?, ?, ?
                   WHERE NOT EXISTS (SELECT 1 FROM rsi_lessons WHERE owner_code=? AND trigger=? AND rule=?)""",
                (trigger, rule, confidence, source, source_turn_id, owner, stamp, stamp, owner, trigger, rule),
            )
        return bool(cur.rowcount)

    def promote_lesson(
        self,
        *,
        scope: str,
        trigger: str,
        rule: str,
        mistake: str = "",
        confidence: float = 0.78,
        source: str = "auto_correction",
        source_turn_id: str = "",
        owner_code: str = "MOSS",
    ) -> tuple[str, dict | None]:
        """Verify, deduplicate/merge, enforce active budget, and promote a lesson."""
        owner = self._norm_owner(owner_code)
        scope = scope if scope in SCOPES else "fact"
        candidate = {
            "scope": scope,
            "trigger": trigger.strip()[:100],
            "mistake": mistake.strip()[:160],
            "rule": rule.strip()[:180],
            "confidence": max(0.3, min(0.98, float(confidence))),
        }
        ok, reason = self.verify_lesson_candidate(candidate)
        if not ok:
            self._log(f"Verifier rejected candidate ({reason}): {candidate['rule'][:50]}", level="warn")
            return f"rejected:{reason}", None

        now = _now_iso()
        active_rows = self.list_lessons(status="active", limit=64, owner_code=owner)
        existing = find_mergeable_lesson(active_rows, candidate, scope)
        if existing is not None:
            merged_rule, merged_conf, new_util, notes = merge_lesson_delta(existing, candidate)
            with self._db_lock, self.db:
                self.db.execute(
                    "UPDATE rsi_lessons SET rule=?, confidence=?, utility_score=?, delta_notes=?, updated_at=?, source_turn_id=? WHERE id=?",
                    (merged_rule, merged_conf, new_util, json.dumps(notes, ensure_ascii=False), now, source_turn_id or existing["source_turn_id"], existing["id"]),
                )
            updated = self.get_lesson(existing["id"])
            self._log(f"ACE Delta Merged -> L#{existing['id']} [{scope}:{owner}] conf={merged_conf:.2f}: {merged_rule[:60]}", level="ok")
            return "merged", updated

        # Enforce hard active playbook budget & retire directly contradictory same-scope rules
        new_polarity = _rule_verbosity_polarity(candidate["rule"]) if scope == "tone" else ""
        retired_ids: set[int] = set()
        if new_polarity:
            for item in active_rows:
                if item["scope"] == "tone":
                    ex_pol = _rule_verbosity_polarity(item["rule"])
                    if ex_pol and ex_pol != new_polarity:
                        self.retire_lesson(item["id"], reason="superseded_conflicting_tone")
                        retired_ids.add(item["id"])
        if retired_ids:
            active_rows = [r for r in active_rows if r["id"] not in retired_ids]

        if len(active_rows) >= MAX_ACTIVE_LESSONS:
            victim = min(
                active_rows,
                key=lambda r: (float(r.get("utility_score") or 0.60), r["helped_count"] - 2 * r["failed_count"], r["confidence"], r["updated_at"]),
            )
            self.retire_lesson(victim["id"], reason="budget_eviction")

        with self._db_lock, self.db:
            cur = self.db.execute(
                """INSERT INTO rsi_lessons
                   (scope, trigger, mistake, rule, confidence, status, source, source_turn_id, owner_code, created_at, updated_at)
                   VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)""",
                (scope, candidate["trigger"], candidate["mistake"], candidate["rule"],
                 candidate["confidence"], source, source_turn_id, owner, now, now),
            )
            lesson_id = cur.lastrowid
        created = self.get_lesson(lesson_id)
        self._log(f"Promoted +L#{lesson_id} [{scope}:{owner}] conf={candidate['confidence']:.2f}: {candidate['rule'][:64]}", level="ok")
        return "added", created

    def get_lesson(self, lesson_id: int, *, owner_code: str | None = None) -> dict | None:
        if owner_code is not None:
            owner = self._norm_owner(owner_code)
            row = self.db.execute(
                f"SELECT {_LESSON_SELECT_COLS} FROM rsi_lessons WHERE id=? AND COALESCE(owner_code, 'MOSS')=?",
                (lesson_id, owner),
            ).fetchone()
        else:
            row = self.db.execute(
                f"SELECT {_LESSON_SELECT_COLS} FROM rsi_lessons WHERE id=?",
                (lesson_id,),
            ).fetchone()
        return dict(zip(_LESSON_KEYS, row)) if row else None

    def list_lessons(self, *, status: str | None = "active", limit: int = 32, owner_code: str = "MOSS") -> list[dict]:
        owner = self._norm_owner(owner_code)
        if status:
            rows = self.db.execute(
                f"SELECT {_LESSON_SELECT_COLS} FROM rsi_lessons WHERE COALESCE(owner_code, 'MOSS')=? AND status=? "
                "ORDER BY utility_score DESC, confidence DESC, helped_count DESC, id DESC LIMIT ?",
                (owner, status, limit),
            ).fetchall()
        else:
            rows = self.db.execute(
                f"SELECT {_LESSON_SELECT_COLS} FROM rsi_lessons WHERE COALESCE(owner_code, 'MOSS')=? "
                "ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, id DESC LIMIT ?",
                (owner, limit),
            ).fetchall()
        return [dict(zip(_LESSON_KEYS, row)) for row in rows]

    def retire_lesson(self, lesson_id: int, reason: str = "manual", *, owner_code: str | None = None) -> bool:
        stamp = _now_iso()
        owner_clause = " AND COALESCE(owner_code, 'MOSS')=?" if owner_code is not None else ""
        owner_args = (self._norm_owner(owner_code),) if owner_code is not None else ()
        with self._db_lock, self.db:
            cur = self.db.execute(
                f"UPDATE rsi_lessons SET status='retired', retired_reason=?, updated_at=? WHERE id=? AND status!='retired'{owner_clause}",
                (reason[:80], stamp, lesson_id, *owner_args),
            )
            if cur.rowcount > 0:
                try:
                    self.db.execute(
                        "UPDATE soul_beliefs SET status='retired', updated_at=? WHERE source_lesson_id=?",
                        (stamp, lesson_id),
                    )
                except sqlite3.OperationalError:
                    pass
                try:
                    sref = f"rsi:{lesson_id}"
                    row_owner = self.db.execute(
                        "SELECT COALESCE(owner_code, 'MOSS') FROM rsi_lessons WHERE id=?",
                        (lesson_id,),
                    ).fetchone()
                    own = row_owner[0] if row_owner else "MOSS"
                    scoped_sref = f"op:{own}:{sref}" if own != "MOSS" else sref
                    eids = [
                        int(r[0]) for r in self.db.execute(
                            "SELECT id FROM sag_events WHERE source='rsi' AND source_ref IN (?, ?) AND COALESCE(owner_code, 'MOSS')=?",
                            (sref, scoped_sref, own),
                        ).fetchall()
                    ]
                    if eids:
                        delete_sag_events(self.db, eids, fts_ready=True, prune_entities=True)
                except sqlite3.OperationalError:
                    pass
        if cur.rowcount > 0:
            self._log(f"Retired L#{lesson_id} ({reason})", level="warn")
            return True
        return False

    _lesson_match_text = staticmethod(lesson_match_text)

    @classmethod
    def _rule_matches_turn(cls, lesson: dict, turn_text: str) -> bool:
        """Return True when the lesson's trigger/rule/delta_notes substantively overlap the prior turn text."""
        return rule_matches_turn(lesson, turn_text)

    def record_credit(
        self,
        applied_ids: list[int],
        *,
        corrected: bool,
        feedback_scope: str | None = None,
        positive: bool = False,
        prev_user_text: str | None = None,
        owner_code: str | None = None,
    ):
        """Credit assignment: scoped demotion on mistakes, relevance-gated help credit (even on explicit praise)."""
        if not applied_ids:
            return
        now = _now_iso()
        target_ids = list(applied_ids)
        if owner_code is not None:
            norm_own = self._norm_owner(owner_code)
            target_ids = [
                lid for lid in target_ids
                if (ls := self.get_lesson(lid)) and ls.get("owner_code", "MOSS") == norm_own
            ]
            if not target_ids:
                return
        if corrected and feedback_scope:
            scoped = [
                lid for lid in target_ids
                if (ls := self.get_lesson(lid)) and ls.get("scope") == feedback_scope
            ]
            # Respect explicit tool/tone scopes, while letting generic "fact" fallback still penalize relevant rules.
            target_ids = scoped if (scoped or feedback_scope != "fact") else list(target_ids)
        elif not corrected and prev_user_text is not None:
            # Never inflate helped_count on unrelated background rules (whether neutral follow-up or explicit praise).
            with self._db_lock, self.db:
                for lid in target_ids:
                    self.db.execute("UPDATE rsi_lessons SET exposure_count=COALESCE(exposure_count, 0)+1 WHERE id=?", (lid,))
            target_ids = [
                lid for lid in target_ids
                if (ls := self.get_lesson(lid)) and self._rule_matches_turn(ls, prev_user_text)
            ]
        if not target_ids:
            return
        boost = 0.04 if positive else 0.02
        alpha_ok = 0.16 if positive else 0.09
        with self._db_lock, self.db:
            for lid in target_ids:
                if corrected:
                    self.db.execute(
                        "UPDATE rsi_lessons SET failed_count=failed_count+1, exposure_count=COALESCE(exposure_count, 0)+1, "
                        "confidence=MAX(0.25, confidence-0.12), "
                        "utility_score=MAX(0.05, COALESCE(utility_score, 0.60) * 0.72), updated_at=? WHERE id=?",
                        (now, lid),
                    )
                else:
                    exp_inc = 0 if prev_user_text is not None else 1
                    self.db.execute(
                        "UPDATE rsi_lessons SET helped_count=helped_count+1, exposure_count=COALESCE(exposure_count, 0)+?, "
                        "confidence=MIN(0.98, confidence+?), "
                        "utility_score=MIN(0.99, COALESCE(utility_score, 0.60) + ? * (1.0 - COALESCE(utility_score, 0.60))), updated_at=? WHERE id=?",
                        (exp_inc, boost, alpha_ok, now, lid),
                    )
        if corrected:
            for lid in target_ids:
                lesson = self.get_lesson(lid)
                if lesson and lesson["status"] == "active" and lesson["failed_count"] >= 2 and lesson["failed_count"] > lesson["helped_count"]:
                    self.retire_lesson(lid, reason="auto_demoted_repeat_correction")

    def mark_applied(self, lesson_ids: list[int], *, owner_code: str | None = None):
        if not lesson_ids:
            return
        norm_own = self._norm_owner(owner_code) if owner_code is not None else None
        with self._db_lock, self.db:
            for lid in lesson_ids:
                if norm_own is not None:
                    self.db.execute(
                        "UPDATE rsi_lessons SET applied_count=applied_count+1 WHERE id=? AND COALESCE(owner_code, 'MOSS')=?",
                        (lid, norm_own),
                    )
                else:
                    self.db.execute("UPDATE rsi_lessons SET applied_count=applied_count+1 WHERE id=?", (lid,))

    def select_playbook(self, user_text: str, *, allow_personal: bool = True, limit: int = 6, owner_code: str = "MOSS") -> tuple[str, list[int]]:
        """Retrieve relevant active RSI lessons for system-prompt injection with current-request override gating."""
        active = self.list_lessons(status="active", limit=MAX_ACTIVE_LESSONS, owner_code=owner_code)
        return score_and_format_playbook(active, user_text, allow_personal=allow_personal, limit=limit)

    def record_episode(
        self,
        *,
        chat_id: str,
        failed_turn: dict | None,
        correction_turn: dict | None,
        user_prompt: str,
        rejected_reply: str,
        user_correction: str,
        chosen_reply: str = "",
        signal_type: str = "user_correction",
        lesson_id: int | None = None,
        verified: bool = False,
        owner_code: str = "MOSS",
    ) -> int:
        owner = self._norm_owner(owner_code)
        now = _now_iso()
        with self._db_lock, self.db:
            cur = self.db.execute(
                """INSERT INTO rsi_episodes
                   (chat_id, failed_turn_id, correction_turn_id, user_prompt, rejected_reply,
                    user_correction, chosen_reply, signal_type, lesson_id, verified, owner_code, created_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    chat_id,
                    str((failed_turn or {}).get("id") or ""),
                    str((correction_turn or {}).get("id") or ""),
                    user_prompt[:500],
                    rejected_reply[:800],
                    user_correction[:500],
                    chosen_reply[:800],
                    signal_type,
                    lesson_id,
                    1 if verified else 0,
                    owner,
                    now,
                ),
            )
            ep_id = cur.lastrowid
        # Append DPO/SFT-ready preference pair for future local model QLoRA/DPO fine-tuning
        if verified and rejected_reply and (chosen_reply or user_correction):
            try:
                self.data_dir.mkdir(parents=True, exist_ok=True)
                record = build_dpo_record(
                    ep_id=ep_id, owner=owner, created_at=now, signal_type=signal_type,
                    user_prompt=user_prompt, rejected_reply=rejected_reply,
                    user_correction=user_correction, chosen_reply=chosen_reply, lesson_id=lesson_id,
                )
                with self._dpo_path_for(owner).open("a", encoding="utf-8") as fh:
                    fh.write(json.dumps(record, ensure_ascii=False) + "\n")
            except OSError:
                pass
        return ep_id

    _is_meta_ack = staticmethod(_is_meta_ack)

    async def build_counterfactual_dpo_pair(self, *, client, model_name: str, user_prompt: str, rule: str) -> str:
        """Generate a genuine corrected answer to user_prompt under the newly distilled rule for DPO export."""
        if not (client and model_name and user_prompt and rule):
            return ""
        try:
            resp = await client.chat.completions.create(
                model=model_name,
                messages=[
                    {"role": "system", "content": f"你是 MOSS。请严格遵守以下改进规则直接回答用户原问题：\n{rule}"},
                    {"role": "user", "content": str(user_prompt)[:360]},
                ],
                temperature=0.2,
                max_tokens=260,
                timeout=15,
            )
            return ((resp.choices[0].message.content or "") if resp.choices else "").strip()[:600]
        except Exception:
            return ""

    async def distill_with_critic(
        self,
        *,
        user_correction: str,
        prev_turn: dict | None,
        current_turn: dict | None,
        signal_type: str,
        client=None,
        model_name: str = "",
        chat_id: str = "",
        counterfactual: bool = False,
        owner_code: str = "MOSS",
    ) -> dict:
        """Run verifiable RSI reflection on a correction/failure episode."""
        owner = self._norm_owner(owner_code)
        prev_user = str((prev_turn or {}).get("user") or "")
        prev_reply = str((prev_turn or {}).get("reply") or "")
        cur_reply = str((current_turn or {}).get("reply") or "")
        candidate = None

        if client is not None and model_name:
            prompt = (
                f"上一轮用户：{prev_user[:240]}\n"
                f"上一轮 MOSS 回复：{prev_reply[:320]}\n"
                f"本轮用户反馈/纠错：{user_correction[:240]}\n"
                f"本轮新回复：{cur_reply[:240]}\n"
                f"信号类型：{signal_type}\n"
                "请判断是否值得沉淀为长期改进规则，并按要求的 JSON 格式输出。"
            )
            try:
                resp = await client.chat.completions.create(
                    model=model_name,
                    messages=[
                        {"role": "system", "content": CRITIC_SYSTEM},
                        {"role": "user", "content": prompt},
                    ],
                    temperature=0.1,
                    max_tokens=260,
                    timeout=18,
                )
                raw = (resp.choices[0].message.content or "") if resp.choices else ""
                parsed = _parse_json_object(raw)
                if parsed:
                    if parsed.get("worth_learning") is False:
                        ep_id = self.record_episode(
                            chat_id=chat_id, failed_turn=prev_turn, correction_turn=current_turn,
                            user_prompt=prev_user or user_correction, rejected_reply=prev_reply,
                            user_correction=user_correction, chosen_reply=cur_reply,
                            signal_type=signal_type, lesson_id=None, verified=False, owner_code=owner,
                        )
                        return {"action": "skipped_not_generalizable", "episode_id": ep_id, "lesson": None}
                    candidate = parsed
            except Exception as exc:
                self._log(f"Critic LLM fallback ({type(exc).__name__})", level="warn")

        if candidate is None:
            candidate = deterministic_extract_lesson(user_correction, prev_turn, signal_type)

        if not candidate:
            return {"action": "no_candidate", "episode_id": None, "lesson": None}

        action, lesson = self.promote_lesson(
            scope=str(candidate.get("scope") or "fact"),
            trigger=str(candidate.get("trigger") or prev_user or user_correction),
            mistake=str(candidate.get("mistake") or ""),
            rule=str(candidate.get("rule") or ""),
            confidence=float(candidate.get("confidence") or 0.76),
            source=signal_type,
            source_turn_id=str((current_turn or {}).get("id") or ""),
            owner_code=owner,
        )
        verified = lesson is not None and action in {"added", "merged"}
        chosen_for_dpo = cur_reply
        if verified and prev_user and self._is_meta_ack(cur_reply):
            if counterfactual and client is not None and model_name:
                cf = await self.build_counterfactual_dpo_pair(
                    client=client, model_name=model_name, user_prompt=prev_user, rule=lesson["rule"],
                )
                chosen_for_dpo = cf or ""
            else:
                chosen_for_dpo = ""
        ep_id = self.record_episode(
            chat_id=chat_id,
            failed_turn=prev_turn,
            correction_turn=current_turn,
            user_prompt=prev_user or user_correction,
            rejected_reply=prev_reply,
            user_correction=user_correction,
            chosen_reply=chosen_for_dpo,
            signal_type=signal_type,
            lesson_id=lesson["id"] if lesson else None,
            verified=verified and bool(chosen_for_dpo or not self._is_meta_ack(cur_reply)),
            owner_code=owner,
        )
        return {"action": action, "episode_id": ep_id, "lesson": lesson}

    async def run_iteration_cycle(
        self,
        recent_turns: list[dict],
        *,
        trigger: str = "manual",
        client=None,
        model_name: str = "",
        chat_id: str = "",
        owner_code: str = "MOSS",
    ) -> dict:
        """Audit recent turns, distill unlearned corrections, deduplicate & prune weak rules."""
        owner = self._norm_owner(owner_code)
        self._log(f"Starting RSI cycle [{owner}] (trigger={trigger}, turns={len(recent_turns)})", level="info")
        already_processed = {
            row[0] for row in self.db.execute(
                "SELECT correction_turn_id FROM rsi_episodes WHERE correction_turn_id != '' AND COALESCE(owner_code, 'MOSS')=?",
                (owner,),
            ).fetchall()
        }
        scanned = added = merged = retired = 0

        for idx, turn in enumerate(recent_turns):
            tid = str(turn.get("id") or "")
            if not tid or tid in already_processed:
                continue
            prev = recent_turns[idx - 1] if idx > 0 else None
            if prev is not None and str(turn.get("chat_id") or "") != str(prev.get("chat_id") or ""):
                prev = None
            sig = detect_turn_signal(turn, prev)
            if not sig:
                continue
            scanned += 1
            res = await self.distill_with_critic(
                user_correction=turn.get("user", ""),
                prev_turn=prev,
                current_turn=turn,
                signal_type=sig,
                client=client,
                model_name=model_name,
                chat_id=chat_id,
                counterfactual=(added < 2),
                owner_code=owner,
            )
            if res["action"] == "added":
                added += 1
            elif res["action"] == "merged":
                merged += 1

        # Consolidation pass: retire lessons with repeated post-apply failures
        for lesson in self.list_lessons(status="active", limit=MAX_ACTIVE_LESSONS, owner_code=owner):
            if lesson["failed_count"] >= 2 and lesson["failed_count"] > lesson["helped_count"]:
                if self.retire_lesson(lesson["id"], reason="cycle_pruned_low_efficacy", owner_code=owner):
                    retired += 1

        # Meaningful Shadow Verification: verifier gate + pairwise tone-contradiction check + verified-episode replay recall
        active = self.list_lessons(status="active", limit=MAX_ACTIVE_LESSONS, owner_code=owner)
        polarities = {_rule_verbosity_polarity(it["rule"]) for it in active if it["scope"] == "tone"} - {""}
        coherence_ok = len(polarities) <= 1 and all(self.verify_lesson_candidate(item)[0] for item in active)
        verified_eps = self.db.execute(
            "SELECT user_prompt, user_correction, lesson_id FROM rsi_episodes WHERE verified=1 AND COALESCE(owner_code, 'MOSS')=? ORDER BY id DESC LIMIT 20",
            (owner,),
        ).fetchall()
        active_ids = {item["id"] for item in active}
        if verified_eps:
            recalled = 0
            for ep_prompt, _ep_corr, ep_lid in verified_eps:
                _, sel_ids = self.select_playbook(str(ep_prompt or ""), limit=8, owner_code=owner)
                if (ep_lid and ep_lid in active_ids and ep_lid in sel_ids) or (not ep_lid and bool(sel_ids)):
                    recalled += 1
            episode_recall_rate = recalled / len(verified_eps)
        else:
            episode_recall_rate = 1.0
        pass_rate = episode_recall_rate if coherence_ok else round(episode_recall_rate * 0.5, 3)
        summary = (
            f"复盘扫描 {scanned} 条纠错/异常样本：新增 {added} 条规则、合并强化 {merged} 条、淘汰低效 {retired} 条；"
            f"当前生效经验 {len(active)} 条（一致性 {'通过' if coherence_ok else '异常'}，历史样本回放召回 {pass_rate * 100:.0f}%）。"
        )
        now = _now_iso()
        with self._db_lock, self.db:
            cur = self.db.execute(
                """INSERT INTO rsi_cycles
                   (trigger, episodes_scanned, lessons_added, lessons_merged, lessons_retired, eval_pass_rate, summary, owner_code, created_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (trigger, scanned, added, merged, retired, pass_rate, summary, owner, now),
            )
            cycle_id = cur.lastrowid
        self._log(f"Cycle #{cycle_id} [{owner}] complete: +{added} ~{merged} -{retired} active={len(active)}", level="ok")
        return {
            "cycle_id": cycle_id,
            "owner_code": owner,
            "trigger": trigger,
            "episodes_scanned": scanned,
            "lessons_added": added,
            "lessons_merged": merged,
            "lessons_retired": retired,
            "active_lessons": len(active),
            "coherence_ok": coherence_ok,
            "episode_recall_rate": round(episode_recall_rate, 3),
            "eval_pass_rate": round(pass_rate, 3),
            "summary": summary,
            "created_at": now,
        }

    def status_snapshot(self, *, owner_code: str = "MOSS") -> dict:
        owner = self._norm_owner(owner_code)
        active = self.list_lessons(status="active", limit=MAX_ACTIVE_LESSONS, owner_code=owner)
        retired_count = self.db.execute(
            "SELECT COUNT(*) FROM rsi_lessons WHERE status='retired' AND COALESCE(owner_code, 'MOSS')=?",
            (owner,),
        ).fetchone()[0]
        episode_count = self.db.execute(
            "SELECT COUNT(*) FROM rsi_episodes WHERE COALESCE(owner_code, 'MOSS')=?",
            (owner,),
        ).fetchone()[0]
        verified_episodes = self.db.execute(
            "SELECT COUNT(*) FROM rsi_episodes WHERE verified=1 AND COALESCE(owner_code, 'MOSS')=?",
            (owner,),
        ).fetchone()[0]
        cycles = [
            dict(zip(("id", "trigger", "episodes_scanned", "lessons_added", "lessons_merged",
                      "lessons_retired", "eval_pass_rate", "summary", "created_at"), row))
            for row in self.db.execute(
                """SELECT id, trigger, episodes_scanned, lessons_added, lessons_merged,
                          lessons_retired, eval_pass_rate, summary, created_at
                   FROM rsi_cycles WHERE COALESCE(owner_code, 'MOSS')=? ORDER BY id DESC LIMIT 10""",
                (owner,),
            ).fetchall()
        ]
        dpo_path = self._dpo_path_for(owner)
        return {
            "owner_code": owner,
            "active_count": len(active),
            "retired_count": retired_count,
            "episode_count": episode_count,
            "verified_episode_count": verified_episodes,
            "dpo_export_path": str(dpo_path),
            "dpo_export_count": count_jsonl_lines(dpo_path, validate_json=False),
            "lessons": active,
            "recent_cycles": cycles,
        }

    def evaluate_dpo_episodes(self, *, limit: int = 40, owner_code: str = "MOSS") -> dict:
        """Offline verification harness replaying saved preference episodes & DPO JSONL pairs."""
        owner = self._norm_owner(owner_code)
        active = self.list_lessons(status="active", limit=MAX_ACTIVE_LESSONS, owner_code=owner)
        rows = self.db.execute(
            """SELECT id, user_prompt, rejected_reply, user_correction, chosen_reply, signal_type, lesson_id, verified
               FROM rsi_episodes WHERE COALESCE(owner_code, 'MOSS')=?
               ORDER BY id DESC LIMIT ?""",
            (owner, max(1, int(limit))),
        ).fetchall()
        metrics = evaluate_episode_rows(rows, active, lambda q: self.select_playbook(q, limit=8, owner_code=owner))
        return {
            "owner_code": owner,
            "total_episodes": metrics["total_episodes"],
            "verified_episodes": metrics["verified_episodes"],
            "dpo_jsonl_pairs": count_jsonl_lines(self._dpo_path_for(owner), validate_json=True),
            "non_meta_dpo_pairs": metrics["non_meta_dpo_pairs"],
            "playbook_recall_rate": metrics["playbook_recall_rate"],
            "rule_grounding_rate": metrics["rule_grounding_rate"],
            "coherence_ok": metrics["coherence_ok"],
            "anti_bypass_ok": metrics["anti_bypass_ok"],
            "composite_score": metrics["composite_score"],
            "details": metrics["details"],
        }

    def select_verified_exemplars(self, query: str, *, limit: int = 2, owner_code: str = "MOSS", max_chars: int = 420) -> str:
        """Retrieve high-overlap verified DPO chosen answers as compact few-shot exemplars."""
        owner = self._norm_owner(owner_code)
        q = str(query or "").strip()
        if len(q) < 4 or not _grams(q):
            return ""
        rows = self.db.execute(
            """SELECT id, user_prompt, chosen_reply FROM rsi_episodes
               WHERE verified=1 AND COALESCE(owner_code, 'MOSS')=? AND COALESCE(chosen_reply, '') != ''
               ORDER BY id DESC LIMIT 40""",
            (owner,),
        ).fetchall()
        return select_and_format_exemplars(rows, q, limit=limit, max_chars=max_chars)

    def compile_skill_from_trace(self, prompt: str, tool_names: list[str], jobs_mgr=None, *, owner_code: str = "MOSS") -> dict | None:
        """Auto-compile recurring successful multi-tool workflows (>=2 occurrences) into reusable custom skills."""
        owner = self._norm_owner(owner_code)
        if owner != "MOSS" or jobs_mgr is None:
            return None
        deduped = normalize_tool_trace(tool_names)
        if len(deduped) < 2:
            return None
        sig = f"{owner}:{'->'.join(deduped)}"
        now = _now_iso()
        clean_prompt = str(prompt or "").strip()[:240]
        if not clean_prompt:
            return None
        with self._db_lock, self.db:
            row = self.db.execute("SELECT hits, compiled_skill_id FROM rsi_tool_traces WHERE signature=?", (sig,)).fetchone()
            if row:
                hits = int(row[0] or 0) + 1
                comp_id = row[1]
                self.db.execute(
                    "UPDATE rsi_tool_traces SET hits=?, prompt_sample=?, updated_at=? WHERE signature=?",
                    (hits, clean_prompt, now, sig),
                )
            else:
                hits = 1
                comp_id = None
                self.db.execute(
                    "INSERT INTO rsi_tool_traces(signature, prompt_sample, tools_json, hits, owner_code, updated_at) VALUES (?, ?, ?, 1, ?, ?)",
                    (sig, clean_prompt, json.dumps(deduped), owner, now),
                )
        if hits >= 2 and comp_id is None:
            try:
                sk_name = format_compiled_skill_name(deduped, sig)
                sk = jobs_mgr.save_skill(
                    name=sk_name,
                    description=f"自动从高频多工具组合沉淀（{' → '.join(deduped)}）",
                    prompt=clean_prompt,
                    required_tools=deduped,
                )
                with self._db_lock, self.db:
                    self.db.execute("UPDATE rsi_tool_traces SET compiled_skill_id=? WHERE signature=?", (sk["id"], sig))
                self._log(f"Compiled multi-tool trace -> custom skill #{sk['id']} ({sk_name})", level="ok")
                return sk
            except Exception:
                return None
        return None
