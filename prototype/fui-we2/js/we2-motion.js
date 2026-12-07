/**
 * WE2 5-Layer Film-Grade FUI Entrance Motion Engine.
 *  1) Matrix Tile Lock-In (quantized digital blocks dissolving on modals / float cards / OPT-CAM)
 *  2) 4-Corner Optical Bracket Snap + 1px Laser Scanline (major stations on boot / layout switch)
 *  3) Power-Bus Staggered Relay Ignition (ordered rail / station sequence)
 *  4) Telemetry Decode Scrambler (leaf header strings & numeric counters)
 *  5) Signal De-Interlace (toasts, new turns, alerts, bulletins)
 *
 * Shared preference key: localStorage['moss.ui.motion'] = 'full' | 'minimal' | 'off'.
 * Honors prefers-reduced-motion & data-frozen="true". Zero hardcoded off-palette colors.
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

function parseColorTuple(raw, fallback) {
  const s = String(raw || '').trim();
  const m = s.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i);
  if (m) return [Number(m[1]), Number(m[2]), Number(m[3])];
  const hex = s.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (hex) {
    const h = hex[1];
    if (h.length === 3) {
      return [parseInt(h[0] + h[0], 16), parseInt(h[1] + h[1], 16), parseInt(h[2] + h[2], 16)];
    }
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
  }
  return fallback;
}

function readMotionPalette() {
  const cs = getComputedStyle(document.documentElement);
  return {
    void: parseColorTuple(cs.getPropertyValue('--we2-void'), [8, 10, 12]),
    line: parseColorTuple(cs.getPropertyValue('--we2-line-2'), [58, 74, 88]),
    ueg: parseColorTuple(cs.getPropertyValue('--we2-ueg'), [72, 212, 240]),
    eye: parseColorTuple(cs.getPropertyValue('--we2-eye'), [232, 64, 52]),
    ink: parseColorTuple(cs.getPropertyValue('--we2-ink'), [236, 242, 248]),
  };
}

function rgba(tuple, alpha) {
  return `rgba(${tuple[0]}, ${tuple[1]}, ${tuple[2]}, ${alpha})`;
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
  window.dispatchEvent(new CustomEvent('moss:ui-motion-change', { detail: { mode: next } }));
  return next;
}

function isReducedMotion() {
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function isFrozen() {
  return document.documentElement?.dataset?.frozen === 'true';
}

function activeMode() {
  if (isReducedMotion() || isFrozen()) return 'off';
  return getUiMotionMode();
}

export function createWe2Motion() {
  let destroyed = false;
  const activeTimers = new Set();
  const activeRafs = new Set();
  const activeOverlays = new Set();
  const scramblingEls = new Map();
  let hydrated = false;
  let lastTurnAnimTs = 0;
  let lastSettingsTab = '';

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
      canvas.className = 'we2-fx-tile-canvas';
      el.appendChild(canvas);
    } else {
      canvas.className = 'we2-fx-tile-portal';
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

    const pal = readMotionPalette();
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
          isEye: rnd > 0.80,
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
          ctx.fillStyle = rgba(pal.void, 0.92);
          ctx.fillRect(t.x + 0.5, t.y + 0.5, t.w - 1, t.h - 1);
          ctx.strokeStyle = rgba(pal.line, 0.66);
          ctx.lineWidth = 1;
          ctx.strokeRect(t.x + 0.5, t.y + 0.5, t.w - 1, t.h - 1);
        } else {
          const frac = local / 0.38;
          const accent = t.isEye ? pal.eye : pal.ueg;
          const shrink = frac * 0.48;
          const ox = t.x + t.w * shrink * 0.5 + t.shardDir * frac * 6;
          const oy = t.y + t.h * shrink * 0.5 + t.shardY * frac * 5;
          const sw = Math.max(2, t.w * (1 - shrink) - 1);
          const sh = Math.max(2, t.h * (1 - shrink) - 1);
          const fillAlpha = frac < 0.46 ? (t.isBright ? 0.58 : 0.32) : (1 - frac) * 0.42;
          ctx.fillStyle = rgba(accent, fillAlpha);
          ctx.fillRect(ox, oy, sw, sh);
          ctx.strokeStyle = rgba(frac < 0.34 ? pal.ink : accent, (1 - frac) * 0.96);
          ctx.lineWidth = 1.1;
          ctx.strokeRect(ox + 0.5, oy + 0.5, sw, sh);
          if (frac < 0.72 && sw >= 8 && sh >= 8) {
            ctx.fillStyle = rgba(t.isEye ? pal.eye : pal.ink, (1 - frac) * 0.95);
            ctx.fillRect(ox + sw * 0.5 - 2, oy + sh * 0.5 - 2, 4, 4);
          }
          if (frac >= 0.35 && frac < 0.85) {
            ctx.fillStyle = rgba(accent, (1 - frac) * 0.9);
            ctx.fillRect(t.x + t.w - 5 + t.shardDir * frac * 7, t.y + 2 - frac * 4, 4, 4);
          }
        }
      }

      if (p < 1) {
        rafId = requestAnimationFrame(draw);
        activeRafs.add(rafId);
      } else {
        finish();
      }
    };

    rafId = requestAnimationFrame(draw);
    activeRafs.add(rafId);
    trackTimeout(finish, duration + 140);
  }

  // Layer 2: 4-Corner Optical Bracket Snap + 1px Laser Scanline
  function playBracketScan(el, { delay = 0, tone = 'ueg' } = {}) {
    const mode = activeMode();
    if (destroyed || mode === 'off' || !isVisibleBox(el)) return;
    const rect = el.getBoundingClientRect();
    const wrap = document.createElement('div');
    wrap.className = 'we2-fx-bracket';
    if (tone === 'eye') wrap.dataset.tone = 'eye';
    wrap.style.left = `${Math.round(rect.left)}px`;
    wrap.style.top = `${Math.round(rect.top)}px`;
    wrap.style.width = `${Math.round(rect.width)}px`;
    wrap.style.height = `${Math.round(rect.height)}px`;
    wrap.style.setProperty('--we2-fx-delay', `${delay}ms`);
    wrap.style.setProperty('--we2-fx-h', `${Math.max(40, Math.round(rect.height))}px`);
    wrap.innerHTML = '<i class="we2-fx-bracket__c we2-fx-bracket__c--tl"></i><i class="we2-fx-bracket__c we2-fx-bracket__c--tr"></i><i class="we2-fx-bracket__c we2-fx-bracket__c--bl"></i><i class="we2-fx-bracket__c we2-fx-bracket__c--br"></i><span class="we2-fx-bracket__clip"><b class="we2-fx-bracket__scan"></b></span>';
    document.body.appendChild(wrap);
    activeOverlays.add(wrap);
    trackTimeout(() => cleanupOverlay(wrap), delay + 780);
  }

  // Layer 3: Power-Bus Staggered Relay Ignition
  function playBusPower(el, { delay = 0 } = {}) {
    if (destroyed || activeMode() === 'off' || !el || !el.isConnected) return;
    el.classList.remove('we2-fx-bus');
    el.style.setProperty('--we2-fx-delay', `${delay}ms`);
    void el.offsetWidth;
    el.classList.add('we2-fx-bus');
    trackTimeout(() => {
      if (el.isConnected) el.classList.remove('we2-fx-bus');
    }, delay + 520);
  }

  // Layer 5: Signal De-Interlace
  function playDeinterlace(el, { delay = 0 } = {}) {
    if (destroyed || activeMode() === 'off' || !el || !el.isConnected) return;
    el.classList.remove('we2-fx-interlace');
    el.style.setProperty('--we2-fx-delay', `${delay}ms`);
    void el.offsetWidth;
    el.classList.add('we2-fx-interlace');
    trackTimeout(() => {
      if (el.isConnected) el.classList.remove('we2-fx-interlace');
    }, delay + 480);
  }

  // Layer 4: Telemetry Header Decode Scrambler (leaf-text safe)
  function scrambleElement(el, { duration = 560, delay = 0 } = {}) {
    if (destroyed || activeMode() !== 'full' || !el || !el.isConnected) return;
    if (el.childElementCount > 0) return;
    const orig = el.dataset.we2FxOrig || String(el.textContent || '');
    if (orig.trim().length < 2 || orig.length > 48) return;
    el.dataset.we2FxOrig = orig;

    const prevCancel = scramblingEls.get(el);
    if (prevCancel) prevCancel();

    let rafId = 0;
    let timerId = 0;
    const stop = (restore = true) => {
      if (timerId) { clearTimeout(timerId); activeTimers.delete(timerId); timerId = 0; }
      if (rafId) { cancelAnimationFrame(rafId); activeRafs.delete(rafId); rafId = 0; }
      if (restore && el.isConnected) el.textContent = orig;
      delete el.dataset.we2FxOrig;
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
          rafId = requestAnimationFrame(step);
          activeRafs.add(rafId);
        } else {
          stop(true);
        }
      };
      rafId = requestAnimationFrame(step);
      activeRafs.add(rafId);
    };

    if (delay > 0) {
      timerId = trackTimeout(begin, delay);
    } else {
      begin();
    }
  }

  function scrambleHeaders(root = document, { limit = 10, baseDelay = 20 } = {}) {
    if (destroyed || activeMode() !== 'full' || !root) return;
    const nodes = root.querySelectorAll(
      '.we2-section__title b, .we2-cinema-radial-head span, .we2-dialog__head h2, .we2-plate__tag',
    );
    let count = 0;
    nodes.forEach((el) => {
      if (count >= limit || !isVisibleBox(el)) return;
      scrambleElement(el, { duration: 540, delay: baseDelay + count * 45 });
      count += 1;
    });
  }

  // Orchestrated Boot / Layout-Switch Sequence (Layers 1 + 2 + 3 + 4 + 5)
  function playStationSequence({ includeTileOnSide = true } = {}) {
    const mode = activeMode();
    if (destroyed || mode === 'off') return;
    const candidates = [
      document.getElementById('we2-device-root'),
      document.getElementById('we2-vox-root'),
      document.getElementById('we2-dialogue-root'),
      document.getElementById('we2-ops-root'),
      document.getElementById('we2-cinema-bulletins'),
      document.getElementById('we2-plate'),
    ].filter((el) => isVisibleBox(el));

    candidates.forEach((el, idx) => {
      const delay = Math.min(440, idx * 85);
      if (el.id !== 'we2-plate' && idx < 4) {
        playBracketScan(el, { delay, tone: el.id === 'we2-cinema-bulletins' ? 'eye' : 'ueg' });
      }
      playBusPower(el, { delay });
      if (includeTileOnSide && (el.id === 'we2-device-root' || el.id === 'we2-cinema-bulletins' || el.id === 'we2-ops-root')) {
        trackTimeout(() => playTileUnlock(el, { duration: 720 }), delay);
      }
    });

    // Bulletin rows cascade with Layer 5 De-Interlace
    const bulRows = document.querySelectorAll('.we2-bul-row');
    let bulIdx = 0;
    bulRows.forEach((row) => {
      if (!isVisibleBox(row) || bulIdx >= 4) return;
      playDeinterlace(row, { delay: 180 + bulIdx * 70 });
      bulIdx += 1;
    });

    if (mode === 'full') {
      scrambleHeaders(document, { limit: 10, baseDelay: 60 });
    }
  }

  // Dialog Open Observer -> Layer 1 (Matrix Tile Lock-In) + Layer 4 (Dialog Header Decode)
  const dlgObserver = new MutationObserver((mutations) => {
    if (destroyed || activeMode() === 'off') return;
    for (const m of mutations) {
      if (m.type === 'attributes' && m.attributeName === 'open' && m.target?.tagName === 'DIALOG') {
        const dlg = m.target;
        if (!dlg.hasAttribute('open')) continue;
        requestAnimationFrame(() => {
          if (destroyed || !dlg.hasAttribute('open')) return;
          if (activeMode() === 'full') {
            playTileUnlock(dlg, { duration: 820, inTopLayer: true });
            const h2 = dlg.querySelector('h2');
            if (h2) scrambleElement(h2, { duration: 560, delay: 70 });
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

  // Dynamic Subtree Observer -> Float Cards / OPT-CAM (Layer 1+2) & Toasts / Turns / Alerts (Layer 5)
  const bodyObserver = new MutationObserver((mutations) => {
    if (destroyed || activeMode() === 'off') return;
    for (const m of mutations) {
      if (m.type === 'attributes' && m.attributeName === 'hidden') {
        const el = m.target;
        if (el instanceof HTMLElement && !el.hidden) {
          if (el.id === 'we2-toast' || el.id === 'we2-pulse-strip') playDeinterlace(el, { delay: 0 });
          else if (el.classList.contains('we2-cam-deck')) {
            playTileUnlock(el, { duration: 720 });
            playBracketScan(el, { delay: 0, tone: 'ueg' });
          }
        }
        continue;
      }
      if (m.type !== 'childList' || !m.addedNodes.length) continue;
      for (const node of m.addedNodes) {
        if (!(node instanceof HTMLElement)) continue;
        if (node.classList.contains('we2-fx-tile-canvas') || node.classList.contains('we2-fx-tile-portal') || node.classList.contains('we2-fx-bracket')) continue;

        if (node.tagName === 'DIALOG') {
          dlgObserver.observe(node, { attributes: true, attributeFilter: ['open'] });
          continue;
        }
        if (
          node.classList.contains('we2-float-card')
          || node.classList.contains('we2-cam-deck')
          || node.classList.contains('we2-tcard')
        ) {
          requestAnimationFrame(() => {
            playTileUnlock(node, { duration: 720 });
            playBracketScan(node, { delay: 0 });
          });
          continue;
        }
        if (node.classList.contains('we2-moss-set-stack')) {
          const curTab = document.querySelector('#we2-settings-tabs [aria-selected="true"]')?.dataset?.settingsTab || '';
          if (curTab && curTab !== lastSettingsTab) {
            lastSettingsTab = curTab;
            node.querySelectorAll('.we2-moss-set-block').forEach((blk, idx) => {
              playDeinterlace(blk, { delay: idx * 65 });
            });
          }
          continue;
        }
        if (node.classList.contains('we2-toast') || node.id === 'we2-toast') {
          playDeinterlace(node, { delay: 0 });
          continue;
        }
        if (hydrated && node.classList.contains('we2-turn')) {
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

  // React to Layout (A <-> B) and Scene changes
  const onLayoutChange = () => {
    requestAnimationFrame(() => playStationSequence({ includeTileOnSide: true }));
  };
  const onSceneChange = () => {
    const shell = document.getElementById('we2-main-grid');
    if (shell) playBracketScan(shell, { delay: 0, tone: 'ueg' });
  };
  window.addEventListener('we2:layout-change', onLayoutChange);
  window.addEventListener('we2:scene-change', onSceneChange);

  // Initial Cold-Boot Sequence (wait 260ms for first paint & fonts) + mark hydrated
  trackTimeout(() => playStationSequence({ includeTileOnSide: true }), 260);
  trackTimeout(() => { hydrated = true; }, 1600);

  return {
    getMode: getUiMotionMode,
    setMode(mode) {
      const next = setUiMotionMode(mode);
      if (next !== 'off') playStationSequence({ includeTileOnSide: next === 'full' });
      return next;
    },
    playBootSequence: () => playStationSequence({ includeTileOnSide: true }),
    playTileUnlock,
    playBracketScan,
    playDeinterlace,
    scrambleElement,
    replayDemo() {
      const dlg = document.getElementById('we2-dlg-settings');
      playStationSequence({ includeTileOnSide: true });
      if (dlg?.hasAttribute('open') && activeMode() === 'full') {
        playTileUnlock(dlg, { duration: 820, inTopLayer: true });
        const h2 = dlg.querySelector('h2');
        if (h2) scrambleElement(h2, { duration: 560, delay: 40 });
      }
    },
    destroy() {
      destroyed = true;
      dlgObserver.disconnect();
      bodyObserver.disconnect();
      window.removeEventListener('we2:layout-change', onLayoutChange);
      window.removeEventListener('we2:scene-change', onSceneChange);
      activeTimers.forEach((id) => clearTimeout(id));
      activeTimers.clear();
      activeRafs.forEach((id) => cancelAnimationFrame(id));
      activeRafs.clear();
      scramblingEls.forEach((cancel) => cancel());
      scramblingEls.clear();
      Array.from(activeOverlays).forEach(cleanupOverlay);
    },
  };
}
