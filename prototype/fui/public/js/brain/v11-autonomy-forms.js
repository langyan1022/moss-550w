export const SCREEN = '/api/brain/screen-companion';
export const HEARTBEAT = '/api/brain/heartbeat';
export const SLEEP = '/api/brain/sleep-distill';

const BRIEFING_SLUG = 'morning-briefing-0830';
const RULE_KINDS = ['morning_briefing', 'folder_digest', 'calendar_guard', 'hardware_guard', 'custom_skill'];
const SKIP_REASONS = new Set([
  'disabled', 'dnd', 'quiet_hours', 'cooldown', 'muted', 'not_due', 'no_changes',
  'no_events', 'no_alerts', 'hardware_unavailable', 'missing_skill',
]);
const SLEEP_REASONS = new Set([
  'opt_in_required', 'budget_exhausted', 'endpoint_unconfigured', 'endpoint_unreachable',
  'no_turns', 'in_progress',
]);

/** Inline controls for the existing Autonomy panes. */
export function createV11AutonomyForms({ node, label, badge, tr, available, group, action, toggle }) {
  function field(key, control) {
    const wrapper = node('label', 'fui-ctl');
    wrapper.append(label('span', 'fui-label', key), control);
    return wrapper;
  }

  function targetLine(target) {
    const kind = ['local', 'cloud'].includes(target?.kind) ? target.kind : 'unconfigured';
    return node('p', 'moss-card__meta moss-v11-target', [
      tr(`target_${kind}`), target?.model, target?.endpoint,
    ].filter(Boolean).join(' · '));
  }

  function renderScreenSettings(state) {
    const { screen } = state.data;
    if (!screen) return group(state, 'screen', 'screen', [available(screen)]);
    const config = `${SCREEN}/config`;
    const apply = (result) => { state.data.screen = result; };
    const controls = [
      badge(tr(screen.enabled ? 'on' : 'off'), screen.enabled ? 'ok' : 'idle'),
      toggle(state, 'screen', 'screen-toggle', config, screen.enabled, {}, apply),
      badge(tr('screen_exclusions', { count: screen.blocked_apps?.length ?? 0 }), 'idle'),
    ];
    const form = node('form', 'fui-form moss-v11-form');
    form.setAttribute('aria-label', tr('screen'));
    const filters = node('textarea', 'fui-input fui-input--area');
    filters.name = 'blocked_apps';
    filters.rows = 3;
    filters.value = (screen.blocked_apps || []).join('\n');
    const limit = node('input', 'fui-input fui-num');
    Object.assign(limit, { type: 'number', name: 'max_chars', min: 200, max: 1200, step: 1, value: screen.max_chars ?? 680, required: true });
    const remote = node('input');
    Object.assign(remote, { type: 'checkbox', name: 'allow_remote_capture', checked: screen.allow_remote_capture === true });
    const remoteField = node('label', 'fui-check');
    remoteField.append(remote, label('span', 'fui-label', 'screen_allow_remote'));
    form.append(field('screen_filters', filters), field('screen_max_chars', limit), remoteField,
      action(state, 'screen', 'screen-save', 'apply', config, () => ({
        blocked_apps: filters.value.split('\n').map((item) => item.trim()).filter(Boolean),
        max_chars: Number(limit.value),
        allow_remote_capture: remote.checked,
      }), apply, { form }));
    return group(state, 'screen', 'screen', controls, label('p', 'moss-card__meta', 'screen_guard'), targetLine(screen.target), form);
  }

  function ruleForm(state, upsert) {
    const form = node('form', 'fui-form moss-v11-form');
    form.setAttribute('aria-label', tr('heartbeat_add'));
    const name = node('input', 'fui-input');
    Object.assign(name, { name: 'rule_name', required: true, maxLength: 120 });
    const kind = node('select', 'fui-input');
    kind.name = 'kind';
    for (const value of RULE_KINDS) {
      const option = label('option', '', `heartbeat_kind_${value}`);
      option.value = value;
      kind.append(option);
    }
    kind.value = RULE_KINDS[0];
    const schedule = node('input', 'fui-input fui-num');
    Object.assign(schedule, {
      name: 'schedule_expr', value: 'daily:08:30', required: true,
      pattern: 'daily:([01][0-9]|2[0-3]):[0-5][0-9]|interval:[1-9][0-9]{0,8}m',
      title: tr('heartbeat_schedule_help'),
    });
    const skill = node('input', 'fui-input');
    Object.assign(skill, { name: 'skill_slug', maxLength: 64 });
    const skillField = field('heartbeat_skill_slug', skill);
    skillField.hidden = true;
    kind.addEventListener('change', () => {
      skill.required = kind.value === 'custom_skill';
      skillField.hidden = !skill.required;
    });
    form.append(field('heartbeat_name', name), field('heartbeat_kind', kind), field('heartbeat_schedule', schedule), skillField,
      action(state, 'heartbeat', 'heartbeat-create', 'heartbeat_add', `${HEARTBEAT}/rules`, () => ({
        slug: `rule-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
        name: name.value.trim(), kind: kind.value, schedule_expr: schedule.value.trim(),
        ...(kind.value === 'custom_skill' ? { payload: { skill_slug: skill.value.trim() } } : {}),
      }), upsert, { form }));
    return form;
  }

  function ruleTimes(rule) {
    const times = [];
    for (const [key, value] of [['heartbeat_evaluated', rule.last_evaluated_at], ['heartbeat_delivered', rule.last_delivered_at]]) {
      if (!value) continue;
      const item = node('p', 'moss-card__meta', `${tr(key)} `);
      const timer = node('time', 'fui-num', new Date(value).toLocaleString());
      timer.setAttribute('datetime', value);
      item.append(timer);
      times.push(item);
    }
    return times;
  }

  function dryRunResult(result) {
    if (result.triggered) return ['would_trigger'];
    return [SKIP_REASONS.has(result.skipped) ? `heartbeat_skip_${result.skipped}` : 'would_skip'];
  }

  function renderHeartbeatRules(state) {
    const { heartbeat } = state.data;
    if (!heartbeat) return group(state, 'heartbeat', 'heartbeat', [available(heartbeat)]);
    const rules = heartbeat.rules || [];
    const upsert = ({ rule }) => {
      const present = rules.some((item) => item.id === rule.id);
      heartbeat.rules = present ? rules.map((item) => item.id === rule.id ? rule : item) : [...rules, rule];
    };
    const controls = rules.some((rule) => rule.slug === BRIEFING_SLUG) ? [] : [
      action(state, 'heartbeat', 'heartbeat-preset', 'heartbeat_preset', `${HEARTBEAT}/rules`, {
        slug: BRIEFING_SLUG, name: tr('heartbeat_preset_name'), kind: 'morning_briefing', schedule_expr: 'daily:08:30',
      }, upsert),
    ];
    const list = node('ul', 'moss-modal-list');
    for (const rule of rules) {
      const row = node('li', 'moss-modal-row');
      const main = node('div', 'moss-modal-row__main');
      const path = `${HEARTBEAT}/rules/${encodeURIComponent(rule.id)}`;
      main.append(node('p', 'moss-modal-row__text', rule.name), node('p', 'moss-card__meta fui-num', rule.schedule_expr), ...ruleTimes(rule));
      row.append(main,
        toggle(state, 'heartbeat', 'heartbeat-toggle', `${HEARTBEAT}/rules`, rule.enabled, { id: rule.id }, upsert, rule.id),
        action(state, 'heartbeat', 'heartbeat-run', 'dry_run', `${path}/run`, { dry_run: true }, dryRunResult, { id: rule.id }),
        action(state, 'heartbeat', 'heartbeat-remove', 'heartbeat_remove', path, null, () => {
          heartbeat.rules = rules.filter((item) => item.id !== rule.id);
        }, { id: rule.id, method: 'DELETE' }));
      list.append(row);
    }
    if (!rules.length) list.append(label('li', 'moss-card__meta', 'heartbeat_empty'));
    return group(state, 'heartbeat', 'heartbeat', controls, list, ruleForm(state, upsert));
  }

  function renderDistillation(state) {
    const { sleep } = state.data;
    const controls = sleep ? [
      badge(tr(sleep.enabled ? 'on' : 'off'), sleep.enabled ? 'ok' : 'idle'),
      toggle(state, 'distill', 'sleep-toggle', `${SLEEP}/config`, sleep.enabled, {}, (result) => { state.data.sleep = result; }),
    ] : [available(sleep)];
    controls.push(action(state, 'distill', 'distill', 'distill', '/api/brain/consolidate', { llm_distill: true }, (result) => {
      const resultSummary = result.consolidation?.sleep_llm;
      if (!resultSummary || resultSummary.ok === false) return ['failed'];
      const { skipped } = resultSummary;
      if (SLEEP_REASONS.has(skipped)) return [`sleep_skip_${skipped}`];
      if (skipped) return [skipped === 'no_llm' ? 'unavailable' : 'distill_skipped'];
      return ['distill_result', { facts: resultSummary.facts_added, rules: resultSummary.lessons_added, conflicts: resultSummary.conflicts_found }];
    }));
    return group(state, 'distill', 'sleep_title', controls, ...(sleep ? [targetLine(sleep.target)] : []));
  }

  return { renderScreenSettings, renderHeartbeatRules, renderDistillation };
}
