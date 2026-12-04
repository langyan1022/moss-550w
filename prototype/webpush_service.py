"""MOSS Self-Hosted VAPID Web Push Engine (0 MiB GPU VRAM, DPAPI-protected keys, SQLite-backed)."""

from __future__ import annotations

import asyncio
import base64
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import hashlib
import hmac
import ipaddress
import json
import socket
import sqlite3
import threading
from urllib.parse import urlsplit

from cryptography.hazmat.primitives import serialization
from py_vapid import Vapid
from pywebpush import WebPushException, webpush
import requests
from requests.adapters import HTTPAdapter

from cognitive_utils import normalize_owner_code
from mcp_stdio import _is_blocked_ip
from secret_store import protect_secret, unprotect_secret


_VAPID_ENTROPY = "MOSS-550W\0webpush\0vapid_priv"


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _resolve_push_endpoint(endpoint: str) -> tuple[str, str, str | None]:
    clean = str(endpoint or "").strip()
    parts = urlsplit(clean)
    if parts.scheme != "https" or not parts.hostname or parts.username or parts.password:
        raise ValueError("Push 终端地址必须是合法的 https:// URL")
    host = parts.hostname.strip().strip("[]").lower().rstrip(".")
    if (
        host in {"localhost", "127.0.0.1", "::1"}
        or host.endswith(".localhost")
        or host.endswith(".local")
        or ("." not in host and ":" not in host)
    ):
        raise ValueError("Push 终端地址不能指向本机或内网保留主机名")
    ip_lit = None
    try:
        ip_lit = ipaddress.ip_address(host)
    except ValueError:
        ip_lit = None
    if ip_lit is not None:
        if _is_blocked_ip(ip_lit) or ip_lit.is_private or ip_lit.is_loopback:
            raise ValueError("Push 终端地址禁止指向私有、回环或保留网段 IP")
        return clean, host, str(ip_lit)
    if host.endswith(".invalid"):
        return clean, host, None
    try:
        infos = socket.getaddrinfo(host, None)
    except OSError:
        raise ValueError("无法解析 Push 终端域名，拒绝未验证的外部订阅") from None
    pinned_ip: str | None = None
    for info in infos:
        rip = ipaddress.ip_address(info[4][0].split("%", 1)[0])
        if _is_blocked_ip(rip) or rip.is_private or rip.is_loopback:
            raise ValueError("Push 终端域名解析到私有或保留地址，已拒绝订阅")
        if pinned_ip is None:
            pinned_ip = str(rip)
    if not pinned_ip:
        raise ValueError("无法解析 Push 终端域名，拒绝未验证的外部订阅")
    return clean, host, pinned_ip


def _validate_push_endpoint(endpoint: str) -> str:
    clean, _, _ = _resolve_push_endpoint(endpoint)
    return clean


class _PinnedPushAdapter(HTTPAdapter):
    """Force urllib3 connections to use the pre-validated IP while verifying TLS against original host."""

    def __init__(self, expected_host: str, pinned_ip: str, **kwargs):
        self._expected_host = expected_host.strip("[]").lower()
        self._pinned_ip = pinned_ip
        super().__init__(**kwargs)

    def get_connection_with_tls_context(self, request, verify, proxies=None, cert=None):
        host_params, pool_kwargs = self.build_connection_pool_key_attributes(request, verify, cert)
        req_host = str(host_params.get("host") or "").strip("[]").lower()
        if req_host != self._expected_host:
            raise ValueError(f"Push 请求主机制约不匹配: {req_host}")
        host_params["host"] = self._pinned_ip
        if str(host_params.get("scheme") or "").lower() == "https":
            pool_kwargs["assert_hostname"] = self._expected_host
            pool_kwargs["server_hostname"] = self._expected_host
        return self.poolmanager.connection_from_host(**host_params, pool_kwargs=pool_kwargs)


class _SafeWebPushSession(requests.Session):
    """Redirect-free, proxy-free, DNS-rebind-resistant session for Web Push delivery."""

    def __init__(self, expected_host: str, pinned_ip: str):
        super().__init__()
        self.trust_env = False
        self.max_redirects = 0
        self.mount("https://", _PinnedPushAdapter(expected_host, pinned_ip))

    def send(self, request, **kwargs):
        kwargs["allow_redirects"] = False
        kwargs["proxies"] = {}
        return super().send(request, **kwargs)


class WebPushService:
    """Manages VAPID keypair persistence and encrypted background push delivery for MOSS alerts."""

    def __init__(self, db: sqlite3.Connection, *, db_lock: threading.RLock | None = None, on_log=None):
        self.db = db
        self._db_lock = db_lock or threading.RLock()
        self.on_log = on_log
        self._init_schema()
        self._vapid, self._public_key = self._load_or_create_vapid()

    def _init_schema(self):
        with self._db_lock, self.db:
            self.db.executescript("""
                CREATE TABLE IF NOT EXISTS webpush_config (
                    id INTEGER PRIMARY KEY CHECK(id=1),
                    public_key TEXT NOT NULL,
                    private_pem_enc TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS webpush_subscriptions (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    owner_code TEXT NOT NULL DEFAULT 'MOSS',
                    endpoint TEXT NOT NULL UNIQUE,
                    p256dh TEXT NOT NULL,
                    auth TEXT NOT NULL,
                    user_agent TEXT NOT NULL DEFAULT '',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_wp_owner ON webpush_subscriptions(owner_code);
            """)

    def _load_or_create_vapid(self) -> tuple[Vapid, str]:
        with self._db_lock:
            row = self.db.execute("SELECT public_key, private_pem_enc FROM webpush_config WHERE id=1").fetchone()
        if row:
            try:
                pem_str = unprotect_secret(row[1], entropy=_VAPID_ENTROPY)
                if pem_str:
                    v = Vapid.from_pem(pem_str.encode("utf-8"))
                    return v, str(row[0])
            except Exception:
                pass
        v = Vapid()
        v.generate_keys()
        pub_raw = v.public_key.public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
        pub_b64 = base64.urlsafe_b64encode(pub_raw).rstrip(b"=").decode("ascii")
        priv_pem = v.private_pem().decode("utf-8")
        enc_priv = protect_secret(priv_pem, entropy=_VAPID_ENTROPY, description="MOSS-VAPID")
        with self._db_lock, self.db:
            self.db.execute(
                "INSERT OR REPLACE INTO webpush_config(id, public_key, private_pem_enc, updated_at) VALUES (1, ?, ?, ?)",
                (pub_b64, enc_priv, _now_iso()),
            )
        return v, pub_b64

    @property
    def public_key(self) -> str:
        return self._public_key

    def subscribe(self, subscription: dict, *, owner_code: str = "MOSS", user_agent: str = "", rebind: bool = False) -> dict:
        if not isinstance(subscription, dict):
            raise ValueError("无效的 Push 订阅对象")
        endpoint = _validate_push_endpoint(str(subscription.get("endpoint") or ""))
        keys = subscription.get("keys")
        if not isinstance(keys, dict):
            raise ValueError("缺少 Web Push 加密公钥参数")
        p256dh = str(keys.get("p256dh") or "").strip()
        auth = str(keys.get("auth") or "").strip()
        if len(p256dh) < 16 or len(auth) < 8:
            raise ValueError("Web Push keys (p256dh / auth) 无效")
        owner = normalize_owner_code(owner_code)
        now = _now_iso()
        with self._db_lock, self.db:
            existing = self.db.execute(
                "SELECT owner_code, p256dh, auth FROM webpush_subscriptions WHERE endpoint=?",
                (endpoint[:1024],),
            ).fetchone()
            if existing and normalize_owner_code(existing[0]) != owner:
                matching_key = hmac.compare_digest(existing[1].encode(), p256dh.encode())
                matching_auth = hmac.compare_digest(existing[2].encode(), auth.encode())
                if not rebind or not (matching_key and matching_auth):
                    raise ValueError("该推送终端已绑定其他操作员身份，禁止跨账号覆盖")
            self.db.execute(
                """INSERT INTO webpush_subscriptions(owner_code, endpoint, p256dh, auth, user_agent, created_at, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?)
                   ON CONFLICT(endpoint) DO UPDATE SET
                     owner_code=excluded.owner_code, p256dh=excluded.p256dh, auth=excluded.auth,
                     user_agent=excluded.user_agent, updated_at=excluded.updated_at""",
                (owner, endpoint[:1024], p256dh[:256], auth[:128], str(user_agent or "")[:200], now, now),
            )
        return {"subscribed": True, "owner_code": owner, "count": self.subscription_count(owner_code=owner)}

    def unsubscribe(self, endpoint: str, *, owner_code: str | None = None) -> bool:
        ep = str(endpoint or "").strip()
        if not ep:
            return False
        with self._db_lock, self.db:
            if owner_code is not None:
                cur = self.db.execute(
                    "DELETE FROM webpush_subscriptions WHERE endpoint=? AND owner_code=?",
                    (ep, normalize_owner_code(owner_code)),
                )
            else:
                cur = self.db.execute("DELETE FROM webpush_subscriptions WHERE endpoint=?", (ep,))
        return cur.rowcount > 0

    def subscription_count(self, *, owner_code: str | None = None) -> int:
        with self._db_lock:
            if owner_code is not None:
                return int(
                    self.db.execute(
                        "SELECT COUNT(*) FROM webpush_subscriptions WHERE owner_code=?",
                        (normalize_owner_code(owner_code),),
                    ).fetchone()[0]
                )
            return int(self.db.execute("SELECT COUNT(*) FROM webpush_subscriptions").fetchone()[0])

    def list_subscriptions(self, *, owner_code: str = "MOSS") -> list[dict]:
        with self._db_lock:
            rows = self.db.execute(
                "SELECT endpoint, p256dh, auth FROM webpush_subscriptions WHERE owner_code=? ORDER BY id DESC LIMIT 16",
                (normalize_owner_code(owner_code),),
            ).fetchall()
        return [{"endpoint": r[0], "keys": {"p256dh": r[1], "auth": r[2]}} for r in rows]

    def sign_action_token(self, alert_id: int | str, owner_code: str = "MOSS") -> str:
        """Mint an HMAC-SHA256 feedback token allowing Service Workers to record Bandit outcome safely."""
        owner = normalize_owner_code(owner_code)
        secret = self._public_key.encode("utf-8") + b"\0" + self._vapid.private_pem()
        msg = f"{owner}:{int(alert_id)}".encode("utf-8")
        return hmac.new(secret, msg, hashlib.sha256).hexdigest()[:32]

    def verify_action_token(self, token: str, alert_id: int | str, owner_code: str = "MOSS") -> bool:
        expected = self.sign_action_token(alert_id, owner_code=owner_code)
        raw = str(token or "").encode("utf-8")
        return bool(raw) and hmac.compare_digest(raw, expected.encode("utf-8"))

    def send_sync(self, payload: dict, *, owner_code: str = "MOSS", _sender=None) -> dict:
        """Concurrently dispatch Web Push notifications across device subscriptions (via asyncio.to_thread)."""
        subs = self.list_subscriptions(owner_code=owner_code)
        if not subs:
            return {"sent": 0, "pruned": 0, "failed": 0}
        sender = _sender or webpush
        body_str = json.dumps({**payload, "owner_code": normalize_owner_code(owner_code)}, ensure_ascii=False)
        claims = {"sub": "mailto:moss-550w@localhost.invalid"}

        def _send_one(sub: dict):
            try:
                _clean_ep, exp_host, pinned_ip = _resolve_push_endpoint(sub.get("endpoint") or "")
                kwargs = {
                    "subscription_info": sub,
                    "data": body_str,
                    "vapid_private_key": self._vapid,
                    "vapid_claims": dict(claims),
                    "ttl": 1800,
                    "timeout": 6,
                }
                if _sender is None and pinned_ip:
                    with _SafeWebPushSession(exp_host, pinned_ip) as sess:
                        sender(**kwargs, requests_session=sess)
                else:
                    sender(**kwargs)
                return ("sent", sub["endpoint"])
            except WebPushException as exc:
                status = getattr(getattr(exc, "response", None), "status_code", None)
                if status in (404, 410):
                    return ("pruned", sub["endpoint"])
                return ("failed", sub["endpoint"])
            except Exception:
                return ("failed", sub["endpoint"])

        sent = pruned = failed = 0
        gone_endpoints = []
        workers = min(8, len(subs))
        if workers <= 1:
            results = [_send_one(subs[0])]
        else:
            with ThreadPoolExecutor(max_workers=workers, thread_name_prefix="moss-webpush") as pool:
                results = list(pool.map(_send_one, subs))
        for status_tag, ep in results:
            if status_tag == "sent":
                sent += 1
            elif status_tag == "pruned":
                pruned += 1
                gone_endpoints.append(ep)
            else:
                failed += 1
        if gone_endpoints:
            with self._db_lock, self.db:
                for ep in gone_endpoints:
                    self.db.execute("DELETE FROM webpush_subscriptions WHERE endpoint=? AND owner_code=?",
                                    (ep, normalize_owner_code(owner_code)))
        return {"sent": sent, "pruned": pruned, "failed": failed}

    async def send_async(self, payload: dict, *, owner_code: str = "MOSS") -> dict:
        return await asyncio.to_thread(self.send_sync, payload, owner_code=owner_code)
