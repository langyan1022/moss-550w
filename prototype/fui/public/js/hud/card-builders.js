/**
 * Pure HUD Card Builders, Byte Formatter, and State Signatures for MOSS .moss-hud-layer.
 *
 * Extracted from ../hud-popups.js in v9.9 to keep the HUD controller modular and under budget.
 * Pure helper / factory-injected functions only — zero bare DOM queries.
 */
import { classifyFileViewer, parseDocxBuffer } from '../doc-parser.js';
import { getLocale, t } from '../i18n.js';
import { INTEL_DOSSIERS, matchIntelDossier } from '../intel-dossiers.js';
import { localizeCity } from './utils.js';

export function formatBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

export function mediaSignature(card) {
  const media = card.customMedia || card.turn?.media;
  return JSON.stringify([
    card.key, Boolean(card.customMedia), card.pendingQuery, media?.selected?.media_id,
    media?.selected?.url, media?.playback, media?.autoplay, media?.resume_position_s, media?.items,
    card.turn?.status === 'cancelled' || card.turn?.status === 'error',
  ]);
}

export function cardSignature(card) {
  if (card.type === 'media') return mediaSignature(card);
  const turn = card.turn;
  if (!turn) return card.key;
  const values = {
    action: [turn.status, turn.desktop_confirmation, turn.preview, turn.verify_only, turn.receipt],
    weather: turn.weather,
    host: [turn.local_overview, turn.local_overview_partial],
    image: card.images,
    doc: card.doc,
    intel: card.intelMatch?.custom,
    wireframe: (card.wireframes || []).map((w) => `${w?.id || ''}:${w?.score ?? ''}`),
  };
  return JSON.stringify(values[card.type] ?? null);
}

export function buildTurnAutoSignature(turn) {
  return JSON.stringify({
    st: turn.status,
    hasW: Boolean(turn.weather),
    hasL: (turn.local_overview?.length || 0) + (turn.local_overview_partial?.length || 0),
    hasM: Boolean(turn.media?.selected?.media_id || turn.media?.items?.length || turn.media_in_flight),
    hasD: Boolean(turn.document || turn.file),
    hasI: Boolean(turn.images?.length),
    hasR: Boolean(turn.receipt),
    hasC: Boolean(turn.context_action),
    hasWf: Boolean(turn.wireframes?.length),
  });
}

export function buildDefaultIntelCard() {
  return {
    key: 'intel:550w', type: 'intel', code: 'INTEL-550W', state: 'intel',
    chipLabel: () => `${t('hud.chip_intel')} · 550W`, turn: null, intelMatch: { dossier: INTEL_DOSSIERS[0] },
  };
}

export function buildPendingMediaCard(queryText) {
  return {
    key: 'media:pending', type: 'media', code: 'MEDIA-02', state: 'ok',
    chipLabel: () => t('hud.chip_media'), pendingQuery: queryText, turn: null,
  };
}

export function buildHostStatusCard() {
  return {
    key: 'host:current', type: 'host', code: 'HOST-04', state: 'warn',
    chipLabel: () => t('hud.chip_host'), local: true,
  };
}

export function buildForecastCard(data, label) {
  return {
    key: 'weather:current', type: 'weather', code: 'METEO-03', state: 'data',
    chipLabel: () => (label ? `${t('hud.chip_weather')} · ${label}` : t('hud.chip_weather')),
    turn: { weather: { ...data, ...data.current, city: label || data.city } }, local: true,
  };
}

export function buildDossierCard(dossierId) {
  const d = INTEL_DOSSIERS.find((x) => x.id === dossierId) || INTEL_DOSSIERS[0];
  return {
    key: `intel:${d.id}`, type: 'intel', code: d.code, state: 'intel',
    chipLabel: () => {
      const isZh = getLocale().startsWith('zh');
      return `${t('hud.chip_intel')} · ${d[isZh ? 'zh' : 'en'].title.split(/[·(]/)[0].trim().slice(0, 8)}`;
    },
    turn: null, intelMatch: { dossier: d },
  };
}

export async function buildLocalFileCard(file, { trackObjectUrl } = {}) {
  if (!file) return null;
  const kind = classifyFileViewer(file.name, file.type);
  const id = `local-${Date.now()}`;
  const sizeText = formatBytes(file.size);
  const shortName = file.name.slice(0, 8);
  const withUrl = (card, url) => { trackObjectUrl?.(card, url); return card; };

  if (kind === 'image') {
    const url = URL.createObjectURL(file);
    return withUrl({
      key: `image:${id}`, type: 'image', code: 'IMG-02', state: 'data', local: true,
      chipLabel: () => `${t('hud.chip_image')} · ${shortName}`,
      images: [{ src: url, title: file.name, caption: `${file.type || 'IMAGE'} · ${sizeText}` }],
    }, url);
  }
  if (kind === 'audio' || kind === 'video') {
    const url = URL.createObjectURL(file);
    const item = { media_id: id, url, title: file.name, artist: sizeText || 'LOCAL FILE', kind };
    return withUrl({
      key: `media:${id}`, type: 'media', code: kind === 'video' ? 'VID-02' : 'AUD-02',
      state: kind === 'video' ? 'data' : 'ok', local: true,
      chipLabel: () => `${t(kind === 'video' ? 'hud.chip_video' : 'hud.chip_audio')} · ${shortName}`,
      turn: { id, chat_id: 'local', media: { title: file.name, items: [item], selected: item } },
    }, url);
  }
  if (kind === 'pdf') {
    const url = URL.createObjectURL(file);
    return withUrl({
      key: `doc:${id}`, type: 'doc', code: 'PDF-06', state: 'intel', local: true,
      chipLabel: () => `PDF · ${shortName}`,
      doc: { format: 'pdf', title: file.name, size: sizeText, url },
    }, url);
  }
  if (kind === 'word') {
    try {
      const blocks = await parseDocxBuffer(await file.arrayBuffer());
      return {
        key: `doc:${id}`, type: 'doc', code: 'DOCX-06', state: 'intel', local: true,
        chipLabel: () => `WORD · ${shortName}`,
        doc: { format: 'word', title: file.name, size: sizeText, blocks },
      };
    } catch (err) {
      return {
        key: `doc:${id}`, type: 'doc', code: 'DOCX-06', state: 'warn', local: true,
        chipLabel: () => `WORD · ${shortName}`,
        doc: { format: 'text', title: file.name, size: sizeText, text: `${t('hud.doc_parse_err')}: ${err.message}` },
      };
    }
  }
  const text = await file.text();
  return {
    key: `doc:${id}`, type: 'doc', code: 'FILE-06', state: 'intel', local: true,
    chipLabel: () => `${t('hud.chip_doc')} · ${shortName}`,
    doc: { format: 'text', title: file.name, size: sizeText, text: text.slice(0, 60000) },
  };
}

export function buildCardsForTurn(turn) {
  const cards = [];
  if (!turn) return cards;

  if (turn.context_action) {
    cards.push({
      key: `context:${turn.id}`, type: 'context', code: 'CTX-06', state: 'data',
      chipLabel: () => t('hud.chip_context'), turn,
    });
  }
  if (turn.status === 'pending' || turn.receipt) {
    cards.push({
      key: `action:${turn.id}`, type: 'action',
      code: turn.status === 'pending' ? 'AUTH-05' : 'RCPT-05',
      state: turn.status === 'pending' ? 'warn' : 'ok',
      chipLabel: () => t(turn.status === 'pending' ? 'hud.chip_pending' : 'hud.chip_receipt'), turn,
    });
  }
  if (turn.document || turn.file) {
    const doc = turn.document || turn.file;
    const fmt = doc.format || classifyFileViewer(doc.filename || doc.title || '', doc.mime || '');
    const code = fmt === 'pdf' ? 'PDF-06' : fmt === 'word' ? 'DOCX-06' : 'FILE-06';
    cards.push({
      key: `doc:${turn.id}`, type: 'doc', code, state: 'intel',
      chipLabel: () => `${fmt.toUpperCase()} · ${String(doc.title || doc.filename || 'DOC').slice(0, 8)}`,
      turn, doc: { ...doc, format: fmt },
    });
  }
  if (turn.images?.length || (turn.media?.selected?.kind === 'image')) {
    const imgs = turn.images?.length
      ? turn.images.map((im, i) => (typeof im === 'string'
        ? { src: im, title: `${t('hud.chip_image')} #${i + 1}`, caption: '' }
        : { src: im.url || im.src, title: im.title || `${t('hud.chip_image')} #${i + 1}`, caption: im.caption || '' }))
      : (turn.media?.items || [turn.media.selected]).filter((x) => x && x.kind === 'image').map((x) => ({
        src: x.url || `/media/${encodeURIComponent(x.media_id)}`,
        title: x.title || x.filename || 'Image', caption: x.caption || x.artist || '',
      }));
    cards.push({
      key: `image:${turn.id}`, type: 'image', code: 'IMG-02', state: 'data',
      chipLabel: () => `${t('hud.chip_image')} · ${String(imgs[0]?.title || '').slice(0, 8)}`,
      turn, images: imgs,
    });
  } else if (turn.media?.items?.length || turn.media?.selected || turn.media_in_flight) {
    const sel = turn.media?.selected || turn.media?.items?.[0];
    const isVid = sel?.kind === 'video';
    const mTitle = sel?.title || turn.media?.title || '';
    cards.push({
      key: `media:${turn.id}`, type: 'media', code: isVid ? 'VID-02' : 'AUD-02',
      state: isVid ? 'data' : 'ok',
      chipLabel: () => (mTitle ? `${t(isVid ? 'hud.chip_video' : 'hud.chip_media')} · ${mTitle.slice(0, 8)}` : t('hud.chip_media')),
      turn,
    });
  }
  if (turn.weather) {
    const cityLabel = localizeCity(turn.weather.city);
    cards.push({
      key: `weather:${turn.id}`, type: 'weather', code: 'METEO-03', state: 'data',
      chipLabel: () => `${t('hud.chip_weather')}${cityLabel ? ` · ${cityLabel}` : ''}`, turn,
    });
  }
  if (turn.local_overview?.length || turn.local_overview_partial?.length) {
    cards.push({
      key: `host:${turn.id}`, type: 'host', code: 'HOST-04', state: 'warn',
      chipLabel: () => t('hud.chip_host'), turn,
    });
  }
  const intelMatch = matchIntelDossier(turn);
  if (intelMatch) {
    const d = intelMatch.dossier || intelMatch.custom;
    cards.push({
      key: `intel:${d.id || turn.id}`, type: 'intel', code: d.code || 'INTEL-01', state: 'intel',
      chipLabel: () => {
        const isZh = getLocale().startsWith('zh');
        const title = intelMatch.dossier ? intelMatch.dossier[isZh ? 'zh' : 'en'].title : d.title;
        return `${t('hud.chip_intel')} · ${String(title || '').split(/[·(]/)[0].trim().slice(0, 8)}`;
      },
      turn, intelMatch,
    });
  }
  if (Array.isArray(turn.wireframes) && turn.wireframes.length) {
    const primary = turn.wireframes[0] || {};
    cards.push({
      key: `wireframe:${turn.id}`,
      type: 'wireframe',
      code: 'WIRE-3D',
      state: 'data',
      chipLabel: () => {
        const isZh = getLocale().startsWith('zh');
        const name = isZh ? (primary.zh || primary.en || primary.id || '') : (primary.en || primary.zh || primary.id || '');
        return `${t('hud.chip_wireframe')}${name ? ` · ${String(name).slice(0, 8)}` : ''}`;
      },
      turn,
      wireframes: turn.wireframes,
    });
  }
  return cards;
}
