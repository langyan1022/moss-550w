"""MOSS 550W Affective Resonance Timeline & Adaptive Empathy Engine (Pure Leaf Module).

Aggregates owner-scoped turn emotions into a chronological affective timeline without
exposing any raw user, reply, or secret text:
  - 18-emotion valence/energy coordinates across all 5 canonical families
  - family distribution counts (``core``, ``warmth``, ``joy``, ``wonder``, ``gravity``)
  - dominant emotion detection (breaking ties by most recent occurrence)
  - deterministic mood-shift classification (``calming``, ``energizing``, ``stressed``, ``steady``)
  - trailing stress-streak detection & adaptive tone softening prompt hint

Pure leaf module: ZERO imports from ``brain.*``, ``core``, or ``serve``.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any

from emotion_tags import (
    EMOTION_CATALOG,
    EMOTION_FAMILIES,
    analyze_turn_emotion,
    normalize_emotion_id,
)

ELIGIBLE_TURN_STATUSES: frozenset[str] = frozenset({"replied", "error"})
STRESS_EMOTION_IDS: frozenset[str] = frozenset({"somber", "empathetic", "alert", "urgent"})
FAMILY_IDS: tuple[str, ...] = tuple(fam["id"] for fam in EMOTION_FAMILIES)
DEFAULT_TIMELINE_LIMIT = 24
MAX_TIMELINE_LIMIT = 60

ADAPTIVE_STRESS_HINT = (
    "检测到用户近期连续处于高压或低落情绪，本轮请保持沉稳温和的陪伴语气，"
    "先共情接住情绪再给出清晰可执行的建议，避免冷幽默或生硬说教。"
)

# Deterministic (valence [-1.0..1.0], energy [0.0..1.0]) coordinates for all 18 curated emotions.
EMOTION_COORDS: dict[str, tuple[float, float]] = {
    # core
    "calm":        (0.10, 0.30),
    "focused":     (0.15, 0.55),
    "analytical":  (0.10, 0.50),
    "whisper":     (0.15, 0.20),
    # warmth
    "warm":        (0.65, 0.40),
    "empathetic":  (-0.35, 0.35),
    "encouraging": (0.60, 0.65),
    "proud":       (0.80, 0.75),
    # joy
    "happy":       (0.85, 0.78),
    "amused":      (0.82, 0.80),
    "playful":     (0.75, 0.82),
    "sarcastic":   (0.15, 0.55),
    # wonder
    "curious":     (0.40, 0.65),
    "surprised":   (0.50, 0.85),
    "awe":         (0.65, 0.60),
    # gravity
    "somber":      (-0.70, 0.25),
    "alert":       (-0.55, 0.78),
    "urgent":      (-0.80, 0.95),
}


def _clamp_limit(limit: Any) -> int:
    try:
        val = int(limit)
    except (TypeError, ValueError):
        val = DEFAULT_TIMELINE_LIMIT
    return max(1, min(MAX_TIMELINE_LIMIT, val))


def _clamp_intensity(raw: Any, default: float = 0.55) -> float:
    try:
        val = float(raw)
    except (TypeError, ValueError):
        val = default
    return round(max(0.35, min(0.98, val)), 2)


def _extract_point(turn: Mapping[str, Any]) -> dict[str, Any] | None:
    """Project a single replied/error turn to a secret-free timeline point without mutating *turn*."""
    status = str(turn.get("status") or "").strip().lower()
    if status not in ELIGIBLE_TURN_STATUSES:
        return None

    emo_raw = turn.get("emotion")
    emo_id: str | None = None
    intensity: float | None = None
    if isinstance(emo_raw, Mapping):
        emo_id = normalize_emotion_id(emo_raw.get("id") or emo_raw.get("code"))
        if emo_id is not None and emo_raw.get("intensity") is not None:
            intensity = _clamp_intensity(emo_raw.get("intensity"))

    if emo_id is None:
        fallback = analyze_turn_emotion(
            str(turn.get("user") or ""),
            str(turn.get("reply") or turn.get("error") or ""),
            personality_id=str(turn.get("personality_id") or "partner"),
            source=str(turn.get("source") or ""),
            status=status,
            tools=turn.get("holo_tools") if isinstance(turn.get("holo_tools"), (list, tuple)) else (),
        )
        emo_id = fallback["id"]
        intensity = _clamp_intensity(fallback.get("intensity"))

    entry = EMOTION_CATALOG[emo_id]
    base_val, base_eng = EMOTION_COORDS.get(emo_id, (0.10, 0.40))
    eff_intensity = intensity if intensity is not None else 0.55
    scale = 0.85 + (eff_intensity - 0.55) * 0.35
    valence = round(max(-1.0, min(1.0, base_val * scale)), 2)
    energy = round(max(0.0, min(1.0, base_eng * (0.90 + (eff_intensity - 0.55) * 0.25))), 2)

    return {
        "turn_id": str(turn.get("id") or turn.get("turn_id") or "")[:64],
        "created_at": str(turn.get("created_at") or "")[:40],
        "id": entry["id"],
        "code": entry["code"],
        "family": entry["family"],
        "label_zh": entry["label_zh"],
        "label_en": entry["label_en"],
        "state": entry["state"],
        "intensity": eff_intensity,
        "valence": valence,
        "energy": energy,
    }


def _collect_points(turns: Sequence[Mapping[str, Any]] | None, *, limit: int) -> list[dict[str, Any]]:
    if not turns:
        return []
    eligible: list[dict[str, Any]] = []
    for item in turns:
        if isinstance(item, Mapping):
            pt = _extract_point(item)
            if pt is not None:
                eligible.append(pt)
    if len(eligible) > limit:
        eligible = eligible[-limit:]
    return eligible


def _trailing_stress_streak(points: Sequence[Mapping[str, Any]]) -> int:
    streak = 0
    for pt in reversed(points):
        if pt.get("id") in STRESS_EMOTION_IDS:
            streak += 1
        else:
            break
    return streak


def _classify_mood_shift(points: Sequence[Mapping[str, Any]], stress_streak: int) -> str:
    n = len(points)
    if n == 0:
        return "steady"
    if stress_streak >= 2:
        return "stressed"
    if n == 1:
        pt = points[0]
        if pt["id"] in STRESS_EMOTION_IDS and pt["intensity"] >= 0.72:
            return "stressed"
        return "steady"

    mid = max(1, n // 2)
    earlier = points[:mid]
    recent = points[mid:]

    early_val = sum(float(p["valence"]) for p in earlier) / len(earlier)
    recent_val = sum(float(p["valence"]) for p in recent) / len(recent)
    early_eng = sum(float(p["energy"]) for p in earlier) / len(earlier)
    recent_eng = sum(float(p["energy"]) for p in recent) / len(recent)
    early_stress = sum(1 for p in earlier if p["id"] in STRESS_EMOTION_IDS) / len(earlier)
    recent_stress = sum(1 for p in recent if p["id"] in STRESS_EMOTION_IDS) / len(recent)

    if (recent_stress >= 0.5 and (recent_val - early_val) <= -0.25) or (
        recent_val <= -0.45 and points[-1]["id"] in STRESS_EMOTION_IDS
    ):
        return "stressed"

    if early_stress >= 0.5 and recent_stress == 0.0 and recent_val > early_val and recent_eng <= 0.55:
        return "calming"

    if recent_stress == 0.0 and (
        ((recent_eng - early_eng) >= 0.18 and recent_val >= 0.15)
        or ((recent_val - early_val) >= 0.30 and recent_eng >= 0.55)
    ):
        return "energizing"

    if recent_stress == 0.0 and (recent_eng - early_eng) <= -0.20 and recent_val >= 0.0:
        return "calming"

    return "steady"


def _compute_dominant_emotion(points: Sequence[Mapping[str, Any]]) -> dict[str, Any] | None:
    if not points:
        return None
    counts: dict[str, int] = {}
    last_idx: dict[str, int] = {}
    for idx, pt in enumerate(points):
        eid = str(pt["id"])
        counts[eid] = counts.get(eid, 0) + 1
        last_idx[eid] = idx
    best_id = max(counts, key=lambda eid: (counts[eid], last_idx[eid]))
    entry = EMOTION_CATALOG[best_id]
    return {
        "id": entry["id"],
        "code": entry["code"],
        "family": entry["family"],
        "label_zh": entry["label_zh"],
        "label_en": entry["label_en"],
        "state": entry["state"],
        "count": counts[best_id],
    }


def adaptive_affect_prompt_hint(turns: Sequence[Mapping[str, Any]] | None) -> str:
    """Return a concise 1-sentence Chinese coaching hint only when trailing stress_streak >= 2."""
    points = _collect_points(turns, limit=8)
    if _trailing_stress_streak(points) >= 2:
        return ADAPTIVE_STRESS_HINT
    return ""


def build_emotion_timeline(
    turns: Sequence[Mapping[str, Any]] | None,
    *,
    limit: int = DEFAULT_TIMELINE_LIMIT,
) -> dict[str, Any]:
    """Build a secret-free chronological emotion timeline and affective shift summary."""
    lim = _clamp_limit(limit)
    points = _collect_points(turns, limit=lim)
    family_dist: dict[str, int] = {fid: 0 for fid in FAMILY_IDS}
    for pt in points:
        fam = pt["family"]
        if fam in family_dist:
            family_dist[fam] += 1

    stress_streak = _trailing_stress_streak(points)
    mood_shift = _classify_mood_shift(points, stress_streak)
    dominant = _compute_dominant_emotion(points)
    hint = ADAPTIVE_STRESS_HINT if stress_streak >= 2 else ""

    return {
        "count": len(points),
        "points": points,
        "dominant_emotion": dominant,
        "family_distribution": family_dist,
        "mood_shift": mood_shift,
        "stress_streak": stress_streak,
        "adaptive_hint": hint,
    }
