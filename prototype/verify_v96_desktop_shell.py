"""Deterministic verification suite for MOSS v9.6 Tauri v2 Native Desktop Shell.

Runs cleanly even when `rustc` / `cargo` are not installed on the local machine:
  1. Manifest, config, CI workflow & build script validation (Cargo.toml via tomllib,
     tauri.conf.json, capabilities/default.json, Info.plist, package.json,
     .github/workflows/release-desktop.yml, build-win.ps1, build-unix.sh, release_gate.py).
  2. Rust source syntax-hygiene & contract checks (balanced delimiters across
     main.rs, lib.rs, backend.rs, tray.rs, build.rs + required IPC/sidecar symbols)
     and binary icon magic-byte verification (PNG / ICO / ICNS).
  3. Bootloader splash (`desktop-shell/ui/index.html`) FUI lint (`0 blocker / 0 major / 0 minor`).
  4. `desktop-bridge.js` node --check, zero bare DOM query gate, i18n parity, and
     isolated Node ESM mock tests (browser mode keeps #win-controls hidden; Tauri
     mode reveals #win-controls and dispatches `moss_window_action` & tray events).
"""

from __future__ import annotations

import json
import os
from pathlib import Path
import plistlib
import re
import subprocess
import sys
import tempfile
import tomllib
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent
AGENT_LAB_ROOT = ROOT.parent
DESKTOP_ROOT = AGENT_LAB_ROOT / "desktop-shell"
TAURI_ROOT = DESKTOP_ROOT / "src-tauri"

if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import gate_static_audit  # noqa: E402


def _check(cond: bool, msg: str) -> None:
    if not cond:
        raise AssertionError(f"CHECK FAILED: {msg}")


def _parse_semver(raw: object, label: str) -> tuple[int, int, int]:
    _check(isinstance(raw, str) and bool(re.fullmatch(r"\d+\.\d+\.\d+", raw)), f"Invalid semver for {label}: {raw!r}")
    parts = tuple(int(tok) for tok in str(raw).split("."))
    _check(parts >= (9, 6, 0), f"Semver regression for {label}: {raw!r} < 9.6.0")
    return parts  # type: ignore[return-value]


def _check_rust_balanced_delimiters(src: str, filename: str) -> None:
    """Verify balanced {}, (), [] in Rust source while ignoring comments, strings, and lifetimes."""
    stack: list[tuple[str, int]] = []
    pairs = {"{": "}", "(": ")", "[": "]"}
    closing = {"}": "{", ")": "(", "]": "["}
    n = len(src)
    i = 0
    line = 1
    while i < n:
        ch = src[i]
        nxt = src[i + 1] if i + 1 < n else ""
        if ch == "\n":
            line += 1
            i += 1
            continue
        # Line comment
        if ch == "/" and nxt == "/":
            while i < n and src[i] != "\n":
                i += 1
            continue
        # Nested block comment (Rust supports nested /* ... */)
        if ch == "/" and nxt == "*":
            depth = 1
            i += 2
            while i < n and depth > 0:
                if src[i] == "\n":
                    line += 1
                if src[i] == "/" and i + 1 < n and src[i + 1] == "*":
                    depth += 1
                    i += 2
                elif src[i] == "*" and i + 1 < n and src[i + 1] == "/":
                    depth -= 1
                    i += 2
                else:
                    i += 1
            _check(depth == 0, f"{filename}:{line}: unclosed block comment")
            continue
        # Raw string literal: r"..." or r#"..."#
        if ch == "r" and (nxt == '"' or nxt == "#"):
            j = i + 1
            hashes = 0
            while j < n and src[j] == "#":
                hashes += 1
                j += 1
            if j < n and src[j] == '"':
                i = j + 1
                end_seq = '"' + ("#" * hashes)
                end_idx = src.find(end_seq, i)
                _check(end_idx != -1, f"{filename}:{line}: unclosed raw string literal")
                line += src[i:end_idx].count("\n")
                i = end_idx + len(end_seq)
                continue
        # Byte/normal string literal
        if ch == '"':
            i += 1
            closed = False
            while i < n:
                sc = src[i]
                if sc == "\n":
                    line += 1
                if sc == "\\":
                    i += 2
                    continue
                if sc == '"':
                    closed = True
                    i += 1
                    break
                i += 1
            _check(closed, f"{filename}:{line}: unclosed string literal")
            continue
        # Char literal (distinguish from Rust lifetimes like &'a or 'static)
        if ch == "'":
            if i + 1 < n and src[i + 1] == "\\":
                end_tick = src.find("'", i + 2)
                if end_tick != -1 and end_tick - i <= 12 and "\n" not in src[i:end_tick]:
                    i = end_tick + 1
                    continue
            elif i + 2 < n and src[i + 2] == "'" and src[i + 1] != "\n":
                i += 3
                continue
            # Otherwise it is a Rust lifetime token ('a, 'static, '_)
            i += 1
            continue

        if ch in pairs:
            stack.append((ch, line))
        elif ch in closing:
            _check(bool(stack), f"{filename}:{line}: unexpected closing {ch!r}")
            top, top_line = stack.pop()
            _check(pairs[top] == ch, f"{filename}:{line}: mismatched {top!r} (line {top_line}) vs {ch!r}")
        i += 1
    _check(not stack, f"{filename}: unclosed delimiters at EOF: {stack}")


def test_manifests_and_ci() -> None:
    # 1. Cargo.toml
    cargo_path = TAURI_ROOT / "Cargo.toml"
    _check(cargo_path.is_file(), f"Missing {cargo_path}")
    cargo = tomllib.loads(cargo_path.read_text(encoding="utf-8"))
    pkg = cargo.get("package", {})
    _check(pkg.get("name") == "moss_550w_desktop", f"Unexpected Cargo package.name: {pkg.get('name')}")
    cargo_ver = _parse_semver(pkg.get("version"), "Cargo.toml package.version")
    _check(pkg.get("edition") == "2021", f"Unexpected Cargo edition: {pkg.get('edition')}")

    deps = cargo.get("dependencies", {})
    tauri_dep = deps.get("tauri")
    _check(isinstance(tauri_dep, dict), f"Expected table for tauri dependency: {tauri_dep}")
    _check(str(tauri_dep.get("version", "")).startswith("2"), f"Expected Tauri v2, got: {tauri_dep}")
    feats = set(tauri_dep.get("features", []))
    _check("tray-icon" in feats, f"Cargo.toml missing tauri feature 'tray-icon': {feats}")
    for req_dep in ("tauri-plugin-global-shortcut", "tauri-plugin-single-instance", "serde", "serde_json", "reqwest"):
        _check(req_dep in deps, f"Cargo.toml missing dependency {req_dep!r}")
    _check("tauri-build" in cargo.get("build-dependencies", {}), "Cargo.toml missing tauri-build")
    win_deps = cargo.get("target", {}).get("cfg(windows)", {}).get("dependencies", {})
    lock = tomllib.loads((TAURI_ROOT / "Cargo.lock").read_text(encoding="utf-8"))
    for name in ("webview2-com", "windows"):
        pinned = str(win_deps.get(name, ""))
        locked = {entry["version"] for entry in lock.get("package", []) if entry.get("name") == name}
        _check(pinned.startswith("=") and pinned[1:] in locked,
               f"Windows dependency {name} must pin its locked version: {pinned}, {locked}")

    # 2. tauri.conf.json
    conf_path = TAURI_ROOT / "tauri.conf.json"
    _check(conf_path.is_file(), f"Missing {conf_path}")
    conf = json.loads(conf_path.read_text(encoding="utf-8"))
    _check(conf.get("productName") == "MOSS 550W", f"Bad productName: {conf.get('productName')}")
    conf_ver = _parse_semver(conf.get("version"), "tauri.conf.json version")
    _check(conf.get("identifier") == "ai.moss550w.desktop", f"Bad identifier: {conf.get('identifier')}")
    _check((conf.get("build") or {}).get("frontendDist") == "../ui", f"Bad frontendDist: {conf.get('build')}")

    windows = (conf.get("app") or {}).get("windows") or []
    _check(len(windows) >= 1, "tauri.conf.json missing app.windows[0]")
    main_win = windows[0]
    _check(main_win.get("label") == "main", f"Expected main window label='main': {main_win}")
    _check(main_win.get("backgroundColor") == "#010305", f"Expected backgroundColor='#010305': {main_win}")
    _check(main_win.get("decorations") is False, f"Expected decorations=False: {main_win}")

    bundle = conf.get("bundle") or {}
    _check(bundle.get("active") is True, f"Expected bundle.active=True: {bundle}")
    _check(bundle.get("targets") == "all", f"Expected bundle.targets='all': {bundle}")
    _check(bool(bundle.get("icon")), "tauri.conf.json missing bundle.icon list")

    # 3. capabilities/default.json
    cap_path = TAURI_ROOT / "capabilities" / "default.json"
    _check(cap_path.is_file(), f"Missing {cap_path}")
    cap = json.loads(cap_path.read_text(encoding="utf-8"))
    _check("main" in (cap.get("windows") or []), f"capabilities missing 'main' window: {cap}")
    remote_urls = (cap.get("remote") or {}).get("urls") or []
    _check(
        any("127.0.0.1:18221" in str(u) for u in remote_urls),
        f"capabilities missing 127.0.0.1:18221 remote URL: {remote_urls}",
    )
    perms = set(cap.get("permissions") or [])
    for req_perm in (
        "core:default",
        "core:window:allow-minimize",
        "core:window:allow-toggle-maximize",
        "core:window:allow-start-dragging",
        "core:event:default",
        "allow-moss-backend-status",
        "allow-moss-restart-backend",
        "allow-moss-window-action",
        "allow-moss-open-logs-dir",
        "allow-moss-quit-app",
    ):
        _check(req_perm in perms, f"capabilities missing permission {req_perm!r}")

    # 4. Info.plist
    plist_path = TAURI_ROOT / "Info.plist"
    _check(plist_path.is_file(), f"Missing {plist_path}")
    plist_data = plistlib.loads(plist_path.read_bytes())
    _check(bool(plist_data.get("NSMicrophoneUsageDescription")), "Info.plist missing NSMicrophoneUsageDescription")
    _check(bool(plist_data.get("NSCameraUsageDescription")), "Info.plist missing NSCameraUsageDescription")

    # 5. package.json & .gitignore & .gitattributes & local build scripts & README
    pkg_json_path = DESKTOP_ROOT / "package.json"
    _check(pkg_json_path.is_file(), f"Missing {pkg_json_path}")
    pkg_json = json.loads(pkg_json_path.read_text(encoding="utf-8"))
    _check(pkg_json.get("name") == "moss-550w-desktop", f"Bad package.json name: {pkg_json.get('name')}")
    pkg_ver = _parse_semver(pkg_json.get("version"), "package.json version")
    _check(
        cargo_ver == conf_ver == pkg_ver,
        f"Desktop shell 3-file version mismatch: Cargo.toml={pkg.get('version')}, "
        f"tauri.conf.json={conf.get('version')}, package.json={pkg_json.get('version')}",
    )
    _check(pkg_json.get("private") is True, "package.json must set private: true")
    _check("@tauri-apps/cli" in (pkg_json.get("devDependencies") or {}), "package.json missing @tauri-apps/cli")
    scripts = pkg_json.get("scripts") or {}
    for s_key in ("dev", "build", "build:win", "build:mac", "build:linux", "icons"):
        _check(s_key in scripts, f"package.json missing script {s_key!r}")
    _check("appimage,deb,rpm" in str(scripts.get("build:linux", "")), f"package.json build:linux missing appimage,deb,rpm: {scripts.get('build:linux')}")

    gitignore_txt = (DESKTOP_ROOT / ".gitignore").read_text(encoding="utf-8")
    for ig in ("node_modules/", "src-tauri/target/", "src-tauri/gen/", "src-tauri/permissions/autogenerated/"):
        _check(ig in gitignore_txt, f"desktop-shell/.gitignore missing {ig!r}")

    gitattr_path = DESKTOP_ROOT / ".gitattributes"
    _check(gitattr_path.is_file(), f"Missing {gitattr_path}")
    gitattr_bytes = gitattr_path.read_bytes()
    _check(b"\r" not in gitattr_bytes, "desktop-shell/.gitattributes must use LF endings")
    _check("*.sh text eol=lf" in gitattr_bytes.decode("utf-8"), "desktop-shell/.gitattributes missing *.sh text eol=lf")

    ps1_txt = (DESKTOP_ROOT / "scripts" / "build-win.ps1").read_text(encoding="utf-8")
    _check("winget install -e --id Rustlang.Rustup" in ps1_txt, "build-win.ps1 missing Rustup install command")
    _check("build:win" in ps1_txt, "build-win.ps1 missing build:win invocation")

    sh_bytes = (DESKTOP_ROOT / "scripts" / "build-unix.sh").read_bytes()
    _check(b"\r" not in sh_bytes, "desktop-shell/scripts/build-unix.sh must use LF line endings (no CR)")
    sh_txt = sh_bytes.decode("utf-8")
    _check("build:mac" in sh_txt and "build:linux" in sh_txt, "build-unix.sh missing build:mac / build:linux")
    _check("*.rpm" in sh_txt, "build-unix.sh missing *.rpm artifact listing")

    readme_txt = (DESKTOP_ROOT / "README.md").read_text(encoding="utf-8")
    _check("Alt+Shift+M" in readme_txt and "release-desktop.yml" in readme_txt, "README.md missing core instructions")
    _check(".rpm" in readme_txt, "README.md missing Linux .rpm instructions")

    # 6. GitHub Actions workflow
    wf_path = AGENT_LAB_ROOT / ".github" / "workflows" / "release-desktop.yml"
    _check(wf_path.is_file(), f"Missing {wf_path}")
    wf_txt = wf_path.read_text(encoding="utf-8")
    try:
        import yaml  # type: ignore

        wf_parsed = yaml.safe_load(wf_txt)
        _check(isinstance(wf_parsed, dict) and "jobs" in wf_parsed, "Invalid YAML structure in release-desktop.yml")
    except ImportError:
        pass
    for token in (
        "windows-latest",
        "macos-latest",
        "ubuntu-22.04",
        "tauri-apps/tauri-action@v0",
        "projectPath: desktop-shell",
        "libwebkit2gtk-4.1-dev",
        "libappindicator3-dev",
        "nsis,msi",
        "dmg,app",
        "appimage,deb,rpm",
        "includeUpdaterJson: false",
    ):
        _check(token in wf_txt, f"release-desktop.yml missing {token!r}")

    # 7. release_gate.py wiring
    gate_src = (ROOT / "release_gate.py").read_text(encoding="utf-8")
    _check("verify_v96_desktop_shell.py" in gate_src, "release_gate.py Stage 2 missing verify_v96_desktop_shell.py")


def test_rust_sources_and_icons() -> None:
    rust_files = {
        "build.rs": TAURI_ROOT / "build.rs",
        "main.rs": TAURI_ROOT / "src" / "main.rs",
        "lib.rs": TAURI_ROOT / "src" / "lib.rs",
        "backend.rs": TAURI_ROOT / "src" / "backend.rs",
        "tray.rs": TAURI_ROOT / "src" / "tray.rs",
    }
    sources: dict[str, str] = {}
    for name, path in rust_files.items():
        _check(path.is_file(), f"Missing Rust source {path}")
        src = path.read_text(encoding="utf-8")
        _check_rust_balanced_delimiters(src, name)
        sources[name] = src

    _check('windows_subsystem = "windows"' in sources["main.rs"], "main.rs missing windows_subsystem = 'windows'")
    _check("AppManifest" in sources["build.rs"], "build.rs missing tauri_build::AppManifest command registration")
    for cmd_name in (
        "moss_backend_status",
        "moss_restart_backend",
        "moss_window_action",
        "moss_open_logs_dir",
        "moss_quit_app",
    ):
        _check(cmd_name in sources["build.rs"], f"build.rs AppManifest missing {cmd_name!r}")
    combined = "\n".join(sources.values())
    for sym in (
        "no_proxy()",
        "CREATE_NO_WINDOW",
        "instance.json",
        "/api/shutdown",
        "/api/health/diagnostics",
        "X-MOSS-Instance-Token",
        "moss_backend_status",
        "moss_window_action",
        "moss-tray-action",
    ):
        _check(sym in combined, f"Rust sources missing required symbol/contract {sym!r}")

    backend = sources["backend.rs"]
    startup = backend.split("let spawned_pid = child.id();", 1)[1].split("pub fn restart", 1)[0]
    _check("owns_live_instance(launcher, health.pid)" in startup and "guard.owned_instance = Some(health)" in startup,
           "Desktop must prove launcher ownership before recording an owned backend")
    _check("process_parent(pid) == Some(launcher_pid)" in backend and "Process32FirstW(" in backend,
           "Desktop must recognize the actual child of the Windows Python launcher")
    shutdown = backend.split("pub fn shutdown_graceful", 1)[1].split("fn lock_inner", 1)[0]
    check_instance = shutdown.index("read_instance(&proto_dir).as_ref() == Some(&instance)")
    check_health = shutdown.index("authenticate_instance(&client, &base_url, &instance)")
    send_shutdown = shutdown.index("/api/shutdown")
    _check(check_instance < check_health < send_shutdown and 'json!({ "token": instance.token })' in shutdown,
           "Desktop must re-identify its exact recorded backend before graceful shutdown")

    icons_dir = TAURI_ROOT / "icons"
    expected_icons = {
        "32x32.png": b"\x89PNG\r\n\x1a\n",
        "128x128.png": b"\x89PNG\r\n\x1a\n",
        "128x128@2x.png": b"\x89PNG\r\n\x1a\n",
        "icon.png": b"\x89PNG\r\n\x1a\n",
        "icon.ico": b"\x00\x00\x01\x00",
        "icon.icns": b"icns",
    }
    for fname, magic in expected_icons.items():
        fpath = icons_dir / fname
        _check(fpath.is_file(), f"Missing icon binary {fpath}")
        raw = fpath.read_bytes()
        _check(len(raw) > 100, f"Icon binary unexpectedly tiny ({len(raw)} bytes): {fpath}")
        _check(raw.startswith(magic), f"Invalid magic bytes for {fpath}: {raw[:8]!r}")


def test_splash_fui_lint() -> None:
    splash_html = DESKTOP_ROOT / "ui" / "index.html"
    _check(splash_html.is_file(), f"Missing bootloader splash {splash_html}")
    _check(gate_static_audit.FUI_LINT.is_file(), f"Missing fui_lint.py at {gate_static_audit.FUI_LINT}")

    proc = subprocess.run(
        [sys.executable, str(gate_static_audit.FUI_LINT), str(splash_html)],
        cwd=str(ROOT),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    out = (proc.stdout + "\n" + proc.stderr).strip()
    _check(
        proc.returncode == 0 and bool(re.search(r"0 blocker\s*[·•]\s*0 major\s*[·•]\s*0 minor", out)),
        f"desktop-shell/ui/index.html failed fui_lint:\n{out}",
    )
    splash_src = splash_html.read_text(encoding="utf-8")
    _check("moss_backend_status" in splash_src, "Splash index.html missing moss_backend_status")
    _check("moss_window_action" in splash_src, "Splash index.html missing moss_window_action")


def test_desktop_bridge_and_fui_wiring() -> None:
    bridge_path = gate_static_audit.FUI_PUBLIC / "js" / "desktop-bridge.js"
    _check(bridge_path.is_file(), f"Missing {bridge_path}")
    bridge_src = bridge_path.read_text(encoding="utf-8")
    bridge_lines = len(bridge_src.splitlines())
    _check(bridge_lines <= 180, f"desktop-bridge.js exceeds 180L: {bridge_lines}L")

    # node --check
    chk = subprocess.run(["node", "--check", str(bridge_path)], capture_output=True, text=True, encoding="utf-8")
    _check(chk.returncode == 0, f"node --check failed for desktop-bridge.js:\n{chk.stderr}")

    # Zero bare DOM queries
    stripped = gate_static_audit._strip_js_comments_and_strings(bridge_src, strip_strings=True)
    _check(
        not re.search(r"\bdocument\.(?:getElementById|querySelector(?:All)?)\b", stripped),
        "desktop-bridge.js must have ZERO bare document.getElementById / querySelector calls",
    )

    # FUI index.html & i18n parity
    fui_html = (gate_static_audit.FUI_PUBLIC / "index.html").read_text(encoding="utf-8")
    _check(bool(re.search(r'<[^>]*id="win-controls"[^>]*\bhidden\b', fui_html)), "index.html #win-controls must be hidden by default")
    for dom_id in ("win-controls", "win-min-btn", "win-max-btn", "win-close-btn", "win-native-badge"):
        _check(f'id="{dom_id}"' in fui_html, f"index.html missing #{dom_id}")

    i18n_info = gate_static_audit.check_i18n_parity()
    _check(i18n_info["en"] == i18n_info["zh"] and not i18n_info["missZh"] and not i18n_info["missEn"], f"i18n parity failed: {i18n_info}")
    i18n_src = (gate_static_audit.FUI_PUBLIC / "js" / "i18n.js").read_text(encoding="utf-8")
    for k in ("window.minimize", "window.maximize", "window.close_tray", "window.native_badge"):
        _check(f"'{k}'" in i18n_src or f'"{k}"' in i18n_src, f"i18n.js missing key {k!r}")

    # Isolated Node ESM mock test: browser mode vs Tauri native mode
    node_test = r"""
import { pathToFileURL } from 'node:url';

function makeEl(id, hidden = false) {
  const listeners = new Map();
  const attrs = new Map();
  return {
    id,
    hidden,
    textContent: '',
    dataset: {},
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k) ?? null; },
    hasAttribute(k) { return attrs.has(k); },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = listeners.get(type) || [];
      listeners.set(type, arr.filter((f) => f !== fn));
    },
    async dispatch(type, ev = {}) {
      for (const fn of (listeners.get(type) || [])) {
        await fn({ target: this, preventDefault() {}, stopPropagation() {}, ...ev });
      }
    },
  };
}

const bridgeUrl = pathToFileURL(process.env.BRIDGE_PATH).href;
const { isNativeDesktop, createDesktopBridge } = await import(bridgeUrl);

// Case 1: Regular Browser Mode (no __TAURI_INTERNALS__)
const winBrowser = makeEl('window');
globalThis.window = {
  addEventListener: winBrowser.addEventListener.bind(winBrowser),
  removeEventListener: winBrowser.removeEventListener.bind(winBrowser),
};
if (isNativeDesktop()) throw new Error('Expected isNativeDesktop() === false in browser mode');
const bRoot = makeEl('root');
const bTopbar = makeEl('topbar');
const bControls = makeEl('win-controls', true);
const bBadge = makeEl('win-native-badge', true);
const bMin = makeEl('win-min-btn');
const bMax = makeEl('win-max-btn');
const bClose = makeEl('win-close-btn');
const bBridge = createDesktopBridge({
  rootEl: bRoot,
  topbarEl: bTopbar,
  controlsEl: bControls,
  badgeEl: bBadge,
  minBtn: bMin,
  maxBtn: bMax,
  closeBtn: bClose,
  onTrayAction: () => {},
});
if (bBridge.active !== false || bControls.hidden !== true || bBadge.hidden !== true) {
  throw new Error('Browser mode revealed controls or activated bridge unexpectedly');
}
bBridge.destroy();

// Case 2: Tauri Native Desktop Mode (__TAURI_INTERNALS__.invoke present)
const invoked = [];
const trayHandlers = new Map();
const winTauri = makeEl('window');
globalThis.window = {
  __TAURI_INTERNALS__: {
    invoke: async (cmd, payload) => {
      invoked.push({ cmd, payload });
      if (cmd === 'moss_window_state') {
        return { maximized: false, fullscreen: false, always_on_top: false };
      }
      return { ok: true };
    },
  },
  __TAURI__: {
    event: {
      listen: async (name, cb) => {
        trayHandlers.set(name, cb);
        return () => trayHandlers.delete(name);
      },
    },
  },
  addEventListener: winTauri.addEventListener.bind(winTauri),
  removeEventListener: winTauri.removeEventListener.bind(winTauri),
};
if (!isNativeDesktop()) throw new Error('Expected isNativeDesktop() === true with __TAURI_INTERNALS__');

const tRoot = makeEl('root');
const tTopbar = makeEl('topbar');
const tControls = makeEl('win-controls', true);
const tBadge = makeEl('win-native-badge', true);
const tMin = makeEl('win-min-btn');
const tMax = makeEl('win-max-btn');
const tClose = makeEl('win-close-btn');
const trayActions = [];
const tBridge = createDesktopBridge({
  rootEl: tRoot,
  topbarEl: tTopbar,
  controlsEl: tControls,
  badgeEl: tBadge,
  minBtn: tMin,
  maxBtn: tMax,
  closeBtn: tClose,
  onTrayAction: (act) => trayActions.push(act),
});

if (tBridge.active !== true || tControls.hidden !== false || tBadge.hidden !== false) {
  throw new Error('Tauri mode failed to reveal #win-controls / #win-native-badge');
}
if (tRoot.dataset.desktopShell !== 'tauri' || !tTopbar.hasAttribute('data-tauri-drag-region')) {
  throw new Error('Tauri mode failed to mark root dataset or topbar drag region');
}
await Promise.resolve();
if (tMax.textContent !== '□' || tMax.getAttribute('aria-pressed') !== 'false'
    || tRoot.dataset.windowMaximized !== 'false' || tRoot.dataset.windowPinned !== 'false') {
  throw new Error('Initial window chrome state did not sync');
}

const stateCb = trayHandlers.get('moss-window-state');
if (!stateCb) throw new Error('moss-window-state listener missing');
stateCb({ payload: { maximized: true, fullscreen: false, always_on_top: true } });
if (tMax.textContent !== '❐' || tMax.getAttribute('aria-pressed') !== 'true'
    || tRoot.dataset.windowMaximized !== 'true' || tRoot.dataset.windowPinned !== 'true') {
  throw new Error('Maximized/pinned window chrome state did not sync');
}

await tMin.dispatch('click');
await tMax.dispatch('click');
await tClose.dispatch('click');
const expectedActions = ['minimize', 'toggle_maximize', 'hide_to_tray'];
const gotActions = invoked.filter((x) => x.cmd === 'moss_window_action').map((x) => x.payload?.action);
if (JSON.stringify(gotActions) !== JSON.stringify(expectedActions)) {
  throw new Error(`Unexpected moss_window_action sequence: ${JSON.stringify(invoked)}`);
}

await winTauri.dispatch('keydown', { key: 'F11' });
await winTauri.dispatch('keydown', { key: 'r', ctrlKey: true });
await winTauri.dispatch('keydown', { key: 'F5' });
const shortcutActions = invoked.filter((x) => x.cmd === 'moss_window_action')
  .map((x) => x.payload?.action).slice(expectedActions.length);
if (JSON.stringify(shortcutActions) !== JSON.stringify(['toggle_fullscreen', 'reload', 'reload'])) {
  throw new Error(`Unexpected keyboard window actions: ${JSON.stringify(shortcutActions)}`);
}

const trayCb = trayHandlers.get('moss-tray-action');
if (trayCb) {
  trayCb({ payload: 'zen' });
  trayCb({ payload: 'brain' });
  if (JSON.stringify(trayActions) !== JSON.stringify(['zen', 'brain'])) {
    throw new Error(`Unexpected trayActions: ${JSON.stringify(trayActions)}`);
  }
}
tBridge.destroy();
console.log('DESKTOP_BRIDGE_MOCK_OK');
"""
    proc = subprocess.run(
        ["node", "--input-type=module", "-e", node_test],
        cwd=str(ROOT),
        env={**dict(__import__("os").environ), "BRIDGE_PATH": str(bridge_path)},
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    _check(
        proc.returncode == 0 and "DESKTOP_BRIDGE_MOCK_OK" in proc.stdout,
        f"desktop-bridge.js Node ESM mock failed:\n{proc.stdout}\n{proc.stderr}",
    )


def test_local_model_discovery() -> None:
    from local_model_discovery import resolve_local_model_spec

    with tempfile.TemporaryDirectory() as scratch:
        root = Path(scratch)
        default = root / "default.gguf"
        default.write_bytes(b"baseline")
        with patch.dict(os.environ, {"MOSS_LOCAL_WEIGHTS": "", "MOSS_LOCAL_MODEL": ""}):
            _check(resolve_local_model_spec(default, search_roots=[]) ==
                   (default, "moss-chat-qwen35-4b"), "Default local model fallback changed")

            q35 = root / "Qwen3.5-4B-Q4_K_M.gguf"
            q38 = root / "Qwen3.8-4B-Q5_K_M.gguf"
            q36 = root / "Qwen3.6-4B-Q6_K.gguf"
            q4_q5 = root / "Qwen4-4B-Q5_K_M.gguf"
            q4_q4 = root / "Qwen4-4B-Q4_K_M.gguf"
            for model_file, expected_alias in (
                (q35, "moss-chat-qwen35-4b"),
                (q36, "moss-chat-qwen36-4b"),
                (q38, "moss-chat-qwen38-4b"),
                (q4_q5, "moss-chat-qwen4-4b"),
                (q4_q4, "moss-chat-qwen4-4b"),
            ):
                model_file.write_bytes(b"gguf")
                resolved = resolve_local_model_spec(default, search_roots=[root])
                _check(resolved == (model_file, expected_alias),
                       f"Local model priority mismatch: {resolved!r}")

            with patch.dict(os.environ, {
                "MOSS_LOCAL_WEIGHTS": str(q35), "MOSS_LOCAL_MODEL": "my-local-model",
            }):
                _check(resolve_local_model_spec(default, search_roots=[root]) ==
                       (q35, "my-local-model"), "Explicit model weights/alias lost priority")


def test_v1013_native_contracts() -> None:
    src_dir = TAURI_ROOT / "src"
    rust = {name: (src_dir / name).read_text(encoding="utf-8")
            for name in ("lib.rs", "tray.rs", "window_state.rs")}
    _check_rust_balanced_delimiters(rust["window_state.rs"], "window_state.rs")
    window = rust["window_state.rs"]
    lib = rust["lib.rs"]
    tray = rust["tray.rs"]
    for token in ("x: i32", "y: i32", "width: u32", "height: u32", "maximized: bool",
                  "always_on_top: bool", "960", "640", "1440", "900", "available_monitors()",
                  "work_area()", ".clamp(", "restore_centered", "serde_json::to_vec_pretty",
                  "fs::rename", "WRITE_INTERVAL"):
        _check(token in window, f"window_state.rs missing geometry/persistence contract {token!r}")
    for token in ("window_state.json", "app_local_data_dir()", "PinnedState(AtomicBool",
                  "set_always_on_top(pinned)", "WindowEvent::Moved", "WindowEvent::Resized",
                  "WindowEvent::CloseRequested", "RunEvent::Exit", "moss_window_state",
                  "moss-window-state", '"toggle_always_on_top"', '"reload"'):
        _check(token in lib, f"lib.rs missing native window contract {token!r}")
    for token in ("add_PermissionRequested", "COREWEBVIEW2_PERMISSION_STATE_ALLOW",
                  "COREWEBVIEW2_PERMISSION_KIND_MICROPHONE", "COREWEBVIEW2_PERMISSION_KIND_CAMERA",
                  "COREWEBVIEW2_PERMISSION_KIND_CLIPBOARD_READ", "http://127.0.0.1:18221",
                  "http://localhost:18221"):
        _check(token in lib, f"WebView2 permission hook missing {token!r}")
    for token in ('"always_on_top"', '"reload"', "Toggle Always On Top", "Reload Console",
                  '"show_hide"', '"zen"', '"brain"', '"restart_backend"', '"quit"'):
        _check(token in tray, f"tray.rs missing action {token!r}")
    build = (TAURI_ROOT / "build.rs").read_text(encoding="utf-8")
    cap = json.loads((TAURI_ROOT / "capabilities" / "default.json").read_text(encoding="utf-8"))
    _check("moss_window_state" in build, "build.rs missing moss_window_state IPC command")
    _check("allow-moss-window-state" in set(cap.get("permissions") or []),
           "capabilities missing moss_window_state permission")


def main() -> None:
    test_manifests_and_ci()
    print("[v9.6 1/4] Cargo.toml, tauri.conf.json, capabilities, Info.plist, package.json, build scripts & CI YAML PASS")
    test_rust_sources_and_icons()
    print("[v9.6 2/4] Rust balanced delimiters, IPC/sidecar contracts & PNG/ICO/ICNS icon magic bytes PASS")
    test_splash_fui_lint()
    print("[v9.6 3/4] desktop-shell/ui/index.html fui_lint (0 blocker / 0 major / 0 minor) PASS")
    test_desktop_bridge_and_fui_wiring()
    print("[v9.6 4/4] desktop-bridge.js ESM hygiene, i18n parity & browser/Tauri mock test PASS")
    test_local_model_discovery()
    print("[v10.13] Local GGUF generation, quantization, and environment precedence PASS")
    test_v1013_native_contracts()
    print("[v10.13] WebView2 permissions, window geometry/pinning, and tray IPC contracts PASS")
    print("V96_DESKTOP_SHELL_OK")


if __name__ == "__main__":
    main()
