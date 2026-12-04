export function createMobileEventStream({ linkEl, getOwnerGeneration, onState, onAlert, onDismissedAlerts, onAuthRequired }) {
  let eventSource = null;
  let reconnectTimer = 0;
  let sseDisconnected = false;
  let activeGeneration = null;

  function disconnectSource() {
    clearTimeout(reconnectTimer);
    reconnectTimer = 0;
    const source = eventSource;
    eventSource = null;
    source?.close();
  }

  function currentOwner() {
    return activeGeneration !== null && activeGeneration === getOwnerGeneration();
  }

  function markRetry() {
    sseDisconnected = true;
    linkEl.dataset.state = 'warn';
    linkEl.textContent = 'RETRY';
  }

  function close() {
    activeGeneration = null;
    disconnectSource();
  }

  function connect() {
    activeGeneration = getOwnerGeneration();
    openSource();
  }

  function openSource() {
    disconnectSource();
    if (navigator.onLine === false) {
      markRetry();
      return;
    }
    const source = eventSource = new EventSource('/api/events');
    const current = () => eventSource === source && currentOwner();
    let authChecking = false;
    source.addEventListener('open', () => {
      if (!current()) return;
      if (sseDisconnected) {
        sseDisconnected = false;
        void fetch('/api/state', { cache: 'no-store' })
          .then((r) => (r.ok ? r.json() : null))
          .then((s) => { if (current()) onState(s); })
          .catch(() => {});
      }
    });
    source.addEventListener('state', (ev) => {
      if (!current()) return;
      linkEl.dataset.state = 'ok';
      linkEl.textContent = 'ONLINE';
      try { onState(JSON.parse(ev.data)); } catch { /* ignore */ }
    });
    source.addEventListener('brain-alert', (ev) => {
      if (!current()) return;
      try { onAlert(JSON.parse(ev.data)); } catch { /* ignore */ }
    });
    source.addEventListener('brain-alert-sync', (ev) => {
      if (!current()) return;
      try {
        const data = JSON.parse(ev.data);
        onDismissedAlerts(data?.dismissed_ids);
      } catch { /* ignore */ }
    });
    source.addEventListener('auth-required', () => {
      if (current()) onAuthRequired('授权已变更，请重新验证 4 位授权码');
    });
    source.onerror = async () => {
      if (!current()) return;
      markRetry();
      if (authChecking) return;
      authChecking = true;
      try {
        const r = await fetch('/api/auth/status', {
          cache: 'no-store',
          signal: AbortSignal.timeout(2500),
        });
        if (r.ok) {
          const info = await r.json();
          if (!current()) return;
          if (info.enabled && !info.authorized) {
            onAuthRequired('需要验证 4 位授权码');
            return;
          }
        }
      } catch { /* ignore */ } finally {
        authChecking = false;
      }
      // CONNECTING already retries in the browser. A closed source needs a replacement.
      if (!current() || source.readyState !== EventSource.CLOSED || reconnectTimer) return;
      reconnectTimer = setTimeout(() => {
        if (current() && source.readyState === EventSource.CLOSED) openSource();
      }, 4000);
    };
  }

  window.addEventListener('offline', () => {
    if (!currentOwner()) return;
    disconnectSource();
    markRetry();
  });
  window.addEventListener('online', () => {
    if (currentOwner() && !eventSource) openSource();
  });

  return { connect, close };
}
