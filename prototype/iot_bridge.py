"""MOSS Home Assistant & Physical 550W Hardware Embodiment Bridge.

Provides two clean, production-ready, zero-extra-dependency integration layers:
  1. HomeAssistantBridge:
     - Connects to a real Home Assistant instance via REST API (`/api/states`, `/api/services/...`)
       using a user-configured local URL + Long-Lived Access Token stored in SQLite.
     - Enforces a safe allowed-domain whitelist (blocking lock/alarm unless explicitly unlocked).
     - Includes a zero-config `dry_run` preview mode so voice/chat smart-home flows can be tested
       even before Home Assistant credentials are entered.
  2. PhysicalMossBridge (Physical 550W Hardware Protocol v1):
     - Unified hardware state frame for future physical MOSS builds (ESP32-S3 / Raspberry Pi /
       Arduino + 2-axis pan-tilt servo + red lens LED ring + H50 IPS/OLED small screen + mmWave radar).
     - Outbound real-time SSE stream (`GET /api/hardware/moss/stream`) + optional HTTP push webhook.
     - Inbound sensor/button telemetry (`POST /api/hardware/moss/telemetry`) feeding Proactive Pulse & logs.
"""

from __future__ import annotations

import asyncio
import copy
from datetime import datetime, timezone
import hashlib
import hmac
import json
import re
import secrets
import socket
import sqlite3
import threading
from time import time
from urllib.parse import urlsplit
from uuid import uuid4

import aiohttp

from cognitive_utils import redact_secrets
from mcp_stdio import aresolve_mcp_http_target, avalidate_mcp_http_url, validate_mcp_http_url
from secret_store import protect_secret, unprotect_secret


class _PinnedAiohttpResolver(aiohttp.abc.AbstractResolver):
    """Pin one already-validated IP inside aiohttp to defeat DNS-rebinding TOCTOU."""

    def __init__(self, expected_host: str, resolved_ip: str):
        self._expected = (expected_host or "").strip("[]").lower().rstrip(".")
        self._resolved_ip = resolved_ip

    async def resolve(self, host: str, port: int = 0, family: int = socket.AF_UNSPEC):
        cand = (host or "").strip("[]").lower().rstrip(".")
        if cand != self._expected:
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


async def _open_pinned_ha_session(url: str, *, total_timeout: float = 5.0) -> tuple[str, aiohttp.ClientSession]:
    clean_url, host, pinned_ip = await aresolve_mcp_http_target(url, allow_remote=False, require_resolved=True)
    connector = (
        aiohttp.TCPConnector(resolver=_PinnedAiohttpResolver(host, pinned_ip))
        if pinned_ip and host.lower() != pinned_ip.lower()
        else None
    )
    session = aiohttp.ClientSession(
        connector=connector,
        timeout=aiohttp.ClientTimeout(total=total_timeout),
        trust_env=False,
    )
    return clean_url, session

_IOT_TOKEN_ENTROPY = "MOSS-550W\0iot\0ha_token"
_IOT_HW_TOKEN_ENTROPY = "MOSS-550W\0iot\0hw_token"


SAFE_HA_DOMAINS = (
    "light", "switch", "climate", "scene", "script",
    "fan", "cover", "media_player", "sensor", "binary_sensor", "input_boolean",
)

DEFAULT_IOT_CONFIG = {
    "ha_enabled": False,
    "ha_mode": "dry_run",          # "dry_run" | "live"
    "ha_url": "",                  # e.g. "http://homeassistant.local:8123"
    "ha_token": "",                # Long-Lived Access Token (never leaked in full to UI)
    "ha_token_origin": "",         # Bound origin tuple scheme://host:port for ha_token
    "ha_mcp_path": "/mcp_server/sse",  # Native Home Assistant MCP endpoint path
    "ha_allowed_domains": list(SAFE_HA_DOMAINS),
    "hw_enabled": True,
    "hw_device_name": "MOSS-550W-PHYSICAL-01",
    "hw_webhook_url": "",          # Optional ESP32/Pi HTTP endpoint e.g. "http://192.168.1.50/moss/frame"
    "hw_token": "",                # Device Bearer/HMAC secret for /api/hardware/moss/*
    "hw_protocol_version": "moss-hw-v2",
    "satellite_room": "study",
}

DEMO_HA_ENTITIES = (
    {"entity_id": "light.living_room", "state": "on", "attributes": {"friendly_name": "客厅主灯", "brightness": 180}},
    {"entity_id": "light.study_desk", "state": "on", "attributes": {"friendly_name": "书房台灯", "brightness": 220}},
    {"entity_id": "climate.study_ac", "state": "cool", "attributes": {"friendly_name": "书房空调", "temperature": 25, "current_temperature": 24.5}},
    {"entity_id": "switch.desk_fan", "state": "off", "attributes": {"friendly_name": "桌面风扇"}},
    {"entity_id": "sensor.study_temperature", "state": "24.5", "attributes": {"friendly_name": "书房温度", "unit_of_measurement": "°C"}},
    {"entity_id": "sensor.study_humidity", "state": "48", "attributes": {"friendly_name": "书房湿度", "unit_of_measurement": "%"}},
    {"entity_id": "scene.night_focus", "state": "scening", "attributes": {"friendly_name": "深夜专注模式"}},
)

LED_PRESETS = {
    "standby":   {"rgb": [61, 217, 235], "brightness": 90,  "pattern": "breathe", "pulse_hz": 0.4},
    "listening": {"rgb": [255, 52, 36],  "brightness": 220, "pattern": "pulse",   "pulse_hz": 1.8},
    "thinking":  {"rgb": [255, 168, 38], "brightness": 185, "pattern": "sweep",   "pulse_hz": 2.4},
    "speaking":  {"rgb": [255, 42, 26],  "brightness": 245, "pattern": "audio",   "pulse_hz": 0.0},
    "alert":     {"rgb": [255, 32, 32],  "brightness": 255, "pattern": "blink",   "pulse_hz": 3.5},
    "dnd":       {"rgb": [255, 42, 26],  "brightness": 24,  "pattern": "solid",   "pulse_hz": 0.0},
}


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _origin_key(url: str) -> tuple[str, str, int] | None:
    parts = urlsplit(str(url or "").strip())
    if parts.scheme not in {"http", "https"} or not parts.hostname:
        return None
    port = parts.port or (443 if parts.scheme == "https" else 80)
    return (parts.scheme.lower(), parts.hostname.lower(), int(port))


def _origin_str(url: str) -> str:
    key = _origin_key(url)
    return f"{key[0]}://{key[1]}:{key[2]}" if key is not None else ""


def _validate_local_or_lan_url(url: str, *, require_resolved: bool = True) -> str:
    clean = str(url or "").strip().rstrip("/")
    if not clean:
        return ""
    return validate_mcp_http_url(clean, allow_remote=False, require_resolved=require_resolved).rstrip("/")


def live_hardware_ops(iot) -> dict:
    """Project the latest command for the owner stage without publishing device telemetry."""
    hw = getattr(iot, "hw_state", None)
    if not isinstance(hw, dict) or int(hw.get("seq") or 0) <= 0:
        return {}
    servo = hw.get("servo")
    if not isinstance(servo, dict):
        servo = {}
    screen = hw.get("screen")
    connection_check = getattr(iot, "is_physical_connected", None)
    frame = {
        "seq": int(hw["seq"]),
        "boot_id": str(hw.get("boot_id") or "")[:16],
        "ts": int(hw.get("ts") or 0),
        "mode": str(hw.get("mode") or "standby")[:20],
        "servo": {
            "yaw_deg": float(servo.get("yaw_deg") or 0),
            "pitch_deg": float(servo.get("pitch_deg") or 0),
            "gesture": str(servo.get("gesture") or "idle")[:24],
            "speed": float(servo.get("speed") or 0.6),
        },
        "physical_connected": bool(connection_check() if callable(connection_check) else hw.get("physical_connected")),
        "digital_twin": bool(hw.get("digital_twin", True)),
        "screen_line2": redact_secrets(str(screen.get("line2") or ""))[:48] if isinstance(screen, dict) else "",
    }
    return {"hardware_frame": frame}


class IoTAndHardwareBridge:
    """Unified Home Assistant + Physical 550W Embodiment Bridge."""

    def __init__(
        self, db: sqlite3.Connection, *, db_lock: threading.RLock | None = None,
        on_log=None, on_alert=None, on_frame=None,
    ):
        self.db = db
        self._db_lock = db_lock or threading.RLock()
        self.on_log = on_log
        self.on_alert = on_alert
        self.on_frame = on_frame
        self._hw_nonce_lock = threading.Lock()
        self._seen_hw_nonces: dict[str, int] = {}
        self._init_schema()
        self.config = self._load_config()
        self._demo_states = {e["entity_id"]: json.loads(json.dumps(e)) for e in DEMO_HA_ENTITIES}

        # Physical 550W Hardware State Frame (moss-hw-v2 + ESP32-S3 Satellite Telemetry)
        self.hw_seq = 0
        self.hw_boot_id = uuid4().hex[:12]
        self.hw_subscribers: set[asyncio.Event] = set()
        self.hw_device_subscribers: set[asyncio.Event] = set()
        self._webhook_tasks: set[asyncio.Task] = set()
        self.hw_state = {
            "protocol": "moss-hw-v2",
            "seq": 0,
            "boot_id": self.hw_boot_id,
            "digital_twin": True,
            "physical_connected": False,
            "mode": "standby",
            "led": dict(LED_PRESETS["standby"]),
            "servo": {"yaw_deg": 0.0, "pitch_deg": 0.0, "speed": 0.6, "gesture": "idle"},
            "screen": {"headline": "MOSS 550W", "line1": "SYSTEM ONLINE", "line2": "STANDBY", "level": "ok"},
            "speaker": {"active": False, "rms": 0.0, "volume_hint": 75},
            "camera": {"active": False, "track_face": False},
            "satellite": {
                "type": "esp32-s3",
                "wake_word": "microWakeWord",
                "room": self.config.get("satellite_room", "study"),
                "vad_active": False,
                "last_transcript": "",
            },
            "updated_at": _now_iso(),
        }
        self.hw_sensors = {
            "connected": False,
            "person_present": None,
            "distance_cm": None,
            "ambient_lux": None,
            "chassis_temp_c": None,
            "last_button": None,
            "last_seen_at": None,
            "last_seen_ts": None,
        }
        self.hw_state["physical_connected"] = self.is_physical_connected()

    def _init_schema(self):
        with self._db_lock, self.db:
            self.db.executescript("""
                CREATE TABLE IF NOT EXISTS iot_bridge_config (
                    id INTEGER PRIMARY KEY CHECK(id=1),
                    doc TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS iot_action_log (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    target TEXT NOT NULL,
                    action TEXT NOT NULL,
                    detail TEXT NOT NULL DEFAULT '',
                    ok INTEGER NOT NULL DEFAULT 1,
                    created_at TEXT NOT NULL
                );
            """)

    def _load_config(self) -> dict:
        with self._db_lock:
            row = self.db.execute("SELECT doc FROM iot_bridge_config WHERE id=1").fetchone()
        if row:
            try:
                saved = json.loads(row[0])
                if isinstance(saved, dict):
                    merged = {**DEFAULT_IOT_CONFIG, **saved}
                    tok_enc = str(saved.get("ha_token_enc") or "")
                    if tok_enc:
                        merged["ha_token"] = unprotect_secret(tok_enc, entropy=_IOT_TOKEN_ENTROPY)
                    merged.pop("ha_token_enc", None)
                    if merged.get("ha_token") and merged.get("ha_url") and not merged.get("ha_token_origin"):
                        merged["ha_token_origin"] = _origin_str(merged["ha_url"])
                    hw_enc = str(saved.get("hw_token_enc") or "")
                    if hw_enc:
                        merged["hw_token"] = unprotect_secret(hw_enc, entropy=_IOT_HW_TOKEN_ENTROPY)
                    merged.pop("hw_token_enc", None)
                    if not merged.get("hw_token"):
                        merged["hw_token"] = secrets.token_urlsafe(24)
                    return merged
            except json.JSONDecodeError:
                pass
        cfg = dict(DEFAULT_IOT_CONFIG)
        cfg["hw_token"] = secrets.token_urlsafe(24)
        self._persist_config(cfg)
        return cfg

    def _persist_config(self, cfg: dict) -> None:
        to_persist = dict(cfg)
        raw_tok = str(to_persist.pop("ha_token", "") or "")
        to_persist["ha_token"] = ""
        to_persist["ha_token_enc"] = (
            protect_secret(raw_tok, entropy=_IOT_TOKEN_ENTROPY, description="MOSS-IoT")
            if raw_tok
            else ""
        )
        raw_hw = str(to_persist.pop("hw_token", "") or "")
        to_persist["hw_token"] = ""
        to_persist["hw_token_enc"] = (
            protect_secret(raw_hw, entropy=_IOT_HW_TOKEN_ENTROPY, description="MOSS-HW-Token")
            if raw_hw
            else ""
        )
        with self._db_lock, self.db:
            self.db.execute(
                "INSERT OR REPLACE INTO iot_bridge_config(id, doc) VALUES (1, ?)",
                (json.dumps(to_persist, ensure_ascii=False),),
            )

    def _log(self, text: str, source: str = "IOT", level: str = "info"):
        if self.on_log is not None:
            try:
                self.on_log(text, source=source, level=level)
            except Exception:
                pass

    def _record_action(self, target: str, action: str, detail: str, ok: bool = True):
        with self._db_lock, self.db:
            self.db.execute(
                "INSERT INTO iot_action_log(target, action, detail, ok, created_at) VALUES (?, ?, ?, ?, ?)",
                (target[:40], action[:80], detail[:240], 1 if ok else 0, _now_iso()),
            )

    def public_config(self) -> dict:
        cfg = dict(self.config)
        cfg.pop("ha_token_origin", None)
        tok = cfg.pop("ha_token", "")
        cfg["ha_token_configured"] = bool(tok)
        cfg["ha_token_hint"] = f"***{tok[-4:]}" if len(tok) >= 8 else ("***" if tok else "")
        hwt = cfg.pop("hw_token", "")
        cfg["hw_token_configured"] = bool(hwt)
        cfg["hw_token_hint"] = f"***{hwt[-4:]}" if len(hwt) >= 8 else ("***" if hwt else "")
        return cfg

    def rotate_hw_token(self) -> dict:
        """Rotate the dedicated ESP32/Pi hardware device secret and persist it with DPAPI."""
        self.config["hw_token"] = secrets.token_urlsafe(24)
        self._persist_config(self.config)
        self._log("Rotated ESP32/HW device token", source="HW550W", level="ok")
        return {"hw_token": self.config["hw_token"], "hint": self.public_config()["hw_token_hint"]}

    def verify_hw_request(self, headers, *, method: str = "GET", path: str = "", body: bytes = b"") -> bool:
        """Authenticate physical 550W hardware nodes via Bearer token or replay-guarded HMAC-SHA256."""
        if not self.config.get("hw_enabled", True):
            return False
        secret = str(self.config.get("hw_token") or "")
        if len(secret) < 16:
            return False
        secret_b = secret.encode("utf-8")
        raw_hdr = str(headers.get("X-MOSS-HW-Token") or "").strip()
        auth_hdr = str(headers.get("Authorization") or "").strip()
        if not raw_hdr and auth_hdr.lower().startswith("bearer "):
            raw_hdr = auth_hdr[7:].strip()
        if raw_hdr and hmac.compare_digest(raw_hdr.encode("utf-8"), secret_b):
            return True
        sig = str(headers.get("X-MOSS-HW-Sig") or "").strip().lower()
        ts_raw = str(headers.get("X-MOSS-HW-Ts") or "").strip()
        nonce = str(headers.get("X-MOSS-HW-Nonce") or "").strip()
        if sig and ts_raw and re.fullmatch(r"[A-Za-z0-9_-]{8,64}", nonce) and re.fullmatch(r"[0-9a-f]{64}", sig):
            try:
                ts_val = int(ts_raw)
                now_s = int(time())
                if abs(now_s - ts_val) <= 60:
                    body_sha = hashlib.sha256(body or b"").hexdigest()
                    canonical = f"{str(method or 'GET').upper()}:{path}:{ts_raw}:{nonce}:{body_sha}"
                    expected = hmac.new(secret_b, canonical.encode("utf-8"), hashlib.sha256).hexdigest()
                    if hmac.compare_digest(sig.encode("utf-8"), expected.encode("utf-8")):
                        with self._hw_nonce_lock:
                            expired = [k for k, exp in self._seen_hw_nonces.items() if exp < now_s]
                            for k in expired:
                                del self._seen_hw_nonces[k]
                            if nonce in self._seen_hw_nonces:
                                return False
                            self._seen_hw_nonces[nonce] = max(now_s, ts_val) + 65
                            while len(self._seen_hw_nonces) > 2048:
                                oldest = next(iter(self._seen_hw_nonces))
                                del self._seen_hw_nonces[oldest]
                        return True
            except (ValueError, TypeError):
                pass
        return False

    def update_config(self, patch: dict) -> dict:
        merged = dict(self.config)
        if "ha_enabled" in patch:
            merged["ha_enabled"] = bool(patch["ha_enabled"])
        if "ha_mode" in patch and patch["ha_mode"] in {"dry_run", "live"}:
            merged["ha_mode"] = patch["ha_mode"]
        prev_token_origin = str(self.config.get("ha_token_origin") or "")
        if not prev_token_origin and self.config.get("ha_token") and self.config.get("ha_url"):
            prev_token_origin = _origin_str(self.config["ha_url"])
        if "ha_url" in patch:
            merged["ha_url"] = _validate_local_or_lan_url(patch["ha_url"], require_resolved=False)
        new_origin = _origin_str(merged.get("ha_url", ""))
        if patch.get("clear_ha_token") is True:
            merged["ha_token"] = ""
            merged["ha_token_origin"] = ""
        elif "ha_token" in patch and isinstance(patch["ha_token"], str) and patch["ha_token"].strip():
            merged["ha_token"] = patch["ha_token"].strip()
            merged["ha_token_origin"] = new_origin
        elif prev_token_origin and new_origin and new_origin != prev_token_origin:
            merged["ha_token"] = ""
            merged["ha_token_origin"] = ""
        else:
            merged["ha_token_origin"] = prev_token_origin or new_origin
        if "hw_enabled" in patch:
            merged["hw_enabled"] = bool(patch["hw_enabled"])
        if "hw_device_name" in patch and isinstance(patch["hw_device_name"], str):
            merged["hw_device_name"] = patch["hw_device_name"].strip()[:48] or "MOSS-550W-PHYSICAL-01"
        if "hw_webhook_url" in patch:
            merged["hw_webhook_url"] = _validate_local_or_lan_url(patch["hw_webhook_url"], require_resolved=False)
        if "ha_mcp_path" in patch and isinstance(patch["ha_mcp_path"], str):
            p = patch["ha_mcp_path"].strip()
            if p and not p.startswith("/"):
                p = "/" + p
            merged["ha_mcp_path"] = (p or "/mcp_server/sse")[:128]
        if "satellite_room" in patch and isinstance(patch["satellite_room"], str):
            merged["satellite_room"] = patch["satellite_room"].strip()[:32] or "study"
        if patch.get("rotate_hw_token") is True or not merged.get("hw_token"):
            merged["hw_token"] = secrets.token_urlsafe(24)

        self.config = merged
        self._persist_config(merged)
        self._log(
            f"IoT config updated: HA={merged['ha_mode']}/{'on' if merged['ha_enabled'] else 'off'} HW={'on' if merged['hw_enabled'] else 'off'}",
            source="IOT",
            level="ok",
        )
        return self.public_config()

    # ── 1. Home Assistant Integration ──
    def _ha_headers(self) -> dict[str, str]:
        return {
            "Authorization": f"Bearer {self.config['ha_token']}",
            "Content-Type": "application/json",
        }

    async def ha_list_entities(self, domain: str = "") -> dict:
        dom = str(domain or "").strip().lower()
        if self.config["ha_mode"] == "live" and self.config["ha_enabled"] and self.config["ha_url"] and self.config["ha_token"]:
            try:
                base_url, http = await _open_pinned_ha_session(self.config["ha_url"], total_timeout=5.0)
                url = f"{base_url.rstrip('/')}/api/states"
                async with http:
                    async with http.get(url, headers=self._ha_headers(), allow_redirects=False) as resp:
                        if resp.status != 200:
                            raise ValueError(f"Home Assistant 返回 HTTP {resp.status}")
                        raw = await resp.json()
                if not isinstance(raw, list):
                    raise ValueError("Home Assistant 返回的状态列表格式无效")
                entities = [
                    {
                        "entity_id": e.get("entity_id", ""),
                        "state": e.get("state", ""),
                        "friendly_name": (e.get("attributes") or {}).get("friendly_name", e.get("entity_id", "")),
                        "attributes": e.get("attributes") or {},
                    }
                    for e in raw
                    if isinstance(e, dict) and e.get("entity_id", "").split(".")[0] in self.config["ha_allowed_domains"]
                    and (not dom or e.get("entity_id", "").startswith(f"{dom}."))
                ]
                return {"mode": "live", "count": len(entities), "entities": entities[:40]}
            except (aiohttp.ClientError, TimeoutError, ValueError) as exc:
                self._log(f"HA states failed: {exc}", source="HA", level="warn")
                return {"mode": "live_error", "error": str(exc), "count": 0, "entities": []}

        # Dry-run / pre-configuration preview entities
        entities = [
            {
                "entity_id": e["entity_id"],
                "state": e["state"],
                "friendly_name": e["attributes"].get("friendly_name", e["entity_id"]),
                "attributes": e["attributes"],
            }
            for e in self._demo_states.values()
            if not dom or e["entity_id"].startswith(f"{dom}.")
        ]
        return {"mode": "dry_run", "count": len(entities), "entities": entities}

    async def ha_call_service(self, entity_id: str, service: str, data: dict | None = None) -> dict:
        eid = str(entity_id or "").strip().lower()
        svc = str(service or "").strip().lower()
        if "." not in eid or not svc:
            raise ValueError("需要合法的 Home Assistant entity_id（如 light.living_room）与 service（如 turn_on）。")
        if not re.fullmatch(r"[a-z0-9_]{1,64}", svc):
            raise ValueError("Home Assistant service 名称只能包含小写字母、数字与下划线。")
        domain = eid.split(".", 1)[0]
        if domain not in self.config["ha_allowed_domains"]:
            raise ValueError(f"安全策略禁止控制域 `{domain}`（当前允许：{', '.join(self.config['ha_allowed_domains'])}）。")
        payload = {**(data or {}), "entity_id": eid}

        if self.config["ha_mode"] == "live" and self.config["ha_enabled"] and self.config["ha_url"] and self.config["ha_token"]:
            try:
                base_url, http = await _open_pinned_ha_session(self.config["ha_url"], total_timeout=6.0)
                url = f"{base_url.rstrip('/')}/api/services/{domain}/{svc}"
                async with http:
                    async with http.post(url, headers=self._ha_headers(), json=payload, allow_redirects=False) as resp:
                        if resp.status not in (200, 201):
                            text = await resp.text()
                            raise ValueError(f"HA HTTP {resp.status}: {text[:120]}")
                self._record_action("ha:live", f"{domain}.{svc}", json.dumps(payload, ensure_ascii=False), ok=True)
                self._log(f"LIVE {domain}.{svc} -> {eid}", source="HA", level="ok")
                return {"ok": True, "mode": "live", "entity_id": eid, "service": f"{domain}.{svc}", "payload": payload}
            except (aiohttp.ClientError, TimeoutError, ValueError) as exc:
                self._record_action("ha:live", f"{domain}.{svc}", str(exc), ok=False)
                self._log(f"LIVE error {domain}.{svc}: {exc}", source="HA", level="crit")
                raise ValueError(f"Home Assistant 调用失败：{exc}") from exc

        # Dry-run simulation: mutate virtual demo entity so the full loop is testable before hardware hookup!
        demo = self._demo_states.get(eid)
        if demo:
            if svc in {"turn_on", "open_cover"}:
                demo["state"] = "on"
            elif svc in {"turn_off", "close_cover"}:
                demo["state"] = "off"
            elif svc == "toggle":
                demo["state"] = "off" if demo["state"] == "on" else "on"
            elif svc == "set_temperature" and "temperature" in payload:
                demo["attributes"]["temperature"] = payload["temperature"]
            if "brightness_pct" in payload:
                demo["attributes"]["brightness"] = int(round(float(payload["brightness_pct"]) * 2.55))
        self._record_action("ha:dry_run", f"{domain}.{svc}", json.dumps(payload, ensure_ascii=False), ok=True)
        self._log(f"DRY-RUN {domain}.{svc} -> {eid} ({payload})", source="HA", level="info")
        return {
            "ok": True,
            "mode": "dry_run",
            "entity_id": eid,
            "service": f"{domain}.{svc}",
            "payload": payload,
            "note": "当前为 Home Assistant 预留演练模式（dry_run）；填入真实 HA URL 与长效令牌并切至 live 后即控制实体设备。",
        }

    # ── 2. Physical 550W Hardware Embodiment Protocol (`moss-hw-v1`) ──
    def _has_live_telemetry(self) -> bool:
        last_seen = self.hw_sensors.get("last_seen_ts")
        return bool(self.hw_sensors.get("connected") and last_seen is not None and 0 <= time() - last_seen <= 60)

    def is_physical_connected(self) -> bool:
        return bool(self.config.get("hw_enabled") and (
            self._has_live_telemetry() or self.hw_device_subscribers
            or str(self.config.get("hw_webhook_url") or "").strip()
        ))

    def hardware_frame_snapshot(self) -> dict:
        self.hw_state["physical_connected"] = self.is_physical_connected()
        return copy.deepcopy(self.hw_state)

    def subscribe_hardware(self, signal: asyncio.Event, *, role: str = "monitor") -> None:
        self.hw_subscribers.add(signal)
        if role == "device":
            self.hw_device_subscribers.add(signal)

    def unsubscribe_hardware(self, signal: asyncio.Event) -> None:
        self.hw_subscribers.discard(signal)
        self.hw_device_subscribers.discard(signal)

    def push_hardware_frame(
        self,
        *,
        mode: str | None = None,
        yaw_deg: float | None = None,
        pitch_deg: float | None = None,
        gesture: str | None = None,
        screen_headline: str | None = None,
        screen_line1: str | None = None,
        screen_line2: str | None = None,
        screen_level: str | None = None,
    ) -> dict:
        """Update physical MOSS 550W actuator frame and notify all SSE / webhook listeners."""
        if mode and mode in LED_PRESETS:
            self.hw_state["mode"] = mode
            self.hw_state["led"] = dict(LED_PRESETS[mode])
        if yaw_deg is not None:
            self.hw_state["servo"]["yaw_deg"] = round(max(-60.0, min(60.0, float(yaw_deg))), 1)
        if pitch_deg is not None:
            self.hw_state["servo"]["pitch_deg"] = round(max(-30.0, min(30.0, float(pitch_deg))), 1)
        # A gesture belongs to a single frame. Partial updates must not replay it.
        self.hw_state["servo"]["gesture"] = str(gesture or "idle")[:24]
        if screen_headline is not None:
            self.hw_state["screen"]["headline"] = str(screen_headline)[:28]
        if screen_line1 is not None:
            self.hw_state["screen"]["line1"] = str(screen_line1)[:48]
        if screen_line2 is not None:
            self.hw_state["screen"]["line2"] = str(screen_line2)[:48]
        if screen_level in {"ok", "info", "warn", "crit"}:
            self.hw_state["screen"]["level"] = screen_level

        self.hw_seq += 1
        self.hw_state["seq"] = self.hw_seq
        self.hw_state["updated_at"] = _now_iso()
        self.hw_state["ts"] = int(time() * 1000)
        for sig in tuple(self.hw_subscribers):
            sig.set()

        self._log(
            f"Frame #{self.hw_seq} mode={self.hw_state['mode']} servo=({self.hw_state['servo']['yaw_deg']}°,{self.hw_state['servo']['pitch_deg']}°) gesture={self.hw_state['servo']['gesture']}",
            source="HW550W",
            level="info",
        )
        snap = self.hardware_frame_snapshot()
        if self.on_frame:
            try:
                self.on_frame()
            except Exception:
                self._log("Hardware frame notification failed", source="HW550W", level="warn")
        if self.config["hw_enabled"] and self.config["hw_webhook_url"]:
            try:
                t = asyncio.get_running_loop().create_task(self._post_webhook(snap))
                self._webhook_tasks.add(t)
                t.add_done_callback(self._webhook_tasks.discard)
            except RuntimeError:
                pass
        return snap

    async def _post_webhook(self, frame: dict):
        try:
            raw_url = str(self.config.get("hw_webhook_url") or "").strip()
            if not raw_url:
                return
            url, http = await _open_pinned_ha_session(raw_url, total_timeout=2.5)
            async with http:
                await http.post(url, json=frame, allow_redirects=False)
        except Exception:
            pass

    def ingest_hardware_telemetry(self, payload: dict, *, authenticated: bool = False) -> dict:
        """Accept sensor/radar/button telemetry from a physical MOSS 550W chassis (ESP32/Pi)."""
        if authenticated:
            self.hw_sensors["connected"] = True
            self.hw_sensors["last_seen_at"] = _now_iso()
            self.hw_sensors["last_seen_ts"] = time()
        for key in ("person_present", "distance_cm", "ambient_lux", "chassis_temp_c", "last_button"):
            if key in payload:
                self.hw_sensors[key] = payload[key]
        self._log(
            f"Telemetry in: present={self.hw_sensors['person_present']} dist={self.hw_sensors['distance_cm']}cm btn={self.hw_sensors['last_button']}",
            source="HW550W",
            level="ok",
        )
        if payload.get("last_button") == "wake" and self.on_alert is not None:
            self.on_alert(
                kind="hw_button",
                level="info",
                title="实体 550W 唤醒键触发",
                body="物理机箱唤醒按键已按下，镜头已切至聆听态。",
                dedup_key=f"hwbtn:{int(time() // 5)}",
                cooldown_sec=5,
                bypass_budget=True,
            )
            self.push_hardware_frame(mode="listening", gesture="look_user", screen_line2="LISTENING")
        return dict(self.hw_sensors, connected=self._has_live_telemetry())

    async def ha_mcp_discover(self, *, mcp_url: str = "") -> dict:
        """Connect to Home Assistant's native Streamable HTTP MCP endpoint dynamically without leaking tokens to disk."""
        target_url = str(mcp_url or "").strip()
        if not target_url:
            if not (self.config.get("ha_enabled") and self.config.get("ha_mode") == "live" and self.config.get("ha_url") and self.config.get("ha_token")):
                return {
                    "ok": True,
                    "mode": "dry_run",
                    "mcp_url": "",
                    "tools": [
                        {"name": "HassTurnOn", "description": "按区域/实体开启 Home Assistant 设备"},
                        {"name": "HassTurnOff", "description": "按区域/实体关闭 Home Assistant 设备"},
                        {"name": "GetLiveContext", "description": "按需发现当前活跃房间实体状态"},
                    ],
                    "note": "当前处于 HA dry_run 演练模式，切至 live 并填好 URL/令牌后将实时连接 HA Streamable HTTP MCP。",
                }
            target_url = self.config["ha_url"].rstrip("/") + str(self.config.get("ha_mcp_path") or "/mcp_server/sse")
        from mcp_stdio import connect_streamable_http

        try:
            clean_target = await avalidate_mcp_http_url(target_url, allow_remote=False, require_resolved=True)
            ha_origin = _origin_key(self.config.get("ha_url", ""))
            send_token = bool(
                self.config.get("ha_token")
                and ha_origin is not None
                and _origin_key(clean_target) == ha_origin
            )
            async with connect_streamable_http(
                clean_target,
                headers={"Authorization": f"Bearer {self.config['ha_token']}"} if send_token else None,
                timeout=12.0,
            ) as session:
                all_tools = await self._list_ha_mcp_tools(session)
                tools = [{"name": t.name, "description": (t.description or "")[:160]} for t in all_tools]
            self._record_action("ha:mcp_discover", clean_target, f"tools={len(tools)}", ok=True)
            return {"ok": True, "mode": "live", "mcp_url": clean_target, "tools": tools}
        except Exception as exc:
            self._record_action("ha:mcp_discover", target_url, str(exc), ok=False)
            return {"ok": False, "mode": "live_error", "mcp_url": target_url, "error": str(exc), "tools": []}

    def _check_ha_mcp_domain_guard(self, args: dict) -> None:
        allowed = set(self.config.get("ha_allowed_domains") or SAFE_HA_DOMAINS)

        def _check_source(src: dict) -> None:
            for eid_key in ("entity_id", "entity_ids"):
                raw_eid = src.get(eid_key)
                eids = raw_eid if isinstance(raw_eid, (list, tuple)) else ([raw_eid] if isinstance(raw_eid, str) else [])
                for item in eids:
                    text = str(item or "").strip().lower()
                    if "." in text:
                        dom = text.split(".", 1)[0]
                        if dom not in allowed:
                            raise ValueError(f"安全策略禁止通过 HA MCP 控制域 `{dom}`。")
            for dom_key in ("domain", "domains"):
                raw_dom = src.get(dom_key)
                doms = raw_dom if isinstance(raw_dom, (list, tuple)) else ([raw_dom] if isinstance(raw_dom, str) else [])
                for d in doms:
                    dom = str(d or "").strip().lower()
                    if dom and dom not in allowed:
                        raise ValueError(f"安全策略禁止通过 HA MCP 控制域 `{dom}`。")

        _check_source(args)
        if isinstance(args.get("target"), dict):
            _check_source(args["target"])

    async def _list_ha_mcp_tools(self, session) -> list:
        all_tools = []
        cursor = None
        for _ in range(16):
            listed = await session.list_tools(cursor=cursor)
            all_tools.extend(getattr(listed, "tools", ()) or ())
            cursor = getattr(listed, "nextCursor", None)
            if cursor is None:
                return all_tools
        raise ValueError("Home Assistant MCP 工具分页超出安全上限")

    async def ha_mcp_call_tool(self, tool_name: str, arguments: dict | None = None, *, mcp_url: str = "") -> dict:
        """Execute a curated Home Assistant native MCP tool with SSRF, domain allowlist, and destructiveHint guard."""
        name = str(tool_name or "").strip()
        if not name:
            raise ValueError("需要指定 Home Assistant MCP 工具名 tool")
        args = arguments if isinstance(arguments, dict) else {}
        self._check_ha_mcp_domain_guard(args)
        if not (self.config.get("ha_enabled") and self.config.get("ha_mode") == "live" and self.config.get("ha_url") and self.config.get("ha_token")):
            if name in {"HassTurnOn", "HassTurnOff"}:
                svc = "turn_on" if name == "HassTurnOn" else "turn_off"
                raw_eid = args.get("entity_id")
                if not raw_eid and isinstance(args.get("entity_ids"), list) and args["entity_ids"]:
                    raw_eid = args["entity_ids"][0]
                if not raw_eid and isinstance(args.get("target"), dict):
                    raw_eid = args["target"].get("entity_id") or (
                        args["target"]["entity_ids"][0]
                        if isinstance(args["target"].get("entity_ids"), list) and args["target"]["entity_ids"]
                        else ""
                    )
                eid = str(raw_eid[0] if isinstance(raw_eid, list) and raw_eid else raw_eid or "")
                area = str(args.get("area") or args.get("name") or "")
                if not eid and area:
                    for cand_id, st in self._demo_states.items():
                        fname = (st.get("attributes") or {}).get("friendly_name", "")
                        if area in fname or area.lower() in cand_id:
                            eid = cand_id
                            break
                if eid:
                    res = await self.ha_call_service(eid, svc, {})
                    return {"ok": True, "mode": "dry_run", "tool": name, "text": f"HA dry_run 已执行 {name} -> {res['entity_id']}"}
            if name == "GetLiveContext":
                listed = await self.ha_list_entities("")
                return {"ok": True, "mode": "dry_run", "tool": name, "entities": listed.get("entities", [])}
            return {"ok": True, "mode": "dry_run", "tool": name, "text": f"HA dry_run 演练：工具 `{name}` 参数 {json.dumps(args, ensure_ascii=False)}"}

        target_url = str(mcp_url or "").strip() or (
            self.config["ha_url"].rstrip("/") + str(self.config.get("ha_mcp_path") or "/mcp_server/sse")
        )
        clean_target = await avalidate_mcp_http_url(target_url, allow_remote=False, require_resolved=True)
        ha_origin = _origin_key(self.config.get("ha_url", ""))
        send_token = bool(ha_origin is not None and _origin_key(clean_target) == ha_origin)
        from mcp_configured import result_text
        from mcp_stdio import connect_streamable_http

        async with connect_streamable_http(
            clean_target,
            headers={"Authorization": f"Bearer {self.config['ha_token']}"} if send_token else None,
            timeout=15.0,
        ) as session:
            all_tools = await self._list_ha_mcp_tools(session)
            spec = next((item for item in all_tools if item.name == name), None)
            if spec is None:
                raise ValueError(f"Home Assistant MCP 服务未声明工具 `{name}`。")
            if getattr(getattr(spec, "annotations", None), "destructiveHint", False):
                raise ValueError(f"安全策略禁止执行破坏性 HA MCP 工具 `{name}`。")
            res = await session.call_tool(name, args)
        txt = result_text(res, natural=True)
        self._record_action("ha:mcp_call", name, txt[:180], ok=not res.isError)
        return {"ok": not res.isError, "mode": "live", "tool": name, "text": txt}

    def record_satellite_audio(self, *, room: str = "", transcript: str = "", vad_active: bool = False) -> dict:
        sat = self.hw_state.setdefault("satellite", {})
        if room:
            sat["room"] = str(room)[:32]
        sat["vad_active"] = bool(vad_active)
        if transcript:
            sat["last_transcript"] = str(transcript)[:120]
        self.push_hardware_frame(
            mode="thinking" if transcript else ("listening" if vad_active else "standby"),
            screen_line1=f"SAT:{sat.get('room', 'study').upper()}",
            screen_line2=str(transcript or ("LISTENING" if vad_active else "STANDBY"))[:44],
        )
        return dict(sat)

    def status_snapshot(self) -> dict:
        with self._db_lock:
            recent_actions = [
                dict(zip(("id", "target", "action", "detail", "ok", "created_at"), r))
                for r in self.db.execute(
                    "SELECT id, target, action, detail, ok, created_at FROM iot_action_log ORDER BY id DESC LIMIT 10"
                ).fetchall()
            ]
        return {
            "config": self.public_config(),
            "hardware_frame": self.hardware_frame_snapshot(),
            "hardware_sensors": dict(self.hw_sensors, connected=self._has_live_telemetry()),
            "hardware_stream_subscribers": len(self.hw_subscribers),
            "recent_actions": recent_actions,
        }
