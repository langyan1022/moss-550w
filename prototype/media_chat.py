import asyncio
from contextlib import closing, suppress
from functools import cached_property
import hashlib
import json
import mimetypes
import os
from pathlib import Path
from random import shuffle
import re
import sqlite3
import sys
from time import monotonic
import unicodedata

from aiohttp import web

from colloquial_zh import normalize_colloquial_erhua
from everyday import greeting_reply, reaction_reply
from local_media import frame_text
from local_media.library import (
    BROWSER_UNSUPPORTED_AUDIO, DEFAULT_CONFIG, DEFAULT_DB, MediaLibrary,
    SourceUnavailableError, access_state, artist_credit, compact, same_song,
    song_title_key, transport_errors,
)
from local_media.playback import apply as apply_playback
from media_intent_parser import (
    ANY_SONG,
    ARTIST_ANY_SONG,
    ARTIST_PICK,
    CALM_EXCLUDE_KEYWORDS,
    CALM_MOOD_RE,
    CALM_PREFER_KEYWORDS,
    CATALOG_QUERY,
    CUE_REFERENCE,
    DELEGATED_PICK,
    DIRECT_PLAY,
    DISCOURSE_LEADIN,
    FILTER,
    FRAME_SEARCH,
    KINDS,
    LABELS,
    LOCAL_PLAY_ANY,
    MEDIA_REF,
    MOOD_CATEGORIES,
    MOOD_SONG_REQUEST,
    MUSIC_TASTE_PICK,
    NEGATION,
    NUMBER,
    ORDINAL,
    PLAY_CLAIM,
    PLAY_PREFIX,
    PLAY_REFERENCE_VERBS,
    POLITE_AUDIO_REQUEST,
    QUESTION,
    REFERENCE,
    SONG_BACKGROUND,
    SONG_CORRECTION,
    SONG_DENIAL,
    SONG_PICK,
    SONG_SWITCH,
    SOURCE_ISSUES,
    SUBTITLE_SEARCH,
    TRACK_LABEL,
    _classify,
    audio_reference,
    browser_audio_supported,
    classify,
    context_summary,
    corrected_song_reference,
    cue_list,
    describe_sources,
    followup_song,
    media_reference,
    music_guess,
    ordinal_number,
    polite_audio_request,
    recover_artist_request,
    reference_position,
    same_media_choice,
    selection_intent,
    subtitle_query,
    subtitle_time,
    track_key,
    track_label,
    verified_media_answer,
    version_label,
)

RESUME_MAX_BYTES = 64 * 1024 * 1024
RESUME_PREPARE_SECONDS = 8
INDEX_READ_WAIT = 0.25
INDEX_LOOKUP_WAIT = 0.075


async def json_command(cmd):
    proc = await asyncio.create_subprocess_exec(
        sys.executable, "-X", "utf8", "-m", *cmd, cwd=Path(__file__).resolve().parent,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
    try:
        out, err = await proc.communicate()
    except asyncio.CancelledError:
        if proc.returncode is None:
            proc.terminate()
        await proc.wait()
        raise
    if proc.returncode and not out:
        raise ValueError(err.decode("utf-8", errors="replace")[-240:])
    return json.loads(out.decode("utf-8"))


class MediaChat:
    def __init__(self, data):
        self.db = Path(os.environ.get("MOSS_MEDIA_DB") or DEFAULT_DB).resolve()
        self.player_db = Path(data).resolve() / "media-playback.sqlite3"

    @cached_property
    def library(self):
        library = MediaLibrary(self.db, timeout=INDEX_READ_WAIT)
        if self.db == DEFAULT_DB and not library.sources():
            cfg_path = DEFAULT_CONFIG if DEFAULT_CONFIG.exists() else DEFAULT_CONFIG.with_name("sources.example.json")
            if cfg_path.exists():
                library.configure(json.loads(cfg_path.read_text(encoding="utf-8")))
        return library

    @cached_property
    def lookup_library(self):
        return MediaLibrary(self.db, read_only=True, timeout=INDEX_LOOKUP_WAIT)

    def _local_search(self, query, kind, limit, artist=None, browser_audio=False, *, exclude_song=None, random_order=False,
                      preferred_artists=(), recent_audio=(), folder_hint=None, exclude_keywords=(), prefer_keywords=()):
        return self.library.route(query, kind=kind, limit=limit, artist=artist, browser_audio=browser_audio,
                                  exclude_song=exclude_song, random_order=random_order,
                                  preferred_artists=preferred_artists, recent_audio=recent_audio,
                                  folder_hint=folder_hint, exclude_keywords=exclude_keywords,
                                  prefer_keywords=prefer_keywords)

    def format_catalog(self):
        summary = self.library.catalog_summary()
        total = summary["total_audio"]
        playable = summary["playable_audio"]
        unsupported = summary["unsupported_audio"]
        if not total:
            return "本地媒体库目前还没有索引到音频文件，可以在设置中扫描或添加音乐目录。", summary
        source_names = "、".join(s["label"] for s in summary["sources"]) or "本机音乐"
        parts = [f"本机媒体库（{source_names}）共索引 {total} 首音频，其中 {playable} 首可在本页直接播放"]
        if unsupported:
            parts[0] += f"（另有 {unsupported} 首为 DSF/DFF 无损格式，浏览器暂不支持直放）"
        parts[0] += "。"
        if summary["categories"]:
            cats = "、".join(f"{c['name']}（{c['playable']} 首）" for c in summary["categories"] if c["playable"] > 0)
            if cats:
                parts.append(f"分类歌单：{cats}。")
        playable_artists = [a for a in summary["top_artists"] if a["playable"] > 0]
        if playable_artists:
            shown = "、".join(a["name"] for a in playable_artists[:18])
            parts.append(f"主要歌手（共 {summary['artist_count']} 位）包括：{shown}等。")
        parts.append("直接说歌手名、歌名或“来一首纯音乐”即可播放。")
        return "".join(parts), summary

    def _indexed_songs(self, title, artist=""):
        needle = compact(title)
        if not needle:
            return []
        matches = []
        with closing(self.lookup_library.connect()) as db:
            rows = db.execute("""SELECT m.*, s.config FROM media m JOIN sources s ON s.id=m.source
                                 WHERE m.kind='audio' AND instr(m.searchable,?)>0""", (needle,))
            for row in rows:
                source = json.loads(row["config"])
                edition = compact(row["title"]) != needle
                if edition and song_title_key(row["title"]) != needle:
                    continue
                credit = artist_credit(row, source, artist) if artist else None
                if artist and not credit:
                    continue
                parts = Path(row["rel"]).parts
                name = row["artist"] or (artist if credit == "folder" else "")
                if not name and len(parts) == 2:
                    name, credit = parts[0], "folder"
                rank = (source["kind"] != "local", edition, credit == "folder", row["path"].casefold())
                matches.append((rank, {"media_id": row["media_id"], "title": row["title"], "artist": name,
                                       "artist_source": credit or ("tag" if row["artist"] else ""),
                                       "source": row["source"], "source_kind": source["kind"]}))
        return [item for _, item in sorted(matches, key=lambda pair: pair[0])]

    def _indexed_artist(self, name):
        with closing(self.lookup_library.connect()) as db:
            rows = db.execute("""SELECT m.rel, m.artist, s.config FROM media m JOIN sources s ON s.id=m.source
                                 WHERE m.kind='audio' AND instr(m.searchable,?)>0""", (compact(name),))
            return any(artist_credit(row, json.loads(row["config"]), name) for row in rows)

    async def named_request(self, text, *, focused=False, artist_collection=False):
        value = unicodedata.normalize("NFKC", normalize_colloquial_erhua(text)).strip().rstrip("。!")
        value = polite_audio_request(value.rstrip("?").rstrip(), asked=value.endswith("?")) or value
        value = DISCOURSE_LEADIN.sub("", value).strip() or value
        if not 1 <= len(value) <= 100 or re.match(r"(?:别|不要|不用|不能|不必|不想|请勿|为什么|如何|怎么)", value):
            return None
        if reaction_reply(text) or (not focused and greeting_reply(text)):
            return None
        listing = re.match(r"(?:(?:请|帮我|麻烦|给我)\s*)*(?:(?:只|仅)(?:列出?|看(?:看)?)|列出)\s*", value)
        if listing:
            value = value[listing.end():]
            value = re.sub(r"\s*[,;]?\s*(?:先|暂时)?(?:别|不要|不用|不必|请勿)(?:自动)?(?:播放|播|放)$", "", value)
            value = re.sub(r"(?:的)?(?:全部|所有|不同|各个)?版本$", "", value.strip()).strip()
        if not value or re.search(r"[?,，;；\n]", value):
            return None
        if not listing and not NEGATION.search(value) and (pick := ARTIST_PICK.fullmatch(value)) and (focused or pick["play"]):
            artist = pick["artist"].strip()
            if artist and await asyncio.to_thread(self._indexed_artist, artist):
                return {"action": "listen", "kind": "audio", "query": artist, "artist": artist, "online": False, "mode": "track"}
        match = re.fullmatch(r"(?:(?:请|麻烦|帮我|给我)\s*)?(?P<verb>我想听|我要听|想听|播放(?:\s*一?首)?|"
                             r"放(?:\s*(?:一?首|一下))?|播(?:\s*(?:一?首|一下))?|来\s*一首|搜索|查找)?"
                             r"\s*(?P<name>.+)", value)
        if not match:
            return None
        phrase = match["name"].strip()
        quoted = phrase.startswith("《") and phrase.endswith("》")
        phrase = phrase.strip(" 《》")
        if not phrase or phrase in {"我在", "谢谢", "再见", "好的", "算了", "嗯", "好"} and not (quoted or match["verb"]):
            return None
        verb = re.sub(r"\s+", "", match["verb"] or "")
        bare_play_verb = verb in {"放", "播"}
        def lookup_phrase(candidate):
            hits = self._indexed_songs(candidate)
            if hits:
                return candidate, ""
            for split in (m.start() for m in re.finditer("的", candidate)):
                artist, title = candidate[:split].strip(), candidate[split + 1:].strip(" 《》")
                if not (artist and title):
                    continue
                if artist_collection:
                    matches = bool(self._indexed_songs(title, artist))
                else:
                    matches = bool(self._indexed_songs(title)) and self._indexed_artist(artist)
                if matches:
                    return title, artist
            return None
        def lookup():
            found = lookup_phrase(phrase)
            if found:
                return found
            trimmed = re.sub(r"(?:吧|呗|呀|啊|好了)$", "", phrase).strip(" 《》")
            if trimmed and trimmed != phrase and (verb or quoted):
                return lookup_phrase(trimmed)
            return None
        target = await asyncio.to_thread(lookup)
        if not target and bare_play_verb and not quoted:
            # Bare 放/播 without 一首/一下/《 only triggers on verified indexed songs to avoid false matches like 放心/放松.
            return None
        trimmed_phrase = re.sub(r"(?:吧|呗|呀|啊|好了)$", "", phrase).strip(" 《》") or phrase
        if not target and verb and verb not in {"搜索", "查找"} and (
                quoted or (re.fullmatch(r"(?:播放|放|播|来)一?首", verb)
                           and not re.search(
                               r"随便|随机|合适|适合|好听|^(?:首|个|那个|这|第)|的(?:歌|音乐|歌曲)$|"
                               r"^(?:纯音乐|轻音乐|助眠|睡前|舒缓|放松|背景音乐|国风|古风|流行|儿歌)(?:的?(?:歌|音乐|歌曲))?$",
                               trimmed_phrase))):
            target = trimmed_phrase, ""
        if not target:
            return None
        title, artist = target
        play = not listing and verb not in {"搜索", "查找"} and bool(verb or artist or focused or quoted)
        return {"action": "named_song", "title": title, "artist": artist, "mode": "track", "play": play}

    def _available_songs(self, title, artist, *, browser_audio=False, exact_title=False, source_kind=None):
        rows = self._indexed_songs(title, artist)
        if exact_title:
            rows = [row for row in rows if track_key(row["title"]) == track_key(title)]
        if source_kind:
            rows = [row for row in rows if row["source_kind"] == source_kind]
        items, sources = [], []
        problems = {}
        unsupported = set()
        for row in rows:
            if items and items[0]["source_kind"] != row["source_kind"]:
                break
            if row["source"] not in sources:
                sources.append(row["source"])
            if problems.get(row["source"], {}).get("state") == "offline":
                continue
            try:
                item, opened = self.library.open_record(row["media_id"])
                with opened as stream:
                    if not stream.read(1):
                        continue
            except OSError as exc:
                problems[row["source"]] = {"id": row["source"], "state": access_state(exc)}
                continue
            if browser_audio and not browser_audio_supported(item):
                unsupported.add(Path(item["path"]).suffix.lower())
                continue
            item.update(artist=row["artist"], artist_source=row["artist_source"])
            items.append(item)
            if len(items) == 6:
                break
        return {"items":items, "consulted_sources":sources, "indexed":bool(rows),
                "unavailable_sources":list(problems.values()), "unsupported_audio":sorted(unsupported)}

    def recover_track_copy(self, selected):
        try:
            with transport_errors():
                _, handle = self.library.open_record(selected["media_id"], kinds={"audio"})
                with handle as stream:
                    if stream.read(1):
                        return None
            reason = "stale"
        except OSError as exc:
            reason = access_state(exc)
        alternate = "nas" if selected["source_kind"] == "local" else "local"
        found = self._available_songs(selected["title"], selected["artist"], browser_audio=True,
                                      exact_title=True, source_kind=alternate)
        item = next((row for row in found["items"] if row.get("artist_source") != "folder" and
                     track_key(row["artist"]) == track_key(selected["artist"])), None)
        if item:
            found["unavailable_sources"].insert(0, {"id": selected["source"], "state": reason})
            return item, found
        return None

    def prepare_track_resume(self, selected, stop):
        """Find a byte-identical alternate without opening unrelated catalogue entries."""
        deadline = monotonic() + RESUME_PREPARE_SECONDS
        alternate = "nas" if selected["source_kind"] == "local" else "local"
        with closing(self.library.connect()) as db:
            original = db.execute("SELECT size,modified,path FROM media WHERE media_id=? AND kind='audio'",
                                  (selected["media_id"],)).fetchone()
            if (not original or not 0 < original["size"] <= RESUME_MAX_BYTES
                    or selected.get("_audio_index_version") != [original["size"], original["modified"]]):
                return None
            rows = db.execute("""SELECT m.media_id,m.path,m.title,m.artist FROM media m JOIN sources s ON s.id=m.source
                               WHERE m.kind='audio' AND m.size=? AND json_extract(s.config,'$.kind')=?
                               AND instr(m.searchable,?)>0 ORDER BY m.media_id""",
                              (original["size"], alternate, compact(selected["title"])))
            extension = Path(original["path"]).suffix.lower()
            title, artist = track_key(selected["title"]), track_key(selected["artist"])
            candidates = []
            for row in rows:
                if (row["artist"] and track_key(row["title"]) == title and track_key(row["artist"]) == artist
                        and Path(row["path"]).suffix.lower() == extension):
                    candidates.append(row["media_id"])
                    if len(candidates) == 3:
                        break
        if not candidates or original["path"] != selected["path"]:
            return None
        primary = self._hash_track(selected["media_id"], original["size"], stop, deadline)
        if not primary or primary[1][2:] != (original["size"], original["modified"]):
            return None
        for candidate in candidates:
            if stop.is_set() or monotonic() >= deadline:
                break
            try:
                verified = self._hash_track(candidate, original["size"], stop, deadline)
            except (OSError, ValueError, KeyError):
                continue
            if verified and verified[2] == primary[2]:
                return verified[:2]
        return None

    def _hash_track(self, media_id, size, stop, deadline):
        if stop.is_set() or monotonic() >= deadline:
            return None
        version = self.library.audio_version(media_id)
        if version[2] != size:
            return None
        digest = hashlib.sha256()
        with transport_errors():
            item, handle = self.library.open_record(media_id, kinds={"audio"})
            with handle as source:
                if item["path"] != version[0]:
                    return None
                remaining = size
                while remaining and not stop.is_set() and monotonic() < deadline:
                    block = source.read(min(remaining, 256 * 1024))
                    if not block:
                        return None
                    digest.update(block)
                    remaining -= len(block)
                if remaining or stop.is_set() or monotonic() >= deadline or source.read(1):
                    return None
        if self.library.audio_version(media_id) == version:
            return item, version, digest.digest()
        return None

    def resolve_track_resume(self, proof):
        item, version = proof
        if self.library.audio_version(item["media_id"]) != version:
            return None
        return item, {"unavailable_sources": [], "consulted_sources": [item["source"]]}

    def _open_media(self, key):
        item, stream = self.library.open_record(key, kinds={"audio","video"})
        mime = mimetypes.guess_type(item["path"])[0] or "application/octet-stream"
        return stream, mime

    async def stream(self, request):
        key = request.match_info["media_id"]
        if not re.fullmatch(r"[a-f0-9]{32}", key):
            raise web.HTTPNotFound()
        try:
            source, mime = await asyncio.to_thread(self._open_media, key)
        except FileNotFoundError:
            raise web.HTTPNotFound() from None
        except PermissionError:
            raise web.HTTPForbidden(text="没有该媒体的读取权限。") from None
        except sqlite3.DatabaseError:
            raise web.HTTPServiceUnavailable(text="本地媒体索引暂时无法读取。") from None
        except SourceUnavailableError:
            raise web.HTTPServiceUnavailable(text="媒体来源当前不可用。") from None
        response = None
        try:
            with transport_errors():
                size = await asyncio.to_thread(source.seek, 0, os.SEEK_END)
            requested = request.headers.get("Range", "")
            start, stop = 0, size
            if requested:
                try:
                    byte_range = request.http_range
                    start, stop, _ = byte_range.indices(size)
                    if start >= stop or (requested.lower().startswith("bytes=-") and byte_range.start == 0):
                        raise ValueError("文件中不存在这段数据")
                except ValueError:
                    raise web.HTTPRequestRangeNotSatisfiable(headers={"Content-Range": f"bytes */{size}"}) from None
            headers = {"Content-Type": mime, "Content-Length": str(stop - start),
                       "X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-store", "Accept-Ranges": "bytes"}
            if requested:
                headers["Content-Range"] = f"bytes {start}-{stop-1}/{size}"
            if request.method != "HEAD":
                with transport_errors():
                    await asyncio.to_thread(source.seek, start)
            response = web.StreamResponse(status=206 if requested else 200, headers=headers)
            await response.prepare(request)
            if request.method != "HEAD":
                remaining = stop - start
                while remaining:
                    with transport_errors():
                        chunk = await asyncio.to_thread(source.read, min(remaining, 256 * 1024))
                    if not chunk:
                        response.force_close()
                        break
                    await response.write(chunk)
                    remaining -= len(chunk)
            return response
        except OSError:
            if response is None:
                raise web.HTTPServiceUnavailable(text="媒体来源当前不可用。") from None
            if request.transport:
                request.transport.close()
            raise asyncio.CancelledError from None
        finally:
            # The share may disconnect after the response body has been sent.
            with suppress(OSError), transport_errors():
                await asyncio.to_thread(source.close)

    async def stop(self, turn):
        await json_command(["local_media.playback", "cancel", "--session", turn["chat_id"],
                            "--command-id", turn["id"] + "-cancel", "--target", turn["id"] + "-play_last",
                            "--db", str(self.player_db), "--library-db", str(self.db)])

    async def execute(self, intent, context, turn):
        if intent["action"] != "index_unavailable":
            try:
                return await self._execute(intent, context, turn)
            except sqlite3.DatabaseError:
                pass
        return "本地媒体索引暂时无法读取。", {"items": [], "selected": None, "autoplay": False,
                                              "online_calls": 0, "index_unavailable": True}

    async def _execute(self, intent, context, turn):
        action = intent["action"]
        args = ["--db", str(self.db)]
        base = ["local_media.media_cli"]
        data = dict(context or {"items": [], "query": ""})
        proposed = data.pop("suggested", None)
        playback_audio = data.pop("_playback_audio", None)
        for name in ("playback", "play_mode", "announcement", "metadata", "frame_search", "retry_track_source",
                     "recovered_from", "resume_position_s", "_music_preference_versions"):
            data.pop(name, None)
        data.update(online_calls=0, autoplay=False, show_audio=action not in {"status", "catalog", "scan", "set_library", "identify", "describe", "no_play", "suggest"})
        if action == "catalog":
            text, summary = await asyncio.to_thread(self.format_catalog)
            data["catalog"] = summary
            return text, data
        recent_song = None
        if intent.get("avoid_recent_song") and context:
            recent_song = context.get("browser_playback") or context.get("selected")
        if action == "search_frame_text":
            query, title, start = intent["query"], intent["title"], intent["start"]
            data.update(items=[], query=query, selected=None)
            if not compact(title) or not compact(query):
                return "请写下片名和要查找的画面文字。", data
            found = await asyncio.to_thread(self._local_search, title, "video", 6)
            data.update(consulted_sources=found["consulted_sources"], unavailable_sources=found["unavailable_sources"])
            item = next((row for row in found["items"] if compact(title) in compact(row["title"])), None)
            if not item:
                issues = describe_sources(found["unavailable_sources"]) if found["unavailable_sources"] else ""
                return f"媒体库里没有找到可读取的《{title}》。" + issues, data
            try:
                items, scan = await frame_text.search(self.library, item, query, start)
            except TimeoutError:
                return f"《{item['title']}》的画面取样或文字识别超时，这次查询未完成。", data
            except (OSError, ValueError, RuntimeError) as error:
                return f"《{item['title']}》的画面文字查询未完成。{error}", data
            data.update(items=items, frame_search=scan)
            if start >= scan["duration_s"]:
                return f"《{item['title']}》全长 {subtitle_time(scan['duration_s'])}，已超出影片范围。", data
            scope = (f"《{item['title']}》{subtitle_time(start)} 至 {subtitle_time(scan['end_s'])}，"
                     f"每 {scan['interval_s']} 秒取样，共识别 {scan['sampled']} 张画面。")
            more = (f"接着查可说“查《{item['title']}》从{int(scan['end_s'])}秒开始画面里的文字『{query}』”。"
                    if scan["end_s"] < scan["duration_s"] else "")
            if not items:
                return scope + f"这些取样画面中没有识别到“{query}”。" + more, data
            lines = [f"{n}. {subtitle_time(row['subtitle']['start_s'])}　{row['subtitle']['excerpt']}"
                     for n, row in enumerate(items, 1)]
            return scope + "\n" + "\n".join(lines) + "\n点选结果可从对应画面播放。", data
        if action == "search_subtitles":
            query = intent["query"]
            if not any(char.isalnum() for char in query):
                data.update(items=[], query=query, selected=None)
                return "请写下要查找的台词。", data
            found = await asyncio.to_thread(self.library.search_subtitles, query)
            data.update(**found, query=query, selected=None)
            if not found["items"]:
                missing = "、".join(s["id"] for s in found["unavailable_sources"])
                if missing:
                    hint = "可以说“更新媒体索引”来扫描旁挂字幕。" if any(
                        s["state"] == "unindexed" for s in found["unavailable_sources"]) else ""
                    return f"可用视频字幕中没有找到这句台词。来源 {missing} 当前未就绪。" + hint, data
                return "已索引的视频字幕中没有找到这句台词。", data
            lines = []
            for n, item in enumerate(found["items"], 1):
                cue = item["subtitle"]
                lines.append(f"{n}. 《{item['title']}》 {subtitle_time(cue['start_s'])}　{cue['excerpt']}")
            return "\n".join(lines) + "\n点选结果可以从这句台词开始播放。", data
        if action == "playback_note":
            data["show_audio"] = False
            if identified := intent.get("identified_audio"):
                data["_identified_audio"] = identified
            return intent["note"], data
        async def play(op, *extra):
            operation_id = turn["id"] + "-" + op
            if op == "discover_preview":
                operation_id += "-" + extra[-1]
                return await asyncio.to_thread(apply_playback, op, session=turn["chat_id"], command_id=operation_id,
                                               db=self.player_db, library_db=self.db, media_id=extra[-1])
            return await json_command(["local_media.playback", op, "--session", turn["chat_id"],
                                       "--command-id", operation_id, "--db", str(self.player_db),
                                       "--library-db", str(self.db), *extra])

        async def choose_audio(items):
            tracks = [item for item in items if item.get("kind") == "audio" and item.get("source_kind") in {"local", "nas"}]
            tracks = [item for item in tracks if browser_audio_supported(item)]
            blocked_ids = set(intent.get("_blocked_media_ids") or ())
            fav_ids = set(intent.get("_favorite_media_ids") or ())
            if blocked_ids and tracks:
                non_blocked = [item for item in tracks if item.get("media_id") not in blocked_ids]
                if non_blocked:
                    tracks = non_blocked
            if items and not tracks:
                return None, "当前歌单没有本页播放器支持的音轨。"
            message = "这份歌单里的歌曲目前都无法打开。"
            random_song = intent.get("random_song")
            if random_song and action == "select":
                shuffle(tracks)
                tracks.sort(key=lambda item: (item.get("media_id") not in fav_ids, item["source_kind"] != "local"))
            elif fav_ids and not intent.get("change_track"):
                tracks.sort(key=lambda item: item.get("media_id") not in fav_ids)
            if intent.get("change_track") and context:
                previous = context.get("browser_playback") or context.get("selected") or {}
                if not random_song:
                    index = next((i for i, item in enumerate(tracks) if item["media_id"] == previous.get("media_id")), None)
                    if index is not None:
                        tracks = tracks[index + 1:] + tracks[:index + 1]
                previous_title = song_title_key(previous.get("title"))
                if recent_song:
                    tracks = [item for item in tracks if not same_song(item, recent_song)]
                    message = "这份歌单里没有其他可播放的歌曲。"
                elif intent.get("require_different"):
                    tracks = [item for item in tracks if item["media_id"] != previous.get("media_id")
                              and (not previous_title or song_title_key(item.get("title")) != previous_title
                                   or (previous.get("artist") and item.get("artist") and
                                       compact(previous["artist"]) != compact(item["artist"])))]
                    message = "这份歌单里没有其他可播放的歌曲。"
                elif previous_title:
                    tracks.sort(key=lambda item: song_title_key(item.get("title")) == previous_title)
            offline = set()
            for item in tracks:
                if item["source"] in offline:
                    continue
                result = await play("discover_preview", "--media-id", item["media_id"])
                if result["status"] == "preview_available":
                    return item, ""
                if result["status"] == "unavailable":
                    reason = result.get("reason")
                    if reason == "offline":
                        offline.add(item["source"])
                    message = describe_sources([{"id": item["source"], "state": reason}])
                    continue
                if result["status"] != "not_found":
                    return None, "播放器当前无法切换歌曲。"
            return None, message

        if action == "video_page":
            item = {"kind":"video", "source_kind":"online", "url":intent["url"], "title":intent["host"] + " 视频"}
            data.update(items=[item], selected=None, query="", consulted_sources=[])
            return "已打开影像资料，点击片源观看。", data
        if action == "retry_named":
            original = await self.named_request(intent["text"], focused=True)
            if original:
                return await self.execute({**original, "play": True}, context, turn)
            return "这段对话里暂时没有待播放的曲目。", {"items": [], "selected": None, "autoplay": False, "online_calls": 0}
        if action == "named_song":
            title = str(intent.get("title") or "").strip()
            artist = str(intent.get("artist") or "").strip()
            if not title or len(title) > 160 or len(artist) > 100:
                raise ValueError("点歌需要曲名，歌手可选。")
            play_requested = intent.get("play", True)
            found = await asyncio.to_thread(self._available_songs, title, artist, browser_audio=play_requested)
            indexed = found.pop("indexed")
            items, problems = found["items"], found["unavailable_sources"]
            label = (artist + "的" if artist else "") + f"《{title}》"
            data = {**found, "selected": items[0] if items and browser_audio_supported(items[0]) else None, "query": label,
                    "autoplay": False, "show_audio": bool(items), "online_calls": 0}
            if not items:
                if problems:
                    return f"暂时无法打开{label}。" + describe_sources(problems), data
                if found["unsupported_audio"]:
                    return f"曲库里有{label}，现有版本的格式暂不能在本页播放。", data
                return (f"曲库里有{label}，但文件当前无法打开。" if indexed else f"当前媒体索引里没有{label}。"), data
            if not play_requested:
                return "\n".join(f"{n}. 《{item['title']}》" + (f" · {item['artist']}" if item["artist"] else "")
                                 for n, item in enumerate(items, 1)), data
            return await self.execute({"action": "select", "index": 1, "play": True, "mode": "track",
                                       "retry_track_source": True}, data, turn)
        if action == "track_label":
            title, artist = intent["title"], intent["artist"]
            play_requested = intent["play"]
            def exact(items):
                return [item for item in items if item.get("kind") == "audio" and item.get("source_kind") in {"local", "nas"}
                        and track_key(item.get("title")) == track_key(title) and track_key(item.get("artist")) == track_key(artist)
                        and (not play_requested or browser_audio_supported(item))]
            items = data.get("items") or []
            matches = exact(items)
            if matches and play_requested:
                preferred = matches[0]
                if (preferred["source_kind"] != "local" or
                        not await asyncio.to_thread(self.library.resolve, preferred["media_id"])):
                    matches = []
            if not matches:
                query = f"{title} {artist}"
                found = await asyncio.to_thread(self._available_songs, title, artist,
                                                 browser_audio=play_requested, exact_title=True)
                found.pop("indexed")
                matches = found["items"]
                tagged = [item for item in matches if item.get("artist_source") != "folder"]
                matches = (tagged or matches)[:6]
                items = matches
                data.update(found, items=items, query=query, selected=None)
                if not matches:
                    if found["unavailable_sources"]:
                        return describe_sources(found["unavailable_sources"]), data
                    if found["unsupported_audio"]:
                        return f"曲库里有《{title}》的“{artist}”版本，现有格式暂不能在本页播放。", data
                    return f"当前可用媒体库没有找到曲名《{title}》且歌手标注为“{artist}”的音轨。", data
            index = next(i for i, item in enumerate(items, 1) if item["media_id"] == matches[0]["media_id"])
            answer, view = await self.execute({"action": "select", "index": index, "play": intent["play"],
                                               "mode": intent["mode"], "retry_track_source": True}, data, turn)
            if len(matches) > 1:
                ids = {item["media_id"] for item in matches}
                versions = [f"{i}. {version_label(item, items) or item['title']}" for i, item in enumerate(items, 1)
                            if item.get("media_id") in ids]
                answer += "\n同名音轨可按序号选择：\n" + "\n".join(versions)
            return answer, view
        if action in {"status", "scan"}:
            state = await json_command([*base, action, *args])
            lines = [f"{s.get('label', s['id'])} · {s['path']} · {s['count']} 项 · "
                     + {"ready": "可用", "offline": "失联", "denied": "读取权限受限", "partial": "部分可读", "new": "待建立索引"}.get(s["state"], s["state"])
                     for s in state["sources"]]
            return "\n".join(lines) or "目前没有配置媒体来源。", data
        if action == "set_library":
            result = await play("set_library", "--root", intent["root"])
            if result["status"] != "library_selected":
                return "这个目录不在已配置的媒体来源中。", data
            data["root"] = result["root"]
            return "已选择媒体目录 " + result["root"] + "。", data
        if action == "identify":
            question = intent.get("playback_question")
            receipt = data.get("browser_playback") or {}
            live = intent.get("player") or {}
            if (intent.get("allow_selection") and data.get("selected")
                    and (live.get("state") == "idle" or (not live and not receipt))):
                question = None
            if question == "current" and live.get("state") == "idle":
                return "当前页面没有正在播放的音乐。", data
            if question == "current" and not live:
                if not receipt.get("title"):
                    return "没有收到当前页面的播放器状态，暂时无法确认在播哪首。", data
                if playback_audio:
                    data["_identified_audio"] = playback_audio
                return f"上一次浏览器确认播放的是《{receipt['title']}》。当前是否仍在播放，我没有实时状态。", data
            if question == "history" and not receipt.get("title"):
                return "这段对话还没有曲目开始播放的浏览器回执。", data
            item = (live if question == "current" else receipt if question == "history" else data.get("selected")) or {}
            if not item:
                return "这段对话还没有选中音轨。", data
            name = f"《{item['title']}》" + (f"（{item['artist']}）" if item.get("artist") else "")
            if question == "history":
                if playback_audio:
                    data["_identified_audio"] = playback_audio
                return "浏览器上一次开始播放的是" + name + "。", data
            if question == "current":
                if live.get("_audio"):
                    data["_identified_audio"] = live["_audio"]
                template = {"playing": "当前浏览器正在播放{}。", "paused": "{}已暂停。", "stopped": "{}已停止。", "ended": "{}已播放结束。",
                            "buffering": "{}正在缓冲。", "failed": "{}播放失败。"}
                return template[live["state"]].format(name), data
            return "你刚才选中的是" + name + "。", data
        if action == "no_play":
            return "这次没有发起新的播放。", data
        if action == "suggest":
            n = intent["index"]
            item = data["items"][n - 1]
            data["suggested"] = item
            name = f"《{item['title']}》" + (f"（{item['artist']}）" if item.get("artist") else "")
            if intent["previous_choice"]:
                return f"你刚才说的是第 {n} 首{name}。要播放这首吗？", data
            return f"从刚才的候选里，我推荐第 {n} 首{name}。要听这首吗？", data
        if action == "describe":
            index = intent["index"] - 1
            items = data.get("items") or []
            audio_requested = intent.get("kind") == "audio"
            if not 0 <= index < len(items):
                if audio_requested:
                    data["_identified_audio"] = {"unavailable_ordinal": index + 1}
                return f"这份列表共 {len(items)} 项，没有第 {index + 1} 项。", data
            item = items[index]
            if audio_requested and item.get("kind") != "audio":
                data["_identified_audio"] = {"unavailable_ordinal": index + 1}
                return f"第 {index + 1} 项是{LABELS.get(item.get('kind'), '其他媒体')}《{item['title']}》。", data
            if item.get("kind") == "audio" and item.get("source_kind") in {"local", "nas"} and item.get("media_id"):
                data["_identified_audio"] = item
            name = f"《{item['title']}》" + (f"（{item['artist']}）" if item.get("artist") else "")
            return f"第 {index + 1} 项是{name}。", data
        if action in {"search", "play_match", "listen", "watch"}:
            query = intent.get("query") or ""
            kind = intent.get("kind", "audio" if action == "play_match" else None)
            if intent.get("online"):
                args = [*base, "search", query, *args, "--limit", "6", "--online"]
                if kind:
                    args.extend(["--kind", kind])
                found = await json_command(args)
            else:
                found = await asyncio.to_thread(self._local_search, query, kind, 6, intent.get("artist"),
                                                action == "listen", exclude_song=recent_song,
                                                random_order=intent.get("random_song", False),
                                                preferred_artists=intent.get("preferred_artists", ()),
                                                recent_audio=intent.get("recent_audio", ()),
                                                folder_hint=intent.get("folder_hint"),
                                                exclude_keywords=intent.get("exclude_keywords", ()),
                                                prefer_keywords=intent.get("prefer_keywords", ()))
            items = found["items"]
            blocked_ids = set(intent.get("_blocked_media_ids") or ())
            fav_ids = set(intent.get("_favorite_media_ids") or ())
            if blocked_ids and items:
                items = [it for it in items if it.get("media_id") not in blocked_ids]
            if fav_ids and items and not intent.get("change_track"):
                items = sorted(items, key=lambda it: it.get("media_id") not in fav_ids)
            data = {**data, "items": items, "query": query, "online_calls": found["online_calls"],
                    "consulted_sources": found.get("consulted_sources", []), "autoplay": False, "selected": None}
            problems = found["unavailable_sources"]
            data["unavailable_sources"] = problems
            if not items:
                if found.get("unsupported_audio"):
                    formats = "、".join(ext[1:].upper() for ext in found["unsupported_audio"])
                    return f"在可用曲库中只找到了 {formats} 音轨，当前网页播放器无法播放这种格式。", data
                if problems:
                    return describe_sources(problems), data
                if found["status"] == "online_error":
                    return "本地媒体库没有匹配项，Wikimedia Commons 查询失败。" + found["error"], data
                if intent.get("artist"):
                    return f"在可用媒体库里没有找到归在“{query}”名下的歌曲。", data
                if recent_song:
                    return "曲库中没有找到其他可播放的歌曲。", data
                return ("本地和 Wikimedia Commons 均未找到匹配项。" if found["online_calls"] else "当前媒体库没有找到匹配项。"), data
            if found["status"] == "online":
                return "\n".join(f"{i}. {m['title']}\n{m['url']}" for i, m in enumerate(items, 1)), data
            lines = [f"{i}. {m['title']}" + (f" · {m['artist']}" if m["artist"] else "")
                     + f" · {m['source_label']}（{LABELS[m['kind']]}）"
                     + (f" · {name}" if (name := version_label(m, items)) else "") for i, m in enumerate(items, 1)]
            if action == "listen" and (intent.get("artist") or not query):
                data["selected"], message = await choose_audio(items)
                if message:
                    return message, data
            elif items[0]["kind"] == "audio":
                result = await play("discover_preview", "--media-id", items[0]["media_id"])
                if result["status"] == "preview_available":
                    data["selected"] = items[0]
            elif items[0]["kind"] == "video":
                data["selected"] = items[0]
                if action == "watch":
                    data.update(autoplay=True, play_mode="video")
                    return f"正在打开《{items[0]['title']}》。\n" + "\n".join(lines), data
            if action == "listen" and not data.get("selected"):
                return "找到了匹配项，目前无法打开第一首音轨。", data
            if action == "search":
                hint = "\n点击片名即可播放。" if items[0]["kind"] == "video" else (
                    "\n可以试听第一条，或输入“播放第 2 首”。" if len(items) > 1 and data["selected"] else "")
                return "\n".join(lines) + hint, data
        if action == "inspect":
            item = data.get("selected")
            if not item:
                return "当前没有选中音轨，请先从媒体库检索。", data
            info = await json_command([*base, "inspect", item["media_id"], *args])
            data["metadata"] = info
            return json.dumps(info, ensure_ascii=False), data
        if action == "select" and intent.get("delegated"):
            data["selected"], message = await choose_audio(data["items"])
            if message:
                if intent.get("fallback_local"):
                    return await self.execute({**intent, "action": "listen", "query": "", "kind": "audio",
                                               "online": False}, context, turn)
                return message, data
        elif action == "select":
            items = data.get("items") or []
            selected = data.get("selected") or {}
            cue_navigation = intent.get("cue_navigation")
            identified = intent.get("identified_audio")
            if intent.get("current"):
                item = identified or proposed or selected or (items[0] if cue_navigation and items else None)
                if identified:
                    data.update(_identified_audio=identified, show_audio=False)
                    if "unavailable_ordinal" in identified:
                        return f"刚才问的第 {identified['unavailable_ordinal']} 项没有可播放的音轨。可以指定歌名或有效序号。", data
                if not item:
                    return "这段对话还没有选中音轨，请先搜索歌曲或说出歌名。", data
            else:
                if not items:
                    return "这段对话还没有候选列表，请先搜索歌曲或说出歌名。", data
                if "offset" in intent:
                    current = next((n for n, item in enumerate(items) if same_media_choice(item, selected)), None)
                    if current is None:
                        if not cue_navigation:
                            return "还没有选中列表里的歌曲，请先说一个序号。", data
                        if intent["offset"] < 0:
                            return "这组结果还没有选中的片段，可以从第一段开始。", data
                        current = -1
                    index = current + intent["offset"]
                    if cue_navigation and not 0 <= index < len(items):
                        return ("已经是这组结果的第一段。" if index < 0 else "已经是这组结果的最后一段。"), data
                else:
                    index = intent["index"] - 1
                if not 0 <= index < len(items):
                    return f"这份候选列表只有 {len(items)} 项，请选第 1 至 {len(items)} 项。", data
                item = items[index]
            if intent.get("kind") == "audio" and item.get("kind") != "audio":
                data["show_audio"] = False
                return f"《{item['title']}》是{LABELS.get(item.get('kind'), '其他媒体')}，歌曲序号只用于音频。", data
            if item.get("kind") == "video" and item.get("source_kind") in {"local", "nas"}:
                if not await asyncio.to_thread(self.library.resolve, item["media_id"]):
                    return f"当前无法读取《{item['title']}》，请检查媒体来源。", data
                if cue := item.get("subtitle"):
                    label = "台词片段"
                    if cue.get("kind") == "frame_text":
                        try:
                            current = await asyncio.to_thread(self.library.video_version, item["media_id"])
                        except (OSError, ValueError):
                            current = None
                        if current != cue["version"]:
                            data.update(selected=None, items=[row for row in items if row["media_id"] != item["media_id"]])
                            return f"《{item['title']}》已变化或无法读取，请重新查找画面文字。", data
                        label = "画面"
                    elif not await asyncio.to_thread(self.library.subtitle_available, item["media_id"], cue):
                        if same_media_choice(item, selected):
                            data["selected"] = None
                        return f"《{item['title']}》的这条字幕目前不可用，请更新媒体索引后重新检索。", data
                    data.update(selected=item, autoplay=bool(intent.get("play")), play_mode="video",
                                playback={"clip_start_s":cue["start_s"], "clip_s":cue["end_s"] - cue["start_s"]})
                    return f"已选择《{item['title']}》{subtitle_time(cue['start_s'])} 的{label}。", data
                data.update(selected=item, autoplay=bool(intent.get("play")), play_mode="video")
                return f"已选择视频《{item['title']}》。", data
            if item.get("kind") != "audio" or item.get("source_kind") not in {"local", "nas"}:
                return f"选中的项目是《{item['title']}》。音频试听只适用于本地或 NAS 的音轨。", data
            if not browser_audio_supported(item):
                data["selected"] = None
                return f"已找到《{item['title']}》，这个版本的格式暂不能在本页播放。", data
            preview = await play("discover_preview", "--media-id", item["media_id"])
            if preview["status"] != "preview_available":
                if reason := preview.get("reason"):
                    return f"当前无法打开《{item['title']}》。" + describe_sources([{"id": item["source"], "state": reason}]), data
                if preview["status"] == "not_found" and selected.get("media_id") == item["media_id"]:
                    data["selected"] = None
                return f"当前无法打开《{item['title']}》。", data
            data["selected"] = item
            if identified:
                data["show_audio"] = True
                if not any(same_media_choice(item, row) for row in items):
                    data.update(items=[item], query=item["title"])
            if not intent.get("play"):
                return f"已选中《{item['title']}》，可以使用下面的音频控件试听。", data
        if not data.get("selected"):
            return "这段对话还没有选中可试听的音频。", data
        if intent.get("mode") == "track":
            item = data["selected"]
            artist = (item.get("artist") + "的") if item.get("artist") else ""
            speech = f"为你播放{artist}《{item['title']}》。"
            if item.get("artist") and any(compact(item["artist"]) == compact(name)
                                          for name in intent.get("preferred_artists", ())):
                speech = f"按你保存的音乐偏好，先放{artist}《{item['title']}》。"
            data.update(autoplay=True, play_mode="track", playback=None, announcement=speech)
            if intent.get("retry_track_source") and item.get("artist") and item.get("artist_source") != "folder":
                data["retry_track_source"] = True
            return (speech + "\n" + "\n".join(lines) if action == "listen" else speech), data
        result = await play("play_last")
        if result["status"] != "played":
            return "该音轨的测试播放器当前不可用。" + result.get("error", ""), data
        data.update(autoplay=True, playback=result, play_mode="excerpt",
                    announcement=f"为你播放《{result['title']}》的片段。")
        return (f"《{result['title']}》的 {result['clip_s']:g} 秒片段已在静音测试播放器运行。"
                "浏览器会尝试播放，也可以点击下方试听。"), data
