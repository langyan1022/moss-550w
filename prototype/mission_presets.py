"""MOSS 550W Five One-Click Mission Presets Engine (Pure Leaf Module #22).

Single source of truth for the 5 curated 550W Mission Presets:
  focus (SCN-01), cinema (SCN-02), duplex (SCN-03), night (SCN-04), briefing (SCN-05).
Pure leaf module: ZERO imports from ``brain.*``, ``core``, or ``serve``.
"""

from __future__ import annotations

from collections import OrderedDict
from contextlib import nullcontext
from datetime import datetime, timezone
import inspect
import json
import sqlite3
from typing import Any

from cognitive_utils import normalize_owner_code
from emotion_tags import get_emotion
from tactical_modes import VALID_MODES as _VALID_TACTICAL_MODES, apply_mode as _apply_tactical_mode

_PRESET_FIELDS = (
    "id", "code", "label_zh", "label_en", "tactical_mode",
    "voice_backend", "emotion_id", "stage_action", "state", "intensity",
)
_PRESET_ROWS: tuple[tuple[Any, ...], ...] = (
    ("focus",    "SCN-01", "深潜研发",   "DEEP FOCUS",    "brief",     "auto",      "focused",     "none",        "data", 0.78),
    ("cinema",   "SCN-02", "影院沉浸",   "CINEMA ZEN",    "companion", "omnivoice", "awe",         "zen",         "data", 0.86),
    ("duplex",   "SCN-03", "全双工战备", "LIVE DUPLEX",   "ops",       "auto",      "curious",     "duplex",      "ok",   0.80),
    ("night",    "SCN-04", "深夜守望",   "NIGHT GUARD",   "companion", "auto",      "whisper",     "quiet",       "idle", 0.72),
    ("briefing", "SCN-05", "晨间态势",   "MORNING BRIEF", "brief",     "auto",      "encouraging", "diagnostics", "ok",   0.82),
)

MISSION_PRESETS: OrderedDict[str, dict[str, Any]] = OrderedDict(
    (row[0], dict(zip(_PRESET_FIELDS, row))) for row in _PRESET_ROWS
)
MISSION_PRESET_IDS: tuple[str, ...] = tuple(MISSION_PRESETS.keys())
_CODE_TO_ID: dict[str, str] = {row[1].lower(): row[0] for row in _PRESET_ROWS}
_PRESET_TO_PERSISTED_MODE: dict[str, str] = {
    "focus": "focus", "cinema": "companion", "duplex": "companion", "night": "night", "briefing": "briefing",
}
_LABEL_TO_PERSISTED_MODE: dict[str, str] = {"brief": "briefing", "ops": "focus"}


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def preset_pref_key(owner_code: str | None = None) -> str:
    """Return the console_prefs primary key scoped to the canonical owner_code."""
    return f"_mission_preset:{normalize_owner_code(owner_code)}"


def normalize_mission_preset_id(preset_id: Any) -> str | None:
    """Normalize a preset ID or SCN code (e.g. ``SCN-01``) to a canonical preset ID."""
    if not isinstance(preset_id, str):
        return None
    token = preset_id.strip().lower()
    if not token:
        return None
    return token if token in MISSION_PRESETS else _CODE_TO_ID.get(token)


def build_emotion_payload(emotion_id: str, *, intensity: float = 0.78) -> dict[str, Any]:
    """Build a compact 3D-resonance + BenBen-mood payload from emotion_tags."""
    spec = get_emotion(emotion_id) or get_emotion("calm") or {}
    return {
        "id": spec.get("id", emotion_id), "code": spec.get("code", "EMO-01"),
        "family": spec.get("family", "core"), "label_zh": spec.get("label_zh", "沉稳"),
        "label_en": spec.get("label_en", "CALM"), "state": spec.get("state", "data"),
        "intensity": round(max(0.35, min(0.98, float(intensity))), 2),
        "benben_mood": spec.get("benben_mood", "idle"), "voice_category": spec.get("voice_category", "reply"),
        "speed_scale": spec.get("speed_scale", 1.0), "warm_voice": bool(spec.get("warm_voice", False)),
        "vocal_cue": spec.get("vocal_cue", ""), "streaming_style": spec.get("streaming_style", "neutral"),
    }


def _serialize_preset(raw: dict[str, Any]) -> dict[str, Any]:
    out = {k: v for k, v in raw.items() if k != "intensity"}
    out["emotion_payload"] = build_emotion_payload(str(raw["emotion_id"]), intensity=float(raw.get("intensity", 0.78)))
    return out


def get_mission_preset(preset_id: Any) -> dict[str, Any] | None:
    """Return a fresh copy of the canonical mission preset with ``emotion_payload``."""
    pid = normalize_mission_preset_id(preset_id)
    return _serialize_preset(MISSION_PRESETS[pid]) if pid else None


def list_mission_presets() -> list[dict[str, Any]]:
    """Return ordered fresh copies of all 5 curated 550W mission presets."""
    return [_serialize_preset(MISSION_PRESETS[pid]) for pid in MISSION_PRESET_IDS]


def _resolve_persisted_tactical_mode(preset_id: str, declared_mode: str) -> str:
    mapped = _PRESET_TO_PERSISTED_MODE.get(preset_id)
    if mapped in _VALID_TACTICAL_MODES:
        return mapped
    clean = str(declared_mode or "").strip().lower()
    return clean if clean in _VALID_TACTICAL_MODES else _LABEL_TO_PERSISTED_MODE.get(clean, "companion")


def get_active_mission_preset(moss: Any, owner_code: str | None = None) -> str | None:
    """Read the per-operator active mission preset (in-memory store with SQLite fallback)."""
    norm_owner = normalize_owner_code(owner_code)
    store = getattr(moss, "_mission_presets", None)
    if isinstance(store, dict) and norm_owner in store:
        return normalize_mission_preset_id(store.get(norm_owner))
    db = getattr(moss, "db", None)
    if db is None:
        return None
    lock_ctx = getattr(moss, "_db_lock", None) or nullcontext()
    try:
        with lock_ctx:
            row = db.execute("SELECT value FROM console_prefs WHERE key=?", (preset_pref_key(norm_owner),)).fetchone()
    except (sqlite3.OperationalError, AttributeError):
        return None
    if not row or row[0] is None:
        return None
    try:
        parsed = json.loads(row[0])
    except (ValueError, TypeError):
        parsed = row[0]
    return normalize_mission_preset_id(parsed)


def _save_active_mission_preset(moss: Any, owner_code: str, preset_id: str) -> None:
    store = getattr(moss, "_mission_presets", None)
    if not isinstance(store, dict):
        store = {}
        try:
            setattr(moss, "_mission_presets", store)
        except AttributeError:
            pass
    store[owner_code] = preset_id
    db = getattr(moss, "db", None)
    if db is None:
        return
    lock_ctx = getattr(moss, "_db_lock", None) or nullcontext()
    payload = json.dumps(preset_id, ensure_ascii=False)
    try:
        with lock_ctx:
            tx_ctx = nullcontext() if getattr(db, "in_transaction", False) else db
            with tx_ctx:
                db.execute(
                    "CREATE TABLE IF NOT EXISTS console_prefs("
                    "key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)"
                )
                db.execute(
                    "INSERT INTO console_prefs(key, value, updated_at) VALUES(?, ?, ?) "
                    "ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
                    (preset_pref_key(owner_code), payload, _now_iso()),
                )
    except (sqlite3.Error, AttributeError):
        pass


def get_mission_presets_snapshot(moss: Any, owner_code: str | None = None) -> dict[str, Any]:
    """Return GET /api/system/presets payload scoped to owner_code."""
    return {
        "active": get_active_mission_preset(moss, owner_code),
        "count": len(MISSION_PRESETS),
        "presets": list_mission_presets(),
    }


async def apply_mission_preset(
    moss: Any,
    preset_id: Any,
    *,
    owner_code: str | None = None,
    is_admin: bool = False,
    speech: Any = None,
) -> dict[str, Any]:
    """Apply a mission preset for owner_code; CS-only voice backend switching is non-fatal."""
    pid = normalize_mission_preset_id(preset_id)
    if not pid:
        raise ValueError("未知任务场景预设，可选：focus / cinema / duplex / night / briefing")
    preset = _serialize_preset(MISSION_PRESETS[pid])
    norm_owner = normalize_owner_code(owner_code)
    _save_active_mission_preset(moss, norm_owner, pid)

    tactical_applied = False
    persisted_mode = _resolve_persisted_tactical_mode(pid, preset["tactical_mode"])
    mode_applied: dict[str, Any] = {}
    setter = getattr(moss, "set_tactical_mode", None)
    try:
        if callable(setter):
            res = setter(preset["tactical_mode"], owner_code=norm_owner)
            if inspect.isawaitable(res):
                res = await res
        else:
            res = await _apply_tactical_mode(moss, persisted_mode, owner_code=norm_owner, is_admin=bool(is_admin))
        if isinstance(res, dict) and isinstance(res.get("applied"), dict):
            mode_applied = dict(res["applied"])
        tactical_applied = True
    except (ValueError, TypeError, AttributeError, RuntimeError):
        tactical_applied = False

    voice_applied = False
    if is_admin and preset.get("voice_backend"):
        sp = speech if speech is not None else getattr(moss, "speech", None)
        switch_fn = getattr(getattr(sp, "backends", None), "switch_backend", None)
        if callable(switch_fn):
            try:
                sw = switch_fn(active=str(preset["voice_backend"]))
                if inspect.isawaitable(sw):
                    await sw
                voice_applied = True
            except (ValueError, RuntimeError, OSError, TypeError):
                voice_applied = False

    return {
        "ok": True,
        "active": pid,
        "mode": persisted_mode,
        "applied": mode_applied,
        "preset": preset,
        "tactical_mode_applied": tactical_applied,
        "voice_backend_applied": voice_applied,
    }
