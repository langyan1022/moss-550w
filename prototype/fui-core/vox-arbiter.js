/**
 * MOSS 550W Cross-Tab Voice Arbitration & Visibility Guard.
 *
 * Single source of truth consumed by WE1 (fui/public/js/voice.js) and
 * WE2 (fui-we2/js/app.js, fui-we2/js/telemetry-vox.js).
 * Ensures:
 *  - Background / hidden tabs NEVER auto-speak SSE turns.
 *  - Only one open tab (across WE1, WE2, and Wall) claims auto-speak for any turnId.
 *  - Starting speech in one tab immediately preempts active speech in sibling tabs.
 */

const CHANNEL_NAME = 'moss-vox-arbiter';
const CLAIM_TTL_MS = 20000;

function makeTabId() {
  try {
    if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
  } catch { /* fallback */ }
  return `tab-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;
}

export function createVoxArbiter({ onPreempt, channelName = CHANNEL_NAME } = {}) {
  const tabId = makeTabId();
  const claimedTurns = new Map();
  let channel = null;

  function pruneClaims(now = Date.now()) {
    for (const [id, info] of claimedTurns.entries()) {
      if (now - info.ts > CLAIM_TTL_MS) claimedTurns.delete(id);
    }
  }

  try {
    if (typeof globalThis.BroadcastChannel === 'function') {
      channel = new globalThis.BroadcastChannel(channelName);
      channel.onmessage = (ev) => {
        const msg = ev?.data;
        if (!msg || typeof msg !== 'object' || msg.tabId === tabId) return;
        const now = Date.now();
        if (msg.type === 'claim-turn' && msg.turnId) {
          pruneClaims(now);
          claimedTurns.set(String(msg.turnId), { tabId: msg.tabId, ts: Number(msg.ts) || now });
        } else if (msg.type === 'speaking-start') {
          try { onPreempt?.(msg); } catch { /* ignore listener errors */ }
        }
      };
    }
  } catch {
    channel = null;
  }

  function post(payload) {
    if (!channel) return;
    try { channel.postMessage({ ...payload, tabId, ts: Date.now() }); } catch { /* ignore */ }
  }

  function canAutoSpeakTurn(turnId, { doc = globalThis.document, requireVisible = true } = {}) {
    if (requireVisible && doc?.hidden) return false;
    const key = String(turnId || '').trim();
    if (!key) return true;
    const now = Date.now();
    pruneClaims(now);
    const existing = claimedTurns.get(key);
    if (existing && existing.tabId !== tabId) return false;
    claimedTurns.set(key, { tabId, ts: now });
    post({ type: 'claim-turn', turnId: key });
    return true;
  }

  function announceSpeakingStart(reason = 'vox') {
    post({ type: 'speaking-start', reason: String(reason || 'vox') });
  }

  function destroy() {
    claimedTurns.clear();
    if (channel) {
      try { channel.close(); } catch { /* ignore */ }
      channel = null;
    }
  }

  return {
    tabId,
    canAutoSpeakTurn,
    announceSpeakingStart,
    destroy,
  };
}
