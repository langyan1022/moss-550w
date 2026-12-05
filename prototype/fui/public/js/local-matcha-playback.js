import { conversationSpeech, explicitRecitation, speechSegments } from '/static/speech-delivery.js?v=v5-erhua';
import { requestVoice } from './voice-audio-utils.js';
import { planLocalSpeech } from './local-speech-plan.js';
import { createLocalSpeechTurn } from './local-speech-turn.js';

export function createLocalMatchaPlayback(speakText) {
  let active;

  function cancel() {
    active?.queue.cancel();
  }

  function observe(turn, history, { allowed, hasOutput, space }) {
    if (active && active.id !== turn.id) {
      cancel();
      active = undefined;
    }
    const final = turn.status === 'replied';
    const ready = allowed && turn.source === 'holo' && !turn.transport && !turn.narration && !turn.media &&
      turn.local_matcha_schedule && !explicitRecitation(turn.user) && (final || turn.status === 'thinking');
    if (!ready) {
      cancel();
      return Boolean(active);
    }
    const emotionMeta = final ? turn.emotion : turn.local_matcha_schedule;
    const delivery = conversationSpeech(final ? turn : {
      ...turn, status: 'replied', reply: turn.partial_reply, emotion: emotionMeta,
    }, history);
    const { text, category, expression, emotion } = delivery;
    const supported = Boolean(text) && ['reply', 'warm'].includes(category) && !delivery.narration;
    if (active) {
      if (!supported || active.category !== category || active.expression !== expression || active.emotion !== emotion) {
        cancel();
      } else {
        active.queue.update(text, final);
      }
      return true;
    }
    if (!supported) return !final;
    if (!final && !hasOutput) return true;
    if (!planLocalSpeech(text, { final }).length) return !final;

    const queue = createLocalSpeechTurn(async (unit, signal, decode) => {
      const clips = [];
      for (const { caption, spoken } of speechSegments(unit.text, category)) {
        const response = await requestVoice(spoken, category, undefined, signal, space, emotion, turn.id);
        if (response.status !== 200 || response.headers.get('X-MOSS-Voice') !== 'CPU-ONNX' ||
            !response.headers.get('Content-Type')?.startsWith('audio/wav')) {
          await response.body?.cancel();
          throw new Error('Two-step Matcha did not return WAV audio');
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
