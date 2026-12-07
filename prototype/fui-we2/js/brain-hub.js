/**
 * WE2 MOSS 550W Full-Stage 5-Tab Brain Hub (#we2-dlg-brain).
 *
 * Tabs:
 *   1) soul     — Soul Profile, Beliefs CRUD, Long-Term Memories, Sleep-Distill, Consolidate, Export MD
 *   2) sag      — SAG Graph Stats & Search, Folder Mounts/Sync/Sync-All, URL Clip, BGE-512D Reindex, Ingest/Invalidate
 *   3) rsi      — RSI Lessons/Iterate/Eval, Cycles, Provider Health & Emotion Resonance Timeline Canvas
 *   4) autonomy — Hermes Bridge & Proposals, Screen Companion, Heartbeat Rules, Proactive Pulse, Jobs/Watchers/Routines/Skills
 *   5) iot      — Home Assistant Entities & Service, Physical 550W Hardware Control & SSE Stream, MCP Servers CRUD + Test
 *
 * Exports:
 *   createBrainHubController(dialogEl, {
 *     api, onToast, onLog, onSendPrompt, onSpeak, onDigitalTwin, onMemoryFragments
 *   }) -> { open(tab), close(), syncAuth(auth), refresh(), destroy() }
 *
 * Strict Security & WE2 Invariants:
 * - Strict CS-only guard: C-role NEVER fires any CS endpoint (zero HTTP 403).
 * - Zero plaintext secrets in Hermes / HA / MCP forms (renders has_* / hint flags only).
 * - Deterministic IDs, zero blur, zero shadowBlur, zero nested backticks in fetch().
 */
import { copyText, escapeHtml } from './markdown.js';

import {
  EMO_FAM,
  FAMILIES,
  FAMILY_SHORT,
  FAMILY_VALENCE,
  HEARTBEAT_KINDS,
  HW_GESTURES,
  HW_MODES,
  PULSE_SHIELD_KINDS,
  READINESS_LABELS,
  TABS,
  buildBrainHubShellHtml,
  createBrainSimStore,
  extractNeuralFragments,
  nextRuleSlug,
  readThemePalette,
} from './brain-hub-shell.js';
import {
  drawEmotionTimelineCanvas,
  drawGimbalRadarCanvas,
  drawSagChartCanvas,
} from './brain-hub-canvases.js';

export function createBrainHubController(dialogEl, {
  api,
  onToast,
  onLog,
  onSendPrompt,
  onSpeak,
  onDigitalTwin,
  onMemoryFragments,
} = {}) {
  if (!dialogEl) {
    return {
      open() {},
      close() {},
      syncAuth() {},
      refresh: async () => {},
      destroy() {},
    };
  }

  let authState = {
    role: document.body?.dataset?.authRole === 'CS' ? 'CS' : 'C',
    is_admin: document.body?.dataset?.authRole === 'CS',
  };
  let activeTab = 'soul';
  let hwStream = null;
  let lastExportMd = '';
  let cachedOverview = null;
  let cachedSoul = null;
  let cachedSagSources = null;
  let cachedTimeline = null;
  let cachedHermes = null;
  let cachedHermesMirror = null;
  let cachedScreen = null;
  let cachedSleep = null;
  let cachedHeartbeat = null;
  let cachedHaEntities = [];
  let cachedMcpServers = [];
  let cachedReadiness = null;
  let emoHoverIdx = -1;
  let emoNodeCoords = [];
  let gimbalYaw = 0;
  let gimbalPitch = 0;
  let refreshing = false;

  // Deterministic simulated fallback store when backend is in ?sim=1
  const simStore = createBrainSimStore();

  const isAdmin = () => authState.role === 'CS' || Boolean(authState.is_admin);
  const isSim = () => api?.getMode?.() === 'simulated';

  async function fetchJson(url, opts = {}) {
    if (!isAdmin()) {
      const err = new Error('当前为 C 级普通权限，该功能仅限 CS 管理员。');
      err.status = 403;
      throw err;
    }
    const resp = await fetch(url, {
      cache: 'no-store',
      ...opts,
      headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    });
    const data = await resp.json().catch(() => ({}));
    if (resp.status === 401 && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('moss-auth-required'));
    }
    if (!resp.ok) throw new Error(data.error || data.detail || `HTTP ${resp.status}`);
    return data;
  }

  // Render full dialog shell inside #we2-dlg-brain
  dialogEl.innerHTML = buildBrainHubShellHtml();

  // Bind common dialog lifecycle
  dialogEl.querySelectorAll('[data-dialog-close]').forEach((btn) => {
    btn.addEventListener('click', close);
  });
  dialogEl.addEventListener('close', () => {
    closeHwStream();
  });
  dialogEl.addEventListener('click', (ev) => {
    if (ev.target === dialogEl) close();
  });

  // Query elements inside dialogEl
  const bodyEl = dialogEl.querySelector('[data-brain-body]');
  const restrictedEl = dialogEl.querySelector('[data-brain-restricted]');
  const tabListEl = dialogEl.querySelector('[data-brain-tablist]');
  const kpiBarEl = dialogEl.querySelector('[data-brain-kpi-bar]');
  const kpiRsiEl = dialogEl.querySelector('[data-kpi-rsi]');
  const kpiSagEl = dialogEl.querySelector('[data-kpi-sag]');
  const kpiPulseEl = dialogEl.querySelector('[data-kpi-pulse]');
  const kpiWmEl = dialogEl.querySelector('[data-kpi-wm]');
  const tabBtns = [...dialogEl.querySelectorAll('[data-brain-tab]')];
  const panes = [...dialogEl.querySelectorAll('[data-brain-pane]')];
  const refreshAllBtn = dialogEl.querySelector('[data-brain-refresh-all]');

  // Soul refs
  const soulStatsBadge = dialogEl.querySelector('[data-soul-stats-badge]');
  const soulSleepToggle = dialogEl.querySelector('[data-soul-sleep-toggle]');
  const soulConsolidateBtn = dialogEl.querySelector('[data-soul-consolidate]');
  const soulDistillBtn = dialogEl.querySelector('[data-soul-distill]');
  const soulExportBtn = dialogEl.querySelector('[data-soul-export]');
  const soulStatusEl = dialogEl.querySelector('[data-soul-status]');
  const soulExportBox = dialogEl.querySelector('[data-soul-export-box]');
  const soulExportPre = dialogEl.querySelector('[data-soul-export-pre]');
  const soulExportCopyBtn = dialogEl.querySelector('[data-soul-export-copy]');
  const soulExportDlBtn = dialogEl.querySelector('[data-soul-export-dl]');
  const wmGenEl = dialogEl.querySelector('[data-wm-gen]');
  const wmSummaryEl = dialogEl.querySelector('[data-wm-summary]');
  const wmKvEl = dialogEl.querySelector('[data-wm-kv]');
  const soulProfForm = dialogEl.querySelector('[data-soul-profile-form]');
  const soulProfCat = dialogEl.querySelector('[data-soul-prof-cat]');
  const soulProfKey = dialogEl.querySelector('[data-soul-prof-key]');
  const soulProfVal = dialogEl.querySelector('[data-soul-prof-val]');
  const soulProfList = dialogEl.querySelector('[data-soul-profile-list]');
  const soulBeliefForm = dialogEl.querySelector('[data-soul-belief-form]');
  const soulBeliefScope = dialogEl.querySelector('[data-soul-belief-scope]');
  const soulBeliefInput = dialogEl.querySelector('[data-soul-belief-input]');
  const soulBeliefsList = dialogEl.querySelector('[data-soul-beliefs-list]');
  const soulMemForm = dialogEl.querySelector('[data-soul-mem-form]');
  const soulMemInput = dialogEl.querySelector('[data-soul-mem-input]');
  const soulMemList = dialogEl.querySelector('[data-soul-mem-list]');

  // SAG refs
  const sagBgeBadge = dialogEl.querySelector('[data-sag-bge-badge]');
  const sagMetaEl = dialogEl.querySelector('[data-sag-meta]');
  const sagEntitiesEl = dialogEl.querySelector('[data-sag-entities]');
  const sagSyncAllBtn = dialogEl.querySelector('[data-sag-sync-all]');
  const sagReindexBtn = dialogEl.querySelector('[data-sag-reindex]');
  const sagFolderForm = dialogEl.querySelector('[data-sag-folder-form]');
  const sagFolderInput = dialogEl.querySelector('[data-sag-folder-input]');
  const sagUrlForm = dialogEl.querySelector('[data-sag-url-form]');
  const sagUrlInput = dialogEl.querySelector('[data-sag-url-input]');
  const sagSourcesStatus = dialogEl.querySelector('[data-sag-sources-status]');
  const sagFoldersList = dialogEl.querySelector('[data-sag-folders-list]');
  const sagChartCanvas = dialogEl.querySelector('[data-sag-chart]');
  const sagSearchForm = dialogEl.querySelector('[data-sag-search-form]');
  const sagSearchInput = dialogEl.querySelector('[data-sag-search-input]');
  const sagIncludeStale = dialogEl.querySelector('[data-sag-include-stale]');
  const sagSearchResult = dialogEl.querySelector('[data-sag-search-result]');
  const sagIngestForm = dialogEl.querySelector('[data-sag-ingest-form]');
  const sagTitleInput = dialogEl.querySelector('[data-sag-title]');
  const sagContentInput = dialogEl.querySelector('[data-sag-content]');
  const sagFileInput = dialogEl.querySelector('[data-sag-file]');
  const sagIngestMsg = dialogEl.querySelector('[data-sag-ingest-msg]');
  const sagInvForm = dialogEl.querySelector('[data-sag-inv-form]');
  const sagInvId = dialogEl.querySelector('[data-sag-inv-id]');
  const sagInvBy = dialogEl.querySelector('[data-sag-inv-by]');
  const sagInvMsg = dialogEl.querySelector('[data-sag-inv-msg]');

  // RSI & Emotion refs
  const emoMetaEl = dialogEl.querySelector('[data-emo-meta]');
  const emoHoverEl = dialogEl.querySelector('[data-emo-hover]');
  const emoCanvas = dialogEl.querySelector('[data-emo-canvas]');
  const emoSummaryEl = dialogEl.querySelector('[data-emo-summary]');
  const rsiIterBtn = dialogEl.querySelector('[data-rsi-iterate]');
  const rsiEvalBtn = dialogEl.querySelector('[data-rsi-eval]');
  const rsiStatusEl = dialogEl.querySelector('[data-rsi-status]');
  const rsiListEl = dialogEl.querySelector('[data-rsi-list]');
  const readinessBadgeEl = dialogEl.querySelector('[data-readiness-badge]');
  const readinessGridEl = dialogEl.querySelector('[data-readiness-grid]');
  const readinessRefreshBtn = dialogEl.querySelector('[data-readiness-refresh]');
  const rsiCyclesEl = dialogEl.querySelector('[data-rsi-cycles]');
  const rsiProvidersEl = dialogEl.querySelector('[data-rsi-providers]');

  // Autonomy refs
  const hermesProbeBtn = dialogEl.querySelector('[data-hermes-probe]');
  const hermesSyncBtn = dialogEl.querySelector('[data-hermes-sync]');
  const hermesForm = dialogEl.querySelector('[data-hermes-form]');
  const hermesUrlEl = dialogEl.querySelector('[data-hermes-url]');
  const hermesModelEl = dialogEl.querySelector('[data-hermes-model]');
  const hermesKeyEl = dialogEl.querySelector('[data-hermes-key]');
  const hermesKeyFlag = dialogEl.querySelector('[data-hermes-key-flag]');
  const hermesEnabledEl = dialogEl.querySelector('[data-hermes-enabled]');
  const hermesApprovalEl = dialogEl.querySelector('[data-hermes-approval]');
  const hermesStatusEl = dialogEl.querySelector('[data-hermes-status]');
  const hermesProposalsEl = dialogEl.querySelector('[data-hermes-proposals]');
  const screenBadge = dialogEl.querySelector('[data-screen-badge]');
  const screenForm = dialogEl.querySelector('[data-screen-form]');
  const screenBlockedEl = dialogEl.querySelector('[data-screen-blocked]');
  const screenMaxCharsEl = dialogEl.querySelector('[data-screen-maxchars]');
  const screenEnabledEl = dialogEl.querySelector('[data-screen-enabled]');
  const screenRemoteEl = dialogEl.querySelector('[data-screen-remote]');
  const screenStatusEl = dialogEl.querySelector('[data-screen-status]');
  const hbForm = dialogEl.querySelector('[data-hb-form]');
  const hbNameEl = dialogEl.querySelector('[data-hb-name]');
  const hbKindEl = dialogEl.querySelector('[data-hb-kind]');
  const hbSchedEl = dialogEl.querySelector('[data-hb-sched]');
  const hbListEl = dialogEl.querySelector('[data-hb-list]');
  const pulseBriefBtn = dialogEl.querySelector('[data-pulse-brief]');
  const pulseDigestDeliverBtn = dialogEl.querySelector('[data-pulse-digest-deliver]');
  const pulseDigestClearBtn = dialogEl.querySelector('[data-pulse-digest-clear]');
  const pulseBanditResetBtn = dialogEl.querySelector('[data-pulse-bandit-reset]');
  const pulseCfgForm = dialogEl.querySelector('[data-pulse-cfg-form]');
  const pulseEnabledEl = dialogEl.querySelector('[data-pulse-enabled]');
  const pulseDndEl = dialogEl.querySelector('[data-pulse-dnd]');
  const pulseAutoQuietEl = dialogEl.querySelector('[data-pulse-autoquiet]');
  const pulseBypassEl = dialogEl.querySelector('[data-pulse-bypass]');
  const pulseMuteChecks = [...dialogEl.querySelectorAll('[data-pulse-mute]')];
  const pulseQStartEl = dialogEl.querySelector('[data-pulse-qstart]');
  const pulseQEndEl = dialogEl.querySelector('[data-pulse-qend]');
  const pulseBanditEl = dialogEl.querySelector('[data-pulse-bandit]');
  const pulseBriefBox = dialogEl.querySelector('[data-pulse-brief-box]');
  const pulseAlertsEl = dialogEl.querySelector('[data-pulse-alerts]');
  const jobForm = dialogEl.querySelector('[data-job-form]');
  const jobKindEl = dialogEl.querySelector('[data-job-kind]');
  const jobTargetEl = dialogEl.querySelector('[data-job-target]');
  const jobsListEl = dialogEl.querySelector('[data-jobs-list]');
  const watcherForm = dialogEl.querySelector('[data-watcher-form]');
  const watcherNameEl = dialogEl.querySelector('[data-watcher-name]');
  const watcherPathEl = dialogEl.querySelector('[data-watcher-path]');
  const watcherPatEl = dialogEl.querySelector('[data-watcher-pat]');
  const watchersListEl = dialogEl.querySelector('[data-watchers-list]');
  const routineForm = dialogEl.querySelector('[data-routine-form]');
  const routineNameEl = dialogEl.querySelector('[data-routine-name]');
  const routineSchedEl = dialogEl.querySelector('[data-routine-sched]');
  const routinePayloadEl = dialogEl.querySelector('[data-routine-payload]');
  const routinesListEl = dialogEl.querySelector('[data-routines-list]');
  const skillForm = dialogEl.querySelector('[data-skill-form]');
  const skillNameEl = dialogEl.querySelector('[data-skill-name]');
  const skillPromptEl = dialogEl.querySelector('[data-skill-prompt]');
  const skillsListEl = dialogEl.querySelector('[data-skills-list]');

  // IoT & MCP refs
  const haRefreshBtn = dialogEl.querySelector('[data-ha-refresh]');
  const haDiscoverBtn = dialogEl.querySelector('[data-ha-discover]');
  const haForm = dialogEl.querySelector('[data-ha-form]');
  const haUrlEl = dialogEl.querySelector('[data-ha-url]');
  const haModeEl = dialogEl.querySelector('[data-ha-mode]');
  const haTokenEl = dialogEl.querySelector('[data-ha-token]');
  const haTokenFlag = dialogEl.querySelector('[data-ha-token-flag]');
  const haEnabledEl = dialogEl.querySelector('[data-ha-enabled]');
  const haMsgEl = dialogEl.querySelector('[data-ha-msg]');
  const haEntitiesEl = dialogEl.querySelector('[data-ha-entities]');
  const hwStreamTag = dialogEl.querySelector('[data-hw-stream-tag]');
  const hwStatusEl = dialogEl.querySelector('[data-hw-status]');
  const hwSenPresEl = dialogEl.querySelector('[data-hw-sen-pres]');
  const hwSenDistEl = dialogEl.querySelector('[data-hw-sen-dist]');
  const hwSenLuxEl = dialogEl.querySelector('[data-hw-sen-lux]');
  const hwSenTempEl = dialogEl.querySelector('[data-hw-sen-temp]');
  const hwGimbalCanvas = dialogEl.querySelector('[data-hw-gimbal]');
  const hwServoForm = dialogEl.querySelector('[data-hw-servo-form]');
  const hwYawEl = dialogEl.querySelector('[data-hw-yaw]');
  const hwPitchEl = dialogEl.querySelector('[data-hw-pitch]');
  const hwYawValEl = dialogEl.querySelector('[data-hw-yaw-val]');
  const hwPitchValEl = dialogEl.querySelector('[data-hw-pitch-val]');
  const hwCenterBtn = dialogEl.querySelector('[data-hw-center]');
  const mcpRefreshBtn = dialogEl.querySelector('[data-mcp-refresh]');
  const mcpForm = dialogEl.querySelector('[data-mcp-form]');
  const mcpNameEl = dialogEl.querySelector('[data-mcp-name]');
  const mcpTransportEl = dialogEl.querySelector('[data-mcp-transport]');
  const mcpEndpointEl = dialogEl.querySelector('[data-mcp-endpoint]');
  const mcpArgsEl = dialogEl.querySelector('[data-mcp-args]');
  const mcpToolsEl = dialogEl.querySelector('[data-mcp-tools]');
  const mcpMsgEl = dialogEl.querySelector('[data-mcp-msg]');
  const mcpListEl = dialogEl.querySelector('[data-mcp-list]');

  /* ── Hardware SSE stream (CS + IoT tab open + live mode only) ── */
  function renderHwFrame(frame) {
    if (!frame) return;
    const yaw = Number(frame.servo?.yaw_deg);
    const pitch = Number(frame.servo?.pitch_deg);
    if (Number.isFinite(yaw)) gimbalYaw = Math.max(-90, Math.min(90, Math.round(yaw)));
    if (Number.isFinite(pitch)) gimbalPitch = Math.max(-45, Math.min(45, Math.round(pitch)));
    if (hwYawEl && document.activeElement !== hwYawEl) hwYawEl.value = String(gimbalYaw);
    if (hwPitchEl && document.activeElement !== hwPitchEl) hwPitchEl.value = String(gimbalPitch);
    if (hwYawValEl) hwYawValEl.textContent = `${gimbalYaw}°`;
    if (hwPitchValEl) hwPitchValEl.textContent = `${gimbalPitch}°`;
    dialogEl.querySelectorAll('[data-hw-mode]').forEach((btn) => {
      btn.setAttribute('aria-pressed', String(btn.dataset.hwMode === frame.mode));
    });
    if (hwStatusEl) {
      hwStatusEl.textContent = `帧 #${frame.seq ?? 0} · 灯态 ${String(frame.mode || 'standby').toUpperCase()} · 云台 (${gimbalYaw}°, ${gimbalPitch}°)`;
    }
    drawGimbalRadar();
  }

  function drawGimbalRadar() {
    drawGimbalRadarCanvas(hwGimbalCanvas, { yaw: gimbalYaw, pitch: gimbalPitch });
  }

  function renderExecutiveKpiBar() {
    const rsi = cachedOverview?.rsi || simStore.rsi;
    const sag = cachedOverview?.sag || {};
    const pulse = cachedOverview?.pulse || simStore.pulse;
    const wm = cachedOverview?.world_model;
    const rd = cachedReadiness;
    if (kpiRsiEl) kpiRsiEl.textContent = `${rsi.active_count ?? 0} / DPO ${rsi.dpo_export_count ?? 0}`;
    if (kpiSagEl) kpiSagEl.textContent = `${sag.event_count ?? 0}N · ${sag.entity_count ?? 0}E · ${sag.edge_count ?? 0}H`;
    if (kpiPulseEl) {
      const pTxt = pulse?.config?.dnd ? '静默护航' : (pulse?.config?.enabled ? '活跃守望' : '已暂停');
      const rTxt = rd?.ready_count != null ? ` · ${rd.ready_count}/${rd.total_count}` : '';
      kpiPulseEl.textContent = `${pTxt}${rTxt}`;
    }
    if (kpiWmEl) kpiWmEl.textContent = wm?.generation_id ? `GEN #${wm.generation_id}` : 'STANDBY';
  }

  function drawSagChart() {
    drawSagChartCanvas(sagChartCanvas, cachedOverview?.sag?.top_entities || []);
  }

  function renderReadinessMatrix() {
    if (!readinessGridEl) return;
    const rd = cachedReadiness;
    const subs = Array.isArray(rd?.subsystems) ? rd.subsystems : [];
    if (readinessBadgeEl) {
      if (rd?.ready_count != null) {
        readinessBadgeEl.textContent = `${rd.score ?? 100}% · ${rd.ready_count}/${rd.total_count}`;
        readinessBadgeEl.dataset.state = rd.ready_count >= rd.total_count ? 'ok' : 'warn';
      } else {
        readinessBadgeEl.textContent = 'STANDBY';
      }
    }
    if (!subs.length) {
      readinessGridEl.innerHTML = '<div class="we2-ops__item-meta">等待子系统就绪自检…</div>';
      return;
    }
    readinessGridEl.innerHTML = subs.map((s) => `
      <div class="we2-readiness-tile" data-state="${escapeHtml(s.state || 'ok')}">
        <div class="we2-readiness-tile__top">
          <strong>${escapeHtml(READINESS_LABELS[s.id] || s.label || s.id)}</strong>
          <span class="we2-tag" data-state="${s.state === 'ok' ? 'ok' : (s.state === 'warn' ? 'warn' : 'idle')}">${escapeHtml(s.badge || s.state || 'OK')}</span>
        </div>
        <small>${escapeHtml(s.detail || '')}</small>
      </div>`).join('');
  }

  function closeHwStream() {
    if (!hwStream) return;
    try { hwStream.close(); } catch { /* ignore */ }
    hwStream = null;
    if (hwStreamTag) {
      hwStreamTag.textContent = 'SSE IDLE';
      hwStreamTag.dataset.state = 'idle';
    }
  }

  function syncHwStream() {
    const shouldOpen = dialogEl.open && activeTab === 'iot' && isAdmin() && !isSim() && api?.getMode?.() === 'live';
    if (!shouldOpen) {
      closeHwStream();
      return;
    }
    if (hwStream) return;
    hwStream = new EventSource('/api/hardware/moss/stream');
    if (hwStreamTag) {
      hwStreamTag.textContent = 'SSE LIVE';
      hwStreamTag.dataset.state = 'ok';
    }
    hwStream.addEventListener('hw-frame', (ev) => {
      try { renderHwFrame(JSON.parse(ev.data)); } catch { /* ignore */ }
    });
    hwStream.onerror = () => {
      if (!dialogEl.open || activeTab !== 'iot') closeHwStream();
    };
  }

  /* ── Renderers ── */
  function renderSoulTab() {
    const soul = cachedSoul || { beliefs: [], profile: [], stats: {} };
    const st = soul.stats || {};
    if (soulStatsBadge) {
      soulStatsBadge.textContent = `P:${st.profile_count ?? (soul.profile?.length || 0)} B:${st.active_beliefs ?? (soul.beliefs?.length || 0)}`;
    }
    if (soulSleepToggle) {
      const en = Boolean(cachedSleep?.enabled);
      soulSleepToggle.setAttribute('aria-pressed', String(en));
      soulSleepToggle.textContent = en ? '休眠归纳 ON' : '休眠归纳 OFF';
    }

    const wmWrap = cachedOverview?.world_model;
    if (wmGenEl) wmGenEl.textContent = wmWrap ? `GEN #${wmWrap.generation_id || 1}` : 'STANDBY';
    if (wmSummaryEl) wmSummaryEl.textContent = wmWrap?.summary || '暂无世界模型整编摘要，可点击「立即整编」触发一次巩固。';
    if (wmKvEl) {
      const m = wmWrap?.world_model || {};
      const musicPref = Array.isArray(m.music_preferences) ? m.music_preferences : (Array.isArray(m.favorite_artists) ? m.favorite_artists : []);
      wmKvEl.innerHTML = `
        <dt>活跃项目</dt><dd>${escapeHtml((m.active_projects || []).join(' · ') || '—')}</dd>
        <dt>协作人物</dt><dd>${escapeHtml((m.key_collaborators || []).join(' · ') || '—')}</dd>
        ${musicPref.length ? `<dt>音乐偏好</dt><dd>${escapeHtml(musicPref.slice(0, 6).join(' · '))}</dd>` : ''}
        <dt>关注主题</dt><dd>${escapeHtml((m.focus_topics || []).join(' · ') || '—')}</dd>
        <dt>灵魂档案</dt><dd>画像 ${st.profile_count ?? (soul.profile?.length || 0)} · 信念 ${st.active_beliefs ?? (soul.beliefs?.length || 0)} · 记忆 ${st.memory_count ?? (api?.getState?.()?.memories?.length || 0)}</dd>
      `;
    }

    if (soulProfList) {
      const prof = Array.isArray(soul.profile) ? soul.profile : [];
      soulProfList.replaceChildren();
      if (!prof.length) {
        soulProfList.innerHTML = '<div class="we2-ops__item-meta">暂无用户画像特征。</div>';
      } else {
        prof.forEach((tr) => {
          const row = document.createElement('div');
          row.className = 'we2-ops__item';
          row.innerHTML = `<div class="we2-ops__item-main">`
            + `<span class="we2-ops__item-title"><span class="we2-tag" data-state="live">${escapeHtml(tr.category || 'pref')}</span> ${escapeHtml(tr.key)} = ${escapeHtml(tr.value)}</span>`
            + `<span class="we2-ops__item-meta">SRC ${escapeHtml(tr.source || 'user')} · SAL ${Number(tr.salience ?? 1).toFixed(2)}</span>`
            + `</div>`;
          const del = document.createElement('button');
          del.type = 'button';
          del.className = 'we2-key we2-moss-key-sm';
          del.dataset.tone = 'alert';
          del.textContent = '删除';
          del.addEventListener('click', async () => {
            del.disabled = true;
            try {
              if (isSim()) {
                simStore.soul.profile = simStore.soul.profile.filter((p) => p.key !== tr.key);
                cachedSoul = simStore.soul;
              } else {
                const res = await fetchJson(`/api/soul/profile/${encodeURIComponent(tr.key)}`, { method: 'DELETE' });
                cachedSoul = res.soul || cachedSoul;
              }
              renderSoulTab();
              onToast?.(`已删除画像字段：${tr.key}`, 'focus');
            } catch (err) {
              del.disabled = false;
              onToast?.(err?.message || '删除失败', 'alert');
            }
          });
          row.append(del);
          soulProfList.append(row);
        });
      }
    }

    if (soulBeliefsList) {
      const beliefs = Array.isArray(soul.beliefs) ? soul.beliefs : [];
      soulBeliefsList.replaceChildren();
      if (!beliefs.length) {
        soulBeliefsList.innerHTML = '<div class="we2-ops__item-meta">暂无信念规则。</div>';
      } else {
        beliefs.forEach((b) => {
          const isCore = Boolean(b.pinned) || b.scope === 'constitution';
          const row = document.createElement('div');
          row.className = 'we2-ops__item';
          row.innerHTML = `<div class="we2-ops__item-main">`
            + `<span class="we2-ops__item-text"><span class="we2-tag" data-state="${isCore ? 'live' : b.status === 'active' ? 'ok' : 'warn'}">${escapeHtml(isCore ? 'CORE' : String(b.scope || 'habit').toUpperCase())}</span> ${escapeHtml(b.statement || '')}</span>`
            + `<span class="we2-ops__item-meta">CONF ${Number(b.confidence ?? 0.85).toFixed(2)} · ${escapeHtml(String(b.status || 'active').toUpperCase())}</span>`
            + `</div>`;
          if (!isCore) {
            const acts = document.createElement('div');
            acts.className = 'we2-ops__item-actions';
            const nextSt = b.status === 'active' ? 'retired' : 'active';
            const tog = document.createElement('button');
            tog.type = 'button';
            tog.className = 'we2-key we2-moss-key-sm';
            tog.textContent = nextSt === 'retired' ? '停用' : '启用';
            tog.addEventListener('click', async () => {
              tog.disabled = true;
              try {
                if (isSim()) {
                  b.status = nextSt;
                  cachedSoul = simStore.soul;
                } else {
                  const res = await fetchJson('/api/soul/beliefs', { method: 'POST', body: JSON.stringify({ id: b.id, status: nextSt }) });
                  cachedSoul = res.soul || cachedSoul;
                }
                renderSoulTab();
              } catch (err) {
                onToast?.(err?.message || '操作失败', 'alert');
              } finally {
                tog.disabled = false;
              }
            });
            const del = document.createElement('button');
            del.type = 'button';
            del.className = 'we2-key we2-moss-key-sm';
            del.dataset.tone = 'alert';
            del.textContent = '删';
            del.addEventListener('click', async () => {
              del.disabled = true;
              try {
                if (isSim()) {
                  simStore.soul.beliefs = simStore.soul.beliefs.filter((x) => x.id !== b.id);
                  cachedSoul = simStore.soul;
                } else {
                  const res = await fetchJson(`/api/soul/beliefs/${encodeURIComponent(String(b.id))}`, { method: 'DELETE' });
                  cachedSoul = res.soul || cachedSoul;
                }
                renderSoulTab();
              } catch (err) {
                del.disabled = false;
                onToast?.(err?.message || '删除失败', 'alert');
              }
            });
            acts.append(tog, del);
            row.append(acts);
          }
          soulBeliefsList.append(row);
        });
      }
    }

    if (soulMemList) {
      const mems = Array.isArray(api?.getState?.()?.memories) ? api.getState().memories : (soul.memories || []);
      soulMemList.replaceChildren();
      if (!mems.length) {
        soulMemList.innerHTML = '<div class="we2-ops__item-meta">暂无长期记忆。</div>';
      } else {
        mems.forEach((m) => {
          const row = document.createElement('div');
          row.className = 'we2-ops__item';
          row.innerHTML = `<div class="we2-ops__item-main">`
            + `<span class="we2-ops__item-text">${escapeHtml(m.text || '')}</span>`
            + `<span class="we2-ops__item-meta">${escapeHtml(String(m.source || 'MEM').toUpperCase())}</span>`
            + `</div>`;
          const del = document.createElement('button');
          del.type = 'button';
          del.className = 'we2-key we2-moss-key-sm';
          del.dataset.tone = 'alert';
          del.textContent = '遗忘';
          del.addEventListener('click', async () => {
            del.disabled = true;
            try {
              await api?.postAction?.('forget', { id: m.id });
              await refresh();
            } catch (err) {
              del.disabled = false;
              onToast?.(err?.message || '删除记忆失败', 'alert');
            }
          });
          row.append(del);
          soulMemList.append(row);
        });
      }
    }
  }

  function renderSagTab() {
    const sag = cachedOverview?.sag || {};
    const src = cachedSagSources || { folders: [] };
    if (sagBgeBadge) {
      sagBgeBadge.textContent = src.neural_available
        ? `BGE-512D · ${src.vec_indexed_count ?? 0}/${src.total_events ?? sag.event_count ?? 0}`
        : 'LOCAL-256D';
      sagBgeBadge.dataset.state = src.neural_available ? 'ok' : 'idle';
    }
    if (sagMetaEl) {
      sagMetaEl.textContent = `EVENTS ${sag.event_count ?? 0} · ENTITIES ${sag.entity_count ?? 0} · EDGES ${sag.edge_count ?? 0} · INVALIDATED ${sag.invalidated_count ?? 0}`;
    }
    if (sagEntitiesEl) {
      const ents = Array.isArray(sag.top_entities) ? sag.top_entities : [];
      sagEntitiesEl.replaceChildren();
      if (!ents.length) {
        sagEntitiesEl.innerHTML = '<span class="we2-ops__item-meta">暂无高频实体</span>';
      } else {
        ents.slice(0, 12).forEach((e) => {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'we2-key we2-moss-key-sm';
          btn.textContent = `${e.name} (${e.degree ?? 0})`;
          btn.addEventListener('click', () => {
            if (sagSearchInput) sagSearchInput.value = e.name;
            sagSearchForm?.requestSubmit();
          });
          sagEntitiesEl.append(btn);
        });
      }
    }

    if (sagFoldersList) {
      const folders = Array.isArray(src.folders) ? src.folders : [];
      if (sagSyncAllBtn) sagSyncAllBtn.disabled = !folders.length;
      sagFoldersList.replaceChildren();
      if (!folders.length) {
        sagFoldersList.innerHTML = '<div class="we2-ops__item-meta">尚未挂载知识文件夹。</div>';
      } else {
        folders.forEach((f) => {
          const row = document.createElement('div');
          row.className = 'we2-ops__item';
          row.innerHTML = `<div class="we2-ops__item-main">`
            + `<span class="we2-ops__item-title">${escapeHtml(f.label ? `${f.label} · ${f.path}` : f.path)}</span>`
            + `<span class="we2-ops__item-meta">${f.file_count ?? 0} 文件 · ${f.chunk_count ?? 0} 切片</span>`
            + `</div>`;
          const acts = document.createElement('div');
          acts.className = 'we2-ops__item-actions';
          const syncBtn = document.createElement('button');
          syncBtn.type = 'button';
          syncBtn.className = 'we2-key we2-moss-key-sm';
          syncBtn.textContent = '同步';
          syncBtn.addEventListener('click', async () => {
            syncBtn.disabled = true;
            try {
              if (isSim()) {
                if (sagSourcesStatus) sagSourcesStatus.textContent = `已同步 ${f.path} (SIM)`;
              } else {
                const res = await fetchJson(`/api/brain/sag/folders/${encodeURIComponent(String(f.id))}/sync`, { method: 'POST', body: '{}' });
                if (sagSourcesStatus) sagSourcesStatus.textContent = `同步完成：新增/更新 ${(res.added_files || 0) + (res.updated_files || 0)} 文件，${res.chunks_ingested || 0} 切片`;
                await refresh();
              }
            } catch (err) {
              onToast?.(err?.message || '同步失败', 'alert');
            } finally {
              syncBtn.disabled = false;
            }
          });
          const rmBtn = document.createElement('button');
          rmBtn.type = 'button';
          rmBtn.className = 'we2-key we2-moss-key-sm';
          rmBtn.dataset.tone = 'alert';
          rmBtn.textContent = '移除';
          rmBtn.addEventListener('click', async () => {
            rmBtn.disabled = true;
            try {
              if (isSim()) {
                simStore.sagSources.folders = simStore.sagSources.folders.filter((x) => x.id !== f.id);
                cachedSagSources = simStore.sagSources;
                renderSagTab();
              } else {
                await fetchJson(`/api/brain/sag/folders/${encodeURIComponent(String(f.id))}`, { method: 'DELETE' });
                await refresh();
              }
            } catch (err) {
              rmBtn.disabled = false;
              onToast?.(err?.message || '移除失败', 'alert');
            }
          });
          acts.append(syncBtn, rmBtn);
          row.append(acts);
          sagFoldersList.append(row);
        });
      }
    }
    drawSagChart();
  }

  function drawEmotionTimeline() {
    emoNodeCoords = drawEmotionTimelineCanvas({ emoCanvas, emoMetaEl, emoSummaryEl, cachedTimeline, emoHoverIdx });
  }

  function renderRsiTab() {
    const rsi = cachedOverview?.rsi || simStore.rsi;
    if (rsiStatusEl) {
      rsiStatusEl.textContent = `生效 ${rsi.active_count ?? 0} 条 · 淘汰 ${rsi.retired_count ?? 0} 条 · DPO 样本 ${rsi.dpo_export_count ?? 0} 条`;
    }
    if (rsiListEl) {
      const items = Array.isArray(rsi.lessons) ? rsi.lessons : [];
      rsiListEl.replaceChildren();
      if (!items.length) {
        rsiListEl.innerHTML = '<div class="we2-ops__item-meta">暂无生效中的经验规则。</div>';
      } else {
        items.forEach((l) => {
          const row = document.createElement('div');
          row.className = 'we2-ops__item';
          row.innerHTML = `<div class="we2-ops__item-main">`
            + `<span class="we2-ops__item-text"><span class="we2-tag" data-state="live">L#${escapeHtml(String(l.id))} ${escapeHtml(l.scope || '')}</span> ${escapeHtml(l.rule || '')}</span>`
            + `<span class="we2-ops__item-meta">CONF ${Number(l.confidence ?? 0.85).toFixed(2)} · HIT ${l.applied_count ?? 0} · OK ${l.helped_count ?? 0}</span>`
            + `</div>`;
          const retireBtn = document.createElement('button');
          retireBtn.type = 'button';
          retireBtn.className = 'we2-key we2-moss-key-sm';
          retireBtn.dataset.tone = 'alert';
          retireBtn.textContent = '淘汰';
          retireBtn.addEventListener('click', async () => {
            retireBtn.disabled = true;
            try {
              if (isSim()) {
                simStore.rsi.lessons = simStore.rsi.lessons.filter((x) => x.id !== l.id);
                simStore.rsi.active_count = simStore.rsi.lessons.length;
                renderRsiTab();
              } else {
                await fetchJson(`/api/rsi/lessons/${encodeURIComponent(String(l.id))}`, { method: 'DELETE' });
                await refresh();
              }
              onToast?.(`已淘汰经验规则 L#${l.id}`, 'focus');
            } catch (err) {
              retireBtn.disabled = false;
              onToast?.(err?.message || '淘汰失败', 'alert');
            }
          });
          row.append(retireBtn);
          rsiListEl.append(row);
        });
      }
    }

    if (rsiCyclesEl) {
      const cycles = Array.isArray(rsi.recent_cycles) ? rsi.recent_cycles : [];
      rsiCyclesEl.innerHTML = cycles.length
        ? cycles.slice(0, 5).map((c) => {
            const pct = Math.round(Number(c.eval_pass_rate ?? 1) * 100);
            return `<div class="we2-ops__item"><div class="we2-ops__item-main">`
              + `<span class="we2-ops__item-text"><span class="we2-tag" data-state="${pct >= 80 ? 'ok' : 'warn'}">#${escapeHtml(String(c.id))} ${escapeHtml(c.trigger || '')}</span> ${escapeHtml(c.summary || '')}</span>`
              + `<span class="we2-ops__item-meta">REPLAY ${pct}% · +${c.lessons_added ?? 0} ~${c.lessons_merged ?? 0} -${c.lessons_retired ?? 0}</span>`
              + `</div></div>`;
          }).join('')
        : '<div class="we2-ops__item-meta">暂无反思周期记录。</div>';
    }

    if (rsiProvidersEl) {
      const entries = Object.entries(cachedOverview?.provider_health || {});
      rsiProvidersEl.innerHTML = entries.length
        ? entries.map(([pid, st]) => {
            const cooling = Number(st.cooldown_remaining_s || 0) > 0;
            const badge = cooling ? 'crit' : Number(st.failures || 0) > 0 ? 'warn' : 'ok';
            const lbl = cooling ? `COOL ${Math.ceil(st.cooldown_remaining_s)}s` : `${Math.round(st.ewma_ms || 0)}ms`;
            return `<div class="we2-ops__item"><div class="we2-ops__item-main">`
              + `<span class="we2-ops__item-text"><span class="we2-tag" data-state="${badge}">${escapeHtml(pid.toUpperCase())} · ${escapeHtml(lbl)}</span> OK ${st.successes ?? 0} · FAIL ${st.failures ?? 0}</span>`
              + `</div></div>`;
          }).join('')
        : '<div class="we2-ops__item-meta">模型路由健康度正常。</div>';
    }
    renderReadinessMatrix();
    drawEmotionTimeline();
  }

  function renderAutonomyTab() {
    // 1. Hermes Bridge (NEVER expose plaintext api_key!)
    const h = cachedHermes || {};
    if (hermesUrlEl && document.activeElement !== hermesUrlEl) hermesUrlEl.value = h.base_url || 'http://127.0.0.1:8642';
    if (hermesModelEl && document.activeElement !== hermesModelEl) hermesModelEl.value = h.model || 'hermes-agent';
    if (hermesEnabledEl) hermesEnabledEl.checked = Boolean(h.enabled);
    if (hermesApprovalEl) hermesApprovalEl.checked = h.write_approval_required !== false;
    if (hermesKeyFlag) {
      hermesKeyFlag.textContent = h.has_api_key ? 'KEY SET' : 'KEY UNSET';
      hermesKeyFlag.dataset.state = h.has_api_key ? 'ok' : 'idle';
    }
    if (hermesStatusEl) {
      const m = cachedHermesMirror;
      hermesStatusEl.textContent = m
        ? `MIRROR: ${(m.files || []).length} MD FILES · ${m.skill_count ?? 0} SKILLS`
        : 'HERMES BRIDGE READY';
    }
    if (hermesProposalsEl) {
      const props = Array.isArray(h.pending_proposals) ? h.pending_proposals : [];
      hermesProposalsEl.replaceChildren();
      if (!props.length) {
        hermesProposalsEl.innerHTML = '<div class="we2-ops__item-meta">暂无待审 Hermes 技能提案。</div>';
      } else {
        props.forEach((p) => {
          const row = document.createElement('div');
          row.className = 'we2-ops__item';
          row.innerHTML = `<div class="we2-ops__item-main">`
            + `<span class="we2-ops__item-title">${escapeHtml(p.name || '')}</span>`
            + `<span class="we2-ops__item-meta">${escapeHtml(p.description || '')}</span>`
            + `</div>`;
          const acts = document.createElement('div');
          acts.className = 'we2-ops__item-actions';
          ['approve', 'reject'].forEach((act) => {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'we2-key we2-moss-key-sm';
            if (act === 'approve') b.dataset.tone = 'primary';
            else b.dataset.tone = 'alert';
            b.textContent = act === 'approve' ? '批准' : '拒绝';
            b.addEventListener('click', async () => {
              b.disabled = true;
              try {
                if (isSim()) {
                  simStore.hermes.pending_proposals = simStore.hermes.pending_proposals.filter((x) => x.id !== p.id);
                } else {
                  await fetchJson(`/api/brain/hermes-bridge/proposals/${encodeURIComponent(String(p.id))}/${act}`, { method: 'POST', body: '{}' });
                }
                await refresh();
              } catch (err) {
                b.disabled = false;
                onToast?.(err?.message || '处理提案失败', 'alert');
              }
            });
            acts.append(b);
          });
          row.append(acts);
          hermesProposalsEl.append(row);
        });
      }
    }

    // 2. Screen Companion
    const sc = cachedScreen || {};
    if (screenBadge) {
      screenBadge.textContent = sc.enabled ? 'ON' : 'OFF';
      screenBadge.dataset.state = sc.enabled ? 'ok' : 'idle';
    }
    if (screenEnabledEl) screenEnabledEl.checked = Boolean(sc.enabled);
    if (screenRemoteEl) screenRemoteEl.checked = sc.allow_remote_capture === true;
    if (screenMaxCharsEl && document.activeElement !== screenMaxCharsEl) screenMaxCharsEl.value = String(sc.max_chars ?? 680);
    if (screenBlockedEl && document.activeElement !== screenBlockedEl) screenBlockedEl.value = (sc.blocked_apps || []).join('\n');
    if (screenStatusEl && sc.target) {
      screenStatusEl.textContent = `TARGET: ${sc.target.model || '—'} (${sc.target.kind || 'unconfigured'})`;
    }

    // 3. Heartbeat Rules
    if (hbListEl) {
      const rules = Array.isArray(cachedHeartbeat?.rules) ? cachedHeartbeat.rules : [];
      hbListEl.replaceChildren();
      if (!rules.length) {
        hbListEl.innerHTML = '<div class="we2-ops__item-meta">暂无心跳调度规则。</div>';
      } else {
        rules.forEach((r) => {
          const row = document.createElement('div');
          row.className = 'we2-ops__item';
          row.innerHTML = `<div class="we2-ops__item-main">`
            + `<span class="we2-ops__item-title">${escapeHtml(r.name || r.slug)}</span>`
            + `<span class="we2-ops__item-meta">${escapeHtml(r.kind || '')} · ${escapeHtml(r.schedule_expr || '')}</span>`
            + `</div>`;
          const acts = document.createElement('div');
          acts.className = 'we2-ops__item-actions';

          const tog = document.createElement('button');
          tog.type = 'button';
          tog.className = 'we2-key we2-moss-key-sm';
          tog.setAttribute('aria-pressed', String(Boolean(r.enabled)));
          tog.textContent = r.enabled ? '已启用' : '已暂停';
          tog.addEventListener('click', async () => {
            tog.disabled = true;
            try {
              if (isSim()) { r.enabled = !r.enabled; renderAutonomyTab(); }
              else {
                await fetchJson('/api/brain/heartbeat/rules', { method: 'POST', body: JSON.stringify({ id: r.id, enabled: !r.enabled }) });
                await refresh();
              }
            } catch (err) { onToast?.(err?.message || '切换失败', 'alert'); }
            finally { tog.disabled = false; }
          });

          const dryBtn = document.createElement('button');
          dryBtn.type = 'button';
          dryBtn.className = 'we2-key we2-moss-key-sm';
          dryBtn.textContent = '试跑';
          dryBtn.addEventListener('click', async () => {
            dryBtn.disabled = true;
            try {
              const res = isSim()
                ? { triggered: true }
                : await fetchJson(`/api/brain/heartbeat/rules/${encodeURIComponent(String(r.id))}/run`, { method: 'POST', body: JSON.stringify({ dry_run: true }) });
              onToast?.(res?.triggered ? `规则「${r.name}」试跑命中触发条件` : `规则「${r.name}」跳过 (${res?.skipped || 'none'})`, 'focus');
            } catch (err) { onToast?.(err?.message || '试跑失败', 'alert'); }
            finally { dryBtn.disabled = false; }
          });

          const delBtn = document.createElement('button');
          delBtn.type = 'button';
          delBtn.className = 'we2-key we2-moss-key-sm';
          delBtn.dataset.tone = 'alert';
          delBtn.textContent = '删';
          delBtn.addEventListener('click', async () => {
            delBtn.disabled = true;
            try {
              if (isSim()) {
                simStore.heartbeat.rules = simStore.heartbeat.rules.filter((x) => x.id !== r.id);
                cachedHeartbeat = simStore.heartbeat;
                renderAutonomyTab();
              } else {
                await fetchJson(`/api/brain/heartbeat/rules/${encodeURIComponent(String(r.id))}`, { method: 'DELETE' });
                await refresh();
              }
            } catch (err) { delBtn.disabled = false; onToast?.(err?.message || '删除失败', 'alert'); }
          });
          acts.append(tog, dryBtn, delBtn);
          row.append(acts);
          hbListEl.append(row);
        });
      }
    }

    // 4. Proactive Pulse
    const pulse = cachedOverview?.pulse || simStore.pulse;
    const pcfg = pulse.config || {};
    if (pulseEnabledEl) pulseEnabledEl.checked = Boolean(pcfg.enabled);
    if (pulseDndEl) pulseDndEl.checked = Boolean(pcfg.dnd);
    if (pulseAutoQuietEl) pulseAutoQuietEl.checked = pcfg.auto_quiet_night !== false;
    if (pulseBypassEl) pulseBypassEl.checked = pcfg.critical_bypass_dnd !== false;
    const mutedSet = new Set(Array.isArray(pcfg.muted_kinds) ? pcfg.muted_kinds : []);
    pulseMuteChecks.forEach((chk) => { chk.checked = mutedSet.has(chk.dataset.pulseMute); });
    if (pulseQStartEl && document.activeElement !== pulseQStartEl) pulseQStartEl.value = String(pcfg.quiet_hours_start ?? 23);
    if (pulseQEndEl && document.activeElement !== pulseQEndEl) pulseQEndEl.value = String(pcfg.quiet_hours_end ?? 7);
    if (pulseBanditEl) {
      const bstats = pulse.bandit_stats || [];
      pulseBanditEl.textContent = bstats.length
        ? `BANDIT: ${bstats.slice(0, 4).map((b) => `${b.kind}=${Math.round((b.accept_rate ?? 0.5) * 100)}% (+${b.accepts ?? 0}/-${b.dismisses ?? 0})`).join(' · ')}`
        : 'BANDIT: COLD-START PRIOR';
    }
    if (pulseAlertsEl) {
      const alerts = Array.isArray(pulse.alerts) ? pulse.alerts : [];
      pulseAlertsEl.replaceChildren();
      if (!alerts.length) {
        pulseAlertsEl.innerHTML = '<div class="we2-ops__item-meta">暂无主动感知提醒。</div>';
      } else {
        alerts.slice(0, 8).forEach((al) => {
          const row = document.createElement('div');
          row.className = 'we2-ops__item';
          row.innerHTML = `<div class="we2-ops__item-main">`
            + `<span class="we2-ops__item-text"><span class="we2-tag" data-state="${al.dismissed ? 'idle' : (al.level === 'crit' ? 'crit' : 'warn')}">${escapeHtml(String(al.kind || 'pulse').toUpperCase())}</span> ${escapeHtml(al.title || '')}</span>`
            + `<span class="we2-ops__item-meta">${escapeHtml(al.body || '')}</span>`
            + `</div>`;
          if (!al.dismissed) {
            const acts = document.createElement('div');
            acts.className = 'we2-ops__item-actions';
            const ack = document.createElement('button');
            ack.type = 'button';
            ack.className = 'we2-key we2-moss-key-sm';
            ack.dataset.tone = 'primary';
            ack.textContent = '采纳';
            ack.addEventListener('click', async () => {
              ack.disabled = true;
              try {
                if (isSim()) { al.dismissed = true; renderAutonomyTab(); }
                else {
                  await fetchJson(`/api/proactive/alerts/${encodeURIComponent(String(al.id))}/dismiss`, { method: 'POST', body: JSON.stringify({ accepted: true }) });
                  await refresh();
                }
              } catch (err) { ack.disabled = false; onToast?.(err?.message || '操作失败', 'alert'); }
            });
            acts.append(ack);
            row.append(acts);
          }
          pulseAlertsEl.append(row);
        });
      }
    }

    // 5. Jobs / Watchers / Routines / Skills
    const jobs = cachedOverview?.jobs || simStore.jobs;
    if (jobsListEl) {
      jobsListEl.innerHTML = jobs.length
        ? jobs.slice(0, 6).map((j) => (
            `<div class="we2-ops__item"><div class="we2-ops__item-main">`
            + `<span class="we2-ops__item-title"><span class="we2-tag" data-state="${j.status === 'done' ? 'ok' : 'warn'}">J#${escapeHtml(String(j.id))} ${j.progress ?? 0}%</span> ${escapeHtml(j.title || '')}</span>`
            + `<span class="we2-ops__item-meta">${escapeHtml(j.step_text || '')}</span>`
            + `</div></div>`
          )).join('')
        : '<div class="we2-ops__item-meta">暂无后台任务。</div>';
    }

    const watchers = cachedOverview?.watchers || simStore.watchers;
    if (watchersListEl) {
      watchersListEl.replaceChildren();
      if (!watchers.length) {
        watchersListEl.innerHTML = '<div class="we2-ops__item-meta">暂无文件监听。</div>';
      } else {
        watchers.slice(0, 6).forEach((w) => {
          const row = document.createElement('div');
          row.className = 'we2-ops__item';
          row.innerHTML = `<div class="we2-ops__item-main"><span class="we2-ops__item-title">${escapeHtml(w.name || '')}</span><span class="we2-ops__item-meta">${escapeHtml(w.file_path || '')} · /${escapeHtml(w.pattern || '')}/</span></div>`;
          const del = document.createElement('button');
          del.type = 'button';
          del.className = 'we2-key we2-moss-key-sm';
          del.dataset.tone = 'alert';
          del.textContent = '移';
          del.addEventListener('click', async () => {
            del.disabled = true;
            try {
              if (isSim()) { simStore.watchers = simStore.watchers.filter((x) => x.id !== w.id); renderAutonomyTab(); }
              else { await fetchJson(`/api/watchers/${encodeURIComponent(String(w.id))}`, { method: 'DELETE' }); await refresh(); }
            } catch (err) { del.disabled = false; onToast?.(err?.message || '移除失败', 'alert'); }
          });
          row.append(del);
          watchersListEl.append(row);
        });
      }
    }

    const routines = cachedOverview?.routines || simStore.routines;
    if (routinesListEl) {
      routinesListEl.replaceChildren();
      if (!routines.length) {
        routinesListEl.innerHTML = '<div class="we2-ops__item-meta">暂无周期例行任务。</div>';
      } else {
        routines.slice(0, 6).forEach((rt) => {
          const row = document.createElement('div');
          row.className = 'we2-ops__item';
          row.innerHTML = `<div class="we2-ops__item-main"><span class="we2-ops__item-title">${escapeHtml(rt.name || '')}</span><span class="we2-ops__item-meta">${escapeHtml(rt.schedule_label || rt.schedule || '')}</span></div>`;
          const acts = document.createElement('div');
          acts.className = 'we2-ops__item-actions';
          const tog = document.createElement('button');
          tog.type = 'button';
          tog.className = 'we2-key we2-moss-key-sm';
          tog.textContent = rt.enabled ? '停' : '启';
          tog.addEventListener('click', async () => {
            tog.disabled = true;
            try {
              if (isSim()) { rt.enabled = !rt.enabled; renderAutonomyTab(); }
              else { await fetchJson(`/api/routines/${encodeURIComponent(String(rt.id))}/toggle`, { method: 'POST', body: JSON.stringify({ enabled: !rt.enabled }) }); await refresh(); }
            } catch (err) { tog.disabled = false; onToast?.(err?.message || '切换失败', 'alert'); }
          });
          const del = document.createElement('button');
          del.type = 'button';
          del.className = 'we2-key we2-moss-key-sm';
          del.dataset.tone = 'alert';
          del.textContent = '删';
          del.addEventListener('click', async () => {
            del.disabled = true;
            try {
              if (isSim()) { simStore.routines = simStore.routines.filter((x) => x.id !== rt.id); renderAutonomyTab(); }
              else { await fetchJson(`/api/routines/${encodeURIComponent(String(rt.id))}`, { method: 'DELETE' }); await refresh(); }
            } catch (err) { del.disabled = false; onToast?.(err?.message || '删除失败', 'alert'); }
          });
          acts.append(tog, del);
          row.append(acts);
          routinesListEl.append(row);
        });
      }
    }

    const skills = cachedOverview?.skills || simStore.skills;
    if (skillsListEl) {
      skillsListEl.replaceChildren();
      if (!skills.length) {
        skillsListEl.innerHTML = '<div class="we2-ops__item-meta">暂无自定义技能。</div>';
      } else {
        skills.forEach((sk) => {
          const row = document.createElement('div');
          row.className = 'we2-ops__item';
          row.innerHTML = `<div class="we2-ops__item-main"><span class="we2-ops__item-title">${escapeHtml(sk.name || '')}</span><span class="we2-ops__item-meta">${escapeHtml(sk.description || sk.prompt || '')}</span></div>`;
          const acts = document.createElement('div');
          acts.className = 'we2-ops__item-actions';
          const run = document.createElement('button');
          run.type = 'button';
          run.className = 'we2-key we2-moss-key-xs';
          run.dataset.tone = 'ueg';
          run.textContent = '执行';
          run.addEventListener('click', () => {
            if (!isSim()) {
              void fetchJson('/api/skills', { method: 'POST', body: JSON.stringify({ mark_used: sk.id }) }).catch(() => {});
            }
            close();
            onSendPrompt?.(sk.prompt);
          });
          const del = document.createElement('button');
          del.type = 'button';
          del.className = 'we2-key we2-moss-key-xs we2-key--ghost-danger';
          del.textContent = '删除';
          del.addEventListener('click', async () => {
            del.disabled = true;
            try {
              if (isSim()) { simStore.skills = simStore.skills.filter((x) => x.id !== sk.id); renderAutonomyTab(); }
              else { await fetchJson(`/api/skills/${encodeURIComponent(String(sk.id))}`, { method: 'DELETE' }); await refresh(); }
            } catch (err) { del.disabled = false; onToast?.(err?.message || '删除失败', 'alert'); }
          });
          acts.append(run, del);
          row.append(acts);
          skillsListEl.append(row);
        });
      }
    }
  }

  function renderIotTab() {
    const iot = cachedOverview?.iot || simStore.iot;
    const cfg = iot.config || {};
    // NEVER prefill plaintext HA token — display boolean/hint badge ONLY!
    if (haUrlEl && document.activeElement !== haUrlEl) haUrlEl.value = cfg.ha_url || '';
    if (haModeEl && document.activeElement !== haModeEl) haModeEl.value = cfg.ha_mode || 'dry_run';
    if (haEnabledEl) haEnabledEl.checked = Boolean(cfg.ha_enabled);
    if (haTokenFlag) {
      haTokenFlag.textContent = cfg.ha_token_configured ? `TOKEN SET ${cfg.ha_token_hint || ''}`.trim() : 'TOKEN UNSET';
      haTokenFlag.dataset.state = cfg.ha_token_configured ? 'ok' : 'idle';
    }

    renderHwFrame(iot.hardware_frame || {});
    const sen = iot.hardware_sensors || {};
    if (hwSenPresEl) hwSenPresEl.textContent = sen.person_present === true ? '在席 PRESENT' : sen.person_present === false ? '离席 AWAY' : '待检 STANDBY';
    if (hwSenDistEl) hwSenDistEl.textContent = sen.distance_cm != null ? `${sen.distance_cm} cm` : '-- cm';
    if (hwSenLuxEl) hwSenLuxEl.textContent = sen.ambient_lux != null ? `${sen.ambient_lux} lux` : '-- lux';
    if (hwSenTempEl) hwSenTempEl.textContent = sen.chassis_temp_c != null ? `${sen.chassis_temp_c} °C` : '-- °C';

    if (haEntitiesEl) {
      const entities = Array.isArray(cachedHaEntities) ? cachedHaEntities : [];
      haEntitiesEl.replaceChildren();
      if (!entities.length) {
        haEntitiesEl.innerHTML = '<div class="we2-ops__item-meta">暂无 HA 设备实体。</div>';
      } else {
        entities.slice(0, 12).forEach((e) => {
          const dom = String(e.entity_id || '').split('.')[0].toLowerCase();
          const stRaw = String(e.state || 'unknown');
          const stLow = stRaw.toLowerCase();
          const stLabel = stLow === 'scening' ? 'SCENE READY' : stRaw.toUpperCase();
          const stTone = (stLow === 'on' || stLow === 'playing') ? 'ok' : (stLow === 'cool' || stLow === 'heat' || stLow === 'scening' ? 'live' : 'idle');
          const tile = document.createElement('div');
          tile.className = 'we2-ha-tile';
          tile.innerHTML = `
            <div class="we2-ha-tile__top">
              <span class="we2-tag" data-state="live">${escapeHtml(dom.toUpperCase() || 'DEV')}</span>
              <span class="we2-tag" data-state="${stTone}">${escapeHtml(stLabel)}</span>
            </div>
            <strong class="we2-ha-tile__name">${escapeHtml(e.friendly_name || e.entity_id)}</strong>
            <div class="we2-ha-tile__foot">
              <small>${escapeHtml(e.entity_id)}</small>
            </div>`;
          if (['light', 'switch', 'fan'].includes(dom)) {
            const tog = document.createElement('button');
            tog.type = 'button';
            tog.className = 'we2-key we2-moss-key-xs';
            tog.dataset.tone = stLow === 'on' ? 'ueg' : '';
            tog.textContent = stLow === 'on' ? '关闭' : '开启';
            tog.addEventListener('click', async () => {
              tog.disabled = true;
              try {
                if (isSim()) {
                  e.state = e.state === 'on' ? 'off' : 'on';
                  renderIotTab();
                } else {
                  await fetchJson('/api/ha/service', { method: 'POST', body: JSON.stringify({ entity_id: e.entity_id, service: 'toggle' }) });
                  await refreshIotLists();
                }
              } catch (err) {
                onToast?.(err?.message || '调用 HA 服务失败', 'alert');
              } finally {
                tog.disabled = false;
              }
            });
            tile.querySelector('.we2-ha-tile__foot')?.append(tog);
          }
          haEntitiesEl.append(tile);
        });
      }
    }

    if (mcpListEl) {
      const srvs = Array.isArray(cachedMcpServers) ? cachedMcpServers : [];
      mcpListEl.replaceChildren();
      if (!srvs.length) {
        mcpListEl.innerHTML = '<div class="we2-ops__item-meta">暂无已配置的 MCP 服务器。</div>';
      } else {
        srvs.forEach((srv) => {
          const ep = srv.transport === 'streamable_http'
            ? (srv.url || '')
            : `${srv.command || ''} ${Array.isArray(srv.args) ? srv.args.join(' ') : ''}`.trim();
          const tCnt = srv.tools && typeof srv.tools === 'object' ? Object.keys(srv.tools).length : 0;
          const row = document.createElement('div');
          row.className = 'we2-ops__item';
          row.innerHTML = `<div class="we2-ops__item-main">`
            + `<span class="we2-ops__item-title"><span class="we2-tag" data-state="live">${escapeHtml(String(srv.transport || 'stdio').toUpperCase())}</span> ${escapeHtml(srv.name || '')} <span class="we2-tag" data-state="ok">TOOLS ${tCnt}</span></span>`
            + `<span class="we2-ops__item-meta we2-mcp-ep" title="${escapeHtml(ep)}">${escapeHtml(ep)}</span>`
            + `</div>`;
          const acts = document.createElement('div');
          acts.className = 'we2-ops__item-actions';

          const testBtn = document.createElement('button');
          testBtn.type = 'button';
          testBtn.className = 'we2-key we2-moss-key-xs';
          testBtn.dataset.tone = 'ueg';
          testBtn.textContent = '探测';
          testBtn.addEventListener('click', async () => {
            testBtn.disabled = true;
            try {
              const res = isSim()
                ? { ok: true, server_name: srv.name, tools: Object.keys(srv.tools || {}) }
                : await fetchJson('/api/mcp/test', { method: 'POST', body: JSON.stringify({ name: srv.name }) });
              const cnt = Array.isArray(res?.tools) ? res.tools.length : 0;
              if (mcpMsgEl) mcpMsgEl.textContent = res?.ok ? `${srv.name} 连通正常 (${cnt} tools)` : (res?.error || '探测失败');
            } catch (err) {
              if (mcpMsgEl) mcpMsgEl.textContent = err?.message || '探测失败';
            } finally {
              testBtn.disabled = false;
            }
          });

          const delBtn = document.createElement('button');
          delBtn.type = 'button';
          delBtn.className = 'we2-key we2-moss-key-xs we2-key--ghost-danger';
          delBtn.textContent = '删除';
          delBtn.addEventListener('click', async () => {
            delBtn.disabled = true;
            try {
              if (isSim()) {
                simStore.mcpServers = simStore.mcpServers.filter((x) => x.name !== srv.name);
                cachedMcpServers = simStore.mcpServers;
                renderIotTab();
              } else {
                await fetchJson(`/api/mcp/servers/${encodeURIComponent(srv.name)}`, { method: 'DELETE' });
                await refreshIotLists();
              }
            } catch (err) {
              delBtn.disabled = false;
              if (mcpMsgEl) mcpMsgEl.textContent = err?.message || '删除失败';
            }
          });
          acts.append(testBtn, delBtn);
          row.append(acts);
          mcpListEl.append(row);
        });
      }
    }
    syncHwStream();
  }

  async function refreshIotLists() {
    if (!isAdmin()) return;
    if (isSim()) {
      cachedHaEntities = simStore.haEntities;
      cachedMcpServers = simStore.mcpServers;
      renderIotTab();
      return;
    }
    const [haRes, mcpRes] = await Promise.all([
      fetchJson('/api/ha/entities').catch(() => ({ entities: [] })),
      fetchJson('/api/mcp/servers').catch(() => ({ servers: [] })),
    ]);
    cachedHaEntities = Array.isArray(haRes?.entities) ? haRes.entities : [];
    cachedMcpServers = Array.isArray(mcpRes?.servers) ? mcpRes.servers : [];
    renderIotTab();
  }

  async function refresh() {
    if (!isAdmin() || refreshing) return;
    refreshing = true;
    try {
      if (isSim()) {
        cachedOverview = {
          rsi: simStore.rsi,
          sag: { event_count: 14, entity_count: 9, edge_count: 16, invalidated_count: 0, top_entities: [{ name: '550W', degree: 6 }, { name: 'OmniVoice', degree: 4 }] },
          pulse: simStore.pulse,
          iot: simStore.iot,
          jobs: simStore.jobs,
          watchers: simStore.watchers,
          routines: simStore.routines,
          skills: simStore.skills,
          world_model: { generation_id: 4, summary: '模拟世界模型就绪。', world_model: { active_projects: ['550W WE2'], key_collaborators: ['OP-01'], focus_topics: ['全双工语音', '显存互斥'] } },
        };
        cachedSoul = simStore.soul;
        cachedSagSources = simStore.sagSources;
        cachedTimeline = simStore.timeline;
        cachedHermes = simStore.hermes;
        cachedHermesMirror = simStore.mirror;
        cachedScreen = simStore.screen;
        cachedSleep = simStore.sleep;
        cachedHeartbeat = simStore.heartbeat;
        cachedHaEntities = simStore.haEntities;
        cachedMcpServers = simStore.mcpServers;
      } else {
        const [ov, soul, sagSrc, tl, hermes, mirror, screen, sleep, hb, ha, mcp, rd] = await Promise.all([
          fetchJson('/api/brain/overview').catch(() => null),
          fetchJson('/api/soul').catch(() => null),
          fetchJson('/api/brain/sag/sources').catch(() => null),
          fetchJson('/api/brain/emotions/timeline').catch(() => null),
          fetchJson('/api/brain/hermes-bridge').catch(() => null),
          fetchJson('/api/brain/hermes-interop').catch(() => null),
          fetchJson('/api/brain/screen-companion').catch(() => null),
          fetchJson('/api/brain/sleep-distill').catch(() => null),
          fetchJson('/api/brain/heartbeat').catch(() => null),
          fetchJson('/api/ha/entities').catch(() => null),
          fetchJson('/api/mcp/servers').catch(() => null),
          api?.fetchReadiness?.().catch(() => null) || Promise.resolve(null),
        ]);
        cachedOverview = ov || cachedOverview;
        cachedSoul = soul || cachedSoul;
        cachedSagSources = sagSrc || cachedSagSources;
        cachedTimeline = tl || cachedTimeline;
        cachedHermes = hermes || cachedHermes;
        cachedHermesMirror = mirror || cachedHermesMirror;
        cachedScreen = screen || cachedScreen;
        cachedSleep = sleep || cachedSleep;
        cachedHeartbeat = hb || cachedHeartbeat;
        cachedHaEntities = Array.isArray(ha?.entities) ? ha.entities : [];
        cachedMcpServers = Array.isArray(mcp?.servers) ? mcp.servers : [];
        cachedReadiness = rd || cachedReadiness;
      }

      const frags = extractNeuralFragments(cachedOverview, cachedSoul);
      onMemoryFragments?.(frags);

      renderExecutiveKpiBar();
      renderSoulTab();
      renderSagTab();
      renderRsiTab();
      renderAutonomyTab();
      renderIotTab();
    } catch (err) {
      onLog?.({ source: 'BRAIN', text: `中枢刷新异常：${err?.message || err}`, level: 'warn' });
    } finally {
      refreshing = false;
    }
  }

  function setTab(tabId) {
    const valid = TABS.some((t) => t.id === tabId) ? tabId : 'soul';
    activeTab = valid;
    tabBtns.forEach((b) => { b.setAttribute('aria-selected', String(b.dataset.brainTab === valid)); });
    panes.forEach((p) => { p.hidden = !isAdmin() || p.dataset.brainPane !== valid; });
    if (valid === 'sag' && isAdmin()) requestAnimationFrame(() => drawSagChart());
    if (valid === 'rsi' && isAdmin()) requestAnimationFrame(() => drawEmotionTimeline());
    if (valid === 'iot' && isAdmin()) requestAnimationFrame(() => drawGimbalRadar());
    syncHwStream();
  }

  function syncAccessUi() {
    const admin = isAdmin();
    if (restrictedEl) restrictedEl.hidden = admin;
    if (kpiBarEl) kpiBarEl.hidden = !admin;
    if (tabListEl) tabListEl.hidden = !admin;
    if (refreshAllBtn) refreshAllBtn.hidden = !admin;
    panes.forEach((p) => { p.hidden = !admin || p.dataset.brainPane !== activeTab; });
    if (!admin) closeHwStream();
  }

  function open(tab = activeTab) {
    if (!dialogEl.open) dialogEl.showModal();
    syncAccessUi();
    if (!isAdmin()) return;
    setTab(tab);
    void refresh();
  }

  function close() {
    closeHwStream();
    if (dialogEl.open) dialogEl.close();
  }

  function syncAuth(auth) {
    authState = {
      role: auth?.role === 'CS' || auth?.is_admin ? 'CS' : 'C',
      is_admin: Boolean(auth?.role === 'CS' || auth?.is_admin),
    };
    syncAccessUi();
    if (!isAdmin() && dialogEl.open) close();
    else if (isAdmin() && dialogEl.open) void refresh();
  }

  // ── Event Handlers ──
  tabBtns.forEach((b) => b.addEventListener('click', () => setTab(b.dataset.brainTab)));
  refreshAllBtn?.addEventListener('click', () => { void refresh(); });

  // Soul events
  soulSleepToggle?.addEventListener('click', async () => {
    if (!isAdmin()) return;
    const next = !Boolean(cachedSleep?.enabled);
    soulSleepToggle.disabled = true;
    try {
      if (isSim()) {
        simStore.sleep.enabled = next;
        cachedSleep = simStore.sleep;
      } else {
        cachedSleep = await fetchJson('/api/brain/sleep-distill/config', { method: 'POST', body: JSON.stringify({ enabled: next }) });
      }
      renderSoulTab();
      onToast?.(next ? '已开启休眠期语义归纳。' : '已关闭休眠期语义归纳。', 'ok');
    } catch (err) {
      onToast?.(err?.message || '设置失败', 'alert');
    } finally {
      soulSleepToggle.disabled = false;
    }
  });

  soulConsolidateBtn?.addEventListener('click', async () => {
    if (!isAdmin()) return;
    soulConsolidateBtn.disabled = true;
    try {
      if (!isSim()) {
        const res = await fetchJson('/api/brain/consolidate', { method: 'POST', body: JSON.stringify({ llm_distill: true }) });
        if (res.overview) cachedOverview = res.overview;
      }
      if (soulStatusEl) soulStatusEl.textContent = '已完成记忆整编与世界模型刷新。';
      await refresh();
    } catch (err) {
      if (soulStatusEl) soulStatusEl.textContent = err?.message || '整编失败';
    } finally {
      soulConsolidateBtn.disabled = false;
    }
  });

  soulDistillBtn?.addEventListener('click', async () => {
    if (!isAdmin()) return;
    soulDistillBtn.disabled = true;
    try {
      if (!isSim()) {
        const res = await fetchJson('/api/soul/distill', { method: 'POST', body: '{}' });
        if (res.soul) cachedSoul = res.soul;
        if (res.overview) cachedOverview = res.overview;
      }
      if (soulStatusEl) soulStatusEl.textContent = '已完成灵魂档案蒸馏同步。';
      renderSoulTab();
    } catch (err) {
      if (soulStatusEl) soulStatusEl.textContent = err?.message || '蒸馏失败';
    } finally {
      soulDistillBtn.disabled = false;
    }
  });

  soulExportBtn?.addEventListener('click', async () => {
    if (!isAdmin()) return;
    soulExportBtn.disabled = true;
    try {
      const res = isSim()
        ? { combined_markdown: '# SOUL.md (SIM)\n- 550W 绝对理性与事实优先。' }
        : await fetchJson('/api/soul/export');
      lastExportMd = res?.combined_markdown || '';
      if (soulExportPre) soulExportPre.textContent = lastExportMd;
      if (soulExportBox) soulExportBox.hidden = !lastExportMd;
    } catch (err) {
      if (soulStatusEl) soulStatusEl.textContent = err?.message || '导出失败';
    } finally {
      soulExportBtn.disabled = false;
    }
  });

  soulExportCopyBtn?.addEventListener('click', async () => {
    if (!lastExportMd) return;
    const ok = await copyText(lastExportMd);
    onToast?.(ok ? '已复制灵魂档案 Markdown。' : '复制失败', ok ? 'ok' : 'alert');
  });

  soulExportDlBtn?.addEventListener('click', () => {
    if (!lastExportMd) return;
    const url = URL.createObjectURL(new Blob([lastExportMd], { type: 'text/markdown;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `moss-soul-archive-${new Date().toISOString().slice(0, 10)}.md`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  soulProfForm?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!isAdmin()) return;
    const key = soulProfKey?.value?.trim();
    const value = soulProfVal?.value?.trim();
    const category = soulProfCat?.value || 'preference';
    if (!key || !value) return;
    try {
      if (isSim()) {
        simStore.soul.profile = [{ category, key, value, source: 'user_edit', salience: 1.25 }, ...simStore.soul.profile.filter((p) => p.key !== key)];
        cachedSoul = simStore.soul;
      } else {
        const res = await fetchJson('/api/soul/profile', { method: 'POST', body: JSON.stringify({ category, key, value, salience: 1.25 }) });
        cachedSoul = res.soul || cachedSoul;
      }
      if (soulProfKey) soulProfKey.value = '';
      if (soulProfVal) soulProfVal.value = '';
      renderSoulTab();
      onToast?.('已保存画像特征。', 'ok');
    } catch (err) {
      onToast?.(err?.message || '保存画像失败', 'alert');
    }
  });

  soulBeliefForm?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!isAdmin()) return;
    const statement = soulBeliefInput?.value?.trim();
    const scope = soulBeliefScope?.value || 'habit';
    if (!statement) return;
    try {
      if (isSim()) {
        simStore.soul.beliefs.push({ id: Date.now(), scope, statement, status: 'active', confidence: 0.88, pinned: 0 });
        cachedSoul = simStore.soul;
      } else {
        const res = await fetchJson('/api/soul/beliefs', { method: 'POST', body: JSON.stringify({ scope, statement }) });
        cachedSoul = res.soul || cachedSoul;
      }
      if (soulBeliefInput) soulBeliefInput.value = '';
      renderSoulTab();
      onToast?.('已新增核心信念。', 'ok');
    } catch (err) {
      onToast?.(err?.message || '新增信念失败', 'alert');
    }
  });

  soulMemForm?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const text = soulMemInput?.value?.trim();
    if (!text) return;
    try {
      await api?.postAction?.('remember', { text });
      if (soulMemInput) soulMemInput.value = '';
      renderSoulTab();
      onToast?.('已写入长期记忆。', 'ok');
    } catch (err) {
      onToast?.(err?.message || '写入记忆失败', 'alert');
    }
  });

  // SAG events
  sagFolderForm?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!isAdmin()) return;
    const path = sagFolderInput?.value?.trim();
    if (!path) return;
    try {
      if (isSim()) {
        simStore.sagSources.folders.push({ id: Date.now(), label: '', path, file_count: 3, chunk_count: 9 });
        cachedSagSources = simStore.sagSources;
        renderSagTab();
      } else {
        await fetchJson('/api/brain/sag/folders', { method: 'POST', body: JSON.stringify({ path, label: '', recursive: true }) });
        await refresh();
      }
      if (sagFolderInput) sagFolderInput.value = '';
      if (sagSourcesStatus) sagSourcesStatus.textContent = `已挂载目录：${path}`;
    } catch (err) {
      if (sagSourcesStatus) sagSourcesStatus.textContent = err?.message || '挂载失败';
    }
  });

  sagUrlForm?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!isAdmin()) return;
    const url = sagUrlInput?.value?.trim();
    if (!url) return;
    try {
      const res = isSim()
        ? { chunks: 4 }
        : await fetchJson('/api/brain/sag/clip-url', { method: 'POST', body: JSON.stringify({ url, title: '' }) });
      if (sagUrlInput) sagUrlInput.value = '';
      if (sagSourcesStatus) sagSourcesStatus.textContent = `网页剪藏入库完成 (${res.chunks ?? 0} 切片)`;
      await refresh();
    } catch (err) {
      if (sagSourcesStatus) sagSourcesStatus.textContent = err?.message || '网页剪藏失败';
    }
  });

  sagSyncAllBtn?.addEventListener('click', async () => {
    if (!isAdmin()) return;
    sagSyncAllBtn.disabled = true;
    try {
      if (!isSim()) await fetchJson('/api/brain/sag/folders/sync-all', { method: 'POST', body: '{}' });
      if (sagSourcesStatus) sagSourcesStatus.textContent = '已完成全部分析目录增量 SHA-256 同步。';
      await refresh();
    } catch (err) {
      if (sagSourcesStatus) sagSourcesStatus.textContent = err?.message || '同步失败';
    } finally {
      sagSyncAllBtn.disabled = false;
    }
  });

  sagReindexBtn?.addEventListener('click', async () => {
    if (!isAdmin()) return;
    sagReindexBtn.disabled = true;
    try {
      const res = isSim() ? { reindexed: 14 } : await fetchJson('/api/brain/sag/reindex', { method: 'POST', body: '{}' });
      if (sagSourcesStatus) sagSourcesStatus.textContent = res?.skipped ? 'BGE 模型未就绪，已跳过重建' : `BGE-512D 向量重建完成 (${res?.reindexed ?? 0})`;
      await refresh();
    } catch (err) {
      if (sagSourcesStatus) sagSourcesStatus.textContent = err?.message || '重建索引失败';
    } finally {
      sagReindexBtn.disabled = false;
    }
  });

  sagSearchForm?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!isAdmin() || !sagSearchResult) return;
    const q = sagSearchInput?.value?.trim();
    if (!q) return;
    sagSearchResult.textContent = '正在执行混合向量 + 超边检索…';
    try {
      const res = isSim()
        ? { evidence_text: `[SIM] 命中关于「${q}」的知识节点与超边关系。` }
        : await fetchJson('/api/sag/query', {
            method: 'POST',
            body: JSON.stringify({ query: q, limit: 6, hops: 1, include_invalidated: Boolean(sagIncludeStale?.checked) }),
          });
      sagSearchResult.textContent = res?.evidence_text || JSON.stringify(res?.events || [], null, 2) || '未命中相关条目。';
    } catch (err) {
      sagSearchResult.textContent = err?.message || '检索失败';
    }
  });

  sagIngestForm?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!isAdmin()) return;
    const fpath = sagFileInput?.value?.trim();
    const title = sagTitleInput?.value?.trim();
    const content = sagContentInput?.value?.trim();
    try {
      if (fpath) {
        const res = isSim() ? { ingested: 2 } : await fetchJson('/api/sag/ingest', { method: 'POST', body: JSON.stringify({ file_path: fpath }) });
        if (sagIngestMsg) sagIngestMsg.textContent = `已导入文件：${res?.ingested ?? 0} 个节点`;
        if (sagFileInput) sagFileInput.value = '';
      } else if (content) {
        const res = isSim() ? { event: { id: 999 } } : await fetchJson('/api/sag/ingest', { method: 'POST', body: JSON.stringify({ title, content }) });
        if (sagIngestMsg) sagIngestMsg.textContent = `已入库节点 E#${res?.event?.id ?? ''}`;
        if (sagTitleInput) sagTitleInput.value = '';
        if (sagContentInput) sagContentInput.value = '';
      }
      await refresh();
    } catch (err) {
      if (sagIngestMsg) sagIngestMsg.textContent = err?.message || '入库失败';
    }
  });

  sagInvForm?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!isAdmin()) return;
    const eid = Number.parseInt(sagInvId?.value || '0', 10);
    if (!eid || eid <= 0) return;
    const byId = Number.parseInt(sagInvBy?.value || '0', 10);
    try {
      if (!isSim()) {
        const payload = byId > 0 ? { event_id: eid, invalidated_by_id: byId } : { event_id: eid };
        await fetchJson('/api/sag/invalidate', { method: 'POST', body: JSON.stringify(payload) });
      }
      if (sagInvMsg) sagInvMsg.textContent = `已将 E#${eid} 标记废止`;
      if (sagInvId) sagInvId.value = '';
      if (sagInvBy) sagInvBy.value = '';
      await refresh();
    } catch (err) {
      if (sagInvMsg) sagInvMsg.textContent = err?.message || '废止失败';
    }
  });

  // RSI events
  rsiIterBtn?.addEventListener('click', async () => {
    if (!isAdmin()) return;
    rsiIterBtn.disabled = true;
    try {
      const res = isSim() ? { cycle: { summary: 'SIM 反思迭代完成' } } : await fetchJson('/api/rsi/iterate', { method: 'POST', body: '{}' });
      if (rsiStatusEl) rsiStatusEl.textContent = res?.cycle?.summary || 'RSI 反思迭代完成';
      await refresh();
    } catch (err) {
      if (rsiStatusEl) rsiStatusEl.textContent = err?.message || '迭代失败';
    } finally {
      rsiIterBtn.disabled = false;
    }
  });

  rsiEvalBtn?.addEventListener('click', async () => {
    if (!isAdmin()) return;
    rsiEvalBtn.disabled = true;
    try {
      const res = isSim()
        ? { eval: { composite_score: 0.94, playbook_recall_rate: 0.92, rule_grounding_rate: 0.96, total_episodes: 8 } }
        : await fetchJson('/api/rsi/eval', { method: 'POST', body: '{}' });
      const ev = res?.eval || {};
      if (rsiStatusEl) {
        rsiStatusEl.textContent = `DPO Eval: ${(Number(ev.composite_score || 0) * 100).toFixed(0)}% · Recall ${(Number(ev.playbook_recall_rate || 0) * 100).toFixed(0)}% · Episodes ${ev.total_episodes ?? 0}`;
      }
    } catch (err) {
      if (rsiStatusEl) rsiStatusEl.textContent = err?.message || '评测失败';
    } finally {
      rsiEvalBtn.disabled = false;
    }
  });

  // Autonomy events
  hermesProbeBtn?.addEventListener('click', async () => {
    if (!isAdmin()) return;
    hermesProbeBtn.disabled = true;
    try {
      const res = isSim() ? { reachable: false, latency_ms: 0 } : await fetchJson('/api/brain/hermes-bridge/probe', { method: 'POST', body: '{}' });
      if (hermesStatusEl) hermesStatusEl.textContent = res?.reachable ? `HERMES ONLINE (${res.latency_ms}ms)` : 'HERMES UNREACHABLE';
    } catch (err) {
      if (hermesStatusEl) hermesStatusEl.textContent = err?.message || '探测失败';
    } finally {
      hermesProbeBtn.disabled = false;
    }
  });

  hermesSyncBtn?.addEventListener('click', async () => {
    if (!isAdmin()) return;
    hermesSyncBtn.disabled = true;
    try {
      const res = isSim() ? { memory: { files: ['SOUL.md'] }, skills: { skill_count: 2 } } : await fetchJson('/api/brain/hermes-interop/sync', { method: 'POST', body: '{}' });
      cachedHermesMirror = { ...res?.memory, skill_count: res?.skills?.skill_count };
      renderAutonomyTab();
      onToast?.('Hermes 镜像已同步。', 'ok');
    } catch (err) {
      if (hermesStatusEl) hermesStatusEl.textContent = err?.message || '镜像同步失败';
    } finally {
      hermesSyncBtn.disabled = false;
    }
  });

  hermesForm?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!isAdmin()) return;
    const payload = {
      enabled: Boolean(hermesEnabledEl?.checked),
      base_url: hermesUrlEl?.value?.trim() || 'http://127.0.0.1:8642',
      model: hermesModelEl?.value?.trim() || 'hermes-agent',
      write_approval_required: Boolean(hermesApprovalEl?.checked),
    };
    const newKey = hermesKeyEl?.value?.trim();
    if (newKey) payload.api_key = newKey;
    try {
      if (isSim()) {
        Object.assign(simStore.hermes, payload, newKey ? { has_api_key: true } : {});
        cachedHermes = simStore.hermes;
      } else {
        cachedHermes = await fetchJson('/api/brain/hermes-bridge/config', { method: 'POST', body: JSON.stringify(payload) });
      }
      if (hermesKeyEl) hermesKeyEl.value = '';
      renderAutonomyTab();
      onToast?.('Hermes Bridge 配置已保存。', 'ok');
    } catch (err) {
      if (hermesStatusEl) hermesStatusEl.textContent = err?.message || '保存失败';
    }
  });

  screenForm?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!isAdmin()) return;
    const payload = {
      enabled: Boolean(screenEnabledEl?.checked),
      allow_remote_capture: Boolean(screenRemoteEl?.checked),
      max_chars: Number(screenMaxCharsEl?.value || 680),
      blocked_apps: String(screenBlockedEl?.value || '').split('\n').map((x) => x.trim()).filter(Boolean),
    };
    try {
      if (isSim()) {
        Object.assign(simStore.screen, payload);
        cachedScreen = simStore.screen;
      } else {
        cachedScreen = await fetchJson('/api/brain/screen-companion/config', { method: 'POST', body: JSON.stringify(payload) });
      }
      renderAutonomyTab();
      onToast?.('屏幕伴侣配置已保存。', 'ok');
    } catch (err) {
      if (screenStatusEl) screenStatusEl.textContent = err?.message || '保存失败';
    }
  });

  hbForm?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!isAdmin()) return;
    const name = hbNameEl?.value?.trim();
    const kind = hbKindEl?.value || 'morning_briefing';
    const schedule_expr = hbSchedEl?.value?.trim();
    if (!name || !schedule_expr) return;
    try {
      const payload = { slug: nextRuleSlug(), name, kind, schedule_expr };
      if (isSim()) {
        simStore.heartbeat.rules.push({ id: Date.now(), enabled: true, ...payload });
        cachedHeartbeat = simStore.heartbeat;
        renderAutonomyTab();
      } else {
        await fetchJson('/api/brain/heartbeat/rules', { method: 'POST', body: JSON.stringify(payload) });
        await refresh();
      }
      if (hbNameEl) hbNameEl.value = '';
      onToast?.('已创建心跳规则。', 'ok');
    } catch (err) {
      onToast?.(err?.message || '创建心跳规则失败', 'alert');
    }
  });

  pulseCfgForm?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!isAdmin()) return;
    const payload = {
      enabled: Boolean(pulseEnabledEl?.checked),
      dnd: Boolean(pulseDndEl?.checked),
      auto_quiet_night: Boolean(pulseAutoQuietEl?.checked),
      critical_bypass_dnd: Boolean(pulseBypassEl?.checked),
      muted_kinds: pulseMuteChecks.filter((c) => c.checked).map((c) => c.dataset.pulseMute),
      quiet_hours_start: Math.max(0, Math.min(23, Math.trunc(Number(pulseQStartEl?.value || 23)))),
      quiet_hours_end: Math.max(0, Math.min(23, Math.trunc(Number(pulseQEndEl?.value || 7)))),
    };
    try {
      if (isSim()) {
        Object.assign(simStore.pulse.config, payload);
        renderAutonomyTab();
      } else {
        await fetchJson('/api/proactive/config', { method: 'POST', body: JSON.stringify(payload) });
        await refresh();
      }
      onToast?.('Pulse 配置已保存。', 'ok');
    } catch (err) {
      onToast?.(err?.message || '保存失败', 'alert');
    }
  });

  pulseBriefBtn?.addEventListener('click', async () => {
    if (!isAdmin()) return;
    pulseBriefBtn.disabled = true;
    try {
      const res = isSim()
        ? { title: '550W 态势简报 (SIM)', text: '当前 CPU/VRAM/语音子系统均处于标称区间。' }
        : await fetchJson('/api/proactive/briefing', { method: 'POST', body: '{}' });
      if (pulseBriefBox) {
        pulseBriefBox.hidden = false;
        pulseBriefBox.textContent = `${res?.title || '简报'}：${res?.text || ''}`;
      }
      if (res?.text) onSpeak?.(res.text);
    } catch (err) {
      onToast?.(err?.message || '生成简报失败', 'alert');
    } finally {
      pulseBriefBtn.disabled = false;
    }
  });

  pulseDigestDeliverBtn?.addEventListener('click', async () => {
    if (!isAdmin()) return;
    try {
      if (!isSim()) await fetchJson('/api/proactive/digest/flush', { method: 'POST', body: JSON.stringify({ deliver: true }) });
      onToast?.('已投递静默期摘要。', 'ok');
      await refresh();
    } catch (err) { onToast?.(err?.message || '投递失败', 'alert'); }
  });

  pulseDigestClearBtn?.addEventListener('click', async () => {
    if (!isAdmin()) return;
    try {
      if (!isSim()) await fetchJson('/api/proactive/digest/flush', { method: 'POST', body: JSON.stringify({ deliver: false }) });
      onToast?.('已清空静默期摘要。', 'focus');
      await refresh();
    } catch (err) { onToast?.(err?.message || '清空失败', 'alert'); }
  });

  pulseBanditResetBtn?.addEventListener('click', async () => {
    if (!isAdmin()) return;
    try {
      if (!isSim()) await fetchJson('/api/proactive/bandit/reset', { method: 'POST', body: '{}' });
      onToast?.('已重置 Bandit 策略先验。', 'focus');
      await refresh();
    } catch (err) { onToast?.(err?.message || '重置失败', 'alert'); }
  });

  jobForm?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!isAdmin()) return;
    const kind = jobKindEl?.value || 'web_research';
    const target = jobTargetEl?.value?.trim();
    if (!target) return;
    try {
      if (isSim()) {
        simStore.jobs.unshift({ id: Date.now(), title: target, status: 'done', progress: 100, step_text: 'SIM complete' });
        renderAutonomyTab();
      } else {
        await fetchJson('/api/jobs', {
          method: 'POST',
          body: JSON.stringify({ kind, title: target.slice(0, 48), topic: kind === 'web_research' ? target : '', path: kind === 'folder_digest' ? target : '' }),
        });
        await refresh();
      }
      if (jobTargetEl) jobTargetEl.value = '';
    } catch (err) { onToast?.(err?.message || '派发任务失败', 'alert'); }
  });

  watcherForm?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!isAdmin()) return;
    const name = watcherNameEl?.value?.trim();
    const file_path = watcherPathEl?.value?.trim();
    const pattern = watcherPatEl?.value?.trim();
    if (!name || !file_path || !pattern) return;
    try {
      if (isSim()) {
        simStore.watchers.push({ id: Date.now(), name, file_path, pattern, hit_count: 0 });
        renderAutonomyTab();
      } else {
        await fetchJson('/api/watchers', { method: 'POST', body: JSON.stringify({ name, file_path, pattern }) });
        await refresh();
      }
      if (watcherNameEl) watcherNameEl.value = '';
      if (watcherPathEl) watcherPathEl.value = '';
      if (watcherPatEl) watcherPatEl.value = '';
    } catch (err) { onToast?.(err?.message || '创建监听失败', 'alert'); }
  });

  routineForm?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!isAdmin()) return;
    const name = routineNameEl?.value?.trim();
    const schedule = routineSchedEl?.value?.trim();
    const payload = routinePayloadEl?.value?.trim();
    if (!name || !schedule) return;
    try {
      if (isSim()) {
        simStore.routines.push({ id: `rt-${Date.now()}`, name, schedule_label: schedule, action_kind: 'prompt', payload, enabled: true });
        renderAutonomyTab();
      } else {
        await fetchJson('/api/routines', { method: 'POST', body: JSON.stringify({ name, schedule, action_kind: 'prompt', payload }) });
        await refresh();
      }
      if (routineNameEl) routineNameEl.value = '';
      if (routineSchedEl) routineSchedEl.value = '';
      if (routinePayloadEl) routinePayloadEl.value = '';
    } catch (err) { onToast?.(err?.message || '创建例行任务失败', 'alert'); }
  });

  skillForm?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!isAdmin()) return;
    const name = skillNameEl?.value?.trim();
    const prompt = skillPromptEl?.value?.trim();
    if (!name || !prompt) return;
    try {
      if (isSim()) {
        simStore.skills.push({ id: Date.now(), name, description: prompt, prompt });
        renderAutonomyTab();
      } else {
        await fetchJson('/api/skills', { method: 'POST', body: JSON.stringify({ name, prompt }) });
        await refresh();
      }
      if (skillNameEl) skillNameEl.value = '';
      if (skillPromptEl) skillPromptEl.value = '';
    } catch (err) { onToast?.(err?.message || '保存技能失败', 'alert'); }
  });

  // IoT & Hardware & MCP events
  haForm?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!isAdmin()) return;
    const payload = {
      ha_url: haUrlEl?.value?.trim() || '',
      ha_mode: haModeEl?.value || 'dry_run',
      ha_enabled: Boolean(haEnabledEl?.checked),
      ha_token: haTokenEl?.value || '',
    };
    try {
      if (isSim()) {
        simStore.iot.config.ha_url = payload.ha_url;
        simStore.iot.config.ha_mode = payload.ha_mode;
        simStore.iot.config.ha_enabled = payload.ha_enabled;
        if (payload.ha_token) {
          simStore.iot.config.ha_token_configured = true;
          simStore.iot.config.ha_token_hint = '***';
        }
        renderIotTab();
      } else {
        await fetchJson('/api/iot/config', { method: 'POST', body: JSON.stringify(payload) });
        await refresh();
      }
      if (haTokenEl) haTokenEl.value = '';
      if (haMsgEl) haMsgEl.textContent = 'Home Assistant 配置已保存。';
    } catch (err) {
      if (haMsgEl) haMsgEl.textContent = err?.message || '保存失败';
    }
  });

  haRefreshBtn?.addEventListener('click', () => { void refreshIotLists(); });
  haDiscoverBtn?.addEventListener('click', async () => {
    if (!isAdmin()) return;
    haDiscoverBtn.disabled = true;
    try {
      const res = isSim() ? { tools: ['turn_on', 'turn_off'], mcp_url: 'http://ha.local/mcp' } : await fetchJson('/api/iot/ha-mcp-discover', { method: 'POST', body: '{}' });
      if (haMsgEl) haMsgEl.textContent = `HA MCP 已发现 ${(res?.tools || []).length} 项控制工具`;
    } catch (err) {
      if (haMsgEl) haMsgEl.textContent = err?.message || '发现失败';
    } finally {
      haDiscoverBtn.disabled = false;
    }
  });

  dialogEl.querySelectorAll('[data-hw-mode]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!isAdmin()) return;
      const modeVal = btn.dataset.hwMode;
      try {
        if (isSim()) {
          simStore.iot.hardware_frame.mode = modeVal;
          renderIotTab();
        } else {
          await fetchJson('/api/hardware/moss/command', { method: 'POST', body: JSON.stringify({ mode: modeVal }) });
        }
      } catch (err) { onToast?.(err?.message || '硬件命令失败', 'alert'); }
    });
  });

  dialogEl.querySelectorAll('[data-hw-gesture]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!isAdmin()) return;
      const gesture = btn.dataset.hwGesture;
      onDigitalTwin?.(gesture);
      try {
        if (!isSim()) {
          await fetchJson('/api/hardware/moss/command', {
            method: 'POST',
            body: JSON.stringify({ gesture, yaw_deg: Number(hwYawEl?.value || 0), pitch_deg: Number(hwPitchEl?.value || 0) }),
          });
        }
      } catch (err) { onToast?.(err?.message || '云台指令失败', 'alert'); }
    });
  });

  hwServoForm?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!isAdmin()) return;
    const yaw_deg = Number(hwYawEl?.value || 0);
    const pitch_deg = Number(hwPitchEl?.value || 0);
    try {
      if (isSim()) {
        simStore.iot.hardware_frame.servo = { yaw_deg, pitch_deg };
        renderIotTab();
      } else {
        await fetchJson('/api/hardware/moss/command', { method: 'POST', body: JSON.stringify({ yaw_deg, pitch_deg }) });
      }
      onToast?.(`云台已定位 (${yaw_deg}°, ${pitch_deg}°)` , 'ok');
    } catch (err) { onToast?.(err?.message || '云台定位失败', 'alert'); }
  });

  mcpRefreshBtn?.addEventListener('click', () => { void refreshIotLists(); });
  mcpForm?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!isAdmin()) return;
    const name = mcpNameEl?.value?.trim();
    const transport = mcpTransportEl?.value || 'stdio';
    const endpoint = mcpEndpointEl?.value?.trim();
    if (!name || !endpoint) return;
    let args = [];
    const rawArgs = mcpArgsEl?.value?.trim();
    if (rawArgs) {
      try {
        args = JSON.parse(rawArgs);
        if (!Array.isArray(args)) throw new Error('args must be array');
      } catch {
        if (mcpMsgEl) mcpMsgEl.textContent = '命令行参数须为 JSON 字符串数组';
        return;
      }
    }
    let tools = {};
    try {
      tools = JSON.parse(mcpToolsEl?.value?.trim() || '{}');
      if (!tools || typeof tools !== 'object' || Array.isArray(tools) || !Object.keys(tools).length) {
        throw new Error('empty tools');
      }
    } catch {
      if (mcpMsgEl) mcpMsgEl.textContent = '工具白名单须为非空 JSON 对象（如 {"get_time":"查时间"}）';
      return;
    }
    const cfg = transport === 'streamable_http'
      ? { transport: 'streamable_http', url: endpoint, tools }
      : { transport: 'stdio', command: endpoint, args: args.map(String), tools };
    try {
      if (isSim()) {
        simStore.mcpServers = [{ name, ...cfg }, ...simStore.mcpServers.filter((x) => x.name !== name)];
        cachedMcpServers = simStore.mcpServers;
        renderIotTab();
      } else {
        await fetchJson('/api/mcp/servers', { method: 'POST', body: JSON.stringify({ name, config: cfg }) });
        await refreshIotLists();
      }
      if (mcpNameEl) mcpNameEl.value = '';
      if (mcpEndpointEl) mcpEndpointEl.value = '';
      if (mcpArgsEl) mcpArgsEl.value = '';
      if (mcpToolsEl) mcpToolsEl.value = '';
      if (mcpMsgEl) mcpMsgEl.textContent = `已保存 MCP 服务：${name}`;
    } catch (err) {
      if (mcpMsgEl) mcpMsgEl.textContent = err?.message || '保存 MCP 失败';
    }
  });

  // Readiness manual refresh + Affective Waveform hover + Interactive Gimbal Radar
  readinessRefreshBtn?.addEventListener('click', async () => {
    readinessRefreshBtn.disabled = true;
    try {
      cachedReadiness = await api?.fetchReadiness?.();
      renderReadinessMatrix();
      renderExecutiveKpiBar();
      onToast?.('子系统就绪自检已刷新。', 'ok');
    } catch { /* ignore */ }
    finally { readinessRefreshBtn.disabled = false; }
  });

  emoCanvas?.addEventListener('pointermove', (ev) => {
    if (!emoNodeCoords.length) return;
    const rect = emoCanvas.getBoundingClientRect();
    const x = ev.clientX - rect.left;
    const y = ev.clientY - rect.top;
    let best = -1;
    let bestD = 18;
    emoNodeCoords.forEach((n, idx) => {
      const d = Math.hypot(x - n.x, y - n.y);
      if (d <= bestD) { bestD = d; best = idx; }
    });
    if (best !== emoHoverIdx) {
      emoHoverIdx = best;
      if (emoHoverEl) {
        const hit = emoNodeCoords[best]?.p;
        emoHoverEl.textContent = hit
          ? `T#${best + 1} · ${hit.label_zh || hit.id.toUpperCase()} (${FAMILY_SHORT[hit.family] || 'CORE'}) · 强度 ${Math.round(hit.intensity * 100)}%`
          : '悬停波形查看单轮情绪';
      }
      drawEmotionTimeline();
    }
  });
  emoCanvas?.addEventListener('pointerleave', () => {
    if (emoHoverIdx !== -1) {
      emoHoverIdx = -1;
      if (emoHoverEl) emoHoverEl.textContent = '悬停波形查看单轮情绪';
      drawEmotionTimeline();
    }
  });

  const syncGimbalInputs = () => {
    gimbalYaw = Math.max(-90, Math.min(90, Math.round(Number(hwYawEl?.value || 0))));
    gimbalPitch = Math.max(-45, Math.min(45, Math.round(Number(hwPitchEl?.value || 0))));
    if (hwYawValEl) hwYawValEl.textContent = `${gimbalYaw}°`;
    if (hwPitchValEl) hwPitchValEl.textContent = `${gimbalPitch}°`;
    drawGimbalRadar();
  };
  hwYawEl?.addEventListener('input', syncGimbalInputs);
  hwPitchEl?.addEventListener('input', syncGimbalInputs);
  hwCenterBtn?.addEventListener('click', () => {
    if (hwYawEl) hwYawEl.value = '0';
    if (hwPitchEl) hwPitchEl.value = '0';
    syncGimbalInputs();
    hwServoForm?.requestSubmit?.();
  });
  if (hwGimbalCanvas) {
    let draggingGimbal = false;
    const steerFromPointer = (ev) => {
      const rect = hwGimbalCanvas.getBoundingClientRect();
      const nx = ((ev.clientX - rect.left) / Math.max(1, rect.width) - 0.5) * 2;
      const ny = (0.5 - (ev.clientY - rect.top) / Math.max(1, rect.height)) * 2;
      const yaw = Math.max(-90, Math.min(90, Math.round(nx * 90)));
      const pitch = Math.max(-45, Math.min(45, Math.round(ny * 45)));
      if (hwYawEl) hwYawEl.value = String(yaw);
      if (hwPitchEl) hwPitchEl.value = String(pitch);
      syncGimbalInputs();
    };
    hwGimbalCanvas.addEventListener('pointerdown', (ev) => {
      draggingGimbal = true;
      hwGimbalCanvas.setPointerCapture?.(ev.pointerId);
      steerFromPointer(ev);
    });
    hwGimbalCanvas.addEventListener('pointermove', (ev) => {
      if (draggingGimbal) steerFromPointer(ev);
    });
    const finishSteer = () => {
      if (!draggingGimbal) return;
      draggingGimbal = false;
      hwServoForm?.requestSubmit?.();
    };
    hwGimbalCanvas.addEventListener('pointerup', finishSteer);
    hwGimbalCanvas.addEventListener('pointercancel', finishSteer);
  }

  // ResizeObserver for Emotion Canvas
  const emoResizeObserver = typeof ResizeObserver === 'function' && emoCanvas
    ? new ResizeObserver(() => {
        if (dialogEl.open && activeTab === 'rsi' && isAdmin()) drawEmotionTimeline();
      })
    : null;
  if (emoResizeObserver && emoCanvas) emoResizeObserver.observe(emoCanvas);

  syncAccessUi();

  return {
    open,
    close,
    syncAuth,
    refresh,
    destroy() {
      closeHwStream();
      emoResizeObserver?.disconnect();
    },
  };
}
