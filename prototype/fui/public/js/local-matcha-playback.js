import { conversationSpeech, explicitRecitation, speechSegments } from '/static/speech-delivery.js?v=v5-erhua';
import { shouldDeferStreamingSpeech } from '../../../fui-core/streaming-vox-queue.js';
import { requestVoice } from './voice-audio-utils.js';
import { planLocalSpeech } from './local-speech-plan.js';
import { createLocalSpeechTurn } from './local-speech-turn.js';

export function createLocalMatchaPlayback(speakText) {
  let active;

  function cancel() {
    active?.queue.cancel();
  }

  function observe(turn, history, { allowed, hasOutput, space, onlineStream = false, canSpeak = () => true }) {
    if (active && (active.id !== turn.id || active.queue.signal.aborted)) {
      cancel();
      active = undefined;
    }
    const final = turn.status === 'replied';
    const scheduleOk = onlineStream || Boolean(turn.local_matcha_schedule);
    const ready = allowed && turn.source === 'holo' && !turn.transport && !turn.narration && !turn.media &&
      scheduleOk && !explicitRecitation(turn.user) && (final || turn.status === 'thinking');
    if (!ready) {
      const hadActive = Boolean(active);
      cancel();
      if (onlineStream || !final) active = undefined;
      return !onlineStream && hadActive;
    }
    if (onlineStream && final && !active) return false;
    const emotionMeta = final ? turn.emotion : (turn.local_matcha_schedule || (turn.partial_emotion ? { id: turn.partial_emotion } : null));
    const delivery = conversationSpeech(final ? turn : {
      ...turn, status: 'replied', reply: turn.partial_reply, emotion: emotionMeta,
    }, history);
    const { text, category, expression, emotion } = delivery;
    const deferOnline = onlineStream && !final && shouldDeferStreamingSpeech(text).defer;
    const supported = Boolean(text) && !deferOnline && ['reply', 'warm'].includes(category) && !delivery.narration;
    if (active) {
      if (!supported || active.category !== category || active.expression !== expression || active.emotion !== emotion) {
        cancel();
        if (onlineStream) { active = undefined; return !final; }
      } else {
        active.queue.update(text, final);
      }
      return true;
    }
    if (!supported) return !final;
    if (!final && !hasOutput) return true;
    if (!planLocalSpeech(text, { final }).length) return !final;
    if (!canSpeak()) return false;

    const queue = createLocalSpeechTurn(async (unit, signal, decode) => {
      const clips = [];
      for (const { caption, spoken } of speechSegments(unit.text, category)) {
        const response = await requestVoice(spoken, category, undefined, signal, space, emotion, onlineStream ? undefined : turn.id);
        const badHeader = !onlineStream && response.headers.get('X-MOSS-Voice') !== 'CPU-ONNX';
        if (response.status !== 200 || badHeader ||
            !response.headers.get('Content-Type')?.startsWith('audio/wav')) {
          await response.body?.cancel();
          throw new Error('Incremental speech synthesis did not return WAV audio');
        }
        const audio = await decode(await response.arrayBuffer());
        clips.push({ audio, caption, shortCue: false });
      }
      return clips;
    });
    active = { id: turn.id, category, expression, emotion, queue };
    queue.update(text, final);
    void speakText('', { category, expression, emotion, emotionMeta, space, turnId: turn.id,
      signal: queue.signal, incremental: queue }).finally(() => queue.cancel());
    return true;
  }

  return { observe, cancel };
}
