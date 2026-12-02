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
import { t } from './i18n.js';
import { INTEL_DOSSIERS, matchIntelDossier } from './intel-dossiers.js';
import { escapeHtml } from './hud/utils.js';
import {
  buildCardsForTurn,
  buildDefaultIntelCard,
  buildDossierCard,
  buildForecastCard,
  buildHostStatusCard,
  buildLocalFileCard,
  buildPendingMediaCard,
  buildTurnAutoSignature,
  cardSignature,
} from './hud/card-builders.js';
import { createMediaPlayerView } from './hud/media-player-view.js';
import { createHudCardDrag } from './hud/card-drag.js';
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
  let nativeFsKey = null;
  let mediaMini = false;

  function collapseExpanded(key) {
    if (!key || expandedKey !== key) return;
    expandedKey = null;
    syncDockGeometry();
    const m = mountedCards.get(key), c = registry.get(key);
    if (m?.el && c) syncCardChrome(m.el, c);
  }
  function exitNativeFsIfActive() {
    nativeFsKey = null;
    if (document.fullscreenElement && typeof document.exitFullscreen === 'function') document.exitFullscreen().catch(() => {});
  }
  function enterNativeFs(key, el) {
    if (!el || typeof el.requestFullscreen !== 'function') return;
    if (document.fullscreenElement === el) { nativeFsKey = key; return; }
    el.requestFullscreen().then(() => { nativeFsKey = key; }).catch(() => { nativeFsKey = null; });
  }
  document.addEventListener('fullscreenchange', () => {
    if (!document.fullscreenElement && nativeFsKey) { const k = nativeFsKey; nativeFsKey = null; collapseExpanded(k); }
  });
  try { mediaMini = localStorage.getItem('moss-fui.media-mini') === '1'; } catch { /* ignore */ }
  const slideIndexMap = new Map();
  const imageViewStates = new Map();
  const lastAutoTurnSignature = new Map();
  let latestState = null;
  let playbackRequest = null;
  let recoveringTrack = null;
  let objectUrls = [];
  const cardDrag = createHudCardDrag();
  window.addEventListener('resize', () => cardDrag.clampAll(layerEl));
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
    const mediaOpen = [...openKeys].some((key) => registry.get(key)?.type === 'media');
    if (layerEl) {
      layerEl.dataset.hudCount = String(openKeys.size);
      layerEl.toggleAttribute('data-hud-media', mediaOpen);
    }
    stage?.setMediaCardVisible?.(mediaOpen);
    if (!stageWrapEl) return;
    if (!openKeys.size) {
      delete stageWrapEl.dataset.hudDock;
    } else {
      stageWrapEl.dataset.hudDock = expandedKey ? 'expand' : dockSide;
    }
  }
  stage?.setMediaCardVisible?.(false);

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
    if (card.type === 'media') {
      const m = card.customMedia || card.turn?.media;
      const isBili = Boolean(card.biliSearchOpen || m?.provider === 'bilibili' || m?.selected?.embed_kind === 'bilibili' || m?.selected?.provider === 'bilibili');
      if (card.pendingQuery || isMediaActive() || isBili) return false;
    }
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
    if (expandedKey === key) { expandedKey = null; exitNativeFsIfActive(); }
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
    const card = await buildLocalFileCard(file, { trackObjectUrl });
    if (card) registerCard(card, { open: true });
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
    const defaultIntel = buildDefaultIntelCard();
    if (!registry.has(defaultIntel.key)) registry.set(defaultIntel.key, defaultIntel);
    seenKeys.add(defaultIntel.key);

    for (const turn of turns) {
      const cards = buildCardsForTurn(turn);
      for (const c of cards) {
        const prev = registry.get(c.key);
        if (prev?.customMedia && prev.turn?.media?.selected?.media_id === turn.media?.selected?.media_id) {
          c.customMedia = prev.customMedia;
        }
        if (prev) {
          if (prev.biliDanmaku !== undefined) c.biliDanmaku = prev.biliDanmaku;
          if (prev.biliHd !== undefined) c.biliHd = prev.biliHd;
          if (prev.biliSearchOpen !== undefined) c.biliSearchOpen = prev.biliSearchOpen;
        }
        seenKeys.add(c.key);
        registry.set(c.key, c);
      }

      const sig = buildTurnAutoSignature(turn);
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
    registerCard(buildPendingMediaCard(queryText), { open: true });
  }

  function openForTurn(turn, preferredType = null) {
    const cards = buildCardsForTurn(turn);
    if (!cards.length) return;
    const chosen = preferredType ? cards.find((c) => c.type === preferredType) || cards[0] : cards[0];
    registerCard(chosen, { open: true });
  }

  function openHostStatus() {
    registerCard(buildHostStatusCard(), { open: true, refresh: true });
  }

  function openCurrentForecast(data, label) {
    if (!data) return;
    registerCard(buildForecastCard(data, label), { open: true });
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
    registerCard(buildDossierCard(dossierId), { open: true });
  }

  function openBilibiliSearch(initialQuery = '') {
    const query = String(initialQuery || '').trim();
    const key = 'media:bilibili-search';
    const existing = registry.get(key);
    const card = existing && !query
      ? Object.assign(existing, { biliSearchOpen: true })
      : {
        key,
        type: 'media',
        code: 'VID-02',
        state: 'data',
        local: true,
        biliSearchOpen: true,
        customMedia: {
          title: query || t('hud.bili_title'),
          query,
          items: [],
          selected: null,
          provider: 'bilibili',
        },
        chipLabel: () => t('hud.bili_title'),
      };
    registerCard(card, { open: true, refresh: true });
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
  function renderOpenCards({ autoplayKey = null, refreshKey = null, refreshInfo = false } = {}) {
    if (!layerEl) {
      stage?.setMediaCardVisible?.(false);
      return;
    }
    for (const [key, mounted] of mountedCards) {
      const card = registry.get(key);
      if (openKeys.has(key) && key !== autoplayKey && key !== refreshKey &&
          (!refreshInfo || mounted.type === 'media') && cardSignature(card) === mounted.signature) continue;
      if (mounted.type === 'media') mediaView.releasePlayer();
      mounted.el.remove();
      mountedCards.delete(key);
    }
    const newlyMountedCards = [];
    let infoSlot = 0;
    for (const key of openKeys) {
      const card = registry.get(key);
      if (!mountedCards.has(key)) {
        const el = renderCard(card, key === autoplayKey);
        mountedCards.set(key, { el, signature: cardSignature(card), type: card.type });
        layerEl.append(el);
        newlyMountedCards.push([el, card]);
      }
      const { el } = mountedCards.get(key);
      if (card.type !== 'media') el.dataset.hudSlot = String(++infoSlot);
      if (refreshInfo) syncCardChrome(el, card);
    }
    syncDockGeometry();
    for (const [el, card] of newlyMountedCards) cardDrag.applySaved(el, layerEl, card.type);
  }

  function syncCardChrome(el, card) {
    const expanded = expandedKey === card.key;
    el.toggleAttribute('data-expanded', expanded);
    if (expanded) el.dataset.expanded = 'true';
    el.setAttribute('aria-label', card.chipLabel());
    const headEl = el.querySelector('.moss-hud-card__head');
    if (headEl) headEl.title = expanded ? '' : t('hud.drag_hint');
    if (el.isConnected) cardDrag.applySaved(el, layerEl, card.type);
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
    el.dataset.hudCode = card.code || '';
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
    cardDrag.attach(el, head, layerEl, card.type, { onDragStart: () => cancelAutoHide(card.key) });
    head.querySelector('[data-hud-mini]')?.addEventListener('click', () => {
      cancelAutoHide(card.key);
      mediaMini = !mediaMini;
      try { localStorage.setItem('moss-fui.media-mini', mediaMini ? '1' : '0'); } catch { /* ignore */ }
      if (mediaMini && expandedKey === card.key) { expandedKey = null; exitNativeFsIfActive(); }
      syncCardChrome(el, card);
      syncDockGeometry();
      requestAnimationFrame(() => { cardDrag.clampAll(layerEl); mediaView.repaintIdle(); }); // fui-lint-ignore: R15 one-shot repaint after resize
    });
    head.querySelector('[data-hud-swap]').addEventListener('click', () => {
      cancelAutoHide(card.key);
      dockSide = dockSide === 'left' ? 'right' : 'left';
      cardDrag.clearType(card.type, el);
      const previous = mountedCards.get(expandedKey)?.el;
      const previousCard = registry.get(expandedKey);
      expandedKey = null;
      exitNativeFsIfActive();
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
      syncDockGeometry();
      if (previous && previous !== card.key) syncCardChrome(mountedCards.get(previous).el, registry.get(previous));
      syncCardChrome(el, card);
      if (expandedKey === card.key) enterNativeFs(card.key, el);
      else exitNativeFsIfActive();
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
      if (expandedKey) { collapseExpanded(expandedKey); exitNativeFsIfActive(); return; }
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
    openBilibiliSearch,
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
    resetPositions() {
      dockSide = 'left';
      cardDrag.resetAll(layerEl);
      syncDockGeometry();
    },
    refreshI18n() {
      renderTray();
      renderOpenCards({ refreshInfo: true });
    },
  };
}
