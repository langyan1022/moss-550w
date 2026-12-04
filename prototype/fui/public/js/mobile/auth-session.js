import { t } from '/js/i18n.js';

export function createMobileAuth({
  doc, authOverlay, authForm, authInput, authErr, authChip, shellEl,
  applyRole, connectLive, closeLive, clearPushSession, markOffline,
}) {
  const authPassword = authForm.elements.namedItem('password');
  const authSubmit = authForm.querySelector('[type="submit"]');
  let authRequiredMode = true;
  let restoreState = 'initial';
  let onlineWhileRestoring = false;
  let restoreTimer = 0;

  function setAuthPasswordRequired(required) {
    authPassword.value = '';
    authPassword.hidden = authPassword.disabled = !required;
    if (required) authPassword.focus();
  }

  function clearRestoreTimer() {
    clearTimeout(restoreTimer);
    restoreTimer = 0;
  }

  function stopRestore() {
    restoreState = 'stopped';
    clearRestoreTimer();
  }

  function openAuthPrompt(msg, { switchMode = false } = {}) {
    stopRestore();
    authRequiredMode = !switchMode;
    if (!switchMode) {
      closeLive();
      void clearPushSession?.();
    }
    authOverlay.hidden = false;
    if (shellEl) shellEl.inert = true;
    authErr.textContent = msg || '';
    authErr.hidden = !msg;
    setAuthPasswordRequired(false);
    if (authInput) { authInput.value = ''; authInput.focus(); }
  }

  function closeAuthPrompt({ restoreFocus = false } = {}) {
    authOverlay.hidden = true;
    if (shellEl) shellEl.inert = false;
    if (restoreFocus) authChip?.focus({ preventScroll: true });
  }

  authOverlay?.addEventListener('click', (ev) => {
    if (!authRequiredMode && ev.target === authOverlay) {
      closeAuthPrompt({ restoreFocus: true });
    }
  });
  doc.addEventListener('keydown', (ev) => {
    if (!authRequiredMode && ev.key === 'Escape' && !authOverlay.hidden) {
      closeAuthPrompt({ restoreFocus: true });
    }
  });

  authChip?.addEventListener('click', () => openAuthPrompt('', { switchMode: true }));

  authForm.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (authSubmit.disabled) return;
    authSubmit.disabled = true;
    authErr.hidden = true;
    try {
      const body = { code: authInput.value };
      if (!authPassword.disabled) body.password = authPassword.value;
      const resp = await fetch('/api/auth/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await resp.json().catch(() => ({}));
      if (resp.ok) {
        applyRole(data);
        closeAuthPrompt();
        authInput.value = '';
        setAuthPasswordRequired(false);
        connectLive();
      } else {
        const needsPassword = data.password_required === true;
        setAuthPasswordRequired(needsPassword);
        authErr.textContent = needsPassword ? t('auth.admin_password_required') : data.error || t('auth.code_invalid');
        authErr.hidden = false;
      }
    } catch {
      authErr.textContent = t('auth.net_err');
      authErr.hidden = false;
    } finally {
      authSubmit.disabled = false;
    }
  });

  async function restore() {
    if (restoreState === 'loading' || restoreState === 'stopped') return;
    clearRestoreTimer();
    if (navigator.onLine === false) {
      restoreState = 'offline';
      markOffline();
      return;
    }
    restoreState = 'loading';
    onlineWhileRestoring = false;
    const signal = AbortSignal.timeout(5000);
    const response = await fetch('/api/auth/status', { cache: 'no-store', signal }).catch(() => null);
    const info = response?.ok ? await response.json().catch(() => null) : null;
    if (restoreState !== 'loading') return;
    if (response?.status === 401 || response?.status === 403) {
      openAuthPrompt('');
      return;
    }
    if (!response || (!info && signal.aborted)) {
      restoreState = 'offline';
      markOffline();
      if (navigator.onLine !== false) {
        if (onlineWhileRestoring) void restore();
        else restoreTimer = setTimeout(restore, 4000);
      }
      return;
    }
    stopRestore();
    if (!info) {
      markOffline();
      return;
    }
    if (info.authorized !== true) {
      openAuthPrompt('');
      return;
    }
    applyRole(info);
    connectLive();
  }

  window.addEventListener('online', () => {
    if (restoreState === 'loading') onlineWhileRestoring = true;
    if (restoreState === 'offline') void restore();
  });
  window.addEventListener('offline', () => {
    onlineWhileRestoring = false;
    clearRestoreTimer();
  });

  return { openAuthPrompt, restore, stopRestore };
}
