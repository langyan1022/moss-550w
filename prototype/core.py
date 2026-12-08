import asyncio
from collections import deque
from datetime import datetime, timedelta
import hashlib
from itertools import islice
import json
import os
from pathlib import Path
import re
import sqlite3
from threading import RLock
from time import perf_counter
from urllib.parse import urlsplit
from uuid import UUID, uuid4

from openai import OpenAIError

from memory_store import (
    chat_title, find_memory, install_schema, memory_command,
    now, remove_memory, save_memory,
    check_memory, recall_saved, seat_advice, seat_correction, select_memories,
)
from semantic_memory import LocalMemoryIndex
from personality import DEFAULT_PERSONALITY, PERSONALITIES, valid_personality
from everyday import everyday_reply, readback_source, reading_script, requests_readback
from assistant_brain import answer as holo_answer, weather_retry_intent
from local_overview import LOCAL_CLOCK
from assistant_notes import NoteStore
from assistant_timers import TimerStore, parse_timer
from context_tools import continue_calendar, parse_owner_context, run_context
from directory_tools import DIRECTORY_READ_ACTIONS
from desktop_actions import CONFIRMED_ACTIONS, confirmation, parse_desktop, run_desktop
from execution_guard import PendingActionGuard
from file_organization_apply import apply_file, recover_file
from local_calendar import (
    CALENDAR_CONFIRMATIONS, CALENDAR_MUTATIONS, MUTATION_TITLES, apply_mutation, calendar_event_snapshot,
    calendar_list_reply, calendar_list_window, calendar_reply, create_event, init_calendar, list_events, parse_calendar, prepare_mutation, recover_event,
)
from mcp_modern import ACTIVE_MCP_BROKER, ACTIVE_MCP_PROGRESS, McpElicitationBroker, McpProgressRegistry
from webpush_service import WebPushService
from background_jobs import BackgroundJobManager
from delegated_turn_jobs import DelegatedTurnJobs, identify_delegated_job
from heartbeat_rules import init_schema as init_heartbeat_rules
from iot_bridge import IoTAndHardwareBridge
from proactive_pulse import ProactivePulseEngine
from rsi_engine import RSIEngine
from sag_folder_watcher import KnowledgeFolderWatcher
from sag_knowledge import SAGKnowledgeBase
from screen_companion import init_schema as init_screen_companion
from sleep_consolidator import SleepConsolidator
from soul_memory import SoulEngine
from recurring_tasks import RecurringTaskStore
from music_prefs import MusicPrefsStore, parse_sleep_timer_minutes
from online_bilibili import BilibiliVideoClient
from online_music import OnlineMusicHub, parse_online_music_request, resolve_song_with_chinese_fallback
from window_question import answer_window, window_excerpt
from window_image import WindowImageError, answer_image
from window_read_results import WindowReadResults
from jev_contacts import handoff_alias
from jev_handoff import CONTACT_HANDOFF_ACTION, JevHandoffs
from jev_reply import MISSING as MISSING_REPLY_CONTEXT, parse_reply_request, parse_reply_revision, pasted_reply_request
from media_transport import parse_transport
from media_chat import MediaChat, classify, context_summary, followup_song, media_reference, music_guess, recover_artist_request, track_label, verified_media_answer
from local_media.library import compact
from core_cognitive_mixin import _MossCognitiveMixin
from core_media_mixin import RESUME_READINGS, _MossMediaMixin
from core_routing_mixin import (
    DRAFT_COMMAND,
    MEDIA_TOPIC,
    NO_PLAY,
    PLAY_REQUEST,
    WINDOW_IMAGE_MODEL,
    WINDOW_IMAGE_PROVIDER,
    WRITE_REQUEST,
    DraftWriteDeferred,
    _MossRoutingMixin,
)
from core_state_mixin import (
    ACTIVE,
    HISTORY_FOLLOWUP,
    HISTORY_OMISSION,
    _MossStateMixin,
    _RunSlot,
    history_excerpt,
    memory_instructions,
    memory_versions,
    summarize_omitted_turns,
    valid_memory_versions,
)
from core_thinking_mixin import CoreThinkingMixin, MossCancelToken, THINKING_PHASES, _THINKING_PHASE_SET
from model_catalog import ProviderHealthTracker, before_model_request, profiles, request_json
from mcp_configured import MODEL_INTENT_PROMPT
from voiceprint_gate import VoiceprintGate
from wireframe_catalog import seed_wireframe_knowledge

MEMORY_FOREGROUND_SECONDS = 0.75
MEMORY_RETRY_SECONDS = 30


from draft_runtime import INSTRUCTIONS
DRAFT_ACTION = re.compile(r"(?:保存|存下|存成|存为|存一份|写|拟|创建|新建|生成|做).{0,25}草稿|草稿.{0,15}(?:保存|写入|存下)", re.S)


def requests_draft(text):
    lead = re.split(r"[，,。！!：:\n]", text.strip(), maxsplit=1)[0]
    if re.search(r"怎么|如何|什么是|解释|为什么|别(?:再)?保存|不要保存|不用保存", lead):
        return False
    return bool(DRAFT_COMMAND.match(text.strip()) or DRAFT_ACTION.search(lead)
                or (lead.startswith(("把", "请把", "帮我把")) and DRAFT_ACTION.search(text)))


ACKNOWLEDGEMENTS = {"好", "好的", "好啊", "好呀", "好吧", "行", "行啊", "可以", "可以啊", "嗯", "嗯嗯"}
MEDIA_REFERENCE_WINDOW = timedelta(minutes=2)


def reply_to_music_offer(response, last):
    if not last or last.get("source") != "media" or last["status"] != "replied":
        return None
    media = last.get("media") or {}
    suggested_id = (media.get("suggested") or {}).get("media_id")
    if not suggested_id:
        return None
    if response in {"不用", "不用了", "先不用", "不要", "不了", "算了", "先不听", "不听了"}:
        return {"action": "no_play"}
    if response not in ACKNOWLEDGEMENTS and response not in {"要", "听", "播放吧", "播吧"}:
        return None
    for index, item in enumerate(media.get("items", ()), 1):
        if item.get("media_id") == suggested_id and item.get("kind") == "audio" and item.get("source_kind") in {"local", "nas"}:
            return {"action": "select", "index": index, "play": True, "mode": "track"}
    return None


def is_thanks_turn(turn):
    return (turn["status"] == "replied" and turn.get("source") == "smalltalk"
            and everyday_reply(turn["user"]) == "不客气。")


def media_turn_after_thanks(previous, created_at):
    anchor = next((turn for turn in reversed(previous[:-1]) if not is_thanks_turn(turn)), None)
    if (not anchor or anchor["status"] != "replied" or not anchor.get("media")
            or anchor.get("source") not in {"media", "holo"} or anchor.get("media_declined")):
        return None
    try:
        elapsed = datetime.fromisoformat(created_at) - datetime.fromisoformat(anchor["replied_at"] or anchor["created_at"])
    except (TypeError, ValueError):
        return None
    if timedelta(0) <= elapsed <= MEDIA_REFERENCE_WINDOW:
        return anchor
    return None


class Moss(CoreThinkingMixin, _MossStateMixin, _MossMediaMixin, _MossCognitiveMixin, _MossRoutingMixin):
    DEFAULT_OWNER = "MOSS"

    def __init__(self, data_dir: Path, base_url: str, model: str, write_delay: float = 0, memory_url=None,
                 prefer_cloud=False, start_local=None, draft_model_reply=False, seed_wireframes: bool = False):
        if urlsplit(base_url).hostname not in {"localhost", "127.0.0.1", "::1"}:
            raise ValueError("模型地址需要指向本机")
        if write_delay < 0:
            raise ValueError("写入等待时间不能小于零")
        self.drafts = Path(data_dir).resolve() / "drafts"
        self.drafts.mkdir(parents=True, exist_ok=True)
        self._window_read_results = WindowReadResults()
        self._pending_guard = PendingActionGuard()
        self.db = sqlite3.connect(self.drafts.parent / "session.sqlite3", timeout=5.0, check_same_thread=False)
        self._db_lock = RLock()
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("PRAGMA synchronous=NORMAL")
        self.db.execute("PRAGMA busy_timeout=5000")
        self.db.execute("PRAGMA foreign_keys=ON")
        with self._db_lock:
            try:
                self.db.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            except sqlite3.Error:
                pass
        self.chat_id = install_schema(self.db)
        init_screen_companion(self.db, db_lock=self._db_lock)
        init_heartbeat_rules(self.db, db_lock=self._db_lock)
        self.voiceprint = VoiceprintGate(self.db, db_lock=self._db_lock)
        self.timers = TimerStore(self.db)
        self.notes = NoteStore(self.db)
        self.rsi = RSIEngine(self.db, self.drafts.parent, db_lock=self._db_lock)
        self.sag = SAGKnowledgeBase(self.db, db_lock=self._db_lock)
        if seed_wireframes:
            try:
                seed_wireframe_knowledge(self.sag)
            except Exception as exc:
                self.sag._log(f"wireframe seed skipped: {exc}", level="warn")
        self.sag_folder_watcher = KnowledgeFolderWatcher(
            self.sag, interval_s=float(os.environ.get("MOSS_SAG_WATCH_INTERVAL_S", "60")), owner_code=self.DEFAULT_OWNER,
        )
        self.soul = SoulEngine(self.db, self.sag, db_lock=self._db_lock)
        self.pulse = ProactivePulseEngine(self.db, db_lock=self._db_lock)
        self.consolidator = SleepConsolidator(self.db, self.sag, soul=self.soul, rsi=self.rsi, db_lock=self._db_lock, data_dir=self.drafts.parent)
        self.jobs = BackgroundJobManager(self.db, self.sag, db_lock=self._db_lock, on_alert=self.pulse._emit_alert)
        self.delegations = DelegatedTurnJobs(self)
        self.weather_delegations = self.delegations
        self.iot = IoTAndHardwareBridge(
            self.db, db_lock=self._db_lock, on_alert=self.pulse._emit_alert, on_frame=self._publish_hardware_frame,
        )
        self.routines = RecurringTaskStore(self.db, db_lock=self._db_lock)
        self.music_prefs = MusicPrefsStore(self.db, db_lock=self._db_lock)
        self.online_music = OnlineMusicHub(self.drafts.parent)
        self.bilibili = BilibiliVideoClient(is_isolated=self.online_music.is_isolated)
        self.mcp_broker = McpElicitationBroker(on_change=self._notify)
        self.mcp_progress = McpProgressRegistry(on_change=self._notify)
        self.webpush = WebPushService(self.db, db_lock=self._db_lock)
        self._push_tasks: set[asyncio.Task] = set()
        self.pulse.on_push = self._schedule_webpush
        self._last_activity = perf_counter()
        self._rsi_job = None
        self._rsi_lock = asyncio.Lock()
        self._rsi_pending_args = None
        init_calendar(self.db)
        self.media = MediaChat(self.drafts.parent)
        self._slots: dict[str, _RunSlot] = {self.DEFAULT_OWNER: _RunSlot(self.DEFAULT_OWNER)}
        self._ephemeral_turns: dict[str, dict] = {}
        self._turn_traces: dict[str, deque] = {}
        self._thinking_stages: dict[str, dict] = {}
        self.index = LocalMemoryIndex(memory_url, self.db) if memory_url else None
        self._published_index_error = None
        self._indexed_memories = None
        self._index_retry_after = 0
        self._index_sync_job = None
        self._owner_index_sync_jobs: dict[str, asyncio.Task] = {}
        self.write_delay = write_delay
        self.draft_model_reply = draft_model_reply
        self.closing = False
        self.on_change = None
        self.on_owner_change = None
        self.jev_handoffs = JevHandoffs(self)
        self._recover()
        self.local_base, self.local_model = base_url, model
        self.cloud = profiles()
        self.clients = {}
        self.provider_health = ProviderHealthTracker()
        self.start_local = start_local
        with self._db_lock, self.db:
            self.db.execute("CREATE TABLE IF NOT EXISTS model_selection (id INTEGER PRIMARY KEY CHECK(id=1), provider TEXT NOT NULL)")
            default = next((key for key, profile in self.cloud.items() if prefer_cloud and profile.public()["available"]), "local")
            self.db.execute("INSERT OR IGNORE INTO model_selection VALUES(1,?)", (default,))
            self.db.execute("UPDATE model_selection SET provider='local' WHERE provider IN ('hiroute-auto','hiroute-fixed')")
            self.db.execute("CREATE TABLE IF NOT EXISTS personality_selection (id INTEGER PRIMARY KEY CHECK(id=1), preset TEXT NOT NULL)")
            self.db.execute("INSERT OR IGNORE INTO personality_selection VALUES(1,?)", (DEFAULT_PERSONALITY,))
        self.model_id, = self.db.execute("SELECT provider FROM model_selection WHERE id=1").fetchone()
        raw_preset, = self.db.execute("SELECT preset FROM personality_selection WHERE id=1").fetchone()
        self.personality_id = valid_personality(raw_preset)
        self.agent = None

    def _update(self, turn, pending=None, **changes):
        updated = {**turn, **changes}
        if updated["status"] not in ACTIVE:
            for _k in ("_memory_context", "partial_reply", "partial_emotion", "local_overview_partial", "local_overview_speech_lead", "_local_overview_request", "conversation_replaceable"):
                updated.pop(_k, None)
            self._clear_thinking_stage(updated.get("id"))
        elif updated["status"] in ("thinking", "saving"):
            self._sync_thinking_stage_from_update(updated, changes)
        if updated.get("status") in ("replied", "error") and (
            "emotion" not in updated or any(k in changes for k in ("status", "reply", "error"))
        ):
            self._apply_turn_emotion(updated)
        if updated["id"] in getattr(self, "_ephemeral_turns", ()):
            self._ephemeral_turns[updated["id"]] = updated
            return updated
        if updated.get("status") == "replied":
            self._record_turn_trace(updated)
        with self._db_lock, self.db:
            self.db.execute("UPDATE turns SET doc=? WHERE id=?",
                            (json.dumps(updated, ensure_ascii=False), updated["id"]))
            if pending is not None or updated["status"] not in ACTIVE:
                self.db.execute("UPDATE turns SET pending=? WHERE id=?", (pending, updated["id"]))
            self.db.execute("UPDATE state SET revision=revision+1 WHERE id=1")
        self._notify(self.chat_owner(updated.get("chat_id")) if updated.get("chat_id") else None)
        return updated

    def _pending(self, turn):
        with self._db_lock:
            value, = self.db.execute("SELECT pending FROM turns WHERE id=?", (turn["id"],)).fetchone()
        if not value:
            raise ValueError("缺少待确认的模型会话")
        from draft_runtime import validate_pending_draft

        return validate_pending_draft(value, turn)

    def _receipt(self, turn):
        path = self.drafts / f"{turn['id']}.txt"
        if path.is_symlink():
            raise ValueError("草稿文件已被替换为链接，无法核验")
        data = path.read_bytes()
        if data != turn["preview"].encode("utf-8"):
            raise ValueError("草稿文件与已确认的内容不同")
        return {"text": data.decode("utf-8"), "filename": path.name,
                "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}

    async def message(self, text, chat_id=None, *, _selection=None, player=None, transport_request_id=None, queued_player=None,
                      reply_context_turn=None, reply_context_goal=None, reply_context_request_id=None,
                      window_context=None, image_context=None, voice_acoustics=None, browser_location=None, configured_location=None,
                      owner_code=None, background_weather=False, weather_request_id=None,
                      background_delegate=False, delegate_request_id=None, trusted_loopback=False):
        owner = self.normalize_owner(owner_code)
        target_chat = self.active_chat_for(owner)
        if not isinstance(text, str) or not text.strip() or len(text) > 1200 or len(text.encode("utf-8")) > 2700:
            raise ValueError("请输入一条不超过 1200 个字符、2700 字节的消息")
        if chat_id is not None:
            self.require_chat_owner(chat_id, owner)
            if chat_id != target_chat:
                raise ValueError("当前对话已切换，请检查消息所在的对话后再发送")
        if weather_request_id is not None and not (background_weather and chat_id and isinstance(weather_request_id, str)):
            raise ValueError("天气请求编号需要指定对话并启用后台查询。")
        if delegate_request_id is not None and not (background_delegate and chat_id and isinstance(delegate_request_id, str)):
            raise ValueError("委派请求编号需要指定对话并启用后台查询。")
        if weather_request_id is not None and delegate_request_id is not None and weather_request_id != delegate_request_id:
            raise ValueError("委派请求编号不一致。")
        delegation_req_id = delegate_request_id or weather_request_id
        if delegation_req_id is not None and self.delegations.replay(delegation_req_id, target_chat, text):
            return delegation_req_id
        if reply_context_goal is not None or reply_context_request_id is not None:
            if not chat_id or not reply_context_turn or window_context is not None or image_context is not None:
                raise ValueError("拟回复需要绑定当前对话的来信。")
        if reply_context_goal is not None:
            if not isinstance(reply_context_goal, str):
                raise ValueError("请输入文字形式的回复要求。")
            reply_context_goal = reply_context_goal.strip()
            if len(reply_context_goal) > 500 or len(reply_context_goal.encode("utf-8")) > 1500:
                raise ValueError("回复要求请控制在 500 个字符、1500 字节内。")
        if reply_context_request_id is not None:
            if not isinstance(reply_context_request_id, str) or not re.fullmatch("[0-9a-f]{32}", reply_context_request_id):
                raise ValueError("无效的拟回复操作编号。")
            row = self.db.execute("SELECT doc, chat_id FROM turns WHERE id=?", (reply_context_request_id,)).fetchone()
            if row:
                saved = json.loads(row[0])
                context = saved.get("reply_context") or {}
                if (row[1] != chat_id or saved["user"] != text or context.get("turn_id") != reply_context_turn
                        or context.get("goal", "") != (reply_context_goal or "")):
                    raise ValueError("拟回复操作编号已用于另一份来信或要求。")
                return reply_context_request_id
        if not text.strip(" \t\r\n.。…"):
            return None
        active = self._active_turn(target_chat)
        player_state = player.get("state") if isinstance(player, dict) else None
        transport = parse_transport(text, player_state not in ("idle", None), explicit=active is not None,
                                    stoppable=player_state in ("playing", "buffering") or isinstance(queued_player, dict))
        if active and not (transport and active.get("source") != "media" and not active.get("media_in_flight")
                           and chat_id and isinstance(player, dict) and transport_request_id and all(context is None for context in (
                               _selection, reply_context_turn, reply_context_goal, reply_context_request_id,
                               window_context, image_context, browser_location, configured_location))):
            raise ValueError("请先确认或取消当前请求")
        if active is None:
            await self._await_finishing_slot(owner)
        self._check_idle(allow_running=active is not None, owner_code=owner)
        turn_id = reply_context_request_id or uuid4().hex
        turn = dict(id=turn_id, chat_id=target_chat, user=text, status="thinking", created_at=now(), preview=None,
                    model_id=self.model_id, model=self.model_name, personality_id=self.owner_personality(owner),
                    receipt=None, reply=None, error=None, call_id=None, approved_at=None,
                    tool_started_at=None, receipt_at=None, replied_at=None, receipt_ms=None, reply_ms=None)
        if active:
            return self._record_transport(turn, transport, player, transport_request_id, queued_player)
        if trusted_loopback is True:
            turn["_screen_trusted_loopback"] = True
        if voice_acoustics is not None:
            from voice.asr_acoustics import sanitize_voice_acoustics
            clean_acoustics = sanitize_voice_acoustics(voice_acoustics)
            if clean_acoustics is not None:
                turn["voice_acoustics"] = clean_acoustics
        if image_context is not None:
            source_id, image, (width, height) = image_context
            if source_id != "composer_attach":
                origin = self._get(source_id)
                if (not chat_id or origin.get("chat_id") != chat_id or origin.get("source") != "context"
                        or origin.get("context_action") != "screen_image" or origin.get("status") != "replied"):
                    raise ValueError("请在当前对话重新选择窗口画面。")
            if not self.model_available(WINDOW_IMAGE_PROVIDER):
                raise ValueError("阿里云百炼视觉暂不可用。")
            turn.update(source="window_image", model_id=WINDOW_IMAGE_PROVIDER, model=WINDOW_IMAGE_MODEL,
                        image_context={"turn_id": source_id, "width": width, "height": height})
            with self._db_lock, self.db:
                self._insert_turn(turn)
            self._notify(owner)
            self._start(turn, window_image=image)
            return turn_id
        if window_context is not None:
            if not chat_id or reply_context_turn is not None:
                raise ValueError("请指定窗口文字所属的对话和一种提交方式。")
            excerpt = window_excerpt(self, window_context, chat_id=target_chat)
            turn.update(source="window_question", kernel="holojarvis", window_context={
                "turn_id":window_context["turn_id"], "action":"screen_text", "characters":len(excerpt)})
            with self._db_lock, self.db:
                self._insert_turn(turn)
            self._notify(owner)
            self._start(turn, window_excerpt=excerpt)
            return turn_id
        context_reply = None
        if reply_context_turn is not None:
            incoming = text.removeprefix("帮我回复：“").removesuffix("”").strip()
            if (not chat_id or not isinstance(reply_context_turn, str) or not text.startswith("帮我回复：“")
                    or not text.endswith("”") or not incoming):
                raise ValueError("拟回复需要提供来源和选定的来信。")
            origin = self._get(reply_context_turn)
            if (origin["chat_id"] != target_chat or origin.get("source") != "context" or
                    origin.get("status") != "replied" or origin.get("context_action") not in {"screen_text", "clipboard"}):
                raise ValueError("拟回复来源不属于当前对话的读屏或剪贴板结果。")
            turn["reply_context"] = {"turn_id":reply_context_turn, "action":origin["context_action"]}
            if reply_context_goal:
                turn["reply_context"]["goal"] = reply_context_goal
            context_reply = {"incoming": incoming, "relationship": "未指定", "goal": reply_context_goal or ""}
        recent = self._recent_turns(target_chat)
        previous = list(islice(recent, 4))
        last = previous[0] if previous else None
        reminder_listing = last.get("_reminder_list_rows") if last and last["status"] == "replied" else None
        courtesy_turns = next((index for index, item in enumerate(previous) if not is_thanks_turn(item)), len(previous))
        revision_turns = previous[courtesy_turns:] if courtesy_turns else previous
        jev_anchor = revision_turns[0] if revision_turns else None
        if jev_anchor and jev_anchor.get("source") == "jev" and (jev_anchor.get("jev") or {}).get("original_turn_id"):
            revision_turns.extend(recent)
        recent.close()
        previous.reverse()
        self._last_activity = perf_counter()
        try:
            self.pulse.note_user_activity()
        except Exception:
            pass
        self._observe_rsi_feedback(previous, text, owner_code=owner)
        if courtesy_turns:
            revision_turns.reverse()
        is_host_owner = owner == self.DEFAULT_OWNER
        waiting = (is_host_owner and not _selection and last and last.get("source") == "jev"
                   and (last.get("jev") or {}).get("selector") == "awaiting_message")
        alias = None if (not is_host_owner or _selection or context_reply or waiting) else handoff_alias(text)
        if alias is not None:
            recent = self._recent_turns(target_chat)
            try:
                origin = next((item for item in recent if not (item.get("_jev_contact_request") or is_thanks_turn(item))), None)
            finally:
                recent.close()
            turn.update(source="desktop", _jev_contact_request=True)
            try:
                contact_preview = self.jev_handoffs.prepare_contact(origin, alias)
            except ValueError as error:
                turn.update(status="replied", reply=str(error), replied_at=now())
            else:
                turn.update(status="pending", desktop_confirmation=contact_preview)
            with self._db_lock, self.db:
                self._insert_turn(turn)
            self._notify(owner)
            return turn_id
        drop_reply = bool(waiting and text.strip(" \t\r\n。！!") in {"取消", "取消拟回复", "算了", "不用了", "先不回了"})
        command = None if waiting or context_reply else memory_command(text)
        jev = None if (not is_host_owner or _selection or command or drop_reply) else (
            context_reply or parse_reply_request(text) or parse_reply_revision(text, revision_turns))
        if waiting and not (drop_reply or jev):
            # The next pasted message is correspondence, even when it looks like a desktop command.
            jev = pasted_reply_request(text, last["user"])
        note, note_list_id, note_ids = (None, None, None) if (
            not is_host_owner or _selection or command or jev or drop_reply) else self._note_command(text, last)
        calendar = None if (not is_host_owner or _selection or command or jev or drop_reply or note) else parse_calendar(text)
        if calendar and calendar["action"] in CALENDAR_MUTATIONS:
            recent_calendar = None
            if last and last["status"] == "replied" and last.get("source") == "calendar":
                recent_calendar = last.get("calendar_receipt") or last.get("_calendar_listing_target")
            prepared_cal = prepare_mutation(self.db, calendar, recent_calendar)
            if (
                prepared_cal.get("action") == "calendar_invalid"
                and prepared_cal.get("detail") == "没找到这条本机日程，请核对完整名称和日期。"
                and not recent_calendar
            ):
                # Allow fuzzy / keyword calendar mutations to fall through to Brain tools.
                calendar = None
            else:
                calendar = prepared_cal
        timer = None if (not is_host_owner or _selection or command or jev or drop_reply or note or calendar) else parse_timer(text)
        context = None
        if is_host_owner and not (_selection or command or jev or drop_reply or note or timer or calendar):
            context_turn = next((item for item in reversed(previous) if not is_thanks_turn(item)), None)
            context = await parse_owner_context(
                text, context_turn, nearby_location=configured_location or browser_location,
                trusted_loopback=trusted_loopback,
            )
            if not (context or transport) and last and last.get("_calendar_list_windows") and self._memory_current(last, owner_code=owner):
                calendar, context = continue_calendar(text, last, configured_location=configured_location)
        if context and context["action"] == "local_overview" and reminder_listing is not None:
            context["reminder_listing"] = reminder_listing
        if context and context.get("mode") == "call_status" and context["action"] == "mcp_configured":
            context["match"] = self.db.execute("""
                SELECT turns.id, COALESCE(json_extract(reading.value, '$.reply'), json_extract(turns.doc, '$.reply'))
                FROM turns LEFT JOIN json_each(turns.doc, '$.local_overview') AS reading
                  ON json_extract(reading.value, '$.mcp_receipt')=:receipt
                WHERE turns.chat_id=:chat AND json_extract(turns.doc, '$.status')='replied'
                  AND (reading.value IS NOT NULL OR json_extract(turns.doc, '$.mcp_receipt')=:receipt)
                ORDER BY turns.rowid DESC LIMIT 1
            """, {"chat": target_chat, "receipt": context["receipt"]}).fetchone()
        if context and context["action"] == "system_media" and context["operation"] == "resume_paused":
            context["target"] = self._last_system_media_pause(target_chat)
        desktop = None if (not is_host_owner or _selection or command or jev or drop_reply or note or timer or context or calendar) else parse_desktop(text)
        desktop_confirmation = confirmation(desktop, self.drafts.parent / "desktop-work") if (
            desktop and desktop["action"] in CONFIRMED_ACTIONS) else None
        if calendar and calendar["action"] == "calendar_create":
            desktop_confirmation = {"action": "calendar_create", "title": "新建本机日程",
                                    "detail": calendar["detail"], "snapshot": calendar}
        elif calendar and calendar["action"] in CALENDAR_MUTATIONS:
            action = calendar["action"]
            desktop_confirmation = {"action": action, "title": MUTATION_TITLES[action],
                                    "detail": calendar["detail"], "snapshot": calendar}
        special = jev or note or timer or context or desktop or calendar or drop_reply
        narration = None if _selection or command or special else reading_script(text)
        readback = not (_selection or command or special or narration) and requests_readback(text)
        special = special or narration or readback
        if transport and not (_selection or command or special):
            return self._record_transport(turn, transport, player, transport_request_id, queued_player)
        response = text.strip().rstrip("。！!").strip()
        weather_retry = None if command or special or _selection else weather_retry_intent(last or {}, turn)
        if (background_delegate or background_weather) and chat_id and not (
            command or special or _selection or weather_retry or requests_draft(text)
        ):
            job_spec = identify_delegated_job(text, last, kinds=("weather",))
            if job_spec is not None:
                if delegation_req_id:
                    if self.delegations.replay(delegation_req_id, target_chat, text):
                        return delegation_req_id
                    turn["id"] = delegation_req_id
                self.delegations.start(turn, job_spec)
                return turn["id"]
        acknowledged = bool(not weather_retry and last and last["status"] == "replied" and response in ACKNOWLEDGEMENTS
                            and last.get("source") in {"media", "memory", "acknowledgement"}
                            and not (last.get("media") or {}).get("suggested")
                            and not (last.get("reply") or "").rstrip().endswith(("?", "？")))
        media_context = self._media_context(target_chat)
        media_declined = bool(last and last.get("media_declined"))
        focused = bool(previous and not media_declined
                       and (previous[-1].get("media") or previous[-1].get("media_context_used") or previous[-1].get("source") == "transport"
                       or (media_context and re.fullmatch(r"(?:上|下)一首|第[零一二两三四五六七八九十0-9]+首[。！？?]?", previous[-1]["user"].strip()))
                       or (media_context and track_label(previous[-1]["user"], media_context))))
        media_intent = None
        named = None
        if not (command or acknowledged or special or _selection or weather_retry or LOCAL_CLOCK.fullmatch(text.strip())):
            media_previous = [
                {**item, "media": None, "media_context_used": False}
                if item.get("_music_preference_versions") and not self._memory_current(item, owner_code=owner) else item
                for item in previous
            ]
            after_thanks = bool(last and is_thanks_turn(last))
            courtesy_turn = (media_turn_after_thanks(media_previous, turn["created_at"])
                             if after_thanks and media_context else None)
            audio_origin = courtesy_turn or last
            identified_audio = (audio_origin or {}).get("_identified_audio")
            if identified_audio and (audio_origin["status"] != "replied" or not self._memory_current(audio_origin, owner_code=owner)):
                identified_audio = None
            courteous_reference = None
            if not focused and courtesy_turn and courtesy_turn.get("source") == "media":
                view = courtesy_turn["media"]
                if identified_audio or view.get("suggested") or view.get("show_audio"):
                    courteous_reference = media_reference(text, media_context, focused=True)
            if not (focused or courteous_reference) and media_context and media_context.get("suggested"):
                media_context = {k: v for k, v in media_context.items() if k != "suggested"}
            recovery = recover_artist_request(text, media_previous, target_chat, (media_context or {}).get("browser_playback"))
            direct_turns = (courtesy_turn,) if courtesy_turn and identified_audio else media_previous
            direct_reference = None if media_declined else followup_song(
                text, media_context, direct_turns, player, queued_player, identified_audio=identified_audio)
            online_req = None if (media_declined or NO_PLAY.search(text)) else parse_online_music_request(text)
            media_intent = (direct_reference
                            or recovery or reply_to_music_offer(response, media_previous[-1] if media_previous else None)
                            or music_guess(text, media_previous, media_context)
                            or courteous_reference
                            or online_req
                            or classify(text, media_context, focused=focused))
            if (media_intent is None and focused and isinstance(media_context, dict)
                    and any(it.get("source_kind") == "online" for it in (media_context.get("items") or []))
                    and re.fullmatch(r"(?:(?:换|切|来)(?:一?首|个|一?台)|下[一]?[首台]|上[一]?[首台])[。！？!？]?", text.strip())):
                media_intent = {
                    "action": "select",
                    "cue_navigation": "prev" if "上" in text else "next",
                    "change_track": True,
                    "require_different": True,
                    "play": True,
                    "mode": "track",
                }
            if media_intent and media_intent.get("retried_artist_turn"):
                turn["retried_artist_turn"] = media_intent["retried_artist_turn"]
                media_context = {"browser_playback": (media_context or {}).get("browser_playback")}
            if media_intent and media_intent.get("playback_question") == "current" and player is not None:
                media_intent["player"] = self.page_playback(player, include_audio=True, chat_id=target_chat)
            if (media_intent and media_intent["action"] == "select"
                    and media_intent.get("current") and not media_intent.get("cue_navigation")):
                if identified_audio:
                    media_intent["identified_audio"] = identified_audio
                elif after_thanks and not courtesy_turn:
                    media_intent = {"action": "playback_note", "note": "当前没有可对应的曲目。可以指定歌名或有效序号。"}
            choose_any = (media_intent and media_intent["action"] == "listen" and media_intent.get("mode") == "track"
                          and media_intent.get("query") == "")
            if (not media_intent or (media_intent["action"] in {"listen", "search"} and not choose_any)) and not (
                    media_intent and media_intent.get("online_only")):
                try:
                    named = await self.media.named_request(text, focused=focused,
                                                           artist_collection=bool((media_intent or {}).get("artist")))
                except (OSError, sqlite3.DatabaseError, json.JSONDecodeError):
                    if media_intent or (PLAY_REQUEST.match(text.strip()) and not NO_PLAY.search(text)):
                        failed_intent = media_intent or {}
                        media_intent = {**failed_intent, "action": "index_unavailable",
                                        "play": failed_intent.get("play", failed_intent.get("action") != "search")}
                if named and named["action"] == "listen":
                    media_intent, named = named, None
                elif named:
                    media_intent = None
                # 查索引期间其他请求可能已更换了对话或取得了本轮执行权。
                if delegation_req_id and self.delegations.replay(delegation_req_id, target_chat, text):
                    return delegation_req_id
                self._check_idle(owner_code=owner)
                latest = self.db.execute("SELECT id FROM turns WHERE chat_id=? ORDER BY rowid DESC LIMIT 1",
                                         (turn["chat_id"],)).fetchone()
                if (self.active_chat_for(owner) != turn["chat_id"] or (latest[0] if latest else None) != (last["id"] if last else None)
                        or self._has_active_turn(turn["chat_id"])):
                    raise ValueError("对话状态已更新，请在当前对话重试。")
        if _selection is not None:
            n, media_context = _selection
            media_intent = {"action": "select", "index": n, "play": True, "mode": "track"}
        sleep_mins = None if (command or acknowledged or media_intent or special or named or weather_retry) else parse_sleep_timer_minutes(text)
        if weather_retry == "decline":
            smalltalk = "好，先不查了。"
        elif sleep_mins is not None:
            smalltalk = None
        else:
            smalltalk = None if command or acknowledged or media_intent or special or named or weather_retry else everyday_reply(text)
        if background_delegate and chat_id and not (
            command or acknowledged or media_intent or special or named or weather_retry
            or sleep_mins is not None or smalltalk or requests_draft(text)
        ):
            job_spec = identify_delegated_job(text, last, kinds=("web_search", "news"))
            if job_spec is not None:
                if delegation_req_id:
                    if self.delegations.replay(delegation_req_id, target_chat, text):
                        return delegation_req_id
                    turn["id"] = delegation_req_id
                self.delegations.start(turn, job_spec)
                return turn["id"]
        if media_intent:
            turn["source"] = "media"
            if media_intent["action"] == "no_play":
                turn["media_declined"] = True
        elif calendar:
            turn["source"] = "calendar"
        elif named or jev or context or desktop or timer:
            turn["source"] = ("jev" if jev else "context" if context else "desktop" if desktop else "timer" if timer else "holo")
        elif not (command or acknowledged or smalltalk) and not requests_draft(text):
            turn["source"] = "holo"
        if context and context["action"] in {"mcp_media", "mcp_configured"}:
            turn["mcp_request"] = True
        if context and context["action"] == "local_overview":
            turn["_local_overview_request"] = True
            if any(query["kind"] == "mcp" for query in context["queries"]):
                turn["mcp_request"] = True
        if context and context["action"] in DIRECTORY_READ_ACTIONS:
            turn["_directory_read_request"] = True
        summary = ""
        if not (command or acknowledged or media_intent or smalltalk or special or named or weather_retry
                or WRITE_REQUEST.search(text)):
            summary = context_summary(text, media_context, focused)
            if summary:
                turn["media_context_used"] = True
        with self._db_lock, self.db:
            if command:
                action, value = command
                if action in {"remember", "edit", "seat_edit"}:
                    before_map = {m["id"]: m["text"] for m in self.list_memories(owner)}
                    target = None
                    if action == "edit":
                        target, value = value
                    elif action == "seat_edit":
                        target, value = seat_correction(self.db, value, target_chat, owner_code=owner)
                    key, change = save_memory(self.db, value, source="chat", chat=target_chat, turn=turn_id, target=target, owner_code=owner)
                    saved = find_memory(self.db, key, owner_code=owner)
                    if change == "updated" and key in before_map and before_map[key] != saved["text"]:
                        updated_old_pair = (key, before_map[key])
                    reply = {"created": "已记住：", "updated": "已更新记忆：", "unchanged": "这条记忆已经保存："}[change] + saved["text"]
                    turn["memory_id"] = key
                elif action == "forget":
                    target_mem = find_memory(self.db, value, owner_code=owner)
                    target_mem_id = target_mem["id"]
                    forgotten_pair = (target_mem_id, target_mem["text"])
                    remove_memory(self.db, target_mem_id, owner_code=owner)
                    reply = "已删除这条长期记忆。"
                elif action == "recall":
                    items = select_memories(value, self.list_memories(owner))
                    turn["memory_ids"] = [item["id"] for item in items]
                    reply = "\n".join(item["text"] for item in items) or "目前没有相关的有效记忆。"
                elif action == "check":
                    turn["memory_ids"], reply = check_memory(value, self.list_memories(owner))
                elif action == "recall_saved":
                    turn["memory_ids"], reply = recall_saved(value, self.list_memories(owner))
                elif action == "seat_advice":
                    turn["memory_ids"], reply = seat_advice(self.list_memories(owner), value)
                else:
                    items = self.list_memories(owner)
                    reply = "\n".join(f"{i}. {m['text']}（{m['id']}）" for i, m in enumerate(items, 1)) or "目前没有长期记忆。"
                turn.update(status="replied", reply=reply, replied_at=now(), source="memory")
            elif drop_reply:
                turn.update(status="replied", source="jev", kernel="holojarvis", reply="已取消拟回复。", replied_at=now())
            elif acknowledged:
                turn.update(status="replied", reply="好的。", replied_at=now(), source="acknowledgement")
                if last.get("media") or last.get("media_context_used"):
                    turn["media_context_used"] = True
            elif smalltalk:
                turn.update(status="replied", reply=smalltalk, replied_at=now(), source="smalltalk")
            elif sleep_mins is not None:
                msg = "已取消音乐睡眠定时。" if sleep_mins == 0 else f"好的，已开启音乐睡眠定时，{sleep_mins} 分钟后自动渐弱停播。"
                turn.update(status="replied", reply=msg, replied_at=now(), source="media", sleep_timer={"minutes": sleep_mins})
            elif desktop_confirmation:
                turn.update(status="pending", desktop_confirmation=desktop_confirmation)
            elif calendar:
                reply = calendar["detail"]
                if calendar["action"] == "calendar_list":
                    events = list_events(self.db, calendar)
                    reply = calendar_list_reply(calendar, events)
                    turn["_calendar_list_windows"] = [calendar_list_window(calendar)]
                    if len(events) == 1:
                        turn["_calendar_listing_target"] = calendar_event_snapshot(self.db, events[0]["operation_id"])
                turn.update(status="replied", reply=reply, replied_at=now())
            elif readback:
                original = readback_source(last)
                if original:
                    turn.update(source="readback", readback_of=original["id"], reply=original["reply"])
                else:
                    turn.update(source="readback_unavailable", reply="当前对话没有可以重读的上一条正文。")
                turn.update(status="replied", replied_at=now())
            elif narration:
                turn.update(status="replied", source="narration", reply=narration["text"], replied_at=now(),
                            narration={"category": narration["category"], "cues": narration["cues"]})
            elif timer:
                target = self._reminder_media(timer, player, chat_id=target_chat) if timer["action"] == "create" else None
                if timer["action"] == "list" and not timer.get("countdown"):
                    reply, turn["_reminder_list_rows"] = self.timers.listing(timer)
                else:
                    reply = self.timers.execute(timer, chat_id=target_chat, turn_id=turn_id, media=target, listing=reminder_listing)
                turn.update(status="replied", reply=reply, replied_at=now())
            elif note:
                if note[0] == "add":
                    self.notes.last_added = None
                reply, speech, result_ids = self.notes.reply(note, result_ids=note_ids)
                if note[0] == "add":
                    added_note_item = self.notes.last_added
                turn.update(status="replied", reply=reply, replied_at=now(), source="notes")
                if speech is not None:
                    turn["note_speech"] = speech
                if result_ids is not None:
                    turn["_note_result_ids"] = result_ids
                if note_list_id is not None:
                    turn["_note_list_turn_id"] = note_list_id
            self._insert_turn(turn)
        if owner == self.DEFAULT_OWNER and note and note[0] == "add":
            self.sync_note_sag(added_note_item, archived=False)
        if command and command[0] == "forget":
            self.cascade_forget_memory(*forgotten_pair, extra_keyword=str(command[1] or ""), owner_code=owner)
        elif command and command[0] in {"remember", "edit", "seat_edit"}:
            if locals().get("updated_old_pair"):
                self.cascade_forget_memory(*updated_old_pair, owner_code=owner)
            try:
                self.soul.sync_memories_to_sag_and_profile(owner_code=owner)
            except Exception:
                pass
        self._notify(owner)
        if timer and timer["action"] != "list":
            await self.sync_reminders()
            if self.timers.windows_error:
                saved = self._get(turn_id)
                self._update(saved, reply=f"{saved['reply']}\n{self.timers.windows_error}")
        if media_intent:
            self._start(turn, media_intent=media_intent, media_context=media_context)
        elif desktop_confirmation:
            return turn_id
        elif desktop or context:
            self._start(turn, local_action=desktop or context)
        elif acknowledged or smalltalk or sleep_mins is not None or note or timer or calendar or drop_reply or narration or readback:
            return turn_id
        elif not command:
            self._start(turn, user_prompt=text, _media_summary=summary, _named=named, _jev=jev,
                        _browser_location=browser_location, _configured_location=configured_location,
                        _retry_weather=weather_retry == "retry")
        elif command[0] in {"remember", "edit", "seat_edit", "forget"}:
            await self._sync_index(owner_code=owner)
        return turn_id

    def _read_calendar(self, intent):
        return calendar_list_reply(intent, list_events(self.db, intent))

    def _insert_turn(self, turn):
        if turn.get("status") in ("replied", "error"):
            self._apply_turn_emotion(turn)
        if turn.get("status") == "replied":
            self._record_turn_trace(turn)
        with self._db_lock:
            if not self.db.execute("SELECT 1 FROM turns WHERE chat_id=? LIMIT 1", (turn["chat_id"],)).fetchone():
                title = "便签" if turn.get("source") == "notes" else chat_title(turn["user"])
                self.db.execute("UPDATE chats SET title=? WHERE id=?", (title, turn["chat_id"]))
            self.db.execute("""INSERT INTO turns(id,doc,chat_id,cloud_requests)
                              VALUES(?,?,?,'{"complete":true,"by_provider":{}}')""",
                            (turn["id"], json.dumps(turn, ensure_ascii=False), turn["chat_id"]))
            self.db.execute("UPDATE state SET revision=revision+1 WHERE id=1")

    @staticmethod
    def _require_pending_draft(turn):
        if turn["status"] != "pending" or not turn.get("call_id") or turn.get("desktop_confirmation"):
            raise ValueError("这份草稿已经不在等待确认。")

    @staticmethod
    def _require_pending_calendar(turn):
        if turn["status"] != "pending" or (turn.get("desktop_confirmation") or {}).get("action") not in CALENDAR_CONFIRMATIONS:
            raise ValueError("这条日程已经不在等待确认。")

    async def approve(self, turn_id, *, pending_draft_only=False, pending_calendar_only=False, owner_code=None):
        owner = self.normalize_owner(owner_code)
        turn = self._get(turn_id)
        self.require_chat_owner(turn["chat_id"], owner)
        if turn["chat_id"] != self.active_chat_for(owner):
            raise ValueError("请先切换到本轮请求所属的对话")
        if pending_draft_only:
            self._require_pending_draft(turn)
        if pending_calendar_only:
            self._require_pending_calendar(turn)
        if turn.get("desktop_confirmation"):
            if turn["status"] in {"saving", "replied", "error"}:
                return turn_id
            if turn["status"] != "pending":
                raise ValueError("此请求目前不在等待确认")
            self._check_idle(owner_code=owner)
            updated = self._update(turn, status="saving", error=None, approved_at=now(), tool_started_at=now())
            self._start(updated, confirmed_desktop=True)
            return turn_id
        if turn["status"] in ("saving", "saved", "replied") and turn["call_id"]:
            return turn_id
        if turn["status"] != "pending":
            raise ValueError("此请求目前不在等待确认")
        self._check_idle(owner_code=owner)
        conversation, results = self._pending(turn)
        model_reply = self.draft_model_reply and self._memory_current(turn, owner_code=owner)
        self._slot(owner).approval_clock = perf_counter()
        updated = self._update(turn, status="saving", error=None, approved_at=now(),
                               approval_model=self.model_name if model_reply else None)
        if model_reply:
            kwargs = {"instructions": turn["_memory_context"]} if turn.get("_memory_context") else {}
            self._start(updated, conversation=conversation, deferred_tool_results=results, **kwargs)
        else:
            self._start(updated, confirmed_draft=True)
        return turn_id

    async def _await_finishing_slot(self, owner_code: str):
        slot = self._slot(owner_code)
        if slot.job and not slot.job.done():
            row_status = None
            if slot.task_turn:
                with self._db_lock:
                    row = self.db.execute("SELECT json_extract(doc,'$.status') FROM turns WHERE id=?", (slot.task_turn,)).fetchone()
                row_status = row[0] if row else None
            if row_status not in ACTIVE:
                try:
                    async with asyncio.timeout(0.5):
                        await asyncio.shield(slot.job)
                except (TimeoutError, Exception):
                    pass

    def _check_idle(self, *, allow_running=False, owner_code=None):
        if self.closing:
            raise ValueError("服务正在退出")
        if allow_running:
            return
        if owner_code is not None:
            slot = self._slot(owner_code)
            if slot.job and not slot.job.done():
                raise ValueError("上一轮仍在结束，请稍候再试")
        elif any(s.job and not s.job.done() for s in self._slots.values()):
            raise ValueError("上一轮仍在结束，请稍候再试")

    def _start(self, turn, **kwargs):
        slot = self._slot_for_chat(turn.get("chat_id"))
        slot.token = MossCancelToken()
        slot.task_turn = turn["id"]
        route = "local" if (turn.get("effective_model_id") or turn.get("model_id") or self.model_id) == "local" else "cloud"
        self._set_thinking_stage(turn["id"], "perceive", detail="解析意图", route=route, model=str(turn.get("model") or self.model_name or ""), owner_code=slot.owner)
        slot.job = asyncio.create_task(self._run(turn["id"], slot.token, kwargs))

    def _finish_jev_contact(self, turn, result):
        if result["status"] == "filled":
            name = turn["desktop_confirmation"]["snapshot"]["contact"]["display_name"]
            self._update(turn, status="replied", replied_at=now(), error=None,
                         reply=f"已填入「{name}」的本机草稿窗，正文已核对。待你查看。",
                         jev_contact_receipt={"recipient":name, "bytes":result["bytes"]})
        else:
            self._update(turn, status="error", error=result["error"])

    def _count_cloud_request(self, turn_id, provider):
        path = "$.by_provider." + provider
        with self._db_lock, self.db:
            changed = self.db.execute("""UPDATE turns SET cloud_requests=json_set(
                COALESCE(cloud_requests,'{"complete":false,"by_provider":{}}'),
                ?,COALESCE(json_extract(cloud_requests,?),0)+1) WHERE id=?""", (path, path, turn_id))
            if changed.rowcount != 1:
                raise ValueError("云模型请求所属轮次不存在。")
            self.db.execute("UPDATE state SET revision=revision+1 WHERE id=1")
            row_c = self.db.execute("SELECT chat_id FROM turns WHERE id=?", (turn_id,)).fetchone()
        self._notify(self.chat_owner(row_c[0]) if row_c and row_c[0] else None)

    def _finish_calendar_event(self, turn, receipt, *, recovered=False):
        self._update(turn, status="replied", reply=calendar_reply(receipt), replied_at=now(), error=None,
                     calendar_receipt={**receipt, "recovered": recovered})
        self.sync_calendar_sag(receipt)

    def _finish_file_organization(self, turn, receipt, *, recovered=False):
        if receipt["status"] == "moved":
            lead = "重启后已核实文件位于" if recovered else "已将文件归类到"
            self._update(turn, status="replied", reply=f"{lead} {receipt['destination']}。",
                         replied_at=now(), error=None, file_move_receipt={**receipt, "recovered":recovered})
        else:
            self._update(turn, status="error", error="无法核实这次归类的结果。请先查看原位置和目标位置。",
                         file_move_receipt=receipt)

    async def _stream_chat_text(self, ctx, events):
        from draft_runtime import run_draft_stream_events

        slot = self._slot_for_turn(ctx.deps)

        def should_publish(text: str) -> bool:
            turn = self._get(ctx.deps)
            return (
                not self.closing
                and not (slot.token and slot.token.cancelled)
                and turn["status"] == "thinking"
                and verified_media_answer(text) == text
            )

        def on_partial(text: str):
            self._update(self._get(ctx.deps), partial_reply=text)

        await run_draft_stream_events(ctx, events, should_publish=should_publish, on_partial=on_partial)

    async def _select_mcp_operation(self, turn, payload):
        provider = turn["model_id"]
        try:
            if provider == "local" and self.start_local:
                async with asyncio.timeout(45):
                    await self.start_local()
            async with asyncio.timeout(8):
                result = await request_json(self.model_client(provider), turn["model"], provider,
                                            MODEL_INTENT_PROMPT, payload, 80, timeout=7)
        except (OpenAIError, OSError, RuntimeError, ValueError, TimeoutError):
            return False
        return result["choice"] if set(result) == {"choice"} else False

    def window_read_text_for(self, owner: str, turn_id: str) -> str | None:
        if owner != self.DEFAULT_OWNER or self.closing:
            return None
        chat_id = self.active_chat_for(owner)
        text = self._window_read_results.get(owner, chat_id, turn_id)
        if text is None:
            return None
        try:
            self.require_chat_owner(chat_id, owner)
            turn = self._get(turn_id)
        except (ValueError, PermissionError):
            return None
        if turn["chat_id"] == chat_id and turn["status"] == "replied" and turn.get("window_read_status") == "executed":
            return text
        return None

    async def _run(self, turn_id, token, kwargs):
        memory_changed = False

        def check_request(provider):
            nonlocal memory_changed
            if not self._memory_current(self._get(turn_id)):
                memory_changed = True
                raise ValueError("本轮使用的记忆已变更。")
            if provider is not None:
                self._count_cloud_request(turn_id, provider)

        observer = before_model_request.set(check_request)
        try:
            if "window_image" in kwargs:
                turn = self._get(turn_id)
                self._set_thinking_stage(turn_id, "route", detail="视觉模型路由", route="cloud", model=str(turn.get("model") or ""))
                last_partial = 0.

                def partial_image(content):
                    nonlocal last_partial
                    tick = perf_counter()
                    if not token.cancelled and not self.closing and tick - last_partial >= .15:
                        self._update(self._get(turn_id), partial_reply=content)
                        last_partial = tick

                reply = await answer_image(self.model_client(turn["model_id"]), turn["model"],
                                           kwargs.pop("window_image"), turn["user"], partial_image)
                if not token.cancelled and not self.closing:
                    self._set_thinking_stage(turn_id, "affect", detail="情感与语调定标")
                    self._update(self._get(turn_id), status="replied", reply=reply, replied_at=now())
                return
            if "window_excerpt" in kwargs:
                self._set_thinking_stage(turn_id, "route", detail="窗口语义路由", route="local" if self.model_id == "local" else "cloud", model=str(self.model_name or ""))
                reply = await answer_window(self, self._get(turn_id), token, kwargs["window_excerpt"])
                if not token.cancelled and not self.closing:
                    self._set_thinking_stage(turn_id, "affect", detail="情感与语调定标")
                    self._update(self._get(turn_id), status="replied", reply=reply, replied_at=now())
                return
            if "confirmed_desktop" in kwargs:
                turn = self._get(turn_id)
                approved = turn["desktop_confirmation"]
                try:
                    if approved["action"] == CONTACT_HANDOFF_ACTION:
                        operation = {"operation_id":str(UUID(hex=turn_id)), "chat_id":turn["chat_id"], "turn_id":turn_id}
                        result = await self.jev_handoffs.submit(operation, binding=approved["snapshot"])
                        self._finish_jev_contact(turn, result)
                        return
                    if approved["action"] in CALENDAR_CONFIRMATIONS:
                        write_calendar = create_event if approved["action"] == "calendar_create" else apply_mutation
                        try:
                            receipt = write_calendar(self.db, turn["id"], approved["snapshot"])
                        except sqlite3.Error:
                            self._update(turn, status="error", error="暂时无法核实日程写入，请先查看本机日程。")
                        else:
                            self._finish_calendar_event(turn, receipt)
                        return
                    if approved["action"] == "organize_file":
                        receipt = await asyncio.to_thread(apply_file, approved["snapshot"])
                        self._finish_file_organization(turn, receipt)
                        return
                    reply = await run_desktop(approved)
                except ValueError as exc:
                    self._update(turn, status="error", error=str(exc))
                else:
                    self._update(turn, status="replied", reply=reply, replied_at=now())
                return
            if "confirmed_draft" in kwargs:
                turn = self._get(turn_id)
                await self._write_confirmed_draft(turn_id, turn["call_id"], turn["preview"], finish=True)
                return
            if "local_action" in kwargs:
                turn = self._get(turn_id)
                action = kwargs["local_action"]
                act_name = str(action.get("action") or "local_action")
                self._set_thinking_stage(turn_id, "tools", detail=f"执行 {act_name}", route="direct_rule", active_tools=[act_name])
                details = {"context_action": None}
                window_text = []
                if turn["source"] == "context":
                    queries = action.get("queries", ()) if action["action"] == "local_overview" else ()
                    lead_kind = queries[0]["kind"] if len(queries) > 1 and queries[1]["kind"] == "weather" else None
                    lead_prefix = {"clock": r"[0-9]{4}年", "battery": r"电量 [0-9]+%",
                                   "volume": r"系统音量为 [0-9]+%"}.get(lead_kind)

                    def publish_readings(items):
                        row = self._get(turn_id)
                        if not token.cancelled and not self.closing and row["status"] == "thinking":
                            progress = {"local_overview_partial": items,
                                        "partial_reply": "\n".join(item["reply"] for item in items)}
                            if lead_prefix:
                                # Partial rows omit pending slots. A later reading cannot substitute for the first.
                                row.pop("local_overview_speech_lead", None)
                                first = items[0] if items and items[0]["kind"] == lead_kind else None
                                if (first and re.match(lead_prefix, first["reply"])
                                        and not any(item["kind"] == "weather" for item in items)):
                                    progress["local_overview_speech_lead"] = first
                            self._update(row, **progress)

                    b_tok = ACTIVE_MCP_BROKER.set(self.mcp_broker)
                    p_tok = ACTIVE_MCP_PROGRESS.set(self.mcp_progress)
                    try:
                        reply, metadata = await run_context(action, timers=self.timers,
                                                            chat_id=turn["chat_id"], calendar_read=self._read_calendar,
                                                            on_progress=publish_readings,
                                                            profile=self.drafts.parent,
                                                            on_window_text=window_text.append,
                                                            mcp_selector=lambda payload: self._select_mcp_operation(turn, payload))
                    finally:
                        ACTIVE_MCP_PROGRESS.reset(p_tok)
                        ACTIVE_MCP_BROKER.reset(b_tok)
                    details.update(metadata)
                else:
                    reply = await run_desktop(action)
                    desktop_action = action["action"]
                    if desktop_action in {"set_mute", "adjust_volume"} or action.get("mute_state"):
                        details["local_overview"] = [{"kind": "volume", "reply": reply}]
                    if desktop_action == "set_mute":
                        details["desktop_audio_muted"] = action["muted"]
                if not token.cancelled and not self.closing:
                    if window_text:
                        # The normal turn and all of its serialized projections receive only the receipt.
                        self._window_read_results.put(self.DEFAULT_OWNER, turn["chat_id"], turn_id, window_text[0])
                    if action["action"] == "file_plan_apply" and details.get("desktop_confirmation"):
                        self._update(self._get(turn_id), status="pending", **details)
                    else:
                        self._set_thinking_stage(turn_id, "affect", detail="情感与语调定标")
                        self._update(self._get(turn_id), status="replied", reply=reply, replied_at=now(), **details)
                return
            if "media_intent" in kwargs:
                turn = self._get(turn_id)
                chat_owner = self.chat_owner(turn["chat_id"]) or self.DEFAULT_OWNER
                self._set_thinking_stage(turn_id, "tools", detail="媒体检索与调度", route="direct_rule", active_tools=["media"], owner_code=chat_owner)
                intent = kwargs["media_intent"]
                context = kwargs["media_context"]
                provenance = {}
                if intent.get("contextual_pick"):
                    preferred = self._music_preferences(chat_owner)
                    intent = {**intent, "recent_audio": self._recent_audio(turn["chat_id"])}
                    preferred_artists = tuple(artist for artist, _ in preferred.values())
                    reply, media = await self.resolve_media_execution(
                        {**intent, "preferred_artists": preferred_artists}, context, turn, user_text=turn["user"]
                    )
                    ranked = {compact(item.get("artist") or "") for item in media.get("items", [])}
                    used = [item for key, (_, item) in preferred.items() if key in ranked]
                    if used and not token.cancelled and not self.closing:
                        provenance = memory_versions(used)
                        current = memory_versions(self.list_memories(chat_owner))
                        if any(current.get(key) != version for key, version in provenance.items()):
                            reply, media = await self.resolve_media_execution(intent, context, turn, user_text=turn["user"])
                            provenance = {}
                else:
                    reply, media = await resolve_song_with_chinese_fallback(
                        self.resolve_media_execution, intent, context, turn, user_text=turn["user"],
                    )
                    if (context and intent["action"] in {"select", "describe", "identify", "inspect", "suggest", "no_play", "playback_note"}
                            and media.get("items") == context.get("items")):
                        provenance = context.get("_music_preference_versions") or {}
                if not token.cancelled and not self.closing:
                    updates = {"memory_ids": list(provenance), "_memory_versions": provenance,
                               "_music_preference_versions": provenance} if provenance else {}
                    if identified_audio := media.pop("_identified_audio", None):
                        updates["_identified_audio"] = identified_audio
                    self._set_thinking_stage(turn_id, "affect", detail="情感与语调定标", owner_code=chat_owner)
                    self._update(turn, status="replied", reply=reply, media=media, replied_at=now(), **updates)
                return
            if "user_prompt" in kwargs:
                question = kwargs["user_prompt"]
                named, jev = kwargs.pop("_named", None), kwargs.pop("_jev", None)
                browser_location = kwargs.pop("_browser_location", None)
                configured_location = kwargs.pop("_configured_location", None)
                if jev and not jev["incoming"]:
                    self._update(self._get(turn_id), status="replied", source="jev", kernel="holojarvis",
                                 jev={"selector": "awaiting_message", "candidate_count": 0},
                                 reply=MISSING_REPLY_CONTEXT + "也可以说“取消”。", replied_at=now())
                    return
                if jev and "literal_reply" in jev:
                    self._update(self._get(turn_id), status="replied", source="jev", kernel="holojarvis",
                                 jev={"selector": "literal_edit", "candidate_count": 1, "original_turn_id": jev["original_turn_id"]},
                                 reply=jev["literal_reply"], replied_at=now())
                    return
                skip_history = bool(kwargs.pop("_retry_weather", False) or named or jev)
                turn = self._get(turn_id)
                chat_owner = self.chat_owner(turn["chat_id"]) or self.DEFAULT_OWNER
                self._set_thinking_stage(turn_id, "memory", detail="检索记忆与上下文", owner_code=chat_owner)
                selected = [] if skip_history else await self._relevant_memories(question, owner_code=chat_owner)
                if self.closing or token.cancelled:
                    return
                turn = self._get(turn_id)
                memory = memory_instructions(selected)
                instructions = "\n".join(filter(None, [memory, kwargs.pop("_media_summary", "")]))
                messages, inherited = ([], {}) if skip_history else self._history(turn, len(instructions.encode("utf-8")))
                provenance = {**inherited, **memory_versions(selected)}
                updates = {}
                if instructions:
                    updates.update(memory_ids=[m["id"] for m in selected], _memory_context=instructions)
                    kwargs["instructions"] = instructions
                if provenance:
                    updates["_memory_versions"] = provenance
                if updates:
                    turn = self._update(turn, **updates)
                kwargs["message_history"] = messages
                turn_owner = chat_owner
                if not (named or jev):
                    hint_fn = getattr(self, "_affective_streak_hint", None)
                    affect_hint = hint_fn(turn.get("chat_id"), turn.get("owner_code") or turn_owner) if callable(hint_fn) else ""
                    if affect_hint:
                        instructions = f"{instructions}\n{affect_hint}" if instructions else affect_hint
                        kwargs["instructions"] = instructions
                is_host_owner = turn_owner == self.DEFAULT_OWNER
                mem_hits = len(selected) + len(inherited)
                self._set_thinking_stage(
                    turn_id, "route", detail=f"路由至 {self.model_id}",
                    route="local" if self.model_id == "local" else "cloud",
                    model=str(self.model_name or ""), memory_hits=mem_hits, owner_code=turn_owner,
                )
                if not is_host_owner or named or jev or not requests_draft(question):
                    if token.cancelled or self.closing:
                        return
                    history = []
                    if not (named or jev):
                        history = [
                            {"role": m["role"], "content": m["content"]}
                            for m in kwargs["message_history"]
                            if m.get("role") in ("user", "assistant") and isinstance(m.get("content"), str)
                        ]
                    turn = self._update(turn, source="jev" if jev else "holo", kernel="holojarvis")
                    b_tok = ACTIVE_MCP_BROKER.set(self.mcp_broker)
                    p_tok = ACTIVE_MCP_PROGRESS.set(self.mcp_progress)
                    try:
                        reply = await holo_answer(self, turn, token, history=history, instructions=instructions, named=named, jev=jev,
                                                  browser_location=browser_location, configured_location=configured_location)
                    finally:
                        ACTIVE_MCP_PROGRESS.reset(p_tok)
                        ACTIVE_MCP_BROKER.reset(b_tok)
                    if not token.cancelled and not self.closing:
                        self._set_thinking_stage(turn_id, "affect", detail="情感与语调定标", owner_code=turn_owner)
                        finished = self._update(self._get(turn_id), status="replied", reply=reply, replied_at=now())
                        self._schedule_rsi_learning(finished)
                    return
            from draft_runtime import (
                format_draft_error,
                handle_draft_agent_result,
                run_agent_with_limits,
                to_pydantic_history,
            )

            if self.model_id == "local" and self.start_local:
                await self.start_local()
            if token.cancelled or self.closing:
                return
            if "conversation" in kwargs:
                turn = self._get(turn_id)
                if not self._memory_current(turn, owner_code=self.chat_owner(turn["chat_id"]) or self.DEFAULT_OWNER):
                    self._update(turn, approval_model=None)
                    await self._write_confirmed_draft(turn_id, turn["call_id"], turn["preview"], finish=True)
                    return
            if "message_history" in kwargs:
                kwargs["message_history"] = to_pydantic_history(kwargs["message_history"])
            if self.agent is None:
                if not self.model_available(self.model_id):
                    raise ValueError("当前模型凭据不可用，请在设置中选择可用模型")
                self.agent = self._agent_for(self.model_id)
            agent = self.agent
            if "user_prompt" in kwargs:
                current = self._get(turn_id)
                local = (current.get("effective_model_id") or current["model_id"]) == "local"
                question = current["user"]
                if (local and current["status"] == "thinking" and not current.get("media_context_used")
                        and not any(pattern.search(question) for pattern in (WRITE_REQUEST, MEDIA_TOPIC, PLAY_REQUEST))):
                    kwargs["event_stream_handler"] = self._stream_chat_text
            draft_t0 = perf_counter()
            self._set_thinking_stage(turn_id, "synthesize", detail="草稿综合生成")
            result = await run_agent_with_limits(agent, kwargs, turn_id, token)
            if self.closing or token.cancelled:
                return
            turn = self._get(turn_id)
            kind, outcome = handle_draft_agent_result(result)
            if kind == "pending":
                self._update(turn, status="pending", **outcome)
            else:
                elapsed = self._elapsed(self.chat_owner(turn["chat_id"]) or self.DEFAULT_OWNER) if turn["approved_at"] else round((perf_counter() - draft_t0) * 1000, 1)
                self._set_thinking_stage(turn_id, "affect", detail="情感与语调定标")
                self._update(turn, status="replied", reply=outcome["reply"], replied_at=now(), reply_ms=elapsed)
        except DraftWriteDeferred:
            return
        except Exception as error:
            if not self.closing and not token.cancelled:
                turn = self._get(turn_id)
                if turn["status"] == "pending":
                    return
                if memory_changed and turn["receipt"]:
                    self._update(turn, status="replied", reply="已保存。", replied_at=now(),
                                 reply_ms=self._elapsed(self.chat_owner(turn["chat_id"]) or self.DEFAULT_OWNER),
                                 reply_source="receipt", partial_reply=None, error=None)
                elif memory_changed:
                    self._update(turn, status="error", error="本轮使用的记忆已变更。请重新发送。", partial_reply=None)
                elif turn["receipt"]:
                    self._update(turn, status="saved", error="模型回复中断，可以打开已保存的草稿。")
                elif turn.get("source") == "window_image" and type(error).__name__ != "WindowImageError":
                    self._update(turn, status="error", error="窗口画面的视觉回复未完成，请重新提交。")
                else:
                    from draft_runtime import format_draft_error

                    message = format_draft_error(error, turn["user"], bool(turn.get("call_id")), requests_draft(turn["user"]))
                    self._update(turn, status="error", error=message)
        finally:
            self._cleanup_thinking_stage(turn_id, token)
            before_model_request.reset(observer)

    def _elapsed(self, owner_code=None):
        clk = self._slot(owner_code).approval_clock
        return round((perf_counter() - (clk if clk is not None else perf_counter())) * 1000, 3)

    async def close(self):
        self.closing = True
        self._window_read_results.clear()
        if self.sag_folder_watcher.status()["running"]:
            await asyncio.to_thread(self.sag_folder_watcher.stop)
        self._thinking_stages.clear()
        await self.delegations.close()
        self.mcp_broker.cancel_all()
        await self.jobs.close()

        async def _cancel_task(task):
            if task and not task.done():
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)

        await _cancel_task(self._rsi_job)
        await self.jev_handoffs.close()
        for slot in list(self._slots.values()):
            self._cancel_track_resume(slot.owner)
            await _cancel_task(slot.track_resume_job)
        await _cancel_task(self._index_sync_job)
        for job in list(self._owner_index_sync_jobs.values()):
            await _cancel_task(job)
        for slot in list(self._slots.values()):
            if slot.job and not slot.job.done():
                if slot.token:
                    slot.token.cancel()
                turn = self._get(slot.task_turn) if slot.task_turn else None
                if turn and (turn.get("source") == "media" or turn.get("media_in_flight")):
                    await self.media.stop(turn)
                if not slot.job.done() and not slot.job.cancelling():
                    slot.job.cancel()
                await asyncio.gather(slot.job, return_exceptions=True)
        for client in self.clients.values():
            await client.close()
        for svc in (self.online_music, self.bilibili):
            try:
                await svc.close()
            except Exception:
                pass
        for t in (*list(getattr(self.iot, "_webhook_tasks", ())), *list(getattr(self, "_push_tasks", ()))):
            await _cancel_task(t)
        self.db.close()
