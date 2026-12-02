"""Offline isolated verification suite for MOSS v10.1:
  1. Architecture & monotonic line-limit gates:
     - FILE_LINE_LIMITS >= 40 (media-player-view.js <= 780, console-settings.css <= 1060,
       console.css <= 3500)
     - Actual line budgets: console.css <= 3420L, console-settings.css <= 1060L,
       hud/media-player-view.js <= 780L, hud/card-drag.js <= 200L,
       hud/media-lrc-and-viz.js <= 280L
     - Isolated temp-dir enforcement for newly added FILE_LINE_LIMITS entries
     - gate_static_audit.py AST hygiene & release_gate.py Stage 2 wiring
  2. console.css visual polish & drag CSS checks:
     - .moss-hud-layer & expand variant bottom inset >= 120px (clears stage caption bar)
     - .moss-hud-card__head has user-select: none & cursor: grab (+ expanded/dragging cursors)
     - .moss-hud-card[data-dragged="true"] uses position: absolute
     - .moss-hud-ctrl[aria-pressed="true"] uses dark FUI surface (not var(--fui-text-hi) bg)
       and hover excludes :not([aria-pressed="true"])
     - .moss-hud-media-meta [data-media-time]/[data-sim-time] have white-space: nowrap & flex: none
     - .moss-hud-audio-viz has cursor: pointer
  3. JS hygiene & media viz checks:
     - hud/card-drag.js & hud/media-lrc-and-viz.js have ZERO bare document.getElementById/querySelector
     - hud/media-lrc-and-viz.js has ZERO ctx.shadowBlur and no solid: true white blob
  4. Isolated Node ESM unit check on hud/card-drag.js:
     - Pointer drag updates clamped (left, top), persists to storage, ignores control clicks,
       restores on re-mount, yields when expanded, clamps on resize, and resets on dblclick/resetAll.
"""

from __future__ import annotations

import ast
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import gate_static_audit  # noqa: E402
import release_gate  # noqa: E402


def _check(cond: bool, msg: str) -> None:
    if not cond:
        raise AssertionError(f"CHECK FAILED: {msg}")


def _audit_ast_hygiene(rel: str) -> None:
    pf = ROOT / rel
    tree = ast.parse(pf.read_text(encoding="utf-8"), filename=str(pf))
    for node in ast.walk(tree):
        if isinstance(node, ast.ExceptHandler) and node.type is None:
            raise AssertionError(f"Bare except in {rel}:{node.lineno}")
    visitor = gate_static_audit._AsyncSleepVisitor()
    visitor.visit(tree)
    _check(not visitor.hits, f"Blocking time.sleep in async def in {rel}: {visitor.hits}")


def _extract_css_block(css: str, header_pattern: str) -> str:
    m = re.search(header_pattern + r"\s*\{([^}]*)\}", css, re.S)
    _check(m is not None, f"CSS block not found for pattern: {header_pattern}")
    return m.group(1)


def test_arch_gates_and_line_limits() -> None:
    limits = release_gate.FILE_LINE_LIMITS
    _check(len(limits) >= 40, f"Expected FILE_LINE_LIMITS >= 40, got {len(limits)}")

    for rel, max_lim in (
        ("fui/public/js/hud/media-player-view.js", 780),
        ("fui/public/styles/console-settings.css", 1060),
        ("fui/public/styles/console.css", 3500),
    ):
        val = limits.get(rel)
        _check(isinstance(val, int) and 0 < val <= max_lim, f"Bad FILE_LINE_LIMITS[{rel!r}]: {val} (expected <= {max_lim})")

    for rel, hard_max in (
        ("fui/public/styles/console.css", 3420),
        ("fui/public/styles/console-settings.css", 1060),
        ("fui/public/js/hud/media-player-view.js", 780),
        ("fui/public/js/hud/card-drag.js", 200),
        ("fui/public/js/hud/media-lrc-and-viz.js", 280),
    ):
        p = ROOT / rel
        _check(p.is_file(), f"Required file missing: {rel}")
        cnt = len(p.read_text(encoding="utf-8").splitlines())
        _check(cnt <= hard_max, f"{rel} has {cnt}L > {hard_max}L budget")

    _audit_ast_hygiene("gate_static_audit.py")
    _audit_ast_hygiene("release_gate.py")

    rg_src = (ROOT / "release_gate.py").read_text(encoding="utf-8")
    _check(
        "verify_v101_hud_drag_and_media_polish.py" in rg_src,
        "release_gate.py Stage 2 missing verify_v101_hud_drag_and_media_polish.py",
    )

    for rel in (
        "fui/public/js/hud/media-player-view.js",
        "fui/public/styles/console-settings.css",
    ):
        lim = limits[rel]
        with tempfile.TemporaryDirectory(prefix="v101-lim-") as td:
            r = Path(td)
            target = r / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            comment = "/* line */\n" if rel.endswith(".css") else "// line\n"
            target.write_text(comment * (lim + 1), encoding="utf-8")
            try:
                gate_static_audit.audit_python_architecture(root=r, check_line_limits=True)
            except RuntimeError as exc:
                _check("exceeds line limit" in str(exc), f"Unexpected line-limit error for {rel}: {exc}")
            else:
                raise AssertionError(f"Expected RuntimeError when {rel} exceeds {lim}L")


def test_console_css_visual_fixes() -> None:
    css = (ROOT / "fui" / "public" / "styles" / "console-hud.css").read_text(encoding="utf-8") + "\n" + (ROOT / "fui" / "public" / "styles" / "console.css").read_text(encoding="utf-8")

    # Bug 1: bottom inset >= 120px on .moss-hud-layer and expand variant
    for sel in (
        r"\.moss-hud-layer",
        r"\.moss-stage__canvas-wrap\[data-hud-dock=\"expand\"\]\s+\.moss-hud-layer",
    ):
        blk = _extract_css_block(css, sel)
        m_inset = re.search(r"inset\s*:\s*[^;]*?\b(\d+)px\s+\d+px\s*;", blk)
        _check(m_inset is not None, f"Missing 4-value inset in {sel}: {blk!r}")
        bottom_px = int(m_inset.group(1))
        _check(bottom_px >= 120, f"{sel} bottom inset {bottom_px}px < 120px")

    # Bug 2 + Drag states
    head_blk = _extract_css_block(css, r"\.moss-hud-card__head")
    _check("user-select: none" in head_blk, ".moss-hud-card__head missing user-select: none")
    _check("cursor: grab" in head_blk, ".moss-hud-card__head missing cursor: grab")
    _check(
        "cursor: default" in _extract_css_block(css, r"\.moss-hud-card\[data-expanded=\"true\"\]\s+\.moss-hud-card__head"),
        "Expanded card head must reset cursor: default",
    )
    _check(
        "cursor: grabbing" in _extract_css_block(css, r"\.moss-hud-card\[data-dragging=\"true\"\]\s+\.moss-hud-card__head"),
        "Dragging card head must use cursor: grabbing",
    )
    dragged_blk = _extract_css_block(css, r"\.moss-hud-card\[data-dragged=\"true\"\]")
    _check("position: absolute" in dragged_blk, ".moss-hud-card[data-dragged=\"true\"] missing position: absolute")

    # Bug 3: Active ctrl button must not use glaring var(--fui-text-hi) background
    ctrl_pressed_blk = _extract_css_block(css, r"\.moss-hud-ctrl\[aria-pressed=\"true\"\]")
    _check(
        not re.search(r"background\s*:\s*var\(--fui-text-hi\)", ctrl_pressed_blk),
        ".moss-hud-ctrl[aria-pressed=\"true\"] still uses glaring white var(--fui-text-hi) background",
    )
    _check(
        "var(--fui-surface-2)" in ctrl_pressed_blk,
        ".moss-hud-ctrl[aria-pressed=\"true\"] should use dark surface var(--fui-surface-2)",
    )
    _check(
        ".moss-hud-ctrl:hover:not(:disabled):not([aria-pressed=\"true\"])" in css,
        ".moss-hud-ctrl hover selector must exclude [aria-pressed=\"true\"]",
    )

    # Bug 4: Single-line media time readout, grid min-width containment & pointer cursor on waveform canvas
    for grid_sel in (r"\.moss-hud-media-stage", r"\.moss-hud-media-deck"):
        gblk = _extract_css_block(css, grid_sel)
        _check("minmax(0, 1fr)" in gblk, f"{grid_sel} missing grid-template-columns: minmax(0, 1fr)")
        _check("min-width: 0" in gblk, f"{grid_sel} missing min-width: 0")
    meta_blk = _extract_css_block(css, r"\.moss-hud-media-meta")
    _check("min-width: 0" in meta_blk, ".moss-hud-media-meta missing min-width: 0")

    time_blk = _extract_css_block(
        css,
        r"\.moss-hud-media-meta\s+\[data-media-time\],\s*\.moss-hud-media-meta\s+\[data-sim-time\]",
    )
    _check("white-space: nowrap" in time_blk, "[data-media-time]/[data-sim-time] missing white-space: nowrap")
    _check("flex: none" in time_blk, "[data-media-time]/[data-sim-time] missing flex: none")

    viz_blk = _extract_css_block(css, r"\.moss-hud-audio-viz")
    _check("cursor: pointer" in viz_blk, ".moss-hud-audio-viz missing cursor: pointer")


def test_js_hygiene_and_viz() -> None:
    bare_dom_re = re.compile(r"\bdocument\.(?:getElementById|querySelector(?:All)?)\s*\(")
    for rel in ("fui/public/js/hud/card-drag.js", "fui/public/js/hud/media-lrc-and-viz.js"):
        src = (ROOT / rel).read_text(encoding="utf-8")
        cleaned = gate_static_audit._strip_js_comments_and_strings(src, strip_strings=False)
        _check(not bare_dom_re.search(cleaned), f"Bare document DOM query found in {rel}")

    viz_src = (ROOT / "fui" / "public" / "js" / "hud" / "media-lrc-and-viz.js").read_text(encoding="utf-8")
    _check("shadowBlur" not in viz_src, "ctx.shadowBlur is forbidden in media-lrc-and-viz.js")
    _check("solid: true" not in viz_src, "solid: true white blob must not be used in media-lrc-and-viz.js")

    gate_static_audit.audit_js_contracts()


def test_card_drag_node_unit() -> None:
    node_script = r"""
import assert from 'node:assert/strict';
import { HUD_POS_STORAGE_KEY, createHudCardDrag } from './fui/public/js/hud/card-drag.js';

assert.equal(HUD_POS_STORAGE_KEY, 'moss-fui.hud-pos.v1');

const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => { store.set(k, String(v)); },
  removeItem: (k) => { store.delete(k); },
};

function makeNode(tag, { rect, classes = [], parent = null } = {}) {
  const listeners = new Map();
  const node = {
    tagName: tag.toUpperCase(),
    dataset: {},
    style: {
      left: '',
      top: '',
      removeProperty(k) { delete this[k]; this[k] = ''; },
    },
    classList: { contains: (c) => classes.includes(c) },
    parentElement: parent,
    children: [],
    _rect: { ...rect },
    getBoundingClientRect() {
      const l = this.style.left ? parseFloat(this.style.left) : this._rect.left;
      const t = this.style.top ? parseFloat(this.style.top) : this._rect.top;
      return { left: l, top: t, width: this._rect.width, height: this._rect.height, right: l + this._rect.width, bottom: t + this._rect.height };
    },
    getAttribute(k) {
      if (k === 'data-hud-type') return this.dataset.hudType ?? null;
      return null;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type, ev = {}) {
      const event = { target: this, button: 0, pointerId: 1, preventDefault() {}, stopPropagation() { this._stopped = true; }, ...ev };
      let cur = this;
      while (cur) {
        const set = cur._listeners?.get(type);
        if (set) {
          for (const fn of [...set]) fn(event);
        }
        if (event._stopped) break;
        cur = cur.parentElement;
      }
    },
    _listeners: listeners,
    setPointerCapture() {},
    releasePointerCapture() {},
    hasPointerCapture() { return false; },
    closest(sel) {
      const parts = sel.split(',').map((s) => s.trim()).filter(Boolean);
      let cur = this;
      while (cur) {
        for (const p of parts) {
          if (p.startsWith('.')) {
            if (cur.classList?.contains(p.slice(1))) return cur;
          } else if (cur.tagName === p.toUpperCase()) {
            return cur;
          }
        }
        cur = cur.parentElement;
      }
      return null;
    },
    querySelectorAll(sel) {
      if (sel === '.moss-hud-card') return this.children.filter((c) => c.classList.contains('moss-hud-card'));
      return [];
    },
  };
  if (parent) parent.children.push(node);
  return node;
}

const winListeners = new Map();
globalThis.window = {
  addEventListener(t, fn) { if (!winListeners.has(t)) winListeners.set(t, new Set()); winListeners.get(t).add(fn); },
  removeEventListener(t, fn) { winListeners.get(t)?.delete(fn); },
};
globalThis.document = {
  addEventListener(t, fn) { globalThis.window.addEventListener(t, fn); },
  removeEventListener(t, fn) { globalThis.window.removeEventListener(t, fn); },
};

function emitPointer(el, type, ev = {}) {
  el.dispatch(type, ev);
  for (const fn of [...(winListeners.get(type) || [])]) {
    fn({ target: el, button: 0, pointerId: 1, preventDefault() {}, ...ev });
  }
}

const layerEl = makeNode('div', { rect: { left: 0, top: 0, width: 800, height: 500 } });
const cardEl = makeNode('section', { rect: { left: 20, top: 100, width: 300, height: 200 }, classes: ['moss-hud-card'], parent: layerEl });
cardEl.dataset.hudType = 'media';
const headEl = makeNode('div', { rect: { left: 20, top: 100, width: 300, height: 36 }, classes: ['moss-hud-card__head'], parent: cardEl });
const ctrlsEl = makeNode('div', { rect: { left: 240, top: 104, width: 70, height: 24 }, classes: ['moss-hud-card__ctrls'], parent: headEl });
const btnEl = makeNode('button', { rect: { left: 244, top: 104, width: 24, height: 24 }, parent: ctrlsEl });

const drag = createHudCardDrag();
drag.attach(cardEl, headEl, layerEl, 'media');

// 1. Clicking control button inside header must NOT start drag
emitPointer(headEl, 'pointerdown', { target: btnEl, clientX: 250, clientY: 112 });
assert.notEqual(cardEl.dataset.dragging, 'true', 'Control button click should not initiate drag');

// 2. Dragging header updates clamped (left, top) and persists on pointerup
emitPointer(headEl, 'pointerdown', { target: headEl, clientX: 100, clientY: 115 });
assert.equal(cardEl.dataset.dragged, 'true');
assert.equal(cardEl.dataset.dragging, 'true');

emitPointer(headEl, 'pointermove', { clientX: 260, clientY: 165 });
assert.equal(cardEl.style.left, '180px');
assert.equal(cardEl.style.top, '150px');

// Out-of-bounds clamp (max left = 800-300 = 500, max top = 500-200 = 300)
emitPointer(headEl, 'pointermove', { clientX: 2000, clientY: -500 });
assert.equal(cardEl.style.left, '500px');
assert.equal(cardEl.style.top, '0px');

emitPointer(headEl, 'pointerup', { clientX: 2000, clientY: -500 });
assert.equal(cardEl.dataset.dragging, undefined);
const saved = JSON.parse(store.get(HUD_POS_STORAGE_KEY));
assert.deepEqual(saved.media, { x: 500, y: 0 });

// 3. Re-mount restores saved position, and yields temporarily when expanded
const card2 = makeNode('section', { rect: { left: 20, top: 100, width: 300, height: 200 }, classes: ['moss-hud-card'], parent: layerEl });
drag.applySaved(card2, layerEl, 'media');
assert.equal(card2.dataset.dragged, 'true');
assert.equal(card2.style.left, '500px');
assert.equal(card2.style.top, '0px');

card2.dataset.expanded = 'true';
drag.applySaved(card2, layerEl, 'media');
assert.equal(card2.dataset.dragged, undefined);
assert.equal(card2.style.left, '');
assert.ok(JSON.parse(store.get(HUD_POS_STORAGE_KEY)).media, 'Expanding must preserve saved coords');

delete card2.dataset.expanded;
drag.applySaved(card2, layerEl, 'media');
assert.equal(card2.style.left, '500px');

// 4. clampAll re-clamps when container shrinks
layerEl._rect.width = 450;
drag.clampAll(layerEl);
assert.equal(card2.style.left, '150px');

// 5. dblclick on header resets card position and clears storage entry
headEl.dispatch('dblclick', { target: headEl });
assert.equal(cardEl.dataset.dragged, undefined);
assert.equal(cardEl.style.left, '');
assert.equal(cardEl.style.top, '');
const afterDbl = JSON.parse(store.get(HUD_POS_STORAGE_KEY) || '{}');
assert.equal(afterDbl.media, undefined);

// 6. resetAll clears dragged state and storage
emitPointer(headEl, 'pointerdown', { target: headEl, clientX: 100, clientY: 115 });
emitPointer(headEl, 'pointermove', { clientX: 140, clientY: 135 });
emitPointer(headEl, 'pointerup', { clientX: 140, clientY: 135 });
drag.resetAll(layerEl);
assert.equal(cardEl.dataset.dragged, undefined);
assert.equal(cardEl.style.left, '');
assert.deepEqual(JSON.parse(store.get(HUD_POS_STORAGE_KEY) || '{}'), {});

console.log('CARD_DRAG_NODE_UNIT_OK');
"""
    env = {**os.environ, "PYTHONUTF8": "1", "PYTHONIOENCODING": "utf-8"}
    proc = subprocess.run(
        ["node", "--input-type=module", "-e", node_script],
        cwd=str(ROOT),
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    _check(
        proc.returncode == 0 and "CARD_DRAG_NODE_UNIT_OK" in proc.stdout,
        f"Node unit check failed (rc={proc.returncode}):\n{proc.stdout}\n{proc.stderr}",
    )


def main() -> None:
    test_arch_gates_and_line_limits()
    test_console_css_visual_fixes()
    test_js_hygiene_and_viz()
    test_card_drag_node_unit()
    print("V101_HUD_DRAG_AND_MEDIA_POLISH_OK")


if __name__ == "__main__":
    main()
