/** Factory-injected controller for the Stage Infinity thinking matrix. */
import { t } from './i18n.js';
import { THINK_STAGES, drawQuantumPulseMatrix } from './stage-think-canvas.js';
import { findHitTarget } from './brain/infinity-particle-engine.js';
import { disposeGpuRenderer, getInfinityStyle, setInfinityStyle } from './brain/infinity-gpu-renderer.js';
import { createHudCardDrag } from './hud/card-drag.js';
import { normalizeThinkPayload, resolveThinkState } from './stage-think-state.js';
const CARD_TYPE = 'think-matrix';
const tr = (key, fallback) => { const v = t(key); return v === key ? fallback : v; };
const clampPitch = (v) => Math.max(-0.68, Math.min(0.68, v));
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
  let resizeObs = null;
  const isReduced = () => Boolean(reducedQuery?.matches);
  const isDocHidden = () => Boolean(doc?.hidden);
  const isCoveredByFs = () => {
    const fs = doc?.fullscreenElement;
    if (!fs) return false;
    const target = containerEl || canvasEl;
    if (target && typeof fs.contains === 'function') return !fs.contains(target);
    return fs !== doc?.documentElement && fs !== doc?.body;
  };
  const perfNow = () => win?.performance?.now?.() ?? Date.now();
  function effectiveState(nowWall) {
    return resolveThinkState({ liveState, closedTurnId, previewUntil, ambientDismissed, previewStartedAt, nowWall });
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
    lastCanvasDrawAt = nowMs;
    const rect = canvasEl?.getBoundingClientRect?.();
    if (rect && (rect.width < 2 || rect.height < 2)) {
      hitTargets = [];
      return false;
    }
    const ctx = canvasEl?.getContext?.('2d');
    if (!ctx || !state) return false;
    if (lastSimAt && nowMs - lastSimAt > 500) lastSimAt = lastOrbitAt = nowMs;
    const dtMs = lastSimAt ? Math.max(0, Math.min(100, nowMs - lastSimAt)) : 0;
    lastSimAt = nowMs;
    currentSpeed += ((state.isAmbient ? 0.58 : 1.65) - currentSpeed) * (1 - Math.exp(-dtMs / 420));
    simMs += dtMs * currentSpeed;
    advanceOrbit(nowMs);
    drawQuantumPulseMatrix(ctx, canvasEl, state, simMs, {
      dpr: Math.min(win?.devicePixelRatio || 1, 1.5), reduced: isReduced(), frozen,
      yaw: orbitYaw, pitch: orbitPitch, hoveredId: hoverTarget?.id || null, memoryFragments,
      onHitTargets: (targets) => { hitTargets = targets; },
    });
    return true;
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
    if (!state || frozen || isDocHidden() || isCoveredByFs()) {
      if (containerEl) containerEl.hidden = !state;
      if (!state) { savedApplied = false; syncLayerThink(false); }
      if (state && !isDocHidden() && !isCoveredByFs()) {
        syncDomReadouts(state, nowWall);
        try { renderCanvas(state, perfNow()); } catch { /* recover next frame */ }
      }
      return;
    }
    showMatrixIfNeeded(state); syncDomReadouts(state, nowWall);
    const now = perfNow();
    if (now - lastCanvasDrawAt >= (state.isAmbient ? 42 : 33)) {
      try { if (!renderCanvas(state, now) && resizeObs) return; } catch { /* recover next frame */ }
    }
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
    showMatrixIfNeeded(state); syncDomReadouts(state, nowWall, forceDom);
    if (!isDocHidden() && !isCoveredByFs()) {
      try { if (!renderCanvas(state, perfNow()) && resizeObs) { stopRaf(); return; } } catch { /* recover next frame */ }
    }
    if (frozen || isDocHidden() || isCoveredByFs() || isReduced()) { stopRaf(); return; }
    if (!rafId && win?.requestAnimationFrame) rafId = win.requestAnimationFrame(tick); // fui-lint-ignore: R15 canvas pauses when hidden/frozen/reduced-motion
  }

  const clearPreviewTimer = () => { if (previewTimer) { clearTimeout(previewTimer); previewTimer = 0; } };
  const closeOverlay = () => { clearPreviewTimer(); previewUntil = 0; ambientDismissed = true; if (liveState) closedTurnId = liveState.turnId; syncLoop(); };
  const onSync = () => {
    // A WebView resume can leave a pending callback undelivered.
    stopRaf();
    syncLoop();
  };
  const onResize = () => {
    const state = effectiveState(Date.now());
    if (state && containerEl && !containerEl.hidden) syncLoop();
  };
  const pointerPos = (ev) => {
    const rect = canvasEl?.getBoundingClientRect?.() || { left: 0, top: 0 };
    return { x: (ev.clientX ?? 0) - (rect.left || 0), y: (ev.clientY ?? 0) - (rect.top || 0) };
  };
  const onCanvasDown = (ev) => {
    if ((typeof ev.button === 'number' && ev.button !== 0) || !effectiveState(Date.now())) return;
    if (!rafId && !frozen && !isReduced() && !isDocHidden()) syncLoop();
    dragging = { id: ev.pointerId ?? null, x: ev.clientX ?? 0, y: ev.clientY ?? 0, at: perfNow() };
    yawSpeed = 0; pitchSpeed = 0; lastInputAt = dragging.at;
    if (ev.pointerId != null) canvasEl?.setPointerCapture?.(ev.pointerId);
    ev.preventDefault?.();
  };
  const onCanvasMove = (ev) => {
    const state = effectiveState(Date.now());
    if (!state) return;
    if (!rafId && !frozen && !isReduced() && !isDocHidden()) syncLoop();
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
  win?.addEventListener?.('focus', onSync);
  win?.addEventListener?.('pageshow', onSync);
  win?.addEventListener?.('moss-window-restored', onSync);
  reducedQuery?.addEventListener?.('change', onSync);
  closeBtn?.addEventListener?.('click', closeOverlay); styleBtn?.addEventListener?.('click', onStyleClick);
  win?.addEventListener?.('moss-infinity-style', onStyleChange); win?.addEventListener?.('resize', onResize);
  const pointerHandlers = [['pointerdown', onCanvasDown], ['pointermove', onCanvasMove], ['pointerup', onCanvasUp],
    ['pointercancel', onCanvasUp], ['pointerleave', onCanvasLeave], ['dblclick', onCanvasDblClick]];
  pointerHandlers.forEach(([name, fn]) => canvasEl?.addEventListener?.(name, fn));
  if (win?.ResizeObserver && canvasEl) {
    resizeObs = new win.ResizeObserver(onResize); resizeObs.observe(canvasEl);
  }
  onStyleChange(); syncLoop(true);

  return {
    update(thinkingPayload) {
      const next = normalizeThinkPayload(thinkingPayload, Date.now());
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
      win?.removeEventListener?.('focus', onSync);
      win?.removeEventListener?.('pageshow', onSync);
      win?.removeEventListener?.('moss-window-restored', onSync);
      reducedQuery?.removeEventListener?.('change', onSync);
      closeBtn?.removeEventListener?.('click', closeOverlay); styleBtn?.removeEventListener?.('click', onStyleClick);
      win?.removeEventListener?.('moss-infinity-style', onStyleChange); win?.removeEventListener?.('resize', onResize);
      pointerHandlers.forEach(([name, fn]) => canvasEl?.removeEventListener?.(name, fn)); disposeGpuRenderer('stage');
    },
  };
}
