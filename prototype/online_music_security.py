"""Pure leaf security, SSRF, DPAPI secret, intent parsing & track normalization helpers for MOSS Online Music.

Zero imports from brain.*, core, or serve — safe for independent testing and reuse across routes/tools.
"""

from __future__ import annotations

import asyncio
import hashlib
from ipaddress import ip_address
from pathlib import Path
import re
import secrets
import socket
from urllib.parse import quote, urlsplit

import aiohttp

from cognitive_utils import is_truly_public_ip
from music_prefs import parse_lrc_text
from secret_store import protect_secret as _seal_secret, unprotect_secret as _unseal_secret


DEFAULT_SOURCE_ORDER = ["navidrome", "audius", "archive", "jamendo", "radiobrowser"]

PROVIDER_LABELS = {
    "navidrome": "Navidrome",
    "audius": "Audius",
    "archive": "Internet Archive",
    "jamendo": "Jamendo",
    "radiobrowser": "Radio Browser",
}

PROVIDER_SHORT = {
    "navidrome": "nd",
    "audius": "aud",
    "archive": "arc",
    "jamendo": "jam",
    "radiobrowser": "rb",
}

_CONFIG_BOOL_KEYS = (
    "enabled",
    "fallback_when_empty",
    "fallback_when_offline",
    "audius_enabled",
    "archive_enabled",
    "radiobrowser_enabled",
    "lyrics_lrclib",
)

RADIO_HINT_RE = re.compile(
    r"(?:音乐|歌曲|中文|华语|怀旧|爵士|欧美|流行|粤语|轻音乐|古典)?(?:电台|广播电台|在线广播|收音机|\b(?:fm|radio)\b)",
    re.IGNORECASE,
)
LOCAL_MUSIC_ONLY_RE = re.compile(
    r"只(?:查|搜|看|听|放)(?:本地|本机)|不(?:联网|用网|要联网|是在线)|别联网|(?:仅|只)?(?:在|用)?(?:本地|本机)(?:音乐|歌曲|歌)"
)
ONLINE_EXPLICIT_RE = re.compile(
    r"(?:在线(?:搜|找|查|听|放|播)|网上(?:搜|找|听|放|播)|联网(?:搜|找|听|放|播)|公网(?:搜|找|听)|开源曲库|"
    r"\b(?:audius|internet\s*archive|jamendo|navidrome|opensubsonic|subsonic|radio\s*browser)\b)",
    re.IGNORECASE,
)
MUSIC_DOMAIN_RE = re.compile(
    r"(?:歌(?:曲|单)?|音乐|曲(?:子|目|库)|歌手|专辑|音频|钢琴|古筝|琵琶|二胡|笛子|小提琴|吉他|爵士|古典|纯音乐|轻音乐|助眠|国风|流行|民谣|摇滚|电子|电台|广播电台|收音机|"
    r"\b(?:music|songs?|tracks?|audio|lofi|jazz|piano|classical|folk|rock|fm|radio)\b)",
    re.IGNORECASE,
)

# Helpful Chinese -> English query hints for Internet Archive / Audius acoustic catalogs
_ZH_TO_EN_HINTS: tuple[tuple[str, str], ...] = (
    ("古筝", "guzheng"),
    ("琵琶", "pipa"),
    ("二胡", "erhu"),
    ("笛子", "bamboo flute"),
    ("国风", "chinese traditional"),
    ("民族", "chinese folk"),
    ("钢琴", "piano"),
    ("小提琴", "violin"),
    ("大提琴", "cello"),
    ("古典", "classical"),
    ("爵士", "jazz"),
    ("轻音乐", "instrumental"),
    ("纯音乐", "instrumental ambient"),
    ("助眠", "ambient sleep calm"),
    ("白噪音", "rain nature ambient"),
    ("吉他", "acoustic guitar"),
    ("摇滚", "rock"),
    ("电子", "electronic"),
    ("民谣", "folk acoustic"),
    ("流行", "pop"),
)


def parse_online_music_request(text: str) -> dict | None:
    """Detect explicit online music, self-hosted Navidrome, or live radio playback requests."""
    raw = (text or "").strip()
    if not raw or len(raw) > 160:
        return None
    if re.search(r"别(?:放|播|听|联网)|不要(?:放|播|听|联网)|不用(?:放|播|联网)|只(?:查|搜|看|听|放)(?:本地|本机)|(?:播放|放|听)(?:本地|本机)音乐", raw):
        return None
    if re.search(r"能否|能不能|可不可以|怎么|如何|为什么|介绍|解释|有哪些|新闻|热搜|金价|股价|房价|天气|气温|教程|攻略", raw):
        return None

    provider = None
    low = raw.lower()
    has_music_ctx = bool(MUSIC_DOMAIN_RE.search(raw))
    if "navidrome" in low or "subsonic" in low or "私有曲库" in raw or "私人曲库" in raw:
        provider = "navidrome"
    elif "audius" in low:
        provider = "audius"
    elif "internet archive" in low or ("archive" in low and has_music_ctx):
        provider = "archive"
    elif "jamendo" in low:
        provider = "jamendo"
    elif RADIO_HINT_RE.search(raw):
        provider = "radiobrowser"

    explicit_online = bool(provider or (ONLINE_EXPLICIT_RE.search(raw) and (has_music_ctx or "开源曲库" in raw)))
    if not explicit_online:
        return None

    # Exclude unrelated "广播通知/广播电视" non-music nouns unless paired with play/listen intent
    if provider == "radiobrowser" and not re.search(r"听|放|播|来|开|换|找|搜|music|jazz|lofi|流行|华语|中文|粤语|怀旧|古典", raw, re.I):
        return None

    has_play_verb = bool(re.search(r"放|播|听|来|开|唱|换", raw))
    search_only = bool(re.search(r"只(?:看|查|搜|列)|(?:搜(?:索|一下)?|查找|检索|找(?:一下)?|查(?:一下)?|列出?)", raw)) and not has_play_verb
    play = not search_only and not re.search(r"只(?:看|查|搜|列)", raw)

    cleaned = re.sub(
        r"^(?:请(?:你|您)?|帮我|麻烦(?:你)?|给我|我想|我要|想|要|试着|去|再|只|换[成个到]?|切[到成]?)[\s，,]*",
        "",
        raw,
        flags=re.IGNORECASE,
    )
    cleaned = re.sub(
        r"^(?:在|从|用)?\s*(?:在线|网上|联网|公网)?\s*"
        r"(?:audius|internet\s*archive|archive|jamendo|navidrome|opensubsonic|subsonic|radio\s*browser|开源曲库|私有曲库|私人曲库)?\s*"
        r"(?:上|里|中)?\s*"
        r"(?:的)?\s*"
        r"(?:只?(?:搜索|检索|查找|搜一下|找一下|播放|打开|开启|收听|听一下|来一首|来首|放一首|放首|来个|放个|来|放|播|搜|找|听))?\s*"
        r"(?:一?[首手个支])?\s*",
        "",
        cleaned,
        flags=re.IGNORECASE,
    )
    cleaned = re.sub(r"(?:的)?(?:歌曲|音乐|歌|电台|广播|收音机|曲子)$", "", cleaned.strip("。！!？?《》\"' ")).strip()
    if "的" in cleaned and not cleaned.endswith("的"):
        artist_part, _, title_part = cleaned.partition("的")
        if 1 <= len(artist_part.strip()) <= 24 and 1 <= len(title_part.strip()) <= 40:
            cleaned = f"{title_part.strip()} {artist_part.strip()}"
    return {
        "action": "listen" if play else "search",
        "kind": "audio",
        "query": cleaned,
        "online": True,
        "online_only": True,
        "explicit_radio": provider == "radiobrowser",
        "provider": provider,
        "play": play,
        "mode": "track",
    }


def _protect_secret(scope: str, plain: str) -> str:
    """Encrypt secret via shared cross-platform secret_store (DPAPI on Windows, Fernet fallback)."""
    return _seal_secret(plain, entropy=f"MOSS-550W\0online-music\0{scope}", description="MOSS-OnlineMusic", flags=1)


def _unprotect_secret(scope: str, cipher_b64: str) -> str:
    """Decrypt stored secret cleanly, returning empty string on corruption."""
    return _unseal_secret(cipher_b64, entropy=f"MOSS-550W\0online-music\0{scope}", flags=0)


def _media_id(provider: str, external_id: str) -> str:
    short = PROVIDER_SHORT.get(provider, "ol")
    digest = hashlib.sha256(f"{provider}:{external_id}".encode("utf-8")).hexdigest()[:20]
    return f"ol_{short}_{digest}"


def _is_truly_public_ip(ip_val) -> bool:
    return is_truly_public_ip(ip_val)


def _norm_host_idna(hostname: str) -> str:
    clean = (hostname or "").strip("[]").lower()
    if not clean:
        return ""
    try:
        ip_address(clean)
        return clean
    except ValueError:
        pass
    try:
        return clean.encode("idna").decode("ascii").lower()
    except UnicodeError:
        return clean


def _host_is_public(hostname: str) -> bool:
    """Reject loopback, private, link-local, CGNAT, multicast, or unresolved hostnames."""
    if not hostname:
        return False
    clean = hostname.strip("[]")
    try:
        return _is_truly_public_ip(ip_address(clean))
    except ValueError:
        pass
    try:
        infos = socket.getaddrinfo(clean, None, proto=socket.IPPROTO_TCP)
    except OSError:
        try:
            infos = socket.getaddrinfo(clean, None)
        except OSError:
            return False
    if not infos:
        return False
    for _, _, _, _, sockaddr in infos:
        addr_str = sockaddr[0].split("%", 1)[0]
        try:
            ip_val = ip_address(addr_str)
        except ValueError:
            return False
        if not _is_truly_public_ip(ip_val):
            return False
    return True


def _validate_public_url(url: str, *, allow_http: bool = False) -> str:
    parsed = urlsplit(str(url or "").strip())
    schemes = ("https", "http") if allow_http else ("https",)
    if parsed.scheme not in schemes or not parsed.hostname or parsed.username or parsed.password:
        raise ValueError("不支持的非公开媒体地址")
    if not _host_is_public(parsed.hostname):
        raise ValueError("拦截非公网媒体地址以防止内网探测")
    return url


async def resolve_public_url(url: str, *, allow_http: bool = False) -> tuple[str, str, str]:
    """Validate URL asynchronously and return (url, hostname, pinned_public_ip) to block DNS rebinding."""
    parsed = urlsplit(str(url or "").strip())
    schemes = ("https", "http") if allow_http else ("https",)
    if parsed.scheme not in schemes or not parsed.hostname or parsed.username or parsed.password:
        raise ValueError("不支持的非公开媒体地址")
    clean = parsed.hostname.strip("[]")
    try:
        ip_val = ip_address(clean)
        if not _is_truly_public_ip(ip_val):
            raise ValueError("拦截非公网媒体地址以防止内网探测")
        return url, parsed.hostname, clean
    except ValueError as exc:
        if "非公网" in str(exc):
            raise
    loop = asyncio.get_running_loop()
    try:
        infos = await loop.getaddrinfo(clean, None, proto=socket.IPPROTO_TCP)
    except OSError:
        try:
            infos = await loop.getaddrinfo(clean, None)
        except OSError:
            raise ValueError("无法解析上游音频主机地址") from None
    if not infos:
        raise ValueError("拦截非公网媒体地址以防止内网探测")
    pinned_ip = ""
    for _, _, _, _, sockaddr in infos:
        addr_str = sockaddr[0].split("%", 1)[0]
        try:
            ip_val = ip_address(addr_str)
        except ValueError:
            raise ValueError("拦截非公网媒体地址以防止内网探测") from None
        if not _is_truly_public_ip(ip_val):
            raise ValueError("拦截非公网媒体地址以防止内网探测")
        if not pinned_ip:
            pinned_ip = addr_str
    return url, parsed.hostname, pinned_ip


class _PinnedResolver(aiohttp.abc.AbstractResolver):
    """Pin one validated DNS resolution result inside aiohttp to stop DNS-rebinding TOCTOU."""

    def __init__(self, expected_host: str, resolved_ip: str):
        self._expected_raw = (expected_host or "").strip("[]").lower()
        self._expected_idna = _norm_host_idna(expected_host)
        self._resolved_ip = resolved_ip

    async def resolve(self, host: str, port: int = 0, family: int = socket.AF_UNSPEC):
        cand_raw = (host or "").strip("[]").lower()
        cand_idna = _norm_host_idna(host)
        if cand_raw not in {self._expected_raw, self._expected_idna} and cand_idna != self._expected_idna:
            raise OSError(f"Refusing unpinned DNS resolution for {host}")
        addr_family = socket.AF_INET6 if ":" in self._resolved_ip else socket.AF_INET
        return [{
            "hostname": host,
            "host": self._resolved_ip,
            "port": port,
            "family": addr_family,
            "proto": socket.IPPROTO_TCP,
            "flags": socket.AI_NUMERICHOST,
        }]

    async def close(self) -> None:
        return None


def make_pinned_connector(hostname: str, resolved_ip: str) -> aiohttp.TCPConnector:
    return aiohttp.TCPConnector(resolver=_PinnedResolver(hostname, resolved_ip))


def _validate_navidrome_url(url: str) -> str:
    raw = str(url or "").strip().rstrip("/")
    if not raw:
        return ""
    parsed = urlsplit(raw)
    if parsed.scheme not in ("http", "https") or not parsed.netloc or not parsed.hostname:
        raise ValueError("OpenSubsonic / Navidrome 地址须为有效 http:// 或 https:// URL")
    if parsed.username or parsed.password or parsed.query or parsed.fragment:
        raise ValueError("服务地址请不要包含内嵌密码、查询参数或片段")
    return f"{parsed.scheme}://{parsed.netloc}{parsed.path}".rstrip("/")


def _parse_lrc_text(lrc_text: str) -> list[dict]:
    return parse_lrc_text(lrc_text)


def _translate_hints(query: str) -> str:
    q = (query or "").strip()
    hints = [en for zh, en in _ZH_TO_EN_HINTS if zh in q]
    ascii_parts = " ".join(re.findall(r"[A-Za-z0-9][A-Za-z0-9 '&._-]*", q))
    combined = " ".join(part for part in (ascii_parts, *hints) if part).strip()
    return combined or q


def _normalize_source_order(order: object) -> list[str]:
    clean = [s for s in order if s in DEFAULT_SOURCE_ORDER] if isinstance(order, list) else []
    for s in DEFAULT_SOURCE_ORDER:
        if s not in clean:
            clean.append(s)
    return clean


def default_raw_config() -> dict:
    return {
        **{k: True for k in _CONFIG_BOOL_KEYS},
        "navidrome": {"enabled": False, "url": "", "username": "", "password_enc": ""},
        "jamendo": {"enabled": False, "client_id_enc": ""},
        "source_order": list(DEFAULT_SOURCE_ORDER),
    }


def normalize_loaded_config(loaded: object) -> dict:
    base = default_raw_config()
    if not isinstance(loaded, dict):
        return base
    for key in _CONFIG_BOOL_KEYS:
        if key in loaded:
            base[key] = bool(loaded[key])
    if isinstance(loaded.get("navidrome"), dict):
        nav = loaded["navidrome"]
        base["navidrome"] = {
            "enabled": bool(nav.get("enabled", False)),
            "url": str(nav.get("url") or "").strip(),
            "username": str(nav.get("username") or "").strip(),
            "password_enc": str(nav.get("password_enc") or ""),
        }
    if isinstance(loaded.get("jamendo"), dict):
        jam = loaded["jamendo"]
        base["jamendo"] = {
            "enabled": bool(jam.get("enabled", False)),
            "client_id_enc": str(jam.get("client_id_enc") or ""),
        }
    if isinstance(loaded.get("source_order"), list):
        base["source_order"] = _normalize_source_order(loaded["source_order"])
    return base


def format_public_config(cfg: dict, *, isolated: bool) -> dict:
    nav = cfg["navidrome"]
    jam = cfg["jamendo"]
    return {
        "enabled": cfg["enabled"],
        "isolated": isolated,
        **{k: cfg[k] for k in _CONFIG_BOOL_KEYS if k != "enabled"},
        "navidrome": {
            "enabled": nav["enabled"],
            "url": nav["url"],
            "username": nav["username"],
            "has_password": bool(nav["password_enc"]),
        },
        "jamendo": {
            "enabled": jam["enabled"],
            "has_client_id": bool(jam["client_id_enc"]),
        },
        "source_order": cfg["source_order"],
    }


def apply_config_patch(cfg: dict, patch: dict) -> dict:
    if not isinstance(patch, dict):
        raise ValueError("配置必须是 JSON 对象")
    for key in _CONFIG_BOOL_KEYS:
        if key in patch:
            cfg[key] = bool(patch[key])

    if isinstance(patch.get("navidrome"), dict):
        np = patch["navidrome"]
        cur_nav = cfg["navidrome"]
        new_url = _validate_navidrome_url(np["url"]) if "url" in np else cur_nav["url"]
        new_user = str(np.get("username", cur_nav["username"]) or "").strip()[:80]
        new_en = bool(np.get("enabled", cur_nav["enabled"]))
        pw_enc = cur_nav["password_enc"]
        if np.get("clear_password"):
            pw_enc = ""
        elif isinstance(np.get("password"), str) and np["password"]:
            pw_enc = _protect_secret("navidrome", np["password"][:256])
        elif (
            (new_url and cur_nav["url"] and urlsplit(new_url).netloc != urlsplit(cur_nav["url"]).netloc)
            or (new_user and cur_nav["username"] and new_user != cur_nav["username"])
        ):
            pw_enc = ""
        if new_en and (not new_url or not new_user or not pw_enc):
            raise ValueError("启用 Navidrome / OpenSubsonic 需要填写服务地址、用户名和密码。")
        cfg["navidrome"] = {
            "enabled": new_en,
            "url": new_url,
            "username": new_user,
            "password_enc": pw_enc,
        }

    if isinstance(patch.get("jamendo"), dict):
        jp = patch["jamendo"]
        cur_jam = cfg["jamendo"]
        new_en = bool(jp.get("enabled", cur_jam["enabled"]))
        cid_enc = cur_jam["client_id_enc"]
        if jp.get("clear_client_id"):
            cid_enc = ""
        elif isinstance(jp.get("client_id"), str) and jp["client_id"].strip():
            cid = jp["client_id"].strip()
            if not re.fullmatch(r"[A-Za-z0-9_-]{4,64}", cid):
                raise ValueError("Jamendo Client ID 格式无效")
            cid_enc = _protect_secret("jamendo", cid)
        if new_en and not cid_enc:
            raise ValueError("启用 Jamendo 曲库需要填写免费的 Jamendo Client ID。")
        cfg["jamendo"] = {"enabled": new_en, "client_id_enc": cid_enc}

    if isinstance(patch.get("source_order"), list):
        cfg["source_order"] = _normalize_source_order(patch["source_order"])
    return cfg


def build_navidrome_auth_params(cfg_nav: dict, extra: dict | None = None) -> tuple[str, dict]:
    pw = _unprotect_secret("navidrome", cfg_nav.get("password_enc") or "")
    if not cfg_nav.get("url") or not cfg_nav.get("username") or not pw:
        raise ValueError("Navidrome 凭据未配置或无法解密")
    salt = secrets.token_hex(6)
    token = hashlib.md5((pw + salt).encode("utf-8")).hexdigest()
    params = {
        "u": cfg_nav["username"],
        "t": token,
        "s": salt,
        "v": "1.16.1",
        "c": "MOSS550W",
        "f": "json",
        **(extra or {}),
    }
    return cfg_nav["url"].rstrip("/"), params


def check_subsonic_response(doc: object, default_err: str = "Navidrome 查询失败") -> dict:
    sub = (doc.get("subsonic-response") if isinstance(doc, dict) else None) or {}
    if not isinstance(sub, dict) or sub.get("status") != "ok":
        err = ((sub.get("error") or {}) if isinstance(sub, dict) else {}).get("message") or default_err
        raise ValueError(f"Navidrome 返回错误：{err}")
    return sub


def navidrome_song_to_track(s: dict) -> dict | None:
    sid = str(s.get("id") or "").strip()
    if not sid:
        return None
    meta: dict = {"suffix": str(s.get("suffix") or "").lower()}
    cover_art = str(s.get("coverArt") or "").strip()
    if cover_art:
        meta["cover_ref"] = cover_art
    return {
        "media_id": _media_id("navidrome", sid),
        "provider": "navidrome",
        "external_id": sid,
        "title": str(s.get("title") or "Untitled").strip()[:140],
        "artist": str(s.get("artist") or "").strip()[:100],
        "album": str(s.get("album") or "").strip()[:100],
        "duration_s": float(s["duration"]) if s.get("duration") else None,
        "live": False,
        "raw_url": f"navidrome://{sid}",
        "license": "private-server",
        "meta": meta,
    }


def audius_tracks_to_items(tracks: list, limit: int) -> list[dict]:
    out = []
    for tr in tracks:
        tid = str(tr.get("id") or "").strip()
        if not tid:
            continue
        if tr.get("is_streamable") is False or (tr.get("access") or {}).get("stream") is False:
            continue
        artist_name = str((tr.get("user") or {}).get("name") or "").strip()
        art = tr.get("artwork") if isinstance(tr.get("artwork"), dict) else {}
        art_url = str(art.get("480x480") or art.get("150x150") or "").strip()
        meta = {"cover_ref": art_url} if art_url.startswith("https://") else {}
        out.append({
            "media_id": _media_id("audius", tid),
            "provider": "audius",
            "external_id": tid,
            "title": str(tr.get("title") or "Audius Track").strip()[:140],
            "artist": artist_name[:100],
            "album": str(tr.get("genre") or "").strip()[:80],
            "duration_s": float(tr["duration"]) if tr.get("duration") else None,
            "live": False,
            "raw_url": f"https://api.audius.co/v1/tracks/{quote(tid, safe='')}/stream",
            "license": "open-audius",
            "meta": meta,
        })
        if len(out) >= limit:
            break
    return out


def archive_item_to_track(item: dict, meta: dict) -> dict | None:
    ident = str(item.get("identifier") or "").strip()
    files = meta.get("files") or []
    audio_file = next(
        (
            f for f in files
            if str(f.get("name") or "").lower().endswith((".mp3", ".ogg", ".m4a"))
            and f.get("source") in (None, "original", "derivative")
        ),
        None,
    )
    if not audio_file:
        return None
    fname = str(audio_file["name"])
    raw_url = f"https://archive.org/download/{quote(ident, safe='')}/{quote(fname, safe='/')}"
    creator = item.get("creator")
    if isinstance(creator, list):
        creator = ", ".join(str(x) for x in creator[:2])
    dur = None
    try:
        if audio_file.get("length"):
            dur = float(audio_file["length"])
    except (TypeError, ValueError):
        dur = None
    return {
        "media_id": _media_id("archive", ident),
        "provider": "archive",
        "external_id": ident,
        "title": str(item.get("title") or Path(fname).stem).strip()[:140],
        "artist": str(creator or "Internet Archive").strip()[:100],
        "album": "",
        "duration_s": dur,
        "live": False,
        "raw_url": raw_url,
        "license": "public-domain / cc",
    }


def build_radiobrowser_params(query: str, limit: int) -> dict[str, str | int]:
    q = (query or "").strip()
    params: dict[str, str | int] = {
        "hidebroken": "true",
        "order": "votes",
        "reverse": "true",
        "limit": limit + 6,
    }
    if re.search(r"粤语|香港|港台|\bcantonese\b", q, re.I):
        params["language"] = "cantonese"
    elif not q or re.search(r"华语|中文|国语|普通话|怀旧|中国|音乐台|金曲|\b(?:chinese|mandarin)\b", q, re.I):
        params["language"] = "chinese"
        params["tag"] = "music"
    elif re.search(r"爵士|jazz", q, re.I):
        params["tag"] = "jazz"
    elif re.search(r"古典|classical", q, re.I):
        params["tag"] = "classical"
    elif re.search(r"lofi|lo-fi|chill|轻音乐|纯音乐|学习", q, re.I):
        params["tag"] = "lofi"
    elif re.search(r"摇滚|rock", q, re.I):
        params["tag"] = "rock"
    elif re.search(r"pop|流行|英文", q, re.I):
        params["tag"] = "pop"
    else:
        params["name"] = re.sub(r"(?:在线|网络|电台|广播|收音机|\bfm\b|\bradio\b)", "", q, flags=re.I).strip() or "music"
    return params


def radiobrowser_station_to_track(st: dict, stream_url: str) -> dict:
    uuid = str(st.get("stationuuid") or stream_url)
    country = str(st.get("countrycode") or st.get("country") or "").strip()
    tags = str(st.get("tags") or "").strip()
    artist_note = " · ".join(p for p in ("LIVE", country, tags[:40]) if p)
    return {
        "media_id": _media_id("radiobrowser", uuid),
        "provider": "radiobrowser",
        "external_id": uuid,
        "title": str(st.get("name") or "Live Radio").strip()[:120],
        "artist": artist_note[:100] or "Radio Browser",
        "album": "",
        "duration_s": None,
        "live": True,
        "raw_url": stream_url,
        "license": "public-radio",
    }


def jamendo_track_to_item(tr: dict, audio_url: str) -> dict:
    tid = str(tr.get("id") or "")
    art_url = str(tr.get("album_image") or tr.get("image") or "").strip()
    meta = {"cover_ref": art_url} if art_url.startswith("https://") else {}
    return {
        "media_id": _media_id("jamendo", tid),
        "provider": "jamendo",
        "external_id": tid,
        "title": str(tr.get("name") or "Jamendo Track").strip()[:140],
        "artist": str(tr.get("artist_name") or "").strip()[:100],
        "album": str(tr.get("album_name") or "").strip()[:100],
        "duration_s": float(tr["duration"]) if tr.get("duration") else None,
        "live": False,
        "raw_url": audio_url,
        "license": str(tr.get("license_ccurl") or "CC"),
        "meta": meta,
    }


def parse_navidrome_structured_lyrics(nd_doc: object) -> list[dict]:
    lrc_list = ((nd_doc.get("subsonic-response") if isinstance(nd_doc, dict) else None) or {}).get("lyricsList") or {}
    for entry in lrc_list.get("structuredLyrics") or []:
        line_objs = entry.get("line") or []
        if entry.get("synced") and line_objs:
            nd_lines = [
                {"time": round((ln.get("start") or 0) / 1000.0, 3), "text": str(ln.get("value") or "").strip()}
                for ln in line_objs if str(ln.get("value") or "").strip()
            ]
            if nd_lines:
                return nd_lines
    return []


def parse_lrclib_docs(docs: object) -> tuple[list[dict], bool]:
    items = docs if isinstance(docs, list) else []
    best = next((d for d in items if isinstance(d, dict) and d.get("syncedLyrics")), None)
    if best and best.get("syncedLyrics"):
        lines = _parse_lrc_text(best["syncedLyrics"])
        return lines, bool(lines)
    if items and isinstance(items[0], dict) and items[0].get("plainLyrics"):
        raw_plain = [ln.strip() for ln in str(items[0]["plainLyrics"]).splitlines() if ln.strip()]
        return [{"time": round(i * 4.0, 2), "text": ln} for i, ln in enumerate(raw_plain[:60])], False
    return [], False
