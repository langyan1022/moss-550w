/**
 * MOSS 550W Native Desktop Window Chrome & Tray Event Bridge (Tauri v2).
 * Pure factory-injected module: zero direct DOM queries, zero side effects in browsers.
 */

const TRAY_ACTIONS = new Set(['zen', 'brain', 'settings', 'focus-input']);
const INTERACTIVE_SELECTOR = 'button, a, input, select, textarea, [role="button"], .fui-lang, .moss-win-controls';

export function isNativeDesktop() {
  return Boolean(
    typeof window !== 'undefined'
    && window.__TAURI_INTERNALS__
    && typeof window.__TAURI_INTERNALS__.invoke === 'function'
  );
}

function invokeWindowAction(action) {
  const internals = typeof window !== 'undefined' ? window.__TAURI_INTERNALS__ : null;
  if (!internals || typeof internals.invoke !== 'function') return Promise.resolve(null);
  return internals.invoke('moss_window_action', { action }).catch(() => null);
}

function isInteractiveTarget(target) {
  return Boolean(target && typeof target.closest === 'function' && target.closest(INTERACTIVE_SELECTOR));
}

export function createDesktopBridge({
  rootEl = null,
  topbarEl = null,
  controlsEl = null,
  minBtn = null,
  maxBtn = null,
  closeBtn = null,
  badgeEl = null,
  onTrayAction = null,
} = {}) {
  if (!isNativeDesktop()) {
    if (controlsEl) controlsEl.hidden = true;
    if (badgeEl) badgeEl.hidden = true;
    return { active: false, destroy() {} };
  }

  if (rootEl?.dataset) rootEl.dataset.desktopShell = 'tauri';
  if (controlsEl) controlsEl.hidden = false;
  if (badgeEl) badgeEl.hidden = false;

  const cleanups = [];
  let destroyed = false, syncedOnce = false;

  const notifyWindowRestored = () => {
    if (!destroyed && typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      const ev = typeof Event === 'function' ? new Event('moss-window-restored') : { type: 'moss-window-restored' };
      window.dispatchEvent(ev);
    }
  };

  const syncChrome = (state) => {
    if (destroyed || !state || typeof state.maximized !== 'boolean') return;
    const maximized = state.maximized;
    if (maxBtn) {
      maxBtn.textContent = maximized ? '❐' : '□';
      maxBtn.setAttribute('aria-pressed', String(maximized));
    }
    if (rootEl?.dataset) {
      rootEl.dataset.windowMaximized = String(maximized);
      rootEl.dataset.windowPinned = String(Boolean(state.always_on_top));
    }
    if (syncedOnce) notifyWindowRestored();
    else syncedOnce = true;
  };
  void window.__TAURI_INTERNALS__.invoke('moss_window_state').then(syncChrome).catch(() => {});

  const dispatchTrayAction = (rawPayload) => {
    if (destroyed) return;
    const action = typeof rawPayload === 'string'
      ? rawPayload
      : (rawPayload && typeof rawPayload.action === 'string' ? rawPayload.action : '');
    if (TRAY_ACTIONS.has(action)) onTrayAction?.(action);
  };

  if (topbarEl) {
    topbarEl.setAttribute('data-tauri-drag-region', '');
    const onMouseDown = (ev) => {
      if (ev.button !== 0 || ev.detail !== 1 || isInteractiveTarget(ev.target)) return;
      void invokeWindowAction('start_drag');
    };
    const onDblClick = (ev) => {
      if (isInteractiveTarget(ev.target)) return;
      void invokeWindowAction('toggle_maximize');
    };
    topbarEl.addEventListener('mousedown', onMouseDown);
    topbarEl.addEventListener('dblclick', onDblClick);
    cleanups.push(() => {
      topbarEl.removeEventListener('mousedown', onMouseDown);
      topbarEl.removeEventListener('dblclick', onDblClick);
    });
  }

  const bindBtn = (btn, action) => {
    if (!btn) return;
    const handler = () => void invokeWindowAction(action);
    btn.addEventListener('click', handler);
    cleanups.push(() => btn.removeEventListener('click', handler));
  };
  bindBtn(minBtn, 'minimize');
  bindBtn(maxBtn, 'toggle_maximize');
  bindBtn(closeBtn, 'hide_to_tray');

  const subscribe = (name, handler) => {
    const tauriListen = window.__TAURI__?.event?.listen;
    if (typeof tauriListen === 'function') {
      let unlistenFn = null;
      Promise.resolve(tauriListen(name, (ev) => handler(ev?.payload)))
        .then((unlisten) => {
          if (destroyed && typeof unlisten === 'function') unlisten();
          else unlistenFn = unlisten;
        }).catch(() => {});
      cleanups.push(() => { if (typeof unlistenFn === 'function') unlistenFn(); });
      return;
    }
    const internals = typeof window !== 'undefined' ? window.__TAURI_INTERNALS__ : null;
    if (internals && typeof internals.transformCallback === 'function') {
      try {
        const cbId = internals.transformCallback((ev) => handler(ev?.payload), false);
        void internals.invoke('plugin:event|listen', {
          event: name,
          target: { kind: 'Any' },
          handler: cbId,
        }).then((eventId) => {
          if (destroyed && eventId !== undefined && eventId !== null) {
            void internals.invoke('plugin:event|unlisten', { event: name, eventId }).catch(() => {});
          } else if (eventId !== undefined && eventId !== null) {
            cleanups.push(() => {
              void internals.invoke('plugin:event|unlisten', { event: name, eventId }).catch(() => {});
            });
          }
        }).catch(() => {});
      } catch { /* ignore when event plugin unavailable */ }
    }
  };
  subscribe('moss-tray-action', dispatchTrayAction);
  subscribe('moss-window-state', syncChrome);
  subscribe('moss-window-restored', notifyWindowRestored);

  if (typeof window !== 'undefined') {
    const onDomEvent = (ev) => dispatchTrayAction(ev?.detail ?? ev?.payload);
    window.addEventListener('moss-tray-action', onDomEvent);
    cleanups.push(() => window.removeEventListener('moss-tray-action', onDomEvent));
    const onKeyDown = (ev) => {
      const action = ev.key === 'F11' ? 'toggle_fullscreen'
        : (ev.key === 'F5' || (ev.ctrlKey && ev.key?.toLowerCase() === 'r')) ? 'reload' : null;
      if (!action) return;
      ev.preventDefault();
      void invokeWindowAction(action);
    };
    window.addEventListener('keydown', onKeyDown);
    cleanups.push(() => window.removeEventListener('keydown', onKeyDown));
  }
  if (typeof document !== 'undefined') {
    let fullscreenEl = document.fullscreenElement;
    const onFsChange = () => {
      const next = document.fullscreenElement;
      if (next === document.documentElement) void invokeWindowAction('enter_fullscreen');
      else if (!next && fullscreenEl === document.documentElement) void invokeWindowAction('exit_fullscreen');
      fullscreenEl = next;
    };
    document.addEventListener('fullscreenchange', onFsChange);
    cleanups.push(() => document.removeEventListener('fullscreenchange', onFsChange));
  }
  function destroy() {
    if (destroyed) return;
    destroyed = true;
    while (cleanups.length) {
      const fn = cleanups.pop();
      try { fn(); } catch { /* ignore cleanup error */ }
    }
  }

  return { active: true, destroy };
}
