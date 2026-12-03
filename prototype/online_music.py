"""MOSS 550W Fused Online Open-Source Music & Synced Lyrics Engine.

Supports:
  1. Zero-key open catalogs:
     - Audius (api.audius.co) — indie, pop, lofi, electronic & global tracks
     - Internet Archive (archive.org) — classical, guzheng/folk, jazz, live & ambient audio
     - Radio Browser (api.radio-browser.info) — Chinese & international live radio streams
  2. Optional / Self-hosted protocols:
     - OpenSubsonic / Navidrome (/rest/ping.view, search3.view, getRandomSongs.view, stream.view)
     - Jamendo v3 API (Creative Commons music, requires user-supplied free client_id)
  3. Open-source synced lyrics:
     - LRCLIB (lrclib.net) — automatic fallback LRC / plain lyrics cached in SQLite

Security & isolation:
  - DPAPI-encrypted storage for Navidrome password and Jamendo client_id (matching console_settings).
  - Strict public-IP SSRF guard on all public URLs & redirect hops (allows explicit Navidrome origin only).
  - Hermetic offline mode respected when MOSS_ISOLATED_FUI=1 or MOSS_OFFLINE_ONLY=1.
"""

from __future__ import annotations

import asyncio
from contextlib import closing
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import socket  # noqa: F401 — retained so monkeypatches on online_music.socket.getaddrinfo work
import sqlite3
from tempfile import NamedTemporaryFile
from urllib.parse import quote, urlencode, urljoin, urlsplit

import aiohttp

from cognitive_utils import is_truly_public_ip  # noqa: F401
from music_prefs import parse_lrc_text  # noqa: F401
from online_music_security import (  # noqa: F401
    DEFAULT_SOURCE_ORDER,
    LOCAL_MUSIC_ONLY_RE,
    MUSIC_DOMAIN_RE,
    ONLINE_EXPLICIT_RE,
    PROVIDER_LABELS,
    PROVIDER_SHORT,
    RADIO_HINT_RE,
    _PinnedResolver,
    _ZH_TO_EN_HINTS,
    _host_is_public,
    _is_truly_public_ip,
    _media_id,
    _norm_host_idna,
    _parse_lrc_text,
    _protect_secret,
    _translate_hints,
    _unprotect_secret,
    _validate_navidrome_url,
    _validate_public_url,
    apply_config_patch,
    archive_item_to_track,
    audius_tracks_to_items,
    build_navidrome_auth_params,
    build_radiobrowser_params,
    check_subsonic_response,
    default_raw_config,
    format_public_config,
    jamendo_track_to_item,
    make_pinned_connector,
    navidrome_song_to_track,
    normalize_loaded_config,
    parse_lrclib_docs,
    parse_navidrome_structured_lyrics,
    parse_online_music_request,
    radiobrowser_station_to_track,
    resolve_public_url,
)


_CHINESE_MUSIC_CUE = re.compile(r"中文|华语|国语|粤语|国风|民谣|港台|古风")
_HAN = re.compile(r"[\u4e00-\u9fff]")
_KANA = re.compile(r"[\u3040-\u30ff]")


def _is_chinese_music_request(text: str, title: str, artist: str, category: str) -> bool:
    return bool(_CHINESE_MUSIC_CUE.search(f"{text} {title} {category}") or _HAN.search(f"{title} {artist}"))


async def resolve_song_with_chinese_fallback(resolve, intent, context, turn, *, user_text, song_args=None):
    """Keep a usable catalog result or retry a Chinese song request through Bilibili."""
    reply, view = await resolve(intent, context, turn, user_text=user_text)
    action = intent.get("action")
    if (
        action not in {"listen", "search", "named_song", "play_match", "index_unavailable"}
        or intent.get("kind") not in {None, "audio"}
        or (action == "index_unavailable" and intent.get("kind") != "audio")
        or intent.get("provider") or intent.get("explicit_radio") or intent.get("local_only")
        or LOCAL_MUSIC_ONLY_RE.search(user_text)
        or RADIO_HINT_RE.search(user_text)
    ):
        return reply, view

    request = song_args or {}
    title = str(intent.get("title") or request.get("title") or intent.get("query") or "").strip(" 《》")[:160]
    artist = str(intent.get("artist") or request.get("artist") or "").strip()[:100]
    category = str(request.get("category") or intent.get("category_label") or "").strip()
    if not _is_chinese_music_request(user_text, title, artist, category):
        return reply, view
    items = (view or {}).get("items") or []
    selected = (view or {}).get("selected") or (items[0] if items else {})
    if items or selected:
        if selected.get("provider") not in {"audius", "archive"}:
            return reply, view
        label = f"{selected.get('title') or ''} {selected.get('artist') or ''}"
        if _HAN.search(label) and not _KANA.search(label):
            return reply, view

    subject = " ".join(filter(None, (artist, title if title != artist else "")))
    if not subject or re.fullmatch(rf"(?:{_CHINESE_MUSIC_CUE.pattern})(?:的)?(?:歌曲?|音乐|流行)?", subject):
        cue = _CHINESE_MUSIC_CUE.search(f"{title} {category} {user_text}")
        style = cue.group() if cue else ""
        subject = "经典华语中文" if style in {"中文", "华语", "国语"} else style
    suffix = " 歌曲 完整版"
    query = subject[:120 - len(suffix)].rstrip() + suffix
    bili_reply, bili_view = await resolve(
        {"action": "bilibili_search", "query": query,
         "play": intent.get("play", action != "search"),
         "kind": "video", "online": True, "online_only": True},
        context, turn, user_text=user_text,
    )
    return (bili_reply, bili_view) if (bili_view or {}).get("items") else (reply, view)


def _chinese_radio_priority(station: dict) -> int:
    language = f"{station.get('language') or ''} {station.get('languagecodes') or ''}"
    if re.search(r"\b(?:mandarin|cmn)\b|普通话|普通話|国语|國語", language, re.I):
        return 0
    return 1 if re.search(r"\b(?:chinese|zh)\b|中文|华语|華語", language, re.I) else 2


class OnlineMusicHub:
    """Thread-safe online open-source music catalog, proxy resolver & lyrics cache."""

    def __init__(self, data_dir: Path, *, fetcher=None):
        self.data_dir = Path(data_dir)
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.config_path = self.data_dir / "online-music.json"
        self.cache_db_path = self.data_dir / "online_music_cache.sqlite3"
        self._fetcher = fetcher  # Optional injected async JSON/bytes callable for offline unit tests
        self._session: aiohttp.ClientSession | None = None
        self._session_loop: asyncio.AbstractEventLoop | None = None
        self._init_db()

    def _get_session(self) -> aiohttp.ClientSession:
        loop = asyncio.get_running_loop()
        if (
            self._session is None
            or self._session.closed
            or self._session_loop is not loop
            or self._session_loop.is_closed()
        ):
            self._session = aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=8))
            self._session_loop = loop
        return self._session

    async def close(self) -> None:
        if self._session is not None and not self._session.closed:
            if self._session_loop is None or self._session_loop is asyncio.get_running_loop():
                await self._session.close()
        self._session = None
        self._session_loop = None

    def _init_db(self) -> None:
        with closing(sqlite3.connect(self.cache_db_path, timeout=5)) as db, db:
            db.execute("PRAGMA journal_mode=WAL")
            db.execute("PRAGMA synchronous=NORMAL")
            db.execute(
                """CREATE TABLE IF NOT EXISTS online_tracks (
                    media_id TEXT PRIMARY KEY,
                    provider TEXT NOT NULL,
                    external_id TEXT NOT NULL,
                    title TEXT NOT NULL,
                    artist TEXT NOT NULL,
                    album TEXT NOT NULL DEFAULT '',
                    duration_s REAL,
                    live INTEGER NOT NULL DEFAULT 0,
                    stream_url TEXT NOT NULL,
                    license TEXT NOT NULL DEFAULT '',
                    meta_json TEXT NOT NULL DEFAULT '{}',
                    updated_at TEXT NOT NULL
                )"""
            )
            db.execute(
                """CREATE TABLE IF NOT EXISTS online_lyrics_cache (
                    cache_key TEXT PRIMARY KEY,
                    synced INTEGER NOT NULL DEFAULT 1,
                    lines_json TEXT NOT NULL,
                    source TEXT NOT NULL DEFAULT 'lrclib',
                    updated_at TEXT NOT NULL
                )"""
            )

    def _default_raw_config(self) -> dict:
        return default_raw_config()

    def _load_raw_config(self) -> dict:
        if not self.config_path.is_file():
            return default_raw_config()
        try:
            loaded = json.loads(self.config_path.read_text(encoding="utf-8-sig"))
        except (OSError, ValueError):
            return default_raw_config()
        return normalize_loaded_config(loaded)

    def is_isolated(self) -> bool:
        return (
            os.environ.get("MOSS_ISOLATED_FUI") == "1"
            or os.environ.get("MOSS_OFFLINE_ONLY") == "1"
        )

    def is_active(self) -> bool:
        if self.is_isolated():
            return False
        return bool(self._load_raw_config().get("enabled", True))

    def public_config(self) -> dict:
        return format_public_config(self._load_raw_config(), isolated=self.is_isolated())

    def save_config(self, patch: dict) -> dict:
        cfg = apply_config_patch(self._load_raw_config(), patch)
        staged = None
        try:
            with NamedTemporaryFile(
                mode="w", encoding="utf-8", suffix=".json", dir=self.config_path.parent, delete=False
            ) as fh:
                staged = Path(fh.name)
                json.dump(cfg, fh, ensure_ascii=False, indent=2)
                fh.write("\n")
            os.replace(staged, self.config_path)
        finally:
            if staged:
                staged.unlink(missing_ok=True)
        return self.public_config()

    async def _http_get_json(self, url: str, *, allow_internal: bool = False, timeout_s: float = 6.5):
        if self._fetcher is not None:
            return await self._fetcher(url)
        cur_url = url
        headers = {"User-Agent": "MOSS-550W/5.5 (local companion music player)"}
        timeout = aiohttp.ClientTimeout(total=timeout_s)
        for _ in range(4):
            if allow_internal:
                sess = self._get_session()
                async with sess.get(cur_url, headers=headers, timeout=timeout, allow_redirects=False) as resp:
                    if resp.status in (301, 302, 303, 307, 308):
                        loc = resp.headers.get("Location") or ""
                        nxt = urljoin(cur_url, loc)
                        if urlsplit(nxt).netloc != urlsplit(cur_url).netloc:
                            raise ValueError("拒绝跳转到配置以外的服务主机")
                        cur_url = nxt
                        continue
                    resp.raise_for_status()
                    return await resp.json(content_type=None)
            cur_url, host, pinned_ip = await resolve_public_url(cur_url, allow_http=False)
            connector = make_pinned_connector(host, pinned_ip)
            async with aiohttp.ClientSession(timeout=timeout, connector=connector) as session:
                async with session.get(cur_url, headers=headers, allow_redirects=False) as resp:
                    if resp.status in (301, 302, 303, 307, 308):
                        loc = resp.headers.get("Location") or ""
                        cur_url = urljoin(cur_url, loc)
                        continue
                    resp.raise_for_status()
                    return await resp.json(content_type=None)
        raise ValueError("重定向次数过多")

    def _cache_track(self, track: dict) -> dict:
        mid = track["media_id"]
        now_s = datetime.now(timezone.utc).isoformat(timespec="seconds")
        with closing(sqlite3.connect(self.cache_db_path, timeout=5)) as db, db:
            db.execute(
                """INSERT INTO online_tracks(
                       media_id, provider, external_id, title, artist, album,
                       duration_s, live, stream_url, license, meta_json, updated_at
                   ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                   ON CONFLICT(media_id) DO UPDATE SET
                       title=excluded.title, artist=excluded.artist, album=excluded.album,
                       duration_s=excluded.duration_s, live=excluded.live, stream_url=excluded.stream_url,
                       license=excluded.license, meta_json=excluded.meta_json, updated_at=excluded.updated_at""",
                (
                    mid,
                    track["provider"],
                    track["external_id"],
                    track["title"],
                    track["artist"],
                    track.get("album", ""),
                    track.get("duration_s"),
                    1 if track.get("live") else 0,
                    track["raw_url"],
                    track.get("license", ""),
                    json.dumps(track.get("meta", {}), ensure_ascii=False),
                    now_s,
                ),
            )
            # Prune cache cleanly above 600 rows
            db.execute(
                """DELETE FROM online_tracks WHERE media_id IN (
                       SELECT media_id FROM online_tracks ORDER BY updated_at DESC LIMIT -1 OFFSET 600
                   )"""
            )
        out = {
            "media_id": mid,
            "title": track["title"],
            "artist": track["artist"],
            "album": track.get("album", ""),
            "kind": "audio",
            "source": f"online-{track['provider']}",
            "source_kind": "online",
            "source_label": PROVIDER_LABELS.get(track["provider"], track["provider"]),
            "provider": track["provider"],
            "live": bool(track.get("live")),
            "duration_s": track.get("duration_s"),
            "license": track.get("license", ""),
            "url": f"/api/media/online-stream/{mid}",
            "available": True,
        }
        if (track.get("meta") or {}).get("cover_ref"):
            out["cover_url"] = f"/api/media/online-cover/{mid}"
        return out

    def get_cached_track(self, media_id: str) -> dict | None:
        if not media_id:
            return None
        with closing(sqlite3.connect(self.cache_db_path, timeout=5)) as db:
            row = db.execute(
                """SELECT media_id, provider, external_id, title, artist, album,
                          duration_s, live, stream_url, license, meta_json
                   FROM online_tracks WHERE media_id=?""",
                (media_id,),
            ).fetchone()
        if not row:
            return None
        meta = json.loads(row[10] or "{}")
        out = {
            "media_id": row[0],
            "provider": row[1],
            "external_id": row[2],
            "title": row[3],
            "artist": row[4],
            "album": row[5],
            "duration_s": row[6],
            "live": bool(row[7]),
            "raw_url": row[8],
            "license": row[9],
            "meta": meta,
        }
        if meta.get("cover_ref"):
            out["cover_url"] = f"/api/media/online-cover/{row[0]}"
        return out

    def _navidrome_params(self, cfg_nav: dict, extra: dict | None = None) -> tuple[str, dict]:
        return build_navidrome_auth_params(cfg_nav, extra)

    async def ping_navidrome(self, candidate: dict | None = None) -> dict:
        cfg = self._load_raw_config()["navidrome"]
        url = _validate_navidrome_url(candidate.get("url", cfg["url"]) if candidate else cfg["url"])
        user = str((candidate.get("username") if candidate else None) or cfg["username"] or "").strip()
        raw_pw = (candidate.get("password") if candidate else None) or ""
        same_target = (
            bool(cfg.get("url"))
            and urlsplit(url).netloc == urlsplit(cfg["url"]).netloc
            and user == (cfg.get("username") or "")
        )
        pw = raw_pw if raw_pw else (_unprotect_secret("navidrome", cfg.get("password_enc") or "") if same_target else "")
        if not url or not user or not pw:
            raise ValueError("请填写完整的 Navidrome 地址、用户名与密码。")
        salt = secrets.token_hex(6)
        token = hashlib.md5((pw + salt).encode("utf-8")).hexdigest()
        params = {"u": user, "t": token, "s": salt, "v": "1.16.1", "c": "MOSS550W", "f": "json"}
        doc = await self._http_get_json(f"{url.rstrip('/')}/rest/ping.view?{urlencode(params)}", allow_internal=True, timeout_s=6.0)
        sub = check_subsonic_response(doc, default_err="认证或服务异常")
        return {"ok": True, "type": sub.get("type") or "subsonic", "version": sub.get("serverVersion") or sub.get("version") or ""}

    async def ping_jamendo(self, candidate_id: str | None = None) -> dict:
        cfg_jam = self._load_raw_config()["jamendo"]
        cid = str(candidate_id or "").strip() or _unprotect_secret("jamendo", cfg_jam.get("client_id_enc") or "")
        if not cid:
            return {"ok": False, "configured": False, "detail": ""}
        if not re.fullmatch(r"[A-Za-z0-9_-]{4,64}", cid):
            return {"ok": False, "configured": True, "error": True, "detail": "Jamendo Client ID 格式无效"}
        params = {"client_id": cid, "format": "json", "audioformat": "mp32", "limit": 1}
        doc = await self._http_get_json(f"https://api.jamendo.com/v3.0/tracks/?{urlencode(params)}", timeout_s=5.5)
        hdr = (doc.get("headers") or {}) if isinstance(doc, dict) else {}
        if hdr.get("status") == "failed":
            msg = str(hdr.get("error_message") or f"code {hdr.get('code')}").strip()
            return {"ok": False, "configured": True, "error": True, "detail": f"Jamendo 校验失败：{msg}"}
        results = doc.get("results") or [] if isinstance(doc, dict) else []
        if not results:
            return {"ok": False, "configured": True, "error": True, "detail": "Jamendo 返回空结果"}
        sample = str(results[0].get("name") or "OK").strip()[:40]
        return {"ok": True, "configured": True, "detail": f"Jamendo OK ({sample})"}

    def _navidrome_song_to_track(self, s: dict) -> dict | None:
        return navidrome_song_to_track(s)

    async def _search_navidrome(self, query: str, limit: int, cfg_nav: dict) -> list[dict]:
        if not cfg_nav.get("enabled") or not cfg_nav.get("url"):
            return []
        try:
            q = (query or "").strip()
            if q:
                base, params = self._navidrome_params(cfg_nav, {"query": q, "songCount": limit, "artistCount": 0, "albumCount": 0})
                doc = await self._http_get_json(f"{base}/rest/search3.view?{urlencode(params)}", allow_internal=True)
                songs = ((doc.get("subsonic-response") or {}).get("searchResult3") or {}).get("song") or []
            else:
                base, params = self._navidrome_params(cfg_nav, {"size": limit})
                doc = await self._http_get_json(f"{base}/rest/getRandomSongs.view?{urlencode(params)}", allow_internal=True)
                songs = ((doc.get("subsonic-response") or {}).get("randomSongs") or {}).get("song") or []
        except Exception:
            return []
        return [item for s in songs[:limit] if (item := self._navidrome_song_to_track(s))]

    async def _search_audius(self, query: str, limit: int) -> list[dict]:
        q = (query or "").strip()
        if q:
            url = f"https://api.audius.co/v1/tracks/search?{urlencode({'query': q, 'limit': limit + 4})}"
        else:
            url = f"https://api.audius.co/v1/tracks/trending?{urlencode({'limit': limit + 4})}"
        try:
            doc = await self._http_get_json(url, timeout_s=5.0)
        except Exception:
            doc = None
        tracks = (doc or {}).get("data") or []
        if not tracks and q:
            hint = _translate_hints(q)
            if hint and hint != q:
                try:
                    doc2 = await self._http_get_json(
                        f"https://api.audius.co/v1/tracks/search?{urlencode({'query': hint, 'limit': limit + 4})}",
                        timeout_s=5.0,
                    )
                    tracks = (doc2 or {}).get("data") or []
                except Exception:
                    tracks = []
        return audius_tracks_to_items(tracks, limit)

    async def _search_archive(self, query: str, limit: int) -> list[dict]:
        term = _translate_hints(query) if query and query.strip() else "instrumental classical piano"
        safe_q = re.sub(r'["()\\/:]+', " ", term).strip() or "instrumental music"
        lucene = f"mediatype:(audio) AND ({safe_q}) AND format:(MP3 OR OGG OR VBR MP3)"
        url = "https://archive.org/advancedsearch.php?" + urlencode(
            {
                "q": lucene,
                "fl[]": ["identifier", "title", "creator", "downloads"],
                "sort[]": "downloads desc",
                "rows": min(8, limit + 4),
                "page": 1,
                "output": "json",
            },
            doseq=True,
        )
        try:
            doc = await self._http_get_json(url, timeout_s=5.0)
        except Exception:
            return []
        docs = ((doc.get("response") or {}).get("docs")) or []
        if not docs:
            return []

        async def resolve_item(item: dict) -> dict | None:
            ident = str(item.get("identifier") or "").strip()
            if not ident or not re.fullmatch(r"[A-Za-z0-9._-]+", ident):
                return None
            try:
                meta = await self._http_get_json(f"https://archive.org/metadata/{quote(ident, safe='')}", timeout_s=4.5)
            except Exception:
                return None
            return archive_item_to_track(item, meta)

        resolved = await asyncio.gather(*(resolve_item(d) for d in docs[: min(5, limit + 2)]), return_exceptions=True)
        return [r for r in resolved if isinstance(r, dict)][:limit]

    async def _search_radiobrowser(self, query: str, limit: int) -> list[dict]:
        params = build_radiobrowser_params(query, limit)
        stations = None
        for host in ("https://all.api.radio-browser.info", "https://de1.api.radio-browser.info"):
            try:
                stations = await self._http_get_json(f"{host}/json/stations/search?{urlencode(params)}", timeout_s=5.0)
                if isinstance(stations, list) and stations:
                    break
            except Exception:
                continue
        if not isinstance(stations, list):
            return []

        stations = [station for station in stations if isinstance(station, dict)]
        if params.get("language") == "chinese":
            stations.sort(key=_chinese_radio_priority)
        out = []
        for st in stations:
            if st.get("lastcheckok") == 0:
                continue
            codec = str(st.get("codec") or "").upper()
            if codec and codec not in ("MP3", "AAC", "AAC+", "OGG", "OPUS"):
                continue
            stream_url = str(st.get("url_resolved") or st.get("url") or "").strip()
            try:
                await resolve_public_url(stream_url, allow_http=True)
            except ValueError:
                continue
            out.append(radiobrowser_station_to_track(st, stream_url))
            if len(out) >= limit:
                break
        return out

    async def _search_jamendo(self, query: str, limit: int, cfg_jam: dict) -> list[dict]:
        cid = _unprotect_secret("jamendo", cfg_jam.get("client_id_enc") or "")
        if not cfg_jam.get("enabled") or not cid:
            return []
        q = _translate_hints(query or "")
        params = {
            "client_id": cid,
            "format": "json",
            "audioformat": "mp32",
            "limit": limit + 2,
            "order": "popularity_total",
        }
        if q:
            params["search"] = q
        try:
            doc = await self._http_get_json(f"https://api.jamendo.com/v3.0/tracks/?{urlencode(params)}", timeout_s=5.5)
        except Exception:
            return []
        out = []
        for tr in doc.get("results") or []:
            tid = str(tr.get("id") or "")
            audio_url = str(tr.get("audio") or "").strip()
            if not tid or not audio_url:
                continue
            try:
                await resolve_public_url(audio_url, allow_http=False)
            except ValueError:
                continue
            out.append(jamendo_track_to_item(tr, audio_url))
            if len(out) >= limit:
                break
        return out

    async def search_tracks(
        self,
        query: str = "",
        *,
        limit: int = 6,
        explicit_radio: bool = False,
        preferred_provider: str | None = None,
        exclude_providers: set[str] | None = None,
        blocked_ids: set[str] | None = None,
        exclude_media_id: str | None = None,
    ) -> dict:
        """Query enabled online sources concurrently, deduplicate, cache and rank playable tracks."""
        cfg = self._load_raw_config()
        if self.is_isolated() or not cfg.get("enabled", True):
            return {"items": [], "providers_consulted": []}

        blocked = blocked_ids or set()
        excluded = exclude_providers or set()
        q = (query or "").strip()
        is_radio = explicit_radio or bool(RADIO_HINT_RE.search(q))

        enabled_map = {
            "navidrome": bool(cfg["navidrome"].get("enabled") and cfg["navidrome"].get("url")),
            "audius": bool(cfg.get("audius_enabled", True)),
            "archive": bool(cfg.get("archive_enabled", True)),
            "jamendo": bool(cfg["jamendo"].get("enabled") and cfg["jamendo"].get("client_id_enc")),
            "radiobrowser": bool(cfg.get("radiobrowser_enabled", True)),
        }

        if preferred_provider and preferred_provider in DEFAULT_SOURCE_ORDER:
            targets = [preferred_provider] if (enabled_map.get(preferred_provider) and preferred_provider not in excluded) else []
        elif is_radio:
            targets = ["radiobrowser"] if (enabled_map["radiobrowser"] and "radiobrowser" not in excluded) else []
        else:
            targets = [p for p in cfg["source_order"] if enabled_map.get(p) and p != "radiobrowser" and p not in excluded]

        async def query_one(name: str) -> list[dict]:
            if name == "navidrome":
                return await self._search_navidrome(q, limit, cfg["navidrome"])
            if name == "audius":
                return await self._search_audius(q, limit)
            if name == "archive":
                return await self._search_archive(q, limit)
            if name == "jamendo":
                return await self._search_jamendo(q, limit, cfg["jamendo"])
            if name == "radiobrowser":
                return await self._search_radiobrowser(q, limit)
            return []

        raw_batches: list[list[dict]] = []
        consulted: list[str] = []
        if targets:
            consulted.extend(targets)
            gathered = await asyncio.gather(*(query_one(name) for name in targets), return_exceptions=True)
            for batch in gathered:
                if isinstance(batch, list):
                    raw_batches.append(batch)

        seen_keys: set[tuple[str, str]] = set()
        merged: list[dict] = []
        for batch in raw_batches:
            for item in batch:
                mid = item["media_id"]
                if mid in blocked or (exclude_media_id and mid == exclude_media_id):
                    continue
                dedup_key = (item["title"].casefold(), item["artist"].casefold())
                if dedup_key in seen_keys:
                    continue
                seen_keys.add(dedup_key)
                merged.append(await asyncio.to_thread(self._cache_track, item))
                if len(merged) >= limit:
                    break
            if len(merged) >= limit:
                break

        # If on-demand search produced nothing and Radio Browser is enabled, offer Chinese/genre live radio cleanly.
        if not merged and not preferred_provider and not is_radio and enabled_map.get("radiobrowser"):
            consulted.append("radiobrowser")
            for item in await self._search_radiobrowser(q, limit):
                mid = item["media_id"]
                if mid not in blocked and mid != exclude_media_id:
                    merged.append(await asyncio.to_thread(self._cache_track, item))
                if len(merged) >= limit:
                    break

        return {"items": merged, "providers_consulted": consulted}

    def resolve_stream_target(self, media_id: str, validate_url: bool = True) -> dict:
        """Resolve server-side upstream URL & SSRF policy for /api/media/online-stream/{media_id}."""
        cached = self.get_cached_track(media_id)
        if not cached:
            raise FileNotFoundError("未找到在线曲目缓存，请重新搜歌。")
        provider = cached["provider"]
        if provider == "navidrome":
            cfg_nav = self._load_raw_config()["navidrome"]
            base, params = self._navidrome_params(cfg_nav, {"id": cached["external_id"]})
            suffix = str((cached.get("meta") or {}).get("suffix") or "")
            if suffix in ("ape", "wma", "dsf", "dff", "aiff", "aif", "amr"):
                params["format"] = "mp3"
            return {
                "url": f"{base}/rest/stream.view?{urlencode(params)}",
                "allow_internal": True,
                "allowed_netloc": urlsplit(base).netloc,
                "live": False,
                "provider": provider,
            }
        allow_http = provider == "radiobrowser"
        if validate_url:
            _validate_public_url(cached["raw_url"], allow_http=allow_http)
        return {
            "url": cached["raw_url"],
            "allow_internal": False,
            "allow_http": allow_http,
            "live": bool(cached.get("live")),
            "provider": provider,
        }

    def resolve_cover_target(self, media_id: str, validate_url: bool = True) -> dict:
        """Resolve server-side artwork URL & SSRF policy for /api/media/online-cover/{media_id}."""
        cached = self.get_cached_track(media_id)
        if not cached:
            raise FileNotFoundError("未找到曲目缓存。")
        cover_ref = str((cached.get("meta") or {}).get("cover_ref") or "").strip()
        if not cover_ref:
            raise FileNotFoundError("该曲目无封面信息。")
        if cached["provider"] == "navidrome":
            cfg_nav = self._load_raw_config()["navidrome"]
            base, params = self._navidrome_params(cfg_nav, {"id": cover_ref, "size": 256})
            return {
                "url": f"{base}/rest/getCoverArt.view?{urlencode(params)}",
                "allow_internal": True,
                "allowed_netloc": urlsplit(base).netloc,
                "allow_http": False,
            }
        if validate_url:
            _validate_public_url(cover_ref, allow_http=False)
        return {
            "url": cover_ref,
            "allow_internal": False,
            "allowed_netloc": "",
            "allow_http": False,
        }

    async def browse_navidrome(self, *, kind: str = "playlists", item_id: str = "", limit: int = 18) -> dict:
        """Browse Navidrome playlists or albums and return cached track queues."""
        cfg = self._load_raw_config()
        cfg_nav = cfg["navidrome"]
        if self.is_isolated() or not cfg.get("enabled", True):
            raise ValueError("当前处于离线隔离模式或在线曲库已关闭。")
        if not cfg_nav.get("enabled") or not cfg_nav.get("url"):
            raise ValueError("尚未启用并配置 Navidrome 私有曲库。")
        mode = str(kind or "playlists").strip().lower()
        clean_id = str(item_id or "").strip()[:80]
        max_n = min(40, max(1, int(limit or 18)))

        if mode == "playlists":
            base, params = self._navidrome_params(cfg_nav)
            sub = check_subsonic_response(await self._http_get_json(f"{base}/rest/getPlaylists.view?{urlencode(params)}", allow_internal=True))
            pls = (sub.get("playlists") or {}).get("playlist") or []
            return {
                "kind": "playlists",
                "items": [
                    {
                        "id": str(pl.get("id") or ""),
                        "name": str(pl.get("name") or "Playlist").strip()[:120],
                        "song_count": int(pl.get("songCount") or 0),
                        "duration_s": float(pl["duration"]) if pl.get("duration") else None,
                    }
                    for pl in pls[:max_n] if pl.get("id")
                ],
            }
        if mode == "albums":
            base, params = self._navidrome_params(cfg_nav, {"type": "newest", "size": max_n})
            sub = check_subsonic_response(await self._http_get_json(f"{base}/rest/getAlbumList2.view?{urlencode(params)}", allow_internal=True))
            albums = (sub.get("albumList2") or {}).get("album") or []
            return {
                "kind": "albums",
                "items": [
                    {
                        "id": str(al.get("id") or ""),
                        "name": str(al.get("name") or "Album").strip()[:120],
                        "artist": str(al.get("artist") or "").strip()[:100],
                        "song_count": int(al.get("songCount") or 0),
                        "year": al.get("year"),
                    }
                    for al in albums[:max_n] if al.get("id")
                ],
            }
        if mode in ("playlist", "album"):
            if not clean_id:
                raise ValueError("缺少歌单 ID。" if mode == "playlist" else "缺少专辑 ID。")
            view = "getPlaylist.view" if mode == "playlist" else "getAlbum.view"
            base, params = self._navidrome_params(cfg_nav, {"id": clean_id})
            sub = check_subsonic_response(await self._http_get_json(f"{base}/rest/{view}?{urlencode(params)}", allow_internal=True))
            node = sub.get(mode) or {}
            entries = (node.get("entry") if mode == "playlist" else node.get("song")) or []
            tracks = [
                await asyncio.to_thread(self._cache_track, item)
                for s in entries[:max_n]
                if (item := self._navidrome_song_to_track(s))
            ]
            res = {
                "kind": mode,
                "id": clean_id,
                "name": str(node.get("name") or ("Playlist" if mode == "playlist" else "Album")).strip()[:120],
                "tracks": tracks,
            }
            if mode == "album":
                res["artist"] = str(node.get("artist") or "").strip()[:100]
            return res
        raise ValueError("不支持的浏览类型（仅支持 playlists / albums / playlist / album）。")

    async def scrobble_navidrome(self, media_id: str, *, submission: bool = True) -> dict:
        """Report playback start or completion back to Navidrome via Subsonic scrobble.view."""
        cfg = self._load_raw_config()
        cfg_nav = cfg["navidrome"]
        if not cfg.get("enabled", True) or not cfg_nav.get("enabled"):
            return {"ok": False, "skipped": True}
        cached = await asyncio.to_thread(self.get_cached_track, media_id)
        if not cached or cached.get("provider") != "navidrome":
            return {"ok": False, "skipped": True}
        try:
            base, params = self._navidrome_params(
                cfg_nav,
                {
                    "id": cached["external_id"],
                    "submission": "true" if submission else "false",
                    "time": int(datetime.now(timezone.utc).timestamp() * 1000),
                },
            )
            doc = await self._http_get_json(f"{base}/rest/scrobble.view?{urlencode(params)}", allow_internal=True, timeout_s=4.0)
            ok = (doc.get("subsonic-response") or {}).get("status") == "ok"
            return {"ok": bool(ok)}
        except Exception:
            return {"ok": False}

    async def get_lyrics(self, media_id: str, *, title: str = "", artist: str = "") -> dict:
        """Fetch synced/plain LRC lyrics via Navidrome OpenSubsonic or LRCLIB with SQLite caching."""
        cfg = self._load_raw_config()
        if self.is_isolated() or not cfg.get("lyrics_lrclib", True):
            return {"lines": [], "has_lrc": False, "source": "disabled"}

        cached_track = await asyncio.to_thread(self.get_cached_track, media_id)
        raw_title = (title or (cached_track or {}).get("title") or "").strip()
        raw_artist = (artist or (cached_track or {}).get("artist") or "").strip()
        q_title = re.sub(r"^\d{1,3}[\s._-]+", "", raw_title).strip() or raw_title
        q_artist = "" if raw_artist in {"[Unknown Artist]", "Unknown Artist", "未知歌手"} else raw_artist
        if not q_title or (cached_track and cached_track.get("live")):
            return {"lines": [], "has_lrc": False, "source": "none"}

        if cached_track and cached_track.get("provider") == "navidrome" and cfg["navidrome"].get("enabled"):
            try:
                base, params = self._navidrome_params(cfg["navidrome"], {"id": cached_track["external_id"]})
                nd_doc = await self._http_get_json(f"{base}/rest/getLyricsBySongId.view?{urlencode(params)}", allow_internal=True, timeout_s=3.5)
                nd_lines = parse_navidrome_structured_lyrics(nd_doc)
                if nd_lines:
                    return {"lines": nd_lines, "has_lrc": True, "synced": True, "source": "navidrome"}
            except Exception:
                pass

        cache_key = hashlib.sha256(f"{q_title.casefold()}|{q_artist.casefold()}".encode("utf-8")).hexdigest()[:24]

        def _read_lyrics_cache():
            with closing(sqlite3.connect(self.cache_db_path, timeout=5)) as db:
                return db.execute(
                    "SELECT synced, lines_json, source, updated_at FROM online_lyrics_cache WHERE cache_key=?",
                    (cache_key,),
                ).fetchone()

        row = await asyncio.to_thread(_read_lyrics_cache)
        if row:
            lines = json.loads(row[1] or "[]")
            if lines:
                return {"lines": lines, "has_lrc": True, "synced": bool(row[0]), "source": row[2]}
            # Retry empty misses cleanly after 300s instead of caching permanently
            try:
                age_s = (datetime.now(timezone.utc) - datetime.fromisoformat(row[3])).total_seconds()
                if age_s < 300:
                    return {"lines": [], "has_lrc": False, "synced": False, "source": row[2]}
            except Exception:
                pass

        search_q = " ".join(p for p in (q_title, q_artist) if p)
        try:
            docs = await self._http_get_json(
                f"https://lrclib.net/api/search?{urlencode({'q': search_q})}",
                timeout_s=4.5,
            )
        except Exception:
            return {"lines": [], "has_lrc": False, "source": "lrclib_error"}

        lines, synced = parse_lrclib_docs(docs)
        now_s = datetime.now(timezone.utc).isoformat(timespec="seconds")

        def _write_lyrics_cache():
            with closing(sqlite3.connect(self.cache_db_path, timeout=5)) as db, db:
                db.execute(
                    """INSERT INTO online_lyrics_cache(cache_key, synced, lines_json, source, updated_at)
                       VALUES (?, ?, ?, 'lrclib', ?)
                       ON CONFLICT(cache_key) DO UPDATE SET
                           synced=excluded.synced, lines_json=excluded.lines_json, updated_at=excluded.updated_at""",
                    (cache_key, 1 if synced else 0, json.dumps(lines, ensure_ascii=False), now_s),
                )

        await asyncio.to_thread(_write_lyrics_cache)
        return {"lines": lines, "has_lrc": bool(lines), "synced": synced, "source": "lrclib" if lines else "none"}
