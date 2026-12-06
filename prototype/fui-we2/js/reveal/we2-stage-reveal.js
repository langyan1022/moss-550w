/**
 * Unified WE2 550W Wireframe-to-Solid Reveal Engine with Zero-Reload Persistent Cache.
 *
 * Key properties:
 *  - Extracts and caches 26,000-segment model contour geometry ONCE on demand.
 *  - Supports instant 0ms switching between 'solid', 'wire', 'pulse', and 'assembly'
 *    without reloading any GLB assets.
 *  - Supports live overhead rail ('mount' exterior group) visibility toggle saving
 *    51,632 tris & 6 draw calls per frame in non-whole camera views.
 *  - Supports zero-GPU offscreen pause/resume when switching stage tabs.
 *  - Boots straight to 'solid' on software WebGL (SwiftShader) unless forceSoftware
 *    is explicitly requested by user interaction.
 */
import { createModelContourPositions } from './stage-reveal-lines.js';
import { createLensPulse } from './stage-reveal-pulse.js';
import { createAssemblyPowerUp } from './stage-reveal-assembly.js';

const HOLD_MS = 480;
const SWEEP_MS = 2300;
const ASSEMBLY_MS = 2800;
const MAX_FRAME_MS = 120;
const FOLLOWUP_FRAME_MS = 47;
const MAX_FOLLOWUP_PAINT_MS = 30;
const LINE_BUDGET = 26000;
const OPTICS_GROUPS = new Set(['front-outer-ring', 'front-inner-ring', 'fixed-optical-center']);
const DEFAULT_WIRE_COLOR = 0x7bc9e8;
const VALID_MODES = new Set(['solid', 'wire', 'pulse', 'assembly']);

function contourSurface(mesh, rail) {
  for (let node = mesh; node && node !== rail; node = node.parent) {
    if (OPTICS_GROUPS.has(node.name)) return 'optic';
    const group = node.userData?.exteriorGroup;
    if (group === 'mount') return 'mount';
    if (group === 'shoulder' || group === 'elbow') return 'arm';
    if (group) return 'body';
  }
  return null;
}

function meshBounds(mesh, matrix, low, high) {
  const geometry = mesh.geometry;
  if (!geometry.boundingBox) geometry.computeBoundingBox();
  const { min, max } = geometry.boundingBox;
  const corner = low.clone();
  const partLow = low.clone().set(Infinity, Infinity, Infinity);
  const partHigh = high.clone().set(-Infinity, -Infinity, -Infinity);
  for (const x of [min.x, max.x]) for (const y of [min.y, max.y]) for (const z of [min.z, max.z]) {
    corner.set(x, y, z).applyMatrix4(matrix);
    partLow.min(corner);
    partHigh.max(corner);
  }
  if (!Number.isFinite(partLow.lengthSq()) || !Number.isFinite(partHigh.lengthSq())) return null;
  low.min(partLow);
  high.max(partHigh);
  const span = partHigh.sub(partLow);
  const weight = Math.sqrt(span.x * span.y + span.x * span.z + span.y * span.z);
  return { mesh, matrix, weight, depthFrom: partLow.z, depthSpan: span.z };
}

function collectMountMeshes(rail) {
  const list = [];
  rail.traverse((node) => {
    if (!node.isMesh || node.isLine || node.isLineSegments) return;
    if (contourSurface(node, rail) === 'mount') {
      list.push({ mesh: node, originalVisible: node.visible });
    }
  });
  return list;
}

function inspectModel(rail, camera) {
  rail.updateWorldMatrix(true, true);
  const origin = rail.matrixWorld.clone().invert();
  const Vector = rail.position.constructor;
  const low = new Vector(Infinity, Infinity, Infinity);
  const high = new Vector(-Infinity, -Infinity, -Infinity);
  const parts = [];
  const materials = new Set();
  const drawables = [];
  let planeSource, geometrySource, lens;

  rail.traverse((mesh) => {
    if (!mesh.isMesh || mesh.isLine || mesh.isLineSegments) return;
    if (!mesh.layers.test(camera.layers) || !mesh.geometry?.getAttribute?.('position')?.count) return;
    // Skip hidden non-mount helper meshes
    const surface = contourSurface(mesh, rail);
    if (!mesh.visible && surface !== 'mount') return;

    const surfaces = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const mat of surfaces) {
      if (mat) materials.add(mat);
    }
    if (mesh.geometry.type === 'PlaneGeometry' && mesh.material?.isMeshBasicMaterial) planeSource = mesh;
    if (mesh.geometry.type === 'BufferGeometry') geometrySource = mesh.geometry;
    if (surface === 'optic' && mesh.userData?.coatedWindow) lens = mesh;
    drawables.push({ mesh, material: mesh.material, layers: mesh.layers.mask, surface: surface ?? 'body' });

    const matrix = origin.clone().multiply(mesh.matrixWorld);
    const part = meshBounds(mesh, matrix, low, high);
    if (part && surface) parts.push({ ...part, surface });
  });

  if (!parts.length || !planeSource || !geometrySource || !lens) {
    throw new Error('550W lens or model geometry unavailable');
  }
  if (!lens.geometry.boundingSphere) lens.geometry.computeBoundingSphere();
  const lensCenter = lens.geometry.boundingSphere.center.clone().applyMatrix4(lens.matrixWorld).applyMatrix4(origin);
  return { low, high, parts, materials, drawables, planeSource, geometrySource, lens, lensCenter };
}

function buildContourCache(model, wireColor) {
  const { low, high, lens, lensCenter, geometrySource, planeSource, parts, materials, drawables } = model;
  const Geometry = geometrySource.constructor;
  const Attribute = planeSource.geometry.getAttribute('position').constructor;
  const Material = planeSource.material.constructor;
  const Object3D = Object.getPrototypeOf(planeSource.constructor);
  const span = high.clone().sub(low);
  const totalWeight = parts.reduce((sum, part) => sum + part.weight, 0);
  if (!(span.x > 0 && span.y > 0 && totalWeight > 0)) return null;

  const wires = new Map();
  const lines = [];

  function wireFor(surface) {
    if (!wires.has(surface)) {
      const opacity = surface === 'optic' ? 0.62 : 0.32;
      const wire = new Material({
        color: wireColor,
        fog: false,
        toneMapped: false,
        transparent: true,
        depthWrite: false,
        opacity,
      });
      wires.set(surface, wire);
    }
    return wires.get(surface);
  }

  function makeLineSegments(positions, mat) {
    const geometry = new Geometry().setAttribute('position', new Attribute(positions, 3));
    const segs = new Object3D();
    Object.assign(segs, { isLine: true, isLineSegments: true, geometry, material: mat });
    lines.push(segs);
    return segs;
  }

  let pulse = null;
  let assembly = null;

  function dispose() {
    pulse?.dispose();
    assembly?.dispose();
    for (const seg of lines) {
      seg.removeFromParent();
      seg.geometry.dispose();
    }
    lines.length = 0;
    for (const mat of wires.values()) mat.dispose();
    wires.clear();
  }

  try {
    const grids = [
      { axis: 0, start: low.x + span.x / 50, step: span.x / 25, count: 25 },
      { axis: 1, start: low.y + span.y / 58, step: span.y / 29, count: 29 },
    ];
    let lineCount = 0;
    const baseline = Math.min(28, Math.floor(LINE_BUDGET / parts.length));
    const flexible = Math.max(0, LINE_BUDGET - baseline * parts.length);
    for (const part of parts) {
      const limit = Math.max(1, baseline + Math.floor((flexible * part.weight) / totalWeight));
      const optic = part.surface === 'optic';
      const depth = { axis: 2, start: part.depthFrom + part.depthSpan / 6, step: part.depthSpan / 3, count: 3 };
      const outline = createModelContourPositions(part.mesh.geometry, part.matrix, optic ? [depth, ...grids] : grids, limit);
      if (!outline.length) continue;
      const segs = makeLineSegments(outline, wireFor(part.surface));
      segs.layers.mask = part.mesh.layers.mask;
      segs.renderOrder = 10;
      segs.visible = false;
      part.mesh.add(segs);
      lineCount += outline.length / 6;
    }
    if (!lineCount) {
      dispose();
      return null;
    }

    pulse = createLensPulse(lens, lensCenter, low, high, wireColor);
    assembly = createAssemblyPowerUp(drawables, wires);

    function setLinesVisible(visible) {
      for (const seg of lines) seg.visible = visible;
    }

    function setWireStyle(colorHex, mode) {
      const hex = Number.isFinite(colorHex) ? (colorHex >>> 0) : DEFAULT_WIRE_COLOR;
      for (const [surface, mat] of wires.entries()) {
        mat.color.setHex(hex);
        if (mode === 'wire') {
          mat.opacity = surface === 'optic' ? 0.86 : 0.48;
        } else {
          mat.opacity = surface === 'optic' ? 0.62 : 0.32;
        }
      }
      pulse.setTintColor(hex);
      assembly.setBaseColor(hex);
    }

    function attachPulse() {
      if (pulse.isAttached) return;
      for (const wireMat of wires.values()) pulse.apply(wireMat, true);
      for (const solidMat of materials) pulse.apply(solidMat, false);
    }

    function detachPulse() {
      if (!pulse.isAttached) return;
      pulse.detach();
    }

    return {
      lineCount,
      drawables,
      wires,
      lines,
      pulse,
      assembly,
      setLinesVisible,
      setWireStyle,
      attachPulse,
      detachPulse,
      dispose,
    };
  } catch (error) {
    dispose();
    throw error;
  }
}

export function isSoftwareRenderer(renderer) {
  try {
    const gl = renderer?.getContext?.();
    if (!gl) return false;
    const debug = gl.getExtension('WEBGL_debug_renderer_info');
    if (!debug) return false;
    const label = String(gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) || '');
    return /swiftshader|llvmpipe|software|microsoft basic/i.test(label);
  } catch {
    return false;
  }
}

export function createWe2StageReveal({
  onState,
  initialMode = 'pulse',
  initialRailHidden = false,
  initialWireColor = DEFAULT_WIRE_COLOR,
  holdUntilHandoff = true,
} = {}) {
  let status = null;
  let cache = null;
  let cacheFailed = false;
  let mountMeshes = null;
  let software = null;

  let activeMode = VALID_MODES.has(initialMode) ? initialMode : 'pulse';
  let forceSoftware = false;
  let railHidden = Boolean(initialRailHidden);
  let railExplicit = false;
  let awaitingHandoff = Boolean(holdUntilHandoff) && (activeMode === 'pulse' || activeMode === 'assembly');
  let seamlessBootPulse = false;
  let handoffHoldSince = 0;
  let paused = false;
  let wireColor = Number.isFinite(initialWireColor) ? (initialWireColor >>> 0) : DEFAULT_WIRE_COLOR;

  let elapsed = 0;
  let lastFrame = undefined;
  let followup = undefined;
  let firstVoice = false;
  let lastProgress = 0;
  let lastPhase = 'waiting';
  let lastEmitMs = 0;

  let lastNext = null;
  let lastRenderer = null;
  let lastScene = null;
  let lastCamera = null;

  // While waiting for seamless boot handoff, keep running even while <main data-opening> holds startupSweep!
  const canPlay = () => !paused && status?.visible !== false && (!status?.opening || seamlessBootPulse);

  function cancelFollowup() {
    if (followup !== undefined) {
      clearTimeout(followup);
      followup = undefined;
    }
  }

  function emitState(phase, progress, extra = {}, force = false) {
    const now = performance.now();
    const minInterval = seamlessBootPulse && phase === 'sweep' ? 14 : 80;
    const changed = phase !== lastPhase || force;
    if (!changed && now - lastEmitMs < minInterval) return;
    lastPhase = phase;
    lastProgress = progress;
    lastEmitMs = now;
    onState?.({
      phase,
      mode: activeMode,
      progress,
      lineSegments: cache?.lineCount || 0,
      railHidden,
      software: Boolean(software),
      ...extra,
    });
  }

  function applyRailVisibility(progress = 1) {
    if (!mountMeshes) return;
    const autoShowMount = activeMode === 'assembly' && progress < 0.25 && !railExplicit;
    const hideMount = railHidden && !autoShowMount;
    for (const entry of mountMeshes) {
      entry.mesh.visible = hideMount ? false : entry.originalVisible;
    }
  }

  function ensureMountIndex(scene) {
    if (mountMeshes) return;
    const rail = scene.getObjectByName('550W translation axis');
    if (rail) mountMeshes = collectMountMeshes(rail);
  }

  function ensureContourCache(scene, camera) {
    if (cache) return cache;
    if (cacheFailed) return null;
    const rail = scene.getObjectByName('550W translation axis');
    if (!rail) return null;
    ensureMountIndex(scene);
    // Temporarily reveal mount meshes so inspection & assembly always include all 4 surfaces.
    if (mountMeshes) {
      for (const entry of mountMeshes) entry.mesh.visible = entry.originalVisible;
    }
    try {
      const model = inspectModel(rail, camera);
      cache = buildContourCache(model, wireColor);
      if (!cache) cacheFailed = true;
    } catch {
      cacheFailed = true;
      cache = null;
    }
    applyRailVisibility(lastProgress);
    return cache;
  }

  function enterSolid(reason) {
    cancelFollowup();
    activeMode = 'solid';
    seamlessBootPulse = false;
    lastFrame = undefined;
    if (cache) {
      cache.detachPulse();
      cache.setLinesVisible(false);
    }
    emitState('solid', 1, reason ? { reason } : {}, true);
  }

  function triggerImmediateRepaint() {
    if (paused || !lastNext || !lastRenderer || !lastScene || !lastCamera) return;
    try {
      if (lastRenderer.getContext?.()?.isContextLost?.()) return;
      render(lastNext, lastRenderer, lastScene, lastCamera, false);
    } catch {
      // Next native frame will recover.
    }
  }

  function setRevealMode(nextMode, { color, forceSoftware: forceSw, hold = false } = {}) {
    const normalized = VALID_MODES.has(nextMode) ? nextMode : 'solid';
    if (Number.isFinite(color)) {
      wireColor = color >>> 0;
    }
    if (typeof forceSw === 'boolean') {
      forceSoftware = forceSw;
    } else if (normalized !== 'solid') {
      forceSoftware = true;
    }

    cancelFollowup();
    activeMode = normalized;
    seamlessBootPulse = false;
    awaitingHandoff = Boolean(hold) && (activeMode === 'pulse' || activeMode === 'assembly');
    handoffHoldSince = awaitingHandoff ? performance.now() : 0;
    elapsed = 0;
    lastFrame = undefined;

    if (activeMode === 'solid') {
      if (cache) {
        cache.detachPulse();
        cache.setLinesVisible(false);
      }
      emitState('solid', 1, { reason: 'user' }, true);
    } else if (cache) {
      cache.setWireStyle(wireColor, activeMode);
      if (activeMode === 'pulse') {
        cache.setLinesVisible(true);
        cache.attachPulse();
      } else {
        cache.detachPulse();
        cache.setLinesVisible(true);
      }
      emitState('wireframe', 0, {}, true);
    } else {
      emitState('wireframe', 0, {}, true);
    }

    triggerImmediateRepaint();
  }

  function releaseHandoff({ mode: nextMode, color, forceSoftware: forceSw, seamlessBoot = false } = {}) {
    const targetMode = VALID_MODES.has(nextMode) ? nextMode : activeMode;
    if (Number.isFinite(color)) wireColor = color >>> 0;
    if (typeof forceSw === 'boolean') forceSoftware = forceSw;
    awaitingHandoff = false;
    seamlessBootPulse = Boolean(seamlessBoot) && targetMode === 'pulse';
    handoffHoldSince = 0;
    activeMode = targetMode;
    elapsed = seamlessBootPulse ? HOLD_MS : 0;
    lastFrame = undefined;
    cancelFollowup();
    if (activeMode === 'solid') {
      enterSolid('handoff');
    } else {
      emitState('wireframe', 0, {}, true);
    }
    triggerImmediateRepaint();
  }

  function setRailHidden(hidden, { explicit = true } = {}) {
    railHidden = Boolean(hidden);
    if (explicit) railExplicit = true;
    applyRailVisibility(lastProgress);
    emitState(lastPhase, lastProgress, {}, true);
    triggerImmediateRepaint();
  }

  function setWireColor(color) {
    if (!Number.isFinite(color)) return;
    wireColor = color >>> 0;
    if (cache) cache.setWireStyle(wireColor, activeMode);
    if (activeMode !== 'solid') triggerImmediateRepaint();
  }

  function setPaused(nextPaused) {
    const next = Boolean(nextPaused);
    if (next === paused) return;
    paused = next;
    if (paused) {
      cancelFollowup();
      lastFrame = undefined;
    } else {
      lastFrame = undefined;
      triggerImmediateRepaint();
    }
  }

  function render(next, renderer, scene, camera, nativeFrame = true) {
    lastNext = next;
    lastRenderer = renderer;
    lastScene = scene;
    lastCamera = camera;

    cancelFollowup();
    if (paused) return;

    if (software === null) software = isSoftwareRenderer(renderer);
    ensureMountIndex(scene);

    // Boot straight to solid on software WebGL unless user explicitly triggered WIRE / PULSE / ASSEM.
    if (software && !forceSoftware && activeMode !== 'solid') {
      enterSolid('software');
    }

    if (activeMode === 'solid') {
      if (cache) {
        cache.detachPulse();
        cache.setLinesVisible(false);
      }
      applyRailVisibility(1);
      if (lastPhase !== 'solid') emitState('solid', 1, {}, true);
      return next(scene, camera);
    }

    try {
      const res = ensureContourCache(scene, camera);
      if (!res) {
        enterSolid('unavailable');
        applyRailVisibility(1);
        return next(scene, camera);
      }

      if (activeMode === 'wire') {
        res.detachPulse();
        res.setWireStyle(wireColor, 'wire');
        res.setLinesVisible(true);
        applyRailVisibility(0);
        try {
          for (const entry of res.drawables) entry.mesh.layers.mask = 0;
          next(scene, camera);
        } finally {
          for (const entry of res.drawables) entry.mesh.layers.mask = entry.layers;
        }
        emitState('wireframe', 0, {}, lastPhase !== 'wireframe');
        return;
      }

      // Animated 'pulse' or 'assembly' sweep (0 -> 1)
      const now = performance.now();
      const playing = canPlay();
      if (awaitingHandoff) {
        if (!handoffHoldSince) handoffHoldSince = now;
        if (now - handoffHoldSince > 5500) {
          awaitingHandoff = false;
          handoffHoldSince = 0;
          elapsed = 0;
          lastFrame = undefined;
        }
      }
      if (!awaitingHandoff && playing && lastFrame !== undefined) {
        elapsed += Math.min(now - lastFrame, MAX_FRAME_MS);
      }
      const duration = activeMode === 'assembly' ? ASSEMBLY_MS : SWEEP_MS;
      const progress = awaitingHandoff ? 0 : Math.max(0, (elapsed - HOLD_MS) / duration);

      if (progress < 1) {
        res.setLinesVisible(!seamlessBootPulse);
        applyRailVisibility(progress);
        let sample = {};
        const charge = awaitingHandoff ? 0.38 : (elapsed / HOLD_MS);
        if (activeMode === 'pulse') {
          res.setWireStyle(wireColor, 'pulse');
          res.attachPulse();
          sample = { pulse: res.pulse.update(camera, progress, charge) };
          next(scene, camera);
        } else {
          res.detachPulse();
          res.setWireStyle(wireColor, 'assembly');
          sample = { assembly: res.assembly.draw(() => next(scene, camera), progress) };
        }
        const paintedAt = performance.now();
        lastFrame = (!awaitingHandoff && playing) ? (lastFrame === undefined ? paintedAt : now) : undefined;
        emitState(progress > 0 ? 'sweep' : 'wireframe', progress, sample);
        const cost = paintedAt - now;
        if (!awaitingHandoff && nativeFrame && playing && !firstVoice && cost < MAX_FOLLOWUP_PAINT_MS) {
          followup = setTimeout(() => {
            if (paused || awaitingHandoff || activeMode === 'solid' || activeMode === 'wire' || firstVoice || !canPlay()) return;
            if (renderer.getContext?.()?.isContextLost?.()) {
              lastFrame = undefined;
            } else {
              render(next, renderer, scene, camera, false);
            }
          }, FOLLOWUP_FRAME_MS);
        }
        return;
      }

      enterSolid('completed');
      applyRailVisibility(1);
      return next(scene, camera);
    } catch (error) {
      enterSolid('unavailable');
      applyRailVisibility(1);
      emitState('solid', 1, { reason: 'unavailable', detail: error?.message }, true);
      return next(scene, camera);
    }
  }

  return {
    render,
    setRevealMode,
    releaseHandoff,
    setRailHidden,
    setWireColor,
    setPaused,
    getState() {
      return {
        phase: lastPhase,
        mode: activeMode,
        progress: lastProgress,
        lineSegments: cache?.lineCount || 0,
        railHidden,
        paused,
        software: Boolean(software),
      };
    },
    setStatus(current) {
      status = current;
      if (!canPlay()) {
        cancelFollowup();
        lastFrame = undefined;
      }
      if (status?.reduced && !forceSoftware && (activeMode === 'pulse' || activeMode === 'assembly')) {
        enterSolid('reduced');
      }
    },
    setFirstVoice(active) {
      firstVoice = Boolean(active);
      if (firstVoice) cancelFollowup();
    },
  };
}
