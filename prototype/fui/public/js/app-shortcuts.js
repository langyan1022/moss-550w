/**
 * MOSS 550W Console Shortcuts, Zen Mode, Tray Routing, CmdK Callbacks & Mission Presets.
 * Pure factory-injected module: zero direct DOM selector queries.
 */
import { getLocale, setLocale, t } from './i18n.js';

const MISSION_PRESETS = {
  focus: { id: 'focus', tactical_mode: 'focus', emotion_id: 'focused', benben_mood: 'focused', stage_action: 'none', label_zh: '深潜研发', label_en: 'DEEP FOCUS' },
  cinema: { id: 'cinema', tactical_mode: 'companion', emotion_id: 'awe', benben_mood: 'awe', stage_action: 'zen', label_zh: '影院沉浸', label_en: 'CINEMA ZEN' },
  duplex: { id: 'duplex', tactical_mode: 'companion', emotion_id: 'curious', benben_mood: 'curious', stage_action: 'duplex', label_zh: '全双工战备', label_en: 'LIVE DUPLEX' },
  night: { id: 'night', tactical_mode: 'night', emotion_id: 'whisper', benben_mood: 'whisper', stage_action: 'quiet', label_zh: '深夜守望', label_en: 'NIGHT GUARD' },
  briefing: { id: 'briefing', tactical_mode: 'briefing', emotion_id: 'encouraging', benben_mood: 'proud', stage_action: 'diagnostics', label_zh: '晨间态势', label_en: 'MORNING BRIEF' },
};

export function createAppShortcuts({
  els = {}, api, authPrefs, dialogue, hudPopups, miniMoss, modals, stage,
  stageThinkMatrix, tacticalModes, telemetry, voiceCoord,
  getBenBen, getCmdkPalette, getCommsDrawer, getRailLayout,
  setModeArmedSleep, reportFailure, hasOpenDialog,
  onScreenVision, onCamVision,
  keyTarget = typeof document !== 'undefined' ? document : null,
  eventTarget = typeof window !== 'undefined' ? window : null,
} = {}) {
  let zenMode = false;
  let preZenDrawerOpen = false;
  let activePresetId = '';
  const cleanups = [];
  const isVisitor = () => els.rootEl?.dataset?.authRole === 'C';

  function dispatchNamed(name, detail) {
    if (typeof CustomEvent === 'function' && eventTarget?.dispatchEvent) {
      eventTarget.dispatchEvent(new CustomEvent(name, { detail }));
    }
  }

  function bindClick(el, fn) {
    if (!el?.addEventListener) return;
    el.addEventListener('click', fn);
    cleanups.push(() => el.removeEventListener('click', fn));
  }

  function applyFrozen(frozen) {
    const f = Boolean(frozen);
    if (els.rootEl?.dataset) els.rootEl.dataset.frozen = String(f);
    [stage, stageThinkMatrix, miniMoss, telemetry, getBenBen?.()].forEach((m) => m?.setFrozen?.(f));
  }

  function toggleFreeze() {
    const next = !api?.isPaused?.();
    api?.setPaused?.(next);
    applyFrozen(next);
  }

  function toggleZenMode(force) {
    const next = typeof force === 'boolean' ? force : !zenMode;
    if (next === zenMode) return;
    zenMode = next;
    const freezeAux = zenMode || Boolean(api?.isPaused?.());
    [telemetry, miniMoss, getBenBen?.()].forEach((m) => m?.setFrozen?.(freezeAux));
    if (els.rootEl?.dataset) els.rootEl.dataset.zen = String(zenMode);
    if (els.stageZenBar) els.stageZenBar.hidden = !zenMode;
    if (els.zenStripBtn) {
      els.zenStripBtn.setAttribute('aria-pressed', String(zenMode));
      if (zenMode) els.zenStripBtn.dataset.state = 'warn';
      else els.zenStripBtn.removeAttribute('data-state');
    }
    const drawer = getCommsDrawer?.();
    if (zenMode) { preZenDrawerOpen = Boolean(drawer?.isOpen?.()); if (preZenDrawerOpen) drawer?.close?.(); }
    else if (preZenDrawerOpen) { preZenDrawerOpen = false; drawer?.open?.(); }
    const kickResize = () => eventTarget?.dispatchEvent?.(new Event('resize'));
    requestAnimationFrame(kickResize); /* fui-lint-ignore: R15 one-shot post-layout 3D stage resize on Zen toggle */
    setTimeout(kickResize, 180);
  }

  async function locateTurnInChat(turnId, chatId) {
    try {
      if (chatId && chatId !== api?.getState?.()?.chat_id) await api?.postAction?.('switch-chat', { id: chatId });
      getCommsDrawer?.()?.open?.();
      if (turnId) dialogue?.scrollToTurn?.(turnId);
    } catch (error) { reportFailure?.(error); }
  }

  function cancelDelegatedTurn(turn) {
    voiceCoord?.silenceWeather?.(turn.id);
    const verb = (turn?.weather_job || turn?.delegated_job?.kind === 'weather') ? 'cancel-weather' : 'cancel-delegated';
    return api?.postAction?.(verb, { turn_id: turn.id, chat_id: turn.chat_id });
  }

  const toggleGesture = () => { if (els.gestureStageBtn && !els.gestureStageBtn.disabled) els.gestureStageBtn.click(); };

  const openCard = (el, cb) => {
    modals?.open?.('settings', { tab: 'audio' });
    setTimeout(() => { el?.scrollIntoView?.({ behavior: 'smooth', block: 'start' }); cb?.(); }, 60);
  };
  const openDiagnostics = () => {
    if (isVisitor()) { modals?.open?.('settings', { tab: 'audio' }); return; }
    dispatchNamed('moss-open-brain', { tab: 'rsi' });
    setTimeout(() => els.brainReadinessMatrixEl?.scrollIntoView?.({ behavior: 'smooth', block: 'start' }), 80);
  };

  async function applyMissionPreset(presetId) {
    const id = String(presetId || '').trim().toLowerCase();
    const fallback = MISSION_PRESETS[id];
    if (!fallback) return null;
    let preset = fallback;
    if (api?.getMode?.() === 'live') {
      try {
        const resp = await fetch('/api/system/presets', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ preset_id: id }),
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
        if (data?.preset && typeof data.preset === 'object') preset = { ...fallback, ...data.preset };
        if (data?.voice_backend_applied && preset.voice_backend) voiceCoord?.syncBackendFromState?.(preset.voice_backend);
        void tacticalModes?.refresh?.();
      } catch (error) { reportFailure?.(error); return null; }
    } else {
      void tacticalModes?.apply?.(fallback.tactical_mode);
    }
    activePresetId = id;
    const emotion = preset.emotion || preset.emotion_payload || { id: preset.emotion_id || fallback.emotion_id, benben_mood: fallback.benben_mood };
    stage?.setEmotionResonance?.(emotion);
    getBenBen?.()?.previewMood?.(emotion?.benben_mood || fallback.benben_mood, 6500);
    const action = String(preset.stage_action || fallback.stage_action || 'none').toLowerCase();
    if (action === 'zen') { if (!zenMode) toggleZenMode(true); }
    else if (action === 'diagnostics') { if (zenMode) toggleZenMode(false); openDiagnostics(); }
    else if (action === 'duplex') {
      if (zenMode) toggleZenMode(false);
      getCommsDrawer?.()?.open?.(); dialogue?.focusInput?.(); voiceCoord?.prepareOutput?.();
    } else if (action === 'none' || action === 'quiet') { if (zenMode) toggleZenMode(false); }
    const name = getLocale().startsWith('zh') ? (preset.label_zh || fallback.label_zh) : (preset.label_en || fallback.label_en);
    telemetry?.addLog?.({ time: Date.now(), source: 'PRESET', text: t('preset.applied', { name }), level: 'ok' });
    return preset;
  }

  function handleSlashCommand(action) {
    if (action === 'toggle-mute') voiceCoord?.toggleMeetingMute?.();
    else if (action === 'toggle-zen') toggleZenMode();
    else if (action === 'toggle-float') getCommsDrawer?.()?.toggleDetach?.();
    else if (action === 'open-cmdk') getCmdkPalette?.()?.open?.();
    else if (action === 'open-history') modals?.open?.('history');
    else if (action === 'toggle-gesture') toggleGesture();
    else if (action === 'screen-vision') onScreenVision?.();
  }

  function handleTrayAction(action) {
    if (action === 'zen') toggleZenMode();
    else if (action === 'brain') els.brainStripBtn?.click?.();
    else if (action === 'settings') modals?.open?.('settings');
    else if (action === 'focus-input') { getCommsDrawer?.()?.open?.(); dialogue?.focusInput?.(); }
  }

  function getCmdkHandlers() {
    return {
      onSelectTacticalMode: (id) => void tacticalModes?.apply?.(id),
      onApplyPreset: (id) => void applyMissionPreset(id),
      onRunSkill: (sk) => {
        const prompt = String(sk?.prompt || sk?.name || '').trim();
        if (!prompt) return;
        getCommsDrawer?.()?.open?.();
        void dialogue?.fillComposer?.(prompt, { submit: true });
        if (api?.getMode?.() === 'live' && authPrefs?.isAdmin?.() && sk?.id) {
          void fetch('/api/skills', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mark_used: sk.id }) }).catch(() => {});
        }
      },
      onLocateTurn: (turnId, chatId) => void locateTurnInChat(turnId, chatId),
      onCancelDelegated: (turn) => void cancelDelegatedTurn(turn).catch(reportFailure),
      onSwitchChat: async (id) => {
        try { if (id && id !== api?.getState?.()?.chat_id) await api?.postAction?.('switch-chat', { id }); getCommsDrawer?.()?.open?.(); }
        catch (error) { reportFailure?.(error); }
      },
      onNewChat: () => { voiceCoord?.userAction?.('new-chat', {}, api?.getState?.()); getCommsDrawer?.()?.open?.(); void api?.postAction?.('new-chat', {}).catch(reportFailure); },
      onOpenLexicon: () => openCard(els.lexiconCardEl),
      onOpenEmotions: () => openCard(els.emotionPaletteCardEl),
      onOpenEmotionTimeline: () => {
        if (isVisitor()) { openCard(els.emotionPaletteCardEl); return; }
        dispatchNamed('moss-open-brain', { tab: 'rsi' });
        setTimeout(() => els.brainEmotionArcEl?.scrollIntoView?.({ behavior: 'smooth', block: 'start' }), 80);
      },
      onOpenDiagnostics: openDiagnostics,
      onAuditionEmotion: () => openCard(els.emotionPaletteCardEl, () => {
        const btn = els.emotionAuditionBtn;
        if (btn && !btn.disabled) btn.click();
        else setTimeout(() => { if (btn && !btn.disabled) btn.click(); }, 250);
      }),
      onPreviewThinking: () => stageThinkMatrix?.preview?.(5200),
      onToggleDrawer: () => getCommsDrawer?.()?.toggle?.(),
      onToggleDetach: () => getCommsDrawer?.()?.toggleDetach?.(),
      onToggleZen: () => toggleZenMode(),
      onResetLayout: () => { getRailLayout?.()?.reset?.(); getCommsDrawer?.()?.resetLayout?.(); hudPopups?.resetPositions?.(); stageThinkMatrix?.resetPosition?.(); },
      onToggleMute: () => voiceCoord?.toggleMeetingMute?.(),
      onToggleVoiceLive: () => { void voiceCoord?.toggleRealtimeLive?.(); },
      onSelectVoiceBackend: (mode) => { void voiceCoord?.selectVoiceBackend?.(mode); },
      onSelectPersonality: (id) => void api?.postAction?.('select-personality', { id }).then(() => authPrefs?.savePrefs?.({ personality_id: id })).catch(reportFailure),
      onSelectModel: (id) => void api?.postAction?.('select-model', { id }).catch(reportFailure),
      onCycleCamera: () => stage?.cycleCamera?.(),
      onResetCamera: () => stage?.resetCamera?.(),
      onToggleGesture: toggleGesture,
      onOpenModal: (name, opts) => modals?.open?.(name, opts),
      onSwitchAuth: () => authPrefs?.openGate?.({ switchMode: true }),
      onSendPrompt: (prompt) => { getCommsDrawer?.()?.open?.(); void dialogue?.fillComposer?.(prompt, { submit: true }); },
      onSetSleepTimer: (minutes) => { setModeArmedSleep?.(false); hudPopups?.setSleepTimer?.(minutes); },
      onOpenBrain: () => els.brainStripBtn?.click?.(),
      onOpenBilibiliSearch: () => hudPopups?.openBilibiliSearch?.(),
      onScreenVision: () => onScreenVision?.(),
      onCamVision: () => onCamVision?.(),
    };
  }

  const onKeyDown = (e) => {
    const key = String(e.key || '').toLowerCase();
    if ((e.ctrlKey || e.metaKey) && key === 'k') { e.preventDefault(); getCmdkPalette?.()?.open?.(); return; }
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && key === 'm') { e.preventDefault(); voiceCoord?.toggleMeetingMute?.(); return; }
    if (e.altKey && key === 'c') { e.preventDefault(); getCommsDrawer?.()?.toggle?.(); return; }
    if (e.altKey && key === 'z') { e.preventDefault(); toggleZenMode(); return; }
    if (e.altKey && key === 's') { e.preventDefault(); onScreenVision?.(); return; }
    if (e.key === 'Escape' && zenMode && !hasOpenDialog?.()) { e.preventDefault(); toggleZenMode(false); return; }
    if (e.altKey && key === 'm') { e.preventDefault(); getCommsDrawer?.()?.open?.(); voiceCoord?.toggleMic?.(); return; }
    if ((e.altKey && key === 'g') || ((e.ctrlKey || e.metaKey) && e.shiftKey && key === 'g')) { e.preventDefault(); toggleGesture(); return; }
    const tag = e.target?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target?.isContentEditable || hasOpenDialog?.()) return;
    if (e.code === 'Space' && !e.ctrlKey && !e.altKey && !e.metaKey && tag !== 'BUTTON' && tag !== 'A') { if (hudPopups?.toggleActiveMedia?.()) e.preventDefault(); }
    else if (e.altKey && e.key === 'ArrowRight') { if (hudPopups?.skipActiveMedia?.(1)) e.preventDefault(); }
    else if (e.altKey && e.key === 'ArrowLeft') { if (hudPopups?.skipActiveMedia?.(-1)) e.preventDefault(); }
    else if (e.shiftKey && e.key === 'ArrowRight') { if (hudPopups?.seekActiveMedia?.(10)) e.preventDefault(); }
    else if (e.shiftKey && e.key === 'ArrowLeft') { if (hudPopups?.seekActiveMedia?.(-10)) e.preventDefault(); }
  };

  if (keyTarget?.addEventListener) {
    keyTarget.addEventListener('keydown', onKeyDown);
    cleanups.push(() => keyTarget.removeEventListener('keydown', onKeyDown));
  }
  bindClick(els.zenStripBtn, () => toggleZenMode());
  bindClick(els.stageZenExitBtn, () => toggleZenMode(false));
  bindClick(els.stageZenCommsBtn, () => getCommsDrawer?.()?.toggle?.());
  for (const opt of els.langBtns || []) bindClick(opt, () => { setLocale(opt.lang); authPrefs?.savePrefs?.({ locale: opt.lang }); });

  return {
    applyMissionPreset,
    applyFrozen,
    toggleFreeze,
    toggleZenMode,
    isZenMode: () => zenMode,
    getActivePreset: () => activePresetId,
    locateTurnInChat,
    cancelDelegatedTurn,
    openDiagnostics,
    handleSlashCommand,
    handleTrayAction,
    getCmdkHandlers,
    destroy() { while (cleanups.length) { try { cleanups.pop()(); } catch { /* ignore */ } } },
  };
}
