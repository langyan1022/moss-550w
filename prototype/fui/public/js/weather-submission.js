import {safeUuid} from './safe-web.js';

const retryKey = 'moss-fui.unconfirmed-submission';
const sameView = (a, b) => a.chat_id === b.chat_id && a.owner_code === b.owner_code;
const received = (state, id) => state.turns?.some(turn => turn.id === id && turn.weather_job);

export function createWeatherSubmissions() {
  let waiting, retry, savedId;
  try {
    const raw = sessionStorage.getItem(retryKey);
    if (raw && /^[0-9a-f]{32}$/.test(raw)) savedId = raw;
    else if (raw) sessionStorage.removeItem(retryKey);
  } catch {}
  function remember(value) {
    retry = value;
    savedId = value?.id;
    try {
      if (savedId) sessionStorage.setItem(retryKey, savedId);
      else sessionStorage.removeItem(retryKey);
    } catch { /* The current tab can still retry in memory. */ }
  }
  window.addEventListener('pagehide', () => { if (waiting) remember(waiting.ticket); });
  window.addEventListener('moss-auth-switched', () => remember(null));

  return {
    ticket(state, text) {
      if (retry && sameView(retry, state) && retry.text === text) {
        const ticket = retry;
        // A user retry after a lost response acknowledges an already-restored row.
        if (received(state, ticket.id)) { remember(null); return null; }
        return ticket;
      }
      // On reload the server owns the message and its scope. Only an opaque ID survives in this tab.
      if (!retry && savedId && state.turns?.some(turn => turn.id === savedId && turn.weather_job && turn.user === text)) {
        remember(null);
        return null;
      }
      if (retry || savedId) remember(null);
      const requestId = safeUuid();
      return {requestId, id:requestId.replaceAll('-', ''), chat_id:state.chat_id, owner_code:state.owner_code, text};
    },
    observe(state) {
      if (waiting && (!sameView(state, waiting.ticket) || received(state, waiting.ticket.id))) {
        waiting.resolve(state);
        // SQLite owns the accepted job. Release the redundant HTTP connection, not the weather task.
        waiting.http.abort();
      }
    },
    async send(ticket, api, post) {
      if (!ticket.chat_id || api.getMode() !== 'live') return post();
      let resolve;
      const acknowledgement = new Promise(done => { resolve = done; });
      const attempt = {ticket, resolve, http:new AbortController()};
      waiting = attempt;
      try {
        const next = await Promise.race([post(attempt.http.signal), acknowledgement]);
        if (retry === ticket) remember(null);
        return sameView(next, ticket) && sameView(api.getState(), ticket) ? next : null;
      } catch (error) {
        if (!sameView(api.getState(), ticket)) return null;
        if (!(error instanceof TypeError) && !error.deliveryUnknown) throw error;
        if (!received(api.getState(), ticket.id)) {
          try {
            const res = await fetch('/api/state', {cache:'no-store', signal:AbortSignal.timeout(2500)});
            if (res.ok) {
              const state = await res.json();
              if (sameView(api.getState(), ticket) && sameView(state, ticket) && received(state, ticket.id)) api.acceptState(state);
            }
          } catch { /* An interrupted GET can be recovered by SSE or a user retry. */ }
        }
        const state = api.getState();
        if (!sameView(state, ticket)) return null;
        if (received(state, ticket.id)) { remember(null); return state; }
        remember(ticket);
        throw error;
      } finally {
        if (waiting === attempt) waiting = null;
      }
    },
  };
}
