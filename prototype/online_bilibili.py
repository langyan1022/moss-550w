"""MOSS 550W Bilibili Video Search & Direct BV Resolver (Leaf Module #23).

Zero imports from brain.*, core*, serve*, or media_chat*.
"""
from __future__ import annotations

import asyncio
from collections import OrderedDict
import html
import os
import re
from time import monotonic
from typing import Any, Callable
from urllib.parse import urlencode, urlsplit

import aiohttp

BVID_RE = re.compile(r"\b(BV[0-9A-Za-z]{10})\b")
_BVID_FIND_RE = re.compile(r"(?<![0-9A-Za-z])(BV[0-9A-Za-z]{10})(?![0-9A-Za-z])")
_HTML_TAG_RE = re.compile(r"<[^>]+>")
_ALLOWED_COVER_SUFFIXES = ("hdslb.com", "bilibili.com")
_DEFAULT_HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
    "Referer": "https://www.bilibili.com/", "Origin": "https://www.bilibili.com",
    "Accept": "application/json, text/plain, */*", "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
}


def extract_bvid(text: str) -> str:
    match = _BVID_FIND_RE.search(str(text or ""))
    return match.group(1) if match else ""


def strip_em_tags(text: str) -> str:
    return " ".join(html.unescape(_HTML_TAG_RE.sub("", str(text or ""))).split())


def _safe_int(val: Any) -> int:
    if isinstance(val, bool):
        return 0
    try:
        return max(0, int(float(val)))
    except (TypeError, ValueError):
        return 0


def parse_duration_sec(raw: Any) -> int:
    if raw is None or isinstance(raw, bool):
        return 0
    if isinstance(raw, (int, float)):
        return max(0, int(raw))
    text = str(raw).strip()
    if ":" in text:
        parts = text.split(":")
        if 2 <= len(parts) <= 3 and all(p.strip().isdigit() for p in parts):
            total = 0
            for part in parts:
                total = total * 60 + int(part.strip())
            return max(0, total)
        return 0
    return _safe_int(text)


def format_duration_text(seconds: int) -> str:
    sec = max(0, int(seconds or 0))
    if sec <= 0:
        return ""
    hours, rem = divmod(sec, 3600)
    minutes, secs = divmod(rem, 60)
    return f"{hours}:{minutes:02d}:{secs:02d}" if hours else f"{minutes:02d}:{secs:02d}"


def format_play_count(n: Any) -> str:
    val = _safe_int(n)
    return f"{val / 10000:.1f}万" if val >= 10000 else str(val)


def normalize_cover_url(raw: str) -> str:
    text = str(raw or "").strip()
    if not text:
        return ""
    text = ("https:" + text) if text.startswith("//") else ("https://" + text[7:] if text.lower().startswith("http://") else text)
    try:
        parts = urlsplit(text)
    except ValueError:
        return ""
    host = (parts.hostname or "").lower().rstrip(".")
    if parts.scheme != "https" or parts.username or parts.password or not host:
        return ""
    if not any(host == d or host.endswith("." + d) for d in _ALLOWED_COVER_SUFFIXES):
        return ""
    return parts.geturl()


def build_embed_url(bvid: str, *, page: int = 1, start_s: int = 0, autoplay: bool = True, danmaku: bool = False, high_quality: bool = True) -> str:
    bid = str(bvid or "").strip()
    if not BVID_RE.fullmatch(bid):
        raise ValueError(f"无效的 Bilibili BV 号: {bvid!r}")
    params: dict[str, Any] = {"bvid": bid, "p": max(1, _safe_int(page) or 1), "autoplay": int(bool(autoplay)), "danmaku": int(bool(danmaku)), "high_quality": int(bool(high_quality)), "as_wide": 1}
    if (start := _safe_int(start_s)) > 0:
        params["t"] = start
    return f"https://player.bilibili.com/player.html?{urlencode(params)}"


def _make_video_item(
    bvid: str, *, aid: int = 0, title: str = "", artist: str = "BILIBILI",
    duration_s: int = 0, play_count: int = 0, cover_url: str = "",
) -> dict[str, Any]:
    return {
        "media_id": f"bili_{bvid}", "kind": "video", "source_kind": "online",
        "provider": "bilibili", "source_label": "BILIBILI", "bvid": bvid, "aid": aid,
        "title": title or f"Bilibili {bvid}", "artist": artist or "BILIBILI",
        "duration_s": duration_s, "duration_text": format_duration_text(duration_s),
        "play_count": play_count, "play_text": format_play_count(play_count),
        "cover_url": cover_url, "url": f"https://www.bilibili.com/video/{bvid}",
        "embed_url": build_embed_url(bvid), "embed_kind": "bilibili",
    }


def normalize_search_item(raw: dict[str, Any]) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    bvid = str(raw.get("bvid") or "").strip() or extract_bvid(str(raw.get("arcurl") or ""))
    if not BVID_RE.fullmatch(bvid):
        return None
    owner = raw.get("owner") if isinstance(raw.get("owner"), dict) else {}
    stat = raw.get("stat") if isinstance(raw.get("stat"), dict) else {}
    play_raw = raw.get("play") if raw.get("play") is not None else stat.get("view", 0)
    return _make_video_item(
        bvid, aid=_safe_int(raw.get("aid")), title=strip_em_tags(raw.get("title") or ""),
        artist=strip_em_tags(raw.get("author") or owner.get("name") or ""),
        duration_s=parse_duration_sec(raw.get("duration")), play_count=_safe_int(play_raw),
        cover_url=normalize_cover_url(raw.get("pic") or raw.get("cover_url") or ""),
    )


async def _read_json(resp: Any) -> Any:
    try:
        return await resp.json(content_type=None)
    except TypeError:
        return await resp.json()


class BilibiliVideoClient:
    """Async public Bilibili video search & BV lookup client with cookie/query caches."""

    SPI_URL = "https://api.bilibili.com/x/frontend/finger/spi"
    SEARCH_URL = "https://api.bilibili.com/x/web-interface/search/type"
    VIEW_URL = "https://api.bilibili.com/x/web-interface/view"
    PAGELIST_URL = "https://api.bilibili.com/x/player/pagelist"
    COOKIE_TTL_S = 7200.0
    CACHE_TTL_S = 300.0
    PAGELIST_TTL_S = 600.0
    CACHE_MAX_ENTRIES = 64

    def __init__(self, *, is_isolated: Callable[[], bool] | None = None, timeout_s: float = 8.0, session: Any = None) -> None:
        self._is_isolated = is_isolated
        self._timeout_s = max(1.0, float(timeout_s))
        self._injected_session = session
        self._session: aiohttp.ClientSession | None = None
        self._session_loop: asyncio.AbstractEventLoop | None = None
        self._cookies: dict[str, str] = {}
        self._cookies_at: float = 0.0
        self._cache: OrderedDict[tuple[str, int], tuple[float, list[dict[str, Any]]]] = OrderedDict()
        self._pagelist_cache: OrderedDict[str, tuple[float, list[dict[str, Any]]]] = OrderedDict()

    def is_isolated(self) -> bool:
        if callable(self._is_isolated):
            return bool(self._is_isolated())
        return os.environ.get("MOSS_ISOLATED_FUI") == "1" or os.environ.get("MOSS_OFFLINE_ONLY") == "1"

    def _get_session(self) -> Any:
        if self._injected_session is not None:
            return self._injected_session
        loop = asyncio.get_running_loop()
        if self._session is None or self._session.closed or self._session_loop is not loop or self._session_loop.is_closed():
            self._session = aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=self._timeout_s))
            self._session_loop = loop
        return self._session

    async def close(self) -> None:
        if self._session is not None and not self._session.closed:
            if self._session_loop is None or self._session_loop is asyncio.get_running_loop():
                await self._session.close()
        self._session = None
        self._session_loop = None

    def _build_headers(self, cookies: dict[str, str]) -> dict[str, str]:
        cookie_str = "; ".join(f"{k}={v}" for k, v in cookies.items() if v)
        return {**_DEFAULT_HEADERS, **({"Cookie": cookie_str} if cookie_str else {})}

    async def _ensure_cookies(self, session: Any = None) -> dict[str, str]:
        now_t = monotonic()
        if self._cookies and (now_t - self._cookies_at) < self.COOKIE_TTL_S:
            return dict(self._cookies)
        sess = session if session is not None else self._get_session()
        try:
            async with sess.get(self.SPI_URL, headers=_DEFAULT_HEADERS) as resp:
                if getattr(resp, "status", 200) < 400:
                    payload = await _read_json(resp)
                    data = payload.get("data") if isinstance(payload, dict) else None
                    if isinstance(data, dict):
                        b3, b4 = str(data.get("b_3") or "").strip(), str(data.get("b_4") or "").strip()
                        if b3 or b4:
                            self._cookies = {k: v for k, v in (("buvid3", b3), ("buvid4", b4)) if v}
                            self._cookies_at = now_t
        except (aiohttp.ClientError, asyncio.TimeoutError, OSError, ValueError, TypeError):
            pass
        return dict(self._cookies)

    async def _fetch_bili_json(self, url: str, params: dict[str, Any], label: str) -> dict[str, Any]:
        session = self._get_session()
        cookies = await self._ensure_cookies(session)
        async with session.get(url, params=params, headers=self._build_headers(cookies)) as resp:
            if (status := getattr(resp, "status", 200)) >= 400:
                raise aiohttp.ClientError(f"Bilibili {label} HTTP {status}")
            payload = await _read_json(resp)
        if not isinstance(payload, dict) or payload.get("code") != 0:
            if isinstance(payload, dict) and payload.get("code") == -412:
                self._cookies.clear()
                self._cookies_at = 0.0
            raise aiohttp.ClientError(f"Bilibili {label} error code={payload.get('code') if isinstance(payload, dict) else 'bad_json'}")
        return payload

    async def get_pagelist(self, bvid: str) -> dict[str, Any]:
        bid = str(bvid or "").strip()
        if not BVID_RE.fullmatch(bid):
            raise ValueError("无效的 B 站 BV 号。")
        if self.is_isolated():
            raise RuntimeError("当前处于离线隔离模式，B站视频检索已禁用。")
        now_t = monotonic()
        if cached := self._pagelist_cache.get(bid):
            ts, cached_pages = cached
            if (now_t - ts) < self.PAGELIST_TTL_S:
                self._pagelist_cache.move_to_end(bid)
                pages_copy = [dict(pg) for pg in cached_pages]
                return {"ok": True, "bvid": bid, "pages": pages_copy, "count": len(pages_copy), "cached": True}
            self._pagelist_cache.pop(bid, None)
        payload = await self._fetch_bili_json(self.PAGELIST_URL, {"bvid": bid}, "pagelist")
        pages: list[dict[str, Any]] = []
        for idx, entry in enumerate(payload.get("data") or (), 1):
            if not isinstance(entry, dict):
                continue
            p_num, dur_s = max(1, _safe_int(entry.get("page")) or idx), _safe_int(entry.get("duration"))
            dim = entry.get("dimension") if isinstance(entry.get("dimension"), dict) else {}
            pages.append({
                "page": p_num, "cid": _safe_int(entry.get("cid")), "part": strip_em_tags(entry.get("part") or "") or f"P{p_num}",
                "duration_s": dur_s, "duration_text": format_duration_text(dur_s),
                "width": _safe_int(dim.get("width")), "height": _safe_int(dim.get("height")),
            })
        self._pagelist_cache[bid] = (now_t, [dict(pg) for pg in pages])
        while len(self._pagelist_cache) > self.CACHE_MAX_ENTRIES:
            self._pagelist_cache.popitem(last=False)
        return {"ok": True, "bvid": bid, "pages": pages, "count": len(pages), "cached": False}

    async def lookup_bvid(self, bvid: str, *, page: int = 1, start_s: int = 0) -> dict[str, Any]:
        bid = str(bvid or "").strip()
        if not BVID_RE.fullmatch(bid):
            raise ValueError("无效的 B 站 BV 号。")
        if self.is_isolated():
            raise RuntimeError("当前处于离线隔离模式，B站视频检索已禁用。")
        p, t0 = max(1, _safe_int(page) or 1), _safe_int(start_s)
        try:
            pages = (await self.get_pagelist(bid)).get("pages") or []
        except Exception:
            pages = []
        cur_pg = next((pg for pg in pages if pg["page"] == p), pages[0] if pages else None)
        final_item = _make_video_item(bid, title=(cur_pg or {}).get("part") or "", duration_s=(cur_pg or {}).get("duration_s") or 0)
        final_item.update(page=p, start_s=t0, pages=pages, embed_url=build_embed_url(bid, page=p, start_s=t0))
        return {"ok": True, "provider": "bilibili", "query": bid, "items": [final_item], "count": 1, "cached": False}

    async def search_videos(self, query: str, *, limit: int = 6) -> dict[str, Any]:
        if self.is_isolated():
            raise RuntimeError("当前处于离线隔离模式，B站视频检索已禁用。")
        q = str(query or "").strip()
        if not q or len(q) > 120:
            raise ValueError("请输入 1 至 120 字的视频检索关键词。")
        if bvid := extract_bvid(q):
            return await self.lookup_bvid(bvid)
        lim, cache_key, now_t = max(1, min(12, int(limit or 6))), (q.casefold(), max(1, min(12, int(limit or 6)))), monotonic()
        if cached := self._cache.get(cache_key):
            ts, cached_items = cached
            if (now_t - ts) < self.CACHE_TTL_S:
                self._cache.move_to_end(cache_key)
                items_copy = [dict(it) for it in cached_items]
                return {"ok": True, "provider": "bilibili", "query": q, "items": items_copy, "count": len(items_copy), "cached": True}
            self._cache.pop(cache_key, None)
        payload = await self._fetch_bili_json(self.SEARCH_URL, {"search_type": "video", "keyword": q, "page": 1}, "search")
        items, seen = [], set()
        for entry in (payload.get("data") or {}).get("result") or []:
            normalized = normalize_search_item(entry)
            if normalized and normalized["bvid"] not in seen:
                seen.add(normalized["bvid"])
                items.append(normalized)
                if len(items) >= lim:
                    break
        self._cache[cache_key] = (now_t, [dict(it) for it in items])
        while len(self._cache) > self.CACHE_MAX_ENTRIES:
            self._cache.popitem(last=False)
        return {"ok": True, "provider": "bilibili", "query": q, "items": items, "count": len(items), "cached": False}
