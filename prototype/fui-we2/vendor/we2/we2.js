// we2.js — shared helpers for The Wandering Earth II FUI screens.
// Zero dependencies. ES module. See ../SKILL.md.
//
//   import { boot, fit, rng, countdown, clock, segs, beats, stream, reduced, frozen } from './we2.js';

const root = document.documentElement;
root.classList.add('we2-js');

const params = new URLSearchParams(location.search);

/** True when the operator asked for reduced motion. Every animation must check it. */
export const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Global freeze: `F` key, or ?paused=1. Data feeds and loops must stop while frozen. */
export const frozen = () => root.dataset.frozen === 'true';
export function setFrozen(on) {
  if (root.hasAttribute('data-frozen') && frozen() === on) return;
  root.dataset.frozen = on ? 'true' : 'false';
  root.dispatchEvent(new CustomEvent('we2:freeze', { detail: on }));
}
if (params.get('paused') === '1') setFrozen(true);

/** Seeded PRNG (mulberry32): the same seed paints the same screen. */
export function rng(seed = 550) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Scale a fixed design canvas (.we2-screen with --w/--h) to fit its viewport.
 * This is the device profile: one canvas size, scaled as a whole — never per-component overrides.
 */
export function fit(screen = document.querySelector('.we2-screen')) {
  if (!screen) return;
  const w = parseFloat(getComputedStyle(screen).getPropertyValue('--w')) || 1920;
  const h = parseFloat(getComputedStyle(screen).getPropertyValue('--h')) || 1080;
  const apply = () => {
    const host = screen.parentElement || document.body;
    const s = Math.min(host.clientWidth / w, host.clientHeight / h);
    screen.style.transform = `scale(${s})`;
    screen.dataset.scale = s.toFixed(3);
  };
  apply();
  new ResizeObserver(apply).observe(screen.parentElement || document.body);
}

/**
 * Render a telemetry string as stable cells:
 * - digits (0-9) -> <i> fixed 0.6em cell (no jitter in proportional DIN numerals)
 * - narrow punctuation (: . , / - and space) -> <b> compact 0.34em separator
 * - letters & operators (T, +, D, H, M, S, %, etc.) -> <span class="we2-digits__sym"> natural width
 */
export function digits(el, text) {
  const value = String(text);
  if (el.dataset.digits === value) return;
  const cells = [...value].map((c) => {
    let cell;
    if (/^\d$/.test(c)) {
      cell = document.createElement('i');
      cell.textContent = c;
    } else if (/^[:.,/\-\s]$/.test(c)) {
      cell = document.createElement('b');
      cell.textContent = c === ' ' ? '\u00a0' : c;
    } else {
      cell = document.createElement('span');
      cell.className = 'we2-digits__sym';
      cell.textContent = c;
    }
    return cell;
  });
  el.replaceChildren(...cells);
  el.dataset.digits = value;
}

const pad = (n, l = 2) => String(Math.max(0, Math.floor(n))).padStart(l, '0');

/**
 * Live countdown to `target` (ms epoch). Ticks once per second — a data change, not decoration.
 * format: 'dhms' → "037:04:12:55", 'hms' → "04:12:55", 'ms' → "12:55", 's' → "55"
 * Returns { set(target), stop(), remaining() }.
 */
export function countdown(el, target, { format = 'dhms', onTick, onZero } = {}) {
  let t = target;
  let pausedAt = null;
  let timer = null;
  const fmt = (ms) => {
    const s = Math.max(0, Math.round(ms / 1000));
    const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
    if (format === 's') return pad(s, 2);
    if (format === 'ms') return `${pad(Math.floor(s / 60))}:${pad(x)}`;
    if (format === 'hms') return `${pad(Math.floor(s / 3600))}:${pad(m)}:${pad(x)}`;
    return `${pad(d, 3)}:${pad(h)}:${pad(m)}:${pad(x)}`;
  };
  const tick = () => {
    const now = pausedAt ?? Date.now();
    const left = t - now;
    digits(el, fmt(left));
    onTick?.(left);
    if (left <= 0) {
      stop();
      onZero?.();
    }
  };
  let dead = false;
  const halt = () => { if (timer) clearInterval(timer); timer = null; };
  const start = () => {
    halt();
    if (dead) return;
    tick();
    if (!dead) timer = setInterval(tick, 1000);
  };
  const stop = () => { halt(); dead = true; root.removeEventListener('we2:freeze', onFreeze); };
  const onFreeze = (e) => {
    if (dead) return;
    if (e.detail) { pausedAt = Date.now(); halt(); tick(); }
    else if (pausedAt) { t += Date.now() - pausedAt; pausedAt = null; start(); }
  };
  root.addEventListener('we2:freeze', onFreeze);
  if (frozen()) { pausedAt = Date.now(); tick(); } else start();
  // stop() is final: it detaches the freeze listener. Call it before replacing a countdown on the same element.
  return {
    set(v) {
      t = v;
      if (pausedAt !== null) pausedAt = Date.now();
      tick();
    },
    stop,
    remaining: () => t - (pausedAt ?? Date.now()),
  };
}

/** UTC (or offset) clock: "2058.03.14 06:42:17". Ticks per second, stops while frozen. */
export function clock(el, { offsetHours = 0, format = 'datetime', epochYear } = {}) {
  const paint = () => {
    const d = new Date(Date.now() + offsetHours * 3600e3);
    const y = epochYear ?? d.getUTCFullYear();
    const date = `${y}.${pad(d.getUTCMonth() + 1)}.${pad(d.getUTCDate())}`;
    const time = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
    digits(el, format === 'time' ? time : format === 'date' ? date : `${date} ${time}`);
  };
  paint();
  return setInterval(() => {
    if (!frozen()) paint();
  }, 1000);
}

/** Fill a .we2-seg meter: n cells, v lit (0..n). Whole cells only. */
export function segs(el, v, n) {
  const N = n ?? (parseInt(getComputedStyle(el).getPropertyValue('--n')) || 20);
  el.style.setProperty('--n', N);
  if (el.children.length !== N) el.innerHTML = '<i></i>'.repeat(N);
  const lit = Math.round(Math.max(0, Math.min(N, v)));
  [...el.children].forEach((c, i) => c.classList.toggle('is-on', i < lit));
  el.setAttribute('role', 'meter');
  el.setAttribute('aria-valuemin', '0');
  el.setAttribute('aria-valuemax', String(N));
  el.setAttribute('aria-valuenow', String(lit));
}

/**
 * Storyboard beats: ?beat=<id>, `[` / `]` keys, or the returned go(id).
 * beats(['nominal','alert','crit'], (id, i) => {...}) — never advance on a timer.
 */
export function beats(list, onChange) {
  let i = Math.max(0, list.indexOf(params.get('beat')));
  const go = (k) => {
    i = typeof k === 'number' ? (k + list.length) % list.length : Math.max(0, list.indexOf(k));
    root.dataset.beat = list[i];
    onChange(list[i], i);
  };
  addEventListener('keydown', (e) => {
    if (e.target.closest?.('input, textarea')) return;
    if (e.key === ']') go(i + 1);
    else if (e.key === '[') go(i - 1);
  });
  go(i);
  return { go, current: () => list[i] };
}

/**
 * Append lines to a terminal / log, keeping at most `max`. Each line is real output of the feed.
 * push({ text, who: 'sys'|'op', state, prompt }) → the created element.
 */
export function stream(el, { max = 40 } = {}) {
  return {
    push({ text, who = 'sys', state, prompt = '550W' }) {
      const line = document.createElement('span');
      line.className = 'we2-term__line';
      line.dataset.who = who;
      if (state) line.dataset.state = state;
      const p = document.createElement('span');
      p.className = 'we2-term__p';
      p.textContent = `${prompt}>`;
      line.append(p, document.createTextNode(text));
      el.append(line);
      while (el.children.length > max) el.firstElementChild.remove();
      return line;
    },
    clear() { el.textContent = ''; },
  };
}

/**
 * Logos: <span class="we2-logo" data-logo="ueg-emblem" style="--ar:0.857; height:40px">
 * resolves ./logos/<name>.svg next to this module to an absolute URL and sets --logo.
 * (A relative url() inside a custom property resolves against the stylesheet, not the page,
 * so never hand-write --logo:url(../logos/…) in pages.)
 */
export function logos(scope = document) {
  scope.querySelectorAll('[data-logo]').forEach((el) => {
    const href = new URL(`./logos/${el.dataset.logo}.svg`, import.meta.url).href;
    el.style.setProperty('--logo', `url("${href}")`);
    if (!el.hasAttribute('role')) el.setAttribute('role', 'img');
  });
}

/** Restart the 3-cycle blink on a headline plate after its state changes. */
export function blink(el) {
  el.classList.remove('is-blink');
  void el.offsetWidth;
  el.classList.add('is-blink');
}

/**
 * Safe entrance: elements stay 100% visible by default (never clipped to gray).
 * Marks .is-in synchronously and runs a brief non-clipping register-in only when live.
 */
export function reveal(scope = document) {
  const items = [...scope.querySelectorAll('[data-reveal]')];
  items.forEach((x) => x.classList.add('is-in'));
  if (!items.length || reduced() || frozen()) return;
  root.classList.add('we2-animating');
  setTimeout(() => root.classList.remove('we2-animating'), 240);
}

/** Standard boot: fit the canvas, freeze key, logos, safe reveal. */
export function boot({ screen } = {}) {
  fit(screen);
  logos();
  addEventListener('keydown', (e) => {
    if (e.target.closest?.('input, textarea')) return;
    if (e.key === 'f' || e.key === 'F') setFrozen(!frozen());
  });
  reveal();
}
