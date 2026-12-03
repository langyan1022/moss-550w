"""Offline isolated verification suite for MOSS v10.2 Stage Simplification & Pulse Stream:
  1. Architecture & monotonic line-limit gates:
     - FILE_LINE_LIMITS >= 42 (stage-think-canvas.js <= 300, stage-think-matrix.js <= 320,
       app.js <= 920, app-shortcuts.js <= 280)
     - Actual line budgets: app.js <= 860L, app-shortcuts.js <= 270L, stage.js <= 910L,
       stage-ops-hud.js <= 440L, hud-popups.js <= 820L, stage-think-canvas.js <= 280L,
       stage-think-matrix.js <= 300L, console-emotion-think.css <= 870L
     - Isolated temp-dir enforcement for newly added FILE_LINE_LIMITS entries
     - gate_static_audit.py AST hygiene & release_gate.py Stage 2 wiring
  2. Static contracts, JS hygiene & FUI lint:
     - gate_static_audit.audit_js_esm_hygiene() & audit_js_contracts()
     - stage-think-canvas.js & stage-think-matrix.js have zero bare document DOM queries & zero shadowBlur
     - console-emotion-think.css & index.html pass fui_lint.py (0 blocker / 0 major / 0 minor)
     - #stage-think-head exists, .moss-think-matrix__title removed, drag CSS rules present
     - stage.js hides #stage-plate on thinking/speaking & suppresses [AUD · NOW PLAYING] without LRC when media card open
     - app.js & app-shortcuts.js wiring checks
  3. Isolated Node ESM unit tests:
     - stage-think-canvas.js: buildStreamTokens & drawQuantumPulseMatrix (circuits, pulses, stream, 0 shadowBlur)
     - stage-think-matrix.js: active tool in metaEl, resetPosition(), preview/close lifecycle
     - stage-ops-hud.js: setThinkingActive(true) hides tools-only HUD while keeping delegations & failover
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


def test_arch_gates_and_line_limits() -> None:
    limits = release_gate.FILE_LINE_LIMITS
    _check(len(limits) >= 42, f"Expected FILE_LINE_LIMITS >= 42, got {len(limits)}")

    for rel, max_lim in (
        ("fui/public/js/stage-think-canvas.js", 300),
        ("fui/public/js/stage-think-matrix.js", 320),
        ("fui/public/js/app.js", 920),
        ("fui/public/js/app-shortcuts.js", 280),
    ):
        val = limits.get(rel)
        _check(isinstance(val, int) and 0 < val <= max_lim, f"Bad FILE_LINE_LIMITS[{rel!r}]: {val} (expected <= {max_lim})")

    for rel, hard_max in (
        ("fui/public/js/app.js", 860),
        ("fui/public/js/app-shortcuts.js", 270),
        ("fui/public/js/stage.js", 910),
        ("fui/public/js/stage-ops-hud.js", 440),
        ("fui/public/js/hud-popups.js", 820),
        ("fui/public/js/stage-think-canvas.js", 280),
        ("fui/public/js/stage-think-matrix.js", 300),
        ("fui/public/styles/console-emotion-think.css", 870),
    ):
        p = ROOT / rel
        _check(p.is_file(), f"Required file missing: {rel}")
        cnt = len(p.read_text(encoding="utf-8").splitlines())
        _check(cnt <= hard_max, f"{rel} has {cnt}L > {hard_max}L budget")

    _audit_ast_hygiene("gate_static_audit.py")
    _audit_ast_hygiene("release_gate.py")

    rg_src = (ROOT / "release_gate.py").read_text(encoding="utf-8")
    _check(
        "verify_v102_stage_simplification.py" in rg_src,
        "release_gate.py Stage 2 missing verify_v102_stage_simplification.py",
    )

    for rel in (
        "fui/public/js/stage-think-canvas.js",
        "fui/public/js/stage-think-matrix.js",
    ):
        lim = limits[rel]
        with tempfile.TemporaryDirectory(prefix="v102-lim-") as td:
            r = Path(td)
            target = r / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text("// line\n" * (lim + 1), encoding="utf-8")
            try:
                gate_static_audit.audit_python_architecture(root=r, check_line_limits=True)
            except RuntimeError as exc:
                _check("exceeds line limit" in str(exc), f"Unexpected line-limit error for {rel}: {exc}")
            else:
                raise AssertionError(f"Expected RuntimeError when {rel} exceeds {lim}L")


def test_static_contracts_and_fui_lint() -> None:
    gate_static_audit.audit_js_esm_hygiene()
    gate_static_audit.audit_js_contracts()

    bare_dom_re = re.compile(r"\bdocument\.(?:getElementById|querySelector(?:All)?)\s*\(")
    for rel in ("fui/public/js/stage-think-canvas.js", "fui/public/js/stage-think-matrix.js"):
        src = (ROOT / rel).read_text(encoding="utf-8")
        cleaned = gate_static_audit._strip_js_comments_and_strings(src, strip_strings=False)
        _check(not bare_dom_re.search(cleaned), f"Bare document DOM query found in {rel}")
        _check("shadowBlur" not in cleaned, f"shadowBlur is forbidden in {rel}")

    fui_lint = gate_static_audit.FUI_LINT
    _check(fui_lint.is_file(), f"fui_lint.py not found at {fui_lint}")
    env = {**os.environ, "PYTHONUTF8": "1", "PYTHONIOENCODING": "utf-8"}
    lint_targets = [
        str(gate_static_audit.FUI_PUBLIC / "styles" / "console-emotion-think.css"),
        str(gate_static_audit.FUI_PUBLIC / "index.html"),
    ]
    proc = subprocess.run(
        [sys.executable, str(fui_lint), *lint_targets],
        cwd=str(ROOT),
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    lint_out = (proc.stdout + "\n" + proc.stderr).strip()
    _check(
        proc.returncode == 0 and re.search(r"0 blocker\s*[·•]\s*0 major\s*[·•]\s*0 minor", lint_out) is not None,
        f"fui_lint failed on index.html/console-emotion-think.css:\n{lint_out}",
    )

    index_html = (gate_static_audit.FUI_PUBLIC / "index.html").read_text(encoding="utf-8")
    _check('id="stage-think-head"' in index_html, "index.html missing #stage-think-head")
    _check("moss-think-matrix__title" not in index_html, "index.html must remove .moss-think-matrix__title to avoid header truncation")

    css_src = (gate_static_audit.FUI_PUBLIC / "styles" / "console-emotion-think.css").read_text(encoding="utf-8")
    m_head = re.search(r"\.moss-think-matrix__head\s*\{([^}]*)\}", css_src, re.S)
    _check(m_head is not None, "console-emotion-think.css missing .moss-think-matrix__head block")
    _check("user-select: none" in m_head.group(1), ".moss-think-matrix__head missing user-select: none")
    m_mat = re.search(r"\.moss-think-matrix\s*\{([^}]*)\}", css_src, re.S)
    _check(m_mat is not None and "inset: 0" in m_mat.group(1), "console-emotion-think.css .moss-think-matrix must span full stage backdrop (inset: 0)")

    stage_src = (gate_static_audit.FUI_PUBLIC / "js" / "stage.js").read_text(encoding="utf-8")
    _check(
        re.search(r"const\s+showPlate\s*=\s*!currentBannerActive\s*&&\s*currentPhase\s*===\s*'listening'", stage_src) is not None,
        "stage.js must hide #stage-plate during thinking & speaking (only currentPhase === 'listening')",
    )
    _check("setMediaCardVisible" in stage_src, "stage.js missing setMediaCardVisible")
    _check(
        re.search(
            r"(?:activeMusicLyric\.line\s*\|\|\s*!mediaCardVisible|!mediaCardVisible\s*\|\|\s*activeMusicLyric\.line|!line\s*&&\s*mediaCardVisible|!activeMusicLyric\.line\s*&&\s*mediaCardVisible)",
            stage_src,
        ) is not None,
        "stage.js renderStageCaption must suppress [AUD · NOW PLAYING] when !line && mediaCardVisible",
    )

    app_src = (gate_static_audit.FUI_PUBLIC / "js" / "app.js").read_text(encoding="utf-8")
    _check("layerEl: document.getElementById('stage-canvas-wrap')" in app_src, "app.js missing layerEl wiring")
    _check("headEl: document.getElementById('stage-think-head')" in app_src, "app.js missing headEl wiring")
    _check("stageOpsHud.setThinkingActive" in app_src, "app.js missing stageOpsHud.setThinkingActive wiring")
    _check(
        "!rawThink.active_tools?.length" not in app_src and "liveTools.length" in app_src,
        "app.js must unconditionally prefer/merge non-empty live_ops.active_tools over raw string thinking.active_tools",
    )

    shortcuts_src = (gate_static_audit.FUI_PUBLIC / "js" / "app-shortcuts.js").read_text(encoding="utf-8")
    _check("stageThinkMatrix?.resetPosition?.()" in shortcuts_src, "app-shortcuts.js missing stageThinkMatrix?.resetPosition?.() in onResetLayout")


def test_node_esm_units() -> None:
    node_script = r"""
import assert from 'node:assert/strict';

const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => { store.set(k, String(v)); },
  removeItem: (k) => { store.delete(k); },
};

function makeEl(tag, { id = '', classes = [], rect = { left: 0, top: 0, width: 352, height: 124 }, parent = null, doc = null } = {}) {
  const listeners = new Map();
  const attrs = new Map();
  const el = {
    tagName: tag.toUpperCase(),
    id,
    className: classes.join(' '),
    dataset: {},
    hidden: false,
    isConnected: true,
    parentElement: parent,
    children: [],
    ownerDocument: doc,
    _text: '',
    _html: '',
    style: {
      left: '',
      top: '',
      removeProperty(k) { delete this[k]; this[k] = ''; },
    },
    classList: {
      contains: (c) => el.className.split(/\s+/).includes(c),
      add: (c) => { if (!el.classList.contains(c)) el.className = `${el.className} ${c}`.trim(); },
    },
    get textContent() { return this._text; },
    set textContent(v) { this._text = String(v ?? ''); },
    get innerHTML() { return this._html; },
    set innerHTML(v) { this._html = String(v ?? ''); },
    _rect: { ...rect },
    getBoundingClientRect() {
      const l = this.style.left ? parseFloat(this.style.left) : this._rect.left;
      const t = this.style.top ? parseFloat(this.style.top) : this._rect.top;
      return { left: l, top: t, width: this._rect.width, height: this._rect.height, right: l + this._rect.width, bottom: t + this._rect.height };
    },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) {
      if (k === 'data-hud-type') return this.dataset.hudType ?? null;
      return attrs.get(k) ?? null;
    },
    removeAttribute(k) { attrs.delete(k); if (k === 'data-state') delete this.dataset.state; },
    append(...nodes) {
      for (const n of nodes) {
        if (!n) continue;
        if (n.tagName === '#FRAGMENT') this.children.push(...n.children);
        else { n.parentElement = this; this.children.push(n); }
      }
    },
    replaceChildren(...nodes) { this.children = []; this.append(...nodes); },
    addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn); },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
    _listeners: listeners,
    setPointerCapture() {},
    releasePointerCapture() {},
    hasPointerCapture() { return false; },
    closest(sel) {
      const parts = sel.split(',').map((s) => s.trim()).filter(Boolean);
      let cur = this;
      while (cur) {
        for (const p of parts) {
          if (p.startsWith('.')) { if (cur.classList?.contains(p.slice(1))) return cur; }
          else if (cur.tagName === p.toUpperCase()) return cur;
        }
        cur = cur.parentElement;
      }
      return null;
    },
    dispatch(type, ev = {}) {
      const event = { target: this, button: 0, pointerId: 1, preventDefault() {}, stopPropagation() { this._stopped = true; }, ...ev };
      let cur = this;
      while (cur) {
        const set = cur._listeners?.get(type);
        if (set) for (const fn of [...set]) fn(event);
        if (event._stopped) break;
        cur = cur.parentElement;
      }
    },
  };
  if (parent) parent.children.push(el);
  return el;
}

const winListeners = new Map();
const mockWin = {
  devicePixelRatio: 1,
  performance: { now: () => 1250 },
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  requestAnimationFrame: () => 0,
  cancelAnimationFrame() {},
  addEventListener(t, fn) { if (!winListeners.has(t)) winListeners.set(t, new Set()); winListeners.get(t).add(fn); },
  removeEventListener(t, fn) { winListeners.get(t)?.delete(fn); },
};
const mockDoc = {
  hidden: false,
  defaultView: mockWin,
  createElement: (tag) => makeEl(tag, { doc: mockDoc }),
  createDocumentFragment: () => makeEl('#FRAGMENT', { doc: mockDoc }),
  addEventListener(t, fn) { mockWin.addEventListener(t, fn); },
  removeEventListener(t, fn) { mockWin.removeEventListener(t, fn); },
};
globalThis.window = mockWin;
globalThis.document = mockDoc;

function makeMockCtx() {
  const stats = { strokes: 0, lineTos: 0, fillRects: 0, arcs: 0, texts: [], shadowViolations: 0 };
  let shadowBlurVal = 0;
  const ctx = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    font: '',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    globalAlpha: 1,
    get shadowBlur() { return shadowBlurVal; },
    set shadowBlur(v) { shadowBlurVal = v; if (Number(v) > 0) stats.shadowViolations += 1; },
    save() {},
    restore() {},
    setTransform() {},
    translate() {},
    rotate() {},
    setLineDash() {},
    beginPath() {},
    closePath() {},
    moveTo() {},
    lineTo() { stats.lineTos += 1; },
    rect() {},
    clip() {},
    arc() { stats.arcs += 1; },
    stroke() { stats.strokes += 1; },
    fill() {},
    clearRect() {},
    fillRect() { stats.fillRects += 1; },
    strokeRect() { stats.strokes += 1; },
    fillText(txt) { stats.texts.push(String(txt)); },
    measureText(txt) { return { width: String(txt).length * 6 }; },
  };
  return { ctx, stats };
}

// 1. stage-think-canvas.js
const { buildStreamTokens, drawQuantumPulseMatrix } = await import('./fui/public/js/stage-think-canvas.js');
assert.equal(typeof buildStreamTokens, 'function');
assert.equal(typeof drawQuantumPulseMatrix, 'function');

const sampleState = {
  turnId: 't1',
  phase: 'tools',
  phaseIdx: 3,
  startedAtMs: 0,
  route: '550W-CORE',
  model: 'DEEPSEEK-V3',
  toolCount: 1,
  activeToolLabel: 'SAG 知识图谱检索',
  memoryHits: 4,
  detail: '检索图谱上下文',
  isError: false,
  isPreview: false,
};
const tokens = buildStreamTokens(sampleState);
assert.ok(Array.isArray(tokens) && tokens.length >= 4, 'buildStreamTokens must return non-empty telemetry token array');
assert.ok(tokens.some((tok) => /550W|TOOLS|SAG|MEM/i.test(String(tok))), `Unexpected tokens: ${JSON.stringify(tokens)}`);

const { ctx, stats } = makeMockCtx();
const mockCanvas = { width: 352, height: 124, getBoundingClientRect: () => ({ width: 352, height: 124 }) };
drawQuantumPulseMatrix(ctx, mockCanvas, sampleState, 1250, { dpr: 1, reduced: false, frozen: false });
assert.equal(stats.shadowViolations, 0, 'drawQuantumPulseMatrix must never set shadowBlur > 0');
assert.equal(stats.lineTos, 0, 'Pure-particle infinity must not draw border or rail segments');
assert.ok(stats.strokes >= 1 && stats.strokes <= 12, `Expected only a few translucent halo rings, got ${stats.strokes}`);
assert.ok(stats.fillRects >= 100, `Expected dense particle marks, got ${stats.fillRects}`);
assert.ok(stats.arcs >= 2, `Expected particle arcs and halo rings, got ${stats.arcs}`);
assert.ok(stats.texts.length >= 4, `Expected scrolling info stream text calls, got ${stats.texts.length}`);

// Deterministic static frame when reduced or frozen
const r1 = makeMockCtx();
const r2 = makeMockCtx();
drawQuantumPulseMatrix(r1.ctx, mockCanvas, sampleState, 1000, { dpr: 1, reduced: true, frozen: false });
drawQuantumPulseMatrix(r2.ctx, mockCanvas, sampleState, 5500, { dpr: 1, reduced: true, frozen: false });
assert.equal(r1.stats.shadowViolations, 0);
assert.equal(r1.stats.texts.length, r2.stats.texts.length, 'Reduced-motion frame must be deterministic');

// 2. stage-think-matrix.js
const { createStageThinkMatrix } = await import('./fui/public/js/stage-think-matrix.js');
const layerEl = makeEl('div', { id: 'stage-canvas-wrap', rect: { left: 0, top: 0, width: 900, height: 600 }, doc: mockDoc });
const containerEl = makeEl('aside', { id: 'stage-think-matrix', rect: { left: 520, top: 420, width: 352, height: 196 }, parent: layerEl, doc: mockDoc });
containerEl.hidden = true;
const headEl = makeEl('header', { id: 'stage-think-head', classes: ['moss-think-matrix__head'], rect: { left: 520, top: 420, width: 352, height: 32 }, parent: containerEl, doc: mockDoc });
const phaseEl = makeEl('span', { id: 'stage-think-phase', parent: headEl, doc: mockDoc });
const elapsedEl = makeEl('time', { id: 'stage-think-elapsed', parent: headEl, doc: mockDoc });
const closeBtn = makeEl('button', { id: 'stage-think-close', classes: ['moss-hud-ctrl'], parent: headEl, doc: mockDoc });
const canvasEl = makeEl('canvas', { id: 'stage-think-canvas', rect: { left: 520, top: 452, width: 352, height: 124 }, parent: containerEl, doc: mockDoc });
canvasEl.width = 352;
canvasEl.height = 124;
canvasEl.getContext = () => makeMockCtx().ctx;
const metaEl = makeEl('p', { id: 'stage-think-meta', parent: containerEl, doc: mockDoc });

const matrix = createStageThinkMatrix({ containerEl, layerEl, headEl, canvasEl, phaseEl, elapsedEl, metaEl, closeBtn });
assert.equal(typeof matrix.resetPosition, 'function');
assert.equal(typeof matrix.isVisible, 'function');

matrix.update({
  turn_id: 'turn-v102',
  phase: 'tools',
  route: '550W-CORE',
  model: 'DEEPSEEK',
  memory_hits: 2,
  active_tools: [
    { name: 'search_knowledge', label: 'SAG 知识图谱检索', status: 'running', ms: 42 },
    { name: 'weather', label: '气象遥测查询', status: 'ok', ms: 18 },
  ],
});
assert.equal(containerEl.hidden, false);
assert.equal(matrix.isVisible(), true);
const metaText = metaEl.children.map((c) => c.textContent).join(' | ');
assert.ok(metaText.includes('SAG 知识图谱检索'), `Active running tool label missing from metaEl: ${metaText}`);
assert.ok(!metaText.includes('search_knowledge'), `Raw tool name leaked instead of label: ${metaText}`);

// Real backend payload shape: thinking.active_tools=['search_knowledge'] + live_ops.active_tools=[{ name, label, status }]
const fsMod = await import('node:fs');
const appJsSrc = fsMod.readFileSync('./fui/public/js/app.js', 'utf8');
const mMerge = appJsSrc.match(/const activeThink = [\s\S]*?(?=\n\s*stageOpsHud\.setThinkingActive)/);
assert.ok(mMerge, 'Could not locate thinkPayload merge block in app.js');
const buildThinkPayload = new Function('state', 'currentModelName', `${mMerge[0]}\nreturn thinkPayload;`);
const realMergedPayload = buildThinkPayload({
  turns: [],
  live_ops: {
    thinking: {
      turn_id: 'turn-real-shape',
      phase: 'tools',
      route: 'CLOUD',
      model: 'deepseek-v3',
      memory_hits: 3,
      active_tools: ['search_knowledge'],
    },
    active_tools: [
      { name: 'search_knowledge', label: 'SAG 知识图谱检索', status: 'running', ms: 42 },
    ],
  },
}, 'MOSS');
matrix.update(realMergedPayload);
const realMetaText = metaEl.children.map((c) => c.textContent).join(' | ');
assert.ok(realMetaText.includes('SAG 知识图谱检索'), `Merged real payload missing Chinese tool label: ${realMetaText}`);
assert.ok(!realMetaText.includes('search_knowledge'), `Merged real payload leaked raw tool name: ${realMetaText}`);

// Helper for pointer drag tests below
function emitWinPointer(el, type, ev = {}) {
  el.dispatch(type, ev);
  for (const fn of [...(winListeners.get(type) || [])]) fn({ target: el, button: 0, pointerId: 1, preventDefault() {}, ...ev });
}

// Full-stage backdrop clears any stale dragged coords & supports resetPosition()
containerEl.dataset.dragged = 'true';
containerEl.style.left = '42px';
containerEl.style.top = '18px';
matrix.resetPosition();
assert.equal(containerEl.dataset.dragged, undefined);
assert.equal(containerEl.style.left, '');
assert.equal(containerEl.style.top, '');

// Close button & preview lifecycle
closeBtn.dispatch('click');
assert.equal(containerEl.hidden, true);
assert.equal(matrix.isVisible(), false);
matrix.preview(500);
assert.equal(containerEl.hidden, false);
assert.equal(matrix.isVisible(), true);
matrix.destroy();

// 3. stage-ops-hud.js
const { createStageOpsHudController } = await import('./fui/public/js/stage-ops-hud.js');
const opsContainer = makeEl('aside', { id: 'stage-ops-hud', doc: mockDoc });
opsContainer.hidden = true;
const opsHud = createStageOpsHudController({ containerEl: opsContainer });
assert.equal(typeof opsHud.setThinkingActive, 'function');

const toolsOnlyOps = {
  active_tools: [{ name: 'sag_search', label: 'SAG 知识图谱检索', status: 'running' }],
  active_delegations: [],
  failover: null,
};
opsHud.update(toolsOnlyOps);
assert.equal(opsContainer.hidden, false, 'Tools-only ops should show when thinking is inactive');
assert.ok(opsContainer.children.some((c) => c.className.includes('moss-ops-tools')));

opsHud.setThinkingActive(true);
assert.equal(opsContainer.hidden, true, 'setThinkingActive(true) must hide tools-only #stage-ops-hud');

opsHud.update({
  active_tools: [{ name: 'sag_search', label: 'SAG 知识图谱检索', status: 'running' }],
  active_delegations: [{ turn_id: 'del-1', kind: 'web_search', label: '全网检索' }],
  failover: { from: 'KIMI', to: 'QWEN', model: 'qwen3-max', reason: 'timeout' },
});
assert.equal(opsContainer.hidden, false, 'Delegations & failover must stay visible during thinking');
assert.ok(opsContainer.children.some((c) => c.className.includes('moss-ops-failover')), 'Failover row missing');
assert.ok(opsContainer.children.some((c) => c.className.includes('moss-ops-radar')), 'Delegations row missing');
assert.ok(!opsContainer.children.some((c) => c.className.includes('moss-ops-tools')), 'Redundant tools row must be suppressed while thinkingActive');

opsHud.update(toolsOnlyOps);
assert.equal(opsContainer.hidden, true);
opsHud.setThinkingActive(false);
assert.equal(opsContainer.hidden, false);

// 4. Dual-instance createHudCardDrag() shared storage coexistence
const { HUD_POS_STORAGE_KEY, createHudCardDrag } = await import('./fui/public/js/hud/card-drag.js');
const sharedMap = new Map();
const sharedStorage = {
  getItem: (k) => (sharedMap.has(k) ? sharedMap.get(k) : null),
  setItem: (k, v) => { sharedMap.set(k, String(v)); },
  removeItem: (k) => { sharedMap.delete(k); },
};
const dragPopups = createHudCardDrag({ storage: sharedStorage });
const dragThink = createHudCardDrag({ storage: sharedStorage });
const sharedLayer = makeEl('div', { id: 'shared-layer', rect: { left: 0, top: 0, width: 900, height: 600 }, doc: mockDoc });
const intelCard = makeEl('section', { classes: ['moss-hud-card'], rect: { left: 20, top: 40, width: 280, height: 180 }, parent: sharedLayer, doc: mockDoc });
intelCard.dataset.hudType = 'intel';
const intelHead = makeEl('div', { classes: ['moss-hud-card__head'], rect: { left: 20, top: 40, width: 280, height: 28 }, parent: intelCard, doc: mockDoc });
const thinkCard = makeEl('aside', { id: 'think-card-coexist', rect: { left: 520, top: 380, width: 352, height: 196 }, parent: sharedLayer, doc: mockDoc });
const thinkHead = makeEl('header', { classes: ['moss-think-matrix__head'], rect: { left: 520, top: 380, width: 352, height: 32 }, parent: thinkCard, doc: mockDoc });

dragPopups.attach(intelCard, intelHead, sharedLayer, 'intel');
dragThink.attach(thinkCard, thinkHead, sharedLayer, 'think-matrix');

emitWinPointer(intelHead, 'pointerdown', { target: intelHead, clientX: 50, clientY: 50 });
emitWinPointer(intelHead, 'pointermove', { clientX: 95, clientY: 60 });
emitWinPointer(intelHead, 'pointerup', { clientX: 95, clientY: 60 });

emitWinPointer(thinkHead, 'pointerdown', { target: thinkHead, clientX: 550, clientY: 390 });
emitWinPointer(thinkHead, 'pointermove', { clientX: 480, clientY: 310 });
emitWinPointer(thinkHead, 'pointerup', { clientX: 480, clientY: 310 });

const coexistSaved = JSON.parse(sharedMap.get(HUD_POS_STORAGE_KEY) || '{}');
assert.ok(coexistSaved.intel && coexistSaved['think-matrix'], `Dual drag instances clobbered storage: ${JSON.stringify(coexistSaved)}`);

const thinkCard2 = makeEl('aside', { id: 'think-card-2', rect: { left: 520, top: 380, width: 352, height: 196 }, parent: sharedLayer, doc: mockDoc });
assert.equal(dragPopups.applySaved(thinkCard2, sharedLayer, 'think-matrix'), true, 'applySaved must read external instance storage updates');
assert.equal(thinkCard2.style.left, `${coexistSaved['think-matrix'].x}px`);

dragThink.clearType('think-matrix', thinkCard);
const afterClear = JSON.parse(sharedMap.get(HUD_POS_STORAGE_KEY) || '{}');
assert.ok(afterClear.intel && !afterClear['think-matrix'], `clearType must preserve sibling keys: ${JSON.stringify(afterClear)}`);

console.log('V102_NODE_ESM_UNITS_OK');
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
        proc.returncode == 0 and "V102_NODE_ESM_UNITS_OK" in proc.stdout,
        f"Node ESM unit checks failed (rc={proc.returncode}):\n{proc.stdout}\n{proc.stderr}",
    )


def main() -> None:
    test_arch_gates_and_line_limits()
    test_static_contracts_and_fui_lint()
    test_node_esm_units()
    print("V102_STAGE_SIMPLIFICATION_OK")


if __name__ == "__main__":
    main()
