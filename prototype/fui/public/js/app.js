/**
 * MOSS 550W Console Main Orchestrator.
 * Connects Opening Splash, Backend/Sim API, Stage Viewport, Game-FUI Contextual HUD Popups,
 * Telemetry/Geo/Weather, Right Authority & Comms Rail, Voice Coordinator, Alert Banner, and Modals.
 */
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
let zenMode = false, preZenDrawerOpen = false;
let authPrefs = null;
let commsDrawer = null;
let railLayout = null;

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
  onOpenSettings: (tab) => {
    modals.open('settings', tab ? { tab } : undefined);
    if (!tab && authPrefs?.isAdmin()) void authPrefs.refreshUsersList();
  },
  onReconnect: () => api.reconnect(),
  onCycleOrEnableScene: () => {
    if (stage.getStatus().sceneActive) stage.cycleCamera();
    else stage.setSceneEnabled(true);
  },
  onOpenBadge: () => badge.open({ mode: 'dual' }),
  onOpenReminders: () => telemetry.setDockTab('reminders'),
  onToggleFreeze: () => {
    const next = !api.isPaused();
    api.setPaused(next);
    stage.setFrozen(next);
    stageThinkMatrix.setFrozen(next);
    miniMoss.setFrozen(next);
    telemetry.setFrozen(next);
    benben?.setFrozen(next);
  },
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
  onSetSleepTimer: (minutes) => {
    const mins = Number(minutes) || 0;
    if (mins > 0) { modeArmedSleep = true; hudPopups.setSleepTimer(mins); }
    else if (modeArmedSleep) { modeArmedSleep = false; hudPopups.setSleepTimer(0); }
  },
  onRefreshBrain: () => void brainDeck.refresh(),
  onAddLog: (entry) => telemetry.addLog(entry),
  onError: reportFailure,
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
  onSelectTacticalMode: (id) => void tacticalModes.apply(id),
  onRunSkill: (sk) => {
    const prompt = String(sk?.prompt || sk?.name || '').trim();
    if (!prompt) return;
    commsDrawer?.open();
    void dialogue.fillComposer(prompt, { submit: true });
    if (api.getMode() === 'live' && authPrefs?.isAdmin() && sk?.id) {
      void fetch('/api/skills', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mark_used: sk.id }) }).catch(() => {});
    }
  },
  onLocateTurn: (turnId, chatId) => void locateTurnInChat(turnId, chatId),
  onCancelDelegated: (turn) => void cancelDelegatedTurn(turn).catch(reportFailure),
  onSwitchChat: async (id) => {
    try {
      if (id && id !== api.getState()?.chat_id) await api.postAction('switch-chat', { id });
      commsDrawer?.open();
    } catch (error) { reportFailure(error); }
  },
  onNewChat: () => {
    voiceCoord.userAction('new-chat', {}, api.getState());
    commsDrawer?.open();
    void api.postAction('new-chat', {}).catch(reportFailure);
  },
  onOpenLexicon: () => {
    modals.open('settings', { tab: 'audio' });
    setTimeout(() => document.getElementById('set-lexicon-card')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 60);
  },
  onOpenEmotions: () => {
    modals.open('settings', { tab: 'audio' });
    setTimeout(() => document.getElementById('set-emotion-palette-card')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 60);
  },
  onOpenEmotionTimeline: () => {
    if (document.body.dataset.authRole === 'C') {
      modals.open('settings', { tab: 'audio' });
      setTimeout(() => document.getElementById('set-emotion-palette-card')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 60);
      return;
    }
    window.dispatchEvent(new CustomEvent('moss-open-brain', { detail: { tab: 'rsi' } }));
    setTimeout(() => document.getElementById('brain-emotion-arc')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 80);
  },
  onOpenDiagnostics: () => {
    if (document.body.dataset.authRole === 'C') { modals.open('settings', { tab: 'audio' }); return; }
    window.dispatchEvent(new CustomEvent('moss-open-brain', { detail: { tab: 'rsi' } }));
    setTimeout(() => document.getElementById('brain-readiness-matrix')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 80);
  },
  onAuditionEmotion: () => {
    modals.open('settings', { tab: 'audio' });
    setTimeout(() => {
      document.getElementById('set-emotion-palette-card')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      const btn = document.getElementById('set-emotion-audition');
      if (btn && !btn.disabled) btn.click();
      else setTimeout(() => { const b = document.getElementById('set-emotion-audition'); if (b && !b.disabled) b.click(); }, 250);
    }, 60);
  },
  onPreviewThinking: () => stageThinkMatrix.preview(5200),
  onToggleDrawer: () => commsDrawer?.toggle(),
  onToggleDetach: () => commsDrawer?.toggleDetach(),
  onToggleZen: () => toggleZenMode(),
  onResetLayout: () => { railLayout?.reset(); commsDrawer?.resetLayout(); },
  onToggleMute: () => voiceCoord.toggleMeetingMute(),
  onToggleVoiceLive: () => { void voiceCoord.toggleRealtimeLive(); },
  onSelectVoiceBackend: (mode) => { void voiceCoord.selectVoiceBackend(mode); },
  onSelectPersonality: (id) => void api.postAction('select-personality', { id }).then(() => authPrefs?.savePrefs({ personality_id: id })).catch(reportFailure),
  onSelectModel: (id) => void api.postAction('select-model', { id }).catch(reportFailure),
  onCycleCamera: () => stage.cycleCamera(),
  onResetCamera: () => stage.resetCamera(),
  onToggleGesture: () => { if (gestureStageBtn && !gestureStageBtn.disabled) gestureStageBtn.click(); },
  onOpenModal: (name, opts) => modals.open(name, opts),
  onSwitchAuth: () => authPrefs?.openGate({ switchMode: true }),
  onSendPrompt: (prompt) => { commsDrawer?.open(); void dialogue.fillComposer(prompt, { submit: true }); },
  onSetSleepTimer: (minutes) => { modeArmedSleep = false; hudPopups.setSleepTimer(minutes); },
  onOpenBrain: () => brainStripBtn?.click(),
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
  onCancelDelegated: (turn) => cancelDelegatedTurn(turn).catch(reportFailure),
  onLocateTurn: (turnId, chatId) => void locateTurnInChat(turnId, chatId),
  onStopVoice: () => voiceCoord.stopSpeech(),
  onToggleLive: () => { void voiceCoord.toggleRealtimeLive(); },
});

const stageThinkMatrix = createStageThinkMatrix({
  containerEl: document.getElementById('stage-think-matrix'),
  canvasEl: document.getElementById('stage-think-canvas'),
  phaseEl: document.getElementById('stage-think-phase'),
  elapsedEl: document.getElementById('stage-think-elapsed'),
  metaEl: document.getElementById('stage-think-meta'),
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
    stageOpsHud.update(state.live_ops || null);
    const activeThink = [...(state.turns || [])].reverse().find((tr) => tr?.status === 'thinking');
    const thinkPayload = state.live_ops?.thinking || (activeThink ? {
      turn_id: activeThink.id,
      phase: activeThink.thinking_stage?.phase || 'perceive',
      started_at: activeThink.thinking_stage?.started_at || activeThink.created_at,
      route: activeThink.thinking_stage?.route || '',
      model: activeThink.thinking_stage?.model || currentModelName,
      active_tools: activeThink.thinking_stage?.active_tools || [],
      memory_hits: activeThink.thinking_stage?.memory_hits || 0,
      detail: activeThink.thinking_stage?.detail || '',
    } : null);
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
      thinking: lastStateWorking,
      mediaPlaying: hudPopups.hasPlayingMedia(),
      turnError: latestTurn?.status === 'error',
      pendingApproval: latestTurn?.status === 'pending',
      lastUserText: latestTurn?.user || '',
      lastReplyText: latestTurn?.reply || '',
      lastTurnAt: Number.isFinite(latestTs) ? latestTs : 0,
      lastTools: latestTurn?.holo_tools || [],
      emotionMood: latestReplied?.emotion?.benben_mood || '',
      emotionTag: latestReplied?.emotion || null,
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
  fetchLocalWeather: (lat, lon) => api.fetchLocalWeather(lat, lon),
  onOpenOverview: () => hudPopups.openHostStatus(),
  onOpenForecast: (data, label) => hudPopups.openCurrentForecast(data, label),
  onOpenCityPicker() {
    modals.open('settings', { tab: 'location' });
    cityPicker.scrollIntoView();
  },
  onDismissTimer: (id) => api.dismissTimer(id).catch(reportFailure),
  onOpenTimerSource: (item) => { void locateTimer(item); },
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

async function locateTurnInChat(turnId, chatId) {
  try {
    if (chatId && chatId !== api.getState()?.chat_id) {
      await api.postAction('switch-chat', { id: chatId });
    }
    commsDrawer?.open();
    if (turnId) dialogue.scrollToTurn(turnId);
  } catch (error) { reportFailure(error); }
}

async function locateTimer(item) {
  await locateTurnInChat(item.turn_id, item.chat_id);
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
    if (city) telemetry.setManualCity(city, { fetchWeather: true });
    else if (!telemetry.getBrowserLocation()) await locateIfAllowed();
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

function cancelDelegatedTurn(turn) {
  voiceCoord.silenceWeather(turn.id);
  const verb = (turn?.weather_job || turn?.delegated_job?.kind === 'weather') ? 'cancel-weather' : 'cancel-delegated';
  return api.postAction(verb, { turn_id: turn.id, chat_id: turn.chat_id });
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
  onCancelWeather: cancelDelegatedTurn,
  onCancelDelegated: cancelDelegatedTurn,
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
  onSlashCommand(action) {
    if (action === 'toggle-mute') voiceCoord.toggleMeetingMute();
    else if (action === 'toggle-zen') toggleZenMode();
    else if (action === 'toggle-float') commsDrawer?.toggleDetach();
    else if (action === 'open-cmdk') cmdkPalette.open();
    else if (action === 'open-history') modals.open('history');
    else if (action === 'toggle-gesture') {
      if (gestureStageBtn && !gestureStageBtn.disabled) gestureStageBtn.click();
    }
  },
  onSuggestionClick: (prompt) => {
    if (!prompt) return false;
    commsDrawer?.open();
    return dialogue.submitText(prompt);
  },
});

async function locationForMessage(text, state) {
  if (api.getMode() !== 'live') return {};
  const weather = /天气|天儿|气温|温度|下雨|下雪|降水|带伞|穿什么|怎么穿|冷不冷|热不热|几度|多少度/u;
  const here = /当前(?:的)?(?:定位点|定位|位置|经纬度|坐标)|我(?:现在|当前)?在(?:哪里|哪儿)|本机(?:位置|定位)|我这[边里儿]|这里|这儿|附近|本地|当地/u;
  const previous = state.turns?.at(-1);
  const followUp = /^[这那]?[早晚今明后][天天儿个早晚的]?(?:的)?(?:呢|怎么样)[？?。]?$/u;
  if (!weather.test(text) && !here.test(text) && !(previous?.weather && followUp.test(text))) return {};
  const city = cityPicker.getManualCity();
  if (city) return city.backendId ? { preferred_city_id: city.backendId }
    : { browser_location: { latitude: city.lat, longitude: city.lon } };
  const current = telemetry.getBrowserLocation();
  let timer;
  const position = current || await Promise.race([
    locateIfAllowed(),
    new Promise((resolve) => { timer = setTimeout(resolve, here.test(text) && !weather.test(text) ? 8000 : 800, null); }),
  ]).finally(() => clearTimeout(timer));
  if (!position) return {};
  const precision = weather.test(text) ? 100 : 10;
  return {
    browser_location: Object.fromEntries(Object.entries(position).map(([axis, value]) =>
      [axis, Math.round(value * precision) / precision])),
  };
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

// Language switch
for (const opt of document.querySelectorAll('.fui-lang__opt')) {
  opt.addEventListener('click', () => {
    setLocale(opt.lang);
    authPrefs?.savePrefs({ locale: opt.lang });
  });
}
onLocaleChange(() => {
  statusDeck.updateStripLink();
  statusDeck.updateBannerAndStage();
  stage.refreshI18n();
  stageOpsHud.refreshI18n();
  stageThinkMatrix.refreshI18n();
  hudPopups.refreshI18n();
  telemetry.refreshI18n();
  dialogue.refreshI18n();
  modals.refreshI18n();
  badge.refreshI18n();
  cityPicker.refreshI18n();
  miniMoss.refreshI18n();
  gestures?.refreshI18n();
  benben?.refreshI18n();
  commsDrawer?.refreshLocale();
  syncPersonalityTag(api.getState());
  statusDeck.syncAuthorityDeck();
  tacticalModes.render();
  cmdkPalette.refreshI18n();
  voiceCoord.refreshI18n();
});

// Keyboard shortcuts (non-conflicting with inputs, textareas, and open dialogs)
document.addEventListener('keydown', (e) => {
  const key = e.key.toLowerCase();
  if ((e.ctrlKey || e.metaKey) && key === 'k') { e.preventDefault(); cmdkPalette.open(); return; }
  if ((e.ctrlKey || e.metaKey) && e.shiftKey && key === 'm') { e.preventDefault(); voiceCoord.toggleMeetingMute(); return; }
  if (e.altKey && key === 'c') { e.preventDefault(); commsDrawer?.toggle(); return; }
  if (e.altKey && key === 'z') { e.preventDefault(); toggleZenMode(); return; }
  if (e.key === 'Escape' && zenMode && !document.querySelector('dialog[open]')) { e.preventDefault(); toggleZenMode(false); return; }
  if (e.altKey && key === 'm') { e.preventDefault(); commsDrawer?.open(); voiceCoord.toggleMic(); return; }
  if ((e.altKey && key === 'g') || ((e.ctrlKey || e.metaKey) && e.shiftKey && key === 'g')) {
    e.preventDefault();
    if (gestureStageBtn && !gestureStageBtn.disabled) gestureStageBtn.click();
    return;
  }
  const tag = e.target?.tagName;
  const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target?.isContentEditable || document.querySelector('dialog[open]');
  if (typing) return;
  if (e.code === 'Space' && !e.ctrlKey && !e.altKey && !e.metaKey && tag !== 'BUTTON' && tag !== 'A') {
    if (hudPopups.toggleActiveMedia()) e.preventDefault();
  } else if (e.altKey && e.key === 'ArrowRight') {
    if (hudPopups.skipActiveMedia(1)) e.preventDefault();
  } else if (e.altKey && e.key === 'ArrowLeft') {
    if (hudPopups.skipActiveMedia(-1)) e.preventDefault();
  } else if (e.shiftKey && e.key === 'ArrowRight') {
    if (hudPopups.seekActiveMedia(10)) e.preventDefault();
  } else if (e.shiftKey && e.key === 'ArrowLeft') {
    if (hudPopups.seekActiveMedia(-10)) e.preventDefault();
  }
});

const brainDeck = createBrainDeckController({
  getMode: () => api.getMode(),
  isPaused: () => api.isPaused(),
  onSendPrompt: (prompt) => {
    commsDrawer?.open();
    if (prompt) void dialogue.fillComposer(prompt, { submit: true });
  },
  onSpeakBriefing: (text) => voiceCoord.speakBriefing(text),
  onAddLog: (entry) => telemetry.addLog(entry),
});

/* ── v5.5/v8.6: Zen Mode, Slide-Out Comms Drawer, Dual-Rail Layout & Backend Auth/Prefs ── */
function toggleZenMode(force) {
  const next = typeof force === 'boolean' ? force : !zenMode;
  if (next === zenMode) return;
  zenMode = next;
  if (zenMode) { telemetry.setFrozen(true); miniMoss.setFrozen(true); benben?.setFrozen(true); }
  document.body.dataset.zen = String(zenMode);
  if (!zenMode) { const f = api.isPaused(); telemetry.setFrozen(f); miniMoss.setFrozen(f); benben?.setFrozen(f); }
  if (stageZenBar) stageZenBar.hidden = !zenMode;
  if (zenStripBtn) {
    zenStripBtn.setAttribute('aria-pressed', String(zenMode));
    if (zenMode) zenStripBtn.dataset.state = 'warn';
    else zenStripBtn.removeAttribute('data-state');
  }
  if (zenMode) { preZenDrawerOpen = Boolean(commsDrawer?.isOpen()); if (preZenDrawerOpen) commsDrawer?.close(); }
  else if (preZenDrawerOpen) { preZenDrawerOpen = false; commsDrawer?.open(); }
  const kickResize = () => window.dispatchEvent(new Event('resize'));
  requestAnimationFrame(kickResize); /* fui-lint-ignore: R15 one-shot post-layout 3D stage resize on Zen toggle */
  setTimeout(kickResize, 180);
}
zenStripBtn?.addEventListener('click', () => toggleZenMode());
document.getElementById('stage-zen-exit')?.addEventListener('click', () => toggleZenMode(false));
document.getElementById('stage-zen-comms')?.addEventListener('click', () => commsDrawer?.toggle());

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
  onTrayAction(action) {
    if (action === 'zen') toggleZenMode();
    else if (action === 'brain') brainStripBtn?.click();
    else if (action === 'settings') modals.open('settings');
    else if (action === 'focus-input') commsDrawer?.open();
  },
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
        for (const id of prefs.rail_layout.right || []) railLayout.moveCard(id, 'right');
        for (const id of prefs.rail_layout.left || []) railLayout.moveCard(id, 'left');
      } finally {
        suppressLayoutSave = false;
      }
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

/* ── Boot Sequence ── */
benben = createBenBenController();
controllersReady = true;
miniMoss.setPreset(stage.getStatus().cameraId);
setLocale(initialLocale(), { persist: false });
const bootPaused = api.isPaused();
document.body.dataset.frozen = String(bootPaused);
stage.setFrozen(bootPaused);
stageThinkMatrix.setFrozen(bootPaused);
miniMoss.setFrozen(bootPaused);
telemetry.setFrozen(bootPaused);
benben.setFrozen(bootPaused);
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
