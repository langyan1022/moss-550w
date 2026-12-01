/**
 * MOSS 550W Mobile Delegated VOX Queue & Caption Controller:
 *  1) Mobile VOX caption bar creation, progress rendering & queued counter badge
 *  2) Two-stage deferred delegated announcement queue (readyAt -> idleAt -> spokenAt)
 *  3) Non-auto-speak multi-item drain via sequential notices (v9.1 Nit 3 fix)
 *
 * Pure factory-injected DOM & callbacks — zero bare document.getElementById calls.
 */
import { escapeHtml } from '../hud/utils.js';
import { delegatedKindMeta, getDelegatedJob } from '../weather-submission.js';

const DELEGATED_SPEAK_PREFIX = {
  weather: '刚才查的天气有结果了。',
  web_search: '刚才联网查的结果出来了。',
  news: '刚才的新闻汇总好了。',
};

export function buildDelegatedSpokenText(turn, job) {
  const reply = String(turn?.reply || '').trim();
  if (!reply) return '';
  if (!job?.late) return reply;
  const prefix = DELEGATED_SPEAK_PREFIX[job.kind] || '刚才后台查询有结果了。';
  return `${prefix}${reply}`;
}

export function createMobileDelegatedVoxQueue({
  voxCaptionEl,
  onStopSpeak,
  isVoiceBusy,
  shouldAutoSpeak,
  onSpeakDelegated,
  onDelegatedNotice,
} = {}) {
  let voxRefs = null;
  let lastCaptionMeta = null;
  const delegatedQueue = [];
  const settledDelegatedIds = new Set();
  const cancelledDelegatedIds = new Set();
  const delegatedHistory = [];
  let delegatedChatId = '';
  const latestDelegatedTurns = new Map();

  function ensureVoxCaptionNodes() {
    if (!voxCaptionEl) return null;
    if (voxRefs && voxCaptionEl.contains(voxRefs.skipBtn)) return voxRefs;
    voxCaptionEl.innerHTML = `<div class="m-vox-caption__row">`
      + `<span class="fui-badge fui-num m-vox-caption__badge" data-state="data">VOX 1/1</span>`
      + `<span class="m-vox-caption__text"></span>`
      + `<button class="fui-key fui-key--sm m-vox-caption__skip" type="button" aria-label="${escapeHtml('跳过当前语音播报')}">跳过</button>`
      + `</div>`
      + `<div class="m-vox-caption__track"><div class="m-vox-caption__fill"></div></div>`;
    const badgeEl = voxCaptionEl.querySelector('.m-vox-caption__badge');
    const textEl = voxCaptionEl.querySelector('.m-vox-caption__text');
    const skipBtn = voxCaptionEl.querySelector('.m-vox-caption__skip');
    const fillEl = voxCaptionEl.querySelector('.m-vox-caption__fill');
    skipBtn?.addEventListener('click', () => {
      onStopSpeak?.();
    });
    voxRefs = { badgeEl, textEl, skipBtn, fillEl };
    return voxRefs;
  }

  function renderVoxCaption(meta) {
    if (!voxCaptionEl) return;
    if (!meta || !meta.active) {
      lastCaptionMeta = null;
      voxCaptionEl.hidden = true;
      delete voxCaptionEl.dataset.queued;
      if (voxRefs?.fillEl) voxRefs.fillEl.style.width = '0%';
      if (voxRefs?.textEl) voxRefs.textEl.textContent = '';
      return;
    }
    lastCaptionMeta = { ...meta };
    const refs = ensureVoxCaptionNodes();
    if (!refs) return;
    const total = Math.max(1, Math.round(Number(meta.total) || 1));
    const idx = Math.min(total, Math.max(1, Math.round(Number(meta.index) || 1)));
    const pct = Math.max(0, Math.min(1, Number(meta.progress) || 0));
    const qCount = delegatedQueue.length;
    const badgeLabel = qCount > 0 ? `VOX ${idx}/${total} · +${qCount}` : `VOX ${idx}/${total}`;
    const capText = String(meta.text || '').trim();
    if (refs.badgeEl.textContent !== badgeLabel) refs.badgeEl.textContent = badgeLabel;
    if (refs.textEl.textContent !== capText) refs.textEl.textContent = capText;
    refs.fillEl.style.width = `${(pct * 100).toFixed(1)}%`;
    if (qCount > 0) voxCaptionEl.dataset.queued = String(qCount);
    else delete voxCaptionEl.dataset.queued;
    voxCaptionEl.hidden = false;
  }

  function refreshCaptionQueueBadge() {
    if (lastCaptionMeta?.active) renderVoxCaption(lastCaptionMeta);
  }

  function removeQueuedDelegated(turnId) {
    const tid = String(turnId || '').trim();
    if (!tid) return false;
    let removed = false;
    for (let i = delegatedQueue.length - 1; i >= 0; i--) {
      if (delegatedQueue[i].turnId === tid) {
        delegatedQueue.splice(i, 1);
        removed = true;
      }
    }
    if (removed) refreshCaptionQueueBadge();
    return removed;
  }

  function cancelDelegatedResult(turnId) {
    const tid = String(turnId || '').trim();
    if (!tid) return false;
    cancelledDelegatedIds.add(tid);
    settledDelegatedIds.add(tid);
    return removeQueuedDelegated(tid);
  }

  function clearDelegatedQueue({ resetSettled = false } = {}) {
    delegatedQueue.length = 0;
    if (resetSettled) {
      settledDelegatedIds.clear();
      cancelledDelegatedIds.clear();
      latestDelegatedTurns.clear();
    }
    refreshCaptionQueueBadge();
  }

  function emitDelegatedNotice(item) {
    if (!item) return;
    const meta = delegatedKindMeta(item.kind);
    const title = item.label ? `${meta.code} · ${item.label} 已完成` : '后台查询已完成';
    onDelegatedNotice?.({
      id: null,
      level: 'ok',
      badge: meta.code,
      title,
      body: item.rawReply || item.text,
    });
  }

  function isQueuedItemInvalid(item) {
    const latestTurn = latestDelegatedTurns.get(item.turnId);
    const latestJob = latestTurn ? getDelegatedJob(latestTurn) : null;
    return cancelledDelegatedIds.has(item.turnId)
      || (item.chatId && delegatedChatId && item.chatId !== delegatedChatId)
      || (latestTurn && (latestTurn.status === 'cancelled' || (latestJob && latestJob.status !== 'completed')));
  }

  function flushDelegatedQueue() {
    if (isVoiceBusy?.() || !delegatedQueue.length) return null;
    let lastFlushed = null;
    while (delegatedQueue.length) {
      const item = delegatedQueue[0];
      if (isQueuedItemInvalid(item)) {
        delegatedQueue.shift();
        continue;
      }
      delegatedQueue.shift();
      item.idleAt = Date.now();
      if (shouldAutoSpeak?.()) {
        item.spokenAt = Date.now();
        delegatedHistory.push({
          turnId: item.turnId,
          kind: item.kind,
          label: item.label,
          late: item.late,
          readyAt: item.readyAt,
          idleAt: item.idleAt,
          spokenAt: item.spokenAt,
        });
        if (delegatedHistory.length > 16) delegatedHistory.shift();
        refreshCaptionQueueBadge();
        void onSpeakDelegated?.(item.text, item);
        return item;
      }
      emitDelegatedNotice(item);
      lastFlushed = item;
    }
    refreshCaptionQueueBadge();
    return lastFlushed;
  }

  function enqueueDelegatedResult(turn, job) {
    const tid = String(turn?.id || '').trim();
    const spoken = buildDelegatedSpokenText(turn, job);
    if (!tid || !spoken || cancelledDelegatedIds.has(tid)) return null;
    if (delegatedQueue.some((q) => q.turnId === tid)) return null;
    const item = {
      turnId: tid,
      chatId: String(turn?.chat_id || delegatedChatId || ''),
      kind: job?.kind || 'delegated',
      label: job?.label || '',
      text: spoken,
      rawReply: String(turn?.reply || '').trim(),
      late: Boolean(job?.late),
      readyAt: Date.now(),
      idleAt: null,
      spokenAt: null,
    };
    delegatedQueue.push(item);
    refreshCaptionQueueBadge();
    if (!isVoiceBusy?.()) {
      flushDelegatedQueue();
    }
    return item;
  }

  function observeDelegatedTurns(state, { initial = false } = {}) {
    const nextChat = String(state?.chat_id || '');
    const turns = Array.isArray(state?.turns) ? state.turns : [];
    const handled = new Set();
    if (initial || (nextChat && delegatedChatId && nextChat !== delegatedChatId)) {
      delegatedChatId = nextChat;
      clearDelegatedQueue({ resetSettled: true });
      for (const tr of turns) {
        const job = getDelegatedJob(tr);
        if (!job || !tr?.id) continue;
        latestDelegatedTurns.set(tr.id, tr);
        if (job.status !== 'pending') settledDelegatedIds.add(tr.id);
      }
      return handled;
    }
    if (nextChat) delegatedChatId = nextChat;
    latestDelegatedTurns.clear();
    for (const tr of turns) {
      const job = getDelegatedJob(tr);
      if (!job || !tr?.id) continue;
      latestDelegatedTurns.set(tr.id, tr);
      if (job.status === 'cancelled' || job.status === 'failed' || tr.status === 'cancelled') {
        cancelDelegatedResult(tr.id);
        handled.add(tr.id);
        continue;
      }
      if (job.status === 'completed' && tr.status === 'replied' && tr.reply) {
        if (!settledDelegatedIds.has(tr.id)) {
          settledDelegatedIds.add(tr.id);
          enqueueDelegatedResult(tr, job);
        }
        handled.add(tr.id);
      }
    }
    return handled;
  }

  function getDelegatedQueueStatus() {
    return {
      queue: delegatedQueue.map(({ turnId, kind, label, late, readyAt }) => ({ turnId, kind, label, late, readyAt })),
      history: [...delegatedHistory],
    };
  }

  function reset() {
    delegatedChatId = '';
    clearDelegatedQueue({ resetSettled: true });
    renderVoxCaption({ active: false });
  }

  return {
    ensureVoxCaptionNodes,
    renderVoxCaption,
    refreshCaptionQueueBadge,
    removeQueuedDelegated,
    cancelDelegatedResult,
    clearDelegatedQueue,
    emitDelegatedNotice,
    flushDelegatedQueue,
    enqueueDelegatedResult,
    observeDelegatedTurns,
    getDelegatedQueueStatus,
    getDelegatedQueueState: getDelegatedQueueStatus,
    reset,
  };
}
