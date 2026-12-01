/**
 * Always-On Right Rail Tactical MOSS Comms Log (.fui-chat).
 *
 * Strictly follows references/components/chat.md + game-FUI tactical command discipline:
 *  - Left-aligned sequence-indexed attributed statements (NO bubbles, NO zig-zag, NO avatars)
 *  - Bright leading bar for OP-01, line-3 leading bar for MOSS
 *  - Structured inline cards + 1-click contextual HUD popup triggers for every turn
 *  - Compact Quick-Directive bar right above the IME-safe composer
 */
import { escapeHtml } from './hud/utils.js';
import { matchIntelDossier } from './hud-popups.js';
import { formatClock, t } from './i18n.js';
import { safeCopyText } from './safe-web.js';
import { renderGenerativeWidget } from './brain-deck.js';
import { delegatedKindMeta, getDelegatedJob } from './weather-submission.js';
import { submitWindowReplyByVoice } from '/static/context-tools.js';

const ACTIVE_STATES = new Set(['thinking', 'pending', 'saving']);
const MEDIA_INTENT_RE = /(?:来|放|播|点|听|选|唱).*?歌(?:儿)?|(?<!谷)歌(?:曲|单|词|谱)|播放|音乐|视频|曲库|媒体|mv|music|play\s|曲儿/i;
const PLAYBACK_TARGET = '(?:(?:当前(?:的)?|这(?:首|段|个))?(?:音乐|歌曲|歌|音频|视频|影片|短片|电影|播放器)|这(?:一)?首)';
const PLAYBACK_CONTROL = '(?:暂停|停一下|停一停|停下|停止|关掉|关闭|继续|恢复|接着)';
const PLAYBACK_VERB = '(?:播放|放|播)';
const PLAYBACK_MODIFIER = String.raw`\s*(?:一下|下)?\s*`;
const EXPLICIT_PLAYBACK_CONTROL = new RegExp(
  String.raw`^(?:(?:MOSS|莫斯|摩斯)\s*[,，、]\s*)?(?:(?:请你?|麻烦你?|帮我|给我|先|那就)\s*)*(?:` +
  String.raw`${PLAYBACK_CONTROL}(?:${PLAYBACK_VERB}(?:${PLAYBACK_MODIFIER}${PLAYBACK_TARGET})?|${PLAYBACK_MODIFIER}${PLAYBACK_TARGET})|` +
  String.raw`(?:把|将|让)?${PLAYBACK_TARGET}\s*(?:先)?${PLAYBACK_CONTROL}${PLAYBACK_VERB}?|` +
  String.raw`(?:别|不要|不用)(?:再|继续)?${PLAYBACK_VERB}\s*(?:这(?:一)?(?:首(?:歌曲|歌|曲子)?|段)了?|${PLAYBACK_TARGET}了|了)` +
  String.raw`)(?:一下|一会儿|一会)?(?:吧|啦)?\s*[。！!]?\s*$`, 'iu',
);
const REPLY_CORRECTION = /^(?:(?:MOSS|莫斯|摩斯)[\s,，、]+)?(?:(?:请你?|麻烦你?)\s*)?(?:先)?(?:停止(?:继续)?(?:当前的?|这轮的?|本轮的?)?(?:回答|回复)|别(?:继续)?(?:回答|回复)(?:了)?|取消(?:这轮|本轮|当前)(?:回答|回复)|算了)[\s,，、。;；!！]*(?:改问|我改问|改成问|换(?:一)?个问题)[\s,，、。:：;；!！]*(\S[\s\S]*\S)$/iu;

const CALENDAR_DECISIONS = new Map([
  ['calendar_create', ['确认创建', '取消日程', '不创建了', '不用安排了']],
  ['calendar_reschedule', ['确认改期', '取消改期', '不改了']],
  ['calendar_cancel', ['确认取消', '保留这项日程', '保留日程', '不取消了']],
]);

export function isExplicitPlaybackControl(text) {
  return EXPLICIT_PLAYBACK_CONTROL.test((text || '').trim());
}

function replacementQuestion(text) {
  const next = REPLY_CORRECTION.exec((text || '').trim())?.[1];
  return next && next.length <= 1200 && new TextEncoder().encode(next).length <= 2700 ? next : null;
}

const calendarDecision = (turn) => CALENDAR_DECISIONS.get(turn?.desktop_confirmation?.action);
const decisionWords = (text) => text.normalize('NFKC').trim().replace(/[。!]+$/u, '').trimEnd();
const commandAnswer = (text) => text.normalize('NFKC').replace(/^(?:MOSS|莫斯)[\s,、]+/iu, '')
  .replace(/[。!]+$/u, '').trim().replace(/^(?:请你?|麻烦你?)\s*/u, '').replace(/(?:吧|呀|啊|呗)$/u, '');

function readDecision(text, turn, spoken) {
  const answer = decisionWords(text);
  const cmd = commandAnswer(text);
  const replyStop = /^(?:停止(?:回复|播报)|(?:先)?别(?:继续)?(?:说|播报)了|不用(?:继续)?说了|不要继续说了)$/u.test(cmd);
  if (replyStop && (cmd.includes('播报') ||
      (turn?.status !== 'thinking' && !(turn?.status === 'saving' && turn?.receipt)))) {
    return 'stop-speech';
  }
  if (!turn) return null;
  if (isExplicitPlaybackControl(text) && turn.source !== 'media' && !turn.media_in_flight) return null;
  const calendar = calendarDecision(turn);
  if (turn.status === 'pending') {
    const confirm = calendar?.[0] || (turn.desktop_confirmation ? '确认执行' : '确认保存');
    const allowed = spoken ? (calendar ? [confirm] : turn.desktop_confirmation ? [] : [confirm, '确认'])
      : [confirm, '确认', ...(calendar ? ['确认执行'] : [])];
    if (allowed.includes(answer)) return 'approve';
    if (calendar?.slice(1).includes(answer) || (!calendar && ['算了', '取消保存', '不保存了', '不用保存了', '别保存了'].includes(cmd))) {
      return 'cancel';
    }
  }
  if (turn.status === 'saving' && turn.desktop_confirmation && turn.desktop_confirmation.action !== 'powershell') {
    return null;
  }
  const wait = turn.status === 'thinking' && /^(?:先)?(?:停一下|等一下|等等|稍等一下)$/u.test(cmd);
  const stopTurn = /^(?:取消(?:这轮|本轮|当前请求|当前任务|操作|草稿)?|停止(?:这轮|本轮|当前请求|当前任务|回复)?)$/u.test(cmd);
  return (replyStop || wait || stopTurn) ? 'cancel' : null;
}

function turnTagMeta(turn) {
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
  if (matchIntelDossier(turn)) return { code: 'INTEL', state: 'intel' };
  if (turn.status === 'error') return { code: 'ERR', state: 'crit' };
  return null;
}

function traceRouteState(route) {
  const r = String(route || '').toLowerCase();
  if (r.includes('failover') || r.includes('error')) return 'warn';
  if (r === 'local' || r === 'direct_rule' || r === 'direct') return 'ok';
  return 'data';
}

function formatTraceEntry(item) {
  if (item == null) return '';
  if (typeof item === 'string' || typeof item === 'number') return String(item);
  if (typeof item !== 'object') return '';
  if (item.rule && item.reason) return `${item.id ? `L#${item.id} ` : ''}${item.rule} (${item.reason})`;
  if (item.rule) return `${item.id ? `L#${item.id} ` : ''}${item.rule}`;
  if (item.key && item.value) return `${item.key}: ${item.value}`;
  if (item.statement) return String(item.statement);
  if (item.title && item.id) return `E#${item.id} ${item.title}`;
  if (item.title) return String(item.title);
  if (item.name && item.ms != null) return `${item.name} (${Math.round(Number(item.ms))}ms)`;
  if (item.name) return String(item.name);
  if (item.label) return String(item.label);
  if (item.summary) return String(item.summary);
  if (item.reason) return String(item.reason);
  return '';
}

function renderTurnTraceMatrix(turn, expandedSet) {
  const tr = turn?.trace;
  if (!tr || typeof tr !== 'object') return null;

  const routeRaw = String(tr.route || 'local').trim();
  const routeCode = routeRaw.toUpperCase();
  const routeState = traceRouteState(routeRaw);
  const provider = String(tr.provider || '').trim();
  const model = String(tr.model || '').trim();
  const msVal = Number.isFinite(Number(tr.reply_ms))
    ? Math.round(Number(tr.reply_ms))
    : (Number.isFinite(Number(turn.reply_ms)) ? Math.round(Number(turn.reply_ms)) : null);
  const tools = (Array.isArray(tr.tools) ? tr.tools : []).map(formatTraceEntry).filter(Boolean);
  const soulHits = (Array.isArray(tr.soul_hits) ? tr.soul_hits : []).map(formatTraceEntry).filter(Boolean);
  const sagHits = (Array.isArray(tr.sag_hits) ? tr.sag_hits : []).map(formatTraceEntry).filter(Boolean);
  const rsiApplied = (Array.isArray(tr.rsi_applied) ? tr.rsi_applied : []).map(formatTraceEntry).filter(Boolean);
  const rsiSuppressed = (Array.isArray(tr.rsi_suppressed) ? tr.rsi_suppressed : []).map(formatTraceEntry).filter(Boolean);

  const pillParts = [routeCode];
  if (msVal !== null) pillParts.push(`${msVal}ms`);
  if (tools.length) pillParts.push(t('trace.badge_tools', { n: tools.length }));
  if (soulHits.length) pillParts.push(t('trace.badge_soul', { n: soulHits.length }));
  if (sagHits.length) pillParts.push(t('trace.badge_sag', { n: sagHits.length }));
  if (rsiApplied.length) pillParts.push(t('trace.badge_rsi', { n: rsiApplied.length }));
  if (rsiSuppressed.length) pillParts.push(t('trace.badge_blocked', { n: rsiSuppressed.length }));

  const isOpen = expandedSet.has(turn.id);
  const wrap = document.createElement('div');
  wrap.className = 'moss-turn-trace';
  wrap.dataset.state = routeState;

  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'moss-trace-pill fui-num';
  trigger.setAttribute('aria-expanded', String(isOpen));
  trigger.innerHTML = `<span class="moss-trace-pill__bar" aria-hidden="true"></span>`
    + `<span class="moss-trace-pill__text">${escapeHtml(pillParts.join(' · '))}</span>`
    + `<span class="moss-trace-pill__chev" aria-hidden="true">${isOpen ? '▾' : '▸'}</span>`;

  const matrix = document.createElement('div');
  matrix.className = 'moss-trace-matrix';
  matrix.hidden = !isOpen;

  const engineLabel = [provider ? provider.toUpperCase() : '', model].filter(Boolean).join(' / ') || '—';
  const toolsHtml = tools.length
    ? tools.map((name) => `<span class="moss-trace-chip fui-num" data-state="ok">${escapeHtml(name)}</span>`).join('')
    : `<span class="moss-trace-empty fui-num">${escapeHtml(t('trace.none'))}</span>`;

  const renderCell = (labelKey, items, state) => {
    const itemsHtml = items.length
      ? `<ul class="moss-trace-cell__list">${items.slice(0, 6).map((x) => `<li>${escapeHtml(x)}</li>`).join('')}</ul>`
      : `<span class="moss-trace-empty fui-num">${escapeHtml(t('trace.none'))}</span>`;
    return `<div class="moss-trace-cell" data-state="${items.length ? state : 'idle'}">`
      + `<div class="moss-trace-cell__head"><span class="fui-label">${escapeHtml(t(labelKey))}</span><span class="fui-badge fui-num" data-state="${items.length ? state : 'idle'}">${items.length}</span></div>`
      + `${itemsHtml}</div>`;
  };

  matrix.innerHTML = `<div class="moss-trace-matrix__head">`
    + `<span class="fui-label">${escapeHtml(t('trace.matrix_title'))}</span>`
    + `<button type="button" class="fui-btn moss-trace-brain-btn" data-cs-only="true">${escapeHtml(t('trace.open_brain'))}</button>`
    + `</div>`
    + `<div class="moss-trace-kv">`
    + `<div><span class="fui-label">${escapeHtml(t('trace.route'))}</span><span class="fui-badge fui-num" data-state="${routeState}">${escapeHtml(routeCode)}</span></div>`
    + `<div><span class="fui-label">${escapeHtml(t('trace.provider'))}</span><span class="fui-num moss-trace-kv__val">${escapeHtml(engineLabel)}</span></div>`
    + `<div><span class="fui-label">${escapeHtml(t('trace.latency'))}</span><span class="fui-num moss-trace-kv__val">${msVal !== null ? `${msVal}ms` : '—'}</span></div>`
    + `</div>`
    + `<div class="moss-trace-tools-row"><span class="fui-label">${escapeHtml(t('trace.tools'))}</span><div class="moss-trace-chips">${toolsHtml}</div></div>`
    + `<div class="moss-trace-grid">`
    + renderCell('trace.soul_hits', soulHits, 'data')
    + renderCell('trace.sag_hits', sagHits, 'data')
    + renderCell('trace.rsi_applied', rsiApplied, 'ok')
    + renderCell('trace.rsi_suppressed', rsiSuppressed, 'warn')
    + `</div>`;

  const brainJump = matrix.querySelector('.moss-trace-brain-btn');
  brainJump?.addEventListener('click', () => {
    window.dispatchEvent(new CustomEvent('moss-open-brain', { detail: { tab: 'rsi', turnId: turn.id } }));
  });

  trigger.addEventListener('click', () => {
    const nextOpen = matrix.hidden;
    matrix.hidden = !nextOpen;
    trigger.setAttribute('aria-expanded', String(nextOpen));
    const chev = trigger.querySelector('.moss-trace-pill__chev');
    if (chev) chev.textContent = nextOpen ? '▾' : '▸';
    if (nextOpen) expandedSet.add(turn.id);
    else expandedSet.delete(turn.id);
  });

  wrap.append(trigger, matrix);
  return wrap;
}

export function createDialogueController({
  onSendMessage,
  onMediaIntent,
  onApprove,
  onCancel,
  onCancelWeather,
  onCancelDelegated,
  onReplaceReply,
  onStopSpeech,
  onToggleMic,
  onInterrupt,
  onOpenHud,
  onOpenJevHandoff,
  onNewChat,
  onOpenModal,
  onSpeakTurn,
  onRetryTurn,
  onSaveNoteTurn,
  onAttachSubmit,
  onSlashCommand,
  onSuggestionClick,
}) {
  const panelEl = document.getElementById('comms-panel');
  const logEl = document.getElementById('comms-log');
  const emptyEl = document.getElementById('comms-empty');
  const typingEl = document.getElementById('comms-typing');
  const formEl = document.getElementById('comms-composer');
  const inputEl = document.getElementById('comms-input');
  const sendBtn = document.getElementById('comms-send');
  const hintEl = document.getElementById('comms-hint');
  const countEl = document.getElementById('comms-count');
  const micBtn = document.getElementById('comms-mic');
  const interruptBtn = document.getElementById('comms-interrupt');
  const voiceStatusEl = document.getElementById('comms-voice-status');
  const errorEl = document.getElementById('comms-error');
  const newChatBtn = document.getElementById('comms-new');
  const attachBtn = document.getElementById('comms-attach-btn');
  const attachInput = document.getElementById('comms-attach-input');
  const attachPill = document.getElementById('comms-attach-pill');
  const attachThumb = document.getElementById('comms-attach-thumb');
  const attachNameEl = document.getElementById('comms-attach-name');
  const attachMetaEl = document.getElementById('comms-attach-meta');
  const attachClearBtn = document.getElementById('comms-attach-clear');
  const slashMenuEl = document.getElementById('comms-slash-menu');

  let latestState = { turns: [] };
  let posting = false;
  let pendingAttachment = null;
  let attachmentSeq = 0;
  let editRevision = 0;
  let composing = false;
  const drafts = new Map();
  const renderedTurns = new Map();
  const expandedTraceTurns = new Set();
  let renderedChatId = null;
  let renderEpoch = 0;
  let lastRenderEpoch = 0;
  let showCloudCounts = false;
  try {
    showCloudCounts = (localStorage.getItem('moss-fui.cloud-counts') ?? localStorage.getItem('moss.cloud.requests')) === 'on';
  } catch { /* ignore */ }

  const SLASH_COMMANDS = [
    { cmd: '/brief', label: '态势简报', prompt: '请给我一份当前时刻的态势简报' },
    { cmd: '/music', label: '先来首歌', prompt: '先来首歌吧' },
    { cmd: '/dream', label: '夜间深度整理', prompt: '帮我做一次深度整理并汇报世界模型' },
    { cmd: '/sleep30', label: '30 分钟后停歌', prompt: '30分钟后停歌' },
    { cmd: '/routines', label: '查看周期任务', prompt: '列出我所有的周期例行任务' },
    { cmd: '/favs', label: '查看收藏歌单', prompt: '列出我收藏的歌曲' },
    { cmd: '/gesture', label: '开启/关闭手势交互 (Alt+G)', action: 'toggle-gesture' },
    { cmd: '/mute', label: '切换会议静默', action: 'toggle-mute' },
    { cmd: '/float', label: '切换独立浮窗', action: 'toggle-float' },
    { cmd: '/cmd', label: '打开 ⌘K 命令面板', action: 'open-cmdk' },
    { cmd: '/history', label: '打开历史搜索', action: 'open-history' },
  ];

  function clearAttachment() {
    ++attachmentSeq;
    pendingAttachment = null;
    if (attachPill) attachPill.hidden = true;
    if (attachThumb) { attachThumb.hidden = true; attachThumb.removeAttribute('src'); }
    if (attachInput) attachInput.value = '';
    updateComposerState();
  }

  function queueFileAttachment(file) {
    if (!file) return;
    // Account for ~34% Data URL base64 overhead against the 16 MiB server JSON limit.
    if (file.size > 11.5 * 1024 * 1024) {
      showError('附件超出 11.5 MB 上限。');
      return;
    }
    const seq = ++attachmentSeq;
    const reader = new FileReader();
    reader.onerror = () => {
      if (seq !== attachmentSeq) return;
      showError('读取附件失败，请重试。');
    };
    reader.onload = () => {
      if (seq !== attachmentSeq) return;
      const dataUrl = String(reader.result || '');
      const isImg = (file.type || '').startsWith('image/');
      pendingAttachment = {
        name: file.name || (isImg ? `screenshot-${Date.now()}.png` : 'document.txt'),
        mime: file.type || (isImg ? 'image/png' : 'application/octet-stream'),
        size: file.size,
        data_b64: dataUrl,
        isImage: isImg,
      };
      if (attachNameEl) attachNameEl.textContent = pendingAttachment.name;
      if (attachMetaEl) attachMetaEl.textContent = file.size >= 1024 * 1024
        ? `${(file.size / (1024 * 1024)).toFixed(1)} MB`
        : `${Math.max(1, Math.round(file.size / 1024))} KB`;
      if (attachThumb) {
        if (isImg) { attachThumb.src = dataUrl; attachThumb.hidden = false; }
        else { attachThumb.hidden = true; attachThumb.removeAttribute('src'); }
      }
      if (attachPill) attachPill.hidden = false;
      showError('');
      updateComposerState();
      inputEl?.focus();
    };
    reader.readAsDataURL(file);
  }

  function renderSlashMenu() {
    if (!slashMenuEl || !inputEl) return;
    const raw = inputEl.value;
    if (!raw.startsWith('/') || raw.includes(' ') || raw.includes('\n')) {
      slashMenuEl.hidden = true;
      return;
    }
    const q = raw.toLowerCase();
    const matches = SLASH_COMMANDS.filter((c) => c.cmd.startsWith(q) || c.label.toLowerCase().includes(q.slice(1)));
    if (!matches.length) {
      slashMenuEl.hidden = true;
      return;
    }
    slashMenuEl.replaceChildren();
    for (const item of matches.slice(0, 7)) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'moss-slash-item';
      btn.innerHTML = `<span class="fui-num moss-slash-item__cmd">${escapeHtml(item.cmd)}</span><span class="moss-slash-item__lbl">${escapeHtml(item.label)}</span>`;
      btn.addEventListener('click', () => {
        slashMenuEl.hidden = true;
        inputEl.value = '';
        resizeInput();
        updateComposerState();
        if (item.action) onSlashCommand?.(item.action);
        else if (item.prompt) void submitText(item.prompt);
      });
      slashMenuEl.append(btn);
    }
    slashMenuEl.hidden = false;
  }

  function atBottom() {
    if (!logEl) return true;
    return logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 32;
  }

  function resizeInput() {
    if (!inputEl) return;
    inputEl.style.height = 'auto';
    inputEl.style.height = `${Math.min(120, inputEl.scrollHeight)}px`;
    if (countEl) countEl.textContent = `${inputEl.value.length} / 1200`;
  }

  function updateComposerState() {
    const active = (latestState.turns || []).find((tr) => ACTIVE_STATES.has(tr.status));
    const hasText = Boolean(inputEl?.value.trim()) || Boolean(pendingAttachment);
    if (sendBtn) sendBtn.disabled = posting || !hasText;
    if (typingEl) typingEl.hidden = !(active && (active.status === 'thinking' || active.status === 'saving'));
    if (hintEl) {
      if (pendingAttachment) hintEl.textContent = t('comms.attach_ready');
      else if (active?.status === 'pending') hintEl.textContent = t('comms.hint_pending');
      else if (active) hintEl.textContent = t('comms.hint_working');
      else hintEl.textContent = t('comms.hint');
    }
    if (newChatBtn) newChatBtn.disabled = posting || Boolean(active && active.status !== 'pending');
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

  function suggestionState(kind) {
    switch (String(kind || '').toLowerCase()) {
      case 'weather':
      case 'search': return 'data';
      case 'news':
      case 'calendar': return 'intel';
      case 'media': return 'ok';
      case 'system': return 'warn';
      default: return 'info';
    }
  }

  function renderTurnItems(turn, index, { isLatestTurn = false } = {}) {
    const frag = document.createDocumentFragment();
    const seq = String(index + 1).padStart(2, '0');
    const stamp = turn.created_at ? formatClock(turn.created_at) : '--:--:--';
    const tag = turnTagMeta(turn);

    // 1. Operator directive
    const userLi = document.createElement('li');
    userLi.className = 'fui-chat__item';
    userLi.dataset.from = 'self';
    userLi.dataset.turnId = turn.id;
    userLi.innerHTML = `
      <div class="fui-chat__head">
        <span class="moss-turn-seq fui-num">${seq}</span>
        <span class="fui-chat__from">OP-01</span>
        <span class="fui-chat__role">${escapeHtml(t('comms.you'))}</span>
        <time class="fui-chat__time" datetime="${escapeHtml(turn.created_at || '')}">${stamp}</time>
      </div>
      <div class="fui-chat__body"><p></p></div>`;
    const userText = turn.reply_context?.goal ? `${turn.user}\n${turn.reply_context.goal}` : turn.user;
    userLi.querySelector('.fui-chat__body p').textContent = userText || '';
    frag.append(userLi);

    // 2. MOSS tactical response
    const aiLi = document.createElement('li');
    aiLi.className = 'fui-chat__item';
    aiLi.dataset.from = 'assistant';
    aiLi.dataset.turnId = turn.id;
    const job = getDelegatedJob(turn);
    const jobMeta = job ? delegatedKindMeta(job.kind) : null;
    if (job) {
      aiLi.dataset.delegatedKind = job.kind;
      aiLi.dataset.delegatedStatus = job.status;
      if (job.late) aiLi.dataset.delegatedLate = 'true';
      if (job.kind === 'weather' || turn.weather_job) aiLi.dataset.weatherStatus = job.status;
    }
    const isStreaming = turn.status === 'thinking' || turn.status === 'saving';
    if (isStreaming) {
      aiLi.dataset.streaming = 'true';
      aiLi.setAttribute('aria-busy', 'true');
    }
    const isFailed = turn.status === 'error' || job?.status === 'failed';
    if (isFailed) aiLi.dataset.status = 'failed';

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
    aiLi.append(head);

    const body = document.createElement('div');
    body.className = 'fui-chat__body';

    // Live tool execution stepper during thinking/saving (v8.3) + collapsible rail after completion
    if (Array.isArray(turn.tool_trace) && turn.tool_trace.length) {
      if (isStreaming) {
        const stepsBox = document.createElement('div');
        stepsBox.className = 'moss-tool-steps';
        stepsBox.dataset.live = 'true';
        const runningCnt = turn.tool_trace.filter((item) => item?.status === 'running').length;
        const headRow = document.createElement('div');
        headRow.className = 'moss-tool-steps__head';
        headRow.innerHTML = `<span class="fui-label moss-tool-steps__title">${escapeHtml(t('turn.tool_steps_live', { n: turn.tool_trace.length }))}</span>`
          + `<span class="fui-badge fui-num" data-state="${runningCnt ? 'warn' : 'ok'}">${escapeHtml(runningCnt ? t('stage_ops.tool_running') : t('stage_ops.tool_ok'))}</span>`;
        stepsBox.append(headRow);
        const ol = document.createElement('ol');
        ol.className = 'moss-tool-steps__list';
        turn.tool_trace.forEach((tr, stepIdx) => {
          const st = tr.status === 'error' ? 'crit' : tr.status === 'running' ? 'warn' : 'ok';
          const stepLi = document.createElement('li');
          stepLi.className = 'moss-tool-step';
          stepLi.dataset.state = st;
          stepLi.dataset.toolStatus = tr.status || 'ok';
          const labelTxt = `${tr.label || tr.name || 'tool'}${tr.args ? ` (${tr.args})` : ''}`;
          const statTxt = tr.status === 'running'
            ? t('stage_ops.tool_running')
            : tr.status === 'error'
              ? t('stage_ops.tool_error')
              : `${t('stage_ops.tool_ok')} ${Math.round(Number(tr.ms) || 0)}ms`;
          stepLi.innerHTML = `<span class="moss-tool-step__idx fui-num">${String(stepIdx + 1).padStart(2, '0')}</span>`
            + `<i class="moss-tool-step__dot" aria-hidden="true"></i>`
            + `<span class="moss-tool-step__name" title="${escapeHtml(tr.error ? `${labelTxt} · ${tr.error}` : labelTxt)}">${escapeHtml(labelTxt)}</span>`
            + `<span class="moss-tool-step__stat fui-num">${escapeHtml(statTxt)}</span>`;
          ol.append(stepLi);
        });
        stepsBox.append(ol);
        body.append(stepsBox);
      } else {
        const traceBox = document.createElement('details');
        traceBox.className = 'moss-tool-trace';
        const totalMs = turn.tool_trace.reduce((acc, item) => acc + (Number(item.ms) || 0), 0);
        const anyPar = turn.tool_trace.some((item) => item.parallel);
        const sum = document.createElement('summary');
        sum.className = 'moss-tool-trace__sum fui-num';
        sum.textContent = `${t('turn.trace_label', { n: turn.tool_trace.length, ms: totalMs })}${anyPar ? ` · ${t('turn.trace_parallel')}` : ''}`;
        traceBox.append(sum);
        const ul = document.createElement('ul');
        ul.className = 'moss-tool-trace__list';
        for (const tr of turn.tool_trace) {
          const li = document.createElement('li');
          li.className = 'moss-tool-trace__item fui-num';
          li.dataset.state = tr.status === 'error' ? 'crit' : tr.status === 'running' ? 'warn' : 'ok';
          const argsTxt = tr.args ? ` (${tr.args})` : '';
          const errTxt = tr.error ? ` · ERR: ${tr.error}` : '';
          li.textContent = `${tr.label || tr.name}${argsTxt} · ${tr.status === 'running' ? '…' : `${tr.ms ?? 0}ms`}${errTxt}`;
          ul.append(li);
        }
        traceBox.append(ul);
        body.append(traceBox);
      }
    }

    const stText = turnStatusLine(turn);
    if (stText) {
      const p = document.createElement('p');
      p.className = 'moss-card__meta';
      p.textContent = stText;
      body.append(p);
    }

    // Pending draft or desktop confirmation card
    if (turn.status === 'pending') {
      const card = document.createElement('div');
      card.className = 'moss-card';
      card.dataset.state = 'warn';
      const title = turn.desktop_confirmation?.title || t('turn.draft_preview');
      const detail = turn.desktop_confirmation?.detail || turn.preview || '';
      card.innerHTML = `<div class="moss-card__head"><span class="moss-card__title">${escapeHtml(title)}</span><span class="fui-badge" data-state="warn">${escapeHtml(t('level.warn'))}</span></div><p class="moss-card__body"></p>`;
      card.querySelector('.moss-card__body').textContent = detail;
      body.append(card);
    }

    // Verified draft receipt card
    if (turn.receipt) {
      const card = document.createElement('div');
      card.className = 'moss-card';
      card.dataset.state = 'ok';
      const linkHtml = turn.receipt.filename
        ? `<a class="fui-chat__attach" href="/drafts/${encodeURIComponent(turn.receipt.filename)}" target="_blank" rel="noopener">${escapeHtml(t('turn.open_draft'))}</a>`
        : '';
      card.innerHTML = `<div class="moss-card__head"><span class="moss-card__title">${escapeHtml(t('turn.draft_receipt'))}</span><span class="fui-badge" data-state="ok">${escapeHtml(t('level.ok'))}</span></div><p class="moss-card__body"></p>${linkHtml}`;
      card.querySelector('.moss-card__body').textContent = turn.receipt.text || '';
      body.append(card);
    }

    // Answer or partial streaming text (Safe DOM Markdown renderer — v5.5)
    const answerText = turn.reply || (turn.status === 'thinking' ? turn.partial_reply : '');
    if (answerText) {
      body.append(renderSafeMarkdown(answerText));
    }

    // Generative FUI Declarative Widget (sliders, comparison table, checklist, KPI metrics)
    if (turn.fui_widget) {
      const widgetNode = renderGenerativeWidget(turn.fui_widget);
      if (widgetNode) body.append(widgetNode);
    }

    // Error detail
    if (turn.error) {
      const errP = document.createElement('p');
      errP.className = 'moss-chat-error';
      errP.setAttribute('role', 'alert');
      errP.textContent = turn.error;
      body.append(errP);
    }

    const statParts = [];
    if (showCloudCounts && turn.cloud_requests) {
      statParts.push(t('turn.cloud_req', { total: turn.cloud_requests.total ?? 0 }));
    }
    if (turn.reply_ms != null) statParts.push(`${Math.round(turn.reply_ms)}ms`);
    if (turn.token_usage?.total) statParts.push(`${turn.token_usage.total} tok`);
    if (statParts.length) {
      const meta = document.createElement('span');
      meta.className = 'moss-card__meta fui-num';
      meta.textContent = statParts.join(' · ');
      body.append(meta);
    }

    // Neural Decision Trace Pill & Collapsible Inline Matrix (v8.2-B)
    const traceMatrixNode = renderTurnTraceMatrix(turn, expandedTraceTurns);
    if (traceMatrixNode) {
      body.append(traceMatrixNode);
    }

    aiLi.append(body);

    // Inline Action & Contextual HUD Popup Triggers
    const actions = document.createElement('div');
    actions.className = 'fui-chat__actions';

    const isVisitor = document.body?.dataset?.authRole === 'C';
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
          if (cancel.isConnected) {
            cancel.disabled = false;
            showError(error.message);
          }
        }
      });
      actions.append(cancel);
    } else if (turn.status === 'pending') {
      if (!isVisitor) {
        const okBtn = document.createElement('button');
        okBtn.type = 'button';
        okBtn.className = 'fui-btn fui-btn--primary';
        okBtn.textContent = turn.desktop_confirmation
          ? t('turn.approve_desktop')
          : turn.verify_only
            ? t('turn.approve_verify')
            : t('turn.approve_draft');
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

    if (turn.document || turn.file) {
      actions.append(makeHudBtn(t('turn.hud_doc'), () => onOpenHud?.(turn, 'doc'), 'intel'));
    }
    if (turn.images?.length) {
      actions.append(makeHudBtn(t('turn.hud_image'), () => onOpenHud?.(turn, 'image'), 'data'));
    }
    if (turn.local_overview?.length || turn.local_overview_partial?.length) {
      actions.append(makeHudBtn(t('turn.hud_host'), () => onOpenHud?.(turn, 'host'), 'warn'));
    }
    if (turn.weather) {
      actions.append(makeHudBtn(t('turn.hud_weather'), () => onOpenHud?.(turn, 'weather'), 'data'));
    }
    if (turn.media?.items?.length || turn.media?.selected) {
      actions.append(makeHudBtn(t('turn.hud_media'), () => onOpenHud?.(turn, 'media'), 'ok'));
    }
    if (turn.context_action) {
      actions.append(makeHudBtn(t('turn.hud_context'), () => onOpenHud?.(turn, 'context'), 'data'));
    }
    if (matchIntelDossier(turn)) {
      actions.append(makeHudBtn(t('turn.hud_intel'), () => onOpenHud?.(turn, 'intel'), 'intel'));
    }

    if (turn.status === 'replied' && turn.jev?.candidate_count > 0 && turn.reply) {
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'fui-btn';
      copyBtn.textContent = t('turn.copy_reply');
      copyBtn.addEventListener('click', async () => {
        try {
          const ok = await safeCopyText(turn.reply);
          if (ok) copyBtn.textContent = t('turn.copied');
        } catch { /* ignore */ }
      });
      actions.append(copyBtn);
      if (latestState.jev_handoff) {
        const fillBtn = document.createElement('button');
        fillBtn.type = 'button';
        fillBtn.className = 'fui-btn';
        fillBtn.textContent = t('turn.jev_fill');
        fillBtn.addEventListener('click', () => onOpenJevHandoff?.({ chatId: turn.chat_id, turnId: turn.id, text: turn.reply }));
        actions.append(fillBtn);
      }
    }

    // Restrained per-turn utility action bar for completed or failed MOSS turns (v5.5 / v8.4)
    const hasCompletedReply = (turn.status === 'replied' || turn.status === 'saved') && Boolean(String(turn.reply || '').trim());
    if (hasCompletedReply) {
      const utilRow = document.createElement('div');
      utilRow.className = 'moss-turn-tools';

      const cpBtn = document.createElement('button');
      cpBtn.type = 'button';
      cpBtn.className = 'moss-turn-tool-btn moss-copy-reply-btn';
      cpBtn.dataset.copyReply = turn.id;
      cpBtn.textContent = t('turn.copy');
      cpBtn.title = t('turn.copy_reply');
      cpBtn.setAttribute('aria-label', t('turn.copy_reply'));
      let copyResetTimer = 0;
      cpBtn.addEventListener('click', async () => {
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
      });
      utilRow.append(cpBtn);

      if (turn.status === 'replied') {
        const spkBtn = document.createElement('button');
        spkBtn.type = 'button';
        spkBtn.className = 'moss-turn-tool-btn';
        spkBtn.textContent = t('turn.speak');
        spkBtn.addEventListener('click', () => onSpeakTurn?.(turn));

        const rtyBtn = document.createElement('button');
        rtyBtn.type = 'button';
        rtyBtn.className = 'moss-turn-tool-btn';
        rtyBtn.textContent = t('turn.retry');
        rtyBtn.addEventListener('click', () => onRetryTurn?.(turn));

        utilRow.append(spkBtn, rtyBtn);
        if (document.body?.dataset?.authRole !== 'C') {
          const noteBtn = document.createElement('button');
          noteBtn.type = 'button';
          noteBtn.className = 'moss-turn-tool-btn';
          noteBtn.textContent = t('turn.save_note');
          noteBtn.addEventListener('click', async () => {
            const ok = await onSaveNoteTurn?.(turn);
            if (ok !== false) {
              noteBtn.textContent = t('turn.saved_note');
              setTimeout(() => { if (noteBtn.isConnected) noteBtn.textContent = t('turn.save_note'); }, 1500);
            }
          });
          utilRow.append(noteBtn);
        }
      }
      actions.append(utilRow);
    // Error / Cancelled utility retry (+ Edit-before-retry)
    } else if ((turn.status === 'error' || turn.status === 'cancelled' || job?.status === 'failed' || job?.status === 'cancelled') && turn.user) {
      const utilRow = document.createElement('div');
      utilRow.className = 'moss-turn-tools';
      const rtyBtn = document.createElement('button');
      rtyBtn.type = 'button';
      rtyBtn.className = 'moss-turn-tool-btn';
      rtyBtn.textContent = t('turn.retry');
      rtyBtn.addEventListener('click', () => onRetryTurn?.(turn));
      const editRtyBtn = document.createElement('button');
      editRtyBtn.type = 'button';
      editRtyBtn.className = 'moss-turn-tool-btn';
      editRtyBtn.textContent = t('turn.edit_retry');
      editRtyBtn.addEventListener('click', () => onRetryTurn?.(turn, { editFirst: true }));
      utilRow.append(rtyBtn, editRtyBtn);
      actions.append(utilRow);
    }

    if (actions.children.length) aiLi.append(actions);

    // v8.3 Smart Follow-up Chips — strictly on the latest completed non-empty MOSS reply (max 3)
    const validSuggestions = (isLatestTurn && turn.status === 'replied' && String(turn.reply || '').trim() && Array.isArray(turn.suggestions))
      ? turn.suggestions
        .filter((item) => item && typeof item === 'object' && String(item.label || '').trim() && String(item.prompt || '').trim())
        .slice(0, 3)
      : [];
    if (validSuggestions.length) {
      const sugWrap = document.createElement('div');
      sugWrap.className = 'moss-suggestions';
      sugWrap.setAttribute('role', 'group');
      sugWrap.setAttribute('aria-label', t('turn.suggestions_label'));
      sugWrap.innerHTML = `<div class="moss-suggestions__head"><span class="fui-label moss-suggestions__kicker">${escapeHtml(t('turn.suggestions_label'))}</span></div>`;
      const row = document.createElement('div');
      row.className = 'moss-suggestions__row';
      let chipBusy = false;
      for (const item of validSuggestions) {
        const label = String(item.label).trim();
        const prompt = String(item.prompt).trim();
        const kind = String(item.kind || 'general').trim();
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'moss-suggestion-chip';
        btn.dataset.suggestionKind = kind;
        btn.dataset.state = suggestionState(kind);
        btn.title = prompt;
        btn.innerHTML = `<span class="moss-suggestion-chip__arrow" aria-hidden="true">▸</span>`
          + `<span class="moss-suggestion-chip__text">${escapeHtml(label)}</span>`;
        btn.addEventListener('click', async () => {
          if (chipBusy || posting) return;
          chipBusy = true;
          const siblings = [...row.querySelectorAll('button')];
          for (const b of siblings) b.disabled = true;
          try {
            const res = onSuggestionClick ? await onSuggestionClick(prompt, item, turn) : await submitText(prompt);
            if (res === false && row.isConnected) {
              chipBusy = false;
              for (const b of siblings) b.disabled = false;
            }
          } catch (err) {
            if (err?.message) showError(err.message);
            if (row.isConnected) {
              chipBusy = false;
              for (const b of siblings) b.disabled = false;
            }
          }
        });
        row.append(btn);
      }
      sugWrap.append(row);
      aiLi.append(sugWrap);
    }

    frag.append(aiLi);
    return frag;
  }

  function turnStatusLine(turn) {
    const job = getDelegatedJob(turn);
    if (job) {
      const meta = delegatedKindMeta(job.kind);
      if (job.status === 'pending') {
        const base = t(meta.pendingKey);
        return job.label ? `${base} · ${job.label}` : base;
      }
      if (job.status === 'cancelled') return t(meta.cancelledKey);
      if (job.status === 'failed') return turn.error ? '' : t('turn.delegated_failed');
    }
    switch (turn.status) {
      case 'thinking': return t('turn.thinking');
      case 'pending': return turn.desktop_confirmation ? t('turn.pending_desktop') : t('turn.pending_draft');
      case 'saving': return t('turn.saving');
      case 'saved': return turn.reply ? '' : t('turn.saved');
      case 'cancelled': return t('turn.cancelled');
      case 'error': return turn.error ? '' : t('turn.error');
      default: return '';
    }
  }

  const INITIAL_VISIBLE_TURNS = 40;
  let visibleTurnLimit = INITIAL_VISIBLE_TURNS;

  function widgetSignature(w) {
    return w ? `${w.kind || ''}:${w.title || ''}:${w.subtitle || ''}:${JSON.stringify(w.spec || {})}` : '';
  }

  function turnSignature(turn, index, isLatestTurn = false) {
    const job = getDelegatedJob(turn);
    const toolTraceSig = Array.isArray(turn.tool_trace)
      ? turn.tool_trace.map((tr) => `${tr.id || tr.name || ''}:${tr.label || ''}:${tr.status || ''}:${tr.ms ?? ''}:${tr.error || ''}`).join(',')
      : '';
    const suggestionsSig = isLatestTurn && Array.isArray(turn.suggestions)
      ? turn.suggestions.slice(0, 3).map((s) => `${s?.kind || ''}:${s?.label || ''}:${s?.prompt || ''}`).join(';')
      : '';
    const mediaSel = turn.media?.selected?.media_id || '';
    const mediaCnt = Array.isArray(turn.media?.items) ? turn.media.items.length : 0;
    const partialLen = turn.partial_reply ? turn.partial_reply.length : 0;
    const replyHead = turn.partial_reply ? turn.partial_reply.slice(-32) : '';
    return [
      index,
      turn.id,
      turn.status,
      isLatestTurn ? '1' : '0',
      job ? `${job.kind}:${job.status}:${job.label}:${job.late}` : '',
      turn.user,
      turn.reply || '',
      partialLen,
      replyHead,
      turn.error || '',
      turn.preview || '',
      Boolean(turn.verify_only),
      turn.created_at || '',
      turn.replied_at || '',
      turn.receipt?.filename || '',
      turn.desktop_confirmation?.action || '',
      `${mediaSel}:${mediaCnt}:${Boolean(turn.media_in_flight)}`,
      `${turn.weather?.temperature ?? turn.weather?.temp_c ?? ''}:${turn.weather?.temperature_min ?? ''}:${turn.weather?.temperature_max ?? ''}`,
      `${turn.local_overview?.length || 0}:${turn.local_overview_partial?.length || 0}`,
      `${turn.document?.title || turn.document?.filename || turn.document?.name || ''}:${turn.file?.filename || ''}:${turn.images?.length || 0}`,
      turn.context_action?.kind || '',
      turn.jev?.candidate_count || 0,
      turn.reply_context?.request_id || '',
      toolTraceSig,
      suggestionsSig,
      turn.failover_provider ? JSON.stringify(turn.failover_provider) : '',
      turn.trace ? JSON.stringify(turn.trace) : '',
      turn.reply_ms ?? '',
      turn.token_usage?.total ?? '',
      widgetSignature(turn.fui_widget),
      showCloudCounts ? (turn.cloud_requests?.total ?? '') : '',
      Boolean(latestState.jev_handoff),
    ].join('|');
  }

  function renderState(state) {
    const shouldFollow = atBottom();
    if (inputEl && latestState.chat_id && latestState.chat_id !== state?.chat_id) {
      drafts.set(latestState.chat_id, inputEl.value);
      inputEl.value = drafts.get(state?.chat_id) || '';
      editRevision++;
      resizeInput();
      visibleTurnLimit = INITIAL_VISIBLE_TURNS;
    }
    latestState = state || { turns: [] };
    const allTurns = latestState.turns || [];
    if (emptyEl) emptyEl.hidden = allTurns.length > 0;
    if (logEl) {
      const sliceStart = Math.max(0, allTurns.length - visibleTurnLimit);
      const turns = sliceStart > 0 ? allTurns.slice(sliceStart) : allTurns;
      const fullReset = renderedChatId !== (latestState.chat_id || null) ||
        renderEpoch !== lastRenderEpoch || turns.length === 0;
      const savedWidgets = new Map();
      if (fullReset && renderedChatId === (latestState.chat_id || null) && turns.length > 0) {
        for (const [tid, entry] of renderedTurns) {
          const oldW = entry.aiLi?.querySelector('.moss-gen-widget');
          if (oldW && entry.widgetSig) savedWidgets.set(tid, { node: oldW, wSig: entry.widgetSig });
        }
      }
      if (fullReset) {
        for (const child of [...logEl.children]) {
          if (child !== emptyEl) child.remove();
        }
        renderedTurns.clear();
        renderedChatId = latestState.chat_id || null;
        lastRenderEpoch = renderEpoch;
      } else {
        const oldLoader = logEl.querySelector('.moss-load-older');
        oldLoader?.remove();
        const activeIds = new Set(turns.map((tr) => tr.id));
        for (const [id, entry] of renderedTurns) {
          if (!activeIds.has(id)) {
            entry.userLi.remove();
            entry.aiLi.remove();
            renderedTurns.delete(id);
          }
        }
      }
      if (sliceStart > 0) {
        const loadBtn = document.createElement('button');
        loadBtn.type = 'button';
        loadBtn.className = 'fui-btn moss-load-older';
        loadBtn.style.margin = '4px 0 8px';
        loadBtn.textContent = t('turn.load_older', { n: sliceStart });
        loadBtn.addEventListener('click', () => {
          visibleTurnLimit += 40;
          renderState(latestState);
        });
        logEl.insertBefore(loadBtn, emptyEl ? emptyEl.nextElementSibling : logEl.firstElementChild);
      }
      const prevLoader = logEl.querySelector('.moss-load-older');
      let cursor = prevLoader ? prevLoader.nextElementSibling : (emptyEl ? emptyEl.nextElementSibling : logEl.firstElementChild);
      turns.forEach((turn, relIdx) => {
        const idx = sliceStart + relIdx;
        const isLatestTurn = idx === allTurns.length - 1;
        const wSig = widgetSignature(turn.fui_widget);
        const sig = turnSignature(turn, idx, isLatestTurn);
        const existing = renderedTurns.get(turn.id);
        if (existing && existing.sig === sig && existing.userLi.isConnected && existing.aiLi.isConnected) {
          if (cursor !== existing.userLi) {
            const anchor = (cursor && cursor.parentNode === logEl) ? cursor : null;
            logEl.insertBefore(existing.userLi, anchor);
            logEl.insertBefore(existing.aiLi, anchor);
          }
          cursor = existing.aiLi.nextElementSibling;
          return;
        }
        const frag = renderTurnItems(turn, idx, { isLatestTurn });
        const [userLi, aiLi] = [...frag.children];
        const cachedWidget = savedWidgets.get(turn.id);
        if (cachedWidget && wSig && cachedWidget.wSig === wSig) {
          const newWidget = aiLi.querySelector('.moss-gen-widget');
          if (newWidget) newWidget.replaceWith(cachedWidget.node);
        }
        if (existing) {
          if (wSig && existing.widgetSig === wSig) {
            const oldWidget = existing.aiLi.querySelector('.moss-gen-widget');
            const newWidget = aiLi.querySelector('.moss-gen-widget');
            if (oldWidget && newWidget) newWidget.replaceWith(oldWidget);
          }
          let safeCursor = cursor;
          while (safeCursor && (safeCursor === existing.userLi || safeCursor === existing.aiLi)) {
            safeCursor = safeCursor.nextElementSibling;
          }
          if (existing.userLi.isConnected) existing.userLi.replaceWith(userLi);
          if (existing.aiLi.isConnected) existing.aiLi.replaceWith(aiLi);
          const anchor = (safeCursor && safeCursor.parentNode === logEl) ? safeCursor : null;
          if (
            userLi.parentNode !== logEl ||
            aiLi.parentNode !== logEl ||
            userLi.nextElementSibling !== aiLi ||
            aiLi.nextElementSibling !== anchor
          ) {
            logEl.insertBefore(userLi, anchor);
            logEl.insertBefore(aiLi, anchor);
          }
          cursor = aiLi.nextElementSibling;
        } else {
          const anchor = (cursor && cursor.parentNode === logEl) ? cursor : null;
          logEl.insertBefore(frag, anchor);
          cursor = aiLi.nextElementSibling;
        }
        renderedTurns.set(turn.id, { sig, widgetSig: wSig, userLi, aiLi });
      });
      if (shouldFollow) logEl.scrollTop = logEl.scrollHeight;
    }
    updateComposerState();
  }

  async function submitText(raw, { spoken = false, calendarTurn = null, overlapTurn = null, replyTurn = null } = {}) {
    const typed = raw === undefined;
    const original = inputEl?.value ?? '';
    const revision = editRevision;
    const chatId = latestState.chat_id;
    const initialFocus = document.activeElement;
    const text = (typed ? original : raw).trim();
    if (!text || posting || (typed && composing)) return false;

    const clearTypedDraft = () => {
      const selected = inputEl && document.activeElement === inputEl && inputEl.selectionStart !== inputEl.selectionEnd;
      if (typed && inputEl && chatId === latestState.chat_id && editRevision === revision && inputEl.value === original && !selected) {
        inputEl.value = '';
        resizeInput();
        if (initialFocus === sendBtn && document.activeElement === document.body && !document.querySelector('dialog[open]')) {
          inputEl.focus({ preventScroll: true });
        }
      }
    };

    // Mid-generation correction: "先停止回答，改问..."
    const replacement = replacementQuestion(text);
    if (replacement) {
      const active = (latestState.turns || []).find((turn) => ACTIVE_STATES.has(turn.status));
      const target = spoken ? (latestState.turns || []).find((turn) => turn.id === replyTurn) : active;
      if (target?.status === 'thinking' && target.conversation_replaceable === true) {
        posting = true;
        showError('');
        updateComposerState();
        try {
          const result = await onReplaceReply?.({ turnId: target.id, chatId, text: replacement, spoken });
          if (result === false) return false;
          clearTypedDraft();
          return true;
        } catch (err) {
          showError(err.message || 'Request failed');
          return false;
        } finally {
          posting = false;
          updateComposerState();
        }
      }
      if (spoken || active) {
        showError('刚才的回复已经结束或正在执行工具，请直接说新问题。');
        return false;
      }
    }

    // Voice/explicit submission of an open clipboard/OCR reply draft editor
    if (spoken) {
      const contextNotice = await submitWindowReplyByVoice(text, latestState);
      if (contextNotice !== null) {
        if (!contextNotice.startsWith('已提交')) showError(contextNotice);
        else showError('');
        return contextNotice.startsWith('已提交');
      }
    }

    const active = (latestState.turns || []).find((turn) => ACTIVE_STATES.has(turn.status));
    const decision = readDecision(text, active, spoken);
    if (decision === 'stop-speech') {
      onStopSpeech?.();
      clearTypedDraft();
      return true;
    }

    const calendar = calendarDecision(active);
    const exactCalendarPhrase = [...CALENDAR_DECISIONS.values()].some((words) => words[0] === decisionWords(text));
    if (spoken && (exactCalendarPhrase || calendarTurn)) {
      const captured = latestState.turns.find((turn) => turn.id === calendarTurn);
      const staleDecision = captured && calendarDecision(captured) && readDecision(text, { ...captured, status: 'pending' }, true);
      if ((exactCalendarPhrase || staleDecision) && (!calendar || active?.status !== 'pending' || active.id !== calendarTurn || !decision)) {
        showError('刚才的日程已不在等待这项确认。');
        return false;
      }
    }
    if (spoken && calendar && decision && calendarTurn !== active.id) return false;
    if (overlapTurn && (!decision || active?.status !== 'pending' || active.id !== overlapTurn ||
        (!calendar && (!active.call_id || active.desktop_confirmation)))) return false;
    const scope = spoken && calendar ? { pending_calendar_only: true } : overlapTurn ? { pending_draft_only: true } : {};
    const playback = !decision && isExplicitPlaybackControl(text);
    posting = true;
    showError('');
    if (!decision && !playback && MEDIA_INTENT_RE.test(text)) onMediaIntent?.(text);
    updateComposerState();
    try {
      const result = decision === 'approve' ? await onApprove?.(active.id, scope) : decision === 'cancel' ?
        await onCancel?.(active.id, scope) : await onSendMessage?.(text, { playback });
      if (result === false) return false;
      clearTypedDraft();
      return true;
    } catch (err) {
      showError(err.message || 'Request failed');
      return false;
    } finally {
      posting = false;
      updateComposerState();
    }
  }

  function showError(msg) {
    if (!errorEl) return;
    errorEl.hidden = !msg;
    errorEl.textContent = msg || '';
  }

  function setVoiceUi({ micActive = false, canInterrupt = false, statusKey = 'voice.ready', extra = '' } = {}) {
    if (micBtn) {
      micBtn.setAttribute('aria-pressed', String(micActive));
      if (micActive) micBtn.dataset.state = 'crit';
      else micBtn.removeAttribute('data-state');
      micBtn.textContent = t(micActive ? 'comms.mic_stop' : 'comms.mic_start');
    }
    if (interruptBtn) interruptBtn.disabled = !canInterrupt;
    if (voiceStatusEl) {
      const base = t(statusKey);
      voiceStatusEl.textContent = extra ? `${base} · ${extra}` : base;
    }
  }

  function fillComposer(text, { submit = false } = {}) {
    if (submit) return submitText(text);
    if (!inputEl) return;
    inputEl.value = text;
    editRevision++;
    resizeInput();
    updateComposerState();
    inputEl.focus();
  }

  formEl?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (slashMenuEl) slashMenuEl.hidden = true;
    if (pendingAttachment && onAttachSubmit) {
      const att = pendingAttachment;
      const prompt = (inputEl?.value || '').trim();
      posting = true;
      updateComposerState();
      showError('');
      try {
        const ok = await onAttachSubmit({ ...att, prompt });
        if (ok !== false) {
          clearAttachment();
          if (inputEl) { inputEl.value = ''; resizeInput(); }
        }
      } catch (err) {
        showError(err?.message || 'Attachment upload failed');
      } finally {
        posting = false;
        updateComposerState();
      }
      return;
    }
    submitText();
  });
  inputEl?.addEventListener('input', () => {
    editRevision++;
    resizeInput();
    updateComposerState();
    renderSlashMenu();
  });
  inputEl?.addEventListener('paste', (ev) => {
    const items = ev.clipboardData?.items;
    if (!items) return;
    for (const item of items) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) {
          ev.preventDefault();
          queueFileAttachment(file);
          return;
        }
      }
    }
  });
  attachBtn?.addEventListener('click', () => attachInput?.click());
  attachInput?.addEventListener('change', () => {
    const file = attachInput.files?.[0];
    if (file) queueFileAttachment(file);
  });
  attachClearBtn?.addEventListener('click', clearAttachment);
  panelEl?.addEventListener('dragover', (ev) => {
    if (ev.dataTransfer?.types?.includes('Files')) {
      ev.preventDefault();
      panelEl.dataset.fileDrag = 'true';
    }
  });
  panelEl?.addEventListener('dragleave', (ev) => {
    if (!panelEl.contains(ev.relatedTarget)) delete panelEl.dataset.fileDrag;
  });
  panelEl?.addEventListener('drop', (ev) => {
    delete panelEl.dataset.fileDrag;
    const file = ev.dataTransfer?.files?.[0];
    if (file) {
      ev.preventDefault();
      queueFileAttachment(file);
    }
  });
  inputEl?.addEventListener('compositionstart', () => { composing = true; editRevision++; });
  inputEl?.addEventListener('compositionend', () => { composing = false; });
  inputEl?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !composing && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      if (!sendBtn?.disabled) formEl?.requestSubmit();
    }
  });
  micBtn?.addEventListener('click', () => onToggleMic?.());
  interruptBtn?.addEventListener('click', () => onInterrupt?.());
  newChatBtn?.addEventListener('click', () => onNewChat?.());

  for (const btn of document.querySelectorAll('[data-open-modal]')) {
    btn.addEventListener('click', () => onOpenModal?.(btn.dataset.openModal));
  }
  for (const btn of document.querySelectorAll('[data-starter-key]')) {
    btn.addEventListener('click', () => fillComposer(t(btn.dataset.starterKey), { submit: true }));
  }
  for (const btn of document.querySelectorAll('[data-quick-key]')) {
    btn.addEventListener('click', () => fillComposer(t(btn.dataset.quickKey), { submit: true }));
  }

  resizeInput();
  updateComposerState();

  return {
    renderState,
    showError,
    setVoiceUi,
    fillComposer,
    submitText,
    focusInput: () => inputEl?.focus(),
    scrollToTurn(turnId) {
      const target = logEl?.querySelector(`[data-turn-id="${CSS.escape(turnId)}"]`);
      target?.scrollIntoView({ block: 'center' });
    },
    setShowCloudCounts(on) {
      showCloudCounts = Boolean(on);
      try { localStorage.setItem('moss-fui.cloud-counts', showCloudCounts ? 'on' : 'off'); } catch { /* ignore */ }
      renderEpoch++;
      renderState(latestState);
    },
    getShowCloudCounts: () => showCloudCounts,
    refreshI18n() {
      renderEpoch++;
      renderState(latestState);
    },
  };
}

function appendInlineMarkdown(parent, text) {
  const tokenRe = /(\*\*[^*\n]+?\*\*|`[^`\n]+?`|\[[^\]]+\]\(https?:\/\/[^\s)]+\)|https?:\/\/[^\s<>()]+)/g;
  let last = 0;
  let m;
  while ((m = tokenRe.exec(text)) !== null) {
    if (m.index > last) parent.append(document.createTextNode(text.slice(last, m.index)));
    const tok = m[0];
    if (tok.startsWith('**') && tok.endsWith('**')) {
      const strong = document.createElement('strong');
      strong.textContent = tok.slice(2, -2);
      parent.append(strong);
    } else if (tok.startsWith('`') && tok.endsWith('`')) {
      const code = document.createElement('code');
      code.className = 'moss-md-inline-code';
      code.textContent = tok.slice(1, -1);
      parent.append(code);
    } else if (tok.startsWith('[')) {
      const lm = /^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/.exec(tok);
      if (lm) {
        const a = document.createElement('a');
        a.className = 'moss-md-link';
        a.href = lm[2];
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = lm[1];
        parent.append(a);
      } else {
        parent.append(document.createTextNode(tok));
      }
    } else {
      const a = document.createElement('a');
      a.className = 'moss-md-link';
      a.href = tok;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = tok;
      parent.append(a);
    }
    last = m.index + tok.length;
  }
  if (last < text.length) parent.append(document.createTextNode(text.slice(last)));
}

export function renderSafeMarkdown(rawText) {
  const wrap = document.createElement('div');
  wrap.className = 'moss-md';
  const lines = String(rawText ?? '').replace(/\r\n?/g, '\n').split('\n');
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    // 1. Fenced code block ```lang (must match paragraph termination condition `startsWith('```')`)
    const fence = /^```([^\n]*)$/.exec(line.trim());
    if (fence) {
      const lang = (fence[1].trim().split(/\s+/)[0] || 'code').slice(0, 24);
      const buf = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        buf.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      const codeText = buf.join('\n');
      const block = document.createElement('div');
      block.className = 'moss-md-code';
      const head = document.createElement('div');
      head.className = 'moss-md-code__head';
      const langSpan = document.createElement('span');
      langSpan.className = 'fui-num moss-md-code__lang';
      langSpan.textContent = lang.toUpperCase();
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'moss-turn-tool-btn';
      copyBtn.textContent = t('turn.copy');
      copyBtn.addEventListener('click', async () => {
        if (!(await safeCopyText(codeText))) return;
        copyBtn.textContent = t('turn.copied');
        setTimeout(() => { copyBtn.textContent = t('turn.copy'); }, 1400);
      });
      head.append(langSpan, copyBtn);
      const pre = document.createElement('pre');
      const codeEl = document.createElement('code');
      codeEl.textContent = codeText;
      pre.append(codeEl);
      block.append(head, pre);
      wrap.append(block);
      continue;
    }

    // 2. Compact Markdown Table
    if (line.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
      const parseRow = (r) => r.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
      const headers = parseRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        rows.push(parseRow(lines[i]));
        i++;
      }
      const tblWrap = document.createElement('div');
      tblWrap.className = 'moss-md-table-wrap';
      const tbl = document.createElement('table');
      tbl.className = 'moss-md-table';
      const thead = document.createElement('thead');
      const htr = document.createElement('tr');
      for (const h of headers) {
        const th = document.createElement('th');
        appendInlineMarkdown(th, h);
        htr.append(th);
      }
      thead.append(htr);
      const tbody = document.createElement('tbody');
      for (const r of rows) {
        const tr = document.createElement('tr');
        for (let ci = 0; ci < headers.length; ci++) {
          const td = document.createElement('td');
          appendInlineMarkdown(td, r[ci] || '');
          tr.append(td);
        }
        tbody.append(tr);
      }
      tbl.append(thead, tbody);
      tblWrap.append(tbl);
      wrap.append(tblWrap);
      continue;
    }

    // 3. Heading
    const hm = /^(#{1,3})\s+(.+)$/.exec(line.trim());
    if (hm) {
      const h = document.createElement('p');
      h.className = 'moss-md-heading';
      appendInlineMarkdown(h, hm[2]);
      wrap.append(h);
      i++;
      continue;
    }

    // 4. Blockquote
    if (line.trim().startsWith('> ')) {
      const bq = document.createElement('blockquote');
      bq.className = 'moss-md-quote';
      const qLines = [];
      while (i < lines.length && lines[i].trim().startsWith('> ')) {
        qLines.push(lines[i].trim().slice(2));
        i++;
      }
      appendInlineMarkdown(bq, qLines.join('\n'));
      wrap.append(bq);
      continue;
    }

    // 5. Unordered list
    if (/^\s*[-*•]\s+/.test(line)) {
      const ul = document.createElement('ul');
      ul.className = 'moss-md-list';
      while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i])) {
        const li = document.createElement('li');
        appendInlineMarkdown(li, lines[i].replace(/^\s*[-*•]\s+/, ''));
        ul.append(li);
        i++;
      }
      wrap.append(ul);
      continue;
    }

    // 6. Blank line
    if (!line.trim()) {
      i++;
      continue;
    }

    // 7. Regular paragraph (merge consecutive plain lines cleanly)
    const pLines = [];
    const startI = i;
    while (
      i < lines.length && lines[i].trim()
      && !lines[i].trim().startsWith('```')
      && !lines[i].trim().startsWith('> ')
      && !/^(#{1,3})\s+/.test(lines[i].trim())
      && !/^\s*[-*•]\s+/.test(lines[i])
      && !(lines[i].includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1]))
    ) {
      pLines.push(lines[i]);
      i++;
    }
    if (i === startI) {
      pLines.push(lines[i]);
      i++;
    }
    const p = document.createElement('p');
    pLines.forEach((pl, idx) => {
      if (idx > 0) p.append(document.createElement('br'));
      appendInlineMarkdown(p, pl);
    });
    wrap.append(p);
  }
  return wrap;
}
