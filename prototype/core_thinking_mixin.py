"""Thinking-stage telemetry, turn emotion tagging & cancellation helpers for Moss."""
from __future__ import annotations

from datetime import datetime
from time import perf_counter

from cognitive_utils import redact_secrets
from emotion_tags import analyze_turn_emotion, strip_emotion_markup
from memory_store import now
from personality import DEFAULT_PERSONALITY

THINKING_PHASES = ("perceive", "memory", "route", "tools", "synthesize", "affect")
_THINKING_PHASE_SET = frozenset(THINKING_PHASES)


class MossCancelToken:
    """Lightweight per-turn cancellation token with lazy pydantic_ai bridge."""

    def __init__(self):
        self.cancelled = False
        self._bridge = None

    def cancel(self):
        self.cancelled = True
        if self._bridge is not None:
            self._bridge.cancel()

    def as_pydantic(self):
        if self._bridge is None:
            from pydantic_ai import CancellationToken

            self._bridge = CancellationToken()
            if self.cancelled:
                self._bridge.cancel()
        return self._bridge


class CoreThinkingMixin:
    """Cohesive 6-stage thinking telemetry and 18-emotion turn tagging mixin for Moss."""

    def _apply_turn_emotion(self, turn: dict) -> None:
        status = str(turn.get("status") or "")
        if status not in ("replied", "error"):
            return
        raw_reply = turn.get("reply")
        explicit_tag = None
        if isinstance(raw_reply, str) and raw_reply:
            clean_reply, explicit_tag = strip_emotion_markup(raw_reply)
            if explicit_tag is not None and clean_reply.strip():
                turn["reply"] = clean_reply
        tools: list[str] = [t for t in (turn.get("holo_tools") or ()) if isinstance(t, str) and t]
        for tr in turn.get("tool_trace") or ():
            if isinstance(tr, dict) and tr.get("name"):
                tools.append(str(tr["name"]))
        body_text = (
            str(turn.get("error") or turn.get("reply") or "")
            if status == "error"
            else str(turn.get("reply") or turn.get("error") or "")
        )
        turn["emotion"] = analyze_turn_emotion(
            str(turn.get("user") or ""),
            body_text,
            personality_id=str(turn.get("personality_id") or getattr(self, "personality_id", None) or DEFAULT_PERSONALITY),
            source=str(turn.get("source") or ""),
            status=status,
            tools=tools,
            existing_tag=explicit_tag,
        )

    def _set_thinking_stage(
        self, turn_id, phase: str, *, detail: str = "", route: str = "", model: str = "",
        memory_hits: int = 0, active_tools=None, owner_code=None, notify: bool = True,
    ) -> dict | None:
        if not turn_id:
            return None
        tid = str(turn_id)
        norm_phase = str(phase or "").strip().lower()
        if norm_phase not in _THINKING_PHASE_SET:
            norm_phase = "perceive"
        prev = self._thinking_stages.get(tid)
        if prev is not None:
            owner, chat_id = (self.normalize_owner(owner_code) if owner_code else prev["owner"]), prev["chat_id"]
            started_at, started_mono = prev["started_at"], prev["started_mono"]
            base_route, base_model, base_mem, base_tools = prev["route"], prev["model"], prev["memory_hits"], prev["active_tools"]
        else:
            chat_id = turn_mid = turn_model = ""
            eph = self._ephemeral_turns.get(tid)
            if isinstance(eph, dict):
                chat_id = str(eph.get("chat_id") or "")
                turn_mid = str(eph.get("effective_model_id") or eph.get("model_id") or "")
                turn_model = str(eph.get("model") or "")
                owner_code = owner_code or eph.get("owner_code")
            else:
                with self._db_lock:
                    row = self.db.execute(
                        "SELECT chat_id, json_extract(doc,'$.model_id'), json_extract(doc,'$.model') FROM turns WHERE id=?",
                        (tid,),
                    ).fetchone()
                if row:
                    chat_id, turn_mid, turn_model = str(row[0] or ""), str(row[1] or ""), str(row[2] or "")
            owner = (
                self.normalize_owner(owner_code)
                if owner_code
                else (self.chat_owner(chat_id) if chat_id else None) or self.DEFAULT_OWNER
            )
            started_at, started_mono = now(), perf_counter()
            base_route = "local" if (turn_mid or self.model_id) == "local" else "cloud"
            base_model, base_mem, base_tools = (turn_model or self.model_name or ""), 0, []
        clean_route = redact_secrets(str(route or base_route)).replace("\n", " ").strip()[:24]
        clean_model = redact_secrets(str(model or base_model)).replace("\n", " ").strip()[:64]
        clean_detail = redact_secrets(str(detail or "")).replace("\n", " ").strip()[:80]
        clean_tools = list(base_tools) if active_tools is None else [
            redact_secrets(str(x)).replace("\n", " ").strip()[:40] for x in dict.fromkeys(active_tools) if x
        ][:8]
        mem_val = max(0, int(memory_hits)) if isinstance(memory_hits, (int, float)) and memory_hits > 0 else base_mem
        entry = {
            "turn_id": tid, "owner": owner, "chat_id": chat_id, "phase": norm_phase,
            "started_at": started_at, "started_mono": started_mono, "updated_at": now(),
            "route": clean_route, "model": clean_model, "active_tools": clean_tools,
            "memory_hits": mem_val, "detail": clean_detail,
        }
        changed = prev is None or any(
            prev[k] != entry[k] for k in ("phase", "detail", "route", "model", "active_tools", "memory_hits")
        )
        self._thinking_stages[tid] = entry
        if notify and changed:
            self._notify(owner)
        return {
            "turn_id": tid, "phase": norm_phase, "started_at": started_at,
            "elapsed_ms": max(0, int(round((perf_counter() - started_mono) * 1000))),
            "route": clean_route, "model": clean_model, "active_tools": list(clean_tools),
            "memory_hits": mem_val, "detail": clean_detail,
        }

    def _clear_thinking_stage(self, turn_id, *, notify: bool = False) -> None:
        removed = self._thinking_stages.pop(str(turn_id), None) if turn_id else None
        if notify and removed:
            self._notify(removed.get("owner"))

    def _project_thinking_stage(self, owner: str, active_doc: dict | None, active_tools: list[dict]) -> dict | None:
        if not isinstance(active_doc, dict) or not active_doc.get("id"):
            return None
        tid = str(active_doc["id"])
        stage = self._thinking_stages.get(tid)
        if stage is not None and stage.get("owner") != owner:
            stage = None
        trace_names = [
            redact_secrets(str(t.get("name") or "")).strip()[:40]
            for t in active_tools
            if isinstance(t, dict) and t.get("name")
        ]
        fp = active_doc.get("failover_provider") if isinstance(active_doc.get("failover_provider"), dict) else None
        if stage is not None:
            return {
                "turn_id": tid, "phase": stage["phase"], "started_at": stage["started_at"],
                "elapsed_ms": max(0, int(round((perf_counter() - stage["started_mono"]) * 1000))),
                "route": "failover" if fp else stage["route"],
                "model": redact_secrets(str(fp.get("model") or stage["model"])).strip()[:64] if fp else stage["model"],
                "active_tools": list(dict.fromkeys([*stage["active_tools"], *trace_names]))[:8],
                "memory_hits": stage["memory_hits"], "detail": stage["detail"],
            }
        has_running = any(isinstance(t, dict) and t.get("status") == "running" for t in active_tools)
        phase = "tools" if has_running else ("synthesize" if str(active_doc.get("partial_reply") or "").strip() else "perceive")
        mid = str(active_doc.get("effective_model_id") or active_doc.get("model_id") or "local")
        started_at, elapsed_ms = str(active_doc.get("created_at") or ""), 0
        if started_at:
            try:
                elapsed_ms = max(0, int(round((datetime.now() - datetime.fromisoformat(started_at)).total_seconds() * 1000)))
            except (ValueError, TypeError):
                elapsed_ms = 0
        return {
            "turn_id": tid, "phase": phase, "started_at": started_at, "elapsed_ms": elapsed_ms,
            "route": "failover" if fp else ("local" if mid == "local" else "cloud"),
            "model": redact_secrets(str((fp.get("model") if fp else active_doc.get("model")) or "")).strip()[:64],
            "active_tools": list(dict.fromkeys(trace_names))[:8],
            "memory_hits": len(active_doc.get("memory_ids") or ()), "detail": "",
        }

    def _turn_thinking_stage(self, turn: dict, *, owner_code=None) -> dict | None:
        if turn.get("status") not in ("thinking", "saving"):
            return None
        tid = str(turn.get("id") or "")
        stage = self._thinking_stages.get(tid) if tid else None
        if stage is not None and owner_code is not None and stage.get("owner") != self.normalize_owner(owner_code):
            stage = None
        if stage is not None:
            return {
                "phase": stage["phase"], "started_at": stage["started_at"], "updated_at": stage["updated_at"],
                "route": stage["route"], "model": stage["model"], "active_tools": list(stage["active_tools"]),
                "memory_hits": stage["memory_hits"], "detail": stage["detail"],
            }
        raw_trace = turn.get("tool_trace") if isinstance(turn.get("tool_trace"), list) else []
        phase = "tools" if any(isinstance(t, dict) and t.get("status") == "running" for t in raw_trace) else (
            "synthesize" if str(turn.get("partial_reply") or "").strip() else "perceive"
        )
        return {"phase": phase, "detail": ""}

    def _sync_thinking_stage_from_update(self, updated: dict, changes: dict) -> None:
        tid = updated.get("id")
        if "tool_trace" in changes or "holo_tools" in changes:
            tr_list = updated.get("tool_trace") if isinstance(updated.get("tool_trace"), list) else []
            running = [str(e.get("name") or "") for e in tr_list if isinstance(e, dict) and e.get("status") == "running" and e.get("name")]
            all_t = list(dict.fromkeys([
                *(str(e.get("name") or "") for e in tr_list if isinstance(e, dict) and e.get("name")),
                *(str(x) for x in (updated.get("holo_tools") or ()) if x),
            ]))[:8]
            if running or all_t:
                self._set_thinking_stage(
                    tid, "tools",
                    detail=f"调用 {running[-1]}" if running else f"完成 {all_t[-1]}",
                    active_tools=running or all_t, notify=False,
                )
        elif "failover_provider" in changes and isinstance(changes["failover_provider"], dict):
            fp = changes["failover_provider"]
            self._set_thinking_stage(
                tid, "route", detail=f"切备 {fp.get('to') or ''}".strip(),
                route="failover", model=str(fp.get("model") or ""), notify=False,
            )
        elif "partial_reply" in changes and str(changes.get("partial_reply") or "").strip():
            self._set_thinking_stage(tid, "synthesize", detail="生成回复", notify=False)
        elif "_rsi_applied_ids" in changes and isinstance(changes["_rsi_applied_ids"], list) and tid in self._thinking_stages:
            self._thinking_stages[tid]["memory_hits"] = max(
                self._thinking_stages[tid]["memory_hits"], len(changes["_rsi_applied_ids"]),
            )

    def _cleanup_thinking_stage(self, turn_id, token) -> None:
        if token.cancelled or self.closing:
            self._clear_thinking_stage(turn_id)
            return
        try:
            if self._get(turn_id).get("status") not in ("thinking", "saving"):
                self._clear_thinking_stage(turn_id)
        except ValueError:
            self._clear_thinking_stage(turn_id)
