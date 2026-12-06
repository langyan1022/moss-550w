/**
 * Turn Metadata, Emotion Tag Badge, Neural Trace, Tool Steps & Action Bar Renderers.
 *
 * Pure factory-injected DOM helpers extracted from dialogue.js:
 *  - Zero bare document.getElementById / querySelector / querySelectorAll calls
 *  - Renders 1px FUI emotion tag pills (.moss-emo-tag) with localized label,
 *    optional intensity %, and secondary-emotion tooltip
 *  - Renders MOSS turn header, telemetry stats, HUD popups, JEV fill, and
 *    copy / speak / retry / save-note / save-to-SAG action controls
 */
import { escapeHtml } from './hud/utils.js';
import { matchIntelDossier } from './hud-popups.js';
import { formatClock, getLocale, t } from './i18n.js';
import { safeCopyText } from './safe-web.js';
import { delegatedKindMeta, getDelegatedJob } from './weather-submission.js';
import { renderToolSteps, renderTurnTraceMatrix } from './dialogue-markdown.js';

export { renderToolSteps, renderTurnTraceMatrix };

const THINK_STAGES = [
  ['perceive', '01'], ['memory', '02'], ['route', '03'],
  ['tools', '04'], ['synthesize', '05'], ['affect', '06'],
];

function mkEl(tag, cls, text) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text != null) el.textContent = text;
  return el;
}

export function renderThinkingStrip(turn) {
  if (!turn || turn.status !== 'thinking' || String(turn.reply || '').trim()) return null;
  const st = turn.thinking_stage && typeof turn.thinking_stage === 'object' ? turn.thinking_stage : {};
  const phase = String(st.phase || 'perceive').trim().toLowerCase();
  const idx = Math.max(0, THINK_STAGES.findIndex(([id]) => id === phase));
  const wrap = mkEl('div', 'moss-think-strip');
  wrap.setAttribute('role', 'status');
  wrap.setAttribute('aria-live', 'polite');
  wrap.dataset.phase = THINK_STAGES[idx][0];
  const detail = [st.route ? String(st.route).toUpperCase() : '', Number(st.memory_hits) > 0 ? `SAG:${st.memory_hits}` : '', st.detail ? String(st.detail) : ''].filter(Boolean).join(' · ');
  const head = mkEl('div', 'moss-think-strip__head');
  head.append(mkEl('span', 'moss-think-strip__title fui-num', t('think.title')), mkEl('span', 'moss-think-strip__detail fui-num', detail || t('think.active_hint')));
  const steps = mkEl('ol', 'moss-think-strip__steps');
  THINK_STAGES.forEach(([id, code], i) => {
    const seg = mkEl('li', 'moss-think-strip__seg');
    seg.dataset.phase = id;
    seg.dataset.state = i < idx ? 'done' : i === idx ? 'active' : 'idle';
    seg.append(mkEl('span', 'moss-think-strip__code fui-num', code), mkEl('span', 'moss-think-strip__lbl', t(`think.stage_${id}`)));
    steps.append(seg);
  });
  wrap.append(head, steps);
  return wrap;
}

export function turnTagMeta(turn) {
  const job = getDelegatedJob(turn);
  if (turn.context_action) return { code: 'CTX', state: 'data' };
  if (turn.status === 'pending') return { code: 'AUTH', state: 'warn' };
  if (turn.receipt) return { code: 'RCPT', state: 'ok' };
  if (turn.document || turn.file) return { code: 'DOC', state: 'intel' };
  if (turn.images?.length) return { code: 'IMG', state: 'data' };
  if (turn.media?.items?.length || turn.media?.selected || turn.media_in_flight) return { code: 'MEDIA', state: 'ok' };
  if (turn.weather || job?.kind === 'weather') return { code: 'METEO', state: 'data' };
  if (job?.kind === 'web_search') return { code: 'SEARCH', state: 'data' };
  if (job?.kind === 'news') return { code: 'NEWS', state: 'intel' };
  if (turn.local_overview?.length || turn.local_overview_partial?.length) return { code: 'HOST', state: 'warn' };
  if (Array.isArray(turn.wireframes) && turn.wireframes.length) return { code: 'WIRE', state: 'data' };
  if (matchIntelDossier(turn)) return { code: 'INTEL', state: 'intel' };
  if (turn.status === 'error') return { code: 'ERR', state: 'crit' };
  return null;
}

function localizedEmotionName(id, fallbackZh = '', fallbackEn = '') {
  const key = `emotion.${id}`;
  const label = t(key);
  if (label !== key) return label;
  return getLocale().startsWith('zh') ? (fallbackZh || fallbackEn || id) : (fallbackEn || fallbackZh || id);
}

export function renderEmotionBadge(turn) {
  const emo = turn?.emotion;
  const id = String(emo?.id || '').trim().toLowerCase();
  if (!id) return null;

  const state = String(emo.state || 'data').trim().toLowerCase() || 'data';
  const label = localizedEmotionName(id, emo.label_zh, emo.label_en);
  const rawInt = Number(emo.intensity);
  const pct = Number.isFinite(rawInt) && rawInt > 0
    ? Math.max(1, Math.min(100, Math.round(rawInt <= 1 ? rawInt * 100 : rawInt)))
    : null;

  const badge = document.createElement('span');
  badge.className = 'moss-emo-tag';
  badge.dataset.emotion = id;
  badge.dataset.state = state;

  const lblSpan = document.createElement('span');
  lblSpan.className = 'moss-emo-tag__lbl';
  lblSpan.textContent = label;
  badge.append(lblSpan);

  if (pct !== null && id !== 'calm') {
    const pctSpan = document.createElement('span');
    pctSpan.className = 'moss-emo-tag__pct fui-num';
    pctSpan.textContent = `${pct}%`;
    badge.append(pctSpan);
  }

  const tipParts = [emo.code ? `${emo.code} ${label}` : label];
  if (pct !== null) tipParts.push(`${pct}%`);
  if (Array.isArray(emo.secondary) && emo.secondary.length) {
    const secText = emo.secondary
      .map((s) => localizedEmotionName(String(s || '').trim().toLowerCase()))
      .filter(Boolean)
      .join(' · ');
    if (secText) tipParts.push(secText);
  }
  badge.title = tipParts.join(' · ');
  return badge;
}

export function renderMossTurnHead(turn, { job, isStreaming, isFailed, stamp } = {}) {
  const tag = turnTagMeta(turn);
  const statusWord = isStreaming
    ? t('turn.receiving')
    : job?.status === 'pending'
      ? t('turn.delegated_running')
      : isFailed
        ? t('turn.failed')
        : job?.status === 'cancelled'
          ? t('turn.delegated_badge_cancelled')
          : '';
  const replyTime = turn.replied_at ? formatClock(turn.replied_at) : stamp;

  const head = document.createElement('div');
  head.className = 'fui-chat__head';
  head.innerHTML = `
    <span class="fui-chat__from">MOSS</span>
    ${tag ? `<span class="fui-badge" data-state="${tag.state}">${tag.code}</span>` : `<span class="fui-chat__role">${escapeHtml(t('comms.role_ai'))}</span>`}
    ${job?.late && job.status === 'completed' ? `<span class="fui-badge" data-state="ok">${escapeHtml(t('turn.delegated_late'))}</span>` : ''}
    ${turn.failover_provider?.to ? `<span class="fui-badge" data-state="warn" title="${escapeHtml(turn.failover_provider.reason || '')}">${escapeHtml(t('turn.failover_tag', { to: String(turn.failover_provider.to).toUpperCase() }))}</span>` : ''}
    ${statusWord ? `<span class="fui-chat__status">${escapeHtml(statusWord)}</span>` : ''}
    <time class="fui-chat__time">${replyTime}</time>`;

  const emoBadge = renderEmotionBadge(turn);
  if (emoBadge) {
    const timeEl = head.lastElementChild;
    head.insertBefore(emoBadge, timeEl);
  }
  return head;
}

export function renderTurnStats(turn, showCloudCounts) {
  const statParts = [];
  if (showCloudCounts && turn.cloud_requests) {
    statParts.push(t('turn.cloud_req', { total: turn.cloud_requests.total ?? 0 }));
  }
  if (turn.reply_ms != null) statParts.push(`${Math.round(turn.reply_ms)}ms`);
  if (turn.token_usage?.total) statParts.push(`${turn.token_usage.total} tok`);
  if (!statParts.length) return null;
  const meta = document.createElement('span');
  meta.className = 'moss-card__meta fui-num';
  meta.textContent = statParts.join(' · ');
  return meta;
}

function makeHudBtn(label, onClick, kind = 'data') {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'fui-btn moss-hud-trigger';
  btn.dataset.hudKind = kind;
  btn.textContent = label;
  btn.addEventListener('click', onClick);
  return btn;
}

function makeToolBtn(label, onClick, extraClass = '') {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = extraClass ? `moss-turn-tool-btn ${extraClass}` : 'moss-turn-tool-btn';
  btn.textContent = label;
  btn.addEventListener('click', onClick);
  return btn;
}

export function widgetSignature(w) {
  return w ? `${w.kind || ''}:${w.title || ''}:${w.subtitle || ''}:${JSON.stringify(w.spec || {})}` : '';
}

export function turnSignature(turn, index, isLatestTurn = false, { showCloudCounts = false, jevHandoff = false, authRole = '' } = {}) {
  const job = getDelegatedJob(turn);
  const toolTraceSig = Array.isArray(turn.tool_trace)
    ? turn.tool_trace.map((tr) => `${tr.id || tr.name || ''}:${tr.label || ''}:${tr.status || ''}:${tr.ms ?? ''}:${tr.error || ''}`).join(',')
    : '';
  const suggestionsSig = isLatestTurn && Array.isArray(turn.suggestions)
    ? turn.suggestions.slice(0, 3).map((s) => `${s?.kind || ''}:${s?.label || ''}:${s?.prompt || ''}`).join(';')
    : '';
  const emo = turn.emotion;
  const ts = turn.thinking_stage && typeof turn.thinking_stage === 'object'
    ? `${turn.thinking_stage.phase || ''}:${turn.thinking_stage.route || ''}:${turn.thinking_stage.detail || ''}:${turn.thinking_stage.memory_hits ?? ''}:${turn.thinking_stage.updated_at || ''}`
    : '';
  return [
    index, turn.id, turn.status, isLatestTurn ? '1' : '0',
    job ? `${job.kind}:${job.status}:${job.label}:${job.late}` : '',
    turn.user, turn.reply || '',
    turn.partial_reply ? turn.partial_reply.length : 0,
    turn.partial_reply ? turn.partial_reply.slice(-32) : '',
    turn.error || '', turn.preview || '', Boolean(turn.verify_only),
    turn.created_at || '', turn.replied_at || '',
    turn.receipt?.filename || '', turn.desktop_confirmation?.action || '',
    `${turn.media?.selected?.media_id || ''}:${Array.isArray(turn.media?.items) ? turn.media.items.length : 0}:${Boolean(turn.media_in_flight)}`,
    `${turn.weather?.temperature ?? turn.weather?.temp_c ?? ''}:${turn.weather?.temperature_min ?? ''}:${turn.weather?.temperature_max ?? ''}`,
    `${turn.local_overview?.length || 0}:${turn.local_overview_partial?.length || 0}`,
    `${turn.document?.title || turn.document?.filename || turn.document?.name || ''}:${turn.file?.filename || ''}:${turn.images?.length || 0}`,
    turn.context_action?.kind || '', turn.jev?.candidate_count || 0,
    turn.reply_context?.request_id || '', turn.window_read_status || '', toolTraceSig, suggestionsSig,
    turn.failover_provider ? JSON.stringify(turn.failover_provider) : '',
    emo ? `${emo.id || ''}:${emo.intensity ?? ''}:${(emo.secondary || []).join(',')}` : '',
    ts,
    turn.trace ? JSON.stringify(turn.trace) : '',
    turn.reply_ms ?? '', turn.token_usage?.total ?? '',
    Array.isArray(turn.wireframes) ? turn.wireframes.map((w) => w?.id || '').join(',') : '',
    widgetSignature(turn.fui_widget),
    showCloudCounts ? (turn.cloud_requests?.total ?? '') : '',
    Boolean(jevHandoff), authRole,
  ].join('|');
}

export function renderTurnActions(turn, ctx) {
  const {
    job, jobMeta, isStreaming, isVisitor, isSimulated, latestState, showError,
    onApprove, onCancel, onCancelDelegated, onCancelWeather, onOpenHud,
    onOpenJevHandoff, onSpeakTurn, onRetryTurn, onSaveNoteTurn,
  } = ctx;

  const actions = document.createElement('div');
  actions.className = 'fui-chat__actions';
  const visitorNow = Boolean(isVisitor?.());
  const cancelDelegated = onCancelDelegated || onCancelWeather;

  if (job?.status === 'pending') {
    const cancel = document.createElement('button');
    cancel.className = 'fui-btn';
    cancel.type = 'button';
    cancel.dataset.cancelDelegated = turn.id;
    if (job.kind === 'weather' || turn.weather_job) cancel.dataset.cancelWeather = turn.id;
    cancel.textContent = t(jobMeta.cancelKey);
    cancel.addEventListener('click', async () => {
      cancel.disabled = true;
      try { await cancelDelegated?.(turn); }
      catch (error) {
        if (cancel.isConnected) { cancel.disabled = false; showError?.(error.message); }
      }
    });
    actions.append(cancel);
  } else if (turn.status === 'pending') {
    if (!visitorNow) {
      const okBtn = document.createElement('button');
      okBtn.type = 'button';
      okBtn.className = 'fui-btn fui-btn--primary';
      okBtn.textContent = turn.desktop_confirmation
        ? t('turn.approve_desktop')
        : turn.verify_only ? t('turn.approve_verify') : t('turn.approve_draft');
      okBtn.addEventListener('click', () => onApprove?.(turn.id));
      actions.append(okBtn);
    }
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'fui-btn';
    cancelBtn.textContent = turn.desktop_confirmation ? t('turn.cancel_action') : t('turn.cancel_draft');
    cancelBtn.addEventListener('click', () => onCancel?.(turn.id));
    actions.append(cancelBtn, makeHudBtn(t('turn.hud_action'), () => onOpenHud?.(turn, 'action'), 'warn'));
  } else if (isStreaming) {
    const stopBtn = document.createElement('button');
    stopBtn.type = 'button';
    stopBtn.className = 'fui-btn';
    stopBtn.textContent = turn.desktop_confirmation?.action === 'powershell' ? t('turn.stop_ps') : t('turn.stop_reply');
    stopBtn.addEventListener('click', () => onCancel?.(turn.id));
    actions.append(stopBtn);
  }

  const hudSpecs = [
    [turn.document || turn.file, 'turn.hud_doc', 'doc', 'intel'],
    [turn.images?.length, 'turn.hud_image', 'image', 'data'],
    [turn.local_overview?.length || turn.local_overview_partial?.length, 'turn.hud_host', 'host', 'warn'],
    [turn.weather, 'turn.hud_weather', 'weather', 'data'],
    [turn.media?.items?.length || turn.media?.selected, 'turn.hud_media', 'media', 'ok'],
    [turn.context_action, 'turn.hud_context', 'context', 'data'],
    [Array.isArray(turn.wireframes) && turn.wireframes.length, 'turn.hud_wireframe', 'wireframe', 'data'],
    [matchIntelDossier(turn), 'turn.hud_intel', 'intel', 'intel'],
  ];
  for (const [cond, key, type, kind] of hudSpecs) {
    if (cond) actions.append(makeHudBtn(t(key), () => onOpenHud?.(turn, type), kind));
  }

  if (turn.status === 'replied' && turn.jev?.candidate_count > 0 && turn.reply) {
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'fui-btn';
    copyBtn.textContent = t('turn.copy_reply');
    copyBtn.addEventListener('click', async () => {
      try { if (await safeCopyText(turn.reply)) copyBtn.textContent = t('turn.copied'); } catch { /* ignore */ }
    });
    actions.append(copyBtn);
    if (latestState?.jev_handoff) {
      const fillBtn = document.createElement('button');
      fillBtn.type = 'button';
      fillBtn.className = 'fui-btn';
      fillBtn.textContent = t('turn.jev_fill');
      fillBtn.addEventListener('click', () => onOpenJevHandoff?.({ chatId: turn.chat_id, turnId: turn.id, text: turn.reply }));
      actions.append(fillBtn);
    }
  }

  const hasCompletedReply = (turn.status === 'replied' || turn.status === 'saved') && Boolean(String(turn.reply || '').trim());
  if (hasCompletedReply) {
    const utilRow = document.createElement('div');
    utilRow.className = 'moss-turn-tools';
    let copyResetTimer = 0;
    const cpBtn = makeToolBtn(t('turn.copy'), async () => {
      if (!(await safeCopyText(turn.reply))) return;
      clearTimeout(copyResetTimer);
      cpBtn.textContent = t('turn.copied');
      cpBtn.dataset.copied = 'true';
      cpBtn.dataset.state = 'ok';
      copyResetTimer = setTimeout(() => {
        if (!cpBtn.isConnected) return;
        cpBtn.textContent = t('turn.copy');
        delete cpBtn.dataset.copied;
        delete cpBtn.dataset.state;
      }, 1500);
    }, 'moss-copy-reply-btn');
    cpBtn.dataset.copyReply = turn.id;
    cpBtn.title = t('turn.copy_reply');
    cpBtn.setAttribute('aria-label', t('turn.copy_reply'));
    utilRow.append(cpBtn);

    if (turn.status === 'replied') {
      utilRow.append(
        makeToolBtn(t('turn.speak'), () => onSpeakTurn?.(turn)),
        makeToolBtn(t('turn.retry'), () => onRetryTurn?.(turn)),
      );
      if (!visitorNow) {
        const noteBtn = makeToolBtn(t('turn.save_note'), async () => {
          if (isVisitor?.()) return;
          if ((await onSaveNoteTurn?.(turn)) !== false) {
            noteBtn.textContent = t('turn.saved_note');
            setTimeout(() => { if (noteBtn.isConnected) noteBtn.textContent = t('turn.save_note'); }, 1500);
          }
        });
        noteBtn.dataset.csOnly = 'true';
        utilRow.append(noteBtn);
      }
    }

    if (!visitorNow) {
      let sagResetTimer = 0;
      const sagBtn = makeToolBtn(t('turn.save_sag'), async () => {
        if (isVisitor?.() || sagBtn.disabled) return;
        clearTimeout(sagResetTimer);
        sagBtn.disabled = true;
        sagBtn.dataset.state = 'warn';
        sagBtn.textContent = t('turn.saving_sag');
        try {
          if (isSimulated?.()) throw new Error('simulated');
          const title = (String(turn.user || '').replace(/\s+/g, ' ').trim() || 'MOSS 知识摘录').slice(0, 60);
          const content = String(turn.reply || '').trim().slice(0, 4000);
          const resp = await fetch('/api/sag/ingest', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title, content, source: 'chat_reply', source_ref: String(turn.id || '') }),
          });
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          if (!sagBtn.isConnected) return;
          sagBtn.dataset.state = 'ok';
          sagBtn.dataset.savedSag = 'true';
          sagBtn.textContent = t('turn.saved_sag');
        } catch {
          if (!sagBtn.isConnected) return;
          sagBtn.dataset.state = 'crit';
          sagBtn.textContent = t('turn.save_sag_err');
        }
        sagResetTimer = setTimeout(() => {
          if (!sagBtn.isConnected) return;
          sagBtn.disabled = false;
          sagBtn.textContent = t('turn.save_sag');
          delete sagBtn.dataset.state;
          delete sagBtn.dataset.savedSag;
        }, 2400);
      }, 'moss-save-sag-btn');
      sagBtn.dataset.csOnly = 'true';
      sagBtn.dataset.saveSag = turn.id;
      sagBtn.title = t('turn.save_sag');
      utilRow.append(sagBtn);
    }
    actions.append(utilRow);
  } else if ((turn.status === 'error' || turn.status === 'cancelled' || job?.status === 'failed' || job?.status === 'cancelled') && turn.user) {
    const utilRow = document.createElement('div');
    utilRow.className = 'moss-turn-tools';
    utilRow.append(
      makeToolBtn(t('turn.retry'), () => onRetryTurn?.(turn)),
      makeToolBtn(t('turn.edit_retry'), () => onRetryTurn?.(turn, { editFirst: true })),
    );
    actions.append(utilRow);
  }

  return actions.children.length ? actions : null;
}
