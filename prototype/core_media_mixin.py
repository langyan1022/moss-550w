"""Media context, playback receipt validation & failed-track recovery mixin for Moss."""
from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
import json
import re
import sqlite3
from threading import Event as ThreadEvent
from urllib.parse import urlsplit

from local_media.library import compact, song_title_key
from media_transport import prepare_transport, transport_reply
from memory_store import music_preference, now


RESUME_READINGS = {
    "clock", "volume", "cpu", "memory", "battery", "disk", "uptime", "device",
    "reminders", "calendar", "weather",
}


class _MossMediaMixin:
    """Cohesive playback context, receipt tracking & failed-track recovery helpers for Moss."""

    def _media_context(self, chat_id=None):
        target_chat = chat_id or self.chat_id
        owner = self.chat_owner(target_chat) or self.DEFAULT_OWNER
        row = self.db.execute(
            """SELECT doc FROM turns WHERE chat_id=?
               AND json_type(doc,'$.media')='object' AND json_extract(doc,'$.status') NOT IN ('cancelled','error')
               ORDER BY rowid DESC LIMIT 1""",
            (target_chat,),
        ).fetchone()
        recent = json.loads(row[0]) if row else {}
        data = recent.get("media", {}) if self._memory_current(recent, owner_code=owner) else {}
        if data and recent.get("_music_preference_versions"):
            data["_music_preference_versions"] = recent["_music_preference_versions"]
        data.pop("browser_playback", None)
        if source := self._latest_started_turn(target_chat):
            receipt = source["browser_playback"]
            item = self.playback_item(source, receipt["media_id"])
            if item:
                data["browser_playback"] = {**receipt, "title": item["title"], "artist": item.get("artist")}
                if item.get("kind") == "audio" and item.get("source_kind") in {"local", "nas", "online"}:
                    data["_playback_audio"] = item
        return data or None

    def _latest_started_turn(self, chat):
        row = self.db.execute(
            """SELECT doc FROM turns WHERE chat_id=?
               AND json_extract(doc,'$.browser_playback.event')='started'
               ORDER BY julianday(json_extract(doc,'$.browser_playback.at')) DESC,
                        json_extract(doc,'$.browser_playback.at') DESC, rowid DESC LIMIT 1""",
            (chat,),
        ).fetchone()
        return json.loads(row[0]) if row else None

    def _recent_audio(self, chat):
        rows = self.db.execute(
            """SELECT doc FROM turns WHERE chat_id=?
               AND json_extract(doc,'$.browser_playback.event')='started'
               ORDER BY julianday(json_extract(doc,'$.browser_playback.at')) DESC,
                        json_extract(doc,'$.browser_playback.at') DESC, rowid DESC LIMIT 24""",
            (chat,),
        )
        titles = {}
        for (doc,) in rows:
            turn = json.loads(doc)
            item = self.playback_item(turn, turn["browser_playback"]["media_id"]) or {}
            if item.get("kind") == "audio" and item.get("source_kind") in {"local", "nas", "online"}:
                title = song_title_key(item["title"])
                if title:
                    titles[title] = None
                if len(titles) == 5:
                    break
        return tuple(titles)

    def _music_preferences(self, owner_code=None):
        preferred = {}
        for item in sorted(self.list_memories(owner_code), key=lambda row: row["updated_at"], reverse=True):
            if item["source"] in {"chat", "panel"} and (artist := music_preference(item["text"])):
                if key := compact(artist):
                    preferred.setdefault(key, (artist, item))
        return preferred

    @staticmethod
    def playback_item(turn, media_id):
        if not media_id:
            return None
        selected = (turn.get("media") or {}).get("selected") or {}
        if selected.get("media_id") == media_id:
            return selected
        for receipt in reversed(turn.get("native_receipts") or ()):
            result = receipt.get("result") or {}
            if receipt.get("tool") == "play_media" and result.get("status") == "played" and result.get("media_id") == media_id:
                return result
            if receipt.get("tool") == "search_media" and result.get("selected_id") == media_id:
                return next((i for i in result.get("matches", []) if i.get("media_id") == media_id), None)
        return None

    def record_playback(self, chat, turn_id, media_id, event, play_id, started_at_us, *, owner_code=None):
        owner = self.normalize_owner(owner_code)
        self.require_chat_owner(chat, owner)
        if chat != self.active_chat_for(owner) or event not in ("started", "blocked", "failed"):
            raise ValueError("播放回执与当前对话不符")
        turn = self._get(turn_id)
        if media_id and (turn.get("media") or {}).get("recovered_from") == media_id:
            raise ValueError("播放器已改用同曲目的备用文件")
        if turn["chat_id"] != chat or not self.playback_item(turn, media_id):
            raise ValueError("此音轨与该轮已选择的音轨不符")
        if play_id is not None and (not isinstance(play_id, str) or len(play_id) > 64):
            raise ValueError("播放标识无效")
        previous = turn.get("browser_playback") or {}
        at = now()
        if started_at_us is not None:
            received = datetime.fromisoformat(at)
            if (event != "started" or not play_id or type(started_at_us) is not int
                    or not 0 < started_at_us <= int((received.timestamp() + 2) * 1_000_000)):
                raise ValueError("开播时间无效")
            started = datetime.fromtimestamp(started_at_us / 1_000_000, timezone.utc)
            if started < datetime.fromisoformat(turn["created_at"]) - timedelta(seconds=2):
                raise ValueError("开播时间早于该轮媒体请求")
            if previous.get("event") == "started" and started <= datetime.fromisoformat(previous["at"]):
                return
            at = started.isoformat(timespec="microseconds")
        restarted = event == "started" and play_id and play_id != previous.get("play_id")
        if restarted or previous.get("media_id") != media_id or previous.get("event") not in ("started", event):
            self._update(turn, browser_playback={"media_id": media_id, "event": event, "at": at, "play_id": play_id})
            if restarted:
                self._prepare_track_resume(chat, turn_id, media_id, play_id)

    def _recoverable_track(self, chat, turn_id, media_id):
        if self.closing:
            return None
        owner = self.chat_owner(chat)
        if owner is None or self.active_chat_for(owner) != chat:
            return None
        row = self.db.execute("SELECT doc FROM turns WHERE chat_id=? ORDER BY rowid DESC LIMIT 1", (chat,)).fetchone()
        turn = json.loads(row[0]) if row else {}
        if turn.get("id") == turn_id and self._is_recoverable_track(turn, media_id):
            return turn
        return None

    @staticmethod
    def _is_recoverable_track(turn, media_id):
        media = turn.get("media") or {}
        selected = media.get("selected") or {}
        return (turn.get("status") == "replied"
                and media.get("play_mode") == "track" and media.get("autoplay") and not media.get("recovered_from")
                and selected.get("media_id") == media_id and selected.get("kind") == "audio"
                and selected.get("source_kind") in {"local", "nas"} and bool(selected.get("artist")))

    def _current_playback_turn(self, chat, turn_id, media_id, play_id):
        if self.closing:
            return None
        owner = self.chat_owner(chat)
        if owner is None or self.active_chat_for(owner) != chat:
            return None
        turn = self._latest_started_turn(chat) or {}
        receipt = turn.get("browser_playback") or {}
        if turn.get("id") == turn_id and receipt.get("media_id") == media_id and receipt.get("play_id") == play_id:
            return turn
        return None

    @staticmethod
    def _is_resume_read(turn):
        if turn.get("status") != "replied" or any(turn.get(field) for field in (
                "media", "media_declined", "media_context_used", "transport", "desktop_confirmation",
                "system_media_pause", "mcp_request", "native_receipts")):
            return False
        if turn.get("source") == "holo":
            tools = turn.get("holo_tools") or ()
            return (bool(tools) and all(tool in ("get_time", "get_weather") for tool in tools)
                    and ("get_weather" not in tools or bool(turn.get("weather"))))
        if turn.get("source") == "context":
            readings = turn.get("local_overview") or ()
            return (bool(readings) and all(row.get("kind") in RESUME_READINGS
                        and (row["kind"] != "weather" or bool(turn.get("weather"))) for row in readings))
        return False

    def _can_resume_track(self, turn, chat, media_id):
        if not self._is_recoverable_track(turn, media_id) or self._has_active_turn(chat):
            return False
        newer = self.db.execute(
            """SELECT doc FROM turns WHERE chat_id=?
               AND rowid>(SELECT rowid FROM turns WHERE chat_id=? AND id=?)
               ORDER BY rowid DESC""",
            (chat, chat, turn["id"]),
        )
        return all(self._is_resume_read(json.loads(doc)) for doc, in newer)

    def _cancel_track_resume(self, owner_code=None):
        slot = self._slot(owner_code)
        if slot.track_resume_stop:
            slot.track_resume_stop.set()
        slot.track_resume_key = None

    def _prepare_track_resume(self, chat, turn_id, media_id, play_id):
        turn = self._current_playback_turn(chat, turn_id, media_id, play_id)
        if not turn:
            return
        owner = self.chat_owner(chat) or self.DEFAULT_OWNER
        slot = self._slot(owner)
        self._cancel_track_resume(owner)
        if not self._can_resume_track(turn, chat, media_id):
            return
        selected = turn["media"]["selected"]
        if selected.get("artist_source") == "folder" or not selected.get("path"):
            return
        previous = slot.track_resume_job
        stop = slot.track_resume_stop = ThreadEvent()
        slot.track_resume_key = (chat, turn_id, media_id, play_id)

        async def prepare():
            try:
                if previous and not previous.done():
                    await asyncio.shield(previous)
                if not stop.is_set():
                    return await asyncio.to_thread(self.media.prepare_track_resume, selected, stop)
            except (OSError, KeyError, ValueError, sqlite3.Error):
                return None
            return None

        slot.track_resume_job = asyncio.create_task(prepare())

    async def recover_failed_track(self, chat, turn_id, media_id):
        def eligible():
            turn = self._recoverable_track(chat, turn_id, media_id) or {}
            media = turn.get("media") or {}
            receipt = turn.get("browser_playback") or {}
            if media.get("retry_track_source") and receipt.get("event") == "failed" and receipt.get("media_id") == media_id:
                return turn
            return None

        turn = eligible()
        if not turn:
            return False
        result = await asyncio.to_thread(self.media.recover_track_copy, turn["media"]["selected"])
        turn = eligible()
        if not result or not turn:
            return False
        self._apply_track_recovery(turn, media_id, result)
        return True

    async def resume_failed_track(self, chat, turn_id, media_id, play_id, position, connected):
        owner = self.chat_owner(chat) or self.DEFAULT_OWNER
        slot = self._slot(owner)
        key = (chat, turn_id, media_id, play_id)

        def eligible():
            if key != slot.track_resume_key or not connected():
                return None
            turn = self._current_playback_turn(chat, turn_id, media_id, play_id)
            if turn and self._can_resume_track(turn, chat, media_id):
                return turn
            return None

        if type(position) not in (int, float) or not 0.05 <= position <= 8 * 3600 or not eligible():
            return False
        try:
            proof = await asyncio.wait_for(asyncio.shield(slot.track_resume_job), timeout=0.45)
            if not proof or not eligible():
                return False
            result = await asyncio.wait_for(asyncio.to_thread(self.media.resolve_track_resume, proof), timeout=1)
        except (OSError, KeyError, ValueError, sqlite3.Error, TimeoutError):
            return False
        turn = eligible()
        if not result or not turn:
            return False
        self._apply_track_recovery(turn, media_id, result, position=position)
        self._cancel_track_resume(owner)
        return True

    def _apply_track_recovery(self, turn, media_id, result, *, position=None):
        item, checked = result
        media = turn["media"]
        issues = {row["id"]: row for row in [*media.get("unavailable_sources", []), *checked["unavailable_sources"]]}
        view = {
            **media,
            "selected": item,
            "recovered_from": media_id,
            "retry_track_source": False,
            "items": [item if row["media_id"] == media_id else row for row in media["items"]],
            "consulted_sources": list(dict.fromkeys([*media.get("consulted_sources", []), *checked["consulted_sources"]])),
            "unavailable_sources": list(issues.values()),
        }
        changes = {}
        if position is not None:
            view["resume_position_s"] = position
            changes["previous_browser_playback"] = turn["browser_playback"]
        self._update(turn, media=view, browser_playback=None, **changes)

    def page_playback(self, snapshot, *, include_audio=False, chat_id=None):
        if not isinstance(snapshot, dict):
            raise ValueError("播放器现场信息无效")
        state = snapshot.get("state")
        if state == "idle" and not snapshot.get("turn_id") and not snapshot.get("media_id"):
            return {"state": state}
        if state not in ("playing", "paused", "stopped", "ended", "buffering", "failed") or not isinstance(snapshot.get("turn_id"), str):
            raise ValueError("播放器状态无效")
        turn = self._get(snapshot["turn_id"])
        item = self.playback_item(turn, snapshot.get("media_id"))
        target_chat = chat_id or self.chat_id
        if turn["chat_id"] != target_chat or not item:
            raise ValueError("播放器现场与这段对话的音轨不符")
        playback = {"state": state, "title": item["title"], "artist": item.get("artist")}
        if include_audio and item.get("kind") == "audio" and item.get("source_kind") in {"local", "nas", "online"}:
            playback["_audio"] = item
        return playback

    def _reminder_media(self, timer, player, chat_id=None):
        label = timer.get("label", "")
        match = re.search(r"(?:这|刚才那)(?:一)?(首|段|个)(歌曲?|音乐|曲子|视频|影片|片段)?", label)
        if not match or (match[1] != "首" and not match[2]):
            return None
        kind = "audio" if match[1] == "首" or match[2] in {"歌", "歌曲", "音乐", "曲子"} else "video"
        target_chat = chat_id or self.chat_id
        if player and player.get("state") != "idle" and self.page_playback(player, chat_id=target_chat):
            turn = self._get(player["turn_id"])
            selected = self.playback_item(turn, player["media_id"])
        else:
            row = self.db.execute(
                """SELECT doc FROM turns WHERE chat_id=? AND json_type(doc,'$.media')='object'
                   AND json_extract(doc,'$.status') NOT IN ('cancelled','error')
                   ORDER BY rowid DESC LIMIT 1""",
                (target_chat,),
            ).fetchone()
            if not row:
                return None
            turn = json.loads(row[0])
            selected = (turn.get("media") or {}).get("selected")
        if not selected or selected.get("kind") != kind:
            return None
        for i, item in enumerate((turn.get("media") or {}).get("items") or (), 1):
            if (
                item.get("media_id") == selected.get("media_id")
                and item.get("subtitle") == selected.get("subtitle")
                and item.get("source_kind") in {"local", "nas"}
            ):
                return {
                    "chat_id": target_chat,
                    "turn_id": turn["id"],
                    "media_id": item["media_id"],
                    "index": i,
                    "title": item["title"],
                }
        return None

    async def select_media(self, chat_id, turn_id, media_id, index=None, *, owner_code=None):
        owner = self.normalize_owner(owner_code)
        self.require_chat_owner(chat_id, owner)
        if chat_id != self.active_chat_for(owner):
            raise ValueError("请先切换到这份候选列表所属的对话")
        source = self._get(turn_id)
        if source["chat_id"] != chat_id or source["status"] in {"cancelled", "error"}:
            raise ValueError("这份候选列表不属于当前对话或已失效")
        context = source.get("media") or {}
        if index is not None and (type(index) is not int or not 1 <= index <= len(context.get("items") or ())):
            raise ValueError("候选序号不在本轮列表中")
        for n, item in enumerate(context.get("items") or (), 1):
            if (
                (index is None or n == index)
                and item.get("media_id") == media_id
                and media_id
                and item.get("kind") in {"audio", "video"}
                and item.get("source_kind") in {"local", "nas"}
            ):
                unit = "个视频" if item["kind"] == "video" else "首"
                return await self.message(f"播放第 {n} {unit}", chat_id=chat_id, _selection=(n, context), owner_code=owner)
            if (
                (index is None or n == index)
                and item.get("media_id") == media_id
                and media_id
                and item.get("kind") in {"audio", "video"}
                and item.get("source_kind") == "online"
            ):
                is_video = item.get("kind") == "video"
                updated = {
                    **context,
                    "selected": item,
                    "autoplay": True,
                    "play_mode": "video" if is_video else "track",
                    "playback": None,
                    "show_audio": not is_video,
                }
                self._update(source, media=updated)
                return source["id"]
        raise ValueError("所选项目不在这轮的媒体列表中")

    async def _run_online_music(
        self,
        intent,
        context,
        *,
        reason="explicit",
        local_view=None,
        exclude_providers=None,
        preferred_provider=None,
        owner_code="MOSS",
    ):
        """Query open online catalogs / Navidrome / RadioBrowser and build standard HUD media view."""
        query = str(intent.get("query") or "").strip()
        if not query:
            if intent.get("title") and intent.get("artist"):
                query = f"{intent['title']} {intent['artist']}"
            elif intent.get("title"):
                query = str(intent["title"]).strip()
            elif intent.get("artist"):
                query = str(intent["artist"]).strip()
            elif intent.get("category_label"):
                query = str(intent["category_label"]).strip()
            elif intent.get("folder_hint"):
                query = re.sub(r"^\d+-", "", str(intent["folder_hint"])).strip()
        should_play = bool(intent.get("play", intent.get("action") != "search"))
        exclude_mid = None
        if isinstance(context, dict):
            sel = context.get("selected") or {}
            if sel.get("source_kind") == "online" and (intent.get("change_track") or intent.get("require_different")):
                exclude_mid = sel.get("media_id")
        blocked_ids = set()
        fav_ids = set()
        try:
            blocked_ids = self.music_prefs.blocked_ids(owner_code=owner_code)
            fav_ids = self.music_prefs.favorite_ids(owner_code=owner_code)
        except Exception:
            blocked_ids = set()
            fav_ids = set()
        res = await self.online_music.search_tracks(
            query,
            limit=6,
            explicit_radio=bool(intent.get("explicit_radio")),
            preferred_provider=preferred_provider if preferred_provider is not None else intent.get("provider"),
            exclude_providers=exclude_providers,
            blocked_ids=blocked_ids,
            exclude_media_id=exclude_mid,
        )
        items = res.get("items") or []
        if fav_ids and items and not intent.get("change_track"):
            items = sorted(items, key=lambda it: it.get("media_id") not in fav_ids)
        if not items:
            return None
        chosen = items[0] if should_play else None
        top = items[0]
        provider_label = top.get("source_label") or "在线曲库"
        artist_note = f"（{top['artist']}）" if top.get("artist") else ""
        if reason == "explicit":
            if top.get("live"):
                reply = (
                    f"已从 {provider_label} 连接在线电台《{top['title']}》，当前共找到 {len(items)} 个频道。"
                    if should_play
                    else f"在 {provider_label} 找到 {len(items)} 个相关电台，第 1 个是《{top['title']}》。"
                )
            elif should_play:
                reply = f"已从 {provider_label} 为你找到并开始播放《{top['title']}》{artist_note}。"
            else:
                reply = f"在 {provider_label} 找到 {len(items)} 首在线曲目，第 1 首是《{top['title']}》{artist_note}。"
        elif reason == "offline":
            prefix = "本机/NAS 媒体源当前离线，"
            reply = (
                f"{prefix}已自动切换至在线曲库（{provider_label}）播放《{top['title']}》{artist_note}。"
                if should_play
                else f"{prefix}已从在线曲库（{provider_label}）找到 {len(items)} 首候选。"
            )
        else:
            prefix = "本地曲库暂无匹配，"
            reply = (
                f"{prefix}已从在线曲库（{provider_label}）为你找到并开始播放《{top['title']}》{artist_note}。"
                if should_play
                else f"{prefix}已从在线曲库（{provider_label}）找到 {len(items)} 首候选。"
            )
        view = {
            "action": "listen" if should_play else "search",
            "kind": "audio",
            "query": query,
            "items": items,
            "selected": chosen,
            "autoplay": bool(should_play and chosen),
            "play_mode": "track" if (should_play and chosen) else None,
            "playback": None,
            "show_audio": True,
            "online": True,
            "unavailable_sources": (local_view or {}).get("unavailable_sources") or [],
            "consulted_sources": res.get("providers_consulted") or [],
        }
        return reply, view

    async def _run_bilibili_video(self, intent, context, *, reason="explicit"):
        """Query Bilibili public video search or BV lookup and return standard VID-02 media view."""
        action = intent.get("action") or "bilibili_search"
        bvid = str(intent.get("bvid") or "").strip()
        query = bvid or str(intent.get("query") or "").strip()
        empty_view = {
            "action": action, "kind": "video", "query": query, "items": [], "selected": None,
            "autoplay": False, "play_mode": None, "playback": None, "show_audio": False,
            "online": True, "provider": "bilibili", "online_calls": 0,
            "consulted_sources": [], "unavailable_sources": [],
        }
        if self.online_music.is_isolated() or self.bilibili.is_isolated():
            return "当前处于离线隔离模式，B站视频检索已禁用。", {**empty_view, "unavailable_sources": ["bilibili"]}
        try:
            page = max(1, int(intent.get("page") or 1))
            start_s = max(0, int(intent.get("start_s") or 0))
            res = await (self.bilibili.lookup_bvid(bvid, page=page, start_s=start_s) if (action == "bilibili_video" or bvid)
                         else self.bilibili.search_videos(query, limit=6))
        except RuntimeError as exc:
            return str(exc), {**empty_view, "unavailable_sources": ["bilibili"]}
        except Exception as exc:
            return (
                f"B站视频检索暂时不可用（{type(exc).__name__}），请稍后重试或检查网络连接。",
                {**empty_view, "online_calls": 1, "consulted_sources": ["bilibili"], "unavailable_sources": ["bilibili"]},
            )
        items = res.get("items") or []
        if not items:
            return (
                "在 B 站暂时没有找到相关视频，请换个关键词试试。",
                {**empty_view, "online_calls": 1, "consulted_sources": ["bilibili"]},
            )
        should_play = bool(intent.get("play", True))
        top = items[0]
        if action == "bilibili_video" and len(items) == 1:
            meta = " · ".join(p for p in (top.get("artist"), top.get("duration_text")) if p)
            reply = f"已为你打开 B 站视频《{top['title']}》（{meta or top['bvid']}）。"
        else:
            lines = []
            for idx, it in enumerate(items[:6], 1):
                meta = " · ".join(p for p in (it.get("artist"), it.get("duration_text")) if p)
                lines.append(f"{idx}. 《{it['title']}》" + (f"（{meta}）" if meta else ""))
            lead = (
                f"本地视频库暂无匹配，已在 B 站找到 {len(items)} 个相关视频"
                if reason == "empty"
                else f"已在 B 站找到 {len(items)} 个视频"
            ) + ("，正在加载第 1 个：" if should_play else "：")
            reply = lead + "\n" + "\n".join(lines)
        view = {
            **empty_view, "items": items, "selected": top, "autoplay": should_play,
            "play_mode": "video", "online_calls": 1, "consulted_sources": ["bilibili"],
        }
        return reply, view

    async def resolve_media_execution(self, intent, context, turn, *, user_text=""):
        """Fused local-first + Navidrome + open-catalog online music & Bilibili video router."""
        action = intent.get("action")
        turn_owner = (turn or {}).get("owner_code") or (
            self.chat_owner((turn or {}).get("chat_id") or "") or self.DEFAULT_OWNER
        )
        if action in {"bilibili_video", "bilibili_search"}:
            return await self._run_bilibili_video(intent, context, reason="explicit")
        if action == "select" and isinstance(context, dict):
            online_items = [it for it in (context.get("items") or []) if it.get("source_kind") == "online"]
            if online_items and len(online_items) == len(context.get("items") or []):
                should_play = bool(intent.get("play", True))
                sel = context.get("selected") or {}
                cur_idx = next((i for i, it in enumerate(online_items) if it.get("media_id") == sel.get("media_id")), 0)
                idx = intent.get("index")
                offset = intent.get("offset")
                if isinstance(idx, int) and 1 <= idx <= len(online_items):
                    chosen_idx = idx - 1
                elif isinstance(offset, int) and offset != 0:
                    chosen_idx = (cur_idx + offset) % len(online_items)
                elif intent.get("cue_navigation") == "prev":
                    chosen_idx = (cur_idx - 1) % len(online_items)
                elif len(online_items) > 1 and (
                    intent.get("cue_navigation") == "next"
                    or intent.get("change_track")
                    or intent.get("require_different")
                ):
                    chosen_idx = (cur_idx + 1) % len(online_items)
                elif len(online_items) == 1 and online_items[0].get("kind") == "audio" and (
                    intent.get("change_track") or intent.get("require_different")
                ) and self.online_music.is_active():
                    more = await self._run_online_music(
                        {
                            "action": "listen",
                            "kind": "audio",
                            "query": context.get("query") or "",
                            "play": should_play,
                            "change_track": True,
                            "explicit_radio": bool(online_items[0].get("live")),
                        },
                        context,
                        reason="explicit",
                        owner_code=turn_owner,
                    )
                    if more is not None:
                        return more
                    chosen_idx = 0
                else:
                    chosen_idx = cur_idx
                chosen = online_items[chosen_idx]
                is_video = chosen.get("kind") == "video"
                artist_note = f"（{chosen['artist']}）" if chosen.get("artist") else ""
                verb = "已切换到" if should_play else "已选中"
                prefix = f"第 {chosen_idx + 1} 个视频" if is_video else ("在线电台" if chosen.get("live") else f"第 {chosen_idx + 1} 首")
                reply = f"{verb}{prefix}《{chosen['title']}》{artist_note}。"
                return reply, {
                    **context,
                    "selected": chosen,
                    "autoplay": should_play,
                    "play_mode": "video" if is_video else ("track" if should_play else None),
                    "playback": None,
                    "show_audio": not is_video,
                    "online": True,
                }

        if intent.get("online_only") or intent.get("provider") or intent.get("explicit_radio"):
            if not self.online_music.is_active():
                msg = (
                    "当前处于离线隔离模式，在线曲库已禁用。"
                    if self.online_music.is_isolated()
                    else "在线曲库当前已关闭，可在“设置 -> 02 · 语音与音频 -> 在线开源曲库与私有 Navidrome”中启用。"
                )
                return msg, {
                    "action": action or "search",
                    "kind": "audio",
                    "query": str(intent.get("query") or ""),
                    "items": [],
                    "selected": None,
                    "autoplay": False,
                    "play_mode": None,
                    "show_audio": False,
                    "online": True,
                    "unavailable_sources": ["online"],
                }
            online_res = await self._run_online_music(intent, context, reason="explicit", owner_code=turn_owner)
            if online_res is not None:
                return online_res
            return "暂时没有检索到符合条件的在线曲目或电台，请换个关键词试试，或检查网络连接。", {
                "action": action or "search",
                "kind": "audio",
                "query": str(intent.get("query") or ""),
                "items": [],
                "selected": None,
                "autoplay": False,
                "play_mode": None,
                "show_audio": False,
                "online": True,
                "unavailable_sources": [],
            }

        local_only = bool(intent.get("local_only") or re.search(
            r"只(?:查|搜|看|听|放)(?:本地|本机)|不(?:联网|用网|要联网|是在线)|别联网|(?:仅|只)?(?:在|用)?(?:本地|本机)(?:音乐|歌曲|歌)",
            user_text or "",
        ))
        local_intent = dict(intent)
        try:
            blocked_ids = self.music_prefs.blocked_ids(owner_code=turn_owner)
            fav_ids = self.music_prefs.favorite_ids(owner_code=turn_owner)
            if blocked_ids:
                local_intent["_blocked_media_ids"] = blocked_ids
            if fav_ids:
                local_intent["_favorite_media_ids"] = fav_ids
        except Exception:
            pass
        reply, view = await self.media.execute(local_intent, context, turn)
        if (
            self.online_music.is_active()
            and not local_only
            and action in {"listen", "search", "named_song", "play_match", "index_unavailable"}
            and intent.get("kind", "audio") in {"audio", None}
        ):
            items = view.get("items") or []
            unavail = view.get("unavailable_sources") or []
            unsupported = view.get("unsupported_audio") or []
            cfg = self.online_music.public_config()
            offline_flag = bool(unavail) or action == "index_unavailable"
            want_fallback = (
                offline_flag and cfg.get("fallback_when_offline", True)
            ) or (not items and not offline_flag and cfg.get("fallback_when_empty", True))
            if not items and want_fallback:
                exclude_provs = set()
                if offline_flag:
                    # If local drive is offline and Navidrome points locally, skip Navidrome to avoid stale 502s.
                    nav_url = (cfg.get("navidrome") or {}).get("url") or ""
                    if urlsplit(nav_url).hostname in {"127.0.0.1", "localhost", "::1"}:
                        exclude_provs.add("navidrome")
                # If local files exist on disk only in unsupported formats (e.g., .dsf/.dff), try Navidrome transcoding first without replacing with random public tracks.
                pref_prov = "navidrome" if unsupported else None
                online_res = await self._run_online_music(
                    intent,
                    context,
                    reason="offline" if offline_flag else "empty",
                    local_view=view,
                    exclude_providers=exclude_provs or None,
                    preferred_provider=pref_prov,
                    owner_code=turn_owner,
                )
                if online_res is not None:
                    return online_res
        if (
            not local_only
            and action in {"watch", "search"}
            and intent.get("kind") == "video"
            and not (view.get("items") or [])
            and not self.online_music.is_isolated()
            and str(intent.get("query") or "").strip()
        ):
            bili_res = await self._run_bilibili_video(intent, context, reason="empty")
            if bili_res[1].get("items"):
                return bili_res
        return reply, view

    def finish_transport(self, report, *, owner_code=None):
        turn_id = report.get("turn_id")
        if not isinstance(turn_id, str):
            raise ValueError("缺少播放控制轮次")
        turn = self._get(turn_id)
        if owner_code is not None:
            self.require_chat_owner(turn["chat_id"], owner_code)
        if turn["chat_id"] != report.get("chat_id") or not turn.get("transport"):
            raise ValueError("找不到这次播放控制")
        instruction = turn["transport"]
        reply = transport_reply(instruction, report)
        if instruction.get("event"):
            if report["event"] != instruction["event"]:
                raise ValueError("这次播放控制已经处理")
            return
        self._update(
            turn,
            status="replied",
            route_note="",
            reply=reply,
            replied_at=now(),
            transport={
                **instruction,
                "event": report["event"],
                "position": report.get("position"),
                "cancelled_queue": report.get("cancelled_queue") is True,
            },
        )

    def _record_transport(self, turn, command, player, request_id, queued_player):
        target_chat = turn["chat_id"]
        if request_id is not None and not isinstance(request_id, str):
            raise ValueError("播放器请求标识无效")
        queued = None
        pending_replacement = False
        if queued_player is not None:
            if not isinstance(queued_player, dict) or not isinstance(queued_player.get("turn_id"), str):
                raise ValueError("待播放目标无效")
            origin = self._get(queued_player["turn_id"])
            queued_id = queued_player.get("media_id")
            scheduled = self.playback_item(origin, queued_id)
            media = origin.get("media") or {}
            replacement_selected = (
                queued_id and media.get("recovered_from") == queued_id and not origin.get("browser_playback")
            )
            if not scheduled and replacement_selected:
                # The page may have requested cancellation while the copy was being replaced.
                scheduled = media.get("selected")
            if origin["chat_id"] != target_chat or not scheduled:
                raise ValueError("待播放目标与当前对话不符")
            pending_replacement = (
                replacement_selected
                and media.get("resume_position_s") is not None
                and isinstance(player, dict)
                and player.get("state") == "failed"
                and player.get("turn_id") == origin["id"]
                and player.get("media_id") == queued_id
            )
            queued = {
                "turn_id": origin["id"],
                "media_id": queued_id,
                "title": scheduled["title"],
                "kind": scheduled.get("kind", "audio"),
            }
        snapshot = (
            {"state": "idle"}
            if pending_replacement
            else self.page_playback(player, chat_id=target_chat)
            if player is not None
            else None
        )
        item = (
            self.playback_item(self._get(player["turn_id"]), player["media_id"])
            if snapshot and snapshot["state"] != "idle"
            else None
        )
        turn.update(status="replied", source="transport")
        turn.update(prepare_transport(*command, snapshot, item, player, request_id, queued))
        if turn["reply"]:
            turn["replied_at"] = now()
        with self.db:
            self._insert_turn(turn)
        self._notify(self.chat_owner(target_chat))
        return turn["id"]
