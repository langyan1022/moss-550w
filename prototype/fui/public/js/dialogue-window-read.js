import { t } from './i18n.js';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]', 'localhost']);
const RESULT_TTL_MS = 120_000;

export function createDialogueWindowRead({ doc, atBottom, scrollLogToBottom }) {
  const view = doc.defaultView;
  const entries = new Map();
  let activeChatId;
  let activeOwner;

  function discard(turnId, entry) {
    entry.abort.abort();
    view.clearTimeout(entry.timer);
    entry.node.replaceChildren();
    entry.node.hidden = true;
    entry.node.className = 'moss-pre';
    entry.node.removeAttribute('tabindex');
    entries.delete(turnId);
  }

  function clear() {
    for (const [turnId, entry] of entries) discard(turnId, entry);
  }

  function showMessage(entry, key) {
    view.clearTimeout(entry.timer);
    entry.messageKey = key;
    entry.node.className = 'moss-card__meta';
    entry.node.removeAttribute('tabindex');
    entry.node.textContent = t(key);
    entry.node.hidden = false;
  }

  async function load(turnId, entry) {
    const { signal } = entry.abort;
    let text;
    try {
      const url = new URL(`/api/desktop/window-read/${encodeURIComponent(turnId)}`, view.location.origin);
      const response = await view.fetch(url, { cache: 'no-store', credentials: 'same-origin', redirect: 'error', signal });
      if (signal.aborted) return;
      if (response.ok) {
        const result = await response.json();
        if (typeof result?.text === 'string') text = result.text;
      }
    } catch { /* The inline receipt covers unavailable or expired results. */ }
    if (signal.aborted || !entry.node.isConnected) return;
    if (text === '') {
      view.clearTimeout(entry.timer);
      return;
    }
    const follow = atBottom();
    if (text) {
      entry.node.textContent = text;
      entry.node.tabIndex = 0;
      entry.node.hidden = false;
    } else {
      showMessage(entry, 'turn.window_read_unavailable');
    }
    if (follow) scrollLogToBottom();
  }

  function sync(chatId, owner, turns, renderedTurns) {
    if (activeChatId !== chatId || activeOwner !== owner) {
      clear();
      activeChatId = chatId;
      activeOwner = owner;
    }
    if (!chatId || !LOOPBACK_HOSTS.has(view?.location.hostname) ||
        !['http:', 'https:'].includes(view.location.protocol)) return;

    const slots = new Map();
    for (const turn of turns) {
      if (turn.chat_id !== chatId || turn.window_read_status !== 'executed' || !/^[0-9a-f]{32}$/.test(turn.id)) continue;
      const slot = renderedTurns.get(turn.id)?.aiLi.querySelector('[data-window-read]');
      if (slot?.isConnected) slots.set(turn.id, { slot, repliedAt: Date.parse(turn.replied_at) });
    }
    for (const [turnId, entry] of entries) {
      if (!slots.has(turnId)) discard(turnId, entry);
    }
    for (const [turnId, { slot, repliedAt }] of slots) {
      const entry = entries.get(turnId);
      if (entry) {
        if (entry.node !== slot) slot.replaceWith(entry.node);
        if (entry.messageKey) entry.node.textContent = t(entry.messageKey);
        continue;
      }
      const pending = { node: slot, abort: new AbortController(), messageKey: null, timer: undefined };
      entries.set(turnId, pending);
      const now = Date.now();
      const lifetime = Number.isFinite(repliedAt) ? Math.min(RESULT_TTL_MS, repliedAt + RESULT_TTL_MS - now) : RESULT_TTL_MS;
      if (lifetime <= 0) {
        showMessage(pending, 'turn.window_read_unavailable');
        continue;
      }
      pending.timer = view.setTimeout(() => {
        pending.abort.abort();
        showMessage(pending, 'turn.window_read_unavailable');
      }, lifetime);
      void load(turnId, pending);
    }
  }

  view?.addEventListener('pagehide', clear);
  view?.addEventListener('moss-auth-required', clear);
  view?.addEventListener('moss-auth-switched', clear);
  return { sync };
}
