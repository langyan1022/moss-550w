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

const HOLD_MS = 650;
const SWEEP_MS = 2300;
const ASSEMBLY_MS = 2800;
const MAX_FRAME_MS = 120;
const FOLLOWUP_FRAME_MS = 33;
const MAX_FOLLOWUP_PAINT_MS = 180;
const LINE_BUDGET = 26000;
const OPTICS_GROUPS = new Set(['front-outer-ring', 'front-inner-ring', 'fixed-optical-center']);
const DEFAULT_WIRE_COLOR = 0x7bc9e8;
const VALID_MODES = new Set(['solid', 'wire', 'pulse', 'assembly']);
const ASSEMBLY_STEPS = [
  { id: 'mount', end: 0.22, color: 0x90ebff },
  { id: 'arm', end: 0.48, color: 0x55baff },
  { id: 'body', end: 0.78, color: 0x9ceaff },
  { id: 'optic', end: 0.98, color: 0xff784e },
];

function createZeroCompileAssembly(drawables, wires) {
  const groups = ASSEMBLY_STEPS.map((step, index) => {
    const wire = wires.get(step.id);
    const objects = drawables.filter((entry) => entry.surface === step.id);
    if (!wire || !objects.length) return null;
    return {
      ...step,
      start: ASSEMBLY_STEPS[index - 1]?.end ?? 0,
      wire,
      baseColor: wire.color.clone(),
      glow: wire.color.clone().setHex(step.color),
      baseOpacity: wire.opacity,
      objects,
    };
  }).filter(Boolean);

  function setBaseColor(hex) {
    if (!Number.isFinite(hex)) return;
    for (const group of groups) group.baseColor.setHex(hex);
  }

  function draw(renderFn, progress) {
    const step = groups.find((group) => progress < group.end) ?? groups.at(-1);
    let partProgress = 0;
    try {
      for (const group of groups) {
        const local = Math.min(1, Math.max(0, (progress - group.start) / Math.max(0.001, group.end - group.start)));
        if (group === step) partProgress = local;
        if (local <= 0) {
          group.wire.opacity = group.baseOpacity * 0.72;
          group.wire.color.copy(group.baseColor);
          for (const { mesh } of group.objects) mesh.layers.mask = 0;
        } else if (local < 0.52) {
          const charge = local / 0.52;
          group.wire.opacity = Math.min(0.96, group.baseOpacity + 0.55 * charge);
          group.wire.color.copy(group.baseColor).lerp(group.glow, 0.35 + 0.65 * charge);
          for (const { mesh } of group.objects) mesh.layers.mask = 0;
        } else if (local < 1) {
          const dissolve = (local - 0.52) / 0.48;
          group.wire.opacity = 0.94 * (1 - dissolve * dissolve);
          group.wire.color.copy(group.glow);
        } else {
          group.wire.opacity = 0;
        }
      }
      renderFn();
    } finally {
      for (const { mesh, layers } of drawables) mesh.layers.mask = layers;
    }
    return { part: step?.id || 'optic', partProgress };
  }

  return { draw, setBaseColor, dispose() {} };
}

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
  const assemblyWires = new Map();
  const lines = [];
  let wireSetMode = 'pulse';

  function makeWireMaterial(surface) {
    const opacity = surface === 'optic' ? 0.62 : 0.32;
    return new Material({
      color: wireColor,
      fog: false,
      toneMapped: false,
      transparent: true,
      depthWrite: false,
      opacity,
    });
  }

  function wireFor(surface) {
    if (!wires.has(surface)) {
      wires.set(surface, makeWireMaterial(surface));
    }
    if (!assemblyWires.has(surface)) {
      assemblyWires.set(surface, makeWireMaterial(surface));
    }
    return wires.get(surface);
  }

  function makeLineSegments(positions, mat, surface) {
    const geometry = new Geometry().setAttribute('position', new Attribute(positions, 3));
    const segs = new Object3D();
    Object.assign(segs, { isLine: true, isLineSegments: true, geometry, material: mat });
    lines.push({ seg: segs, surface });
    return segs;
  }

  let pulse = null;
  let assembly = null;

  function dispose() {
    pulse?.dispose();
    assembly?.dispose();
    for (const { seg } of lines) {
      seg.removeFromParent();
      seg.geometry.dispose();
    }
    lines.length = 0;
    for (const mat of wires.values()) mat.dispose();
    wires.clear();
    for (const mat of assemblyWires.values()) mat.dispose();
    assemblyWires.clear();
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
      const segs = makeLineSegments(outline, wireFor(part.surface), part.surface);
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
    assembly = createZeroCompileAssembly(drawables, assemblyWires);

    function setLinesVisible(visible) {
      for (const { seg } of lines) seg.visible = visible;
    }

    function setWireMaterialSet(setMode) {
      const nextSet = setMode === 'assembly' ? 'assembly' : 'pulse';
      if (wireSetMode === nextSet) return;
      wireSetMode = nextSet;
      const map = nextSet === 'assembly' ? assemblyWires : wires;
      for (const { seg, surface } of lines) {
        const mat = map.get(surface);
        if (mat) seg.material = mat;
      }
    }

    function setWireStyle(colorHex, mode) {
      const hex = Number.isFinite(colorHex) ? (colorHex >>> 0) : DEFAULT_WIRE_COLOR;
      for (const map of [wires, assemblyWires]) {
        for (const [surface, mat] of map.entries()) {
          mat.color.setHex(hex);
          if (mode === 'wire') {
            mat.opacity = surface === 'optic' ? 0.88 : 0.50;
          } else {
            mat.opacity = surface === 'optic' ? 0.80 : 0.44;
          }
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

    function setSolidPassthrough(camera) {
      // Keep pulse shaders attached so SOLID/WIRE/PULSE/ASSEM switch in 0ms without D3D11 recompilation stalls.
      if (pulse.isAttached && camera) {
        pulse.update(camera, 5, 0);
      }
    }

    function detachPulse() {
      if (!pulse.isAttached) return;
      pulse.detach();
    }

    return {
      lineCount,
      drawables,
      wires,
      assemblyWires,
      lines,
      pulse,
      assembly,
      setLinesVisible,
      setWireMaterialSet,
      setWireStyle,
      attachPulse,
      setSolidPassthrough,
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

  // When holdUntilHandoff is false, <main data-opening> only holds moss-view.js startupSweep while our reveal plays.
  const canPlay = () => !paused && status?.visible !== false && !awaitingHandoff;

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
      cache.setSolidPassthrough(lastCamera);
      cache.setLinesVisible(false);
    }
    emitState('solid', 1, reason ? { reason } : {}, true);
  }

  function triggerImmediateRepaint() {
    if (paused || !lastNext || !lastRenderer || !lastScene || !lastCamera) return;
    const paint = () => {
      if (paused || !lastNext || !lastRenderer || !lastScene || !lastCamera) return;
      try {
        if (lastRenderer.getContext?.()?.isContextLost?.()) return;
        render(lastNext, lastRenderer, lastScene, lastCamera, false);
      } catch {
        // Next native frame will recover.
      }
    };
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(paint);
    } else {
      paint();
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
        cache.setSolidPassthrough(lastCamera);
        cache.setLinesVisible(false);
      }
      emitState('solid', 1, { reason: 'user' }, true);
    } else if (cache) {
      cache.setWireStyle(wireColor, activeMode);
      cache.attachPulse();
      if (activeMode === 'pulse' || activeMode === 'wire') {
        cache.setWireMaterialSet('pulse');
        cache.setLinesVisible(true);
      } else {
        cache.setSolidPassthrough(lastCamera);
        cache.setWireMaterialSet('assembly');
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
    seamlessBootPulse = false;
    handoffHoldSince = 0;
    activeMode = targetMode;
    elapsed = seamlessBoot && targetMode === 'pulse' ? HOLD_MS : 0;
    lastFrame = undefined;
    cancelFollowup();
    if (activeMode === 'solid') {
      enterSolid('handoff');
    } else {
      emitState('wireframe', 0, {}, true);
    }
    triggerImmediateRepaint();
  }

  function exportContours() {
    if (!lastScene || !lastCamera) return null;
    const res = cache || ensureContourCache(lastScene, lastCamera);
    if (!res) return null;
    lastScene.updateMatrixWorld(true);
    lastCamera.updateMatrixWorld(true);
    const groups = { mount: [], arm: [], body: [], optic: [] };
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (const { seg, surface } of res.lines) {
      const arr = seg.geometry?.getAttribute?.('position')?.array;
      const m = seg.matrixWorld?.elements;
      if (!arr || !m) continue;
      const bucket = groups[surface] || groups.body;
      for (let i = 0; i + 5 < arr.length; i += 6) {
        for (let k = 0; k < 2; k += 1) {
          const x = arr[i + k * 3], y = arr[i + k * 3 + 1], z = arr[i + k * 3 + 2];
          const wx = m[0] * x + m[4] * y + m[8] * z + m[12];
          const wy = m[1] * x + m[5] * y + m[9] * z + m[13];
          const wz = m[2] * x + m[6] * y + m[10] * z + m[14];
          if (wx < minX) minX = wx; if (wx > maxX) maxX = wx;
          if (wy < minY) minY = wy; if (wy > maxY) maxY = wy;
          if (wz < minZ) minZ = wz; if (wz > maxZ) maxZ = wz;
          bucket.push(wx, wy, wz);
        }
      }
    }
    let lensWorld = [0, 0, 0];
    const rail = lastScene.getObjectByName('550W translation axis');
    if (rail) {
      rail.traverse((mesh) => {
        if (mesh.isMesh && mesh.userData?.coatedWindow) {
          if (!mesh.geometry.boundingSphere) mesh.geometry.computeBoundingSphere();
          const c = mesh.geometry.boundingSphere.center.clone().applyMatrix4(mesh.matrixWorld);
          lensWorld = [c.x, c.y, c.z];
        }
      });
    }
    return {
      fov: lastCamera.fov,
      near: lastCamera.near,
      far: lastCamera.far,
      mountTop: lastCamera.userData?.mountTop ?? null,
      mountAnchor: lastCamera.userData?.mountAnchor ?? null,
      viewMatrix: Array.from(lastCamera.matrixWorldInverse.elements),
      lensWorld,
      min: [minX, minY, minZ],
      max: [maxX, maxY, maxZ],
      groups,
    };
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
    // Pass through auxiliary scenes (e.g. H50 OLED texture / PMREM) untouched
    if (!scene?.getObjectByName?.('550W translation axis')) {
      return next(scene, camera);
    }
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
        cache.setSolidPassthrough(camera);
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
        res.attachPulse();
        res.setWireMaterialSet('pulse');
        res.setWireStyle(wireColor, 'wire');
        res.setLinesVisible(true);
        res.pulse.update(camera, 0, 0);
        applyRailVisibility(0);
        next(scene, camera);
        if (lastPhase !== 'wireframe') emitState('wireframe', 0, {}, true);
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
          res.attachPulse();
          res.setWireMaterialSet('pulse');
          res.setWireStyle(wireColor, 'pulse');
          sample = { pulse: res.pulse.update(camera, progress, charge) };
          next(scene, camera);
        } else {
          res.attachPulse();
          res.setSolidPassthrough(camera);
          res.setWireMaterialSet('assembly');
          res.setWireStyle(wireColor, 'assembly');
          sample = { assembly: res.assembly.draw(() => next(scene, camera), progress) };
        }
        const paintedAt = performance.now();
        lastFrame = (!awaitingHandoff && playing) ? (lastFrame === undefined ? paintedAt : now) : undefined;
        emitState(progress > 0 ? 'sweep' : 'wireframe', progress, sample);
        const cost = paintedAt - now;
        if (!awaitingHandoff && playing && !firstVoice && cost < MAX_FOLLOWUP_PAINT_MS) {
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
      res.setSolidPassthrough(camera);
      res.setLinesVisible(false);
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
    exportContours,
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
