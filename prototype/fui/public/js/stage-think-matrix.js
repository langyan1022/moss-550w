/** Factory-injected controller for the Stage Infinity thinking matrix. */
import { t } from './i18n.js';
import { THINK_STAGES, drawQuantumPulseMatrix } from './stage-think-canvas.js';
import { findHitTarget } from './brain/infinity-particle-engine.js';
import { disposeGpuRenderer, getInfinityStyle, setInfinityStyle } from './brain/infinity-gpu-renderer.js';
import { createHudCardDrag } from './hud/card-drag.js';
const STAGE_IDX = Object.fromEntries(THINK_STAGES.map((s, i) => [s.id, i]));
const CARD_TYPE = 'think-matrix';
const tr = (key, fallback) => { const v = t(key); return v === key ? fallback : v; };
const clampPitch = (v) => Math.max(-0.68, Math.min(0.68, v));
const AMBIENT_STATE = { turnId: '__ambient__', phase: 'perceive', phaseIdx: 0, startedAtMs: 0,
  route: '', model: '', toolCount: 0, activeToolLabel: '', memoryHits: 0, detail: '', isError: false, isAmbient: true };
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
  const items = rawTools.map((x) => (typeof x === 'string'
    ? { label: x.trim(), status: '' }
    : { label: String(x?.label || x?.name || '').trim(), status: String(x?.status || '').toLowerCase() }
  )).filter((x) => x.label);
  const running = items.find((x) => x.status === 'running');
  return { toolCount: items.length, activeToolLabel: running ? running.label : (items.at(-1)?.label || '') };
}
function normalizePayload(raw, nowWall) {
  if (!raw || typeof raw !== 'object') return null;
  const phase = normalizePhase(raw.phase);
  const { toolCount, activeToolLabel } = extractActiveTool(raw.active_tools);
  return {
    turnId: String(raw.turn_id || raw.id || '__live__'), phase, phaseIdx: STAGE_IDX[phase] ?? 0,
    startedAtMs: parseStartMs(raw, nowWall), route: String(raw.route || '').trim(),
    model: String(raw.model || '').trim(), toolCount, activeToolLabel,
    memoryHits: Math.max(0, Math.round(Number(raw.memory_hits) || 0)),
    detail: String(raw.detail || '').trim(),
    isError: Boolean(raw.error || String(raw.route || '').toLowerCase().includes('error')),
  };
}
export function createStageThinkMatrix({ containerEl, layerEl, headEl, canvasEl, phaseEl, elapsedEl, metaEl, closeBtn, styleBtn } = {}) {
  const doc = containerEl?.ownerDocument || canvasEl?.ownerDocument || null;
  const win = doc?.defaultView || (typeof window !== 'undefined' ? window : null);
  const reducedQuery = win?.matchMedia ? win.matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };
  const dragCtrl = createHudCardDrag();
  let liveState = null, closedTurnId = null, previewUntil = 0, previewStartedAt = 0, previewTimer = 0, ambientDismissed = false;
  let frozen = false, rafId = 0, lastDomKey = '', lastElapsedTxt = '', savedApplied = false, destroyed = false;
  let orbitYaw = 0.28, orbitPitch = 0.26, yawSpeed = 0, pitchSpeed = 0, lastOrbitAt = 0, lastInputAt = 0;
  let dragging = null, hoverTarget = null, hitTargets = [], memoryFragments = [], lastCanvasDrawAt = 0;
  let simMs = 0, lastSimAt = 0, currentSpeed = 0.58;
  const isReduced = () => Boolean(reducedQuery?.matches);
  const isDocHidden = () => Boolean(doc?.hidden);
  const perfNow = () => win?.performance?.now?.() ?? Date.now();
  function effectiveState(nowWall) {
    if (liveState && liveState.turnId !== closedTurnId) return { ...liveState, isPreview: false };
    if (previewUntil <= nowWall) return ambientDismissed ? null : AMBIENT_STATE;
    const idx = Math.min(THINK_STAGES.length - 1, Math.floor((Math.max(0, nowWall - previewStartedAt) / 750) % THINK_STAGES.length));
    const st = THINK_STAGES[idx];
    return {
      turnId: '__preview__', phase: st.id, phaseIdx: idx, startedAtMs: previewStartedAt,
      route: '550W-CORE', model: 'QUANTUM-SYNAPSE', toolCount: idx >= 3 ? 1 : 0,
      activeToolLabel: idx >= 3 ? 'SAG 知识图谱检索' : '', memoryHits: idx >= 1 ? 3 : 0,
      detail: tr('think.active_hint', '6-stage cognitive telemetry'), isError: false, isPreview: true,
    };
  }
  function makeBadge(value, state) {
    const span = doc.createElement('span');
    span.className = 'fui-badge fui-num';
    if (state) span.dataset.state = state;
    span.textContent = value;
    return span;
  }
  function writeHoverMeta(state) {
    if (!metaEl || !hoverTarget) return;
    const tag = hoverTarget.kind === 'brain' ? '550W BRAIN'
      : hoverTarget.kind === 'node' ? 'STAGE' : String(hoverTarget.id || '').startsWith('live-memory-')
        ? 'MEM' : String(hoverTarget.kind || 'MEM').toUpperCase();
    const detail = hoverTarget.kind === 'brain'
      ? `${THINK_STAGES[state.phaseIdx]?.short || 'PERCEIVE'} · MEM ${state.memoryHits}`
      : (hoverTarget.detail || '');
    metaEl.textContent = `${hoverTarget.kind === 'brain' ? '' : `${tag} · `}${hoverTarget.label}${detail ? ` · ${detail}` : ''}`.slice(0, 110);
  }
  function syncDomReadouts(state, nowWall, force = false) {
    if (!state) return;
    if (elapsedEl) {
      const sec = Math.max(0, (nowWall - state.startedAtMs) / 1000).toFixed(2).padStart(5, '0');
      const txt = state.isAmbient ? '' : t('think.elapsed', { sec });
      if (txt !== lastElapsedTxt || force) { lastElapsedTxt = txt; elapsedEl.textContent = txt; }
    }
    const stage = THINK_STAGES[state.phaseIdx] || THINK_STAGES[0];
    const phaseLabel = tr(`think.stage_${stage.id}`, stage.short);
    const key = [state.isAmbient, state.isPreview, stage.id, state.route, state.model, state.memoryHits,
      state.toolCount, state.activeToolLabel, state.detail, phaseLabel].join('|');
    if (!force && key === lastDomKey) return;
    lastDomKey = key;
    if (phaseEl) {
      phaseEl.textContent = state.isAmbient ? tr('think.ambient_idle', 'MIND · IDLE') : `${stage.code} · ${phaseLabel}`;
      phaseEl.dataset.state = state.isAmbient ? 'data' : state.isError ? 'crit' : (state.isPreview ? 'data' : (stage.id === 'affect' ? 'ok' : 'warn'));
    }
    if (metaEl && doc) {
      const nodes = [];
      if (state.isPreview) nodes.push(makeBadge(tr('think.preview_badge', 'PREVIEW'), 'data'));
      if (!state.isAmbient && state.route) nodes.push(makeBadge(state.route.toUpperCase(), state.isError ? 'crit' : 'ok'));
      if (!state.isAmbient && state.model) nodes.push(makeBadge(state.model.slice(0, 18), 'data'));
      if (!state.isAmbient && state.memoryHits > 0) nodes.push(makeBadge(`MEM ${state.memoryHits}`, 'data'));
      if (!state.isAmbient && state.activeToolLabel) {
        const tag = state.toolCount > 1 ? `${state.activeToolLabel.slice(0, 20)} +${state.toolCount - 1}` : state.activeToolLabel.slice(0, 26);
        nodes.push(makeBadge(tag, 'warn'));
      } else if (!state.isAmbient && state.toolCount > 0) nodes.push(makeBadge(`TOOLS ${state.toolCount}`, 'warn'));
      if (!state.isAmbient && state.detail && state.detail !== state.activeToolLabel) {
        const det = doc.createElement('span');
        det.className = 'moss-think-matrix__detail fui-num'; det.textContent = state.detail.slice(0, 44);
        nodes.push(det);
      }
      metaEl.replaceChildren(...nodes);
      if (hoverTarget && (!state.isAmbient || hoverTarget.kind !== 'brain')) writeHoverMeta(state);
    }
    if (headEl) headEl.title = tr('hud.drag_hint', 'Drag to move · Double-click to reset');
    if (closeBtn) {
      const label = tr('think.close', 'Close');
      closeBtn.setAttribute('aria-label', label); closeBtn.title = label;
    }
  }
  function advanceOrbit(nowMs) {
    const dt = lastOrbitAt ? Math.max(0, Math.min(0.1, (nowMs - lastOrbitAt) / 1000)) : 0;
    lastOrbitAt = nowMs;
    if (dragging || frozen || isReduced()) return;
    orbitYaw += yawSpeed * dt; orbitPitch = clampPitch(orbitPitch + pitchSpeed * dt);
    const decay = Math.exp(-dt * 4.5); yawSpeed *= decay; pitchSpeed *= decay;
    if (nowMs - lastInputAt > 2200) orbitYaw += (0.24 + Math.sin(nowMs / 1000 * 0.42) * 0.34 - orbitYaw) * (1 - Math.exp(-dt * 1.4));
  }
  function renderCanvas(state, nowMs) {
    const ctx = canvasEl?.getContext?.('2d');
    if (!ctx || !state) return;
    const dtMs = lastSimAt ? Math.max(0, Math.min(100, nowMs - lastSimAt)) : 0;
    lastSimAt = nowMs;
    currentSpeed += ((state.isAmbient ? 0.58 : 1.65) - currentSpeed) * (1 - Math.exp(-dtMs / 420));
    simMs += dtMs * currentSpeed; lastCanvasDrawAt = nowMs;
    advanceOrbit(nowMs);
    drawQuantumPulseMatrix(ctx, canvasEl, state, simMs, {
      dpr: Math.min(win?.devicePixelRatio || 1, 1.5), reduced: isReduced(), frozen,
      yaw: orbitYaw, pitch: orbitPitch, hoveredId: hoverTarget?.id || null, memoryFragments,
      onHitTargets: (targets) => { hitTargets = targets; },
    });
  }

  function syncLayerThink(on) { const l = layerEl || containerEl?.parentElement; if (l?.dataset) { if (on) l.dataset.thinkActive = 'true'; else delete l.dataset.thinkActive; } }
  function stopRaf() { if (rafId && win?.cancelAnimationFrame) win.cancelAnimationFrame(rafId); rafId = 0; }
  function showMatrixIfNeeded(state) {
    if (!containerEl) return;
    containerEl.hidden = false; syncLayerThink(true);
    containerEl.dataset.thinkMode = state.isAmbient ? 'ambient' : 'active';
    if (!savedApplied) {
      savedApplied = true;
      if (containerEl.dataset?.dragged) delete containerEl.dataset.dragged;
      if (containerEl.style) { containerEl.style.left = ''; containerEl.style.top = ''; }
    }
  }

  function tick() {
    rafId = 0;
    if (destroyed) return;
    const nowWall = Date.now(), state = effectiveState(nowWall);
    if (!state || frozen || isDocHidden() || Boolean(doc?.fullscreenElement)) {
      if (containerEl) containerEl.hidden = !state;
      if (!state) { savedApplied = false; syncLayerThink(false); }
      if (state && !isDocHidden() && !doc?.fullscreenElement) {
        syncDomReadouts(state, nowWall); renderCanvas(state, perfNow());
      }
      return;
    }
    showMatrixIfNeeded(state); syncDomReadouts(state, nowWall);
    const now = perfNow();
    if (now - lastCanvasDrawAt >= (state.isAmbient ? 42 : 33)) renderCanvas(state, now);
    if (!isReduced() && win?.requestAnimationFrame) rafId = win.requestAnimationFrame(tick); // fui-lint-ignore: R15 canvas pauses when hidden/fullscreen/frozen/reduced-motion
  }

  function syncLoop(forceDom = false) {
    if (destroyed) return;
    const nowWall = Date.now(), state = effectiveState(nowWall);
    if (!state) {
      stopRaf(); if (containerEl) containerEl.hidden = true; syncLayerThink(false);
      savedApplied = false; lastDomKey = ''; lastElapsedTxt = ''; hitTargets = []; hoverTarget = null;
      return;
    }
    showMatrixIfNeeded(state); syncDomReadouts(state, nowWall, forceDom); renderCanvas(state, perfNow());
    if (frozen || isDocHidden() || isReduced()) { stopRaf(); return; }
    if (!rafId && win?.requestAnimationFrame) rafId = win.requestAnimationFrame(tick); // fui-lint-ignore: R15 canvas pauses when hidden/frozen/reduced-motion
  }

  const clearPreviewTimer = () => { if (previewTimer) { clearTimeout(previewTimer); previewTimer = 0; } };
  const closeOverlay = () => { clearPreviewTimer(); previewUntil = 0; ambientDismissed = true; if (liveState) closedTurnId = liveState.turnId; syncLoop(); };
  const onSync = () => syncLoop();
  const onResize = () => {
    const state = effectiveState(Date.now());
    if (state && containerEl && !containerEl.hidden) renderCanvas(state, perfNow());
  };
  const pointerPos = (ev) => {
    const rect = canvasEl?.getBoundingClientRect?.() || { left: 0, top: 0 };
    return { x: (ev.clientX ?? 0) - (rect.left || 0), y: (ev.clientY ?? 0) - (rect.top || 0) };
  };
  const onCanvasDown = (ev) => {
    if ((typeof ev.button === 'number' && ev.button !== 0) || !effectiveState(Date.now())) return;
    dragging = { id: ev.pointerId ?? null, x: ev.clientX ?? 0, y: ev.clientY ?? 0, at: perfNow() };
    yawSpeed = 0; pitchSpeed = 0; lastInputAt = dragging.at;
    if (ev.pointerId != null) canvasEl?.setPointerCapture?.(ev.pointerId);
    ev.preventDefault?.();
  };
  const onCanvasMove = (ev) => {
    const state = effectiveState(Date.now());
    if (!state) return;
    const now = perfNow();
    if (dragging && (dragging.id == null || ev.pointerId == null || dragging.id === ev.pointerId)) {
      const dx = (ev.clientX ?? dragging.x) - dragging.x, dy = (ev.clientY ?? dragging.y) - dragging.y;
      const dt = Math.max(0.016, (now - dragging.at) / 1000);
      orbitYaw += dx * 0.006; orbitPitch = clampPitch(orbitPitch + dy * 0.0045);
      yawSpeed = dx * 0.006 / dt; pitchSpeed = dy * 0.0045 / dt;
      dragging.x = ev.clientX ?? dragging.x; dragging.y = ev.clientY ?? dragging.y; dragging.at = now;
      lastInputAt = now; renderCanvas(state, now); ev.preventDefault?.(); return;
    }
    const p = pointerPos(ev), next = findHitTarget(hitTargets, p.x, p.y);
    if (next?.id !== hoverTarget?.id) {
      hoverTarget = next; lastInputAt = now;
      if (next && (!state.isAmbient || next.kind !== 'brain')) writeHoverMeta(state); else syncDomReadouts(state, Date.now(), true);
      renderCanvas(state, now);
    }
  };
  const onCanvasUp = (ev) => {
    if (!dragging || (dragging.id != null && ev.pointerId != null && dragging.id !== ev.pointerId)) return;
    try { if (ev.pointerId != null) canvasEl?.releasePointerCapture?.(ev.pointerId); } catch { /* capture already released */ }
    dragging = null; lastInputAt = perfNow();
  };
  const onCanvasLeave = () => {
    if (!hoverTarget) return;
    hoverTarget = null;
    const state = effectiveState(Date.now());
    if (state) { syncDomReadouts(state, Date.now(), true); renderCanvas(state, perfNow()); }
  };
  const onCanvasDblClick = () => {
    orbitYaw = 0.28; orbitPitch = 0.26; yawSpeed = 0; pitchSpeed = 0;
    lastInputAt = perfNow(); onResize();
  };
  const onStyleClick = () => setInfinityStyle(getInfinityStyle() === 'beam' ? 'aura' : 'beam'),
    onStyleChange = () => { if (styleBtn) styleBtn.textContent = getInfinityStyle() === 'beam' ? '光束' : '灵气'; onResize(); };
  doc?.addEventListener?.('visibilitychange', onSync);
  doc?.addEventListener?.('fullscreenchange', onSync);
  reducedQuery?.addEventListener?.('change', onSync);
  closeBtn?.addEventListener?.('click', closeOverlay); styleBtn?.addEventListener?.('click', onStyleClick);
  win?.addEventListener?.('moss-infinity-style', onStyleChange); win?.addEventListener?.('resize', onResize);
  const pointerHandlers = [['pointerdown', onCanvasDown], ['pointermove', onCanvasMove], ['pointerup', onCanvasUp],
    ['pointercancel', onCanvasUp], ['pointerleave', onCanvasLeave], ['dblclick', onCanvasDblClick]];
  pointerHandlers.forEach(([name, fn]) => canvasEl?.addEventListener?.(name, fn));
  let resizeObs = null;
  if (win?.ResizeObserver && canvasEl) {
    resizeObs = new win.ResizeObserver(onResize); resizeObs.observe(canvasEl);
  }
  onStyleChange(); syncLoop(true);

  return {
    update(thinkingPayload) {
      const next = normalizePayload(thinkingPayload, Date.now());
      if (!next) { liveState = null; closedTurnId = null; }
      else { if (next.turnId !== closedTurnId) { closedTurnId = null; ambientDismissed = false; } liveState = next; }
      syncLoop();
    },
    preview(durationMs = 5200) {
      const ms = Number.isFinite(Number(durationMs)) && Number(durationMs) > 0 ? Number(durationMs) : 5200;
      const nowWall = Date.now(); closedTurnId = null; ambientDismissed = false;
      previewStartedAt = nowWall; previewUntil = nowWall + ms;
      clearPreviewTimer();
      previewTimer = setTimeout(() => { previewTimer = 0; previewUntil = 0; syncLoop(); }, ms + 25);
      syncLoop(true);
    },
    setFrozen(nextFrozen) { frozen = Boolean(nextFrozen); syncLoop(); },
    setMemoryFragments(fragments) { memoryFragments = Array.isArray(fragments) ? fragments.slice(0, 28) : []; onResize(); },
    refreshI18n() { syncLoop(true); },
    resetPosition() { dragCtrl.clearType(CARD_TYPE, containerEl); },
    isVisible() { return Boolean(!destroyed && (containerEl ? !containerEl.hidden : effectiveState(Date.now()))); },
    destroy() {
      destroyed = true; stopRaf(); clearPreviewTimer(); resizeObs?.disconnect(); syncLayerThink(false);
      doc?.removeEventListener?.('visibilitychange', onSync);
      doc?.removeEventListener?.('fullscreenchange', onSync);
      reducedQuery?.removeEventListener?.('change', onSync);
      closeBtn?.removeEventListener?.('click', closeOverlay); styleBtn?.removeEventListener?.('click', onStyleClick);
      win?.removeEventListener?.('moss-infinity-style', onStyleChange); win?.removeEventListener?.('resize', onResize);
      pointerHandlers.forEach(([name, fn]) => canvasEl?.removeEventListener?.(name, fn)); disposeGpuRenderer('stage');
    },
  };
}
