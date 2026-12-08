import { activateVoice } from './agent-voice.moss.js?v=fui-live';
import { normalizeSpoken } from '/static/voice-wake.js?v=spoken-stop';
import { classifyPlaybackUtterance, createSlidingVoiceGate, isPlaybackEcho } from './duplex-policy.js';
import { safeUuid } from './safe-web.js';

const ACTIVE = new Set(['thinking', 'pending', 'saving']);
const CALENDAR = new Set(['calendar_create', 'calendar_reschedule', 'calendar_cancel']);
const STOP_SPEECH = /^(?:停止播报|(?:先)?别(?:继续)?(?:说|播报)了|不用(?:继续)?说了|不要继续说了)$/u;
const candidateTicket = /^#native-wake=([A-Za-z0-9_-]{16,128})$/u;
const MIC_PRELOAD_MS = 25000;

function nativeListenEnabled() {
  try { return localStorage.getItem('moss.voice.nativeNext') === 'on'; } catch { return false; }
}

export function createDuplexVoice(output, {
  getMode, getState, onTranscript, onMicState, onMicFrame, onStatus, focusComposer, targetsPlayback,
}) {
  const button = document.createElement('button');
  button.append(document.createElement('span'));
  const checkbox = () => Object.assign(document.createElement('input'), {type: 'checkbox'});
  const wake = checkbox(), wakeInterrupt = checkbox();
  const message = document.getElementById('comms-input');
  const controls = {mic: button, 'mic-state': document.createElement('small'), 'wake-listen': wake,
    'wake-interrupt': wakeInterrupt, 'wake-status': document.createElement('small'),
    interrupt: document.getElementById('comms-interrupt'), message};
  let recordState = false, changeDevice, lastChat, lastOwner, lastMode, microphonePreparation;
  const voiceGate = createSlidingVoiceGate({ windowSize: 10, minHits: 8, rmsThreshold: 0.024 });
  let backchannelResumeTimer = 0;
  let bargeInPaused = false;
  let speechStartedAt = 0;
  let lastSpeechEndedAt = 0;

  function clearBackchannelResume() {
    clearTimeout(backchannelResumeTimer);
    backchannelResumeTimer = 0;
  }

  function settleBargeInPause() {
    clearBackchannelResume();
    if (!bargeInPaused) return;
    bargeInPaused = false;
    if (output.isPaused?.()) output.resumeSpeech?.();
  }

  function armBackchannelResume() {
    clearBackchannelResume();
    bargeInPaused = true;
    backchannelResumeTimer = setTimeout(() => {
      backchannelResumeTimer = 0;
      if (!capture?.processingInput?.()) settleBargeInPause();
    }, 2400);
  }

  try {
    const previous = localStorage.getItem('moss.conversation.micDevice');
    if (previous && localStorage.getItem('moss-fui.mic') === null) output.setMicDevice(previous);
  } catch { /* Storage is optional for capture. */ }

  function speakStatus(detail) {
    onStatus(recordState ? 'voice.listening' : 'voice.ready', detail);
  }

  function interruptSpeech() {
    clearBackchannelResume();
    bargeInPaused = false;
    voiceGate.reset();
    if (!(output.isSpeaking() || output.isBusy?.() || output.isPaused?.())) return false;
    output.interrupt();
    return true;
  }

  function syncWakeState({enabled, interrupt, detail}) {
    const settingsWake = document.getElementById('set-wake');
    const settingsInterrupt = document.getElementById('set-barge');
    if (settingsWake) settingsWake.checked = enabled;
    if (settingsInterrupt) { settingsInterrupt.checked = interrupt; settingsInterrupt.disabled = !enabled; }
    speakStatus(detail);
  }

  function preparationAllowed(state) {
    return state?.speech_prepare === true && output.getTtsEnabled() &&
      !output.isSpeaking() && visible() && !state.turns?.some(turn => ACTIVE.has(turn.status));
  }

  function activityPreloadEnabled(state) {
    return state?.speech_mic_warm === true && state.speech_mic_warm_on_activity === true &&
      state.model_id !== 'local';
  }

  function prepareImports() {
    if (document.body?.dataset?.authRole === 'C' || !preparationAllowed(getState())) return false;
    return output.prepareImports();
  }

  function releaseMicrophone(key) {
    if (document.body?.dataset?.authRole === 'C') return;
    void fetch('/api/prepare-speech', {
      method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({mic:key, release:true}), keepalive:true,
    }).catch(() => {});
  }

  function releasePreparation() {
    const lease = microphonePreparation;
    if (!lease) return;
    microphonePreparation = null;
    lease.signal.removeEventListener('abort', releasePreparation);
    releaseMicrophone(lease.key);
  }

  function prepareForSpokenInput(signal) {
    const state = getState();
    if (document.body?.dataset?.authRole === 'C' || !preparationAllowed(state) || !output.isOutputReady?.()) return false;
    if (!signal || !activityPreloadEnabled(state) || targetsPlayback?.()) return prepareImports();
    if (signal.aborted) return false;
    const now = performance.now();
    if (microphonePreparation &&
        (microphonePreparation.signal !== signal || now - microphonePreparation.started >= MIC_PRELOAD_MS)) {
      releasePreparation();
    }
    if (microphonePreparation) return true;
    const lease = {key:safeUuid().replaceAll('-', ''), signal, started:now};
    microphonePreparation = lease;
    signal.addEventListener('abort', releasePreparation, {once:true});
    void fetch('/api/prepare-speech', {
      method:'POST', headers:{'Content-Type':'application/json', 'X-MOSS-Voice-Activity':'1'},
      body:JSON.stringify({mic:lease.key}),
    }).then(response => {
      if (microphonePreparation !== lease) {
        if (response.ok) releaseMicrophone(lease.key);
      } else if (!response.ok || response.headers.get('X-MOSS-Mic-Prepared') !== '1') {
        releasePreparation();
        prepareImports();
      }
    }).catch(() => {
      if (microphonePreparation === lease) {
        releasePreparation();
        prepareImports();
      }
    });
    return true;
  }

  const capture = activateVoice({controls, contextKey: () => getState()?.chat_id,
    bindInputs(onChange) {
      changeDevice = onChange;
      return {
        get value() { return output.getMicDevice(); },
        commit: id => output.setMicDevice(id),
        setTrack: (track, meta) => output.setActiveMicInfo?.(track, meta),
      };
    },
    onCaptureState({recording}) { recordState = recording; onMicState({active: recording}); },
    onWakeState: syncWakeState,
    status: speakStatus,
    onVoiceprintRejected() {
      voiceGate.reset();
      settleBargeInPause();
      onStatus('voice.voiceprint_ignored');
    },
    onUtteranceSettled: settleBargeInPause,
    draw: (time, freq, sampleRate) => {
      onMicFrame(time ? {time, freq, sampleRate} : null);
      if (time && output.isSpeaking?.() && !output.isPaused?.() && (recordState || wakeInterrupt.checked)) {
        const now = performance.now();
        const echoMatch = speechStartedAt > 0 && now - speechStartedAt < 160;
        const gate = voiceGate.push(time, { echoMatch, speakerRms: output.getSpeakerRms?.() || 0, now });
        if (gate.triggered) {
          voiceGate.reset();
          if (output.pauseSpeech?.()) armBackchannelResume();
        }
      }
    },
    pendingCalendar: () => getState()?.turns?.find(row => row.status === 'pending' && CALENDAR.has(row.desktop_confirmation?.action))?.id,
    replaceableReply: () => getState()?.turns?.find(row => row.status === 'thinking' && row.conversation_replaceable === true)?.id,
    targetsPlayback,
    onNextListening: prepareImports,
    onActualSpeech: prepareForSpokenInput,
    onAcceptedWake: prepareImports,
    onInterrupt: interruptSpeech,
    send: (text, calendarTurn, replyTurn, voiceAcoustics = null) => {
      clearBackchannelResume();
      voiceGate.reset();
      const now = performance.now();
      if (output.isSpeaking?.() || output.isPaused?.() ||
          (lastSpeechEndedAt > 0 && now - lastSpeechEndedAt < 1200)) {
        const echo = isPlaybackEcho(text, output.getRecentSpokenTexts?.(6000) || []);
        if (echo.isEcho) {
          if (output.isPaused?.()) output.resumeSpeech?.();
          return true;
        }
      }
      if (output.isSpeaking?.() || output.isPaused?.()) {
        const verdict = classifyPlaybackUtterance(text, {
          speakingStatement: output.isSpeakingStatement?.() !== false,
        });
        if (verdict.action === 'resume') {
          if (output.isPaused?.()) output.resumeSpeech?.();
          onStatus('voice.resumed');
          return true;
        }
        if (verdict.action === 'interrupt' && !verdict.shouldSubmit) {
          interruptSpeech();
          return true;
        }
        if (verdict.action === 'interrupt' && verdict.shouldSubmit) {
          interruptSpeech();
          return onTranscript(text, {spoken: true, calendarTurn, replyTurn, voiceAcoustics});
        }
      }
      return STOP_SPEECH.test(normalizeSpoken(text)) && interruptSpeech() ? true :
        onTranscript(text, {spoken: true, calendarTurn, replyTurn, voiceAcoustics});
    },
    submitOverlappingDecision({original, filtered, turnId, calendarTurn, heardInPlayback}) {
      if (!turnId || heardInPlayback || !/^(?:确认|取消|算了|保留|不)/u.test(normalizeSpoken(original))) return null;
      const shortDecline = !filtered && /^(?:取消|算了)$/u.test(normalizeSpoken(original));
      if (!shortDecline && normalizeSpoken(original) !== normalizeSpoken(filtered)) return Promise.resolve(false);
      return onTranscript(original, {spoken: true, calendarTurn, overlapTurn: turnId});
    },
  });

  function visible() {
    return !document.hidden && document.hasFocus() && !document.querySelector('dialog[open]') && getMode() === 'live';
  }

  async function wakeAction(action, payload) {
    const response = await fetch(`/api/wake/${action}`, {method: 'POST',
      headers: {'Content-Type':'application/json'}, body:JSON.stringify(payload)});
    if (!response.ok) throw new Error('Wake offer expired');
    return response;
  }

  async function acceptWake(ticket) {
    if (!visible() || typeof ticket !== 'string') return;
    try {
      const {grant, listen_next} = await (await wakeAction('claim', {ticket})).json();
      if (!visible() || !message?.getClientRects().length) return;
      if (!message.value.trim() && !message.closest('form')?.contains(document.activeElement)) focusComposer();
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))); // fui-lint-ignore: R15 one-shot double-rAF paint barrier before confirming wake-shown
      if (!visible() || !message.getClientRects().length) return;
      await wakeAction('shown', {ticket, grant});
      const chat = getState()?.chat_id;
      if (listen_next && chat && nativeListenEnabled()) {
        void capture.listenAfterWake(() => visible() && nativeListenEnabled() && !message.value.trim() &&
          getState()?.chat_id === chat && !output.isSpeaking() && !output.isBusy?.() &&
          !getState()?.turns.some(turn => ACTIVE.has(turn.status)));
      }
    } catch { /* The native wake launcher handles an unacknowledged offer. */ }
  }

  const wakeUrl = new URL(location.href);
  let coldTicket = wakeUrl.hash.match(candidateTicket)?.[1];
  if (wakeUrl.hash.startsWith('#native-wake=')) {
    wakeUrl.hash = '';
    history.replaceState(history.state, '', wakeUrl);
  }
  function acceptColdWake() {
    if (!coldTicket || !getState()?.chat_id || !visible()) return;
    const ticket = coldTicket;
    coldTicket = null;
    void acceptWake(ticket);
  }
  window.addEventListener('focus', acceptColdWake);
  document.addEventListener('visibilitychange', acceptColdWake);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) releasePreparation();
  });
  window.addEventListener('moss-speech-start', () => {
    speechStartedAt = performance.now();
    lastSpeechEndedAt = 0;
    voiceGate.reset();
  });
  for (const evName of ['moss-speech-end', 'moss-speech-stop', 'moss-speech-error']) {
    window.addEventListener(evName, () => {
      speechStartedAt = 0;
      lastSpeechEndedAt = performance.now();
      clearBackchannelResume();
      bargeInPaused = false;
      voiceGate.reset();
    });
  }
  window.addEventListener('pagehide', () => {
    clearBackchannelResume();
    voiceGate.reset();
    releasePreparation();
  });

  function setChecked(control, enabled) {
    control.checked = Boolean(enabled);
    control.dispatchEvent(new Event('change'));
  }

  let wakePreference = wake.checked, bargePreference = wakeInterrupt.checked;
  let localVoiceSuspended = false;

  function applyLocalVoicePreferences() {
    const wakeOn = !localVoiceSuspended && wakePreference;
    const bargeOn = !localVoiceSuspended && bargePreference;
    if (getMode() === 'live') {
      setChecked(wake, wakeOn);
      setChecked(wakeInterrupt, bargeOn);
    } else {
      output.setWakeEnabled(wakeOn);
      output.setBargeInEnabled(bargeOn);
    }
  }

  return {...output,
    toggleMic() {
      if (getMode() !== 'live') return output.toggleMic();
      if (!capture.active()) output.silenceWeather();
      output.prepareOutput();
      return capture.toggle();
    },
    stopMic: () => { capture.stop(); output.stopMic(); },
    connectionInterrupted() {
      releasePreparation();
      output.releaseSessionWarm?.('idle');
      output.cancelLocalMatchaSpeech();
      capture.pause?.('连接中断，已暂停语音监听。');
    },
    connectionRestored() {
      applyLocalVoicePreferences();
      capture.resumeWake?.();
    },
    isMicActive: () => getMode() === 'live' ? recordState : output.isMicActive(),
    interrupt: () => output.interrupt(),
    setTtsEnabled(on, opts) {
      output.setTtsEnabled(on, opts);
      if (on) output.prepareOutput();
      else releasePreparation();
    },
    setStreamSpeechReady: (on) => output.setStreamSpeechReady?.(on),
    setMicDevice(id) {
      if (getMode() === 'live') {
        changeDevice?.(id);
      } else {
        output.setMicDevice(id);
        if (output.isMicActive?.()) {
          output.stopMic();
          void output.toggleMic();
        }
      }
    },
    setWakeEnabled(enabled) {
      wakePreference = Boolean(enabled);
      if (!localVoiceSuspended) applyLocalVoicePreferences();
    },
    setBargeInEnabled(enabled) {
      bargePreference = Boolean(enabled);
      if (!localVoiceSuspended) applyLocalVoicePreferences();
    },
    suspendLocalVoice() {
      if (localVoiceSuspended) return;
      localVoiceSuspended = true;
      applyLocalVoicePreferences();
    },
    resumeLocalVoice() {
      if (!localVoiceSuspended) return;
      localVoiceSuspended = false;
      applyLocalVoicePreferences();
    },
    acceptWake,
    observeState(state, options) {
      const switched = (lastChat && state.chat_id !== lastChat) || (lastOwner && state.owner_code !== lastOwner);
      if (switched) {
        capture.pause?.('已停止上一段语音输入。');
        output.stopMic();
        interruptSpeech();
        capture.resumeWake?.();
      }
      const mode = getMode();
      if (mode !== 'live' || state.speech_prepare !== true || !activityPreloadEnabled(state)) releasePreparation();
      if (mode !== 'live') output.releaseSessionWarm?.('idle');
      if (lastMode === 'live' && mode !== 'live') capture.stop();
      if (lastMode && lastMode !== 'live' && mode === 'live') output.stopMic();
      lastChat = state.chat_id;
      lastOwner = state.owner_code;
      lastMode = mode;
      if (switched) output.silenceWeather();
      output.observeState(state, {initial: options?.initial === true || Boolean(switched),
        inputBusy: mode === 'live' ? capture.processingInput() : output.isMicActive()});
      acceptColdWake();
    },
  };
}
