/**
 * MOSS 550W Shared Headless Streaming Clause Queue & Turn Speech Tracker.
 *
 * Consumes incremental LLM `partial_reply` snapshots and emits natural,
 * M5-prosody-safe clauses as soon as the first clause completes, while
 * deferring code fences, Markdown tables, raw JSON, and mid-tool preambles.
 * Strictly zero DOM queries and zero circular dependencies.
 */
import { EMOTION_IDS, stripEmoTags } from './speech-utils.js';

const CANONICAL_EMO_SET = new Set(EMOTION_IDS);
const LEADING_TAG_RE = /^\s*\[(?:(?:emo|emotion)\s*[:=]\s*([A-Za-z0-9_-]{1,24})|([A-Za-z0-9_-]{1,24}))\s*\](?!\s*[\(\[])/i;
const INCOMPLETE_LEAD_TAG_RE = /^\s*\[[^\]]{0,28}$/;
const STRONG_PUNCT_RE = /[。！？!?；;]/u;
const SOFT_PUNCT_RE = /[，,：:]/u;
const TRAIL_CLOSERS_RE = /^[”’"'」』》）】\)\]]+/u;
const SPOKEN_CHAR_RE = /[\u4e00-\u9fffA-Za-z0-9]/gu;
const STRUCTURED_START_RE = /^(?:```|~~~|\{|\[|\|\s*[^|\n]+\|)/;
const POEM_START_RE = /^《[^《》\n]{1,40}》\s*\n/;
const CODE_FENCE_RE = /(?:```|~~~)/;
const MD_TABLE_LINE_RE = /(?:^|\n)\s*\|[^\n]*\|/;
const INLINE_URL_RE = /https?:\/\/\S+$/i;

export function extractLeadingEmotionTag(rawText) {
  const raw = String(rawText ?? '');
  if (!raw.trim()) return { emotion: '', pendingTag: false };
  if (INCOMPLETE_LEAD_TAG_RE.test(raw)) return { emotion: '', pendingTag: true };
  const m = raw.match(LEADING_TAG_RE);
  if (!m) return { emotion: '', pendingTag: false };
  const explicit = String(m[1] || '').trim().toLowerCase();
  const bare = String(m[2] || '').trim().toLowerCase();
  if (explicit) return { emotion: explicit, pendingTag: false };
  if (bare && CANONICAL_EMO_SET.has(bare)) return { emotion: bare, pendingTag: false };
  return { emotion: '', pendingTag: false };
}

export function countSpokenChars(text) {
  const matches = String(text || '').match(SPOKEN_CHAR_RE);
  return matches ? matches.length : 0;
}

export function cleanClauseForSpeech(slice) {
  return String(slice || '')
    .replace(/\[([^\]]{1,80})\]\([^)]*\)/g, '$1')
    .replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+|>\s+)/gm, '')
    .replace(/[*_`~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function shouldDeferStreamingSpeech(cleanText, opts = {}) {
  if (opts.activeToolsCount > 0) return { defer: true, reason: 'active_tools' };
  if (opts.hasPendingApproval) return { defer: true, reason: 'pending_approval' };
  if (opts.delegatedSuppressed) return { defer: true, reason: 'delegated' };
  const trimmed = String(cleanText || '').trimStart();
  if (!trimmed) return { defer: true, reason: 'empty' };
  if (STRUCTURED_START_RE.test(trimmed)) return { defer: true, reason: 'structured_start' };
  if (POEM_START_RE.test(trimmed)) return { defer: true, reason: 'poetry_recitation' };
  return { defer: false, reason: '' };
}

function hasUnclosedInlineSyntax(slice) {
  if (((slice.match(/`/g) || []).length % 2) === 1) return true;
  const lb = slice.lastIndexOf('[');
  if (lb >= 0 && slice.indexOf(']', lb) < 0) return true;
  return /\]\([^)]*$/.test(slice) || INLINE_URL_RE.test(slice);
}

function isSentencePeriod(text, idx) {
  if (text[idx] !== '.') return false;
  const prev = idx > 0 ? text[idx - 1] : '';
  const next = idx + 1 < text.length ? text[idx + 1] : '';
  if (!next || (/\d/.test(prev) && /\d/.test(next)) || /[A-Za-z0-9_-]/.test(next)) return false;
  return /\s|[\u4e00-\u9fff”’"'」』》）】\)\]]/.test(next);
}

export function extractCompletedClauses(cleanText, consumedLen = 0, opts = {}) {
  const text = String(cleanText || '');
  const start = Math.max(0, Math.min(text.length, Number(consumedLen) || 0));
  if (start >= text.length) return { clauses: [], nextConsumed: start, blockedByStructured: false };

  let scanLimit = text.length;
  let blockedByStructured = false;
  const tailView = text.slice(start);
  for (const re of [CODE_FENCE_RE, MD_TABLE_LINE_RE]) {
    const m = tailView.match(re);
    if (m && typeof m.index === 'number') {
      scanLimit = Math.min(scanLimit, start + m.index);
      blockedByStructured = true;
    }
  }

  const clauses = [];
  let cursor = start;
  let isFirst = Boolean(opts.isFirst);
  const maxClauseChars = Math.max(40, Number(opts.maxClauseChars) || 85);

  while (cursor < scanLimit) {
    let cutAt = -1;
    for (let i = cursor; i < scanLimit; i += 1) {
      const ch = text[i];
      let endIdx = i + 1;
      const isStrong = STRONG_PUNCT_RE.test(ch) || isSentencePeriod(text, i);
      const isNewline = ch === '\n';
      const isSoft = !isStrong && !isNewline && SOFT_PUNCT_RE.test(ch);

      if (!isStrong && !isNewline && !isSoft) {
        if (i - cursor + 1 >= maxClauseChars) {
          const slice = text.slice(cursor, endIdx);
          if (!hasUnclosedInlineSyntax(slice)) {
            const sp = slice.lastIndexOf(' ');
            cutAt = sp >= Math.floor(maxClauseChars * 0.6) ? cursor + sp + 1 : endIdx;
            break;
          }
        }
        continue;
      }

      const closerMatch = text.slice(endIdx, scanLimit).match(TRAIL_CLOSERS_RE);
      if (closerMatch) endIdx += closerMatch[0].length;
      const rawSlice = text.slice(cursor, endIdx);
      if (hasUnclosedInlineSyntax(rawSlice)) continue;

      const spokenLen = countSpokenChars(cleanClauseForSpeech(rawSlice));
      const remAfter = countSpokenChars(text.slice(endIdx, scanLimit));
      if (isStrong && spokenLen >= (isFirst ? (remAfter >= 2 ? 2 : 4) : 6)) { cutAt = endIdx; break; }
      if (isNewline && spokenLen >= 6 && !/^\s*#{1,6}\s/.test(rawSlice)) { cutAt = endIdx; break; }
      if (isSoft && spokenLen >= (isFirst ? 12 : 26)) { cutAt = endIdx; break; }
    }

    if (cutAt <= cursor) break;
    const spoken = cleanClauseForSpeech(text.slice(cursor, cutAt));
    cursor = cutAt;
    while (cursor < scanLimit && /\s/.test(text[cursor])) cursor += 1;
    if (spoken && countSpokenChars(spoken) >= 2) {
      clauses.push(spoken);
      isFirst = false;
    }
  }
  return { clauses, nextConsumed: cursor, blockedByStructured };
}

function findConsumedPrefixEnd(finalClean, consumedRaw) {
  if (!consumedRaw) return 0;
  if (finalClean.startsWith(consumedRaw)) return consumedRaw.length;
  const target = String(consumedRaw).replace(/\s+/g, ' ').trim();
  if (!target) return 0;
  let fi = 0;
  let ti = 0;
  while (fi < finalClean.length && ti < target.length) {
    const fc = finalClean[fi];
    const tc = target[ti];
    if (/\s/.test(fc) && tc === ' ') {
      while (fi < finalClean.length && /\s/.test(finalClean[fi])) fi += 1;
      ti += 1;
      continue;
    }
    if (/\s/.test(fc) && ti === 0) { fi += 1; continue; }
    if (fc !== tc) return -1;
    fi += 1;
    ti += 1;
  }
  return ti === target.length ? fi : -1;
}

export function createIncrementalTurnSpeechTracker() {
  let activeTurnId = '';
  let consumedClean = '';
  let emittedCount = 0;
  let detectedEmotion = '';
  let blockedStructured = false;
  let finalizedTurnId = '';

  const clearActive = () => {
    activeTurnId = ''; consumedClean = ''; emittedCount = 0;
    detectedEmotion = ''; blockedStructured = false;
  };

  function reset(turnId = '') {
    if (turnId && turnId !== activeTurnId && turnId !== finalizedTurnId) return;
    clearActive();
    if (!turnId) finalizedTurnId = '';
  }

  function onPartial(turnId, rawPartial, opts = {}) {
    const tid = String(turnId || '').trim();
    if (!tid || tid === finalizedTurnId) {
      return { startedTurn: false, emotion: detectedEmotion, clauses: [], deferred: false };
    }
    if (activeTurnId && activeTurnId !== tid) clearActive();

    const { emotion, pendingTag } = extractLeadingEmotionTag(rawPartial);
    if (pendingTag) return { startedTurn: false, emotion: '', clauses: [], deferred: true };
    if (emotion && !detectedEmotion) detectedEmotion = emotion;

    const clean = stripEmoTags(rawPartial, { streaming: true });
    if (blockedStructured || shouldDeferStreamingSpeech(clean, opts).defer) {
      return { startedTurn: false, emotion: detectedEmotion, clauses: [], deferred: true };
    }

    let startOffset = 0;
    if (consumedClean) {
      startOffset = findConsumedPrefixEnd(clean, consumedClean);
      if (startOffset < 0) {
        blockedStructured = true;
        return { startedTurn: false, emotion: detectedEmotion, clauses: [], deferred: true };
      }
    }

    const { clauses, nextConsumed, blockedByStructured } = extractCompletedClauses(clean, startOffset, {
      isFirst: emittedCount === 0,
      maxClauseChars: opts.maxClauseChars,
    });
    if (blockedByStructured) blockedStructured = true;
    if (!clauses.length) {
      return { startedTurn: false, emotion: detectedEmotion, clauses: [], deferred: blockedStructured };
    }

    const startedTurn = emittedCount === 0;
    activeTurnId = tid;
    consumedClean = clean.slice(0, nextConsumed);
    emittedCount += clauses.length;
    return {
      startedTurn,
      emotion: detectedEmotion || String(opts.fallbackEmotion || ''),
      clauses,
      deferred: blockedStructured,
    };
  }

  function onFinal(turnId, rawFinal, opts = {}) {
    const tid = String(turnId || '').trim();
    if (!tid || tid === finalizedTurnId) {
      return { mode: 'noop', tail: '', emotion: detectedEmotion, fullText: '' };
    }
    const { emotion } = extractLeadingEmotionTag(rawFinal);
    const finalEmo = String(opts.emotion || emotion || detectedEmotion || '');
    const cleanFinal = stripEmoTags(rawFinal, { streaming: false });
    const wasStreaming = activeTurnId === tid && emittedCount > 0;
    const prevConsumed = wasStreaming ? consumedClean : '';

    finalizedTurnId = tid;
    clearActive();

    if (!cleanFinal) return { mode: 'noop', tail: '', emotion: finalEmo, fullText: '' };
    if (!wasStreaming) return { mode: 'full', tail: '', emotion: finalEmo, fullText: cleanFinal };

    const prefixEnd = findConsumedPrefixEnd(cleanFinal, prevConsumed);
    if (prefixEnd < 0) return { mode: 'replace', tail: '', emotion: finalEmo, fullText: cleanFinal };

    const rawTail = cleanFinal.slice(prefixEnd).trim();
    const fenceIdx = rawTail.search(CODE_FENCE_RE);
    const cleanedTail = cleanClauseForSpeech(fenceIdx >= 0 ? rawTail.slice(0, fenceIdx).trim() : rawTail);
    const tail = countSpokenChars(cleanedTail) >= 1 ? cleanedTail : '';
    return { mode: 'append', tail, emotion: finalEmo, fullText: cleanFinal };
  }

  return {
    onPartial,
    onFinal,
    reset,
    hasStreamed: (turnId) => Boolean(turnId && activeTurnId === String(turnId) && emittedCount > 0),
    isFinalized: (turnId) => Boolean(turnId && finalizedTurnId === String(turnId)),
    getState: () => ({ activeTurnId, emittedCount, detectedEmotion, blockedStructured, finalizedTurnId }),
  };
}
