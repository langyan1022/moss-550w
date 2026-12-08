"""Model routing, failover/cascade, tool wrappers, note, draft & cancel mixin for Moss."""

import asyncio, errno, hashlib, json, os, re, sqlite3
from datetime import datetime
from pathlib import Path
from typing import Literal

from assistant_notes import parse_bare_note_ordinal, parse_note
from core_state_mixin import ACTIVE
from holo_kernel import local_client
from local_calendar import CALENDAR_CONFIRMATIONS
from media_chat import NEGATION, QUESTION, verified_media_answer, version_label
from memory_store import now

WINDOW_IMAGE_PROVIDER, WINDOW_IMAGE_MODEL = "aliyun", "qwen4-max"
DRAFT_COMMAND = re.compile(r"^(?:请(?:你)?|帮我|麻烦(?:你)?)?\s*(?:保存(?:一份|一个|这份|这个)?(?:本地)?草稿\s*[，,。:：]\s*\S|把.{1,180}保存(?:为|成)(?:一份)?(?:本地)?草稿(?:[，,。！!]|$))", re.S)
WRITE_REQUEST = re.compile(r"(?:草稿|(?:请|帮我|麻烦)(?:你)?(?:保存|存|写)|写入|存(?:成|为)|保存(?:成|为))")
MEDIA_TOPIC = re.compile(r"媒体|音轨|曲名|歌名|歌曲|歌手|音乐|曲库|歌单|专辑|收藏|视频|影片|电影|照片|图片|采样率|唱片|唱的|这首|那首|这段|上一段|片段|试听|听歌|来首|放首|播一|播放|电台|收音机|广播电台")
PLAY_REQUEST = re.compile(r"(?:请|帮我|麻烦|给我|直接|现在|马上|就|可以|想)?(?:播放|播一下|播一首|试听一下|放一段|放一下|放首|放一首|来一首|来一段|打开.*?(?:电台|广播))|^(?:(?:请|帮我|给我|再)\s*)*(?:(?:我)?(?:想听|要听)|换(?:成|到|一个|个|一首|首)).*(?:歌|音乐|曲子|专辑|电台|广播|《)")
NO_PLAY = re.compile(r"别|先不|不用|不要|不必|禁止|能否|能不能|可不可以|能播放吗|可以播放吗|能播吗|如何|怎么|是否|为什么|介绍|解释")
_GENERIC_MEDIA_QUERY = re.compile(r"(?:(?:好听|轻松|舒缓|热门|经典|流行|华语|中文|英文|本地|本机|随机|随便|任意|推荐)(?:的)?)?(?:歌(?:曲|单)?|音乐|曲(?:子|目)?|音频|乐曲|music|songs?|audio|tracks?)(?:推荐|列表)?|随便|随机|推荐", re.IGNORECASE)
_CANCEL_ACTION_FIELDS = ("preview", "call_id", "approved_at", "tool_started_at", "receipt", "holo_tools", "desktop_confirmation", "media", "media_in_flight", "transport", "mcp_request", "_directory_read_request", "_local_overview_request")


class DraftWriteDeferred(Exception): pass


def _raise_draft_retry(message: str):
    from pydantic_ai import ModelRetry
    raise ModelRetry(message)


def _wants_play(question: str) -> bool:
    clauses = [c.strip() for c in re.split(r"[。！？!?；;\n]+", question) if c.strip()]
    target_q = clauses[-1] if len(clauses) >= 2 and PLAY_REQUEST.search(clauses[-1]) else question
    return bool(PLAY_REQUEST.search(target_q) and not NEGATION.search(question) and not (NO_PLAY.search(target_q) or NEGATION.search(target_q) or QUESTION.search(target_q)))


class _MossRoutingMixin:
    """Model routing/failover/cascade, draft/media tool wrappers, note & cancel helpers."""

    def model_available(self, key):
        return key == "local" or (key in self.cloud and self.cloud[key].public()["available"])

    def model_list(self):
        return [{"id": "local", "label": "本机 Qwen", "model": self.local_model, "available": True}, *[p.public() for p in self.cloud.values()]]

    def model_client(self, provider_id=None):
        pid = provider_id or self.model_id
        if pid not in self.clients:
            self.clients[pid] = local_client(self.local_base) if pid == "local" else self.cloud[pid].client()
        return self.clients[pid]

    def _cloud_candidates(self, order, *, exclude=None):
        out = []
        for pid in order:
            if pid != exclude and (profile := self.cloud.get(pid)) and profile.public()["available"]:
                try:
                    out.append((pid, profile.model, self.model_client(pid)))
                except Exception:
                    continue
        return out

    def failover_candidates(self, exclude_id=None):
        active = exclude_id or self.model_id
        return [] if active == "local" else self._cloud_candidates(("aliyun", "deepseek", "kimi"), exclude=active)

    def local_cloud_cascade_enabled(self) -> bool:
        try:
            row = self.db.execute("SELECT value FROM console_prefs WHERE key='_local_cloud_cascade'").fetchone()
            if row:
                return bool(json.loads(row[0]))
        except (sqlite3.OperationalError, ValueError, TypeError):
            pass
        return os.environ.get("MOSS_LOCAL_CLOUD_CASCADE") == "1"

    def set_local_cloud_cascade(self, enabled: bool) -> bool:
        flag = bool(enabled)
        with self._db_lock, self.db:
            self.db.execute("CREATE TABLE IF NOT EXISTS console_prefs(key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)")
            self.db.execute("INSERT INTO console_prefs(key, value, updated_at) VALUES('_local_cloud_cascade', ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at", (json.dumps(flag), datetime.now().isoformat(timespec="seconds")))
            self.db.execute("UPDATE state SET revision=revision+1 WHERE id=1")
        self._notify()
        return flag

    def cascade_candidates(self):
        return [] if (self.model_id != "local" or not self.local_cloud_cascade_enabled()) else self._cloud_candidates(("deepseek", "aliyun", "kimi"))

    def vision_model(self):
        return {**self.cloud[WINDOW_IMAGE_PROVIDER].public(), "model": WINDOW_IMAGE_MODEL}

    @property
    def model_name(self):
        return self.local_model if self.model_id == "local" else self.cloud[self.model_id].model

    def _agent_for(self, key):
        from draft_runtime import build_draft_agent
        return build_draft_agent(self, key)

    async def select_model(self, key):
        self._check_idle()
        if not self.model_available(key):
            raise ValueError("该模型未配置可用的本机凭据")
        if key != self.model_id:
            with self._db_lock, self.db:
                self.db.execute("UPDATE model_selection SET provider=? WHERE id=1", (key,))
                self.db.execute("UPDATE state SET revision=revision+1 WHERE id=1")
            self.model_id, self.agent = key, None
            self._notify()
        return key

    async def select_personality(self, preset_id, *, owner_code=None):
        return self.set_owner_personality(preset_id, owner_code=owner_code)

    async def _prepare_draft(self, ctx, definition):
        turn = self._get(ctx.deps)
        return definition if turn["status"] == "saving" or WRITE_REQUEST.search(turn["user"]) else None

    async def _verify_answer(self, ctx, answer: str) -> str:
        turn = self._get(ctx.deps)
        if not turn["receipt"] and DRAFT_COMMAND.match(turn["user"].strip()):
            _raise_draft_retry("本轮还没有草稿回执。请调用 save_draft 生成待确认预览。")
        question, media = turn["user"], turn.get("media") or {}
        if turn["status"] == "thinking" and MEDIA_TOPIC.search(question) and re.search(r"我的收藏|我的曲库|本地库|本机媒体|我的音乐库", question) and not WRITE_REQUEST.search(question) and not turn.get("media_actions"):
            _raise_draft_retry("请先用 search_media 核查用户收藏，再根据结果回复。")
        if turn["status"] == "thinking" and "search" in (turn.get("media_actions") or []) and media.get("items") and not media.get("autoplay") and _wants_play(question):
            _raise_draft_retry("用户已要求播放。请按用户条件选一个匹配的候选，调用 play_audio，然后报告结果。")
        return verified_media_answer(answer, media)

    async def _prepare_search(self, ctx, definition):
        turn = self._get(ctx.deps)
        media_request = MEDIA_TOPIC.search(turn["user"]) or PLAY_REQUEST.search(turn["user"]) or turn.get("media_context_used")
        return definition if media_request and turn["status"] == "thinking" and not WRITE_REQUEST.search(turn["user"]) else None

    async def _prepare_play(self, ctx, definition):
        return await self._prepare_search(ctx, definition) if _wants_play(self._get(ctx.deps)["user"]) else None

    async def _media_tool(self, ctx, intent):
        turn = self._get(ctx.deps)
        slot = self._slot_for_chat(turn.get("chat_id"))
        if self.closing or turn["status"] != "thinking" or (slot.token and slot.token.cancelled):
            raise ValueError("本轮已结束")
        self._update(turn, media_in_flight=True)
        try:
            reply, media = await self.resolve_media_execution(intent, self._media_context(turn["chat_id"]), turn, user_text=turn["user"])
        finally:
            if not self.closing:
                self._update(self._get(ctx.deps), media_in_flight=False)
        current = self._get(ctx.deps)
        if self.closing or (slot.token and slot.token.cancelled) or current["status"] != "thinking":
            raise ValueError("本轮已结束")
        self._update(current, media=media, media_actions=[*current.get("media_actions", []), intent["action"]])
        return reply, media

    async def _search_media(self, ctx, query: str, kind: Literal["audio", "video", "image"] | None = None) -> str:
        clean_q = query.strip()
        if not clean_q or len(clean_q) > 160:
            _raise_draft_retry("请填写简短的曲名、作者或检索词。")
        generic = bool(_GENERIC_MEDIA_QUERY.fullmatch(clean_q))
        intent = {"action": "search", "query": "" if generic else clean_q, "kind": kind or ("audio" if generic else None), "random_song": generic}
        reply, media = await self._media_tool(ctx, intent)
        if not media["items"] and not media.get("unavailable_sources") and not generic:
            question, parts = self._get(ctx.deps)["user"], re.findall(r"[A-Za-z0-9\u4e00-\u9fff]{2,}", clean_q)
            if not parts or not any(p.lower() in question.lower() for p in parts):
                reply, media = await self._media_tool(ctx, {"action": "search", "query": "", "kind": kind or "audio", "random_song": True})
        if not media["items"]:
            return reply
        return json.dumps([{**{k: it.get(k) for k in ("title", "artist", "kind", "source_label")}, "format": Path(it.get("path", "")).suffix.lstrip(".").upper(), **({"filename": n} if (n := version_label(it, media["items"])) else {})} for it in media["items"]], ensure_ascii=False)

    async def _inspect_audio(self, ctx) -> str:
        reply, _ = await self._media_tool(ctx, {"action": "inspect"})
        return reply

    async def _play_audio(self, ctx, index: int = 1) -> str:
        if not 1 <= index <= 6:
            _raise_draft_retry("音轨编号应在 1 至 6 之间。")
        mode = "excerpt" if re.search(r"片段|试听|一段", self._get(ctx.deps)["user"]) else "track"
        reply, _ = await self._media_tool(ctx, {"action": "select", "index": index, "play": True, "mode": mode})
        return reply

    def _note_list_origin(self, last, chat_id=None):
        if not last or last.get("source") != "notes" or last["status"] != "replied":
            return None, None
        if list_id := last.get("_note_list_turn_id"):
            row = self.db.execute("SELECT doc FROM turns WHERE id=? AND chat_id=?", (list_id, chat_id or last.get("chat_id") or self.chat_id)).fetchone()
            if not row:
                return None, None
            last = json.loads(row[0])
        if last.get("source") == "notes" and last["status"] == "replied" and isinstance(last.get("_note_result_ids"), list):
            return last["id"], last["_note_result_ids"]
        return None, None

    def _note_command(self, text, last):
        if command := parse_note(text):
            return (command, *(self._note_list_origin(last) if command[0].endswith("_ordinal") else (None, None)))
        if last and last.get("source") == "notes" and (command := parse_bare_note_ordinal(text)):
            list_id, ids = self._note_list_origin(last)
            if list_id is not None:
                return command, list_id, ids
        return None, None, None

    def read_draft(self, name):
        if not isinstance(name, str) or not re.fullmatch(r"[0-9a-f]{32}\.txt", name):
            raise ValueError("草稿文件名无效")
        turn, path = self._get(name[:-4]), self.drafts / name
        receipt = turn["receipt"]
        if not receipt or receipt["filename"] != name or not path.is_file() or path.is_symlink():
            raise KeyError("找不到已核实的草稿")
        data = path.read_bytes()
        if hashlib.sha256(data).hexdigest() != receipt["sha256"]:
            raise ValueError("文件内容与保存时的校验值不同")
        return data

    async def _save_draft(self, ctx, text: str) -> str:
        await self._write_confirmed_draft(ctx.deps, ctx.tool_call_id, text)
        return "本地草稿已保存并读回核实。"

    def _defer_draft(self, turn, path, error):
        try:
            path.lstat()
            verify_only = True
        except FileNotFoundError:
            verify_only = bool(turn.get("verify_only") or turn["receipt"])
        except OSError:
            verify_only = True
        message = (
            "暂时无法核验草稿，请恢复文件访问后点击重新核验。" if verify_only else
            "草稿目录空间不足。释放空间后可再次确认保存。" if (error.errno == errno.ENOSPC or getattr(error, "winerror", None) in (39, 112)) else
            "暂时无法写入草稿。恢复目录写入权限或解除文件占用后可再次确认保存。"
        )
        self._update(turn, status="pending", error=message, verify_only=verify_only, approved_at=None, receipt=None, receipt_at=None, receipt_ms=None)

    async def _write_confirmed_draft(self, turn_id, call_id, text, *, finish=False):
        turn = self._get(turn_id)
        if turn["status"] != "saving" or text != turn["preview"] or call_id != turn["call_id"]:
            raise ValueError("此草稿尚未得到用户确认")
        self._update(turn, tool_started_at=now())
        if self.write_delay:
            await asyncio.sleep(self.write_delay)
        turn = self._get(turn_id)
        slot = self._slot_for_chat(turn.get("chat_id"))
        if self.closing or turn["status"] != "saving" or (slot.token and slot.token.cancelled):
            raise ValueError("本轮写入已停止")
        path = self.drafts / f"{turn['id']}.txt"
        staging = path.with_suffix(".part")
        try:
            if not turn.get("verify_only") and not os.path.lexists(path):
                try:
                    if staging.is_symlink() or (staging.exists() and staging.stat().st_nlink != 1):
                        raise ValueError("临时草稿已被替换为链接，无法写入")
                    with staging.open("wb") as stream:
                        stream.write(text.encode("utf-8"))
                        stream.flush()
                        os.fsync(stream.fileno())
                    try:
                        os.link(staging, path)
                    except FileExistsError:
                        pass
                finally:
                    staging.unlink(missing_ok=True)
            else:
                staging.unlink(missing_ok=True)
            receipt = self._receipt(turn)
        except OSError as error:
            self._defer_draft(turn, path, error)
            raise DraftWriteDeferred from error
        stamp, elapsed = now(), self._elapsed(slot.owner)
        completion = dict(status="replied", reply="已保存。", replied_at=stamp, reply_ms=elapsed, reply_source="receipt") if finish else {}
        self._update(turn, receipt=receipt, receipt_at=stamp, receipt_ms=elapsed, verify_only=False, **completion)

    async def _cancel_reply(self, turn_id, job, slot=None):
        slot = slot or self._slot_for_turn(turn_id)
        def finish(_):
            turn = self._get(turn_id)
            if turn["status"] in ACTIVE:
                self._update(turn, status="saved" if turn["receipt"] else "cancelled", error=None)
        if not job.cancelling():
            if slot.token:
                slot.token.cancel()
            job.add_done_callback(finish)
            job.cancel()
        await asyncio.shield(asyncio.gather(job, return_exceptions=True))

    async def cancel(self, turn_id, *, pending_draft_only=False, pending_calendar_only=False, conversation_only=False, chat_id=None, owner_code=None):
        owner = self.normalize_owner(owner_code)
        slot, turn, active_chat = self._slot(owner), self._get(turn_id), self.active_chat_for(owner)
        self.require_chat_owner(turn["chat_id"], owner)
        if turn["chat_id"] != active_chat:
            raise ValueError("请先切换到这轮请求所属的对话")
        if conversation_only:
            active, job = self._active_turn(active_chat), slot.job
            if (self.closing or pending_draft_only or pending_calendar_only or chat_id != active_chat or not active or active["id"] != turn_id
                    or slot.task_turn != turn_id or not job or job.done() or job.cancelling() or not slot.token or slot.token.cancelled
                    or turn["status"] != "thinking" or turn.get("source") != "holo" or turn.get("kernel") != "holojarvis"
                    or turn.get("conversation_replaceable") is not True or any(turn.get(key) for key in _CANCEL_ACTION_FIELDS)):
                raise ValueError("刚才的对话回复已结束或正在使用工具，请查看当前轮次。")
            await self._cancel_reply(turn_id, job, slot)
            return turn_id
        if pending_draft_only:
            self._require_pending_draft(turn)
        if pending_calendar_only:
            self._require_pending_calendar(turn)
        if turn.get("desktop_confirmation") and turn["status"] == "saving":
            if turn["desktop_confirmation"]["action"] in CALENDAR_CONFIRMATIONS:
                raise ValueError("正在核实日程写入，请稍候。")
            if turn["desktop_confirmation"]["action"] != "powershell" or slot.task_turn != turn_id or not slot.job:
                raise ValueError("请求已交给 Windows，请等待系统回执。")
            slot.job.cancel()
            await asyncio.gather(slot.job, return_exceptions=True)
            current = self._get(turn_id)
            if current["status"] == "saving":
                self._update(current, status="cancelled", reply="PowerShell 进程已停止。已经执行的操作请按输出或文件核对。", replied_at=now())
            return turn_id
        if turn["status"] in {"cancelled", "saved"} or (turn["status"] == "replied" and turn["receipt"]):
            return turn_id
        if turn["status"] not in ACTIVE:
            raise ValueError("本轮已经结束")
        job = slot.job if slot.task_turn == turn_id else None
        if job and not job.done():
            if turn.get("source") == "media" or turn.get("media_in_flight"):
                if slot.token:
                    slot.token.cancel()
                await self.media.stop(turn)
            if not job.done():
                await self._cancel_reply(turn_id, job, slot)
                return turn_id
        latest = self._get(turn_id)
        if latest and latest["status"] in ACTIVE:
            was_pending = latest["status"] == "pending"
            next_status = "saved" if latest["receipt"] else "cancelled"
            self._update(latest, status=next_status, error=None)
            if was_pending and next_status == "cancelled" and hasattr(self, "_pending_guard"):
                self._pending_guard.record_cancelled_turn(owner, chat_id, turn_id, latest)
        return turn_id

    async def cancel_delegated(self, turn_id, *, chat_id, owner_code=None):
        return self.delegations.cancel(turn_id, chat_id, self.normalize_owner(owner_code))

    async def cancel_weather(self, turn_id, *, chat_id, owner_code=None):
        return self.delegations.cancel(turn_id, chat_id, self.normalize_owner(owner_code), kind_filter="weather")
