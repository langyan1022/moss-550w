/**
 * WE2 MOSS 550W Console Main Assembler (index.html entry).
 *
 * Orchestrates full parity across:
 *  - Official WE2 theme store (5 data-scene presets) + we2.js logos/clock/freeze/blink + i18n-we2
 *  - Left wing: createStageController (0ms zero-reload 550W 3D / ∞ Neural / Optical) + createTelemetryVox
 *  - Centre wing: createDialogueView (emotion filter, screen/cam/window vision, MCP elicitations, widgets, slash)
 *  - Right wing: createOpsRail (4-tab ops + Digital Twin + Brain Hub trigger + Chat essence distill)
 *  - Full-stage modals: createBrainHubController (5 tabs) + createModalsController (7-tab Settings, Cmd+K, Viewer, Auth)
 *  - Voice duplex: createVoiceDuplex (Cloud LIVE, Local Duplex, Meeting Mute, dual-path setSinkId)
 *  - Tauri v2 desktop window & tray IPC bridge
 *  - Global shortcuts: Ctrl+K, Alt+Z, Alt+S, Ctrl+Shift+M, F
 *  - Clean pagehide resource teardown
 */
import { blink, frozen, logos, setFrozen } from '../vendor/we2/we2.js';
import { resolveTurnSpeakOpts } from '../../fui-core/speech-utils.js';
import { createIncrementalTurnSpeechTracker } from '../../fui-core/streaming-vox-queue.js';
import * as themeStore from './theme-store.js';
import * as i18n from './i18n-we2.js';
import { createWe2Api } from './api.js';
import { createVoiceDuplex } from './voice-duplex.js';
import { createStageController } from './stage-controller.js';
import { createTelemetryVox } from './telemetry-vox.js';
import { createDialogueView } from './dialogue-view.js';
import { createOpsRail } from './ops-rail.js';
import { createBrainHubController } from './brain-hub.js';
import { createWe2BadgeModal } from './badge-we2.js';
import { createOpticalBay } from './optical-bay.js';
import { createModalsController } from './modals.js';
import { buildMossSectorData, createBulletinStack, createRadialSectorMatrix } from './radial-matrix.js';
import { createWe2Motion } from './we2-motion.js';

const {
  getScene, setScene, onSceneChange, initTheme,
  getLayout, setLayout, onLayoutChange, initLayout,
  switchToWe1, getWallHref,
} = themeStore;

let we2Motion = null;

// 1. Boot theme, layout edition, locale, SVG logo masks, and Iconic Wandering Earth II Mission Chronograph
initTheme('550w');
initLayout('tri-wing');
i18n.applyLocale(document);
logos(document);
const chronoBtnEl = document.getElementById('we2-chrono');
const clockEl = document.getElementById('we2-utc-clock');
const chronoTzEl = document.getElementById('we2-chrono-tz');
const chronoDateEl = document.getElementById('we2-chrono-date');
const chronoWeekdayEl = document.getElementById('we2-chrono-weekday');
const chronoHmsEl = document.getElementById('we2-chrono-hms');
const chronoTenthEl = document.getElementById('we2-chrono-tenth');
const chronoSecBarEl = document.getElementById('we2-chrono-secbar');
const WEEKDAYS_EN = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
const CHRONO_MODES = ['cst', 'utc', 'crisis2044'];
const CRISIS_2044_MS = Date.UTC(2044, 6, 1, 0, 0, 0);
const chronoReducedQuery = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };
let chronoMode = 'cst';
let chronoRaf = 0;
let chronoLastPaint = 0;
let chronoLastSec = -1;

function paintChronograph(nowMs = performance.now(), force = false) {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const sec = d.getSeconds();
  const tenth = Math.floor(d.getMilliseconds() / 100);
  if (force || sec !== chronoLastSec) {
    chronoLastSec = sec;
    if (chronoBtnEl) chronoBtnEl.dataset.chronoMode = chronoMode;
    if (chronoMode === 'crisis2044') {
      const remMs = Math.max(0, CRISIS_2044_MS - d.getTime());
      const totalSec = Math.floor(remMs / 1000);
      const days = Math.floor(totalSec / 86400);
      const hrs = Math.floor((totalSec % 86400) / 3600);
      const mins = Math.floor((totalSec % 3600) / 60);
      const secs = totalSec % 60;
      if (chronoDateEl) chronoDateEl.textContent = '距 2044 太空电梯危机';
      if (chronoWeekdayEl) chronoWeekdayEl.textContent = `${days}D`;
      if (chronoTzEl) chronoTzEl.textContent = 'T-MINUS';
      if (clockEl) clockEl.textContent = 'UEG · 2044.07.01';
      if (chronoHmsEl) {
        chronoHmsEl.innerHTML = `${pad(hrs)}<span class="we2-chrono__col">:</span>${pad(mins)}<span class="we2-chrono__col">:</span>${pad(secs)}`;
      }
    } else if (chronoMode === 'utc') {
      if (chronoDateEl) chronoDateEl.textContent = `${d.getUTCFullYear()} 年 ${pad(d.getUTCMonth() + 1)} 月 ${pad(d.getUTCDate())} 日`;
      if (chronoWeekdayEl) chronoWeekdayEl.textContent = WEEKDAYS_EN[d.getUTCDay()] || 'UTC';
      if (chronoTzEl) chronoTzEl.textContent = 'UEG UTC';
      if (clockEl) clockEl.textContent = `CST ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(sec)}`;
      if (chronoHmsEl) {
        chronoHmsEl.innerHTML = `${pad(d.getUTCHours())}<span class="we2-chrono__col">:</span>${pad(d.getUTCMinutes())}<span class="we2-chrono__col">:</span>${pad(d.getUTCSeconds())}`;
      }
    } else {
      if (chronoDateEl) chronoDateEl.textContent = `${d.getFullYear()} 年 ${pad(d.getMonth() + 1)} 月 ${pad(d.getDate())} 日`;
      if (chronoWeekdayEl) chronoWeekdayEl.textContent = WEEKDAYS_EN[d.getDay()] || 'SUN';
      if (chronoTzEl) chronoTzEl.textContent = 'CST +08';
      if (clockEl) clockEl.textContent = `UTC ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
      if (chronoHmsEl) {
        chronoHmsEl.innerHTML = `${pad(d.getHours())}<span class="we2-chrono__col">:</span>${pad(d.getMinutes())}<span class="we2-chrono__col">:</span>${pad(sec)}`;
      }
    }
  }
  if (chronoTenthEl) {
    chronoTenthEl.textContent = (frozen() || chronoReducedQuery.matches) ? '.0' : `.${tenth}`;
  }
  if (chronoSecBarEl) {
    const pct = chronoMode === 'crisis2044'
      ? (1 - (sec + d.getMilliseconds() / 1000) / 60) * 100
      : ((sec + d.getMilliseconds() / 1000) / 60) * 100;
    chronoSecBarEl.style.width = `${pct.toFixed(1)}%`;
  }
  chronoLastPaint = nowMs;
}

chronoBtnEl?.addEventListener('click', () => {
  const nextIdx = (CHRONO_MODES.indexOf(chronoMode) + 1) % CHRONO_MODES.length;
  chronoMode = CHRONO_MODES[nextIdx];
  paintChronograph(performance.now(), true);
});

function tickChronograph(nowMs) {
  chronoRaf = 0;
  if (frozen() || chronoReducedQuery.matches || document.hidden) return;
  if (nowMs - chronoLastPaint >= 95) paintChronograph(nowMs);
  chronoRaf = requestAnimationFrame(tickChronograph);
}

function startChronograph() {
  paintChronograph(performance.now());
  if (chronoRaf || frozen() || chronoReducedQuery.matches) return;
  chronoRaf = requestAnimationFrame(tickChronograph);
}
startChronograph();
document.addEventListener('visibilitychange', () => { if (!document.hidden) startChronograph(); });

// 2. Global DOM anchors
const shellEl = document.getElementById('we2-shell');
const mastheadEl = document.getElementById('we2-masthead');
const brandReplayBtn = document.getElementById('we2-brand-replay');
const linkKickerEl = document.getElementById('we2-link-kicker');
const txrxEl = document.getElementById('we2-txrx');
const sceneBtns = [...document.querySelectorAll('[data-scene-btn]')];
const layoutBtns = [...document.querySelectorAll('[data-layout-btn]')];
const themeWe1Btn = document.querySelector('[data-theme-we1]');
const wallLinkEl = document.getElementById('we2-wall-link');
if (wallLinkEl) wallLinkEl.setAttribute('href', getWallHref());
const liveBtn = document.getElementById('we2-live-btn');
const muteBtn = document.getElementById('we2-mute-btn');
const langBtn = document.getElementById('we2-lang-btn');
const badgeBtn = document.getElementById('we2-badge-btn');
const bayBtn = document.getElementById('we2-bay-btn');
const brainBtn = document.getElementById('we2-brain-btn');
const authBtn = document.getElementById('we2-auth-btn');
const authDotEl = document.getElementById('we2-auth-dot');
const authLabelEl = document.getElementById('we2-auth-label');
const zenBtn = document.getElementById('we2-zen-btn');
const cmdkBtn = document.getElementById('we2-cmdk-btn');
const settingsBtn = document.getElementById('we2-settings-btn');
const mobileTabs = [...document.querySelectorAll('[data-mobile-tab]')];

const winControlsEl = document.getElementById('we2-win-controls');
const winMinBtn = document.getElementById('we2-win-min');
const winMaxBtn = document.getElementById('we2-win-max');
const winCloseBtn = document.getElementById('we2-win-close');

const plateEl = document.getElementById('we2-plate');
const plateTagEl = document.getElementById('we2-plate-tag');
const plateTextEl = document.getElementById('we2-plate-text');
const plateStateEl = document.getElementById('we2-plate-state');
const pulseStripEl = document.getElementById('we2-pulse-strip');
const pulseTextEl = document.getElementById('we2-pulse-text');
const pulseOpenBtn = document.getElementById('we2-pulse-open');
const pulseAckBtn = document.getElementById('we2-pulse-ack');

const stageRoot = document.getElementById('we2-stage-root');
const deviceRoot = document.getElementById('we2-device-root');
const voxRoot = document.getElementById('we2-vox-root');
const dialogueRoot = document.getElementById('we2-dialogue-root');
const opsRoot = document.getElementById('we2-ops-root');
const cinemaBulletinsRoot = document.getElementById('we2-cinema-bulletins');
const brainDlgEl = document.getElementById('we2-dlg-brain');
const badgeDlgEl = document.getElementById('we2-dlg-badge');

// 3. Shared reactive UI state
let zenEnabled = false;
let mobileView = 'dialogue';
let linkState = { mode: 'connecting', online: false };
let latestState = null;
let phaseHint = '';
let activeCaption = '';
let lastPlateState = 'ok';
let lastSpokenTurnId = '';
let lastSpeechChatId = '';
let claimedAutoTurnId = '';
let claimedAutoTurnAllowed = true;
const turnSpeechTracker = createIncrementalTurnSpeechTracker();
let lastSpeechSyncPhase = '';
const seenAutoTurnKeys = new Set();
let activePulseAlert = null;
let prefsSyncedForCode = '';
let geoWeatherLoadedForMode = '';
let txBurstTimer = 0;
let rxBurstTimer = 0;
let lastOledDevPushMs = 0;

function pulseTxRx(dir = 'rx') {
  if (!txrxEl || frozen()) return;
  const attr = dir === 'tx' ? 'txBurst' : 'rxBurst';
  txrxEl.dataset[attr] = 'true';
  if (dir === 'tx') {
    if (txBurstTimer) clearTimeout(txBurstTimer);
    txBurstTimer = window.setTimeout(() => {
      if (txrxEl) delete txrxEl.dataset.txBurst;
      txBurstTimer = 0;
    }, 520);
  } else {
    if (rxBurstTimer) clearTimeout(rxBurstTimer);
    rxBurstTimer = window.setTimeout(() => {
      if (txrxEl) delete txrxEl.dataset.rxBurst;
      rxBurstTimer = 0;
    }, 520);
  }
}

let api = null;
let voiceDuplex = null;
let stage = null;
let telemetryVox = null;
let dialogue = null;
let opsRail = null;
let opticalBay = null;
let cinemaBulletins = null;
let cinemaRadial = null;
let latestDeviceSnap = null;
let latestReadinessSnap = null;
let cinemaRadialIdEl = null;
let cinemaRadialDetailEl = null;
let brainHub = null;
let badgeModal = null;
let modals = null;

function isAdmin() {
  return document.body.dataset.authRole === 'CS';
}

function isNarrowViewport() {
  return typeof window !== 'undefined' && window.innerWidth <= 1024;
}

function isLeftRailHidden() {
  if (zenEnabled) return true;
  if (isNarrowViewport() && mobileView !== 'stage') return true;
  return false;
}

function syncVisualFreeze() {
  const shouldFreeze = frozen() || isLeftRailHidden();
  stage?.setFrozen?.(shouldFreeze);
  telemetryVox?.setFrozen?.(frozen());
  if (frozen()) {
    if (chronoRaf) { cancelAnimationFrame(chronoRaf); chronoRaf = 0; }
    paintChronograph(performance.now());
  } else {
    startChronograph();
  }
  modals?.syncSettingsControls?.({
    autoSpeak: telemetryVox?.getAutoSpeak?.() || false,
    frozen: frozen(),
    zen: zenEnabled,
  });
}

function setZen(next) {
  zenEnabled = Boolean(next);
  document.body.dataset.zen = String(zenEnabled);
  if (zenBtn) zenBtn.setAttribute('aria-pressed', String(zenEnabled));
  syncVisualFreeze();
}

function setMobileView(view) {
  const next = ['dialogue', 'stage', 'ops'].includes(view) ? view : 'dialogue';
  mobileView = next;
  document.body.dataset.mobileView = next;
  mobileTabs.forEach((btn) => {
    btn.setAttribute('aria-selected', String(btn.dataset.mobileTab === next));
  });
  syncVisualFreeze();
}

function syncSceneButtons(sceneId) {
  sceneBtns.forEach((btn) => {
    btn.setAttribute('aria-pressed', String(btn.dataset.sceneBtn === sceneId));
  });
  stage?.setScene?.(sceneId);
  modals?.syncSettingsControls?.();
}

function syncLayoutButtons(layoutId, meta = null) {
  layoutBtns.forEach((btn) => {
    btn.setAttribute('aria-pressed', String(btn.dataset.layoutBtn === layoutId));
  });
  // Layout-specific reactive mode orchestration
  if (layoutId === 'cinema-stage') {
    document.body.dataset.drawerOpen = 'false';
    document.body.dataset.cinemaLog = 'false';
    const tog = document.querySelector('[data-ops-drawer-toggle]');
    if (tog) { tog.textContent = '▾'; tog.setAttribute('aria-expanded', 'false'); }
    const cinBtn = document.querySelector('[data-dlg-cinema-log]');
    if (cinBtn) { cinBtn.setAttribute('aria-pressed', 'false'); cinBtn.textContent = '▴ 展开历史'; }
    opsRail?.setActiveTab?.('ops', { openDrawer: false });
  } else {
    document.body.dataset.drawerOpen = 'false';
    document.body.dataset.cinemaLog = 'false';
    opsRail?.setActiveTab?.('ops', { openDrawer: false });
  }
  modals?.syncSettingsControls?.();
  // Trigger synchronous + post-layout WebGL / Canvas2D resize across 550W, ∞ Core, Sparkline, VOX, & Bay
  requestAnimationFrame(() => {
    // Force Chromium to repaint segmented buttons cleanly after display:contents <-> display:flex masthead toggle
    const bar = document.getElementById('we2-layout-bar');
    if (bar) {
      layoutBtns.forEach((btn) => {
        btn.setAttribute('aria-pressed', String(btn.dataset.layoutBtn === layoutId));
      });
      bar.style.display = 'none';
      void bar.offsetHeight;
      bar.style.display = '';
    }
    window.dispatchEvent(new Event('resize'));
    const stream = document.querySelector('[data-dlg-stream]');
    if (stream) stream.scrollTop = stream.scrollHeight;
    window.setTimeout(() => {
      window.dispatchEvent(new Event('resize'));
      const st2 = document.querySelector('[data-dlg-stream]');
      if (st2) st2.scrollTop = st2.scrollHeight;
    }, 90);
  });
  if (meta?.label) {
    appendSystemLog({ time: Date.now(), source: 'LAYOUT', text: `布局切换 → ${meta.label}`, level: 'info' });
  }
}

function syncVoiceControlPills() {
  const liveOn = Boolean(voiceDuplex?.isLiveActive?.());
  const muted = Boolean(voiceDuplex?.isMeetingMuted?.());
  if (liveBtn) {
    liveBtn.setAttribute('aria-pressed', String(liveOn));
    liveBtn.dataset.tone = liveOn ? 'heat' : '';
  }
  if (muteBtn) {
    muteBtn.setAttribute('aria-pressed', String(muted));
    muteBtn.dataset.tone = muted ? 'alert' : '';
  }
}

function toggleMeetingMute(explicit) {
  const next = typeof explicit === 'boolean' ? explicit : !voiceDuplex?.isMeetingMuted?.();
  voiceDuplex?.setMeetingMute?.(next);
  telemetryVox?.setMeetingMute?.(next);
  syncVoiceControlPills();
  modals?.showToast?.(next ? '已临时静音播报（点击 MUTE 可恢复）。' : '语音播报已恢复。', next ? 'signal' : 'ok');
}

function computePhase() {
  if (phaseHint === 'listening' || voiceDuplex?.isLiveActive?.() || voiceDuplex?.isDuplexActive?.()) return 'listening';
  if (phaseHint === 'speaking' || telemetryVox?.isSpeaking?.()) return 'speaking';
  const turns = Array.isArray(latestState?.turns) ? latestState.turns : [];
  const last = turns[turns.length - 1];
  if (last?.status === 'thinking' || last?.status === 'saving') return 'thinking';
  if (last?.status === 'error' || linkState.mode === 'offline') return 'takeover';
  if (linkState.mode === 'simulated' && linkState.beatId) {
    if (linkState.beatId === 'listening') return 'listening';
    if (linkState.beatId === 'thinking') return 'thinking';
    if (linkState.beatId === 'speaking') return 'speaking';
    if (linkState.beatId === 'critical') return 'takeover';
  }
  return 'standby';
}

function updatePlate() {
  if (!plateEl) return;
  const phase = computePhase();
  stage?.setPhase?.(phase);
  dialogue?.setPhase?.(phase);
  opsRail?.setPhase?.(phase);
  cinemaRadial?.setPhase?.(phase);
  if (phase !== lastSpeechSyncPhase) {
    lastSpeechSyncPhase = phase;
    opticalBay?.notifySpeechState?.({
      active: phase === 'speaking',
      preparing: phase === 'thinking',
    });
  }
  if (txrxEl) {
    txrxEl.dataset.activity = phase === 'thinking' || phase === 'listening' || phase === 'speaking'
      ? 'active'
      : phase === 'takeover' ? 'alert' : 'idle';
  }

  const turns = Array.isArray(latestState?.turns) ? latestState.turns : [];
  const last = turns[turns.length - 1];
  const activeTools = Array.isArray(latestState?.live_ops?.active_tools) ? latestState.live_ops.active_tools : [];
  const runningTool = activeTools.find((t) => t && typeof t === 'object' && t.status === 'running');

  let stateTone = 'ok';
  let tagText = '550W · CORE';
  let mainText = i18n.t('plate.ready');
  let stateCode = 'STANDBY';

  if (linkState.mode === 'offline') {
    stateTone = 'crit';
    tagText = 'LINK · FAULT';
    mainText = i18n.t('plate.offline');
    stateCode = 'OFFLINE';
  } else if (phase === 'takeover') {
    stateTone = 'crit';
    tagText = '550W · ALERT';
    mainText = last?.error || i18n.t('plate.alert');
    stateCode = 'ALERT';
  } else if (phase === 'listening') {
    stateTone = 'warn';
    tagText = voiceDuplex?.isLiveActive?.() ? 'LIVE · DUPLEX' : 'MIC · LIVE';
    mainText = i18n.t('plate.listening');
    stateCode = 'LISTENING';
  } else if (phase === 'speaking') {
    stateTone = 'ok';
    tagText = 'VOX · OUT';
    mainText = activeCaption ? `[VOX] ${activeCaption}` : i18n.t('plate.speaking');
    stateCode = 'SPEAKING';
  } else if (phase === 'thinking') {
    stateTone = 'warn';
    tagText = '550W · THINK';
    const toolLabel = runningTool ? ` · ${runningTool.label || runningTool.name}` : '';
    mainText = `${i18n.t('plate.thinking')}${toolLabel}`;
    stateCode = 'THINKING';
  } else if (last?.status === 'pending') {
    stateTone = 'warn';
    tagText = 'AUTH · REQ';
    mainText = i18n.t('plate.pending');
    stateCode = 'PENDING';
  } else if (linkState.mode === 'simulated') {
    stateTone = 'warn';
    tagText = 'SIM · DRILL';
    mainText = `SIM (${String(linkState.beatId || 'nominal').toUpperCase()})`;
    stateCode = 'SIMULATED';
  } else if (activeCaption) {
    mainText = `[VOX] ${activeCaption}`;
  }

  plateEl.dataset.state = stateTone;
  if (plateTagEl) plateTagEl.textContent = tagText;
  if (plateTextEl) plateTextEl.textContent = mainText;
  if (plateStateEl) plateStateEl.textContent = stateCode;

  if (stateTone !== lastPlateState) {
    lastPlateState = stateTone;
    blink(plateEl);
  }
}

function showPulseStrip(alert) {
  activePulseAlert = alert || null;
  if (!pulseStripEl || !pulseTextEl) return;
  if (!alert || (!alert.title && !alert.message)) {
    pulseStripEl.hidden = true;
    pulseTextEl.textContent = '';
    return;
  }
  pulseTextEl.textContent = String(alert.title || alert.message || '').slice(0, 80);
  pulseStripEl.hidden = false;
}

function appendSystemLog(entry) {
  opsRail?.appendLog?.(entry);
  stage?.pushOledLog?.(entry);
}

async function refreshInitialGeoWeather() {
  if (linkState.mode !== 'live' && linkState.mode !== 'simulated') return;
  if (linkState.mode === 'live' && !api?.getAuth?.()?.authorized) return;
  try {
    let manual = null;
    try {
      const raw = localStorage.getItem('moss-fui.city.v1');
      if (raw) manual = JSON.parse(raw);
    } catch { /* ignore */ }
    if (manual && Number.isFinite(Number(manual.lat)) && Number.isFinite(Number(manual.lon))) {
      const w = await api?.getLocalWeather?.(Number(manual.lat), Number(manual.lon), manual.name);
      if (w) {
        telemetryVox?.updateGeoWeather?.(manual, w);
        geoWeatherLoadedForMode = linkState.mode;
      }
    } else {
      const geo = await api?.getLocalCity?.();
      const lat = Number(geo?.latitude ?? geo?.lat);
      const lon = Number(geo?.longitude ?? geo?.lon);
      if (geo && Number.isFinite(lat) && Number.isFinite(lon)) {
        const w = await api?.getLocalWeather?.(lat, lon, geo?.city || geo?.name);
        if (w) {
          telemetryVox?.updateGeoWeather?.(geo, w);
          geoWeatherLoadedForMode = linkState.mode;
        }
      }
    }
  } catch { /* ignore offline weather */ }
}

async function syncUserPreferences(auth) {
  if (!auth?.authorized || !auth?.code || prefsSyncedForCode === auth.code) return;
  prefsSyncedForCode = auth.code;
  try {
    const res = await api?.getUserPrefs?.();
    const prefs = res?.prefs || auth.prefs || {};
    if (prefs.locale && (prefs.locale === 'en' || prefs.locale === 'zh-CN')) {
      i18n.setLocale(prefs.locale, { silent: true });
    }
    if (typeof prefs.oled_palette === 'string' && prefs.oled_palette) {
      stage?.setOledPreset?.(prefs.oled_palette);
    }
    if (prefs.city_manual && Number.isFinite(prefs.city_manual.lat) && Number.isFinite(prefs.city_manual.lon)) {
      try { localStorage.setItem('moss-fui.city.v1', JSON.stringify(prefs.city_manual)); } catch { /* ignore */ }
      void refreshInitialGeoWeather();
    }
  } catch { /* ignore */ }
}

// 4. Instantiate API bridge
api = createWe2Api({
  onState(state, meta = {}) {
    latestState = state;
    pulseTxRx('rx');
    dialogue?.renderState?.(state, {
      ...meta,
      offline: linkState.mode === 'offline',
    });
    opsRail?.updateState?.(state);
    cinemaBulletins?.updateState?.(state);

    const turns = Array.isArray(state?.turns) ? state.turns : [];
    const last = turns[turns.length - 1];
    const thinkPayload = last?.status === 'thinking'
      ? (last.thinking_stage || state?.live_ops?.thinking || { phase: 'perceive' })
      : null;
    stage?.setThinking?.(thinkPayload, state?.live_ops?.active_tools || last?.tool_trace || []);
    opsRail?.setThinking?.(thinkPayload);
    stage?.setLiveOps?.(state?.live_ops || null);
    if (last?.emotion) stage?.setEmotionResonance?.(last.emotion);
    if (Array.isArray(state?.memories)) {
      stage?.setMemoryFragments?.(state.memories);
      opsRail?.setMemoryFragments?.(state.memories);
    }
    opticalBay?.syncConversationAssets?.(state);

    if (meta?.initial) {
      turns.forEach((t) => {
        if (!t?.id) return;
        if (Array.isArray(t.wireframes)) t.wireframes.forEach((w) => { if (w?.id) seenAutoTurnKeys.add(`${t.id}:wire:${w.id}`); });
        if (t.weather) seenAutoTurnKeys.add(`${t.id}:weather`);
        if (Array.isArray(t.local_overview) && t.local_overview.length) seenAutoTurnKeys.add(`${t.id}:host`);
        if (t.document || t.dossier) seenAutoTurnKeys.add(`${t.id}:doc`);
        if (t.media?.selected) seenAutoTurnKeys.add(`${t.id}:media:${t.media.selected.media_id || t.media.selected.title || ''}`);
      });
    } else if (last?.id) {
      let staggerIdx = 0;
      const nextStagger = () => (staggerIdx++) * 130;

      // 1) Auto-pop only the #1 highest-scoring 3D wireframe card (zero stacked window clutter;
      //    secondary SAG hits stay 1-click accessible inside the card's catalogue & bay shelf)
      if (Array.isArray(last.wireframes) && last.wireframes.length) {
        const primary = last.wireframes.find((wf) => wf?.id);
        if (primary) {
          const k = `${last.id}:wire:${primary.id}`;
          if (!seenAutoTurnKeys.has(k)) {
            seenAutoTurnKeys.add(k);
            opticalBay?.openWireframe?.(primary, { list: last.wireframes, autoAnimate: true, auto: true, staggerMs: nextStagger() });
          }
        }
      }

      // 2) Weather telemetry floating projection card
      if (last.weather && typeof last.weather === 'object' && !seenAutoTurnKeys.has(`${last.id}:weather`)) {
        seenAutoTurnKeys.add(`${last.id}:weather`);
        const w = last.weather;
        const city = w.city || w.location || '本地气象';
        const range = (w.temperature_min != null && w.temperature_max != null)
          ? `${w.temperature_min}°C ~ ${w.temperature_max}°C`
          : (w.temperature != null ? `${w.temperature}°C` : '');
        opticalBay?.openDossier?.({
          id: `weather:${last.id || city}`,
          kind: 'forecast',
          format: 'METEO',
          title: `${city} · 气象遥测预报`,
          subtitle: [w.date, w.condition, range].filter(Boolean).join(' · '),
          weather: w,
        }, { auto: true, staggerMs: nextStagger() });
      }

      // 3) Host overview telemetry floating card
      const overview = Array.isArray(last.local_overview) && last.local_overview.length ? last.local_overview : [];
      if (overview.length && !seenAutoTurnKeys.has(`${last.id}:host`)) {
        seenAutoTurnKeys.add(`${last.id}:host`);
        opticalBay?.openDossier?.({
          id: `host:${last.id}`,
          kind: 'status',
          format: 'TELEM',
          title: '本机态势快照 · HOST OVERVIEW',
          subtitle: `${overview.length} 项遥测通道`,
          items: overview,
        }, { auto: true, staggerMs: nextStagger() });
      }

      // 4) Explicit document / dossier attachment
      const docObj = last.document || last.dossier || null;
      if (docObj && typeof docObj === 'object' && (docObj.content || docObj.blocks || docObj.url) && !seenAutoTurnKeys.has(`${last.id}:doc`)) {
        seenAutoTurnKeys.add(`${last.id}:doc`);
        opticalBay?.openDossier?.({
          id: `doc:${last.id}`,
          title: docObj.title || docObj.filename || docObj.name || '图文档案',
          format: docObj.format || 'DOC',
          content: docObj.content || docObj.text || '',
          blocks: Array.isArray(docObj.blocks) ? docObj.blocks : null,
          url: docObj.url || docObj.href || '',
        }, { auto: true, staggerMs: nextStagger() });
      }

      // 5) Autoplay media card (stays open while playing, softly retires after playback finishes)
      if (last.media?.selected && last.media.autoplay) {
        const mk = `${last.id}:media:${last.media.selected.media_id || last.media.selected.title || ''}`;
        if (!seenAutoTurnKeys.has(mk)) {
          seenAutoTurnKeys.add(mk);
          const ctx = { turn_id: last.id, chat_id: state?.chat_id, turnId: last.id, chatId: state?.chat_id };
          if (opticalBay) opticalBay.openMedia(last.media, ctx, { auto: true, staggerMs: nextStagger() });
          else telemetryVox?.showMedia?.(last.media, ctx);
        }
      }
    }

    if (state?.chat_id && lastSpeechChatId && state.chat_id !== lastSpeechChatId) {
      turnSpeechTracker.reset();
      claimedAutoTurnId = '';
      if (telemetryVox?.isTurnStreaming?.()) telemetryVox.stopSpeak?.();
    }
    if (state?.chat_id) lastSpeechChatId = state.chat_id;

    if (meta?.initial) {
      turnSpeechTracker.reset();
      claimedAutoTurnId = '';
      if (last && last.status === 'replied' && last.id) lastSpokenTurnId = last.id;
    } else if (last?.id) {
      const delegatedKind = last.delegated_job?.kind;
      const shouldSuppressForDelegated = Boolean(delegatedKind && delegatedKind !== 'weather');
      const baseVoxEligible = !shouldSuppressForDelegated
        && Boolean(telemetryVox?.getAutoSpeak?.())
        && !voiceDuplex?.isLiveActive?.();
      const claimAutoSpeak = (turnId) => {
        if (claimedAutoTurnId === turnId) return claimedAutoTurnAllowed;
        claimedAutoTurnId = turnId;
        claimedAutoTurnAllowed = telemetryVox?.canAutoSpeakTurn?.(turnId) !== false;
        return claimedAutoTurnAllowed;
      };

      if (last.status === 'thinking') {
        if (baseVoxEligible && !voiceDuplex?.isMeetingMuted?.() && last.partial_reply && last.id !== lastSpokenTurnId) {
          const activeToolsCount = Array.isArray(state?.live_ops?.active_tools)
            ? state.live_ops.active_tools.filter((t) => !t?.status || t.status === 'running').length
            : 0;
          const step = turnSpeechTracker.onPartial(last.id, last.partial_reply, {
            activeToolsCount,
            delegatedSuppressed: shouldSuppressForDelegated,
            fallbackEmotion: last.partial_emotion || '',
          });
          if (step.clauses.length && claimAutoSpeak(last.id)) {
            for (const clause of step.clauses) {
              void telemetryVox?.enqueueTurnSpeech?.(last.id, clause, {
                emotion: step.emotion || '',
                category: 'reply',
                optional: true,
              });
            }
          }
        }
      } else if (last.status === 'cancelled' || last.status === 'error') {
        if (claimedAutoTurnId === last.id) claimedAutoTurnId = '';
        if (turnSpeechTracker.hasStreamed(last.id) || telemetryVox?.isTurnStreaming?.(last.id)) {
          turnSpeechTracker.reset(last.id);
          telemetryVox?.stopSpeak?.();
        }
      } else if (last.status === 'replied' && last.reply && last.id !== lastSpokenTurnId) {
        lastSpokenTurnId = last.id;
        const speakOpts = resolveTurnSpeakOpts(last);
        const plan = turnSpeechTracker.onFinal(last.id, last.reply, { emotion: speakOpts.emotion });
        const canSpeakNow = baseVoxEligible && claimAutoSpeak(last.id);
        if (canSpeakNow) {
          if (voiceDuplex?.isMeetingMuted?.()) {
            modals?.showToast?.('当前处于静音状态，MOSS 已跳过自动播报 — 点击顶部「静音」或按 Ctrl+Shift+M 恢复。', 'signal');
          } else if (plan.mode === 'append') {
            if (telemetryVox?.isTurnStreaming?.(last.id)) {
              if (plan.tail) {
                void telemetryVox.enqueueTurnSpeech(last.id, plan.tail, {
                  ...speakOpts,
                  emotion: plan.emotion || speakOpts.emotion,
                  optional: true,
                });
              }
              telemetryVox.finalizeTurnSpeech(last.id, plan.fullText || last.reply);
            }
          } else if (plan.mode === 'full' || plan.mode === 'replace') {
            if (typeof telemetryVox?.speakBatch === 'function') {
              void telemetryVox.speakBatch(last.reply, speakOpts);
            } else {
              void telemetryVox.speak(last.reply, speakOpts);
            }
          }
        } else if (telemetryVox?.isTurnStreaming?.(last.id)) {
          telemetryVox.stopSpeak?.();
        }
      }
    }

    updatePlate();
  },
  onDevice(dev, meta) {
    pulseTxRx('rx');
    telemetryVox?.updateDevice?.(dev, meta);
    opsRail?.updateDevice?.(dev);
    latestDeviceSnap = dev;
    cinemaBulletins?.updateDevice?.(dev);
    syncCinemaRadial();
    if (dev && !meta?.stale && (!isAdmin() || meta?.simulated)) {
      const nowMs = Date.now();
      if (nowMs - lastOledDevPushMs >= 4500) {
        lastOledDevPushMs = nowMs;
        const parts = [];
        if (Number.isFinite(dev.cpu_percent)) parts.push(`CPU ${Math.round(dev.cpu_percent)}%`);
        if (Number.isFinite(dev.gpu?.percent)) {
          const gt = Number.isFinite(dev.gpu?.temperature_c) ? `/${Math.round(dev.gpu.temperature_c)}C` : '';
          parts.push(`GPU ${Math.round(dev.gpu.percent)}%${gt}`);
        }
        if (Number.isFinite(dev.memory?.available) && Number.isFinite(dev.memory?.total) && dev.memory.total > 0) {
          parts.push(`RAM ${(dev.memory.available / (1024 ** 3)).toFixed(1)}/${Math.round(dev.memory.total / (1024 ** 3))}G`);
        }
        if (parts.length) {
          stage?.pushOledLog?.({ time: nowMs, source: 'DEV', level: 'info', text: parts.join(' · ') });
        }
      }
    }
  },
  onModels(data) {
    opsRail?.updateModels?.(data);
  },
  onReadiness(data) {
    opsRail?.updateReadiness?.(data);
    latestReadinessSnap = data;
    cinemaBulletins?.updateReadiness?.(data);
    syncCinemaRadial();
  },
  onAuth(auth) {
    const role = auth?.role === 'CS' || auth?.is_admin ? 'CS' : 'C';
    const code = String(auth?.code || '');
    document.body.dataset.authRole = role;
    document.body.dataset.authCode = code;
    if (authLabelEl) authLabelEl.textContent = code ? `${role} · ${code}` : 'AUTH';
    if (authDotEl) authDotEl.dataset.state = auth?.authorized ? (role === 'CS' ? 'ok' : 'live') : 'warn';
    dialogue?.setAuthRole?.(role);
    opsRail?.updateAuth?.(auth);
    brainHub?.syncAuth?.(auth);
    modals?.syncAuth?.(auth);
    void syncUserPreferences(auth);
    if (auth?.authorized && geoWeatherLoadedForMode !== linkState.mode) {
      void refreshInitialGeoWeather();
    }
  },
  onLink(link) {
    linkState = { ...linkState, ...(link || {}) };
    document.body.dataset.backend = linkState.mode || 'connecting';
    if (linkKickerEl) {
      if (linkState.mode === 'live' && linkState.online) {
        const livePort = window.location?.port || (window.location?.protocol === 'https:' ? '443' : '80');
        linkKickerEl.textContent = `LIVE · ${livePort}`;
        linkKickerEl.dataset.tone = 'ueg';
      } else if (linkState.mode === 'simulated') {
        linkKickerEl.textContent = `SIM · ${String(linkState.beatId || 'NOMINAL').toUpperCase()}`;
        linkKickerEl.dataset.tone = 'focus';
      } else if (linkState.mode === 'offline') {
        linkKickerEl.textContent = 'OFFLINE';
        linkKickerEl.dataset.tone = 'alert';
      } else {
        linkKickerEl.textContent = 'CONNECTING';
        linkKickerEl.dataset.tone = 'line';
      }
    }
    opsRail?.updateLink?.(linkState);
    if (linkState.mode === 'offline' && !latestState?.turns?.length) {
      dialogue?.renderState?.(latestState, {
        offline: true,
        error: '未检测到本机 MOSS 服务（127.0.0.1:18221），可点击重试或切换离线演练。',
      });
    }
    if ((linkState.mode === 'live' || linkState.mode === 'simulated') && geoWeatherLoadedForMode !== linkState.mode) {
      void refreshInitialGeoWeather();
    }
    updatePlate();
  },
  onLog(entry) {
    appendSystemLog(entry);
  },
  onBrainAlert(payload) {
    const alert = payload?.alert || payload;
    if (alert?.title || alert?.message) {
      showPulseStrip(alert);
      modals?.showToast?.(alert.title || alert.message, 'signal');
      appendSystemLog({ source: 'PULSE', text: alert.title || alert.message, level: 'warn' });
    }
  },
  onBeat(beat) {
    if (beat?.id) {
      linkState = { ...linkState, beatId: beat.id, beat: beat.id };
      opsRail?.updateLink?.(linkState);
      updatePlate();
    }
  },
  onError(msg) {
    appendSystemLog({ source: 'ERR', text: String(msg || '未知错误'), level: 'error' });
  },
});

// 5. Voice Duplex Controller (Cloud LIVE + Local Duplex + Meeting Mute + setSinkId)
voiceDuplex = createVoiceDuplex({
  api,
  onStateChange() {
    syncVoiceControlPills();
    updatePlate();
  },
  onTranscript(text, meta) {
    if (!text) return;
    if (meta?.final) void dialogue?.submitText?.(text, { voiceAcoustics: meta?.acoustics || null });
    else dialogue?.appendPrompt?.(text, meta);
  },
  onAudioChunk(chunk) {
    pulseTxRx('tx');
    telemetryVox?.pushAudioFrame?.(chunk);
  },
  onCaption(cap) {
    activeCaption = cap && typeof cap === 'object' ? String(cap.text || '') : String(cap || '');
    updatePlate();
  },
  onPhase(ph) {
    phaseHint = String(ph || '');
    updatePlate();
  },
  onToast(msg, tone) {
    modals?.showToast?.(msg, tone);
  },
  isSpeaking: () => Boolean(telemetryVox?.isSpeaking?.()),
  getSpeakerRms: () => Number(telemetryVox?.getSpeakerRms?.() || 0),
  onBargeIn({ kind } = {}) {
    if (kind === 'stop' || kind === 'interrupt' || kind === 'barge_in_pause') {
      telemetryVox?.stopSpeak?.();
    }
  },
  onLog: appendSystemLog,
});

// 6. Mount Left Wing (Stage + 4-Ch Device Telemetry + Single VOX/Media Slot)
stage = createStageController(stageRoot, {
  api,
  onModeChange(mode) {
    appendSystemLog({ source: 'STAGE', text: `视场切换至 ${String(mode).toUpperCase()}`, level: 'info' });
  },
  onLog: appendSystemLog,
  onToast(msg, tone) {
    modals?.showToast?.(msg, tone);
  },
  onOpenViewer(payload) {
    modals?.openViewer?.(payload);
  },
  onCameraCapture(dataUrl, meta) {
    if (dataUrl) {
      if (meta?.fromDeck) {
        dialogue?.attachCapturedDataUrl?.(dataUrl, `opt-cam-${Date.now()}.jpg`, {
          prompt: '请识别镜头拍摄到的画面内容。',
        });
      }
      modals?.showToast?.(i18n.t('toast.camera_captured'), 'ok');
    }
  },
  onGestureStateChange(st) {
    modals?.syncSettingsControls?.({ gestures: Boolean(st?.gestureActive) });
  },
});

telemetryVox = createTelemetryVox({
  deviceRoot,
  voxRoot,
  api,
  voiceDuplex,
  onLog: appendSystemLog,
  onAudioChunk(chunk) {
    pulseTxRx('tx');
    telemetryVox?.pushAudioFrame?.(chunk);
  },
  onCaption(cap) {
    activeCaption = cap && typeof cap === 'object' ? String(cap.text || '') : String(cap || '');
    updatePlate();
  },
  onTranscript(text, meta) {
    if (text && dialogue) {
      dialogue.appendPrompt(text, meta);
      const cue = meta?.acoustics?.summary ? `（${meta.acoustics.summary}）` : '';
      modals?.showToast?.(`语音转写完成${cue}，已填入指令框。`, 'ok');
    }
  },
  onPhaseChange(hint) {
    phaseHint = String(hint || '');
    dialogue?.setMicActive?.(phaseHint === 'listening');
    updatePlate();
  },
  onPhaseHint(hint) {
    phaseHint = String(hint || '');
    dialogue?.setMicActive?.(phaseHint === 'listening');
    updatePlate();
  },
  onOpenViewer(payload) {
    if (!opticalBay?.openPayload?.(payload)) {
      modals?.openViewer?.(payload);
    }
  },
  onOpenCityPicker(ctx) {
    if (ctx?.weather) {
      const city = ctx.geo?.city || ctx.geo?.name || ctx.weather?.city || '当前站点';
      const payload = {
        id: `weather:live:${city}`,
        kind: 'forecast',
        format: 'METEO',
        title: `${city} · 气象遥测与多日预报`,
        weather: ctx.weather,
        geo: ctx.geo || {},
      };
      if (!opticalBay?.openPayload?.(payload)) {
        modals?.openViewer?.(payload);
      }
    } else {
      modals?.openSettings?.('geo');
    }
  },
  onToast(msg, tone) {
    modals?.showToast?.(msg, tone);
  },
});

// 7. Mount 5-Tab Cognitive Brain Hub
brainHub = createBrainHubController(brainDlgEl, {
  api,
  onToast(msg, tone) {
    modals?.showToast?.(msg, tone);
  },
  onLog: appendSystemLog,
  onSendPrompt(text) {
    if (text) void dialogue?.submitText?.(text);
  },
  onSpeak(text, opts) {
    void telemetryVox?.speak?.(text, opts);
  },
  onDigitalTwin(gesture) {
    stage?.triggerDigitalTwin?.(gesture);
  },
  onMemoryFragments(fragments) {
    stage?.setMemoryFragments?.(fragments);
    opsRail?.setMemoryFragments?.(fragments);
  },
});

// 7b. Mount Authentic Dual-Sided WE2 Badge Modal (#we2-dlg-badge)
badgeModal = createWe2BadgeModal(badgeDlgEl, {
  onSpeak(text) {
    if (voiceDuplex?.isMeetingMuted?.()) toggleMeetingMute(false);
    telemetryVox?.prepareOutput?.();
    void telemetryVox?.speak?.(text, { emotion: 'calm', explicit: true });
  },
  onEdit() {
    modals?.openSettings?.('badge');
  },
  onToast(msg, tone) {
    modals?.showToast?.(msg, tone);
  },
  onLog: appendSystemLog,
});

// 8. Mount Single-Layer Native Dialog Modals (7-Tab Settings, Cmd+K, Viewer, Auth)
modals = createModalsController({
  api,
  themeStore,
  stage,
  voiceDuplex,
  telemetryVox,
  brainHub,
  onAuthSuccess() {
    updatePlate();
  },
  onToast(msg, tone) {
    modals?.showToast?.(msg, tone);
  },
  onLog: appendSystemLog,
  onAction(action) {
    if (!action) return;
    if (action.type === 'toggle-zen') {
      setZen(!zenEnabled);
    } else if (action.type === 'toggle-freeze') {
      setFrozen(!frozen());
      api?.setPaused?.(frozen());
      syncVisualFreeze();
    } else if (action.type === 'toggle-autospeak') {
      const next = !telemetryVox?.getAutoSpeak?.();
      if (next && voiceDuplex?.isMeetingMuted?.()) toggleMeetingMute(false);
      telemetryVox?.prepareOutput?.();
      telemetryVox?.setAutoSpeak?.(next);
      dialogue?.setAutoSpeak?.(next);
      modals?.syncSettingsControls?.({ autoSpeak: next });
      modals?.showToast?.(i18n.t(next ? 'toast.autospeak_on' : 'toast.autospeak_off'), 'focus');
    } else if (action.type === 'toggle-live') {
      void voiceDuplex?.toggleLive?.();
    } else if (action.type === 'toggle-duplex') {
      void voiceDuplex?.toggleDuplex?.();
    } else if (action.type === 'toggle-mute') {
      toggleMeetingMute();
    } else if (action.type === 'open-brain') {
      if (isAdmin()) brainHub?.open?.(action.tab || 'soul');
      else modals?.showToast?.('仅 CS 管理员可打开大脑中枢。', 'signal');
    } else if (action.type === 'capture-screen') {
      void dialogue?.captureScreenToComposer?.();
    } else if (action.type === 'window-read') {
      void dialogue?.openWindowRead?.();
    } else if (action.type === 'open-camera-preview') {
      void stage?.openCameraPreview?.();
    } else if (action.type === 'toggle-gesture') {
      const next = !stage?.isGestureEnabled?.();
      void stage?.setGestureEnabled?.(next);
    } else if (action.type === 'vision-to-sag') {
      if (isAdmin()) void stage?.captureCameraToSag?.();
      else modals?.showToast?.('仅 CS 管理员可执行镜头识图入库 SAG。', 'signal');
    } else if (action.type === 'locale-changed') {
      if (api?.getAuth?.()?.authorized) {
        void api?.saveUserPrefs?.({ locale: i18n.getLocale() }).catch(() => {});
      }
      modals?.showToast?.(i18n.t('toast.lang_switched'), 'focus');
    } else if (action.type === 'replay-motion') {
      we2Motion?.replayDemo?.();
    } else if (action.type === 'submit-prompt' && action.text) {
      if (isNarrowViewport()) setMobileView('dialogue');
      void dialogue?.submitText?.(action.text);
    }
  },
});

// 9. Mount Centre Wing (Core Dialogue Stream)
dialogue = createDialogueView(dialogueRoot, {
  api,
  onSubmitStart() {
    if (telemetryVox?.isSpeaking?.()) telemetryVox.stopSpeak?.();
  },
  onSpeak(text, opts) {
    if (voiceDuplex?.isMeetingMuted?.()) toggleMeetingMute(false);
    telemetryVox?.prepareOutput?.();
    void telemetryVox?.speak?.(text, { ...(opts || {}), explicit: true });
  },
  onOpenMedia(media, turnContext) {
    if (opticalBay) {
      opticalBay.openMedia(media, turnContext);
    } else {
      telemetryVox?.showMedia?.(media, turnContext);
    }
  },
  onOpenViewer(payload) {
    if (!opticalBay?.openPayload?.(payload)) {
      modals?.openViewer?.(payload);
    }
  },
  onOpenChats() {
    opsRail?.setActiveTab?.('chats');
    if (isNarrowViewport()) setMobileView('ops');
  },
  onToggleMic() {
    void telemetryVox?.toggleMic?.();
  },
  onToggleAutoSpeak() {
    const next = !telemetryVox?.getAutoSpeak?.();
    if (next && voiceDuplex?.isMeetingMuted?.()) toggleMeetingMute(false);
    telemetryVox?.prepareOutput?.();
    telemetryVox?.setAutoSpeak?.(next);
    dialogue?.setAutoSpeak?.(next);
    modals?.syncSettingsControls?.({ autoSpeak: next });
    modals?.showToast?.(i18n.t(next ? 'toast.autospeak_on' : 'toast.autospeak_off'), 'focus');
  },
  onCaptureCamera() {
    return stage?.captureCameraFrame?.() ?? null;
  },
  onOpenBrain(tab) {
    if (isAdmin()) brainHub?.open?.(tab || 'soul');
    else modals?.showToast?.('仅 CS 管理员可打开大脑中枢。', 'signal');
  },
  onSlashCommand(cmd, arg = '') {
    const c = String(cmd || '').trim().toLowerCase();
    const a = String(arg || '').trim().toLowerCase();
    if (c === 'new' || c === 'clear') void api?.postAction?.('new-chat', {});
    else if (c === 'bay') {
      bayBtn?.click?.();
    } else if (c === 'layout') {
      const list = themeStore.LAYOUTS || [];
      let nextId = '';
      if (a) {
        const matched = list.find((l) => l.code.toLowerCase() === a || l.id === a || l.id.includes(a));
        nextId = matched?.id || '';
      }
      if (!nextId) {
        const curIdx = Math.max(0, list.findIndex((l) => l.id === getLayout()));
        nextId = list[(curIdx + 1) % list.length]?.id || 'tri-wing';
      }
      setLayout(nextId);
      const meta = list.find((l) => l.id === nextId);
      if (meta) modals?.showToast?.(`已切换布局：${meta.label}`, 'focus');
    } else if (c === 'zen') setZen(!zenEnabled);
    else if (c === 'cam') void stage?.openCameraPreview?.();
    else if (c === 'gesture') void stage?.setGestureEnabled?.(!stage?.isGestureEnabled?.());
    else if (c === 'live') void voiceDuplex?.toggleLive?.();
    else if (c === 'duplex') void voiceDuplex?.toggleDuplex?.();
    else if (c === 'mute') toggleMeetingMute();
    else if (c === 'brain') {
      if (isAdmin()) brainHub?.open?.('soul');
      else modals?.showToast?.('仅 CS 管理员可打开大脑中枢。', 'signal');
    } else if (c === 'settings') modals?.openSettings?.('display');
    else if (c === 'badge') modals?.openSettings?.('badge');
    else if (c === 'wall') window.location.href = getWallHref();
    else if (c === 'sim') api?.forceSimulated?.(api?.getMode?.() !== 'simulated');
  },
  onToast(msg, tone) {
    modals?.showToast?.(msg, tone);
  },
  onLog: appendSystemLog,
});

dialogue.setAutoSpeak(Boolean(telemetryVox?.getAutoSpeak?.()));

// 10. Mount Right Wing (4-Tab Ops Rail)
opsRail = createOpsRail(opsRoot, {
  api,
  themeStore,
  onOpenAuth(opts) {
    modals?.openAuth?.(opts);
  },
  onOpenSettings(tab) {
    modals?.openSettings?.(tab || 'display');
  },
  onOpenBrainHub(tab) {
    if (isAdmin()) brainHub?.open?.(tab || 'soul');
    else modals?.showToast?.('仅 CS 管理员可打开大脑中枢。', 'signal');
  },
  onDigitalTwin(gesture) {
    stage?.triggerDigitalTwin?.(gesture);
  },
  onToast(msg, tone) {
    modals?.showToast?.(msg, tone);
  },
  onLog: appendSystemLog,
});

// 10b. Mount Independent Multi-Card Floating Optical Projection Bay (Media / Image / Dossier / 3D Wireframes)
opticalBay = createOpticalBay(null, {
  anchorBtn: bayBtn,
  telemetryVox,
  onSendPrompt(text) {
    if (text) void dialogue?.submitText?.(text);
  },
  onToast(msg, tone) {
    modals?.showToast?.(msg, tone);
  },
  onLog: appendSystemLog,
});

// 11. Cinema Right-Flank 8-Sector Radial Matrix + TH/RX/CH Bulletins + Draggable B Dialogue
function renderCinemaRadialCaption(sec, idx, meta = {}) {
  if (!sec) return;
  const linked = Array.isArray(meta.linkedSectors) && meta.linkedSectors.length > 1 ? meta.linkedSectors : null;
  if (cinemaRadialIdEl) {
    cinemaRadialIdEl.textContent = linked
      ? `LINK ×${linked.length} · ${linked.map((s) => s.code).join('+')}`
      : `${String(idx + 1).padStart(2, '0')} · ${sec.code}${meta.mode === 'PIN' ? ' [PIN]' : meta.mode === 'PATROL' ? ' · 巡检' : ''}`;
  }
  if (cinemaRadialDetailEl) {
    cinemaRadialDetailEl.textContent = linked
      ? `多联协同 · ${linked.map((s) => `${s.label}(${s.load}%)`).join(' + ')}`
      : `${sec.label} · ${sec.detail || 'READY'} (${sec.load}%)`;
  }
}

function syncCinemaRadial() {
  if (!cinemaRadial) return;
  const phase = computePhase();
  const sectors = buildMossSectorData(latestReadinessSnap, latestDeviceSnap, phase);
  cinemaRadial.update(sectors);
  cinemaRadial.setPhase(phase);
  const st = cinemaRadial.getFocusState?.();
  const idx = st?.primary ?? 0;
  renderCinemaRadialCaption(sectors[idx] || sectors[0], idx, {
    mode: st?.mode,
    linkedSectors: (st?.linked || []).map((i) => sectors[i]).filter(Boolean),
  });
}

if (cinemaBulletinsRoot) {
  cinemaBulletinsRoot.innerHTML = `
    <div class="we2-cinema-radial-box">
      <div class="we2-cinema-radial-head">
        <span>02 · 8-SECTOR MATRIX</span>
        <strong data-cin-rad-id>01 · LLM</strong>
      </div>
      <canvas class="we2-radial-canvas we2-radial-canvas--cinema" data-cin-rad-canvas aria-label="550W 主界面八扇区推力算力阵列"></canvas>
      <div class="we2-cinema-radial-foot" data-cin-rad-detail>核心大模型 · 巡检就绪，点击可钉选通道</div>
    </div>
    <div class="we2-cinema-bul-host" data-cin-bul-host></div>`;
  const cinRadCvs = cinemaBulletinsRoot.querySelector('[data-cin-rad-canvas]');
  cinemaRadialIdEl = cinemaBulletinsRoot.querySelector('[data-cin-rad-id]');
  cinemaRadialDetailEl = cinemaBulletinsRoot.querySelector('[data-cin-rad-detail]');
  const cinBulHost = cinemaBulletinsRoot.querySelector('[data-cin-bul-host]');
  cinemaRadial = createRadialSectorMatrix(cinRadCvs, {
    initialSelected: 0,
    autoPatrol: true,
    onSelect: (sec, idx, m) => renderCinemaRadialCaption(sec, idx, { mode: m?.pinned ? 'PIN' : 'PATROL' }),
    onFocusChange: (sec, idx, meta) => renderCinemaRadialCaption(sec, idx, meta),
  });
  syncCinemaRadial();
  cinemaBulletins = createBulletinStack(cinBulHost, {
    onReviewTurn() {
      if (getLayout() === 'cinema-stage') {
        const next = document.body.dataset.cinemaLog !== 'true';
        document.body.dataset.cinemaLog = String(next);
        const cinBtn = document.querySelector('[data-dlg-cinema-log]');
        if (cinBtn) {
          cinBtn.setAttribute('aria-pressed', String(next));
          cinBtn.textContent = next ? '▾ 收起字幕' : '▴ 展开历史';
        }
      }
      const stream = document.querySelector('[data-dlg-stream]');
      if (stream) stream.scrollTop = stream.scrollHeight;
    },
    onInspectReadiness() {
      if (getLayout() === 'cinema-stage') {
        document.body.dataset.drawerOpen = 'true';
        const tog = document.querySelector('[data-ops-drawer-toggle]');
        if (tog) { tog.textContent = '▴'; tog.setAttribute('aria-expanded', 'true'); }
        opsRail?.setActiveTab?.('brain', { openDrawer: true });
      } else {
        opsRail?.setActiveTab?.('brain');
      }
    },
  });
}

// 11B. Draggable Paradigm B Dialogue Console (Grab .we2-dlg__head, clamped inside #we2-main-grid, dblclick or button to reset)
(() => {
  const POS_KEY = 'moss.we2.cinemaDlgPos.v1';
  const mainGrid = document.getElementById('we2-main-grid');
  const handle = dialogueRoot?.querySelector('[data-dlg-drag-handle]');
  const resetBtn = dialogueRoot?.querySelector('[data-dlg-cinema-reset]');
  if (!mainGrid || !dialogueRoot || !handle) return;

  let savedPos = null;
  const clampPos = (x, y) => {
    const gr = mainGrid.getBoundingClientRect();
    const dr = dialogueRoot.getBoundingClientRect();
    const maxX = Math.max(8, gr.width - dr.width - 8);
    const maxY = Math.max(8, gr.height - dr.height - 8);
    return {
      x: Math.round(Math.max(8, Math.min(maxX, x))),
      y: Math.round(Math.max(8, Math.min(maxY, y))),
    };
  };

  const applyPos = (pos, persist = false) => {
    if (!pos || getLayout() !== 'cinema-stage') {
      dialogueRoot.dataset.cinemaDragged = 'false';
      dialogueRoot.style.removeProperty('--cinema-x');
      dialogueRoot.style.removeProperty('--cinema-y');
      if (resetBtn) resetBtn.hidden = true;
      return;
    }
    const c = clampPos(pos.x, pos.y);
    savedPos = c;
    dialogueRoot.dataset.cinemaDragged = 'true';
    dialogueRoot.style.setProperty('--cinema-x', `${c.x}px`);
    dialogueRoot.style.setProperty('--cinema-y', `${c.y}px`);
    if (resetBtn) resetBtn.hidden = false;
    if (persist) {
      try { localStorage.setItem(POS_KEY, JSON.stringify(c)); } catch { /* ignore */ }
    }
  };

  const resetPos = () => {
    savedPos = null;
    try { localStorage.removeItem(POS_KEY); } catch { /* ignore */ }
    applyPos(null, false);
  };

  try {
    const raw = localStorage.getItem(POS_KEY);
    if (raw) {
      const p = JSON.parse(raw);
      if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) savedPos = p;
    }
  } catch { /* ignore */ }

  let drag = null;
  handle.addEventListener('pointerdown', (ev) => {
    if (getLayout() !== 'cinema-stage' || ev.button !== 0) return;
    if (ev.target?.closest?.('button, a, input, select')) return;
    const gr = mainGrid.getBoundingClientRect();
    const dr = dialogueRoot.getBoundingClientRect();
    drag = {
      startX: ev.clientX,
      startY: ev.clientY,
      origX: dr.left - gr.left,
      origY: dr.top - gr.top,
      moved: false,
    };
    dialogueRoot.dataset.cinemaDragging = 'true';
    handle.setPointerCapture?.(ev.pointerId);
    ev.preventDefault();
  });

  handle.addEventListener('pointermove', (ev) => {
    if (!drag) return;
    const dx = ev.clientX - drag.startX;
    const dy = ev.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) < 4) return;
    drag.moved = true;
    applyPos({ x: drag.origX + dx, y: drag.origY + dy }, false);
  });

  const endDrag = () => {
    if (!drag) return;
    const didMove = drag.moved;
    drag = null;
    dialogueRoot.dataset.cinemaDragging = 'false';
    if (didMove && savedPos) {
      try { localStorage.setItem(POS_KEY, JSON.stringify(savedPos)); } catch { /* ignore */ }
    }
  };
  handle.addEventListener('pointerup', endDrag);
  handle.addEventListener('pointercancel', endDrag);
  handle.addEventListener('dblclick', (ev) => {
    if (getLayout() !== 'cinema-stage' || ev.target?.closest?.('button')) return;
    resetPos();
  });
  resetBtn?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    resetPos();
  });
  window.addEventListener('resize', () => {
    if (savedPos && getLayout() === 'cinema-stage') applyPos(savedPos, false);
  });
  onLayoutChange((layoutId) => {
    if (layoutId === 'cinema-stage' && savedPos) requestAnimationFrame(() => applyPos(savedPos, false));
    else applyPos(null, false);
  });
  if (getLayout() === 'cinema-stage' && savedPos) {
    requestAnimationFrame(() => applyPos(savedPos, false));
  }
})();

// 11B-2. Lateral Resize Handle for Right 5-Tab Wing (Uniform Fixed Default Width across OPS/BAY/BRAIN/CHATS/LOGS in BOTH A & B)
(() => {
  const KEY_A = 'moss.we2.rightWidthA.v1';
  const KEY_B = 'moss.we2.rightWidthB.v1';
  const mainGrid = document.getElementById('we2-main-grid');
  const leftRail = document.getElementById('we2-left-rail');
  const handle = opsRoot?.querySelector('[data-ops-resizer]');
  if (!mainGrid || !opsRoot || !handle) return;

  const loadWidth = (key) => {
    try {
      const n = Number(localStorage.getItem(key));
      return Number.isFinite(n) && n >= 280 && n <= 900 ? Math.round(n) : null;
    } catch {
      return null;
    }
  };
  let savedA = loadWidth(KEY_A);
  let savedB = loadWidth(KEY_B);

  const clampWidth = (layoutId, rawW) => {
    const vw = window.innerWidth || 1440;
    const minW = vw <= 1360 ? 280 : 320;
    if (layoutId === 'cinema-stage') {
      const maxW = Math.max(minW + 40, Math.min(820, Math.round(vw * 0.58)));
      return Math.round(Math.max(minW, Math.min(maxW, rawW)));
    }
    const gridW = mainGrid.getBoundingClientRect().width || vw;
    const leftW = leftRail ? leftRail.getBoundingClientRect().width : Math.min(520, vw * 0.25);
    const maxW = Math.max(minW + 40, Math.min(780, Math.round(gridW - leftW - 380)));
    return Math.round(Math.max(minW, Math.min(maxW, rawW)));
  };

  const applyWidth = (layoutId, w, persist = false) => {
    const varName = layoutId === 'cinema-stage' ? '--we2-right-b-w' : '--we2-right-a-w';
    const key = layoutId === 'cinema-stage' ? KEY_B : KEY_A;
    if (w == null) {
      document.documentElement.style.removeProperty(varName);
      if (layoutId === 'cinema-stage') savedB = null;
      else savedA = null;
      if (persist) {
        try { localStorage.removeItem(key); } catch { /* ignore */ }
      }
      return;
    }
    const clamped = clampWidth(layoutId, w);
    document.documentElement.style.setProperty(varName, `${clamped}px`);
    if (layoutId === 'cinema-stage') savedB = clamped;
    else savedA = clamped;
    if (persist) {
      try { localStorage.setItem(key, String(clamped)); } catch { /* ignore */ }
    }
  };

  if (savedA != null) applyWidth('tri-wing', savedA, false);
  if (savedB != null) applyWidth('cinema-stage', savedB, false);

  let resizeDrag = null;
  let resizeRaf = 0;
  handle.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0 || window.innerWidth <= 1024) return;
    const layoutId = getLayout();
    const rect = opsRoot.getBoundingClientRect();
    resizeDrag = { layoutId, startX: ev.clientX, origW: rect.width, moved: false };
    document.body.dataset.rightResizing = 'true';
    handle.setPointerCapture?.(ev.pointerId);
    ev.preventDefault();
  });

  handle.addEventListener('pointermove', (ev) => {
    if (!resizeDrag) return;
    const dx = resizeDrag.startX - ev.clientX;
    if (!resizeDrag.moved && Math.abs(dx) < 2) return;
    resizeDrag.moved = true;
    applyWidth(resizeDrag.layoutId, resizeDrag.origW + dx, false);
    if (!resizeRaf) {
      resizeRaf = requestAnimationFrame(() => {
        resizeRaf = 0;
        window.dispatchEvent(new Event('resize'));
      });
    }
  });

  const endResize = () => {
    if (!resizeDrag) return;
    const { layoutId, moved } = resizeDrag;
    resizeDrag = null;
    delete document.body.dataset.rightResizing;
    if (moved) {
      const cur = layoutId === 'cinema-stage' ? savedB : savedA;
      if (cur != null) applyWidth(layoutId, cur, true);
      window.dispatchEvent(new Event('resize'));
    }
  };
  handle.addEventListener('pointerup', endResize);
  handle.addEventListener('pointercancel', endResize);
  handle.addEventListener('dblclick', (ev) => {
    ev.preventDefault();
    applyWidth(getLayout(), null, true);
    window.dispatchEvent(new Event('resize'));
  });
  window.addEventListener('resize', () => {
    if (resizeDrag) return;
    if (savedA != null) applyWidth('tri-wing', savedA, false);
    if (savedB != null) applyWidth('cinema-stage', savedB, false);
  });
  onLayoutChange((layoutId) => {
    const val = layoutId === 'cinema-stage' ? savedB : savedA;
    if (val != null) requestAnimationFrame(() => applyWidth(layoutId, val, false));
  });
})();

// 11C. Wire Optical Bay quick screen-capture button
document.addEventListener('click', (ev) => {
  if (ev.target?.closest?.('[data-bi-capture]')) {
    void dialogue?.captureScreen?.();
  }
});

i18n.applyLocale(opsRoot);
i18n.onLocaleChange(() => {
  telemetryVox?.refreshLocale?.();
});
sceneBtns.forEach((btn) => {
  btn.addEventListener('click', () => setScene(btn.dataset.sceneBtn));
});
onSceneChange((sceneId) => syncSceneButtons(sceneId));
syncSceneButtons(getScene());

themeWe1Btn?.addEventListener('click', () => {
  switchToWe1();
});

layoutBtns.forEach((btn) => {
  btn.addEventListener('click', () => {
    setLayout(btn.dataset.layoutBtn);
    const meta = (themeStore.LAYOUTS || []).find((l) => l.id === btn.dataset.layoutBtn);
    if (meta) modals?.showToast?.(`已切换布局：${meta.label}`, 'focus');
  });
});
onLayoutChange((layoutId, meta) => syncLayoutButtons(layoutId, meta));
syncLayoutButtons(getLayout());

// Preserve open Settings dialog seamlessly when user switched into WE2 from WE1 Settings
try {
  const rawReopen = sessionStorage.getItem('moss.settings.reopen');
  if (rawReopen) {
    sessionStorage.removeItem('moss.settings.reopen');
    const parsed = JSON.parse(rawReopen);
    if (parsed && Date.now() - Number(parsed.ts || 0) < 15000) {
      modals?.openSettings?.(String(parsed.tab || 'display'));
    }
  }
} catch { /* ignore */ }

brandReplayBtn?.addEventListener('click', () => {
  modals?.openViewer?.({ kind: 'opening', title: '550W · MOSS 开机引导序列', url: '/conversation-assets/moss-opening.mp4' });
});
liveBtn?.addEventListener('click', () => { void voiceDuplex?.toggleLive?.(); });
muteBtn?.addEventListener('click', () => toggleMeetingMute());
langBtn?.addEventListener('click', () => {
  const next = i18n.getLocale() === 'en' ? 'zh-CN' : 'en';
  i18n.setLocale(next);
  telemetryVox?.refreshLocale?.();
  if (api?.getAuth?.()?.authorized) {
    void api?.saveUserPrefs?.({ locale: next }).catch(() => {});
  }
  modals?.showToast?.(i18n.t('toast.lang_switched'), 'focus');
});
badgeBtn?.addEventListener('click', () => badgeModal?.open?.({ mode: 'dual' }));
bayBtn?.addEventListener('click', () => {
  opticalBay?.toggleLauncher?.();
});
brainBtn?.addEventListener('click', () => {
  if (isAdmin()) brainHub?.open?.('soul');
});
authBtn?.addEventListener('click', () => modals?.openAuth?.({ switchMode: true }));
zenBtn?.addEventListener('click', () => setZen(!zenEnabled));
cmdkBtn?.addEventListener('click', () => modals?.openCmdk?.());
settingsBtn?.addEventListener('click', () => modals?.openSettings?.('display'));

pulseOpenBtn?.addEventListener('click', () => {
  if (isAdmin()) brainHub?.open?.('autonomy');
  else if (activePulseAlert) modals?.openViewer?.({ kind: 'document', title: activePulseAlert.title || 'PULSE', content: activePulseAlert.message || '' });
});
pulseAckBtn?.addEventListener('click', () => {
  const alertId = activePulseAlert?.id;
  showPulseStrip(null);
  if (alertId && isAdmin()) {
    void api?.ackProactiveAlert?.(alertId).catch(() => {});
  }
});

mobileTabs.forEach((btn) => {
  btn.addEventListener('click', () => setMobileView(btn.dataset.mobileTab));
});

// 12. Tauri v2 Native Desktop Bridge (zero side-effects in Web Browser)
function initDesktopBridge() {
  const internals = typeof window !== 'undefined' ? window.__TAURI_INTERNALS__ : null;
  if (!internals || typeof internals.invoke !== 'function') {
    if (winControlsEl) winControlsEl.hidden = true;
    return () => {};
  }
  if (shellEl?.dataset) shellEl.dataset.desktopShell = 'tauri';
  if (winControlsEl) winControlsEl.hidden = false;

  const invokeAction = (action) => internals.invoke('moss_window_action', { action }).catch(() => null);
  const syncState = (st) => {
    if (!st || typeof st.maximized !== 'boolean') return;
    if (winMaxBtn) {
      winMaxBtn.textContent = st.maximized ? '❐' : '□';
      winMaxBtn.setAttribute('aria-pressed', String(st.maximized));
    }
  };
  void internals.invoke('moss_window_state').then(syncState).catch(() => {});

  const onMin = () => void invokeAction('minimize');
  const onMax = () => void invokeAction('toggle_maximize');
  const onClose = () => void invokeAction('hide_to_tray');
  winMinBtn?.addEventListener('click', onMin);
  winMaxBtn?.addEventListener('click', onMax);
  winCloseBtn?.addEventListener('click', onClose);

  const onDrag = (ev) => {
    if (ev.button !== 0 || ev.detail !== 1) return;
    if (ev.target?.closest?.('button, a, input, select, textarea, [role="button"]')) return;
    void invokeAction('start_drag');
  };
  const onDbl = (ev) => {
    if (ev.target?.closest?.('button, a, input, select, textarea, [role="button"]')) return;
    void invokeAction('toggle_maximize');
  };
  mastheadEl?.setAttribute('data-tauri-drag-region', '');
  mastheadEl?.addEventListener('mousedown', onDrag);
  mastheadEl?.addEventListener('dblclick', onDbl);

  const onTray = (ev) => {
    const action = ev?.detail?.action ?? ev?.detail ?? ev?.payload?.action ?? ev?.payload;
    if (action === 'zen') setZen(!zenEnabled);
    else if (action === 'brain' && isAdmin()) brainHub?.open?.('soul');
    else if (action === 'settings') modals?.openSettings?.('display');
    else if (action === 'focus-input') dialogue?.focusInput?.();
  };
  window.addEventListener('moss-tray-action', onTray);

  return () => {
    winMinBtn?.removeEventListener('click', onMin);
    winMaxBtn?.removeEventListener('click', onMax);
    winCloseBtn?.removeEventListener('click', onClose);
    mastheadEl?.removeEventListener('mousedown', onDrag);
    mastheadEl?.removeEventListener('dblclick', onDbl);
    window.removeEventListener('moss-tray-action', onTray);
  };
}
const destroyDesktopBridge = initDesktopBridge();

// 13. Auth 401 & Speaker Sink Listeners
window.addEventListener('moss-auth-required', () => {
  modals?.openAuth?.({ required: true, reason: '需要输入 4 位 550W 授权码验证身份以接入控制链路。' });
});

window.addEventListener('moss-speaker-changed', (ev) => {
  const sinkId = ev?.detail?.effectiveSinkId ?? ev?.detail?.deviceId;
  telemetryVox?.setMediaSink?.(sinkId !== undefined ? String(sinkId || '') : undefined);
});

// 14. Global Freeze & Resize Listeners
document.documentElement.addEventListener('we2:freeze', () => {
  api?.setPaused?.(frozen());
  syncVisualFreeze();
});
window.addEventListener('resize', () => syncVisualFreeze());

// 15. Global Keyboard Shortcuts (Ctrl+K / Alt+Z / Alt+S / Ctrl+Shift+M / F)
window.addEventListener('keydown', (ev) => {
  const key = String(ev.key || '').toLowerCase();
  const inEditable = Boolean(ev.target?.closest?.('input, textarea, select, [contenteditable="true"]'));
  const anyDialogOpen = Boolean(document.querySelector('dialog[open]'));

  if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && !ev.shiftKey && key === 'k') {
    ev.preventDefault();
    modals?.openCmdk?.();
    return;
  }

  if ((ev.ctrlKey || ev.metaKey) && ev.shiftKey && !ev.altKey && key === 'm') {
    ev.preventDefault();
    toggleMeetingMute();
    return;
  }

  if (ev.altKey && !ev.ctrlKey && !ev.metaKey && key === 'z') {
    ev.preventDefault();
    setZen(!zenEnabled);
    return;
  }

  if (ev.altKey && !ev.ctrlKey && !ev.metaKey && key === 's') {
    ev.preventDefault();
    void dialogue?.captureScreenToComposer?.();
    return;
  }

  if (ev.altKey && !ev.ctrlKey && !ev.metaKey && key === 'g') {
    ev.preventDefault();
    const next = !stage?.isGestureEnabled?.();
    void stage?.setGestureEnabled?.(next);
    modals?.syncSettingsControls?.({ gestures: next });
    return;
  }

  if (ev.altKey && !ev.ctrlKey && !ev.metaKey && !ev.shiftKey && !inEditable && !anyDialogOpen) {
    if (key === '1') {
      ev.preventDefault();
      switchToWe1({ preserveSettings: false });
      return;
    }
    if (key === '2' || key === '3') {
      const idx = Number(key) - 2;
      const target = (themeStore.LAYOUTS || [])[idx];
      if (target) {
        ev.preventDefault();
        setLayout(target.id);
        modals?.showToast?.(`已切换布局：${target.label}`, 'focus');
        return;
      }
    }
  }

  if (!inEditable && !anyDialogOpen && key === 'escape' && getLayout() === 'cinema-stage') {
    if (document.body.dataset.drawerOpen === 'true') {
      ev.preventDefault();
      document.body.dataset.drawerOpen = 'false';
      const tog = document.querySelector('[data-ops-drawer-toggle]');
      if (tog) { tog.textContent = '▾'; tog.setAttribute('aria-expanded', 'false'); }
      opsRail?.setActiveTab?.('ops', { openDrawer: false });
      return;
    }
    if (document.body.dataset.cinemaLog === 'true') {
      ev.preventDefault();
      document.body.dataset.cinemaLog = 'false';
      const cinBtn = document.querySelector('[data-dlg-cinema-log]');
      if (cinBtn) { cinBtn.setAttribute('aria-pressed', 'false'); cinBtn.textContent = '▴ 展开历史'; }
      return;
    }
  }

  if (!inEditable && !anyDialogOpen && !ev.ctrlKey && !ev.metaKey && !ev.altKey && key === 'f') {
    ev.preventDefault();
    setFrozen(!frozen());
    api?.setPaused?.(frozen());
    syncVisualFreeze();
  }
});

// 16. Clean Teardown on pagehide
window.addEventListener('pagehide', () => {
  if (chronoRaf) { cancelAnimationFrame(chronoRaf); chronoRaf = 0; }
  if (txBurstTimer) clearTimeout(txBurstTimer);
  if (rxBurstTimer) clearTimeout(rxBurstTimer);
  api?.unsubscribeLogs?.();
  voiceDuplex?.destroy?.();
  telemetryVox?.destroy?.();
  stage?.destroy?.();
  dialogue?.destroy?.();
  opticalBay?.destroy?.();
  opsRail?.destroy?.();
  brainHub?.destroy?.();
  badgeModal?.destroy?.();
  modals?.destroy?.();
  we2Motion?.destroy?.();
  destroyDesktopBridge();
});

// 17. Pre-unlock WebAudio on first user gesture so async SSE TTS replies always play audibly
const unlockAudioOnce = () => { telemetryVox?.prepareOutput?.(); };
window.addEventListener('pointerdown', unlockAudioOnce, { passive: true });
window.addEventListener('keydown', unlockAudioOnce, { passive: true });

// 18. Register Service Worker (Cache-First 41MB 3D GLB & 128KB Contour Binary + WebPush)
if ('serviceWorker' in navigator && !new URLSearchParams(location.search).has('sim')) {
  void navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {});
}

// 19. Start Live / Simulated Feed (GEO weather triggers once onLink enters live/simulated)
we2Motion = createWe2Motion();
syncVoiceControlPills();
syncVisualFreeze();
api.start();
