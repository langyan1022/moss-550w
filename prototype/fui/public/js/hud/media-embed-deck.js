/**
 * Embedded Bilibili Video Player & Inline Search Deck for Existing VID-02 HUD Card.
 * Zero new panels/modals; uses mediaStage.ownerDocument (zero bare DOM globals).
 */
import { t } from '../i18n.js';
import { escapeHtml } from './utils.js';

const BVID_RE = /^BV[0-9A-Za-z]{10}$/;
const BILI_HOST = 'player.bilibili.com';
const BILI_PATH = '/player.html';

export function isTrustedBilibiliEmbed(url) {
  const raw = String(url || '').trim();
  if (!raw) return false;
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && u.hostname === BILI_HOST && u.pathname === BILI_PATH && BVID_RE.test((u.searchParams.get('bvid') || '').trim());
  } catch { return false; }
}

export function buildBilibiliEmbedSrc(bvid, { autoplay = true, danmaku = false, highQuality = true, page = 1, startS = 0 } = {}) {
  const clean = String(bvid || '').trim();
  if (!BVID_RE.test(clean)) return '';
  const safePage = Math.max(1, Math.floor(Number(page) || 1));
  const safeStart = Math.max(0, Math.floor(Number(startS) || 0));
  const params = new URLSearchParams({
    bvid: clean, p: String(safePage), autoplay: autoplay ? '1' : '0',
    danmaku: danmaku ? '1' : '0', high_quality: highQuality ? '1' : '0', as_wide: '1',
  });
  if (safeStart > 0) params.set('t', String(safeStart));
  return `https://${BILI_HOST}${BILI_PATH}?${params.toString()}`;
}

function resolveBvid(selected) {
  const direct = String(selected?.bvid || '').trim();
  if (BVID_RE.test(direct)) return direct;
  if (!isTrustedBilibiliEmbed(selected?.embed_url)) return '';
  try {
    const fromUrl = (new URL(selected.embed_url).searchParams.get('bvid') || '').trim();
    return BVID_RE.test(fromUrl) ? fromUrl : '';
  } catch { return ''; }
}

export function mountBilibiliEmbedDeck({ card, mediaStage, selected = null, items = [], selIdx = -1, m = {}, autoplay = true, onSelectQueueItem, onSearchResults }) {
  const doc = mediaStage.ownerDocument;
  const bvid = resolveBvid(selected);
  const hasVideo = Boolean(bvid);
  if (card && card.biliBvid !== bvid) {
    card.biliBvid = bvid;
    card.biliPage = undefined;
    card.biliStartS = undefined;
  }
  let curPage = Math.max(1, Math.floor(Number(card?.biliPage || selected?.page || 1)));
  let curStartS = Math.max(0, Math.floor(Number(card?.biliStartS ?? selected?.start_s ?? 0)));
  let danmaku = Boolean(card?.biliDanmaku);
  let highQuality = card?.biliHd !== false;
  let searchOpen = Boolean(card?.biliSearchOpen || !hasVideo);

  const deck = doc.createElement('div');
  deck.className = 'moss-hud-media-deck';

  const embedSrc = hasVideo
    ? buildBilibiliEmbedSrc(bvid, { autoplay: Boolean(autoplay), danmaku, highQuality, page: curPage, startS: curStartS })
    : '';
  const metaText = (hasVideo
    ? [selected?.artist || 'BILIBILI', selected?.duration_text || '', selected?.play_text || ''].filter(Boolean)
    : [t('hud.bili_title')]).join(' · ');
  const extUrl = hasVideo ? `https://www.bilibili.com/video/${encodeURIComponent(bvid)}` : '';
  const skipBtns = items.length > 1
    ? `<button class="moss-hud-ctrl moss-hud-media-mini-btn" type="button" data-media-mini-prev aria-label="${escapeHtml(t('hud.prev'))}" ${selIdx > 0 ? '' : 'disabled'}>‹</button>`
      + `<button class="moss-hud-ctrl moss-hud-media-mini-btn" type="button" data-media-mini-next aria-label="${escapeHtml(t('hud.next'))}" ${selIdx >= 0 && selIdx < items.length - 1 ? '' : 'disabled'}>›</button>`
    : '';
  const searchBtnHtml = `<button class="moss-hud-ctrl" type="button" data-bili-search-toggle aria-expanded="${String(searchOpen)}" ${searchOpen ? 'data-active="true"' : ''}>${escapeHtml(t('hud.bili_search'))}</button>`;
  const videoControls = hasVideo
    ? `<button class="moss-hud-ctrl" type="button" data-bili-danmaku aria-pressed="${String(danmaku)}">${escapeHtml(t('hud.bili_danmaku'))}</button>`
      + `<button class="moss-hud-ctrl" type="button" data-bili-hd aria-pressed="${String(highQuality)}">${escapeHtml(t('hud.bili_hd'))}</button>`
      + `<button class="moss-hud-ctrl" type="button" data-bili-jump="30">${escapeHtml(t('hud.bili_jump_30'))}</button>`
      + `<button class="moss-hud-ctrl" type="button" data-bili-jump="0">${escapeHtml(t('hud.bili_jump_0'))}</button>`
      + searchBtnHtml + skipBtns
      + `<a class="moss-hud-ctrl moss-hud-embed-ext" data-bili-ext href="${escapeHtml(extUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(t('hud.bili_open'))}</a>`
    : searchBtnHtml;

  const frameHtml = hasVideo
    ? `<div class="moss-hud-embed-wrap"><iframe class="moss-hud-embed-frame" src="${escapeHtml(embedSrc)}" title="${escapeHtml(selected?.title || `Bilibili ${bvid}`)}" allow="autoplay; fullscreen; picture-in-picture" allowfullscreen referrerpolicy="no-referrer" sandbox="allow-scripts allow-same-origin allow-popups allow-presentation"></iframe></div>`
    : '';

  deck.innerHTML = `${frameHtml}
    <div class="moss-hud-embed-bar">
      <span class="fui-badge" data-state="data">BILIBILI</span>
      <span class="moss-hud-embed-meta" title="${escapeHtml(metaText)}">${escapeHtml(metaText)}</span>
      ${videoControls}
    </div>
    <div class="moss-hud-bili-pages" data-bili-pages aria-label="${escapeHtml(t('hud.bili_pages'))}" hidden></div>
    <form class="moss-hud-bili-search" data-bili-form ${searchOpen ? '' : 'hidden'}>
      <input class="fui-input moss-hud-bili-input" type="search" data-bili-query value="${escapeHtml(m?.query || '')}" placeholder="${escapeHtml(t('hud.bili_search_ph'))}" aria-label="${escapeHtml(t('hud.bili_search'))}" maxlength="120">
      <button class="fui-btn fui-btn--primary" type="submit" data-bili-go>${escapeHtml(t('hud.bili_search_go'))}</button>
      <span class="moss-hud-bili-status" data-bili-status></span>
    </form>`;
  mediaStage.append(deck);

  const qSel = (sel) => deck.querySelector(sel);
  const iframe = qSel('.moss-hud-embed-frame');
  const danmakuBtn = qSel('[data-bili-danmaku]');
  const hdBtn = qSel('[data-bili-hd]');
  const searchBtn = qSel('[data-bili-search-toggle]');
  const pagesEl = qSel('[data-bili-pages]');
  const form = qSel('[data-bili-form]');
  const queryInput = qSel('[data-bili-query]');
  const goBtn = qSel('[data-bili-go]');
  const statusEl = qSel('[data-bili-status]');

  const reloadFrame = () => {
    if (!iframe || !hasVideo) return;
    const nextSrc = buildBilibiliEmbedSrc(bvid, { autoplay: true, danmaku, highQuality, page: curPage, startS: curStartS });
    if (nextSrc) iframe.src = nextSrc;
  };
  const renderPages = (pages) => {
    if (!pagesEl || !Array.isArray(pages) || pages.length <= 1) return;
    pagesEl.replaceChildren();
    pages.forEach((pg, idx) => {
      const pNum = Math.max(1, Math.floor(Number(pg?.page || idx + 1)));
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'moss-hud-bili-page';
      btn.dataset.biliPage = String(pNum);
      btn.textContent = `P${pNum}`;
      btn.title = pg?.part ? `P${pNum} · ${pg.part}` : `P${pNum}`;
      btn.setAttribute('aria-current', String(pNum === curPage));
      btn.addEventListener('click', () => {
        curPage = pNum;
        curStartS = 0;
        if (card) { card.biliPage = curPage; card.biliStartS = 0; }
        pagesEl.querySelectorAll('.moss-hud-bili-page').forEach((b) => b.setAttribute('aria-current', String(b === btn)));
        reloadFrame();
      });
      pagesEl.append(btn);
    });
    pagesEl.hidden = false;
  };

  danmakuBtn?.addEventListener('click', () => {
    danmaku = !danmaku;
    if (card) card.biliDanmaku = danmaku;
    danmakuBtn.setAttribute('aria-pressed', String(danmaku));
    reloadFrame();
  });
  hdBtn?.addEventListener('click', () => {
    highQuality = !highQuality;
    if (card) card.biliHd = highQuality;
    hdBtn.setAttribute('aria-pressed', String(highQuality));
    reloadFrame();
  });
  deck.querySelectorAll('[data-bili-jump]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const delta = Number(btn.getAttribute('data-bili-jump') || 0);
      curStartS = delta > 0 ? curStartS + delta : 0;
      if (card) card.biliStartS = curStartS;
      reloadFrame();
    });
  });
  if (hasVideo) {
    if (Array.isArray(selected?.pages) && selected.pages.length > 1) renderPages(selected.pages);
    else if (typeof fetch === 'function') {
      fetch('/api/video/bilibili/pages?bvid=' + encodeURIComponent(bvid), { cache: 'no-store' })
        .then((r) => (r.ok ? r.json().catch(() => null) : null))
        .then((data) => { if (deck.isConnected && data?.pages?.length > 1) renderPages(data.pages); })
        .catch(() => {});
    }
  }

  searchBtn?.addEventListener('click', () => {
    searchOpen = !searchOpen;
    if (card) card.biliSearchOpen = searchOpen;
    if (form) form.hidden = !searchOpen;
    searchBtn.setAttribute('aria-expanded', String(searchOpen));
    if (searchOpen) { searchBtn.dataset.active = 'true'; queryInput?.focus(); }
    else delete searchBtn.dataset.active;
  });

  let searching = false;
  form?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (searching) return;
    const q = String(queryInput?.value || '').trim();
    if (!q) { queryInput?.focus(); return; }
    searching = true;
    if (goBtn) goBtn.disabled = true;
    if (statusEl) statusEl.textContent = t('hud.bili_loading');
    try {
      const qs = new URLSearchParams({ q, limit: '6' }).toString();
      const resp = await fetch('/api/video/bilibili/search?' + qs, { cache: 'no-store' });
      const data = await resp.json().catch(() => null);
      if (!resp.ok || !data?.ok || !Array.isArray(data.items) || !data.items.length) {
        if (statusEl) statusEl.textContent = data?.error || t('hud.bili_empty');
        return;
      }
      if (statusEl) statusEl.textContent = '';
      onSearchResults?.({ ...data, query: data.query || q });
    } catch {
      if (statusEl) statusEl.textContent = t('hud.bili_empty');
    } finally {
      searching = false;
      if (goBtn) goBtn.disabled = false;
    }
  });

  if (searchOpen && !hasVideo) queueMicrotask(() => { if (queryInput?.isConnected) queryInput.focus(); });
  void onSelectQueueItem;
  return deck;
}
