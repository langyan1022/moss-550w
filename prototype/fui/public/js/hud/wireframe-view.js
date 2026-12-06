/**
 * Pure factory for 3D Engineering Wireframe HUD cards (.moss-hud-card[data-hud-code="WIRE-3D"]).
 * Dynamically imports /fui-we2/vendor/we2/we2-wire.js and we2-wire-models.js on demand
 * with zero code duplication, zero bare document.getElementById, and strict Wire.destroy() cleanup.
 */
import { getLocale, t } from '../i18n.js';
import { escapeHtml } from './utils.js';

let wireModsPromise = null;

function loadWireModules() {
  if (!wireModsPromise) {
    wireModsPromise = Promise.all([
      import('/fui-we2/vendor/we2/we2-wire.js'),
      import('/fui-we2/vendor/we2/we2-wire-models.js'),
    ]).then(([wireMod, modelsMod]) => ({
      Wire: wireMod?.Wire,
      models: modelsMod?.models,
      catalogue: Array.isArray(modelsMod?.catalogue) ? modelsMod.catalogue : [],
    })).catch((err) => {
      wireModsPromise = null;
      throw err;
    });
  }
  return wireModsPromise;
}

export function createWireframeView({ doc = typeof document !== 'undefined' ? document : null } = {}) {
  const instances = new Map();
  const activeCanvases = new Map();
  const renderTokens = new Map();
  const activeIndexMap = new Map();
  let freezeObserver = null;

  function syncFrozenAttr() {
    if (!doc?.documentElement || !doc?.body) return;
    const frozen = doc.body.dataset.frozen === 'true';
    const prev = doc.documentElement.dataset.frozen === 'true';
    if (frozen) doc.documentElement.dataset.frozen = 'true';
    else delete doc.documentElement.dataset.frozen;
    if (frozen !== prev) doc.documentElement.dispatchEvent(new CustomEvent('we2:freeze'));
  }

  function ensureFreezeSync() {
    syncFrozenAttr();
    if (freezeObserver || !doc?.body || typeof MutationObserver !== 'function') return;
    freezeObserver = new MutationObserver(syncFrozenAttr);
    freezeObserver.observe(doc.body, { attributes: true, attributeFilter: ['data-frozen'] });
  }

  function teardownFreezeSyncIfIdle() {
    if (instances.size > 0 || !freezeObserver) return;
    freezeObserver.disconnect();
    freezeObserver = null;
  }

  function destroyByKey(key, removedNode = null) {
    if (!key) return;
    if (removedNode) {
      const curCanvas = activeCanvases.get(key);
      if (!curCanvas || (typeof removedNode.contains === 'function' && !removedNode.contains(curCanvas))) {
        return;
      }
    }
    renderTokens.set(key, (renderTokens.get(key) || 0) + 1);
    const active = instances.get(key);
    if (active) {
      try { active.wire?.destroy?.(); } catch { /* ignore */ }
      instances.delete(key);
    }
    activeCanvases.delete(key);
    teardownFreezeSyncIfIdle();
  }

  function destroyAll() {
    for (const key of new Set([...instances.keys(), ...activeCanvases.keys()])) destroyByKey(key);
    activeCanvases.clear();
  }

  function entryTitle(entry, isZh) {
    return (isZh ? (entry?.zh || entry?.en) : (entry?.en || entry?.zh)) || entry?.id || t('hud.wire_title');
  }

  function populateWireframeCard(card, titleEl, body) {
    const list = Array.isArray(card.wireframes) && card.wireframes.length ? card.wireframes : [];
    const isZh = getLocale().startsWith('zh');
    const reducedMotion = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
    const startIdx = Math.min(Math.max(0, activeIndexMap.get(card.key) || 0), Math.max(0, list.length - 1));

    const chipsHtml = list.length > 1
      ? `<div class="moss-hud-wire-chips" role="group" aria-label="${escapeHtml(t('hud.wire_title'))}">
          ${list.map((item, i) => `<button class="moss-hud-ctrl" type="button" data-wire-idx="${i}" aria-pressed="${String(i === startIdx)}">${escapeHtml(entryTitle(item, isZh))}</button>`).join('')}
        </div>`
      : '';

    body.innerHTML = `
      ${chipsHtml}
      <div class="moss-hud-wire-stage">
        <canvas class="moss-hud-wire-canvas" aria-label="${escapeHtml(t('hud.wire_title'))}"></canvas>
        <span class="moss-hud-wire-status fui-num" data-wire-status>${escapeHtml(t('hud.wire_loading'))}</span>
        <div class="moss-hud-wire-fallback" data-wire-fallback hidden></div>
      </div>
      <div class="moss-hud-wire-controls" role="toolbar" aria-label="${escapeHtml(t('hud.wire_title'))}">
        <button class="moss-hud-ctrl" type="button" data-wire-replay>${escapeHtml(t('hud.wire_replay'))}</button>
        <button class="moss-hud-ctrl" type="button" data-wire-scan aria-pressed="false">${escapeHtml(t('hud.wire_scan'))}</button>
        <button class="moss-hud-ctrl" type="button" data-wire-explode aria-pressed="false">${escapeHtml(t('hud.wire_explode'))}</button>
        <button class="moss-hud-ctrl" type="button" data-wire-spin aria-pressed="${String(!reducedMotion)}">${escapeHtml(t('hud.wire_spin'))}</button>
      </div>
      <p class="moss-hud-wire-readout" data-wire-readout></p>
      <div class="moss-hud-wire-parts" data-wire-parts hidden></div>`;

    const canvas = body.querySelector('.moss-hud-wire-canvas');
    const statusEl = body.querySelector('[data-wire-status]');
    const fallbackEl = body.querySelector('[data-wire-fallback]');
    const readoutEl = body.querySelector('[data-wire-readout]');
    const partsEl = body.querySelector('[data-wire-parts]');
    const replayBtn = body.querySelector('[data-wire-replay]');
    const scanBtn = body.querySelector('[data-wire-scan]');
    const explodeBtn = body.querySelector('[data-wire-explode]');
    const spinBtn = body.querySelector('[data-wire-spin]');

    let currentWire = null;
    let currentEntry = list[startIdx] || {};
    let currentParts = [];
    let scanning = false;
    let exploded = false;
    let spinning = !reducedMotion;
    let selectedPartId = null;

    function syncControlButtons() {
      scanBtn?.setAttribute('aria-pressed', String(scanning));
      explodeBtn?.setAttribute('aria-pressed', String(exploded));
      spinBtn?.setAttribute('aria-pressed', String(spinning));
    }

    function updateReadout() {
      if (!readoutEl) return;
      const partObj = selectedPartId ? currentParts.find((p) => p.id === selectedPartId) : null;
      const baseNote = [currentEntry?.film ? `[${currentEntry.film}]` : '', currentEntry?.note || currentEntry?.hit_title || t('hud.wire_hint')]
        .filter(Boolean).join(' · ');
      if (partObj) {
        const partName = (isZh ? (partObj.zh || partObj.en) : (partObj.en || partObj.zh)) || partObj.id;
        readoutEl.textContent = `${t('hud.wire_part_selected', { name: partName })} (${partObj.id})${currentEntry?.note ? ` · ${currentEntry.note}` : ''}`;
      } else {
        readoutEl.textContent = baseNote;
      }
    }

    function selectPart(partId, { toggle = false } = {}) {
      const next = !partId ? null : (toggle && selectedPartId === partId ? null : partId);
      selectedPartId = next;
      currentWire?.select?.(next);
      for (const btn of partsEl?.querySelectorAll('[data-wire-part]') || []) {
        btn.setAttribute('aria-pressed', String(btn.dataset.wirePart === next));
      }
      updateReadout();
    }

    function renderPartChips(parts) {
      currentParts = Array.isArray(parts) ? parts : [];
      if (!partsEl) return;
      if (!currentParts.length) {
        partsEl.hidden = true;
        partsEl.replaceChildren();
        return;
      }
      partsEl.hidden = false;
      partsEl.replaceChildren(...currentParts.map((p) => {
        const btn = doc.createElement('button');
        btn.type = 'button';
        btn.className = 'moss-hud-ctrl';
        btn.dataset.wirePart = p.id;
        btn.setAttribute('aria-pressed', 'false');
        btn.textContent = (isZh ? (p.zh || p.en) : (p.en || p.zh)) || p.id;
        btn.addEventListener('click', () => selectPart(p.id, { toggle: true }));
        return btn;
      }));
    }

    function showFallback(entry) {
      if (statusEl) statusEl.hidden = true;
      if (!fallbackEl) return;
      fallbackEl.hidden = false;
      const parts = Array.isArray(entry?.parts) ? entry.parts : [];
      const partsHtml = parts.length
        ? `<div class="moss-hud-wire-parts">${parts.map((p) => `<span class="fui-badge" data-state="info">${escapeHtml((isZh ? (p.zh || p.en) : (p.en || p.zh)) || p.id || String(p))}</span>`).join('')}</div>`
        : '';
      fallbackEl.innerHTML = `
        <span class="fui-badge" data-state="warn">${escapeHtml(t('hud.wire_fallback_title'))}</span>
        <strong class="moss-hud-card__title">${escapeHtml(entryTitle(entry, isZh))}</strong>
        <p class="moss-card__meta">${escapeHtml(t('hud.wire_fallback_reason', { id: entry?.id || 'UNKNOWN' }))}</p>
        ${entry?.note ? `<p class="moss-hud-summary">${escapeHtml(entry.note)}</p>` : ''}
        ${partsHtml}`;
    }

    async function mountIndex(idx) {
      destroyByKey(card.key);
      currentWire = null;
      activeIndexMap.set(card.key, idx);
      currentEntry = list[idx] || {};
      selectedPartId = null;
      scanning = false;
      exploded = false;
      spinning = !reducedMotion;
      syncControlButtons();

      const label = entryTitle(currentEntry, isZh);
      titleEl.textContent = label;
      for (const chip of body.querySelectorAll('[data-wire-idx]')) {
        chip.setAttribute('aria-pressed', String(Number(chip.dataset.wireIdx) === idx));
      }
      if (fallbackEl) { fallbackEl.hidden = true; fallbackEl.replaceChildren(); }
      if (statusEl) { statusEl.hidden = false; statusEl.textContent = t('hud.wire_loading'); }
      renderPartChips(currentEntry?.parts);
      updateReadout();

      if (canvas) activeCanvases.set(card.key, canvas);
      const token = (renderTokens.get(card.key) || 0) + 1;
      renderTokens.set(card.key, token);

      try {
        const { Wire, models, catalogue } = await loadWireModules();
        if (token !== renderTokens.get(card.key) || !canvas?.isConnected) return;
        const modelFactory = currentEntry?.id && typeof models?.[currentEntry.id] === 'function' ? models[currentEntry.id] : null;
        const ctx = canvas.getContext?.('2d');
        if (!Wire || !modelFactory || !ctx) {
          showFallback(currentEntry);
          return;
        }
        const catMeta = catalogue.find((c) => c.id === currentEntry.id) || {};
        const view = currentEntry.view || catMeta.view || {};
        const model = modelFactory();
        ensureFreezeSync();
        currentWire = new Wire(canvas, {
          model,
          yaw: Number.isFinite(view.yaw) ? view.yaw : -26,
          pitch: Number.isFinite(view.pitch) ? view.pitch : 18,
          zoom: Number.isFinite(view.zoom) ? view.zoom : 1.08,
          build: true,
          buildMs: 1800,
          buildOrder: currentEntry.buildOrder || catMeta.buildOrder || 'y',
          operating: !reducedMotion,
          spin: spinning,
          spinSpeed: 8,
          interactive: true,
          depth: true,
          onSelect: (partId) => selectPart(partId, { toggle: false }),
        });
        instances.set(card.key, { wire: currentWire, canvas });
        if (statusEl) statusEl.hidden = true;
        renderPartChips(model.parts?.length ? model.parts : currentEntry?.parts);
        updateReadout();
      } catch {
        if (token !== renderTokens.get(card.key) || !canvas?.isConnected) return;
        showFallback(currentEntry);
      }
    }

    for (const chip of body.querySelectorAll('[data-wire-idx]')) {
      chip.addEventListener('click', () => { void mountIndex(Number(chip.dataset.wireIdx)); });
    }
    replayBtn?.addEventListener('click', () => {
      if (!currentWire) return;
      exploded = false;
      scanning = false;
      currentWire.setExplode(0);
      currentWire.replayBuild();
      currentWire.setOperating(!reducedMotion);
      currentWire.setSpin(spinning);
      syncControlButtons();
    });
    scanBtn?.addEventListener('click', () => {
      if (!currentWire) return;
      scanning = !scanning;
      if (scanning) currentWire.playInspection('scan', { from: 0.08, to: 0.92, duration: 3000 });
      else currentWire.setInspection('off', 0);
      syncControlButtons();
    });
    explodeBtn?.addEventListener('click', () => {
      if (!currentWire) return;
      exploded = !exploded;
      currentWire.setExplode(exploded ? 0.65 : 0);
      syncControlButtons();
    });
    spinBtn?.addEventListener('click', () => {
      if (!currentWire) return;
      spinning = !spinning;
      currentWire.setSpin(spinning);
      syncControlButtons();
    });

    void mountIndex(startIdx);
  }

  return {
    populateWireframeCard,
    destroyByKey,
    destroyAll,
  };
}
