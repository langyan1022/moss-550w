/**
 * Inline Bilibili Video Player for Mobile PWA Turn Bubbles.
 * Zero new drawers/modals; uses injected doc (zero bare DOM queries).
 */
import { buildBilibiliEmbedSrc, isTrustedBilibiliEmbed } from '../hud/media-embed-deck.js';
import { t } from '../i18n.js';

const BVID_RE = /^BV[0-9A-Za-z]{10}$/;
const danmakuByTurn = new Map();

function saveTurnDanmaku(key, val) {
  if (!key) return;
  if (danmakuByTurn.has(key)) danmakuByTurn.delete(key);
  danmakuByTurn.set(key, Boolean(val));
  if (danmakuByTurn.size > 64) danmakuByTurn.delete(danmakuByTurn.keys().next().value);
}

function resolveBvid(item) {
  if (!item || typeof item !== 'object') return '';
  if (item.embed_url && !isTrustedBilibiliEmbed(item.embed_url)) return '';
  const direct = String(item.bvid || '').trim();
  if (BVID_RE.test(direct)) return direct;
  if (!isTrustedBilibiliEmbed(item.embed_url)) return '';
  try {
    const fromUrl = (new URL(item.embed_url).searchParams.get('bvid') || '').trim();
    return BVID_RE.test(fromUrl) ? fromUrl : '';
  } catch {
    return '';
  }
}

function isBilibiliItem(item, media) {
  if (!item || typeof item !== 'object') return false;
  if (item.embed_url && !isTrustedBilibiliEmbed(item.embed_url)) return false;
  return (
    item.embed_kind === 'bilibili'
    || item.provider === 'bilibili'
    || media?.provider === 'bilibili'
    || isTrustedBilibiliEmbed(item.embed_url)
  );
}

function formatMeta(item, bvid) {
  const parts = [item?.artist || 'BILIBILI', item?.duration_text || '', item?.play_text || ''].filter(Boolean);
  return parts.join(' · ') || item?.title || bvid;
}

export function renderMobileBilibiliTurn(turn, { doc = null, onSelectItem } = {}) {
  const d = doc || globalThis?.document;
  const media = turn?.media;
  const selected = media?.selected;
  if (!d || !isBilibiliItem(selected, media)) return null;

  let activeItem = selected;
  let activeBvid = resolveBvid(activeItem);
  if (!activeBvid) return null;

  const turnKey = String(turn?.id || '');
  let danmaku = Boolean(turnKey && danmakuByTurn.get(turnKey));
  let activePage = Number(activeItem?.page || 1);
  let activeStartS = Number(activeItem?.start_s || 0);
  if (!buildBilibiliEmbedSrc(activeBvid, { autoplay: false, danmaku, highQuality: true, page: activePage, startS: activeStartS })) return null;

  const mk = (tag, props = {}) => Object.assign(d.createElement(tag), props);
  const root = mk('div', { className: 'm-bili' });
  const wrap = mk('div', { className: 'm-bili__wrap' });
  const iframe = mk('iframe', { className: 'm-bili__frame' });
  iframe.setAttribute('allow', 'autoplay; fullscreen; picture-in-picture');
  iframe.setAttribute('allowfullscreen', '');
  iframe.setAttribute('referrerpolicy', 'no-referrer');
  iframe.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-popups allow-presentation');
  wrap.append(iframe);

  const bar = mk('div', { className: 'm-bili__bar' });
  const badge = mk('span', { className: 'fui-badge', textContent: 'BILIBILI' });
  badge.dataset.state = 'data';
  const meta = mk('span', { className: 'm-bili__meta' });
  const dmBtn = mk('button', { type: 'button', className: 'fui-btn m-bili__btn', textContent: t('hud.bili_danmaku') });
  dmBtn.setAttribute('data-m-bili-danmaku', '');
  dmBtn.setAttribute('aria-pressed', String(danmaku));
  const openLink = mk('a', { className: 'fui-btn m-bili__btn', target: '_blank', rel: 'noopener noreferrer', textContent: t('hud.bili_open') });
  openLink.setAttribute('data-m-bili-open', '');

  const syncFrame = () => {
    const nextSrc = buildBilibiliEmbedSrc(activeBvid, { autoplay: false, danmaku, highQuality: true, page: activePage, startS: activeStartS });
    if (nextSrc) iframe.src = nextSrc;
  };
  const applyActive = (item, bvid) => {
    activeItem = item;
    activeBvid = bvid;
    activePage = Number(item?.page || 1);
    activeStartS = Number(item?.start_s || 0);
    root.setAttribute('data-bvid', activeBvid);
    root.dataset.bvid = activeBvid;
    iframe.title = item?.title || `Bilibili ${activeBvid}`;
    meta.textContent = meta.title = formatMeta(item, activeBvid);
    openLink.href = `https://www.bilibili.com/video/${encodeURIComponent(activeBvid)}`;
    syncFrame();
  };
  applyActive(activeItem, activeBvid);
  dmBtn.addEventListener('click', () => {
    danmaku = !danmaku;
    saveTurnDanmaku(turnKey, danmaku);
    dmBtn.setAttribute('aria-pressed', String(danmaku));
    syncFrame();
  });
  bar.append(badge, meta, dmBtn, openLink);
  root.append(wrap, bar);

  const rawItems = Array.isArray(media?.items) ? media.items : [];
  if (rawItems.length > 1) {
    const pillsRow = mk('div', { className: 'm-bili__pills' });
    const pillBtns = [];
    rawItems.forEach((item, idx) => {
      const candBvid = resolveBvid(item);
      if (!candBvid) return;
      const btn = mk('button', {
        type: 'button',
        className: 'm-bili__pill',
        textContent: `${String(idx + 1).padStart(2, '0')} · ${item.title || candBvid}`,
        title: item.title || candBvid,
      });
      btn.dataset.bvid = candBvid;
      const isCur = (activeItem.media_id && item.media_id === activeItem.media_id) || (!activeItem.media_id && candBvid === activeBvid);
      btn.setAttribute('aria-current', String(Boolean(isCur)));
      btn.addEventListener('click', () => {
        applyActive(item, candBvid);
        for (const p of pillBtns) p.setAttribute('aria-current', String(p === btn));
        onSelectItem?.(turn, item, idx + 1);
      });
      pillBtns.push(btn);
      pillsRow.append(btn);
    });
    if (pillBtns.length > 1) root.append(pillsRow);
  }
  return root;
}
