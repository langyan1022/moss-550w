import { createModelContourPositions } from './stage-reveal-lines.js';
import { createLensPulse } from './stage-reveal-pulse.js';
import { createAssemblyPowerUp } from './stage-reveal-assembly.js';

const HOLD_MS = 380;
const SWEEP_MS = 2350;
const ASSEMBLY_MS = 2850;
const MAX_FRAME_MS = 120;
const FOLLOWUP_FRAME_MS = 16;
const MAX_FOLLOWUP_PAINT_MS = 160;
const LINE_BUDGET = 26000;
const OPTICS_GROUPS = new Set(['front-outer-ring', 'front-inner-ring', 'fixed-optical-center']);
const WIRE_COLOR = 0x4fd0e6;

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

function inspectModel(rail, camera, mode) {
  rail.updateWorldMatrix(true, true);
  const origin = rail.matrixWorld.clone().invert();
  const Vector = rail.position.constructor;
  const low = new Vector(Infinity, Infinity, Infinity);
  const high = new Vector(-Infinity, -Infinity, -Infinity);
  const parts = [];
  const materials = new Set();
  const drawables = [];
  let planeSource, geometrySource, lens;
  rail.traverseVisible((mesh) => {
    if (!mesh.isMesh || !mesh.layers.test(camera.layers) || !mesh.geometry.getAttribute('position')?.count) return;
    const surfaces = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const surface of surfaces) materials.add(surface);
    if (mesh.geometry.type === 'PlaneGeometry' && mesh.material.isMeshBasicMaterial) planeSource = mesh;
    if (mesh.geometry.type === 'BufferGeometry') geometrySource = mesh.geometry;
    const surface = contourSurface(mesh, rail);
    if (surface === 'optic' && mesh.userData?.coatedWindow) lens = mesh;
    if (mode === 'assembly') {
      drawables.push({ mesh, material: mesh.material, layers: mesh.layers.mask, surface: surface ?? 'body' });
    }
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

function createResources(model, camera, mode) {
  const { low, high, lens, lensCenter, geometrySource, planeSource, parts } = model;
  const Geometry = geometrySource.constructor;
  const Attribute = planeSource.geometry.getAttribute('position').constructor;
  const Material = planeSource.material.constructor;
  const Object3D = Object.getPrototypeOf(planeSource.constructor);
  const span = high.clone().sub(low);
  const totalWeight = parts.reduce((sum, part) => sum + part.weight, 0);
  if (!(span.x > 0 && span.y > 0 && totalWeight > 0)) return null;

  const pulse = createLensPulse(lens, lensCenter, low, high, WIRE_COLOR);
  let assembly = null;
  const wires = new Map();
  const meshes = [];

  function wireFor(surface) {
    const key = mode === 'pulse' && surface !== 'optic' ? 'housing' : surface;
    if (!wires.has(key)) {
      const opacity = surface === 'optic' ? 0.76 : 0.44;
      const wire = new Material({ color: WIRE_COLOR, fog: false, toneMapped: false, transparent: true, depthWrite: false, opacity });
      wires.set(key, wire);
      pulse.apply(wire, true);
    }
    return wires.get(key);
  }
  function lineSegments(positions, surface) {
    const geometry = new Geometry().setAttribute('position', new Attribute(positions, 3));
    const lines = new Object3D();
    // Use the same native Object3D and the renderer's LineSegments draw path.
    Object.assign(lines, { isLine: true, isLineSegments: true, geometry, material: surface });
    meshes.push(lines);
    return lines;
  }
  function dispose() {
    pulse?.dispose();
    assembly?.dispose();
    for (const object of meshes) {
      object.removeFromParent();
      object.geometry.dispose();
    }
    for (const surface of wires.values()) surface.dispose();
  }

  try {
    const grids = [
      { axis: 0, start: low.x + span.x / 50, step: span.x / 25, count: 25 },
      { axis: 1, start: low.y + span.y / 58, step: span.y / 29, count: 29 },
    ];
    let lineCount = 0;
    const baseline = Math.min(28, Math.floor(LINE_BUDGET / parts.length));
    const flexible = LINE_BUDGET - baseline * parts.length;
    for (const part of parts) {
      const limit = baseline + Math.floor(flexible * part.weight / totalWeight);
      const optic = part.surface === 'optic';
      const depth = { axis: 2, start: part.depthFrom + part.depthSpan / 6, step: part.depthSpan / 3, count: 3 };
      const outline = createModelContourPositions(part.mesh.geometry, part.matrix, optic ? [depth, ...grids] : grids, limit);
      if (!outline.length) continue;
      const lines = lineSegments(outline, wireFor(part.surface));
      lines.layers.mask = part.mesh.layers.mask;
      lines.renderOrder = 10;
      part.mesh.add(lines);
      lineCount += outline.length / 6;
    }
    if (!lineCount) { dispose(); return null; }

    for (const surface of model.materials) pulse.apply(surface, false);
    if (mode === 'assembly') assembly = createAssemblyPowerUp(model.drawables, wires);
    function draw(next, scene, progress, charge) {
      if (assembly) {
        pulse.update(camera, progress, charge, 'assembly');
        return { assembly: assembly.draw(() => next(scene, camera), progress) };
      }
      const sample = pulse.update(camera, progress, charge, 'pulse');
      next(scene, camera);
      return { pulse: sample };
    }
    return { draw, dispose, lineCount };
  } catch (error) {
    dispose();
    throw error;
  }
}

function isSoftwareRenderer(renderer) {
  const gl = renderer.getContext();
  const debug = gl.getExtension('WEBGL_debug_renderer_info');
  return debug && /swiftshader|llvmpipe|software|microsoft basic/i.test(gl.getParameter(debug.UNMASKED_RENDERER_WEBGL));
}

export function createStageModelReveal({ onState, mode = 'pulse' }) {
  let status, resources, lastFrame, followup;
  let elapsed = 0, terminal = false, firstVoice = false;
  const canPlay = () => status?.visible && !status.opening;
  function cancelFollowup() {
    clearTimeout(followup);
    followup = undefined;
  }
  function finish(reason, detail) {
    if (terminal) return;
    terminal = true;
    cancelFollowup();
    resources?.dispose();
    resources = null;
    onState({ phase: 'solid', progress: 1, lineSegments: 0, reason, detail });
  }

  function render(next, renderer, scene, camera, nativeFrame = true) {
    cancelFollowup();
    if (terminal) return next(scene, camera);
    try {
      if (!resources) {
        if (isSoftwareRenderer(renderer)) finish('software');
        else {
          const rail = scene.getObjectByName('550W translation axis');
          const model = rail && inspectModel(rail, camera, mode);
          resources = model && createResources(model, camera, mode);
          if (!resources) finish('unavailable');
        }
      }
      if (resources) {
        const now = performance.now();
        const playing = canPlay();
        if (playing && lastFrame !== undefined) elapsed += Math.min(now - lastFrame, MAX_FRAME_MS);
        const duration = mode === 'assembly' ? ASSEMBLY_MS : SWEEP_MS;
        const progress = Math.max(0, (elapsed - HOLD_MS) / duration);
        if (progress < 1) {
          const sample = resources.draw(next, scene, progress, elapsed / HOLD_MS);
          const paintedAt = performance.now();
          // Exclude the cold shader compile from the first visible interval.
          lastFrame = playing ? (lastFrame === undefined ? paintedAt : now) : undefined;
          onState({ phase: progress ? 'sweep' : 'wireframe', progress, lineSegments: resources.lineCount, ...sample });
          const cost = paintedAt - now;
          // Maintain smooth 60fps sweep cadence while reveal is actively playing.
          if (playing && !firstVoice && cost < MAX_FOLLOWUP_PAINT_MS) {
            followup = setTimeout(() => { // fui-lint-ignore: R15 bounded 60fps reveal sweep cadence; auto-terminates at progress >= 1
              if (terminal || firstVoice || !canPlay()) return;
              if (renderer.getContext().isContextLost()) lastFrame = undefined;
              else render(next, renderer, scene, camera, false);
            }, FOLLOWUP_FRAME_MS);
          }
          return;
        }
        finish('completed');
      }
    } catch (error) {
      finish('unavailable', error?.message);
    }
    return next(scene, camera);
  }

  return {
    render,
    setStatus(current) {
      status = current;
      if (!canPlay()) {
        cancelFollowup();
        lastFrame = undefined;
      }
      if (status.reduced) finish('reduced');
    },
    setFirstVoice(active) {
      firstVoice = active;
      if (active) cancelFollowup();
    },
  };
}
