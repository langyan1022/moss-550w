/**
 * Real-GLB 550W Progressive Looping CAD Wireframe Boot Renderer.
 *
 * Uses `./vendor/models/550w-hologram.json` (224 KB, extracted directly from the
 * official `moss-exterior.glb` + `moss-tof.glb` via Blender 5.2) projected with
 * the exact same 29° FOV + `fitMossCamera` top-mount alignment used by the real
 * 550W WebGL entity in `interview` mode — so the boot wireframe and the loaded
 * 3D PBR entity align 1:1 in-place with zero silhouette jump!
 *
 * Animation cycle:
 *  - Pass 1 (~2.8s): Slow bottom-up progressive stroke-by-stroke CAD drafting
 *    with a luminous leading crest and dual-ring red TOF lens ignition.
 *  - Continuous loop (while 44 MB GLB still downloads): Keeps a crisp dimmed
 *    architectural ghost blueprint while continuously re-sketching the glowing
 *    wireframe front so the stage never freezes.
 *  - Seamless finish-to-handoff (`requestHandoff()`): Smoothly completes the
 *    active wireframe silhouette to 100% illuminated state, then invokes callback
 *    so the real 3D WebGL entity cross-fades in-place and fires its wireframe→solid
 *    pulse/assembly reveal.
 */

const HOLOGRAM_URL = './vendor/models/550w-hologram.json';
const FOV_DEG = 29;
const FIT_ASPECT = 0.63;
const DIST_MULT = 2.36;
const DIR_Y = 0.24;
const MOUNT_TOP_PAD = -0.025;
const DRAW_PASS_MS = 2800;
const LOOP_HOLD_MS = 380;
const HANDOFF_CATCHUP_MS = 340;

// Module-level promise cache so repeated mounts never re-fetch
let cachedHologramPromise = null;

function loadHologramData() {
  if (!cachedHologramPromise) {
    cachedHologramPromise = fetch(HOLOGRAM_URL, { cache: 'force-cache' })
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then(unpackHologram)
      .catch((err) => {
        cachedHologramPromise = null;
        throw err;
      });
  }
  return cachedHologramPromise;
}

function unpackHologram(raw) {
  const invQ = 1.0 / (raw.quant || 10000);
  const decodeVerts = (arr) => {
    const out = new Float32Array(arr.length);
    for (let i = 0; i < arr.length; i += 1) out[i] = arr[i] * invQ;
    return out;
  };

  const extV = decodeVerts(raw.exterior.verts);
  const extE = raw.exterior.edges;
  const tofV = decodeVerts(raw.tof.verts);
  const tofE = raw.tof.edges;

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < extV.length; i += 3) {
    const x = extV[i];
    const y = extV[i + 1];
    const z = extV[i + 2];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  const spanY = Math.max(0.001, maxY - minY);
  const tofCenter = raw.anchors?.tofCenter || [-0.1468, -0.1423, 0.3714];

  // Exact same 3D bounding reach & width as stage-reveal-pulse.js createLensPulse()
  let pulseReach = 0;
  for (const bx of [minX, maxX]) {
    for (const by of [minY, maxY]) {
      for (const bz of [minZ, maxZ]) {
        const d = Math.hypot(bx - tofCenter[0], by - tofCenter[1], bz - tofCenter[2]);
        if (d > pulseReach) pulseReach = d;
      }
    }
  }
  const pulseWidth = Math.max(0.01, pulseReach * 0.051);

  // Exact GLSL effective spherical distance from lens (matches stage-reveal-pulse.js lines 24-31)
  const computePulseEffDist = (px, py, pz) => {
    const ox = px - tofCenter[0];
    const oy = py - tofCenter[1];
    const oz = pz - tofCenter[2];
    const dist = Math.hypot(ox, oy, oz);
    if (dist < 0.0001) return 0;
    const dx = ox / dist;
    const dy = oy / dist;
    const shoulderDelay = 0.11 * dy;
    const contourBend = -0.08 * dx * dy + 0.05 * dy * (3.0 * dx * dx - dy * dy);
    return dist * (1.0 + shoulderDelay + contourBend);
  };

  // Build normalized edge lists sorted bottom-to-top + precomputed 3D pulse wavefront distance.
  const buildSortedEdges = (verts, edges) => {
    const count = Math.floor(edges.length / 2);
    const entries = new Array(count);
    for (let i = 0; i < count; i += 1) {
      const a = edges[i * 2] * 3;
      const b = edges[i * 2 + 1] * 3;
      const ya = verts[a + 1];
      const yb = verts[b + 1];
      const lowIdx = ya <= yb ? a : b;
      const highIdx = ya <= yb ? b : a;
      const normY = (Math.min(ya, yb) - minY) / spanY;
      const midX = (verts[a] + verts[b]) * 0.5;
      const midY = (ya + yb) * 0.5;
      const midZ = (verts[a + 2] + verts[b + 2]) * 0.5;
      const pulseD = computePulseEffDist(midX, midY, midZ);
      const xyDist = Math.hypot(midX - tofCenter[0], midY - tofCenter[1]);
      const isRear = midZ < tofCenter[2] - 0.14 ? 1 : 0;
      entries[i] = { a: lowIdx, b: highIdx, normY, midZ, pulseD, xyDist, isRear };
    }
    entries.sort((u, v) => u.normY - v.normY || u.midZ - v.midZ);

    const indices = new Uint32Array(count * 2);
    const yNorm = new Float32Array(count);
    const pulseDist = new Float32Array(count);
    const xyDistArr = new Float32Array(count);
    const rearMask = new Uint8Array(count);
    for (let i = 0; i < count; i += 1) {
      indices[i * 2] = entries[i].a;
      indices[i * 2 + 1] = entries[i].b;
      yNorm[i] = entries[i].normY;
      pulseDist[i] = entries[i].pulseD;
      xyDistArr[i] = entries[i].xyDist;
      rearMask[i] = entries[i].isRear;
    }
    return { count, indices, yNorm, pulseDist, xyDistArr, rearMask };
  };

  return {
    extV,
    extEdges: buildSortedEdges(extV, extE),
    tofV,
    tofEdges: buildSortedEdges(tofV, tofE),
    minY,
    maxY,
    spanY,
    minZ,
    maxZ,
    pulseReach,
    pulseWidth,
    tofCenter,
    tofRadius: Number(raw.anchors?.tofRadius) || 0.0731,
  };
}

/**
 * Matches moss-render.source.js interview camera + moss-projection.source.js fitMossCamera:
 *  - direction = normalize([0, 0.18, 1])
 *  - target    = [0, centerY - height * 0.035, 0]
 *  - distance  = height * 2.27
 *  - fov       = 29 deg, fitAspect = 0.63, zoom = min(1, aspect / 0.63)
 *  - vertical shift aligns top of mount (maxY) flush with MOUNT_TOP_PAD from top edge.
 */
function createInterviewProjector(data, width, height) {
  const aspect = Math.max(0.2, width / Math.max(1, height));
  const zoom = Math.min(1, aspect / FIT_ASPECT);
  const f = (1 / Math.tan((FOV_DEG * Math.PI) / 360)) * zoom;

  const modelH = data.spanY;
  const centerY = (data.minY + data.maxY) * 0.5;
  const tx = 0;
  const ty = centerY - modelH * 0.035;
  const tz = 0;
  const dist = modelH * DIST_MULT;

  const dirLen = Math.hypot(0, DIR_Y, 1);
  const dx = 0;
  const dy = DIR_Y / dirLen;
  const dz = 1 / dirLen;

  const ex = tx + dx * dist;
  const ey = ty + dy * dist;
  const ez = tz + dz * dist;

  // Camera basis (right-handed, looking from eye -> target)
  const fx = (tx - ex) / dist;
  const fy = (ty - ey) / dist;
  const fz = (tz - ez) / dist;
  // up = [0, 1, 0], right = normalize(forward x up)
  let rx = fy * 0 - fz * 1;
  let ry = fz * 0 - fx * 0;
  let rz = fx * 1 - fy * 0;
  const rLen = Math.hypot(rx, ry, rz) || 1;
  rx /= rLen; ry /= rLen; rz /= rLen;
  // trueUp = right x forward
  const ux = ry * fz - rz * fy;
  const uy = rz * fx - rx * fz;
  const uz = rx * fy - ry * fx;

  const projectRaw = (x, y, z) => {
    const vx = x - ex;
    const vy = y - ey;
    const vz = z - ez;
    const cx = vx * rx + vy * ry + vz * rz;
    const cy = vx * ux + vy * uy + vz * uz;
    const cz = vx * fx + vy * fy + vz * fz; // positive forward depth
    if (cz <= 0.05) return null;
    const ndcX = (cx * (f / aspect)) / cz;
    const ndcY = (cy * f) / cz;
    return [ndcX, ndcY, cz];
  };

  // Compute exact top screen coordinate of mount vertices so it aligns flush with top edge
  let maxNdcY = -Infinity;
  const extV = data.extV;
  for (let i = 0; i < extV.length; i += 3) {
    if (extV[i + 1] < data.maxY - 0.12) continue;
    const p = projectRaw(extV[i], extV[i + 1], extV[i + 2]);
    if (p && p[1] > maxNdcY) maxNdcY = p[1];
  }
  const rawTopFrac = Number.isFinite(maxNdcY) ? (1 - maxNdcY) * 0.5 : 0;
  const shiftY = (MOUNT_TOP_PAD - rawTopFrac) * height;

  const halfW = width * 0.5;
  const halfH = height * 0.5;
  const nearZ = dist - 0.55;
  const farZ = dist + 0.55;

  return {
    nearZ,
    farZ,
    projectArray(verts, outXY, outDepth) {
      const count = verts.length / 3;
      for (let i = 0; i < count; i += 1) {
        const vx = verts[i * 3] - ex;
        const vy = verts[i * 3 + 1] - ey;
        const vz = verts[i * 3 + 2] - ez;
        const cx = vx * rx + vy * ry + vz * rz;
        const cy = vx * ux + vy * uy + vz * uz;
        const cz = vx * fx + vy * fy + vz * fz;
        const invZ = cz > 0.05 ? 1 / cz : 0;
        outXY[i * 2] = halfW + (cx * (f / aspect) * invZ) * halfW;
        outXY[i * 2 + 1] = halfH - (cy * f * invZ) * halfH + shiftY;
        outDepth[i] = cz;
      }
    },
    projectPoint(pt) {
      const p = projectRaw(pt[0], pt[1], pt[2]);
      if (!p) return null;
      return {
        x: halfW + p[0] * halfW,
        y: halfH - p[1] * halfH + shiftY,
        z: p[2],
      };
    },
  };
}

export function createBootHologramWire(canvas, { frozen = false, reduced = false } = {}) {
  const ctx = canvas?.getContext?.('2d');
  if (!canvas || !ctx) {
    return {
      isDrawnOnce: () => true,
      requestHandoff: (cb) => cb?.(),
      setFrozen() {},
      refreshColors() {},
      destroy() {},
    };
  }

  let data = null;
  let extXY = null;
  let extDepth = null;
  let tofXY = null;
  let tofDepth = null;
  let projector = null;
  let cssW = 1;
  let cssH = 1;
  let dpr = 1;

  let isFrozen = Boolean(frozen);
  let isReduced = Boolean(reduced);
  let destroyed = false;
  let rafId = 0;
  let startedAt = 0;
  let cycleIndex = 0;
  let drawProgress = 0; // 0..1 within current pass
  let handoffCb = null;
  let handoffStartedAt = 0;
  let handoffFromProgress = 0;
  let handoffFired = false;
  let cutoutActive = false;
  let cutoutProgress = 0;
  let cutoutCenterFrac = null; // optional { x, y } from worker optics for exact 0px lock

  let col = {
    focus: '#5ad7f5',
    ueg: '#7bc9e8',
    ink: '#f2f6f8',
    dim: '#92a4b2',
    eye: '#e5281b',
    line: '#2b3946',
  };

  function readColors() {
    const cs = getComputedStyle(canvas);
    const get = (name, fallback) => cs.getPropertyValue(name).trim() || fallback;
    col = {
      focus: get('--we2-focus', '#5ad7f5'),
      ueg: get('--we2-ueg', '#7bc9e8'),
      ink: get('--we2-ink', '#f2f6f8'),
      dim: get('--we2-dim', '#92a4b2'),
      eye: get('--we2-eye', '#e5281b'),
      line: get('--we2-line-2', '#2b3946'),
    };
  }

  function recomputeProjection() {
    const rect = canvas.getBoundingClientRect();
    cssW = Math.max(1, rect.width || canvas.clientWidth || 360);
    cssH = Math.max(1, rect.height || canvas.clientHeight || 360);
    dpr = Math.min(2, window.devicePixelRatio || 1);
    const pw = Math.round(cssW * dpr);
    const ph = Math.round(cssH * dpr);
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (!data) return;
    projector = createInterviewProjector(data, cssW, cssH);
    projector.projectArray(data.extV, extXY, extDepth);
    projector.projectArray(data.tofV, tofXY, tofDepth);
  }

  const ro = typeof ResizeObserver === 'function'
    ? new ResizeObserver(() => {
        if (destroyed) return;
        recomputeProjection();
        drawFrame(performance.now());
      })
    : null;
  ro?.observe(canvas);

  function getWavefront3D() {
    if (!data || !cutoutActive) return null;
    const p = Math.max(0, Math.min(1, cutoutProgress));
    const eased = Math.pow(p, 1.21);
    const radius3D = -data.pulseWidth * 0.37 + (data.pulseReach * 1.19 + data.pulseWidth * 1.9) * eased;
    return { radius3D, band: data.pulseWidth * 1.35, progress: p };
  }

  function drawEdgeSet(edgesObj, xy, depth, progress, isLooping, baseColor, crestColor, baseAlpha) {
    const { count, indices, yNorm, pulseDist, xyDistArr, rearMask } = edgesObj;
    if (!count || !projector) return;
    const midZ = (projector.nearZ + projector.farZ) * 0.5;

    // Seamless 3D spherical wavefront mode: dissolve edges at the EXACT 3D millimeter
    // where the WebGL PBR solid emerges (zero 2D depth-gap & zero rear-shell bleed-through!).
    const wave = getWavefront3D();
    if (wave) {
      const { radius3D, band } = wave;
      const innerCut = radius3D - band * 0.12;
      const outerCrest = radius3D + band * 1.15;
      const occludedXyLimit = Math.max(0, radius3D * 0.88);
      ctx.save();
      ctx.lineCap = 'butt';

      // Far-side un-solidified CAD edges (skip rear-shell edges already occluded by solid front housing)
      ctx.strokeStyle = baseColor;
      ctx.lineWidth = 0.75;
      ctx.globalAlpha = baseAlpha * 0.42;
      ctx.beginPath();
      for (let i = 0; i < count; i += 1) {
        if (pulseDist[i] < outerCrest) continue;
        if (rearMask[i] && xyDistArr[i] < occludedXyLimit) continue;
        const ia = indices[i * 2] / 3;
        const ib = indices[i * 2 + 1] / 3;
        if ((depth[ia] + depth[ib]) * 0.5 <= midZ) continue;
        ctx.moveTo(xy[ia * 2], xy[ia * 2 + 1]);
        ctx.lineTo(xy[ib * 2], xy[ib * 2 + 1]);
      }
      ctx.stroke();

      // Near-side un-solidified CAD edges
      ctx.strokeStyle = baseColor;
      ctx.lineWidth = 1.05;
      ctx.globalAlpha = baseAlpha * 0.88;
      ctx.beginPath();
      for (let i = 0; i < count; i += 1) {
        if (pulseDist[i] < outerCrest) continue;
        if (rearMask[i] && xyDistArr[i] < occludedXyLimit) continue;
        const ia = indices[i * 2] / 3;
        const ib = indices[i * 2 + 1] / 3;
        if ((depth[ia] + depth[ib]) * 0.5 > midZ) continue;
        ctx.moveTo(xy[ia * 2], xy[ia * 2 + 1]);
        ctx.lineTo(xy[ib * 2], xy[ib * 2 + 1]);
      }
      ctx.stroke();

      // Luminous surface-hugging CAD crest right on the active PBR solidification boundary!
      ctx.strokeStyle = crestColor;
      ctx.lineWidth = 1.45;
      ctx.globalAlpha = 0.94;
      ctx.beginPath();
      for (let i = 0; i < count; i += 1) {
        const pd = pulseDist[i];
        if (pd < innerCut || pd >= outerCrest) continue;
        if (rearMask[i] && xyDistArr[i] < occludedXyLimit) continue;
        const ia = indices[i * 2] / 3;
        const ib = indices[i * 2 + 1] / 3;
        ctx.moveTo(xy[ia * 2], xy[ia * 2 + 1]);
        ctx.lineTo(xy[ib * 2], xy[ib * 2 + 1]);
      }
      ctx.stroke();

      ctx.restore();
      return;
    }

    const band = 0.085;
    const frontCut = progress * (1 + band);

    // 1. On subsequent loops, keep a crisp subtle ghost blueprint of the entire real 550W
    if (isLooping) {
      ctx.save();
      ctx.strokeStyle = baseColor;
      ctx.lineWidth = 0.75;
      ctx.globalAlpha = baseAlpha * 0.24;
      ctx.beginPath();
      for (let i = 0; i < count; i += 1) {
        const a = (indices[i * 2] / 3) * 2;
        const b = (indices[i * 2 + 1] / 3) * 2;
        ctx.moveTo(xy[a], xy[a + 1]);
        ctx.lineTo(xy[b], xy[b + 1]);
      }
      ctx.stroke();
      ctx.restore();
    }

    // 2. Partition active edges into far (dimmer), near (sharp), and luminous drawing crest
    ctx.save();
    ctx.lineCap = 'butt';

    // Far-side completed edges (gives authentic 3D depth without WebGL)
    ctx.strokeStyle = baseColor;
    ctx.lineWidth = 0.75;
    ctx.globalAlpha = baseAlpha * 0.42;
    ctx.beginPath();
    for (let i = 0; i < count; i += 1) {
      const y = yNorm[i];
      if (y > frontCut) break;
      const tail = frontCut - y;
      if (tail < band) continue;
      const ia = indices[i * 2] / 3;
      const ib = indices[i * 2 + 1] / 3;
      if ((depth[ia] + depth[ib]) * 0.5 <= midZ) continue;
      ctx.moveTo(xy[ia * 2], xy[ia * 2 + 1]);
      ctx.lineTo(xy[ib * 2], xy[ib * 2 + 1]);
    }
    ctx.stroke();

    // Near-side completed edges (crisp front CAD lines)
    ctx.strokeStyle = baseColor;
    ctx.lineWidth = 1.05;
    ctx.globalAlpha = baseAlpha * 0.88;
    ctx.beginPath();
    for (let i = 0; i < count; i += 1) {
      const y = yNorm[i];
      if (y > frontCut) break;
      const tail = frontCut - y;
      if (tail < band) continue;
      const ia = indices[i * 2] / 3;
      const ib = indices[i * 2 + 1] / 3;
      if ((depth[ia] + depth[ib]) * 0.5 > midZ) continue;
      ctx.moveTo(xy[ia * 2], xy[ia * 2 + 1]);
      ctx.lineTo(xy[ib * 2], xy[ib * 2 + 1]);
    }
    ctx.stroke();

    // Luminous active drawing front (edges actively sketching themselves along their vector!)
    if (progress < 0.995) {
      ctx.strokeStyle = crestColor;
      ctx.lineWidth = 1.45;
      ctx.globalAlpha = 0.96;
      ctx.beginPath();
      for (let i = 0; i < count; i += 1) {
        const y = yNorm[i];
        if (y > frontCut) break;
        const tail = frontCut - y;
        if (tail >= band) continue;
        const t = Math.max(0.05, Math.min(1, tail / band));
        const ia = indices[i * 2] / 3;
        const ib = indices[i * 2 + 1] / 3;
        const ax = xy[ia * 2];
        const ay = xy[ia * 2 + 1];
        const bx = xy[ib * 2];
        const by = xy[ib * 2 + 1];
        ctx.moveTo(ax, ay);
        ctx.lineTo(ax + (bx - ax) * t, ay + (by - ay) * t);
      }
      ctx.stroke();
    }

    ctx.restore();
  }

  function drawScanHairline(progress) {
    if (!data || !projector || cutoutActive || progress <= 0.01 || progress >= 0.995) return;
    const worldY = data.minY + data.spanY * progress;
    const left = projector.projectPoint([-0.62, worldY, 0]);
    const right = projector.projectPoint([0.62, worldY, 0]);
    if (!left || !right) return;
    ctx.save();
    ctx.strokeStyle = col.ueg;
    ctx.lineWidth = 1;
    ctx.globalAlpha = 0.62;
    ctx.beginPath();
    ctx.moveTo(left.x, left.y);
    ctx.lineTo(right.x, right.y);
    ctx.stroke();
    ctx.fillStyle = col.ink;
    ctx.globalAlpha = 0.9;
    ctx.fillRect(left.x - 4, left.y - 1, 4, 2);
    ctx.fillRect(right.x, right.y - 1, 4, 2);
    ctx.restore();
  }

  function applyRadialWavefrontMask(now) {
    const wave = getWavefront3D();
    if (!wave || !data || !projector) return;
    const { radius3D, progress } = wave;
    if (progress <= 0.002 || progress >= 0.96 || radius3D <= 0.01) return;

    const fallbackEye = projector.projectPoint(data.tofCenter);
    const ex = cutoutCenterFrac ? cutoutCenterFrac.x * cssW : (fallbackEye ? fallbackEye.x : cssW * 0.445);
    const ey = cutoutCenterFrac ? cutoutCenterFrac.y * cssH : (fallbackEye ? fallbackEye.y : cssH * 0.497);

    // Project the EXACT 3D spherical radius at the lens depth plane so the subtle calibration
    // ring hugs the 3D shader frontier instead of outrunning the model!
    const rimPt = projector.projectPoint([data.tofCenter[0] + radius3D, data.tofCenter[1], data.tofCenter[2]]);
    const projR = rimPt ? Math.hypot(rimPt.x - ex, rimPt.y - ey) : 0;
    if (projR < 4) return;

    const energy = Math.sin(Math.min(1, progress) * Math.PI);
    const spin = now * 0.0009;
    ctx.save();
    // Delicate dashed aerospace optical ring tracking the 3D wavefront
    ctx.strokeStyle = col.ueg;
    ctx.lineWidth = 1.25;
    ctx.globalAlpha = Math.min(0.75, 0.22 + energy * 0.55);
    ctx.setLineDash([12, 8]);
    ctx.beginPath();
    ctx.arc(ex, ey, projR, spin, spin + Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);

    // 8 crisp radial calibration ticks
    ctx.strokeStyle = col.ink;
    ctx.lineWidth = 1.1;
    ctx.globalAlpha = 0.65 * energy;
    ctx.beginPath();
    for (let i = 0; i < 8; i += 1) {
      const a = spin + (i / 8) * Math.PI * 2;
      const r0 = Math.max(0, projR - 5);
      const r1 = projR + 5;
      ctx.moveTo(ex + Math.cos(a) * r0, ey + Math.sin(a) * r0);
      ctx.lineTo(ex + Math.cos(a) * r1, ey + Math.sin(a) * r1);
    }
    ctx.stroke();
    ctx.restore();
  }

  function drawTofReticle(progress) {
    if (!data || !projector || cutoutActive) return;
    const tofYNorm = (data.tofCenter[1] - data.minY) / data.spanY;
    if (progress < tofYNorm) return;
    const pt = projector.projectPoint(data.tofCenter);
    if (!pt) return;
    const intensity = Math.min(1, (progress - tofYNorm) / 0.14);
    ctx.save();
    // Sharp 550W red optical center square + crosshair (WE2 hard-edge, zero glow/blur)
    ctx.strokeStyle = col.eye;
    ctx.lineWidth = 1.2;
    ctx.globalAlpha = 0.88 * intensity;
    const r = Math.max(4, Math.min(10, cssW * 0.022));
    ctx.beginPath();
    ctx.arc(pt.x, pt.y, r, 0, Math.PI * 2);
    ctx.stroke();
    ctx.fillStyle = col.eye;
    ctx.globalAlpha = 0.95 * intensity;
    ctx.fillRect(pt.x - 2, pt.y - 2, 4, 4);
    ctx.restore();
  }

  function drawFrame(now) {
    if (destroyed) return;
    ctx.clearRect(0, 0, cssW, cssH);
    if (!data || !projector) return;

    if (cutoutActive) {
      drawProgress = 1;
    } else if (isReduced || isFrozen) {
      drawProgress = 1;
    } else if (handoffCb) {
      // Smoothly finish the active sketch to 100% full wireframe before launching radial wave
      if (!handoffStartedAt) {
        handoffStartedAt = now;
        handoffFromProgress = cycleIndex > 0 ? Math.max(drawProgress, 0.65) : drawProgress;
      }
      const u = Math.min(1, (now - handoffStartedAt) / HANDOFF_CATCHUP_MS);
      const eased = 1 - (1 - u) * (1 - u);
      drawProgress = handoffFromProgress + (1 - handoffFromProgress) * eased;
      if (u >= 1 && !handoffFired) {
        handoffFired = true;
        cutoutActive = true;
        cutoutProgress = 0;
        const cb = handoffCb;
        handoffCb = null;
        queueMicrotask(() => cb?.());
      }
    } else {
      if (!startedAt) startedAt = now;
      const cycleDuration = DRAW_PASS_MS + LOOP_HOLD_MS;
      const totalElapsed = now - startedAt;
      cycleIndex = Math.floor(totalElapsed / cycleDuration);
      const localMs = totalElapsed % cycleDuration;
      const rawT = Math.min(1, localMs / DRAW_PASS_MS);
      drawProgress = rawT * rawT * (3 - 2 * rawT);
    }

    const looping = cycleIndex > 0;
    drawEdgeSet(data.extEdges, extXY, extDepth, drawProgress, looping, col.ueg, col.ink, 0.92);
    drawEdgeSet(data.tofEdges, tofXY, tofDepth, drawProgress, looping, col.eye, col.ink, 0.95);
    drawTofReticle(drawProgress);
    drawScanHairline(drawProgress);
    applyRadialWavefrontMask(now);
  }

  function tick(now) {
    rafId = 0;
    if (destroyed) return;
    drawFrame(now);
    const keepRunning = !isFrozen && !isReduced && (!handoffFired || (cutoutActive && cutoutProgress < 1));
    if (keepRunning) {
      rafId = requestAnimationFrame(tick);
    }
  }

  function startLoop() {
    if (destroyed || rafId) return;
    if (isFrozen || isReduced) {
      drawFrame(performance.now());
      return;
    }
    rafId = requestAnimationFrame(tick);
  }

  readColors();
  recomputeProjection();

  loadHologramData()
    .then((loaded) => {
      if (destroyed) return;
      data = loaded;
      extXY = new Float32Array((loaded.extV.length / 3) * 2);
      extDepth = new Float32Array(loaded.extV.length / 3);
      tofXY = new Float32Array((loaded.tofV.length / 3) * 2);
      tofDepth = new Float32Array(loaded.tofV.length / 3);
      recomputeProjection();
      startedAt = performance.now();
      startLoop();
    })
    .catch(() => {
      // If 224KB JSON somehow fails, immediately allow entity handoff
      if (!destroyed && handoffCb && !handoffFired) {
        handoffFired = true;
        const cb = handoffCb;
        handoffCb = null;
        cb?.();
      }
    });

  return {
    isDrawnOnce: () => cycleIndex > 0 || drawProgress >= 0.95,
    setRevealCutout(progress, centerFrac = null) {
      cutoutActive = true;
      cutoutProgress = Math.max(0, Math.min(1, Number(progress) || 0));
      if (centerFrac && Number.isFinite(centerFrac.x) && Number.isFinite(centerFrac.y)) {
        cutoutCenterFrac = { x: centerFrac.x, y: centerFrac.y };
      }
      drawFrame(performance.now());
      if (cutoutProgress < 1) startLoop();
    },
    requestHandoff(cb) {
      if (destroyed || handoffFired) {
        cb?.();
        return;
      }
      if (!data || isFrozen || isReduced) {
        handoffFired = true;
        cb?.();
        return;
      }
      handoffCb = cb;
      handoffStartedAt = 0;
      startLoop();
    },
    setFrozen(next) {
      isFrozen = Boolean(next);
      if (isFrozen && rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
        drawFrame(performance.now());
      } else if (!isFrozen && data && !handoffFired) {
        startLoop();
      }
    },
    refreshColors() {
      readColors();
      if (data) drawFrame(performance.now());
    },
    destroy() {
      destroyed = true;
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      ro?.disconnect?.();
      handoffCb = null;
      ctx.clearRect(0, 0, cssW, cssH);
    },
  };
}
