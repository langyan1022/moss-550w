/**
 * MOSS 550W 3D Stage Unified Draggable Quantum Thinking Matrix (#stage-think-matrix).
 * Pure factory-injected DOM controller — zero bare DOM queries.
 */
import { t } from './i18n.js';
import { THINK_STAGES, drawQuantumPulseMatrix } from './stage-think-canvas.js';
import { createHudCardDrag } from './hud/card-drag.js';

const STAGE_IDX = Object.fromEntries(THINK_STAGES.map((s, i) => [s.id, i]));
const CARD_TYPE = 'think-matrix';
const tr = (key, fallback) => { const v = t(key); return v === key ? fallback : v; };

function normalizePhase(raw) {
  const p = String(raw || '').trim().toLowerCase();
  return p === 'synth' ? 'synthesize' : (p in STAGE_IDX ? p : 'perceive');
}

function parseStartMs(payload, nowWall) {
  if (Number.isFinite(Number(payload.elapsed_ms)) && Number(payload.elapsed_ms) >= 0) return nowWall - Number(payload.elapsed_ms);
  const raw = payload.started_at;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw > 1e11 ? raw : raw * 1000;
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return nowWall;
}

function extractActiveTool(rawTools) {
  if (!Array.isArray(rawTools)) {
    const n = Number(rawTools);
    return { toolCount: Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0, activeToolLabel: '' };
  }
  const items = rawTools.map((x) => (
    typeof x === 'string'
      ? { label: x.trim(), status: '' }
      : { label: String(x?.label || x?.name || '').trim(), status: String(x?.status || '').toLowerCase() }
  )).filter((x) => x.label);
  const running = items.find((x) => x.status === 'running');
  return { toolCount: items.length, activeToolLabel: running ? running.label : (items.length ? items[items.length - 1].label : '') };
}

function normalizePayload(raw, nowWall) {
  if (!raw || typeof raw !== 'object') return null;
  const phase = normalizePhase(raw.phase);
  const { toolCount, activeToolLabel } = extractActiveTool(raw.active_tools);
  return {
    turnId: String(raw.turn_id || raw.id || '__live__'),
    phase,
    phaseIdx: STAGE_IDX[phase] ?? 0,
    startedAtMs: parseStartMs(raw, nowWall),
    route: String(raw.route || '').trim(),
    model: String(raw.model || '').trim(),
    toolCount,
    activeToolLabel,
    memoryHits: Math.max(0, Math.round(Number(raw.memory_hits) || 0)),
    detail: String(raw.detail || '').trim(),
    isError: Boolean(raw.error || String(raw.route || '').toLowerCase().includes('error')),
  };
}

export function createStageThinkMatrix({ containerEl, layerEl, headEl, canvasEl, phaseEl, elapsedEl, metaEl, closeBtn } = {}) {
  const doc = containerEl?.ownerDocument || canvasEl?.ownerDocument || null;
  const win = doc?.defaultView || (typeof window !== 'undefined' ? window : null);
  const reducedQuery = win?.matchMedia ? win.matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };
  const dragCtrl = createHudCardDrag();
  const dragHandleEl = headEl || containerEl?.querySelector?.('.moss-think-matrix__head') || null;
  const getLayerEl = () => layerEl || containerEl?.parentElement || null;

  let liveState = null;
  let closedTurnId = null;
  let previewUntil = 0;
  let previewStartedAt = 0;
  let previewTimer = 0;
  let frozen = false;
  let rafId = 0;
  let lastDomKey = '';
  let lastElapsedTxt = '';
  let savedApplied = false;
  let destroyed = false;

  const isReduced = () => Boolean(reducedQuery?.matches);
  const isDocHidden = () => Boolean(doc?.hidden);

  function effectiveState(nowWall) {
    if (liveState && liveState.turnId !== closedTurnId) return { ...liveState, isPreview: false };
    if (previewUntil > nowWall) {
      const stepIdx = Math.min(THINK_STAGES.length - 1, Math.floor((Math.max(0, nowWall - previewStartedAt) / 750) % THINK_STAGES.length));
      const st = THINK_STAGES[stepIdx];
      return {
        turnId: '__preview__', phase: st.id, phaseIdx: stepIdx, startedAtMs: previewStartedAt,
        route: '550W-CORE', model: 'QUANTUM-SYNAPSE',
        toolCount: stepIdx >= 3 ? 1 : 0, activeToolLabel: stepIdx >= 3 ? 'SAG 知识图谱检索' : '',
        memoryHits: stepIdx >= 1 ? 3 : 0, detail: tr('think.active_hint', '6-stage cognitive telemetry'),
        isError: false, isPreview: true,
      };
    }
    return null;
  }

  function makeBadge(text, state) {
    const span = doc.createElement('span');
    span.className = 'fui-badge fui-num';
    if (state) span.dataset.state = state;
    span.textContent = text;
    return span;
  }

  function syncDomReadouts(state, nowWall, force = false) {
    if (!state) return;
    if (elapsedEl) {
      const sec = Math.max(0, (nowWall - state.startedAtMs) / 1000).toFixed(2).padStart(5, '0');
      const txt = t('think.elapsed', { sec });
      if (txt !== lastElapsedTxt || force) { lastElapsedTxt = txt; elapsedEl.textContent = txt; }
    }
    const stage = THINK_STAGES[state.phaseIdx] || THINK_STAGES[0];
    const phaseLabel = tr(`think.stage_${stage.id}`, stage.short);
    const domKey = [
      state.isPreview, stage.id, state.route, state.model,
      state.memoryHits, state.toolCount, state.activeToolLabel, state.detail, phaseLabel,
    ].join('|');
    if (!force && domKey === lastDomKey) return;
    lastDomKey = domKey;

    if (phaseEl) {
      phaseEl.textContent = `${stage.code} · ${phaseLabel}`;
      phaseEl.dataset.state = state.isError ? 'crit' : (state.isPreview ? 'data' : (stage.id === 'affect' ? 'ok' : 'warn'));
    }
    if (metaEl && doc) {
      const nodes = [];
      if (state.isPreview) nodes.push(makeBadge(tr('think.preview_badge', 'PREVIEW'), 'data'));
      if (state.route) nodes.push(makeBadge(state.route.toUpperCase(), state.isError ? 'crit' : 'ok'));
      if (state.model) nodes.push(makeBadge(state.model.slice(0, 18), 'data'));
      if (state.memoryHits > 0) nodes.push(makeBadge(`MEM ${state.memoryHits}`, 'data'));
      if (state.activeToolLabel) {
        const tag = state.toolCount > 1 ? `${state.activeToolLabel.slice(0, 20)} +${state.toolCount - 1}` : state.activeToolLabel.slice(0, 26);
        nodes.push(makeBadge(tag, 'warn'));
      } else if (state.toolCount > 0) {
        nodes.push(makeBadge(`TOOLS ${state.toolCount}`, 'warn'));
      }
      if (state.detail && state.detail !== state.activeToolLabel) {
        const det = doc.createElement('span');
        det.className = 'moss-think-matrix__detail fui-num';
        det.textContent = state.detail.slice(0, 44);
        nodes.push(det);
      }
      metaEl.replaceChildren(...nodes);
    }
    if (dragHandleEl) dragHandleEl.title = tr('hud.drag_hint', 'Drag to move · Double-click to reset');
    if (closeBtn) {
      const closeLabel = tr('think.close', 'Close');
      closeBtn.setAttribute('aria-label', closeLabel);
      closeBtn.title = closeLabel;
    }
  }

  function renderCanvas(state, nowMs) {
    const ctx = canvasEl?.getContext?.('2d');
    if (!ctx || !state) return;
    drawQuantumPulseMatrix(ctx, canvasEl, state, nowMs, { dpr: Math.min(win?.devicePixelRatio || 1, 1.5), reduced: isReduced(), frozen });
  }

  function stopRaf() {
    if (rafId && win?.cancelAnimationFrame) win.cancelAnimationFrame(rafId);
    rafId = 0;
  }

  function showMatrixIfNeeded() {
    if (!containerEl) return;
    containerEl.hidden = false;
    if (!savedApplied) {
      savedApplied = true;
      if (containerEl.dataset?.dragged) delete containerEl.dataset.dragged;
      if (containerEl.style) { containerEl.style.left = ''; containerEl.style.top = ''; }
    }
  }

  let lastCanvasDrawAt = 0;
  function tick() {
    rafId = 0;
    if (destroyed) return;
    const nowWall = Date.now();
    const state = effectiveState(nowWall);
    if (!state || frozen || isDocHidden() || Boolean(doc?.fullscreenElement)) {
      if (containerEl) containerEl.hidden = !state;
      if (!state) savedApplied = false;
      if (state && !isDocHidden() && !doc?.fullscreenElement) { syncDomReadouts(state, nowWall); renderCanvas(state, win?.performance?.now?.() ?? nowWall); }
      return;
    }
    showMatrixIfNeeded();
    syncDomReadouts(state, nowWall);
    const nowPerf = win?.performance?.now?.() ?? nowWall;
    if (nowPerf - lastCanvasDrawAt >= 33) {
      lastCanvasDrawAt = nowPerf;
      renderCanvas(state, nowPerf);
    }
    if (!isReduced() && win?.requestAnimationFrame) {
      rafId = win.requestAnimationFrame(tick); // fui-lint-ignore: R15 550W quantum thinking synaptic canvas; pauses when hidden/fullscreen/frozen/reduced-motion
    }
  }

  function syncLoop(forceDom = false) {
    if (destroyed) return;
    const nowWall = Date.now();
    const state = effectiveState(nowWall);
    if (!state) {
      stopRaf();
      if (containerEl) containerEl.hidden = true;
      savedApplied = false;
      lastDomKey = '';
      lastElapsedTxt = '';
      return;
    }
    showMatrixIfNeeded();
    syncDomReadouts(state, nowWall, forceDom);
    renderCanvas(state, win?.performance?.now?.() ?? nowWall);
    if (frozen || isDocHidden() || isReduced()) { stopRaf(); return; }
    if (!rafId && win?.requestAnimationFrame) {
      rafId = win.requestAnimationFrame(tick); // fui-lint-ignore: R15 550W quantum thinking synaptic canvas; pauses when hidden/frozen/reduced-motion
    }
  }

  const clearPreviewTimer = () => { if (previewTimer) { clearTimeout(previewTimer); previewTimer = 0; } };
  const closeOverlay = () => {
    clearPreviewTimer();
    previewUntil = 0;
    if (liveState) closedTurnId = liveState.turnId;
    syncLoop();
  };
  const onSync = () => syncLoop();
  const onResize = () => {
    const state = effectiveState(Date.now());
    if (state && containerEl && !containerEl.hidden) renderCanvas(state, win?.performance?.now?.() ?? Date.now());
  };
  const detachDrag = null;

  doc?.addEventListener?.('visibilitychange', onSync);
  doc?.addEventListener?.('fullscreenchange', onSync);
  reducedQuery?.addEventListener?.('change', onSync);
  closeBtn?.addEventListener?.('click', closeOverlay);
  win?.addEventListener?.('resize', onResize);

  let resizeObs = null;
  if (win?.ResizeObserver && canvasEl) {
    resizeObs = new win.ResizeObserver(() => {
      const state = effectiveState(Date.now());
      if (state && containerEl && !containerEl.hidden) renderCanvas(state, win?.performance?.now?.() ?? Date.now());
    });
    resizeObs.observe(canvasEl);
  }

  return {
    update(thinkingPayload) {
      const next = normalizePayload(thinkingPayload, Date.now());
      if (!next) { liveState = null; closedTurnId = null; }
      else { if (closedTurnId && next.turnId !== closedTurnId) closedTurnId = null; liveState = next; }
      syncLoop();
    },
    preview(durationMs = 5200) {
      const ms = Number.isFinite(Number(durationMs)) && Number(durationMs) > 0 ? Number(durationMs) : 5200;
      const nowWall = Date.now();
      closedTurnId = null;
      previewStartedAt = nowWall;
      previewUntil = nowWall + ms;
      clearPreviewTimer();
      previewTimer = setTimeout(() => { previewTimer = 0; previewUntil = 0; syncLoop(); }, ms + 25);
      syncLoop(true);
    },
    setFrozen(nextFrozen) { frozen = Boolean(nextFrozen); syncLoop(); },
    refreshI18n() { syncLoop(true); },
    resetPosition() { dragCtrl.clearType(CARD_TYPE, containerEl); },
    isVisible() { return Boolean(!destroyed && (containerEl ? !containerEl.hidden : effectiveState(Date.now()))); },
    destroy() {
      destroyed = true;
      stopRaf();
      clearPreviewTimer();
      detachDrag?.();
      resizeObs?.disconnect();
      doc?.removeEventListener?.('visibilitychange', onSync);
      reducedQuery?.removeEventListener?.('change', onSync);
      closeBtn?.removeEventListener?.('click', closeOverlay);
      win?.removeEventListener?.('resize', onResize);
    },
  };
}
