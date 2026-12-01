"""Offline isolated verification suite for MOSS v8.4 Slice D1:
  1. Tactical modes engine (companion/focus/night/briefing), per-owner console_prefs persistence & validation
  2. HTTP /api/tactical-mode GET/POST with strict CS/C RBAC isolation (zero global Pulse DND / sleep-timer leakage)
  3. media_chat.py <= 1100L slimming, media_intent_parser.py leaf extraction & 100% re-export / monkeypatch parity
  4. release_gate.py line limits (media_chat.py <= 1150, voice.js <= 1150), leaf zero-brain rules & Stage 2 wiring
"""

from __future__ import annotations

import ast
import asyncio
from contextlib import AsyncExitStack
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
from tempfile import TemporaryDirectory
from unittest.mock import patch

import aiohttp
from aiohttp import web

ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import media_chat  # noqa: E402
import media_intent_parser  # noqa: E402
import release_gate  # noqa: E402
import tactical_modes  # noqa: E402


def _check(cond: bool, msg: str) -> None:
    if not cond:
        raise AssertionError(f"CHECK FAILED: {msg}")


def test_tactical_modes_unit() -> None:
    modes = tactical_modes.list_modes()
    ids = [m["id"] for m in modes]
    _check(ids == ["companion", "focus", "night", "briefing"], f"Unexpected mode order: {ids}")
    for m in modes:
        for key in ("id", "name_zh", "name_en", "personality", "dnd", "sleep_timer_min"):
            _check(key in m, f"Missing key {key!r} in mode descriptor: {m}")

    # Default mode on empty/fresh SQLite DB + owner normalization
    db = sqlite3.connect(":memory:")
    try:
        _check(tactical_modes.get_mode(db, None) == "companion", "Default mode for None must be companion")
        _check(tactical_modes.get_mode(db, "cs") == "companion", "Default mode for cs must be companion")
        _check(tactical_modes.mode_pref_key("cs") == "_tactical_mode:MOSS", "CS must normalize to MOSS")
        _check(tactical_modes.mode_pref_key(" da01 ") == "_tactical_mode:DA01", "Guest code must normalize uppercase")

        # Invalid modes raise ValueError
        for bad in ("", "   ", "turbo", None, 42, ["focus"]):
            try:
                tactical_modes.normalize_mode_id(bad)
            except ValueError:
                pass
            else:
                raise AssertionError(f"Expected ValueError for invalid mode {bad!r}")
    finally:
        db.close()


async def test_tactical_mode_http_and_rbac() -> None:
    with TemporaryDirectory(prefix="moss-v84-modes-") as td:
        folder = Path(td)
        os.environ.update(
            LOCALAPPDATA=str(folder / "profile"),
            MOSS_PROVIDER_DIR=str(folder / "providers"),
            MOSS_MEDIA_DB=str(folder / "media.sqlite3"),
            MOSS_WINDOWS_REMINDERS="0",
            MOSS_MEM0_ENABLED="0",
            MOSS_SPEECH_PREPARE="0",
            MOSS_KEV_ENABLED="0",
        )
        from core import Moss
        from serve import application
        from testkit import safe_free_port

        port = safe_free_port()
        base = f"http://127.0.0.1:{port}"

        async def req(session, method, path, expected, body=None):
            async with session.request(method, path, json=body) as resp:
                data = await resp.json()
                _check(resp.status == expected, f"{method} {path} got {resp.status}, expected {expected}: {data}")
                return data

        async with AsyncExitStack() as stack:
            moss = Moss(folder / "data", "http://127.0.0.1:1/v1", "isolated")
            stack.push_async_callback(moss.close)
            runner = web.AppRunner(
                application(moss, lambda: "standby", folder / "data", port, "fixture", asyncio.Event()),
                access_log=None,
                shutdown_timeout=1,
            )
            await runner.setup()
            stack.push_async_callback(runner.cleanup)
            await web.TCPSite(runner, "127.0.0.1", port).start()

            clients = [
                await stack.enter_async_context(
                    aiohttp.ClientSession(
                        base_url=base,
                        headers={"Origin": base},
                        cookie_jar=aiohttp.CookieJar(unsafe=True),
                    )
                )
                for _ in range(4)
            ]
            admin, alice, bob, anon = clients

            # Enable strict auth gate for both local & LAN so CS/C roles are enforced
            await req(admin, "POST", "/api/auth/config", 200, {"enabled": True, "scope": "all"})
            await req(admin, "POST", "/api/auth/verify", 200, {"code": "MOSS"})
            await req(alice, "POST", "/api/auth/verify", 200, {"code": "DA01"})
            await req(bob, "POST", "/api/auth/verify", 200, {"code": "DA02"})

            # 1. Unauthenticated requests blocked with 401
            await req(anon, "GET", "/api/tactical-mode", 401)
            await req(anon, "POST", "/api/tactical-mode", 401, {"mode": "focus"})

            # 2. Initial GET for CS and C
            g_cs = await req(admin, "GET", "/api/tactical-mode", 200)
            _check(g_cs["mode"] == "companion" and g_cs["is_admin"] is True and len(g_cs["modes"]) == 4, str(g_cs))
            g_c = await req(alice, "GET", "/api/tactical-mode", 200)
            _check(g_c["mode"] == "companion" and g_c["is_admin"] is False and len(g_c["modes"]) == 4, str(g_c))
            _check(moss.pulse.config["dnd"] is False, "Initial DND must be False")

            # 3. Invalid mode / malformed payload -> 400
            await req(admin, "POST", "/api/tactical-mode", 400, {"mode": "nonexistent"})
            await req(admin, "POST", "/api/tactical-mode", 400, {})
            await req(alice, "POST", "/api/tactical-mode", 400, {"mode": "hyperdrive"})
            await req(alice, "POST", "/api/tactical-mode", 400, ["focus"])

            # 4. CS switches through all 4 modes -> Pulse DND + sleep timer + personality linked
            r_focus = await req(admin, "POST", "/api/tactical-mode", 200, {"mode": "focus"})
            _check(r_focus["mode"] == "focus" and r_focus["is_admin"] is True, str(r_focus))
            _check(
                r_focus["applied"] == {"personality": "rational", "dnd_changed": True, "sleep_timer_min": 0},
                str(r_focus["applied"]),
            )
            _check(moss.personality_id == "rational" and moss.pulse.config["dnd"] is True, "CS focus linkage failed")

            r_night = await req(admin, "POST", "/api/tactical-mode", 200, {"mode": "night"})
            _check(r_night["mode"] == "night", str(r_night))
            _check(
                r_night["applied"] == {"personality": "partner", "dnd_changed": False, "sleep_timer_min": 30},
                str(r_night["applied"]),
            )
            _check(moss.personality_id == "partner" and moss.pulse.config["dnd"] is True, "CS night linkage failed")
            sleep_row = moss.db.execute(
                "SELECT value FROM console_prefs WHERE key=?", (tactical_modes.TACTICAL_SLEEP_PREF_KEY,)
            ).fetchone()
            _check(sleep_row is not None and json.loads(sleep_row[0]) == 30, f"Sleep timer not persisted: {sleep_row}")

            r_brief = await req(admin, "POST", "/api/tactical-mode", 200, {"mode": "briefing"})
            _check(r_brief["mode"] == "briefing", str(r_brief))
            _check(
                r_brief["applied"] == {"personality": "rational", "dnd_changed": True, "sleep_timer_min": 0},
                str(r_brief["applied"]),
            )
            _check(moss.personality_id == "rational" and moss.pulse.config["dnd"] is False, "CS briefing linkage failed")

            r_comp = await req(admin, "POST", "/api/tactical-mode", 200, {"mode": "companion"})
            _check(r_comp["mode"] == "companion", str(r_comp))
            _check(
                r_comp["applied"] == {"personality": "partner", "dnd_changed": False, "sleep_timer_min": 0},
                str(r_comp["applied"]),
            )
            _check(moss.personality_id == "partner" and moss.pulse.config["dnd"] is False, "CS companion linkage failed")

            # 5. C-grade guest (DA01) switches to focus & night -> 200 OK, personal prefs only, ZERO global pulse/sleep mutation!
            c_focus = await req(alice, "POST", "/api/tactical-mode", 200, {"mode": "focus"})
            _check(c_focus["mode"] == "focus" and c_focus["is_admin"] is False, str(c_focus))
            _check(
                c_focus["applied"] == {"personality": "rational", "dnd_changed": False, "sleep_timer_min": 0},
                str(c_focus["applied"]),
            )
            _check(moss.owner_personality("DA01") == "rational", "DA01 personal personality not updated")
            _check(moss.personality_id == "partner", "Host personality was mutated by C guest!")
            _check(moss.pulse.config["dnd"] is False, "Global Pulse DND was polluted by C guest focus mode!")

            c_night = await req(alice, "POST", "/api/tactical-mode", 200, {"mode": "night"})
            _check(c_night["mode"] == "night" and c_night["is_admin"] is False, str(c_night))
            _check(
                c_night["applied"] == {"personality": "partner", "dnd_changed": False, "sleep_timer_min": 0},
                str(c_night["applied"]),
            )
            _check(moss.pulse.config["dnd"] is False, "Global Pulse DND was polluted by C guest night mode!")
            sleep_row2 = moss.db.execute(
                "SELECT value FROM console_prefs WHERE key=?", (tactical_modes.TACTICAL_SLEEP_PREF_KEY,)
            ).fetchone()
            _check(sleep_row2 is not None and json.loads(sleep_row2[0]) == 0, "Global sleep timer mutated by C guest!")

            # Reverse isolation: CS enables DND via focus; C guest switches to briefing/companion -> global DND stays True!
            await req(admin, "POST", "/api/tactical-mode", 200, {"mode": "focus"})
            _check(moss.pulse.config["dnd"] is True, "CS focus did not enable DND")
            c_brief = await req(alice, "POST", "/api/tactical-mode", 200, {"mode": "briefing"})
            _check(c_brief["applied"]["dnd_changed"] is False, str(c_brief))
            _check(moss.pulse.config["dnd"] is True, "C guest cleared global Pulse DND!")

            # Second C guest (DA02) stays completely isolated at companion
            g_bob = await req(bob, "GET", "/api/tactical-mode", 200)
            _check(g_bob["mode"] == "companion" and g_bob["is_admin"] is False, str(g_bob))
            g_alice = await req(alice, "GET", "/api/tactical-mode", 200)
            _check(g_alice["mode"] == "briefing", str(g_alice))
            g_admin = await req(admin, "GET", "/api/tactical-mode", 200)
            _check(g_admin["mode"] == "focus", str(g_admin))

            # Verify exact console_prefs keys
            rows = dict(moss.db.execute("SELECT key, value FROM console_prefs WHERE key LIKE '_tactical_mode:%'").fetchall())
            _check(json.loads(rows["_tactical_mode:MOSS"]) == "focus", str(rows))
            _check(json.loads(rows["_tactical_mode:DA01"]) == "briefing", str(rows))
            _check("_tactical_mode:DA02" not in rows, str(rows))

        # 6. Verify cold restart persistence from SQLite
        moss2 = Moss(folder / "data", "http://127.0.0.1:1/v1", "isolated")
        try:
            _check(tactical_modes.get_mode(moss2.db, "MOSS") == "focus", "Host mode lost after restart")
            _check(tactical_modes.get_mode(moss2.db, "DA01") == "briefing", "DA01 mode lost after restart")
            _check(tactical_modes.get_mode(moss2.db, "DA02") == "companion", "DA02 default broken after restart")
        finally:
            await moss2.close()


def test_media_extraction_and_arch_gates() -> None:
    # 1. Verify ALL symbols moved to media_intent_parser are re-exported verbatim by media_chat
    expected_symbols = (
        "KINDS", "LABELS", "SOURCE_ISSUES", "describe_sources", "FILTER", "NUMBER", "ORDINAL",
        "REFERENCE", "SONG_CORRECTION", "SONG_DENIAL", "PLAY_REFERENCE_VERBS", "MEDIA_REF",
        "QUESTION", "NEGATION", "DELEGATED_PICK", "PLAY_PREFIX", "POLITE_AUDIO_REQUEST",
        "ANY_SONG", "SONG_PICK", "MUSIC_TASTE_PICK", "SONG_BACKGROUND", "SONG_SWITCH",
        "ARTIST_ANY_SONG", "ARTIST_PICK", "TRACK_LABEL", "PLAY_CLAIM", "DISCOURSE_LEADIN",
        "CATALOG_QUERY", "LOCAL_PLAY_ANY", "CALM_MOOD_RE", "CALM_EXCLUDE_KEYWORDS",
        "CALM_PREFER_KEYWORDS", "MOOD_CATEGORIES", "MOOD_SONG_REQUEST", "SUBTITLE_SEARCH",
        "CUE_REFERENCE", "FRAME_SEARCH", "DIRECT_PLAY",
        "subtitle_time", "subtitle_query", "same_media_choice", "cue_list", "track_label",
        "track_key", "browser_audio_supported", "followup_song", "version_label",
        "recover_artist_request", "verified_media_answer", "ordinal_number",
        "reference_position", "audio_reference", "selection_intent", "corrected_song_reference",
        "media_reference", "music_guess", "context_summary", "polite_audio_request",
        "classify", "_classify",
    )
    for sym in expected_symbols:
        _check(hasattr(media_intent_parser, sym), f"media_intent_parser missing {sym}")
        _check(hasattr(media_chat, sym), f"media_chat missing re-export {sym}")
        _check(getattr(media_chat, sym) is getattr(media_intent_parser, sym), f"media_chat.{sym} identity mismatch")

    # Also keep legacy runtime symbols on media_chat
    for runtime_sym in ("DEFAULT_DB", "MediaLibrary", "MediaChat", "json_command", "shuffle"):
        _check(hasattr(media_chat, runtime_sym), f"media_chat missing runtime symbol {runtime_sym}")

    # Verify monkeypatch compatibility for verify_polite_audio.py
    polite_text = "能不能帮我放一首周杰伦的歌？"
    _check(media_chat.classify(polite_text, None) is not None, "Polite audio request should classify normally")
    with patch("media_chat.polite_audio_request", return_value=None):
        _check(media_chat.classify(polite_text, None) is None, "Monkeypatching media_chat.polite_audio_request must take effect")

    # 2. Verify media_chat.py strict line budget (<= 1100L) & release_gate limits
    media_lines = len((ROOT / "media_chat.py").read_text(encoding="utf-8").splitlines())
    _check(media_lines <= 1100, f"media_chat.py exceeds v8.4 1100L target: {media_lines}L")
    media_limit = release_gate.FILE_LINE_LIMITS.get("media_chat.py")
    voice_limit = release_gate.FILE_LINE_LIMITS.get("fui/public/js/voice.js")
    _check(isinstance(media_limit, int) and 0 < media_limit <= 1150, str(release_gate.FILE_LINE_LIMITS))
    _check(isinstance(voice_limit, int) and 0 < voice_limit <= 1150, str(release_gate.FILE_LINE_LIMITS))
    _check("tactical_modes.py" in release_gate.LEAF_NO_BRAIN_MODULES, "tactical_modes.py missing from LEAF_NO_BRAIN_MODULES")
    _check("media_intent_parser.py" in release_gate.LEAF_NO_BRAIN_MODULES, "media_intent_parser.py missing from LEAF_NO_BRAIN_MODULES")

    gate_src = (ROOT / "release_gate.py").read_text(encoding="utf-8")
    _check("verify_v84_modes_and_arch.py" in gate_src, "release_gate.py Stage 2 missing verify_v84_modes_and_arch.py")

    # 3. Verify literal /api/tactical-mode routes in console_routes.py
    route_src = (ROOT / "console_routes.py").read_text(encoding="utf-8")
    _check(
        bool(re.search(r'web\.get\(\s*["\']/api/tactical-mode["\']', route_src)),
        "Missing literal web.get('/api/tactical-mode', ...) in console_routes.py",
    )
    _check(
        bool(re.search(r'web\.post\(\s*["\']/api/tactical-mode["\']', route_src)),
        "Missing literal web.post('/api/tactical-mode', ...) in console_routes.py",
    )

    # 4. AST hygiene on all D1 files + forbidden import audit on new leaf modules
    forbidden_roots = {"brain", "core", "serve"}
    for rel in ("tactical_modes.py", "media_intent_parser.py", "media_chat.py", "console_routes.py"):
        pf = ROOT / rel
        tree = ast.parse(pf.read_text(encoding="utf-8"), filename=str(pf))
        for node in ast.walk(tree):
            if isinstance(node, ast.ExceptHandler) and node.type is None:
                raise AssertionError(f"Bare except in {rel}:{node.lineno}")
            if rel in ("tactical_modes.py", "media_intent_parser.py"):
                if isinstance(node, ast.Import):
                    for alias in node.names:
                        root_pkg = alias.name.split(".", 1)[0]
                        _check(root_pkg not in forbidden_roots, f"Forbidden import {alias.name} in {rel}:{node.lineno}")
                elif isinstance(node, ast.ImportFrom):
                    root_pkg = (node.module or "").split(".", 1)[0]
                    _check(root_pkg not in forbidden_roots, f"Forbidden from-import {node.module} in {rel}:{node.lineno}")
        visitor = release_gate._AsyncSleepVisitor()
        visitor.visit(tree)
        _check(not visitor.hits, f"Blocking time.sleep in async def in {rel}: {visitor.hits}")

    # 5. Isolated temp-dir enforcement tests for new release_gate rules
    for rel, limit in (("media_chat.py", media_limit), ("fui/public/js/voice.js", voice_limit)):
        with TemporaryDirectory(prefix="v84-gate-limit-") as td:
            r = Path(td)
            target = r / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            comment = "// line\n" if rel.endswith(".js") else "# line\n"
            target.write_text(comment * (limit + 1), encoding="utf-8")
            try:
                release_gate.audit_python_architecture(root=r, check_line_limits=True)
            except RuntimeError as exc:
                _check(f"{rel}:{limit + 1} exceeds line limit ({limit + 1} > {limit})" in str(exc), str(exc))
            else:
                raise AssertionError(f"Expected {rel} > {limit} gate failure")

    for leaf in ("tactical_modes.py", "media_intent_parser.py"):
        with TemporaryDirectory(prefix="v84-gate-leaf-") as td:
            r = Path(td)
            (r / leaf).write_text("from brain import router\n", encoding="utf-8")
            try:
                release_gate.audit_python_architecture(root=r, check_line_limits=False)
            except RuntimeError as exc:
                _check(f"{leaf}:1 forbidden import from 'brain'" in str(exc), str(exc))
            else:
                raise AssertionError(f"Expected {leaf} brain import rejection")


def main() -> None:
    test_tactical_modes_unit()
    asyncio.run(test_tactical_mode_http_and_rbac())
    test_media_extraction_and_arch_gates()
    print("V84_MODES_AND_ARCH_OK")


if __name__ == "__main__":
    main()
