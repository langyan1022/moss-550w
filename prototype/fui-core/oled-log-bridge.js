/**
 * MOSS 550W Shared H50 OLED Virtual EventSource Log Bridge.
 *
 * Consumed by both WE1 (fui/public/js/stage.js) and WE2 (fui-we2/js/stage-controller.js)
 * when mounting locked `/conversation-assets/moss-view.js`:
 *  - Intercepts `new EventSource('/api/runtime-log/stream')` without editing locked assets.
 *  - Eliminates duplicate SSE sockets, pre-auth HTTP 401s, and C-role HTTP 403s.
 *  - Replays the latest buffered entries the instant `moss-view.js` attaches `onmessage`.
 */

const DEFAULT_BUFFER_MAX = 16;
const DEDUPE_WINDOW_MS = 1200;

export function normalizeOledLogEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const text = String(entry.text || '').replace(/\s+/g, ' ').trim();
  if (!text) return null;
  const rawTime = Number(entry.time);
  const time = Number.isFinite(rawTime) && rawTime > 0 ? rawTime : Date.now();
  const level = typeof entry.level === 'string' ? entry.level.toLowerCase() : 'info';
  const error = Boolean(entry.error || level === 'crit' || level === 'error');
  return {
    time,
    source: typeof entry.source === 'string' ? entry.source.slice(0, 16) : 'CORE',
    level,
    text: text.slice(0, 160),
    error,
  };
}

export function createMossOledLogBridge({ maxBuffer = DEFAULT_BUFFER_MAX } = {}) {
  const buffer = [];
  let activeSink = null;
  let lastKey = '';
  let lastTs = 0;
  let destroyed = false;

  function pushLog(entry) {
    if (destroyed) return false;
    const payload = normalizeOledLogEntry(entry);
    if (!payload) return false;
    const now = Date.now();
    const key = `${payload.source}|${payload.text}`;
    if (key === lastKey && now - lastTs < DEDUPE_WINDOW_MS) return false;
    lastKey = key;
    lastTs = now;
    buffer.push(payload);
    if (buffer.length > maxBuffer) buffer.shift();
    if (activeSink && !activeSink.closed) {
      activeSink.dispatch(payload);
    }
    return true;
  }

  function createVirtualEventSource(url, NativeEventSource) {
    let onMessageHandler = null;
    let hydrated = false;
    const listeners = new Set();
    const sink = {
      url: String(url || '/api/runtime-log/stream'),
      readyState: NativeEventSource?.OPEN ?? 1,
      closed: false,
      onerror: null,
      onopen: null,
      dispatch(payload) {
        if (sink.closed || (!onMessageHandler && !listeners.size)) return false;
        const ev = { data: JSON.stringify(payload) };
        if (onMessageHandler) {
          try { onMessageHandler(ev); } catch { /* ignore */ }
        }
        for (const fn of listeners) {
          try { fn(ev); } catch { /* ignore */ }
        }
        return true;
      },
      get onmessage() {
        return onMessageHandler;
      },
      set onmessage(fn) {
        onMessageHandler = typeof fn === 'function' ? fn : null;
        if (onMessageHandler && !sink.closed && !hydrated) {
          hydrated = true;
          for (const item of buffer) sink.dispatch(item);
        }
      },
      addEventListener(type, fn) {
        if (type === 'message' && typeof fn === 'function') {
          listeners.add(fn);
          if (!sink.closed && !hydrated) {
            hydrated = true;
            for (const item of buffer) sink.dispatch(item);
          }
        }
      },
      removeEventListener(type, fn) {
        if (type === 'message') listeners.delete(fn);
      },
      close() {
        sink.closed = true;
        sink.readyState = NativeEventSource?.CLOSED ?? 2;
        onMessageHandler = null;
        listeners.clear();
        if (activeSink === sink) activeSink = null;
      },
    };
    if (activeSink && activeSink !== sink) {
      try { activeSink.close(); } catch { /* ignore */ }
    }
    activeSink = sink;
    return sink;
  }

  function mountWithBridge(mountFn, canvasEl) {
    const NativeEventSource = globalThis.EventSource;
    if (typeof NativeEventSource !== 'function') return mountFn(canvasEl);
    function BridgedEventSource(url, init) {
      if (String(url || '').includes('/api/runtime-log/stream')) {
        return createVirtualEventSource(url, NativeEventSource);
      }
      return new NativeEventSource(url, init);
    }
    BridgedEventSource.CONNECTING = NativeEventSource.CONNECTING;
    BridgedEventSource.OPEN = NativeEventSource.OPEN;
    BridgedEventSource.CLOSED = NativeEventSource.CLOSED;
    globalThis.EventSource = BridgedEventSource;
    try {
      return mountFn(canvasEl);
    } finally {
      globalThis.EventSource = NativeEventSource;
    }
  }

  function detach() {
    if (activeSink) {
      try { activeSink.close(); } catch { /* ignore */ }
      activeSink = null;
    }
  }

  function destroy() {
    destroyed = true;
    detach();
    buffer.length = 0;
  }

  return {
    pushLog,
    mountWithBridge,
    detach,
    destroy,
  };
}
