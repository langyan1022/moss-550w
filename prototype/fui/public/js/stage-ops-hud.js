/**
 * 3D Stage Live Neural Telemetry & Concurrent Delegation Radar HUD (#stage-ops-hud).
 *
 * Strictly factory-injected DOM & callbacks — zero bare DOM queries.
 * Completely hidden while idle so the 3D 550W viewport stays unobstructed.
 */
import { escapeHtml } from './hud/utils.js';
import { getLocale, t } from './i18n.js';
import { delegatedKindMeta } from './weather-submission.js';

function normalizeLiveOps(raw) {
  if (!raw || typeof raw !== 'object') {
    return { active_tools: [], active_delegations: [], delegation_limit: 4, failover: null };
  }
  const active_tools = Array.isArray(raw.active_tools)
    ? raw.active_tools
      .filter((item) => item && typeof item === 'object' && (item.name || item.label))
      .slice(0, 8)
      .map((item) => ({
        name: String(item.name || '').trim(),
        label: String(item.label || item.name || '').trim(),
        status: String(item.status || 'ok').toLowerCase(),
        ms: Number.isFinite(Number(item.ms)) ? Math.max(0, Math.round(Number(item.ms))) : null,
      }))
    : [];
  const active_delegations = Array.isArray(raw.active_delegations)
    ? raw.active_delegations
      .filter((item) => item && typeof item === 'object' && item.turn_id)
      .slice(0, 6)
      .map((item) => ({
        turn_id: String(item.turn_id),
        chat_id: item.chat_id ? String(item.chat_id) : '',
        kind: String(item.kind || 'web_search'),
        label: String(item.label || '').trim(),
      }))
    : [];
  const rawLimit = Number(raw.delegation_limit);
  const delegation_limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.round(rawLimit) : 4;
  const fo = raw.failover && typeof raw.failover === 'object' ? raw.failover : null;
  const failover = fo && (fo.to || fo.from || fo.reason)
    ? {
        from: String(fo.from || '').trim(),
        to: String(fo.to || '').trim(),
        model: String(fo.model || '').trim(),
        reason: String(fo.reason || '').trim(),
      }
    : null;
  return { active_tools, active_delegations, delegation_limit, failover };
}

function toolStateAttr(status) {
  if (status === 'running') return 'warn';
  if (status === 'error') return 'crit';
  return 'ok';
}

function toolStatusReadout(tool) {
  if (tool.status === 'running') return t('stage_ops.tool_running');
  if (tool.status === 'error') return t('stage_ops.tool_error');
  return tool.ms !== null ? `${t('stage_ops.tool_ok')} ${tool.ms}ms` : t('stage_ops.tool_ok');
}

export function createStageOpsHudController({
  containerEl,
  onCancelDelegated,
  onLocateTurn,
} = {}) {
  let latestOps = null;
  let lastSig = '';
  const cancellingIds = new Set();

  function render(force = false) {
    if (!containerEl) return;
    const ops = normalizeLiveOps(latestOps);
    const hasTools = ops.active_tools.length > 0;
    const hasDelegations = ops.active_delegations.length > 0;
    const hasFailover = Boolean(ops.failover);
    const active = hasTools || hasDelegations || hasFailover;

    const sig = active ? `${getLocale()}|${JSON.stringify(ops)}` : 'idle';
    if (!force && sig === lastSig) return;
    lastSig = sig;

    if (!active) {
      containerEl.hidden = true;
      containerEl.replaceChildren();
      containerEl.removeAttribute('data-state');
      cancellingIds.clear();
      return;
    }

    const activeTurnIds = new Set(ops.active_delegations.map((d) => d.turn_id));
    for (const id of [...cancellingIds]) {
      if (!activeTurnIds.has(id)) cancellingIds.delete(id);
    }

    const hasError = ops.active_tools.some((item) => item.status === 'error');
    const hasRunning = ops.active_tools.some((item) => item.status === 'running');
    containerEl.dataset.state = hasError ? 'crit' : (hasFailover || hasRunning ? 'warn' : 'data');

    const frag = document.createDocumentFragment();

    // 1. Model Failover Alert Strip
    if (hasFailover) {
      const fo = ops.failover;
      const bar = document.createElement('div');
      bar.className = 'moss-ops-row moss-ops-failover';
      bar.dataset.state = 'warn';
      const fromCode = (fo.from || 'PRIMARY').toUpperCase();
      const toCode = (fo.to || 'BACKUP').toUpperCase();
      const routeText = t('stage_ops.failover_route', { from: fromCode, to: toCode });
      const detail = [fo.model, fo.reason].filter(Boolean).join(' · ');
      bar.innerHTML = `<span class="fui-badge fui-badge--solid" data-state="warn">${escapeHtml(t('stage_ops.failover_badge'))}</span>`
        + `<span class="moss-ops-failover__route fui-num">${escapeHtml(routeText)}</span>`
        + (detail ? `<span class="moss-ops-failover__detail" title="${escapeHtml(detail)}">${escapeHtml(detail)}</span>` : '');
      frag.append(bar);
    }

    // 2. Live Tool Pipeline Capsules
    if (hasTools) {
      const row = document.createElement('div');
      row.className = 'moss-ops-row moss-ops-tools';
      const kicker = document.createElement('span');
      kicker.className = 'fui-label moss-ops-kicker';
      kicker.textContent = t('stage_ops.tools_label');
      row.append(kicker);

      const list = document.createElement('ul');
      list.className = 'moss-ops-pills';
      for (const tool of ops.active_tools) {
        const st = toolStateAttr(tool.status);
        const li = document.createElement('li');
        li.className = 'moss-ops-pill';
        li.dataset.state = st;
        li.dataset.toolStatus = tool.status;
        li.innerHTML = `<i class="moss-ops-dot" aria-hidden="true"></i>`
          + `<span class="moss-ops-pill__name">${escapeHtml(tool.label || tool.name)}</span>`
          + `<span class="moss-ops-pill__stat fui-num">${escapeHtml(toolStatusReadout(tool))}</span>`;
        list.append(li);
      }
      row.append(list);
      frag.append(row);
    }

    // 3. Concurrent Async Delegation Radar (N/4 ACTIVE + 1-click Cancel)
    if (hasDelegations) {
      const row = document.createElement('div');
      row.className = 'moss-ops-row moss-ops-radar';

      const head = document.createElement('div');
      head.className = 'moss-ops-radar__head';
      head.innerHTML = `<span class="fui-label moss-ops-kicker">${escapeHtml(t('stage_ops.delegations_label'))}</span>`
        + `<span class="fui-badge fui-num" data-state="${ops.active_delegations.length >= ops.delegation_limit ? 'warn' : 'data'}">`
        + `${escapeHtml(t('stage_ops.delegation_active', { active: ops.active_delegations.length, limit: ops.delegation_limit }))}</span>`;
      row.append(head);

      const list = document.createElement('ul');
      list.className = 'moss-ops-deleg-list';
      for (const item of ops.active_delegations) {
        const meta = delegatedKindMeta(item.kind);
        const li = document.createElement('li');
        li.className = 'moss-ops-deleg';
        li.dataset.delegatedKind = item.kind;
        li.dataset.state = meta.state;

        const badge = document.createElement('span');
        badge.className = 'fui-badge';
        badge.dataset.state = meta.state;
        badge.textContent = meta.code;

        const labelBtn = document.createElement('button');
        labelBtn.type = 'button';
        labelBtn.className = 'moss-ops-deleg__label';
        labelBtn.textContent = item.label || meta.code;
        labelBtn.title = item.label || meta.code;
        labelBtn.addEventListener('click', () => onLocateTurn?.(item.turn_id, item.chat_id));

        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'fui-btn moss-ops-cancel';
        cancelBtn.dataset.cancelStageDelegated = item.turn_id;
        cancelBtn.textContent = t('stage_ops.cancel');
        cancelBtn.setAttribute('aria-label', t(meta.cancelKey));
        cancelBtn.disabled = cancellingIds.has(item.turn_id);
        cancelBtn.addEventListener('click', async () => {
          if (cancellingIds.has(item.turn_id)) return;
          cancellingIds.add(item.turn_id);
          cancelBtn.disabled = true;
          const syntheticTurn = {
            id: item.turn_id,
            chat_id: item.chat_id,
            delegated_job: { kind: item.kind, label: item.label, status: 'pending' },
            ...(item.kind === 'weather' ? { weather_job: { status: 'pending', label: item.label } } : {}),
          };
          try {
            await onCancelDelegated?.(syntheticTurn);
          } catch {
            cancellingIds.delete(item.turn_id);
            if (cancelBtn.isConnected) cancelBtn.disabled = false;
          }
        });

        li.append(badge, labelBtn, cancelBtn);
        list.append(li);
      }
      row.append(list);
      frag.append(row);
    }

    containerEl.replaceChildren(frag);
    containerEl.hidden = false;
  }

  function update(liveOps) {
    latestOps = liveOps && typeof liveOps === 'object' ? liveOps : null;
    render(false);
  }

  function refreshI18n() {
    render(true);
  }

  return {
    update,
    refreshI18n,
  };
}
