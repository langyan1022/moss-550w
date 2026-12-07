/**
 * WE1 5-Layer Film-Grade FUI Entrance Motion Engine.
 *  1) Matrix Tile Lock-In (quantized digital blocks dissolving on dialogs / HUD popups / gesture HUD)
 *  2) 4-Corner Optical Bracket Snap + 1px Laser Scanline (rail cards, dock & comms panel on boot)
 *  3) Power-Bus Staggered Relay Ignition (left/right rails + 6-cam matrix ripple)
 *  4) Telemetry Decode Scrambler (leaf header titles)
 *  5) Signal De-Interlace (alert banner, pulse toast, new chat turns)
 *
 * Shared preference key with WE2: localStorage['moss.ui.motion'] = 'full' | 'minimal' | 'off'.
 * Uses native --fui-* computed token colors with ctx.globalAlpha (zero hardcoded hex/rgba).
 */

export const UI_MOTION_KEY = 'moss.ui.motion';
const VALID_MODES = new Set(['full', 'minimal', 'off']);
const DECODE_GLYPHS = '0123456789ABCDEFGHKMNPRSTVWXZ/-+:.';

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function hash2d(c, r) {
  const n = Math.sin(c * 127.1 + r * 311.7) * 43758.5453123;
  return n - Math.floor(n);
}

function readFuiPalette() {
  const cs = getComputedStyle(document.documentElement);
  const pick = (name, fb) => cs.getPropertyValue(name).trim() || fb;
  return {
    void: pick('--fui-void', 'black'),
    line: pick('--fui-line-2', 'gray'),
    act: pick('--fui-act', 'cyan'),
    warn: pick('--fui-warn', 'orange'),
    ink: pick('--fui-text-hi', 'white'),
  };
}

export function getUiMotionMode() {
  try {
    const saved = String(localStorage.getItem(UI_MOTION_KEY) || 'full').trim().toLowerCase();
    return VALID_MODES.has(saved) ? saved : 'full';
  } catch {
    return 'full';
  }
}

export function setUiMotionMode(mode) {
  const next = VALID_MODES.has(String(mode || '').toLowerCase())
    ? String(mode).toLowerCase()
    : 'full';
  try {
    localStorage.setItem(UI_MOTION_KEY, next);
  } catch { /* ignore */ }
  document.documentElement.dataset.uiMotion = next;
  return next;
}

function isReducedMotion() {
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function isFrozen() {
  return document.body?.dataset?.frozen === 'true' || document.documentElement?.dataset?.frozen === 'true';
}

function activeMode() {
  if (isReducedMotion() || isFrozen()) return 'off';
  return getUiMotionMode();
}

export function createFuiMotion() {
  let destroyed = false;
  let bootPlayed = false;
  let hydrated = false;
  let lastTurnAnimTs = 0;
  const activeTimers = new Set();
  const activeRafs = new Set();
  const activeAnims = new Set();
  const activeOverlays = new Set();
  const scramblingEls = new Map();

  function trackAnim(anim) {
    if (!anim) return null;
    activeAnims.add(anim);
    const done = () => activeAnims.delete(anim);
    anim.onfinish = done;
    anim.oncancel = done;
    return anim;
  }

  document.documentElement.dataset.uiMotion = getUiMotionMode();

  function trackTimeout(fn, ms) {
    const id = setTimeout(() => {
      activeTimers.delete(id);
      if (!destroyed) fn();
    }, ms);
    activeTimers.add(id);
    return id;
  }

  function cleanupOverlay(node) {
    if (!node) return;
    activeOverlays.delete(node);
    if (node.parentNode) node.parentNode.removeChild(node);
  }

  function isVisibleBox(el) {
    if (!el || !el.isConnected) return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') return false;
    const r = el.getBoundingClientRect();
    return r.width >= 32 && r.height >= 24 && r.bottom > 0 && r.right > 0 && r.top < window.innerHeight && r.left < window.innerWidth;
  }

  // Layer 1: Quantized Matrix Tile Lock-In Canvas Overlay (shattered digital block reveal)
  function playTileUnlock(el, { duration = 820, inTopLayer = false } = {}) {
    if (destroyed || activeMode() !== 'full' || !el || !el.isConnected) return;
    const rect = el.getBoundingClientRect();
    if (rect.width < 36 || rect.height < 28) return;

    const canvas = document.createElement('canvas');
    const mountInside = inTopLayer || el.tagName === 'DIALOG';
    if (mountInside) {
      canvas.className = 'moss-fx-tile-canvas';
      el.appendChild(canvas);
    } else {
      canvas.className = 'moss-fx-tile-portal';
      canvas.style.left = `${Math.round(rect.left)}px`;
      canvas.style.top = `${Math.round(rect.top)}px`;
      canvas.style.width = `${Math.round(rect.width)}px`;
      canvas.style.height = `${Math.round(rect.height)}px`;
      document.body.appendChild(canvas);
    }
    activeOverlays.add(canvas);

    const ctx = canvas.getContext('2d');
    if (!ctx) { cleanupOverlay(canvas); return; }

    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.max(36, Math.round(rect.width));
    const h = Math.max(28, Math.round(rect.height));
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);

    const pal = readFuiPalette();
    const cell = clamp(Math.round(Math.min(w, h) / 7.5), 18, 42);
    const cols = Math.max(3, Math.ceil(w / cell));
    const rows = Math.max(2, Math.ceil(h / cell));
    const cw = w / cols;
    const ch = h / rows;

    const tiles = [];
    for (let r = 0; r < rows; r += 1) {
      for (let c = 0; c < cols; c += 1) {
        const rnd = hash2d(c + 1, r + 1);
        const rnd2 = hash2d(c * 3 + 7, r * 5 + 11);
        const wave = (c / cols) * 0.36 + (r / rows) * 0.30 + rnd * 0.34;
        tiles.push({
          x: c * cw,
          y: r * ch,
          w: cw,
          h: ch,
          tStart: wave * 0.62,
          isWarn: rnd > 0.80,
          isBright: rnd > 0.44,
          shardDir: rnd2 > 0.5 ? 1 : -1,
          shardY: (rnd2 - 0.5) * 2,
        });
      }
    }

    const startTs = performance.now();
    let rafId = 0;
    const finish = () => {
      if (rafId) { cancelAnimationFrame(rafId); activeRafs.delete(rafId); rafId = 0; }
      cleanupOverlay(canvas);
    };

    const draw = (now) => {
      activeRafs.delete(rafId);
      rafId = 0;
      if (destroyed || !canvas.isConnected || activeMode() !== 'full') {
        finish();
        return;
      }
      const p = clamp((now - startTs) / duration, 0, 1);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);

      for (let i = 0; i < tiles.length; i += 1) {
        const t = tiles[i];
        const local = p - t.tStart;
        if (local >= 0.38) continue;
        if (local < 0) {
          ctx.globalAlpha = 0.92;
          ctx.fillStyle = pal.void;
          ctx.fillRect(t.x + 0.5, t.y + 0.5, t.w - 1, t.h - 1);
          ctx.globalAlpha = 0.66;
          ctx.strokeStyle = pal.line;
          ctx.lineWidth = 1;
          ctx.strokeRect(t.x + 0.5, t.y + 0.5, t.w - 1, t.h - 1);
        } else {
          const frac = local / 0.38;
          const accent = t.isWarn ? pal.warn : pal.act;
          const shrink = frac * 0.48;
          const ox = t.x + t.w * shrink * 0.5 + t.shardDir * frac * 6;
          const oy = t.y + t.h * shrink * 0.5 + t.shardY * frac * 5;
          const sw = Math.max(2, t.w * (1 - shrink) - 1);
          const sh = Math.max(2, t.h * (1 - shrink) - 1);
          ctx.globalAlpha = frac < 0.46 ? (t.isBright ? 0.58 : 0.32) : (1 - frac) * 0.42;
          ctx.fillStyle = accent;
          ctx.fillRect(ox, oy, sw, sh);
          ctx.globalAlpha = (1 - frac) * 0.96;
          ctx.strokeStyle = frac < 0.34 ? pal.ink : accent;
          ctx.lineWidth = 1.1;
          ctx.strokeRect(ox + 0.5, oy + 0.5, sw, sh);
          if (frac < 0.72 && sw >= 8 && sh >= 8) {
            ctx.globalAlpha = (1 - frac) * 0.95;
            ctx.fillStyle = t.isWarn ? pal.warn : pal.ink;
            ctx.fillRect(ox + sw * 0.5 - 2, oy + sh * 0.5 - 2, 4, 4);
          }
          if (frac >= 0.35 && frac < 0.85) {
            ctx.globalAlpha = (1 - frac) * 0.9;
            ctx.fillStyle = accent;
            ctx.fillRect(t.x + t.w - 5 + t.shardDir * frac * 7, t.y + 2 - frac * 4, 4, 4);
          }
        }
      }
      ctx.globalAlpha = 1;

      if (p < 1) {
        rafId = requestAnimationFrame(draw); // fui-lint-ignore: R15
        activeRafs.add(rafId);
      } else {
        finish();
      }
    };

    rafId = requestAnimationFrame(draw); // fui-lint-ignore: R15
    activeRafs.add(rafId);
    trackTimeout(finish, duration + 140);
  }

  // Layer 2: 4-Corner Optical Bracket Snap + 2px Laser Scanline (720ms WAAPI)
  function playBracketScan(el, { delay = 0, tone = 'act' } = {}) {
    if (destroyed || activeMode() === 'off' || !isVisibleBox(el)) return;
    const rect = el.getBoundingClientRect();
    const wrap = document.createElement('div');
    wrap.className = 'moss-fx-bracket';
    if (tone === 'warn') wrap.dataset.tone = 'warn';
    wrap.style.left = `${Math.round(rect.left)}px`;
    wrap.style.top = `${Math.round(rect.top)}px`;
    wrap.style.width = `${Math.round(rect.width)}px`;
    wrap.style.height = `${Math.round(rect.height)}px`;
    wrap.innerHTML = '<i class="moss-fx-bracket__c moss-fx-bracket__c--tl"></i><i class="moss-fx-bracket__c moss-fx-bracket__c--tr"></i><i class="moss-fx-bracket__c moss-fx-bracket__c--bl"></i><i class="moss-fx-bracket__c moss-fx-bracket__c--br"></i><span class="moss-fx-bracket__clip"><b class="moss-fx-bracket__scan"></b></span>';
    document.body.appendChild(wrap);
    activeOverlays.add(wrap);

    const offsets = {
      tl: 'translate(-18px, -18px)',
      tr: 'translate(18px, -18px)',
      bl: 'translate(-18px, 18px)',
      br: 'translate(18px, 18px)',
    };
    Object.entries(offsets).forEach(([k, startTf]) => {
      const c = wrap.querySelector(`.moss-fx-bracket__c--${k}`);
      if (c?.animate) {
        trackAnim(c.animate([
          { transform: startTf, opacity: 0 },
          { transform: 'translate(0, 0)', opacity: 1, offset: 0.24 },
          { transform: 'translate(0, 0)', opacity: 0.95, offset: 0.76 },
          { transform: 'translate(0, 0)', opacity: 0 },
        ], { duration: 720, delay, easing: 'cubic-bezier(0.2, 0.92, 0.24, 1)', fill: 'both' }));
      }
    });
    const clip = wrap.querySelector('.moss-fx-bracket__clip');
    if (clip?.animate) {
      trackAnim(clip.animate([
        { opacity: 0 },
        { opacity: 0.9, offset: 0.2 },
        { opacity: 0.4, offset: 0.74 },
        { opacity: 0 },
      ], { duration: 720, delay, easing: 'linear', fill: 'both' }));
    }
    const scan = wrap.querySelector('.moss-fx-bracket__scan');
    const hPx = Math.max(40, Math.round(rect.height));
    if (scan?.animate) {
      trackAnim(scan.animate([
        { transform: 'translateY(-16px)', opacity: 0 },
        { opacity: 0.92, offset: 0.1 },
        { opacity: 0.85, offset: 0.88 },
        { transform: `translateY(${hPx}px)`, opacity: 0 },
      ], { duration: 640, delay, easing: 'linear', fill: 'both' }));
    }
    trackTimeout(() => cleanupOverlay(wrap), delay + 780);
  }

  // Layer 3: Power-Bus Staggered Relay Ignition (460ms WAAPI)
  function playBusPower(el, { delay = 0 } = {}) {
    if (destroyed || activeMode() === 'off' || !el || !el.isConnected || !el.animate) return;
    trackAnim(el.animate([
      { opacity: 0 },
      { opacity: 0.92, offset: 0.18 },
      { opacity: 0.16, offset: 0.32 },
      { opacity: 1, offset: 0.52 },
      { opacity: 0.48, offset: 0.66 },
      { opacity: 1 },
    ], { duration: 460, delay, easing: 'steps(6, end)', fill: 'backwards' }));
  }

  // Layer 5: Signal De-Interlace (420ms WAAPI)
  function playDeinterlace(el, { delay = 0 } = {}) {
    if (destroyed || activeMode() === 'off' || !el || !el.isConnected || !el.animate) return;
    trackAnim(el.animate([
      { opacity: 0, transform: 'translateX(-14px)', clipPath: 'inset(0 0 76% 0)' },
      { opacity: 0.72, transform: 'translateX(8px)', clipPath: 'inset(0 0 46% 0)', offset: 0.24 },
      { opacity: 0.9, transform: 'translateX(-5px)', clipPath: 'inset(0 0 22% 0)', offset: 0.48 },
      { opacity: 0.98, transform: 'translateX(2px)', clipPath: 'inset(0 0 4% 0)', offset: 0.72 },
      { opacity: 1, transform: 'translateX(0)', clipPath: 'inset(0 0 0 0)' },
    ], { duration: 420, delay, easing: 'steps(5, end)', fill: 'backwards' }));
  }

  // Layer 4: Telemetry Header Decode Scrambler (leaf-text safe)
  function scrambleElement(el, { duration = 560, delay = 0 } = {}) {
    if (destroyed || activeMode() !== 'full' || !el || !el.isConnected) return;
    if (el.childElementCount > 0) return;
    const orig = el.dataset.mossFxOrig || String(el.textContent || '');
    if (orig.trim().length < 2 || orig.length > 48) return;
    el.dataset.mossFxOrig = orig;

    const prevCancel = scramblingEls.get(el);
    if (prevCancel) prevCancel();

    let rafId = 0;
    let timerId = 0;
    const stop = (restore = true) => {
      if (timerId) { clearTimeout(timerId); activeTimers.delete(timerId); timerId = 0; }
      if (rafId) { cancelAnimationFrame(rafId); activeRafs.delete(rafId); rafId = 0; }
      if (restore && el.isConnected) el.textContent = orig;
      delete el.dataset.mossFxOrig;
      scramblingEls.delete(el);
    };
    scramblingEls.set(el, () => stop(true));

    const begin = () => {
      const startTs = performance.now();
      const chars = Array.from(orig);
      const step = (now) => {
        activeRafs.delete(rafId);
        rafId = 0;
        if (destroyed || !el.isConnected || activeMode() !== 'full') { stop(true); return; }
        const p = clamp((now - startTs) / duration, 0, 1);
        const locked = Math.floor(p * chars.length);
        let out = '';
        for (let i = 0; i < chars.length; i += 1) {
          const ch = chars[i];
          if (i < locked || /\s/.test(ch) || ch === '·') {
            out += ch;
          } else if (i === locked) {
            out += '█';
          } else {
            const gIdx = Math.floor(hash2d(i + Math.floor(now / 42), chars.length) * DECODE_GLYPHS.length);
            out += DECODE_GLYPHS[gIdx];
          }
        }
        el.textContent = out;
        if (p < 1) {
          rafId = requestAnimationFrame(step); // fui-lint-ignore: R15
          activeRafs.add(rafId);
        } else {
          stop(true);
        }
      };
      rafId = requestAnimationFrame(step); // fui-lint-ignore: R15
      activeRafs.add(rafId);
    };

    if (delay > 0) timerId = trackTimeout(begin, delay);
    else begin();
  }

  function playBootSequence() {
    const mode = activeMode();
    if (destroyed || mode === 'off') return;
    const cards = Array.from(document.querySelectorAll('.moss-rail-card, .moss-dock, #comms-panel')).filter(isVisibleBox);
    cards.forEach((el, idx) => {
      const delay = Math.min(480, idx * 80);
      if (idx < 5) playBracketScan(el, { delay, tone: el.id === 'comms-panel' ? 'act' : 'warn' });
      playBusPower(el, { delay });
      if (mode === 'full' && idx < 3) {
        trackTimeout(() => playTileUnlock(el, { duration: 720 }), delay);
      }
    });

    // 6-camera matrix rapid ripple
    document.querySelectorAll('.moss-cam-matrix .fui-matrix__key').forEach((btn, i) => {
      if (isVisibleBox(btn)) playBusPower(btn, { delay: 80 + i * 55 });
    });

    if (mode === 'full') {
      const headers = document.querySelectorAll('.moss-rail-card h2 span[data-i18n], .moss-dock .fui-panel__title, #p-comms');
      let count = 0;
      headers.forEach((el) => {
        if (count >= 8 || !isVisibleBox(el)) return;
        scrambleElement(el, { duration: 540, delay: 60 + count * 45 });
        count += 1;
      });
    }
  }

  // Bind Settings Display Tab Controls (#set-motion-group & #set-motion-replay)
  function syncSettingsButtons() {
    const cur = getUiMotionMode();
    document.querySelectorAll('#set-motion-group [data-ui-motion-pick]').forEach((btn) => {
      btn.setAttribute('aria-checked', String(btn.dataset.uiMotionPick === cur));
    });
  }
  syncSettingsButtons();

  document.querySelectorAll('#set-motion-group [data-ui-motion-pick]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = setUiMotionMode(btn.dataset.uiMotionPick);
      syncSettingsButtons();
      if (next !== 'off') replayDemo();
    });
  });

  document.getElementById('set-motion-replay')?.addEventListener('click', () => replayDemo());

  function replayDemo() {
    playBootSequence();
    const dlg = document.getElementById('dlg-settings');
    if (dlg?.hasAttribute('open') && activeMode() === 'full') {
      playTileUnlock(dlg, { duration: 820, inTopLayer: true });
      const title = dlg.querySelector('.fui-dialog__title, h2');
      if (title) scrambleElement(title, { duration: 560, delay: 40 });
    }
  }

  // Observe all <dialog open> -> Layer 1 (Matrix Tile Lock-In) + Layer 4 (Dialog Title Decode)
  const dlgObserver = new MutationObserver((mutations) => {
    if (destroyed || activeMode() === 'off') return;
    for (const m of mutations) {
      if (m.type === 'attributes' && m.attributeName === 'open' && m.target?.tagName === 'DIALOG') {
        const dlg = m.target;
        if (!dlg.hasAttribute('open')) continue;
        requestAnimationFrame(() => { // fui-lint-ignore: R15
          if (destroyed || !dlg.hasAttribute('open')) return;
          if (activeMode() === 'full') {
            playTileUnlock(dlg, { duration: 820, inTopLayer: true });
            const title = dlg.querySelector('.fui-dialog__title, h2');
            if (title) scrambleElement(title, { duration: 560, delay: 60 });
          } else {
            playBusPower(dlg, { delay: 0 });
          }
        });
      }
    }
  });
  document.querySelectorAll('dialog').forEach((dlg) => {
    dlgObserver.observe(dlg, { attributes: true, attributeFilter: ['open'] });
  });

  // Observe hidden toggles & newly spawned HUD cards / turns -> Layer 1+2 / Layer 5
  const bodyObserver = new MutationObserver((mutations) => {
    if (destroyed || activeMode() === 'off') return;
    for (const m of mutations) {
      if (m.type === 'attributes' && m.attributeName === 'hidden') {
        const el = m.target;
        if (el instanceof HTMLElement && !el.hidden) {
          if (el.id === 'alert-banner' || el.id === 'pulse-toast') playDeinterlace(el, { delay: 0 });
          else if (el.id === 'stage-gesture-hud' || el.id === 'stage-think-matrix') {
            playTileUnlock(el, { duration: 720 });
            playBracketScan(el, { delay: 0 });
          } else if (el.classList.contains('moss-settings-pane')) {
            el.querySelectorAll('.moss-set-card').forEach((card, idx) => {
              playDeinterlace(card, { delay: idx * 60 });
            });
          }
        }
        continue;
      }
      if (m.type !== 'childList' || !m.addedNodes.length) continue;
      for (const node of m.addedNodes) {
        if (!(node instanceof HTMLElement)) continue;
        if (node.classList.contains('moss-fx-tile-canvas') || node.classList.contains('moss-fx-tile-portal') || node.classList.contains('moss-fx-bracket')) continue;
        if (node.classList.contains('moss-hud-card')) {
          requestAnimationFrame(() => { // fui-lint-ignore: R15
            playTileUnlock(node, { duration: 720 });
            playBracketScan(node, { delay: 0 });
          });
          continue;
        }
        if (hydrated && node.classList.contains('fui-chat__item')) {
          const now = performance.now();
          if (now - lastTurnAnimTs > 120) {
            lastTurnAnimTs = now;
            playDeinterlace(node, { delay: 0 });
          }
        }
      }
    }
  });
  bodyObserver.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['hidden'],
  });

  // Trigger cold-boot sequence once opening movie is hidden (or immediately when skipped)
  const openingEl = document.getElementById('opening-overlay');
  let openingObs = null;
  const triggerBootOnce = () => {
    if (bootPlayed || destroyed) return;
    bootPlayed = true;
    openingObs?.disconnect();
    openingObs = null;
    trackTimeout(() => playBootSequence(), 240);
  };
  if (!openingEl || openingEl.hidden || getComputedStyle(openingEl).display === 'none') {
    triggerBootOnce();
  } else {
    openingObs = new MutationObserver(() => {
      if (openingEl.hidden || getComputedStyle(openingEl).display === 'none') triggerBootOnce();
    });
    openingObs.observe(openingEl, { attributes: true, attributeFilter: ['hidden', 'class', 'style'] });
  }
  trackTimeout(() => { hydrated = true; }, 1600);

  return {
    getMode: getUiMotionMode,
    setMode(mode) {
      const next = setUiMotionMode(mode);
      syncSettingsButtons();
      if (next !== 'off') replayDemo();
      return next;
    },
    playBootSequence,
    playTileUnlock,
    playBracketScan,
    playDeinterlace,
    replayDemo,
    destroy() {
      destroyed = true;
      dlgObserver.disconnect();
      bodyObserver.disconnect();
      openingObs?.disconnect();
      activeTimers.forEach((id) => clearTimeout(id));
      activeTimers.clear();
      activeRafs.forEach((id) => cancelAnimationFrame(id));
      activeRafs.clear();
      activeAnims.forEach((a) => { try { a.cancel(); } catch { /* ignore */ } });
      activeAnims.clear();
      scramblingEls.forEach((cancel) => cancel());
      scramblingEls.clear();
      Array.from(activeOverlays).forEach(cleanupOverlay);
    },
  };
}
