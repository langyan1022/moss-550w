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
  let destroyed = false;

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

  const tauriListen = typeof window !== 'undefined' ? window.__TAURI__?.event?.listen : null;
  if (typeof tauriListen === 'function') {
    let unlistenFn = null;
    Promise.resolve(tauriListen('moss-tray-action', (ev) => dispatchTrayAction(ev?.payload)))
      .then((unlisten) => {
        if (destroyed && typeof unlisten === 'function') unlisten();
        else unlistenFn = unlisten;
      })
      .catch(() => {});
    cleanups.push(() => {
      if (typeof unlistenFn === 'function') unlistenFn();
    });
  } else {
    const internals = typeof window !== 'undefined' ? window.__TAURI_INTERNALS__ : null;
    if (internals && typeof internals.transformCallback === 'function') {
      try {
        const cbId = internals.transformCallback((ev) => dispatchTrayAction(ev?.payload), false);
        void internals.invoke('plugin:event|listen', {
          event: 'moss-tray-action',
          target: { kind: 'Any' },
          handler: cbId,
        }).then((eventId) => {
          if (destroyed && eventId !== undefined && eventId !== null) {
            void internals.invoke('plugin:event|unlisten', { event: 'moss-tray-action', eventId }).catch(() => {});
          } else if (eventId !== undefined && eventId !== null) {
            cleanups.push(() => {
              void internals.invoke('plugin:event|unlisten', { event: 'moss-tray-action', eventId }).catch(() => {});
            });
          }
        }).catch(() => {});
      } catch { /* ignore when event plugin unavailable */ }
    }
  }

  if (typeof window !== 'undefined') {
    const onDomEvent = (ev) => dispatchTrayAction(ev?.detail ?? ev?.payload);
    window.addEventListener('moss-tray-action', onDomEvent);
    cleanups.push(() => window.removeEventListener('moss-tray-action', onDomEvent));
  }
  if (typeof document !== 'undefined') {
    const onFsChange = () => {
      void invokeWindowAction(document.fullscreenElement ? 'enter_fullscreen' : 'exit_fullscreen');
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
