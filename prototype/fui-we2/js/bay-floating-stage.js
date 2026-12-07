/**
 * WE2 Cinema-Grade Holographic Multi-Card Floating Optical Projection Stage.
 *
 * Replaces the old fixed side-bay tab with non-blocking, 550W-avoiding,
 * multi-instance floating projection windows for both Layout A (tri-wing) and
 * Layout B (cinema-stage):
 *   - Supports multiple concurrent floating cards (wireframes, dossiers, images, media)
 *   - Choreographed optical enter (staggered aperture unfold + 1px laser scan sweep)
 *   - Precision 2px rAF countdown fuse bar for auto-triggered cards (6s post-speech / 9s silent)
 *   - Zero-interruption freeze on hover, drag, resize, fullscreen, active media, or Pin
 *   - Smooth two-phase optical retract exit (1.2s gentle pre-fade + 480ms soft collapse,
 *     NEVER abrupt DOM removal; hovering during pre-fade instantly revives the card!)
 *   - Compact topbar Dock Launcher popover under #we2-bay-btn to re-open or manage cards
 */
import { escapeHtml } from './markdown.js';

const AUTO_AFTER_SPEECH_MS = 6000;
const AUTO_SILENT_MS = 9000;
const PRE_FADE_MS = 1200;
const HOVER_GRACE_MS = 3800;
const EXIT_ANIM_MS = 480;
const MAX_OPEN_CARDS = 6;
const MIN_CARD_W = 320;
const MIN_CARD_H = 260;

const KIND_META = {
  media: { idx: '01', code: 'MEDIA', zh: '声学媒体舱', tone: 'ok', w: 432, h: 484 },
  image: { idx: '02', code: 'OPTIC', zh: '光学影像台', tone: 'ueg', w: 440, h: 452 },
  dossier: { idx: '03', code: 'DOSSIER', zh: '图文档案', tone: 'ueg', w: 420, h: 462 },
  wire: { idx: '04', code: '3D WIRE', zh: '工程线框', tone: 'focus', w: 452, h: 488 },
};

const CONTROL_SEL = 'button, a, input, select, textarea, .we2-float-card__acts';

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

export function createFloatingProjectionStage({
  anchorBtn = null,
  onQuickLaunch,
  onDropLocalFile,
  onOpenRegistryItem,
  onCountChange,
} = {}) {
  const doc = document;
  const reducedQuery = typeof matchMedia === 'function'
    ? matchMedia('(prefers-reduced-motion: reduce)')
    : { matches: false };

  const openCards = new Map(); // key -> cardEntry
  const registry = new Map();  // key -> { key, kind, title, subtitle, tone, payload, updatedAt }
  let zCounter = 40;
  let expandedKey = null;
  let speechState = 'idle'; // 'idle' | 'thinking' | 'speaking'
  let tickRaf = 0;
  let lastTickTs = 0;
  let dockOpen = false;
  let destroyed = false;

  const isMotionReduced = () => (
    doc.documentElement?.dataset?.frozen === 'true' || Boolean(reducedQuery.matches)
  );

  // 1. Floating Stage Layer + Fullscreen Backdrop
  const backdropEl = doc.createElement('div');
  backdropEl.className = 'we2-float-backdrop';
  backdropEl.hidden = true;
  backdropEl.addEventListener('click', () => {
    if (expandedKey) setCardExpanded(expandedKey, false);
  });

  const stageEl = doc.createElement('div');
  stageEl.className = 'we2-float-stage';
  stageEl.dataset.we2FloatStage = 'true';
  stageEl.setAttribute('aria-label', '550W 全息光学悬浮投影层');

  // 2. Compact Topbar Dock Launcher Popover (anchored under #we2-bay-btn)
  const dockEl = doc.createElement('section');
  dockEl.className = 'we2-bay-dock we2-corners';
  dockEl.dataset.bayDock = 'true';
  dockEl.hidden = true;
  dockEl.setAttribute('aria-label', '550W 光学检视舱托盘');
  dockEl.innerHTML = `
    <header class="we2-bay-dock__head">
      <div class="we2-bay-dock__title">
        <span class="we2-code-badge" data-tone="ueg">OPTICAL BAY</span>
        <strong>全息悬浮检视舱</strong>
        <span class="we2-bay-dock__stat we2-num" data-dock-stat>0 OPEN</span>
      </div>
      <div class="we2-bay-dock__head-acts">
        <input type="file" data-dock-file hidden accept="image/*,.md,.txt,.json,.csv,.pdf,.log,.html,.py,.js,.ts">
        <button type="button" class="we2-key we2-moss-key-xs" data-dock-pick title="导入本地图片、PDF 或文本直接悬浮弹出">+ 载入</button>
        <button type="button" class="we2-key we2-moss-key-xs" data-dock-close title="关闭托盘">✕</button>
      </div>
    </header>
    <div class="we2-bay-dock__launch" role="group" aria-label="快捷弹出检视卡片">
      <button type="button" class="we2-bay-dock__qbtn" data-dock-quick="media"><span>01</span><strong>媒体舱</strong></button>
      <button type="button" class="we2-bay-dock__qbtn" data-dock-quick="image"><span>02</span><strong>影像台</strong></button>
      <button type="button" class="we2-bay-dock__qbtn" data-dock-quick="dossier"><span>03</span><strong>图文档案</strong></button>
      <button type="button" class="we2-bay-dock__qbtn" data-dock-quick="wire"><span>04</span><strong>3D 线框</strong></button>
    </div>
    <div class="we2-bay-dock__list we2-moss-scroll" data-dock-list></div>
    <footer class="we2-bay-dock__foot">
      <button type="button" class="we2-key we2-moss-key-xs" data-dock-pin-all>全部钉住</button>
      <button type="button" class="we2-key we2-moss-key-xs" data-dock-reset>重排位置</button>
      <button type="button" class="we2-key we2-moss-key-xs" data-tone="alert" data-dock-clear>收起全部</button>
    </footer>
  `;

  doc.body.append(backdropEl, stageEl, dockEl);

  const dockStatEl = dockEl.querySelector('[data-dock-stat]');
  const dockListEl = dockEl.querySelector('[data-dock-list]');
  const dockFileInput = dockEl.querySelector('[data-dock-file]');
  const dockPickBtn = dockEl.querySelector('[data-dock-pick]');
  const dockCloseBtn = dockEl.querySelector('[data-dock-close]');
  const dockPinAllBtn = dockEl.querySelector('[data-dock-pin-all]');
  const dockResetBtn = dockEl.querySelector('[data-dock-reset]');
  const dockClearBtn = dockEl.querySelector('[data-dock-clear]');

  /* ── Safe Viewport Geometry & Smart 550W-Avoiding Slot Planner ── */
  function getSafeBounds() {
    const vw = Math.max(320, window.innerWidth || 1440);
    const vh = Math.max(320, window.innerHeight || 900);
    const layout = doc.documentElement?.dataset?.layout || 'tri-wing';
    const gridEl = doc.getElementById('we2-main-grid');
    const leftRailEl = doc.getElementById('we2-left-rail');
    const rightRailEl = doc.getElementById('we2-ops-root');
    const gridRect = gridEl?.getBoundingClientRect?.();
    const headerReserve = layout === 'tri-wing' ? 46 : 8;
    const top = Math.max(layout === 'tri-wing' ? 132 : 76, Math.round((gridRect?.top || 92) + headerReserve));
    const footBottom = gridRect?.bottom ? Math.round(gridRect.bottom - 10) : (vh - 44);
    const composerReserve = layout === 'tri-wing' ? 104 : 18;
    const bottom = Math.max(top + MIN_CARD_H + 16, Math.min(vh - 42, footBottom - composerReserve));

    let safeLeft = 16;
    if (layout === 'tri-wing' && vw > 1024 && leftRailEl) {
      const lr = leftRailEl.getBoundingClientRect();
      if (lr.width > 40 && lr.right < vw - 360) {
        safeLeft = Math.round(lr.right + 14);
      }
    }
    let rightDock = null;
    if (layout === 'tri-wing' && vw > 1024 && rightRailEl) {
      const rr = rightRailEl.getBoundingClientRect();
      if (rr.width >= MIN_CARD_W) {
        const dockLeft = Math.round(rr.left + 4);
        const maxFitW = Math.max(MIN_CARD_W, vw - dockLeft - 12);
        rightDock = { left: dockLeft, width: Math.min(Math.round(rr.width - 8), maxFitW), bottom: Math.min(vh - 42, footBottom) };
      }
    }
    const safeRight = vw - 16;
    return { vw, vh, layout, top, bottom, safeLeft, safeRight, rightDock };
  }

  function computeSlotRect(kind, preferredSlot = -1) {
    const meta = KIND_META[kind] || KIND_META.dossier;
    const b = getSafeBounds();
    const availW = Math.max(MIN_CARD_W, b.safeRight - b.safeLeft);
    const availH = Math.max(MIN_CARD_H, (b.rightDock ? b.rightDock.bottom : b.bottom) - b.top);
    const baseW = b.rightDock ? Math.min(meta.w, b.rightDock.width) : meta.w;
    const w = Math.round(clamp(baseW, MIN_CARD_W, Math.min(540, availW)));
    const h = Math.round(clamp(meta.h, MIN_CARD_H, Math.min(560, availH)));

    let candidates;
    if (b.layout === 'cinema-stage' && b.vw > 1024) {
      // Flank 550W symmetrically left & right while keeping 550W & bottom dialogue clear!
      const rightX = Math.max(b.safeLeft, b.safeRight - w - 4);
      const leftX = clamp(Math.round(Math.min(234, b.vw * 0.148)), 16, Math.max(16, rightX - w - 24));
      const lowY = Math.max(b.top + 56, b.bottom - h - 4);
      candidates = [
        { x: rightX, y: b.top + 6 },
        { x: leftX, y: b.top + 6 },
        { x: Math.max(16, rightX - 24), y: lowY },
        { x: Math.min(rightX, leftX + 24), y: lowY },
        { x: Math.max(16, rightX - 48), y: b.top + 38 },
        { x: Math.min(rightX, leftX + 48), y: b.top + 38 },
      ];
    } else {
      // Tri-wing: dock cleanly inside right-rail body below OPS/BRAIN/CHATS/LOGS tabs, leaving +新会话 & 550W clear!
      const rightX = b.rightDock ? b.rightDock.left : Math.max(b.safeLeft, b.safeRight - w);
      const col2X = Math.max(b.safeLeft, rightX - w - 14);
      const lowY = Math.max(b.top + 48, (b.rightDock ? b.rightDock.bottom : b.bottom) - h);
      candidates = [
        { x: rightX, y: b.top },
        { x: col2X, y: b.top + 14 },
        { x: Math.max(b.safeLeft, rightX - 24), y: lowY },
        { x: Math.max(b.safeLeft, col2X + 20), y: lowY },
        { x: Math.max(b.safeLeft, rightX - 44), y: b.top + 42 },
        { x: Math.max(b.safeLeft, col2X + 44), y: b.top + 42 },
      ];
    }

    const maxY = Math.max(b.top, (b.rightDock ? b.rightDock.bottom : b.bottom) - h);
    const clamped = candidates.map((pt) => ({
      x: Math.round(clamp(pt.x, b.layout === 'cinema-stage' ? 12 : b.safeLeft, Math.max(12, b.safeRight - w))),
      y: Math.round(clamp(pt.y, b.top, maxY)),
      w,
      h,
    }));

    if (preferredSlot >= 0 && preferredSlot < clamped.length) {
      return { ...clamped[preferredSlot], slotIdx: preferredSlot };
    }

    // Pick the first free slot in strict cinema priority order (Right Flank -> Left/Col2 Flank -> Lower Flanks)
    const activeEntries = [...openCards.values()].filter((e) => !e.closing && !e.expanded);
    if (!activeEntries.length) return { ...clamped[0], slotIdx: 0 };

    const usedSlots = new Set(activeEntries.map((e) => e.slotIdx));
    for (let idx = 0; idx < clamped.length; idx += 1) {
      if (!usedSlots.has(idx)) {
        const cand = clamped[idx];
        const collides = activeEntries.some((other) => Math.hypot(cand.x - other.x, cand.y - other.y) < 36);
        if (!collides) return { ...cand, slotIdx: idx };
      }
    }
    let bestIdx = 0;
    let bestMinDist = -Infinity;
    clamped.forEach((cand, idx) => {
      let minDist = Infinity;
      for (const other of activeEntries) {
        minDist = Math.min(minDist, Math.hypot(cand.x - other.x, cand.y - other.y));
      }
      if (minDist > bestMinDist) {
        bestMinDist = minDist;
        bestIdx = idx;
      }
    });
    return { ...clamped[bestIdx], slotIdx: bestIdx };
  }

  function applyCardRect(entry) {
    if (!entry?.el || entry.expanded) return;
    entry.el.style.left = `${entry.x}px`;
    entry.el.style.top = `${entry.y}px`;
    entry.el.style.width = `${entry.w}px`;
    entry.el.style.height = `${entry.h}px`;
  }

  function clampAllCards() {
    const b = getSafeBounds();
    for (const entry of openCards.values()) {
      if (entry.closing || entry.expanded) continue;
      const minLeft = b.layout === 'cinema-stage' ? 12 : Math.min(b.safeLeft, b.vw - MIN_CARD_W - 16);
      entry.w = Math.round(clamp(entry.w, MIN_CARD_W, Math.max(MIN_CARD_W, b.vw - 24)));
      entry.h = Math.round(clamp(entry.h, MIN_CARD_H, Math.max(MIN_CARD_H, b.vh - b.top - 24)));
      entry.x = Math.round(clamp(entry.x, Math.max(12, minLeft), Math.max(12, b.vw - entry.w - 12)));
      entry.y = Math.round(clamp(entry.y, b.top, Math.max(b.top, b.vh - entry.h - 24)));
      applyCardRect(entry);
      entry.onResize?.();
    }
    if (dockOpen) positionDock();
  }

  /* ── Topbar Button & Dock Launcher Sync ── */
  function syncAnchorBadge() {
    const activeCount = [...openCards.values()].filter((e) => !e.closing).length;
    const totalArchived = registry.size;
    stageEl.dataset.openCount = String(activeCount);
    if (anchorBtn) {
      anchorBtn.setAttribute('aria-pressed', String(dockOpen || activeCount > 0));
      anchorBtn.dataset.openCount = String(activeCount);
      anchorBtn.textContent = activeCount > 0 ? `检视舱 · ${activeCount}` : '检视舱';
    }
    if (dockStatEl) {
      dockStatEl.textContent = `${activeCount} 悬浮 / ${totalArchived} 存档`;
    }
    onCountChange?.({ openCount: activeCount, totalCount: totalArchived, dockOpen });
  }

  function positionDock() {
    if (!dockEl || !anchorBtn) return;
    const r = anchorBtn.getBoundingClientRect();
    const dw = Math.min(416, window.innerWidth - 24);
    const left = clamp(Math.round(r.right - dw), 12, Math.max(12, window.innerWidth - dw - 12));
    const top = Math.round(r.bottom + 8);
    dockEl.style.left = `${left}px`;
    dockEl.style.top = `${top}px`;
    dockEl.style.width = `${dw}px`;
  }

  function renderDockList() {
    if (!dockListEl) return;
    const items = [...registry.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, 14);
    if (!items.length) {
      dockListEl.innerHTML = '<div class="we2-bay-dock__empty">本会话暂无投影卡片 · 可点上方 4 类按钮或直接拖入本地文件弹出。</div>';
      return;
    }
    dockListEl.innerHTML = items.map((item) => {
      const open = openCards.get(item.key);
      const isOpen = Boolean(open && !open.closing);
      const isPinned = Boolean(open?.pinned);
      const meta = KIND_META[item.kind] || KIND_META.dossier;
      const state = isPinned ? 'pin' : isOpen ? 'live' : 'idle';
      return `<div class="we2-bay-dock__row" data-dock-row="${escapeHtml(item.key)}" data-open="${String(isOpen)}">`
        + `<button type="button" class="we2-bay-dock__item" data-dock-open="${escapeHtml(item.key)}">`
        + `<span class="we2-bay-dock__led" data-state="${state}" aria-hidden="true"></span>`
        + `<span class="we2-bay-dock__code">${escapeHtml(meta.code)}</span>`
        + `<span class="we2-bay-dock__name"><strong>${escapeHtml(item.title || meta.zh)}</strong>${item.subtitle ? `<small>${escapeHtml(item.subtitle)}</small>` : ''}</span>`
        + `<span class="we2-bay-dock__tag">${isPinned ? '已钉' : isOpen ? '悬浮' : '弹出'}</span>`
        + `</button>`
        + (isOpen ? `<button type="button" class="we2-key we2-moss-key-xs we2-bay-dock__x" data-dock-dismiss="${escapeHtml(item.key)}" title="柔和收起">✕</button>` : '')
        + `</div>`;
    }).join('');

    dockListEl.querySelectorAll('[data-dock-open]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.dockOpen;
        const existing = openCards.get(key);
        if (existing && !existing.closing) {
          reviveCard(existing);
          bringToFront(existing);
        } else {
          const rec = registry.get(key);
          if (rec) onOpenRegistryItem?.(rec);
        }
        setDockOpen(false);
      });
    });
    dockListEl.querySelectorAll('[data-dock-dismiss]').forEach((btn) => {
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        closeCard(btn.dataset.dockDismiss);
      });
    });
  }

  function setDockOpen(next) {
    const want = Boolean(next);
    if (dockOpen === want) return;
    dockOpen = want;
    dockEl.hidden = !dockOpen;
    if (dockOpen) {
      renderDockList();
      positionDock();
    }
    syncAnchorBadge();
  }

  function toggleDock() {
    setDockOpen(!dockOpen);
    return dockOpen;
  }

  /* ── Focus, Pin, Expand, Revive & Smooth Two-Phase Auto-Dismiss ── */
  function bringToFront(entry) {
    if (!entry?.el || entry.closing) return;
    zCounter += 1;
    entry.z = zCounter;
    if (!entry.expanded) entry.el.style.zIndex = String(entry.z);
    for (const other of openCards.values()) {
      if (other.el) other.el.dataset.focused = String(other === entry);
    }
  }

  function syncCardHeaderState(entry) {
    if (!entry?.el) return;
    const pinned = Boolean(entry.pinned);
    entry.el.dataset.pinned = String(pinned);
    entry.el.dataset.auto = String(Boolean(entry.auto && !pinned));
    if (entry.pinBtn) {
      entry.pinBtn.setAttribute('aria-pressed', String(pinned));
      entry.pinBtn.textContent = pinned ? '已钉' : '钉住';
      entry.pinBtn.title = pinned ? '已钉住常驻（点击取消钉住）' : '钉住此卡片，防止自动收起';
    }
    if (entry.expandBtn) {
      entry.expandBtn.setAttribute('aria-pressed', String(entry.expanded));
      entry.expandBtn.textContent = entry.expanded ? '⤡ 还原' : '⤢ 全幅';
    }
    if (entry.fuseWrapEl) {
      entry.fuseWrapEl.hidden = !entry.auto || pinned || entry.expanded;
    }
    if (entry.statusHintEl) {
      if (entry.closing) entry.statusHintEl.textContent = '收起中';
      else if (pinned) entry.statusHintEl.textContent = 'PIN';
      else if (!entry.auto) entry.statusHintEl.textContent = '常驻';
      else if (entry.expanded) entry.statusHintEl.textContent = '全幅';
      else if (entry.isBusy?.()) entry.statusHintEl.textContent = '播放中';
      else if (speechState !== 'idle') entry.statusHintEl.textContent = '播报同步';
      else if (entry.hovered || entry.dragging || entry.resizing) entry.statusHintEl.textContent = '已锁定';
      else if (entry.remainingMs <= PRE_FADE_MS) entry.statusHintEl.textContent = '即将收起';
      else entry.statusHintEl.textContent = `${Math.ceil(entry.remainingMs / 1000)}s`;
    }
  }

  function reviveCard(entry, { resetGrace = true } = {}) {
    if (!entry || entry.closing) return;
    if (entry.el.dataset.phase === 'fading') {
      entry.el.dataset.phase = 'open';
    }
    if (resetGrace && entry.auto && !entry.pinned) {
      const floor = Math.min(entry.totalMs || AUTO_AFTER_SPEECH_MS, HOVER_GRACE_MS);
      entry.remainingMs = Math.max(entry.remainingMs, floor);
      if (entry.fuseFillEl && entry.totalMs > 0) {
        entry.fuseFillEl.style.transform = `scaleX(${clamp(entry.remainingMs / entry.totalMs, 0, 1).toFixed(4)})`;
      }
    }
    syncCardHeaderState(entry);
  }

  function isCountdownFrozen(entry) {
    if (!entry.auto || entry.pinned || entry.closing || entry.expanded) return true;
    if (entry.hovered || entry.dragging || entry.resizing) return true;
    if (speechState !== 'idle') return true;
    if (doc.documentElement?.dataset?.frozen === 'true') return true;
    if (entry.isBusy?.()) return true;
    return false;
  }

  function ensureTickerRunning() {
    if (tickRaf || destroyed) return;
    const hasAuto = [...openCards.values()].some((e) => !e.closing && e.auto && !e.pinned);
    if (!hasAuto) return;
    lastTickTs = performance.now();
    tickRaf = requestAnimationFrame(tickCountdowns);
  }

  function tickCountdowns(now) {
    tickRaf = 0;
    if (destroyed) return;
    const dt = Math.min(120, Math.max(0, now - lastTickTs));
    lastTickTs = now;
    let keepLoop = false;

    for (const entry of [...openCards.values()]) {
      if (entry.closing || !entry.auto || entry.pinned) continue;
      keepLoop = true;
      if (isCountdownFrozen(entry)) {
        if (entry.el.dataset.phase === 'fading') reviveCard(entry, { resetGrace: true });
        else syncCardHeaderState(entry);
        continue;
      }
      entry.remainingMs = Math.max(0, entry.remainingMs - dt);
      const ratio = entry.totalMs > 0 ? clamp(entry.remainingMs / entry.totalMs, 0, 1) : 0;
      if (entry.fuseFillEl) {
        entry.fuseFillEl.style.transform = `scaleX(${ratio.toFixed(4)})`;
      }
      if (entry.remainingMs <= PRE_FADE_MS && entry.remainingMs > 0) {
        if (entry.el.dataset.phase !== 'fading') {
          entry.el.dataset.phase = 'fading';
        }
      } else if (entry.el.dataset.phase === 'fading' && entry.remainingMs > PRE_FADE_MS) {
        entry.el.dataset.phase = 'open';
      }
      syncCardHeaderState(entry);
      if (entry.remainingMs <= 0) {
        closeCard(entry.key, { reason: 'auto' });
      }
    }

    if (keepLoop) {
      tickRaf = requestAnimationFrame(tickCountdowns);
    }
  }

  function setCardPinned(key, nextPinned) {
    const entry = openCards.get(key);
    if (!entry || entry.closing) return;
    entry.pinned = Boolean(nextPinned);
    if (entry.pinned) {
      entry.auto = false;
      if (entry.el.dataset.phase === 'fading') entry.el.dataset.phase = 'open';
    }
    syncCardHeaderState(entry);
    if (dockOpen) renderDockList();
  }

  function setCardExpanded(key, nextExpanded) {
    const entry = openCards.get(key);
    if (!entry || entry.closing) return;
    const want = Boolean(nextExpanded);
    if (entry.expanded === want) return;
    if (want && expandedKey && expandedKey !== key) {
      setCardExpanded(expandedKey, false);
    }
    entry.expanded = want;
    expandedKey = want ? key : (expandedKey === key ? null : expandedKey);
    entry.el.dataset.expanded = String(want);
    backdropEl.hidden = !expandedKey;
    if (want) {
      bringToFront(entry);
      entry.el.style.left = '';
      entry.el.style.top = '';
      entry.el.style.width = '';
      entry.el.style.height = '';
      entry.el.style.zIndex = '';
      reviveCard(entry, { resetGrace: true });
    } else {
      applyCardRect(entry);
      entry.el.style.zIndex = String(entry.z);
    }
    syncCardHeaderState(entry);
    requestAnimationFrame(() => entry.onResize?.());
  }

  function closeCard(key, { immediate = false } = {}) {
    const entry = openCards.get(key);
    if (!entry || entry.closing) return;
    entry.closing = true;
    if (entry.expanded) setCardExpanded(key, false);
    syncCardHeaderState(entry);
    syncAnchorBadge();
    if (dockOpen) renderDockList();

    const finish = () => {
      if (entry._finished) return;
      entry._finished = true;
      if (entry._closeTimer) { clearTimeout(entry._closeTimer); entry._closeTimer = 0; }
      try { entry.onDestroy?.(); } catch { /* ignore */ }
      entry.el?.remove();
      openCards.delete(key);
      syncAnchorBadge();
      if (dockOpen) renderDockList();
    };

    if (immediate || isMotionReduced()) {
      finish();
      return;
    }

    entry.el.dataset.phase = 'closing';
    entry.el.addEventListener('animationend', (ev) => {
      if (ev.target === entry.el) finish();
    }, { once: true });
    entry._closeTimer = setTimeout(finish, EXIT_ANIM_MS + 60);
  }

  function closeAll({ immediate = false } = {}) {
    for (const key of [...openCards.keys()]) {
      closeCard(key, { immediate });
    }
    setDockOpen(false);
  }

  function resetPositions() {
    let idx = 0;
    for (const entry of openCards.values()) {
      if (entry.closing || entry.expanded) continue;
      const slot = computeSlotRect(entry.kind, idx % 6);
      entry.x = slot.x;
      entry.y = slot.y;
      entry.w = slot.w;
      entry.h = slot.h;
      entry.slotIdx = slot.slotIdx;
      applyCardRect(entry);
      entry.onResize?.();
      idx += 1;
    }
  }

  /* ── Pointer-Capture Free Drag & Corner Resize ── */
  function attachDragAndResize(entry, headEl, resizeEl) {
    let drag = null;
    headEl.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0 || entry.expanded || entry.closing) return;
      if (ev.target?.closest?.(CONTROL_SEL)) return;
      ev.preventDefault();
      bringToFront(entry);
      entry.dragging = true;
      entry.el.dataset.dragging = 'true';
      drag = { id: ev.pointerId, cx: ev.clientX, cy: ev.clientY, sx: entry.x, sy: entry.y, moved: false };
      try { headEl.setPointerCapture(ev.pointerId); } catch { /* ignore */ }
      reviveCard(entry, { resetGrace: true });
    });
    headEl.addEventListener('pointermove', (ev) => {
      if (!drag || ev.pointerId !== drag.id) return;
      const dx = ev.clientX - drag.cx;
      const dy = ev.clientY - drag.cy;
      if (Math.hypot(dx, dy) > 5) drag.moved = true;
      const b = getSafeBounds();
      entry.x = Math.round(clamp(drag.sx + dx, 8, Math.max(8, b.vw - entry.w - 8)));
      entry.y = Math.round(clamp(drag.sy + dy, b.top, Math.max(b.top, b.vh - 54)));
      applyCardRect(entry);
    });
    const endDrag = (ev) => {
      if (!drag || (ev.pointerId != null && ev.pointerId !== drag.id)) return;
      const moved = drag.moved;
      const pid = drag.id;
      drag = null;
      entry.dragging = false;
      delete entry.el.dataset.dragging;
      try { headEl.releasePointerCapture(pid); } catch { /* ignore */ }
      // User intentionally positioned this card -> pin it so it doesn't disappear on them!
      if (moved && entry.auto && !entry.pinned) {
        setCardPinned(entry.key, true);
      } else {
        syncCardHeaderState(entry);
      }
    };
    headEl.addEventListener('pointerup', endDrag);
    headEl.addEventListener('pointercancel', endDrag);
    headEl.addEventListener('dblclick', (ev) => {
      if (ev.target?.closest?.(CONTROL_SEL) || entry.expanded || entry.closing) return;
      const slot = computeSlotRect(entry.kind, entry.slotIdx);
      entry.x = slot.x;
      entry.y = slot.y;
      entry.w = slot.w;
      entry.h = slot.h;
      applyCardRect(entry);
      entry.onResize?.();
    });

    if (resizeEl) {
      let rsz = null;
      resizeEl.addEventListener('pointerdown', (ev) => {
        if (ev.button !== 0 || entry.expanded || entry.closing) return;
        ev.preventDefault();
        ev.stopPropagation();
        bringToFront(entry);
        entry.resizing = true;
        entry.el.dataset.resizing = 'true';
        rsz = { id: ev.pointerId, cx: ev.clientX, cy: ev.clientY, sw: entry.w, sh: entry.h, moved: false };
        try { resizeEl.setPointerCapture(ev.pointerId); } catch { /* ignore */ }
        reviveCard(entry, { resetGrace: true });
      });
      resizeEl.addEventListener('pointermove', (ev) => {
        if (!rsz || ev.pointerId !== rsz.id) return;
        const dx = ev.clientX - rsz.cx;
        const dy = ev.clientY - rsz.cy;
        if (Math.hypot(dx, dy) > 4) rsz.moved = true;
        const b = getSafeBounds();
        entry.w = Math.round(clamp(rsz.sw + dx, MIN_CARD_W, Math.max(MIN_CARD_W, b.vw - entry.x - 10)));
        entry.h = Math.round(clamp(rsz.sh + dy, MIN_CARD_H, Math.max(MIN_CARD_H, b.vh - entry.y - 14)));
        applyCardRect(entry);
        entry.onResize?.();
      });
      const endRsz = (ev) => {
        if (!rsz || (ev.pointerId != null && ev.pointerId !== rsz.id)) return;
        const moved = rsz.moved;
        const pid = rsz.id;
        rsz = null;
        entry.resizing = false;
        delete entry.el.dataset.resizing;
        try { resizeEl.releasePointerCapture(pid); } catch { /* ignore */ }
        if (moved && entry.auto && !entry.pinned) setCardPinned(entry.key, true);
        else syncCardHeaderState(entry);
      };
      resizeEl.addEventListener('pointerup', endRsz);
      resizeEl.addEventListener('pointercancel', endRsz);
    }
  }

  /* ── Public Registry & Card Open API ── */
  function registerAsset({ key, kind = 'dossier', title = '', subtitle = '', payload = null } = {}) {
    if (!key) return;
    registry.set(key, {
      key,
      kind,
      title: String(title || KIND_META[kind]?.zh || '检视卡'),
      subtitle: String(subtitle || ''),
      payload,
      updatedAt: Date.now(),
    });
    if (registry.size > 28) {
      const oldest = [...registry.values()]
        .filter((r) => !openCards.has(r.key))
        .sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0))[0];
      if (oldest) registry.delete(oldest.key);
    }
    syncAnchorBadge();
    if (dockOpen) renderDockList();
  }

  function openCard({
    key,
    kind = 'dossier',
    title = '',
    subtitle = '',
    auto = false,
    staggerMs = 0,
    payload = null,
    mountBody,
    updateBody,
    isBusy,
    onResize,
    onDestroy,
  } = {}) {
    if (!key || destroyed) return null;
    const meta = KIND_META[kind] || KIND_META.dossier;
    registerAsset({ key, kind, title: title || meta.zh, subtitle, payload });

    const existing = openCards.get(key);
    if (existing && !existing.closing) {
      if (title && existing.titleEl) existing.titleEl.textContent = title;
      if (subtitle != null && existing.subEl) {
        existing.subEl.textContent = subtitle;
        existing.subEl.hidden = !subtitle;
      }
      if (!auto) {
        existing.auto = false;
        existing.pinned = false;
      } else if (existing.auto && !existing.pinned) {
        const dur = speechState === 'idle' ? AUTO_SILENT_MS : AUTO_AFTER_SPEECH_MS;
        existing.totalMs = dur;
        existing.remainingMs = dur;
      }
      reviveCard(existing, { resetGrace: false });
      bringToFront(existing);
      updateBody?.(existing.bodyEl, existing);
      syncCardHeaderState(existing);
      ensureTickerRunning();
      return existing;
    }

    // Softly retire oldest unpinned idle card if exceeding concurrent cap
    const liveOpen = [...openCards.values()].filter((e) => !e.closing);
    if (liveOpen.length >= MAX_OPEN_CARDS) {
      const victim = liveOpen.find((e) => !e.pinned && !e.expanded && !e.isBusy?.())
        || liveOpen.find((e) => !e.expanded && !e.isBusy?.());
      if (victim) closeCard(victim.key);
    }

    const slot = computeSlotRect(kind);
    const totalMs = speechState === 'idle' ? AUTO_SILENT_MS : AUTO_AFTER_SPEECH_MS;

    const cardEl = doc.createElement('article');
    cardEl.className = 'we2-float-card we2-corners';
    cardEl.dataset.floatCard = key;
    cardEl.dataset.floatKind = kind;
    cardEl.dataset.tone = meta.tone;
    cardEl.dataset.phase = isMotionReduced() ? 'open' : 'entering';
    cardEl.dataset.auto = String(Boolean(auto));
    cardEl.dataset.pinned = 'false';
    cardEl.dataset.expanded = 'false';
    if (staggerMs > 0 && !isMotionReduced()) {
      cardEl.style.setProperty('--we2-float-delay', `${Math.min(480, Math.round(staggerMs))}ms`);
    }
    cardEl.innerHTML = `
      <div class="we2-float-card__scan" aria-hidden="true"></div>
      <header class="we2-float-card__head" title="拖动标题栏自由移动 · 双击复位槽位">
        <span class="we2-float-card__idx">${escapeHtml(meta.idx)}</span>
        <span class="we2-float-card__code">${escapeHtml(meta.code)}</span>
        <div class="we2-float-card__titles">
          <h3 class="we2-float-card__title" data-fc-title>${escapeHtml(title || meta.zh)}</h3>
          <span class="we2-float-card__sub" data-fc-sub ${subtitle ? '' : 'hidden'}>${escapeHtml(subtitle || '')}</span>
        </div>
        <span class="we2-float-card__hint we2-num" data-fc-hint></span>
        <div class="we2-float-card__acts">
          <button type="button" class="we2-key we2-moss-key-xs" data-fc-pin aria-pressed="false">钉住</button>
          <button type="button" class="we2-key we2-moss-key-xs" data-fc-expand aria-pressed="false" title="全幅影院检视">⤢ 全幅</button>
          <button type="button" class="we2-key we2-moss-key-xs" data-fc-close title="柔和收起">✕</button>
        </div>
      </header>
      <div class="we2-float-card__fuse" data-fc-fuse ${auto ? '' : 'hidden'} aria-hidden="true">
        <i class="we2-float-card__fuse-fill" data-fc-fuse-fill></i>
      </div>
      <div class="we2-float-card__body" data-fc-body></div>
      <div class="we2-float-card__resize" data-fc-resize title="拖拽调整卡片尺寸" aria-hidden="true"></div>
    `;

    const entry = {
      key,
      kind,
      el: cardEl,
      titleEl: cardEl.querySelector('[data-fc-title]'),
      subEl: cardEl.querySelector('[data-fc-sub]'),
      statusHintEl: cardEl.querySelector('[data-fc-hint]'),
      pinBtn: cardEl.querySelector('[data-fc-pin]'),
      expandBtn: cardEl.querySelector('[data-fc-expand]'),
      closeBtn: cardEl.querySelector('[data-fc-close]'),
      fuseWrapEl: cardEl.querySelector('[data-fc-fuse]'),
      fuseFillEl: cardEl.querySelector('[data-fc-fuse-fill]'),
      bodyEl: cardEl.querySelector('[data-fc-body]'),
      x: slot.x,
      y: slot.y,
      w: slot.w,
      h: slot.h,
      slotIdx: slot.slotIdx,
      z: ++zCounter,
      auto: Boolean(auto),
      pinned: false,
      expanded: false,
      hovered: false,
      dragging: false,
      resizing: false,
      closing: false,
      totalMs,
      remainingMs: totalMs,
      isBusy,
      onResize,
      onDestroy,
      setTitle(nextTitle, nextSub) {
        if (nextTitle && entry.titleEl) entry.titleEl.textContent = nextTitle;
        if (nextSub !== undefined && entry.subEl) {
          entry.subEl.textContent = nextSub;
          entry.subEl.hidden = !nextSub;
        }
      },
    };

    openCards.set(key, entry);
    applyCardRect(entry);
    cardEl.style.zIndex = String(entry.z);
    stageEl.append(cardEl);
    bringToFront(entry);

    // Clear entering phase smoothly after entrance animation finishes
    if (!isMotionReduced()) {
      const doneEnter = () => {
        if (!entry.closing && cardEl.dataset.phase === 'entering') {
          cardEl.dataset.phase = 'open';
        }
      };
      cardEl.addEventListener('animationend', (ev) => {
        if (ev.target === cardEl) doneEnter();
      }, { once: true });
      setTimeout(doneEnter, 620 + Math.min(480, staggerMs));
    }

    // Interactions: focus, hover pause/revive, drag, resize, controls, local drop
    cardEl.addEventListener('pointerdown', () => bringToFront(entry));
    cardEl.addEventListener('pointerenter', () => {
      entry.hovered = true;
      reviveCard(entry, { resetGrace: true });
    });
    cardEl.addEventListener('pointerleave', () => {
      entry.hovered = false;
      syncCardHeaderState(entry);
      ensureTickerRunning();
    });
    cardEl.addEventListener('dragover', (ev) => { ev.preventDefault(); cardEl.dataset.dragOver = 'true'; });
    cardEl.addEventListener('dragleave', () => { delete cardEl.dataset.dragOver; });
    cardEl.addEventListener('drop', (ev) => {
      ev.preventDefault();
      delete cardEl.dataset.dragOver;
      const f = ev.dataTransfer?.files?.[0];
      if (f) onDropLocalFile?.(f);
    });

    entry.pinBtn?.addEventListener('click', () => setCardPinned(key, !entry.pinned));
    entry.expandBtn?.addEventListener('click', () => setCardExpanded(key, !entry.expanded));
    entry.closeBtn?.addEventListener('click', () => closeCard(key));

    attachDragAndResize(entry, cardEl.querySelector('.we2-float-card__head'), cardEl.querySelector('[data-fc-resize]'));

    mountBody?.(entry.bodyEl, entry);
    syncCardHeaderState(entry);
    syncAnchorBadge();
    if (dockOpen) renderDockList();
    ensureTickerRunning();
    return entry;
  }

  function notifySpeechState({ active = false, preparing = false } = {}) {
    const prev = speechState;
    speechState = active ? 'speaking' : preparing ? 'thinking' : 'idle';
    if (speechState !== 'idle') {
      for (const entry of openCards.values()) {
        if (!entry.closing && entry.auto && !entry.pinned) {
          reviveCard(entry, { resetGrace: false });
        }
      }
      return;
    }
    if (prev !== 'idle') {
      // Speech finished -> start fresh 6s smooth post-speech countdown!
      for (const entry of openCards.values()) {
        if (!entry.closing && entry.auto && !entry.pinned) {
          entry.totalMs = AUTO_AFTER_SPEECH_MS;
          entry.remainingMs = AUTO_AFTER_SPEECH_MS;
          if (entry.fuseFillEl) entry.fuseFillEl.style.transform = 'scaleX(1)';
          syncCardHeaderState(entry);
        }
      }
      ensureTickerRunning();
    }
  }

  /* ── Dock Launcher Events & Global Listeners ── */
  dockEl.querySelectorAll('[data-dock-quick]').forEach((btn) => {
    btn.addEventListener('click', () => {
      setDockOpen(false);
      onQuickLaunch?.(btn.dataset.dockQuick);
    });
  });
  dockPickBtn?.addEventListener('click', () => dockFileInput?.click());
  dockFileInput?.addEventListener('change', () => {
    const f = dockFileInput.files?.[0];
    if (f) {
      setDockOpen(false);
      onDropLocalFile?.(f);
    }
    dockFileInput.value = '';
  });
  dockCloseBtn?.addEventListener('click', () => setDockOpen(false));
  dockPinAllBtn?.addEventListener('click', () => {
    for (const key of openCards.keys()) setCardPinned(key, true);
    renderDockList();
  });
  dockResetBtn?.addEventListener('click', () => {
    resetPositions();
    setDockOpen(false);
  });
  dockClearBtn?.addEventListener('click', () => closeAll());
  dockEl.addEventListener('dragover', (ev) => { ev.preventDefault(); dockEl.dataset.dragOver = 'true'; });
  dockEl.addEventListener('dragleave', () => { delete dockEl.dataset.dragOver; });
  dockEl.addEventListener('drop', (ev) => {
    ev.preventDefault();
    delete dockEl.dataset.dragOver;
    const f = ev.dataTransfer?.files?.[0];
    if (f) {
      setDockOpen(false);
      onDropLocalFile?.(f);
    }
  });

  const onDocPointerDown = (ev) => {
    if (!dockOpen) return;
    if (dockEl.contains(ev.target) || (anchorBtn && anchorBtn.contains(ev.target))) return;
    setDockOpen(false);
  };
  const onKeyDown = (ev) => {
    if (ev.key !== 'Escape') return;
    if (expandedKey) {
      ev.preventDefault();
      setCardExpanded(expandedKey, false);
    } else if (dockOpen) {
      ev.preventDefault();
      setDockOpen(false);
    }
  };
  const onWinResize = () => clampAllCards();
  const onFreezeEvent = () => {
    for (const entry of openCards.values()) syncCardHeaderState(entry);
    ensureTickerRunning();
  };

  doc.addEventListener('pointerdown', onDocPointerDown);
  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('resize', onWinResize);
  doc.documentElement.addEventListener('we2:freeze', onFreezeEvent);
  syncAnchorBadge();

  return {
    registerAsset,
    openCard,
    closeCard,
    closeAll,
    setCardPinned,
    setCardExpanded,
    resetPositions,
    toggleDock,
    setDockOpen,
    notifySpeechState,
    getOpenCount: () => [...openCards.values()].filter((e) => !e.closing).length,
    getOpenKeys: () => [...openCards.values()].filter((e) => !e.closing).map((e) => e.key),
    hasOpenCard: (key) => {
      const e = openCards.get(key);
      return Boolean(e && !e.closing);
    },
    destroy() {
      destroyed = true;
      if (tickRaf) { cancelAnimationFrame(tickRaf); tickRaf = 0; }
      closeAll({ immediate: true });
      doc.removeEventListener('pointerdown', onDocPointerDown);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', onWinResize);
      doc.documentElement.removeEventListener('we2:freeze', onFreezeEvent);
      backdropEl.remove();
      stageEl.remove();
      dockEl.remove();
    },
  };
}
