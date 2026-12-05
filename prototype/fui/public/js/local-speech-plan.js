const CLOSE_FOR = new Map([
  ['“', '”'], ['‘', '’'], ['「', '」'], ['『', '』'], ['（', '）'], ['【', '】'],
  ['《', '》'], ['〈', '〉'], ['〔', '〕'], ['〖', '〗'], ['〘', '〙'], ['〚', '〛'],
  ['(', ')'], ['[', ']'], ['{', '}'], ['"', '"'], ["'", "'"],
]);
const SENTENCE_STOPS = new Set(['。', '！', '？', '!', '?']);
const READABLE = /[\p{L}\p{N}]/u;
const DECIMAL = /\p{Nd}/u;
const ASCII_ALNUM = /[A-Za-z0-9]/u;
const UNPAIRED_HIGH_SURROGATE = /^[\uD800-\uDBFF]$/u;
const TICK = '\u0060';

function isClauseComma(comma, left, right, final) {
  if (!left) return false;
  const rightIsIncomplete = !right || UNPAIRED_HIGH_SURROGATE.test(right);
  if (DECIMAL.test(left)) return rightIsIncomplete ? final : !DECIMAL.test(right);
  if (comma === ',' && ASCII_ALNUM.test(left)) {
    return rightIsIncomplete ? final : !ASCII_ALNUM.test(right);
  }
  return true;
}

/** Plan exact speakable slices of cumulative, decoded and tag-clean conversation prose. */
export function planLocalSpeech(text, { final = false } = {}) {
  if (typeof text !== 'string' || !text) return [];
  const chars = Array.from(text);
  const slices = [];
  const closers = [];
  let start = 0;
  let readable = 0;
  let codeTicks = 0;
  let escaped = false;
  let nestedStop = false;
  let canUseComma = true;

  function emit(end, kind) {
    // Keep decoration with the next spoken slice instead of scheduling it on its own.
    if (!readable) return;
    slices.push({ text: chars.slice(start, end).join(''), kind });
    start = end;
    readable = 0;
    canUseComma = false;
  }

  for (let index = 0; index < chars.length; index++) {
    const char = chars[index];
    const left = chars[index - 1] ?? '';
    const right = chars[index + 1] ?? '';
    if (READABLE.test(char)) readable++;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === TICK) {
      let end = index + 1;
      while (chars[end] === TICK) end++;
      const run = end - index;
      if (!codeTicks) codeTicks = run;
      else if (run === codeTicks) codeTicks = 0;
      nestedStop = false;
      index = end - 1;
      continue;
    }
    if (codeTicks) continue;
    if (char === '\\') {
      escaped = true;
      nestedStop = false;
      continue;
    }

    const apostrophe = (char === "'" || char === '’') && ASCII_ALNUM.test(left) && ASCII_ALNUM.test(right);
    if (!apostrophe && char === closers.at(-1)) {
      closers.pop();
      if (!closers.length && nestedStop) {
        emit(index + 1, 'sentence');
        nestedStop = false;
      }
      continue;
    }
    if (!apostrophe && CLOSE_FOR.has(char)) {
      closers.push(CLOSE_FOR.get(char));
      nestedStop = false;
      continue;
    }
    if (SENTENCE_STOPS.has(char)) {
      if (closers.length) nestedStop = true;
      else emit(index + 1, 'sentence');
      continue;
    }
    if (/\S/u.test(char)) nestedStop = false;
    if (canUseComma && !closers.length && readable && (char === '，' || char === ',') &&
        isClauseComma(char, left, right, final)) {
      canUseComma = false;
      if (readable >= 3) emit(index + 1, 'comma');
    }
  }

  if (final) emit(chars.length, 'tail');
  return slices;
}
