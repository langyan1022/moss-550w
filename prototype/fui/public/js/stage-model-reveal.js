import { createModelContourPositions } from './stage-reveal-lines.js';

const HOLD_MS = 320;
const SWEEP_MS = 1420;
const MAX_FRAME_MS = 120;
const LINE_BUDGET = 26000;
const OPTICS_GROUPS = new Set(['front-outer-ring', 'front-inner-ring', 'fixed-optical-center']);
const WIRE_COLOR = 0x56d9ec;

function contourSurface(mesh, rail) {
  for (let node = mesh; node && node !== rail; node = node.parent) {
    if (OPTICS_GROUPS.has(node.name)) return 'optic';
    if (node.userData?.exteriorGroup) return 'housing';
  }
  return null;
}

function meshBounds(mesh, matrix, axis, low, high) {
  const geometry = mesh.geometry;
  if (!geometry.boundingBox) geometry.computeBoundingBox();
  const { min, max } = geometry.boundingBox;
  const corner = low.clone();
  const partLow = low.clone().set(Infinity, Infinity, Infinity);
  const partHigh = high.clone().set(-Infinity, -Infinity, -Infinity);
  let from = Infinity, to = -Infinity;
  for (const x of [min.x, max.x]) for (const y of [min.y, max.y]) for (const z of [min.z, max.z]) {
    corner.set(x, y, z).applyMatrix4(matrix);
    partLow.min(corner);
    partHigh.max(corner);
    const distance = corner.dot(axis);
    from = Math.min(from, distance);
    to = Math.max(to, distance);
  }
  if (!Number.isFinite(from) || !Number.isFinite(to)) return null;
  low.min(partLow);
  high.max(partHigh);
  const span = partHigh.sub(partLow);
  const weight = Math.sqrt(span.x * span.y + span.x * span.z + span.y * span.z);
  return { mesh, matrix, from, to, weight, depthFrom: partLow.z, depthSpan: span.z };
}

function inspectModel(rail, camera) {
  rail.updateWorldMatrix(true, true);
  const origin = rail.matrixWorld.clone().invert();
  const Vector = rail.position.constructor;
  const axis = new Vector(1, 0.16, 0.13).normalize();
  const low = new Vector(Infinity, Infinity, Infinity);
  const high = new Vector(-Infinity, -Infinity, -Infinity);
  const parts = [];
  const materials = new Set();
  let planeSource, geometrySource;
  rail.traverseVisible((mesh) => {
    if (!mesh.isMesh || !mesh.layers.test(camera.layers) || !mesh.geometry.getAttribute('position')?.count) return;
    const surfaces = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const surface of surfaces) materials.add(surface);
    if (mesh.geometry.type === 'PlaneGeometry' && mesh.material.isMeshBasicMaterial) planeSource = mesh;
    if (mesh.geometry.type === 'BufferGeometry') geometrySource = mesh.geometry;
    const surface = contourSurface(mesh, rail);
    if (!surface) return;
    const matrix = origin.clone().multiply(mesh.matrixWorld);
    const part = meshBounds(mesh, matrix, axis, low, high);
    if (part) parts.push({ ...part, surface });
  });
  if (!parts.length || !planeSource || !geometrySource) return null;
  return {
    axis, low, high, parts, materials, planeSource, geometrySource,
    start: Math.min(...parts.map(part => part.from)),
    end: Math.max(...parts.map(part => part.to)),
  };
}

function createResources(rail, model, camera) {
  const { low, high, axis, geometrySource, planeSource, parts } = model;
  const Geometry = geometrySource.constructor;
  const Attribute = planeSource.geometry.getAttribute('position').constructor;
  const Material = planeSource.material.constructor;
  const Object3D = Object.getPrototypeOf(rail.constructor);
  const Mesh = planeSource.constructor;
  const span = high.clone().sub(low);
  const center = low.clone().lerp(high, 0.5);
  const width = span.z * 1.13 + span.x * 0.11;
  const height = span.y * 1.06;
  const totalWeight = parts.reduce((sum, part) => sum + part.weight, 0);
  if (!(width > 0 && height > 0 && totalWeight > 0)) return null;

  const meshes = [];
  const materials = [];
  const clip = { normal: axis.clone(), constant: 0 };
  const solidClip = { normal: axis.clone(), constant: 0 };
  const material = (options) => {
    const value = new Material({ color: WIRE_COLOR, fog: false, toneMapped: false, transparent: true, depthWrite: false, ...options });
    materials.push(value);
    return value;
  };
  function lineSegments(positions, surface) {
    const geometry = new Geometry().setAttribute('position', new Attribute(positions, 3));
    const lines = new Object3D();
    // Use the same native Object3D and the renderer's LineSegments draw path.
    Object.assign(lines, { isLine: true, isLineSegments: true, geometry, material: surface });
    meshes.push(lines);
    return lines;
  }
  function dispose() {
    for (const object of meshes) {
      object.removeFromParent();
      object.geometry.dispose();
    }
    for (const surface of materials) surface.dispose();
  }

  try {
    const wire = material({ opacity: 0.40, clippingPlanes: [clip] });
    const opticWire = material({ opacity: 0.72, clippingPlanes: [clip] });
    const grids = [
      { axis: 0, start: low.x + span.x / 58, step: span.x / 29, count: 29 },
      { axis: 1, start: low.y + span.y / 66, step: span.y / 33, count: 33 },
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
      const lines = lineSegments(outline, optic ? opticWire : wire);
      lines.layers.mask = part.mesh.layers.mask;
      lines.renderOrder = 10;
      part.mesh.add(lines);
      lineCount += outline.length / 6;
    }
    if (!lineCount) { dispose(); return null; }

    const sheet = new Mesh(new planeSource.geometry.constructor(width, height), material({ opacity: 0.045, side: 2 }));
    meshes.push(sheet);
    sheet.layers.mask = camera.layers.mask;
    sheet.quaternion.setFromUnitVectors(axis.clone().set(0, 0, 1), axis);
    const left = -width / 2, bottom = -height / 2;
    const corners = [[left, bottom, 0], [-left, bottom, 0], [-left, -bottom, 0], [left, -bottom, 0]];
    const border = lineSegments(new Float32Array(corners.flatMap((position, index) => [...position, ...corners[(index + 1) % 4]])),
      material({ opacity: 0.37 }));
    sheet.renderOrder = 11;
    border.renderOrder = 12;
    border.layers.mask = camera.layers.mask;
    sheet.add(border);
    rail.add(sheet);

    const worldPoint = center.clone();
    const originalPlanes = [...model.materials].map(surface => [surface, surface.clippingPlanes, [...(surface.clippingPlanes || []), solidClip]]);
    const margin = (model.end - model.start) * 0.023;
    const start = model.start - margin, end = model.end + margin;
    function draw(next, renderer, scene, progress) {
      const t = progress * progress * (3 - 2 * progress);
      const position = start + (end - start) * t;
      sheet.visible = progress > 0;
      sheet.position.copy(center).addScaledVector(axis, position - center.dot(axis));
      rail.updateWorldMatrix(true, false);
      worldPoint.copy(sheet.position).applyMatrix4(rail.matrixWorld);
      clip.normal.copy(axis).transformDirection(rail.matrixWorld);
      clip.constant = -clip.normal.dot(worldPoint);
      solidClip.normal.copy(clip.normal).negate();
      solidClip.constant = -clip.constant;
      const clipping = renderer.localClippingEnabled;
      renderer.localClippingEnabled = true;
      try {
        for (const [surface, , planes] of originalPlanes) surface.clippingPlanes = planes;
        next(scene, camera);
      } finally {
        for (const [surface, original] of originalPlanes) surface.clippingPlanes = original;
        renderer.localClippingEnabled = clipping;
      }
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

export function createStageModelReveal({ onState }) {
  let status, resources, lastFrame;
  let elapsed = 0, terminal = false;
  function finish(reason) {
    if (terminal) return;
    terminal = true;
    resources?.dispose();
    resources = null;
    onState({ phase: 'solid', progress: 1, lineSegments: 0, reason });
  }

  return {
    setStatus(current) {
      status = current;
      if (!status.visible || status.opening) lastFrame = undefined;
      if (status.reduced) finish('reduced');
    },
    render(next, renderer, scene, camera) {
      if (terminal) return next(scene, camera);
      try {
        if (!resources) {
          if (isSoftwareRenderer(renderer)) {
            finish('software');
          } else {
            const rail = scene.getObjectByName('550W translation axis');
            const model = rail && inspectModel(rail, camera);
            resources = model && createResources(rail, model, camera);
            if (!resources) finish('unavailable');
          }
        }
        if (resources) {
          const playing = status?.visible && !status.opening;
          if (playing && lastFrame !== undefined) elapsed += Math.min(performance.now() - lastFrame, MAX_FRAME_MS);
          const progress = Math.max(0, (elapsed - HOLD_MS) / SWEEP_MS);
          if (progress < 1) {
            resources.draw(next, renderer, scene, progress);
            // The first clipped frame can compile shaders. That time is invisible to the user.
            lastFrame = playing ? performance.now() : undefined;
            onState({ phase: progress ? 'sweep' : 'wireframe', progress, lineSegments: resources.lineCount });
            return;
          }
          finish('completed');
        }
      } catch {
        finish('unavailable');
      }
      return next(scene, camera);
    },
  };
}
