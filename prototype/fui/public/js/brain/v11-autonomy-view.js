import { HEARTBEAT, SCREEN, SLEEP, createV11AutonomyForms } from './v11-autonomy-forms.js';

const BRIDGE = '/api/brain/hermes-bridge';
const MIRROR = '/api/brain/hermes-interop';

export function createV11AutonomyView({ root, apiJson, isAdmin, t, onSkillApproved }) {
  const states = {};
  const allowed = () => isAdmin?.() === true;
  const tr = (key, params) => t(`brain.v11_${key}`, params);

  function node(tag, className, text) {
    const element = root.ownerDocument.createElement(tag);
    if (className) element.className = className;
    if (text != null) element.textContent = text;
    return element;
  }

  function mount(tab, id, anchor, endpoints, render) {
    const pane = root?.querySelector(`[data-brain-pane="${tab}"]`);
    if (!pane) return;
    const box = node('section', 'moss-stack moss-brain-autonomy');
    box.id = id;
    box.dataset.csOnly = 'true';
    box.hidden = true;
    const preceding = pane.querySelector(anchor);
    if (preceding) preceding.after(box);
    else pane.append(box);
    states[tab] = { box, endpoints, render, data: {}, messages: {}, revision: 0 };
  }

  function label(tag, className, key) {
    const el = node(tag, className, tr(key));
    el.dataset.i18n = `brain.v11_${key}`;
    return el;
  }

  function badge(text, state) {
    const el = node('span', 'fui-badge', text);
    el.dataset.state = state;
    return el;
  }

  function status(state, scope) {
    const [key, params] = state.messages[scope] || [];
    const el = node('p', 'moss-card__meta moss-v11-status', key ? tr(key, params) : '');
    el.dataset.status = scope;
    el.dataset.state = ['failed', 'mirror_error'].includes(key) ? 'warn' : 'idle';
    el.tabIndex = -1;
    el.setAttribute('role', 'status');
    return el;
  }

  function group(state, scope, title, controls, ...content) {
    const section = node('div', 'moss-brain-subblock');
    const row = node('div', 'moss-row moss-row--tight');
    row.append(label('h3', 'fui-label', title), ...controls);
    section.append(row, ...content, status(state, scope));
    return section;
  }

  function action(state, scope, name, key, path, body, apply, { id, pressed, method = 'POST', form } = {}) {
    const button = label('button', 'fui-btn', key);
    button.type = form ? 'submit' : 'button';
    button.dataset.action = name;
    if (id != null) button.dataset.ruleId = id;
    if (pressed != null) button.setAttribute('aria-pressed', String(pressed));
    button.disabled = Boolean(state.pending || state.busy);
    (form || button).addEventListener(form ? 'submit' : 'click', async (event) => {
      event.preventDefault();
      if (!allowed() || state.pending || state.busy || state.box.hidden ||
          ![...state.box.querySelectorAll('button')].includes(button)) return;
      const revision = state.revision;
      state.busy = true;
      state.messages[scope] = ['loading'];
      const output = state.box.querySelector(`[data-status="${scope}"]`);
      output.textContent = tr('loading');
      output.dataset.state = 'idle';
      const controls = [...state.box.querySelectorAll('button')].filter((control) => !control.disabled);
      for (const control of controls) control.disabled = true;
      let failed = false;
      try {
        const payload = typeof body === 'function' ? body() : body;
        const result = await apiJson(path, { method, ...(payload == null ? {} : { body: JSON.stringify(payload) }) });
        if (revision !== state.revision || !allowed()) return;
        if (result?.ok === false) throw new Error('Action failed');
        state.messages[scope] = apply(result) || ['ready'];
      } catch {
        failed = true;
        if (revision === state.revision && allowed()) state.messages[scope] = ['failed'];
      } finally {
        if (revision === state.revision) {
          state.busy = false;
          if (form && failed && allowed()) {
            output.textContent = tr('failed');
            output.dataset.state = 'warn';
            for (const control of controls) control.disabled = false;
          } else {
            const { activeElement, body: pageBody } = root.ownerDocument;
            const restoreFocus = root.open && (activeElement === button || activeElement === pageBody);
            draw(state);
            if (restoreFocus && !state.box.hidden) {
              const replacement = [...state.box.querySelectorAll('button')].find((el) =>
                el.dataset.action === name && el.dataset.ruleId === button.dataset.ruleId);
              (replacement || state.box.querySelector(`[data-status="${scope}"]`))?.focus();
            }
          }
        }
      }
    });
    return button;
  }

  function available(data) {
    return badge(tr(data === undefined ? 'loading' : 'unavailable'), 'idle');
  }

  function toggle(state, scope, name, path, enabled, fields, apply, id) {
    return action(state, scope, name, enabled ? 'disable' : 'enable', path,
      { ...fields, enabled: !enabled }, apply, { id, pressed: enabled });
  }

  const forms = createV11AutonomyForms({ node, label, badge, tr, available, group, action, toggle });

  function renderPulse(state) {
    state.box.replaceChildren(forms.renderScreenSettings(state), forms.renderHeartbeatRules(state), forms.renderDistillation(state));
  }

  function renderProposals(state, bridge) {
    if (!bridge) return group(state, 'proposals', 'proposals', [available(bridge)]);
    const list = node('ul', 'moss-modal-list');
    for (const proposal of bridge.pending_proposals || []) {
      const row = node('li', 'moss-modal-row');
      const detail = node('details', 'moss-modal-row__main');
      detail.append(node('summary', 'moss-modal-row__text', proposal.name),
        node('p', 'moss-card__meta', proposal.description), node('pre', 'moss-v11-skill-doc', proposal.markdown));
      row.append(detail);
      for (const decision of ['approve', 'reject']) {
        const path = `${BRIDGE}/proposals/${encodeURIComponent(proposal.id)}/${decision}`;
        row.append(action(state, 'proposals', `hermes-${decision}`, decision, path, null, (result) => {
          bridge.pending_proposals = bridge.pending_proposals.filter((item) => item.id !== proposal.id);
          if (decision === 'approve') onSkillApproved?.();
          if (result?.mirror_error) return ['mirror_error', { detail: result.mirror_error }];
        }, { id: proposal.id }));
      }
      list.append(row);
    }
    if (!bridge.pending_proposals?.length) list.append(label('li', 'moss-card__meta', 'proposals_empty'));
    return group(state, 'proposals', 'proposals', [], list);
  }

  function renderJobs(state) {
    const { bridge, mirror } = state.data;
    const controls = bridge ? [
      badge(tr(bridge.enabled ? 'on' : 'off'), bridge.enabled ? 'ok' : 'idle'),
      badge(tr(bridge.write_approval_required ? 'review_required' : 'review_auto'), 'idle'),
      node('span', 'moss-card__meta', bridge.model),
    ] : [available(bridge)];
    controls.push(action(state, 'probe', 'hermes-probe', 'probe', `${BRIDGE}/probe`, null,
      (result) => result.reachable ? ['reachable', { ms: result.latency_ms }] : ['unreachable']));
    const mirrorRow = node('div', 'moss-row moss-row--tight');
    mirrorRow.append(mirror ? badge(tr('mirror_status', {
      files: mirror.files?.length ?? 0, skills: mirror.skill_count ?? 0,
    }), 'idle') : available(mirror), action(state, 'mirror', 'hermes-sync', 'sync', `${MIRROR}/sync`, null, (result) => {
      state.data.mirror = { ...result.memory, skill_count: result.skills?.skill_count };
    }));
    state.box.replaceChildren(group(state, 'probe', 'hermes', controls, mirrorRow, status(state, 'mirror')),
      renderProposals(state, bridge));
  }

  function draw(state) {
    state.box.hidden = !allowed();
    if (!state.box.hidden) state.render(state);
  }

  async function refresh(tab) {
    if (!allowed()) { reset(); return; }
    const state = states[tab];
    if (!state || state.pending || state.busy) return;
    const revision = state.revision;
    state.pending = true;
    draw(state);
    try {
      await Promise.all(Object.entries(state.endpoints).map(async ([key, path]) => {
        let payload = null;
        try {
          if (allowed()) payload = await apiJson(path);
        } catch { /* unavailable status is rendered for this endpoint */ }
        if (revision === state.revision && allowed()) state.data[key] = payload;
      }));
    } finally {
      if (revision === state.revision) {
        state.pending = false;
        draw(state);
      }
    }
  }

  function reset() {
    for (const state of Object.values(states)) {
      state.revision += 1;
      state.pending = state.busy = false;
      state.data = {};
      state.messages = {};
      state.box.hidden = true;
      state.box.replaceChildren();
    }
  }

  mount('pulse', 'brain-v11-pulse-box', '#brain-world-model', { screen: SCREEN, heartbeat: HEARTBEAT, sleep: SLEEP }, renderPulse);
  mount('jobs', 'brain-v11-hermes-box', '#brain-skills-list', { bridge: BRIDGE, mirror: MIRROR }, renderJobs);
  return { refresh, reset, refreshI18n: () => Object.values(states).filter(({ box }) => !box.hidden).forEach(draw) };
}
