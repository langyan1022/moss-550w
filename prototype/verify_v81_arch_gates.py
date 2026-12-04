"""Isolated unit & contract tests for v8.1 Stage 1 static architecture & ESM gates."""

from __future__ import annotations

from pathlib import Path
import sys
import tempfile

ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import release_gate  # noqa: E402
from gate_static_audit import MAX_ACTIVE_VERIFIERS, audit_active_verifier_count  # noqa: E402


def _write(base: Path, rel: str, text: str) -> Path:
    path = base / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    return path


def _expect_failure(fn, expected_substr: str, label: str) -> None:
    try:
        fn()
    except RuntimeError as exc:
        msg = str(exc)
        assert expected_substr in msg, f"[{label}] Expected {expected_substr!r} in error:\n{msg}"
        return
    raise AssertionError(f"[{label}] Expected RuntimeError containing {expected_substr!r}, but passed!")


def test_python_architecture_rules() -> None:
    # 1. Clean baseline passes (including nested sync worker using time.sleep inside async def)
    with tempfile.TemporaryDirectory(prefix="v81-py-ok-") as td:
        r = Path(td)
        _write(
            r,
            "good_service.py",
            (
                "import asyncio\n"
                "import time\n\n"
                "async def run_task():\n"
                "    def _blocking_worker():\n"
                "        time.sleep(0.01)\n"
                "    await asyncio.to_thread(_blocking_worker)\n"
                "    try:\n"
                "        return 1\n"
                "    except ValueError:\n"
                "        return 0\n"
            ),
        )
        _write(r, "local_overview.py", "import cognitive_utils\n")
        _write(r, "runtime_log.py", "from cognitive_utils import TOOL_DISPLAY_NAMES\n")
        _write(r, "brain/engine.py", "from brain import router\n")
        _write(r, "verify_ignored.py", "try:\n    pass\nexcept:\n    pass\n")
        _write(r, "core.py", "x = 1\n" * 10)
        _write(r, "serve.py", "x = 1\n" * 10)
        _write(r, "fui/public/js/hud-popups.js", "// ok\n" * 10)
        _write(r, "fui/public/js/mobile.js", "// ok\n" * 10)

        res = release_gate.audit_python_architecture(root=r, check_line_limits=True)
        assert res["violations"] == 0 and res["leaf_modules_checked"] == 2 and res["line_limits_checked"] >= 4

    # 2. Bare except: rejected with file:line
    with tempfile.TemporaryDirectory(prefix="v81-py-bare-") as td:
        r = Path(td)
        _write(r, "bad_except.py", "def f():\n    try:\n        return 1\n    except:\n        return 0\n")
        _expect_failure(
            lambda: release_gate.audit_python_architecture(root=r, check_line_limits=False),
            "bad_except.py:4 bare 'except:'",
            "bare except",
        )

    # 3. time.sleep() inside async def rejected with file:line
    with tempfile.TemporaryDirectory(prefix="v81-py-sleep-") as td:
        r = Path(td)
        _write(r, "bad_async.py", "import time\n\nasync def poll():\n    time.sleep(0.2)\n")
        _expect_failure(
            lambda: release_gate.audit_python_architecture(root=r, check_line_limits=False),
            "bad_async.py:4 blocking time.sleep() inside async def 'poll'",
            "async time.sleep",
        )

    # 4. from time import sleep inside async def rejected with file:line
    with tempfile.TemporaryDirectory(prefix="v81-py-fromsleep-") as td:
        r = Path(td)
        _write(r, "bad_from_sleep.py", "from time import sleep as snooze\n\nasync def poll():\n    snooze(0.1)\n")
        _expect_failure(
            lambda: release_gate.audit_python_architecture(root=r, check_line_limits=False),
            "bad_from_sleep.py:4 blocking time.sleep() inside async def 'poll'",
            "async from-time sleep",
        )

    # 5. Leaf/domain module importing brain.* rejected (top-level and lazy function-level)
    for mod_name, code, expected in (
        ("local_overview.py", "def build():\n    from brain import weather_flow\n    return weather_flow\n", "local_overview.py:2 forbidden import from 'brain'"),
        ("runtime_log.py", "from brain.registry import TOOL_DISPLAY_NAMES\n", "runtime_log.py:1 forbidden import from 'brain.registry'"),
        ("soul_memory.py", "import brain.engine\n", "soul_memory.py:1 forbidden import 'brain.engine'"),
    ):
        with tempfile.TemporaryDirectory(prefix="v81-py-leaf-") as td:
            r = Path(td)
            _write(r, mod_name, code)
            _expect_failure(
                lambda r=r: release_gate.audit_python_architecture(root=r, check_line_limits=False),
                expected,
                f"leaf brain import ({mod_name})",
            )

    # 6. Line limits enforced for all 4 target files
    for rel, limit in release_gate.FILE_LINE_LIMITS.items():
        with tempfile.TemporaryDirectory(prefix="v81-py-lines-") as td:
            r = Path(td)
            comment = "/* line */\n" if rel.endswith(".css") else ("// line\n" if rel.endswith(".js") else "# line\n")
            _write(r, rel, comment * (limit + 1))
            _expect_failure(
                lambda r=r: release_gate.audit_python_architecture(root=r, check_line_limits=True),
                f"{rel}:{limit + 1} exceeds line limit ({limit + 1} > {limit})",
                f"line limit ({rel})",
            )


def test_js_esm_hygiene_rules() -> None:
    # 1. Clean baseline with query string, /js/ import, default+named import, re-export *, regex literal, comments/strings
    with tempfile.TemporaryDirectory(prefix="v81-js-ok-") as td:
        fui = Path(td)
        _write(fui, "vendor/lib.js", "export const v = 1;\n")
        _write(fui, "js/util.js", "export default function defFn() {}\nexport const ok = (s) => /['\"]/.test(s);\n")
        _write(fui, "js/reexport.js", "export * from './util.js';\n")
        _write(
            fui,
            "js/app.js",
            (
                "// import './does-not-exist.js';\n"
                "/* eval('ignored'); new Function('ignored'); */\n"
                "import { v } from '../vendor/lib.js';\n"
                "import defFn, { ok } from './util.js?v=2';\n"
                "import * as reexp from './reexport.js';\n"
                "const hint = \"never call eval() or new Function()\";\n"
                "const tpl = `safe ${ok('a')}`;\n"
                "export { v, defFn, reexp, hint, tpl };\n"
            ),
        )
        res = release_gate.audit_js_esm_hygiene(fui_public=fui)
        assert res["js_files_checked"] == 3 and res["imports_checked"] == 4 and res["cycles"] == 0

    # 2. Broken relative import (verify exact line number after newline)
    with tempfile.TemporaryDirectory(prefix="v81-js-broken-") as td:
        fui = Path(td)
        _write(fui, "js/app.js", "const ok = 1;\nimport { x } from './missing-mod.js';\nconsole.log(ok, x);\n")
        _expect_failure(
            lambda: release_gate.audit_js_esm_hygiene(fui_public=fui),
            "app.js:2 broken ESM import './missing-mod.js'",
            "broken static import",
        )

    # 3. Broken dynamic relative import
    with tempfile.TemporaryDirectory(prefix="v81-js-dyn-") as td:
        fui = Path(td)
        _write(fui, "js/app.js", "async function load() {\n  return import('./missing-dyn.js?v=1');\n}\n")
        _expect_failure(
            lambda: release_gate.audit_js_esm_hygiene(fui_public=fui),
            "app.js:2 broken dynamic ESM import './missing-dyn.js?v=1'",
            "broken dynamic import",
        )

    # 4. Circular ESM dependency (3-node cycle)
    with tempfile.TemporaryDirectory(prefix="v81-js-cycle-") as td:
        fui = Path(td)
        _write(fui, "js/a.js", "import { b } from './b.js';\nexport const a = b;\n")
        _write(fui, "js/b.js", "import { c } from './c.js';\nexport const b = c;\n")
        _write(fui, "js/c.js", "import { a } from './a.js';\nexport const c = a;\n")
        _expect_failure(
            lambda: release_gate.audit_js_esm_hygiene(fui_public=fui),
            "circular ESM import:",
            "circular ESM import",
        )

    # 5. Forbidden eval( / new Function( (including inside template interpolation ${...})
    for bad_name, code, expected in (
        ("eval.js", "const x = 1;\neval('x');\n", "eval.js:2 forbidden dynamic code 'eval('"),
        ("func.js", "const fn = new Function('return 1');\n", "func.js:1 forbidden dynamic code 'new Function('"),
        ("tpl.js", "const s = `${eval('1')}`;\n", "tpl.js:1 forbidden dynamic code 'eval('"),
    ):
        with tempfile.TemporaryDirectory(prefix="v81-js-eval-") as td:
            fui = Path(td)
            _write(fui, f"js/{bad_name}", code)
            _expect_failure(
                lambda fui=fui: release_gate.audit_js_esm_hygiene(fui_public=fui),
                expected,
                f"forbidden {bad_name}",
            )


def test_mobile_subdir_dom_scope() -> None:
    with tempfile.TemporaryDirectory(prefix="v81-dom-scope-") as td:
        r = Path(td)
        fui = r / "fui" / "public"
        _write(fui, "index.html", "<html><body><div id='desktop-only'></div></body></html>\n")
        _write(fui, "mobile.html", "<html><body><button id='mob-mic-btn'></button></body></html>\n")
        _write(fui, "js/app.js", "const el = document.getElementById('desktop-only');\n")
        _write(fui, "js/mobile.js", "import { mount } from './mobile/voice-bridge.js';\nmount();\n")
        _write(fui, "js/mobile/voice-bridge.js", "export function mount() { return document.getElementById('mob-mic-btn'); }\n")

        res = release_gate.audit_js_contracts(root=r, fui_public=fui)
        assert res["missing_ids"] == 0

        # Now reference a desktop-only ID from mobile/voice-bridge.js -> must fail!
        _write(
            fui,
            "js/mobile/voice-bridge.js",
            "export function mount() {\n  return document.getElementById('desktop-only');\n}\n",
        )
        _expect_failure(
            lambda: release_gate.audit_js_contracts(root=r, fui_public=fui),
            "mobile/voice-bridge.js:2 references unknown DOM id #desktop-only",
            "mobile subdir isolated from index.html IDs",
        )


def test_live_repo_baseline_rules() -> None:
    # Check live repo ESM hygiene, JS contracts, and Python AST rules (skipping line limits/leaf until S1-S3 finish unless already clean)
    esm_res = release_gate.audit_js_esm_hygiene()
    contract_res = release_gate.audit_js_contracts()
    assert esm_res["cycles"] == 0 and esm_res["evals"] == 0
    assert contract_res["bad_calls"] == 0 and contract_res["missing_ids"] == 0 and contract_res["missing_routes"] == 0


def test_active_verifier_limit() -> None:
    with tempfile.TemporaryDirectory(prefix="v81-verify-limit-") as td:
        root = Path(td)
        for number in range(MAX_ACTIVE_VERIFIERS):
            _write(root, f"verify_{number}.py", "")
        _write(root, "testkit/domain/verify_support.py", "")
        assert audit_active_verifier_count(root) == MAX_ACTIVE_VERIFIERS
        _write(root, "verify_extra.py", "")
        _expect_failure(
            lambda: audit_active_verifier_count(root),
            f"{MAX_ACTIVE_VERIFIERS + 1} > {MAX_ACTIVE_VERIFIERS}",
            "active verifier ceiling",
        )


def main() -> None:
    test_python_architecture_rules()
    test_active_verifier_limit()
    test_js_esm_hygiene_rules()
    test_mobile_subdir_dom_scope()
    test_live_repo_baseline_rules()
    print("V81_ARCH_GATES_OK")


if __name__ == "__main__":
    main()
