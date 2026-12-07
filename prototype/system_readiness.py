"""MOSS 550W 7-Subsystem Pre-Flight System Readiness Matrix (Pure Leaf Module #21).

Non-blocking, zero-GPU-load, zero-secret, zero-path readiness aggregation for:
llm, voice, smart_turn, realtime_live, affect, memory_cognition, desktop_shell.
Pure leaf module: ZERO imports from ``brain.*``, ``core``, or ``serve``.
"""

from __future__ import annotations

from datetime import datetime, timezone
import json
from pathlib import Path
import re
from typing import Any

from cognitive_utils import redact_secrets
from emotion_tags import EMOTION_CATALOG, EMOTION_FAMILIES
from voice_backends import DEFAULT_REALTIME_LIVE_MODEL, _cloud_aliyun_ready, get_smart_turn_status

_AGENT_LAB_ROOT = Path(__file__).resolve().parent.parent
_DESKTOP_ICONS = ("icon.png", "icon.ico", "icon.icns", "32x32.png", "128x128.png", "128x128@2x.png")
_STATE_WEIGHTS: dict[str, int] = {"ok": 100, "data": 90, "warn": 50, "crit": 0}
_PATH_RE = re.compile(
    r"(?:[A-Za-z]:[\\/][^\s,;)'\"]+|/(?:Users|home|tmp|var|etc|opt|mnt)/[^\s,;)'\"]+)"
)


def _clean(text: Any, max_len: int = 120) -> str:
    raw = _PATH_RE.sub("[redacted-path]", redact_secrets(str(text or "")))
    return " ".join(raw.split())[:max_len]


def _entry(sub_id: str, state: str, badge: str, detail: str) -> dict[str, str]:
    return {
        "id": sub_id,
        "state": state if state in _STATE_WEIGHTS else "warn",
        "badge": _clean(badge, 28),
        "detail": _clean(detail, 120),
    }


def _profile_available(prof: Any) -> bool:
    try:
        pub = prof.public() if callable(getattr(prof, "public", None)) else {}
        return bool(isinstance(pub, dict) and pub.get("available"))
    except Exception:
        return False


def _probe_llm(moss: Any) -> dict[str, str]:
    active = str(getattr(moss, "model_id", "local") or "local").strip()
    cloud = getattr(moss, "cloud", None)
    model_name = active
    available = active == "local"

    if active == "local":
        model_name = str(getattr(moss, "local_model", "qwen-local") or "qwen-local").strip()
    elif isinstance(cloud, dict) and active in cloud:
        prof = cloud[active]
        model_name = str(getattr(prof, "model", active) or active).strip()
        available = _profile_available(prof)

    if callable(getattr(moss, "model_available", None)):
        try:
            available = bool(moss.model_available(active))
        except Exception:
            pass

    failover_count = 0
    if active != "local" and callable(getattr(moss, "failover_candidates", None)):
        try:
            failover_count = len(moss.failover_candidates() or ())
        except Exception:
            failover_count = 0
    if failover_count == 0 and isinstance(cloud, dict):
        failover_count = sum(1 for pid, prof in cloud.items() if pid != active and _profile_available(prof))

    cooling = False
    ph = getattr(moss, "provider_health", None)
    if callable(getattr(ph, "is_cooling", None)):
        try:
            cooling = bool(ph.is_cooling(active))
        except Exception:
            cooling = False

    state = "crit" if (not available and failover_count == 0) else ("warn" if (cooling or not available) else "ok")
    badge = f"{active.upper()} COOL" if cooling else active.upper()
    detail = f"{model_name} · {failover_count} failover" + (" · cooling" if cooling else "")
    return _entry("llm", state, badge, detail)


def _probe_voice(moss: Any, speech: Any) -> dict[str, str]:
    sp = speech if speech is not None else getattr(moss, "speech", None)
    backends = getattr(sp, "backends", None)
    active = str(getattr(backends, "active", "omnivoice") or "omnivoice").strip().lower()
    resident = str(getattr(backends, "resident_gpu_backend", None) or "").strip() or "idle"
    lex_ready = False
    try:
        from voice import pronunciation as _vp

        lex_ready = bool(_vp.MANDARIN_DICTIONARY.is_file() and _vp.LEXICON.is_file())
    except Exception:
        lex_ready = False
    detail = f"gpu:{resident} · 144K lexicon {'ready' if lex_ready else 'missing'}"
    return _entry("voice", "ok" if lex_ready else "warn", active.upper(), detail)


def _probe_smart_turn() -> dict[str, str]:
    try:
        st = get_smart_turn_status()
    except Exception:
        st = {"ready": False, "model": "smart-turn-v3.2-cpu", "runtime": "unavailable"}
    ready = bool(st.get("ready"))
    model, runtime = str(st.get("model") or "smart-turn-v3.2-cpu"), str(st.get("runtime") or "unavailable")
    return _entry("smart_turn", "ok" if ready else "warn", "0 MiB VRAM" if ready else "STANDBY", f"{model} · {runtime} · 0 MiB VRAM")


def _probe_realtime_live(moss: Any, speech: Any) -> dict[str, str]:
    sp = speech if speech is not None else getattr(moss, "speech", None)
    backends = getattr(sp, "backends", None)
    available, model, resolved = False, DEFAULT_REALTIME_LIVE_MODEL, False
    if backends is not None and callable(getattr(backends, "snapshot", None)):
        try:
            rt = (backends.snapshot() or {}).get("realtime_live")
            if isinstance(rt, dict):
                available, model, resolved = bool(rt.get("available")), str(rt.get("model") or model), True
        except Exception:
            resolved = False
    if not resolved:
        cloud = getattr(moss, "cloud", None)
        if isinstance(cloud, dict) and "aliyun" in cloud:
            available, resolved = _profile_available(cloud["aliyun"]), True
    if not resolved:
        try:
            available = bool(_cloud_aliyun_ready()[0])
        except Exception:
            available = False
    detail = f"{model} · {'available' if available else 'standby (local fallback)'}"
    return _entry("realtime_live", "ok" if available else "data", "LIVE READY" if available else "LOCAL ONLY", detail)


def _probe_affect() -> dict[str, str]:
    tags, fams = len(EMOTION_CATALOG), len(EMOTION_FAMILIES)
    return _entry("affect", "ok" if (tags >= 18 and fams >= 5) else "warn", f"{tags} TAGS · {fams} FAM", f"{tags}-tag affect engine · {fams}-family resonance ready")


def _probe_memory_cognition(moss: Any, *, is_admin: bool) -> dict[str, str]:
    soul, sag, rsi = getattr(moss, "soul", None), getattr(moss, "sag", None), getattr(moss, "rsi", None)
    init_count = sum(1 for engine in (soul, sag, rsi) if engine is not None)
    if init_count == 0:
        return _entry("memory_cognition", "crit", "OFFLINE", "Soul / SAG / RSI uninitialized")
    state = "ok" if init_count == 3 else "warn"
    if not is_admin:
        badge = "READY" if init_count == 3 else f"{init_count}/3 PARTIAL"
        detail = "Soul · SAG · RSI initialized (redacted)" if init_count == 3 else f"{init_count}/3 cognition engines initialized (redacted)"
        return _entry("memory_cognition", state, badge, detail)
    beliefs = profile = sag_events = rsi_active = 0
    try:
        if soul is not None and callable(getattr(soul, "snapshot", None)):
            snap = soul.snapshot() or {}
            stats = snap.get("stats") or {}
            beliefs = int(stats.get("active_beliefs") or stats.get("beliefs") or len(snap.get("beliefs") or ()))
            profile = int(stats.get("profile_count") or stats.get("profile") or len(snap.get("profile") or ()))
    except Exception:
        pass
    try:
        if sag is not None and callable(getattr(sag, "status_snapshot", None)):
            sag_events = int((sag.status_snapshot() or {}).get("event_count") or 0)
    except Exception:
        pass
    try:
        if rsi is not None and callable(getattr(rsi, "status_snapshot", None)):
            rsi_active = int((rsi.status_snapshot() or {}).get("active_count") or 0)
    except Exception:
        pass
    return _entry("memory_cognition", state, f"{init_count}/3 ACTIVE", f"Soul {beliefs}B/{profile}P · SAG {sag_events}E · RSI {rsi_active}L")


def _probe_desktop_shell(desktop_root: Path | None = None) -> dict[str, str]:
    tauri_dir = Path(desktop_root) if desktop_root is not None else (_AGENT_LAB_ROOT / "desktop-shell" / "src-tauri")
    conf_ok = icons_ok = False
    try:
        conf_path = tauri_dir / "tauri.conf.json"
        if conf_path.is_file():
            doc = json.loads(conf_path.read_text(encoding="utf-8"))
            conf_ok = isinstance(doc, dict) and bool(doc.get("productName")) and isinstance(doc.get("bundle"), dict)
    except (OSError, ValueError):
        conf_ok = False
    try:
        icons_dir = tauri_dir / "icons"
        icons_ok = icons_dir.is_dir() and all((icons_dir / fn).is_file() and (icons_dir / fn).stat().st_size > 0 for fn in _DESKTOP_ICONS)
    except OSError:
        icons_ok = False
    ready = conf_ok and icons_ok
    detail = "Win/macOS/Linux · Tauri v2 & icons ready" if ready else "Win/macOS/Linux · shell assets incomplete"
    return _entry("desktop_shell", "ok" if ready else ("warn" if conf_ok else "crit"), "TAURI V2" if ready else "INCOMPLETE", detail)


def build_system_readiness(moss: Any, *, speech: Any = None, is_admin: bool = False, desktop_root: Path | None = None) -> dict[str, Any]:
    """Build a non-blocking, secret-free, path-free 7-subsystem readiness matrix."""
    subsystems = [
        _probe_llm(moss),
        _probe_voice(moss, speech),
        _probe_smart_turn(),
        _probe_realtime_live(moss, speech),
        _probe_affect(),
        _probe_memory_cognition(moss, is_admin=bool(is_admin)),
        _probe_desktop_shell(desktop_root=desktop_root),
    ]
    total = len(subsystems)
    ready_count = sum(1 for item in subsystems if item["state"] in ("ok", "data"))
    score = max(0, min(100, int(round(sum(_STATE_WEIGHTS[item["state"]] for item in subsystems) / total))))
    return {
        "status": "degraded" if any(item["state"] in ("warn", "crit") for item in subsystems) else "nominal",
        "score": score,
        "ready_count": ready_count,
        "total_count": total,
        "subsystems": subsystems,
        "checked_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    }
