/**
 * MOSS 550W Shared Headless Media & Trusted Bilibili Embed Utilities.
 *
 * Single source of truth consumed by WE1 (hud/media-embed-deck.js, mobile/bilibili-turn-view.js)
 * and WE2 (markdown.js, telemetry-vox.js, optical-bay.js). Zero DOM queries.
 */

export const BVID_RE = /^BV[0-9A-Za-z]{10}$/;
export const BILI_PLAYER_HOST = 'player.bilibili.com';
export const BILI_PLAYER_PATH = '/player.html';

export function isTrustedBilibiliUrl(url) {
  const raw = String(url || '').trim();
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.hostname !== BILI_PLAYER_HOST) return false;
    if (parsed.pathname !== BILI_PLAYER_PATH) return false;
    const bvid = (parsed.searchParams.get('bvid') || '').trim();
    return BVID_RE.test(bvid);
  } catch {
    return false;
  }
}

export function resolveBvid(item) {
  if (!item || typeof item !== 'object') return '';
  if (item.embed_url && !isTrustedBilibiliUrl(item.embed_url)) return '';
  const direct = String(item.bvid || '').trim();
  if (BVID_RE.test(direct)) return direct;
  const candidate = String(item.embed_url || item.url || '').trim();
  if (!candidate || !isTrustedBilibiliUrl(candidate)) return '';
  try {
    const fromUrl = (new URL(candidate).searchParams.get('bvid') || '').trim();
    return BVID_RE.test(fromUrl) ? fromUrl : '';
  } catch {
    return '';
  }
}

export function buildBilibiliEmbedSrc(
  bvid,
  { autoplay = true, danmaku = false, highQuality = true, page = 1, startS = 0 } = {},
) {
  const clean = String(bvid || '').trim();
  if (!BVID_RE.test(clean)) return '';
  const p = Math.max(1, Math.floor(Number(page) || 1));
  const t = Math.max(0, Math.floor(Number(startS) || 0));
  const params = new URLSearchParams({
    bvid: clean,
    p: String(p),
    autoplay: autoplay ? '1' : '0',
    danmaku: danmaku ? '1' : '0',
    high_quality: highQuality ? '1' : '0',
    as_wide: '1',
  });
  if (t > 0) params.set('t', String(t));
  const url = `https://${BILI_PLAYER_HOST}${BILI_PLAYER_PATH}?${params.toString()}`;
  return isTrustedBilibiliUrl(url) ? url : '';
}

export function resolveMediaUrl(item) {
  if (!item) return '';
  const direct = String(item.url || item.stream_url || '').trim();
  if (direct) return direct;
  if (item.media_id) return `/media/${encodeURIComponent(item.media_id)}`;
  return '';
}
