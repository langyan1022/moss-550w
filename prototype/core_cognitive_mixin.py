"""Cognitive subsystems mixin for Moss: SAG/memory sync, diagnostics, RSI, scheduled prompts & WebPush."""
from __future__ import annotations

import asyncio
import json
import os
import re
import sqlite3
import sys
from uuid import uuid4

from emotion_timeline import adaptive_affect_prompt_hint, build_emotion_timeline
from mcp_modern import ACTIVE_MCP_BROKER, ACTIVE_MCP_PROGRESS
from memory_store import (
    ignore_personal_memory,
    local_recall_only,
    now,
    other_person_query,
    remove_memory,
    save_memory,
    select_memories,
)
from model_catalog import before_model_request
from rsi_engine import _infer_scope, detect_correction_signal, detect_positive_signal


_DEFAULT_MEMORY_FOREGROUND_SECONDS = 0.75
_DEFAULT_MEMORY_RETRY_SECONDS = 30
_DEFAULT_WINDOW_IMAGE_PROVIDER = "aliyun"


def _core_symbol(name: str, default):
    core_mod = sys.modules.get("core")
    return getattr(core_mod, name, default) if core_mod is not None else default


class _MossCognitiveMixin:
    """Cohesive cognitive telemetry, memory/SAG sync, RSI distillation, scheduled read-only AI & WebPush."""

    SCHEDULED_READONLY_TOOLS = frozenset({
        "get_weather", "get_time", "list_timers", "query_calendar",
        "search_notes", "search_knowledge", "get_situational_briefing",
        "search_user_memory", "get_device_status", "ha_list_devices",
        "list_media_catalog", "get_news_headlines", "web_search",
        "fetch_web_page", "calculate_math", "calculate_date",
        "list_recurring_tasks",
    })
    SCHEDULED_SAFE_SKILL_TOOLS = SCHEDULED_READONLY_TOOLS | frozenset({
        "consolidate_world_model", "render_fui_widget", "play_song", "list_capabilities", "review_self_lessons",
    })

    def sync_note_sag(self, item: dict | None, *, archived: bool = False):
        """Domain SSoT: keep SAG knowledge synced whenever a host note is created/updated/archived."""
        if not item or not item.get("id"):
            return
        try:
            ref = f"note:{item['id']}"
            if archived:
                self.sag.delete_by_source_ref("note", ref)
            else:
                text = str(item.get("text") or "").strip()
                if text:
                    self.sag.upsert_event(content=text, title=text[:40], source="note", source_ref=ref)
        except Exception:
            pass

    def sync_calendar_sag(self, receipt: dict | None):
        """Domain SSoT: keep SAG knowledge synced whenever a host calendar event is created/moved/cancelled."""
        if not receipt or not receipt.get("operation_id"):
            return
        try:
            ref = f"calendar:{receipt['operation_id']}"
            if receipt.get("action") == "calendar_cancel":
                self.sag.delete_by_source_ref("calendar", ref)
            else:
                title = str(receipt.get("title") or "日程").strip()
                slot_str = str(receipt.get("slot") or "").strip()[:64]
                self.sag.upsert_event(
                    content=f"本机日程：{title}，时间 {slot_str}" if slot_str else f"本机日程：{title}",
                    title=f"日程 {title[:36]}",
                    source="calendar",
                    source_ref=ref,
                    pointer_ref=ref,
                )
        except Exception as exc:
            self.sag._log(f"sync_calendar_sag failed: {exc}", level="warn")

    def cascade_forget_memory(self, mem_id: str, mem_text: str = "", extra_keyword: str = "", *, owner_code: str = "MOSS"):
        """Cascade memory removal/supersession to SAG events, distilled profile traits, and stale episodes."""
        owner = self.normalize_owner(owner_code)
        try:
            self.sag.delete_by_source_ref("memory", f"memory:{mem_id}", owner_code=owner)
        except Exception as exc:
            self.sag._log(f"cascade_forget_memory sag cleanup failed ({mem_id}): {exc}", level="warn")
        try:
            if getattr(self, "soul", None) is not None:
                needles = [n.casefold() for n in (mem_text, extra_keyword) if n and len(n.strip()) >= 2]
                if needles:
                    for tr in self.soul.list_profile(limit=48, owner_code=owner):
                        if tr.get("source") == "distill":
                            t_blob = f"{tr['key']} {tr['value']}".casefold()
                            if any(
                                n in t_blob or (len(tr["value"]) >= 2 and tr["value"].casefold() in " ".join(needles))
                                for n in needles
                            ):
                                self.soul.delete_profile(tr["key"], owner_code=owner)
                    for needle in needles:
                        self.soul.invalidate_episodes_matching(needle, owner_code=owner)
                self.soul.sync_memories_to_sag_and_profile(owner_code=owner)
        except Exception as exc:
            self.sag._log(f"cascade_forget_memory soul cleanup failed ({mem_id}): {exc}", level="warn")

    def _index_failed(self, reason):
        retry_seconds = _core_symbol("MEMORY_RETRY_SECONDS", _DEFAULT_MEMORY_RETRY_SECONDS)
        self.index.error = reason
        self._indexed_memories = None
        self._index_retry_after = asyncio.get_running_loop().time() + retry_seconds
        self._publish_index_status()

    def _publish_index_status(self):
        if self.index.error != self._published_index_error:
            with self.db:
                self.db.execute("UPDATE state SET revision=revision+1 WHERE id=1")
            self._notify()

    async def _sync_index_worker(self, owner_code: str = "MOSS"):
        owner = self.normalize_owner(owner_code)
        if owner != self.DEFAULT_OWNER:
            try:
                await self.index.request("sync", lambda o=owner: self.list_memories(o), owner_code=owner)
            except ValueError as exc:
                self._index_failed(str(exc))
            return
        while not self.closing:
            snapshot = tuple((item["id"], item["text"]) for item in self.list_memories())
            try:
                await self.index.request("sync", self.list_memories)
            except ValueError as exc:
                self._index_failed(str(exc))
                return
            self._indexed_memories = snapshot
            self._index_retry_after = 0
            self._publish_index_status()
            if snapshot == tuple((item["id"], item["text"]) for item in self.list_memories()):
                return

    async def _sync_index(self, *, foreground=True, owner_code=None):
        if not self.index or asyncio.get_running_loop().time() < self._index_retry_after:
            return
        fg_seconds = _core_symbol("MEMORY_FOREGROUND_SECONDS", _DEFAULT_MEMORY_FOREGROUND_SECONDS)
        owner = self.normalize_owner(owner_code)
        if owner != self.DEFAULT_OWNER:
            job = self._owner_index_sync_jobs.get(owner)
            if job is None or job.done():
                job = asyncio.create_task(self._sync_index_worker(owner))
                self._owner_index_sync_jobs[owner] = job
            if foreground:
                completed, _ = await asyncio.wait({job}, timeout=fg_seconds)
                if not completed:
                    self._index_failed("本机语义索引同步较慢，已保存到本地记忆。")
            return
        if self._index_sync_job is None or self._index_sync_job.done():
            self._index_sync_job = asyncio.create_task(self._sync_index_worker())
        if foreground:
            completed, _ = await asyncio.wait({self._index_sync_job}, timeout=fg_seconds)
            if not completed:
                self._index_failed("本机语义索引同步较慢，已保存到本地记忆。")

    async def remember(self, text, *, owner_code=None):
        owner = self.normalize_owner(owner_code)
        before_map = {m["id"]: m["text"] for m in self.list_memories(owner)}
        with self._db_lock, self.db:
            key, change = save_memory(self.db, text, source="panel", owner_code=owner)
            if change != "unchanged":
                self.db.execute("UPDATE state SET revision=revision+1 WHERE id=1")
        if change != "unchanged":
            if change == "updated" and key in before_map and before_map[key] != text:
                self.cascade_forget_memory(key, before_map[key], owner_code=owner)
            try:
                self.soul.sync_memories_to_sag_and_profile(owner_code=owner)
            except Exception:
                pass
            self._notify(owner)
        await self._sync_index(owner_code=owner)
        return key

    async def _relevant_memories(self, question, *, owner_code=None):
        if ignore_personal_memory(question):
            return []
        owner = self.normalize_owner(owner_code)
        items = self.list_memories(owner)
        related = select_memories(question, items)
        owner_job = self._index_sync_job if owner == self.DEFAULT_OWNER else self._owner_index_sync_jobs.get(owner)
        if (
            not self.index
            or asyncio.get_running_loop().time() < self._index_retry_after
            or (owner_job is not None and not owner_job.done())
        ):
            return related
        snapshot = tuple((item["id"], item["text"]) for item in items)
        personal = re.search(r"我的|我(?:平时|通常|以前|习惯|偏好|喜欢)|替我|按我|记得|记忆|之前说过|上次", question)
        fg_seconds = _core_symbol("MEMORY_FOREGROUND_SECONDS", _DEFAULT_MEMORY_FOREGROUND_SECONDS)
        if not local_recall_only(question) and items and (related or personal):
            try:
                async with asyncio.timeout(fg_seconds):
                    if owner == self.DEFAULT_OWNER:
                        selected = await self.index.select(question, self.list_memories)
                    else:
                        selected = await self.index.select(
                            question, lambda o=owner: self.list_memories(o), owner_code=owner
                        )
            except (TimeoutError, ValueError) as exc:
                self._index_failed(str(exc) or "本机语义检索响应较慢，本轮已使用本地记忆。")
                return select_memories(question, self.list_memories(owner))
            if owner == self.DEFAULT_OWNER:
                self._indexed_memories = snapshot
            self._publish_index_status()
            return selected
        if owner == self.DEFAULT_OWNER and self._indexed_memories != snapshot:
            await self._sync_index(foreground=False, owner_code=owner)
        return related

    async def forget(self, key, *, owner_code=None):
        owner = self.normalize_owner(owner_code)
        with self._db_lock, self.db:
            prev_row = self.db.execute(
                "SELECT text FROM memories WHERE id=? AND COALESCE(owner_code,'MOSS')=?", (key, owner)
            ).fetchone()
            prev_text = prev_row[0] if prev_row else ""
            remove_memory(self.db, key, owner_code=owner)
            self.db.execute("UPDATE state SET revision=revision+1 WHERE id=1")
        self.cascade_forget_memory(key, prev_text, owner_code=owner)
        self._notify(owner)
        await self._sync_index(owner_code=owner)
        return key

    def self_diagnostics(self, owner_code=None) -> dict:
        """Real-time self-perception snapshot of brain model, provider health, memory/learning, and subsystems."""
        owner = self.normalize_owner(owner_code)
        is_host = owner == self.DEFAULT_OWNER
        mems = self.list_memories(owner)
        backups = [pid for pid, _, _ in self.failover_candidates() if not self.provider_health.is_cooling(pid)]
        vision_provider = _core_symbol("WINDOW_IMAGE_PROVIDER", _DEFAULT_WINDOW_IMAGE_PROVIDER)
        try:
            om_cfg = self.online_music.public_config()
            om_active = bool(self.online_music.is_active())
            om_isolated = bool(self.online_music.is_isolated())
            om_sources = [
                k for k in ("navidrome", "audius", "archive", "radiobrowser", "jamendo")
                if (om_cfg.get(k) or {}).get("enabled", True if k in {"audius", "archive", "radiobrowser"} else False)
            ]
        except Exception:
            om_active, om_isolated, om_sources = False, False, []
        try:
            iot_snap = self.iot.status_snapshot()
            iot_cfg = iot_snap.get("config") or {}
            ha_live = bool(
                iot_cfg.get("ha_mode") == "live"
                and iot_cfg.get("ha_enabled")
                and str(iot_cfg.get("ha_url") or "").strip()
                and iot_cfg.get("ha_token_configured")
            )
            ha_mode = "live" if ha_live else "dry_run"
        except Exception:
            ha_mode = "unknown"
        diag = {
            "identity": {
                "unit": "MOSS-550W",
                "owner_code": owner,
                "is_host": is_host,
                "personality_id": self.owner_personality(owner),
            },
            "brain": {
                "active_provider": self.model_id,
                "active_model": self.model_name,
                "provider_available": bool(self.model_available(self.model_id)),
                "vision_available": bool(self.model_available(vision_provider)),
                "healthy_backups": backups,
                "local_cloud_cascade": self.local_cloud_cascade_enabled(),
                "local_ctx_size": int(os.environ.get("MOSS_LOCAL_CTX_SIZE", "16384") or 16384),
                "mcp_elicitations": self.mcp_broker.list_pending() if owner == self.DEFAULT_OWNER else [],
                "mcp_tasks": self.mcp_progress.snapshot()[:4] if owner == self.DEFAULT_OWNER else [],
                "provider_health": self.provider_health.snapshot(),
                "memory_backend": "mem0" if self.index else "sqlite_hybrid",
                "memory_index_error": self.index.error if self.index else None,
            },
            "subsystems": {
                "online_music_active": om_active,
                "online_music_isolated": om_isolated,
                "online_music_sources": om_sources,
                "home_assistant_mode": ha_mode,
                "proactive_enabled": bool(self.pulse.config.get("enabled", True)),
                "proactive_dnd": bool(self.pulse.config.get("dnd", False)),
                "proactive_quiet_night": bool(self.pulse.config.get("auto_quiet_night", True)),
            },
        }
        if is_host:
            rsi_snap = self.rsi.status_snapshot()
            sag_snap = self.sag.status_snapshot()
            soul_stats = self.soul.snapshot()["stats"]
            wm_snap = self.consolidator.latest_snapshot()
            notes_res = self.notes.page("", archived=False, before=0, limit=50)
            diag["cognition"] = {
                "memories": len(mems),
                "soul_traits": soul_stats.get("profile_count", 0),
                "soul_beliefs": soul_stats.get("active_beliefs", 0),
                "rsi_active_lessons": rsi_snap["active_count"],
                "rsi_retired_lessons": rsi_snap["retired_count"],
                "rsi_dpo_episodes": rsi_snap["dpo_export_count"],
                "sag_events": sag_snap["event_count"],
                "sag_entities": sag_snap["entity_count"],
                "world_model_gen": (wm_snap or {}).get("generation_id", 0),
                "open_notes": len(notes_res.get("items") or []),
                "open_timers": len(self.timers.snapshot()),
                "skills": len(self.jobs.list_skills()),
                "routines": len(self.routines.list_tasks()),
            }
        else:
            chats_cnt = self.db.execute(
                "SELECT COUNT(*) FROM chats WHERE COALESCE(owner_code,'MOSS')=?",
                (owner,),
            ).fetchone()[0]
            diag["cognition"] = {
                "memories": len(mems),
                "chats": chats_cnt,
                "isolation_mode": "operator_scoped",
            }
        return diag

    def _observe_rsi_feedback(self, previous_turns, text, *, owner_code: str | None = None):
        if not previous_turns:
            return
        own = self.normalize_owner(owner_code)
        prev = previous_turns[-1]
        sig = detect_correction_signal(text, prev)
        pos = False if sig else detect_positive_signal(text)
        if sig:
            fb_scope = _infer_scope(f"{text} {prev.get('user') or ''}")
            last_applied = prev.get("_rsi_applied_ids") or []
            if last_applied:
                self.rsi.record_credit(last_applied, corrected=True, feedback_scope=fb_scope, positive=False, owner_code=own)
                return
            for back in reversed(previous_turns[-4:-1]):
                applied = back.get("_rsi_applied_ids") or []
                if applied:
                    back_scope = _infer_scope(str(back.get("user") or ""))
                    if back_scope == fb_scope or back_scope == "fact":
                        self.rsi.record_credit(applied, corrected=True, feedback_scope=fb_scope, positive=False, owner_code=own)
                        return
        applied = prev.get("_rsi_applied_ids") or []
        if applied:
            self.rsi.record_credit(
                applied,
                corrected=False,
                feedback_scope=None,
                positive=pos,
                prev_user_text=(prev.get("user") or ""),
                owner_code=own,
            )

    def _schedule_rsi_learning(self, finished_turn):
        if self.closing or not finished_turn:
            return
        own = finished_turn.get("owner_code") or (
            self.chat_owner(finished_turn.get("chat_id") or "") or self.DEFAULT_OWNER
        )
        own = self.normalize_owner(own)
        try:
            u_txt = finished_turn.get("user", "")
            src = finished_turn.get("source") or ""
            skip_src = src in {"timer", "jev", "window_question", "window_image", "narration"}
            if (
                finished_turn.get("status") == "replied"
                and not skip_src
                and u_txt
                and not ignore_personal_memory(u_txt)
                and not other_person_query(u_txt)
            ):
                clean_u = re.sub(r"\n?【附件《[^》\n]+》已解析[\s\S]*$", "", u_txt).strip()
                if clean_u:
                    distill_row = {**finished_turn, "user": clean_u}
                    self.soul.distill_turns([distill_row], owner_code=own)
        except Exception as exc:
            self.sag._log(f"soul distill failed: {exc}", level="warn")
        if "record_self_lesson" in (finished_turn.get("holo_tools") or ()):
            return
        recent = self._recent_turns(finished_turn["chat_id"], before=finished_turn["id"])
        try:
            prev = next(recent, None)
        finally:
            recent.close()
        sig = detect_correction_signal(finished_turn.get("user", ""), prev)
        if not sig:
            return
        if self._rsi_job and not self._rsi_job.done():
            self._rsi_pending_args = (prev, finished_turn, sig, own)
            return
        self._rsi_job = asyncio.create_task(self._run_rsi_distill(prev, finished_turn, sig, own))

    async def _run_rsi_distill(self, prev_turn, finished_turn, sig, owner_code="MOSS"):
        before_model_request.set(None)
        pending = (prev_turn, finished_turn, sig, owner_code)
        while pending is not None and not self.closing:
            prev_t, fin_t, cur_sig, own = pending
            self._rsi_pending_args = None
            async with self._rsi_lock:
                try:
                    use_cloud = self.model_id != "local" and self.model_available(self.model_id)
                    client = self.model_client() if use_cloud else None
                    model_name = self.model_name if use_cloud else ""
                    await self.rsi.distill_with_critic(
                        user_correction=fin_t.get("user", ""),
                        prev_turn=prev_t,
                        current_turn=fin_t,
                        signal_type=cur_sig,
                        client=client,
                        model_name=model_name,
                        chat_id=fin_t.get("chat_id", ""),
                        counterfactual=True,
                        owner_code=own,
                    )
                    self.soul.graduate_beliefs_from_rsi(owner_code=own)
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    self.rsi._log(f"RSI distill error ({own}): {exc}", level="warn")
            pending = self._rsi_pending_args

    async def run_rsi_cycle(self, trigger="manual", *, owner_code: str = "MOSS"):
        own = self.normalize_owner(owner_code)
        async with self._rsi_lock:
            rows = self.db.execute(
                "SELECT t.id, t.doc, t.chat_id FROM turns t LEFT JOIN chats c ON c.id = t.chat_id "
                "WHERE COALESCE(c.owner_code, 'MOSS')=? ORDER BY t.rowid DESC LIMIT 40",
                (own,),
            ).fetchall()
            turns = []
            for tid, raw_doc, cid in reversed(rows):
                try:
                    doc = json.loads(raw_doc)
                    doc.setdefault("id", tid)
                    doc.setdefault("chat_id", cid or "")
                    turns.append(doc)
                except (TypeError, json.JSONDecodeError):
                    continue
            use_cloud = self.model_id != "local" and self.model_available(self.model_id)
            client = self.model_client() if use_cloud else None
            model_name = self.model_name if use_cloud else ""
            return await self.rsi.run_iteration_cycle(
                turns,
                trigger=trigger,
                client=client,
                model_name=model_name,
                chat_id=self.active_chat_for(own),
                owner_code=own,
            )

    def _load_owner_emotion_turns(self, owner: str, *, chat_id: str | None = None, limit: int = 24) -> list[dict]:
        with self._db_lock:
            if chat_id:
                rows = self.db.execute(
                    "SELECT t.id, t.doc FROM turns t JOIN chats c ON c.id = t.chat_id "
                    "WHERE t.chat_id=? AND COALESCE(c.owner_code, 'MOSS')=? "
                    "AND json_extract(t.doc, '$.status') IN ('replied', 'error') "
                    "ORDER BY t.rowid DESC LIMIT ?",
                    (chat_id, owner, limit),
                ).fetchall()
            else:
                rows = self.db.execute(
                    "SELECT t.id, t.doc FROM turns t JOIN chats c ON c.id = t.chat_id "
                    "WHERE COALESCE(c.owner_code, 'MOSS')=? "
                    "AND json_extract(t.doc, '$.status') IN ('replied', 'error') "
                    "ORDER BY t.rowid DESC LIMIT ?",
                    (owner, limit),
                ).fetchall()
        turns: list[dict] = []
        for tid, raw_doc in reversed(rows):
            try:
                doc = json.loads(raw_doc)
                if isinstance(doc, dict):
                    doc.setdefault("id", tid)
                    turns.append(doc)
            except (TypeError, json.JSONDecodeError):
                continue
        return turns

    def emotion_timeline_snapshot(
        self,
        *,
        owner_code: str | None = None,
        chat_id: str | None = None,
        limit: int = 24,
    ) -> dict:
        """Build an owner-isolated, secret-free emotion timeline snapshot for Brain Deck."""
        owner = self.normalize_owner(owner_code)
        lim = max(1, min(60, int(limit or 24)))
        target_chat = str(chat_id or "").strip() or None
        if target_chat:
            self.require_chat_owner(target_chat, owner)
        turns = self._load_owner_emotion_turns(owner, chat_id=target_chat, limit=lim)
        return {
            "owner_code": owner,
            "chat_id": target_chat or "",
            **build_emotion_timeline(turns, limit=lim),
        }

    def _affective_streak_hint(self, chat_id: str | None = None, owner_code: str | None = None) -> str:
        """Return a lightweight adaptive empathy coaching hint when trailing stress_streak >= 2."""
        try:
            owner = self.normalize_owner(owner_code)
            target_chat = str(chat_id or "").strip() or None
            turns = self._load_owner_emotion_turns(owner, chat_id=target_chat, limit=6)
            return adaptive_affect_prompt_hint(turns)
        except Exception:
            return ""

    async def ask_scheduled_prompt(
        self,
        prompt_text: str,
        *,
        owner_code: str = "MOSS",
        extra_allowed_tools: set[str] | list[str] | tuple[str, ...] | None = None,
    ) -> dict:
        """Run an isolated background read-only reasoning turn for scheduled AI prompts."""
        clean_prompt = str(prompt_text or "").strip()[:800]
        if not clean_prompt:
            return {"reply": "", "tools": [], "owner_code": self.normalize_owner(owner_code)}
        owner = self.normalize_owner(owner_code)
        eff_tools = set(self.SCHEDULED_READONLY_TOOLS)
        if extra_allowed_tools:
            eff_tools |= {t for t in extra_allowed_tools if t in self.SCHEDULED_SAFE_SKILL_TOOLS}
        tid = f"sched_{uuid4().hex[:12]}"
        turn = {
            "id": tid,
            "chat_id": f"__sched_{owner.lower()}__",
            "user": clean_prompt,
            "status": "thinking",
            "created_at": now(),
            "model_id": self.model_id,
            "model": self.model_name,
            "personality_id": self.owner_personality(owner),
            "owner_code": owner,
            "_scheduled_readonly": True,
            "holo_tools": [],
        }
        self._ephemeral_turns[tid] = turn
        token_cls = _core_symbol("MossCancelToken", None)
        if token_cls is None:
            from core import MossCancelToken as token_cls
        token = token_cls()
        # Dynamically resolve core.holo_answer so unittest.mock.patch("core.holo_answer", ...) always applies.
        holo_fn = _core_symbol("holo_answer", None)
        if holo_fn is None:
            import assistant_brain as _ab

            holo_fn = _ab.answer
        affect_hint = self._affective_streak_hint(None, owner)
        sched_instructions = (
            "（当前为后台定时 AI 推演任务，仅允许使用只读信息工具并直接给出简洁行动结论；"
            "若为条件巡检且一切正常无需提醒，请仅回复 NO_ALERT。）"
        )
        if affect_hint:
            sched_instructions = f"{sched_instructions}\n{affect_hint}"
        prev_obs = before_model_request.set(None)
        try:
            b_tok = ACTIVE_MCP_BROKER.set(self.mcp_broker)
            p_tok = ACTIVE_MCP_PROGRESS.set(self.mcp_progress)
            try:
                reply = await holo_fn(
                    self,
                    turn,
                    token,
                    history=[],
                    instructions=sched_instructions,
                    allowed_tools=eff_tools,
                )
            finally:
                ACTIVE_MCP_PROGRESS.reset(p_tok)
                ACTIVE_MCP_BROKER.reset(b_tok)
            cur_row = self._get(tid)
            return {
                "reply": str(reply or "").strip(),
                "tools": list(cur_row.get("holo_tools") or ()),
                "owner_code": owner,
            }
        finally:
            before_model_request.reset(prev_obs)
            if hasattr(self, "_clear_thinking_stage"):
                self._clear_thinking_stage(tid)
            self._ephemeral_turns.pop(tid, None)

    def _schedule_webpush(self, alert: dict):
        if self.closing or not isinstance(alert, dict):
            return
        owner = self.normalize_owner(alert.get("owner_code") or self.DEFAULT_OWNER)
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        try:
            if self.webpush.subscription_count(owner_code=owner) <= 0:
                return
        except sqlite3.Error:
            return
        payload = {
            "title": str(alert.get("title") or "MOSS 550W"),
            "body": str(alert.get("body") or ""),
            "kind": str(alert.get("kind") or "pulse"),
            "level": str(alert.get("level") or "info"),
            "alert_id": alert.get("id"),
            "dedup_key": str(alert.get("dedup_key") or ""),
            "owner_code": owner,
            "action_token": self.webpush.sign_action_token(alert["id"], owner_code=owner) if alert.get("id") else "",
            "url": "/mobile",
        }
        task = loop.create_task(self.webpush.send_async(payload, owner_code=owner))
        self._push_tasks.add(task)
        task.add_done_callback(self._push_tasks.discard)
