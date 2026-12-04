/**
 * MOSS Brain Control Deck (#dlg-brain) + Proactive Pulse Toast + Jobs/MCP Orchestration.
 * Safe declarative generative FUI widget renderer lives in ./brain/gen-widget.js and is re-exported here.
 * RSI/SAG/WorldModel/IoT sub-view lives in ./brain/soul-memory-view.js; Trace/Pulse sub-view in ./brain/trace-pulse-view.js.
 */
import { onLocaleChange, t } from './i18n.js';
import { apiJson, sagApi } from './api.js';
import { escapeHtml as esc } from './hud/utils.js';
import { createSoulMemoryView } from './brain/soul-memory-view.js';
import { createSagSourcesView } from './brain/sag-sources-view.js';
import { createTracePulseView } from './brain/trace-pulse-view.js';
import { createNeuralVisualizer } from './brain/neural-visualizer.js';
import { createEmotionArcView } from './brain/emotion-arc-view.js';
import { createReadinessMatrixView } from './brain/readiness-matrix-view.js';
import { createV11AutonomyView } from './brain/v11-autonomy-view.js';
import { createBrainOrchestrationView } from './brain/orchestration-view.js';
export { renderGenerativeWidget } from './brain/gen-widget.js';

/* ── Brain Control Deck Controller (#dlg-brain) + Proactive Toast ── */
function extractNeuralFragments(overview, soul) {
  const fragments = [];
  const add = (kind, id, label, detail) => {
    const cleanLabel = String(label || '').trim();
    if (cleanLabel) fragments.push({ id: String(id), kind, label: cleanLabel.slice(0, 42), detail: String(detail || cleanLabel).trim().slice(0, 140), hit: false });
  };
  for (const item of (soul?.memories || []).slice(0, 6)) {
    add('soul', `soul-memory:${item.id}`, item.topic || item.text?.slice(0, 30), item.text);
  }
  for (const item of (soul?.profile || []).slice(0, 4)) {
    add('soul', `soul-profile:${item.key}`, item.key, `${item.key}=${item.value}`);
  }
  for (const item of (soul?.beliefs || []).filter((belief) => belief.status === 'active').slice(0, 3)) {
    add('soul', `soul-belief:${item.id}`, item.key || item.statement?.slice(0, 30), item.statement);
  }
  for (const item of (overview?.sag?.top_entities || []).slice(0, 5)) {
    add('sag', `sag-entity:${item.name}`, item.name, `${item.kind || 'CONCEPT'} · ${item.degree || 0} edges`);
  }
  for (const item of (overview?.sag?.recent_events || []).slice(0, 3)) {
    add('sag', `sag-event:${item.id}`, item.title, item.source || 'KNOWLEDGE EVENT');
  }
  for (const item of (overview?.rsi?.lessons || []).slice(0, 7)) {
    add('rsi', `rsi:${item.id}`, item.trigger || item.scope || `RULE ${item.id}`, item.rule);
  }
  return fragments.slice(0, 28);
}

export function createBrainDeckController({
  getMode,
  isPaused,
  onSendPrompt,
  onSpeakBriefing,
  onAddLog,
  onMemoryFragments,
}) {
  const dlg = document.getElementById('dlg-brain');
  const openBtn = document.getElementById('strip-brain-btn');
  const openBadge = document.getElementById('strip-brain-badge');
  const tabs = [...document.querySelectorAll('[data-brain-tab]')];
  const panes = [...document.querySelectorAll('[data-brain-pane]')];

  // Telemetry summary outputs
  const kpiRsi = document.getElementById('brain-kpi-rsi');
  const kpiSag = document.getElementById('brain-kpi-sag');
  const kpiPulse = document.getElementById('brain-kpi-pulse');
  const kpiDream = document.getElementById('brain-kpi-dream');

  // Trace & Pulse sub-view elements
  const tracesRefreshBtn = document.getElementById('brain-traces-refresh');
  const soulAuditEl = document.getElementById('brain-soul-audit');
  const tracesListEl = document.getElementById('brain-traces-list');

  // Pulse & Dream tab elements
  const pulseEnableEl = document.getElementById('brain-pulse-enabled');
  const pulseDndEl = document.getElementById('brain-pulse-dnd');
  const pulseAutoQuietEl = document.getElementById('brain-pulse-auto-quiet');
  const pulseCritBypassEl = document.getElementById('brain-pulse-crit-bypass');
  const pulseMutedKindsEl = document.getElementById('brain-pulse-muted-kinds');
  const pulseQuietStartEl = document.getElementById('brain-pulse-quiet-start');
  const pulseQuietEndEl = document.getElementById('brain-pulse-quiet-end');
  const pulseQuietSaveBtn = document.getElementById('brain-pulse-quiet-save');
  const briefingBtn = document.getElementById('brain-briefing-btn');
  const briefingBox = document.getElementById('brain-briefing-box');
  const pulseDigestCountEl = document.getElementById('brain-pulse-digest-count');
  const pulseDigestDeliverBtn = document.getElementById('brain-pulse-digest-deliver');
  const pulseDigestClearBtn = document.getElementById('brain-pulse-digest-clear');
  const pulseDigestStatusEl = document.getElementById('brain-pulse-digest-status');
  const pulseDigestListEl = document.getElementById('brain-pulse-digest-list');
  const pulseBanditResetBtn = document.getElementById('brain-pulse-bandit-reset');
  const pulseBanditStatusEl = document.getElementById('brain-pulse-bandit-status');
  const pulseBanditGridEl = document.getElementById('brain-pulse-bandit-grid');
  const pulseBanditEl = document.getElementById('brain-pulse-bandit');
  const pulseAlertsEl = document.getElementById('brain-pulse-alerts');

  // Proactive Toast Strip on main console
  const toastEl = document.getElementById('pulse-toast');
  const toastBadge = document.getElementById('pulse-toast-badge');
  const toastTitle = document.getElementById('pulse-toast-title');
  const toastBody = document.getElementById('pulse-toast-body');
  const toastDismissBtn = document.getElementById('pulse-toast-dismiss');
  const toastOpenBtn = document.getElementById('pulse-toast-open');

  let activeAlertId = null;
  let activeTab = 'rsi';

  function makeRow(html, ...tail) {
    const li = document.createElement('li');
    li.className = 'moss-modal-row';
    li.innerHTML = html;
    if (tail.length) li.append(...tail);
    return li;
  }

  function makeActionBtn(label, handler, { primary = false, logSrc = '', onErr = null, reenableOnSuccess = false } = {}) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = primary ? 'fui-btn fui-btn--primary' : 'fui-btn';
    btn.textContent = label;
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        await handler(btn);
        if (reenableOnSuccess) btn.disabled = false;
      } catch (err) {
        if (onErr) onErr(err);
        else if (logSrc) onAddLog?.({ time: Date.now(), source: logSrc, text: err.message, level: 'warn' });
        btn.disabled = false;
      }
    });
    return btn;
  }

  function bindSubmit(form, handler) {
    form?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const submitBtn = form.querySelector('button[type="submit"]');
      if (submitBtn) submitBtn.disabled = true;
      try {
        await handler();
      } finally {
        if (submitBtn) submitBtn.disabled = false;
      }
    });
  }

  const sagSourcesView = createSagSourcesView({
    dom: {
      root: document.getElementById('brain-sag-sources-box'),
      badge: document.getElementById('brain-sag-bge-badge'),
      syncAll: document.getElementById('brain-sag-sync-all'),
      reindex: document.getElementById('brain-sag-reindex'),
      folderInput: document.getElementById('brain-sag-folder-input'),
      folderAdd: document.getElementById('brain-sag-folder-add'),
      urlInput: document.getElementById('brain-sag-url-input'),
      urlClip: document.getElementById('brain-sag-url-clip'),
      status: document.getElementById('brain-sag-sources-status'),
      retry: document.getElementById('brain-sag-sources-retry'),
      list: document.getElementById('brain-sag-folders-list'),
    },
    api: sagApi,
    isLive: () => getMode?.() === 'live' && document.body.dataset.authRole !== 'C',
    onChanged: refresh,
  });

  const soulMemoryView = createSoulMemoryView({
    dom: {
      rsiRunBtn: document.getElementById('brain-rsi-run'),
      rsiEvalBtn: document.getElementById('brain-rsi-eval-btn'),
      rsiStatusEl: document.getElementById('brain-rsi-status'),
      rsiListEl: document.getElementById('brain-rsi-list'),
      rsiCyclesEl: document.getElementById('brain-rsi-cycles'),
      telemetrySummaryEl: document.getElementById('brain-telemetry-summary'),
      providerHealthEl: document.getElementById('brain-provider-health'),
      sagMetaEl: document.getElementById('brain-sag-meta'),
      sagEntitiesEl: document.getElementById('brain-sag-entities'),
      sagSearchForm: document.getElementById('brain-sag-search-form'),
      sagSearchInput: document.getElementById('brain-sag-search-input'),
      sagIncludeStaleEl: document.getElementById('brain-sag-include-stale'),
      sagSearchResult: document.getElementById('brain-sag-search-result'),
      sagIngestForm: document.getElementById('brain-sag-ingest-form'),
      sagTitleInput: document.getElementById('brain-sag-title'),
      sagContentInput: document.getElementById('brain-sag-content'),
      sagFileInput: document.getElementById('brain-sag-file'),
      sagIngestMsg: document.getElementById('brain-sag-ingest-msg'),
      sagInvalidateForm: document.getElementById('brain-sag-invalidate-form'),
      sagInvalidateIdEl: document.getElementById('brain-sag-invalidate-id'),
      sagInvalidateByEl: document.getElementById('brain-sag-invalidate-by'),
      sagInvalidateMsgEl: document.getElementById('brain-sag-invalidate-msg'),
      dreamBtn: document.getElementById('brain-dream-btn'),
      worldModelBox: document.getElementById('brain-world-model'),
      haForm: document.getElementById('brain-ha-form'),
      haUrlEl: document.getElementById('brain-ha-url'),
      haTokenEl: document.getElementById('brain-ha-token'),
      haModeEl: document.getElementById('brain-ha-mode'),
      haEnabledEl: document.getElementById('brain-ha-enabled'),
      haMsgEl: document.getElementById('brain-ha-msg'),
      haRefreshBtn: document.getElementById('brain-ha-refresh'),
      haDiscoverBtn: document.getElementById('brain-ha-mcp-discover'),
      haDevicesEl: document.getElementById('brain-ha-devices'),
      hwModeButtons: [...document.querySelectorAll('[data-hw-mode]')],
      hwGestureButtons: [...document.querySelectorAll('[data-hw-gesture]')],
      hwYawEl: document.getElementById('brain-hw-yaw'),
      hwPitchEl: document.getElementById('brain-hw-pitch'),
      hwStatusEl: document.getElementById('brain-hw-status'),
      hwSensorsEl: document.getElementById('brain-hw-sensors'),
      iotActionsEl: document.getElementById('brain-iot-actions'),
      mobileLinkEl: document.getElementById('brain-mobile-link'),
      camSagBtn: document.getElementById('rail-cam-sag'),
      camVideo: document.getElementById('rail-cam-video'),
    },
    apiJson,
    makeRow,
    makeActionBtn,
    bindSubmit,
    onRefresh: refresh,
    onOverview: renderOverview,
    onLog: onAddLog,
    isLive: () => getMode?.() === 'live',
    isVisitor: () => document.body.dataset.authRole === 'C',
    isIotTabOpen: () => Boolean(dlg?.open && activeTab === 'iot'),
  });

  const neuralViz = createNeuralVisualizer({
    containerEl: document.getElementById('brain-neural-deck'),
    canvasEl: document.getElementById('brain-neural-canvas'),
    replayBtn: document.getElementById('brain-neural-replay'),
    styleBtn: document.getElementById('brain-neural-style'),
    metaEl: document.getElementById('brain-neural-meta'),
    stageBarEl: document.getElementById('brain-neural-stages'),
  });
  const emotionArcView = createEmotionArcView({
    containerEl: document.getElementById('brain-emotion-arc'),
    canvasEl: document.getElementById('brain-emotion-arc-canvas'),
    metaEl: document.getElementById('brain-emotion-arc-meta'),
    summaryEl: document.getElementById('brain-emotion-arc-summary'),
    onSelectTurn: (turnId, point) => {
      if (!turnId) return;
      if (tracePulseView.selectTurnById(turnId, { replay: true })) return;
      neuralViz.selectTrace(point ? {
        turnId: point.turn_id, createdAt: point.created_at, userPreview: '',
        route: 'history', model: '', replyMs: null,
        tools: [], soulHits: [], sagHits: [], rsiApplied: [], rsiSuppressed: [],
        emotion: point,
        stages: { perceive: true, memory: false, route: true, tools: false, synthesize: true, affect: true },
      } : null, { replay: true });
    },
  });
  const syncNeuralViz = () => {
    const isRsi = Boolean(dlg?.open && activeTab === 'rsi');
    neuralViz.setVisible(isRsi);
    if (isRsi) emotionArcView.refreshI18n();
  };
  const readinessView = createReadinessMatrixView({
    containerEl: document.getElementById('brain-readiness-matrix'),
    gridEl: document.getElementById('brain-readiness-grid'),
    scoreEl: document.getElementById('brain-readiness-score'),
    refreshBtn: document.getElementById('brain-readiness-refresh'),
    onRefresh: () => refreshReadiness(),
  });
  const isAdmin = () => getMode?.() === 'live' && document.body?.dataset?.authRole === 'CS';
  const autonomyView = createV11AutonomyView({ root: dlg, apiJson, isAdmin, t, onSkillApproved: () => void refresh() });

  function setTab(name) {
    activeTab = name || 'rsi';
    for (const tab of tabs) tab.setAttribute('aria-selected', String(tab.dataset.brainTab === activeTab));
    for (const pane of panes) pane.hidden = pane.dataset.brainPane !== activeTab;
    soulMemoryView.syncHwStream();
    syncNeuralViz();
    if (activeTab === 'sag') void sagSourcesView.refresh();
    if (dlg?.open) void autonomyView.refresh(activeTab);
  }
  for (const tab of tabs) {
    tab.addEventListener('click', () => setTab(tab.dataset.brainTab));
  }
  dlg?.addEventListener('close', () => {
    soulMemoryView.closeHwStream();
    neuralViz.setVisible(false);
  });
  window.addEventListener('pagehide', () => {
    soulMemoryView.closeHwStream();
    neuralViz.setVisible(false);
  });

  function renderOverview(data, soulSnapshot = null) {
    if (!data) return;
    const fragments = extractNeuralFragments(data, soulSnapshot);
    neuralViz.setMemoryFragments(fragments);
    onMemoryFragments?.(fragments);
    const rsi = data.rsi || {};
    const sag = data.sag || {};
    const pulse = data.pulse || {};
    const wm = data.world_model;

    if (kpiRsi) kpiRsi.textContent = `${rsi.active_count ?? 0} / DPO ${rsi.dpo_export_count ?? 0}`;
    if (kpiSag) kpiSag.textContent = `${sag.event_count ?? 0} · ${sag.entity_count ?? 0}E · ${sag.edge_count ?? 0}H`;
    if (kpiPulse) kpiPulse.textContent = pulse.config?.dnd ? t('brain.pulse_dnd') : (pulse.config?.enabled ? t('brain.pulse_on') : t('brain.pulse_off'));
    if (kpiDream) kpiDream.textContent = wm ? `GEN #${wm.generation_id}` : 'STANDBY';

    const activeAlerts = (pulse.alerts || []).filter((a) => !a.dismissed);
    if (openBadge) {
      openBadge.hidden = activeAlerts.length === 0;
      openBadge.textContent = String(activeAlerts.length);
    }
    const latest = activeAlerts[0];
    if (toastEl && latest && latest.id !== activeAlertId) {
      activeAlertId = latest.id;
      toastEl.hidden = false;
      toastEl.dataset.state = latest.level || 'info';
      if (toastBadge) {
        toastBadge.dataset.state = latest.level || 'info';
        toastBadge.textContent = latest.kind?.toUpperCase() || 'PULSE';
      }
      if (toastTitle) toastTitle.textContent = latest.title || '';
      if (toastBody) toastBody.textContent = latest.body || '';
    } else if (toastEl && !latest) {
      toastEl.hidden = true;
      activeAlertId = null;
    }

    // Pulse config & bandit summary
    if (pulseEnableEl) pulseEnableEl.checked = Boolean(pulse.config?.enabled);
    if (pulseDndEl) pulseDndEl.checked = Boolean(pulse.config?.dnd);
    if (pulseAutoQuietEl) pulseAutoQuietEl.checked = Boolean(pulse.config?.auto_quiet_night ?? true);
    if (pulseQuietStartEl && document.activeElement !== pulseQuietStartEl && pulse.config?.quiet_hours_start != null) {
      pulseQuietStartEl.value = String(pulse.config.quiet_hours_start);
    }
    if (pulseQuietEndEl && document.activeElement !== pulseQuietEndEl && pulse.config?.quiet_hours_end != null) {
      pulseQuietEndEl.value = String(pulse.config.quiet_hours_end);
    }
    if (pulseBanditEl) {
      const bstats = pulse.bandit_stats || [];
      pulseBanditEl.textContent = bstats.length
        ? `BANDIT: ${bstats.slice(0, 4).map((b) => {
            const p = typeof b.accept_rate === 'number'
              ? b.accept_rate
              : (typeof b.mean_accept === 'number'
                ? b.mean_accept
                : Number(b.alpha || 1) / Math.max(1e-6, Number(b.alpha || 1) + Number(b.beta || 1)));
            const ctxSuffix = b.context_key ? `@${b.context_key}` : '';
            return `${b.kind}${ctxSuffix}=${Math.round(p * 100)}% (+${b.accepts ?? 0}/-${b.dismisses ?? 0})`;
          }).join(' · ')}`
        : 'BANDIT: COLD-START PRIOR';
    }
    soulMemoryView.renderOverview(data);
    tracePulseView.renderOverview(data);
    if (pulseAlertsEl) {
      const alerts = pulse.alerts || [];
      if (!alerts.length) {
        pulseAlertsEl.innerHTML = `<li class="moss-card__meta">—</li>`;
      } else {
        pulseAlertsEl.replaceChildren(...alerts.slice(0, 12).map((al) => {
          const badge = al.dismissed ? 'idle' : (al.level === 'crit' ? 'crit' : al.level === 'warn' ? 'warn' : 'info');
          const html = `<div class="moss-modal-row__main"><p class="moss-modal-row__text"><span class="fui-badge" data-state="${badge}">${esc((al.kind || 'pulse').toUpperCase())}</span> ${esc(al.title || '')}</p>`
            + `<span class="moss-modal-row__meta">${esc(al.body || '')}</span></div>`;
          if (al.dismissed) return makeRow(html);
          const dismiss = (accepted) => async () => {
            await apiJson(`/api/proactive/alerts/${al.id}/dismiss`, { method: 'POST', body: JSON.stringify({ accepted }) });
            await refresh();
          };
          return makeRow(
            html,
            makeActionBtn(t('brain.pulse_ack'), dismiss(true), { primary: true, logSrc: 'PULSE' }),
            makeActionBtn(t('soul.dismiss_alert'), dismiss(false), { logSrc: 'PULSE' }),
          );
        }));
      }
    }

    orchestrationView.renderOverview(data);
  }

  async function refreshEmotionTimeline() {
    if (getMode?.() !== 'live') return null;
    try {
      const timeline = await apiJson('/api/brain/emotions/timeline');
      emotionArcView.render(timeline);
      return timeline;
    } catch {
      return null;
    }
  }

  async function refreshReadiness() {
    if (getMode?.() !== 'live') {
      readinessView.render(null);
      return null;
    }
    try {
      const readiness = await apiJson('/api/system/readiness');
      readinessView.render(readiness);
      return readiness;
    } catch {
      readinessView.render(null);
      return null;
    }
  }

  async function refresh() {
    if (getMode?.() !== 'live') return null;
    try {
      const [data, soulSnapshot, timeline, readiness] = await Promise.all([
        apiJson('/api/brain/overview'),
        isAdmin() ? apiJson('/api/soul').catch(() => null) : null,
        apiJson('/api/brain/emotions/timeline').catch(() => null),
        apiJson('/api/system/readiness').catch(() => null),
      ]);
      renderOverview(data, soulSnapshot);
      if (timeline) emotionArcView.render(timeline);
      readinessView.render(readiness);
      return data;
    } catch {
      return null;
    }
  }

  // Event bindings
  function openBrain(tab = activeTab) {
    if (!dlg || document.body.dataset.authRole === 'C') return;
    if (!dlg.open) dlg.showModal();
    setTab(tab);
    void refresh();
    void soulMemoryView.refreshHaDevices();
    void orchestrationView.refreshMcpServers();
  }
  openBtn?.addEventListener('click', () => openBrain());
  toastOpenBtn?.addEventListener('click', () => {
    if (document.body.dataset.authRole === 'C') return;
    openBtn?.click();
    tabs.find((tb) => tb.dataset.brainTab === 'pulse')?.click();
  });
  toastDismissBtn?.addEventListener('click', async () => {
    const curId = activeAlertId;
    activeAlertId = null;
    if (toastEl) toastEl.hidden = true;
    toastDismissBtn.disabled = true;
    try {
      if (curId && document.body.dataset.authRole !== 'C') {
        await apiJson(`/api/proactive/alerts/${curId}/dismiss`, {
          method: 'POST',
          body: JSON.stringify({ accepted: true }),
        });
      }
      if (document.body.dataset.authRole !== 'C') void refresh();
    } catch (err) {
      onAddLog?.({ time: Date.now(), source: 'PULSE', text: err.message, level: 'warn' });
    } finally {
      toastDismissBtn.disabled = false;
    }
  });

  const savePulseCfg = async (ev) => {
    const ctrl = ev?.target;
    if (ctrl) ctrl.disabled = true;
    const rawStart = pulseQuietStartEl?.value?.trim();
    const rawEnd = pulseQuietEndEl?.value?.trim();
    const qStart = rawStart ? Math.max(0, Math.min(23, Math.trunc(Number(rawStart)))) : 23;
    const qEnd = rawEnd ? Math.max(0, Math.min(23, Math.trunc(Number(rawEnd)))) : 7;
    if (!Number.isFinite(qStart) || !Number.isFinite(qEnd)) {
      if (ctrl && typeof ctrl.checked === 'boolean') ctrl.checked = !ctrl.checked;
      if (ctrl) ctrl.disabled = false;
      onAddLog?.({ time: Date.now(), source: 'PULSE', text: '安静时段小时须为 0~23 整数', level: 'warn' });
      return;
    }
    try {
      await apiJson('/api/proactive/config', {
        method: 'POST',
        body: JSON.stringify({
          enabled: Boolean(pulseEnableEl?.checked),
          dnd: Boolean(pulseDndEl?.checked),
          auto_quiet_night: Boolean(pulseAutoQuietEl?.checked ?? true),
          quiet_hours_start: qStart,
          quiet_hours_end: qEnd,
          ...tracePulseView.getPulseExtraConfig(),
        }),
      });
      await refresh();
    } catch (err) {
      if (ctrl && typeof ctrl.checked === 'boolean') ctrl.checked = !ctrl.checked;
      onAddLog?.({ time: Date.now(), source: 'PULSE', text: err.message, level: 'warn' });
    } finally {
      if (ctrl) ctrl.disabled = false;
    }
  };
  const tracePulseView = createTracePulseView({
    dom: {
      tracesRefreshBtn,
      soulAuditEl,
      tracesListEl,
      pulseCritBypassEl,
      pulseMutedKindsEl,
      digestCountEl: pulseDigestCountEl,
      digestDeliverBtn: pulseDigestDeliverBtn,
      digestClearBtn: pulseDigestClearBtn,
      digestStatusEl: pulseDigestStatusEl,
      digestListEl: pulseDigestListEl,
      banditResetBtn: pulseBanditResetBtn,
      banditStatusEl: pulseBanditStatusEl,
      banditGridEl: pulseBanditGridEl,
    },
    apiJson,
    onRefresh: refresh,
    onSavePulseConfig: savePulseCfg,
    onLog: onAddLog,
    isAdmin: () => getMode?.() === 'live' && document.body.dataset.authRole !== 'C',
    neuralViz,
    onSelectTurn: (turnId) => emotionArcView.setSelectedTurn(turnId),
    onTracesRefreshed: () => { void refreshEmotionTimeline(); },
  });
  pulseEnableEl?.addEventListener('change', savePulseCfg);
  pulseDndEl?.addEventListener('change', savePulseCfg);
  pulseAutoQuietEl?.addEventListener('change', savePulseCfg);
  pulseQuietSaveBtn?.addEventListener('click', savePulseCfg);

  briefingBtn?.addEventListener('click', async () => {
    briefingBtn.disabled = true;
    try {
      const b = await apiJson('/api/proactive/briefing', { method: 'POST', body: '{}' });
      if (briefingBox) briefingBox.textContent = `${b.title}：${b.text}`;
      try {
        onSpeakBriefing?.(b.text);
      } catch {
        /* never overwrite rendered briefing text if speech hook fails */
      }
    } catch (err) {
      if (briefingBox) briefingBox.textContent = err.message;
    } finally {
      briefingBtn.disabled = false;
    }
  });

  const orchestrationView = createBrainOrchestrationView({
    doc: document, apiJson, getMode, makeRow, makeActionBtn, bindSubmit,
    refresh, onAddLog, onSendPrompt, closeDeck: () => dlg?.close(),
  });

  // Immediate alert wakeup from /api/events SSE + 20s safety poll
  window.addEventListener('moss-brain-alert', (ev) => {
    const al = ev.detail;
    if (!al || !toastEl || al.dismissed) return;
    activeAlertId = al.id;
    toastEl.hidden = false;
    toastEl.dataset.state = al.level || 'info';
    if (toastBadge) {
      toastBadge.textContent = (al.level || 'pulse').toUpperCase();
      toastBadge.dataset.state = al.level || 'info';
    }
    if (toastTitle) toastTitle.textContent = al.title || '主动感知提醒';
    if (toastBody) toastBody.textContent = al.body || '';
    if (dlg?.open) void refresh();
  });
  window.addEventListener('moss-brain-alert-sync', (ev) => {
    const ids = Array.isArray(ev.detail?.dismissed_ids) ? ev.detail.dismissed_ids : [];
    if (activeAlertId && ids.includes(activeAlertId)) {
      activeAlertId = null;
      if (toastEl) toastEl.hidden = true;
    }
    if (dlg?.open && ids.length) void refresh();
  });

  window.addEventListener('moss-open-brain', (ev) => openBrain(ev.detail?.tab || 'rsi'));
  window.addEventListener('moss-auth-switched', () => {
    autonomyView.reset();
    if (document.body?.dataset?.authRole === 'C') dlg?.close(); else if (dlg?.open) void autonomyView.refresh(activeTab);
  });
  onLocaleChange(() => {
    tracePulseView.refreshI18n();
    emotionArcView.refreshI18n();
    readinessView.refreshI18n();
    sagSourcesView.refreshI18n();
    autonomyView.refreshI18n();
  });

  // Gentle 20s poll while Brain Deck dialog is open (alerts arrive immediately via SSE moss-brain-alert)
  setInterval(() => { // fui-lint-ignore: R15 polls overview details while #dlg-brain dialog is open; skips when closed, hidden, or paused
    if (dlg?.open && !document.hidden && !isPaused?.() && getMode?.() === 'live') {
      void refresh();
    }
  }, 20000);

  return {
    refresh,
    open: () => openBtn?.click(),
  };
}
