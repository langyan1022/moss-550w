"""Offline regression checks for v11.6 architectural and inline FUI contracts."""

from __future__ import annotations

import ast
import importlib
from pathlib import Path
import subprocess
import unittest

from cpu_tts_router import vram_routing_snapshot
from gate_static_audit import FILE_LINE_LIMITS, LEAF_NO_BRAIN_MODULES


ROOT = Path(__file__).resolve().parent
JS = "fui/public/js"
LEAVES = {"core_history_utils.py": 240, "voice_probe_utils.py": 230, "media_query_norm.py": 160}
RE_EXPORTS = {
    ("core_state_mixin", "core_history_utils"): (
        "HISTORY_FOLLOWUP", "HISTORY_OMISSION", "history_excerpt", "summarize_omitted_turns",
        "memory_instructions", "memory_versions", "valid_memory_versions",
    ),
    ("voice_backends", "voice_probe_utils"): ("get_smart_turn_status", "validate_streaming_tts_url"),
    ("media_intent_parser", "media_query_norm"): (
        "BILI_SITE_RE", "BILI_VERBS", "DISCOURSE_LEADIN", "FILTER", "KINDS", "NEGATION",
        "NUMBER", "ORDINAL", "QUESTION", "SUBTITLE_SEARCH", "TRACK_LABEL", "audio_reference",
        "cue_list", "ordinal_number", "reference_position", "same_media_choice", "selection_intent",
        "subtitle_query", "track_label",
    ),
}

NODE_TESTS = r"""
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createStageAudioViz } from './fui/public/js/stage-audio-viz.js';
import { createSettingsVoicePanel } from './fui/public/js/settings-voice-panel.js';
import { createV11AutonomyView } from './fui/public/js/brain/v11-autonomy-view.js';
import { MESSAGES, missingKeys, setLocale, t } from './fui/public/js/i18n.js';

const settle = () => new Promise(setImmediate);

function frameClock() {
  const win = new EventTarget(), queue = new Map();
  let now = 100, handle = 0;
  win.performance = { now: () => now };
  win.requestAnimationFrame = (fn) => { queue.set(++handle, fn); return handle; };
  win.cancelAnimationFrame = (id) => queue.delete(id);
  return {
    win, queue,
    step() {
      now += 70;
      for (const [id, fn] of [...queue]) if (queue.delete(id)) fn(now);
    },
  };
}

test('stage audio draws the three styles and releases its animation and media tap', () => {
  const clock = frameClock();
  const { win, queue } = clock;
  const doc = Object.assign(new EventTarget(), { hidden: false });
  const reduced = Object.assign(new EventTarget(), { matches: false });
  globalThis.window = win;
  globalThis.getComputedStyle = () => ({ getPropertyValue: () => '' });
  let fills = 0, strokes = 0, disconnects = 0, closed = 0, observed = 0, frames = 0;
  const ctx = new Proxy({
    stroke() { strokes++; },
    fillRect() { fills++; },
    createLinearGradient: () => ({ addColorStop() {} }),
  }, { get: (obj, key) => obj[key] ?? (() => {}) });
  const canvas = { id: 'stage-orbit', getContext: () => ctx, getBoundingClientRect: () => ({ width: 300, height: 80 }) };
  const label = {};
  win.ResizeObserver = class {
    observe(node) { assert.equal(node, canvas); observed++; }
    disconnect() { observed--; }
  };
  win.AudioContext = class {
    sampleRate = 48000;
    state = 'running';
    createAnalyser() {
      return {
        frequencyBinCount: 256, connect() {},
        getByteFrequencyData(data) { data.fill(170); }, getFloatTimeDomainData(data) { data.fill(0.1); },
      };
    }
    createMediaElementSource() { return { connect() {}, disconnect() { disconnects++; } }; }
    async close() { closed++; }
  };
  const signals = [];
  let frozen = false;
  const viz = createStageAudioViz({
    canvas, label, reduced, doc, win, isFrozen: () => frozen,
    onLensSignal: (phase, frame) => signals.push([phase, frame]),
  });
  assert.equal(observed, 1);
  viz.setAudioStyle('orbit');
  assert.ok(strokes > 0);
  fills = 0;
  viz.setAudioStyle('spectrum');
  const spectrumFills = fills;
  assert.ok(spectrumFills > 0);
  fills = 0;
  viz.setAudioStyle('bars');
  assert.ok(fills > 0 && fills !== spectrumFills);
  assert.equal(viz.getAudioStyle(), 'bars');

  frozen = true;
  viz.refreshLabel();
  viz.sync();
  assert.equal(label.textContent, 'stage.orbit_frozen');
  assert.equal(queue.size, 0);
  frozen = false;
  for (const event of ['focus', 'moss-window-restored', 'pageshow']) {
    doc.hidden = true;
    doc.dispatchEvent(new Event('visibilitychange'));
    assert.equal(queue.size, 0);
    const before = fills;
    clock.step();
    assert.equal(fills, before);
    doc.hidden = false;
    win.dispatchEvent(new Event(event));
    assert.equal(queue.size, 1);
    clock.step();
    assert.ok(fills > before);
  }
  reduced.matches = true;
  reduced.dispatchEvent(new Event('change'));
  assert.equal(queue.size, 0);
  reduced.matches = false;
  reduced.dispatchEvent(new Event('change'));

  const media = { currentSrc: 'blob:fixture', paused: false, ended: false, volume: 1 };
  viz.attachMediaElement(media, (frame) => { assert.equal(frame.freq[0], 170); frames++; });
  assert.equal(label.textContent, 'stage.orbit_media');
  assert.ok(viz.hasAudioSignal());
  assert.equal(signals.at(-1)[0], 'speaking');
  clock.step();
  assert.equal(frames, 2);
  viz.destroy();
  for (const event of ['focus', 'pageshow', 'moss-window-restored']) win.dispatchEvent(new Event(event));
  doc.dispatchEvent(new Event('visibilitychange'));
  assert.equal(queue.size, 0);
  assert.equal(disconnects, 1);
  assert.equal(closed, 1);
  assert.equal(observed, 0);
});

class ElementStub extends EventTarget {
  dataset = {};
  hidden = true;
  innerHTML = '';
  children = [];
  attributes = {};
  constructor(tag, doc) { super(); this.tag = tag; this.ownerDocument = doc; }
  get textContent() { return (this.text || '') + this.children.map((child) => child.textContent).join(' '); }
  set textContent(text) { this.text = text; this.children = []; }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.innerHTML = ''; this.children = children; }
  setAttribute(key, value) { this.attributes[key] = value; }
  querySelectorAll(selector) {
    const data = /^\[data-(brain-pane|status)="([^"]+)"\]$/.exec(selector);
    const key = data?.[1] === 'brain-pane' ? 'brainPane' : data?.[1];
    return this.children.flatMap((child) => {
      const matches = data ? child.dataset[key] === data[2] : child.tag === selector;
      const descendants = child.querySelectorAll(selector);
      return matches ? [child, ...descendants] : descendants;
    });
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0]; }
}

test('inline autonomy supports CS actions and blocks C, including stale controls', async () => {
  const doc = { createElement: (tag) => new ElementStub(tag, doc) };
  globalThis.document = { documentElement: {}, querySelectorAll: () => [] };
  setLocale('en', { persist: false });
  const dialog = doc.createElement('dialog');
  const pulse = doc.createElement('section'), jobs = doc.createElement('section');
  pulse.dataset.brainPane = 'pulse';
  jobs.dataset.brainPane = 'jobs';
  dialog.append(pulse, jobs);
  let role = 'C', approved = 0, dryRuns = 0, sleepEnabled = false;
  const calls = [];
  const rule = { id: 7, slug: 'fixture', name: 'Check capacity', enabled: true, schedule_expr: 'daily:09:15',
    last_evaluated_at: '2026-11-02T09:16:00Z', last_delivered_at: '2026-11-02T09:15:00Z' };
  const target = { kind: 'local', model: 'test-local-model', endpoint: 'http://127.0.0.1:8080/v1' };
  const screen = { ok: true, enabled: false, blocked_apps: ['secret.exe'], max_chars: 680, allow_remote_capture: false, target };
  const bridge = { ok: true, enabled: true, write_approval_required: true, model: 'fixture-model', pending_proposals: [
    { id: 'one', name: 'Proposed skill one', markdown: '# First SKILL.md' },
    { id: 'two', name: 'Proposed skill two', markdown: '# Second SKILL.md' },
  ] };
  const defaultRule = { id: 8, name: 'Morning briefing', enabled: true, schedule_expr: 'daily:08:30', slug: 'morning-briefing-0830' };
  const responses = {
    '/api/brain/screen-companion': screen,
    '/api/brain/screen-companion/config': (body) => ({ ...screen, enabled: true, ...body }),
    '/api/brain/heartbeat': { ok: true, rules: [rule] },
    '/api/brain/heartbeat/rules': (body) => ({ ok: true, rule: body.id ? { ...rule, enabled: body.enabled }
      : body.slug === 'morning-briefing-0830' ? defaultRule : { id: 9, enabled: true, ...body } }),
    '/api/brain/heartbeat/rules/7/run': () => (++dryRuns === 1 ? { ok: true, triggered: true }
      : { ok: true, triggered: false, skipped: 'muted' }),
    '/api/brain/heartbeat/rules/9': { ok: true },
    '/api/brain/sleep-distill': { ok: true, enabled: false, target },
    '/api/brain/sleep-distill/config': (body) => ({ ok: true, enabled: (sleepEnabled = body.enabled), target }),
    '/api/brain/consolidate': () => ({
      consolidation: { sleep_llm: sleepEnabled ? { ok: true, facts_added: 2, lessons_added: 1, conflicts_found: 0 }
        : { ok: true, skipped: 'opt_in_required' } },
    }),
    '/api/brain/hermes-bridge': bridge,
    '/api/brain/hermes-interop': { ok: true, files: ['MEMORY.md'], skill_count: 2 },
    '/api/brain/hermes-interop/sync': { ok: true, memory: { files: ['MEMORY.md', 'SOUL.md'] }, skills: { skill_count: 3 } },
    '/api/brain/hermes-bridge/probe': { ok: true, reachable: true, latency_ms: 12 },
    '/api/brain/hermes-bridge/proposals/one/approve': { ok: true, mirror_error: 'Test mirror target unavailable.' },
    '/api/brain/hermes-bridge/proposals/two/reject': { ok: true },
  };
  const view = createV11AutonomyView({
    root: dialog, isAdmin: () => role === 'CS', t, onSkillApproved: () => approved++,
    apiJson: async (path, options) => {
      const body = options?.body ? JSON.parse(options.body) : undefined;
      calls.push({ path, method: options?.method ?? 'GET', body });
      return structuredClone(typeof responses[path] === 'function' ? responses[path](body) : responses[path]);
    },
  });
  const pulseBox = pulse.children[0], hermesBox = jobs.children[0];
  assert.equal(pulseBox.id, 'brain-v11-pulse-box');
  assert.equal(hermesBox.id, 'brain-v11-hermes-box');
  for (const box of [pulseBox, hermesBox]) assert.equal(box.dataset.csOnly, 'true');
  await view.refresh('pulse');
  await view.refresh('jobs');
  assert.deepEqual(calls, []);
  assert.ok(pulseBox.hidden && hermesBox.hidden);

  role = 'CS';
  await view.refresh('pulse');
  await view.refresh('jobs');
  assert.equal(calls.filter(({ method }) => method === 'GET').length, 5);
  assert.match(pulseBox.textContent, /Screen companion.*Off.*1 app exclusions.*Sensitive windows.*HEARTBEAT.md.*Check capacity/);
  assert.match(pulseBox.textContent, /Last evaluated.*Last delivered/);
  assert.deepEqual(pulseBox.querySelectorAll('time').map((item) => item.attributes.datetime),
    [rule.last_evaluated_at, rule.last_delivered_at]);
  assert.match(hermesBox.textContent, /Hermes bridge.*Manual review.*Proposed skill one.*SKILL.md.*Proposed skill two/);
  const button = (box, action) => {
    const control = box.querySelectorAll('button').find((el) => el.dataset.action === action);
    assert.ok(control, action);
    return control;
  };
  const click = async (box, action, path, body) => {
    button(box, action).dispatchEvent(new Event('click'));
    await settle();
    assert.deepEqual(calls.at(-1), { path: '/api/brain/' + path, method: 'POST', body });
  };
  const field = (form, tag, name) => form.querySelectorAll(tag).find((item) => item.name === name);
  const formByLabel = (name) => pulseBox.querySelectorAll('form').find((form) => form.attributes['aria-label'] === name);
  const submit = async (form) => {
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    await settle();
  };
  await click(pulseBox, 'screen-toggle', 'screen-companion/config', { enabled: true });
  assert.equal(button(pulseBox, 'screen-toggle').attributes['aria-pressed'], 'true');
  const screenForm = formByLabel('Screen companion');
  field(screenForm, 'textarea', 'blocked_apps').value = 'Ledger.exe\n  Incident log  ';
  field(screenForm, 'input', 'max_chars').value = '880';
  field(screenForm, 'input', 'allow_remote_capture').checked = true;
  await submit(screenForm);
  assert.deepEqual(calls.at(-1), {
    path: '/api/brain/screen-companion/config', method: 'POST',
    body: { blocked_apps: ['Ledger.exe', 'Incident log'], max_chars: 880, allow_remote_capture: true },
  });
  assert.match(pulseBox.textContent, /Local model.*test-local-model.*127\.0\.0\.1/);
  await click(pulseBox, 'heartbeat-run', 'heartbeat/rules/7/run', { dry_run: true });
  assert.match(pulseBox.textContent, /Rule would trigger/);
  await click(pulseBox, 'heartbeat-run', 'heartbeat/rules/7/run', { dry_run: true });
  assert.match(pulseBox.textContent, /alert type is muted/);
  await click(pulseBox, 'heartbeat-toggle', 'heartbeat/rules', { id: 7, enabled: false });
  assert.equal(button(pulseBox, 'heartbeat-toggle').attributes['aria-pressed'], 'false');
  await click(pulseBox, 'heartbeat-preset', 'heartbeat/rules', {
    slug: 'morning-briefing-0830', name: 'Morning briefing', kind: 'morning_briefing', schedule_expr: 'daily:08:30',
  });
  const heartbeatForm = formByLabel('Add rule');
  field(heartbeatForm, 'input', 'rule_name').value = 'Night shift handoff';
  field(heartbeatForm, 'select', 'kind').value = 'hardware_guard';
  field(heartbeatForm, 'input', 'schedule_expr').value = 'interval:45m';
  await submit(heartbeatForm);
  const { slug, ...created } = calls.at(-1).body;
  assert.match(slug, /^rule-/);
  assert.deepEqual(created, { name: 'Night shift handoff', kind: 'hardware_guard', schedule_expr: 'interval:45m' });
  assert.match(pulseBox.textContent, /Night shift handoff/);
  const remove = pulseBox.querySelectorAll('button').find((control) =>
    control.dataset.action === 'heartbeat-remove' && Number(control.dataset.ruleId) === 9);
  remove.dispatchEvent(new Event('click'));
  await settle();
  assert.deepEqual(calls.at(-1), { path: '/api/brain/heartbeat/rules/9', method: 'DELETE', body: undefined });
  assert.doesNotMatch(pulseBox.textContent, /Night shift handoff/);
  await click(pulseBox, 'distill', 'consolidate', { llm_distill: true });
  assert.match(pulseBox.textContent, /enable consolidation for this operator/);
  await click(pulseBox, 'sleep-toggle', 'sleep-distill/config', { enabled: true });
  await click(pulseBox, 'distill', 'consolidate', { llm_distill: true });
  assert.match(pulseBox.textContent, /Facts 2 · Rules 1 · Conflicts 0/);
  await click(hermesBox, 'hermes-probe', 'hermes-bridge/probe');
  assert.match(hermesBox.textContent, /Reachable · 12 ms/);
  await click(hermesBox, 'hermes-sync', 'hermes-interop/sync');
  assert.match(hermesBox.textContent, /Mirror files 2 · Skills 3/);
  await click(hermesBox, 'hermes-approve', 'hermes-bridge/proposals/one/approve');
  assert.doesNotMatch(hermesBox.textContent, /Proposed skill one/);
  assert.match(hermesBox.textContent, /Mirror warning.*Test mirror target unavailable/);
  assert.equal(hermesBox.querySelector('[data-status="proposals"]').dataset.state, 'warn');
  await click(hermesBox, 'hermes-reject', 'hermes-bridge/proposals/two/reject');
  assert.match(hermesBox.textContent, /No pending skill proposals/);
  assert.equal(approved, 1);
  setLocale('zh-CN', { persist: false });
  view.refreshI18n();
  assert.match(pulseBox.textContent, /看屏陪聊/);
  assert.match(hermesBox.textContent, /技能审批池/);
  assert.deepEqual([...missingKeys], []);
  const stale = button(pulseBox, 'screen-toggle');
  role = 'C';
  const count = calls.length;
  stale.dispatchEvent(new Event('click'));
  await view.refresh('pulse');
  await view.refresh('jobs');
  assert.equal(calls.length, count);
  assert.ok(pulseBox.hidden && hermesBox.hidden);
  assert.equal(pulseBox.children.length + hermesBox.children.length, 0);
});

test('voice settings render CS routing and suppress the endpoint for C', async () => {
  globalThis.window = new EventTarget();
  globalThis.document = { documentElement: {}, querySelectorAll: () => [] };
  setLocale('en', { persist: false });
  const row = new ElementStub(), refresh = new ElementStub();
  const calls = [];
  let role = 'C', live = true, hold = false, finishRouting, routingSignal;
  const snapshot = {
    ok: true, cpu_onnx: { candidates: [{ backend: 'zipvoice' }, { backend: 'nano' }] },
    short: { engine: 'cpu_onnx' }, long: { engine: 'omnivoice' },
  };
  const panel = createSettingsVoicePanel({
    dom: { vbCard: new ElementStub(), vbRouting: row, vbRefresh: refresh },
    feedback() {}, canAccess: () => role === 'CS', isLiveBackend: () => live,
    requestApi: async (path, body, signal) => {
      calls.push(path);
      if (path === '/api/voice/backends') return { backends: [] };
      assert.equal(path, '/api/voice/vram-routing');
      assert.equal(body, undefined);
      routingSignal = signal;
      return hold ? new Promise((resolve) => { finishRouting = resolve; }) : snapshot;
    },
  });
  const visibility = { showVoiceBackend: true, dialogOpen: true };
  const routingCalls = () => calls.filter((path) => path === '/api/voice/vram-routing').length;
  panel.syncVisibility(visibility);
  await settle();
  assert.deepEqual(calls, ['/api/voice/backends']);
  assert.equal(row.hidden, true);
  role = 'CS';
  live = false;
  panel.resetOnAuthSwitch();
  panel.syncVisibility(visibility);
  assert.equal(routingCalls(), 0);
  live = true;
  panel.syncVisibility(visibility);
  await settle();
  assert.equal(routingCalls(), 1);
  assert.equal(row.hidden, false);
  assert.match(row.innerHTML, /ZIPVOICE · CPU ONNX · 0 MiB VRAM/);
  assert.match(row.innerHTML, /NANO · CPU ONNX · 0 MiB VRAM/);
  assert.match(row.innerHTML, /Short · cpu_onnx/);
  assert.match(row.innerHTML, /Long · omnivoice/);
  setLocale('zh-CN', { persist: false });
  panel.refreshI18n();
  assert.match(row.innerHTML, /短答 · cpu_onnx/);
  hold = true;
  refresh.dispatchEvent(new Event('click'));
  assert.equal(routingCalls(), 2);
  role = 'C';
  panel.resetOnAuthSwitch();
  assert.equal(routingSignal.aborted, true);
  finishRouting(snapshot);
  panel.syncVisibility(visibility);
  await settle();
  assert.equal(routingCalls(), 2);
  assert.equal(row.hidden, true);
  assert.equal(row.innerHTML, '');
  assert.deepEqual([...missingKeys], []);
});
"""


class V116Checks(unittest.TestCase):
    def test_line_limits_and_leaf_imports(self):
        bounds = {
            **LEAVES,
            "core_state_mixin.py": 750, "voice_backends.py": 760, "media_intent_parser.py": 530,
            f"{JS}/stage.js": 740, f"{JS}/stage-audio-viz.js": 230,
            f"{JS}/brain-deck.js": 880, f"{JS}/brain/v11-autonomy-view.js": 290,
        }
        gate_bounds = {
            **LEAVES,
            "core_state_mixin.py": 780, "voice_backends.py": 800, "media_intent_parser.py": 560,
            f"{JS}/stage.js": 780, f"{JS}/stage-audio-viz.js": 250,
            f"{JS}/brain-deck.js": 880, f"{JS}/brain/v11-autonomy-view.js": 300,
        }
        for rel, cap in bounds.items():
            with self.subTest(rel=rel):
                self.assertLessEqual(len((ROOT / rel).read_text(encoding="utf-8").splitlines()), cap)
                self.assertLessEqual(FILE_LINE_LIMITS[rel], gate_bounds[rel])
        for rel in LEAVES:
            with self.subTest(leaf=rel):
                self.assertIn(rel, LEAF_NO_BRAIN_MODULES)
                tree = ast.parse((ROOT / rel).read_text(encoding="utf-8"))
                for node in ast.walk(tree):
                    if isinstance(node, ast.Import):
                        self.assertNotIn("brain", {alias.name.partition(".")[0] for alias in node.names})
                    elif isinstance(node, ast.ImportFrom):
                        self.assertNotEqual((node.module or "").partition(".")[0], "brain")

        parser = ast.parse((ROOT / "media_intent_parser.py").read_text(encoding="utf-8"))
        compiles = sum(
            isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == "compile"
            and isinstance(node.func.value, ast.Name) and node.func.value.id == "re"
            for node in ast.walk(parser)
        )
        self.assertLessEqual(compiles, 12)

    def test_legacy_re_exports(self):
        for (old_module, leaf_module), names in RE_EXPORTS.items():
            old = importlib.import_module(old_module)
            leaf = importlib.import_module(leaf_module)
            for name in names:
                with self.subTest(module=old_module, symbol=name):
                    self.assertIs(getattr(old, name), getattr(leaf, name))

    def test_voice_snapshot_without_cpu_models(self):
        snapshot = vram_routing_snapshot(search_roots=[])
        self.assertFalse(snapshot["cpu_onnx"]["available"])
        self.assertEqual(snapshot["short"]["engine"], "streaming")
        self.assertEqual(snapshot["short"]["vram_mib"], 0)
        self.assertEqual(snapshot["long"]["engine"], "omnivoice")

    def test_node_esm(self):
        result = subprocess.run(
            ["node", "--input-type=module", "-"], cwd=ROOT, input=NODE_TESTS,
            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=30,
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)


if __name__ == "__main__":
    unittest.main(verbosity=2)
