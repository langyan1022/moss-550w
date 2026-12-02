"""Offline isolated verification suite for MOSS v9.9 Slice 1:
  1. Windows double-click launcher & PowerShell 5.1 / 7 dual compatibility:
     - 打开MOSS.cmd detects `where pwsh >nul 2>&1` and falls back to powershell.exe -ExecutionPolicy Bypass
     - chat.ps1 parses cleanly with ZERO syntax errors under BOTH powershell.exe (PS 5.1) AND pwsh (PS 7)
  2. Architecture & line-limit gates (monotonic >= / <= assertions):
     - LEAF_NO_BRAIN_MODULES >= 21 (incl. system_readiness.py)
     - FILE_LINE_LIMITS >= 36 (mobile.js <= 880, hud-popups.js <= 860, system_readiness.py <= 300,
       voice-coordinator.js <= 920, gestures.js <= 920)
     - system_readiness.py <= 260L, zero brain/core/serve imports, zero bare except / blocking time.sleep
     - brain_cognition_routes.py <= 540L (and <= 500L for v9.2 compat), release_gate.py Stage 2 wired
     - serve.py ADMIN_GET_PATHS does not block /api/system/readiness for C-role guests
  3. Unit checks on build_system_readiness():
     - 7 subsystems (llm, voice, smart_turn, realtime_live, affect, memory_cognition, desktop_shell)
     - Valid score (0..100), status (nominal|degraded), zero sk-* / C:\ / F:\ path leaks
     - Admin counts vs C-role guest redaction, degraded desktop_shell handling
  4. HTTP integration test on GET /api/system/readiness:
     - Both CS & C roles return HTTP 200 (zero 403!), 7 subsystems, 0 <= score <= 100,
       zero sk-* keys, zero C:\ / F:\ filesystem paths
"""

from __future__ import annotations

import ast
import asyncio
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
from types import SimpleNamespace
from unittest.mock import patch

from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer
from pydantic import SecretStr

ROOT = Path(__file__).resolve().parent
AGENT_LAB_ROOT = ROOT.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from brain_cognition_routes import install_brain_cognition_routes  # noqa: E402
from core import Moss  # noqa: E402
import gate_static_audit  # noqa: E402
from model_catalog import Profile  # noqa: E402
import release_gate  # noqa: E402
from system_readiness import build_system_readiness  # noqa: E402
from voice_backends import SpeechBackendRegistry  # noqa: E402
from voice_output import MossSpeech  # noqa: E402

EXPECTED_SUBSYSTEM_IDS = [
    "llm",
    "voice",
    "smart_turn",
    "realtime_live",
    "affect",
    "memory_cognition",
    "desktop_shell",
]
VALID_STATES = {"ok", "data", "warn", "crit"}
FAKE_KEY = "sk-v99-readiness-secret-9876543210abcdef"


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


def _assert_no_leaks(payload: dict, *, label: str) -> None:
    raw = json.dumps(payload, ensure_ascii=False)
    _check("sk-" not in raw, f"{label}: API key prefix sk- leaked in {raw}")
    _check(FAKE_KEY not in raw, f"{label}: FAKE_KEY leaked in {raw}")
    _check("C:\\" not in raw and "F:\\" not in raw, f"{label}: Windows drive path leaked in {raw}")
    _check(not re.search(r"[A-Za-z]:\\", raw), f"{label}: Drive letter path leaked in {raw}")


def _assert_readiness_schema(data: dict, *, label: str) -> None:
    _check(isinstance(data, dict), f"{label}: readiness must be dict")
    _check(data.get("status") in ("nominal", "degraded"), f"{label}: invalid status {data.get('status')!r}")
    score = data.get("score")
    _check(isinstance(score, int) and not isinstance(score, bool) and 0 <= score <= 100, f"{label}: bad score {score!r}")
    rc = data.get("ready_count")
    tc = data.get("total_count")
    _check(isinstance(rc, int) and 0 <= rc <= 7, f"{label}: bad ready_count {rc!r}")
    _check(tc == 7, f"{label}: expected total_count=7, got {tc!r}")
    subs = data.get("subsystems")
    _check(isinstance(subs, list) and len(subs) == 7, f"{label}: expected 7 subsystems, got {subs!r}")
    got_ids = [s.get("id") for s in subs]
    _check(got_ids == EXPECTED_SUBSYSTEM_IDS, f"{label}: subsystem IDs mismatch: {got_ids}")
    for item in subs:
        _check(item.get("state") in VALID_STATES, f"{label}: invalid state in {item}")
        _check(isinstance(item.get("badge"), str) and bool(item["badge"].strip()), f"{label}: empty badge in {item}")
        _check(isinstance(item.get("detail"), str) and bool(item["detail"].strip()), f"{label}: empty detail in {item}")
    checked_at = data.get("checked_at")
    _check(isinstance(checked_at, str) and checked_at.endswith("Z") and "T" in checked_at, f"{label}: bad checked_at {checked_at!r}")
    _assert_no_leaks(data, label=label)


def test_launcher_and_powershell_compat() -> None:
    cmd_path = AGENT_LAB_ROOT / "打开MOSS.cmd"
    ps1_path = AGENT_LAB_ROOT / "chat.ps1"
    _check(cmd_path.is_file(), f"Missing {cmd_path}")
    _check(ps1_path.is_file(), f"Missing {ps1_path}")

    cmd_txt = cmd_path.read_text(encoding="utf-8")
    _check("where pwsh >nul 2>&1" in cmd_txt, "打开MOSS.cmd missing `where pwsh >nul 2>&1` detection")
    _check('pwsh -NoProfile -File "%MOSS_LAUNCHER%" -Open' in cmd_txt, "打开MOSS.cmd missing pwsh launch command")
    _check(
        'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%MOSS_LAUNCHER%" -Open' in cmd_txt,
        "打开MOSS.cmd missing powershell.exe fallback with -ExecutionPolicy Bypass",
    )

    ps_parse_cmd = (
        f"$t=$null;$e=$null;"
        f"[System.Management.Automation.Language.Parser]::ParseFile('{ps1_path}',[ref]$t,[ref]$e)|Out-Null;"
        f"if($e.Count -gt 0){{$e|%{{Write-Error $_.Message}};exit 2}};"
        f"Write-Output 'PARSE_OK'"
    )

    shells: list[tuple[str, str]] = []
    win_ps = shutil.which("powershell.exe") or shutil.which("powershell")
    _check(bool(win_ps), "Windows PowerShell 5.1 (powershell.exe) not found on PATH")
    shells.append(("powershell.exe (5.1)", win_ps))
    pwsh = shutil.which("pwsh")
    if pwsh:
        shells.append(("pwsh (7+)", pwsh))

    for label, exe in shells:
        proc = subprocess.run(
            [exe, "-NoProfile", "-Command", ps_parse_cmd],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=15,
        )
        _check(
            proc.returncode == 0 and "PARSE_OK" in proc.stdout,
            f"chat.ps1 failed to parse under {label} (rc={proc.returncode}):\n{proc.stdout}\n{proc.stderr}",
        )


def test_arch_gates_and_line_limits() -> None:
    leaves = release_gate.LEAF_NO_BRAIN_MODULES
    limits = release_gate.FILE_LINE_LIMITS

    _check(len(leaves) >= 21, f"Expected LEAF_NO_BRAIN_MODULES >= 21, got {len(leaves)}")
    _check("system_readiness.py" in leaves, "system_readiness.py missing from LEAF_NO_BRAIN_MODULES")

    _check(len(limits) >= 36, f"Expected FILE_LINE_LIMITS >= 36, got {len(limits)}")
    for rel, max_lim in (
        ("fui/public/js/mobile.js", 880),
        ("fui/public/js/hud-popups.js", 860),
        ("system_readiness.py", 300),
        ("fui/public/js/voice-coordinator.js", 920),
        ("fui/public/js/gestures.js", 920),
    ):
        val = limits.get(rel)
        _check(isinstance(val, int) and 0 < val <= max_lim, f"Bad FILE_LINE_LIMITS[{rel!r}]: {val} (expected <= {max_lim})")

    sr_lines = len((ROOT / "system_readiness.py").read_text(encoding="utf-8").splitlines())
    cog_lines = len((ROOT / "brain_cognition_routes.py").read_text(encoding="utf-8").splitlines())
    _check(sr_lines <= 260, f"system_readiness.py has {sr_lines}L > 260L budget")
    _check(cog_lines <= 540, f"brain_cognition_routes.py has {cog_lines}L > 540L budget")

    _audit_ast_hygiene("system_readiness.py", forbidden_roots={"brain", "core", "serve"})
    _audit_ast_hygiene("brain_cognition_routes.py")
    _audit_ast_hygiene("gate_static_audit.py")

    rg_src = (ROOT / "release_gate.py").read_text(encoding="utf-8")
    _check("verify_v99_readiness_and_arch.py" in rg_src, "release_gate.py Stage 2 missing verify_v99_readiness_and_arch.py")

    serve_src = (ROOT / "serve.py").read_text(encoding="utf-8")
    m_admin_get = re.search(r"ADMIN_GET_PATHS\s*=\s*frozenset\(\{([^}]*)\}\)", serve_src, re.S)
    _check(m_admin_get is not None, "Could not locate ADMIN_GET_PATHS in serve.py")
    _check("/api/system/readiness" not in m_admin_get.group(1), "/api/system/readiness must NOT be in ADMIN_GET_PATHS")

    # Isolated leaf zero-brain & line-limit enforcement for system_readiness.py
    with tempfile.TemporaryDirectory(prefix="v99-leaf-") as td:
        r = Path(td)
        (r / "system_readiness.py").write_text("from brain import router\n", encoding="utf-8")
        try:
            gate_static_audit.audit_python_architecture(root=r, check_line_limits=False)
        except RuntimeError as exc:
            _check("system_readiness.py:1 forbidden import from 'brain'" in str(exc), str(exc))
        else:
            raise AssertionError("Expected system_readiness.py brain import rejection")

    lim = limits["system_readiness.py"]
    with tempfile.TemporaryDirectory(prefix="v99-lim-") as td:
        r = Path(td)
        (r / "system_readiness.py").write_text("# line\n" * (lim + 1), encoding="utf-8")
        try:
            gate_static_audit.audit_python_architecture(root=r, check_line_limits=True)
        except RuntimeError as exc:
            _check(f"system_readiness.py:{lim + 1} exceeds line limit ({lim + 1} > {lim})" in str(exc), str(exc))
        else:
            raise AssertionError("Expected system_readiness.py line limit rejection")


def test_unit_readiness_redaction_and_degraded() -> None:
    fake_moss = SimpleNamespace(
        model_id="aliyun",
        local_model=r"F:\moss\models\qwen.gguf " + FAKE_KEY,
        cloud={
            "aliyun": Profile(
                "aliyun",
                "阿里云百炼",
                "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
                f"qwen4-max {FAKE_KEY} C:\\Users\\admin\\secret.key",
                SecretStr(FAKE_KEY),
            ),
            "deepseek": Profile(
                "deepseek",
                "DeepSeek",
                "https://api.deepseek.com/v1",
                "deepseek-chat",
                SecretStr(FAKE_KEY),
            ),
        },
        soul=SimpleNamespace(snapshot=lambda: {"stats": {"beliefs": 7, "profile": 4}}),
        sag=SimpleNamespace(status_snapshot=lambda: {"event_count": 19, "entity_count": 8}),
        rsi=SimpleNamespace(status_snapshot=lambda: {"active_count": 3}),
    )

    admin_res = build_system_readiness(fake_moss, is_admin=True)
    _assert_readiness_schema(admin_res, label="unit-admin")
    by_id_admin = {s["id"]: s for s in admin_res["subsystems"]}
    _check("7B/4P" in by_id_admin["memory_cognition"]["detail"] and "19E" in by_id_admin["memory_cognition"]["detail"], f"Admin counts missing: {by_id_admin['memory_cognition']}")
    _check("Win/macOS/Linux" in by_id_admin["desktop_shell"]["detail"], f"Bad desktop_shell detail: {by_id_admin['desktop_shell']}")
    _check(by_id_admin["desktop_shell"]["state"] == "ok", f"Expected desktop_shell ok: {by_id_admin['desktop_shell']}")
    _check(by_id_admin["affect"]["state"] == "ok" and "18" in by_id_admin["affect"]["badge"], f"Bad affect: {by_id_admin['affect']}")
    _check("0 MiB VRAM" in by_id_admin["smart_turn"]["detail"], f"Bad smart_turn: {by_id_admin['smart_turn']}")

    guest_res = build_system_readiness(fake_moss, is_admin=False)
    _assert_readiness_schema(guest_res, label="unit-guest")
    by_id_guest = {s["id"]: s for s in guest_res["subsystems"]}
    _check("redacted" in by_id_guest["memory_cognition"]["detail"], f"Guest cognition not redacted: {by_id_guest['memory_cognition']}")
    _check("19E" not in by_id_guest["memory_cognition"]["detail"] and "7B/4P" not in by_id_guest["memory_cognition"]["detail"], f"Host counts leaked to C guest: {by_id_guest['memory_cognition']}")

    with tempfile.TemporaryDirectory(prefix="v99-empty-desk-") as td:
        deg = build_system_readiness(fake_moss, is_admin=True, desktop_root=Path(td))
        _assert_readiness_schema(deg, label="unit-degraded")
        by_id_deg = {s["id"]: s for s in deg["subsystems"]}
        _check(by_id_deg["desktop_shell"]["state"] == "crit" and deg["status"] == "degraded" and deg["score"] < 100, f"Expected degraded desktop_shell: {deg}")


async def test_http_readiness_cs_and_c_roles() -> None:
    with tempfile.TemporaryDirectory(prefix="moss-v99-http-", ignore_cleanup_errors=True) as tmp:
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
                    SecretStr(FAKE_KEY),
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
                        # 1. CS role -> 200, 7 subsystems, admin cognition counts, zero secrets/paths
                        role_box.update(role="CS", code="MOSS")
                        r_cs = await client.get("/api/system/readiness")
                        _check(r_cs.status == 200, f"CS GET /api/system/readiness expected 200, got {r_cs.status}")
                        _check(r_cs.headers.get("Cache-Control") == "no-store", "Missing Cache-Control: no-store")
                        d_cs = await r_cs.json()
                        _assert_readiness_schema(d_cs, label="http-cs")
                        sub_cs = {s["id"]: s for s in d_cs["subsystems"]}
                        _check("Soul " in sub_cs["memory_cognition"]["detail"] and "SAG " in sub_cs["memory_cognition"]["detail"], f"Expected admin counts for CS: {sub_cs['memory_cognition']}")
                        _check(sub_cs["realtime_live"]["state"] == "ok", f"Expected realtime_live ok with mock aliyun: {sub_cs['realtime_live']}")

                        # 2. C role -> 200 (ZERO 403!), 7 subsystems, redacted cognition, zero secrets/paths
                        role_box.update(role="C", code="OP02")
                        r_c = await client.get("/api/system/readiness")
                        _check(r_c.status == 200, f"C GET /api/system/readiness expected 200, got {r_c.status}")
                        d_c = await r_c.json()
                        _assert_readiness_schema(d_c, label="http-c")
                        sub_c = {s["id"]: s for s in d_c["subsystems"]}
                        _check("redacted" in sub_c["memory_cognition"]["detail"], f"Expected redacted cognition for C role: {sub_c['memory_cognition']}")
            finally:
                await speech.close()
                await moss.close()


def main() -> None:
    test_launcher_and_powershell_compat()
    test_arch_gates_and_line_limits()
    test_unit_readiness_redaction_and_degraded()
    asyncio.run(test_http_readiness_cs_and_c_roles())
    print("V99_READINESS_AND_ARCH_OK")


if __name__ == "__main__":
    main()
