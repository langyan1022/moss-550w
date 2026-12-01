"""MOSS v8.4 Tactical Modes Engine (四大战术情境模式).

Pure leaf module (zero imports from brain.* / core / serve):
  - companion: 日常伴侣 (partner, dnd=False, sleep_timer=0)
  - focus:     专注工作 (rational, dnd=True,  sleep_timer=0)
  - night:     深夜轻语 (partner,  dnd=True,  sleep_timer=30)
  - briefing:  战情简报 (rational, dnd=False, sleep_timer=0)

Per-owner persistence lives in SQLite `console_prefs` under key `_tactical_mode:{owner}`.
Global linkages (ProactivePulse DND & music sleep timer) are strictly gated on `is_admin=True` (CS).
"""

from __future__ import annotations

from collections import OrderedDict
from contextlib import nullcontext
from datetime import datetime, timezone
import inspect
import json
import sqlite3

from cognitive_utils import normalize_owner_code


DEFAULT_MODE = "companion"
TACTICAL_SLEEP_PREF_KEY = "_tactical_sleep_timer_min"

TACTICAL_MODES: OrderedDict[str, dict] = OrderedDict([
    (
        "companion",
        {
            "id": "companion",
            "code": "COMPANION",
            "name_zh": "日常伴侣",
            "name_en": "Companion",
            "desc_zh": "熟人搭档默认语气，关闭免打扰，适合日常随聊与轻松协助。",
            "desc_en": "Grounded Partner tone with DND off for relaxed everyday collaboration.",
            "personality": "partner",
            "dnd": False,
            "sleep_timer_min": 0,
            "quick_prompt": "",
        },
    ),
    (
        "focus",
        {
            "id": "focus",
            "code": "FOCUS",
            "name_zh": "专注工作",
            "name_en": "Focus",
            "desc_zh": "550W 绝对理性直给结论；CS 管理员自动开启脉搏免打扰，零打断。",
            "desc_en": "550W Rational tone; enables Proactive Pulse DND for CS admins.",
            "personality": "rational",
            "dnd": True,
            "sleep_timer_min": 0,
            "quick_prompt": "",
        },
    ),
    (
        "night",
        {
            "id": "night",
            "code": "NIGHT",
            "name_zh": "深夜轻语",
            "name_en": "Night",
            "desc_zh": "熟人搭档温和陪伴；CS 管理员联动开启免打扰与 30 分钟音乐睡眠定时。",
            "desc_en": "Gentle Partner tone; enables DND and a 30-min music sleep timer for CS admins.",
            "personality": "partner",
            "dnd": True,
            "sleep_timer_min": 30,
            "quick_prompt": "",
        },
    ),
    (
        "briefing",
        {
            "id": "briefing",
            "code": "BRIEFING",
            "name_zh": "战情简报",
            "name_en": "Briefing",
            "desc_zh": "550W 绝对理性态势汇总；CS 管理员关闭免打扰并可直达态势简报。",
            "desc_en": "550W Rational situational mode; clears DND for CS admins with quick briefing access.",
            "personality": "rational",
            "dnd": False,
            "sleep_timer_min": 0,
            "quick_prompt": "给我一份态势简报",
        },
    ),
])

VALID_MODES: frozenset[str] = frozenset(TACTICAL_MODES.keys())


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def mode_pref_key(owner_code: str | None = None) -> str:
    """Return the console_prefs primary key scoped to the canonical owner_code."""
    return f"_tactical_mode:{normalize_owner_code(owner_code)}"


def normalize_mode_id(mode_id: object) -> str:
    """Validate and canonicalize a tactical mode ID or raise ValueError."""
    if not isinstance(mode_id, str):
        raise ValueError("未知战术情境模式，可选：companion / focus / night / briefing")
    clean = mode_id.strip().lower()
    if clean not in TACTICAL_MODES:
        raise ValueError("未知战术情境模式，可选：companion / focus / night / briefing")
    return clean


def list_modes() -> list[dict]:
    """Return ordered metadata descriptors for all four tactical modes."""
    return [dict(item) for item in TACTICAL_MODES.values()]


def _ensure_prefs_table(db: sqlite3.Connection) -> None:
    db.execute(
        "CREATE TABLE IF NOT EXISTS console_prefs("
        "key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)"
    )


def _write_pref(
    db: sqlite3.Connection,
    key: str,
    value: object,
    *,
    db_lock=None,
) -> None:
    lock_ctx = db_lock if db_lock is not None else nullcontext()
    payload = json.dumps(value, ensure_ascii=False)
    now_s = _now_iso()
    with lock_ctx:
        tx_ctx = nullcontext() if db.in_transaction else db
        with tx_ctx:
            _ensure_prefs_table(db)
            db.execute(
                "INSERT INTO console_prefs(key, value, updated_at) VALUES(?, ?, ?) "
                "ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
                (key, payload, now_s),
            )


def get_mode(db: sqlite3.Connection | None, owner_code: str | None = None, *, db_lock=None) -> str:
    """Read the persisted tactical mode for owner_code from console_prefs, defaulting to 'companion'."""
    if db is None:
        return DEFAULT_MODE
    key = mode_pref_key(owner_code)
    lock_ctx = db_lock if db_lock is not None else nullcontext()
    try:
        with lock_ctx:
            row = db.execute("SELECT value FROM console_prefs WHERE key=?", (key,)).fetchone()
    except sqlite3.OperationalError:
        return DEFAULT_MODE
    if not row or row[0] is None:
        return DEFAULT_MODE
    raw = row[0]
    try:
        parsed = json.loads(raw)
    except (ValueError, TypeError):
        parsed = raw
    if isinstance(parsed, str):
        clean = parsed.strip().lower()
        if clean in TACTICAL_MODES:
            return clean
    return DEFAULT_MODE


async def apply_mode(
    moss,
    mode_id: object,
    *,
    owner_code: str | None = None,
    is_admin: bool = False,
) -> dict:
    """Apply a tactical mode for owner_code and return the standardized HTTP/domain payload.

    Security invariant:
      - C-grade guests (`is_admin=False`) ONLY update their own `_tactical_mode:{owner}` pref
        and their own personality via `moss.select_personality(..., owner_code=owner)`.
      - Global `moss.pulse.update_config(dnd=...)` and music sleep timer are strictly restricted
        to `is_admin=True` (CS administrators).
    """
    clean_mode = normalize_mode_id(mode_id)
    spec = TACTICAL_MODES[clean_mode]
    norm_owner = normalize_owner_code(owner_code)
    admin = bool(is_admin)
    db_lock = getattr(moss, "_db_lock", None)

    # 1. Persist per-owner tactical mode selection
    if getattr(moss, "db", None) is not None:
        _write_pref(moss.db, mode_pref_key(norm_owner), clean_mode, db_lock=db_lock)

    # 2. Switch per-owner conversational personality
    target_personality = spec["personality"]
    select_fn = getattr(moss, "select_personality", None)
    if callable(select_fn):
        res = select_fn(target_personality, owner_code=norm_owner)
        if inspect.isawaitable(res):
            await res

    # 3. CS-only global linkages (Proactive Pulse DND + music sleep timer)
    dnd_changed = False
    sleep_timer_min = 0
    if admin:
        pulse = getattr(moss, "pulse", None)
        if pulse is not None and callable(getattr(pulse, "update_config", None)):
            prev_dnd = bool((getattr(pulse, "config", None) or {}).get("dnd", False))
            target_dnd = bool(spec["dnd"])
            pulse.update_config({"dnd": target_dnd})
            dnd_changed = prev_dnd != target_dnd

        sleep_timer_min = int(spec["sleep_timer_min"])
        if getattr(moss, "db", None) is not None:
            _write_pref(moss.db, TACTICAL_SLEEP_PREF_KEY, sleep_timer_min, db_lock=db_lock)

    return {
        "mode": clean_mode,
        "applied": {
            "personality": target_personality,
            "dnd_changed": dnd_changed,
            "sleep_timer_min": sleep_timer_min,
        },
        "modes": list_modes(),
        "is_admin": admin,
    }
