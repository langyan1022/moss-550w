/**
 * Free-Drag, Position Persistence & Viewport Clamping for Stage HUD Popups (.moss-hud-card).
 * Pure factory-injected module: zero bare DOM queries, safe in private mode & Node ESM tests.
 */

export const HUD_POS_STORAGE_KEY = 'moss-fui.hud-pos.v1';

const CONTROL_SELECTOR = 'button, a, input, select, textarea, .moss-hud-card__ctrls';
const CONTROL_TAGS = new Set(['button', 'a', 'input', 'select', 'textarea']);

function isControlTarget(target) {
  if (!target) return false;
  if (typeof target.closest === 'function') return Boolean(target.closest(CONTROL_SELECTOR));
  return CONTROL_TAGS.has(String(target.tagName || '').toLowerCase()) || String(target.className || '').includes('moss-hud-card__ctrls');
}

function clampCoords(x, y, layerEl, cardEl) {
  const lRect = layerEl?.getBoundingClientRect?.() || {};
  const cRect = cardEl?.getBoundingClientRect?.() || {};
  const lW = Number(lRect.width) || Number(layerEl?.clientWidth) || 0;
  const lH = Number(lRect.height) || Number(layerEl?.clientHeight) || 0;
  const cW = Number(cRect.width) || Number(cardEl?.offsetWidth) || 0;
  const cH = Number(cRect.height) || Number(cardEl?.offsetHeight) || 0;
  const nx = Number.isFinite(Number(x)) ? Number(x) : 0;
  const ny = Number.isFinite(Number(y)) ? Number(y) : 0;
  const maxX = lW > 0 ? Math.max(0, lW - cW) : Math.max(0, nx);
  const maxY = lH > 0 ? Math.max(0, lH - cH) : Math.max(0, ny);
  return { x: Math.round(Math.min(maxX, Math.max(0, nx))), y: Math.round(Math.min(maxY, Math.max(0, ny))) };
}

function clearInlinePos(cardEl) {
  if (!cardEl) return;
  if (cardEl.dataset) { delete cardEl.dataset.dragged; delete cardEl.dataset.dragging; }
  if (cardEl.style) { cardEl.style.left = ''; cardEl.style.top = ''; }
}

function applyPos(cardEl, x, y) {
  if (cardEl.dataset) cardEl.dataset.dragged = 'true';
  if (cardEl.style) { cardEl.style.left = `${x}px`; cardEl.style.top = `${y}px`; }
}

export function createHudCardDrag({ storageKey = HUD_POS_STORAGE_KEY, storage = null } = {}) {
  const attached = new Map();
  const getStore = () => {
    if (storage) return storage;
    try { return typeof localStorage !== 'undefined' ? localStorage : null; } catch { return null; }
  };

  function loadPositions(fallback = {}) {
    const store = getStore();
    if (!store?.getItem) return fallback;
    let raw;
    try { raw = store.getItem(storageKey); } catch { return fallback; }
    try {
      const parsed = JSON.parse(raw || 'null');
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      const out = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (v && Number.isFinite(Number(v.x)) && Number.isFinite(Number(v.y))) out[k] = { x: Math.round(Number(v.x)), y: Math.round(Number(v.y)) };
      }
      return out;
    } catch { return {}; }
  }

  function savePositions(map) {
    const store = getStore();
    if (!store) return;
    try {
      if (!Object.keys(map).length && typeof store.removeItem === 'function') store.removeItem(storageKey);
      else if (typeof store.setItem === 'function') store.setItem(storageKey, JSON.stringify(map));
    } catch { /* ignore */ }
  }

  let positions = loadPositions();

  function collectCards(layerEl) {
    const cards = new Set();
    for (const [cardEl, meta] of [...attached.entries()]) {
      if (cardEl?.isConnected === false) { attached.delete(cardEl); continue; }
      if (!layerEl || meta.layerEl === layerEl) cards.add(cardEl);
    }
    for (const child of layerEl?.children ? [...layerEl.children] : []) {
      if (child?.dataset?.hudType || child?.dataset?.dragged === 'true') cards.add(child);
    }
    return [...cards];
  }

  function applySaved(cardEl, layerEl, cardType) {
    if (!cardEl) return false;
    if (cardEl.dataset?.expanded === 'true') { clearInlinePos(cardEl); return false; }
    positions = loadPositions(positions);
    const type = cardType || cardEl.dataset?.hudType || '';
    const saved = type ? positions[type] : null;
    if (!saved) return false;
    const clamped = clampCoords(saved.x, saved.y, layerEl, cardEl);
    applyPos(cardEl, clamped.x, clamped.y);
    return true;
  }

  function clearType(cardType, cardEl) {
    positions = loadPositions(positions);
    const type = cardType || cardEl?.dataset?.hudType || '';
    if (type && Object.prototype.hasOwnProperty.call(positions, type)) { delete positions[type]; savePositions(positions); }
    if (cardEl) clearInlinePos(cardEl);
    for (const [el, meta] of attached.entries()) { if (type && meta.cardType === type) clearInlinePos(el); }
  }

  function resetAll(layerEl) {
    positions = {};
    savePositions(positions);
    for (const cardEl of collectCards(layerEl)) clearInlinePos(cardEl);
  }

  function clampAll(layerEl) {
    positions = loadPositions(positions);
    let dirty = false;
    for (const cardEl of collectCards(layerEl)) {
      if (cardEl.dataset?.dragged !== 'true' || cardEl.dataset?.expanded === 'true') continue;
      const meta = attached.get(cardEl);
      const type = meta?.cardType || cardEl.dataset?.hudType || '';
      const rawX = Number.parseFloat(cardEl.style?.left);
      const rawY = Number.parseFloat(cardEl.style?.top);
      const base = Number.isFinite(rawX) && Number.isFinite(rawY) ? { x: rawX, y: rawY } : positions[type];
      if (!base) continue;
      const next = clampCoords(base.x, base.y, layerEl || meta?.layerEl, cardEl);
      applyPos(cardEl, next.x, next.y);
      if (type && positions[type] && (positions[type].x !== next.x || positions[type].y !== next.y)) { positions[type] = next; dirty = true; }
    }
    if (dirty) savePositions(positions);
  }

  function attach(cardEl, headEl, layerEl, cardType, { onDragStart } = {}) {
    if (!cardEl || !headEl) return () => {};
    const type = cardType || cardEl.dataset?.hudType || '';
    attached.set(cardEl, { layerEl, cardType: type });
    let drag = null;
    let detachWin = null;
    const stopWin = () => { if (detachWin) { detachWin(); detachWin = null; } };
    const matchesPointer = (ev) => drag && (drag.id == null || ev.pointerId == null || ev.pointerId === drag.id);

    function onMove(ev) {
      if (!matchesPointer(ev)) return;
      const dx = (ev.clientX ?? drag.cx) - drag.cx;
      const dy = (ev.clientY ?? drag.cy) - drag.cy;
      if (dx || dy) drag.moved = true;
      const next = clampCoords(drag.sx + dx, drag.sy + dy, layerEl, cardEl);
      drag.x = next.x; drag.y = next.y;
      applyPos(cardEl, next.x, next.y);
    }

    function onEnd(ev) {
      if (!matchesPointer(ev)) return;
      const fin = drag;
      drag = null;
      stopWin();
      try { if (fin.id != null) headEl.releasePointerCapture?.(fin.id); } catch { /* ignore */ }
      if (cardEl.dataset) delete cardEl.dataset.dragging;
      if (fin.moved) { if (type) { positions = loadPositions(positions); positions[type] = { x: fin.x, y: fin.y }; savePositions(positions); } }
      else if (!fin.wasDragged) clearInlinePos(cardEl);
    }

    function onDown(ev) {
      if ((typeof ev.button === 'number' && ev.button !== 0) || isControlTarget(ev.target) || cardEl.dataset?.expanded === 'true') return;
      ev.preventDefault?.();
      const wasDragged = cardEl.dataset?.dragged === 'true';
      const lRect = layerEl?.getBoundingClientRect?.() || { left: 0, top: 0 };
      const cRect = cardEl.getBoundingClientRect?.() || { left: lRect.left || 0, top: lRect.top || 0 };
      const init = clampCoords((cRect.left || 0) - (lRect.left || 0), (cRect.top || 0) - (lRect.top || 0), layerEl, cardEl);
      let captured = false;
      try { if (typeof headEl.setPointerCapture === 'function' && ev.pointerId != null) { headEl.setPointerCapture(ev.pointerId); captured = true; } } catch { /* fallback */ }
      applyPos(cardEl, init.x, init.y);
      if (cardEl.dataset) cardEl.dataset.dragging = 'true';
      drag = { id: ev.pointerId ?? null, cx: ev.clientX ?? 0, cy: ev.clientY ?? 0, sx: init.x, sy: init.y, x: init.x, y: init.y, moved: false, wasDragged };
      onDragStart?.(cardEl, type);
      if (!captured && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        const evs = [['pointermove', onMove], ['pointerup', onEnd], ['pointercancel', onEnd]];
        evs.forEach(([n, fn]) => window.addEventListener(n, fn));
        detachWin = () => evs.forEach(([n, fn]) => window.removeEventListener(n, fn));
      }
    }

    const onDblClick = (ev) => { if (!isControlTarget(ev.target) && cardEl.dataset?.expanded !== 'true') clearType(type, cardEl); };
    const bound = [['pointerdown', onDown], ['pointermove', onMove], ['pointerup', onEnd], ['pointercancel', onEnd], ['dblclick', onDblClick]];
    bound.forEach(([n, fn]) => headEl.addEventListener?.(n, fn));
    return () => { stopWin(); attached.delete(cardEl); bound.forEach(([n, fn]) => headEl.removeEventListener?.(n, fn)); };
  }

  return { attach, applySaved, clearType, resetAll, clampAll };
}
