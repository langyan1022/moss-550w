/**
 * Game-FUI Universal Contextual Viewer & HUD Projection Engine (.moss-hud-layer).
 *
 * Non-blocking, MOSS-avoiding floating tactical HUD windows docked beside the 3D 550W stage
 * (automatically shifting the 550W canvas aside on wide screens so MOSS stays unobstructed;
 * expandable on demand for PDF / Word / widescreen video):
 *   1. intel    — 图文档案查看器 (multi-slide visual plate + spec matrix + archive tabs)
 *   2. image    — 图片专业查看器 (zoom 50-250%, rotate 90°, fit, gallery thumbs)
 *   3. media    — 音频 / 视频专用播放器 (AUD-02 equalizer + seek / VID-02 speed + monitor)
 *   4. doc      — 文件查看器 (PDF iframe / Word .docx OOXML parser / Markdown & Text reader)
 *   5. weather  — 气象情报投影 (hero temp + SVG glyph + precip gauge + 3-day outlook)
 *   6. host     — 本机实时状态投影 (Wandering Earth split-unit clock + 4 bilingual KPI cards)
 *   7. action   — 操作核验闸门 / 草稿回执 (hazard warning gate + direct confirm/cancel)
 *   8. context  — 上下文采集工具 (clipboard / window OCR / screenshot)
 *   9. reminder — 到点提醒战术浮窗
 */
import { classifyFileViewer, parseDocxBuffer } from './doc-parser.js';
import { getLocale, t } from './i18n.js';
import { INTEL_DOSSIERS, matchIntelDossier } from './intel-dossiers.js';
import { escapeHtml, localizeCity } from './hud/utils.js';
import { createMediaPlayerView } from './hud/media-player-view.js';
import {
  populateActionCard,
  populateContextCard,
  populateDocCard,
  populateImageCard,
  populateIntelCard,
} from './hud/intel-image-doc.js';
import {
  populateHostCard,
  populateWeatherCard,
  renderDueReminders,
  updateHostHardware,
} from './hud/weather-host-view.js';

export { INTEL_DOSSIERS, matchIntelDossier };

export function createHudPopupsController({
  stage,
  telemetry,
  isTtsEnabled,
  onSelectMedia,
  onMediaEvent,
  onMediaLyricSync,
  onManualSleepTimer,
  onApprove,
  onCancel,
  onOpenLocalStatusModal,
  onOpenForecastModal,
  onOpenPopout,
  onSendFollowUp,
  onContextSubmit,
  onDismissTimer,
  onLocateTurn,
  onAutoModeChange,
}) {
  const stageWrapEl = document.getElementById('stage-canvas-wrap');
  const layerEl = document.getElementById('hud-layer');
  const trayEl = document.getElementById('hud-tray');
  const reminderStackEl = document.getElementById('hud-reminders');
  const fileInputEl = document.getElementById('hud-file-input');

  const AUTO_HIDE_AFTER_SPEECH_MS = 5000;
  const AUTO_HIDE_SILENT_MS = 8000;

  let autoPop = true;
  try { autoPop = localStorage.getItem('moss-fui.hud-auto') !== 'off'; } catch { /* ignore */ }

  /** Registry of session cards keyed by `${type}:${id}` */
  const registry = new Map();
  const openKeys = new Set();
  const mountedCards = new Map();
  let deviceStale = false;
  const pinnedKeys = new Set();
  const autoOpenedKeys = new Set();
  const hoveredKeys = new Set();
  const autoHideTimers = new Map();
  let speechState = 'idle'; // 'idle' | 'preparing' | 'speaking'
  let activeKey = null;
  let dockSide = 'left'; // 'left' | 'right' (avoids MOSS 550W in center!)
  let expandedKey = null;
  let mediaMini = false;
  try { mediaMini = localStorage.getItem('moss-fui.media-mini') === '1'; } catch { /* ignore */ }
  const slideIndexMap = new Map();
  const imageViewStates = new Map();
  const lastAutoTurnSignature = new Map();
  let latestState = null;
  let playbackRequest = null;
  let recoveringTrack = null;
  let objectUrls = [];
  window.addEventListener('pagehide', () => {
    for (const u of objectUrls) {
      try { URL.revokeObjectURL(u); } catch { /* ignore */ }
    }
    objectUrls = [];
  });

  function trackObjectUrl(card, url) {
    card._objectUrl = url;
    objectUrls.push(url);
    const localCards = [...registry.values()].filter((c) => c.local && c._objectUrl && !openKeys.has(c.key));
    while (localCards.length > 10) {
      const old = localCards.shift();
      if (!old) break;
      if (old._objectUrl) {
        try { URL.revokeObjectURL(old._objectUrl); } catch { /* ignore */ }
        objectUrls = objectUrls.filter((x) => x !== old._objectUrl);
      }
      registry.delete(old.key);
    }
  }

  /* ── Sync MOSS-Avoiding Stage Offset ── */
  function syncDockGeometry() {
    if (layerEl) {
      layerEl.dataset.hudCount = String(openKeys.size);
      layerEl.toggleAttribute('data-hud-media', [...openKeys].some((key) => registry.get(key)?.type === 'media'));
    }
    if (!stageWrapEl) return;
    if (!openKeys.size) {
      delete stageWrapEl.dataset.hudDock;
    } else {
      stageWrapEl.dataset.hudDock = expandedKey ? 'expand' : dockSide;
    }
  }

  function formatBytes(n) {
    if (!Number.isFinite(n) || n <= 0) return '';
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }

  const mediaView = createMediaPlayerView({
    stage,
    layerEl,
    onMediaEvent,
    onMediaLyricSync,
    onManualSleepTimer,
    getLatestState: () => latestState,
    onSelectQueueItem: (card, item, index) => selectQueueItem(card, item, index),
    onRenderOpenCards: (opts) => renderOpenCards(opts),
    onRecoveringTrack: (ticket) => { recoveringTrack = ticket; },
    onClearRecoveringTrack: (ticket) => {
      if (!ticket || recoveringTrack === ticket) recoveringTrack = null;
    },
  });

  /* ── Post-Speech Auto-Hide for Dialogue-Triggered HUD Popups ── */
  function isMediaActive() {
    return mediaView.hasPlayingMedia();
  }

  function clearAutoHideTimer(key) {
    const timer = autoHideTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      autoHideTimers.delete(key);
    }
  }

  function cancelAutoHide(key, { keepEligible = false } = {}) {
    clearAutoHideTimer(key);
    if (!keepEligible) autoOpenedKeys.delete(key);
  }

  function canAutoHide(key) {
    if (!autoOpenedKeys.has(key) || !openKeys.has(key)) return false;
    if (document.body?.dataset?.frozen === 'true') return false;
    if (pinnedKeys.has(key) || expandedKey === key || hoveredKeys.has(key)) return false;
    const card = registry.get(key);
    if (!card || card.local) return false;
    if (card.type === 'context') return false;
    if (card.turn?.status === 'pending' || card.turn?.status === 'thinking' || card.turn?.status === 'saving') return false;
    if (card.type === 'media' && (card.pendingQuery || isMediaActive())) return false;
    return true;
  }

  function scheduleAutoHide(key, delayMs = AUTO_HIDE_AFTER_SPEECH_MS) {
    clearAutoHideTimer(key);
    if (!canAutoHide(key)) return;
    if (speechState !== 'idle') return;
    const timer = setTimeout(() => {
      autoHideTimers.delete(key);
      if (speechState === 'idle' && canAutoHide(key)) closeActive(key);
    }, delayMs);
    autoHideTimers.set(key, timer);
  }

  function notifySpeechState({ active = false, preparing = false } = {}) {
    const prev = speechState;
    speechState = active ? 'speaking' : preparing ? 'preparing' : 'idle';
    if (speechState !== 'idle') {
      for (const key of autoOpenedKeys) clearAutoHideTimer(key);
      return;
    }
    if (prev !== 'idle') {
      for (const key of [...autoOpenedKeys]) scheduleAutoHide(key, AUTO_HIDE_AFTER_SPEECH_MS);
    }
  }

  /* ── Register / Update Cards ── */
  function hideCard(key) {
    cancelAutoHide(key);
    hoveredKeys.delete(key);
    openKeys.delete(key);
    pinnedKeys.delete(key);
    if (expandedKey === key) expandedKey = null;
    if (activeKey === key) activeKey = [...openKeys].at(-1) || null;
  }

  function showCard(key, { replaceMedia = true, auto = false } = {}) {
    const card = registry.get(key);
    if (!card) return;
    if (auto) autoOpenedKeys.add(key);
    else cancelAutoHide(key);
    if (!openKeys.has(key)) {
      if (card.type === 'media') {
        const previous = [...openKeys].find((openKey) => registry.get(openKey)?.type === 'media');
        if (previous) {
          if (!replaceMedia && mediaView.hasActiveElement()) return;
          hideCard(previous);
        }
      }
      if (openKeys.size >= 3) {
        const candidates = [...openKeys].filter((openKey) => {
          const openCard = registry.get(openKey);
          return openCard?.type !== 'media' && openCard?.turn?.status !== 'pending';
        });
        const evict = candidates.find((openKey) => !pinnedKeys.has(openKey)) ||
          (card.type === 'media' ? candidates[0] : null);
        if (!evict) return;
        hideCard(evict);
      }
      openKeys.add(key);
    }
    activeKey = key;
  }

  function registerCard(card, { open = false, refresh = false } = {}) {
    registry.set(card.key, card);
    if (open) showCard(card.key);
    renderTray();
    if (openKeys.has(card.key)) renderOpenCards({ refreshKey: refresh ? card.key : null });
    onAutoModeChange?.({ autoPop, count: registry.size, activeKey });
  }

  /* ── Open Local File Directly into Dedicated FUI Viewer (PDF / Word / Image / Audio / Video / Text) ── */
  async function openLocalFile(file) {
    if (!file) return;
    const kind = classifyFileViewer(file.name, file.type);
    const id = `local-${Date.now()}`;
    const sizeText = formatBytes(file.size);

    if (kind === 'image') {
      const url = URL.createObjectURL(file);
      const card = {
        key: `image:${id}`,
        type: 'image',
        code: 'IMG-02',
        state: 'data',
        chipLabel: () => `${t('hud.chip_image')} · ${file.name.slice(0, 8)}`,
        images: [{ src: url, title: file.name, caption: `${file.type || 'IMAGE'} · ${sizeText}` }],
        local: true,
      };
      trackObjectUrl(card, url);
      registerCard(card, { open: true });
      return;
    }

    if (kind === 'audio' || kind === 'video') {
      const url = URL.createObjectURL(file);
      const item = { media_id: id, url, title: file.name, artist: sizeText || 'LOCAL FILE', kind };
      const card = {
        key: `media:${id}`,
        type: 'media',
        code: kind === 'video' ? 'VID-02' : 'AUD-02',
        state: kind === 'video' ? 'data' : 'ok',
        chipLabel: () => `${t(kind === 'video' ? 'hud.chip_video' : 'hud.chip_audio')} · ${file.name.slice(0, 8)}`,
        turn: { id, chat_id: 'local', media: { title: file.name, items: [item], selected: item } },
        local: true,
      };
      trackObjectUrl(card, url);
      registerCard(card, { open: true });
      return;
    }

    if (kind === 'pdf') {
      const url = URL.createObjectURL(file);
      const card = {
        key: `doc:${id}`,
        type: 'doc',
        code: 'PDF-06',
        state: 'intel',
        chipLabel: () => `PDF · ${file.name.slice(0, 8)}`,
        doc: { format: 'pdf', title: file.name, size: sizeText, url },
        local: true,
      };
      trackObjectUrl(card, url);
      registerCard(card, { open: true });
      return;
    }

    if (kind === 'word') {
      try {
        const buf = await file.arrayBuffer();
        const blocks = await parseDocxBuffer(buf);
        registerCard({
          key: `doc:${id}`,
          type: 'doc',
          code: 'DOCX-06',
          state: 'intel',
          chipLabel: () => `WORD · ${file.name.slice(0, 8)}`,
          doc: { format: 'word', title: file.name, size: sizeText, blocks },
          local: true,
        }, { open: true });
      } catch (err) {
        registerCard({
          key: `doc:${id}`,
          type: 'doc',
          code: 'DOCX-06',
          state: 'warn',
          chipLabel: () => `WORD · ${file.name.slice(0, 8)}`,
          doc: { format: 'text', title: file.name, size: sizeText, text: `${t('hud.doc_parse_err')}: ${err.message}` },
          local: true,
        }, { open: true });
      }
      return;
    }

    // Plain text / Markdown / JSON / Code
    const text = await file.text();
    registerCard({
      key: `doc:${id}`,
      type: 'doc',
      code: 'FILE-06',
      state: 'intel',
      chipLabel: () => `${t('hud.chip_doc')} · ${file.name.slice(0, 8)}`,
      doc: { format: 'text', title: file.name, size: sizeText, text: text.slice(0, 60000) },
      local: true,
    }, { open: true });
  }

  /* ── Build Contextual Cards from Conversation Turns ── */
  function buildCardsForTurn(turn) {
    const cards = [];
    if (!turn) return cards;

    if (turn.context_action) {
      cards.push({
        key: `context:${turn.id}`,
        type: 'context',
        code: 'CTX-06',
        state: 'data',
        chipLabel: () => t('hud.chip_context'),
        turn,
      });
    }
    if (turn.status === 'pending' || turn.receipt) {
      cards.push({
        key: `action:${turn.id}`,
        type: 'action',
        code: turn.status === 'pending' ? 'AUTH-05' : 'RCPT-05',
        state: turn.status === 'pending' ? 'warn' : 'ok',
        chipLabel: () => t(turn.status === 'pending' ? 'hud.chip_pending' : 'hud.chip_receipt'),
        turn,
      });
    }
    if (turn.document || turn.file) {
      const doc = turn.document || turn.file;
      const fmt = doc.format || classifyFileViewer(doc.filename || doc.title || '', doc.mime || '');
      const code = fmt === 'pdf' ? 'PDF-06' : fmt === 'word' ? 'DOCX-06' : 'FILE-06';
      cards.push({
        key: `doc:${turn.id}`,
        type: 'doc',
        code,
        state: 'intel',
        chipLabel: () => `${fmt.toUpperCase()} · ${String(doc.title || doc.filename || 'DOC').slice(0, 8)}`,
        turn,
        doc: { ...doc, format: fmt },
      });
    }
    if (turn.images?.length || (turn.media?.selected?.kind === 'image')) {
      const imgs = turn.images?.length
        ? turn.images.map((im, i) => typeof im === 'string'
          ? { src: im, title: `${t('hud.chip_image')} #${i + 1}`, caption: '' }
          : { src: im.url || im.src, title: im.title || `${t('hud.chip_image')} #${i + 1}`, caption: im.caption || '' })
        : (turn.media?.items || [turn.media.selected]).filter((x) => x && x.kind === 'image').map((x) => ({
          src: x.url || `/media/${encodeURIComponent(x.media_id)}`,
          title: x.title || x.filename || 'Image',
          caption: x.caption || x.artist || '',
        }));
      cards.push({
        key: `image:${turn.id}`,
        type: 'image',
        code: 'IMG-02',
        state: 'data',
        chipLabel: () => `${t('hud.chip_image')} · ${String(imgs[0]?.title || '').slice(0, 8)}`,
        turn,
        images: imgs,
      });
    } else if (turn.media?.items?.length || turn.media?.selected || turn.media_in_flight) {
      const sel = turn.media?.selected || turn.media?.items?.[0];
      const isVid = sel?.kind === 'video';
      const mTitle = sel?.title || turn.media?.title || '';
      cards.push({
        key: `media:${turn.id}`,
        type: 'media',
        code: isVid ? 'VID-02' : 'AUD-02',
        state: isVid ? 'data' : 'ok',
        chipLabel: () => mTitle ? `${t(isVid ? 'hud.chip_video' : 'hud.chip_media')} · ${mTitle.slice(0, 8)}` : t('hud.chip_media'),
        turn,
      });
    }
    if (turn.weather) {
      const cityLabel = localizeCity(turn.weather.city);
      cards.push({
        key: `weather:${turn.id}`,
        type: 'weather',
        code: 'METEO-03',
        state: 'data',
        chipLabel: () => `${t('hud.chip_weather')}${cityLabel ? ` · ${cityLabel}` : ''}`,
        turn,
      });
    }
    if (turn.local_overview?.length || turn.local_overview_partial?.length) {
      cards.push({
        key: `host:${turn.id}`,
        type: 'host',
        code: 'HOST-04',
        state: 'warn',
        chipLabel: () => t('hud.chip_host'),
        turn,
      });
    }
    const intelMatch = matchIntelDossier(turn);
    if (intelMatch) {
      const d = intelMatch.dossier || intelMatch.custom;
      cards.push({
        key: `intel:${d.id || turn.id}`,
        type: 'intel',
        code: d.code || 'INTEL-01',
        state: 'intel',
        chipLabel: () => {
          const isZh = getLocale().startsWith('zh');
          const title = intelMatch.dossier ? intelMatch.dossier[isZh ? 'zh' : 'en'].title : d.title;
          return `${t('hud.chip_intel')} · ${String(title || '').split(/[·(]/)[0].trim().slice(0, 8)}`;
        },
        turn,
        intelMatch,
      });
    }
    return cards;
  }

  /* ── Observe Full State Updates from API ── */
  function armAutoplay(chatId, text = null, target = null) {
    const request = {
      chatId,
      text,
      previous: new Set((latestState?.turns || []).map(turn => turn.id)),
      turnId: target?.turnId || null,
      prevMediaId: target?.prevMediaId || null,
    };
    playbackRequest = request;
    return () => { if (playbackRequest === request) playbackRequest = null; };
  }

  function selectQueueItem(card, item, index) {
    if (card.customMedia) {
      card.customMedia = { ...card.customMedia, selected: item, autoplay: true, playback: null };
      mediaView.clearAttemptedPlay(card.key);
      renderOpenCards({ autoplayKey: card.key });
      return;
    }
    const prevMediaId = card.turn?.media?.selected?.media_id || null;
    mediaView.clearAttemptedPlay(card.turn.id);
    const cancel = armAutoplay(card.turn.chat_id, null, { turnId: card.turn.id, prevMediaId });
    Promise.resolve(onSelectMedia?.({ chatId: card.turn.chat_id, turnId: card.turn.id, item, index })).catch(cancel);
  }

  function observeState(state, { initial = false, beatId = null } = {}) {
    if (latestState?.chat_id && latestState.chat_id !== state?.chat_id) {
      playbackRequest = null;
      recoveringTrack = null;
    }
    latestState = state;
    const turns = state?.turns || [];
    const seenKeys = new Set();
    let autoCandidates = [];

    // Keep core 550W dossier readily accessible in the HUD tray
    const defaultIntel = {
      key: 'intel:550w',
      type: 'intel',
      code: 'INTEL-550W',
      state: 'intel',
      chipLabel: () => `${t('hud.chip_intel')} · 550W`,
      turn: null,
      intelMatch: { dossier: INTEL_DOSSIERS[0] },
    };
    if (!registry.has(defaultIntel.key)) registry.set(defaultIntel.key, defaultIntel);
    seenKeys.add(defaultIntel.key);

    for (const turn of turns) {
      const cards = buildCardsForTurn(turn);
      for (const c of cards) {
        const prev = registry.get(c.key);
        if (prev?.customMedia && prev.turn?.media?.selected?.media_id === turn.media?.selected?.media_id) {
          c.customMedia = prev.customMedia;
        }
        seenKeys.add(c.key);
        registry.set(c.key, c);
      }

      const sig = JSON.stringify({
        st: turn.status,
        hasW: Boolean(turn.weather),
        hasL: (turn.local_overview?.length || 0) + (turn.local_overview_partial?.length || 0),
        hasM: Boolean(turn.media?.selected?.media_id || turn.media?.items?.length || turn.media_in_flight),
        hasD: Boolean(turn.document || turn.file),
        hasI: Boolean(turn.images?.length),
        hasR: Boolean(turn.receipt),
        hasC: Boolean(turn.context_action),
      });
      const prevSig = lastAutoTurnSignature.get(turn.id);
      lastAutoTurnSignature.set(turn.id, sig);

      const isLatest = turn === turns.at(-1);
      if (isLatest && cards.length) {
        const shouldAuto =
          (!initial && prevSig !== sig && autoPop && !pinnedKeys.has(activeKey)) ||
          (beatId === 'degraded' && turn.status === 'pending') ||
          (initial && new URLSearchParams(location.search).has('hud'));
        if (shouldAuto) {
          autoCandidates = cards;
        }
      }
    }

    // Prune stale turn cards while preserving user-loaded local files & active pending searches
    const hasRealMedia = [...seenKeys].some((k) => k.startsWith('media:') || k.startsWith('image:'));
    const hasThinkingTurn = turns.some((tr) => tr?.status === 'thinking' || tr?.status === 'saving');
    for (const [key, val] of [...registry.entries()]) {
      if (val.local) continue;
      if (!seenKeys.has(key) && (key !== 'media:pending' || hasRealMedia || !hasThinkingTurn)) {
        hideCard(key);
        registry.delete(key);
        slideIndexMap.delete(key);
        imageViewStates.delete(key);
      }
    }

    const hudParam = new URLSearchParams(location.search).get('hud');
    if (initial && hudParam) {
      const hit = [...registry.values()].find((c) => c.type === hudParam || c.key === hudParam);
      if (hit) showCard(hit.key);
    } else {
      for (const card of autoCandidates) showCard(card.key, { replaceMedia: false, auto: !hudParam });
    }

    const latest = turns.at(-1);
    const media = latest?.media;
    const request = playbackRequest;
    const inPlaceSelection = Boolean(
      request && request.turnId && latest?.id === request.turnId
      && media?.selected?.media_id && media.selected.media_id !== request.prevMediaId,
    );
    const eligible = request && latest?.chat_id === request.chatId && (
      (!request.previous.has(latest.id) && (request.text === null || latest.user === request.text))
      || inPlaceSelection
    );
    const approvedRecovery = recoveringTrack && latest?.id === recoveringTrack.turn_id &&
      latest.chat_id === recoveringTrack.chat_id && media?.recovered_from === recoveringTrack.media_id;
    const playNow = !initial && latest?.status === 'replied' && media?.selected && media.autoplay && (eligible || approvedRecovery);
    const autoplayKey = playNow ? `media:${latest.id}` : null;
    if (playNow) {
      showCard(autoplayKey);
      if (eligible) playbackRequest = null;
      if (approvedRecovery) recoveringTrack = null;
    } else if (eligible && ['replied', 'cancelled', 'error'].includes(latest.status)) {
      playbackRequest = null;
    }
    renderTray();
    renderOpenCards({ autoplayKey });
    for (const key of [...autoOpenedKeys]) {
      if (speechState === 'idle' && canAutoHide(key) && !autoHideTimers.has(key)) {
        // When TTS is enabled, give a brief window for speech preparation to claim the card;
        // once speech starts, notifySpeechState cancels this timer and restarts a 5s timer after speech finishes.
        scheduleAutoHide(key, isTtsEnabled?.() ? AUTO_HIDE_SILENT_MS + 4000 : AUTO_HIDE_SILENT_MS);
      }
    }
    renderDueReminders(reminderStackEl, state?.timers || [], { onLocateTurn, onDismissTimer });
    onAutoModeChange?.({ autoPop, count: registry.size, activeKey });
  }

  function showPendingMedia(queryText) {
    if (!autoPop || pinnedKeys.has(activeKey) || mediaView.hasActiveElement()) return;
    registerCard({
      key: 'media:pending',
      type: 'media',
      code: 'MEDIA-02',
      state: 'ok',
      chipLabel: () => t('hud.chip_media'),
      pendingQuery: queryText,
      turn: null,
    }, { open: true });
  }

  function openForTurn(turn, preferredType = null) {
    const cards = buildCardsForTurn(turn);
    if (!cards.length) return;
    const chosen = preferredType ? cards.find((c) => c.type === preferredType) || cards[0] : cards[0];
    registerCard(chosen, { open: true });
  }

  function openHostStatus() {
    registerCard({
      key: 'host:current',
      type: 'host',
      code: 'HOST-04',
      state: 'warn',
      chipLabel: () => t('hud.chip_host'),
      local: true,
    }, { open: true, refresh: true });
  }

  function openCurrentForecast(data, label) {
    if (!data) return;
    registerCard({
      key: 'weather:current',
      type: 'weather',
      code: 'METEO-03',
      state: 'data',
      chipLabel: () => label ? `${t('hud.chip_weather')} · ${label}` : t('hud.chip_weather'),
      turn: { weather: { ...data, ...data.current, city: label || data.city } },
      local: true,
    }, { open: true });
  }

  function openByType(type) {
    const match = [...registry.values()].reverse().find((c) => c.type === type);
    if (match) {
      showCard(match.key);
      renderTray();
      renderOpenCards();
      onAutoModeChange?.({ autoPop, count: registry.size, activeKey });
    }
  }

  function openDossier(dossierId) {
    const d = INTEL_DOSSIERS.find((x) => x.id === dossierId) || INTEL_DOSSIERS[0];
    registerCard({
      key: `intel:${d.id}`,
      type: 'intel',
      code: d.code,
      state: 'intel',
      chipLabel: () => {
        const isZh = getLocale().startsWith('zh');
        return `${t('hud.chip_intel')} · ${d[isZh ? 'zh' : 'en'].title.split(/[·(]/)[0].trim().slice(0, 8)}`;
      },
      turn: null,
      intelMatch: { dossier: d },
    }, { open: true });
  }

  function closeActive(key = activeKey) {
    if (!openKeys.has(key)) return;
    if (registry.get(key)?.type === 'media') {
      playbackRequest = null;
      recoveringTrack = null;
    }
    hideCard(key);
    renderTray();
    renderOpenCards();
    onAutoModeChange?.({ autoPop, count: registry.size, activeKey });
  }

  /* ── Render Viewport Header HUD Switcher Tray + Local File Loader ── */
  function renderTray() {
    if (!trayEl) return;
    trayEl.replaceChildren();
    // Deduplicate identical topic/file labels, keeping the most recent card for each
    const dedup = new Map();
    for (const card of registry.values()) {
      dedup.set(`${card.type}:${card.chipLabel()}`, card);
    }
    const cards = [...dedup.values()].slice(-5);
    for (const card of cards) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'moss-hud-chip';
      btn.dataset.type = card.type;
      btn.dataset.state = card.state || 'data';
      btn.setAttribute('aria-pressed', String(openKeys.has(card.key)));
      btn.innerHTML = `<span class="moss-hud-chip__dot" aria-hidden="true"></span><span>${escapeHtml(card.chipLabel())}</span>`;
      btn.addEventListener('click', () => {
        if (openKeys.has(card.key)) closeActive(card.key);
        else {
          showCard(card.key);
          renderTray();
          renderOpenCards();
          onAutoModeChange?.({ autoPop, count: registry.size, activeKey });
        }
      });
      trayEl.append(btn);
    }

    const openFileBtn = document.createElement('button');
    openFileBtn.type = 'button';
    openFileBtn.className = 'moss-hud-chip moss-hud-chip--file';
    openFileBtn.textContent = t('hud.open_file');
    openFileBtn.addEventListener('click', () => fileInputEl?.click());
    trayEl.append(openFileBtn);

    if (activeKey) {
      const hideBtn = document.createElement('button');
      hideBtn.type = 'button';
      hideBtn.className = 'moss-hud-chip moss-hud-chip--close';
      hideBtn.textContent = t('hud.collapse');
      hideBtn.addEventListener('click', () => closeActive());
      trayEl.append(hideBtn);
    }
  }

  /* ── Render Active MOSS-Avoiding Floating HUD Card ── */
  function mediaSignature(card) {
    const media = card.customMedia || card.turn?.media;
    return JSON.stringify([card.key, Boolean(card.customMedia), card.pendingQuery, media?.selected?.media_id,
      media?.selected?.url, media?.playback, media?.autoplay, media?.resume_position_s, media?.items,
      card.turn?.status === 'cancelled' || card.turn?.status === 'error']);
  }

  function cardSignature(card) {
    if (card.type === 'media') return mediaSignature(card);
    const turn = card.turn;
    if (!turn) return card.key;
    const values = {
      action: [turn.status, turn.desktop_confirmation, turn.preview, turn.verify_only, turn.receipt],
      weather: turn.weather, host: [turn.local_overview, turn.local_overview_partial],
      image: card.images, doc: card.doc, intel: card.intelMatch?.custom,
    };
    return JSON.stringify(values[card.type] ?? null);
  }

  function renderOpenCards({ autoplayKey = null, refreshKey = null, refreshInfo = false } = {}) {
    if (!layerEl) return;
    for (const [key, mounted] of mountedCards) {
      const card = registry.get(key);
      if (openKeys.has(key) && key !== autoplayKey && key !== refreshKey &&
          (!refreshInfo || mounted.type === 'media') && cardSignature(card) === mounted.signature) continue;
      if (mounted.type === 'media') mediaView.releasePlayer();
      mounted.el.remove();
      mountedCards.delete(key);
    }
    let infoSlot = 0;
    for (const key of openKeys) {
      const card = registry.get(key);
      if (!mountedCards.has(key)) {
        const el = renderCard(card, key === autoplayKey);
        mountedCards.set(key, { el, signature: cardSignature(card), type: card.type });
        layerEl.append(el);
      }
      const { el } = mountedCards.get(key);
      if (card.type !== 'media') el.dataset.hudSlot = String(++infoSlot);
      if (refreshInfo) syncCardChrome(el, card);
    }
    syncDockGeometry();
  }

  function syncCardChrome(el, card) {
    const expanded = expandedKey === card.key;
    el.toggleAttribute('data-expanded', expanded);
    if (expanded) el.dataset.expanded = 'true';
    el.setAttribute('aria-label', card.chipLabel());
    const miniButton = el.querySelector('[data-hud-mini]');
    if (miniButton && card.type === 'media') {
      const mini = mediaMini && !expanded;
      el.toggleAttribute('data-mini', mini);
      if (mini) el.dataset.mini = 'true';
      else delete el.dataset.mini;
      miniButton.setAttribute('aria-pressed', String(mini));
      miniButton.title = t(mini ? 'hud.media_restore' : 'hud.media_mini');
      miniButton.setAttribute('aria-label', miniButton.title);
      miniButton.textContent = mini ? '+' : '−';
    }
    const swapButton = el.querySelector('[data-hud-swap]');
    swapButton.title = t('hud.swap_side');
    swapButton.setAttribute('aria-label', swapButton.title);
    const expandButton = el.querySelector('[data-hud-expand]');
    expandButton.setAttribute('aria-pressed', String(expanded));
    expandButton.title = t(expanded ? 'hud.compact' : 'hud.expand');
    expandButton.setAttribute('aria-label', expandButton.title);
    expandButton.textContent = expanded ? '⤡' : '⤢';
    const pinButton = el.querySelector('[data-hud-pin]');
    const pinned = pinnedKeys.has(card.key);
    pinButton.setAttribute('aria-pressed', String(pinned));
    pinButton.textContent = t(pinned ? 'hud.pinned' : 'hud.pin');
    el.querySelector('[data-hud-close]').setAttribute('aria-label', t('hud.close'));
  }

  function renderCard(card, autoplay) {
    const el = document.createElement('article');
    el.className = 'moss-hud-card fui-bracket';
    el.dataset.hudType = card.type;
    el.dataset.state = card.state || 'data';

    const head = document.createElement('header');
    head.className = 'moss-hud-card__head';
    const badgeState = card.state === 'intel' ? 'warn' : (card.state || 'data');
    head.innerHTML = `
      <span class="fui-badge${card.state === 'warn' || card.state === 'intel' ? ' fui-badge--solid' : ''}" data-state="${escapeHtml(badgeState)}" data-hud-badge="${escapeHtml(card.type)}">${escapeHtml(card.code)}</span>
      <strong class="moss-hud-card__title"></strong>
      <div class="moss-hud-card__ctrls">
        ${card.type === 'media' ? '<button class="moss-hud-ctrl" type="button" data-hud-mini>−</button>' : ''}
        <button class="moss-hud-ctrl" type="button" data-hud-swap>⇄</button>
        <button class="moss-hud-ctrl" type="button" data-hud-expand></button>
        <button class="moss-hud-ctrl" type="button" data-hud-pin></button>
        <button class="moss-hud-ctrl" type="button" data-hud-close>×</button>
      </div>`;

    const titleEl = head.querySelector('.moss-hud-card__title');
    head.querySelector('[data-hud-mini]')?.addEventListener('click', () => {
      cancelAutoHide(card.key);
      mediaMini = !mediaMini;
      try { localStorage.setItem('moss-fui.media-mini', mediaMini ? '1' : '0'); } catch { /* ignore */ }
      if (mediaMini && expandedKey === card.key) expandedKey = null;
      syncCardChrome(el, card);
      syncDockGeometry();
      requestAnimationFrame(() => mediaView.repaintIdle()); // fui-lint-ignore: R15 one-shot repaint after resize
    });
    head.querySelector('[data-hud-swap]').addEventListener('click', () => {
      cancelAutoHide(card.key);
      dockSide = dockSide === 'left' ? 'right' : 'left';
      const previous = mountedCards.get(expandedKey)?.el;
      const previousCard = registry.get(expandedKey);
      expandedKey = null;
      if (previous) syncCardChrome(previous, previousCard);
      syncDockGeometry();
    });
    head.querySelector('[data-hud-expand]').addEventListener('click', () => {
      cancelAutoHide(card.key);
      const previous = expandedKey;
      expandedKey = previous === card.key ? null : card.key;
      if (expandedKey === card.key && card.type === 'media' && mediaMini) {
        mediaMini = false;
        try { localStorage.setItem('moss-fui.media-mini', '0'); } catch { /* ignore */ }
      }
      activeKey = card.key;
      if (previous && previous !== card.key) syncCardChrome(mountedCards.get(previous).el, registry.get(previous));
      syncCardChrome(el, card);
      syncDockGeometry();
    });
    head.querySelector('[data-hud-pin]').addEventListener('click', () => {
      if (pinnedKeys.has(card.key)) pinnedKeys.delete(card.key);
      else {
        pinnedKeys.add(card.key);
        cancelAutoHide(card.key);
      }
      activeKey = card.key;
      syncCardChrome(el, card);
    });
    head.querySelector('[data-hud-close]').addEventListener('click', () => closeActive(card.key));

    el.addEventListener('pointerenter', () => {
      hoveredKeys.add(card.key);
      clearAutoHideTimer(card.key);
    });
    el.addEventListener('pointerleave', () => {
      hoveredKeys.delete(card.key);
      if (autoOpenedKeys.has(card.key) && speechState === 'idle') {
        scheduleAutoHide(card.key, AUTO_HIDE_AFTER_SPEECH_MS);
      }
    });
    el.addEventListener('focusin', () => {
      hoveredKeys.add(card.key);
      clearAutoHideTimer(card.key);
    });
    el.addEventListener('focusout', () => {
      if (!el.contains(document.activeElement)) {
        hoveredKeys.delete(card.key);
        if (autoOpenedKeys.has(card.key) && speechState === 'idle') {
          scheduleAutoHide(card.key, AUTO_HIDE_AFTER_SPEECH_MS);
        }
      }
    });

    const body = document.createElement('div');
    body.className = 'moss-hud-card__body';

    if (card.type === 'intel') {
      populateIntelCard(card, titleEl, body, { slideIndexMap, renderOpenCards, openDossier, onSendFollowUp });
    } else if (card.type === 'image') {
      populateImageCard(card, titleEl, body, { imageViewStates, renderOpenCards });
    } else if (card.type === 'media') {
      mediaView.populateMediaCard(card, titleEl, body, autoplay);
    } else if (card.type === 'doc') {
      populateDocCard(card, titleEl, body, { fileInputEl });
    } else if (card.type === 'weather') {
      populateWeatherCard(card, titleEl, body, { onOpenForecastModal });
    } else if (card.type === 'host') {
      populateHostCard(card, titleEl, body, { telemetry, isDeviceStale: () => deviceStale, onOpenLocalStatusModal, onOpenPopout });
    } else if (card.type === 'action') {
      populateActionCard(card, titleEl, body, el, { onApprove, onCancel });
    } else if (card.type === 'context') {
      populateContextCard(card, titleEl, body, { getLatestState: () => latestState, onContextSubmit });
    }

    el.append(head, body);
    syncCardChrome(el, card);
    return el;
  }

  /* ── Local File Picker & Stage Drag-and-Drop Support ── */
  fileInputEl?.addEventListener('change', () => {
    const file = fileInputEl.files?.[0];
    if (file) openLocalFile(file);
    fileInputEl.value = '';
  });
  stageWrapEl?.addEventListener('dragover', (e) => {
    if (e.dataTransfer?.types?.includes('Files')) {
      e.preventDefault();
      stageWrapEl.dataset.dropActive = 'true';
    }
  });
  stageWrapEl?.addEventListener('dragleave', () => {
    delete stageWrapEl.dataset.dropActive;
  });
  stageWrapEl?.addEventListener('drop', (e) => {
    delete stageWrapEl.dataset.dropActive;
    const file = e.dataTransfer?.files?.[0];
    if (file) {
      e.preventDefault();
      openLocalFile(file);
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !e.isComposing && !e.defaultPrevented &&
        !e.target.closest?.('input, textarea, [contenteditable="true"]') && !document.querySelector('dialog[open]')) {
      const key = pinnedKeys.has(activeKey) ? [...openKeys].findLast((item) => !pinnedKeys.has(item)) : activeKey;
      closeActive(key || null);
    }
  });

  return {
    observeState,
    notifySpeechState,
    showPendingMedia,
    openForTurn,
    openHostStatus,
    openCurrentForecast,
    openByType,
    openDossier,
    openLocalFile,
    closeActive,
    isAutoPopEnabled: () => autoPop,
    setAutoPopEnabled(next) {
      autoPop = Boolean(next);
      try { localStorage.setItem('moss-fui.hud-auto', autoPop ? 'on' : 'off'); } catch { /* ignore */ }
      onAutoModeChange?.({ autoPop, count: registry.size, activeKey });
    },
    getCardCount: () => registry.size,
    updateDevice(device, {stale = false} = {}) {
      deviceStale = stale;
      for (const mounted of mountedCards.values()) {
        if (mounted.type === 'host') updateHostHardware(mounted.el, device, deviceStale);
      }
    },
    armAutoplay,
    player: (chatId) => mediaView.player(chatId),
    hasPlayingMedia: () => mediaView.hasPlayingMedia(),
    getMediaElements: () => mediaView.getMediaElements(),
    pauseMedia() {
      playbackRequest = null;
      recoveringTrack = null;
      mediaView.pauseMedia();
    },
    toggleActiveMedia() {
      for (const [key, mounted] of mountedCards.entries()) {
        if (mounted.type === 'media' && openKeys.has(key)) {
          const btn = mounted.el?.querySelector('[data-media-play], [data-sim-play]');
          if (btn) { btn.click(); return true; }
        }
      }
      return false;
    },
    skipActiveMedia(dir = 1) {
      for (const [key, mounted] of mountedCards.entries()) {
        if (mounted.type === 'media' && openKeys.has(key)) {
          const sel = dir > 0 ? '[data-media-mini-next], [data-media-next]' : '[data-media-mini-prev], [data-media-prev]';
          const btn = mounted.el?.querySelector(sel);
          if (btn && !btn.disabled) { btn.click(); return true; }
        }
      }
      return false;
    },
    seekActiveMedia: (deltaSec = 10) => mediaView.seekActiveMedia(deltaSec),
    pauseActiveMedia: () => mediaView.pauseActiveMedia(mountedCards, openKeys),
    setSleepTimer: (minutes) => mediaView.setSleepTimer(minutes),
    setChannelAudioStyle: (style) => mediaView.setChannelAudioStyle(style),
    refreshI18n() {
      renderTray();
      renderOpenCards({ refreshInfo: true });
    },
  };
}
