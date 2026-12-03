/** MOSS 550W Brain Deck infinity ribbon and turn trace controller. */
import { formatClock, getLocale, t } from '../i18n.js';
import { buildMemoryOrbs, createInfinityParticles, findHitTarget, renderInfinityBrain } from './infinity-particle-engine.js';
import { disposeGpuRenderer, getInfinityStyle, renderInfinityGpu, setInfinityStyle } from './infinity-gpu-renderer.js';

const REPLAY_MS = 1800;
const tr = (key, fallback) => { const value = t(key); return value === key ? fallback : value; };

function routeState(route) {
  const value = String(route || '').toLowerCase();
  if (value.includes('failover') || value.includes('error')) return 'warn';
  return (value === 'local' || value === 'direct_rule' || value === 'direct') ? 'ok' : 'data';
}

function localizedEmotionLabel(emo) {
  if (!emo?.id) return '';
  const key = `emotion.${emo.id}`;
  const label = t(key);
  if (label !== key) return label;
  return getLocale().startsWith('zh') ? (emo.label_zh || emo.label_en || emo.id) : (emo.label_en || emo.label_zh || emo.id);
}

function buildStageModel(rec) {
  const raw = rec?.stages && typeof rec.stages === 'object' ? rec.stages : {};
  const soulN = rec?.soulHits?.length || 0;
  const sagN = rec?.sagHits?.length || 0;
  const rsiN = rec?.rsiApplied?.length || 0;
  const blkN = rec?.rsiSuppressed?.length || 0;
  const memN = soulN + sagN + rsiN + blkN;
  const toolsN = rec?.tools?.length || 0;
  const route = routeState(rec?.route);
  const emo = rec?.emotion?.id ? rec.emotion : null;
  const memSub = memN
    ? [soulN ? `S${soulN}` : '', sagN ? `G${sagN}` : '', rsiN ? `R+${rsiN}` : '', blkN ? `B${blkN}` : ''].filter(Boolean).join(' ')
    : tr('trace.none', 'NONE');
  const routeSub = [rec?.model ? rec.model.slice(0, 10) : String(rec?.route || 'local').toUpperCase(), rec?.replyMs != null ? `${rec.replyMs}ms` : ''].filter(Boolean).join(' · ');
  return [
    { id: 'perceive', idx: 0, code: '01', name: 'PERCEIVE', sub: tr('think.stage_perceive', 'PERCEIVE'), fired: raw.perceive !== false, state: 'ok' },
    { id: 'memory', idx: 1, code: '02', name: 'MEMORY', sub: memSub, fired: raw.memory !== undefined ? Boolean(raw.memory) : memN > 0, state: blkN ? 'warn' : 'data' },
    { id: 'route', idx: 2, code: '03', name: 'ROUTE', sub: routeSub, fired: raw.route !== undefined ? Boolean(raw.route) : Boolean(rec?.route || rec?.model), state: route },
    { id: 'tools', idx: 3, code: '04', name: 'TOOLS', sub: toolsN ? `${toolsN} TOOLS` : 'DIRECT', fired: raw.tools !== undefined ? Boolean(raw.tools) : toolsN > 0, state: toolsN ? 'ok' : 'idle' },
    { id: 'synthesize', idx: 4, code: '05', name: 'SYNTH', sub: tr('think.stage_synthesize', 'SYNTH'), fired: raw.synthesize !== undefined ? Boolean(raw.synthesize) : Boolean(rec), state: route === 'warn' ? 'warn' : 'ok' },
    { id: 'affect', idx: 5, code: '06', name: 'AFFECT', sub: emo ? (emo.code || localizedEmotionLabel(emo).slice(0, 10).toUpperCase()) : 'CALM', fired: raw.affect !== undefined ? Boolean(raw.affect) : Boolean(emo), state: emo?.state || 'data' },
  ];
}

export function createNeuralVisualizer({ containerEl, canvasEl, replayBtn, styleBtn, metaEl, stageBarEl } = {}) {
  const doc = containerEl?.ownerDocument || canvasEl?.ownerDocument || null;
  const win = doc?.defaultView || (typeof window !== 'undefined' ? window : null);
  const reducedQuery = win?.matchMedia ? win.matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };
  const particles = createInfinityParticles(540);
  let fragments = [];
  let memoryOrbs = buildMemoryOrbs();
  let currentRec = null;
  let visible = false;
  let destroyed = false;
  let rafId = 0;
  let lastTickMs = 0;
  let lastDrawMs = 0;
  let replayStartMs = 0;
  let replayProgress = 1;
  let replayActive = false;
  let cometPhaseOffset = 0;
  let yaw = 0.28;
  let pitch = 0.26;
  let zoom = 9.2;
  let velocityYaw = 0;
  let velocityPitch = 0;
  let lastPointerMs = 0;
  let dragging = null;
  let draggedClick = false;
  let hovered = null;
  let hitTargets = [];
  let cachedWidth = 0;
  let cachedHeight = 0;
  let cachedStages = buildStageModel(null);

  const isReduced = () => Boolean(reducedQuery?.matches);
  const isDocHidden = () => Boolean(doc?.hidden);
  const clock = () => win?.performance?.now?.() ?? Date.now();
  const stopRaf = () => { if (rafId && win?.cancelAnimationFrame) win.cancelAnimationFrame(rafId); rafId = 0; lastTickMs = 0; };
  function measureCanvas(entryRect = null) {
    if (!canvasEl) return;
    const rect = entryRect || canvasEl.getBoundingClientRect?.() || {};
    const w = Math.round(rect.width || canvasEl.clientWidth || canvasEl.width || 640);
    const h = Math.round(rect.height || canvasEl.clientHeight || canvasEl.height || 260);
    if (w >= 64 && h >= 64) { cachedWidth = Math.max(320, w); cachedHeight = Math.max(116, h); }
  }
  const requestLoop = () => {
    if (rafId || destroyed || !visible || isDocHidden() || isReduced() || !win?.requestAnimationFrame) return;
    rafId = win.requestAnimationFrame(tick); // fui-lint-ignore: R15 3D neural orbit pauses when hidden or reduced-motion
  };

  function makeChip(label, value, state) {
    const chip = doc.createElement('span');
    chip.className = 'fui-badge fui-num';
    if (state) chip.dataset.state = state;
    chip.textContent = label ? `${label} ${value}` : String(value);
    return chip;
  }

  function syncHoverMeta() {
    if (!hovered || !metaEl) return;
    if (hovered.id === 'brain') {
      const memoryN = (currentRec?.soulHits?.length || 0) + (currentRec?.sagHits?.length || 0) + (currentRec?.rsiApplied?.length || 0);
      metaEl.textContent = `550W BRAIN · ${String(currentRec?.route || 'STANDBY').toUpperCase()} · MEM ${memoryN} · TOOLS ${currentRec?.tools?.length || 0}`;
      return;
    }
    const stage = cachedStages.find((item) => item.id === hovered.id);
    const kind = stage ? 'STAGE' : String(hovered.kind || 'MEMORY').toUpperCase();
    const detail = stage ? stage.sub : hovered.detail;
    metaEl.textContent = `${kind} · ${hovered.label}${detail ? ` · ${String(detail).slice(0, 72)}` : ''}`;
  }

  function syncDom() {
    if (replayBtn) {
      replayBtn.disabled = !currentRec;
      replayBtn.textContent = tr('think.replay', 'Replay');
    }
    if (!currentRec) {
      if (metaEl) metaEl.textContent = tr('think.topology_empty', 'Select a turn trace to inspect cognitive topology.');
      if (stageBarEl) stageBarEl.replaceChildren();
      syncHoverMeta();
      return;
    }
    if (metaEl) {
      const stamp = currentRec.createdAt ? formatClock(currentRec.createdAt) : '--:--:--';
      const preview = currentRec.userPreview ? currentRec.userPreview.slice(0, 44) : (currentRec.turnId ? `#${String(currentRec.turnId).slice(0, 10)}` : 'TURN');
      metaEl.textContent = `${stamp} · ${preview}`;
    }
    if (stageBarEl && doc) {
      const memN = (currentRec.soulHits?.length || 0) + (currentRec.sagHits?.length || 0) + (currentRec.rsiApplied?.length || 0);
      const toolsN = currentRec.tools?.length || 0;
      const chips = [
        makeChip('', [String(currentRec.route || '').toUpperCase(), currentRec.model].filter(Boolean).join(' / '), routeState(currentRec.route)),
        makeChip('LAT', currentRec.replyMs != null ? `${currentRec.replyMs}ms` : '—', 'data'),
        makeChip('MEM', memN, memN ? 'data' : 'idle'),
        makeChip('TOOLS', toolsN, toolsN ? 'ok' : 'idle'),
      ];
      if (currentRec.emotion?.id) chips.push(makeChip(currentRec.emotion.code || 'EMO', localizedEmotionLabel(currentRec.emotion), currentRec.emotion.state || 'data'));
      stageBarEl.replaceChildren(...chips);
    }
    syncHoverMeta();
  }

  function drawFrame(nowMs = clock()) {
    const ctx = canvasEl?.getContext?.('2d');
    if (!ctx) return;
    if (!cachedWidth || !cachedHeight) measureCanvas();
    const width = cachedWidth || 640;
    const height = cachedHeight || 260;
    const dpr = Math.max(1, Math.min(win?.devicePixelRatio || 1, 1.5));
    const pw = Math.round(width * dpr), ph = Math.round(height * dpr);
    if (canvasEl.width !== pw || canvasEl.height !== ph) { canvasEl.width = pw; canvasEl.height = ph; }
    const stages = cachedStages;
    const activeStageIdx = replayActive ? Math.min(5, Math.floor(replayProgress * 6)) : Math.max(0, stages.findLastIndex((stage) => stage.fired));
    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const renderOpts = {
      timeSec: isReduced() ? 0.42 : nowMs / 1000, dtSec: 1 / 30, yaw, pitch, zoom,
      stages, activeStageIdx, replayProgress, ambient: !replayActive,
      cometPhaseOffset,
      memoryOrbs, particles, hoveredId: hovered?.id || null, reducedMotion: isReduced(),
      isError: routeState(currentRec?.route) === 'warn',
      headerLeft: '550W INFINITY / COGNITIVE TRACE',
      headerRight: currentRec ? (replayActive ? `${Math.round(replayProgress * 100)}%` : String(currentRec.route || 'TRACE').toUpperCase()) : 'STANDBY',
    };
    let result = renderInfinityGpu(ctx, width, height, { ...renderOpts, key: 'brain', style: getInfinityStyle(), transparentBg: false });
    if (!result.rendered) result = renderInfinityBrain(ctx, width, height, renderOpts);
    ctx.restore();
    hitTargets = result?.hitTargets || [];
    if (hovered && !hitTargets.some((target) => target.id === hovered.id)) { hovered = null; syncDom(); }
  }

  function tick(nowMs) {
    rafId = 0;
    if (destroyed || !visible || isDocHidden() || isReduced()) return;
    const dt = lastTickMs ? Math.min(0.08, Math.max(0, (nowMs - lastTickMs) / 1000)) : 0;
    lastTickMs = nowMs;
    if (!dragging) {
      const idleMs = nowMs - lastPointerMs;
      if (idleMs >= 2200) {
        const tSec = nowMs / 1000;
        const targetYaw = 0.24 + Math.sin(tSec * 0.42) * 0.36;
        const targetPitch = 0.24 + Math.cos(tSec * 0.31) * 0.08;
        const ease = 1 - Math.exp(-dt * 1.4);
        yaw += (targetYaw - yaw) * ease;
        pitch += (targetPitch - pitch) * ease;
        velocityYaw = 0;
        velocityPitch = 0;
      } else {
        yaw += velocityYaw * dt;
        pitch = Math.max(-0.7, Math.min(0.7, pitch + velocityPitch * dt));
        const decay = Math.exp(-dt * 5);
        velocityYaw *= decay;
        velocityPitch *= decay;
      }
    }
    if (replayActive) {
      replayProgress = Math.min(1, Math.max(0, (nowMs - replayStartMs) / REPLAY_MS));
      if (replayProgress >= 1) {
        replayActive = false;
        cometPhaseOffset = 1.45 - nowMs / 1000 * 0.52;
      }
    }
    if (nowMs - lastDrawMs >= 32 || !lastDrawMs) { lastDrawMs = nowMs; drawFrame(nowMs); }
    requestLoop();
  }

  function replay() {
    if (destroyed || !currentRec) return;
    replayActive = !isReduced() && visible && !isDocHidden();
    replayProgress = replayActive ? 0 : 1;
    replayStartMs = clock();
    if (visible) drawFrame(replayStartMs);
    requestLoop();
  }

  function pointerXY(ev) {
    const rect = canvasEl.getBoundingClientRect();
    return { x: ev.clientX - rect.left, y: ev.clientY - rect.top };
  }

  function onPointerDown(ev) {
    if (ev.button != null && ev.button !== 0) return;
    const point = pointerXY(ev);
    dragging = { id: ev.pointerId, x: point.x, y: point.y, time: clock() };
    draggedClick = false;
    lastPointerMs = clock();
    velocityYaw = 0;
    velocityPitch = 0;
    canvasEl.setPointerCapture?.(ev.pointerId);
  }

  function onPointerMove(ev) {
    if (!canvasEl) return;
    const point = pointerXY(ev);
    if (dragging && ev.pointerId === dragging.id) {
      const nowMs = clock();
      const dx = point.x - dragging.x, dy = point.y - dragging.y;
      const dt = Math.max(0.016, (nowMs - dragging.time) / 1000);
      if (Math.abs(dx) + Math.abs(dy) > 0) draggedClick = true;
      yaw += dx * 0.008;
      pitch = Math.max(-0.7, Math.min(0.7, pitch + dy * 0.008));
      velocityYaw = Math.max(-2, Math.min(2, dx * 0.008 / dt));
      velocityPitch = Math.max(-2, Math.min(2, dy * 0.008 / dt));
      dragging = { ...dragging, x: point.x, y: point.y, time: nowMs };
      lastPointerMs = nowMs;
      if (hovered) { hovered = null; syncDom(); }
      if (visible) drawFrame(nowMs);
      return;
    }
    lastPointerMs = clock();
    const target = findHitTarget(hitTargets, point.x, point.y);
    if (target?.id !== hovered?.id) {
      hovered = target;
      syncDom();
      if (visible) drawFrame();
    }
  }

  function onPointerUp(ev) {
    if (!dragging || ev.pointerId !== dragging.id) return;
    dragging = null;
    lastPointerMs = clock();
    canvasEl.releasePointerCapture?.(ev.pointerId);
    if (visible) drawFrame();
    requestLoop();
  }

  function onPointerLeave() {
    if (dragging || !hovered) return;
    hovered = null;
    syncDom();
    if (visible) drawFrame();
  }

  function onDoubleClick() {
    yaw = 0.28;
    pitch = 0.26;
    zoom = 9.2;
    velocityYaw = 0;
    velocityPitch = 0;
    lastPointerMs = clock();
    if (visible) drawFrame();
  }

  const onCanvasClick = () => { if (!draggedClick && hovered && currentRec) replay(); };
  const onWheel = (ev) => { zoom = Math.max(6.2, Math.min(14, zoom + ev.deltaY * 0.008)); ev.preventDefault?.(); if (visible) drawFrame(); };
  const onStyleClick = () => setInfinityStyle(getInfinityStyle() === 'beam' ? 'aura' : 'beam');
  const onStyleChange = () => { if (styleBtn) styleBtn.textContent = getInfinityStyle() === 'beam' ? '光束' : '灵气'; if (visible) drawFrame(); };
  const onVisibility = () => { if (isDocHidden()) stopRaf(); else if (visible) { drawFrame(); requestLoop(); } };
  const onReduced = () => { stopRaf(); if (visible) { drawFrame(); requestLoop(); } };

  replayBtn?.addEventListener('click', replay);
  styleBtn?.addEventListener('click', onStyleClick);
  win?.addEventListener?.('moss-infinity-style', onStyleChange);
  canvasEl?.addEventListener('pointerdown', onPointerDown);
  canvasEl?.addEventListener('pointermove', onPointerMove);
  canvasEl?.addEventListener('pointerup', onPointerUp);
  canvasEl?.addEventListener('pointercancel', onPointerUp);
  canvasEl?.addEventListener('pointerleave', onPointerLeave);
  canvasEl?.addEventListener('dblclick', onDoubleClick);
  canvasEl?.addEventListener('click', onCanvasClick);
  canvasEl?.addEventListener('wheel', onWheel, { passive: false });
  doc?.addEventListener?.('visibilitychange', onVisibility);
  reducedQuery?.addEventListener?.('change', onReduced);

  let resizeObs = null;
  if (win?.ResizeObserver && canvasEl) {
    resizeObs = new win.ResizeObserver((entries) => {
      const cr = entries?.[0]?.contentRect;
      measureCanvas(cr);
      if (visible) drawFrame();
    });
    resizeObs.observe(canvasEl);
  }
  syncDom(); onStyleChange();

  function selectTrace(rec, { replay: shouldReplay = true } = {}) {
    currentRec = rec || null;
    cachedStages = buildStageModel(currentRec);
    memoryOrbs = buildMemoryOrbs(fragments, currentRec);
    hovered = null;
    syncDom();
    if (!currentRec || !shouldReplay) { replayActive = false; replayProgress = 1; if (visible) drawFrame(); requestLoop(); return; }
    replay();
  }

  return {
    selectTrace,
    setTrace: selectTrace,
    replay,
    setMemoryFragments(nextFragments) {
      fragments = Array.isArray(nextFragments) ? nextFragments.slice(0, 28) : [];
      memoryOrbs = buildMemoryOrbs(fragments, currentRec);
      if (visible) drawFrame();
    },
    setVisible(nextVisible) {
      visible = Boolean(nextVisible);
      if (!visible) { stopRaf(); replayActive = false; replayProgress = 1; dragging = null; hovered = null; syncDom(); return; }
      measureCanvas();
      syncDom();
      drawFrame();
      requestLoop();
    },
    refreshI18n() { cachedStages = buildStageModel(currentRec); syncDom(); if (visible) drawFrame(); },
    destroy() {
      destroyed = true;
      stopRaf();
      resizeObs?.disconnect();
      replayBtn?.removeEventListener('click', replay);
      styleBtn?.removeEventListener('click', onStyleClick);
      win?.removeEventListener?.('moss-infinity-style', onStyleChange);
      canvasEl?.removeEventListener('pointerdown', onPointerDown);
      canvasEl?.removeEventListener('pointermove', onPointerMove);
      canvasEl?.removeEventListener('pointerup', onPointerUp);
      canvasEl?.removeEventListener('pointercancel', onPointerUp);
      canvasEl?.removeEventListener('pointerleave', onPointerLeave);
      canvasEl?.removeEventListener('dblclick', onDoubleClick);
      canvasEl?.removeEventListener('click', onCanvasClick);
      canvasEl?.removeEventListener('wheel', onWheel);
      doc?.removeEventListener?.('visibilitychange', onVisibility);
      reducedQuery?.removeEventListener?.('change', onReduced);
      disposeGpuRenderer('brain');
    },
  };
}
