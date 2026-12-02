"""Offline isolated verification suite for MOSS v10.0 Slice 1:
  1. Architecture & monotonic line-limit gates:
     - LEAF_NO_BRAIN_MODULES >= 22 (incl. mission_presets.py)
     - FILE_LINE_LIMITS >= 38 (app.js <= 920, app-shortcuts.js <= 280, mission_presets.py <= 280)
     - mission_presets.py <= 240L, zero brain/core/serve imports, zero bare except / blocking time.sleep
     - brain_cognition_routes.py <= 500L (v9.2/v9.9/v10.0 compat), release_gate.py Stage 2 wired
     - serve.py RBAC tables do NOT block /api/system/presets for C-role guests
     - Isolated temp-dir leaf zero-brain & line-limit enforcement for mission_presets.py
  2. Unit checks on mission_presets.py:
     - 5 curated presets (focus, cinema, duplex, night, briefing) exact schema & emotion_payload
     - normalize_mission_preset_id (canonical IDs, SCN-01..SCN-05, invalid inputs) & copy isolation
  3. HTTP integration checks on GET/POST /api/system/presets:
     - CS role: GET/POST 200, tactical mode & voice backend switching, non-fatal fallback on backend failure, 400 on bad preset_id
     - C role guest: GET/POST 200 (ZERO 403!), voice_backend_applied == False, host voice backend untouched,
       strict multi-operator isolation (MOSS vs OP02 vs OP03), 400 on bad preset_id
  4. Desktop Shell 3-file version parity == "10.0.0" (package.json, tauri.conf.json, Cargo.toml).
"""

from __future__ import annotations

import ast
import asyncio
import json
import os
from pathlib import Path
import re
import sys
import tempfile
import tomllib
from unittest.mock import patch

from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer
from pydantic import SecretStr

ROOT = Path(__file__).resolve().parent
AGENT_LAB_ROOT = ROOT.parent
DESKTOP_ROOT = AGENT_LAB_ROOT / "desktop-shell"
TAURI_ROOT = DESKTOP_ROOT / "src-tauri"

if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from brain_cognition_routes import install_brain_cognition_routes  # noqa: E402
from core import Moss  # noqa: E402
import gate_static_audit  # noqa: E402
from mission_presets import (  # noqa: E402
    MISSION_PRESET_IDS,
    MISSION_PRESETS,
    get_mission_preset,
    list_mission_presets,
    normalize_mission_preset_id,
)
from model_catalog import Profile  # noqa: E402
import release_gate  # noqa: E402
import tactical_modes  # noqa: E402
from voice_backends import SpeechBackendRegistry  # noqa: E402
from voice_output import MossSpeech  # noqa: E402

EXPECTED_PRESETS = {
    "focus": ("SCN-01", "深潜研发", "DEEP FOCUS", "brief", "auto", "focused", "none", "data"),
    "cinema": ("SCN-02", "影院沉浸", "CINEMA ZEN", "companion", "omnivoice", "awe", "zen", "data"),
    "duplex": ("SCN-03", "全双工战备", "LIVE DUPLEX", "ops", "auto", "curious", "duplex", "ok"),
    "night": ("SCN-04", "深夜守望", "NIGHT GUARD", "companion", "auto", "whisper", "quiet", "idle"),
    "briefing": ("SCN-05", "晨间态势", "MORNING BRIEF", "brief", "auto", "encouraging", "diagnostics", "ok"),
}


def _check(cond: bool, msg: str) -> None:
    if not cond:
        raise AssertionError(f"CHECK FAILED: {msg}")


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

    _check(len(leaves) >= 22, f"Expected LEAF_NO_BRAIN_MODULES >= 22, got {len(leaves)}")
    _check("mission_presets.py" in leaves, "mission_presets.py missing from LEAF_NO_BRAIN_MODULES")

    _check(len(limits) >= 38, f"Expected FILE_LINE_LIMITS >= 38, got {len(limits)}")
    for rel, max_lim in (
        ("fui/public/js/app.js", 920),
        ("fui/public/js/app-shortcuts.js", 280),
        ("mission_presets.py", 280),
    ):
        val = limits.get(rel)
        _check(isinstance(val, int) and 0 < val <= max_lim, f"Bad FILE_LINE_LIMITS[{rel!r}]: {val} (expected <= {max_lim})")

    mp_lines = len((ROOT / "mission_presets.py").read_text(encoding="utf-8").splitlines())
    cog_lines = len((ROOT / "brain_cognition_routes.py").read_text(encoding="utf-8").splitlines())
    _check(mp_lines <= 240, f"mission_presets.py has {mp_lines}L > 240L budget")
    _check(cog_lines <= 500, f"brain_cognition_routes.py has {cog_lines}L > 500L budget")

    _audit_ast_hygiene("mission_presets.py", forbidden_roots={"brain", "core", "serve"})
    _audit_ast_hygiene("brain_cognition_routes.py")
    _audit_ast_hygiene("gate_static_audit.py")

    rg_src = (ROOT / "release_gate.py").read_text(encoding="utf-8")
    _check("verify_v100_mission_presets_and_arch.py" in rg_src, "release_gate.py Stage 2 missing verify_v100_mission_presets_and_arch.py")

    serve_src = (ROOT / "serve.py").read_text(encoding="utf-8")
    for block_name in ("ADMIN_GET_PATHS", "ADMIN_WRITE_PATHS"):
        m = re.search(rf"{block_name}\s*=\s*frozenset\(\{{([^}}]*)\}}\)", serve_src, re.S)
        _check(m is not None, f"Could not locate {block_name} in serve.py")
        _check("/api/system/presets" not in m.group(1), f"/api/system/presets must NOT be in {block_name}")

    # Isolated leaf zero-brain & line-limit enforcement for mission_presets.py
    with tempfile.TemporaryDirectory(prefix="v100-leaf-") as td:
        r = Path(td)
        (r / "mission_presets.py").write_text("from brain import router\n", encoding="utf-8")
        try:
            gate_static_audit.audit_python_architecture(root=r, check_line_limits=False)
        except RuntimeError as exc:
            _check("mission_presets.py:1 forbidden import from 'brain'" in str(exc), str(exc))
        else:
            raise AssertionError("Expected mission_presets.py brain import rejection")

    lim = limits["mission_presets.py"]
    with tempfile.TemporaryDirectory(prefix="v100-lim-") as td:
        r = Path(td)
        (r / "mission_presets.py").write_text("# line\n" * (lim + 1), encoding="utf-8")
        try:
            gate_static_audit.audit_python_architecture(root=r, check_line_limits=True)
        except RuntimeError as exc:
            _check(f"mission_presets.py:{lim + 1} exceeds line limit ({lim + 1} > {lim})" in str(exc), str(exc))
        else:
            raise AssertionError("Expected mission_presets.py line limit rejection")


def test_mission_presets_unit() -> None:
    _check(list(MISSION_PRESET_IDS) == ["focus", "cinema", "duplex", "night", "briefing"], f"Unexpected IDs: {MISSION_PRESET_IDS}")
    _check(len(MISSION_PRESETS) == 5, f"Expected 5 presets, got {len(MISSION_PRESETS)}")

    listed = list_mission_presets()
    _check(len(listed) == 5, f"list_mission_presets() count mismatch: {len(listed)}")

    for item in listed:
        pid = item.get("id")
        _check(pid in EXPECTED_PRESETS, f"Unexpected preset id: {pid!r}")
        exp = EXPECTED_PRESETS[pid]
        got = (
            item.get("code"),
            item.get("label_zh"),
            item.get("label_en"),
            item.get("tactical_mode"),
            item.get("voice_backend"),
            item.get("emotion_id"),
            item.get("stage_action"),
            item.get("state"),
        )
        _check(got == exp, f"Preset {pid} schema mismatch: got={got!r}, exp={exp!r}")
        ep = item.get("emotion_payload")
        _check(isinstance(ep, dict), f"Preset {pid} missing emotion_payload")
        _check(ep.get("id") == exp[5], f"Preset {pid} emotion_payload.id mismatch: {ep}")
        _check(isinstance(ep.get("benben_mood"), str) and bool(ep["benben_mood"]), f"Bad benben_mood in {ep}")
        _check(isinstance(ep.get("intensity"), float) and 0.35 <= ep["intensity"] <= 0.98, f"Bad intensity in {ep}")

    # Normalization & invalid inputs
    _check(normalize_mission_preset_id(" FOCUS ") == "focus", "Case/whitespace normalization failed")
    _check(normalize_mission_preset_id("SCN-02") == "cinema", "SCN code normalization failed")
    _check(normalize_mission_preset_id("scn-05") == "briefing", "Lowercase SCN code normalization failed")
    for bad in (None, "", "   ", "hyperdrive", 123, ["focus"]):
        _check(normalize_mission_preset_id(bad) is None, f"Expected None for invalid preset {bad!r}")
        _check(get_mission_preset(bad) is None, f"Expected None get_mission_preset({bad!r})")

    # Mutation isolation
    copy1 = get_mission_preset("cinema")
    _check(copy1 is not None, "get_mission_preset('cinema') returned None")
    copy1["label_en"] = "MUTATED"
    copy1["emotion_payload"]["id"] = "mutated"
    copy2 = get_mission_preset("cinema")
    _check(copy2 is not None and copy2["label_en"] == "CINEMA ZEN" and copy2["emotion_payload"]["id"] == "awe", "Mutation leaked into catalog")


async def test_http_presets_cs_c_and_isolation() -> None:
    with tempfile.TemporaryDirectory(prefix="moss-v100-http-", ignore_cleanup_errors=True) as tmp:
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
            fake_profiles = lambda: {
                "aliyun": Profile(
                    "aliyun",
                    "阿里云百炼",
                    "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
                    "qwen4-max",
                    SecretStr("sk-v100-test-secret-0000"),
                )
            }
            reg = SpeechBackendRegistry(folder / "speech", profiles_fn=fake_profiles)
            speech = MossSpeech(folder / "speech", backend_registry=reg)
            try:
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
                app["moss_speech_service"] = speech
                install_brain_cognition_routes(app, moss)

                async with TestServer(app) as srv:
                    async with TestClient(srv) as client:
                        # 1. CS initial GET -> 200, active=None, count=5
                        role_box.update(role="CS", code="MOSS")
                        r0 = await client.get("/api/system/presets")
                        _check(r0.status == 200, f"CS GET /api/system/presets expected 200, got {r0.status}")
                        _check(r0.headers.get("Cache-Control") == "no-store", "Missing Cache-Control: no-store")
                        d0 = await r0.json()
                        _check(d0.get("active") is None and d0.get("count") == 5 and len(d0.get("presets") or []) == 5, f"Bad initial GET: {d0}")

                        # 2. CS POST cinema -> 200, voice_backend_applied=True, reg.active == omnivoice
                        r_cin = await client.post("/api/system/presets", json={"preset_id": "cinema"})
                        _check(r_cin.status == 200, f"CS POST cinema expected 200, got {r_cin.status}")
                        d_cin = await r_cin.json()
                        _check(
                            d_cin.get("ok") is True and d_cin.get("active") == "cinema"
                            and d_cin.get("mode") == "companion"
                            and isinstance(d_cin.get("applied"), dict)
                            and d_cin["applied"].get("personality") == "partner"
                            and d_cin.get("tactical_mode_applied") is True
                            and d_cin.get("voice_backend_applied") is True
                            and d_cin["preset"]["emotion_payload"]["id"] == "awe",
                            f"Bad CS cinema response: {d_cin}",
                        )
                        _check(reg.active == "omnivoice", f"Expected reg.active='omnivoice', got {reg.active!r}")

                        # 3. CS POST focus / duplex / night / briefing -> verify canonical mode & applied parity
                        for pid_exp, mode_exp, pers_exp in (
                            ("focus", "focus", "rational"),
                            ("duplex", "companion", "partner"),
                            ("night", "night", "partner"),
                            ("briefing", "briefing", "rational"),
                        ):
                            r_p = await client.post("/api/system/presets", json={"preset_id": pid_exp})
                            _check(r_p.status == 200, f"CS POST {pid_exp} expected 200, got {r_p.status}")
                            d_p = await r_p.json()
                            _check(
                                d_p.get("active") == pid_exp and d_p.get("mode") == mode_exp
                                and isinstance(d_p.get("applied"), dict) and d_p["applied"].get("personality") == pers_exp
                                and d_p.get("voice_backend_applied") is True,
                                f"Bad CS {pid_exp} response: {d_p}",
                            )
                            _check(tactical_modes.get_mode(moss.db, "MOSS") == mode_exp, f"Expected MOSS tactical mode == {mode_exp!r}")
                        _check(reg.active == "auto", f"Expected reg.active='auto', got {reg.active!r}")

                        # 4. CS POST with broken switch_backend -> non-fatal 200, voice_backend_applied=False
                        orig_switch = reg.switch_backend

                        async def _broken_switch(**_kw):
                            raise RuntimeError("streaming_local offline")

                        reg.switch_backend = _broken_switch  # type: ignore[method-assign]
                        try:
                            r_safe = await client.post("/api/system/presets", json={"preset_id": "briefing"})
                            _check(r_safe.status == 200, f"Expected safe 200 on backend failure, got {r_safe.status}")
                            d_safe = await r_safe.json()
                            _check(d_safe.get("ok") is True and d_safe.get("active") == "briefing" and d_safe.get("voice_backend_applied") is False, f"Bad safe fallback: {d_safe}")
                        finally:
                            reg.switch_backend = orig_switch  # type: ignore[method-assign]

                        # 5. CS invalid preset_id -> 400
                        for bad_body in ({"preset_id": "unknown_scene"}, {"preset_id": ""}, {}):
                            r_bad = await client.post("/api/system/presets", json=bad_body)
                            _check(r_bad.status == 400, f"Expected 400 for {bad_body}, got {r_bad.status}")

                        # 6. C-role guest OP02 -> GET 200 (isolated active=None), POST cinema -> 200 (ZERO 403!), voice_backend_applied=False
                        role_box.update(role="C", code="OP02")
                        r_c_get = await client.get("/api/system/presets")
                        _check(r_c_get.status == 200, f"C GET expected 200, got {r_c_get.status}")
                        d_c_get = await r_c_get.json()
                        _check(d_c_get.get("active") is None and d_c_get.get("count") == 5, f"OP02 polluted by CS active preset: {d_c_get}")

                        r_c_post = await client.post("/api/system/presets", json={"preset_id": "cinema"})
                        _check(r_c_post.status == 200, f"C POST cinema expected 200 (ZERO 403), got {r_c_post.status}")
                        d_c_post = await r_c_post.json()
                        _check(
                            d_c_post.get("ok") is True and d_c_post.get("active") == "cinema"
                            and d_c_post.get("tactical_mode_applied") is True
                            and d_c_post.get("voice_backend_applied") is False,
                            f"Bad C cinema response: {d_c_post}",
                        )
                        _check(reg.active == "auto", f"C-role guest must NOT mutate host voice backend! got {reg.active!r}")

                        # C-role invalid preset_id -> 400
                        r_c_bad = await client.post("/api/system/presets", json={"preset_id": "warp9"})
                        _check(r_c_bad.status == 400, f"C bad preset expected 400, got {r_c_bad.status}")

                        # 7. Verify strict multi-operator isolation across MOSS, OP02, OP03
                        role_box.update(role="C", code="OP03")
                        d_op3 = await (await client.get("/api/system/presets")).json()
                        _check(d_op3.get("active") is None, f"OP03 should have active=None, got {d_op3}")

                        role_box.update(role="C", code="OP02")
                        d_op2 = await (await client.get("/api/system/presets")).json()
                        _check(d_op2.get("active") == "cinema", f"OP02 active lost: {d_op2}")

                        role_box.update(role="CS", code="MOSS")
                        d_cs_after = await (await client.get("/api/system/presets")).json()
                        _check(d_cs_after.get("active") == "briefing", f"MOSS active polluted by OP02: {d_cs_after}")
            finally:
                await speech.close()
                await moss.close()


def test_desktop_shell_v100_parity() -> None:
    pkg_ver = json.loads((DESKTOP_ROOT / "package.json").read_text(encoding="utf-8")).get("version")
    conf_ver = json.loads((TAURI_ROOT / "tauri.conf.json").read_text(encoding="utf-8")).get("version")
    cargo_ver = tomllib.loads((TAURI_ROOT / "Cargo.toml").read_text(encoding="utf-8")).get("package", {}).get("version")
    _check(
        pkg_ver == conf_ver == cargo_ver == "10.0.0",
        f"Desktop Shell version parity != '10.0.0': package.json={pkg_ver!r}, tauri.conf.json={conf_ver!r}, Cargo.toml={cargo_ver!r}",
    )


def main() -> None:
    test_arch_gates_and_line_limits()
    test_mission_presets_unit()
    asyncio.run(test_http_presets_cs_c_and_isolation())
    test_desktop_shell_v100_parity()
    print("V100_MISSION_PRESETS_AND_ARCH_OK")


if __name__ == "__main__":
    main()
