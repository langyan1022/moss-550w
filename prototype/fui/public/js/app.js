// MOSS 550W Console Main Orchestrator.
import { createAppShortcuts } from './app-shortcuts.js';
import { createMossApi } from './api.js';
import { createAuthPrefsController } from './auth-prefs.js';
import { createBadgeController } from './badge.js';
import { createBenBenController } from './benben.js';
import { createBrainDeckController } from './brain-deck.js';
import { createCityPickerController } from './city-picker.js';
import { createCmdkPaletteController, createTacticalModeController } from './cmdk-palette.js';
import { createCommsDrawerController } from './comms-drawer.js';
import { createDesktopBridge } from './desktop-bridge.js';
import { createSettingsController } from './console-settings.js';
import { createDialogueController } from './dialogue.js';
import { createHandGestureController } from './gestures.js';
import { createHudPopupsController } from './hud-popups.js';
import { getLocale, initialLocale, onLocaleChange, setLocale } from './i18n.js';
import { createMcpElicitationsController } from './mcp-elicitations.js';
import { createMiniMossController } from './mini-moss.js';
import { createModalsController } from './modals.js';
import { initOpening } from './opening.js';
import { initLeftRailOrder } from './rail-order.js';
import { createStageController } from './stage.js';
import { createStageOpsHudController } from './stage-ops-hud.js';
import { createStageThinkMatrix } from './stage-think-matrix.js';
import { createStatusDeckController } from './status-deck.js';
import { createTelemetryController } from './telemetry.js';
import { createVoiceCoordinator } from './voice-coordinator.js';
import { createWeatherSubmissions, getDelegatedJob } from './weather-submission.js';
import '/static/agent-transport.js';

let lastSleepTurnId = '';
let modeArmedSleep = false;
let lastNotifiedTurnId = '';
let pendingDelegated = new Set();
const weatherSubmissions = createWeatherSubmissions();
let authPrefs = null;
let commsDrawer = null;
let railLayout = null;
let appShortcuts = null;
let ipCityLocation = null, ipCityRequest = null;

// Status strip, deck & stage elements
const modelBadgeEl = document.getElementById('strip-model');
const deckHistoryCount = document.getElementById('deck-history-count');
const deckMemoryCount = document.getElementById('deck-memory-count');
const tagPersCodeEl = document.getElementById('tag-pers-code');
const tagTurnCodeEl = document.getElementById('tag-turn-code');
const gestureStageBtn = document.getElementById('stage-gesture-btn');
const brainStripBtn = document.getElementById('strip-brain-btn');
const zenStripBtn = document.getElementById('strip-zen-btn');
const stageZenBar = document.getElementById('stage-zen-bar');

const subEls = {
  link:  { row: document.getElementById('sub-link'),  chip: document.getElementById('sub-link-chip'),  val: document.getElementById('sub-link-val')  },
  scene: { row: document.getElementById('sub-scene'), chip: document.getElementById('sub-scene-chip'), val: document.getElementById('sub-scene-val') },
  auth:  { row: document.getElementById('sub-auth'),  chip: document.getElementById('sub-auth-chip'),  val: document.getElementById('sub-auth-val')  },
  core:  { row: document.getElementById('sub-core'),  chip: document.getElementById('sub-core-chip'),  val: document.getElementById('sub-core-val')  },
  voice: { row: document.getElementById('sub-voice'), chip: document.getElementById('sub-voice-chip'), val: document.getElementById('sub-voice-val') },
  hud:   { row: document.getElementById('sub-hud'),   chip: document.getElementById('sub-hud-chip'),   val: document.getElementById('sub-hud-val')   },
  rem:   { row: document.getElementById('sub-rem'),   chip: document.getElementById('sub-rem-chip'),   val: document.getElementById('sub-rem-val')   },
};
let lastTurnCount = 0;
let lastReminderCount = 0;
let miniMoss = null;
let gestures = null;
let benben = null;
let controllersReady = false;

let currentLink = { mode: 'connecting', online: false, beatId: 'nominal' };
let currentModelName = 'DEEPSEEK';
let latestModels = null;
let lastStateWorking = false;

function syncPersonalityTag(state) {
  if (!tagPersCodeEl) return;
  const pList = state?.personalities || [];
  const pActive = pList.find((item) => item.id === state?.personality_id) || pList[0];
  if (pActive) {
    tagPersCodeEl.textContent = getLocale().startsWith('zh') ? pActive.label : (pActive.label_en || pActive.label);
  }
}

const statusDeck = createStatusDeckController({
  els: {
    liveEl: document.getElementById('strip-live'),
    liveWordEl: document.getElementById('strip-live-word'),
    clockEl: document.getElementById('strip-clock'),
    stageChronoTimeEl: document.getElementById('stage-chrono-time'),
    stageUptimeEl: document.getElementById('stage-uptime'),
    simBadgeEl: document.getElementById('strip-sim-badge'),
    pauseBtn: document.getElementById('strip-pause'),
    badgeStripBtn: document.getElementById('strip-badge-btn'),
    settingsBtn: document.getElementById('strip-settings'),
    fullscreenBtn: document.getElementById('strip-fullscreen'),
    brandReplayBtn: document.getElementById('strip-brand'),
    modeTtsBtn: document.getElementById('mode-tts'),
    modeTtsOff: document.getElementById('mode-tts-off'),
    modeTtsOn: document.getElementById('mode-tts-on'),
    modeTtsVal: document.getElementById('mode-tts-val'),
    modeHudBtn: document.getElementById('mode-hud'),
    modeHudManual: document.getElementById('mode-hud-manual'),
    modeHudAuto: document.getElementById('mode-hud-auto'),
    modeHudVal: document.getElementById('mode-hud-val'),
    modeCoreBtn: document.getElementById('mode-core'),
    modeCoreLink: document.getElementById('mode-core-link'),
    modeCoreVal: document.getElementById('mode-core-val'),
    authorityLinkBadge: document.getElementById('authority-link-badge'),
    tagLinkEl: document.getElementById('tag-link'),
    tagLinkChipEl: document.getElementById('tag-link-chip'),
    tagMicEl: document.getElementById('tag-mic'),
    tagMicChipEl: document.getElementById('tag-mic-chip'),
    tagTtsEl: document.getElementById('tag-tts'),
    tagTtsChipEl: document.getElementById('tag-tts-chip'),
    tagHudEl: document.getElementById('tag-hud'),
    tagHudChipEl: document.getElementById('tag-hud-chip'),
    tagCoreCodeEl: document.getElementById('tag-core-code'),
    tagPersCodeEl,
    setTtsEl: document.getElementById('set-tts'),
    subReadyCountEl: document.getElementById('sub-ready-count'),
    bannerEl: document.getElementById('alert-banner'),
    bannerBadgeEl: document.getElementById('banner-badge'),
    bannerTitleEl: document.getElementById('banner-title'),
    bannerDetailEl: document.getElementById('banner-detail'),
    bannerTimeEl: document.getElementById('banner-time'),
    bannerAckBtn: document.getElementById('banner-ack'),
    bannerRetryBtn: document.getElementById('banner-retry'),
    footerLinkEl: document.getElementById('footer-link'),
    footerBeatEl: document.getElementById('footer-beat'),
  },
  subEls,
  getLink: () => currentLink,
  getMode: () => api.getMode(),
  getBeat: () => api.getBeat(),
  isPaused: () => api.isPaused(),
  getModelName: () => currentModelName,
  getMicActive: () => voiceCoord.isMicActive(),
  getSpeaking: () => voiceCoord.isSpeaking(),
  getWorking: () => lastStateWorking,
  getReminderCount: () => lastReminderCount,
  getTtsEnabled: () => voiceCoord.getTtsEnabled(),
  getHudAutoEnabled: () => hudPopups.isAutoPopEnabled(),
  getHudCardCount: () => hudPopups.getCardCount(),
  getStageStatus: () => stage.getStatus(),
  getBadgeConfig: () => badge.getConfig(),
  getDevice: () => telemetry.getDevice(),
  getHardwareSeverity: () => telemetry.getHardwareSeverity(),
  isReady: () => controllersReady,
  onSyncMossMuted: (muted) => telemetry.setMossMuted(muted),
  onUpdateStagePhase: (phase, meta) => stage.updatePhase(phase, meta),
  onUpdateMiniMossPhase: (phase, lvl) => miniMoss?.setPhase(phase, lvl),
  onUpdateAudioChannel: (ch, data) => telemetry.updateAudioChannel(ch, data),
  onSetCaption: (text) => stage.setCaption(text),
  onToggleTts: () => voiceCoord.toggleTts(),
  onToggleHudAuto: () => hudPopups.setAutoPopEnabled(!hudPopups.isAutoPopEnabled()),
  onOpenSettings: (tab) => { modals.open('settings', tab ? { tab } : undefined); if (!tab && authPrefs?.isAdmin()) void authPrefs.refreshUsersList(); },
  onReconnect: () => api.reconnect(),
  onCycleOrEnableScene: () => (stage.getStatus().sceneActive ? stage.cycleCamera() : stage.setSceneEnabled(true)),
  onOpenBadge: () => badge.open({ mode: 'dual' }),
  onOpenReminders: () => telemetry.setDockTab('reminders'),
  onToggleFreeze: () => appShortcuts?.toggleFreeze(),
  onAckAlert: () => telemetry.addLog({ time: Date.now(), source: 'OP-01', text: 'Alert acknowledged', level: 'info' }),
  onReplayOpening: () => opening.start(true),
});

const mcpElicitations = createMcpElicitationsController({
  rackEl: document.getElementById('comms-elicit-rack'),
  isVisitor: () => document.body?.dataset?.authRole === 'C',
  onMarkUnread: () => {
    if (commsDrawer && !commsDrawer.isOpen()) commsDrawer.markUnread();
  },
  onAddLog: (entry) => telemetry.addLog(entry),
});

const tacticalModes = createTacticalModeController({
  btnEl: document.getElementById('strip-tactical-mode'),
  codeEl: document.getElementById('strip-tactical-mode-code'),
  getMode: () => api.getMode(),
  isAdmin: () => Boolean(authPrefs?.isAdmin()),
  onSelectPersonality: (id) => void api.postAction('select-personality', { id }).catch(() => {}),
  onSetSleepTimer: (minutes) => { const mins = Number(minutes) || 0; if (mins > 0) { modeArmedSleep = true; hudPopups.setSleepTimer(mins); } else if (modeArmedSleep) { modeArmedSleep = false; hudPopups.setSleepTimer(0); } },
  onRefreshBrain: () => void brainDeck.refresh(),
  onAddLog: (entry) => telemetry.addLog(entry),
  onError: reportFailure,
});

/* ── Instantiate Subsystems ── */
const opening = initOpening({
  onFinish(meta) {
    if (authPrefs?.maybePromptAfterOpening()) return;
    if (meta?.wasVisible && badge.isShowAfterOpening()) badge.open({ mode: 'dual' });
  },
});

const stage = createStageController({
  onPose(pose) {
    miniMoss?.updatePose(pose);
  },
  onStatusChange() {
    gestures?.refresh();
    if (controllersReady) {
      miniMoss?.setPreset(stage.getStatus().cameraId);
      statusDeck.syncSubsystemChipRows();
    }
  },
});

const stageOpsHud = createStageOpsHudController({
  containerEl: document.getElementById('stage-ops-hud'),
  onCancelDelegated: (turn) => appShortcuts.cancelDelegatedTurn(turn).catch(reportFailure),
  onLocateTurn: (turnId, chatId) => void appShortcuts.locateTurnInChat(turnId, chatId),
  onStopVoice: () => voiceCoord.stopSpeech(),
  onToggleLive: () => { void voiceCoord.toggleRealtimeLive(); },
});

const stageThinkMatrix = createStageThinkMatrix({
  containerEl: document.getElementById('stage-think-matrix'),
  layerEl: document.getElementById('stage-canvas-wrap'),
  headEl: document.getElementById('stage-think-head'),
  canvasEl: document.getElementById('stage-think-canvas'),
  phaseEl: document.getElementById('stage-think-phase'),
  elapsedEl: document.getElementById('stage-think-elapsed'),
  metaEl: document.getElementById('stage-think-meta'),
  styleBtn: document.getElementById('stage-think-style'),
  closeBtn: document.getElementById('stage-think-close'),
});

miniMoss = createMiniMossController({
  onCycleCamera() { stage.cycleCamera(); },
});

gestures = createHandGestureController({
  toggle: document.getElementById('set-gesture'),
  stageButton: document.getElementById('stage-gesture-btn'),
  camButton: document.getElementById('rail-cam-gesture'),
  status: document.getElementById('set-gesture-status'),
  video: document.getElementById('gesture-video'),
  hudEl: document.getElementById('stage-gesture-hud'),
  overlayCanvas: document.getElementById('gesture-overlay'),
  badgeEl: document.getElementById('stage-gesture-badge'),
  noticeEl: document.getElementById('stage-gesture-notice'),
  stopButton: document.getElementById('stage-gesture-stop'),
  stage,
  canvas: document.getElementById('moss-model'),
  acquireStream: () => miniMoss?.getCameraStream?.(),
});

const badge = createBadgeController({
  deferLocalCache: true,
  onSpeakGreeting: (speech) => voiceCoord.speakBadgeGreeting(speech),
  onVerified(cfg, code) {
    telemetry.addLog({
      time: Date.now(),
      source: 'AUTH',
      text: `ID VERIFIED · IDL.${cfg.idCode} ${cfg.name} (${cfg.clearance}) [${code}]`,
      level: 'ok',
    });
  },
  onOpenSettings() { modals.open('settings', { tab: 'badge' }); },
  onChange() {
    statusDeck.syncSubsystemChipRows();
    if (!controllersReady || !authPrefs) return;
    const cfg = badge.getConfig();
    if (!authPrefs.isAdmin()) cfg.clearance = 'C';
    authPrefs.savePrefs({ badge: cfg });
  },
});

const api = createMossApi({
  onState(state, meta = {}) {
    weatherSubmissions.observe(state);
    currentModelName = state.model || state.model_id || 'MOSS';
    if (modelBadgeEl) modelBadgeEl.textContent = currentModelName.toUpperCase();
    lastStateWorking = (state.turns || []).some((tr) => tr.status === 'thinking' || tr.status === 'saving');

    if (deckHistoryCount) deckHistoryCount.textContent = String((state.chats || []).length).padStart(2, '0');
    if (deckMemoryCount) deckMemoryCount.textContent = String((state.memories || []).length).padStart(2, '0');
    lastTurnCount = (state.turns || []).length;
    lastReminderCount = (state.timers || []).filter((tm) => !tm.dismissed).length;
    if (tagTurnCodeEl) tagTurnCodeEl.textContent = String(lastTurnCount).padStart(2, '0');

    dialogue.renderState(state);
    const activeThink = [...(state.turns || [])].reverse().find((tr) => tr?.status === 'thinking');
    const ts = activeThink?.thinking_stage;
    const rawThink = state.live_ops?.thinking || (activeThink ? {
      turn_id: activeThink.id, phase: ts?.phase || 'perceive', started_at: ts?.started_at || activeThink.created_at,
      route: ts?.route || '', model: ts?.model || currentModelName, active_tools: ts?.active_tools || [],
      memory_hits: ts?.memory_hits || 0, detail: ts?.detail || '',
    } : null);
    const liveTools = Array.isArray(state.live_ops?.active_tools) ? state.live_ops.active_tools : [];
    let thinkPayload = rawThink;
    if (rawThink && liveTools.length) {
      const seen = new Set(liveTools.map((x) => (typeof x === 'string' ? x : (x?.name || x?.label || ''))).filter(Boolean));
      const extra = (Array.isArray(rawThink.active_tools) ? rawThink.active_tools : []).filter((x) => {
        const k = typeof x === 'string' ? x : (x?.name || x?.label || '');
        return k && !seen.has(k);
      });
      thinkPayload = { ...rawThink, active_tools: [...liveTools, ...extra] };
    }
    stageOpsHud.setThinkingActive?.(Boolean(thinkPayload));
    stageOpsHud.update(state.live_ops || null);
    stageThinkMatrix.update(thinkPayload);
    stage.updateLiveOps(state.live_ops || null);
    mcpElicitations.render(state.mcp_elicitations || [], state.mcp_tasks || []);
    telemetry.renderReminders(state.timers || []);
    modals.renderHistory(state);
    modals.renderMemories(state);
    modals.renderPersonalities(state);
    modals.syncSelectedModel(state.model_id);
    syncPersonalityTag(state);

    // v5.5: Arm music sleep timer & unread indicator when new turn arrives
    const newestTurn = (state.turns || []).at(-1);
    if (newestTurn?.sleep_timer && newestTurn.id !== lastSleepTurnId) {
      lastSleepTurnId = newestTurn.id;
      modeArmedSleep = false;
      hudPopups.setSleepTimer(newestTurn.sleep_timer.minutes);
    }
    if (newestTurn?.status === 'replied' && newestTurn.id !== lastNotifiedTurnId) {
      lastNotifiedTurnId = newestTurn.id;
      if (commsDrawer && !commsDrawer.isOpen()) commsDrawer.markUnread();
    }
    const delegatedTurns = (state.turns || []).filter((turn) => Boolean(getDelegatedJob(turn)));
    const lateReceipt = delegatedTurns.some((turn) => {
      const job = getDelegatedJob(turn);
      return turn !== newestTurn && pendingDelegated.has(turn.id) && ['completed', 'failed'].includes(job.status);
    });
    if (lateReceipt && !meta.initial && commsDrawer && !commsDrawer.isOpen()) commsDrawer.markUnread();
    pendingDelegated = new Set(delegatedTurns.filter((turn) => getDelegatedJob(turn).status === 'pending').map((turn) => turn.id));

    // Sync latest media queue & weather coordinates from conversation turns
    const lastMediaTurn = [...(state.turns || [])].reverse().find((tr) => tr.media?.items?.length || tr.media?.selected);
    telemetry.renderMediaQueue({
      turnId: lastMediaTurn?.id,
      chatId: lastMediaTurn?.chat_id,
      items: lastMediaTurn?.media.items || [],
      selectedId: lastMediaTurn?.media.selected?.media_id,
    });
    const lastTurn = (state.turns || []).at(-1);
    if (!telemetry.isManualCityLocked() && lastTurn?.weather && Number.isFinite(lastTurn.weather.latitude) && Number.isFinite(lastTurn.weather.longitude)) {
      telemetry.focusSite({
        lat: lastTurn.weather.latitude,
        lon: lastTurn.weather.longitude,
        id: 'WTH-01',
        customLabel: lastTurn.weather.city || null,
        labelKey: 'geo.query_site',
        weather: lastTurn.weather,
        fetchWeather: false,
      });
    }

    hudPopups.observeState(state, {
      initial: Boolean(meta.initial),
      beatId: api.getMode() === 'simulated' ? api.getBeat()?.id : null,
    });
    if (state.voice_backend) voiceCoord.syncBackendFromState(state.voice_backend);
    voiceCoord.observeState(state, meta);
    const latestTurn = (state.turns || []).at(-1) || null;
    const latestReplied = [...(state.turns || [])].reverse().find((tr) => tr?.status === 'replied' || tr?.emotion?.id) || null;
    voiceCoord.setActiveEmotion?.(latestReplied?.emotion || null);
    stage?.setEmotionResonance?.(latestReplied?.emotion || null);
    const latestTs = latestTurn?.replied_at ? Date.parse(latestTurn.replied_at) : latestTurn?.created_at ? Date.parse(latestTurn.created_at) : 0;
    benben?.updateContext({
      thinking: lastStateWorking, mediaPlaying: hudPopups.hasPlayingMedia(),
      turnError: latestTurn?.status === 'error', pendingApproval: latestTurn?.status === 'pending',
      lastUserText: latestTurn?.user || '', lastReplyText: latestTurn?.reply || '',
      lastTurnAt: Number.isFinite(latestTs) ? latestTs : 0, lastTools: latestTurn?.holo_tools || [],
      emotionMood: latestReplied?.emotion?.benben_mood || '', emotionTag: latestReplied?.emotion || null,
    });
    statusDeck.syncAuthorityDeck();
    statusDeck.updateBannerAndStage();
  },
  onDevice(device, meta = {}) {
    telemetry.renderDevice(device, { ...meta, live: api.getMode() === 'live' });
    hudPopups.updateDevice?.(device, meta);
    benben?.updateContext({ hwSeverity: telemetry.getHardwareSeverity(), mediaPlaying: hudPopups.hasPlayingMedia() });
    statusDeck.updateBannerAndStage();
  },
  onModels(body) {
    latestModels = body;
    modals.renderModels(body);
  },
  onLink(info) {
    const wasLive = currentLink.mode === 'live' && currentLink.online;
    currentLink = info;
    document.body.dataset.backend = info.mode;
    telemetry.syncBackendMode(info.mode === 'live' && info.online ? 'live' : info.mode);
    voiceCoord.onLinkChange(info, wasLive);
    statusDeck.updateStripLink();
    statusDeck.updateBannerAndStage();
    if (info.mode === 'live' && info.online && !wasLive) {
      void loadLiveLocation();
      void tacticalModes.refresh();
      if (document.body.dataset.authRole === 'CS') void telemetry.refreshLogSource?.();
    }
  },
  onLog(entry) { telemetry.addLog(entry); },
  onBeat() {
    statusDeck.resetBannerAck();
    statusDeck.updateBannerAndStage();
  },
  onWakeOffer(ticket) { void voiceCoord.acceptWake(ticket); },
  onError(msg) { dialogue.showError(msg); },
});

const telemetry = createTelemetryController({
  fetchLocalWeather: (lat, lon, city) => api.fetchLocalWeather(lat, lon, city),
  onOpenOverview: () => hudPopups.openHostStatus(),
  onOpenForecast: (data, label) => hudPopups.openCurrentForecast(data, label),
  onOpenCityPicker() {
    modals.open('settings', { tab: 'location' });
    cityPicker.scrollIntoView();
  },
  onDismissTimer: (id) => api.dismissTimer(id).catch(reportFailure),
  onOpenTimerSource: (item) => { void appShortcuts.locateTurnInChat(item.turn_id, item.chat_id); },
  async onSelectMedia({ chatId, turnId, item, index }) {
    const state = await selectMedia({ chatId, turnId, item, index });
    if (state) hudPopups.openByType('media');
  },
  onGetLogSource: () => api.getRuntimeLogSource(),
});

const cityPicker = createCityPickerController({
  onSelectManualCity(city) {
    telemetry.setManualCity(city, { fetchWeather: true });
    telemetry.addLog({
      time: Date.now(),
      source: 'GEO',
      text: `CITY LOCKED · ${city.name} (${city.region}) [${city.lat.toFixed(2)}, ${city.lon.toFixed(2)}]`,
      level: 'ok',
    });
  },
  onRestoreAuto() {
    telemetry.clearManualCity();
    if (api.getMode() === 'live') void loadLiveLocation();
    telemetry.addLog({
      time: Date.now(),
      source: 'GEO',
      text: 'CITY LOCK RELEASED · AUTO GEOLOCATION ACTIVE',
      level: 'info',
    });
  },
});

const hudPopups = createHudPopupsController({
  stage,
  telemetry,
  isTtsEnabled: () => voiceCoord.getTtsEnabled(),
  onSelectMedia: selectMedia,
  onMediaEvent(payload) {
    if (api.getMode() === 'live') return api.postAction('media-event', payload).catch(reportFailure);
  },
  onMediaLyricSync: (meta) => stage.setMusicLyric(meta),
  onManualSleepTimer: () => { modeArmedSleep = false; },
  onTransportResult: (payload) => api.postAction('transport-result', payload).catch(reportFailure),
  onApprove: (turnId) => api.postAction('approve', { turn_id: turnId }),
  onCancel: (turnId) => api.postAction('cancel', { turn_id: turnId }),
  onOpenLocalStatusModal: (turn) => modals.openLocalStatus(turn),
  onOpenForecastModal: (w, label) => modals.openForecast(w, label),
  onOpenPopout: () => telemetry.openStatusPopout(),
  onSendFollowUp: (text) => dialogue.fillComposer(text, { submit: true }),
  async onContextSubmit({ turn, kind, excerpt, question, incoming, goal, requestId, image, modelId }) {
    if (!turn?.id || api.getState().chat_id !== turn.chat_id) return false;
    voiceCoord.prepareOutput();
    const chat_id = turn.chat_id;
    try {
      if (kind === 'reply') return await api.postAction('message', {
        text: `帮我回复：“${incoming}”`, chat_id, reply_context_turn: turn.id,
        reply_context_goal: goal || '', reply_context_request_id: requestId,
      });
      if (kind === 'question') return await api.postAction('message', {
        text: question, chat_id, window_context: { turn_id: turn.id, excerpt, model_id: modelId },
      });
      if (kind === 'image') return await api.postAction('context/image-question', {
        text: question, chat_id, turn_id: turn.id, image, model_id: modelId,
      });
    } catch (error) { reportFailure(error); }
    return false;
  },
  onDismissTimer: (id) => api.dismissTimer(id).catch(reportFailure),
  onLocateTurn: (turnId) => dialogue.scrollToTurn(turnId),
  onAutoModeChange: () => statusDeck.syncAuthorityDeck(),
});

const voiceCoord = createVoiceCoordinator({
  els: {
    badgeGreetingLineEl: document.getElementById('badge-greeting-line'),
    badgeSpeakBtnEl: document.getElementById('set-badge-speak-btn'),
    roomSlider: document.getElementById('set-voice-room'),
    roomValue: document.getElementById('set-voice-room-value'),
    roomPreview: document.getElementById('set-voice-room-preview'),
    roomStatus: document.getElementById('set-voice-room-status'),
    roomResetBtn: document.getElementById('set-voice-room-reset'),
    settingsDialog: document.getElementById('dlg-settings'),
    muteStripBtn: document.getElementById('strip-mute'),
    stageZenMicBtn: document.getElementById('stage-zen-mic'),
    voiceLiveBtn: document.getElementById('voice-live-btn'),
  },
  api,
  badge,
  stage,
  telemetry,
  hudPopups,
  opening,
  statusDeck,
  getDialogue: () => dialogue,
  getBenBen: () => benben,
  getAuthPrefs: () => authPrefs,
  isWorking: () => lastStateWorking,
  onVoiceTelemetry: (vox) => stageOpsHud.setVoiceTelemetry(vox),
  reportFailure,
});

function reportFailure(error) {
  dialogue.showError(error.message);
  return null;
}

async function selectMedia({ chatId, turnId, item, index }) {
  voiceCoord.prepareOutput();
  try {
    return await api.postAction('media-select', {
      chat_id: chatId, turn_id: turnId, media_id: item.media_id, index,
    });
  } catch (error) {
    return reportFailure(error);
  }
}

async function loadLiveLocation() {
  try {
    await cityPicker.loadCatalog();
    const city = cityPicker.getManualCity();
    if (city) return telemetry.setManualCity(city, { fetchWeather: true });
    if (telemetry.getBrowserLocation() || await locateIfAllowed()) return;
    const ipCity = ipCityLocation || await (ipCityRequest ||= api.fetchLocalCity());
    if (!ipCity || !Number.isFinite(ipCity.latitude) || !Number.isFinite(ipCity.longitude)) return;
    ipCityLocation = ipCity;
    if (cityPicker.getManualCity() || telemetry.getBrowserLocation()) return;
    telemetry.focusSite({ lat: ipCity.latitude, lon: ipCity.longitude, id: 'IP-01', labelKey: 'geo.ref_site', customLabel: ipCity.city, fetchWeather: true });
  } catch (error) { reportFailure(error); }
}

async function sendDialogueMessage(text, { playback = false } = {}) {
  const state = api.getState();
  const chatId = state.chat_id;
  const ticket = weatherSubmissions.ticket(state, text);
  if (!ticket) return true;
  const { requestId, id: delegateRequestId } = ticket;
  voiceCoord.userAction('message', { text, weatherRequestId: delegateRequestId }, state, { deferOutput: true, keepSpeech: playback });
  const player = () => hudPopups.player(chatId);
  const location = await locationForMessage(text, state);
  const sameView = () => api.getState().chat_id === chatId && api.getState().owner_code === state.owner_code;
  if (!sameView()) return false;
  const cancel = playback ? null : hudPopups.armAutoplay?.(chatId, text);
  const pending = hudPopups.holdPending?.(chatId);
  try {
    const next = await weatherSubmissions.send(ticket, api, (signal) => api.postAction('message', {
      text, chat_id: chatId || undefined, ...location,
      ...(chatId ? {
        background_delegate: true,
        delegate_request_id: delegateRequestId,
        background_weather: true,
        weather_request_id: delegateRequestId,
      } : {}),
      player: player().snapshot, queued_player: pending?.target, transport_request_id: requestId,
    }, { signal }));
    if (!next || !sameView()) return false;
    const settled = await window.mossTransport.apply(next, requestId, player, pending);
    if (settled !== next && sameView()) api.acceptState(settled);
  } catch (error) {
    cancel?.();
    throw error;
  }
}

const dialogue = createDialogueController({
  emoFilterEl: document.getElementById('dialogue-emo-filter'),
  onSendMessage: sendDialogueMessage,
  onMediaIntent(text) {
    const { snapshot } = hudPopups.player(api.getState().chat_id);
    if (snapshot.state === 'idle' && !/暂停|停止|继续|恢复|停一下|别放了/u.test(text)) {
      hudPopups.showPendingMedia(text);
    }
  },
  onApprove: (turnId, scope) => {
    voiceCoord.userAction('approve', { turn_id: turnId }, api.getState(), { deferOutput: true });
    return api.postAction('approve', { turn_id: turnId, ...scope });
  },
  onCancel: (turnId, scope) => {
    voiceCoord.userAction('cancel', { turn_id: turnId }, api.getState());
    return api.postAction('cancel', { turn_id: turnId, ...scope });
  },
  onCancelWeather: (turn) => appShortcuts.cancelDelegatedTurn(turn),
  onCancelDelegated: (turn) => appShortcuts.cancelDelegatedTurn(turn),
  async onReplaceReply({ turnId, chatId, text }) {
    voiceCoord.userAction('cancel', { turn_id: turnId }, api.getState());
    await api.postAction('cancel', { turn_id: turnId, chat_id: chatId, conversation_only: true });
    return sendDialogueMessage(text);
  },
  onStopSpeech: () => voiceCoord.stopSpeech(),
  onToggleMic: () => voiceCoord.toggleMic(),
  onInterrupt: () => voiceCoord.interruptOrCancel(),
  onOpenHud: (turn, type) => hudPopups.openForTurn(turn, type),
  onOpenJevHandoff: (payload) => modals.openJevHandoff(payload),
  onNewChat: () => {
    voiceCoord.userAction('new-chat', {}, api.getState());
    return api.postAction('new-chat', {}).catch(reportFailure);
  },
  onOpenModal: (name) => modals.open(name),
  onSpeakTurn: (turn) => voiceCoord.speakTurn(turn),
  onRetryTurn: (turn, opts = {}) => {
    if (!turn?.user) return;
    commsDrawer?.open();
    if (opts?.editFirst) {
      dialogue.fillComposer(turn.user, { submit: false });
      return;
    }
    void dialogue.submitText(turn.user);
  },
  async onSaveNoteTurn(turn) {
    if (!turn?.reply || document.body.dataset.authRole === 'C') return false;
    try {
      const resp = await fetch('/api/notes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: turn.reply.slice(0, 600), title: (turn.user || 'MOSS 摘录').slice(0, 40) }),
      });
      if (resp.ok) {
        telemetry.addLog({ time: Date.now(), source: 'NOTE', text: 'Saved reply to notes', level: 'ok' });
        return true;
      }
      return false;
    } catch { return false; }
  },
  async onAttachSubmit({ name, mime, data_b64, prompt }) {
    if (api.getMode() !== 'live') {
      const zh = (document.documentElement.lang || '').toLowerCase().startsWith('zh');
      throw new Error(zh ? '仿真演示模式下暂不支持上传附件。' : 'File upload is unavailable in simulated mode.');
    }
    commsDrawer?.open();
    const chatId = api.getState()?.chat_id;
    const resp = await fetch('/api/chat/attach', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, mime, data_b64, prompt, chat_id: chatId }),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
    if (data && typeof data === 'object' && Array.isArray(data.turns)) api.acceptState(data);
    return true;
  },
  onSlashCommand: (action) => appShortcuts.handleSlashCommand(action),
  onSuggestionClick: (prompt) => {
    if (!prompt) return false;
    commsDrawer?.open();
    return dialogue.submitText(prompt);
  },
});

async function locationForMessage(text, state) {
  if (api.getMode() !== 'live') return {};
  const city = cityPicker.getManualCity();
  if (city) return city.backendId ? { preferred_city_id: city.backendId }
    : { browser_location: { latitude: city.lat, longitude: city.lon } };
  const cached = telemetry.getBrowserLocation();
  if (!cached && ipCityLocation) return ipCityLocation.backend_id ? { preferred_city_id: ipCityLocation.backend_id } : { browser_location: { latitude: ipCityLocation.latitude, longitude: ipCityLocation.longitude } };
  const weather = /天气|天儿|气温|温度|下雨|下雪|降水|带伞|穿|冷不冷|热不热|几度|多少度/u;
  const here = /定位|位置|坐标|经纬度|城市|哪儿|哪里|去哪|附近|本地|当地|这里|这儿|我这[边里儿]|离.{0,12}多远/u;
  const previous = state.turns?.at(-1);
  const previousWeather = previous?.weather || previous?.holo_tools?.includes('get_weather') || /天气|气象|预报|城市/u.test((previous?.user || '') + (previous?.reply || ''));
  const needsFix = weather.test(text) || here.test(text) || (previousWeather && (/^[这那]?[早晚今明后][天天儿个早晚的]?(?:的)?(?:呢|怎么样)[？?。]?$/u.test(text) || /(?:再|重)(?:试|查|看|来|问)|重试|重新查|试一下|试试/u.test(text)));
  const position = cached || (needsFix ? await locateIfAllowed() : null);
  if (position) {
    const precision = needsFix ? 100 : 10;
    return { browser_location: { latitude: Math.round(position.latitude * precision) / precision, longitude: Math.round(position.longitude * precision) / precision } };
  }
  return {};
}

async function locateIfAllowed() {
  if (api.getMode() === 'simulated') return null;
  const permission = await navigator.permissions?.query({ name: 'geolocation' }).catch(() => null);
  return permission?.state === 'granted' && !cityPicker.isManualLocked() ? telemetry.locateBrowser() : null;
}

const modals = createModalsController({
  api,
  voice: voiceCoord.voice,
  stage,
  dialogue,
  telemetry,
  hudPopups,
  opening,
  onSelectModel: (id) => api.postAction('select-model', { id }),
  onSelectPersonality: async (id) => {
    const res = await api.postAction('select-personality', { id });
    authPrefs?.savePrefs({ personality_id: id });
    return res;
  },
});

const consoleSettings = createSettingsController({
  onPreviewEmotion: (item) => {
    benben?.previewMood?.(item?.benben_mood, 6500);
    stage?.setEmotionResonance?.(item);
  },
});

// Language & locale sync
onLocaleChange(() => {
  statusDeck.updateStripLink();
  statusDeck.updateBannerAndStage();
  [stage, stageOpsHud, stageThinkMatrix, hudPopups, telemetry, dialogue, modals, badge, cityPicker, miniMoss, gestures, benben, voiceCoord].forEach((c) => c?.refreshI18n?.());
  commsDrawer?.refreshLocale();
  syncPersonalityTag(api.getState());
  statusDeck.syncAuthorityDeck();
  tacticalModes.render();
  cmdkPalette.refreshI18n();
});

const brainDeck = createBrainDeckController({
  getMode: () => api.getMode(),
  isPaused: () => api.isPaused(),
  onMemoryFragments: (fragments) => stageThinkMatrix.setMemoryFragments?.(fragments),
  onSendPrompt: (prompt) => {
    commsDrawer?.open();
    if (prompt) void dialogue.fillComposer(prompt, { submit: true });
  },
  onSpeakBriefing: (text) => voiceCoord.speakBriefing(text),
  onAddLog: (entry) => telemetry.addLog(entry),
});

/* ── v5.5/v8.6: Slide-Out Comms Drawer, Dual-Rail Layout, Shortcuts & Backend Auth/Prefs ── */
commsDrawer = createCommsDrawerController({
  onModeChange(st) { authPrefs?.savePrefs({ comms_drawer: st }); },
});

const desktopBridge = createDesktopBridge({
  rootEl: document.body,
  topbarEl: document.getElementById('topbar'),
  controlsEl: document.getElementById('win-controls'),
  minBtn: document.getElementById('win-min-btn'),
  maxBtn: document.getElementById('win-max-btn'),
  closeBtn: document.getElementById('win-close-btn'),
  badgeEl: document.getElementById('win-native-badge'),
  onTrayAction: (action) => appShortcuts.handleTrayAction(action),
});

let suppressLayoutSave = false;
railLayout = initLeftRailOrder(
  document.getElementById('left-rail'),
  document.getElementById('right-rail-cards'),
);
window.addEventListener('moss-rail-layout-change', (ev) => {
  if (!suppressLayoutSave && ev.detail) authPrefs?.savePrefs({ rail_layout: ev.detail });
});

authPrefs = createAuthPrefsController({
  onApplyPrefs(prefs, ident) {
    if (!prefs || typeof prefs !== 'object') return;
    const scope = ident.code || (ident.role === 'CS' ? 'MOSS' : 'C');
    const badgeData = prefs.badge && typeof prefs.badge === 'object' ? prefs.badge : null;
    badge.applyExternalConfig(badgeData, {
      forcedClearance: ident.role === 'CS' ? '' : 'C',
      storageScope: scope,
      silent: true,
    });
    statusDeck.syncSubsystemChipRows();
    if (prefs.rail_layout && Array.isArray(prefs.rail_layout.left)) {
      suppressLayoutSave = true;
      try {
        (prefs.rail_layout.right || []).forEach((id) => railLayout.moveCard(id, 'right'));
        prefs.rail_layout.left.forEach((id) => railLayout.moveCard(id, 'left'));
      } finally { suppressLayoutSave = false; }
    }
    if (typeof prefs.meeting_mute === 'boolean') voiceCoord.setMeetingMute(prefs.meeting_mute, { persist: false });
    if (prefs.locale === 'en' || prefs.locale === 'zh-CN') setLocale(prefs.locale, { persist: false });
  },
  onIdentityChange(ident) {
    if (ident.role === 'CS') {
      void authPrefs?.refreshUsersList();
      void telemetry?.refreshLogSource?.();
    } else {
      telemetry?.clearLogs?.();
      modals?.clearAdminCaches?.();
      cmdkPalette.clearAdminCaches();
    }
    if (api.getMode() === 'live') void tacticalModes.refresh();
  },
});

appShortcuts = createAppShortcuts({
  els: {
    rootEl: document.body, gestureStageBtn, brainStripBtn, zenStripBtn, stageZenBar,
    stageZenExitBtn: document.getElementById('stage-zen-exit'),
    stageZenCommsBtn: document.getElementById('stage-zen-comms'),
    lexiconCardEl: document.getElementById('set-lexicon-card'),
    emotionPaletteCardEl: document.getElementById('set-emotion-palette-card'),
    emotionAuditionBtn: document.getElementById('set-emotion-audition'),
    brainEmotionArcEl: document.getElementById('brain-emotion-arc'),
    brainReadinessMatrixEl: document.getElementById('brain-readiness-matrix'),
    langBtns: [...document.querySelectorAll('.fui-lang__opt')],
  },
  api, authPrefs, dialogue, hudPopups, miniMoss, modals, stage, stageThinkMatrix, tacticalModes, telemetry, voiceCoord,
  getBenBen: () => benben, getCmdkPalette: () => cmdkPalette, getCommsDrawer: () => commsDrawer,
  getRailLayout: () => railLayout, setModeArmedSleep: (v) => { modeArmedSleep = Boolean(v); },
  reportFailure, hasOpenDialog: () => Boolean(document.querySelector('dialog[open]')),
  onScreenVision: () => { commsDrawer?.open?.(); void dialogue.captureScreenToComposer(); },
  onCamVision: () => { commsDrawer?.open?.(); dialogue.captureCameraToComposer(document.getElementById('rail-cam-video')); },
});

const cmdkPalette = createCmdkPaletteController({
  dlgEl: document.getElementById('dlg-cmdk'),
  inputEl: document.getElementById('cmdk-input'),
  listEl: document.getElementById('cmdk-list'),
  prefixBarEl: document.getElementById('cmdk-prefix-bar'),
  triggerBtn: document.getElementById('strip-cmdk'),
  isAdmin: () => Boolean(authPrefs?.isAdmin()),
  getMode: () => api.getMode(),
  getState: () => api.getState(),
  getModels: () => latestModels,
  getTacticalMode: () => tacticalModes.getCurrent(),
  getTacticalModes: () => tacticalModes.getModes(),
  ...appShortcuts.getCmdkHandlers(),
});

/* ── Boot Sequence ── */
benben = createBenBenController();
controllersReady = true;
miniMoss.setPreset(stage.getStatus().cameraId);
setLocale(initialLocale(), { persist: false });
appShortcuts.applyFrozen(api.isPaused());
window.addEventListener('moss-providers-changed', () => void api.refreshModels());
void authPrefs.init().then((ident) => {
  if (ident?.statusUnavailable || !ident?.enabled) {
    badge.applyExternalConfig(null, { storageScope: 'MOSS', silent: true });
  }
  if (ident?.statusUnavailable || ident?.authorized !== false) api.start();
  if (!opening.isActive()) authPrefs.maybePromptAfterOpening();
  if (ident?.role === 'CS') void authPrefs.refreshUsersList();
});
window.addEventListener('moss-auth-switched', () => {
  api.reconnect({ reset: true });
  void brainDeck?.refresh();
  void tacticalModes.refresh();
});
window.addEventListener('moss-auth-required', () => {
  authPrefs?.openGate({ forceRequired: true });
});
setTimeout(() => void brainDeck.refresh(), 1500);
const savedCity = cityPicker.getManualCity();
if (savedCity) telemetry.setManualCity(savedCity, { fetchWeather: false });
statusDeck.syncAuthorityDeck();
tacticalModes.render();
opening.start(false);
if (new URLSearchParams(location.search).get('badge') === '1') badge.open({ mode: 'dual' });
if ('serviceWorker' in navigator && !new URLSearchParams(location.search).has('sim')) {
  void navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {});
}
