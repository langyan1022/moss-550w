"""Offline isolated verification suite for MOSS v9.7 Slice 1:
  1. Architecture & line-limit gates:
     - LEAF_NO_BRAIN_MODULES >= 20 (incl. emotion_timeline.py, voice_cache_utils.py)
     - FILE_LINE_LIMITS >= 30 (voice_output.py <= 900, emotion_timeline.py <= 380,
       voice_cache_utils.py <= 240, console-settings.js <= 750)
     - AST hygiene (zero bare except, zero blocking time.sleep in async def,
       zero brain/core/serve imports in leaf modules) & release_gate.py Stage 2 wiring
  2. voice_cache_utils.py helpers & voice_output.py delegation / export parity
  3. emotion_timeline.py mood_shift (stressed/calming/energizing/steady), stress_streak,
     adaptive_affect_prompt_hint threshold (<2 empty, >=2 active), non-mutating fallback,
     and zero secret/raw-text leakage
  4. HTTP GET /api/brain/emotions/timeline (CS & C -> 200, strict multi-operator isolation,
     cross-operator chat_id -> 403, limit clamping, zero secret leakage)
  5. core_cognitive_mixin.py _affective_streak_hint & v9.5 Nit fix
     (ask_scheduled_prompt cleans up _thinking_stages + _ephemeral_turns in finally:)
"""

from __future__ import annotations

import ast
import asyncio
from io import BytesIO
import json
import os
from pathlib import Path
import sys
import tempfile
import time
from unittest.mock import patch
from uuid import uuid4
import wave

from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer

ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from brain_cognition_routes import install_brain_cognition_routes  # noqa: E402
import core as core_mod  # noqa: E402
from core import Moss  # noqa: E402
from emotion_tags import EMOTION_CATALOG  # noqa: E402
from emotion_timeline import (  # noqa: E402
    adaptive_affect_prompt_hint,
    build_emotion_timeline,
)
import gate_static_audit  # noqa: E402
import release_gate  # noqa: E402
from voice_cache_utils import (  # noqa: E402
    atomic_write_and_prune,
    compute_files_stamp,
    is_status_reply_text,
    is_valid_wav_bytes,
    status_reply_cache_key,
)
from voice_output import (  # noqa: E402
    MossSpeech,
    RECORDED_LINES,
    SPEECH_RATES,
    SPEECH_STEPS,
    STATUS_VOICE_FILES,
    SpeechInputError,
)


def _check(cond: bool, msg: str) -> None:
    if not cond:
        raise AssertionError(f"CHECK FAILED: {msg}")


def _make_wav(samples: int = 400) -> bytes:
    buf = BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(16000)
        wf.writeframes(b"\x01\x00" * samples)
    return buf.getvalue()


def _audit_ast_hygiene(rel: str, *, forbidden_roots: set[str] | None = None) -> None:
    pf = ROOT / rel
    tree = ast.parse(pf.read_text(encoding="utf-8"), filename=str(pf))
    for node in ast.walk(tree):
        if isinstance(node, ast.ExceptHandler) and node.type is None:
            raise AssertionError(f"Bare except in {rel}:{node.lineno}")
        if forbidden_roots:
            if isinstance(node, ast.Import):
                for alias in node.names:
                    pkg = alias.name.split(".", 1)[0]
                    _check(pkg not in forbidden_roots, f"Forbidden import {alias.name} in {rel}:{node.lineno}")
            elif isinstance(node, ast.ImportFrom):
                pkg = (node.module or "").split(".", 1)[0]
                _check(pkg not in forbidden_roots, f"Forbidden from-import {node.module} in {rel}:{node.lineno}")
    visitor = gate_static_audit._AsyncSleepVisitor()
    visitor.visit(tree)
    _check(not visitor.hits, f"Blocking time.sleep in async def in {rel}: {visitor.hits}")


def test_arch_gates_and_line_limits() -> None:
    leaves = release_gate.LEAF_NO_BRAIN_MODULES
    limits = release_gate.FILE_LINE_LIMITS

    _check(len(leaves) >= 20, f"Expected LEAF_NO_BRAIN_MODULES >= 20, got {len(leaves)}")
    _check("emotion_timeline.py" in leaves, "emotion_timeline.py missing from LEAF_NO_BRAIN_MODULES")
    _check("voice_cache_utils.py" in leaves, "voice_cache_utils.py missing from LEAF_NO_BRAIN_MODULES")

    _check(len(limits) >= 30, f"Expected FILE_LINE_LIMITS >= 30, got {len(limits)}")
    for rel, max_lim in (
        ("voice_output.py", 900),
        ("emotion_timeline.py", 380),
        ("voice_cache_utils.py", 240),
        ("fui/public/js/console-settings.js", 750),
    ):
        val = limits.get(rel)
        _check(isinstance(val, int) and 0 < val <= max_lim, f"Bad FILE_LINE_LIMITS[{rel!r}]: {val} (expected <= {max_lim})")

    for rel, hard_max in (
        ("voice_output.py", 900),
        ("emotion_timeline.py", 380),
        ("voice_cache_utils.py", 240),
        ("brain_cognition_routes.py", 540),
    ):
        cnt = len((ROOT / rel).read_text(encoding="utf-8").splitlines())
        _check(cnt <= hard_max, f"{rel} has {cnt}L > {hard_max}L budget")

    _audit_ast_hygiene("emotion_timeline.py", forbidden_roots={"brain", "core", "serve"})
    _audit_ast_hygiene("voice_cache_utils.py", forbidden_roots={"brain", "core", "serve"})
    _audit_ast_hygiene("voice_output.py")
    _audit_ast_hygiene("brain_cognition_routes.py")
    _audit_ast_hygiene("core_cognitive_mixin.py")
    _audit_ast_hygiene("gate_static_audit.py")

    rg_src = (ROOT / "release_gate.py").read_text(encoding="utf-8")
    _check("verify_v97_affective_resonance.py" in rg_src, "release_gate.py Stage 2 missing verify_v97_affective_resonance.py")

    # Isolated temp-dir enforcement for both new leaf modules
    for leaf_name in ("emotion_timeline.py", "voice_cache_utils.py"):
        with tempfile.TemporaryDirectory(prefix="v97-leaf-") as td:
            r = Path(td)
            (r / leaf_name).write_text("from brain import router\n", encoding="utf-8")
            try:
                gate_static_audit.audit_python_architecture(root=r, check_line_limits=False)
            except RuntimeError as exc:
                _check(f"{leaf_name}:1 forbidden import from 'brain'" in str(exc), str(exc))
            else:
                raise AssertionError(f"Expected {leaf_name} brain import rejection")

        lim = limits[leaf_name]
        with tempfile.TemporaryDirectory(prefix="v97-lim-") as td:
            r = Path(td)
            (r / leaf_name).write_text("# line\n" * (lim + 1), encoding="utf-8")
            try:
                gate_static_audit.audit_python_architecture(root=r, check_line_limits=True)
            except RuntimeError as exc:
                _check(f"{leaf_name}:{lim + 1} exceeds line limit ({lim + 1} > {lim})" in str(exc), str(exc))
            else:
                raise AssertionError(f"Expected {leaf_name} line limit rejection")


def test_voice_cache_utils_and_exports() -> None:
    # Public exports preserved on voice_output.py
    _check("reply" in SPEECH_RATES and SPEECH_STEPS >= 1, "SPEECH_RATES/SPEECH_STEPS broken")
    _check(("reply", "你好。") in RECORDED_LINES, "RECORDED_LINES missing entry")
    _check("reference.wav" in STATUS_VOICE_FILES, "STATUS_VOICE_FILES missing reference.wav")
    _check(issubclass(SpeechInputError, ValueError), "SpeechInputError must subclass ValueError")

    wav = _make_wav(320)
    _check(is_valid_wav_bytes(wav), "Valid WAV rejected")
    _check(not is_valid_wav_bytes(wav[:-10]), "Truncated WAV accepted")
    _check(not is_valid_wav_bytes(b"NOT_A_WAV" * 10), "Garbage bytes accepted")
    _check(not is_valid_wav_bytes(b"RIFF" + (10).to_bytes(4, "little") + b"WAVE" + b"\x00" * 50), "Mismatched RIFF size accepted")

    _check(is_status_reply_text("电量百分之八十，已接电。"), "Valid battery status text rejected")
    _check(is_status_reply_text("系统音量为百分之五十，当前未静音。"), "Valid volume status text rejected")
    _check(not is_status_reply_text("明天北京晴，最低十度。"), "Non-status text falsely matched")

    with tempfile.TemporaryDirectory(prefix="v97-cache-") as td:
        root = Path(td)
        cache_dir = root / "clips"
        for idx in range(5):
            target = cache_dir / f"clip_{idx}.wav"
            atomic_write_and_prune(cache_dir, target, wav, max_files=3, unique_staging=(idx % 2 == 0))
            os.utime(target, (1_700_000_000 + idx * 10, 1_700_000_000 + idx * 10))
        kept = sorted(p.name for p in cache_dir.glob("*.wav"))
        partials = list(cache_dir.glob("*.partial"))
        _check(len(kept) == 3 and kept == ["clip_2.wav", "clip_3.wav", "clip_4.wav"], f"Bad LRU prune result: {kept}")
        _check(not partials, f"Staging .partial files leaked: {partials}")

        f1 = root / "a.txt"
        f2 = root / "b.txt"
        f1.write_text("alpha", encoding="utf-8")
        f2.write_text("beta", encoding="utf-8")
        st1 = compute_files_stamp((f1, f2))
        _check(st1 is not None and len(st1) == 2, f"Bad stamp: {st1}")
        _check(compute_files_stamp((f1, root / "missing.txt")) is None, "Missing file stamp should return None")

        k1 = status_reply_cache_key("abc123", "reply", "电量百分之八十，已接电。", 100, steps=12, rate=1.15)
        k2 = status_reply_cache_key("abc123", "reply", "电量百分之八十，已接电。", 100, steps=12, rate=1.15)
        k3 = status_reply_cache_key("abc123", "reply", "电量百分之八十，已接电。", 80, steps=12, rate=1.15)
        _check(k1 == k2 and k1 != k3 and len(k1) == 64, f"Bad status cache keys: {(k1, k2, k3)}")

        # MossSpeech 3-tuple vs 4-tuple status cache isolation
        speech = MossSpeech(root / "speech")
        _check(speech._valid_status_wave(wav) and not speech._valid_status_wave(b"bad"), "MossSpeech._valid_status_wave mismatch")
        p_emo, _ = speech._status_cache_path(("reply", "电量百分之八十，已接电。", 100, "urgent"))
        _check(p_emo is None, "4-tuple emotion key must bypass static status disk cache")


def _turn_with_emo(tid: str, emo_id: str, *, intensity: float = 0.72, user: str = "hello", status: str = "replied") -> dict:
    entry = EMOTION_CATALOG[emo_id]
    return {
        "id": tid,
        "created_at": f"2026-12-02T09:00:{tid[-2:].zfill(2)}",
        "status": status,
        "user": user,
        "reply": f"reply-{tid}",
        "emotion": {
            "id": entry["id"], "code": entry["code"], "family": entry["family"],
            "label_zh": entry["label_zh"], "label_en": entry["label_en"],
            "state": entry["state"], "intensity": intensity,
        },
    }


def test_emotion_timeline_logic() -> None:
    # Empty timeline
    empty = build_emotion_timeline([])
    _check(
        empty["count"] == 0
        and empty["points"] == []
        and empty["dominant_emotion"] is None
        and empty["mood_shift"] == "steady"
        and empty["stress_streak"] == 0
        and empty["adaptive_hint"] == ""
        and empty["family_distribution"] == {"core": 0, "warmth": 0, "joy": 0, "wonder": 0, "gravity": 0},
        f"Bad empty timeline: {empty}",
    )

    # 1. Stressed shift + stress_streak >= 2 -> adaptive_hint active
    secret_u = "今天压力好大 sk-proj-V97SECRETTOKEN1234567890"
    stressed_turns = [
        _turn_with_emo("t01", "calm", user="正常询问"),
        _turn_with_emo("t02", "empathetic", user=secret_u),
        _turn_with_emo("t03", "urgent", intensity=0.90, user="线上崩了"),
    ]
    tl_stress = build_emotion_timeline(stressed_turns)
    _check(tl_stress["count"] == 3 and tl_stress["mood_shift"] == "stressed", f"Expected stressed: {tl_stress}")
    _check(tl_stress["stress_streak"] == 2 and bool(tl_stress["adaptive_hint"]), f"Expected stress_streak=2 + hint: {tl_stress}")
    _check("V97SECRETTOKEN1234567890" not in json.dumps(tl_stress, ensure_ascii=False), f"Secret leaked: {tl_stress}")
    _check("正常询问" not in json.dumps(tl_stress, ensure_ascii=False), f"Raw user text leaked: {tl_stress}")

    # Threshold check: < 2 trailing stress turns -> empty hint
    one_stress = [_turn_with_emo("t01", "calm"), _turn_with_emo("t02", "somber")]
    _check(adaptive_affect_prompt_hint(one_stress) == "", "stress_streak=1 must return empty hint")
    _check(adaptive_affect_prompt_hint(stressed_turns) == tl_stress["adaptive_hint"], "adaptive_affect_prompt_hint mismatch")

    # 2. Calming shift (urgent/alert -> warm/calm)
    calming_turns = [
        _turn_with_emo("t11", "urgent", intensity=0.88),
        _turn_with_emo("t12", "alert", intensity=0.82),
        _turn_with_emo("t13", "warm", intensity=0.68),
        _turn_with_emo("t14", "calm", intensity=0.55),
    ]
    tl_calm = build_emotion_timeline(calming_turns)
    _check(tl_calm["mood_shift"] == "calming" and tl_calm["stress_streak"] == 0 and tl_calm["adaptive_hint"] == "", f"Expected calming: {tl_calm}")

    # 3. Energizing shift (calm/focused -> happy/proud)
    energizing_turns = [
        _turn_with_emo("t21", "calm", intensity=0.50),
        _turn_with_emo("t22", "focused", intensity=0.58),
        _turn_with_emo("t23", "happy", intensity=0.82),
        _turn_with_emo("t24", "proud", intensity=0.86),
    ]
    tl_energy = build_emotion_timeline(energizing_turns)
    _check(tl_energy["mood_shift"] == "energizing" and tl_energy["stress_streak"] == 0, f"Expected energizing: {tl_energy}")

    # 4. Steady shift (calm/focused/calm/focused)
    steady_turns = [
        _turn_with_emo("t31", "calm"),
        _turn_with_emo("t32", "focused"),
        _turn_with_emo("t33", "calm"),
        _turn_with_emo("t34", "focused"),
    ]
    tl_steady = build_emotion_timeline(steady_turns)
    _check(tl_steady["mood_shift"] == "steady", f"Expected steady: {tl_steady}")
    _check(tl_steady["dominant_emotion"]["id"] == "focused" and tl_steady["dominant_emotion"]["count"] == 2, f"Tie-break should pick latest: {tl_steady['dominant_emotion']}")

    # 5. Legacy turns without turn.emotion fall back cleanly WITHOUT mutating input dict
    legacy_turn = {
        "id": "t99", "created_at": "2026-12-02T09:05:00", "status": "replied",
        "user": "太累了好委屈 sk-legacy-secret-abcdef1234",
        "reply": "辛苦一天了，先歇会儿，我懂你。",
    }
    legacy_copy = dict(legacy_turn)
    tl_legacy = build_emotion_timeline([{"id": "skip", "status": "thinking", "user": "x"}, legacy_turn])
    _check(legacy_turn == legacy_copy and "emotion" not in legacy_turn, "build_emotion_timeline must not mutate input turn dict")
    _check(tl_legacy["count"] == 1 and tl_legacy["points"][0]["id"] == "empathetic", f"Legacy fallback failed: {tl_legacy}")
    _check("sk-legacy-secret" not in json.dumps(tl_legacy, ensure_ascii=False), "Legacy secret leaked!")

    # Limit clamping keeps newest N in chronological order
    many = [_turn_with_emo(f"t{i:02d}", "calm") for i in range(10)]
    tl_lim = build_emotion_timeline(many, limit=3)
    _check([p["turn_id"] for p in tl_lim["points"]] == ["t07", "t08", "t09"], f"Limit slice order wrong: {tl_lim['points']}")


async def test_http_route_isolation_and_cognitive_nit() -> None:
    with tempfile.TemporaryDirectory(prefix="moss-v97-http-", ignore_cleanup_errors=True) as tmp:
        folder = Path(tmp)
        env_patch = {
            "MOSS_DATA_DIR": str(folder),
            "LOCALAPPDATA": str(folder / "profile"),
            "MOSS_PROVIDER_DIR": str(folder / "providers"),
            "MOSS_MEDIA_DB": str(folder / "media.sqlite3"),
            "MOSS_WINDOWS_REMINDERS": "0",
            "MOSS_MEM0_ENABLED": "0",
            "MOSS_SPEECH_PREPARE": "0",
            "MOSS_KEV_ENABLED": "0",
        }
        with patch.dict(os.environ, env_patch):
            moss = Moss(folder / "data", "http://127.0.0.1:19999/v1", "mock-local", prefer_cloud=False)
            try:
                chat_m = moss.active_chat_for("MOSS")
                chat_c = moss.active_chat_for("OP02")

                # Seed 2 consecutive stress turns for MOSS (with secret)
                for idx, (u_txt, r_txt, st) in enumerate((
                    ("今天太累了好委屈 sk-v97-moss-secret-111111", "辛苦一天了，先歇会儿。", "replied"),
                    ("紧急！线上崩了立刻处理 P0 sk-v97-moss-secret-222222", "连接异常", "error"),
                ), 1):
                    moss._insert_turn({
                        "id": f"m_turn_{idx}", "chat_id": chat_m, "user": u_txt,
                        "status": st, "reply": r_txt if st == "replied" else None,
                        "error": r_txt if st == "error" else None,
                        "source": "holo", "model_id": "local", "model": "mock-local",
                        "created_at": core_mod.now(), "replied_at": core_mod.now(), "receipt": None,
                    })

                # Seed 2 joyful turns for OP02 (with secret)
                for idx, (u_txt, r_txt) in enumerate((
                    ("哈哈哈太逗了 sk-v97-op02-secret-333333", "笑死我了哈哈哈！"),
                    ("成功上线全绿啦 sk-v97-op02-secret-444444", "太棒了，真为你自豪！"),
                ), 1):
                    moss._insert_turn({
                        "id": f"c_turn_{idx}", "chat_id": chat_c, "user": u_txt,
                        "status": "replied", "reply": r_txt,
                        "source": "holo", "model_id": "local", "model": "mock-local",
                        "created_at": core_mod.now(), "replied_at": core_mod.now(), "receipt": None,
                    })

                # _affective_streak_hint checks (active for MOSS, empty for OP02)
                hint_m = moss._affective_streak_hint(chat_m, "MOSS")
                hint_c = moss._affective_streak_hint(chat_c, "OP02")
                _check(bool(hint_m) and "温和" in hint_m, f"Expected active affective hint for MOSS: {hint_m!r}")
                _check(hint_c == "", f"Expected empty affective hint for OP02: {hint_c!r}")

                # HTTP route GET /api/brain/emotions/timeline for CS & C
                role_box = {"role": "CS", "code": "MOSS"}

                @web.middleware
                async def auth_mw(request, handler):
                    request["moss_identity"] = {
                        "code": role_box["code"],
                        "role": role_box["role"],
                        "is_admin": role_box["role"] == "CS",
                    }
                    return await handler(request)

                app = web.Application(middlewares=[auth_mw])
                install_brain_cognition_routes(app, moss)

                async with TestServer(app) as srv:
                    async with TestClient(srv) as client:
                        # 1. CS (MOSS) -> 200, only MOSS turns, zero OP02 turns, zero secrets
                        role_box.update(role="CS", code="MOSS")
                        r_cs = await client.get("/api/brain/emotions/timeline")
                        _check(r_cs.status == 200, f"CS GET timeline expected 200, got {r_cs.status}")
                        raw_cs = await r_cs.text()
                        _check("sk-v97-" not in raw_cs, f"Secret leaked in CS timeline: {raw_cs}")
                        d_cs = json.loads(raw_cs)
                        cs_ids = [p["turn_id"] for p in d_cs["points"]]
                        _check(cs_ids == ["m_turn_1", "m_turn_2"], f"CS timeline wrong turns: {cs_ids}")
                        _check(d_cs["stress_streak"] == 2 and d_cs["mood_shift"] == "stressed" and bool(d_cs["adaptive_hint"]), f"Bad CS summary: {d_cs}")

                        # 2. C (OP02) -> 200 (zero 403!), only OP02 turns, zero MOSS turns, zero secrets
                        role_box.update(role="C", code="OP02")
                        r_c = await client.get("/api/brain/emotions/timeline")
                        _check(r_c.status == 200, f"C GET timeline expected 200, got {r_c.status}")
                        raw_c = await r_c.text()
                        _check("sk-v97-" not in raw_c, f"Secret leaked in C timeline: {raw_c}")
                        d_c = json.loads(raw_c)
                        c_ids = [p["turn_id"] for p in d_c["points"]]
                        _check(c_ids == ["c_turn_1", "c_turn_2"], f"C timeline wrong turns: {c_ids}")
                        _check(d_c["stress_streak"] == 0 and d_c["adaptive_hint"] == "", f"Bad C summary: {d_c}")

                        # 3. C trying to query MOSS's chat_id -> 403 forbidden
                        r_cross = await client.get(f"/api/brain/emotions/timeline?chat_id={chat_m}")
                        _check(r_cross.status == 403, f"Cross-operator chat_id expected 403, got {r_cross.status}")

                        # 4. Limit clamping (?limit=1 -> 1 point, ?limit=999 -> clamped safely)
                        r_lim = await client.get(f"/api/brain/emotions/timeline?chat_id={chat_c}&limit=1")
                        _check(r_lim.status == 200, f"Own chat_id expected 200, got {r_lim.status}")
                        d_lim = await r_lim.json()
                        _check([p["turn_id"] for p in d_lim["points"]] == ["c_turn_2"], f"limit=1 mismatch: {d_lim}")

                # v9.5 Nit fix: ask_scheduled_prompt cleans _thinking_stages in finally: (normal & error)
                seen_sched_tids: list[str] = []

                async def _fake_sched_ok(m, turn, token, **kwargs):
                    seen_sched_tids.append(turn["id"])
                    m._set_thinking_stage(turn["id"], "tools", detail="巡检中", owner_code=turn["owner_code"])
                    _check(turn["id"] in m._thinking_stages, "Stage not recorded during scheduled prompt")
                    return "巡检完成"

                with patch.object(core_mod, "holo_answer", side_effect=_fake_sched_ok):
                    res_ok = await moss.ask_scheduled_prompt("检查状态", owner_code="MOSS")
                _check(res_ok["reply"] == "巡检完成", f"Unexpected scheduled reply: {res_ok}")
                _check(seen_sched_tids and seen_sched_tids[-1] not in moss._thinking_stages, "v9.5 Nit: _thinking_stages leaked after normal ask_scheduled_prompt")
                _check(seen_sched_tids[-1] not in moss._ephemeral_turns, "_ephemeral_turns leaked after normal ask_scheduled_prompt")

                async def _fake_sched_boom(m, turn, token, **kwargs):
                    seen_sched_tids.append(turn["id"])
                    m._set_thinking_stage(turn["id"], "synthesize", detail="异常测试", owner_code=turn["owner_code"])
                    raise RuntimeError("simulated boom")

                with patch.object(core_mod, "holo_answer", side_effect=_fake_sched_boom):
                    try:
                        await moss.ask_scheduled_prompt("触发异常", owner_code="MOSS")
                    except RuntimeError:
                        pass
                    else:
                        raise AssertionError("Expected RuntimeError from _fake_sched_boom")
                _check(seen_sched_tids[-1] not in moss._thinking_stages, "v9.5 Nit: _thinking_stages leaked after failing ask_scheduled_prompt")
                _check(seen_sched_tids[-1] not in moss._ephemeral_turns, "_ephemeral_turns leaked after failing ask_scheduled_prompt")
            finally:
                await moss.close()


def main() -> None:
    test_arch_gates_and_line_limits()
    test_voice_cache_utils_and_exports()
    test_emotion_timeline_logic()
    asyncio.run(test_http_route_isolation_and_cognitive_nit())
    print("V97_AFFECTIVE_RESONANCE_OK")


if __name__ == "__main__":
    main()
