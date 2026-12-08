import { createOrbit, drawOrbit, drawSpectrum, toBands } from '../vendor/fui-audio.js';
import { applySinkIdToTarget } from './mic-selector.js';

const STYLES = ['orbit', 'spectrum', 'bars'];
const STORAGE_KEY = 'moss-fui.stage-wave';
const SPEAKER_KEY = 'moss-fui.speaker';
const PHASE_LABELS = new Map([
  ['listening', 'stage.orbit_listening'], ['thinking', 'stage.orbit_thinking'],
  ['speaking', 'stage.orbit_speaking'],
]);

export function createStageAudioViz({
  canvas, label, reduced, getPhase = () => 'standby', getEmotion = () => null,
  isFrozen = () => false, onLensSignal, t = (key) => key, doc = document, win = window,
}) {
  const requestAnimationFrame = (win.requestAnimationFrame || globalThis.requestAnimationFrame).bind(win);
  const cancelAnimationFrame = (win.cancelAnimationFrame || globalThis.cancelAnimationFrame).bind(win);
  const now = () => (win.performance || performance).now();
  const orbit = createOrbit(44);
  const silentBands = new Float32Array(44);
  let activeBands = silentBands;
  let style = 'spectrum';
  try {
    const saved = (win.localStorage ?? globalThis.localStorage).getItem(STORAGE_KEY);
    if (STYLES.includes(saved)) style = saved;
  } catch { /* storage unavailable */ }
  let destroyed = false, orbitRaf = 0, lastOrbitTick = 0, lastOrbitDrawAt = 0, lastLabel = '';
  let activeMediaEl = null, mediaAudioCtx = null, mediaAnalyser = null, mediaFrameRaf = 0;
  const readSpeakerId = () => { try { return String((win.localStorage ?? globalThis.localStorage).getItem(SPEAKER_KEY) || '').trim(); } catch { return ''; } };
  const setMediaSink = (sinkId = readSpeakerId()) => (mediaAudioCtx && mediaAudioCtx.state !== 'closed'
    ? applySinkIdToTarget(mediaAudioCtx, sinkId) : Promise.resolve({ ok: false, supported: false, applied: false, sinkId: '' }));

  const hasAudioSignal = () => activeBands !== silentBands;
  const isCoveredByFs = () => { const fs = doc?.fullscreenElement; return Boolean(fs && (canvas && typeof fs.contains === 'function' ? !fs.contains(canvas) : fs !== doc?.documentElement && fs !== doc?.body)); };
  const isVisible = () => !doc.hidden && !isCoveredByFs();
  const isAnimated = () => !isFrozen() && !reduced.matches;

  function refreshLabel() {
    if (!label || destroyed) return;
    const key = isFrozen() ? 'stage.orbit_frozen' : activeMediaEl && !activeMediaEl.paused ? 'stage.orbit_media'
      : PHASE_LABELS.get(getPhase()) || 'stage.orbit_standby';
    const nextLabel = t(key);
    if (nextLabel !== lastLabel) label.textContent = lastLabel = nextLabel;
  }

  function syntheticBands(phase, emotion, animated) {
    const bands = new Float32Array(44);
    const cadence = animated && emotion ? emotion.cadence * (0.85 + emotion.intensity * 0.3) : 1;
    const amp = (phase === 'speaking' ? 0.58 : phase === 'listening' ? 0.45 : phase === 'thinking' ? 0.24 : 0.12)
      * (emotion && !reduced.matches ? 0.88 + emotion.intensity * 0.22 : 1);
    const time = now() * (phase === 'standby' ? 0.0024 : 0.0062) * cadence;
    for (let i = 0; i < bands.length; i++) {
      const wave = 0.5 + 0.5 * Math.sin(time + i * 0.36);
      const bell = Math.exp(-((i - 20) ** 2) / 220);
      bands[i] = Math.min(1, amp * bell * (0.35 + 0.65 * wave));
    }
    return bands;
  }

  function drawFrame(dt = 0) {
    if (!canvas || destroyed || !isVisible()) return;
    const phase = getPhase();
    const emotion = getEmotion();
    const animated = isAnimated();
    const mediaLive = activeMediaEl && !activeMediaEl.paused && !activeMediaEl.ended;
    const idle = !hasAudioSignal() && phase === 'standby' && !mediaLive;
    const state = phase === 'listening' ? 'crit' : phase === 'thinking' ? 'warn' : emotion?.orbitState;
    // The idle orbit receives silent bands to render the ambient acoustic carrier.
    const bands = hasAudioSignal() ? activeBands : idle && (style === 'orbit' || !animated)
      ? silentBands : syntheticBands(phase, emotion, animated);
    if (style === 'orbit') {
      const cadence = emotion ? emotion.cadence * (0.85 + emotion.intensity * 0.3) : 1;
      drawOrbit(canvas, orbit, {
        bands, dt: animated ? dt * cadence * (idle ? 2.1 : 1) : 0,
        layout: 'line', waves: 3, glow: true, particles: true, ambient: true, ink: 'data', state,
      });
    } else {
      const bars = style === 'bars';
      drawSpectrum(canvas, bands, { style: bars ? 'bars' : 'lines', ink: 'data', state, segments: bars ? 10 : 12 });
    }
  }

  function cancelOrbit() {
    cancelAnimationFrame(orbitRaf);
    orbitRaf = 0;
  }

  function sync(event) {
    if (destroyed) return;
    if (event?.currentTarget === win) cancelOrbit();
    if (!isAnimated() || !isVisible()) {
      cancelOrbit();
      drawFrame();
      return;
    }
    if (orbitRaf) return;
    lastOrbitTick = now();
    lastOrbitDrawAt = 0;
    const tick = (time) => {
      if (destroyed || !isAnimated() || !isVisible()) {
        orbitRaf = 0;
        return;
      }
      const live = hasAudioSignal() || getPhase() !== 'standby' || (activeMediaEl && !activeMediaEl.paused);
      if (time - lastOrbitDrawAt >= (live ? 33 : 66)) {
        const dt = Math.min(0.1, Math.max(0.001, (time - lastOrbitTick) / 1000));
        lastOrbitTick = lastOrbitDrawAt = time;
        drawFrame(dt);
      }
      orbitRaf = requestAnimationFrame(tick); // fui-lint-ignore: R15 user-requested live ambient acoustic carrier wave; pauses when frozen, hidden, fullscreen, or reduced-motion
    };
    orbitRaf = requestAnimationFrame(tick); // fui-lint-ignore: R15 user-requested live ambient acoustic carrier wave; pauses when frozen, hidden, fullscreen, or reduced-motion
  }

  function pushAudioFrame(sourcePhase, frame) {
    if (destroyed) return;
    if (!frame) {
      activeBands = silentBands;
      onLensSignal?.(getPhase(), null);
    } else {
      const raw = toBands(frame.freq, frame.sampleRate || 48000, 44, { fMin: 70, fMax: 9000 });
      for (let i = 0; i < raw.length; i++) raw[i] = Math.min(1, raw[i] > 0.01 ? Math.pow(raw[i], 0.72) : raw[i]);
      activeBands = raw;
      onLensSignal?.(sourcePhase, frame);
      if (!isFrozen() && !orbitRaf) drawFrame(0.033);
    }
    refreshLabel();
    sync();
  }

  const unlockMediaAudio = () => { if (mediaAudioCtx?.state === 'suspended') void mediaAudioCtx.resume().catch(() => {}); };

  function stopMediaTap() {
    cancelAnimationFrame(mediaFrameRaf);
    mediaFrameRaf = 0;
    win.removeEventListener('pointerdown', unlockMediaAudio, true);
    win.removeEventListener('keydown', unlockMediaAudio, true);
    if (activeMediaEl?._fuiSource && activeMediaEl._fuiSourceConnected) {
      try { activeMediaEl._fuiSource.disconnect(); } catch { /* already disconnected */ }
      activeMediaEl._fuiSourceConnected = false;
    }
    activeMediaEl = null;
    activeBands = silentBands;
    refreshLabel();
    sync();
  }

  function attachMediaElement(el, onFrame) {
    if (destroyed) return;
    cancelAnimationFrame(mediaFrameRaf);
    activeMediaEl = el;
    refreshLabel();
    sync();
    try {
      if (!mediaAudioCtx) {
        const Context = win.AudioContext || globalThis.AudioContext;
        mediaAudioCtx = new Context();
        mediaAnalyser = mediaAudioCtx.createAnalyser();
        mediaAnalyser.fftSize = 512;
        mediaAnalyser.connect(mediaAudioCtx.destination);
        const sinkId = readSpeakerId(); if (sinkId) void setMediaSink(sinkId);
      }
      if (!el._fuiSource) {
        const src = el.currentSrc || el.getAttribute('src') || '';
        if (src && !src.startsWith('blob:') && !src.startsWith('data:')) {
          const page = win.location || location;
          if (new URL(src, page.href).origin !== page.origin) return;
        }
        el._fuiSource = mediaAudioCtx.createMediaElementSource(el);
      }
      if (el._fuiSource && !el._fuiSourceConnected) {
        el._fuiSource.connect(mediaAnalyser);
        el._fuiSourceConnected = true;
      }
      if (mediaAudioCtx.state === 'suspended') {
        unlockMediaAudio();
        win.addEventListener('pointerdown', unlockMediaAudio, { once: true, capture: true });
        win.addEventListener('keydown', unlockMediaAudio, { once: true, capture: true });
      }
      const freq = new Uint8Array(mediaAnalyser.frequencyBinCount);
      const time = new Float32Array(mediaAnalyser.fftSize);
      const pump = () => {
        if (activeMediaEl !== el || el.paused || el.ended) { stopMediaTap(); return; }
        mediaAnalyser.getByteFrequencyData(freq);
        mediaAnalyser.getFloatTimeDomainData(time);
        const frame = { freq, time, sampleRate: mediaAudioCtx.sampleRate };
        onFrame?.(frame);
        if (activeMediaEl !== el) return;
        if (!el.muted && el.volume > 0) pushAudioFrame('speaking', frame);
        mediaFrameRaf = requestAnimationFrame(pump); // fui-lint-ignore: R15 runs strictly while media element plays
      };
      pump();
    } catch { /* element already connected or unsupported */ }
  }

  function setAudioStyle(next) {
    style = STYLES.includes(next) ? next : 'orbit';
    try { (win.localStorage ?? globalThis.localStorage).setItem(STORAGE_KEY, style); } catch { /* storage unavailable */ }
    drawFrame();
  }

  const Observer = win.ResizeObserver || globalThis.ResizeObserver;
  const observer = canvas && Observer ? new Observer(() => drawFrame()) : null;
  observer?.observe(canvas);
  const listeners = [
    [doc, 'visibilitychange'], [doc, 'fullscreenchange'], [win, 'focus'],
    [win, 'pageshow'], [win, 'moss-window-restored'], [reduced, 'change'],
  ];
  const onSpeakerChanged = (ev) => {
    const next = ev?.detail?.effectiveSinkId ?? ev?.detail?.deviceId ?? readSpeakerId() ?? '';
    void setMediaSink(String(next).trim());
  };
  for (const [target, event] of listeners) target.addEventListener(event, sync);
  win.addEventListener('moss-speaker-changed', onSpeakerChanged);
  drawFrame();
  sync();

  function destroy() {
    destroyed = true;
    cancelOrbit();
    stopMediaTap();
    observer?.disconnect();
    for (const [target, event] of listeners) target.removeEventListener(event, sync);
    win.removeEventListener('moss-speaker-changed', onSpeakerChanged);
    mediaAudioCtx?.close?.().catch(() => {});
    mediaAudioCtx = mediaAnalyser = null;
  }

  return { pushAudioFrame, attachMediaElement, stopMediaTap, setMediaSink, setAudioStyle, getAudioStyle: () => style,
    drawFrame, sync, refreshLabel, hasAudioSignal, destroy };
}
