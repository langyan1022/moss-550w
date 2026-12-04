"""Offline verification of desktop animation recovery and 550W hardware frames."""

from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
import sqlite3
import subprocess
from threading import RLock
from types import SimpleNamespace
import unittest

from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer

from brain.handler_iot_media import _h_control_physical_moss
from brain.registry import HW_MOSS_TOOL
from brain_iot_routes import install_brain_iot_routes
from core_state_mixin import _MossStateMixin
from gate_static_audit import FILE_LINE_LIMITS
from iot_bridge import IoTAndHardwareBridge


ROOT = Path(__file__).resolve().parent
JS_DIR = "fui/public/js"

NODE_TESTS = r"""
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { createStageThinkMatrix } from './fui/public/js/stage-think-matrix.js';
import { drawQuantumPulseMatrix } from './fui/public/js/stage-think-canvas.js';
import { createStageDigitalTwin } from './fui/public/js/stage-digital-twin.js';
import { createDesktopBridge } from './fui/public/js/desktop-bridge.js';
import { createStageController } from './fui/public/js/stage.js';
import { disposeGpuRenderer, getInfinityGpuDiagnostics, renderInfinityGpu }
  from './fui/public/js/brain/infinity-gpu-renderer.js';

globalThis.CustomEvent ??= class extends Event {
  constructor(type, { detail } = {}) { super(type); this.detail = detail; }
};

function frameClock() {
  const win = new EventTarget();
  const queue = new Map();
  let now = 100, handle = 0;
  win.performance = { now: () => now };
  win.requestAnimationFrame = (callback) => {
    queue.set(++handle, callback);
    return handle;
  };
  win.cancelAnimationFrame = (id) => queue.delete(id);
  return {
    win, queue,
    step(ms = 16) {
      now += ms;
      for (const [id, callback] of [...queue]) {
        if (queue.delete(id)) callback(now);
      }
    },
    finish(maxFrames = 180) {
      for (let n = 0; queue.size && n < maxFrames; n++) this.step();
      assert.equal(queue.size, 0, 'finite animation must stop');
    },
  };
}

test('thinking matrix recovers from a draw failure and desktop wake events', () => {
  const clock = frameClock();
  const doc = Object.assign(new EventTarget(), { hidden: false, defaultView: clock.win });
  const containerEl = { ownerDocument: doc, dataset: {}, style: {}, hidden: true };
  let draws = 0, failedDraws = 0, fail = false;
  let pixels = [];
  const noop = () => {};
  const ctx = {
    save: noop, restore: noop, setTransform: noop, clearRect: noop, fillText: noop,
    fillRect(...coords) {
      if (fail) { fail = false; failedDraws++; throw new Error('transient canvas draw failure'); }
      draws++;
      pixels.push(coords);
    },
  };
  const canvasEl = Object.assign(new EventTarget(), { getContext: () => ctx, width: 352, height: 124 });
  const matrix = createStageThinkMatrix({ containerEl, canvasEl });
  assert.ok(draws > 0, 'ambient brain is drawing');
  assert.equal(clock.queue.size, 1);

  fail = true;
  const before = draws;
  clock.step(50);
  assert.equal(failedDraws, 1, 'injected error reached tick');
  assert.equal(clock.queue.size, 1, 'tick must enqueue its successor even after a draw error');
  clock.step(50);
  assert.ok(draws > before, 'drawing resumes on the next frame');
  pixels = [];
  clock.step(50);
  const beforeSleep = pixels;
  assert.ok(beforeSleep.length > 0);
  pixels = [];
  clock.step(5000);
  assert.deepEqual(pixels, beforeSleep, 'a suspended window must not jump the simulation clock');
  const [stillPending] = clock.queue.keys();
  clock.win.dispatchEvent(new Event('moss-window-restored'));
  assert.equal(clock.queue.size, 1);
  assert.equal(clock.queue.has(stillPending), false, 'native wake replaces a possibly stalled callback');

  const pause = () => {
    doc.hidden = true;
    doc.dispatchEvent(new Event('visibilitychange'));
    assert.equal(clock.queue.size, 0, 'hidden document pauses the loop');
    doc.hidden = false;
  };
  for (const event of ['focus', 'moss-window-restored', 'pageshow', 'resize']) {
    pause();
    const beforeResume = draws;
    clock.win.dispatchEvent(new Event(event));
    assert.equal(clock.queue.size, 1, `${event} must restart the loop`);
    clock.step(50);
    assert.ok(draws > beforeResume, `${event} resumes drawing`);
  }
  for (const event of ['pointermove', 'pointerdown']) {
    pause();
    canvasEl.dispatchEvent(new Event(event));
    assert.equal(clock.queue.size, 1, `${event} restarts a missing loop`);
  }

  pause();
  fail = true;
  clock.win.dispatchEvent(new Event('focus'));
  assert.equal(failedDraws, 2, 'injected error reached the restore-time draw');
  assert.equal(clock.queue.size, 1, 'restore-time draw errors must still restart the loop');
  matrix.destroy();
  for (const event of ['focus', 'pageshow', 'moss-window-restored', 'resize']) {
    clock.win.dispatchEvent(new Event(event));
  }
  assert.equal(clock.queue.size, 0, 'destroyed matrix stays stopped');
});

test('hidden high-DPI matrix keeps its backing size and resumes at the pixel cap', () => {
  const clock = frameClock();
  const doc = Object.assign(new EventTarget(), { hidden: false, defaultView: clock.win });
  const containerEl = { ownerDocument: doc, dataset: {}, style: {}, hidden: true };
  const rect = { width: 0, height: 0 };
  const noop = () => {};
  let resize, drawCount = 0;
  clock.win.devicePixelRatio = 1.5;
  clock.win.ResizeObserver = class {
    constructor(callback) { resize = callback; }
    observe() {}
    disconnect() {}
  };
  const ctx = {
    save: noop, restore: noop, setTransform: noop, clearRect: noop, fillText: noop,
    fillRect() { drawCount++; },
  };
  const canvasEl = Object.assign(new EventTarget(), {
    width: 528, height: 186, getBoundingClientRect: () => rect, getContext: () => ctx,
  });
  for (let n = 0; n < 8; n++) {
    assert.deepEqual(drawQuantumPulseMatrix(ctx, canvasEl, { isAmbient: true }, n, { dpr: 1.5 }), { hitTargets: [] });
  }
  assert.deepEqual([canvasEl.width, canvasEl.height, drawCount], [528, 186, 0]);
  const matrix = createStageThinkMatrix({ containerEl, canvasEl });
  assert.equal(clock.queue.size, 0, 'CSS occlusion pauses the animation loop');
  rect.width = 1800;
  rect.height = 1600;
  resize();
  assert.deepEqual([canvasEl.width, canvasEl.height], [2048, 2048]);
  assert.ok(drawCount > 0);
  assert.equal(clock.queue.size, 1, 'ResizeObserver restarts drawing when the HUD uncovers the canvas');
  rect.width = 0;
  const before = drawCount;
  clock.step(50);
  assert.equal(clock.queue.size, 0);
  assert.equal(drawCount, before);
  assert.deepEqual([canvasEl.width, canvasEl.height], [2048, 2048]);
  matrix.destroy();
});

function webglFixture() {
  const canvases = [];
  const stats = { draws: 0, deletedPrograms: 0 };
  const ownerDocument = {
    createElement(tag) {
      assert.equal(tag, 'canvas');
      const gl = {
        lost: false, RGBA16F: 1, RGBA8: 2, FRAMEBUFFER_COMPLETE: 3, NO_ERROR: 0,
        isContextLost() { return this.lost; },
        getExtension: () => null,
        getShaderParameter: () => true, getProgramParameter: () => true,
        checkFramebufferStatus() { return this.FRAMEBUFFER_COMPLETE; },
        getError() { return this.NO_ERROR; },
        deleteProgram() { stats.deletedPrograms++; },
      };
      const resources = ['Buffer', 'Framebuffer', 'Program', 'Shader', 'Texture', 'VertexArray'];
      for (const name of resources) {
        gl['create' + name] = () => ({});
        if (name !== 'Program') gl['delete' + name] = () => {};
      }
      for (const name of [
        'activeTexture', 'attachShader', 'bindBuffer', 'bindFramebuffer', 'bindTexture', 'bindVertexArray',
        'blendFunc', 'bufferData', 'clear', 'clearColor', 'compileShader', 'disable',
        'disableVertexAttribArray', 'drawArrays', 'enable', 'enableVertexAttribArray',
        'framebufferTexture2D', 'getUniformLocation', 'linkProgram', 'shaderSource', 'texImage2D',
        'texParameteri', 'uniform1f', 'uniform1fv', 'uniform1i', 'uniform2f', 'uniform4f',
        'useProgram', 'vertexAttribPointer', 'viewport',
      ]) gl[name] = () => {};
      const canvas = Object.assign(new EventTarget(), { getContext: () => gl, gl });
      canvases.push(canvas);
      return canvas;
    },
  };
  const ctx = {
    canvas: { ownerDocument }, save() {}, restore() {}, fillText() {},
    drawImage() { stats.draws++; },
  };
  return { canvases, ctx, stats };
}

test('Infinity GPU disposes lost contexts, cools down, and recovers', () => {
  const { canvases, ctx, stats } = webglFixture();
  const dateNow = Date.now;
  let now = dateNow();
  const key = 'v115-context-loss';
  const draw = () => renderInfinityGpu(ctx, 352, 124, { key });
  const fallback = { rendered: false, hitTargets: [] };
  globalThis.OffscreenCanvas ??= class {};
  Date.now = () => now;
  try {
    assert.equal(draw().rendered, true);
    assert.equal(stats.draws, 1);
    const first = canvases[0];
    first.gl.lost = true;
    assert.deepEqual(draw(), fallback, 'polled context loss returns the Canvas2D fallback signal');
    assert.equal(getInfinityGpuDiagnostics(key), null);
    assert.ok(stats.deletedPrograms > 0, 'lost renderer releases its GPU resources');
    assert.deepEqual(draw(), fallback);
    now += 1199;
    assert.deepEqual(draw(), fallback);
    assert.equal(canvases.length, 1, 'cooldown prevents replacement contexts from thrashing');
    now += 2;
    first.gl.lost = false;
    assert.equal(draw().rendered, true, 'GPU drawing resumes after cooldown');
    assert.equal(stats.draws, 2);

    const restoredCanvas = canvases.at(-1);
    const loss = new Event('webglcontextlost', { cancelable: true });
    restoredCanvas.gl.lost = true;
    restoredCanvas.dispatchEvent(loss);
    assert.equal(loss.defaultPrevented, true, 'loss event permits browser restoration');
    assert.deepEqual(draw(), fallback);
    assert.equal(getInfinityGpuDiagnostics(key), null);
    restoredCanvas.gl.lost = false;
    restoredCanvas.dispatchEvent(new Event('webglcontextrestored'));
    assert.equal(draw().rendered, true, 'restoration clears cooldown immediately');
    assert.equal(stats.draws, 3);

    const currentCanvas = canvases.at(-1);
    disposeGpuRenderer(key);
    const disposedLoss = new Event('webglcontextlost', { cancelable: true });
    currentCanvas.dispatchEvent(disposedLoss);
    assert.equal(disposedLoss.defaultPrevented, false, 'destroy removes context listeners');
  } finally {
    disposeGpuRenderer(key);
    Date.now = dateNow;
  }
});

function twinFixture(options = {}) {
  const clock = frameClock();
  const canvas = Object.assign(new EventTarget(), { clientWidth: 800, clientHeight: 480 });
  const drag = [], rail = [], theme = [];
  let resets = 0, seq = 0;
  canvas.addEventListener('moss-palm-drag', (ev) => drag.push(ev.detail));
  canvas.addEventListener('moss-rail-slide', (ev) => rail.push(ev.detail.x));
  canvas.addEventListener('moss-reset-view', () => resets++);
  clock.win.addEventListener('moss-theme', (ev) => theme.push(ev.detail.color));
  const twin = createStageDigitalTwin({ getCanvas: () => canvas, win: clock.win, ...options });
  return {
    ...clock, twin, drag, rail, theme, resets: () => resets,
    apply(gesture, { yaw = 0, pitch = 0, ...overrides } = {}) {
      seq++;
      const frame = {
        seq, ts: Date.now(), mode: 'standby', physical_connected: false, digital_twin: true,
        servo: { gesture, yaw_deg: yaw, pitch_deg: pitch }, ...overrides,
      };
      twin.update(frame);
      return frame;
    },
  };
}

function poses(drag) {
  let yaw = 0, pitch = 0;
  return drag.map(({ dx, dy }) => {
    yaw += dx * 360 / 480;
    pitch += dy * 65 / 480;
    return { yaw, pitch };
  });
}

function closeTo(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 1e-6, `expected ${actual} to reach ${expected}`);
}

test('digital twin plays each gesture, settles cyclic motion, and uses the model API', () => {
  const f = twinFixture();
  const modes = {
    alert: '#ff2020', thinking: '#ffa826', listening: '#ff3424',
    speaking: '#ff2a1a', standby: '#3dd9eb',
  };
  for (const [gesture, mode] of [['nod', 'alert'], ['shake', 'thinking'],
    ['look_user', 'listening'], ['patrol', 'speaking']]) {
    f.drag.length = f.rail.length = f.theme.length = 0;
    f.apply(gesture, { mode });
    assert.equal(f.queue.size, 1, `${gesture} schedules a frame`);
    f.finish();
    const path = poses(f.drag);
    assert.ok(path.length > 5, `${gesture} dispatches incremental motion`);
    closeTo(path.at(-1).yaw, 0);
    closeTo(path.at(-1).pitch, 0);
    assert.ok(f.theme.includes(modes[mode]), `${mode} applies the expected eye color`);
    if (gesture === 'nod') {
      assert.ok(path.some((p) => p.pitch > 5) && path.some((p) => p.pitch < -3));
      assert.ok(path.every((p) => p.yaw === 0));
    } else if (gesture === 'shake') {
      assert.ok(path.some((p) => p.yaw > 10) && path.some((p) => p.yaw < -10));
      assert.ok(path.every((p) => p.pitch === 0));
    } else {
      assert.ok(path.some((p) => p.yaw < -10));
      assert.ok(f.rail.some((x) => x < 0.48));
      closeTo(f.rail.at(-1), 0.5);
      if (gesture === 'patrol') {
        assert.ok(path.some((p) => p.yaw > 20) && path.some((p) => p.yaw < -20));
        assert.ok(f.rail.some((x) => x > 0.52));
      }
    }
  }
  f.drag.length = f.rail.length = 0;
  f.apply('reset');
  f.finish();
  assert.equal(f.resets(), 1);
  assert.equal(f.rail.at(-1), 0.5);
  assert.ok(f.theme.includes(modes.standby));

  f.apply('idle', { yaw: 42, pitch: -12 });
  f.finish();
  const last = poses(f.drag).at(-1);
  closeTo(last.yaw, 42);
  closeTo(last.pitch, -12);
  f.twin.destroy();
});

test('digital twin ignores stale/duplicate frames and stops interrupted animation', () => {
  let reduced = false;
  const f = twinFixture({ isReduced: () => reduced });
  const stale = f.apply('nod', { ts: Date.now() - 13_000 });
  assert.equal(f.queue.size, 0, 'stale initial frame does not replay');
  assert.equal(f.drag.length, 0);
  f.twin.update({ ...stale, ts: Date.now() });
  assert.equal(f.queue.size, 0, 'stale initial sequence is still marked consumed');

  const frame = f.apply('patrol');
  for (let n = 0; n < 14; n++) f.step();
  assert.ok(f.drag.length > 0);
  const [pending] = f.queue.keys();
  f.twin.update(frame);
  assert.deepEqual([...f.queue.keys()], [pending], 'duplicate frame does not restart a gesture');

  f.apply('shake');
  assert.equal(f.queue.has(pending), false, 'new frame interrupts queued motion');
  assert.equal(f.queue.size, 1);
  f.finish();
  const settled = poses(f.drag).at(-1);
  closeTo(settled.yaw, 0);
  closeTo(settled.pitch, 0);

  f.apply('patrol');
  f.step();
  f.twin.setFrozen(true);
  assert.equal(f.queue.size, 0, 'freezing cancels queued motion');
  const frozenDrags = f.drag.length;
  f.apply('nod');
  assert.equal(f.queue.size, 0);
  assert.equal(f.drag.length, frozenDrags);

  f.twin.setFrozen(false);
  reduced = true;
  const reducedDrags = f.drag.length;
  f.apply('shake');
  assert.equal(f.queue.size, 0);
  assert.equal(f.drag.length, reducedDrags);
  reduced = false;
  f.apply('patrol');
  assert.equal(f.queue.size, 1);
  reduced = true;
  f.step();
  assert.equal(f.queue.size, 0, 'switching to reduced motion stops an active timeline');
  reduced = false;
  f.apply('patrol');
  assert.equal(f.queue.size, 1);
  f.twin.destroy();
  assert.equal(f.queue.size, 0);
  f.apply('shake');
  assert.equal(f.queue.size, 0, 'destroyed twin ignores subsequent frames');
});

test('digital twin animates connected and offline frames across backend boots', () => {
  let reduced = false;
  const f = twinFixture({ isReduced: () => reduced });
  f.apply('nod', { boot_id: 'old', seq: 20, physical_connected: false });
  f.finish();
  assert.ok(poses(f.drag).some(({ pitch }) => pitch > 5));
  f.drag.length = 0;
  f.apply('shake', { boot_id: 'old', seq: 21, physical_connected: true });
  f.finish();
  assert.ok(poses(f.drag).some(({ yaw }) => yaw > 10));

  f.apply('patrol', { boot_id: 'old', seq: 22 });
  const [pending] = f.queue.keys();
  reduced = true;
  f.apply('nod', { boot_id: 'old', seq: 23 });
  reduced = false;
  assert.ok(f.queue.has(pending), 'an ineligible reduced-motion update leaves the pending gesture intact');
  f.apply('nod', { boot_id: 'new', seq: 1, ts: Date.now() - 13_000 });
  assert.ok(f.queue.has(pending), 'a stale first frame after restart leaves the pending gesture intact');
  f.apply('reset', { boot_id: 'new', seq: 2, physical_connected: true });
  assert.equal(f.queue.has(pending), false);
  assert.equal(f.resets(), 1, 'the new backend sequence starts below the previous sequence');
  f.finish();
  f.twin.destroy();
});

test('digital twin restores the scene lighting color after its mode pulse', () => {
  const f = twinFixture();
  const sceneColor = '#4ad8f5';
  f.win.dispatchEvent(new CustomEvent('moss-theme', { detail: { color: sceneColor } }));
  f.theme.length = 0;
  f.apply('idle', { mode: 'alert' });
  f.finish();
  assert.ok(f.theme.includes('#ff2020'), 'a mode-only frame pulses the native scene theme');
  assert.equal(f.theme.at(-1), sceneColor);
  f.twin.destroy();
});

test('stage forwards live frames when the canvas is ready and owns both animation loops', () => {
  const clock = frameClock();
  const canvas = Object.assign(new EventTarget(), { dataset: {}, clientWidth: 800, clientHeight: 480 });
  const doc = Object.assign(new EventTarget(), {
    hidden: false, getElementById: (id) => id === 'moss-model' ? canvas : null,
  });
  let canvasChanged, drags = 0;
  canvas.addEventListener('moss-palm-drag', () => drags++);
  const globals = {
    window: clock.win, document: doc, location: { search: '' },
    matchMedia: () => Object.assign(new EventTarget(), { matches: false }),
    MutationObserver: class {
      constructor(callback) { canvasChanged = callback; }
      observe() {}
      disconnect() {}
    },
    requestAnimationFrame: clock.win.requestAnimationFrame,
    cancelAnimationFrame: clock.win.cancelAnimationFrame,
  };
  const saved = Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  const frame = { seq: 1, ts: Date.now(), digital_twin: true, servo: { gesture: 'nod' } };
  let stage;
  try {
    Object.assign(globalThis, globals);
    stage = createStageController();
    for (const event of ['focus', 'pageshow', 'moss-window-restored']) {
      const [pending] = clock.queue.keys();
      clock.win.dispatchEvent(new Event(event));
      assert.equal(clock.queue.size, 1, `${event} keeps one orbit callback active`);
      assert.equal(clock.queue.has(pending), false, `${event} replaces a possibly stalled orbit callback`);
    }
    stage.updateLiveOps({ hardware_frame: frame });
    assert.equal(clock.queue.size, 1, 'only the orbit runs while the stage canvas is loading');
    canvas.dataset.ready = 'true';
    canvasChanged();
    assert.equal(clock.queue.size, 2, 'the latest frame starts when the stage canvas becomes ready');
    clock.step(50);
    clock.step(50);
    assert.ok(drags > 0, 'live ops drive the existing model event API');

    stage.setFrozen(true);
    assert.equal(clock.queue.size, 0, 'stage freeze cancels both loops');
    stage.setFrozen(false);
    stage.updateLiveOps({ hardware_frame: { ...frame, seq: 2 } });
    assert.equal(clock.queue.size, 2, 'new live ops drive the ready canvas immediately');
    stage.selectCamera('right');
    assert.equal(stage.getStatus().cameraId, 'right');
    stage.updateLiveOps({ hardware_frame: { ...frame, seq: 3, servo: { gesture: 'reset' } } });
    assert.equal(stage.getStatus().cameraId, 'interview', 'hardware reset syncs the stage camera selector');
    stage.destroy();
    stage = null;
    for (const event of ['focus', 'pageshow', 'moss-window-restored']) {
      clock.win.dispatchEvent(new Event(event));
    }
    assert.equal(clock.queue.size, 0, 'destroy removes the wake listeners and both callbacks');
  } finally {
    stage?.destroy();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
});

for (const useGlobal of [true, false]) {
  const api = useGlobal ? 'public API' : 'internal event plugin';
  test(`desktop bridge forwards restore and window-state events via the ${api}`, async () => {
    const previousWindow = globalThis.window;
    const win = new EventTarget();
    const handlers = new Map();
    const callbacks = [];
    const state = { maximized: false, always_on_top: false };
    win.__TAURI_INTERNALS__ = {
      transformCallback: (callback) => callbacks.push(callback) - 1,
      async invoke(command, { event, handler } = {}) {
        if (command === 'plugin:event|listen') {
          handlers.set(event, callbacks[handler]);
          return handler;
        }
        if (command === 'plugin:event|unlisten') handlers.delete(event);
        return state;
      },
    };
    if (useGlobal) win.__TAURI__ = { event: { async listen(name, callback) {
      handlers.set(name, callback);
      return () => handlers.delete(name);
    } } };
    let restores = 0;
    win.addEventListener('moss-window-restored', () => restores++);
    globalThis.window = win;
    const bridge = createDesktopBridge();
    try {
      assert.equal(bridge.active, true);
      await Promise.resolve();
      assert.equal(restores, 0, 'the initial chrome sync does not emit a restore');
      handlers.get('moss-window-restored')({ payload: true });
      assert.equal(restores, 1);
      handlers.get('moss-window-state')({ payload: { ...state, maximized: true } });
      assert.equal(restores, 2);
    } finally {
      bridge.destroy();
      globalThis.window = previousWindow;
    }
    assert.equal(handlers.size, 0, 'native subscriptions are removed on destroy');
  });
}

test('desktop bridge mirrors whole-page fullscreen and leaves HUD fullscreen local', () => {
  const previous = { window: globalThis.window, document: globalThis.document };
  const actions = [];
  const win = Object.assign(new EventTarget(), { __TAURI_INTERNALS__: {
    async invoke(command, args) {
      if (command === 'moss_window_action') actions.push(args.action);
      return { maximized: false };
    },
  } });
  const doc = Object.assign(new EventTarget(), { documentElement: {}, fullscreenElement: null });
  Object.assign(globalThis, { window: win, document: doc });
  const bridge = createDesktopBridge();
  try {
    const fullscreen = (element) => {
      doc.fullscreenElement = element;
      doc.dispatchEvent(new Event('fullscreenchange'));
    };
    fullscreen({ id: 'video-card' });
    fullscreen(null);
    assert.deepEqual(actions, []);
    fullscreen(doc.documentElement);
    fullscreen(null);
    assert.deepEqual(actions, ['enter_fullscreen', 'exit_fullscreen']);
  } finally {
    bridge.destroy();
    Object.assign(globalThis, previous);
  }
});

test('opening preload releases only an unclaimed curtain after five seconds', () => {
  const script = readFileSync('./fui/public/js/opening-preload.js', 'utf8');
  for (const claimed of [false, true]) {
    const overlay = { hidden: true, dataset: {} };
    let watchdog;
    runInNewContext(script, {
      URLSearchParams, location: { search: '' }, matchMedia: () => ({ matches: false }),
      sessionStorage: { getItem: () => null },
      document: { getElementById: () => overlay },
      setTimeout(callback, delay) { assert.equal(delay, 5000); watchdog = callback; },
    });
    assert.equal(overlay.hidden, false);
    if (claimed) overlay.dataset.managed = '1';
    watchdog();
    assert.equal(overlay.hidden, !claimed);
  }
});
"""


class Verification(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.db_lock = RLock()
        self.bridge = IoTAndHardwareBridge(self.db, db_lock=self.db_lock)

    def test_physical_connection_signals(self):
        def assert_frame(connected):
            frame = self.bridge.push_hardware_frame()
            for snapshot in (frame, self.bridge.hw_state):
                self.assertIs(snapshot["physical_connected"], connected)
                self.assertIs(snapshot["digital_twin"], True)
                self.assertEqual(snapshot["boot_id"], self.bridge.hw_boot_id)

        self.bridge.config.update(hw_enabled=True, hw_webhook_url=" ")
        assert_frame(False)
        self.bridge.ingest_hardware_telemetry({"distance_cm": 85})
        assert_frame(False)
        self.bridge.ingest_hardware_telemetry({"distance_cm": 85}, authenticated=True)
        assert_frame(True)
        self.bridge.hw_sensors["last_seen_ts"] -= 61
        self.assertFalse(self.bridge.status_snapshot()["hardware_sensors"]["connected"])
        subscriber = asyncio.Event()
        self.bridge.subscribe_hardware(subscriber)
        assert_frame(False)
        self.assertTrue(subscriber.is_set())
        self.bridge.unsubscribe_hardware(subscriber)
        device_subscriber = asyncio.Event()
        self.bridge.subscribe_hardware(device_subscriber, role="device")
        assert_frame(True)
        self.bridge.unsubscribe_hardware(device_subscriber)
        assert_frame(False)
        self.bridge.config["hw_webhook_url"] = "http://127.0.0.1:19876/hardware"
        assert_frame(True)
        self.bridge.config["hw_enabled"] = False
        assert_frame(False)

    def test_stream_counts_only_the_authenticated_device_role(self):
        async def check():
            self.bridge.config.update(hw_enabled=True, hw_webhook_url="")
            stopped = asyncio.Event()

            @web.middleware
            async def identity(request, handler):
                authenticated = self.bridge.verify_hw_request(request.headers, path=request.rel_url.path_qs)
                request["moss_identity"] = {"role": "HW", "device": True} if authenticated else {"role": "CS"}
                return await handler(request)

            app = web.Application(middlewares=[identity])
            install_brain_iot_routes(
                app, SimpleNamespace(iot=self.bridge), stopped, device_status=None,
                prepare_window_image=None, recognize_capture=None, image_max_json=0,
                window_image_provider="", read_json_dict=None, lan_host_list=(), port=0, tls_port=0,
            )
            async with TestClient(TestServer(app)) as client:
                async def read_frame(response):
                    self.assertEqual(response.status, 200)
                    self.assertEqual(await response.content.readline(), b"id: 0\n")
                    self.assertEqual(await response.content.readline(), b"event: hw-frame\n")
                    return json.loads((await response.content.readline()).removeprefix(b"data: "))

                path = "/api/hardware/moss/stream"
                try:
                    async with client.get(f"{path}?role=device") as spoofed:
                        self.assertEqual(spoofed.status, 403)
                    async with client.get(path) as monitor:
                        self.assertFalse((await read_frame(monitor))["physical_connected"])
                        token = self.bridge.config["hw_token"]
                        async with client.get(f"{path}?role=device", headers={"X-MOSS-HW-Token": token}) as device:
                            frame = await read_frame(device)
                            self.assertTrue(frame["physical_connected"])
                            self.assertTrue(frame["digital_twin"])
                finally:
                    stopped.set()
                    for signal in tuple(self.bridge.hw_subscribers):
                        signal.set()
            self.assertFalse(self.bridge.is_physical_connected())

        asyncio.run(check())

    def _stage_state(self):
        self.db.executescript("""
            CREATE TABLE state (id INTEGER PRIMARY KEY, revision INTEGER);
            INSERT INTO state VALUES (1, 7);
            CREATE TABLE chats (id TEXT, owner_code TEXT);
            CREATE TABLE turns (id TEXT, chat_id TEXT, doc TEXT);
        """)
        moss = _MossStateMixin()
        moss.DEFAULT_OWNER = "MOSS"
        moss.db = self.db
        moss._db_lock = self.db_lock
        moss._slots = {}
        moss.iot = self.bridge
        self.bridge.on_frame = moss._publish_hardware_frame
        moss._project_thinking_stage = lambda *_: None
        moss.index = None
        return moss

    def test_live_ops_hardware_frame_is_redacted_and_owner_isolated(self):
        moss = self._stage_state()
        self.assertNotIn("hardware_frame", moss._live_ops("MOSS", active_chat="host"))
        self.bridge.config.update(hw_enabled=False, hw_webhook_url="")
        secret = "sk-proj-V115SecretOnlyInTest987654"
        frame = self.bridge.push_hardware_frame(
            mode="speaking", yaw_deg=10, pitch_deg=-7, gesture="look_user",
            screen_line2=f"MARKER {secret}",
        )
        published = moss._live_ops("CS", active_chat="host")["hardware_frame"]
        self.assertEqual(published, moss._live_ops("MOSS", active_chat="host")["hardware_frame"])
        self.assertNotIn("hardware_frame", moss._live_ops("C", active_chat="guest"))
        self.assertEqual(
            {k: v for k, v in published.items() if k != "screen_line2"},
            {
                "seq": frame["seq"], "boot_id": frame["boot_id"], "ts": frame["ts"], "mode": "speaking",
                "servo": {"yaw_deg": 10.0, "pitch_deg": -7.0, "gesture": "look_user", "speed": 0.6},
                "physical_connected": False, "digital_twin": True,
            },
        )
        self.assertIn("MARKER", published["screen_line2"])
        self.assertNotIn(secret, published["screen_line2"])
        self.assertLessEqual(len(published["screen_line2"]), 48)

    def test_hardware_control_defaults_to_patrol_and_notifies_after_revision(self):
        moss = self._stage_state()
        self.bridge.config.update(hw_enabled=False, hw_webhook_url="")
        notifications = []

        def on_change(owner):
            revision = self.db.execute("SELECT revision FROM state WHERE id=1").fetchone()[0]
            frame = moss._live_ops(owner, active_chat="host")["hardware_frame"]
            notifications.append((owner, revision, frame["seq"]))

        moss.on_owner_change = on_change
        ctx = SimpleNamespace(moss=moss, is_host_owner=True, owner="MOSS")
        result = asyncio.run(_h_control_physical_moss(ctx, {}))
        self.assertTrue(result.ok)
        self.assertEqual(result.target, "550W")
        self.assertEqual(self.bridge.hw_state["servo"]["gesture"], "patrol")
        self.assertIn("已向实体 550W 协议桥（moss-hw-v2）下发第 #1 帧：灯态=standby，舵机=(0.0°, 0.0°)，动作=patrol。", result)
        self.assertIn("当前未连接实体硬件，已同步驱动屏幕上的 3D 550W 数字孪生模型执行该动作。", result)
        self.assertEqual(notifications, [("MOSS", 8, 1)])

        self.bridge.config["hw_enabled"] = True
        self.bridge.ingest_hardware_telemetry({"distance_cm": 85}, authenticated=True)
        mock = SimpleNamespace(moss=SimpleNamespace(iot=self.bridge), is_host_owner=True)
        online = asyncio.run(_h_control_physical_moss(mock, {"yaw_deg": 0}))
        self.assertTrue(online.ok)
        self.assertIn("并同步联动屏幕 3D 550W 数字孪生模型", online)
        self.assertEqual(self.bridge.hw_state["servo"]["gesture"], "idle")
        self.assertEqual(notifications, [("MOSS", 8, 1), ("MOSS", 9, 2)])

        def notify_failure(_owner):
            raise RuntimeError("test notification failure")

        moss._notify = notify_failure
        empty = dict.fromkeys(("mode", "yaw_deg", "pitch_deg", "gesture", "screen_text"), "")
        self.assertTrue(asyncio.run(_h_control_physical_moss(ctx, empty)).ok)
        self.assertEqual(self.bridge.hw_state["servo"]["gesture"], "patrol")
        self.assertEqual(self.db.execute("SELECT revision FROM state WHERE id=1").fetchone()[0], 10)

        visitor = SimpleNamespace(moss=moss, is_host_owner=False, owner="C")
        self.assertFalse(asyncio.run(_h_control_physical_moss(visitor, {"gesture": "nod"})).ok)
        self.assertEqual(self.bridge.hw_state["seq"], 3)

    def test_hardware_bridge_publishes_frames_outside_tool_turns(self):
        moss = self._stage_state()
        published = []

        def on_change(owner):
            published.append((owner, moss._live_ops(owner, active_chat="host")["hardware_frame"]))

        moss.on_owner_change = on_change
        self.bridge.record_satellite_audio(room="study", transcript="example", vad_active=False)
        self.assertEqual(self.db.execute("SELECT revision FROM state WHERE id=1").fetchone()[0], 8)
        self.assertEqual(len(published), 1)
        owner, frame = published[0]
        self.assertEqual(owner, "MOSS")
        self.assertEqual(frame["boot_id"], self.bridge.hw_boot_id)
        self.assertEqual(frame["seq"], 1)

    def test_tool_schema_describes_physical_and_digital_twin_routing(self):
        self.assertEqual(HW_MOSS_TOOL["name"], "control_physical_moss")
        description = HW_MOSS_TOOL["description"]
        self.assertIn("每次动作都同步驱动屏幕上的 3D 550W 数字孪生模型", description)
        self.assertIn("实体硬件在线时通过协议桥（moss-hw-v2）同时驱动实体舵机", description)

    def test_native_restore_emissions_and_line_limits(self):
        rust = (ROOT.parent / "desktop-shell/src-tauri/src/lib.rs").read_text(encoding="utf-8")
        show = rust.split("fn show_main_window", 1)[1].split("pub fn ", 1)[0]
        self.assertLess(show.index("set_always_on_top(pinned)"), show.index('app.emit("moss-window-restored", true)'))
        self.assertIn("emit_window_state(app)", show)
        focus = rust.split(".on_window_event(", 1)[1].split("WindowEvent::Focused(true)", 1)[1].split("}", 1)[0]
        self.assertIn('window.app_handle().emit("moss-window-restored", true)', "".join(focus.splitlines()).strip())
        setup = rust.split(".setup(", 1)[1].split(".invoke_handler(", 1)[0]
        self.assertLess(setup.index("window.set_fullscreen(false)"), setup.index("store.restore(&window)"))
        self.assertLess(setup.index("probe_health_with_timeout"), setup.index("window.navigate("))
        self.assertIn("from_millis(150)", setup)
        self.assertLessEqual(FILE_LINE_LIMITS[f"{JS_DIR}/stage-digital-twin.js"], 220)
        for rel, cap in (
            ("core_state_mixin.py", FILE_LINE_LIMITS["core_state_mixin.py"] - 1),
            (f"{JS_DIR}/stage-think-matrix.js", 300),
            (f"{JS_DIR}/stage.js", 920),
            (f"{JS_DIR}/stage-digital-twin.js", 190),
        ):
            with self.subTest(rel=rel):
                lines = len((ROOT / rel).read_text(encoding="utf-8").splitlines())
                self.assertLessEqual(lines, min(cap, FILE_LINE_LIMITS[rel]))

    def test_node_esm(self):
        result = subprocess.run(
            ["node", "--input-type=module", "-"], cwd=ROOT, input=NODE_TESTS,
            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=30,
            env={**os.environ, "PYTHONUTF8": "1", "PYTHONIOENCODING": "utf-8"},
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)


if __name__ == "__main__":
    verification = unittest.main(verbosity=2, exit=False)
    if not verification.result.wasSuccessful():
        raise SystemExit(1)
    print("V115_DESKTOP_INFINITY_AND_3D_TWIN_OK")
