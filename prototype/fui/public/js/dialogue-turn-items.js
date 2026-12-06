/** Build one operator/assistant pair from explicit state and callbacks. */
import { escapeHtml } from './hud/utils.js';
import { formatClock, t } from './i18n.js';
import { renderGenerativeWidget } from './brain-deck.js';
import { delegatedKindMeta, getDelegatedJob } from './weather-submission.js';
import { renderFollowUpSuggestions, renderPendingAndReceiptCards, renderSafeMarkdown, turnStatusLine } from './dialogue-markdown.js';
import { renderMossTurnHead, renderThinkingStrip, renderToolSteps, renderTurnActions, renderTurnStats, renderTurnTraceMatrix } from './dialogue-turn-meta.js';

export function renderDialogueTurnItems(turn, index, {
  doc, isLatestTurn = false, showCloudCounts, expandedTraceTurns, latestState, showError,
  onApprove, onCancel, onCancelDelegated, onCancelWeather, onOpenHud, onOpenJevHandoff,
  onSpeakTurn, onRetryTurn, onSaveNoteTurn, isBusy, onSuggestionClick, submitText,
} = {}) {
  const frag = doc.createDocumentFragment();
  const seq = String(index + 1).padStart(2, '0');
  const stamp = turn.created_at ? formatClock(turn.created_at) : '--:--:--';

  const userLi = doc.createElement('li');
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

  const aiLi = doc.createElement('li');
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

  const body = doc.createElement('div');
  body.className = 'fui-chat__body';
  const thinkStripNode = renderThinkingStrip(turn);
  if (thinkStripNode) body.append(thinkStripNode);
  const toolStepsNode = renderToolSteps(turn, isStreaming);
  if (toolStepsNode) body.append(toolStepsNode);
  const stText = turnStatusLine(turn);
  if (stText) {
    const p = doc.createElement('p');
    p.className = 'moss-card__meta';
    p.textContent = stText;
    body.append(p);
  }
  for (const cardNode of renderPendingAndReceiptCards(turn)) body.append(cardNode);
  const answerText = turn.reply || (turn.status === 'thinking' ? turn.partial_reply : '');
  if (answerText) body.append(renderSafeMarkdown(answerText));
  if (turn.window_read_status === 'executed') {
    const windowRead = doc.createElement('pre');
    windowRead.className = 'moss-pre';
    windowRead.hidden = true;
    windowRead.dataset.windowRead = '';
    body.append(windowRead);
  }
  if (turn.fui_widget) {
    const widgetNode = renderGenerativeWidget(turn.fui_widget);
    if (widgetNode) body.append(widgetNode);
  }
  if (turn.error) {
    const errP = doc.createElement('p');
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
    job, jobMeta, isStreaming,
    isVisitor: () => doc.body?.dataset?.authRole === 'C',
    isSimulated: () => doc.body?.dataset?.backend === 'simulated',
    latestState, showError, onApprove, onCancel, onCancelDelegated, onCancelWeather,
    onOpenHud, onOpenJevHandoff, onSpeakTurn, onRetryTurn, onSaveNoteTurn,
  });
  if (actions) aiLi.append(actions);
  const sugNode = renderFollowUpSuggestions(turn, {
    isLatestTurn, isBusy,
    onSelect: (prompt, item, selectedTurn) => (onSuggestionClick
      ? onSuggestionClick(prompt, item, selectedTurn) : submitText(prompt)),
    onError: showError,
  });
  if (sugNode) aiLi.append(sugNode);
  frag.append(aiLi);
  return frag;
}
