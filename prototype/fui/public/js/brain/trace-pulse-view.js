/**
 * MOSS 550W Brain Deck Sub-View:
 *  1) RSI Tab — Recent Turn Routing / Memory / Rule Trace Pipeline + Soul Guard Audit Bar
 *  2) Pulse Tab — Crit Quiet Bypass, Muted Alert Categories, Quiet Digest Queue Flush,
 *     and 10-Segment Quantized Bandit Acceptance Signal Matrix.
 *
 * Factory-injected DOM & callbacks — zero bare DOM queries.
 */
import { escapeHtml as esc } from '../hud/utils.js';
import { formatClock, t } from '../i18n.js';

function routeState(route) {
  const r = String(route || '').toLowerCase();
  if (r.includes('failover') || r.includes('error')) return 'warn';
  if (r === 'local' || r === 'direct_rule' || r === 'direct') return 'ok';
  return 'data';
}

function summarizeItem(item) {
  if (item == null) return '';
  if (typeof item === 'string' || typeof item === 'number') return String(item);
  if (typeof item !== 'object') return '';
  if (item.rule && item.reason) return `${item.id ? `L#${item.id} ` : ''}${item.rule} (${item.reason})`;
  if (item.rule) return `${item.id ? `L#${item.id} ` : ''}${item.rule}`;
  if (item.key && item.value) return `${item.key}=${item.value}`;
  if (item.title) return String(item.title);
  if (item.name) return String(item.name);
  if (item.statement) return String(item.statement);
  return '';
}

function normalizeTraceRecord(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const tr = raw.trace && typeof raw.trace === 'object' ? raw.trace : raw;
  const tools = (Array.isArray(tr.tools) ? tr.tools : []).map(summarizeItem).filter(Boolean);
  const soulHits = (Array.isArray(tr.soul_hits) ? tr.soul_hits : []).map(summarizeItem).filter(Boolean);
  const sagHits = (Array.isArray(tr.sag_hits) ? tr.sag_hits : []).map(summarizeItem).filter(Boolean);
  const rsiApplied = (Array.isArray(tr.rsi_applied) ? tr.rsi_applied : []).map(summarizeItem).filter(Boolean);
  const rsiSuppressed = (Array.isArray(tr.rsi_suppressed) ? tr.rsi_suppressed : []).map(summarizeItem).filter(Boolean);
  const rawEmo = (tr.emotion && typeof tr.emotion === 'object')
    ? tr.emotion
    : (raw.emotion && typeof raw.emotion === 'object' ? raw.emotion : null);
  const emotion = rawEmo?.id
    ? {
        id: String(rawEmo.id).trim().toLowerCase(),
        code: String(rawEmo.code || '').trim(),
        label_zh: String(rawEmo.label_zh || '').trim(),
        label_en: String(rawEmo.label_en || '').trim(),
        state: String(rawEmo.state || 'data').trim().toLowerCase() || 'data',
        intensity: Number.isFinite(Number(rawEmo.intensity)) ? Number(rawEmo.intensity) : null,
      }
    : null;
  const rawStages = (tr.stages && typeof tr.stages === 'object')
    ? tr.stages
    : (raw.stages && typeof raw.stages === 'object' ? raw.stages : null);
  const stages = {
    perceive: rawStages?.perceive !== undefined ? Boolean(rawStages.perceive) : true,
    memory: rawStages?.memory !== undefined
      ? (Number(rawStages.memory) || Boolean(rawStages.memory))
      : (soulHits.length + sagHits.length + rsiApplied.length + rsiSuppressed.length),
    route: rawStages?.route !== undefined ? Boolean(rawStages.route) : Boolean(tr.route || tr.model || tr.provider),
    tools: rawStages?.tools !== undefined ? (Number(rawStages.tools) || Boolean(rawStages.tools)) : tools.length,
    synthesize: rawStages?.synthesize !== undefined ? Boolean(rawStages.synthesize) : true,
    affect: rawStages?.affect !== undefined ? Boolean(rawStages.affect) : Boolean(emotion?.id),
  };
  return {
    turnId: raw.turn_id || raw.id || '',
    createdAt: raw.created_at || tr.created_at || '',
    userPreview: raw.user_preview || raw.user || tr.user_preview || '',
    route: String(tr.route || 'local'),
    provider: String(tr.provider || ''),
    model: String(tr.model || ''),
    replyMs: Number.isFinite(Number(tr.reply_ms)) ? Math.round(Number(tr.reply_ms)) : null,
    tools,
    soulHits,
    sagHits,
    rsiApplied,
    rsiSuppressed,
    emotion,
    stages,
  };
}

export function createTracePulseView({
  dom,
  apiJson,
  onRefresh,
  onSavePulseConfig,
  onLog,
  isAdmin,
  neuralViz,
  onSelectTurn,
  onTracesRefreshed,
}) {
  const {
    tracesRefreshBtn,
    soulAuditEl,
    tracesListEl,
    pulseCritBypassEl,
    pulseMutedKindsEl,
    digestCountEl,
    digestDeliverBtn,
    digestClearBtn,
    digestStatusEl,
    digestListEl,
    banditResetBtn,
    banditStatusEl,
    banditGridEl,
  } = dom || {};

  let lastTraces = [];
  let lastSoulAudit = null;
  let lastPulse = null;
  let tracesBusy = false;
  let digestBusy = false;
  let banditBusy = false;
  let selectedTraceKey = '';
  let lastAutoTopKey = '';
  let lastVizKey = '';
  let lastVizSig = '';

  const traceKey = (rec) => (rec ? (rec.turnId || `${rec.createdAt}|${rec.userPreview}`) : '');
  const traceSig = (rec) => (rec ? JSON.stringify([rec.route, rec.model, rec.replyMs, rec.tools, rec.soulHits, rec.sagHits, rec.rsiApplied, rec.emotion, rec.stages]) : '');

  function selectTraceRow(rec, { replay = true } = {}) {
    const nextKey = traceKey(rec);
    selectedTraceKey = nextKey;
    if (tracesListEl) {
      for (const row of tracesListEl.querySelectorAll('.moss-trace-pipe')) {
        const active = Boolean(nextKey) && row.dataset.traceKey === nextKey;
        row.dataset.selected = active ? 'true' : 'false';
        row.setAttribute('aria-current', active ? 'true' : 'false');
      }
    }
    lastVizKey = nextKey;
    lastVizSig = traceSig(rec);
    neuralViz?.selectTrace(rec || null, { replay });
    onSelectTurn?.(rec?.turnId || '');
  }

  function selectTurnById(turnId, { replay = true } = {}) {
    const target = String(turnId || '').trim();
    if (!target) return false;
    const records = lastTraces.map(normalizeTraceRecord).filter(Boolean);
    const match = records.find((r) => String(r.turnId || '') === target);
    if (!match) return false;
    selectTraceRow(match, { replay });
    return true;
  }

  const mutedCheckboxes = () => (
    pulseMutedKindsEl
      ? [...pulseMutedKindsEl.querySelectorAll('input[type="checkbox"][data-muted-kind]')]
      : []
  );

  function setInlineStatus(el, msg, state = 'data') {
    if (!el) return;
    el.textContent = msg || '';
    el.hidden = !msg;
    el.dataset.state = state;
  }

  function renderSoulAudit(audit) {
    lastSoulAudit = audit || null;
    if (!soulAuditEl) return;
    const a = audit && typeof audit === 'object' ? audit : null;
    if (!a) {
      soulAuditEl.innerHTML = `<span class="fui-badge" data-state="data">${esc(t('brain.soul_audit_label'))}</span>`
        + `<span class="moss-card__meta">${esc(t('brain.soul_audit_empty'))}</span>`;
      return;
    }
    const q = Number(a.skipped_quotes ?? a.skipped_quote ?? a.quote_skipped ?? 0) || 0;
    const n = Number(a.skipped_negations ?? a.skipped_negation ?? a.negation_skipped ?? 0) || 0;
    const u = Number(a.skipped_questions ?? a.skipped_question ?? a.question_skipped ?? 0) || 0;
    const s = Number(a.skipped_secrets ?? a.skipped_secret ?? a.secret_skipped ?? 0) || 0;
    const total = q + n + u + s;
    const ts = a.last_distill_at || a.last_distilled_at || a.updated_at || '';
    const stamp = ts ? ` · ${formatClock(ts)}` : '';
    const state = s > 0 ? 'warn' : (total > 0 ? 'ok' : 'data');
    soulAuditEl.innerHTML = `<span class="fui-badge" data-state="${state}">${esc(t('brain.soul_audit_label'))}</span>`
      + `<span class="moss-soul-audit__text fui-num">${esc(t('brain.soul_audit_summary', { q, n, u, s }))}${esc(stamp)}</span>`;
  }

  function renderTraces(traces) {
    lastTraces = Array.isArray(traces) ? traces : [];
    const records = lastTraces.map(normalizeTraceRecord).filter(Boolean);
    const visible = records.slice(0, 12);
    if (!visible.length) {
      selectedTraceKey = '';
      lastAutoTopKey = '';
      lastVizKey = '';
      lastVizSig = '';
      neuralViz?.selectTrace(null, { replay: false });
      onSelectTurn?.('');
      if (tracesListEl) {
        tracesListEl.innerHTML = `<li class="moss-modal-row"><span class="moss-card__meta">${esc(t('brain.traces_empty'))}</span></li>`;
      }
      return;
    }

    const topKey = traceKey(visible[0]);
    const stillPresent = selectedTraceKey && visible.some((r) => traceKey(r) === selectedTraceKey);
    if (!stillPresent || (selectedTraceKey === lastAutoTopKey && topKey !== lastAutoTopKey)) {
      selectedTraceKey = topKey;
      lastAutoTopKey = topKey;
    }
    const selectedRec = visible.find((r) => traceKey(r) === selectedTraceKey) || visible[0];
    const selKey = traceKey(selectedRec);
    const selSig = traceSig(selectedRec);
    const isBrandNewTurn = Boolean(lastVizKey) && selKey !== lastVizKey;
    if (selKey !== lastVizKey || selSig !== lastVizSig) {
      lastVizKey = selKey;
      lastVizSig = selSig;
      neuralViz?.selectTrace(selectedRec, { replay: isBrandNewTurn });
      onSelectTurn?.(selectedRec?.turnId || '');
    }

    if (!tracesListEl) return;
    tracesListEl.replaceChildren(...visible.map((rec) => {
      const li = document.createElement('li');
      li.className = 'moss-trace-pipe';
      const st = routeState(rec.route);
      li.dataset.state = st;
      const recKey = traceKey(rec);
      const isSelected = recKey === selectedTraceKey;
      li.dataset.traceKey = recKey;
      li.dataset.selected = isSelected ? 'true' : 'false';
      li.tabIndex = 0;
      li.setAttribute('role', 'button');
      li.setAttribute('aria-current', isSelected ? 'true' : 'false');
      const activate = () => selectTraceRow(rec, { replay: true });
      li.addEventListener('click', activate);
      li.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          activate();
        }
      });

      const stamp = rec.createdAt ? formatClock(rec.createdAt) : '--:--:--';
      const inputTitle = rec.userPreview
        ? rec.userPreview.slice(0, 28)
        : (rec.turnId ? `#${String(rec.turnId).slice(0, 8)}` : 'TURN');
      const engineTxt = [rec.provider ? rec.provider.toUpperCase() : '', rec.model].filter(Boolean).join(' / ') || '—';
      const msTxt = rec.replyMs !== null ? `${rec.replyMs}ms` : '—';

      const memChips = [];
      if (rec.soulHits.length) memChips.push(`<span class="fui-badge fui-num" data-state="data">SOUL ${rec.soulHits.length}</span>`);
      if (rec.sagHits.length) memChips.push(`<span class="fui-badge fui-num" data-state="data">SAG ${rec.sagHits.length}</span>`);
      if (rec.rsiApplied.length) memChips.push(`<span class="fui-badge fui-num" data-state="ok">RSI +${rec.rsiApplied.length}</span>`);
      if (rec.rsiSuppressed.length) memChips.push(`<span class="fui-badge fui-num" data-state="warn">BLK ${rec.rsiSuppressed.length}</span>`);
      if (!memChips.length) memChips.push(`<span class="moss-trace-empty fui-num">${esc(t('trace.none'))}</span>`);

      const toolChips = rec.tools.length
        ? rec.tools.slice(0, 4).map((name) => `<span class="moss-trace-chip fui-num" data-state="ok">${esc(name)}</span>`).join('')
        : `<span class="moss-trace-empty fui-num">DIRECT</span>`;

      const suppressedNote = rec.rsiSuppressed.length
        ? `<p class="moss-trace-pipe__note fui-num" data-state="warn">BLK: ${esc(rec.rsiSuppressed.slice(0, 2).join(' · '))}</p>`
        : '';

      li.innerHTML = `<div class="moss-trace-pipe__chain">`
        + `<div class="moss-trace-node"><span class="moss-trace-node__k">${esc(t('brain.pipe_input'))}</span><span class="moss-trace-node__v">${esc(inputTitle)}</span><span class="moss-trace-node__sub fui-num">${esc(stamp)}</span></div>`
        + `<span class="moss-trace-arrow" aria-hidden="true">→</span>`
        + `<div class="moss-trace-node"><span class="moss-trace-node__k">${esc(t('brain.pipe_route'))}</span><span class="fui-badge fui-num" data-state="${st}">${esc(rec.route.toUpperCase())}</span><span class="moss-trace-node__sub fui-num">${esc(engineTxt)} · ${esc(msTxt)}</span></div>`
        + `<span class="moss-trace-arrow" aria-hidden="true">→</span>`
        + `<div class="moss-trace-node"><span class="moss-trace-node__k">${esc(t('brain.pipe_memory'))}</span><div class="moss-trace-chips">${memChips.join('')}</div></div>`
        + `<span class="moss-trace-arrow" aria-hidden="true">→</span>`
        + `<div class="moss-trace-node"><span class="moss-trace-node__k">${esc(t('brain.pipe_tools'))}</span><div class="moss-trace-chips">${toolChips}</div></div>`
        + `</div>${suppressedNote}`;
      return li;
    }));
  }

  function renderPulseControls(pulse) {
    lastPulse = pulse || {};
    const cfg = lastPulse.config || {};
    const admin = Boolean(isAdmin?.());

    if (pulseCritBypassEl) {
      pulseCritBypassEl.checked = cfg.crit_bypass_quiet !== false;
    }

    const mutedSet = new Set(Array.isArray(cfg.muted_kinds) ? cfg.muted_kinds.map(String) : []);
    for (const cb of mutedCheckboxes()) {
      cb.checked = mutedSet.has(cb.dataset.mutedKind || '');
    }

    // Quiet Digest Queue
    const digest = Array.isArray(lastPulse.quiet_digest) ? lastPulse.quiet_digest : [];
    if (digestCountEl) {
      digestCountEl.textContent = String(digest.length);
      digestCountEl.dataset.state = digest.length ? 'warn' : 'idle';
    }
    if (digestDeliverBtn) digestDeliverBtn.disabled = !admin || digestBusy || digest.length === 0;
    if (digestClearBtn) digestClearBtn.disabled = !admin || digestBusy || digest.length === 0;
    if (digestListEl) {
      if (!digest.length) {
        digestListEl.innerHTML = `<li class="moss-modal-row"><span class="moss-card__meta">${esc(t('brain.pulse_digest_empty'))}</span></li>`;
      } else {
        digestListEl.replaceChildren(...digest.slice(0, 12).map((item) => {
          const li = document.createElement('li');
          li.className = 'moss-modal-row';
          const stamp = item.created_at ? formatClock(item.created_at) : '';
          li.innerHTML = `<div class="moss-modal-row__main"><p class="moss-modal-row__text">`
            + `<span class="fui-badge" data-state="warn">${esc(String(item.kind || 'digest').toUpperCase())}</span> `
            + `${esc(item.title || '')}</p>`
            + (stamp ? `<span class="moss-modal-row__meta fui-num">${esc(stamp)}</span>` : '')
            + `</div>`;
          return li;
        }));
      }
    }

    // 10-Segment Bandit Acceptance Signal Matrix
    const bstats = Array.isArray(lastPulse.bandit_stats) ? lastPulse.bandit_stats : [];
    if (banditResetBtn) banditResetBtn.disabled = !admin || banditBusy || bstats.length === 0;
    if (banditGridEl) {
      if (!bstats.length) {
        banditGridEl.innerHTML = `<li class="moss-modal-row"><span class="moss-card__meta">${esc(t('brain.pulse_bandit_empty'))}</span></li>`;
      } else {
        banditGridEl.replaceChildren(...bstats.slice(0, 10).map((b) => {
          const rawRate = typeof b.accept_rate === 'number'
            ? b.accept_rate
            : (typeof b.mean_accept === 'number'
              ? b.mean_accept
              : Number(b.alpha || 2) / Math.max(0.1, Number(b.alpha || 2) + Number(b.beta || 1)));
          const rate = Math.max(0, Math.min(1, Number.isFinite(rawRate) ? rawRate : 0.5));
          const pct = Math.round(rate * 100);
          const litCount = Math.max(0, Math.min(10, Math.round(rate * 10)));
          const st = pct >= 65 ? 'ok' : (pct >= 40 ? 'warn' : 'crit');
          const cool = Number.isFinite(Number(b.cooldown_mul)) ? `${Number(b.cooldown_mul).toFixed(1)}x` : '1.0x';
          const ctxPart = b.context_key ? `@${b.context_key}` : '';

          const segs = Array.from({ length: 10 }, (_, idx) => (
            `<i class="moss-seg-bar__cell" data-lit="${idx < litCount ? 'true' : 'false'}" aria-hidden="true"></i>`
          )).join('');

          const li = document.createElement('li');
          li.className = 'moss-bandit-row';
          li.innerHTML = `<div class="moss-bandit-row__label">`
            + `<span class="fui-badge fui-num" data-state="${st}">${esc(String(b.kind || 'pulse').toUpperCase())}</span>`
            + (ctxPart ? `<span class="moss-bandit-row__ctx fui-num">${esc(ctxPart)}</span>` : '')
            + `</div>`
            + `<div class="moss-seg-bar" data-state="${st}" role="meter" aria-label="${esc(String(b.kind || 'bandit'))}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}">${segs}</div>`
            + `<span class="moss-bandit-row__metrics fui-num">${pct}% · +${b.accepts ?? 0}/-${b.dismisses ?? 0} · ${esc(cool)}</span>`;

          if (admin) {
            const resetOne = document.createElement('button');
            resetOne.type = 'button';
            resetOne.className = 'fui-btn moss-bandit-row__btn';
            resetOne.dataset.csOnly = 'true';
            resetOne.textContent = t('brain.pulse_bandit_reset_one');
            resetOne.disabled = banditBusy;
            resetOne.addEventListener('click', () => { void resetBandit(b.kind); });
            li.append(resetOne);
          }
          return li;
        }));
      }
    }
  }

  async function refreshTraces() {
    if (tracesBusy) return;
    tracesBusy = true;
    if (tracesRefreshBtn) tracesRefreshBtn.disabled = true;
    try {
      const res = await apiJson('/api/brain/traces');
      const items = res.recent_traces || res.traces || [];
      renderTraces(items);
      if (res.soul_audit) renderSoulAudit(res.soul_audit);
      await onTracesRefreshed?.();
    } catch (err) {
      onLog?.({ time: Date.now(), source: 'TRACE', text: err.message, level: 'warn' });
    } finally {
      tracesBusy = false;
      if (tracesRefreshBtn) tracesRefreshBtn.disabled = false;
    }
  }

  async function flushDigest(deliver) {
    if (!isAdmin?.() || digestBusy) return;
    digestBusy = true;
    renderPulseControls(lastPulse);
    try {
      const res = await apiJson('/api/proactive/digest/flush', {
        method: 'POST',
        body: JSON.stringify({ deliver: Boolean(deliver) }),
      });
      const count = res.flushed_count ?? 0;
      setInlineStatus(
        digestStatusEl,
        t(deliver ? 'brain.pulse_digest_delivered' : 'brain.pulse_digest_cleared', { n: count }),
        'ok',
      );
      if (res.pulse) renderPulseControls(res.pulse);
      await onRefresh?.();
    } catch (err) {
      setInlineStatus(digestStatusEl, err.message, 'crit');
      onLog?.({ time: Date.now(), source: 'PULSE', text: err.message, level: 'warn' });
    } finally {
      digestBusy = false;
      renderPulseControls(lastPulse);
    }
  }

  async function resetBandit(kind = null) {
    if (!isAdmin?.() || banditBusy) return;
    banditBusy = true;
    renderPulseControls(lastPulse);
    try {
      const payload = kind ? { kind } : {};
      const res = await apiJson('/api/proactive/bandit/reset', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      setInlineStatus(
        banditStatusEl,
        t('brain.pulse_bandit_reset_done', { n: res.reset_count ?? 0 }),
        'ok',
      );
      if (res.pulse) renderPulseControls(res.pulse);
      await onRefresh?.();
    } catch (err) {
      setInlineStatus(banditStatusEl, err.message, 'crit');
      onLog?.({ time: Date.now(), source: 'PULSE', text: err.message, level: 'warn' });
    } finally {
      banditBusy = false;
      renderPulseControls(lastPulse);
    }
  }

  function getPulseExtraConfig() {
    const muted = mutedCheckboxes()
      .filter((cb) => cb.checked && cb.dataset.mutedKind)
      .map((cb) => cb.dataset.mutedKind);
    return {
      crit_bypass_quiet: Boolean(pulseCritBypassEl?.checked ?? true),
      muted_kinds: muted,
    };
  }

  tracesRefreshBtn?.addEventListener('click', () => { void refreshTraces(); });
  pulseCritBypassEl?.addEventListener('change', (ev) => { void onSavePulseConfig?.(ev); });
  for (const cb of mutedCheckboxes()) {
    cb.addEventListener('change', (ev) => { void onSavePulseConfig?.(ev); });
  }
  digestDeliverBtn?.addEventListener('click', () => { void flushDigest(true); });
  digestClearBtn?.addEventListener('click', () => { void flushDigest(false); });
  banditResetBtn?.addEventListener('click', () => { void resetBandit(null); });

  function renderOverview(data) {
    if (!data) return;
    const traces = data.recent_traces || data.traces || [];
    const audit = data.soul_audit || data.soul?.audit || null;
    renderSoulAudit(audit);
    renderTraces(traces);
    renderPulseControls(data.pulse || {});
  }

  function refreshI18n() {
    renderSoulAudit(lastSoulAudit);
    renderTraces(lastTraces);
    if (lastPulse) renderPulseControls(lastPulse);
    neuralViz?.refreshI18n();
  }

  return {
    renderOverview,
    refreshTraces,
    selectTurnById,
    getPulseExtraConfig,
    refreshI18n,
  };
}
