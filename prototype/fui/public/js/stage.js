/**
 * Center Primary Viewport Controller (.fui-console__viewport on .fui-field).
 *
 * Manages:
 *  - Real 550W 3D WebGL stage (proxied /conversation-assets/moss-view.js)
 *  - 6-position Camera Matrix presets + live AZ/EL telemetry + reset
 *  - Honest WebGL standby notice ONLY when 3D is disabled or unavailable
 *  - Dynamic Headline Plate (.fui-plate) strictly for active stage beats
 *  - Bottom Voice Orbit / Spectrum visualiser via vendor/fui-audio.js (with freeze!)
 *  - Audio element FFT tap bridge for contextual HUD media playback
 */
import { createOrbit, drawOrbit, drawSpectrum, toBands } from '../vendor/fui-audio.js';
import { escapeHtml } from './hud/utils.js';
import { t } from './i18n.js';
import { createStageDigitalTwin } from './stage-digital-twin.js';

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

export function createStageController({ onPose, onStatusChange } = {}) {
  const qs = new URLSearchParams(location.search);
  let canvas = document.getElementById('moss-model');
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
  const orbit = createOrbit(44);
  const silentBands = new Float32Array(44);
  let activeBands = silentBands;
  let audioVisualStyle = (() => {
    try {
      const saved = localStorage.getItem('moss-fui.stage-wave');
      if (['orbit', 'spectrum', 'bars'].includes(saved)) return saved;
    } catch { /* ignore */ }
    return 'spectrum';
  })();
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
  let orbitRaf = 0;
  let lastOrbitTick = performance.now();
  let lastOrbitDrawAt = 0;
  let lastOrbitLabel = '';
  let lastLensSignalAt = 0;

  function syncChronoVisibility() {
    if (!stageChrono) return;
    const showPlate = !currentBannerActive && currentPhase === 'listening';
    stageChrono.hidden = showPlate || CLOSEUP_CAMERAS.has(activeCamera);
  }

  let activeMediaEl = null;
  let mediaAudioCtx = null;
  let mediaAnalyser = null;
  let mediaFrameRaf = 0;
  let loadWatchTimer = 0;
  let loadEpoch = 0;
  let canvasTransferred = false;
  let mountMossViewFn = null;
  let unmountScene = null;
  let canvasObserver = null;
  let orbitObserver = null;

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
  function showStandbyNotice(show) {
    if (standbyNotice) standbyNotice.hidden = !show;
    if (canvas) canvas.hidden = Boolean(show);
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
    const mountNow = () => {
      if (myEpoch !== loadEpoch || !sceneEnabled || !canvas) return;
      unmountScene?.();
      unmountScene = null;
      resetCanvasCloneIfTransferred();
      canvasTransferred = true;
      unmountScene = mountMossViewFn(canvas);
    };
    if (mountMossViewFn) {
      mountNow();
      return;
    }
    import('/conversation-assets/moss-view.js?entry=fui-console&lifecycle=1')
      .then((mod) => {
        if (typeof mod?.mountMossView === 'function') {
          mountMossViewFn = mod.mountMossView;
          mountNow();
        } else if (myEpoch === loadEpoch) {
          clearLoadWatch();
          canvasTransferred = true;
        }
      })
      .catch(() => {
        if (myEpoch !== loadEpoch) return;
        clearLoadWatch();
        sceneLoaded = false;
        if (loadBox) loadBox.hidden = true;
        showStandbyNotice(true);
      });
  }

  bindStageCanvas(canvas);

  resetBtn?.addEventListener('click', () => selectCamera('interview', 0));
  let lastReloadClickMs = 0;
  reload3dBtn?.addEventListener('click', () => {
    const now = performance.now();
    if (now - lastReloadClickMs < 250) return;
    lastReloadClickMs = now;
    unmountScene?.();
    unmountScene = null;
    resetCanvasCloneIfTransferred();
    sceneLoaded = false;
    sceneEnabled = true;
    load3DScene();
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

    updateOrbitLabel();
    syncOrbitLoop();
    drawOrbitFrame(0);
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
    if (activeBands === silentBands) {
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
    drawOrbitFrame(0);
    if (activeBands === silentBands) dispatchLensSignal(currentPhase, null);
  }
  const getEmotionResonance = () => (emotionResonance ? { ...emotionResonance } : null);

  /* ── Stage Glowing Sine-Wave Orbit Audio Visualiser (fui-audio.js) ── */
  function updateOrbitLabel() {
    if (!orbitStateEl) return;
    let nextLabel;
    if (frozen) {
      nextLabel = t('stage.orbit_frozen');
    } else {
      const key = {
        standby: 'stage.orbit_standby',
        listening: 'stage.orbit_listening',
        thinking: 'stage.orbit_thinking',
        speaking: 'stage.orbit_speaking',
      }[currentPhase] || 'stage.orbit_standby';
      nextLabel = activeMediaEl && !activeMediaEl.paused ? t('stage.orbit_media') : t(key);
    }
    if (nextLabel !== lastOrbitLabel) {
      lastOrbitLabel = nextLabel;
      orbitStateEl.textContent = nextLabel;
    }
  }

  function syntheticActiveBands(now) {
    const out = new Float32Array(44);
    const emoCfg = emotionResonance ? EMOTION_RESONANCE[emotionResonance.family] : null;
    const cadence = (!frozen && !reduced.matches && emoCfg) ? emoCfg.cadence * (0.85 + emotionResonance.intensity * 0.3) : 1;
    const amp = (currentPhase === 'speaking' ? 0.58 : currentPhase === 'listening' ? 0.45 : currentPhase === 'thinking' ? 0.24 : 0.12)
      * (emoCfg && !reduced.matches ? 0.88 + emotionResonance.intensity * 0.22 : 1);
    for (let i = 0; i < 44; i++) {
      const wave = 0.5 + 0.5 * Math.sin(now * (currentPhase === 'standby' ? 0.0024 : 0.0062) * cadence + i * 0.36);
      const bell = Math.exp(-((i - 20) ** 2) / 220);
      out[i] = Math.min(1, amp * bell * (0.35 + 0.65 * wave));
    }
    return out;
  }

  function drawOrbitFrame(dt) {
    if (!orbitCanvas) return;
    const isMediaLive = Boolean(activeMediaEl && !activeMediaEl.paused && !activeMediaEl.ended);
    const hasRealSignal = activeBands !== silentBands;
    const isAnimated = !frozen && !reduced.matches;
    const isIdle = !hasRealSignal && currentPhase === 'standby' && !isMediaLive;

    // Official Wandering Earth FUI audio idle rule (fui-audio.js drawOrbit):
    // When idle, feed silentBands with ambient: true so waves settle into the softer, wider
    // stepped halo with a slow living shallow swell and drifting particles.
    const bands = hasRealSignal
      ? activeBands
      : (isIdle ? silentBands : syntheticActiveBands(performance.now()));

    const emoCfg = emotionResonance ? EMOTION_RESONANCE[emotionResonance.family] : null;
    const orbitState = currentPhase === 'listening' ? 'crit' : currentPhase === 'thinking' ? 'warn' : emoCfg?.orbitState;
    const orbitDt = isAnimated && emoCfg ? dt * emoCfg.cadence * (0.85 + emotionResonance.intensity * 0.3) : dt;

    if (audioVisualStyle === 'spectrum' || audioVisualStyle === 'bars') {
      const specBands = isIdle && isAnimated ? syntheticActiveBands(performance.now()) : bands;
      drawSpectrum(orbitCanvas, specBands, {
        style: audioVisualStyle === 'bars' ? 'bars' : 'lines',
        ink: 'data',
        state: orbitState,
        segments: audioVisualStyle === 'bars' ? 10 : 12,
      });
    } else {
      drawOrbit(orbitCanvas, orbit, {
        bands,
        dt: isAnimated ? (isIdle ? orbitDt * 2.1 : orbitDt) : 0,
        layout: 'line',
        waves: 3,
        glow: true,
        particles: true,
        ambient: true,
        ink: 'data',
        state: orbitState,
      });
    }
  }

  function syncOrbitLoop(event) {
    if (event?.currentTarget === window) {
      cancelAnimationFrame(orbitRaf);
      orbitRaf = 0;
    }
    const needsAnimation = !frozen && !reduced.matches && !document.hidden && !document.fullscreenElement;

    if (!needsAnimation) {
      cancelAnimationFrame(orbitRaf);
      orbitRaf = 0;
      if (!document.hidden && !document.fullscreenElement) drawOrbitFrame(0);
      return;
    }
    if (orbitRaf) return;
    lastOrbitTick = performance.now();
    lastOrbitDrawAt = 0;
    const tick = (now) => {
      if (frozen || reduced.matches || document.hidden || document.fullscreenElement) {
        orbitRaf = 0;
        return;
      }
      const hasLiveSignal = activeBands !== silentBands || currentPhase !== 'standby' || Boolean(activeMediaEl && !activeMediaEl.paused);
      const minInterval = hasLiveSignal ? 33 : 66; // 30fps active audio, 15fps ambient standby
      if (now - lastOrbitDrawAt >= minInterval) {
        const dt = Math.min(0.1, Math.max(0.001, (now - lastOrbitTick) / 1000));
        lastOrbitTick = now;
        lastOrbitDrawAt = now;
        drawOrbitFrame(dt);
      }
      orbitRaf = requestAnimationFrame(tick); // fui-lint-ignore: R15 user-requested live ambient acoustic carrier wave; pauses when frozen, hidden, fullscreen, or reduced-motion
    };
    orbitRaf = requestAnimationFrame(tick); // fui-lint-ignore: R15 user-requested live ambient acoustic carrier wave; pauses when frozen, hidden, fullscreen, or reduced-motion
  }

  function pushAudioFrame(sourcePhase, frame) {
    if (!frame) {
      activeBands = silentBands;
      dispatchLensSignal(currentPhase, null);
      updateOrbitLabel();
      syncOrbitLoop();
      return;
    }
    const raw = toBands(frame.freq, frame.sampleRate || 48000, 44, { fMin: 70, fMax: 9000 });
    for (let i = 0; i < raw.length; i++) raw[i] = Math.min(1, raw[i] > 0.01 ? Math.pow(raw[i], 0.72) : raw[i]);
    activeBands = raw;
    dispatchLensSignal(sourcePhase, frame);
    if (!frozen && !orbitRaf && !document.hidden && !document.fullscreenElement) drawOrbitFrame(0.033);
    updateOrbitLabel();
    syncOrbitLoop();
  }

  /* ── Media Element FFT Tap Bridge (used by hud-popups.js) ── */
  function stopMediaTap() {
    cancelAnimationFrame(mediaFrameRaf);
    mediaFrameRaf = 0;
    if (activeMediaEl?._fuiSource && activeMediaEl._fuiSourceConnected) {
      try { activeMediaEl._fuiSource.disconnect(); } catch { /* ignore */ }
      activeMediaEl._fuiSourceConnected = false;
    }
    activeMediaEl = null;
    activeBands = silentBands;
    updateOrbitLabel();
    syncOrbitLoop();
  }

  function attachMediaElement(el, onFrame) {
    cancelAnimationFrame(mediaFrameRaf);
    activeMediaEl = el;
    updateOrbitLabel();
    syncOrbitLoop();
    try {
      if (!mediaAudioCtx) {
        mediaAudioCtx = new AudioContext();
        mediaAnalyser = mediaAudioCtx.createAnalyser();
        mediaAnalyser.fftSize = 512;
        mediaAnalyser.connect(mediaAudioCtx.destination);
      }
      if (!el._fuiSource) {
        const src = el.currentSrc || el.getAttribute('src') || '';
        if (src && !src.startsWith('blob:') && !src.startsWith('data:')) {
          const parsed = new URL(src, location.href);
          if (parsed.origin !== location.origin) return;
        }
        el._fuiSource = mediaAudioCtx.createMediaElementSource(el);
      }
      if (el._fuiSource && !el._fuiSourceConnected) {
        el._fuiSource.connect(mediaAnalyser);
        el._fuiSourceConnected = true;
      }
      if (mediaAudioCtx.state === 'suspended') {
        void mediaAudioCtx.resume().catch(() => {});
        const unlockOnce = () => {
          if (mediaAudioCtx?.state === 'suspended') void mediaAudioCtx.resume().catch(() => {});
        };
        window.addEventListener('pointerdown', unlockOnce, { once: true, capture: true });
        window.addEventListener('keydown', unlockOnce, { once: true, capture: true });
      }
      const freq = new Uint8Array(mediaAnalyser.frequencyBinCount);
      const time = new Float32Array(mediaAnalyser.fftSize);
      const pump = () => {
        if (activeMediaEl !== el || el.paused || el.ended) {
          stopMediaTap();
          return;
        }
        mediaAnalyser.getByteFrequencyData(freq);
        mediaAnalyser.getFloatTimeDomainData(time);
        const frame = { freq, time, sampleRate: mediaAudioCtx.sampleRate };
        onFrame?.(frame);
        if (!el.muted && el.volume > 0) pushAudioFrame('speaking', frame);
        mediaFrameRaf = requestAnimationFrame(pump); // fui-lint-ignore: R15 runs strictly while media element plays
      };
      pump();
    } catch { /* element already connected or unsupported */ }
  }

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
    digitalTwin.setFrozen(frozen);
    updateOrbitLabel();
    syncOrbitLoop();
  }

  function setAudioStyle(style) {
    audioVisualStyle = ['orbit', 'spectrum', 'bars'].includes(style) ? style : 'orbit';
    try { localStorage.setItem('moss-fui.stage-wave', audioVisualStyle); } catch { /* ignore */ }
    drawOrbitFrame(0);
  }
  function getAudioStyle() {
    return audioVisualStyle;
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

  if (orbitCanvas) {
    orbitObserver = new ResizeObserver(() => drawOrbitFrame(0));
    orbitObserver.observe(orbitCanvas);
  }
  document.addEventListener('visibilitychange', syncOrbitLoop);
  document.addEventListener('fullscreenchange', syncOrbitLoop);
  window.addEventListener('focus', syncOrbitLoop);
  window.addEventListener('pageshow', syncOrbitLoop);
  window.addEventListener('moss-window-restored', syncOrbitLoop);
  reduced.addEventListener('change', syncOrbitLoop);

  buildCameraMatrix();
  if (sceneEnabled) load3DScene();
  else showStandbyNotice(true);
  drawOrbitFrame(0);
  syncOrbitLoop();

  return {
    selectCamera,
    updatePhase,
    updateLiveOps,
    setEmotionResonance,
    getEmotionResonance,
    pushAudioFrame,
    attachMediaElement,
    stopMediaTap,
    setCaption,
    setMusicLyric,
    setMediaCardVisible,
    setFrozen,
    setAudioStyle,
    getAudioStyle,
    setSceneEnabled,
    destroy() {
      digitalTwin.destroy();
      loadEpoch += 1; unmountScene?.(); unmountScene = null; clearLoadWatch();
      cancelAnimationFrame(orbitRaf); cancelAnimationFrame(mediaFrameRaf);
      bindStageCanvas(null); orbitObserver?.disconnect();
      document.removeEventListener('visibilitychange', syncOrbitLoop);
      document.removeEventListener('fullscreenchange', syncOrbitLoop);
      window.removeEventListener('focus', syncOrbitLoop);
      window.removeEventListener('pageshow', syncOrbitLoop);
      window.removeEventListener('moss-window-restored', syncOrbitLoop);
      reduced.removeEventListener('change', syncOrbitLoop);
      mediaAudioCtx?.close?.().catch(() => {}); mediaAudioCtx = null; mediaAnalyser = null;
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
      updateOrbitLabel();
      renderStageCaption();
      if (tagSceneChipEl) tagSceneChipEl.textContent = t(standbyNotice?.hidden === false ? 'tag.paused' : 'tag.active');
    },
  };
}
