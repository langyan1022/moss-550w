import { t } from '/js/i18n.js';

export function createMobileAuth({
  doc, authOverlay, authForm, authInput, authErr, authChip, shellEl,
  applyRole, connectLive, closeLive, clearPushSession, markOffline,
}) {
  const authPassword = authForm.elements.namedItem('password');
  const authSubmit = authForm.querySelector('[type="submit"]');
  let authRequiredMode = true;

  function setAuthPasswordRequired(required) {
    authPassword.value = '';
    authPassword.hidden = authPassword.disabled = !required;
    if (required) authPassword.focus();
  }

  function openAuthPrompt(msg, { switchMode = false } = {}) {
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
    try {
      const r = await fetch('/api/auth/status', { cache: 'no-store' });
      if (r.status === 401 || r.status === 403) {
        openAuthPrompt('');
        return false;
      }
      if (r.ok) {
        const info = await r.json();
        if (info.authorized !== true) {
          openAuthPrompt('');
          return false;
        }
        applyRole(info);
        return true;
      }
    } catch { /* report offline below */ }
    markOffline();
    return false;
  }

  return { openAuthPrompt, restore };
}
