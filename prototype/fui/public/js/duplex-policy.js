/**
 * MOSS v9.1 Local Full-Duplex Policy Primitives (Sage-Interaction inspired).
 * Pure ESM with zero browser globals so both browser FUI and Node tests can import directly.
 *
 * Four core primitives:
 *  1) createOutputEpoch()          — monotonic output generation guard to drop stale WAV/captions.
 *  2) classifyPlaybackUtterance()  — statement short-backchannel in-place resume vs hard interrupt/correction.
 *  3) createSlidingVoiceGate()     — 8/10 sliding-window voiced-frame barge-in detector with echo suppression.
 *  4) createDeferredSpeakQueue()   — two-phase delegation announcement queue with readyAt/idleAt/spokenAt tracking.
 */

const QUESTION_OR_CONFIRM_RE = /[?？]|[吗么呢](?:[，。！,!.\s”」』]|$)|是否|要不要|好不好|行不行|可不可以|能不能|对不对|确认|请回答|请回复/u;

const HARD_STOP_RE = /^(?:(?:嗯{1,2}|好|行|对)[，,、\s]*)?(?:等一下|等一等|等等|停|停下|停一下|先停|先停一下|停止|停止播报|(?:先)?别(?:继续)?(?:说|讲|播|播报)了|不用(?:继续)?(?:说|讲|播|播报)了|不要(?:继续)?(?:说|讲|播|播报)了|打住|暂停(?:播报)?|闭嘴|stop|wait|hold\s+on|pause)$/iu;

const PURE_BACKCHANNEL_RE = /^(?:(?:嗯[，,、\s]*){1,3}|嗯哼|(?:嗯{1,2}[，,、\s]*)?(?:对(?:对|的)?|好(?:好|的)?|行(?:行)?|明白(?:了)?|知道了|了解了?|懂了|收到|没错|是的|哦{1,2}|噢{1,2})|ok|okay|got\s+it|go\s+on|continue|uh[\s-]?huh|mm[\s-]?hmm|mhm)$/iu;

// SenseVoice frequently transcribes "嗯，你继续" as "文，你继续"; keep standalone "文" / "文文" as valid speech.
const CONTINUE_BACKCHANNEL_RE = /^(?:(?:嗯{1,2}|好|行|对)[，,、\s]*|文[，,、]\s*)?(?:你)?继续(?:说|讲|播|播报)?(?:吧)?$/u;

const CORRECTION_PREFIX_RE = /^(?:嗯{1,2}|对|好|行|哦|噢)[，,、\s]+(.+)$/u;

const TRAILING_PUNCT_RE = /[。．.!！~～…，,、\s]+$/u;
const LEADING_PUNCT_RE = /^[。．.!！~～…，,、\s]+/u;

/**
 * Create a monotonic output epoch guard.
 * Incrementing on interrupt/topic-switch guarantees stale in-flight audio or captions are dropped.
 */
export function createOutputEpoch(initial = 0) {
  let epoch = Number.isInteger(initial) && initial >= 0 ? initial : 0;
  return {
    reset() { epoch = 0; },
    nextEpoch() {
      epoch += 1;
      return epoch;
    },
    currentEpoch() {
      return epoch;
    },
    isCurrent(candidate) {
      return Number.isInteger(candidate) && candidate === epoch;
    },
    isStale(candidate) {
      return !Number.isInteger(candidate) || candidate !== epoch;
    },
    syncEpoch(candidate) {
      if (Number.isInteger(candidate) && candidate > epoch) {
        epoch = candidate;
      }
      return epoch;
    },
  };
}

/**
 * Determine whether the currently playing assistant utterance is a declarative statement
 * (eligible for short-backchannel in-place resume) rather than a question or confirmation prompt.
 */
export function isStatementSpeech(text) {
  const spoken = String(text || '').trim();
  if (!spoken) return false;
  return !QUESTION_OR_CONFIRM_RE.test(spoken);
}

/**
 * Classify user speech heard during MOSS playback.
 * Distinguishes short backchannels ("嗯/嗯嗯/对/好/行/明白/继续/你继续/文，你继续")
 * from hard interrupts ("等一下/停"), questions ("嗯？"), corrections ("嗯，换成上海"),
 * and new requests (standalone "文", "文，你继续查天气").
 */
export function classifyPlaybackUtterance(text, { speakingStatement = true } = {}) {
  const raw = String(text ?? '').trim();
  if (!raw) {
    return {
      action: 'ignore',
      kind: 'empty',
      resumeInPlace: false,
      shouldInterrupt: false,
      shouldSubmit: false,
      reason: 'empty',
      normalized: '',
    };
  }

  const hasQuestionMark = /[?？]/u.test(raw);
  const normalized = raw.replace(LEADING_PUNCT_RE, '').replace(TRAILING_PUNCT_RE, '').trim();

  if (!normalized) {
    return {
      action: 'ignore',
      kind: 'empty',
      resumeInPlace: false,
      shouldInterrupt: false,
      shouldSubmit: false,
      reason: 'empty',
      normalized: '',
    };
  }

  if (hasQuestionMark) {
    return {
      action: 'interrupt',
      kind: 'question',
      resumeInPlace: false,
      shouldInterrupt: true,
      shouldSubmit: true,
      reason: 'question',
      normalized,
    };
  }

  if (HARD_STOP_RE.test(normalized)) {
    return {
      action: 'interrupt',
      kind: 'stop_command',
      resumeInPlace: false,
      shouldInterrupt: true,
      shouldSubmit: false,
      reason: 'stop_command',
      normalized,
    };
  }

  if (speakingStatement && (PURE_BACKCHANNEL_RE.test(normalized) || CONTINUE_BACKCHANNEL_RE.test(normalized))) {
    return {
      action: 'resume',
      kind: 'backchannel',
      resumeInPlace: true,
      shouldInterrupt: false,
      shouldSubmit: false,
      reason: 'backchannel',
      normalized,
    };
  }

  if (!speakingStatement) {
    return {
      action: 'interrupt',
      kind: 'new_request',
      resumeInPlace: false,
      shouldInterrupt: true,
      shouldSubmit: true,
      reason: 'not_statement',
      normalized,
    };
  }

  if (CORRECTION_PREFIX_RE.test(normalized)) {
    return {
      action: 'interrupt',
      kind: 'correction',
      resumeInPlace: false,
      shouldInterrupt: true,
      shouldSubmit: true,
      reason: 'correction',
      normalized,
    };
  }

  return {
    action: 'interrupt',
    kind: 'new_request',
    resumeInPlace: false,
    shouldInterrupt: true,
    shouldSubmit: true,
    reason: 'new_request',
    normalized,
  };
}

function computeFrameRms(frameOrRms) {
  if (typeof frameOrRms === 'number') {
    return Number.isFinite(frameOrRms) && frameOrRms >= 0 ? frameOrRms : 0;
  }
  if (!frameOrRms || typeof frameOrRms.length !== 'number' || frameOrRms.length === 0) {
    return 0;
  }
  let sum = 0;
  for (let i = 0; i < frameOrRms.length; i += 1) {
    const v = frameOrRms[i];
    sum += v * v;
  }
  return Math.sqrt(sum / frameOrRms.length);
}

/**
 * Create a sliding-window voiced-frame barge-in detector (default 8/10 frames >= 0.024 RMS).
 * Prevents inter-syllable dips from resetting progress, while clearing on echoMatch to prevent echo false-stops.
 */
export function createSlidingVoiceGate({
  windowSize = 10,
  minHits = 8,
  rmsThreshold = 0.024,
  echoMargin = 1.35,
  echoFloorOffset = 0.015,
  echoTailMs = 450,
} = {}) {
  const size = Math.max(1, Math.floor(windowSize));
  const needed = Math.max(1, Math.min(size, Math.floor(minHits)));
  const baseThreshold = Number.isFinite(rmsThreshold) && rmsThreshold > 0 ? rmsThreshold : 0.024;
  const ring = [];
  let hits = 0;
  let lastSpeakerRms = 0;
  let lastSpeakerAt = -Infinity;

  return {
    push(frameOrRms, { echoMatch = false, threshold, speakerRms = 0, now = Date.now() } = {}) {
      const rms = computeFrameRms(frameOrRms);
      const effThreshold = Number.isFinite(threshold) && threshold > 0 ? threshold : baseThreshold;
      const stamp = Number.isFinite(now) ? now : Date.now();
      const liveSpeaker = Number.isFinite(speakerRms) && speakerRms > 0.012 ? speakerRms : 0;
      if (liveSpeaker) {
        lastSpeakerRms = liveSpeaker;
        lastSpeakerAt = stamp;
      }
      const elapsed = Math.max(0, stamp - lastSpeakerAt);
      const effectiveSpeakerRms = liveSpeaker || (elapsed < echoTailMs
        ? lastSpeakerRms * (1 - elapsed / echoTailMs) : 0);
      const echoFloorActive = effectiveSpeakerRms > 0.012;
      const dynamicThreshold = echoFloorActive
        ? Math.min(0.18, Math.max(effThreshold, effectiveSpeakerRms * echoMargin + echoFloorOffset))
        : effThreshold;
      if (echoMatch) {
        ring.length = 0;
        hits = 0;
        return {
          triggered: false,
          voiced: false,
          echoSuppressed: true,
          hits: 0,
          windowLength: 0,
          rms,
          dynamicThreshold,
          echoFloorActive,
        };
      }
      const voiced = rms >= dynamicThreshold;
      const bit = voiced ? 1 : 0;
      ring.push(bit);
      hits += bit;
      if (ring.length > size) {
        hits -= ring.shift();
      }
      return {
        triggered: hits >= needed,
        voiced,
        echoSuppressed: false,
        hits,
        windowLength: ring.length,
        rms,
        dynamicThreshold,
        echoFloorActive,
      };
    },
    reset() {
      ring.length = 0;
      hits = 0;
      lastSpeakerRms = 0;
      lastSpeakerAt = -Infinity;
    },
    snapshot() {
      return {
        windowSize: size,
        minHits: needed,
        rmsThreshold: baseThreshold,
        hits,
        windowLength: ring.length,
      };
    },
  };
}

function normalizeEchoText(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase().replace(/\s+/gu, '')
    .replace(/bilibili|b站/gu, '哔哩哔哩')
    .replace(/moss|莫斯|摩斯/gu, 'moss')
    .replace(/[\p{P}\p{S}\s]/gu, '');
}

function lcsRatio(needle, haystack) {
  if (!needle || !haystack) return 0;
  const row = new Uint16Array(needle.length + 1);
  for (const char of haystack) {
    let previous = 0;
    for (let i = 1; i <= needle.length; i += 1) {
      const saved = row[i];
      row[i] = needle[i - 1] === char ? previous + 1 : Math.max(row[i], row[i - 1]);
      previous = saved;
    }
  }
  return row[needle.length] / needle.length;
}

/** Classify a transcript against recently spoken output, keeping commands audible. */
export function isPlaybackEcho(text, references = []) {
  const raw = String(text ?? '').trim();
  const command = raw.replace(/^[\p{P}\p{S}\s]+|[\p{P}\p{S}\s]+$/gu, '');
  if (HARD_STOP_RE.test(command) || PURE_BACKCHANNEL_RE.test(command) || CONTINUE_BACKCHANNEL_RE.test(command)) {
    return { isEcho: false, reason: 'command_or_backchannel', score: 0 };
  }
  const normText = normalizeEchoText(raw);
  const refs = (Array.isArray(references) ? references : [references])
    .map((ref) => normalizeEchoText(ref?.text ?? ref)).filter(Boolean);
  if (!normText || !refs.length) return { isEcho: false, reason: 'distinct', score: 0 };
  if (normText.length >= 2 && refs.some((ref) => ref.includes(normText))) {
    return { isEcho: true, reason: 'exact_substring', score: 1 };
  }
  if (normText.length < 4) return { isEcho: false, reason: 'distinct', score: 0 };

  const joined = refs.join('');
  let contained = 0;
  for (let i = 0; i < normText.length - 1; i += 1) {
    if (joined.includes(normText.slice(i, i + 2))) contained += 1;
  }
  const grams = contained / (normText.length - 1);
  const gramMinimum = normText.length >= 8 ? 0.42 : 0.5;
  if (grams >= gramMinimum) return { isEcho: true, reason: 'bigram', score: grams };

  let lcs = 0;
  for (let i = 0; i < refs.length; i += 1) {
    for (let width = 1; width <= Math.min(3, refs.length - i); width += 1) {
      const window = refs.slice(i, i + width).join('');
      lcs = Math.max(lcs, lcsRatio(normText, window));
    }
  }
  if (lcs >= 0.62) return { isEcho: true, reason: 'lcs', score: lcs };
  return { isEcho: false, reason: 'distinct', score: Math.max(grams, lcs) };
}

/** The caller supplies the current downlink envelope, including its 350 ms tail decay. */
export function computeRealtimeUplinkGain({ micRms, speakerRms, now, lastSpeakerAt } = {}) {
  if (!Number.isFinite(now) || !Number.isFinite(lastSpeakerAt) || lastSpeakerAt <= 0 ||
      now - lastSpeakerAt < 0 || now - lastSpeakerAt > 350 ||
      !Number.isFinite(speakerRms) || speakerRms < 0) return 1;
  const floor = Math.min(0.14, Math.max(0.014, speakerRms * 0.95 + 0.008));
  return Number.isFinite(micRms) && micRms < floor ? 0.15 : 1;
}

/**
 * Sage-style two-phase deferred speech queue for asynchronous delegated results.
 * Phase 1: enqueue completed result with readyAt.
 * Phase 2: flush when foreground playback is idle and remainingMs < maxRemainingMs (default 20ms),
 * recording readyAt / idleAt / spokenAt; cancelled tasks stay permanently silent.
 */
export function createDeferredSpeakQueue({
  maxRemainingMs = 20,
  maxSize = 16,
  maxHistory = 32,
} = {}) {
  const limitMs = Number.isFinite(maxRemainingMs) && maxRemainingMs >= 0 ? maxRemainingMs : 20;
  const cap = Math.max(1, Math.floor(maxSize));
  const historyCap = Math.max(1, Math.floor(maxHistory));
  const items = [];
  const cancelledIds = new Set();
  const flushedMetrics = [];

  function rememberCancelled(id) {
    cancelledIds.add(id);
    if (cancelledIds.size > 128) {
      const oldest = cancelledIds.values().next().value;
      cancelledIds.delete(oldest);
    }
  }

  return {
    enqueue({ id, text, category = 'reply', readyAt = Date.now(), meta = null } = {}) {
      const key = String(id ?? '').trim();
      const spoken = String(text ?? '').trim();
      if (!key || !spoken) return false;
      if (cancelledIds.has(key)) return false;
      if (items.some((entry) => entry.id === key)) return false;
      if (items.length >= cap) items.shift();
      items.push({
        id: key,
        text: spoken,
        category: String(category || 'reply'),
        readyAt: Number.isFinite(readyAt) ? readyAt : Date.now(),
        idleAt: null,
        spokenAt: null,
        meta,
      });
      return true;
    },
    cancel(id) {
      const key = String(id ?? '').trim();
      if (!key) return false;
      rememberCancelled(key);
      const idx = items.findIndex((entry) => entry.id === key);
      if (idx >= 0) {
        items.splice(idx, 1);
        return true;
      }
      return false;
    },
    flushIfReady({ idle = false, remainingMs, now = Date.now(), blocked = false } = {}) {
      if (blocked || !items.length || !idle) return null;
      const stamp = Number.isFinite(now) ? now : Date.now();
      const head = items[0];
      if (head.idleAt === null) head.idleAt = stamp;
      const rem = remainingMs === undefined ? 0 : Number(remainingMs);
      if (!Number.isFinite(rem) || rem >= limitMs) return null;
      items.shift();
      head.spokenAt = stamp;
      const metric = {
        id: head.id,
        readyAt: head.readyAt,
        idleAt: head.idleAt,
        spokenAt: head.spokenAt,
        waitToIdleMs: Math.max(0, head.idleAt - head.readyAt),
        waitToSpeakMs: Math.max(0, head.spokenAt - head.readyAt),
      };
      flushedMetrics.push(metric);
      if (flushedMetrics.length > historyCap) flushedMetrics.shift();
      return { ...head };
    },
    peek() {
      return items.length ? { ...items[0] } : null;
    },
    size() {
      return items.length;
    },
    has(id) {
      const key = String(id ?? '').trim();
      return items.some((entry) => entry.id === key);
    },
    isCancelled(id) {
      return cancelledIds.has(String(id ?? '').trim());
    },
    clear({ clearCancelled = false } = {}) {
      items.length = 0;
      if (clearCancelled) cancelledIds.clear();
    },
    getMetrics() {
      return flushedMetrics.map((m) => ({ ...m }));
    },
  };
}
