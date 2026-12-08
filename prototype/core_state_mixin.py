"""State projection, live telemetry, history assembly, crash recovery & trace ring mixin for Moss."""
from __future__ import annotations

import asyncio
from collections import deque
from dataclasses import dataclass
from datetime import datetime
import json
import os
import sqlite3
import sys
from threading import Event as ThreadEvent
from uuid import uuid4

from brain.engine import sanitize_turn_trace
from cognitive_utils import TOOL_DISPLAY_NAMES, redact_secrets
from core_history_utils import (
    HISTORY_FOLLOWUP,
    HISTORY_OMISSION,
    assemble_history_messages,
    history_excerpt,
    memory_instructions,
    memory_versions,
    project_history_turn,
    summarize_omitted_turns,
    valid_memory_versions,
)
from delegated_turn_jobs import MAX_CONCURRENT_JOBS
from file_organization_apply import recover_file
from iot_bridge import live_hardware_ops
from jev_handoff import CONTACT_HANDOFF_ACTION
from local_calendar import CALENDAR_CONFIRMATIONS, recover_event
from memory_store import (
    ignore_personal_memory,
    limits,
    memories,
    normalize_owner_code,
    now,
    other_person_query,
)
from personality import PERSONALITIES, personality_list, valid_personality
from turn_suggestions import build_turn_suggestions


ACTIVE = {"thinking", "pending", "saving"}

def _core_symbol(name: str, default):
    core_mod = sys.modules.get("core")
    return getattr(core_mod, name, default) if core_mod is not None else default


@dataclass
class _RunSlot:
    owner: str
    job: asyncio.Task | None = None
    token: object | None = None
    task_turn: str | None = None
    approval_clock: float | None = None
    track_resume_job: asyncio.Task | None = None
    track_resume_key: tuple | None = None
    track_resume_stop: ThreadEvent | None = None


class _MossStateMixin:
    """Cohesive state projection, live_ops telemetry, owner/chat slots, history, recovery & trace ring."""

    @staticmethod
    def normalize_owner(owner_code=None) -> str:
        return normalize_owner_code(owner_code)

    def _slot(self, owner_code=None) -> _RunSlot:
        owner = self.normalize_owner(owner_code)
        slot = self._slots.get(owner)
        if slot is None:
            slot = _RunSlot(owner)
            self._slots[owner] = slot
        return slot

    def _slot_for_chat(self, chat_id: str | None) -> _RunSlot:
        owner = self.chat_owner(chat_id) if chat_id else self.DEFAULT_OWNER
        return self._slot(owner or self.DEFAULT_OWNER)

    def _slot_for_turn(self, turn_id: str | None) -> _RunSlot:
        if not turn_id:
            return self._slot(self.DEFAULT_OWNER)
        if turn_id in getattr(self, "_ephemeral_turns", ()):
            return self._slot(self._ephemeral_turns[turn_id].get("owner_code"))
        row = self.db.execute("SELECT chat_id FROM turns WHERE id=?", (turn_id,)).fetchone()
        return self._slot_for_chat(row[0] if row else None)

    @property
    def job(self):
        return self._slot(self.DEFAULT_OWNER).job

    @job.setter
    def job(self, value):
        self._slot(self.DEFAULT_OWNER).job = value

    @property
    def token(self):
        return self._slot(self.DEFAULT_OWNER).token

    @token.setter
    def token(self, value):
        self._slot(self.DEFAULT_OWNER).token = value

    @property
    def task_turn(self):
        return self._slot(self.DEFAULT_OWNER).task_turn

    @task_turn.setter
    def task_turn(self, value):
        self._slot(self.DEFAULT_OWNER).task_turn = value

    @property
    def approval_clock(self):
        return self._slot(self.DEFAULT_OWNER).approval_clock

    @approval_clock.setter
    def approval_clock(self, value):
        self._slot(self.DEFAULT_OWNER).approval_clock = value

    @property
    def _track_resume_job(self):
        return self._slot(self.DEFAULT_OWNER).track_resume_job

    @_track_resume_job.setter
    def _track_resume_job(self, value):
        self._slot(self.DEFAULT_OWNER).track_resume_job = value

    @property
    def _track_resume_key(self):
        return self._slot(self.DEFAULT_OWNER).track_resume_key

    @_track_resume_key.setter
    def _track_resume_key(self, value):
        self._slot(self.DEFAULT_OWNER).track_resume_key = value

    @property
    def _track_resume_stop(self):
        return self._slot(self.DEFAULT_OWNER).track_resume_stop

    @_track_resume_stop.setter
    def _track_resume_stop(self, value):
        self._slot(self.DEFAULT_OWNER).track_resume_stop = value

    def chat_owner(self, chat_id: str) -> str | None:
        row = self.db.execute("SELECT owner_code FROM chats WHERE id=?", (chat_id,)).fetchone()
        return self.normalize_owner(row[0]) if row else None

    def _sync_operator_chat(self, owner: str, chat_id: str):
        self.db.execute(
            "INSERT INTO operator_chats(owner_code, active_chat) VALUES(?, ?) "
            "ON CONFLICT(owner_code) DO UPDATE SET active_chat=excluded.active_chat",
            (owner, chat_id),
        )
        if owner == self.DEFAULT_OWNER:
            self.db.execute("UPDATE state SET active_chat=? WHERE id=1", (chat_id,))
            self.chat_id = chat_id
        try:
            self.db.execute("UPDATE auth_users SET last_chat_id=? WHERE code=?", (chat_id, owner))
        except sqlite3.OperationalError:
            pass

    def active_chat_for(self, owner_code=None) -> str:
        owner = self.normalize_owner(owner_code)
        if owner == self.DEFAULT_OWNER:
            return self.chat_id
        row = self.db.execute(
            "SELECT oc.active_chat FROM operator_chats oc "
            "JOIN chats c ON c.id = oc.active_chat "
            "WHERE oc.owner_code=? AND COALESCE(c.owner_code,'MOSS')=?",
            (owner, owner),
        ).fetchone()
        if row and row[0]:
            return row[0]
        existing = self.db.execute(
            "SELECT id FROM chats WHERE COALESCE(owner_code,'MOSS')=? ORDER BY rowid DESC LIMIT 1",
            (owner,),
        ).fetchone()
        if existing and existing[0]:
            with self._db_lock, self.db:
                self._sync_operator_chat(owner, existing[0])
            return existing[0]
        key = uuid4().hex
        now_fn = _core_symbol("now", now)
        with self._db_lock, self.db:
            self.db.execute("INSERT INTO chats(id,title,created_at,owner_code) VALUES(?,?,?,?)", (key, "新对话", now_fn(), owner))
            self._sync_operator_chat(owner, key)
            self.db.execute("UPDATE state SET revision=revision+1 WHERE id=1")
        return key

    def require_chat_owner(self, chat_id: str, owner_code=None) -> str:
        owner = self.normalize_owner(owner_code)
        row_owner = self.chat_owner(chat_id)
        if row_owner is None:
            raise ValueError("找不到这段对话")
        if row_owner != owner:
            raise PermissionError("无权访问其他授权人员的对话记录。")
        return owner

    def owner_personality(self, owner_code=None) -> str:
        owner = self.normalize_owner(owner_code)
        if owner == self.DEFAULT_OWNER:
            return self.personality_id
        try:
            row = self.db.execute("SELECT value FROM console_prefs WHERE key=?", (f"user:{owner}:personality_id",)).fetchone()
            if row:
                return valid_personality(json.loads(row[0]))
        except (sqlite3.OperationalError, ValueError, TypeError):
            pass
        return self.personality_id

    def set_owner_personality(self, preset_id: str, owner_code=None) -> str:
        if not isinstance(preset_id, str) or preset_id not in PERSONALITIES:
            raise ValueError("未知性格预设，可选：" + " / ".join(PERSONALITIES))
        owner = self.normalize_owner(owner_code)
        if owner == self.DEFAULT_OWNER:
            if preset_id != self.personality_id:
                with self._db_lock, self.db:
                    self.db.execute("UPDATE personality_selection SET preset=? WHERE id=1", (preset_id,))
                    self.db.execute("UPDATE state SET revision=revision+1 WHERE id=1")
                self.personality_id = preset_id
                self._notify(owner)
            return preset_id
        now_s = datetime.now().isoformat(timespec="seconds")
        with self._db_lock, self.db:
            self.db.execute(
                "CREATE TABLE IF NOT EXISTS console_prefs(key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)"
            )
            self.db.execute(
                "INSERT INTO console_prefs(key, value, updated_at) VALUES(?, ?, ?) "
                "ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
                (f"user:{owner}:personality_id", json.dumps(preset_id, ensure_ascii=False), now_s),
            )
            self.db.execute("UPDATE state SET revision=revision+1 WHERE id=1")
        self._notify(owner)
        return preset_id

    def _turn_rows(self, chat_id=None):
        return self.db.execute("SELECT id,doc,cloud_requests FROM turns WHERE chat_id=? ORDER BY rowid", (chat_id or self.chat_id,))

    def _live_ops(self, owner_code=None, *, active_chat=None) -> dict:
        """Assemble redacted, strictly owner-isolated live stage telemetry."""
        owner = self.normalize_owner(owner_code)
        limit = int(MAX_CONCURRENT_JOBS)
        active_delegations: list[dict] = []
        active_tools: list[dict] = []
        failover: dict | None = None

        with self._db_lock:
            target_chat = active_chat or self.active_chat_for(owner)
            del_rows = self.db.execute(
                "SELECT t.id, t.chat_id, t.doc FROM turns t JOIN chats c ON c.id = t.chat_id "
                "WHERE COALESCE(c.owner_code, 'MOSS')=? AND json_extract(t.doc, '$.status')='delegated' "
                "ORDER BY t.rowid ASC LIMIT ?",
                (owner, limit * 2),
            ).fetchall()
            for tid, cid, raw_doc in del_rows:
                try:
                    doc = json.loads(raw_doc)
                except (TypeError, json.JSONDecodeError):
                    continue
                djob = doc.get("delegated_job") if isinstance(doc.get("delegated_job"), dict) else {}
                wjob = doc.get("weather_job") if isinstance(doc.get("weather_job"), dict) else {}
                if djob.get("status") != "pending" and wjob.get("status") != "pending":
                    continue
                kind = str(djob.get("kind") or ("weather" if wjob else "delegated")).strip()[:24]
                raw_label = djob.get("label") or wjob.get("city") or doc.get("user") or kind
                label = redact_secrets(str(raw_label)).replace("\n", " ").strip()[:32]
                active_delegations.append({
                    "turn_id": str(tid),
                    "chat_id": str(cid),
                    "kind": kind,
                    "label": label,
                })
                if len(active_delegations) >= limit:
                    break

            active_row = self.db.execute(
                "SELECT doc FROM turns WHERE chat_id=? "
                "AND json_extract(doc,'$.status') IN ('thinking','saving') "
                "ORDER BY rowid DESC LIMIT 1",
                (target_chat,),
            ).fetchone()
            if active_row is None:
                slot = self._slots.get(owner)
                if slot and slot.task_turn:
                    slot_row = self.db.execute(
                        "SELECT t.doc FROM turns t JOIN chats c ON c.id = t.chat_id "
                        "WHERE t.id=? AND COALESCE(c.owner_code, 'MOSS')=? "
                        "AND json_extract(t.doc,'$.status') IN ('thinking','saving') LIMIT 1",
                        (slot.task_turn, owner),
                    ).fetchone()
                    if slot_row is not None:
                        active_row = slot_row

        active_doc = None
        if active_row is not None:
            try:
                active_doc = json.loads(active_row[0])
            except (TypeError, json.JSONDecodeError):
                active_doc = {}
            raw_trace = active_doc.get("tool_trace") if isinstance(active_doc.get("tool_trace"), list) else []
            for entry in raw_trace[-8:]:
                if not isinstance(entry, dict):
                    continue
                name = redact_secrets(str(entry.get("name") or "")).strip()[:40]
                if not name:
                    continue
                label = redact_secrets(str(entry.get("label") or TOOL_DISPLAY_NAMES.get(name) or name)).strip()[:24]
                st_raw = str(entry.get("status") or "running").strip().lower()
                st_norm = st_raw if st_raw in ("running", "ok", "error") else "running"
                ms_raw = entry.get("ms")
                ms_val = max(0, int(round(float(ms_raw)))) if isinstance(ms_raw, (int, float)) and ms_raw >= 0 else 0
                active_tools.append({
                    "name": name,
                    "label": label,
                    "status": st_norm,
                    "ms": ms_val,
                })
            fp = active_doc.get("failover_provider") if isinstance(active_doc.get("failover_provider"), dict) else None
            if fp:
                failover = {
                    "from": redact_secrets(str(fp.get("from") or "")).strip()[:32],
                    "to": redact_secrets(str(fp.get("to") or "")).strip()[:32],
                    "model": redact_secrets(str(fp.get("model") or "")).strip()[:64],
                    "reason": redact_secrets(str(fp.get("reason") or "")).strip()[:120],
                }

        ops = {
            "active_delegations": active_delegations,
            "delegation_limit": limit,
            "active_tools": active_tools,
            "failover": failover,
            **(live_hardware_ops(getattr(self, "iot", None)) if owner == self.DEFAULT_OWNER else {}),
        }
        thinking = self._project_thinking_stage(owner, active_doc, active_tools)
        if thinking is not None:
            ops["thinking"] = thinking
        return ops

    def _public_turn(self, doc, counts, transport_owner=None, chat_id=None, *, owner_code=None):
        target_chat = chat_id or self.chat_id
        turn = project_history_turn(
            doc, counts, chat_id=target_chat, transport_owner=transport_owner,
            confirmation_actions=CALENDAR_CONFIRMATIONS | {"organize_file", CONTACT_HANDOFF_ACTION},
        )
        if turn.get("status") in ("thinking", "saving"):
            stage = self._turn_thinking_stage(turn, owner_code=owner_code)
            if stage is not None:
                turn["thinking_stage"] = stage
        else:
            turn.pop("thinking_stage", None)
        if turn.get("status") == "replied" and str(turn.get("reply") or "").strip():
            resolved_owner = (
                self.normalize_owner(owner_code)
                if owner_code is not None
                else (self.chat_owner(target_chat) or self.normalize_owner(turn.get("owner_code")))
            )
            suggestions = build_turn_suggestions(turn, is_admin=(resolved_owner == self.DEFAULT_OWNER))
            if suggestions:
                turn["suggestions"] = suggestions
        return turn

    def _voice_backend_summary(self) -> dict:
        """Compact read-only voice backend status for cross-device SSE sync (zero secrets/blocking)."""
        speech = getattr(self, "speech", None)
        reg = getattr(speech, "backends", None) or getattr(speech, "backend_registry", None)
        raw_active = getattr(reg, "active", None) if reg is not None else None
        raw_res = getattr(reg, "resident_gpu_backend", None) if reg is not None else None
        active = redact_secrets(raw_active).strip().lower()[:32] if isinstance(raw_active, str) and raw_active.strip() else "omnivoice"
        resident = redact_secrets(raw_res).strip().lower()[:32] if isinstance(raw_res, str) and raw_res.strip() else None
        raw_st = getattr(reg, "smart_turn_ready", None) if reg is not None else None
        if isinstance(raw_st, bool):
            st_ready = raw_st
        else:
            st_ready = getattr(self, "_cached_smart_turn_ready", None)
            if not isinstance(st_ready, bool):
                try:
                    from voice_backends import get_smart_turn_status
                    st_ready = bool((get_smart_turn_status() or {}).get("ready"))
                except Exception:
                    st_ready = False
                self._cached_smart_turn_ready = st_ready
        return {"active": active, "resident_gpu_backend": resident, "smart_turn_ready": st_ready}

    def _state_metadata(self, owner_code=None):
        owner = self.normalize_owner(owner_code)
        with self._db_lock:
            active_chat = self.active_chat_for(owner)
            revision, = self.db.execute("SELECT revision FROM state WHERE id=1").fetchone()
            chats = [
                {"id": key, "title": title, "created_at": date}
                for key, title, date in self.db.execute(
                    "SELECT id,title,created_at FROM chats WHERE COALESCE(owner_code,'MOSS')=? ORDER BY rowid DESC",
                    (owner,),
                )
            ]
            items = self.list_memories(owner)
            live_ops = self._live_ops(owner, active_chat=active_chat)
        return {
            "revision": revision,
            "owner_code": owner,
            "chats": chats,
            "chat_id": active_chat,
            "memories": items,
            "memory_limits": limits(items),
            "model_id": self.model_id,
            "model": self.model_name,
            "personality_id": self.owner_personality(owner),
            "personalities": personality_list(),
            "vision_model": self.vision_model(),
            "agent_mode": "holojarvis",
            "media_resume": True,
            "local_cloud_cascade": self.local_cloud_cascade_enabled(),
            "local_ctx_size": int(os.environ.get("MOSS_LOCAL_CTX_SIZE", "16384") or 16384),
            "mcp_elicitations": self.mcp_broker.list_pending() if owner == self.DEFAULT_OWNER else [],
            "mcp_tasks": self.mcp_progress.snapshot()[:4] if owner == self.DEFAULT_OWNER else [],
            "timers": self.timers.snapshot() if owner == self.DEFAULT_OWNER else [],
            "timer_windows_error": self.timers.windows_error if owner == self.DEFAULT_OWNER else None,
            "memory_backend": "mem0" if self.index else "sqlite",
            "memory_index_error": self.index.error if self.index else None,
            "live_ops": live_ops,
            "voice_backend": self._voice_backend_summary(),
        }

    def state(self, *, transport_owner=None, owner_code=None):
        with self._db_lock:
            snapshot = self._state_metadata(owner_code=owner_code)
            chat_id = snapshot["chat_id"]
            owner = snapshot["owner_code"]
            snapshot["turns"] = [
                self._public_turn(doc, counts, transport_owner, chat_id=chat_id, owner_code=owner)
                for _, doc, counts in self._turn_rows(chat_id)
            ]
        return snapshot

    def list_memories(self, owner_code=None):
        with self._db_lock:
            return memories(self.db, owner_code=self.normalize_owner(owner_code))

    def _memory_provenance(self, turn, version_field="_memory_versions", owner_code=None):
        versions = turn.get(version_field, turn.get("_memory_versions"))
        if versions == {} or (versions is None and not turn.get("memory_ids")):
            return {}
        owner = owner_code or (self.chat_owner(turn["chat_id"]) if turn.get("chat_id") else None) or self.DEFAULT_OWNER
        return valid_memory_versions(turn, memory_versions(self.list_memories(owner)), version_field)

    def _memory_current(self, turn, owner_code=None):
        return self._memory_provenance(turn, owner_code=owner_code) is not None

    async def sync_reminders(self):
        previous_error = self.timers.windows_error
        await self.timers.sync_windows()
        if previous_error != self.timers.windows_error:
            with self._db_lock, self.db:
                self.db.execute("UPDATE state SET revision=revision+1 WHERE id=1")
            self._notify()

    def _notify(self, owner_code=None):
        if self.index:
            self._published_index_error = self.index.error
        if self.on_owner_change:
            self.on_owner_change(self.normalize_owner(owner_code) if owner_code else None)
        elif self.on_change:
            self.on_change()

    def _publish_hardware_frame(self):
        with self._db_lock, self.db:
            self.db.execute("UPDATE state SET revision=revision+1 WHERE id=1")
        self._notify(self.DEFAULT_OWNER)

    async def new_chat(self, *, owner_code=None):
        owner = self.normalize_owner(owner_code)
        await self._await_finishing_slot(owner)
        self._check_idle(owner_code=owner)
        self._cancel_track_resume(owner)
        key = uuid4().hex
        now_fn = _core_symbol("now", now)
        with self._db_lock, self.db:
            self.db.execute("INSERT INTO chats(id,title,created_at,owner_code) VALUES(?,?,?,?)", (key, "新对话", now_fn(), owner))
            self._sync_operator_chat(owner, key)
            self.db.execute("UPDATE state SET revision=revision+1 WHERE id=1")
        self._notify(owner)
        return key

    async def switch_chat(self, key, *, owner_code=None):
        owner = self.normalize_owner(owner_code)
        if self.active_chat_for(owner) == key:
            return key
        await self._await_finishing_slot(owner)
        self._check_idle(owner_code=owner)
        with self._db_lock:
            row = self.db.execute("SELECT owner_code FROM chats WHERE id=?", (key,)).fetchone()
            if not row:
                raise ValueError("找不到这段对话")
            if self.normalize_owner(row[0]) != owner:
                raise PermissionError("无权切换到其他授权人员的对话")
            self._cancel_track_resume(owner)
            with self._db_lock, self.db:
                self._sync_operator_chat(owner, key)
                self.db.execute("UPDATE state SET revision=revision+1 WHERE id=1")
        self._notify(owner)
        return key

    def _get(self, turn_id):
        if turn_id in getattr(self, "_ephemeral_turns", ()):
            return dict(self._ephemeral_turns[turn_id])
        with self._db_lock:
            row = self.db.execute("SELECT doc,chat_id FROM turns WHERE id=?", (turn_id,)).fetchone()
        if not row:
            raise ValueError("找不到这轮对话")
        return {**json.loads(row[0]), "chat_id": row[1]}

    def _recent_turns(self, chat_id, *, before=None):
        query = "SELECT doc FROM turns WHERE chat_id=?"
        params = (chat_id,)
        if before is not None:
            query += " AND rowid < (SELECT rowid FROM turns WHERE id=? AND chat_id=?)"
            params += (before, chat_id)
        with self._db_lock:
            rows = self.db.execute(query + " ORDER BY rowid DESC", params).fetchall()
        for doc, in rows:
            yield {**json.loads(doc), "chat_id": chat_id}

    def _last_weather_turn(self, chat_id, before, kind=None):
        row = self.db.execute(
            """
            SELECT doc FROM turns WHERE chat_id=?
              AND rowid < (SELECT rowid FROM turns WHERE id=? AND chat_id=?)
              AND json_extract(doc, '$.status')='replied'
              AND (json_type(doc, '$.weather')='object' OR json_type(doc, '$.weather_choices')='object'
                   OR json_type(doc,'$.weather_request_kind')='text'
                   OR EXISTS (SELECT 1 FROM json_each(turns.doc, '$.holo_tools') WHERE value='get_weather'))
              AND (? IS NULL OR COALESCE(json_extract(doc,'$.weather.location_kind'),
                       json_extract(doc,'$.weather_request_kind'),'') IN (?,''))
            ORDER BY rowid DESC LIMIT 1""",
            (chat_id, before, chat_id, kind, kind),
        ).fetchone()
        return json.loads(row[0]) if row else {}

    def _last_system_media_pause(self, chat_id=None):
        row = self.db.execute(
            """
            SELECT json_extract(doc,'$.system_media_pause') FROM turns
            WHERE chat_id=? AND json_extract(doc,'$.status')='replied'
              AND json_type(doc,'$.system_media_pause') IS NOT NULL
            ORDER BY rowid DESC LIMIT 1""",
            (chat_id or self.chat_id,),
        ).fetchone()
        return json.loads(row[0]) if row and row[0] is not None else None

    def _active_turn(self, chat_id=None):
        row = self.db.execute(
            """SELECT doc FROM turns WHERE chat_id=?
            AND json_extract(doc,'$.status') IN ('thinking','pending','saving') LIMIT 1""",
            (chat_id or self.chat_id,),
        ).fetchone()
        return json.loads(row[0]) if row else None

    def _has_active_turn(self, chat_id=None):
        return self._active_turn(chat_id) is not None

    def any_active_turn(self) -> bool:
        if any(s.job and not s.job.done() for s in self._slots.values()):
            return True
        placeholders = ",".join("?" for _ in ACTIVE)
        return (
            self.db.execute(
                f"SELECT 1 FROM turns WHERE pending IS NOT NULL OR json_extract(doc,'$.status') IN ({placeholders}) LIMIT 1",
                tuple(ACTIVE),
            ).fetchone()
            is not None
        )

    def has_thinking_turn(self) -> bool:
        """True only while a turn or job is actively executing (ignores stale awaiting-confirmation 'pending' rows)."""
        if any(s.job and not s.job.done() for s in self._slots.values()):
            return True
        with self._db_lock:
            return (
                self.db.execute(
                    "SELECT 1 FROM turns WHERE json_extract(doc,'$.status') IN ('thinking', 'saving') LIMIT 1"
                ).fetchone()
                is not None
            )

    def known_owners(self) -> list[str]:
        owners = [self.DEFAULT_OWNER]
        try:
            with self._db_lock:
                rows = self.db.execute(
                    "SELECT DISTINCT COALESCE(owner_code, 'MOSS') FROM chats ORDER BY rowid DESC LIMIT 12"
                ).fetchall()
            for (raw,) in rows:
                o = self.normalize_owner(raw)
                if o not in owners:
                    owners.append(o)
        except sqlite3.Error:
            pass
        return owners

    def _trace_ring_entry(self, turn: dict, owner: str) -> dict:
        sanitize_fn = _core_symbol("sanitize_turn_trace", sanitize_turn_trace)
        trace = sanitize_fn(turn.get("trace"), turn)
        turn["trace"] = trace
        return {
            "turn_id": str(turn.get("id") or ""),
            "chat_id": str(turn.get("chat_id") or ""),
            "owner_code": owner,
            "user_preview": redact_secrets(str(turn.get("user") or "")).replace("\n", " ").strip()[:60],
            "created_at": str(turn.get("created_at") or ""),
            "replied_at": str(turn.get("replied_at") or ""),
            **trace,
        }

    def _record_turn_trace(self, turn: dict) -> dict:
        owner = self.normalize_owner(
            turn.get("owner_code") or (self.chat_owner(turn["chat_id"]) if turn.get("chat_id") else None)
        )
        entry = self._trace_ring_entry(turn, owner)
        tid = entry["turn_id"]
        buf = self._turn_traces.setdefault(owner, deque(maxlen=16))
        if tid and any(it.get("turn_id") == tid for it in buf):
            buf = deque((it for it in buf if it.get("turn_id") != tid), maxlen=16)
            self._turn_traces[owner] = buf
        buf.append(entry)
        return turn["trace"]

    def recent_turn_traces(self, owner_code=None, limit: int = 16) -> list[dict]:
        owner = self.normalize_owner(owner_code)
        lim = max(1, min(16, int(limit or 16)))
        buf = self._turn_traces.get(owner)
        if not buf:
            with self._db_lock:
                rows = self.db.execute(
                    "SELECT t.id, t.chat_id, t.doc FROM turns t JOIN chats c ON c.id = t.chat_id "
                    "WHERE COALESCE(c.owner_code, 'MOSS')=? AND json_extract(t.doc, '$.status')='replied' "
                    "ORDER BY t.rowid DESC LIMIT 16",
                    (owner,),
                ).fetchall()
            buf = deque(maxlen=16)
            for tid, cid, raw_doc in reversed(rows):
                try:
                    doc = json.loads(raw_doc)
                    doc.setdefault("id", tid)
                    doc.setdefault("chat_id", cid)
                    buf.append(self._trace_ring_entry(doc, owner))
                except (TypeError, json.JSONDecodeError):
                    continue
            self._turn_traces[owner] = buf
        return list(reversed(buf))[:lim]

    def _recover(self):
        recover_event_fn = _core_symbol("recover_event", recover_event)
        recover_file_fn = _core_symbol("recover_file", recover_file)
        now_fn = _core_symbol("now", now)
        for row in self.db.execute(
            "SELECT doc FROM turns WHERE json_extract(doc,'$.status') IN ('thinking','saving','delegated')"
        ).fetchall():
            turn = json.loads(row[0])
            status = turn["status"]
            if status == "delegated":
                self.delegations.recover_turn(turn)
            elif status == "thinking":
                self._update(turn, status="error", error="上次生成回答时进程已结束，可以重新发送。")
            elif status == "saving":
                approved = turn.get("desktop_confirmation") or {}
                if approved.get("action") == CONTACT_HANDOFF_ACTION:
                    result = self.jev_handoffs.recover_contact(turn)
                    if result is None:
                        self._update(turn, status="pending", approved_at=None, tool_started_at=None)
                    else:
                        self._finish_jev_contact(turn, result)
                    continue
                if approved.get("action") in CALENDAR_CONFIRMATIONS:
                    try:
                        receipt = recover_event_fn(self.db, turn["id"], approved["snapshot"])
                    except (ValueError, sqlite3.Error):
                        self._update(turn, status="error", error="上次退出后无法核实这条日程，请先查看本机日程。")
                    else:
                        if receipt is None:
                            self._update(turn, status="pending", error=None, approved_at=None, tool_started_at=None)
                        else:
                            self._finish_calendar_event(turn, receipt, recovered=True)
                    continue
                if approved.get("action") == "organize_file":
                    try:
                        receipt = recover_file_fn(approved["snapshot"])
                    except ValueError:
                        receipt = {"status": "unknown"}
                    if receipt["status"] == "not_moved":
                        if receipt.get("requires_new_preview"):
                            self._update(
                                turn,
                                status="error",
                                file_move_receipt=receipt,
                                error="已核对文件仍在原位，分类目录已变化。请重新查看整理预览。",
                            )
                        else:
                            self._update(
                                turn,
                                status="pending",
                                approved_at=None,
                                tool_started_at=None,
                                error="已核对文件仍在原位。确认后继续归类。",
                            )
                    else:
                        self._finish_file_organization(turn, receipt, recovered=True)
                    continue
                if approved:
                    self._update(turn, status="error", error="服务在等待 Windows 回执时退出。请先核对电脑或回收站的状态。")
                    continue
                path = self.drafts / f"{turn['id']}.txt"
                try:
                    path.with_suffix(".part").unlink(missing_ok=True)
                    receipt = self._receipt(turn)
                except FileNotFoundError as error:
                    if turn.get("verify_only") or turn["receipt"]:
                        self._defer_draft(turn, path, error)
                    else:
                        self._update(turn, status="pending", approved_at=None, tool_started_at=None)
                except OSError as error:
                    self._defer_draft(turn, path, error)
                except ValueError as error:
                    self._update(turn, status="error", receipt=None, error=str(error))
                else:
                    self._update(turn, status="saved", receipt=receipt, receipt_at=turn["receipt_at"] or now_fn())

    def _history(self, current, memory_bytes=0):
        requests_draft_fn = _core_symbol("requests_draft", None)
        summarize_fn = _core_symbol("summarize_omitted_turns", summarize_omitted_turns)
        text = current["user"]
        ignore_memory = ignore_personal_memory(text)
        scoped_person = other_person_query(text)
        local_ctx = int(os.environ.get("MOSS_LOCAL_CTX_SIZE", "16384") or 16384)
        history_budget = (5600 if local_ctx >= 12288 else 2750) if self.model_id == "local" else 9000
        budget = max(0, history_budget - len(text.encode("utf-8")) - memory_bytes)
        recent_turns = self._recent_turns(current["chat_id"], before=current["id"])

        def load_memory_versions():
            owner = self.chat_owner(current["chat_id"]) if current.get("chat_id") else self.DEFAULT_OWNER
            return memory_versions(self.list_memories(owner))

        return assemble_history_messages(
            text, recent_turns, budget, allow_memory=not (ignore_memory or scoped_person),
            load_memory_versions=load_memory_versions, requests_draft_fn=requests_draft_fn, summarize_fn=summarize_fn,
        )
