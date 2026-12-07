import { buildGreetingSpeech } from './badge.js';
import { t } from './i18n.js';
import { DEFAULT_SPEECH_SPEED, readSpeechSpeed, writeSpeechSpeed } from './voice-audio-utils.js';

export function createVoiceSettingsAudio({ doc, api, badge, opening, hudPopups, isWorking, els, getVoice }) {
  const {
    badgeGreetingLineEl, badgeSpeakBtnEl, roomSlider, roomValue, roomPreview,
    roomStatus, roomResetBtn, speedSlider, speedValue, speedResetBtn, settingsDialog,
  } = els;
  let badgeVoiceAttempt = 0;
  let greetingPlan = null;
  let greetingTimer = 0;

  /* ── Opening Greeting Pre-Warm & Badge Voice Feedback ── */
  const badgeVoiceFeedback = [
    badgeGreetingLineEl,
    badgeSpeakBtnEl?.closest('.moss-row'),
  ].filter(Boolean).map((anchor) => {
    const status = doc.createElement('p');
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
    const voice = getVoice();
    const plan = greetingPlan;
    if (!plan || plan.controller) return;
    if (performance.now() > plan.deadline || !voice.getTtsEnabled()) {
      greetingPlan = null;
      setBadgeVoiceFeedback('badge.greeting_deferred');
      return;
    }
    if (api.getMode() !== 'live' || doc.hidden || !doc.hasFocus() || opening.isActive()
        || doc.querySelector('dialog[open]') || isWorking?.() || voice.isSpeaking() || voice.isMicActive()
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
    const voice = getVoice();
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
    const voice = getVoice();
    const attempt = ++badgeVoiceAttempt;
    pauseGreetingPreparation({ retry: true });
    setBadgeVoiceFeedback('voice.preparing');
    const result = await voice.speakText(speech, { category: 'reply', optional: true, useGreetingCache: true });
    if (attempt === badgeVoiceAttempt) {
      setBadgeVoiceFeedback(result === true || result === 'stopped' ? null : 'voice.' + result);
    }
  }

  function pauseActiveGreeting() {
    if (greetingPlan?.controller) pauseGreetingPreparation({ retry: true });
  }

  function bindRoomControls(eventTarget) {
    const voice = getVoice();
    let roomAudition = null;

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

    function syncSpeechSpeed() {
      if (!speedSlider || !speedValue) return;
      const spd = readSpeechSpeed();
      speedSlider.value = spd.toFixed(2);
      speedSlider.setAttribute('aria-valuetext', `${spd.toFixed(2)}x`);
      speedValue.value = `${spd.toFixed(2)}x`;
    }

    function changeSpeechSpeed(value) {
      stopRoomAudition();
      const spd = writeSpeechSpeed(value);
      syncSpeechSpeed();
      window.dispatchEvent(new CustomEvent('moss-speech-speed-changed', { detail: { speed: spd } }));
    }

    roomSlider?.addEventListener('input', () => changeSpeechRoom(roomSlider.valueAsNumber));
    roomResetBtn?.addEventListener('click', () => changeSpeechRoom(100));
    speedSlider?.addEventListener('input', () => changeSpeechSpeed(speedSlider.valueAsNumber));
    speedResetBtn?.addEventListener('click', () => changeSpeechSpeed(DEFAULT_SPEECH_SPEED));
    if (settingsDialog) {
      settingsDialog.addEventListener('close', () => {
        stopRoomAudition();
        prepareGreetingAfterSettings();
      });
      new MutationObserver(() => {
        if (settingsDialog.open) pauseGreetingPreparation();
      }).observe(settingsDialog, { attributes: true, attributeFilter: ['open'] });
    }
    eventTarget.addEventListener('moss-speech-pending', pauseActiveGreeting);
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
    syncSpeechSpeed();
  }

  return { bindRoomControls, pauseActiveGreeting, pauseGreetingPreparation, prepareGreetingAfterSettings, speakBadgeGreeting };
}
