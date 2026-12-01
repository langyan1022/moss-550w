/**
 * MOSS 550W Mobile Tactical UI Sub-Controller:
 *  1) Live Tool Execution Steps (`turn.tool_trace` in thinking / done turns)
 *  2) Collapsible Mini Neural Trace Pill + Detail (`turn.trace`, preserving expand state)
 *  3) Smart Follow-up Suggestion Chips (`turn.suggestions`, latest replied turn only, <= 3)
 *  4) Dynamic Tactical Skills Tray (CS syncs `/api/skills`, C gets read-only safe presets, 0 403s)
 *  5) Tactical Modes Switcher (`#m-mode-btn` + `#m-mode-strip`, GET/POST `/api/tactical-mode`)
 *  6) One-Click Reply Copy Button (reusing `safeCopyText`) & Role-Aware Quick Bar Sync
 *
 * Factory-injected DOM & callbacks — zero bare document.getElementById calls.
 */
import { escapeHtml } from '../hud/utils.js';
import { t } from '../i18n.js';
import { safeCopyText } from '../safe-web.js';
import { delegatedKindMeta, getDelegatedJob } from '../weather-submission.js';

const DELEGATED_SPEAK_PREFIX = {
  weather: '刚才查的天气有结果了。',
  web_search: '刚才联网查的结果出来了。',
  news: '刚才的新闻汇总好了。',
};

function buildDelegatedSpokenText(turn, job) {
  const reply = String(turn?.reply || '').trim();
  if (!reply) return '';
  if (!job?.late) return reply;
  const prefix = DELEGATED_SPEAK_PREFIX[job.kind] || '刚才后台查询有结果了。';
  return `${prefix}${reply}`;
}

const DEFAULT_TACTICAL_MODES = [
  { id: 'companion', name_zh: '日常伴侣', name_en: 'Companion', personality: 'partner', dnd: false },
  { id: 'focus', name_zh: '专注工作', name_en: 'Focus', personality: 'rational', dnd: true },
  { id: 'night', name_zh: '深夜轻语', name_en: 'Night', personality: 'partner', dnd: true },
  { id: 'briefing', name_zh: '战情简报', name_en: 'Briefing', personality: 'rational', dnd: false },
];

const MODE_META = {
  companion: { label: '伴侣', state: 'ok' },
  focus: { label: '专注', state: 'act' },
  night: { label: '深夜', state: 'info' },
  briefing: { label: '简报', state: 'intel' },
};

const C_SAFE_SKILLS = [
  { id: 'c-weather', name: '今日天气', category: 'safe', prompt: '查一下今天的天气和穿衣建议' },
  { id: 'c-news', name: '热点速览', category: 'safe', prompt: '帮我汇总一下今天的重点新闻' },
  { id: 'c-time', name: '校时历法', category: 'safe', prompt: '现在几点了，今天农历星期几' },
  { id: 'c-music', name: '轻音伴听', category: 'safe', prompt: '先放一首舒缓的音乐吧' },
  { id: 'c-caps', name: '能力边界', category: 'safe', prompt: '你现在有哪些可以用的功能' },
];

function traceRouteState(route) {
  const r = String(route || '').toLowerCase();
  if (r.includes('failover') || r.includes('error')) return 'warn';
  if (r === 'local' || r === 'direct_rule' || r === 'direct') return 'ok';
  return 'data';
}

function formatTraceItem(item) {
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

function buildToolStepNode(tr) {
  const row = document.createElement('li');
  row.className = 'm-tool-step fui-num';
  const st = tr?.status === 'error' ? 'crit' : tr?.status === 'running' ? 'warn' : 'ok';
  row.dataset.state = st;

  const nameSpan = document.createElement('span');
  nameSpan.className = 'm-tool-step__name';
  const label = String(tr?.label || tr?.name || 'TOOL').trim();
  const args = tr?.args ? ` (${String(tr.args).slice(0, 36)})` : '';
  nameSpan.textContent = `${label}${args}`;

  const metaSpan = document.createElement('span');
  metaSpan.className = 'm-tool-step__meta';
  if (tr?.status === 'running') {
    metaSpan.textContent = 'RUN…';
  } else if (tr?.status === 'error') {
    metaSpan.textContent = tr?.error ? `ERR · ${String(tr.error).slice(0, 24)}` : 'ERR';
  } else {
    const ms = Number.isFinite(Number(tr?.ms)) ? `${Math.round(Number(tr.ms))}ms` : 'OK';
    metaSpan.textContent = ms;
  }

  row.append(nameSpan, metaSpan);
  return row;
}

function detectCodeLang(pre, codeEl) {
  const rawClass = `${codeEl?.className || ''} ${pre?.className || ''}`;
  const match = /(?:language|lang)-([a-z0-9_+#.-]+)/i.exec(rawClass);
  const raw = match?.[1] || codeEl?.dataset?.lang || pre?.dataset?.lang || 'code';
  return String(raw).trim().slice(0, 24).toUpperCase() || 'CODE';
}

export function enhanceCodeBlocks(bodyEl) {
  if (!bodyEl || typeof bodyEl.querySelectorAll !== 'function') return;
  for (const pre of bodyEl.querySelectorAll('pre')) {
    if (pre.dataset.mCodeEnhanced === '1') continue;
    const codeEl = pre.querySelector('code');
    if (!codeEl) continue;
    pre.dataset.mCodeEnhanced = '1';

    const existingWrap = pre.closest('.moss-md-code, .moss-code-block, .m-code-block');
    const firstChild = existingWrap?.firstElementChild;
    const existingHead = firstChild && firstChild !== pre && firstChild.querySelector('button') ? firstChild : null;
    const existingBtn = existingHead?.querySelector('button') || null;
    if (existingWrap && existingHead && existingBtn) {
      existingWrap.classList.add('m-code-block');
      existingHead.classList.add('m-code-block__head');
      const existingLang = existingHead.querySelector('.moss-md-code__lang, .moss-code-block__lang, .m-code-block__lang');
      if (existingLang) existingLang.classList.add('m-code-block__lang');
      existingBtn.classList.add('m-code-block__copy');
      continue;
    }

    const block = existingWrap || document.createElement('div');
    block.classList.add('m-code-block');
    if (!existingWrap) {
      pre.parentNode?.insertBefore(block, pre);
      block.append(pre);
    }
    const head = document.createElement('div');
    head.className = 'm-code-block__head';
    const langSpan = document.createElement('span');
    langSpan.className = 'fui-num m-code-block__lang';
    langSpan.textContent = detectCodeLang(pre, codeEl);
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'fui-key fui-key--sm m-code-block__copy';
    copyBtn.textContent = '复制';
    copyBtn.setAttribute('aria-label', '复制代码块');
    let resetTimer = 0;
    copyBtn.addEventListener('click', async () => {
      const ok = await safeCopyText(codeEl.textContent || '');
      if (!copyBtn.isConnected) return;
      clearTimeout(resetTimer);
      if (ok) {
        copyBtn.textContent = '已复制';
        copyBtn.dataset.copied = 'true';
      } else {
        copyBtn.textContent = '复制失败';
        delete copyBtn.dataset.copied;
      }
      resetTimer = setTimeout(() => {
        if (!copyBtn.isConnected) return;
        copyBtn.textContent = '复制';
        delete copyBtn.dataset.copied;
      }, 1400);
    });
    head.append(langSpan, copyBtn);
    block.insertBefore(head, pre);
  }
}

export function createMobileTacticalUi({
  skillsToggleBtn,
  skillsTray,
  modeBtn,
  modeStrip,
  quickBar,
  voxCaptionEl,
  renameBtn,
  renameBar,
  renameInput,
  renameCancelBtn,
  getActiveChat,
  onChatRenamed,
  onSendText,
  onAuthRequired,
  onFlashError,
  onModeApplied,
  onStopSpeak,
  isVoiceBusy,
  shouldAutoSpeak,
  onSpeakDelegated,
  onDelegatedNotice,
}) {
  const expandedTraceIds = new Set();
  let isAdmin = false;
  let trayOpen = false;
  let skillsAbort = null;
  let lastSkillsFetchAt = 0;
  let skillsCache = [];
  let skillsLoading = false;
  let currentMode = 'companion';
  let modesList = DEFAULT_TACTICAL_MODES;
  let modeStripOpen = false;
  let modeBusy = false;
  let modeAbort = null;
  let modeLoadedOwner = null;
  let voxRefs = null;
  let lastCaptionMeta = null;
  const delegatedQueue = [];
  const settledDelegatedIds = new Set();
  const cancelledDelegatedIds = new Set();
  const delegatedHistory = [];
  let delegatedChatId = '';
  const latestDelegatedTurns = new Map();
  let renameBarOpen = false;
  let renameBusy = false;
  let renameAbort = null;
  let activeRenameChatId = '';

  function setRenameBarOpen(next) {
    const canOpen = Boolean(next && activeRenameChatId);
    renameBarOpen = canOpen;
    if (canOpen) {
      if (trayOpen) {
        trayOpen = false;
        renderSkillsTray();
      }
      if (modeStripOpen) {
        modeStripOpen = false;
        renderModeUi();
      }
      if (renameInput) {
        const cur = getActiveChat?.();
        renameInput.value = String(cur?.title || '').trim();
      }
    }
    if (renameBar) renameBar.hidden = !canOpen;
    if (renameBtn) renameBtn.setAttribute('aria-expanded', String(canOpen));
    if (canOpen && renameInput) {
      renameInput.focus();
      renameInput.select();
    }
  }

  function syncRenameTarget(nextChatId) {
    const cid = String(nextChatId || '').trim();
    const changed = cid !== activeRenameChatId;
    activeRenameChatId = cid;
    if (renameBtn) renameBtn.hidden = !cid;
    if (!cid || changed) setRenameBarOpen(false);
  }

  async function submitRename() {
    if (renameBusy) return;
    const cid = String(getActiveChat?.()?.id || activeRenameChatId || '').trim();
    if (!cid) return;
    const title = String(renameInput?.value || '').replace(/[\r\n]+/g, ' ').trim();
    if (!title || title.length > 60) {
      onFlashError?.('标题须为 1~60 字');
      renameInput?.focus();
      return;
    }
    if (renameAbort) {
      renameAbort.abort();
      renameAbort = null;
    }
    renameAbort = new AbortController();
    renameBusy = true;
    const controls = renameBar ? [...renameBar.querySelectorAll('input, button')] : [];
    for (const el of controls) el.disabled = true;
    try {
      const resp = await fetch(`/api/chats/${encodeURIComponent(cid)}/rename`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title }),
        signal: renameAbort.signal,
      });
      const data = await resp.json().catch(() => null);
      if (resp.status === 401) {
        onAuthRequired?.(data?.error || '需要重新验证 4 位授权码');
        return;
      }
      if (!resp.ok) {
        onFlashError?.(data?.error || `HTTP ${resp.status}`);
        return;
      }
      const nextTitle = String(data?.title || title).trim() || title;
      onChatRenamed?.({ chat_id: cid, title: nextTitle });
      setRenameBarOpen(false);
    } catch (err) {
      if (err?.name !== 'AbortError') onFlashError?.('重命名失败');
    } finally {
      renameBusy = false;
      for (const el of controls) el.disabled = false;
    }
  }

  renameBtn?.addEventListener('click', () => {
    setRenameBarOpen(!renameBarOpen);
  });
  renameCancelBtn?.addEventListener('click', () => {
    setRenameBarOpen(false);
  });
  renameBar?.addEventListener('submit', (ev) => {
    ev.preventDefault();
    void submitRename();
  });
  renameInput?.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      setRenameBarOpen(false);
    }
  });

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

  function flushDelegatedQueue() {
    if (isVoiceBusy?.() || !delegatedQueue.length) return null;
    while (delegatedQueue.length) {
      const item = delegatedQueue[0];
      const latestTurn = latestDelegatedTurns.get(item.turnId);
      const latestJob = latestTurn ? getDelegatedJob(latestTurn) : null;
      const cancelled = cancelledDelegatedIds.has(item.turnId)
        || (item.chatId && delegatedChatId && item.chatId !== delegatedChatId)
        || (latestTurn && (latestTurn.status === 'cancelled' || (latestJob && latestJob.status !== 'completed')));
      if (cancelled) {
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
      refreshCaptionQueueBadge();
      emitDelegatedNotice(item);
      return item;
    }
    refreshCaptionQueueBadge();
    return null;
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

  function syncQuickBar() {
    if (!quickBar) return;
    for (const btn of quickBar.querySelectorAll('[data-role-quick]')) {
      const label = isAdmin ? btn.dataset.csLabel : btn.dataset.cLabel;
      const quick = isAdmin ? btn.dataset.csQuick : btn.dataset.cQuick;
      if (label) btn.textContent = label;
      if (quick) {
        btn.dataset.quick = quick;
        btn.title = quick;
      }
    }
  }

  function renderModeUi() {
    const meta = MODE_META[currentMode] || MODE_META.companion;
    const activeInfo = modesList.find((m) => m.id === currentMode);
    if (modeBtn) {
      modeBtn.textContent = `情境·${meta.label}`;
      modeBtn.dataset.mode = currentMode;
      modeBtn.dataset.state = meta.state;
      modeBtn.setAttribute('aria-expanded', String(modeStripOpen));
      const roleHint = isAdmin ? 'CS 全局联动' : '个人语气模式';
      modeBtn.title = `${activeInfo?.name_zh || meta.label}（${roleHint}）`;
    }
    if (!modeStrip) return;
    modeStrip.hidden = !modeStripOpen;
    if (!modeStripOpen) return;
    modeStrip.replaceChildren();
    for (const m of modesList) {
      const id = String(m.id || '');
      const mMeta = MODE_META[id] || { label: m.name_zh || id, state: 'data' };
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'fui-key fui-key--sm m-mode-opt';
      btn.dataset.mode = id;
      btn.setAttribute('aria-pressed', String(id === currentMode));
      btn.disabled = modeBusy;
      btn.textContent = mMeta.label;
      btn.title = m.name_zh || mMeta.label;
      btn.addEventListener('click', () => {
        void selectTacticalMode(id);
      });
      modeStrip.append(btn);
    }
  }

  function setModeStripOpen(next) {
    modeStripOpen = Boolean(next);
    if (modeStripOpen && trayOpen) {
      trayOpen = false;
      renderSkillsTray();
    }
    if (modeStripOpen && renameBarOpen) setRenameBarOpen(false);
    renderModeUi();
  }

  async function loadTacticalMode() {
    if (modeAbort) {
      modeAbort.abort();
      modeAbort = null;
    }
    modeAbort = new AbortController();
    try {
      const resp = await fetch('/api/tactical-mode', { cache: 'no-store', signal: modeAbort.signal });
      if (resp.status === 401) {
        onAuthRequired?.('需要重新验证 4 位授权码');
        return;
      }
      if (!resp.ok) return;
      const data = await resp.json().catch(() => null);
      if (!data || typeof data !== 'object') return;
      if (Array.isArray(data.modes) && data.modes.length) modesList = data.modes;
      if (typeof data.mode === 'string' && data.mode) currentMode = data.mode;
      renderModeUi();
    } catch {
      /* ignore aborted or transient network errors */
    }
  }

  async function selectTacticalMode(modeId) {
    if (!modeId || modeBusy) return;
    modeBusy = true;
    renderModeUi();
    try {
      const resp = await fetch('/api/tactical-mode', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: modeId }),
      });
      const data = await resp.json().catch(() => null);
      if (resp.status === 401) {
        onAuthRequired?.(data?.error || '需要重新验证 4 位授权码');
        return;
      }
      if (!resp.ok) {
        onFlashError?.(data?.error || `HTTP ${resp.status}`);
        return;
      }
      if (Array.isArray(data?.modes) && data.modes.length) modesList = data.modes;
      currentMode = String(data?.mode || modeId);
      modeStripOpen = false;
      onModeApplied?.(data || { mode: currentMode });
    } catch {
      onFlashError?.('情境模式切换失败');
    } finally {
      modeBusy = false;
      renderModeUi();
    }
  }

  modeBtn?.addEventListener('click', () => {
    setModeStripOpen(!modeStripOpen);
  });

  function renderSkillsTray() {
    if (!skillsTray) return;
    skillsTray.hidden = !trayOpen;
    if (skillsToggleBtn) {
      skillsToggleBtn.setAttribute('aria-expanded', String(trayOpen));
    }
    if (!trayOpen) return;

    const items = isAdmin ? skillsCache : C_SAFE_SKILLS;
    const roleLabel = isAdmin ? 'CS · 战术技能库' : 'C · 安全快捷指令';
    const countLabel = skillsLoading && isAdmin ? 'SYNC…' : `${items.length} ITEMS`;

    const head = `<div class="m-skills__head">`
      + `<span class="fui-label">${escapeHtml(roleLabel)}</span>`
      + `<span class="fui-badge fui-num" data-state="${isAdmin ? 'act' : 'data'}">${escapeHtml(countLabel)}</span>`
      + `</div>`;

    if (!items.length) {
      const emptyMsg = skillsLoading ? '正在同步 550W 技能库…' : '暂无可用技能';
      skillsTray.innerHTML = `${head}<span class="fui-label">${escapeHtml(emptyMsg)}</span>`;
      return;
    }

    skillsTray.innerHTML = `${head}<div class="m-skills__grid"></div>`;
    const grid = skillsTray.querySelector('.m-skills__grid');
    for (const sk of items.slice(0, 18)) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'm-skills__btn';
      btn.dataset.state = isAdmin ? (sk.category === 'custom' ? 'act' : 'ok') : 'data';
      btn.textContent = String(sk.name || sk.slug || 'SKILL').slice(0, 18);
      btn.title = String(sk.description || sk.prompt || '');
      btn.addEventListener('click', () => {
        const prompt = String(sk.prompt || '').trim();
        if (!prompt) return;
        if (isAdmin && typeof sk.id === 'number') {
          void fetch('/api/skills', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ mark_used: sk.id }),
          }).catch(() => {});
        }
        setTrayOpen(false);
        void onSendText?.(prompt);
      });
      grid.append(btn);
    }
  }

  function setTrayOpen(next) {
    trayOpen = Boolean(next);
    if (trayOpen && modeStripOpen) {
      modeStripOpen = false;
      renderModeUi();
    }
    if (trayOpen && renameBarOpen) setRenameBarOpen(false);
    if (trayOpen && isAdmin && (!skillsCache.length || Date.now() - lastSkillsFetchAt > 15000)) {
      void loadAdminSkills();
    }
    renderSkillsTray();
  }

  async function loadAdminSkills({ force = false } = {}) {
    if (!isAdmin) return;
    if (skillsLoading && !force) return;
    if (skillsAbort) {
      skillsAbort.abort();
      skillsAbort = null;
    }
    skillsAbort = new AbortController();
    skillsLoading = true;
    if (trayOpen) renderSkillsTray();
    try {
      const resp = await fetch('/api/skills', { cache: 'no-store', signal: skillsAbort.signal });
      if (resp.status === 401) {
        onAuthRequired?.('需要重新验证 4 位授权码');
        return;
      }
      if (!resp.ok) return;
      const data = await resp.json().catch(() => null);
      if (!isAdmin) return;
      skillsCache = Array.isArray(data?.skills) ? data.skills : [];
      lastSkillsFetchAt = Date.now();
    } catch {
      /* ignore aborted or transient network errors */
    } finally {
      skillsLoading = false;
      if (trayOpen) renderSkillsTray();
    }
  }

  skillsToggleBtn?.addEventListener('click', () => {
    setTrayOpen(!trayOpen);
  });

  function renderToolSteps(turn) {
    const list = Array.isArray(turn?.tool_trace) ? turn.tool_trace : [];
    if (!list.length) return null;

    if (turn.status === 'thinking' || turn.status === 'pending' || turn.status === 'saving') {
      const box = document.createElement('div');
      box.className = 'm-tool-steps';
      box.setAttribute('aria-label', '实时工具执行');
      const ul = document.createElement('ul');
      ul.className = 'm-tool-steps__list';
      for (const tr of list) ul.append(buildToolStepNode(tr));
      box.append(ul);
      return box;
    }

    if (turn.trace && typeof turn.trace === 'object') {
      return null;
    }

    const details = document.createElement('details');
    details.className = 'm-tool-steps';
    const totalMs = list.reduce((acc, item) => acc + (Number(item?.ms) || 0), 0);
    const sum = document.createElement('summary');
    sum.className = 'm-tool-steps__sum fui-num';
    sum.textContent = t('turn.trace_label', { n: list.length, ms: Math.round(totalMs) });
    const ul = document.createElement('ul');
    ul.className = 'm-tool-steps__list';
    for (const tr of list) ul.append(buildToolStepNode(tr));
    details.append(sum, ul);
    return details;
  }

  function renderMiniTrace(turn) {
    const tr = turn?.trace;
    if (!tr || typeof tr !== 'object' || turn?.status === 'thinking') return null;

    const tid = String(turn.id || '');
    const routeRaw = String(tr.route || 'local').trim();
    const routeCode = routeRaw.toUpperCase();
    const routeState = traceRouteState(routeRaw);
    const provider = String(tr.provider || '').trim();
    const model = String(tr.model || '').trim();
    const msVal = Number.isFinite(Number(tr.reply_ms))
      ? Math.round(Number(tr.reply_ms))
      : (Number.isFinite(Number(turn.reply_ms)) ? Math.round(Number(turn.reply_ms)) : null);

    const tools = (Array.isArray(tr.tools) ? tr.tools : []).map(formatTraceItem).filter(Boolean);
    const soulHits = (Array.isArray(tr.soul_hits) ? tr.soul_hits : []).map(formatTraceItem).filter(Boolean);
    const sagHits = (Array.isArray(tr.sag_hits) ? tr.sag_hits : []).map(formatTraceItem).filter(Boolean);
    const rsiApplied = (Array.isArray(tr.rsi_applied) ? tr.rsi_applied : []).map(formatTraceItem).filter(Boolean);
    const rsiSuppressed = (Array.isArray(tr.rsi_suppressed) ? tr.rsi_suppressed : []).map(formatTraceItem).filter(Boolean);

    const pillParts = [routeCode];
    if (msVal !== null) pillParts.push(`${msVal}ms`);
    if (tools.length) pillParts.push(t('trace.badge_tools', { n: tools.length }));
    if (soulHits.length) pillParts.push(`SOUL ${soulHits.length}`);
    if (sagHits.length) pillParts.push(`SAG ${sagHits.length}`);
    if (rsiApplied.length) pillParts.push(`RSI +${rsiApplied.length}`);
    if (rsiSuppressed.length) pillParts.push(`BLK ${rsiSuppressed.length}`);

    const isOpen = expandedTraceIds.has(tid);
    const wrap = document.createElement('div');
    wrap.className = 'm-trace';
    wrap.dataset.state = routeState;

    const pill = document.createElement('button');
    pill.type = 'button';
    pill.className = 'm-trace-pill fui-num';
    pill.setAttribute('aria-expanded', String(isOpen));
    pill.innerHTML = `<span class="m-trace-pill__text">${escapeHtml(pillParts.join(' · '))}</span>`
      + `<span class="m-trace-pill__chev" aria-hidden="true">${isOpen ? '▾' : '▸'}</span>`;

    const detail = document.createElement('div');
    detail.className = 'm-trace-detail';
    detail.hidden = !isOpen;

    const engineLabel = [provider ? provider.toUpperCase() : '', model].filter(Boolean).join(' / ') || '—';
    const toolTraceItems = Array.isArray(turn.tool_trace) ? turn.tool_trace : [];
    const toolChips = toolTraceItems.length
      ? toolTraceItems.slice(0, 8).map((item) => {
        const st = item?.status === 'error' ? 'warn' : 'ok';
        const ms = Number.isFinite(Number(item?.ms)) ? ` ${Math.round(Number(item.ms))}ms` : '';
        return `<span class="m-trace-chip fui-num" data-state="${st}">${escapeHtml(`${item?.label || item?.name || 'TOOL'}${ms}`)}</span>`;
      }).join('')
      : (tools.length
        ? tools.slice(0, 8).map((name) => `<span class="m-trace-chip fui-num" data-state="ok">${escapeHtml(name)}</span>`).join('')
        : `<span class="fui-num">${escapeHtml(t('trace.none'))}</span>`);

    const makeSection = (label, arr, state) => {
      if (!arr.length) return '';
      const chips = arr.slice(0, 6).map((x) => `<span class="m-trace-chip" data-state="${state}">${escapeHtml(x)}</span>`).join('');
      return `<div class="m-trace-detail__row"><span class="fui-label">${escapeHtml(label)}</span><div class="m-trace-detail__chips">${chips}</div></div>`;
    };

    detail.innerHTML = `<div class="m-trace-detail__row fui-num">`
      + `<span class="fui-label">${escapeHtml(t('trace.route'))}</span><span>${escapeHtml(routeCode)}</span>`
      + `<span class="fui-label">${escapeHtml(t('trace.provider'))}</span><span>${escapeHtml(engineLabel)}</span>`
      + (msVal !== null ? `<span class="fui-label">${escapeHtml(t('trace.latency'))}</span><span>${msVal}ms</span>` : '')
      + `</div>`
      + `<div class="m-trace-detail__row"><span class="fui-label">${escapeHtml(t('trace.tools'))}</span><div class="m-trace-detail__chips">${toolChips}</div></div>`
      + makeSection('SOUL', soulHits, 'data')
      + makeSection('SAG', sagHits, 'data')
      + makeSection('RSI +', rsiApplied, 'ok')
      + makeSection('RSI BLK', rsiSuppressed, 'warn');

    pill.addEventListener('click', () => {
      const nextOpen = detail.hidden;
      detail.hidden = !nextOpen;
      pill.setAttribute('aria-expanded', String(nextOpen));
      const chev = pill.querySelector('.m-trace-pill__chev');
      if (chev) chev.textContent = nextOpen ? '▾' : '▸';
      if (tid) {
        if (nextOpen) expandedTraceIds.add(tid);
        else expandedTraceIds.delete(tid);
      }
    });

    wrap.append(pill, detail);
    return wrap;
  }

  syncQuickBar();
  renderModeUi();

  return {
    setRole(nextIsAdmin, ownerCode = '') {
      const admin = Boolean(nextIsAdmin);
      const code = String(ownerCode || (admin ? 'MOSS' : 'C'));
      const ownerChanged = code !== modeLoadedOwner;
      isAdmin = admin;
      syncQuickBar();
      renderModeUi();
      if (ownerChanged) {
        modeLoadedOwner = code;
        void loadTacticalMode();
      }
      if (!isAdmin) {
        if (skillsAbort) {
          skillsAbort.abort();
          skillsAbort = null;
        }
        skillsCache = [];
        lastSkillsFetchAt = 0;
        skillsLoading = false;
        renderSkillsTray();
        return;
      }
      renderSkillsTray();
      if (ownerChanged || lastSkillsFetchAt === 0) {
        void loadAdminSkills({ force: true });
      }
    },
    syncMode(modeId) {
      if (typeof modeId === 'string' && modeId && !modeBusy && modeId !== currentMode) {
        currentMode = modeId;
        renderModeUi();
      }
    },
    createCopyButton(turn) {
      const replyText = String(turn?.reply ?? '');
      if (turn?.status !== 'replied' || !replyText.trim()) return null;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'fui-btn m-copy-btn';
      btn.textContent = '复制';
      btn.setAttribute('aria-label', '复制回复');
      let resetTimer = 0;
      btn.addEventListener('click', async () => {
        const ok = await safeCopyText(replyText);
        if (!btn.isConnected) return;
        clearTimeout(resetTimer);
        if (ok) {
          btn.textContent = '已复制';
          btn.dataset.copied = 'true';
        } else {
          btn.textContent = '复制失败';
          delete btn.dataset.copied;
        }
        resetTimer = setTimeout(() => {
          if (!btn.isConnected) return;
          btn.textContent = '复制';
          delete btn.dataset.copied;
        }, 1400);
      });
      return btn;
    },
    createSaveSagButton(turn) {
      if (!isAdmin) return null;
      const replyText = String(turn?.reply ?? '').trim();
      if (turn?.status !== 'replied' || !replyText) return null;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'fui-btn m-sag-btn';
      btn.dataset.csOnly = 'true';
      btn.textContent = '存知识';
      btn.setAttribute('aria-label', '存入 SAG 知识库');
      let resetTimer = 0;
      let busy = false;
      btn.addEventListener('click', async () => {
        if (!isAdmin || busy || btn.dataset.sagState === 'saved') return;
        busy = true;
        clearTimeout(resetTimer);
        btn.disabled = true;
        btn.textContent = '存入中…';
        delete btn.dataset.sagState;
        const title = String(turn?.user || replyText).replace(/\s+/g, ' ').trim().slice(0, 48);
        const sourceRef = turn?.id ? `turn:${turn.id}` : '';
        try {
          const resp = await fetch('/api/sag/ingest', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title, content: replyText, source: 'chat', source_ref: sourceRef }),
          });
          const data = await resp.json().catch(() => null);
          if (!btn.isConnected) return;
          if (resp.status === 401) {
            onAuthRequired?.(data?.error || '需要重新验证 4 位授权码');
            btn.textContent = '存知识';
            btn.disabled = false;
            return;
          }
          if (!resp.ok) {
            onFlashError?.(data?.error || `SAG ${resp.status}`);
            btn.textContent = '失败';
            btn.dataset.sagState = 'error';
            btn.disabled = false;
            resetTimer = setTimeout(() => {
              if (!btn.isConnected) return;
              btn.textContent = '存知识';
              delete btn.dataset.sagState;
            }, 1600);
            return;
          }
          btn.textContent = '已存';
          btn.dataset.sagState = 'saved';
          btn.title = '已存入 SAG 知识库';
          btn.disabled = false;
        } catch {
          if (!btn.isConnected) return;
          onFlashError?.('存入 SAG 失败');
          btn.textContent = '失败';
          btn.dataset.sagState = 'error';
          btn.disabled = false;
          resetTimer = setTimeout(() => {
            if (!btn.isConnected) return;
            btn.textContent = '存知识';
            delete btn.dataset.sagState;
          }, 1600);
        } finally {
          busy = false;
        }
      });
      return btn;
    },
    enhanceCodeBlocks,
    syncRenameTarget,
    buildTurnSig(turn) {
      const tt = Array.isArray(turn?.tool_trace)
        ? turn.tool_trace.map((x) => `${x?.id || ''}:${x?.name || ''}:${x?.status || ''}:${x?.ms ?? ''}:${x?.error || ''}`).join(';')
        : '';
      const tr = turn?.trace && typeof turn.trace === 'object' ? JSON.stringify(turn.trace) : '';
      return `${isAdmin ? 'CS' : 'C'}|${tt}|${tr}`;
    },
    renderToolSteps(bodyEl, turn) {
      const node = renderToolSteps(turn);
      if (node && bodyEl) bodyEl.append(node);
    },
    renderMiniTrace(bodyEl, turn) {
      const node = renderMiniTrace(turn);
      if (node && bodyEl) bodyEl.append(node);
    },
    syncSuggestions(msgEl, turn, isLatest) {
      if (!msgEl) return;
      const existing = msgEl.querySelector('.m-suggest');
      const canShow = Boolean(isLatest && turn?.status === 'replied' && turn?.reply && Array.isArray(turn?.suggestions) && turn.suggestions.length);
      if (!canShow) {
        existing?.remove();
        return;
      }
      const items = turn.suggestions
        .filter((s) => s && typeof s === 'object' && (String(s.prompt || '').trim() || String(s.label || '').trim()))
        .slice(0, 3);
      if (!items.length) {
        existing?.remove();
        return;
      }
      const sig = JSON.stringify(items.map((s) => [s.label || '', s.prompt || '', s.kind || '']));
      if (existing && existing.dataset.sugSig === sig) return;

      const wrap = document.createElement('div');
      wrap.className = 'm-suggest';
      wrap.dataset.sugSig = sig;
      wrap.setAttribute('aria-label', '智能追问');
      for (const item of items) {
        const prompt = String(item.prompt || item.label || '').trim();
        const label = String(item.label || item.prompt || '').trim().slice(0, 20);
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'm-suggest__chip';
        chip.dataset.kind = String(item.kind || 'general');
        chip.textContent = label;
        chip.title = prompt;
        chip.setAttribute('aria-label', prompt);
        chip.addEventListener('click', () => {
          void onSendText?.(prompt);
        });
        wrap.append(chip);
      }
      if (existing) existing.replaceWith(wrap);
      else msgEl.append(wrap);
    },
    renderVoxCaption,
    observeDelegatedTurns,
    enqueueDelegatedResult,
    cancelDelegatedResult,
    flushDelegatedQueue,
    clearDelegatedQueue,
    getDelegatedQueueState: () => ({
      queue: delegatedQueue.map(({ turnId, kind, label, late, readyAt }) => ({ turnId, kind, label, late, readyAt })),
      history: [...delegatedHistory],
    }),
    reset() {
      expandedTraceIds.clear();
      setTrayOpen(false);
      setModeStripOpen(false);
      syncRenameTarget('');
      delegatedChatId = '';
      clearDelegatedQueue({ resetSettled: true });
      renderVoxCaption({ active: false });
    },
    teardown() {
      if (skillsAbort) {
        skillsAbort.abort();
        skillsAbort = null;
      }
      if (modeAbort) {
        modeAbort.abort();
        modeAbort = null;
      }
      if (renameAbort) {
        renameAbort.abort();
        renameAbort = null;
      }
    },
  };
}
