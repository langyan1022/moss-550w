/**
 * Center Primary Viewport Controller (.fui-console__viewport on .fui-field).
 *
 * Manages:
 *  - Real 550W 3D WebGL stage (proxied /conversation-assets/moss-view.js)
 *  - 6-position Camera Matrix presets + live AZ/EL telemetry + reset
 *  - Honest WebGL standby notice ONLY when 3D is disabled or unavailable
 *  - Dynamic Headline Plate (.fui-plate) strictly for active stage beats
 *  - Bottom audio visualiser and media FFT tap via stage-audio-viz.js
 */
import { escapeHtml } from './hud/utils.js';
import { t } from './i18n.js';
import { createStageDigitalTwin } from './stage-digital-twin.js';
import { createStageAudioViz } from './stage-audio-viz.js';
import { createStageBootWire } from './stage-boot-wire.js';

export const CAMERAS = [
  { id: 'interview',   code: '01 · MAIN',   short: 'MAIN',   key: 'cam.interview' },
  { id: 'front',       code: '02 · FRONT',  short: 'FRONT',  key: 'cam.front' },
  { id: 'optics',      code: '03 · LENS',   short: 'LENS',   key: 'cam.optics' },
  { id: 'instruments', code: '04 · PANEL',  short: 'PANEL',  key: 'cam.instruments' },
  { id: 'right',       code: '05 · ARRAY',  short: 'ARRAY',  key: 'cam.right' },
  { id: 'whole',       code: '06 · WHOLE',  short: 'WHOLE',  key: 'cam.whole' },
];

const EMO_FAM = {
  calm: 'core', focused: 'core', analytical: 'core', whisper: 'core',
  warm: 'warmth', empathetic: 'warmth', encouraging: 'warmth', proud: 'warmth',
  happy: 'joy', amused: 'joy', playful: 'joy', sarcastic: 'joy',
  curious: 'wonder', surprised: 'wonder', awe: 'wonder', somber: 'gravity', alert: 'gravity', urgent: 'gravity',
};
const EMOTION_RESONANCE = {
  warmth: { color: '#ffbe4f', orbitState: 'warn', cadence: 0.88 }, joy: { color: '#52e58c', orbitState: undefined, cadence: 1.18 },
  wonder: { color: '#5ce6ff', orbitState: undefined, cadence: 1.08 }, gravity: { color: '#ff4d3d', orbitState: 'crit', cadence: 1.24 },
  core: { color: '#4ad8f5', orbitState: undefined, cadence: 0.96 },
};
const MODEL_REVEAL_PHASES = ['waiting', 'wireframe', 'sweep', 'solid'];
const MODEL_REVEAL_MODE_KEY = 'moss-fui.stage.reveal-mode';

function savedRevealMode() {
  try { return localStorage.getItem(MODEL_REVEAL_MODE_KEY) === 'assembly' ? 'assembly' : 'pulse'; }
  catch { return 'pulse'; }
}

export function createStageController({ onPose, onStatusChange } = {}) {
  const qs = new URLSearchParams(location.search);
  let canvas = document.getElementById('moss-model');
  const bootWireCanvas = document.getElementById('moss-model-boot-wire');
  const matRailEl = document.getElementById('stage-mat-rail');
  const matFillEl = document.getElementById('stage-mat-fill');
  const stageRootEl = document.getElementById('stage-canvas-wrap') || canvas?.parentElement || null;
  const loadBox = document.getElementById('model-loading');
  const standbyNotice = document.getElementById('stage-standby-notice');
  const reload3dBtn = document.getElementById('stage-reload-3d');
  const matrixEl = document.getElementById('cam-matrix');
  const stageColsEl = document.getElementById('stage-cols');
  const camIndexEl = document.getElementById('cam-index');
  const tagCamCodeEl = document.getElementById('tag-cam-code');
  const tagSceneEl = document.getElementById('tag-scene');
  const tagSceneChipEl = document.getElementById('tag-scene-chip');
  const yawEl = document.getElementById('cam-yaw');
  const pitchEl = document.getElementById('cam-pitch');
  const figAzEl = document.getElementById('stage-fig-az');
  const figElEl = document.getElementById('stage-fig-el');
  const resetBtn = document.getElementById('reset-view');

  const stageBadge = document.getElementById('stage-badge');
  const stageChrono = document.getElementById('stage-chrono');
  const stageSweep = document.getElementById('stage-sweep');
  const stageLock = document.getElementById('stage-lock');
  const plateEl = document.getElementById('stage-plate');
  const plateKicker = document.getElementById('plate-kicker');
  const plateTitle = document.getElementById('plate-title');
  const plateMeta = document.getElementById('plate-meta');
  const plateDataTag = document.getElementById('plate-datatag');
  let plateFlipTimer = 0;
  let currentLiveOps = null;
  let lastLiveOpsSig = '';

  const orbitCanvas = document.getElementById('stage-orbit');
  const orbitStateEl = document.getElementById('stage-orbit-state');
  const captionEl = document.getElementById('stage-caption');

  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let frozen = qs.get('paused') === '1';
  let sceneEnabled = qs.get('scene') !== 'off';
  const digitalTwin = createStageDigitalTwin({
    getCanvas: () => sceneEnabled && canvas?.dataset.ready === 'true' ? canvas : null,
    isReduced: () => reduced.matches,
    isFrozen: () => frozen,
  });
  let activeCamera = 'interview';
  let pendingPreset = null;
  let sceneLoaded = false;
  let currentPhase = 'standby'; // standby | listening | thinking | speaking
  let currentBannerActive = false;
  let currentModelLabel = 'DEEPSEEK';
  let emotionResonance = null;
  let lastResonanceTheme = '';
  const CLOSEUP_CAMERAS = new Set(['instruments', 'optics', 'right']);
  let lastLensSignalAt = 0;

  function syncChronoVisibility() {
    if (!stageChrono) return;
    const showPlate = !currentBannerActive && currentPhase === 'listening';
    stageChrono.hidden = showPlate || CLOSEUP_CAMERAS.has(activeCamera);
  }

  let loadWatchTimer = 0;
  let loadEpoch = 0;
  let canvasTransferred = false;
  let unmountScene = null;
  let canvasObserver = null;
  let bootWire = null;
  let bootWireFadeTimer = 0;
  let bootHandoffDone = false;
  let revealMode = savedRevealMode();

  function stopBootWire() {
    if (bootWireFadeTimer) { clearTimeout(bootWireFadeTimer); bootWireFadeTimer = 0; }
    bootWire?.destroy();
    bootWire = null;
    if (bootWireCanvas) { bootWireCanvas.hidden = true; bootWireCanvas.dataset.fadeOut = 'false'; }
    if (canvas) delete canvas.dataset.bootHidden;
  }

  function startBootWire() {
    stopBootWire();
    bootHandoffDone = false;
    if (!bootWireCanvas) return;
    bootWireCanvas.hidden = false;
    bootWireCanvas.dataset.fadeOut = 'false';
    if (canvas) canvas.dataset.bootHidden = 'true';
    try {
      bootWire = createStageBootWire(bootWireCanvas, { frozen, reduced: reduced.matches });
    } catch { stopBootWire(); }
  }

  function handoffBootWire() {
    if (bootHandoffDone) return;
    bootHandoffDone = true;
    if (canvas) delete canvas.dataset.bootHidden;
    if (!bootWire || !bootWireCanvas) { stopBootWire(); return; }
    if (!frozen && !reduced.matches) bootWire.triggerIgnition();
    const holdMs = (!frozen && !reduced.matches) ? 180 : 60;
    bootWireFadeTimer = setTimeout(() => { // fui-lint-ignore: R15 one-shot crossfade handoff from preboot CAD wireframe to live 3D entity
      if (bootWireCanvas) bootWireCanvas.dataset.fadeOut = 'true';
      bootWireFadeTimer = setTimeout(() => { // fui-lint-ignore: R15 one-shot teardown after preboot wireframe opacity fade completes
        bootWireFadeTimer = 0;
        stopBootWire();
      }, 260);
    }, holdMs);
  }

  /* ── Build 6-position Rounded Key Matrix + Top-of-Stage Dashed Column Headings ── */
  function buildCameraMatrix() {
    if (matrixEl) {
      matrixEl.replaceChildren();
      CAMERAS.forEach((cam, idx) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'fui-key fui-matrix__key';
        btn.dataset.camera = cam.id;
        btn.setAttribute('aria-pressed', String(cam.id === activeCamera));
        btn.innerHTML = `<span class="fui-key__name fui-matrix__name" data-i18n="${cam.key}">${t(cam.key)}</span><span class="fui-key__code fui-matrix__code fui-num">${cam.short}</span>`;
        btn.addEventListener('click', () => selectCamera(cam.id, idx));
        matrixEl.append(btn);
      });
    }
    if (stageColsEl) {
      stageColsEl.replaceChildren();
      CAMERAS.forEach((cam, idx) => {
        const li = document.createElement('li');
        li.dataset.camera = cam.id;
        if (cam.id === activeCamera) li.setAttribute('aria-current', 'true');
        li.textContent = `${String(idx + 1).padStart(2, '0')} ${cam.short}`;
        stageColsEl.append(li);
      });
    }
  }

  function triggerOpticalLock() {
    if (frozen || reduced.matches) return;
    if (stageSweep) {
      stageSweep.classList.remove('is-sweeping');
      void stageSweep.offsetWidth;
      stageSweep.classList.add('is-sweeping');
    }
    if (stageLock) {
      stageLock.classList.remove('is-locking');
      void stageLock.offsetWidth;
      stageLock.classList.add('is-locking');
    }
  }

  function selectCamera(preset, idx = CAMERAS.findIndex((c) => c.id === preset), { fromCanvas = false } = {}) {
    activeCamera = preset;
    for (const btn of matrixEl?.querySelectorAll('.fui-matrix__key') || []) {
      btn.setAttribute('aria-pressed', String(btn.dataset.camera === preset));
    }
    for (const li of stageColsEl?.querySelectorAll('li') || []) {
      if (li.dataset.camera === preset) li.setAttribute('aria-current', 'true');
      else li.removeAttribute('aria-current');
    }
    const label = `${String(idx + 1).padStart(2, '0')} / 06`;
    if (camIndexEl) camIndexEl.textContent = label;
    if (tagCamCodeEl) tagCamCodeEl.textContent = label;
    pendingPreset = fromCanvas ? null : preset;
    syncChronoVisibility();
    applyCameraPreset();
    triggerOpticalLock();
    onStatusChange?.();
  }

  const onCanvasReset = () => selectCamera('interview', 0, { fromCanvas: true });

  function applyCameraPreset() {
    if (!canvas || canvas.dataset.ready !== 'true' || !pendingPreset) return;
    const p = pendingPreset;
    pendingPreset = null;
    canvas.dispatchEvent(new CustomEvent('moss-view-preset', { detail: p }));
  }

  /* ── 3D 550W Scene Loader ── */
  function advanceModelReveal(phase) {
    const current = stageRootEl?.dataset.modelReveal;
    if (current && MODEL_REVEAL_PHASES.indexOf(phase) > MODEL_REVEAL_PHASES.indexOf(current)) {
      stageRootEl.dataset.modelReveal = phase;
    }
  }

  function showStandbyNotice(show) {
    if (show) stopBootWire();
    if (standbyNotice) standbyNotice.hidden = !show;
    if (canvas) canvas.hidden = Boolean(show);
    if (show && stageRootEl) delete stageRootEl.dataset.modelReveal;
    if (tagSceneEl) {
      if (show) tagSceneEl.dataset.state = 'warn';
      else tagSceneEl.dataset.state = 'data';
    }
    if (tagSceneChipEl) tagSceneChipEl.textContent = t(show ? 'tag.paused' : 'tag.active');
    onStatusChange?.();
  }

  function clearLoadWatch() {
    if (loadWatchTimer) {
      clearTimeout(loadWatchTimer);
      loadWatchTimer = 0;
    }
  }

  function onCanvasOptics(ev) {
    const o = ev.detail;
    if (!o) return;
    if (o.modelReveal) {
      advanceModelReveal(o.modelReveal.phase);
      if (matRailEl && matFillEl) {
        matRailEl.dataset.mode = o.modelReveal.mode || revealMode;
        const pct = o.modelReveal.phase === 'sweep'
          ? `${Math.max(2, Math.min(100, Math.round((Number(o.modelReveal.progress) || 0) * 100)))}%`
          : '0%';
        matFillEl.style.width = pct;
      }
      if (o.modelReveal.phase === 'sweep' || o.modelReveal.phase === 'solid') handoffBootWire();
      if (o.modelReveal.phaseOnly) return;
    }
    const yaw = Math.round((((o.yaw + 180) % 360) + 360) % 360 - 180);
    const pitch = Math.round(o.pitch);
    const yawStr = `${yaw > 0 ? '+' : ''}${yaw}°`;
    const pitchStr = `${pitch > 0 ? '+' : ''}${pitch}°`;
    if (yawEl) yawEl.textContent = yawStr;
    if (pitchEl) pitchEl.textContent = pitchStr;
    if (figAzEl) figAzEl.textContent = yawStr;
    if (figElEl) figElEl.textContent = pitchStr;
    onPose?.({ yaw, pitch, x: o.x });
  }

  function bindStageCanvas(target) {
    canvas?.removeEventListener('moss-optics', onCanvasOptics);
    canvas?.removeEventListener('moss-reset-view', onCanvasReset);
    canvasObserver?.disconnect();
    canvas = target || null;
    if (!canvas) return;
    canvasObserver = new MutationObserver(() => {
      if (canvas.dataset.error) {
        clearLoadWatch();
        sceneLoaded = false;
        if (loadBox) loadBox.hidden = true;
        showStandbyNotice(true);
      } else if (canvas.dataset.ready === 'true') {
        clearLoadWatch();
        sceneLoaded = true;
        if (loadBox) loadBox.hidden = true;
        showStandbyNotice(false);
        handoffBootWire();
        // Wait briefly for the reveal worker's first optics frame before assuming no reveal worker is active.
        const readyEpoch = loadEpoch;
        setTimeout(() => { // fui-lint-ignore: R15 one-shot fallback when optional reveal worker is absent
          if (readyEpoch === loadEpoch && stageRootEl?.dataset.modelReveal === 'waiting') advanceModelReveal('solid');
        }, 650);
        applyCameraPreset();
        digitalTwin.update(currentLiveOps?.hardware_frame);
      }
    });
    canvasObserver.observe(canvas, { attributes: true, attributeFilter: ['data-ready', 'data-error'] });
    canvas.addEventListener('moss-optics', onCanvasOptics);
    canvas.addEventListener('moss-reset-view', onCanvasReset);
  }

  function resetCanvasCloneIfTransferred() {
    if (!canvas) return;
    if (canvasTransferred) {
      // OffscreenCanvas can only be transferred once per <canvas> element; swap in a clean clone.
      const fresh = canvas.cloneNode(false);
      delete fresh.dataset.error;
      delete fresh.dataset.ready;
      canvas.replaceWith(fresh);
      bindStageCanvas(fresh);
      canvasTransferred = false;
      document.dispatchEvent(new CustomEvent('moss-stage-canvas-replaced', { detail: { canvas: fresh } }));
    } else {
      delete canvas.dataset.error;
      delete canvas.dataset.ready;
    }
  }

  function load3DScene() {
    showStandbyNotice(false);
    if (sceneLoaded) return;
    sceneLoaded = true;
    const myEpoch = ++loadEpoch;
    if (stageRootEl) stageRootEl.dataset.modelReveal = 'waiting';
    if (matRailEl && matFillEl) { matRailEl.dataset.mode = revealMode; matFillEl.style.width = '0%'; }
    startBootWire();
    if (loadBox) loadBox.hidden = false;
    clearLoadWatch();
    loadWatchTimer = setTimeout(() => {
      loadWatchTimer = 0;
      if (canvas?.dataset?.ready !== 'true') {
        sceneLoaded = false;
        if (loadBox) loadBox.hidden = true;
        showStandbyNotice(true);
      }
    }, 45000);
    const viewer = revealMode === 'assembly'
      ? import('/conversation-assets/stage/assembly/moss-view.js?entry=fui-console&lifecycle=1')
      : import('/conversation-assets/stage/moss-view.js?entry=fui-console&lifecycle=1');
    viewer
      .catch(() => import('/conversation-assets/moss-view.js?entry=fui-console&lifecycle=1'))
      .then(({ mountMossView }) => {
        if (myEpoch !== loadEpoch || !sceneEnabled || !canvas) return;
        unmountScene?.();
        unmountScene = null;
        resetCanvasCloneIfTransferred();
        canvasTransferred = true;
        unmountScene = mountMossView(canvas);
      })
      .catch(() => {
        if (myEpoch !== loadEpoch) return;
        clearLoadWatch();
        sceneLoaded = false;
        if (loadBox) loadBox.hidden = true;
        showStandbyNotice(true);
      });
  }

  function reloadStageModel() {
    unmountScene?.();
    unmountScene = null;
    pendingPreset = activeCamera === 'interview' ? null : activeCamera;
    resetCanvasCloneIfTransferred();
    sceneLoaded = false;
    load3DScene();
  }

  function setRevealMode(mode) {
    if ((mode !== 'pulse' && mode !== 'assembly') || revealMode === mode) return false;
    revealMode = mode;
    try { localStorage.setItem(MODEL_REVEAL_MODE_KEY, mode); } catch { /* session preference still applies */ }
    if (sceneEnabled) reloadStageModel();
    return true;
  }

  bindStageCanvas(canvas);

  resetBtn?.addEventListener('click', () => selectCamera('interview', 0));
  let lastReloadClickMs = 0;
  reload3dBtn?.addEventListener('click', () => {
    const now = performance.now();
    if (now - lastReloadClickMs < 250) return;
    lastReloadClickMs = now;
    sceneEnabled = true;
    reloadStageModel();
  });

  /* ── Dynamic Headline Plate & Stage Phase ── */
  function updatePhase(phase, { model = currentModelLabel, bannerActive = false } = {}) {
    const prevPhase = currentPhase;
    currentPhase = phase || 'standby';
    currentModelLabel = model || currentModelLabel;

    const badgeMap = {
      standby:   { state: 'idle', key: 'state.standby' },
      listening: { state: 'crit', key: 'state.listening' },
      thinking:  { state: 'warn', key: 'state.thinking' },
      speaking:  { state: 'ok',   key: 'state.speaking' },
    };
    const b = badgeMap[currentPhase] || badgeMap.standby;
    if (stageBadge) {
      stageBadge.dataset.state = b.state;
      stageBadge.textContent = t(b.key);
    }

    currentBannerActive = Boolean(bannerActive);
    const showPlate = !currentBannerActive && currentPhase === 'listening';
    syncChronoVisibility();
    if (plateEl) {
      plateEl.hidden = !showPlate;
      if (showPlate) {
        plateEl.dataset.state = 'crit';
        plateKicker.textContent = t('plate.kicker');
        plateTitle.textContent = t('plate.listening');
        plateMeta.textContent = t('plate.listening_meta');
        if (plateDataTag) {
          plateDataTag.hidden = true;
        }
        if (prevPhase !== currentPhase && !frozen && !reduced.matches) {
          plateEl.removeAttribute('data-flip');
          void plateEl.offsetWidth;
          plateEl.setAttribute('data-flip', '');
          clearTimeout(plateFlipTimer);
          plateFlipTimer = setTimeout(() => plateEl.removeAttribute('data-flip'), 1550);
        }
      }
    }

    audioViz.refreshLabel();
    audioViz.sync();
    audioViz.drawFrame();
    dispatchLensSignal(currentPhase, null);
  }

  function computeOpsSignalLevel() {
    const ops = currentLiveOps;
    if (!ops || typeof ops !== 'object') return currentPhase === 'thinking' ? 0.24 : 0;
    const tools = Array.isArray(ops.active_tools) ? ops.active_tools : [];
    const delegations = Array.isArray(ops.active_delegations) ? ops.active_delegations : [];
    const runningCount = tools.filter((item) => item?.status === 'running').length;
    const hasFailover = Boolean(ops.failover && (ops.failover.to || ops.failover.from));
    if (runningCount >= 2) return 0.78;
    if (runningCount === 1) return 0.62;
    if (hasFailover) return 0.72;
    if (delegations.length > 0) return Math.min(0.68, 0.28 + delegations.length * 0.12);
    if (tools.length > 0) return 0.36;
    return currentPhase === 'thinking' ? 0.24 : 0;
  }

  function updateLiveOps(liveOps) {
    const nextOps = liveOps && typeof liveOps === 'object' ? liveOps : null;
    const sig = nextOps ? JSON.stringify(nextOps) : '';
    if (sig === lastLiveOpsSig) return;
    lastLiveOpsSig = sig;
    currentLiveOps = nextOps;
    if (sceneEnabled && canvas?.dataset.ready === 'true') digitalTwin.update(nextOps?.hardware_frame);
    if (!audioViz.hasAudioSignal()) {
      dispatchLensSignal(currentPhase, null);
    }
  }

  function dispatchLensSignal(phase, frame) {
    if (!canvas || canvas.dataset.ready !== 'true') return;
    if (frame) {
      const now = performance.now();
      if (now - lastLensSignalAt < 48) return; // cap 3D worker signal stream to ~20fps
      lastLensSignalAt = now;
    }
    const bins = frame?.freq || new Uint8Array(0);
    let rms = 0;
    if (frame?.time?.length) {
      let acc = 0;
      for (let i = 0; i < frame.time.length; i++) acc += frame.time[i] * frame.time[i];
      rms = Math.sqrt(acc / frame.time.length);
    }
    const opsLevel = frame ? 0 : computeOpsSignalLevel();
    const hasOpsPulse = !frame && opsLevel > 0;
    const hasActiveTools = Array.isArray(currentLiveOps?.active_tools)
      && currentLiveOps.active_tools.some((item) => item?.status === 'running');
    const basePhase = { standby: 'standby', listening: 'listen', thinking: 'think', speaking: 'speak' }[phase] || 'standby';
    const mapPhase = basePhase === 'standby' && (hasActiveTools || currentLiveOps?.failover) ? 'think' : basePhase;
    const effectiveLevel = frame ? Math.min(1, rms * 4.5) : opsLevel;
    const effectiveDbfs = frame
      ? 20 * Math.log10(Math.max(0.00001, rms))
      : (hasOpsPulse ? 20 * Math.log10(Math.max(0.00001, opsLevel * 0.22)) : -100);
    canvas.dispatchEvent(new CustomEvent('moss-signal', {
      detail: {
        phase: mapPhase,
        source: frame ? (phase === 'listening' ? 'mic' : 'voice') : (hasOpsPulse ? 'ops' : 'idle'),
        bins,
        sampleRate: frame?.sampleRate || 48000,
        dbfs: effectiveDbfs,
        level: effectiveLevel,
        emotion: emotionResonance ? { id: emotionResonance.id, family: emotionResonance.family, intensity: emotionResonance.intensity, color: emotionResonance.color } : null,
      },
    }));
  }

  function setEmotionResonance(emotion) {
    const raw = emotion && typeof emotion === 'object' ? emotion : null;
    const id = raw?.id ? String(raw.id).trim().toLowerCase() : '';
    const famRaw = raw?.family ? String(raw.family).trim().toLowerCase() : (EMO_FAM[id] || '');
    const family = famRaw in EMOTION_RESONANCE ? famRaw : (id || famRaw ? 'core' : '');
    if (!family) {
      emotionResonance = null;
    } else {
      const rawInt = Number(raw?.intensity);
      const intensity = Number.isFinite(rawInt) ? Math.max(0.35, Math.min(0.98, rawInt)) : 0.68;
      const defState = family === 'gravity' ? 'warn' : (family === 'core' || family === 'wonder' ? 'data' : 'ok');
      emotionResonance = {
        id: id || family, family, intensity, color: EMOTION_RESONANCE[family].color,
        state: String(raw?.state || '').trim().toLowerCase() || defState,
        label_zh: String(raw?.label_zh || '').trim(), label_en: String(raw?.label_en || '').trim(),
      };
    }
    for (const el of [stageRootEl, plateEl]) {
      if (!el?.dataset) continue;
      if (emotionResonance) { el.dataset.emotionFamily = emotionResonance.family; el.dataset.emotionId = emotionResonance.id; }
      else { delete el.dataset.emotionFamily; delete el.dataset.emotionId; }
    }
    const themeColor = emotionResonance ? emotionResonance.color : '#ff766d';
    if (themeColor !== lastResonanceTheme) {
      lastResonanceTheme = themeColor;
      if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
        window.dispatchEvent(new CustomEvent('moss-theme', { detail: { color: themeColor, family: emotionResonance?.family || null, intensity: emotionResonance?.intensity || 0 } }));
      }
    }
    audioViz.drawFrame();
    if (!audioViz.hasAudioSignal()) dispatchLensSignal(currentPhase, null);
  }
  const getEmotionResonance = () => (emotionResonance ? { ...emotionResonance } : null);

  let activeVoxCaption = null;
  let activeMusicLyric = null;
  let mediaCardVisible = false;
  let lastCaptionKey = '';

  function renderStageCaption() {
    if (!captionEl) return;
    if (activeVoxCaption) {
      const { text, progress, displayIdx, cueCount, category } = activeVoxCaption;
      const badge = `[VOX · ${String(displayIdx).padStart(2, '0')}/${String(cueCount).padStart(2, '0')}]`;
      const chars = Array.from(text);
      const splitAt = Math.min(chars.length, Math.max(0, Math.round(chars.length * progress)));
      const readPart = chars.slice(0, splitAt).join('');
      const unreadPart = chars.slice(splitAt).join('');
      const pct = `${(progress * 100).toFixed(1)}%`;
      const key = `vox\0${badge}\0${text}\0${category}`;
      captionEl.hidden = false;
      captionEl.dataset.captionMode = 'vox';
      captionEl.dataset.state = category === 'alert' ? 'warn' : 'data';
      captionEl.setAttribute('aria-label', t('stage.caption_vox'));
      if (lastCaptionKey === key) {
        const readEl = captionEl.querySelector('.moss-caption__read');
        const unreadEl = captionEl.querySelector('.moss-caption__unread');
        const barEl = captionEl.querySelector('.moss-caption__bar');
        if (readEl && unreadEl && barEl) {
          if (readEl.textContent !== readPart) readEl.textContent = readPart;
          if (unreadEl.textContent !== unreadPart) unreadEl.textContent = unreadPart;
          barEl.style.width = pct;
          return;
        }
      }
      lastCaptionKey = key;
      captionEl.innerHTML = `<span class="moss-caption__row">`
        + `<span class="moss-caption__badge fui-num">${escapeHtml(badge)}</span>`
        + `<span class="moss-caption__text">`
        + `<span class="moss-caption__read">${escapeHtml(readPart)}</span>`
        + `<span class="moss-caption__unread">${escapeHtml(unreadPart)}</span>`
        + `</span>`
        + `</span>`
        + `<span class="moss-caption__rail" aria-hidden="true"><span class="moss-caption__bar" style="width: ${pct}"></span></span>`;
      return;
    }
    if (activeMusicLyric?.active && (activeMusicLyric.line || !mediaCardVisible)) {
      const { title, artist, line, nextLine, progress } = activeMusicLyric;
      const pct = `${(progress * 100).toFixed(1)}%`;
      const key = `aud\0${title}\0${artist}\0${line}\0${nextLine}`;
      captionEl.hidden = false;
      captionEl.dataset.captionMode = 'aud';
      captionEl.dataset.state = 'ok';
      captionEl.setAttribute('aria-label', t('stage.caption_aud'));
      if (lastCaptionKey === key) {
        const barEl = captionEl.querySelector('.moss-caption__bar');
        if (barEl) {
          barEl.style.width = pct;
          return;
        }
      }
      lastCaptionKey = key;
      const bodyHtml = line
        ? `${title ? `<span class="moss-caption__track">${escapeHtml(title)}</span>` : ''}`
          + `<span class="moss-caption__lyric-cur">${escapeHtml(line)}</span>`
          + `${nextLine ? `<span class="moss-caption__lyric-nxt">${escapeHtml(nextLine)}</span>` : ''}`
        : `<span class="moss-caption__lyric-cur">${escapeHtml(artist ? `${title} · ${artist}` : title)}</span>`;
      captionEl.innerHTML = `<span class="moss-caption__row">`
        + `<span class="moss-caption__badge fui-num">[AUD · NOW PLAYING]</span>`
        + `${bodyHtml}`
        + `</span>`
        + `<span class="moss-caption__rail" aria-hidden="true"><span class="moss-caption__bar" style="width: ${pct}"></span></span>`;
      return;
    }
    if (!captionEl.hidden || lastCaptionKey) {
      captionEl.hidden = true;
      delete captionEl.dataset.captionMode;
      delete captionEl.dataset.state;
      captionEl.replaceChildren();
      lastCaptionKey = '';
    }
  }

  function setCaption(input) {
    if (!captionEl) return;
    if (input && typeof input === 'object') {
      const clean = String(input.text ?? '').trim();
      if (!clean) {
        activeVoxCaption = null;
      } else {
        const rawCount = Number(input.cueCount);
        const cueCount = Number.isFinite(rawCount) && rawCount > 0 ? Math.round(rawCount) : 1;
        const rawIdx = Number(input.cueIndex);
        const displayIdx = Number.isFinite(rawIdx) ? Math.min(cueCount, Math.max(1, Math.floor(rawIdx) + 1)) : 1;
        const rawProg = Number(input.progress);
        const progress = Number.isFinite(rawProg) ? Math.min(1, Math.max(0, rawProg)) : 1;
        activeVoxCaption = {
          text: clean,
          progress,
          displayIdx,
          cueCount,
          category: String(input.category || 'reply'),
        };
      }
    } else {
      const clean = String(input || '').trim();
      activeVoxCaption = clean
        ? { text: clean, progress: 1, displayIdx: 1, cueCount: 1, category: 'reply' }
        : null;
    }
    renderStageCaption();
  }

  function setMusicLyric(meta) {
    if (!captionEl) return;
    if (!meta || typeof meta !== 'object' || !meta.active) {
      activeMusicLyric = null;
    } else {
      const title = String(meta.title || '').trim();
      const artist = String(meta.artist || '').trim();
      const line = String(meta.line || '').trim();
      const nextLine = String(meta.nextLine || '').trim();
      const rawProg = Number(meta.progress);
      const progress = Number.isFinite(rawProg) ? Math.min(1, Math.max(0, rawProg)) : 0;
      activeMusicLyric = (title || line)
        ? { active: true, title, artist, line, nextLine, progress }
        : null;
    }
    renderStageCaption();
  }

  function setMediaCardVisible(visible) {
    const next = Boolean(visible);
    if (next === mediaCardVisible) return;
    mediaCardVisible = next;
    renderStageCaption();
  }

  function setFrozen(next) {
    frozen = Boolean(next);
    bootWire?.setFrozen(frozen);
    digitalTwin.setFrozen(frozen);
    audioViz.refreshLabel();
    audioViz.sync();
  }

  function setSceneEnabled(enabled) {
    sceneEnabled = Boolean(enabled);
    if (sceneEnabled) {
      if (canvas?.dataset?.error) resetCanvasCloneIfTransferred();
      load3DScene();
    } else {
      loadEpoch += 1;
      unmountScene?.();
      unmountScene = null;
      sceneLoaded = false;
      clearLoadWatch();
      if (loadBox) loadBox.hidden = true;
      showStandbyNotice(true);
    }
  }

  buildCameraMatrix();
  if (sceneEnabled) load3DScene();
  else showStandbyNotice(true);
  const audioViz = createStageAudioViz({
    canvas: orbitCanvas, label: orbitStateEl, reduced, t,
    getPhase: () => currentPhase,
    getEmotion: () => emotionResonance && {
      intensity: emotionResonance.intensity, ...EMOTION_RESONANCE[emotionResonance.family],
    },
    isFrozen: () => frozen,
    onLensSignal: dispatchLensSignal,
  });

  return {
    selectCamera,
    updatePhase,
    updateLiveOps,
    setEmotionResonance,
    getEmotionResonance,
    pushAudioFrame: audioViz.pushAudioFrame,
    attachMediaElement: audioViz.attachMediaElement,
    stopMediaTap: audioViz.stopMediaTap,
    setMediaSink: audioViz.setMediaSink,
    setCaption,
    setMusicLyric,
    setMediaCardVisible,
    setFrozen,
    setAudioStyle: audioViz.setAudioStyle,
    getAudioStyle: audioViz.getAudioStyle,
    getRevealMode: () => revealMode,
    setRevealMode,
    setSceneEnabled,
    destroy() {
      stopBootWire();
      digitalTwin.destroy();
      loadEpoch += 1; unmountScene?.(); unmountScene = null; clearLoadWatch();
      audioViz.destroy();
      bindStageCanvas(null);
      if (stageRootEl) delete stageRootEl.dataset.modelReveal;
    },
    getStatus() {
      const idx = Math.max(0, CAMERAS.findIndex((c) => c.id === activeCamera));
      return {
        sceneActive: standbyNotice?.hidden !== false, cameraId: activeCamera,
        cameraIndex: idx, cameraKey: CAMERAS[idx]?.key || 'cam.interview',
        emotionResonance: getEmotionResonance(),
      };
    },
    cycleCamera() {
      const idx = Math.max(0, CAMERAS.findIndex((c) => c.id === activeCamera));
      const nextIdx = (idx + 1) % CAMERAS.length;
      selectCamera(CAMERAS[nextIdx].id, nextIdx);
    },
    prevCamera() {
      const idx = Math.max(0, CAMERAS.findIndex((c) => c.id === activeCamera));
      const prevIdx = (idx - 1 + CAMERAS.length) % CAMERAS.length;
      selectCamera(CAMERAS[prevIdx].id, prevIdx);
    },
    resetCamera() {
      selectCamera('interview', 0);
    },
    refreshI18n() {
      updatePhase(currentPhase);
      audioViz.refreshLabel();
      renderStageCaption();
      if (tagSceneChipEl) tagSceneChipEl.textContent = t(standbyNotice?.hidden === false ? 'tag.paused' : 'tag.active');
    },
  };
}
