// Each keyframe is [progress, yaw offset, pitch offset, rail travel].
const GESTURES = {
  nod: { ms: 1200, path: [[0.28, 0, 14, 0], [0.56, 0, -7, 0], [0.76, 0, 6, 0]] },
  shake: { ms: 1350, path: [[0.24, -26, 0, 0], [0.53, 26, 0, 0], [0.77, -15, 0, 0]] },
  look_user: { ms: 1550, path: [[0.30, -24, 8, -0.05], [0.70, -24, 8, -0.05]] },
  patrol: { ms: 2200, path: [[0.24, -34, 9, -0.10], [0.66, 34, -8, 0.10]] },
};
const MODE_COLORS = {
  standby: '#3dd9eb', listening: '#ff3424', thinking: '#ffa826',
  speaking: '#ff2a1a', alert: '#ff2020', dnd: '#68150d',
};
const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
const lerp = (from, to, amount) => from + (to - from) * amount;
const rgb = (color) => color.slice(1).match(/../g).map((hex) => parseInt(hex, 16));

export function createStageDigitalTwin({ getCanvas, win = typeof window !== 'undefined' ? window : null, isReduced = () => false, isFrozen = () => false } = {}) {
  const defaultTheme = { color: '#ff766d' };
  let baseTheme = defaultTheme;
  let ownTheme = null;
  let lastColor = '';
  let canvas = null;
  let yaw = 0, pitch = 0, rail = 0.5;
  let lastBootId = '', lastSeq = 0;
  let rafId = null;
  let frozen = false;
  let destroyed = false;

  function emit(target, type, detail) {
    const EventClass = win?.CustomEvent || globalThis.CustomEvent;
    if (EventClass) target?.dispatchEvent(new EventClass(type, { detail }));
  }

  function onTheme({ detail }) {
    if (detail !== ownTheme && detail?.color) {
      baseTheme = detail;
      lastColor = '';
    }
  }

  function sendTheme(detail) {
    ownTheme = detail;
    emit(win, 'moss-theme', detail);
    ownTheme = null;
  }

  function cancel() {
    if (rafId !== null) win.cancelAnimationFrame(rafId);
    rafId = null;
    if (lastColor) sendTheme(baseTheme);
    lastColor = '';
  }

  function onViewReset() {
    cancel();
    yaw = pitch = 0;
    rail = 0.5;
  }

  function bindCanvas(nextCanvas) {
    if (canvas === nextCanvas) return;
    canvas?.removeEventListener('moss-reset-view', onViewReset);
    canvas?.removeEventListener('moss-view-preset', onViewReset);
    canvas = nextCanvas;
    onViewReset();
    canvas?.addEventListener('moss-reset-view', onViewReset);
    canvas?.addEventListener('moss-view-preset', onViewReset);
  }

  function move(nextYaw, nextPitch, nextRail) {
    const deltaYawDeg = nextYaw - yaw;
    const deltaPitchDeg = nextPitch - pitch;
    if (deltaYawDeg || deltaPitchDeg) {
      const span = Math.max(1, Math.min(canvas.clientWidth || 720, canvas.clientHeight || 720));
      const dx = (deltaYawDeg / 360) * span;
      const dy = (deltaPitchDeg / 65) * span;
      yaw = nextYaw;
      pitch = nextPitch;
      emit(canvas, 'moss-palm-drag', { dx, dy });
    }
    if (rail !== nextRail) {
      rail = nextRail;
      emit(canvas, 'moss-rail-slide', { x: rail });
    }
  }

  function pulse(color, progress) {
    if (!color) return;
    const amount = Math.round(Math.sin(Math.PI * progress) * 8) / 8;
    const from = rgb(/^#[\da-f]{6}$/i.test(baseTheme.color) ? baseTheme.color : defaultTheme.color);
    const next = `#${rgb(color).map((channel, i) => Math.round(lerp(from[i], channel, amount)).toString(16).padStart(2, '0')).join('')}`;
    if (next === lastColor || (!lastColor && amount === 0)) return;
    lastColor = next;
    sendTheme({ ...baseTheme, color: next });
  }

  function update(frame) {
    if (destroyed) return;
    if (!frame) {
      cancel();
      return;
    }
    const seq = Number(frame.seq);
    if (!Number.isSafeInteger(seq) || seq <= 0) return;
    const bootId = String(frame.boot_id || '');
    if (bootId !== lastBootId) {
      lastBootId = bootId;
      lastSeq = 0;
    }
    if (seq <= lastSeq) return;
    const first = lastSeq === 0;
    lastSeq = seq;
    if ((first && Date.now() - frame.ts > 12000) || frame.digital_twin !== true
      || frozen || isFrozen() || isReduced() || !win?.requestAnimationFrame) return;
    const target = getCanvas?.();
    if (!target) return;
    cancel();
    bindCanvas(target);

    const servo = frame.servo;
    const gesture = servo?.gesture;
    const reset = gesture === 'reset';
    if (reset) {
      emit(canvas, 'moss-reset-view');
      emit(canvas, 'moss-rail-slide', { x: 0.5 });
    }
    const toYaw = reset ? 0 : clamp(Number(servo?.yaw_deg) || 0, -60, 60);
    const toPitch = reset ? 0 : clamp(Number(servo?.pitch_deg) || 0, -18, 18);
    const timeline = Object.hasOwn(GESTURES, gesture) ? GESTURES[gesture] : null;
    const speed = clamp(Number(servo?.speed) || 0.6, 0.3, 1);
    const duration = (timeline?.ms ?? 720) * 0.6 / speed;
    const points = [[0, yaw, pitch, rail], ...(timeline?.path ?? []).map(([time, dyaw, dpitch, dx]) => [
      time, clamp(toYaw + dyaw, -60, 60), clamp(toPitch + dpitch, -18, 18), 0.5 + dx,
    ]), [1, toYaw, toPitch, 0.5]];
    const color = Object.hasOwn(MODE_COLORS, frame.mode) ? MODE_COLORS[frame.mode] : null;
    let start = null;
    let segment = 1;

    function tick(now) {
      rafId = null;
      if (frozen || isFrozen() || isReduced() || getCanvas?.() !== target) {
        cancel();
        return;
      }
      start ??= now;
      const progress = Math.min(1, (now - start) / duration);
      while (progress > points[segment][0]) segment++;
      const [a, ay, ap, ar] = points[segment - 1];
      const [b, by, bp, br] = points[segment];
      const part = (progress - a) / (b - a);
      const eased = part * part * (3 - 2 * part);
      move(lerp(ay, by, eased), lerp(ap, bp, eased), lerp(ar, br, eased));
      if (progress === 1) cancel();
      else {
        pulse(color, progress);
        rafId = win.requestAnimationFrame(tick); // fui-lint-ignore: R15 finite digital-twin gesture animation auto-stops on completion
      }
    }
    rafId = win.requestAnimationFrame(tick); // fui-lint-ignore: R15 finite digital-twin gesture animation auto-stops on completion
  }

  win?.addEventListener('moss-theme', onTheme);
  return {
    update,
    setFrozen(next) {
      frozen = Boolean(next);
      if (frozen) cancel();
    },
    destroy() {
      destroyed = true;
      bindCanvas(null);
      win?.removeEventListener('moss-theme', onTheme);
    },
  };
}
