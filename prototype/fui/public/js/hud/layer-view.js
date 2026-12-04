import { t } from '../i18n.js';
import { cardSignature } from './card-builders.js';
import { escapeHtml } from './utils.js';

export function createHudLayerView({
  doc, trayEl, layerEl, fileInputEl, registry, openKeys, mountedCards, pinnedKeys,
  getActiveKey, getExpandedKey, getMediaMini, showCard, closeActive, onOpenFromTray,
  onMissingLayer, releaseMediaPlayer, renderCard, syncDockGeometry, cardDrag,
}) {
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
      const btn = doc.createElement('button');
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
          onOpenFromTray();
        }
      });
      trayEl.append(btn);
    }

    const openFileBtn = doc.createElement('button');
    openFileBtn.type = 'button';
    openFileBtn.className = 'moss-hud-chip moss-hud-chip--file';
    openFileBtn.textContent = t('hud.open_file');
    openFileBtn.addEventListener('click', () => fileInputEl?.click());
    trayEl.append(openFileBtn);

    if (getActiveKey()) {
      const hideBtn = doc.createElement('button');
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
      onMissingLayer();
      return;
    }
    for (const [key, mounted] of mountedCards) {
      const card = registry.get(key);
      if (openKeys.has(key) && key !== autoplayKey && key !== refreshKey &&
          (!refreshInfo || mounted.type === 'media') && cardSignature(card) === mounted.signature) continue;
      if (mounted.type === 'media') releaseMediaPlayer();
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
    const expanded = getExpandedKey() === card.key;
    el.toggleAttribute('data-expanded', expanded);
    if (expanded) el.dataset.expanded = 'true';
    el.setAttribute('aria-label', card.chipLabel());
    const headEl = el.querySelector('.moss-hud-card__head');
    if (headEl) headEl.title = expanded ? '' : t('hud.drag_hint');
    if (el.isConnected) cardDrag.applySaved(el, layerEl, card.type);
    const miniButton = el.querySelector('[data-hud-mini]');
    if (miniButton && card.type === 'media') {
      const mini = getMediaMini() && !expanded;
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

  return { renderTray, renderOpenCards, syncCardChrome };
}
