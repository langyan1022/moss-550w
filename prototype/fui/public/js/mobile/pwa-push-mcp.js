/**
 * MOSS 550W Mobile PWA/Push, Proactive Alert Banner, MCP Rack & Turn Extras.
 * Pure factory-injected DOM & callbacks — zero bare DOM ID/selector lookups.
 */

export function _urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replaceAll('-', '+').replaceAll('_', '/');
  const rawData = atob(base64);
  const out = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; i++) out[i] = rawData.charCodeAt(i);
  return out;
}

export function buildExtrasHtml(turn) {
  const tags = [];
  if (turn?.weather?.condition) {
    const city = turn.weather.city || turn.weather.location || '';
    const tempVal = turn.weather.temperature ?? turn.weather.temp_c;
    const rangeVal = (turn.weather.temperature_min != null && turn.weather.temperature_max != null)
      ? `${turn.weather.temperature_min}~${turn.weather.temperature_max}°C` : '';
    const tmp = tempVal != null ? `${tempVal}°C` : rangeVal;
    tags.push(`WX · ${city} ${turn.weather.condition} ${tmp}`.trim());
  }
  const docLabel = turn?.document?.title || turn?.document?.filename || turn?.document?.name || turn?.file?.filename;
  if (docLabel) tags.push(`DOC · ${docLabel}`);
  if (Array.isArray(turn?.local_overview) && turn.local_overview.length) tags.push(`HOST · ${turn.local_overview.length} ITEMS`);
  if (turn?.media?.selected?.kind === 'video') tags.push(`VID · ${turn.media.selected.title || turn.media.selected.media_id}`);
  if (Array.isArray(turn?.images) && turn.images.length) tags.push(`IMG · ${turn.images.length}`);
  if (turn?.receipt?.filename) tags.push(`DRAFT · ${turn.receipt.filename}`);
  if (turn?.desktop_confirmation?.action) tags.push(`EXEC · ${turn.desktop_confirmation.action}`);
  return tags;
}

function mkNode(doc, tag, props = {}) {
  return Object.assign(doc.createElement(tag), props);
}

function buildElicitField(doc, key, spec, isReq, disabled) {
  const s = spec && typeof spec === 'object' ? spec : {};
  const wrap = mkNode(doc, 'label');
  wrap.style.cssText = s.type === 'boolean' ? 'display:flex;align-items:center;gap:6px' : 'display:grid;gap:3px';
  const lbl = mkNode(doc, 'span', { className: 'fui-label', textContent: s.title || key });
  let ctrl;
  if (Array.isArray(s.enum) && s.enum.length) {
    ctrl = mkNode(doc, 'select', { className: 'm-select', required: isReq });
    if (!isReq) {
      ctrl.append(mkNode(doc, 'option', { value: '', textContent: '— 可选留空 —', selected: s.default === undefined }));
    }
    for (const optVal of s.enum) {
      ctrl.append(mkNode(doc, 'option', {
        value: String(optVal), textContent: String(optVal),
        selected: s.default !== undefined && String(s.default) === String(optVal),
      }));
    }
    wrap.append(lbl, ctrl);
  } else if (s.type === 'boolean') {
    ctrl = mkNode(doc, 'input', { type: 'checkbox', checked: Boolean(s.default) });
    wrap.append(ctrl, lbl);
  } else {
    const inputType = s.type === 'number' || s.type === 'integer'
      ? 'number' : (/secret|token|password|key/i.test(key) ? 'password' : 'text');
    ctrl = mkNode(doc, 'input', {
      className: 'm-input', type: inputType, required: isReq,
      ...(s.type === 'number' ? { step: 'any' } : s.type === 'integer' ? { step: '1' } : {}),
      ...(s.default !== undefined ? { value: String(s.default) } : {}),
    });
    wrap.append(lbl, ctrl);
  }
  ctrl.disabled = disabled;
  return { wrap, fieldRef: { key, spec: s, ctrl, required: isReq } };
}

function collectElicitContent(fieldRefs, onFlashError) {
  const content = {};
  for (const { key, spec, ctrl, required } of fieldRefs) {
    if (Array.isArray(spec.enum) && spec.enum.length) {
      const rawSel = String(ctrl.value ?? '');
      if (rawSel === '' && !required) continue;
      const matchedEnum = spec.enum.find((v) => String(v) === rawSel);
      content[key] = matchedEnum !== undefined ? matchedEnum : rawSel;
    } else if (spec.type === 'boolean') {
      content[key] = Boolean(ctrl.checked);
    } else if (spec.type === 'integer' || spec.type === 'number') {
      const raw = String(ctrl.value ?? '').trim();
      if (!raw) {
        if (!required) continue;
        onFlashError?.(`${spec.title || key} 不能为空`);
        return null;
      }
      const parsed = spec.type === 'integer' ? Number.parseInt(raw, 10) : Number(raw);
      if (!Number.isFinite(parsed) || (spec.type === 'integer' && !Number.isInteger(Number(raw)))) {
        onFlashError?.(`${spec.title || key} 须为数字`);
        return null;
      }
      content[key] = parsed;
    } else {
      const strVal = String(ctrl.value ?? '');
      if (strVal === '' && !required) continue;
      content[key] = strVal;
    }
  }
  return content;
}

export function createMobilePwaPushMcp({
  alertBanner, alertBadge, alertTitle, alertBody, alertDismiss,
  mcpRack, pushBtn, postJson, onFlashError, getIsAdmin,
} = {}) {
  let activeAlertId = null;
  let swRegistration = null;
  let pushOwner = '';
  let boundPushOwner = '';
  let pushQueue = Promise.resolve();
  let pushBinding = Promise.resolve();

  function showMobileAlert(al) {
    if (!alertBanner || !al || al.dismissed) return;
    activeAlertId = al.id ?? null;
    alertBanner.hidden = false;
    alertBanner.dataset.state = al.level || 'info';
    if (alertBadge) alertBadge.textContent = String(al.badge || al.level || 'pulse').toUpperCase();
    if (alertTitle) alertTitle.textContent = al.title || '主动感知提醒';
    if (alertBody) alertBody.textContent = al.body || '';
  }

  function clearAlert() {
    activeAlertId = null;
    if (alertBanner) alertBanner.hidden = true;
  }

  function dismissActiveAlert(accepted) {
    const curId = activeAlertId;
    clearAlert();
    if (curId) {
      void postJson?.(`/api/proactive/alerts/${encodeURIComponent(curId)}/dismiss`, { accepted });
    }
  }

  alertBanner?.addEventListener('click', (ev) => {
    if (ev.target !== alertDismiss && activeAlertId) dismissActiveAlert(true);
  });
  alertDismiss?.addEventListener('click', () => dismissActiveAlert(false));

  function setPushBtnState(pressed) {
    if (!pushBtn) return;
    pushBtn.setAttribute('aria-pressed', String(pressed));
    pushBtn.textContent = pressed ? '推送 开' : '推送';
  }

  function queuePush(work) {
    pushQueue = pushQueue.then(work).catch((err) => onFlashError?.(err?.message || 'PUSH ERR'));
    return pushQueue;
  }

  function savePushSubscription(sub, owner, rebind) {
    return fetch('/api/push/subscribe', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subscription: sub.toJSON(), owner_code: owner, rebind }),
    });
  }

  function bindPushOwner(owner) {
    pushOwner = owner;
    pushBinding = pushBinding.then(async () => {
      if (!('serviceWorker' in navigator) || !window.isSecureContext) return;
      const state = await caches.open('moss-push-session-v1');
      if (owner) await state.put('/moss-push-owner', new Response(owner));
      else await state.delete('/moss-push-owner');
      const registration = swRegistration ?? await navigator.serviceWorker.getRegistration('/');
      const notifications = await registration?.getNotifications?.() || [];
      for (const notification of notifications) {
        if (!owner || (notification.data?.owner_code && notification.data.owner_code !== owner)) notification.close();
      }
    }).catch((err) => onFlashError?.(err?.message || 'PUSH ERR'));
    return pushBinding;
  }

  function clearPushSession() {
    boundPushOwner = '';
    clearAlert();
    if (pushBtn) pushBtn.hidden = true;
    setPushBtnState(false);
    return bindPushOwner('');
  }

  function initMobilePwaAndPush(owner) {
    if (!owner || !('serviceWorker' in navigator)) return;
    const binding = bindPushOwner(owner);
    return queuePush(async () => {
      if (owner !== pushOwner) return;
      swRegistration ??= await navigator.serviceWorker.register('/sw.js', { scope: '/' });
      if (!pushBtn || !('PushManager' in window) || !window.isSecureContext) return;
      await binding;
      if (owner !== pushOwner) return;
      const existing = await swRegistration.pushManager.getSubscription();
      if (owner !== pushOwner) return;
      const bound = existing && (boundPushOwner === owner || (await savePushSubscription(existing, owner, true)).ok);
      if (owner !== pushOwner) return;
      boundPushOwner = bound ? owner : '';
      pushBtn.hidden = false;
      setPushBtnState(Boolean(bound));
    });
  }

  pushBtn?.addEventListener('click', () => {
    const owner = pushOwner;
    if (!owner || !swRegistration?.pushManager || pushBtn.disabled) return;
    pushBtn.disabled = true;
    void queuePush(async () => {
      if (owner !== pushOwner) return;
      const existing = await swRegistration.pushManager.getSubscription();
      if (existing && boundPushOwner === owner) {
        const removed = await fetch('/api/push/unsubscribe', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ endpoint: existing.endpoint, owner_code: owner }),
        });
        if (!removed.ok || owner !== pushOwner) return;
        await existing.unsubscribe();
        boundPushOwner = '';
        setPushBtnState(false);
        return;
      }
      const perm = typeof Notification !== 'undefined' ? await Notification.requestPermission() : 'denied';
      if (owner !== pushOwner) return;
      if (perm !== 'granted') { onFlashError?.('PUSH DENY'); return; }
      const keyRes = await fetch('/api/push/vapid-key', { cache: 'no-store' });
      const keyData = await keyRes.json().catch(() => ({}));
      if (!keyRes.ok || !keyData?.publicKey) { onFlashError?.(keyData?.error || `HTTP ${keyRes.status}`); return; }
      if (keyData.owner_code !== owner || owner !== pushOwner) return;
      const sub = existing || await swRegistration.pushManager.subscribe({
        userVisibleOnly: true, applicationServerKey: _urlBase64ToUint8Array(keyData.publicKey),
      });
      if (owner !== pushOwner) return;
      const saveRes = await savePushSubscription(sub, owner, Boolean(existing));
      if (owner !== pushOwner) return;
      if (saveRes.ok) {
        boundPushOwner = owner;
        setPushBtnState(true);
      } else {
        const errData = await saveRes.json().catch(() => ({}));
        if (!existing) await sub.unsubscribe().catch(() => {});
        onFlashError?.(errData?.error || `PUSH ${saveRes.status}`);
      }
    }).finally(() => {
      pushBtn.disabled = false;
    });
  });

  function renderMobileMcpRack(items, tasks = []) {
    if (!mcpRack) return;
    const doc = mcpRack.ownerDocument || document, admin = Boolean(getIsAdmin?.());
    const list = Array.isArray(items) ? items : [];
    const runningTasks = (Array.isArray(tasks) ? tasks : []).filter((tk) => tk?.status === 'running');
    if (!list.length && !runningTasks.length) { mcpRack.hidden = true; mcpRack.replaceChildren(); return; }
    mcpRack.hidden = false;
    const activeIds = new Set(list.map((it) => it.id)), activeTaskIds = new Set(runningTasks.map((tk) => tk.id));
    for (const child of [...mcpRack.children]) {
      if ((child.dataset.mcpTaskId && !activeTaskIds.has(child.dataset.mcpTaskId))
        || (child.dataset.elicitId && !activeIds.has(child.dataset.elicitId))) child.remove();
    }
    for (const tk of runningTasks) {
      if (!tk.id) continue;
      let card = mcpRack.querySelector(`[data-mcp-task-id="${CSS.escape(tk.id)}"]`);
      const pct = tk.total ? Math.max(0, Math.min(100, Math.round((Number(tk.progress || 0) / Math.max(1e-6, Number(tk.total))) * 100))) : 35;
      if (!card) {
        card = mkNode(doc, 'div', { className: 'm-elicit-card' });
        card.dataset.kind = 'task'; card.dataset.mcpTaskId = tk.id;
        card.innerHTML = '<div style="display:flex;justify-content:space-between;gap:6px"><strong class="m-mcp-title"></strong><span class="fui-badge" data-state="info">MCP</span></div>'
          + '<div class="m-mcp-bar"><div class="m-mcp-bar__fill"></div></div><span class="fui-num m-mcp-meta"></span>';
        mcpRack.prepend(card);
      }
      const tEl = card.querySelector('.m-mcp-title'), fEl = card.querySelector('.m-mcp-bar__fill'), mEl = card.querySelector('.m-mcp-meta');
      if (tEl) tEl.textContent = `${tk.server || 'MCP'} · ${tk.tool || ''}`;
      if (fEl) fEl.style.width = `${pct}%`;
      if (mEl) mEl.textContent = tk.message || `${pct}%`;
    }
    const rendered = new Set([...mcpRack.children].map((c) => c.dataset.elicitId).filter(Boolean));
    for (const item of list) {
      if (!item?.id || rendered.has(item.id)) continue;
      const card = mkNode(doc, 'form', { className: 'm-elicit-card' });
      card.dataset.elicitId = item.id;
      const head = mkNode(doc, 'div');
      head.style.cssText = 'display:flex;justify-content:space-between;gap:6px;align-items:center';
      const badge = mkNode(doc, 'span', { className: 'fui-badge', textContent: 'ELICIT' });
      badge.dataset.state = 'warn';
      head.append(mkNode(doc, 'strong', { textContent: `${item.server || 'MCP'} (${String(item.mode || 'form').toUpperCase()})` }), badge);
      const msg = mkNode(doc, 'p', { textContent: item.message || '' });
      msg.style.margin = '0';
      card.append(head, msg);
      const fieldRefs = [], props = item.schema?.properties;
      if (item.mode !== 'url' && props && typeof props === 'object') {
        const reqSet = new Set(Array.isArray(item.schema.required) ? item.schema.required : []);
        const formGrid = mkNode(doc, 'div', { className: 'm-elicit-form' });
        for (const [key, spec] of Object.entries(props)) {
          const { wrap, fieldRef } = buildElicitField(doc, key, spec, reqSet.has(key), !admin);
          formGrid.append(wrap); fieldRefs.push(fieldRef);
        }
        card.append(formGrid);
      }
      if (item.mode === 'url' && typeof item.url === 'string' && /^https?:\/\//i.test(item.url)) {
        card.append(mkNode(doc, 'a', {
          className: 'fui-btn fui-btn--primary', href: item.url, target: '_blank', rel: 'noopener noreferrer', textContent: '打开授权页',
        }));
      }
      const actions = mkNode(doc, 'div', { className: 'm-elicit-actions' });
      if (!admin) {
        actions.append(mkNode(doc, 'span', { className: 'fui-label', textContent: '仅 CS 管理员可确认此交互' }));
      } else {
        const setDisabled = (flag) => { for (const b of actions.querySelectorAll('button')) b.disabled = flag; };
        const sendDecision = async (action) => {
          setDisabled(true);
          const content = action === 'accept' ? collectElicitContent(fieldRefs, onFlashError) : {};
          if (content === null) { setDisabled(false); return; }
          const ok = await postJson?.(`/api/mcp/elicitations/${encodeURIComponent(item.id)}`, action === 'accept' ? { action, content } : { action });
          if (ok) { card.remove(); if (!mcpRack.children.length) mcpRack.hidden = true; }
          else setDisabled(false);
        };
        const okBtn = mkNode(doc, 'button', { type: 'submit', className: 'fui-btn fui-btn--primary', textContent: '确认' });
        const decBtn = mkNode(doc, 'button', { type: 'button', className: 'fui-btn', textContent: '拒绝' });
        decBtn.addEventListener('click', () => void sendDecision('decline'));
        card.addEventListener('submit', (ev) => { ev.preventDefault(); void sendDecision('accept'); });
        actions.append(okBtn, decBtn);
      }
      card.append(actions);
      mcpRack.append(card);
    }
  }

  return {
    initMobilePwaAndPush,
    clearPushSession,
    showMobileAlert,
    clearAlert,
    syncDismissedAlerts(ids) {
      if (activeAlertId && Array.isArray(ids) && ids.includes(activeAlertId)) clearAlert();
    },
    hasActiveAlert: () => Boolean(activeAlertId),
    renderMobileMcpRack,
    clearMcpRack() {
      if (mcpRack) { mcpRack.replaceChildren(); mcpRack.hidden = true; }
    },
  };
}
