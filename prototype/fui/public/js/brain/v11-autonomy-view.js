const SCREEN = '/api/brain/screen-companion';
const HEARTBEAT = '/api/brain/heartbeat';
const BRIDGE = '/api/brain/hermes-bridge';
const MIRROR = '/api/brain/hermes-interop';
const BRIEFING_SLUG = 'morning-briefing-0830';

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
    el.dataset.state = key === 'failed' ? 'warn' : 'idle';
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

  function action(state, scope, name, key, path, body, apply, { id, pressed } = {}) {
    const button = label('button', 'fui-btn', key);
    button.type = 'button';
    button.dataset.action = name;
    if (id != null) button.dataset.ruleId = id;
    if (pressed != null) button.setAttribute('aria-pressed', String(pressed));
    button.disabled = Boolean(state.pending || state.busy);
    button.addEventListener('click', async () => {
      if (!allowed() || state.pending || state.busy || state.box.hidden) return;
      const revision = state.revision;
      state.busy = true;
      state.messages[scope] = ['loading'];
      const output = state.box.querySelector(`[data-status="${scope}"]`);
      output.textContent = tr('loading');
      output.dataset.state = 'idle';
      for (const control of state.box.querySelectorAll('button')) control.disabled = true;
      try {
        const result = await apiJson(path, { method: 'POST', ...(body == null ? {} : { body: JSON.stringify(body) }) });
        if (revision !== state.revision || !allowed()) return;
        if (result?.ok === false) throw new Error('Action failed');
        state.messages[scope] = apply(result) || ['ready'];
      } catch {
        if (revision === state.revision && allowed()) state.messages[scope] = ['failed'];
      } finally {
        if (revision === state.revision) {
          state.busy = false;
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

  function renderScreen(state) {
    const { screen } = state.data;
    const controls = screen ? [
      badge(tr(screen.enabled ? 'on' : 'off'), screen.enabled ? 'ok' : 'idle'),
      toggle(state, 'screen', 'screen-toggle', `${SCREEN}/config`, screen.enabled, {}, (result) => {
        state.data.screen = result;
      }),
      badge(tr('screen_exclusions', { count: screen.blocked_apps?.length ?? 0 }), 'idle'),
    ] : [available(screen)];
    return group(state, 'screen', 'screen', controls, label('p', 'moss-card__meta', 'screen_guard'));
  }

  function renderHeartbeat(state) {
    const { heartbeat } = state.data;
    if (!heartbeat) return group(state, 'heartbeat', 'heartbeat', [available(heartbeat)]);
    const rules = heartbeat.rules || [];
    const controls = rules.some((rule) => rule.slug === BRIEFING_SLUG) ? [] : [
      action(state, 'heartbeat', 'heartbeat-preset', 'heartbeat_preset', `${HEARTBEAT}/rules`, {
        slug: BRIEFING_SLUG, name: tr('heartbeat_preset_name'), kind: 'morning_briefing', schedule_expr: 'daily:08:30',
      }, (result) => { heartbeat.rules = [...rules, result.rule]; }),
    ];
    const list = node('ul', 'moss-modal-list');
    const rows = rules.map((rule) => {
      const row = node('li', 'moss-modal-row');
      const main = node('div', 'moss-modal-row__main');
      main.append(node('p', 'moss-modal-row__text', rule.name), node('p', 'moss-card__meta fui-num', rule.schedule_expr));
      row.append(main, toggle(state, 'heartbeat', 'heartbeat-toggle', `${HEARTBEAT}/rules`, rule.enabled, { id: rule.id },
        (result) => { heartbeat.rules = rules.map((item) => item.id === rule.id ? result.rule : item); }, rule.id),
      action(state, 'heartbeat', 'heartbeat-run', 'dry_run', `${HEARTBEAT}/rules/${encodeURIComponent(rule.id)}/run`,
        { dry_run: true }, (result) => [result.triggered ? 'would_trigger' : 'would_skip'], { id: rule.id }));
      return row;
    });
    list.append(...(rows.length ? rows : [label('li', 'moss-card__meta', 'heartbeat_empty')]));
    return group(state, 'heartbeat', 'heartbeat', controls, list);
  }

  function renderDistill(state) {
    const run = action(state, 'distill', 'distill', 'distill', '/api/brain/consolidate', { llm_distill: true }, (result) => {
      const semantic = result.consolidation?.sleep_llm;
      if (!semantic || semantic.ok === false) return ['failed'];
      if (semantic.skipped) return [semantic.skipped === 'no_llm' ? 'unavailable' : 'distill_skipped'];
      return ['distill_result', { facts: semantic.facts_added, rules: semantic.lessons_added, conflicts: semantic.conflicts_found }];
    });
    const section = node('div', 'moss-row moss-row--tight moss-v11-distill');
    section.append(run, status(state, 'distill'));
    return section;
  }

  function renderPulse(state) {
    state.box.replaceChildren(renderScreen(state), renderHeartbeat(state), renderDistill(state));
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
        row.append(action(state, 'proposals', `hermes-${decision}`, decision, path, null, () => {
          bridge.pending_proposals = bridge.pending_proposals.filter((item) => item.id !== proposal.id);
          if (decision === 'approve') onSkillApproved?.();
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

  mount('pulse', 'brain-v11-pulse-box', '#brain-world-model', { screen: SCREEN, heartbeat: HEARTBEAT }, renderPulse);
  mount('jobs', 'brain-v11-hermes-box', '#brain-skills-list', { bridge: BRIDGE, mirror: MIRROR }, renderJobs);
  return { refresh, reset, refreshI18n: () => Object.values(states).filter(({ box }) => !box.hidden).forEach(draw) };
}
