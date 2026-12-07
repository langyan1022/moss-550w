/**
 * Official WE2 data-scene theme store for MOSS 550W Console & Wall.
 *
 * Manages the 5 official data-scene presets defined in vendor/we2/we2.css:
 *   550w | paris | earth-wall | elevator | optical
 * Persists user selection to localStorage['moss.we2.scene'] and honors
 * URL ?scene=<id> overrides without clobbering stored preferences.
 */

const STORAGE_KEY = 'moss.we2.scene';
const LAYOUT_STORAGE_KEY = 'moss.we2.layout';
const THEME_COOKIE_NAME = 'moss_fui_theme';
const THEME_COOKIE_MAX_AGE = 31536000;

export const LAYOUTS = Object.freeze([
  Object.freeze({
    id: 'tri-wing',
    themeId: 'we2-a',
    code: 'A',
    short: 'A 三翼',
    shortEn: 'A TRI',
    label: 'A · 飞控三翼席',
    labelEn: 'A · TRI-WING DESK',
    desc: '经典三栏工程驾驶席：左 550W 与示波器遥测 · 中卡片对话 · 右 ∞ 量子核与检视舱',
    descEn: 'Classic 3-column flight console: 550W left · Card dialogue center · ∞ Core & Bay right',
  }),
  Object.freeze({
    id: 'cinema-stage',
    themeId: 'we2-b',
    code: 'B',
    short: 'B 剧场',
    shortEn: 'B STAGE',
    label: 'B · 全景沉浸剧场',
    labelEn: 'B · FULL-BLEED THEATER',
    desc: '100% 全屏 550W 实景画布 + 左侧无框大号 HUD + 右侧 ∞ 副监与 TH/RX/CH 公报 + 底部电影问答字幕台',
    descEn: '100% full-bleed 550W stage · Borderless HUD · Floating ∞ monitor & TH/RX/CH bulletins · Movie subtitle console',
  }),
]);

export const THEMES = Object.freeze([
  Object.freeze({
    id: 'we1',
    code: 'WE1',
    layoutId: null,
    short: 'WE1',
    shortEn: 'WE1',
    label: 'WE1 · 经典驾驶舱',
    labelEn: 'WE1 · CLASSIC COCKPIT',
    desc: '《流浪地球 1》暖琥珀深蓝工程驾驶舱 · 原生主控制台',
    descEn: 'Classic Wandering Earth I warm-amber & deep-blue cockpit console',
  }),
  Object.freeze({
    id: 'we2-a',
    code: 'A',
    layoutId: 'tri-wing',
    short: 'A 三翼',
    shortEn: 'A TRI',
    label: 'WE2-A · 飞控三翼席',
    labelEn: 'WE2-A · TRI-WING DESK',
    desc: LAYOUTS[0].desc,
    descEn: LAYOUTS[0].descEn,
  }),
  Object.freeze({
    id: 'we2-b',
    code: 'B',
    layoutId: 'cinema-stage',
    short: 'B 剧场',
    shortEn: 'B STAGE',
    label: 'WE2-B · 全景沉浸剧场',
    labelEn: 'WE2-B · FULL-BLEED THEATER',
    desc: LAYOUTS[1].desc,
    descEn: LAYOUTS[1].descEn,
  }),
]);

const LAYOUT_MAP = new Map(LAYOUTS.map((l) => [l.id, l]));
const layoutListeners = new Set();
let activeLayout = 'tri-wing';

export const SCENES = Object.freeze([
  Object.freeze({
    id: '550w',
    code: '550W',
    short: '550W',
    label: '550W 量子终端',
    labelEn: '550W QUANTUM',
    desc: '极暗玄黑底座 · 550W 锐红光学单眼',
    descEn: 'Obsidian ground with 550W crimson optical sensor',
    accentToken: '--we2-eye',
  }),
  Object.freeze({
    id: 'paris',
    code: 'PARIS',
    short: 'PARIS',
    label: '巴黎飞控席',
    labelEn: 'PARIS FLIGHT',
    desc: '冷黑底座 · 钢青主链路与锐红局警',
    descEn: 'Cold slate ground with steel-cyan links and sharp alerts',
    accentToken: '--we2-focus',
  }),
  Object.freeze({
    id: 'earth-wall',
    code: 'EARTH',
    short: 'EARTH',
    label: '行星推进墙',
    labelEn: 'EARTH WALL',
    desc: '深空暗底 · 亮青回传与朱橙热端',
    descEn: 'Deep-space wall with bright cyan telemetry and thermal vermilion',
    accentToken: '--we2-heat',
  }),
  Object.freeze({
    id: 'elevator',
    code: 'ELEV',
    short: 'ELEV',
    label: '太空电梯调度',
    labelEn: 'SPACE ELEVATOR',
    desc: '寒铁底座 · 琥珀调度警示与钢青坐标轴',
    descEn: 'Cold-iron deck with amber dispatch cues and steel-cyan axis',
    accentToken: '--we2-signal',
  }),
  Object.freeze({
    id: 'optical',
    code: 'OPTICAL',
    short: 'OPTICAL',
    label: '北弧光学台',
    labelEn: 'OPTICAL BAY',
    desc: '暗青光学台 · 证据青与档案纸标牌',
    descEn: 'Dark-teal optical review bay with evidence cyan and archival paper',
    accentToken: '--we2-paper',
  }),
]);

const SCENE_MAP = new Map(SCENES.map((s) => [s.id, s]));
const listeners = new Set();
let activeScene = '550w';
let storageBound = false;

function normalizeSceneId(raw) {
  const key = String(raw || '').trim().toLowerCase();
  return SCENE_MAP.has(key) ? key : null;
}

function readStoredScene() {
  try {
    if (typeof localStorage === 'undefined') return null;
    return normalizeSceneId(localStorage.getItem(STORAGE_KEY));
  } catch {
    return null;
  }
}

function writeStoredScene(id) {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(STORAGE_KEY, id);
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

function readUrlScene() {
  try {
    if (typeof location === 'undefined') return null;
    const qs = new URLSearchParams(location.search);
    return normalizeSceneId(qs.get('scene'));
  } catch {
    return null;
  }
}

function applyDomScene(id) {
  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.dataset.scene = id;
  }
}

function notifyListeners(id) {
  const meta = SCENE_MAP.get(id) || SCENES[0];
  for (const fn of [...listeners]) {
    try {
      fn(id, meta);
    } catch {
      // Isolate listener errors
    }
  }
  if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent('we2:scene-change', { detail: { scene: id, meta } }));
  }
}

export function getScene() {
  if (typeof document !== 'undefined' && document.documentElement) {
    const domId = normalizeSceneId(document.documentElement.dataset.scene);
    if (domId) activeScene = domId;
  }
  return activeScene;
}

function syncUrlQueryParam(paramNames, { deleteIfPersisted = false, updates = null } = {}) {
  try {
    if (typeof location === 'undefined' || typeof history === 'undefined' || typeof history.replaceState !== 'function') return;
    const qs = new URLSearchParams(location.search);
    let touched = false;
    for (const name of paramNames) {
      if (!qs.has(name)) continue;
      if (deleteIfPersisted) {
        qs.delete(name);
      } else if (updates && Object.hasOwn(updates, name)) {
        qs.set(name, updates[name]);
      }
      touched = true;
    }
    if (!touched) return;
    const search = qs.toString();
    const nextUrl = `${location.pathname}${search ? `?${search}` : ''}${location.hash || ''}`;
    history.replaceState(history.state, '', nextUrl);
  } catch {
    // Ignore history API errors in restricted contexts
  }
}

export function setScene(id, { persist = true } = {}) {
  const next = normalizeSceneId(id);
  if (!next) return getScene();
  const changed = next !== activeScene
    || (typeof document !== 'undefined' && document.documentElement?.dataset?.scene !== next);
  activeScene = next;
  applyDomScene(next);
  if (persist) {
    writeStoredScene(next);
    syncUrlQueryParam(['scene'], { deleteIfPersisted: readStoredScene() === next, updates: { scene: next } });
  }
  if (changed) notifyListeners(next);
  return next;
}

export function cycleScene(step = 1) {
  const cur = getScene();
  const idx = Math.max(0, SCENES.findIndex((s) => s.id === cur));
  const delta = Number.isFinite(Number(step)) ? Math.trunc(Number(step)) : 1;
  const nextIdx = ((idx + delta) % SCENES.length + SCENES.length) % SCENES.length;
  return setScene(SCENES[nextIdx].id, { persist: true });
}

export function onSceneChange(fn) {
  if (typeof fn !== 'function') return () => {};
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function initTheme(defaultScene = null) {
  const urlScene = readUrlScene();
  const storedScene = readStoredScene();
  const docScene = typeof document !== 'undefined'
    ? normalizeSceneId(document.documentElement?.dataset?.scene)
    : null;
  const fallback = normalizeSceneId(defaultScene) || docScene || '550w';

  // Precedence: explicit URL ?scene= override > persisted user preference > page default
  const chosen = urlScene || storedScene || fallback;
  activeScene = chosen;
  applyDomScene(chosen);
  notifyListeners(chosen);

  if (!storageBound && typeof window !== 'undefined') {
    storageBound = true;
    window.addEventListener('storage', (ev) => {
      if (ev.key === STORAGE_KEY && !readUrlScene()) {
        const synced = normalizeSceneId(ev.newValue);
        if (synced && synced !== activeScene) {
          activeScene = synced;
          applyDomScene(synced);
          notifyListeners(synced);
        }
      } else if (ev.key === LAYOUT_STORAGE_KEY && !readUrlLayout()) {
        const syncedL = normalizeLayoutId(ev.newValue);
        if (syncedL && syncedL !== activeLayout) {
          activeLayout = syncedL;
          applyDomLayout(syncedL);
          notifyLayoutListeners(syncedL);
        }
      }
    });
  }
  return chosen;
}

export function layoutToTheme(layoutId) {
  return normalizeLayoutId(layoutId) === 'cinema-stage' ? 'we2-b' : 'we2-a';
}

export function themeToLayout(themeId) {
  const key = String(themeId || '').trim().toLowerCase();
  if (key === 'we2-a') return 'tri-wing';
  if (key === 'we2-b') return 'cinema-stage';
  return null;
}

function normalizeLayoutId(raw) {
  const key = String(raw || '').trim().toLowerCase();
  if (key === 'we2-a' || key === 'a' || key === 'tri' || key === 'classic') return 'tri-wing';
  if (key === 'we2-b' || key === 'b' || key === 'cinema' || key === 'stage' || key === 'theater' || key === 'center-stage' || key === 'c' || key === 'command-wall') return 'cinema-stage';
  return LAYOUT_MAP.has(key) ? key : null;
}

export function writeThemeCookie(themeOrLayout) {
  try {
    if (typeof document === 'undefined') return;
    const raw = String(themeOrLayout || '').trim().toLowerCase();
    const val = raw === 'we1' ? 'we1' : layoutToTheme(raw);
    document.cookie = `${THEME_COOKIE_NAME}=${val}; Path=/; SameSite=Lax; Max-Age=${THEME_COOKIE_MAX_AGE}`;
    const meta = document.querySelector('meta[name="we2-initial-theme"]');
    if (meta && val !== 'we1') meta.setAttribute('content', val);
  } catch {
    // Ignore cookie errors in restricted contexts
  }
}

function readThemeCookie() {
  try {
    if (typeof document === 'undefined' || !document.cookie) return null;
    const parts = document.cookie.split(';');
    for (const part of parts) {
      const idx = part.indexOf('=');
      if (idx < 0) continue;
      const k = part.slice(0, idx).trim();
      if (k === THEME_COOKIE_NAME) {
        return themeToLayout(decodeURIComponent(part.slice(idx + 1).trim()));
      }
    }
    return null;
  } catch {
    return null;
  }
}

function readMetaInitialTheme() {
  try {
    if (typeof document === 'undefined') return null;
    const meta = document.querySelector('meta[name="we2-initial-theme"]');
    return themeToLayout(meta?.getAttribute('content'));
  } catch {
    return null;
  }
}

export function isNativeThemeHost() {
  try {
    if (typeof document !== 'undefined' && document.querySelector('base[href*="/fui-we2"]')) return true;
    if (typeof location !== 'undefined') {
      const p = location.pathname || '';
      if (p === '/wall' || p.startsWith('/fui-we2/')) return true;
    }
  } catch { /* ignore */ }
  return false;
}

export function getWallHref() {
  return isNativeThemeHost() ? '/wall' : './wall.html';
}

export function getConsoleHref() {
  return isNativeThemeHost() ? '/' : './index.html';
}

export function switchToWe1({ preserveSettings = false } = {}) {
  writeThemeCookie('we1');
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem('moss.theme', 'we1');
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.setItem('moss-fui.opened', '1');
      if (preserveSettings) {
        sessionStorage.setItem('moss.settings.reopen', JSON.stringify({ tab: 'display', ts: Date.now() }));
      } else {
        sessionStorage.removeItem('moss.settings.reopen');
      }
    }
  } catch { /* ignore */ }
  if (typeof window !== 'undefined') {
    window.location.href = '/?theme=we1';
  }
}

function readStoredLayout() {
  try {
    if (typeof localStorage === 'undefined') return null;
    return normalizeLayoutId(localStorage.getItem(LAYOUT_STORAGE_KEY));
  } catch {
    return null;
  }
}

function writeStoredLayout(id) {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(LAYOUT_STORAGE_KEY, id);
    localStorage.setItem('moss.theme', layoutToTheme(id));
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

function syncUrlLayout(nextLayout) {
  const targetTheme = layoutToTheme(nextLayout);
  const persisted = readThemeCookie() === nextLayout || readStoredLayout() === nextLayout;
  syncUrlQueryParam(['theme', 'layout'], {
    deleteIfPersisted: persisted && readThemeCookie() === nextLayout,
    updates: { theme: targetTheme, layout: nextLayout },
  });
}

function readUrlLayout() {
  try {
    if (typeof location === 'undefined') return null;
    const qs = new URLSearchParams(location.search);
    return normalizeLayoutId(qs.get('layout')) || themeToLayout(qs.get('theme'));
  } catch {
    return null;
  }
}

function applyDomLayout(id) {
  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.dataset.layout = id;
  }
}

function notifyLayoutListeners(id) {
  const meta = LAYOUT_MAP.get(id) || LAYOUTS[0];
  for (const fn of [...layoutListeners]) {
    try {
      fn(id, meta);
    } catch {
      // Isolate listener errors
    }
  }
  if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent('we2:layout-change', { detail: { layout: id, theme: layoutToTheme(id), meta } }));
  }
}

export function getLayout() {
  if (typeof document !== 'undefined' && document.documentElement) {
    const domId = normalizeLayoutId(document.documentElement.dataset.layout);
    if (domId) activeLayout = domId;
  }
  return activeLayout;
}

export function setLayout(id, { persist = true } = {}) {
  const next = normalizeLayoutId(id);
  if (!next) return getLayout();
  const changed = next !== activeLayout
    || (typeof document !== 'undefined' && document.documentElement?.dataset?.layout !== next);
  activeLayout = next;
  applyDomLayout(next);
  if (persist) {
    writeStoredLayout(next);
    writeThemeCookie(next);
    syncUrlLayout(next);
  }
  if (changed) notifyLayoutListeners(next);
  return next;
}

export function onLayoutChange(fn) {
  if (typeof fn !== 'function') return () => {};
  layoutListeners.add(fn);
  return () => {
    layoutListeners.delete(fn);
  };
}

export function initLayout(defaultLayout = null) {
  const urlLayout = readUrlLayout();
  const metaLayout = readMetaInitialTheme();
  const storedLayout = readStoredLayout();
  const cookieLayout = readThemeCookie();
  const docLayout = typeof document !== 'undefined'
    ? normalizeLayoutId(document.documentElement?.dataset?.layout)
    : null;
  const fallback = normalizeLayoutId(defaultLayout) || docLayout || 'tri-wing';

  const chosen = urlLayout || metaLayout || storedLayout || cookieLayout || fallback;
  activeLayout = chosen;
  applyDomLayout(chosen);
  if (urlLayout || metaLayout) {
    writeStoredLayout(chosen);
  }
  writeThemeCookie(chosen);
  if (urlLayout) {
    syncUrlLayout(chosen);
  }
  notifyLayoutListeners(chosen);
  return chosen;
}
