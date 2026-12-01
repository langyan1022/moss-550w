/**
 * MOSS 550W Voice & Acoustic Coordinator.
 * Owns opening greeting pre-warm, room acoustics audition, duplex voice I/O wiring,
 * mic ducking, microphone/speaker UI sync, and the global meeting mute kill-switch.
 * Pure factory injection — all DOM nodes supplied via els.
 */
import { buildGreetingSpeech } from './badge.js';
import { isExplicitPlaybackControl } from './dialogue.js';
import { createDuplexVoice } from './duplex-voice.js';
import { t } from './i18n.js';
import { createVoiceEngine } from './voice.js';

export function createVoiceCoordinator({
  els = {},
  api,
  badge,
  stage,
  telemetry,
  hudPopups,
  opening,
  statusDeck,
  getDialogue,
  getBenBen,
  getAuthPrefs,
  isWorking,
  reportFailure,
}) {
  const {
    badgeGreetingLineEl,
    badgeSpeakBtnEl,
    roomSlider,
    roomValue,
    roomPreview,
    roomStatus,
    roomResetBtn,
    settingsDialog,
    muteStripBtn,
    stageZenMicBtn,
  } = els;

  let voiceMicActive = false;
  let voiceSpeaking = false;
  let meetingMuted = false;
  let preMuteTts = true;
  let badgeVoiceAttempt = 0;
  let greetingPlan = null;
  let greetingTimer = 0;
  let micDuckedEls = [];
  let roomAudition = null;

  /* ── Opening Greeting Pre-Warm & Badge Voice Feedback ── */
  const badgeVoiceFeedback = [
    badgeGreetingLineEl,
    badgeSpeakBtnEl?.closest('.moss-row'),
  ].filter(Boolean).map((anchor) => {
    const status = document.createElement('p');
    status.className = 'moss-card__meta';
    status.setAttribute('role', 'status');
    status.dataset.badgeVoiceFeedback = '';
    status.hidden = true;
    anchor.after(status);
    return status;
  });

  function setBadgeVoiceFeedback(key) {
    for (const status of badgeVoiceFeedback) {
      status.textContent = key ? t(key) : '';
      status.hidden = !key;
    }
  }

  function pauseGreetingPreparation({ retry = false } = {}) {
    clearTimeout(greetingTimer);
    if (!greetingPlan) return;
    greetingPlan.controller?.abort();
    greetingPlan.controller = null;
    if (retry) greetingTimer = setTimeout(prepareOpeningGreeting, 500);
    else greetingPlan = null;
  }

  async function prepareOpeningGreeting() {
    const plan = greetingPlan;
    if (!plan || plan.controller) return;
    if (performance.now() > plan.deadline || !voice.getTtsEnabled()) {
      greetingPlan = null;
      setBadgeVoiceFeedback('badge.greeting_deferred');
      return;
    }
    if (api.getMode() !== 'live' || document.hidden || !document.hasFocus() || opening.isActive()
        || document.querySelector('dialog[open]') || isWorking?.() || voice.isSpeaking() || voice.isMicActive()
        || hudPopups.hasPlayingMedia()) {
      greetingTimer = setTimeout(prepareOpeningGreeting, 500);
      return;
    }
    const controller = plan.controller = new AbortController();
    setBadgeVoiceFeedback('badge.greeting_preparing');
    const result = await voice.prepareGreeting(plan.text, { space: plan.space, signal: controller.signal });
    if (greetingPlan !== plan || plan.controller !== controller) return;
    greetingPlan = null;
    setBadgeVoiceFeedback('badge.greeting_' + result);
  }

  function prepareGreetingAfterSettings() {
    pauseGreetingPreparation();
    const config = badge.getConfig();
    if (!config.showAfterOpening || !config.speakGreeting || !voice.getTtsEnabled()) return;
    greetingPlan = {
      text: buildGreetingSpeech(config),
      space: voice.getSpeechRoomAmount(),
      deadline: performance.now() + 30000,
      controller: null,
    };
    greetingTimer = setTimeout(prepareOpeningGreeting, 250);
  }

  async function speakBadgeGreeting(speech) {
    const attempt = ++badgeVoiceAttempt;
    pauseGreetingPreparation({ retry: true });
    setBadgeVoiceFeedback('voice.preparing');
    const result = await voice.speakText(speech, { category: 'reply', optional: true, useGreetingCache: true });
    if (attempt === badgeVoiceAttempt) {
      setBadgeVoiceFeedback(result === true || result === 'stopped' ? null : 'voice.' + result);
    }
  }

  /* ── Mic Ducking, Audio Frames & Duplex Voice Engine ── */
  function syncVoiceUi(statusKey = voiceSpeaking ? 'voice.speaking' : voiceMicActive ? 'voice.listening' : 'voice.ready', extra = '') {
    const canInterrupt = voiceMicActive || voice.isBusy?.() || voiceSpeaking || Boolean(isWorking?.()) || hudPopups.hasPlayingMedia();
    getDialogue()?.setVoiceUi({ micActive: voiceMicActive, canInterrupt, statusKey, extra });
    if (stageZenMicBtn) stageZenMicBtn.setAttribute('aria-pressed', String(voiceMicActive));
  }

  function onMicState({ active }) {
    if (active && greetingPlan?.controller) pauseGreetingPreparation({ retry: true });
    voiceMicActive = active;
    for (const el of micDuckedEls) {
      if (el && typeof el.dataset?.mossPreDuckVol === 'string') {
        el.volume = Number(el.dataset.mossPreDuckVol) || 1;
        delete el.dataset.mossPreDuckVol;
      }
    }
    micDuckedEls = [];
    if (active) {
      for (const el of (hudPopups.getMediaElements?.() || [])) {
        if (el && !el.paused && el.volume > 0.28) {
          el.dataset.mossPreDuckVol = String(el.volume);
          el.volume = 0.25;
          micDuckedEls.push(el);
        }
      }
    }
    getBenBen()?.updateContext({ micActive: active });
    syncVoiceUi();
    statusDeck.updateBannerAndStage();
  }

  function onMicFrame(frame) {
    telemetry.updateAudioChannel('mic', frame);
    stage.pushAudioFrame('listening', frame);
    if (frame?.rms != null) getBenBen()?.setAudioLevel(frame.rms * 3.2);
  }

  const voiceOutput = createVoiceEngine({
    getMode: () => api.getMode(),
    canStartOptionalSpeech: () => !isWorking?.() && !hudPopups.hasPlayingMedia(),
    getMediaElements: () => hudPopups.getMediaElements?.() || [],
    onMicState,
    onMicFrame,
    onSpeechState({ active }) {
      voiceSpeaking = active;
      hudPopups.notifySpeechState?.({ active });
      getBenBen()?.updateContext({ speaking: active });
      syncVoiceUi();
      statusDeck.updateBannerAndStage();
    },
    onSpeechFrame(frame) {
      telemetry.updateAudioChannel('moss', frame);
      stage.pushAudioFrame('speaking', frame);
      if (frame?.rms != null) getBenBen()?.setAudioLevel(frame.rms * 3.0);
    },
    onCaptionMeta(meta) {
      stage.setCaption(meta);
    },
    onTranscribed(text) {
      void getDialogue()?.submitText(text, { spoken: true });
    },
    onStatus(key, extra = '') {
      if (key === 'voice.preparing') hudPopups.notifySpeechState?.({ active: false, preparing: true });
      else if (key === 'voice.ready' || key === 'voice.unavailable' || key === 'voice.disabled' || key === 'voice.interrupted') {
        hudPopups.notifySpeechState?.({ active: voiceSpeaking, preparing: false });
      }
      syncVoiceUi(key, extra);
    },
  });

  const voice = createDuplexVoice(voiceOutput, {
    getMode: () => api.getMode(),
    getState: () => api.getState(),
    onTranscript: (text, context) => getDialogue()?.submitText(text, context),
    onMicState,
    onMicFrame,
    onStatus: syncVoiceUi,
    focusComposer: () => getDialogue()?.focusInput(),
    targetsPlayback: (instruction) => isExplicitPlaybackControl(instruction) && hudPopups.hasPlayingMedia(),
  });

  /* ── Speech Room Acoustics Controls & Audition ── */
  function syncSpeechRoom() {
    if (!roomSlider || !roomValue) return;
    const percent = voice.getSpeechRoomAmount();
    roomSlider.value = String(percent);
    roomSlider.setAttribute('aria-valuetext', percent + '%');
    roomValue.value = percent + '%';
  }

  function stopRoomAudition() {
    if (!roomAudition) return;
    roomAudition.abort();
    roomAudition = null;
    if (roomPreview) {
      roomPreview.dataset.i18n = 'set.voice_room_preview';
      roomPreview.textContent = t(roomPreview.dataset.i18n);
    }
    if (roomStatus) roomStatus.value = '';
  }

  function changeSpeechRoom(value) {
    stopRoomAudition();
    voice.setSpeechRoomAmount(value);
    syncSpeechRoom();
  }

  roomSlider?.addEventListener('input', () => changeSpeechRoom(roomSlider.valueAsNumber));
  roomResetBtn?.addEventListener('click', () => changeSpeechRoom(100));
  if (settingsDialog) {
    settingsDialog.addEventListener('close', () => {
      stopRoomAudition();
      prepareGreetingAfterSettings();
    });
    new MutationObserver(() => {
      if (settingsDialog.open) pauseGreetingPreparation();
    }).observe(settingsDialog, { attributes: true, attributeFilter: ['open'] });
  }
  window.addEventListener('moss-speech-pending', () => {
    if (greetingPlan?.controller) pauseGreetingPreparation({ retry: true });
  });
  window.addEventListener('pagehide', () => pauseGreetingPreparation());

  roomPreview?.addEventListener('click', async () => {
    if (roomAudition) { stopRoomAudition(); return; }
    voice.prepareOutput();
    const audition = new AbortController();
    roomAudition = audition;
    roomPreview.dataset.i18n = 'set.voice_room_stop';
    roomPreview.textContent = t(roomPreview.dataset.i18n);
    if (roomStatus) roomStatus.value = t('voice.preparing');
    let result;
    try {
      result = await voice.speakText('这里是 MOSS。语音通道已就绪。', {
        optional: true,
        space: voice.getSpeechRoomAmount(),
        signal: audition.signal,
      });
    } catch { result = 'unavailable'; }
    if (roomAudition !== audition) return;
    stopRoomAudition();
    const key = result === true ? 'set.voice_room_done' : 'voice.' + (result || 'unavailable');
    if (roomStatus) roomStatus.value = t(key);
  });
  syncSpeechRoom();

  /* ── Global Meeting Mute Kill-Switch & Turn Speech Coordination ── */
  function syncMuteBtn() {
    if (!muteStripBtn) return;
    muteStripBtn.setAttribute('aria-pressed', String(meetingMuted));
    muteStripBtn.textContent = t(meetingMuted ? 'strip.muted' : 'strip.mute');
    if (meetingMuted) muteStripBtn.dataset.state = 'warn';
    else muteStripBtn.removeAttribute('data-state');
  }

  function setMeetingMute(on, { persist = true } = {}) {
    const next = Boolean(on);
    if (next === meetingMuted) return;
    meetingMuted = next;
    document.body.dataset.meetingMuted = String(meetingMuted);
    if (meetingMuted) {
      preMuteTts = voice.getTtsEnabled();
      voice.interrupt();
      voice.setTtsEnabled(false);
      hudPopups.pauseActiveMedia();
    } else {
      voice.setTtsEnabled(preMuteTts);
    }
    syncMuteBtn();
    statusDeck.syncAuthorityDeck();
    if (persist) getAuthPrefs()?.savePrefs({ meeting_mute: meetingMuted });
  }

  muteStripBtn?.addEventListener('click', () => setMeetingMute(!meetingMuted));
  stageZenMicBtn?.addEventListener('click', () => voice.toggleMic());

  function observeState(state, meta = {}) {
    if (isWorking?.() && greetingPlan?.controller) pauseGreetingPreparation({ retry: true });
    const latestTurn = (state.turns || []).at(-1) || null;
    const voiceState = latestTurn?.delegated_job && !latestTurn.weather_job
      ? { ...state, turns: [...state.turns.slice(0, -1), { ...latestTurn, weather_job: latestTurn.delegated_job }] }
      : state;
    voice.observeState(voiceState, { initial: meta.initial });
    syncVoiceUi();
  }

  function onLinkChange(info, wasLive) {
    if (wasLive && (info.mode !== 'live' || !info.online)) voice.connectionInterrupted?.();
    else if (info.mode === 'live' && info.online && !wasLive) voice.connectionRestored?.();
  }

  function stopSpeech() {
    voice.interrupt();
    syncVoiceUi('voice.interrupted');
  }

  function interruptOrCancel() {
    const wasSpeaking = voice.isSpeaking() || voice.isBusy?.();
    voice.interrupt();
    if (wasSpeaking) { syncVoiceUi('voice.interrupted'); return; }
    hudPopups.pauseMedia();
    const active = (api.getState().turns || []).find((tr) => tr.status === 'thinking' || tr.status === 'saving');
    if (active) api.postAction('cancel', { turn_id: active.id }).catch(reportFailure);
    syncVoiceUi('voice.interrupted');
  }

  function speakTurn(turn) {
    if (!turn?.reply) return;
    if (meetingMuted) setMeetingMute(false);
    voice.prepareOutput();
    void voice.speakText(turn.reply, { category: 'reply', optional: false });
  }

  function speakBriefing(text) {
    if (!meetingMuted && voice.getTtsEnabled() && text) {
      voice.prepareOutput();
      void voice.speakText(text, { category: 'reply', optional: true });
    }
  }

  return {
    voice,
    isMicActive: () => voiceMicActive,
    isSpeaking: () => voiceSpeaking,
    isMeetingMuted: () => meetingMuted,
    getTtsEnabled: () => voice.getTtsEnabled(),
    setTtsEnabled: (on) => voice.setTtsEnabled(on),
    toggleTts: () => voice.setTtsEnabled(!voice.getTtsEnabled()),
    toggleMic: () => voice.toggleMic(),
    prepareOutput: () => voice.prepareOutput(),
    userAction: (verb, payload, state, opts) => voice.userAction(verb, payload, state, opts),
    silenceWeather: (turnId) => voice.silenceWeather(turnId),
    acceptWake: (ticket) => voice.acceptWake(ticket),
    speakBadgeGreeting,
    pauseGreetingPreparation,
    prepareGreetingAfterSettings,
    observeState,
    onLinkChange,
    stopSpeech,
    interruptOrCancel,
    speakTurn,
    speakBriefing,
    setMeetingMute,
    toggleMeetingMute: () => setMeetingMute(!meetingMuted),
    syncVoiceUi,
    refreshI18n() {
      syncMuteBtn();
      syncVoiceUi();
    },
  };
}
