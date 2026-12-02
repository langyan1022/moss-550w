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

const VOX_ROUTE_TAGS = {
  auto: 'VOX:AUTO',
  omnivoice: 'VOX:OMNI',
  streaming_local: 'VOX:STRM',
  cloud_tts: 'VOX:CLD',
};

function normalizeVoiceTelemetry(raw) {
  if (!raw || typeof raw !== 'object') {
    return {
      active: false,
      speaking: false,
      listening: false,
      live: false,
      paused: false,
      backchannel: false,
      bargeIn: false,
      phase: 'idle',
      epoch: 0,
      queueCount: 0,
      emotion: null,
      backend: 'omnivoice',
      smartTurnReady: false,
      realtimeAvailable: false,
      realtimeModel: '',
    };
  }
  const speaking = Boolean(raw.speaking);
  const listening = Boolean(raw.listening);
  const live = Boolean(raw.live);
  const paused = Boolean(raw.paused || raw.phase === 'paused');
  const backchannel = !paused && Boolean(raw.backchannel || raw.phase === 'backchannel');
  const bargeIn = Boolean(raw.bargeIn || raw.phase === 'barge_in');
  const queueCount = Number.isFinite(Number(raw.queueCount)) ? Math.max(0, Math.round(Number(raw.queueCount))) : 0;
  const epoch = Number.isFinite(Number(raw.epoch)) ? Math.max(0, Math.round(Number(raw.epoch))) : 0;
  const backend = String(raw.backend || 'omnivoice').trim().toLowerCase() || 'omnivoice';
  const rawEmo = raw.emotion && typeof raw.emotion === 'object' ? raw.emotion : null;
  const emoId = String(rawEmo?.id || (typeof raw.emotion === 'string' ? raw.emotion : '') || '').trim().toLowerCase();
  const emotion = emoId ? {
    id: emoId,
    label_zh: String(rawEmo?.label_zh || '').trim(),
    label_en: String(rawEmo?.label_en || '').trim(),
    state: String(rawEmo?.state || 'data').trim().toLowerCase() || 'data',
  } : null;
  const active = Boolean(speaking || listening || live || paused || backchannel || bargeIn || queueCount > 0);
  let phase = 'idle';
  if (active) {
    if (live) phase = speaking ? 'speaking' : 'live';
    else if (paused) phase = 'paused';
    else if (backchannel) phase = 'backchannel';
    else if (bargeIn) phase = 'barge_in';
    else if (speaking) phase = 'speaking';
    else if (listening) phase = 'listening';
    else phase = 'queued';
  }
  return {
    active,
    speaking,
    listening,
    live,
    paused,
    backchannel,
    bargeIn,
    phase,
    epoch,
    queueCount,
    emotion,
    backend,
    smartTurnReady: Boolean(raw.smartTurnReady),
    realtimeAvailable: Boolean(raw.realtimeAvailable),
    realtimeModel: String(raw.realtimeModel || '').trim(),
  };
}

function formatVoiceRouteTag(vox) {
  if (vox.live) {
    const model = vox.realtimeModel;
    if (/qwen[-_a-z]*3\.0/i.test(model)) return 'LIVE · QWEN-3.0';
    return model ? `LIVE · ${model.toUpperCase().slice(0, 12)}` : 'LIVE · DUPLEX';
  }
  return VOX_ROUTE_TAGS[vox.backend] || `VOX:${vox.backend.toUpperCase().slice(0, 4)}`;
}

function voxPhaseText(vox) {
  const keyMap = {
    speaking: 'stage_ops.vox_phase_speaking',
    listening: 'stage_ops.vox_phase_listening',
    live: 'stage_ops.vox_phase_live',
    paused: 'stage_ops.vox_paused',
    backchannel: 'stage_ops.vox_phase_backchannel',
    barge_in: 'stage_ops.vox_phase_barge_in',
    queued: 'stage_ops.vox_phase_queued',
  };
  const label = t(keyMap[vox.phase] || 'stage_ops.vox_phase_speaking');
  return vox.epoch > 0 ? `${label} · EP#${vox.epoch}` : label;
}

export function createStageOpsHudController({
  containerEl,
  onCancelDelegated,
  onLocateTurn,
  onStopVoice,
  onToggleLive,
} = {}) {
  let latestOps = null;
  let latestVox = null;
  let thinkingActive = false;
  let lastSig = '';
  const cancellingIds = new Set();

  function render(force = false) {
    if (!containerEl) return;
    const ops = normalizeLiveOps(latestOps);
    const vox = normalizeVoiceTelemetry(latestVox);
    const hasTools = ops.active_tools.length > 0;
    const showTools = hasTools && !thinkingActive;
    const hasDelegations = ops.active_delegations.length > 0;
    const hasFailover = Boolean(ops.failover);
    const hasVox = Boolean(vox.live || vox.paused || vox.bargeIn || vox.listening || vox.backchannel || vox.queueCount > 0);
    const active = showTools || hasDelegations || hasFailover || hasVox;

    const sig = active ? `${getLocale()}|${thinkingActive ? 1 : 0}|${JSON.stringify(ops)}|${JSON.stringify(vox)}` : 'idle';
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

    const hasError = showTools && ops.active_tools.some((item) => item.status === 'error');
    const hasRunning = showTools && ops.active_tools.some((item) => item.status === 'running');
    containerEl.dataset.state = hasError
      ? 'crit'
      : (hasFailover || hasRunning || vox.bargeIn || vox.paused ? 'warn' : (hasVox && (vox.live || vox.speaking) ? 'ok' : 'data'));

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

    // 1.5 Live VOX / Full-Duplex Telemetry Strip
    if (hasVox) {
      const voxRow = document.createElement('div');
      voxRow.className = 'moss-ops-row moss-ops-vox';
      voxRow.dataset.voxPhase = vox.phase;

      const kicker = document.createElement('span');
      kicker.className = 'fui-label moss-ops-kicker';
      kicker.textContent = t('stage_ops.vox_kicker');

      const routeState = vox.live
        ? 'ok'
        : (vox.backend === 'auto' ? 'data' : (vox.backend === 'cloud_tts' ? 'intel' : 'ok'));
      const routeBadge = document.createElement('span');
      routeBadge.className = 'fui-badge fui-num moss-ops-vox__route';
      routeBadge.dataset.state = routeState;
      routeBadge.textContent = formatVoiceRouteTag(vox);

      const phaseState = vox.bargeIn || vox.paused
        ? 'warn'
        : (vox.backchannel ? 'data' : (vox.speaking || vox.live ? 'ok' : 'data'));
      const phaseEl = document.createElement('span');
      phaseEl.className = 'moss-ops-vox__phase fui-num';
      phaseEl.dataset.state = phaseState;
      phaseEl.textContent = voxPhaseText(vox);

      voxRow.append(kicker, routeBadge, phaseEl);

      if (vox.emotion?.id && vox.emotion.id !== 'calm') {
        const emoBadge = document.createElement('span');
        emoBadge.className = 'fui-badge fui-num moss-ops-emo';
        emoBadge.dataset.emotion = vox.emotion.id;
        emoBadge.dataset.state = vox.emotion.state || 'data';
        const emoKey = `emotion.${vox.emotion.id}`;
        const translated = t(emoKey);
        const fallback = getLocale().startsWith('zh')
          ? (vox.emotion.label_zh || vox.emotion.label_en || vox.emotion.id)
          : (vox.emotion.label_en || vox.emotion.label_zh || vox.emotion.id);
        emoBadge.textContent = translated !== emoKey ? translated : fallback;
        voxRow.append(emoBadge);
      }

      if (vox.queueCount > 0) {
        const qBadge = document.createElement('span');
        qBadge.className = 'fui-badge fui-num moss-ops-vox__queue';
        qBadge.dataset.state = 'data';
        qBadge.textContent = t('stage_ops.vox_queue', { n: vox.queueCount });
        voxRow.append(qBadge);
      }

      if (vox.smartTurnReady) {
        const stBadge = document.createElement('span');
        stBadge.className = 'fui-badge fui-num moss-ops-vox__st';
        stBadge.dataset.state = 'ok';
        stBadge.title = t('stage_ops.vox_smartturn_title');
        stBadge.textContent = t('stage_ops.vox_smartturn');
        voxRow.append(stBadge);
      }

      if (vox.speaking || vox.realtimeAvailable || vox.live) {
        const actions = document.createElement('span');
        actions.className = 'moss-ops-vox__actions';
        if (vox.speaking) {
          const stopBtn = document.createElement('button');
          stopBtn.type = 'button';
          stopBtn.className = 'fui-btn moss-ops-vox-btn moss-ops-vox-stop';
          stopBtn.dataset.state = 'crit';
          stopBtn.dataset.stageVoxStop = 'true';
          stopBtn.textContent = t('stage_ops.vox_stop');
          stopBtn.title = t('stage_ops.vox_stop_title');
          stopBtn.addEventListener('click', () => onStopVoice?.());
          actions.append(stopBtn);
        }
        if (vox.realtimeAvailable || vox.live) {
          const liveBtn = document.createElement('button');
          liveBtn.type = 'button';
          liveBtn.className = 'fui-btn moss-ops-vox-btn moss-ops-vox-live';
          liveBtn.dataset.stageVoxLive = 'true';
          liveBtn.dataset.state = vox.live ? 'ok' : 'data';
          liveBtn.setAttribute('aria-pressed', String(vox.live));
          liveBtn.textContent = t(vox.live ? 'voice.live_on' : 'voice.live_btn');
          liveBtn.addEventListener('click', () => onToggleLive?.());
          actions.append(liveBtn);
        }
        voxRow.append(actions);
      }

      frag.append(voxRow);
    }

    // 2. Live Tool Pipeline Capsules
    if (showTools) {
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

  function update(liveOps, opts) {
    latestOps = liveOps && typeof liveOps === 'object' ? liveOps : null;
    if (opts && typeof opts.thinkingActive === 'boolean') thinkingActive = opts.thinkingActive;
    render(false);
  }

  function setThinkingActive(active) {
    const next = Boolean(active);
    if (next === thinkingActive) return;
    thinkingActive = next;
    render(false);
  }

  function setVoiceTelemetry(vox) {
    latestVox = vox && typeof vox === 'object' ? vox : null;
    render(false);
  }

  function refreshI18n() {
    render(true);
  }

  return {
    update,
    setThinkingActive,
    setVoiceTelemetry,
    refreshI18n,
  };
}
