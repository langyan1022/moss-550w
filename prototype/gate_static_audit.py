"""Stage 1 Static & Cross-Module Architecture Audit Engine for MOSS Release Gate.

Extracted from ``release_gate.py`` in v9.0 (all symbols re-exported verbatim by
``release_gate.py`` so every ``verify_v8*_arch*.py`` suite remains 100% compatible).
"""

from __future__ import annotations

import ast
import json
import os
from pathlib import Path
import py_compile
import re
import shutil
import subprocess
import sys
from time import perf_counter

ROOT = Path(__file__).resolve().parent
MAX_ACTIVE_VERIFIERS = 59
FUI_PUBLIC = ROOT / "fui" / "public"
FUI_CORE = ROOT / "fui-core"
FUI_LINT = Path(
    os.environ.get("MOSS_FUI_LINT")
    or (Path.home() / ".gemini" / "config" / "skills" / "wandering-earth-fui-design" / "scripts" / "fui_lint.py")
)

LEAF_NO_BRAIN_MODULES = (
    "local_overview.py",
    "runtime_log.py",
    "cognitive_utils.py",
    "memory_store.py",
    "soul_memory.py",
    "soul_distiller.py",
    "sleep_llm_distiller.py",
    "sag_knowledge.py",
    "sag_embedding.py",
    "sag_reranker.py",
    "semantic_intent.py",
    "tool_result.py",
    "sag_sources.py",
    "sag_folder_watcher.py",
    "hermes_interop.py",
    "hermes_bridge.py",
    "screen_companion.py",
    "heartbeat_rules.py",
    "rsi_engine.py",
    "rsi_signals.py",
    "online_music.py",
    "online_music_security.py",
    "online_bilibili.py",
    "media_chat.py",
    "media_intent_parser.py",
    "media_query_norm.py",
    "turn_suggestions.py",
    "tactical_modes.py",
    "cpu_tts_router.py",
    "cpu_onnx_tts_engine.py",
    "m5_onnx_tts.py",
    "m5_prosody_dsp.py",
    "cpu_tts_benchmark.py",
    "runs_retention.py",
    "voice_backends.py",
    "voice_probe_utils.py",
    "voiceprint_gate.py",
    "voice/asr_acoustics.py",
    "voice_cache_utils.py",
    "window_read_results.py",
    "execution_guard.py",
    "core_history_utils.py",
    "emotion_tags.py",
    "emotion_timeline.py",
    "system_readiness.py",
    "mission_presets.py",
    "wireframe_catalog.py",
    "we2_theme_routes.py",
)

FILE_LINE_LIMITS = {
    "core.py": 1450,
    "core_state_mixin.py": 780,
    "core_history_utils.py": 240,
    "core_thinking_mixin.py": 300,
    "core_routing_mixin.py": 360,
    "serve.py": 850,
    "brain/handlers.py": 500,
    "brain/engine.py": 780,
    "brain_iot_routes.py": 580,
    "voice_output.py": 900,
    "cpu_onnx_tts_engine.py": 260,
    "m5_onnx_tts.py": 580,
    "m5_prosody_dsp.py": 450,
    "voice_cache_utils.py": 240,
    "voice_backends.py": 800,
    "voice_probe_utils.py": 230,
    "voiceprint_gate.py": 360,
    "voice/asr_acoustics.py": 180,
    "emotion_tags.py": 520,
    "execution_guard.py": 220,
    "media_intent_parser.py": 560,
    "media_query_norm.py": 160,
    "brain_cognition_routes.py": 500,
    "emotion_timeline.py": 380,
    "system_readiness.py": 300,
    "mission_presets.py": 280,
    "wireframe_catalog.py": 480,
    "we2_theme_routes.py": 220,
    "proactive_pulse.py": 920,
    "soul_memory.py": 850,
    "media_chat.py": 1150,
    "online_music.py": 1000,
    "online_bilibili.py": 300,
    "sag_knowledge.py": 950,
    "rsi_engine.py": 900,
    "cpu_tts_benchmark.py": 200,
    "runs_retention.py": 180,
    "release_gate.py": 999,
    "fui-core/speech-utils.js": 260,
    "fui-core/streaming-vox-queue.js": 300,
    "fui-core/audio-routing.js": 240,
    "fui-core/media-utils.js": 120,
    "fui-core/oled-log-bridge.js": 160,
    "fui-core/safe-eval.js": 140,
    "fui-core/text-utils.js": 80,
    "fui-core/stage-reveal-lines.js": 340,
    "fui-core/cognition-catalog.js": 60,
    "fui-core/vox-arbiter.js": 120,
    "fui-we2/js/api.js": 2250,
    "fui-we2/js/api-sim-fixtures.js": 340,
    "fui-we2/js/api-admin-ops.js": 850,
    "fui-we2/js/app.js": 1800,
    "fui-we2/js/brain-hub.js": 2350,
    "fui-we2/js/brain-hub-shell.js": 800,
    "fui-we2/js/brain-hub-canvases.js": 320,
    "fui-we2/js/telemetry-vox.js": 2600,
    "fui-we2/js/telemetry-vox-helpers.js": 280,
    "fui-we2/js/dialogue-view.js": 2500,
    "fui-we2/js/dialogue-genui.js": 200,
    "fui-we2/js/stage-controller.js": 2050,
    "fui-we2/js/stage-digital-twin.js": 680,
    "fui-we2/js/settings-tabs.js": 2200,
    "fui-we2/js/settings-catalogs.js": 220,
    "fui-we2/js/optical-bay.js": 1000,
    "fui-we2/js/bay-media-card.js": 780,
    "fui-we2/js/bay-wire-card.js": 580,
    "fui-we2/js/ops-rail.js": 2200,
    "fui-we2/js/infinity-neural.js": 1350,
    "fui-we2/js/weather-geo-we2.js": 1350,
    "fui-we2/js/camera-gesture-deck.js": 1300,
    "fui-we2/js/voice-duplex.js": 1150,
    "fui-we2/js/bay-floating-stage.js": 1050,
    "fui-we2/js/radial-matrix.js": 1000,
    "fui-we2/js/modals.js": 920,
    "fui-we2/js/wall-app.js": 700,
    "fui-we2/js/boot-hologram-wire.js": 650,
    "fui-we2/js/we2-motion.js": 620,
    "fui-we2/js/theme-store.js": 560,
    "fui-we2/js/markdown.js": 420,
    "fui-we2/js/badge-we2.js": 420,
    "fui-we2/js/i18n-we2.js": 380,
    "fui-we2/styles/we2-core.css": 2200,
    "fui-we2/styles/we2-panels.css": 2250,
    "fui-we2/styles/we2-cinema.css": 3200,
    "fui-we2/styles/we2-workbenches.css": 2050,
    "fui/public/js/app.js": 920,
    "fui/public/js/app-shortcuts.js": 280,
    "fui/public/js/brain-deck.js": 880,
    "fui/public/js/brain/v11-autonomy-view.js": 300,
    "fui/public/js/console-settings.js": 750,
    "fui/public/js/settings-audio-devices.js": 200,
    "fui/public/js/settings-voiceprint-panel.js": 260,
    "fui/public/js/dialogue.js": 880,
    "fui/public/js/gestures.js": 920,
    "fui/public/js/hud-popups.js": 860,
    "fui/public/js/hud/media-player-view.js": 780,
    "fui/public/js/hud/media-embed-deck.js": 220,
    "fui/public/js/mobile.js": 880,
    "fui/public/js/mobile/bilibili-turn-view.js": 160,
    "fui/public/js/mobile/tactical-ui.js": 780,
    "fui/public/js/modals.js": 1000,
    "fui/public/js/stage.js": 780,
    "fui/public/js/stage-audio-viz.js": 250,
    "fui/public/js/stage-digital-twin.js": 220,
    "fui/public/js/stage-think-canvas.js": 300,
    "fui/public/js/stage-think-matrix.js": 320,
    "fui/public/js/telemetry.js": 780,
    "fui/public/js/vision-capture.js": 180,
    "fui/public/js/voice.js": 880,
    "fui/public/js/voice-coordinator.js": 920,
    "fui/public/styles/console.css": 2900,
    "fui/public/styles/console-hud.css": 720,
    "fui/public/styles/console-neural.css": 1650,
    "fui/public/styles/console-emotion-think.css": 850,
    "fui/public/styles/console-settings.css": 1060,
}


def collect_core_py_files(root: Path = ROOT) -> list[Path]:
    files = sorted(
        p for p in root.glob("*.py")
        if not p.name.startswith("verify_") and p.name != "release_gate.py"
    )
    for sub in ("voice", "holojarvis_runtime", "brain", "local_media", "jev_runtime", "testkit"):
        sub_dir = root / sub
        if sub_dir.is_dir():
            files += sorted(
                p for p in sub_dir.glob("*.py")
                if not p.name.startswith("verify_")
            )
    return files


def run_cmd(cmd, *, cwd=ROOT, env=None, label=""):
    started = perf_counter()
    full_env = {**os.environ, "PYTHONUTF8": "1", "PYTHONIOENCODING": "utf-8", **(env or {})}
    proc = subprocess.run(cmd, cwd=str(cwd), env=full_env, capture_output=True, text=True, encoding="utf-8", errors="replace")
    dur = round(perf_counter() - started, 2)
    if proc.returncode != 0:
        tail = "\n".join((proc.stdout + "\n" + proc.stderr).strip().splitlines()[-35:])
        raise RuntimeError(f"[{label}] FAILED (exit={proc.returncode}, {dur}s):\n{tail}")
    return {"label": label, "ok": True, "seconds": dur, "tail": (proc.stdout.strip().splitlines()[-1] if proc.stdout.strip() else "")}


class _AsyncSleepVisitor(ast.NodeVisitor):
    """Find blocking time.sleep() calls inside async def scopes (excluding nested sync def/class)."""

    def __init__(self) -> None:
        self.async_stack: list[str | None] = []
        self.time_aliases: set[str] = set()
        self.sleep_aliases: set[str] = set()
        self.hits: list[tuple[int, str]] = []

    def visit_Import(self, node: ast.Import) -> None:
        for alias in node.names:
            if alias.name == "time":
                self.time_aliases.add(alias.asname or "time")

    def visit_ImportFrom(self, node: ast.ImportFrom) -> None:
        if node.level == 0 and node.module == "time":
            for alias in node.names:
                if alias.name == "sleep":
                    self.sleep_aliases.add(alias.asname or "sleep")

    def visit_AsyncFunctionDef(self, node: ast.AsyncFunctionDef) -> None:
        self.async_stack.append(node.name)
        self.generic_visit(node)
        self.async_stack.pop()

    def visit_FunctionDef(self, node: ast.FunctionDef) -> None:
        self.async_stack.append(None)
        self.generic_visit(node)
        self.async_stack.pop()

    def visit_ClassDef(self, node: ast.ClassDef) -> None:
        self.async_stack.append(None)
        self.generic_visit(node)
        self.async_stack.pop()

    def visit_Call(self, node: ast.Call) -> None:
        active_async = self.async_stack[-1] if self.async_stack else None
        if active_async:
            fn = node.func
            if (
                isinstance(fn, ast.Attribute)
                and fn.attr == "sleep"
                and isinstance(fn.value, ast.Name)
                and fn.value.id in self.time_aliases
            ):
                self.hits.append((node.lineno, active_async))
            elif isinstance(fn, ast.Name) and fn.id in self.sleep_aliases:
                self.hits.append((node.lineno, active_async))
        self.generic_visit(node)


def audit_python_architecture(root: Path = ROOT, *, check_line_limits: bool = True) -> dict:
    """Enforce zero bare except, zero blocking time.sleep in async def, leaf zero-brain imports, and line budgets (.py/.js/.css)."""
    py_files = collect_core_py_files(root)
    violations: list[str] = []

    for pf in py_files:
        rel = pf.relative_to(root).as_posix()
        src = pf.read_text(encoding="utf-8")
        tree = ast.parse(src, filename=str(pf))
        for node in ast.walk(tree):
            if isinstance(node, ast.ExceptHandler) and node.type is None:
                violations.append(f"{rel}:{node.lineno} bare 'except:' is forbidden (catch a specific exception)")
        sleep_visitor = _AsyncSleepVisitor()
        sleep_visitor.visit(tree)
        for lineno, fn_name in sleep_visitor.hits:
            violations.append(f"{rel}:{lineno} blocking time.sleep() inside async def '{fn_name}'")

    leaf_checked = 0
    for mod_name in LEAF_NO_BRAIN_MODULES:
        mod_path = root / mod_name
        if not mod_path.is_file():
            continue
        leaf_checked += 1
        tree = ast.parse(mod_path.read_text(encoding="utf-8"), filename=str(mod_path))
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    if alias.name == "brain" or alias.name.startswith("brain."):
                        violations.append(f"{mod_name}:{node.lineno} forbidden import '{alias.name}' in leaf/domain module")
            elif isinstance(node, ast.ImportFrom):
                target_mod = node.module or ""
                if target_mod == "brain" or target_mod.startswith("brain."):
                    violations.append(f"{mod_name}:{node.lineno} forbidden import from '{target_mod}' in leaf/domain module")

    limits_checked = 0
    if check_line_limits:
        for rel_path, max_lines in FILE_LINE_LIMITS.items():
            target = root / rel_path
            if not target.is_file():
                continue
            limits_checked += 1
            line_count = len(target.read_text(encoding="utf-8").splitlines())
            if line_count > max_lines:
                violations.append(f"{rel_path}:{line_count} exceeds line limit ({line_count} > {max_lines})")

    if violations:
        raise RuntimeError("Python architecture audit failed:\n  " + "\n  ".join(violations))

    return {
        "py_files_checked": len(py_files),
        "leaf_modules_checked": leaf_checked,
        "line_limits_checked": limits_checked,
        "violations": 0,
    }


def _strip_js_comments_and_strings(src: str, *, strip_strings: bool = False) -> str:
    """Strip JS comments (and optionally string/template contents) while preserving exact line numbers."""
    out: list[str] = []
    n = len(src)
    i = 0
    tpl_brace_depths: list[int] = []
    brace_depth = 0
    last_sig_ch = ""
    last_ident = ""
    regex_prefix_keywords = {
        "return", "typeof", "void", "delete", "throw", "case", "in", "of", "else", "await", "yield", "new",
    }
    regex_prefix_chars = set("(,=:[!&|?;{}~+-*%^<>")

    def _emit_ws(ch: str) -> None:
        out.append("\n" if ch == "\n" else " ")

    def _scan_template(start_idx: int) -> int:
        idx = start_idx
        while idx < n:
            c = src[idx]
            if c == "\\":
                if strip_strings:
                    _emit_ws(c)
                    if idx + 1 < n:
                        _emit_ws(src[idx + 1])
                else:
                    out.append(c)
                    if idx + 1 < n:
                        out.append(src[idx + 1])
                idx += 2
                continue
            if c == "`":
                out.append("`" if not strip_strings else " ")
                return idx + 1
            if c == "$" and idx + 1 < n and src[idx + 1] == "{":
                out.append("${" if not strip_strings else "  ")
                tpl_brace_depths.append(brace_depth)
                return idx + 2
            if strip_strings:
                _emit_ws(c)
            else:
                out.append(c)
            idx += 1
        return idx

    while i < n:
        ch = src[i]
        nxt = src[i + 1] if i + 1 < n else ""

        if ch == "/" and nxt == "/":
            while i < n and src[i] != "\n":
                out.append(" ")
                i += 1
            continue

        if ch == "/" and nxt == "*":
            out.append("  ")
            i += 2
            while i < n:
                if src[i] == "*" and i + 1 < n and src[i + 1] == "/":
                    out.append("  ")
                    i += 2
                    break
                _emit_ws(src[i])
                i += 1
            continue

        if ch == "/" and (last_sig_ch == "" or last_sig_ch in regex_prefix_chars or last_ident in regex_prefix_keywords):
            out.append(ch if not strip_strings else " ")
            i += 1
            in_class = False
            while i < n:
                rc = src[i]
                if rc == "\\":
                    if strip_strings:
                        _emit_ws(rc)
                        if i + 1 < n:
                            _emit_ws(src[i + 1])
                    else:
                        out.append(rc)
                        if i + 1 < n:
                            out.append(src[i + 1])
                    i += 2
                    continue
                if rc == "\n":
                    out.append("\n")
                    i += 1
                    break
                if rc == "[":
                    in_class = True
                elif rc == "]" and in_class:
                    in_class = False
                elif rc == "/" and not in_class:
                    out.append("/" if not strip_strings else " ")
                    i += 1
                    while i < n and src[i].isalpha():
                        out.append(src[i] if not strip_strings else " ")
                        i += 1
                    break
                out.append(rc if not strip_strings else " ")
                i += 1
            last_sig_ch = "/"
            last_ident = ""
            continue

        if ch in ("'", '"'):
            quote = ch
            out.append(quote if not strip_strings else " ")
            i += 1
            while i < n:
                sc = src[i]
                if sc == "\\":
                    if strip_strings:
                        _emit_ws(sc)
                        if i + 1 < n:
                            _emit_ws(src[i + 1])
                    else:
                        out.append(sc)
                        if i + 1 < n:
                            out.append(src[i + 1])
                    i += 2
                    continue
                if sc == quote or sc == "\n":
                    out.append(sc if (not strip_strings or sc == "\n") else " ")
                    i += 1
                    break
                out.append(sc if not strip_strings else " ")
                i += 1
            last_sig_ch = quote
            last_ident = ""
            continue

        if ch == "`":
            out.append("`" if not strip_strings else " ")
            i = _scan_template(i + 1)
            last_sig_ch = "`"
            last_ident = ""
            continue

        if ch == "{":
            brace_depth += 1
            out.append(ch)
            i += 1
            last_sig_ch = "{"
            last_ident = ""
            continue

        if ch == "}":
            if tpl_brace_depths and brace_depth == tpl_brace_depths[-1]:
                tpl_brace_depths.pop()
                out.append("}" if not strip_strings else " ")
                i = _scan_template(i + 1)
                last_sig_ch = "`"
                last_ident = ""
                continue
            brace_depth = max(0, brace_depth - 1)
            out.append(ch)
            i += 1
            last_sig_ch = "}"
            last_ident = ""
            continue

        if ch.isalpha() or ch in ("_", "$"):
            j = i + 1
            while j < n and (src[j].isalnum() or src[j] in ("_", "$")):
                j += 1
            ident = src[i:j]
            out.append(ident)
            last_ident = ident
            last_sig_ch = ident[-1]
            i = j
            continue

        out.append(ch)
        if not ch.isspace():
            last_sig_ch = ch
            last_ident = ""
        i += 1

    return "".join(out)


_JS_STATIC_IMPORT_RE = re.compile(
    r"""(?:^|[;{}\n])\s*(?:"""
    r"""(import)\s*['"]([^'"]+)['"]"""
    r"""|(import|export)\s+(?:type\s+)?(?:[A-Za-z_$][\w$]*\s*,\s*)?(?:\{[^}]*\}|\*\s+as\s+[A-Za-z_$][\w$]*|\*|[A-Za-z_$][\w$]*)\s+from\s*['"]([^'"]+)['"]"""
    r""")"""
)
_JS_DYNAMIC_IMPORT_RE = re.compile(r"""\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)""")
_JS_FORBIDDEN_EVAL_RE = re.compile(r"\b(?:eval|new\s+Function)\s*\(")


def audit_js_esm_hygiene(fui_public: Path = FUI_PUBLIC) -> dict:
    """Verify relative ESM imports exist, zero circular ESM dependencies, and zero eval/new Function in WE1 + WE2 + fui-core."""
    js_dir = fui_public / "js"
    is_default_root = fui_public.resolve() == FUI_PUBLIC.resolve()
    core_dir = (ROOT / "fui-core") if is_default_root else (fui_public / "fui-core")
    we2_dir = (ROOT / "fui-we2") if is_default_root else (fui_public / "fui-we2")
    we2_js_dir = we2_dir / "js"
    js_files = (
        (sorted(js_dir.rglob("*.js")) if js_dir.is_dir() else [])
        + (sorted(core_dir.rglob("*.js")) if core_dir.is_dir() else [])
        + (sorted(we2_js_dir.rglob("*.js")) if we2_js_dir.is_dir() else [])
    )
    fui_root_resolved = fui_public.resolve()
    core_root_resolved = core_dir.resolve()
    we2_root_resolved = we2_dir.resolve()

    violations: list[str] = []
    graph: dict[Path, list[tuple[Path, int]]] = {}
    imports_checked = 0

    def _resolve_internal_spec(src_file: Path, spec: str) -> Path | None:
        clean = spec.split("?", 1)[0].split("#", 1)[0].strip()
        if clean.startswith("./") or clean.startswith("../"):
            return (src_file.parent / clean).resolve()
        if clean.startswith("/js/"):
            return (fui_public / clean.lstrip("/")).resolve()
        if clean.startswith("/fui-core/"):
            return (core_dir / clean[len("/fui-core/"):]).resolve()
        return None

    def _in_allowed_root(target: Path) -> bool:
        return (
            target.is_relative_to(fui_root_resolved)
            or target.is_relative_to(core_root_resolved)
            or target.is_relative_to(we2_root_resolved)
        )

    for jf in js_files:
        jf_resolved = jf.resolve()
        rel = (
            jf.relative_to(ROOT).as_posix()
            if (jf_resolved.is_relative_to(core_root_resolved) or jf_resolved.is_relative_to(we2_root_resolved))
            else jf.relative_to(js_dir).as_posix()
        )
        raw_src = jf.read_text(encoding="utf-8")

        no_str_src = _strip_js_comments_and_strings(raw_src, strip_strings=True)
        for m_bad in _JS_FORBIDDEN_EVAL_RE.finditer(no_str_src):
            line_no = no_str_src[: m_bad.start()].count("\n") + 1
            violations.append(f"{rel}:{line_no} forbidden dynamic code '{m_bad.group(0).strip()}'")

        no_cmt_src = _strip_js_comments_and_strings(raw_src, strip_strings=False)
        edges: list[tuple[Path, int]] = []
        for m_imp in _JS_STATIC_IMPORT_RE.finditer(no_cmt_src):
            if m_imp.group(1) is not None:
                kw_pos, spec = m_imp.start(1), m_imp.group(2)
            else:
                kw_pos, spec = m_imp.start(3), m_imp.group(4)
            target = _resolve_internal_spec(jf, spec)
            if target is None:
                continue
            imports_checked += 1
            line_no = no_cmt_src[:kw_pos].count("\n") + 1
            if not target.is_file() or not _in_allowed_root(target):
                violations.append(f"{rel}:{line_no} broken ESM import '{spec}'")
            else:
                edges.append((target, line_no))

        for m_dyn in _JS_DYNAMIC_IMPORT_RE.finditer(no_cmt_src):
            spec = m_dyn.group(1)
            target = _resolve_internal_spec(jf, spec)
            if target is None:
                continue
            imports_checked += 1
            line_no = no_cmt_src[: m_dyn.start()].count("\n") + 1
            if not target.is_file() or not _in_allowed_root(target):
                violations.append(f"{rel}:{line_no} broken dynamic ESM import '{spec}'")

        graph[jf_resolved] = edges

    state: dict[Path, int] = {}
    stack: list[Path] = []
    reported_cycles: set[tuple[str, ...]] = set()

    def _rel_label(p: Path) -> str:
        try:
            return p.relative_to(js_dir.resolve()).as_posix()
        except ValueError:
            try:
                return p.relative_to(fui_root_resolved).as_posix()
            except ValueError:
                return p.name

    def _dfs(node: Path) -> None:
        state[node] = 1
        stack.append(node)
        for nxt, line_no in graph.get(node, ()):
            st = state.get(nxt, 0)
            if st == 1:
                idx = stack.index(nxt)
                cycle = [*stack[idx:], nxt]
                labels = [_rel_label(p) for p in cycle]
                core = labels[:-1]
                min_i = min(range(len(core)), key=lambda k: core[k])
                canon = tuple(core[min_i:] + core[:min_i])
                if canon not in reported_cycles:
                    reported_cycles.add(canon)
                    violations.append(f"{_rel_label(node)}:{line_no} circular ESM import: {' -> '.join(labels)}")
            elif st == 0 and nxt in graph:
                _dfs(nxt)
        stack.pop()
        state[node] = 2

    for node in sorted(graph):
        if state.get(node, 0) == 0:
            _dfs(node)

    if violations:
        raise RuntimeError("JS ESM hygiene audit failed:\n  " + "\n  ".join(violations))

    return {
        "js_files_checked": len(js_files),
        "imports_checked": imports_checked,
        "cycles": 0,
        "evals": 0,
    }


def _js_dom_scope(js_file: Path, js_dir: Path) -> str:
    rel_parts = js_file.relative_to(js_dir).parts
    if js_file.name == "mobile.js" or (len(rel_parts) > 1 and rel_parts[0] == "mobile"):
        return "mobile"
    if js_file.name == "status.js" or (len(rel_parts) > 1 and rel_parts[0] == "status"):
        return "status"
    return "index"


def audit_js_contracts(root: Path = ROOT, fui_public: Path = FUI_PUBLIC):
    """Catch broken cross-module JS calls (like voice.isTtsEnabled), missing HTML IDs, and bad /api/ paths."""
    js_dir = fui_public / "js"
    app_src = (js_dir / "app.js").read_text(encoding="utf-8")

    factory_methods: dict[str, set[str]] = {}
    for js_file in sorted(js_dir.glob("*.js")):
        src = js_file.read_text(encoding="utf-8")
        for match in re.finditer(r"export\s+function\s+(create\w+)\s*\(", src):
            fname = match.group(1)
            p_idx = match.end()
            p_depth = 1
            while p_idx < len(src) and p_depth > 0:
                if src[p_idx] == "(":
                    p_depth += 1
                elif src[p_idx] == ")":
                    p_depth -= 1
                p_idx += 1
            brace_open = src.find("{", p_idx)
            if brace_open == -1:
                continue
            b_idx = brace_open + 1
            b_depth = 1
            while b_idx < len(src) and b_depth > 0:
                ch = src[b_idx]
                if ch == "{":
                    b_depth += 1
                elif ch == "}":
                    b_depth -= 1
                b_idx += 1
            body = src[brace_open:b_idx]
            ret_matches = list(re.finditer(r"\n  return\s*\{", body))
            if not ret_matches:
                ret_matches = list(re.finditer(r"return\s*\{", body))
            if not ret_matches:
                continue
            ret_start = ret_matches[-1].end()
            depth = 1
            idx = ret_start
            while idx < len(body) and depth > 0:
                ch = body[idx]
                if ch == "{":
                    depth += 1
                elif ch == "}":
                    depth -= 1
                idx += 1
            obj_text = body[ret_start: idx - 1]
            keys: set[str] = set()
            d = 0
            for line in obj_text.splitlines():
                stripped = line.strip()
                if d == 0 and stripped and not stripped.startswith("//") and not stripped.startswith("/*"):
                    if stripped.startswith("..."):
                        keys.add(stripped.split(",")[0].strip())
                    else:
                        m = re.match(r"^(?:async\s+)?(?:get\s+|set\s+)?([A-Za-z_$][\w$]*)\s*(?:[:,(}]|$)", stripped)
                        if m:
                            keys.add(m.group(1))
                clean_line = re.sub(r"//.*", "", line)
                d += clean_line.count("{") - clean_line.count("}")
            factory_methods[fname] = keys

    if "createDuplexVoice" in factory_methods and "createVoiceEngine" in factory_methods:
        factory_methods["createDuplexVoice"] |= factory_methods["createVoiceEngine"]

    bindings: dict[str, str] = {}
    for m in re.finditer(r"(?:const|let)?\s*([a-zA-Z_$][\w$]*)\s*=\s*(create\w+)\s*\(", app_src):
        var_name, factory_name = m.group(1), m.group(2)
        if factory_name in factory_methods:
            bindings[var_name] = factory_name
    bindings_by_canonical = {
        **bindings,
        "voice": "createDuplexVoice",
        "voiceOutput": "createVoiceEngine",
    }

    bad_calls = []
    for var_name, factory_name in bindings.items():
        allowed = factory_methods[factory_name]
        for m in re.finditer(rf"\b{re.escape(var_name)}\??\.([A-Za-z_$][\w$]*)\s*\(", app_src):
            method = m.group(1)
            if method not in allowed:
                line_no = app_src[: m.start()].count("\n") + 1
                bad_calls.append(f"app.js:{line_no} calls {var_name}.{method}() not exported by {factory_name}")
    cross_checked = len(bindings)
    for js_file in sorted(js_dir.glob("*.js")):
        if js_file.name == "app.js":
            continue
        src = js_file.read_text(encoding="utf-8")
        for m_sig in re.finditer(r"export\s+function\s+create\w+\s*\([^{]*\{([^}]+)\}", src):
            params = {tok.strip().split("=")[0].split(":")[0].strip() for tok in m_sig.group(1).split(",")}
            for p in params:
                factory_name = bindings_by_canonical.get(p)
                if not factory_name or factory_name not in factory_methods:
                    continue
                cross_checked += 1
                allowed = factory_methods[factory_name]
                for mc in re.finditer(rf"(?<![.\w$]){re.escape(p)}\??\.([A-Za-z_$][\w$]*)\s*\(", src):
                    method = mc.group(1)
                    if method not in allowed:
                        line_no = src[: mc.start()].count("\n") + 1
                        bad_calls.append(f"{js_file.name}:{line_no} calls {p}.{method}() not exported by {factory_name}")

    if bad_calls:
        raise RuntimeError("JS cross-module call mismatch:\n  " + "\n  ".join(bad_calls))

    index_html = (fui_public / "index.html").read_text(encoding="utf-8")
    mobile_html = (fui_public / "mobile.html").read_text(encoding="utf-8") if (fui_public / "mobile.html").is_file() else ""
    status_html = (fui_public / "status.html").read_text(encoding="utf-8") if (fui_public / "status.html").is_file() else ""
    dyn_by_scope: dict[str, set[str]] = {"index": set(), "mobile": set(), "status": set()}
    for jf in sorted(js_dir.rglob("*.js")):
        sc = _js_dom_scope(jf, js_dir)
        dyn_by_scope[sc].update(re.findall(r'\bid=["\']([a-zA-Z0-9_-]+)["\']', jf.read_text(encoding="utf-8")))
    html_ids_by_scope = {
        "index": set(re.findall(r'\bid=["\']([^"\']+)["\']', index_html)) | dyn_by_scope["index"],
        "mobile": set(re.findall(r'\bid=["\']([^"\']+)["\']', mobile_html)) | dyn_by_scope["mobile"],
        "status": set(re.findall(r'\bid=["\']([^"\']+)["\']', status_html)) | dyn_by_scope["status"],
    }

    optional_dom_ids = {"set-badge-model-file", "set-badge-model-btn"}
    missing_ids = []
    for js_file in sorted(js_dir.rglob("*.js")):
        scope = _js_dom_scope(js_file, js_dir)
        known_ids = html_ids_by_scope[scope]
        src = js_file.read_text(encoding="utf-8")
        for m in re.finditer(r"document\.getElementById\(\s*['\"]([a-zA-Z0-9_-]+)['\"]\s*\)", src):
            dom_id = m.group(1)
            if dom_id not in known_ids and dom_id not in optional_dom_ids:
                line_no = src[: m.start()].count("\n") + 1
                missing_ids.append(f"{js_file.relative_to(js_dir).as_posix()}:{line_no} references unknown DOM id #{dom_id}")
    we2_dir = root / "fui-we2"
    we2_js_dir = we2_dir / "js"
    if we2_js_dir.is_dir():
        we2_ids: set[str] = set()
        for hf in we2_dir.glob("*.html"):
            we2_ids.update(re.findall(r'\bid=["\']([^"\']+)["\']', hf.read_text(encoding="utf-8")))
        for jf in sorted(we2_js_dir.rglob("*.js")):
            jtxt = jf.read_text(encoding="utf-8")
            we2_ids.update(re.findall(r'\bid=["\']([a-zA-Z0-9_-]+)["\']', jtxt))
            we2_ids.update(re.findall(r'\.id\s*=\s*["\']([a-zA-Z0-9_-]+)["\']', jtxt))
        for jf in sorted(we2_js_dir.rglob("*.js")):
            src = jf.read_text(encoding="utf-8")
            for m in re.finditer(r"(?:document|doc)\.getElementById\(\s*['\"]([a-zA-Z0-9_-]+)['\"]\s*\)", src):
                dom_id = m.group(1)
                if dom_id not in we2_ids:
                    line_no = src[: m.start()].count("\n") + 1
                    missing_ids.append(f"fui-we2/{jf.relative_to(we2_js_dir).as_posix()}:{line_no} references unknown DOM id #{dom_id}")
    if missing_ids:
        raise RuntimeError("Missing HTML DOM IDs:\n  " + "\n  ".join(missing_ids))

    route_paths = [
        root / p for p in ("serve.py", "console_settings.py") if (root / p).is_file()
    ] + sorted(root.glob("*_routes.py"))
    route_regexes: list[re.Pattern[str]] = []
    for rp in route_paths:
        rsrc = rp.read_text(encoding="utf-8")
        vars_map = dict(re.findall(r"^\s*([a-zA-Z_]\w*)\s*=\s*['\"](/api[^'\"]*)['\"]", rsrc, re.M))
        for m_rt in re.finditer(r"web\.(?:get|post|put|delete|patch)\(\s*(?:([a-zA-Z_]\w*)\s*\+\s*)?r?['\"]([^'\"]+)['\"]", rsrc):
            prefix_var, raw_pat = m_rt.group(1), m_rt.group(2)
            full_pat = (vars_map.get(prefix_var, "") + raw_pat) if prefix_var else raw_pat
            if not full_pat.startswith("/api/"):
                continue
            rx_parts = ["^"]
            pos = 0
            while pos < len(full_pat):
                open_idx = full_pat.find("{", pos)
                if open_idx < 0:
                    rx_parts.append(re.escape(full_pat[pos:]))
                    break
                rx_parts.append(re.escape(full_pat[pos:open_idx]))
                depth = 1
                end_idx = open_idx + 1
                while end_idx < len(full_pat) and depth > 0:
                    if full_pat[end_idx] == "{":
                        depth += 1
                    elif full_pat[end_idx] == "}":
                        depth -= 1
                    end_idx += 1
                placeholder = full_pat[open_idx + 1: end_idx - 1]
                inner = placeholder.split(":", 1)[1] if ":" in placeholder else "[^/]+"
                rx_parts.append(f"(?:{inner})")
                pos = end_idx
            rx_parts.append("$")
            route_regexes.append(re.compile("".join(rx_parts)))

    base_prefixes = {"/api/console-settings"}
    missing_routes = []
    scan_sources = [(jf.relative_to(js_dir).as_posix(), jf.read_text(encoding="utf-8")) for jf in sorted(js_dir.rglob("*.js"))]
    if we2_js_dir.is_dir():
        scan_sources.extend(
            (f"fui-we2/{jf.relative_to(we2_js_dir).as_posix()}", jf.read_text(encoding="utf-8"))
            for jf in sorted(we2_js_dir.rglob("*.js"))
        )
    if (fui_public / "sw.js").is_file():
        scan_sources.append(("sw.js", (fui_public / "sw.js").read_text(encoding="utf-8")))
    if status_html:
        scan_sources.append(("status.html", status_html))
    for src_name, src in scan_sources:
        for m in re.finditer(r"['\"`](/api/[a-zA-Z0-9/_-]+)['\"`]", src):
            ep = m.group(1)
            if ep.endswith("/") or ep in base_prefixes:
                continue
            if any(rx.match(ep) for rx in route_regexes):
                continue
            line_no = src[: m.start()].count("\n") + 1
            missing_routes.append(f"{src_name}:{line_no} calls unknown API route {ep}")
        for m in re.finditer(r"`(/api/[^`]*\$\{[^`]+)`", src):
            raw_tpl = re.sub(r"([A-Za-z0-9])\$\{[^}]+\}$", r"\1", m.group(1).split("?", 1)[0])
            if raw_tpl == "/api/${verb}":
                sample = "/api/message"
            elif "/api/wake/" in raw_tpl:
                sample = "/api/wake/activate"
            elif "/api/auth/users/" in raw_tpl:
                sample = re.sub(r"\$\{[^}]+\}", "AB12", raw_tpl)
            elif "/elicitations/" in raw_tpl:
                sample = re.sub(r"\$\{[^}]+\}", "elicit-abcd1234", raw_tpl)
            elif "/hermes-bridge/proposals/" in raw_tpl:
                sample = re.sub(r"\$\{[^}]+\}$", "approve", raw_tpl)
                sample = re.sub(r"\$\{[^}]+\}", "123", sample)
            elif any(tok in raw_tpl for tok in ("/notes/", "/alerts/", "/skills/", "/watchers/", "/lessons/", "/beliefs/", "/sag/folders/", "/heartbeat/rules/", "/voiceprint/samples/")):
                sample = re.sub(r"\$\{[^}]+\}", "123", raw_tpl)
            else:
                sample = re.sub(r"\$\{[^}]+\}", "sample", raw_tpl)
            hex_sample = re.sub(r"\$\{[^}]+\}", "0123456789abcdef" * 2, raw_tpl)
            if any(rx.match(sample) or rx.match(hex_sample) for rx in route_regexes):
                continue
            line_no = src[: m.start()].count("\n") + 1
            missing_routes.append(f"{src_name}:{line_no} calls unknown template API route {m.group(1)}")
    if missing_routes:
        raise RuntimeError("Unknown /api/* routes:\n  " + "\n  ".join(missing_routes))

    return {
        "factories_checked": cross_checked,
        "html_ids_indexed": sum(len(v) for v in html_ids_by_scope.values()),
        "routes_compiled": len(route_regexes),
        "bad_calls": 0,
        "missing_ids": 0,
        "missing_routes": 0,
    }


def check_i18n_parity():
    script = (
        "import { MESSAGES } from './fui/public/js/i18n.js';"
        "import { DICT as WE2_DICT } from './fui-we2/js/i18n-we2.js';"
        "const en = Object.keys(MESSAGES.en).sort();"
        "const zh = Object.keys(MESSAGES['zh-CN']).sort();"
        "const missZh = en.filter(k => !(k in MESSAGES['zh-CN']));"
        "const missEn = zh.filter(k => !(k in MESSAGES.en));"
        "const we2En = Object.keys(WE2_DICT.en).sort();"
        "const we2Zh = Object.keys(WE2_DICT['zh-CN']).sort();"
        "const we2MissZh = we2En.filter(k => !(k in WE2_DICT['zh-CN']));"
        "const we2MissEn = we2Zh.filter(k => !(k in WE2_DICT.en));"
        "console.log(JSON.stringify({ en: en.length, zh: zh.length, missZh, missEn, we2En: we2En.length, we2Zh: we2Zh.length, we2MissZh, we2MissEn }));"
        "if (missZh.length || missEn.length || we2MissZh.length || we2MissEn.length) process.exit(2);"
    )
    res = run_cmd(["node", "--input-type=module", "-e", script], label="i18n EN/ZH parity (WE1+WE2)")
    return json.loads(res["tail"])


audit_i18n = check_i18n_parity


def _find_oxlint_bin(root: Path = ROOT) -> str | None:
    exe = shutil.which("oxlint")
    if exe:
        return exe
    names = ("oxlint.cmd", "oxlint.exe", "oxlint") if os.name == "nt" else ("oxlint",)
    for base in (root / "node_modules" / ".bin", root.parent / "node_modules" / ".bin"):
        for n in names:
            cand = base / n
            if cand.is_file():
                return str(cand)
    local_app = os.environ.get("LOCALAPPDATA")
    npx_root = Path(local_app) / "npm-cache" / "_npx" if local_app else Path.home() / ".npm" / "_npx"
    if npx_root.is_dir():
        for n in names:
            hits = sorted(npx_root.glob(f"*/node_modules/.bin/{n}"), key=lambda p: p.stat().st_mtime, reverse=True)
            if hits:
                return str(hits[0])
    return None


def audit_js_undef(root: Path = ROOT) -> dict:
    """Run offline oxlint AST scope check (no-undef, no-const-assign, no-dupe-keys, import/named)."""
    ox_bin = _find_oxlint_bin(root)
    if not ox_bin:
        return {"skipped": True, "reason": "oxlint not cached"}
    targets = [str(root / rel) for rel in ("fui-core", "fui-we2/js", "fui/public/js") if (root / rel).is_dir()]
    if not targets:
        return {"skipped": True, "reason": "no JS roots"}
    cfg = root / ".oxlintrc.json"
    cmd = [ox_bin, *(("-c", str(cfg)) if cfg.is_file() else ()), "-A", "all", "-D", "no-undef", "-D", "no-const-assign",
           "-D", "no-dupe-keys", "--import-plugin", "-D", "import/named", *targets]
    proc = subprocess.run(cmd, cwd=str(root), capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=30)
    out = (proc.stdout + "\n" + proc.stderr).strip()
    if proc.returncode != 0:
        raise RuntimeError(f"JS scope/undef audit failed:\n{out}")
    m = re.search(r"on\s+(\d+)\s+files", out)
    return {"skipped": False, "files_checked": int(m.group(1)) if m else 0, "errors": 0, "bin": Path(ox_bin).name}


def audit_active_verifier_count(root: Path = ROOT) -> int:
    count = sum(path.is_file() for path in root.glob("verify_*.py"))
    if count > MAX_ACTIVE_VERIFIERS:
        raise RuntimeError(f"Active verification scripts: {count} > {MAX_ACTIVE_VERIFIERS}")
    return count


def run_stage_static():
    print("\n=== STAGE 1: STATIC & CROSS-MODULE CONTRACT AUDIT ===")
    results = {}

    count = audit_active_verifier_count()
    results["active_verifiers"] = count
    print(f"  [PASS] Active verification scripts ({count}/{MAX_ACTIVE_VERIFIERS})")

    py_files = collect_core_py_files()
    for pf in py_files:
        py_compile.compile(str(pf), doraise=True)
    results["py_compile"] = f"{len(py_files)} files OK"
    print(f"  [PASS] py_compile ({len(py_files)} core Python files)")

    we2_js_dir = ROOT / "fui-we2" / "js"
    js_files = (
        sorted((FUI_PUBLIC / "js").rglob("*.js"))
        + ([FUI_PUBLIC / "sw.js"] if (FUI_PUBLIC / "sw.js").is_file() else [])
        + (sorted(FUI_CORE.rglob("*.js")) if FUI_CORE.is_dir() else [])
        + (sorted(we2_js_dir.rglob("*.js")) if we2_js_dir.is_dir() else [])
        + sorted((ROOT / "static").glob("*.js"))
    )
    for jf in js_files:
        run_cmd(["node", "--check", str(jf)], label=f"node --check {jf.name}")
    results["node_check"] = f"{len(js_files)} JS files OK"
    print(f"  [PASS] node --check ({len(js_files)} JS files incl. WE2)")

    i18n_info = check_i18n_parity()
    results["i18n"] = i18n_info
    print(f"  [PASS] i18n parity (WE1 EN={i18n_info['en']}/ZH={i18n_info['zh']}, WE2 EN={i18n_info['we2En']}/ZH={i18n_info['we2Zh']}, diff=0)")

    arch_info = audit_python_architecture()
    results["python_arch"] = arch_info
    print(
        f"  [PASS] Python architecture ({arch_info['py_files_checked']} files, "
        f"{arch_info['leaf_modules_checked']} leaf zero-brain, {arch_info['line_limits_checked']} line limits OK)"
    )

    esm_info = audit_js_esm_hygiene()
    results["js_esm"] = esm_info
    print(
        f"  [PASS] JS ESM hygiene ({esm_info['js_files_checked']} files, "
        f"{esm_info['imports_checked']} imports, 0 cycles/eval)"
    )

    undef_info = audit_js_undef()
    results["js_undef"] = undef_info
    if undef_info.get("skipped"):
        print(f"  [SKIP] JS scope/undef ({undef_info.get('reason')})")
    else:
        print(f"  [PASS] JS scope/undef ({undef_info['files_checked']} files, 0 undef/dupe-keys/bad-imports)")

    contract_info = audit_js_contracts()
    results["js_contracts"] = contract_info
    print(f"  [PASS] JS contracts ({contract_info['factories_checked']} controllers, {contract_info['html_ids_indexed']} DOM IDs, 0 broken calls/routes)")

    if not FUI_LINT.is_file():
        raise RuntimeError(f"Required fui_lint.py not found at {FUI_LINT}")
    lint_proc = subprocess.run(
        [sys.executable, str(FUI_LINT), str(FUI_PUBLIC)],
        cwd=str(ROOT), capture_output=True, text=True, encoding="utf-8", errors="replace",
    )
    lint_out = (lint_proc.stdout + "\n" + lint_proc.stderr).strip()
    if lint_proc.returncode != 0 or not re.search(r"0 blocker\s*[·•]\s*0 major\s*[·•]\s*0 minor", lint_out):
        raise RuntimeError(f"fui_lint failed or non-zero findings:\n{lint_out}")
    results["fui_lint"] = lint_out.splitlines()[-1]
    print(f"  [PASS] fui_lint ({results['fui_lint']})")

    from brain.registry import ALL_TOOL_SPECS, TOOL_DISPLAY_NAMES
    import runtime_log
    spec_names = {s.name for s in ALL_TOOL_SPECS}
    if set(TOOL_DISPLAY_NAMES) != spec_names or not all(runtime_log.TOOLS.get(k) == v for k, v in TOOL_DISPLAY_NAMES.items()):
        raise RuntimeError(
            f"Tool display map drift: missing_in_display={spec_names - set(TOOL_DISPLAY_NAMES)}, "
            f"extra={set(TOOL_DISPLAY_NAMES) - spec_names}"
        )
    results["tool_sync"] = f"{len(spec_names)} tools synced"
    print(f"  [PASS] ToolSpec/TOOL_DISPLAY_NAMES/runtime_log sync ({len(spec_names)} tools)")

    r_model = run_cmd([sys.executable, "check_model_release.py", "--local-only"], label="check_model_release")
    results["model_release"] = r_model["tail"] or "PASS"
    print("  [PASS] check_model_release (h50-oled-qa-v5c intact)")
    return results


if __name__ == "__main__":
    run_stage_static()
