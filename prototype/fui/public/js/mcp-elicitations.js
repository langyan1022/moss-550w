/**
 * MCP Interactive Elicitation & Running Task Rack Controller.
 * Extracted from app.js to keep desktop orchestration focused and DOM-injected.
 */
import { escapeHtml } from './hud/utils.js';
import { t } from './i18n.js';

export function createMcpElicitationsController({
  rackEl,
  isVisitor,
  onMarkUnread,
  onAddLog,
}) {
  function clear() {
    if (!rackEl) return;
    rackEl.hidden = true;
    rackEl.replaceChildren();
  }

  function render(items, tasks = []) {
    if (!rackEl) return;
    const list = Array.isArray(items) ? items : [];
    const runningTasks = (Array.isArray(tasks) ? tasks : []).filter((tk) => tk && tk.status === 'running');
    if (!list.length && !runningTasks.length) {
      clear();
      return;
    }
    rackEl.hidden = false;
    if (list.length) onMarkUnread?.();
    const visitor = Boolean(isVisitor?.());
    const activeIds = new Set(list.map((it) => it.id));
    const activeTaskIds = new Set(runningTasks.map((tk) => tk.id));
    for (const child of [...rackEl.children]) {
      if (child.dataset.mcpTaskId && !activeTaskIds.has(child.dataset.mcpTaskId)) child.remove();
      else if (child.dataset.elicitId && !activeIds.has(child.dataset.elicitId)) child.remove();
    }

    for (const tk of runningTasks) {
      if (!tk.id) continue;
      let tCard = rackEl.querySelector(`[data-mcp-task-id="${CSS.escape(tk.id)}"]`);
      const pct = tk.total
        ? Math.max(0, Math.min(100, Math.round((Number(tk.progress || 0) / Math.max(1e-6, Number(tk.total))) * 100)))
        : 35;
      if (!tCard) {
        tCard = document.createElement('div');
        tCard.className = 'moss-card moss-mcp-task-card';
        tCard.dataset.state = 'info';
        tCard.dataset.mcpTaskId = tk.id;
        tCard.innerHTML = `<div class="moss-card__head"><strong class="moss-card__title"></strong><span class="fui-badge" data-state="info">${escapeHtml(t('mcp.task_running'))}</span></div>`
          + '<div class="moss-mcp-bar"><div class="moss-mcp-bar__fill"></div></div>'
          + '<p class="moss-card__meta"></p>';
        rackEl.prepend(tCard);
      }
      const titleEl = tCard.querySelector('.moss-card__title');
      if (titleEl) titleEl.textContent = `${tk.server || 'MCP'} · ${tk.tool || ''}`;
      const fillEl = tCard.querySelector('.moss-mcp-bar__fill');
      if (fillEl) fillEl.style.width = `${pct}%`;
      const metaEl = tCard.querySelector('.moss-card__meta');
      if (metaEl) metaEl.textContent = tk.message || (tk.total ? `${tk.progress}/${tk.total} (${pct}%)` : `${pct}%`);
    }

    const rendered = new Set([...rackEl.children].map((c) => c.dataset.elicitId).filter(Boolean));
    for (const item of list) {
      if (!item?.id || rendered.has(item.id)) continue;
      const card = document.createElement('form');
      card.className = 'moss-card moss-elicit-card';
      card.dataset.state = 'warn';
      card.dataset.elicitId = item.id;

      const head = document.createElement('div');
      head.className = 'moss-card__head';
      const title = document.createElement('strong');
      title.className = 'moss-card__title';
      title.textContent = `${item.server || 'MCP'} (${String(item.mode || 'form').toUpperCase()})`;
      const badge = document.createElement('span');
      badge.className = 'fui-badge';
      badge.dataset.state = 'warn';
      badge.textContent = t('elicit.badge');
      head.append(title, badge);
      card.append(head);

      const msg = document.createElement('p');
      msg.className = 'moss-card__body';
      msg.textContent = item.message || '';
      card.append(msg);

      const fieldRefs = [];
      const props = item.schema?.properties;
      if (item.mode !== 'url' && props && typeof props === 'object') {
        const reqSet = new Set(Array.isArray(item.schema.required) ? item.schema.required : []);
        const formGrid = document.createElement('div');
        formGrid.className = 'moss-elicit-form';
        for (const [key, spec] of Object.entries(props)) {
          const s = spec && typeof spec === 'object' ? spec : {};
          const isReq = reqSet.has(key);
          const wrap = document.createElement('label');
          const isBool = s.type === 'boolean' && !(Array.isArray(s.enum) && s.enum.length);
          wrap.className = isBool ? 'moss-check' : 'moss-field';
          const lbl = document.createElement('span');
          lbl.className = 'fui-label';
          lbl.textContent = s.title || key;
          let ctrl;
          if (Array.isArray(s.enum) && s.enum.length) {
            ctrl = document.createElement('select');
            ctrl.className = 'fui-dialog__input';
            if (!isReq) {
              const blankOpt = document.createElement('option');
              blankOpt.value = '';
              blankOpt.textContent = '— 可选留空 —';
              if (s.default === undefined) blankOpt.selected = true;
              ctrl.append(blankOpt);
            }
            for (const optVal of s.enum) {
              const opt = document.createElement('option');
              opt.value = String(optVal);
              opt.textContent = String(optVal);
              if (s.default !== undefined && String(s.default) === String(optVal)) opt.selected = true;
              ctrl.append(opt);
            }
            ctrl.required = isReq;
            wrap.append(lbl, ctrl);
          } else if (s.type === 'boolean') {
            ctrl = document.createElement('input');
            ctrl.type = 'checkbox';
            ctrl.checked = Boolean(s.default);
            wrap.append(ctrl, lbl);
          } else {
            ctrl = document.createElement('input');
            ctrl.className = 'fui-dialog__input';
            ctrl.type = s.type === 'number' || s.type === 'integer'
              ? 'number'
              : /secret|token|password|key/i.test(key) ? 'password' : 'text';
            if (s.type === 'number') ctrl.step = 'any';
            else if (s.type === 'integer') ctrl.step = '1';
            if (s.default !== undefined) ctrl.value = String(s.default);
            if (s.description) ctrl.placeholder = String(s.description);
            ctrl.required = isReq;
            wrap.append(lbl, ctrl);
          }
          ctrl.disabled = visitor;
          formGrid.append(wrap);
          fieldRefs.push({ key, spec: s, ctrl, required: isReq });
        }
        card.append(formGrid);
      }

      if (item.mode === 'url' && typeof item.url === 'string' && /^https?:\/\//i.test(item.url)) {
        const link = document.createElement('a');
        link.className = 'fui-btn fui-btn--primary';
        link.href = item.url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = t('elicit.open_url');
        card.append(link);
      }

      const actions = document.createElement('div');
      actions.className = 'moss-row moss-row--tight moss-elicit-actions';
      if (visitor) {
        const note = document.createElement('span');
        note.className = 'moss-card__meta';
        note.textContent = t('elicit.cs_only');
        actions.append(note);
      } else {
        const sendDecision = async (action) => {
          for (const b of actions.querySelectorAll('button')) b.disabled = true;
          const content = {};
          if (action === 'accept') {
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
                  onAddLog?.({ time: Date.now(), source: 'MCP', text: `${spec.title || key} 不能为空`, level: 'warn' });
                  for (const b of actions.querySelectorAll('button')) b.disabled = false;
                  return;
                }
                const parsed = spec.type === 'integer' ? Number.parseInt(raw, 10) : Number(raw);
                if (!Number.isFinite(parsed) || (spec.type === 'integer' && !Number.isInteger(Number(raw)))) {
                  onAddLog?.({ time: Date.now(), source: 'MCP', text: `${spec.title || key} 须为有效数字`, level: 'warn' });
                  for (const b of actions.querySelectorAll('button')) b.disabled = false;
                  return;
                }
                content[key] = parsed;
              } else {
                const strVal = String(ctrl.value ?? '');
                if (strVal === '' && !required) continue;
                content[key] = strVal;
              }
            }
          }
          try {
            const resp = await fetch(`/api/mcp/elicitations/${encodeURIComponent(item.id)}`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(action === 'accept' ? { action, content } : { action }),
            });
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
            card.remove();
            if (!rackEl.children.length) rackEl.hidden = true;
          } catch (err) {
            onAddLog?.({ time: Date.now(), source: 'MCP', text: `Elicitation failed: ${err.message}`, level: 'warn' });
            for (const b of actions.querySelectorAll('button')) b.disabled = false;
          }
        };
        const okBtn = document.createElement('button');
        okBtn.type = 'submit';
        okBtn.className = 'fui-btn fui-btn--primary';
        okBtn.textContent = t('elicit.accept');
        const decBtn = document.createElement('button');
        decBtn.type = 'button';
        decBtn.className = 'fui-btn';
        decBtn.textContent = t('elicit.decline');
        decBtn.addEventListener('click', () => void sendDecision('decline'));
        const canBtn = document.createElement('button');
        canBtn.type = 'button';
        canBtn.className = 'fui-btn';
        canBtn.textContent = t('elicit.cancel');
        canBtn.addEventListener('click', () => void sendDecision('cancel'));
        card.addEventListener('submit', (ev) => {
          ev.preventDefault();
          void sendDecision('accept');
        });
        actions.append(okBtn, decBtn, canBtn);
      }
      card.append(actions);
      rackEl.append(card);
    }
  }

  return {
    render,
    clear,
  };
}
