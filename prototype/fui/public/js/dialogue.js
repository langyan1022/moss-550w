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
import { formatClock, t } from './i18n.js';
import { renderGenerativeWidget } from './brain-deck.js';
import { delegatedKindMeta, getDelegatedJob } from './weather-submission.js';
import {
  renderFollowUpSuggestions,
  renderPendingAndReceiptCards,
  renderSafeMarkdown,
  turnStatusLine,
} from './dialogue-markdown.js';
import {
  renderMossTurnHead,
  renderThinkingStrip,
  renderToolSteps,
  renderTurnActions,
  renderTurnStats,
  renderTurnTraceMatrix,
  turnSignature,
  widgetSignature,
} from './dialogue-turn-meta.js';
import { captureScreenPng, captureVideoFramePng, extractClipboardImageFile } from './vision-capture.js';
import { submitWindowReplyByVoice } from '/static/context-tools.js';

export { renderSafeMarkdown };

const ACTIVE_STATES = new Set(['thinking', 'pending', 'saving']);
const EMO_FILTER_FAMILIES = ['all', 'core', 'warmth', 'joy', 'wonder', 'gravity'];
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

export function createDialogueController({
  emoFilterEl,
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
  const screenBtn = document.getElementById('comms-screen-btn');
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
  let activeEmoFamily = 'all';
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
    { cmd: '/screen', label: '一键识屏问 MOSS', action: 'screen-vision' },
    { cmd: '/zen', label: '550W 沉浸舱全屏 (Alt+Z)', action: 'toggle-zen' },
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

  const MAX_ATTACH_BYTES = 11.5 * 1024 * 1024;
  const tr = (key, fallback) => { const v = t(key); return v === key ? fallback : v; };

  function queueDataUrlAttachment({ name, mime = 'image/png', size = 0, data_b64, isImage = true, defaultPrompt = '' } = {}) {
    const payload = typeof data_b64 === 'string' ? data_b64.trim() : '';
    if (!payload) { showError('读取附件失败，请重试。'); return false; }
    const byteSize = Number(size) > 0 ? Number(size) : Math.max(1, Math.floor((payload.length * 3) / 4));
    if (byteSize > MAX_ATTACH_BYTES) { showError('附件超出 11.5 MB 上限。'); return false; }
    ++attachmentSeq;
    const isImg = Boolean(isImage ?? (mime || '').startsWith('image/'));
    pendingAttachment = {
      name: name || (isImg ? `screenshot-${Date.now()}.png` : 'document.txt'),
      mime: mime || (isImg ? 'image/png' : 'application/octet-stream'),
      size: byteSize, data_b64: payload, isImage: isImg,
    };
    if (attachNameEl) attachNameEl.textContent = pendingAttachment.name;
    if (attachMetaEl) attachMetaEl.textContent = byteSize >= 1024 * 1024
      ? `${(byteSize / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(byteSize / 1024))} KB`;
    if (attachThumb) {
      if (isImg) { attachThumb.src = payload; attachThumb.hidden = false; }
      else { attachThumb.hidden = true; attachThumb.removeAttribute('src'); }
    }
    if (attachPill) attachPill.hidden = false;
    if (defaultPrompt && inputEl && !inputEl.value.trim()) { inputEl.value = defaultPrompt; editRevision++; resizeInput(); }
    showError('');
    updateComposerState();
    inputEl?.focus();
    return true;
  }

  function queueFileAttachment(file) {
    if (!file) return;
    // Account for ~34% Data URL base64 overhead against the 16 MiB server JSON limit.
    if (file.size > MAX_ATTACH_BYTES) { showError('附件超出 11.5 MB 上限。'); return; }
    const seq = ++attachmentSeq;
    const reader = new FileReader();
    reader.onerror = () => { if (seq === attachmentSeq) showError('读取附件失败，请重试。'); };
    reader.onload = () => {
      if (seq !== attachmentSeq) return;
      const isImg = (file.type || '').startsWith('image/');
      queueDataUrlAttachment({
        name: file.name || (isImg ? `screenshot-${Date.now()}.png` : 'document.txt'),
        mime: file.type || (isImg ? 'image/png' : 'application/octet-stream'),
        size: file.size, data_b64: String(reader.result || ''), isImage: isImg,
      });
    };
    reader.readAsDataURL(file);
  }

  async function captureScreenToComposer({ defaultPrompt } = {}) {
    try {
      const shot = await captureScreenPng({ doc: document });
      return queueDataUrlAttachment({ ...shot, isImage: true, defaultPrompt: defaultPrompt ?? tr('comms.screen_prompt', '帮我分析这张屏幕截图的关键内容，如果有报错或重点请直接给出建议。') });
    } catch { showError(tr('comms.screen_denied', '已取消截屏或当前浏览器不支持屏幕采集。')); return false; }
  }

  function captureCameraToComposer(videoEl, { defaultPrompt } = {}) {
    try {
      const shot = captureVideoFramePng(videoEl, { doc: document });
      return queueDataUrlAttachment({ ...shot, isImage: true, defaultPrompt: defaultPrompt ?? tr('comms.cam_prompt', '帮我看看镜头里的画面内容。') });
    } catch { showError(tr('comms.cam_inactive', '请先开启左侧光学摄像头（CAM-IN），再让 MOSS 识图。')); return false; }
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

  let lastTrackedTurnId = null;
  let lastTrackedStatus = '';
  let lastTrackedReplyLen = 0;
  let pendingScrollToBottom = false;

  function atBottom() {
    if (!logEl) return true;
    return logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 96;
  }

  function scrollLogToBottom() {
    if (!logEl) return;
    if (logEl.clientHeight === 0) { pendingScrollToBottom = true; return; }
    pendingScrollToBottom = false;
    logEl.scrollTop = logEl.scrollHeight;
    requestAnimationFrame(() => {
      if (!logEl) return;
      logEl.scrollTop = logEl.scrollHeight;
      logEl.lastElementChild?.scrollIntoView?.({ block: 'end' });
    }); // fui-lint-ignore: R15 one-shot post-layout scroll to bottom on new message
  }

  if (logEl && typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(() => {
      if (pendingScrollToBottom && logEl.clientHeight > 0) scrollLogToBottom();
    }).observe(logEl);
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

  function renderTurnItems(turn, index, { isLatestTurn = false } = {}) {
    const frag = document.createDocumentFragment();
    const seq = String(index + 1).padStart(2, '0');
    const stamp = turn.created_at ? formatClock(turn.created_at) : '--:--:--';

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

    aiLi.append(renderMossTurnHead(turn, { job, isStreaming, isFailed, stamp }));

    const body = document.createElement('div');
    body.className = 'fui-chat__body';

    const thinkStripNode = renderThinkingStrip(turn);
    if (thinkStripNode) body.append(thinkStripNode);

    const toolStepsNode = renderToolSteps(turn, isStreaming);
    if (toolStepsNode) body.append(toolStepsNode);

    const stText = turnStatusLine(turn);
    if (stText) {
      const p = document.createElement('p');
      p.className = 'moss-card__meta';
      p.textContent = stText;
      body.append(p);
    }

    for (const cardNode of renderPendingAndReceiptCards(turn)) {
      body.append(cardNode);
    }

    const answerText = turn.reply || (turn.status === 'thinking' ? turn.partial_reply : '');
    if (answerText) {
      body.append(renderSafeMarkdown(answerText));
    }

    if (turn.fui_widget) {
      const widgetNode = renderGenerativeWidget(turn.fui_widget);
      if (widgetNode) body.append(widgetNode);
    }

    if (turn.error) {
      const errP = document.createElement('p');
      errP.className = 'moss-chat-error';
      errP.setAttribute('role', 'alert');
      errP.textContent = turn.error;
      body.append(errP);
    }

    const statsNode = renderTurnStats(turn, showCloudCounts);
    if (statsNode) body.append(statsNode);

    const traceMatrixNode = renderTurnTraceMatrix(turn, expandedTraceTurns);
    if (traceMatrixNode) body.append(traceMatrixNode);

    aiLi.append(body);

    const actions = renderTurnActions(turn, {
      job,
      jobMeta,
      isStreaming,
      isVisitor: () => document.body?.dataset?.authRole === 'C',
      isSimulated: () => document.body?.dataset?.backend === 'simulated',
      latestState,
      showError,
      onApprove,
      onCancel,
      onCancelDelegated,
      onCancelWeather,
      onOpenHud,
      onOpenJevHandoff,
      onSpeakTurn,
      onRetryTurn,
      onSaveNoteTurn,
    });
    if (actions) aiLi.append(actions);

    const sugNode = renderFollowUpSuggestions(turn, {
      isLatestTurn,
      isBusy: () => posting,
      onSelect: (prompt, item, tr) => (onSuggestionClick ? onSuggestionClick(prompt, item, tr) : submitText(prompt)),
      onError: showError,
    });
    if (sugNode) aiLi.append(sugNode);

    frag.append(aiLi);
    return frag;
  }

  const INITIAL_VISIBLE_TURNS = 40;
  let visibleTurnLimit = INITIAL_VISIBLE_TURNS;

  function syncEmoFilter(hasTags, shown, total) {
    if (!emoFilterEl) return;
    if (!hasTags) { emoFilterEl.hidden = true; return; }
    emoFilterEl.hidden = false;
    if (!emoFilterEl.querySelector('[data-emo-family]')) {
      const doc = emoFilterEl.ownerDocument || document;
      const btns = EMO_FILTER_FAMILIES.map((key) => {
        const b = Object.assign(doc.createElement('button'), { type: 'button', className: 'moss-emo-filter__btn' });
        b.dataset.emoFamily = key;
        return b;
      });
      emoFilterEl.replaceChildren(...btns, Object.assign(doc.createElement('span'), { className: 'moss-emo-filter__count fui-num' }));
    }
    for (const b of emoFilterEl.querySelectorAll('[data-emo-family]')) {
      const key = b.dataset.emoFamily, lbl = t(`dialogue.emo_filter_${key}`);
      b.textContent = lbl === `dialogue.emo_filter_${key}` ? key.toUpperCase() : lbl;
      b.setAttribute('aria-pressed', String(key === activeEmoFamily));
    }
    const cntEl = emoFilterEl.querySelector('.moss-emo-filter__count');
    if (cntEl) {
      const filtered = activeEmoFamily !== 'all';
      cntEl.hidden = !filtered;
      cntEl.textContent = filtered ? t('dialogue.emo_filter_count', { shown, total }) : '';
    }
  }

  function renderState(state) {
    const shouldFollow = atBottom();
    if (latestState.chat_id && latestState.chat_id !== state?.chat_id) {
      activeEmoFamily = 'all';
      visibleTurnLimit = INITIAL_VISIBLE_TURNS;
      if (inputEl) {
        drafts.set(latestState.chat_id, inputEl.value);
        inputEl.value = drafts.get(state?.chat_id) || '';
        editRevision++;
        resizeInput();
      }
    }
    latestState = state || { turns: [] };
    const allTurns = latestState.turns || [];
    const hasEmotionTags = allTurns.some((tr) => Boolean(tr?.emotion?.family));
    if (!hasEmotionTags && activeEmoFamily !== 'all') activeEmoFamily = 'all';
    const filteredTurns = activeEmoFamily === 'all'
      ? allTurns
      : allTurns.filter((tr) => tr?.emotion?.family === activeEmoFamily || ACTIVE_STATES.has(tr?.status));
    syncEmoFilter(hasEmotionTags, filteredTurns.length, allTurns.length);
    if (emptyEl) emptyEl.hidden = allTurns.length > 0;
    if (logEl) {
      const sliceStart = Math.max(0, filteredTurns.length - visibleTurnLimit);
      const turns = sliceStart > 0 ? filteredTurns.slice(sliceStart) : filteredTurns;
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
        const idx = activeEmoFamily === 'all' ? sliceStart + relIdx : allTurns.indexOf(turn);
        const isLatestTurn = idx === allTurns.length - 1;
        const wSig = widgetSignature(turn.fui_widget);
        const sig = turnSignature(turn, idx, isLatestTurn, {
          showCloudCounts,
          jevHandoff: latestState.jev_handoff,
          authRole: document.body?.dataset?.authRole || '',
        });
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
      const newest = turns.at(-1) || null;
      const newestId = newest?.id || null;
      const newestStatus = String(newest?.status || '');
      const newestReplyLen = String(newest?.reply || newest?.partial_reply || newest?.error || '').length;
      const hasNewActivity = Boolean(
        fullReset
        || (newestId && newestId !== lastTrackedTurnId)
        || (newestId && newestId === lastTrackedTurnId && (newestStatus !== lastTrackedStatus || newestReplyLen > lastTrackedReplyLen))
      );
      lastTrackedTurnId = newestId;
      lastTrackedStatus = newestStatus;
      lastTrackedReplyLen = newestReplyLen;
      if (shouldFollow || hasNewActivity) scrollLogToBottom();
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
    const file = extractClipboardImageFile(ev.clipboardData);
    if (file) {
      ev.preventDefault();
      queueFileAttachment(file);
    }
  });
  attachBtn?.addEventListener('click', () => attachInput?.click());
  screenBtn?.addEventListener('click', () => void captureScreenToComposer());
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
  newChatBtn?.addEventListener('click', () => { activeEmoFamily = 'all'; onNewChat?.(); });
  emoFilterEl?.addEventListener('click', (ev) => {
    const btn = ev.target instanceof Element ? ev.target.closest('[data-emo-family]') : null;
    const fam = btn?.dataset.emoFamily;
    if (!fam || fam === activeEmoFamily) return;
    activeEmoFamily = fam;
    renderState(latestState);
  });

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
    queueDataUrlAttachment,
    captureScreenToComposer,
    captureCameraToComposer,
    focusInput: () => inputEl?.focus(),
    scrollToTurn(turnId) {
      const find = () => logEl?.querySelector(`[data-turn-id="${CSS.escape(turnId)}"]`);
      let target = find();
      if (!target && activeEmoFamily !== 'all') { activeEmoFamily = 'all'; renderState(latestState); target = find(); }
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
