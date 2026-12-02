/**
 * MOSS 550W Pre-Flight 7-Subsystem Readiness Matrix (#brain-readiness-matrix).
 *
 * Pure factory-injected DOM controller — zero bare DOM queries.
 * Strict 1px #010305 Wandering Earth FUI tiles for:
 *   llm, voice, smart_turn, realtime_live, affect, memory_cognition, desktop_shell.
 */
import { escapeHtml as esc } from '../hud/utils.js';
import { t } from '../i18n.js';

const VALID_STATES = new Set(['ok', 'data', 'warn', 'crit']);

function normalizeState(raw) {
  const s = String(raw || '').trim().toLowerCase();
  return VALID_STATES.has(s) ? s : 'data';
}

function resolveSubTitle(id) {
  const clean = String(id || '').trim();
  if (!clean) return '—';
  const key = `readiness.sub_${clean}`;
  const label = t(key);
  return label && label !== key ? label : clean.toUpperCase();
}

export function createReadinessMatrixView({
  containerEl,
  gridEl,
  scoreEl,
  refreshBtn,
  onRefresh,
} = {}) {
  const doc = containerEl?.ownerDocument || gridEl?.ownerDocument || scoreEl?.ownerDocument || null;
  let latestData = null;
  let destroyed = false;

  function renderEmpty() {
    if (containerEl?.dataset) containerEl.dataset.state = 'idle';
    if (scoreEl) {
      if (scoreEl.dataset) scoreEl.dataset.state = 'idle';
      scoreEl.textContent = '—';
    }
    if (!gridEl) return;
    if (doc?.createElement) {
      const p = doc.createElement('p');
      p.className = 'moss-card__meta';
      p.textContent = t('readiness.empty');
      gridEl.replaceChildren(p);
    } else {
      gridEl.textContent = t('readiness.empty');
    }
  }

  function render(data) {
    latestData = data && typeof data === 'object' ? data : null;
    const subs = Array.isArray(latestData?.subsystems) ? latestData.subsystems : [];
    if (!latestData || !subs.length) {
      renderEmpty();
      return;
    }

    const status = latestData.status === 'nominal' ? 'nominal' : 'degraded';
    const rawScore = Number(latestData.score);
    const score = Number.isFinite(rawScore) ? Math.max(0, Math.min(100, Math.round(rawScore))) : 0;
    const readyCount = Number.isFinite(Number(latestData.ready_count))
      ? Number(latestData.ready_count)
      : subs.filter((s) => s?.state === 'ok' || s?.state === 'data').length;
    const totalCount = Number.isFinite(Number(latestData.total_count))
      ? Number(latestData.total_count)
      : subs.length;

    if (containerEl?.dataset) containerEl.dataset.state = status;
    if (scoreEl) {
      if (scoreEl.dataset) scoreEl.dataset.state = status === 'nominal' ? 'ok' : 'warn';
      const statusText = t(status === 'nominal' ? 'readiness.nominal' : 'readiness.degraded');
      scoreEl.textContent = `${score}% · ${readyCount}/${totalCount} · ${statusText}`;
    }

    if (!gridEl) return;
    if (!doc?.createElement) {
      gridEl.textContent = subs.map((item) => `${resolveSubTitle(item?.id)}: ${item?.badge || item?.state || ''}`).join(' | ');
      return;
    }

    const tiles = subs.map((item) => {
      const subId = String(item?.id || '').trim();
      const state = normalizeState(item?.state);
      const badge = String(item?.badge || state.toUpperCase()).trim();
      const detail = String(item?.detail || '—').trim();
      const title = resolveSubTitle(subId);

      const tile = doc.createElement('div');
      tile.className = 'moss-readiness-tile';
      tile.dataset.subId = subId;
      tile.dataset.state = state;
      tile.innerHTML = `<div class="moss-readiness-tile__head"><span class="moss-readiness-tile__title">${esc(title)}</span>`
        + `<span class="fui-badge fui-num" data-state="${esc(state)}">${esc(badge)}</span></div>`
        + `<span class="moss-readiness-tile__detail fui-num" title="${esc(detail)}">${esc(detail)}</span>`;
      return tile;
    });

    gridEl.replaceChildren(...tiles);
  }

  function onRefreshClick() {
    if (destroyed || typeof onRefresh !== 'function') return;
    if (refreshBtn) refreshBtn.disabled = true;
    Promise.resolve(onRefresh()).finally(() => {
      if (refreshBtn && !destroyed) refreshBtn.disabled = false;
    });
  }

  refreshBtn?.addEventListener('click', onRefreshClick);
  renderEmpty();

  return {
    render,
    refreshI18n() {
      render(latestData);
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      refreshBtn?.removeEventListener('click', onRefreshClick);
    },
  };
}
