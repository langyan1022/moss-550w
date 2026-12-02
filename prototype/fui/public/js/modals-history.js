/**
 * History Dialog Sub-Controller (v9.0).
 * Owns session switcher, full-text search, pinned ordering, inline rename, Markdown export,
 * and deterministic zero-latency Session Essence Digest (Copy MD / CS-only SAG ingest).
 * Pure factory injection — all DOM nodes supplied via els.
 */
import { escapeHtml } from './hud/utils.js';
import { getLocale, t } from './i18n.js';
import { safeCopyText } from './safe-web.js';

function clipText(raw, maxLen) {
  const s = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  if (s.length <= maxLen) return s;
  return `${s.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function compactReplyExcerpt(raw, maxLen = 220) {
  let text = String(raw || '').trim();
  if (!text) return '';
  text = text.replace(/```([a-zA-Z0-9_-]*)\r?\n[\s\S]*?```/g, (_, lang) => (lang ? `[code:${lang}]` : '[code]'));
  const lines = text
    .split(/\r?\n+/)
    .map((ln) => ln.replace(/^\s{0,3}(?:#{1,6}\s+|[-*+]\s+|\d+\.\s+|>\s*)/, '').trim())
    .filter(Boolean);
  if (!lines.length) return '';
  const picked = [];
  let total = 0;
  for (const ln of lines) {
    if (picked.length >= 2 || total >= maxLen) break;
    const room = maxLen - total;
    picked.push(ln.length > room ? clipText(ln, room) : ln);
    total += ln.length + 2;
  }
  return clipText(picked.join(' / '), maxLen);
}

function extractTurnTools(turn) {
  const names = [];
  const seen = new Set();
  const push = (val) => {
    const clean = String(val || '').trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      names.push(clean);
    }
  };
  for (const src of [turn?.holo_tools, turn?.tool_steps, turn?.trace?.tools]) {
    if (!Array.isArray(src)) continue;
    for (const item of src) {
      if (typeof item === 'string') push(item);
      else if (item && typeof item === 'object') push(item.name || item.tool || item.tool_name || item.label);
    }
  }
  return names;
}

function summarizeSessionEmotion(validTurns, isZh, useT) {
  const idCounts = new Map();
  const emoMeta = new Map();
  const famCounts = new Map();
  let count = 0;
  for (const tr of validTurns) {
    const emo = tr?.emotion;
    if (!emo || typeof emo !== 'object') continue;
    const id = String(emo.id || '').trim().toLowerCase();
    const fam = String(emo.family || '').trim().toLowerCase();
    if (!id && !fam) continue;
    count += 1;
    if (id) {
      idCounts.set(id, (idCounts.get(id) || 0) + 1);
      emoMeta.set(id, emo);
    }
    if (fam) famCounts.set(fam, (famCounts.get(fam) || 0) + 1);
  }
  if (!count) return '';
  let domId = '';
  let domHits = -1;
  for (const [id, hits] of idCounts) {
    if (hits >= domHits) { domId = id; domHits = hits; }
  }
  const meta = emoMeta.get(domId);
  const locId = useT && domId ? t(`emotion.${domId}`) : '';
  const dominant = (locId && locId !== `emotion.${domId}`)
    ? locId
    : (isZh ? (meta?.label_zh || meta?.label_en || domId || '—') : (meta?.label_en || meta?.label_zh || domId || '—'));
  const families = [...famCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 3)
    .map(([fam, hits]) => {
      const fLoc = useT ? t(`dialogue.emo_filter_${fam}`) : '';
      const fLabel = (fLoc && fLoc !== `dialogue.emo_filter_${fam}`) ? fLabelOr(fLoc) : fam.toUpperCase();
      return `${fLabel} ×${hits}`;
    })
    .join(' · ') || '—';
  const line = useT ? t('history.digest_emotion_line', { dominant, families, count }) : '';
  if (line && line !== 'history.digest_emotion_line') return line;
  return isZh
    ? `- 情绪共振：主导 ${dominant} · 谱系 ${families}（${count} 轮）`
    : `- Affective Resonance: Dominant ${dominant} · Families ${families} (${count} turns)`;
}

function fLabelOr(val) {
  return String(val || '').trim();
}

export function parseExportedChatMarkdown(md) {
  const text = String(md || '');
  if (!text.trim()) return [];
  const sections = text.split(/^##\s+#\d+\s*·\s*/m).slice(1);
  const turns = [];
  for (const sec of sections) {
    const firstNl = sec.indexOf('\n');
    const createdAt = firstNl >= 0 ? sec.slice(0, firstNl).trim() : '';
    const body = firstNl >= 0 ? sec.slice(firstNl + 1) : sec;
    const userMatch = body.match(/\*\*[^*]+\*\*[：:]\s*([\s\S]*?)(?=\n\s*\*\*MOSS\*\*[：:]|$)/);
    const replyMatch = body.match(/\*\*MOSS\*\*[：:]\s*([\s\S]*)$/);
    const user = userMatch ? userMatch[1].trim() : '';
    const reply = replyMatch ? replyMatch[1].trim() : '';
    if (user || reply) {
      turns.push({ user, reply, created_at: createdAt, status: 'replied' });
    }
  }
  return turns;
}

export function buildSessionEssenceMarkdown({ title = '', chatId = '', turns = [], locale = '' } = {}) {
  const isZh = (locale || getLocale()).startsWith('zh');
  const safeTitle = String(title || chatId || (isZh ? '未命名会话' : 'Untitled Session')).replace(/[\r\n]+/g, ' ').trim();
  const allTurns = Array.isArray(turns) ? turns : [];
  const validTurns = allTurns.filter((tr) => String(tr?.user || '').trim() || String(tr?.reply || '').trim());
  const selected = validTurns.length <= 12
    ? validTurns
    : [...validTurns.slice(0, 2), ...validTurns.slice(-10)];

  const toolCounts = new Map();
  for (const tr of validTurns) {
    for (const tool of extractTurnTools(tr)) {
      toolCounts.set(tool, (toolCounts.get(tool) || 0) + 1);
    }
  }
  const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
  const lines = [
    isZh ? `# 会话精华摘要 · ${safeTitle}` : `# Session Essence Digest · ${safeTitle}`,
    '',
    isZh
      ? `- 会话编号：\`${chatId || 'local'}\` · 有效轮次：${validTurns.length}/${allTurns.length} · 提炼时间：${stamp}`
      : `- Session: \`${chatId || 'local'}\` · Substantive turns: ${validTurns.length}/${allTurns.length} · Generated: ${stamp}`,
  ];
  if (toolCounts.size) {
    const rail = [...toolCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 10)
      .map(([name, cnt]) => (cnt > 1 ? `\`${name}\` ×${cnt}` : `\`${name}\``))
      .join(' · ');
    lines.push(isZh ? `- 工具轨：${rail}` : `- Tool Rail: ${rail}`);
  }
  const emoSummaryLine = summarizeSessionEmotion(validTurns, isZh, !locale || locale === getLocale());
  if (emoSummaryLine) lines.push(emoSummaryLine);
  lines.push('', isZh ? '## 核心问答要点' : '## Key Q&A Takeaways', '');

  if (!selected.length) {
    lines.push(isZh ? '- 暂无已完成的问答轮次。' : '- No completed Q&A turns recorded yet.');
  } else {
    selected.forEach((tr, idx) => {
      const q = clipText(tr.user, 84) || (isZh ? '（无用户输入）' : '(no user prompt)');
      const a = compactReplyExcerpt(tr.reply || tr.error || '', 220) || (isZh ? '（无回复正文）' : '(no reply body)');
      const tools = extractTurnTools(tr);
      lines.push(`${idx + 1}. **${isZh ? '问' : 'Q'}**：${q}`);
      lines.push(`   - **${isZh ? '答' : 'A'}**：${a}`);
      if (tools.length) {
        lines.push(`   - **${isZh ? '工具' : 'Tools'}**：${tools.slice(0, 6).map((x) => `\`${x}\``).join(', ')}`);
      }
    });
  }
  const combined = lines.join('\n').trim();
  return combined.length > 3900 ? `${combined.slice(0, 3896).trimEnd()}\n…` : combined;
}

export function createHistoryModalController({
  els = {},
  api,
  dialogue,
  closeDialog,
  isVisitor = () => document.body?.dataset?.authRole === 'C',
}) {
  const {
    historyDlg,
    historyList,
    historySearchForm,
    historySearchInput,
    historySearchClear,
    historySearchStatus,
  } = els;

  let historySearchTimer = 0;
  let historySearchSeq = 0;
  let pinnedChatIds = new Set();
  let pinnedChatsLoaded = false;
  let pinnedFetchSeq = 0;
  let renamingChatId = null;
  const localChatTitles = new Map();

  // Dynamic current-session quick essence bar mounted right above #history-list
  let currentBar = null;
  if (historyList) {
    currentBar = document.createElement('div');
    currentBar.className = 'moss-history-current-bar';
    currentBar.dataset.historyCurrentBar = 'true';
    currentBar.hidden = true;
    historyList.before(currentBar);
  }

  function setHistoryStatus(msg = '') {
    if (!historySearchStatus) return;
    historySearchStatus.hidden = !msg;
    historySearchStatus.textContent = msg;
  }

  function resolveChatTitle(chat) {
    if (!chat) return '';
    return localChatTitles.get(chat.id) || chat.title || chat.id;
  }

  async function resolveSessionDigest(chat) {
    const state = api.getState() || {};
    const chatId = chat?.id || state.chat_id || '';
    const title = resolveChatTitle(chat) || chatId;
    let turns = [];
    if (chatId && chatId === state.chat_id && Array.isArray(state.turns)) {
      turns = state.turns;
    } else if (chatId && api.getMode() === 'live') {
      const resp = await fetch(`/api/chats/${encodeURIComponent(chatId)}/export`, { cache: 'no-store' });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      turns = parseExportedChatMarkdown(await resp.text());
    }
    const markdown = buildSessionEssenceMarkdown({ title, chatId, turns, locale: getLocale() });
    return { chatId, title, turns, markdown };
  }

  async function handleCopyDigest(chat, btn, idleKey) {
    if (!btn || btn.disabled) return;
    btn.disabled = true;
    btn.dataset.state = 'warn';
    try {
      const { turns, markdown } = await resolveSessionDigest(chat);
      if (!turns.length && chat?.id === api.getState()?.chat_id) {
        setHistoryStatus(t('modal.history_digest_empty'));
      }
      const copied = await safeCopyText(markdown);
      if (!copied) throw new Error(t('modal.history_digest_err'));
      if (!btn.isConnected) return;
      btn.dataset.state = 'ok';
      btn.dataset.digestCopied = 'true';
      btn.textContent = t('modal.history_digest_copied');
    } catch (err) {
      if (!btn.isConnected) return;
      btn.dataset.state = 'crit';
      btn.textContent = t('modal.history_digest_err');
      if (err?.message) setHistoryStatus(err.message);
    }
    setTimeout(() => {
      if (!btn.isConnected) return;
      btn.disabled = false;
      btn.textContent = t(idleKey);
      delete btn.dataset.state;
      delete btn.dataset.digestCopied;
    }, 1800);
  }

  async function handleSaveDigestSag(chat, btn, idleKey) {
    if (isVisitor() || !btn || btn.disabled) return;
    btn.disabled = true;
    btn.dataset.state = 'warn';
    btn.textContent = t('modal.history_digest_saving');
    try {
      if (api.getMode() !== 'live') throw new Error(t('modal.history_digest_sim'));
      const { chatId, title, markdown } = await resolveSessionDigest(chat);
      const sagTitle = `${t('modal.history_digest_sag_prefix')}${title}`.slice(0, 60);
      const resp = await fetch('/api/sag/ingest', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: sagTitle,
          content: markdown.slice(0, 4000),
          source: 'chat_digest',
          source_ref: `chat:${chatId}`,
        }),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      if (!btn.isConnected) return;
      btn.dataset.state = 'ok';
      btn.dataset.savedSag = 'true';
      btn.textContent = t('modal.history_digest_saved');
    } catch (err) {
      if (!btn.isConnected) return;
      btn.dataset.state = 'crit';
      btn.textContent = t('modal.history_digest_sag_err');
      if (err?.message) setHistoryStatus(err.message);
    }
    setTimeout(() => {
      if (!btn.isConnected) return;
      btn.disabled = false;
      btn.textContent = t(idleKey);
      delete btn.dataset.state;
      delete btn.dataset.savedSag;
    }, 2400);
  }

  function renderCurrentDigestBar(state) {
    if (!currentBar) return;
    const chats = state?.chats || [];
    const curChat = chats.find((c) => c.id === state?.chat_id)
      || (state?.chat_id ? { id: state.chat_id, title: state.chat_id } : null);
    if (!curChat) {
      currentBar.hidden = true;
      currentBar.replaceChildren();
      return;
    }
    const visitor = isVisitor();
    const turnCount = (state?.turns || []).length;
    currentBar.hidden = false;
    currentBar.replaceChildren();

    const info = document.createElement('div');
    info.className = 'moss-history-current-bar__info';
    info.innerHTML = `<strong class="moss-history-current-bar__title">${escapeHtml(resolveChatTitle(curChat))}</strong>`
      + `<span class="moss-history-current-bar__meta fui-num">${escapeHtml(t('modal.history_digest_current', { n: turnCount }))}</span>`;

    const ops = document.createElement('div');
    ops.className = 'moss-history-current-bar__ops';

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'fui-btn moss-history-row__op moss-history-digest-btn';
    copyBtn.dataset.digestCurrent = 'true';
    copyBtn.dataset.digestChat = curChat.id;
    copyBtn.textContent = t('modal.history_digest_copy_cur');
    copyBtn.title = t('modal.history_digest_title');
    copyBtn.addEventListener('click', () => void handleCopyDigest(curChat, copyBtn, 'modal.history_digest_copy_cur'));
    ops.append(copyBtn);

    if (!visitor) {
      const sagBtn = document.createElement('button');
      sagBtn.type = 'button';
      sagBtn.className = 'fui-btn moss-history-row__op moss-history-digest-btn';
      sagBtn.dataset.csOnly = 'true';
      sagBtn.dataset.digestCurrentSag = 'true';
      sagBtn.dataset.digestSag = curChat.id;
      sagBtn.textContent = t('modal.history_digest_sag_cur');
      sagBtn.title = t('modal.history_digest_sag_title');
      sagBtn.addEventListener('click', () => void handleSaveDigestSag(curChat, sagBtn, 'modal.history_digest_sag_cur'));
      ops.append(sagBtn);
    }

    currentBar.append(info, ops);
  }

  async function loadPinnedChats({ force = false } = {}) {
    if (api.getMode() !== 'live') return;
    if (!force && pinnedChatsLoaded) return;
    const seq = ++pinnedFetchSeq;
    try {
      const resp = await fetch('/api/chats/pins', { cache: 'no-store' });
      if (!resp.ok || seq !== pinnedFetchSeq) return;
      const data = await resp.json().catch(() => ({}));
      if (seq !== pinnedFetchSeq) return;
      pinnedChatIds = new Set(Array.isArray(data?.pinned_ids) ? data.pinned_ids.map(String) : []);
      pinnedChatsLoaded = true;
      if (!historySearchInput?.value?.trim()) renderHistoryChats(api.getState());
    } catch { /* ignore transient pin fetch errors */ }
  }

  async function togglePinChat(chatId, nextPinned) {
    if (!chatId) return;
    if (api.getMode() !== 'live') {
      if (nextPinned) pinnedChatIds.add(chatId);
      else pinnedChatIds.delete(chatId);
      renderHistoryChats(api.getState());
      return;
    }
    try {
      const resp = await fetch(`/api/chats/${encodeURIComponent(chatId)}/pin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pinned: Boolean(nextPinned) }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
      if (Array.isArray(data.pinned_ids)) pinnedChatIds = new Set(data.pinned_ids.map(String));
      else if (data.pinned) pinnedChatIds.add(chatId);
      else pinnedChatIds.delete(chatId);
      pinnedChatsLoaded = true;
      setHistoryStatus('');
      renderHistoryChats(api.getState());
    } catch (err) {
      setHistoryStatus(err?.message || t('modal.history_pin_err'));
    }
  }

  async function submitChatRename(chatId, rawTitle) {
    const clean = String(rawTitle || '').replace(/[\r\n]+/g, ' ').trim();
    if (!clean || clean.length > 60) {
      setHistoryStatus(t('modal.history_rename_err'));
      return false;
    }
    if (api.getMode() !== 'live') {
      localChatTitles.set(chatId, clean);
      renamingChatId = null;
      setHistoryStatus('');
      renderHistoryChats(api.getState());
      return true;
    }
    try {
      const resp = await fetch(`/api/chats/${encodeURIComponent(chatId)}/rename`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: clean }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
      const finalTitle = String(data.title || clean);
      localChatTitles.set(chatId, finalTitle);
      const curState = api.getState();
      const target = (curState?.chats || []).find((c) => c.id === chatId);
      if (target) target.title = finalTitle;
      renamingChatId = null;
      setHistoryStatus('');
      renderHistoryChats(curState);
      return true;
    } catch (err) {
      setHistoryStatus(err?.message || t('modal.history_rename_err'));
      return false;
    }
  }

  function renderHistoryChats(state) {
    if (!historyList) return;
    if (!renamingChatId) setHistoryStatus('');
    renderCurrentDigestBar(state);
    const rawChats = [...(state?.chats || [])];
    historyList.replaceChildren();
    if (!rawChats.length) {
      historyList.innerHTML = `<li class="moss-modal-row"><span class="moss-modal-row__meta">${escapeHtml(t('modal.history_empty'))}</span></li>`;
      return;
    }
    const isPinned = (c) => pinnedChatIds.has(c.id) || Boolean(c.pinned);
    const chats = rawChats
      .map((chat, idx) => ({ chat, idx, pinned: isPinned(chat) }))
      .sort((a, b) => (Number(b.pinned) - Number(a.pinned)) || (a.idx - b.idx));
    const isLive = api.getMode() === 'live';
    const visitor = isVisitor();

    for (const { chat, pinned } of chats) {
      const li = document.createElement('li');
      li.className = 'moss-modal-row moss-history-row';
      li.dataset.chatId = chat.id;
      li.dataset.pinned = String(pinned);
      const isCurrent = chat.id === state.chat_id;
      const displayTitle = resolveChatTitle(chat);

      if (renamingChatId === chat.id) {
        const form = document.createElement('form');
        form.className = 'moss-history-rename-form';
        const inp = document.createElement('input');
        inp.type = 'text';
        inp.className = 'fui-dialog__input moss-history-rename-input';
        inp.maxLength = 60;
        inp.required = true;
        inp.value = displayTitle;
        inp.placeholder = t('modal.history_rename_ph');
        inp.setAttribute('aria-label', t('modal.history_rename'));
        const saveBtn = document.createElement('button');
        saveBtn.type = 'submit';
        saveBtn.className = 'fui-btn fui-btn--primary moss-history-row__op';
        saveBtn.textContent = t('modal.save');
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'fui-btn moss-history-row__op';
        cancelBtn.textContent = t('modal.cancel');
        const abortRename = () => {
          renamingChatId = null;
          setHistoryStatus('');
          renderHistoryChats(api.getState());
        };
        cancelBtn.addEventListener('click', abortRename);
        inp.addEventListener('keydown', (ev) => {
          if (ev.key === 'Escape') {
            ev.preventDefault();
            ev.stopPropagation();
            abortRename();
          }
        });
        form.addEventListener('submit', async (ev) => {
          ev.preventDefault();
          saveBtn.disabled = true;
          const ok = await submitChatRename(chat.id, inp.value);
          if (!ok && saveBtn.isConnected) saveBtn.disabled = false;
        });
        form.append(inp, saveBtn, cancelBtn);
        li.append(form);
        historyList.append(li);
        setTimeout(() => { if (inp.isConnected) { inp.focus(); inp.select(); } }, 0);
        continue;
      }

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'fui-btn moss-history-row__main';
      btn.setAttribute('aria-pressed', String(isCurrent));
      const pinStar = pinned
        ? `<span class="moss-history-pin-mark" aria-label="${escapeHtml(t('modal.history_pinned'))}">★</span>`
        : '';
      btn.innerHTML = `<span class="moss-history-row__title">${pinStar}<span>${escapeHtml(displayTitle)}</span></span>`
        + `${isCurrent ? `<span class="fui-badge" data-state="ok">${escapeHtml(t('modal.current'))}</span>` : ''}`;
      btn.addEventListener('click', async () => {
        if (!isCurrent) await api.postAction('switch-chat', { id: chat.id }).catch(() => {});
        closeDialog(historyDlg);
      });
      li.append(btn);

      const ops = document.createElement('div');
      ops.className = 'moss-history-row__ops';

      const pinBtn = document.createElement('button');
      pinBtn.type = 'button';
      pinBtn.className = 'fui-btn moss-history-row__op moss-history-pin-btn';
      pinBtn.dataset.pinChat = chat.id;
      pinBtn.setAttribute('aria-pressed', String(pinned));
      if (pinned) pinBtn.dataset.state = 'warn';
      const pinLabel = t(pinned ? 'modal.history_unpin' : 'modal.history_pin');
      pinBtn.title = pinLabel;
      pinBtn.setAttribute('aria-label', pinLabel);
      pinBtn.textContent = pinned ? '★' : '☆';
      pinBtn.addEventListener('click', async () => {
        pinBtn.disabled = true;
        await togglePinChat(chat.id, !pinned);
        if (pinBtn.isConnected) pinBtn.disabled = false;
      });
      ops.append(pinBtn);

      const renBtn = document.createElement('button');
      renBtn.type = 'button';
      renBtn.className = 'fui-btn moss-history-row__op';
      renBtn.dataset.renameChat = chat.id;
      renBtn.textContent = t('modal.history_rename');
      renBtn.addEventListener('click', () => {
        renamingChatId = chat.id;
        renderHistoryChats(api.getState());
      });
      ops.append(renBtn);

      const digestBtn = document.createElement('button');
      digestBtn.type = 'button';
      digestBtn.className = 'fui-btn moss-history-row__op moss-history-digest-btn';
      digestBtn.dataset.digestChat = chat.id;
      digestBtn.textContent = t('modal.history_digest');
      digestBtn.title = t('modal.history_digest_title');
      digestBtn.addEventListener('click', () => void handleCopyDigest(chat, digestBtn, 'modal.history_digest'));
      ops.append(digestBtn);

      if (!visitor) {
        const sagBtn = document.createElement('button');
        sagBtn.type = 'button';
        sagBtn.className = 'fui-btn moss-history-row__op moss-history-digest-btn';
        sagBtn.dataset.csOnly = 'true';
        sagBtn.dataset.digestSag = chat.id;
        sagBtn.textContent = t('modal.history_digest_sag');
        sagBtn.title = t('modal.history_digest_sag_title');
        sagBtn.addEventListener('click', () => void handleSaveDigestSag(chat, sagBtn, 'modal.history_digest_sag'));
        ops.append(sagBtn);
      }

      if (isLive) {
        const exp = document.createElement('a');
        exp.className = 'fui-btn moss-history-row__exp';
        exp.href = `/api/chats/${encodeURIComponent(chat.id)}/export`;
        exp.download = `moss-chat-${chat.id.slice(0, 12)}.md`;
        exp.textContent = t('modal.history_export');
        exp.dataset.exportChat = chat.id;
        ops.append(exp);
      }
      li.append(ops);
      historyList.append(li);
    }
  }

  async function runHistorySearch(rawQuery) {
    const seq = ++historySearchSeq;
    const q = String(rawQuery || '').trim();
    if (historySearchClear) historySearchClear.hidden = !q;
    if (!q) {
      renderHistoryChats(api.getState());
      return;
    }
    if (api.getMode() !== 'live') {
      const state = api.getState();
      const filtered = (state?.chats || []).filter((c) => `${c.title || ''} ${c.id}`.toLowerCase().includes(q.toLowerCase()));
      renderHistoryChats({ ...state, chats: filtered });
      return;
    }
    try {
      const resp = await fetch(`/api/chats/search?q=${encodeURIComponent(q)}`, { cache: 'no-store' });
      if (!resp.ok || seq !== historySearchSeq) return;
      const data = await resp.json();
      if (seq !== historySearchSeq) return;
      if (Array.isArray(data.pinned_ids)) {
        pinnedChatIds = new Set(data.pinned_ids.map(String));
        pinnedChatsLoaded = true;
      }
      const hits = data.hits || [];
      if (historySearchStatus) {
        historySearchStatus.hidden = false;
        historySearchStatus.textContent = hits.length
          ? t('modal.history_hits', { n: hits.length })
          : t('modal.history_no_match');
      }
      historyList.replaceChildren();
      if (!hits.length) {
        historyList.innerHTML = `<li class="moss-modal-row"><span class="moss-modal-row__meta">${escapeHtml(t('modal.history_no_match'))}</span></li>`;
        return;
      }
      for (const hit of hits) {
        const li = document.createElement('li');
        li.className = 'moss-modal-row moss-history-row';
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'fui-btn moss-history-hit';
        const stamp = hit.created_at ? String(hit.created_at).slice(0, 16).replace('T', ' ') : '';
        btn.innerHTML = `<div class="moss-modal-row__main"><p class="moss-modal-row__text"></p><span class="moss-modal-row__meta fui-num"></span></div>`;
        btn.querySelector('.moss-modal-row__text').textContent = hit.snippet || hit.user || '';
        btn.querySelector('.moss-modal-row__meta').textContent = `${hit.chat_title || hit.chat_id}${stamp ? ` · ${stamp}` : ''}`;
        btn.addEventListener('click', async () => {
          const curChat = api.getState()?.chat_id;
          if (hit.chat_id && hit.chat_id !== curChat) {
            await api.postAction('switch-chat', { id: hit.chat_id }).catch(() => {});
          }
          closeDialog(historyDlg);
          if (hit.turn_id) setTimeout(() => dialogue.scrollToTurn?.(hit.turn_id), 180);
        });
        li.append(btn);
        if (hit.chat_id) {
          const exp = document.createElement('a');
          exp.className = 'fui-btn moss-history-row__exp';
          exp.href = `/api/chats/${encodeURIComponent(hit.chat_id)}/export`;
          exp.download = `moss-chat-${hit.chat_id.slice(0, 12)}.md`;
          exp.textContent = t('modal.history_export');
          exp.dataset.exportChat = hit.chat_id;
          li.append(exp);
        }
        historyList.append(li);
      }
    } catch { /* ignore transient search errors */ }
  }

  historySearchForm?.addEventListener('submit', (e) => {
    e.preventDefault();
    clearTimeout(historySearchTimer);
    void runHistorySearch(historySearchInput?.value);
  });
  historySearchInput?.addEventListener('input', () => {
    clearTimeout(historySearchTimer);
    const val = historySearchInput.value;
    if (historySearchClear) historySearchClear.hidden = !val.trim();
    historySearchTimer = setTimeout(() => void runHistorySearch(val), 220);
  });
  historySearchClear?.addEventListener('click', () => {
    ++historySearchSeq;
    clearTimeout(historySearchTimer);
    if (historySearchInput) historySearchInput.value = '';
    if (historySearchClear) historySearchClear.hidden = true;
    renderHistoryChats(api.getState());
  });

  function renderHistory(state) {
    if (historySearchInput?.value?.trim() || renamingChatId) return;
    renderHistoryChats(state);
  }

  function open() {
    renamingChatId = null;
    renderHistory(api.getState());
    void loadPinnedChats({ force: true });
    historyDlg?.showModal();
  }

  function resetAuthCaches() {
    ++historySearchSeq;
    ++pinnedFetchSeq;
    clearTimeout(historySearchTimer);
    pinnedChatIds.clear();
    pinnedChatsLoaded = false;
    renamingChatId = null;
    localChatTitles.clear();
    if (historySearchInput) historySearchInput.value = '';
    if (historySearchClear) historySearchClear.hidden = true;
    setHistoryStatus('');
    renderHistoryChats(api.getState());
  }

  historyDlg?.addEventListener('close', () => { renamingChatId = null; });
  window.addEventListener('moss-auth-switched', resetAuthCaches);

  return {
    open,
    renderHistory,
    loadPinnedChats,
    resetAuthCaches,
  };
}
