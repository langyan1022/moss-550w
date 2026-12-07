/**
 * WE2 Instant-Boot Real-550W Orthogonal CAD Wireframe Preloader (1:1 Pixel-Locked).
 *
 * Displays all 10,650 authentic orthogonal contour segments extracted directly from
 * the real 41MB 550W GLB model (vendor/models/550w-contours-v2.bin, 128 KB) within
 * ~30ms of page open while the heavy PBR WebGL entity compiles silently in the
 * background. Uses the exact Three.js r180 zt() perspective + viewOffset formula
 * from moss-render.js so handoff to the live 3D optical pulse sweep is 1:1 pixel-aligned
 * across Layout A (tri-wing), Layout B (cinema-stage), and any viewport resize.
 */

const CONTOUR_BIN_URL = new URL('../vendor/models/550w-contours-v2.bin', import.meta.url).href;
const SCAN_IN_MS = 1050;
const SCAN_CYCLE_MS = 2800;

let cachedAssetPromise = null;

function parseContourBinary(buffer) {
  const view = new DataView(buffer);
  const magic = String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3));
  if (magic !== '550W') throw new Error('Invalid 550W contour binary magic');
  const headerLen = view.getUint32(4, true);
  const headerBytes = new Uint8Array(buffer, 8, headerLen);
  const header = JSON.parse(new TextDecoder('utf-8').decode(headerBytes));
  const qData = new Int16Array(buffer, 8 + headerLen);

  const [minX, minY, minZ] = header.min;
  const [maxX, maxY, maxZ] = header.max;
  const sx = (maxX - minX) * 0.5 / 32767;
  const sy = (maxY - minY) * 0.5 / 32767;
  const sz = (maxZ - minZ) * 0.5 / 32767;
  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  const cz = (minZ + maxZ) * 0.5;

  const vm = header.viewMatrix;
  const transformToView = (wx, wy, wz) => [
    vm[0] * wx + vm[4] * wy + vm[8] * wz + vm[12],
    vm[1] * wx + vm[5] * wy + vm[9] * wz + vm[13],
    vm[2] * wx + vm[6] * wy + vm[10] * wz + vm[14],
  ];

  // Pre-transform all vertices into camera view-space ONCE (ultra-fast resize projection)
  const groups = [];
  let cursor = 0;
  for (const g of header.groups || []) {
    const segCount = Number(g.segments) || 0;
    const vCoords = new Float32Array(segCount * 6);
    const yNorm = new Float32Array(segCount); // 0 = top (mount), 1 = bottom (chin) for scan-in reveal
    const ySpan = Math.max(1e-5, maxY - minY);
    for (let s = 0; s < segCount; s += 1) {
      const i = cursor + s * 6;
      const wx0 = cx + qData[i] * sx;
      const wy0 = cy + qData[i + 1] * sy;
      const wz0 = cz + qData[i + 2] * sz;
      const wx1 = cx + qData[i + 3] * sx;
      const wy1 = cy + qData[i + 4] * sy;
      const wz1 = cz + qData[i + 5] * sz;
      const [vx0, vy0, vz0] = transformToView(wx0, wy0, wz0);
      const [vx1, vy1, vz1] = transformToView(wx1, wy1, wz1);
      const o = s * 6;
      vCoords[o] = vx0; vCoords[o + 1] = vy0; vCoords[o + 2] = vz0;
      vCoords[o + 3] = vx1; vCoords[o + 4] = vy1; vCoords[o + 5] = vz1;
      yNorm[s] = Math.max(0, Math.min(1, 1 - (((wy0 + wy1) * 0.5 - minY) / ySpan)));
    }
    cursor += segCount * 6;
    groups.push({ surface: g.surface, segments: segCount, vCoords, yNorm });
  }

  const anchorView = Array.isArray(header.mountAnchor)
    ? transformToView(header.mountAnchor[0], header.mountAnchor[1], header.mountAnchor[2])
    : null;
  const lensView = Array.isArray(header.lensWorld)
    ? transformToView(header.lensWorld[0], header.lensWorld[1], header.lensWorld[2])
    : [0, 0, -5];

  return { header, groups, anchorView, lensView };
}

function loadContourAsset() {
  if (!cachedAssetPromise) {
    cachedAssetPromise = fetch(CONTOUR_BIN_URL, { credentials: 'same-origin' })
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.arrayBuffer();
      })
      .then(parseContourBinary)
      .catch((err) => {
        cachedAssetPromise = null;
        throw err;
      });
  }
  return cachedAssetPromise;
}

/**
 * Exact Three.js r180 PerspectiveCamera + moss-render.js zt('interview') projection factors.
 * Returns { m0, m5, m8, m9 } such that:
 *   ndcX = m0 * (vx / -vz) - m8
 *   ndcY = m5 * (vy / -vz) - m9
 */
function computeInterviewProjection(asset, width, height) {
  const { fov = 29, near = 0.025, mountTop = 0.06684 } = asset.header;
  const aspect = width / Math.max(1, height);
  const zoom = Math.min(1, aspect / 0.63);
  const halfTan = Math.tan(((fov * Math.PI) / 180) * 0.5);
  const topBase = (near * halfTan) / zoom;
  const hBase = 2 * topBase;
  const wBase = aspect * hBase;

  // Base (un-offset) Y scale to evaluate mountAnchor ndcY exactly like moss-render.js zt()
  let f = (1 - zoom) * 0.5 + (Number.isFinite(mountTop) ? mountTop : 0.06684) * zoom;
  if (asset.anchorView && asset.anchorView[2] < -near) {
    const m5Base = (2 * near) / hBase;
    const ndcYAnchor = m5Base * (asset.anchorView[1] / -asset.anchorView[2]);
    f = Math.max(f, (1 - ndcYAnchor) * 0.5);
  }

  const offsetY = (f + 0.008) * height;
  const left = -0.5 * wBase;
  const right = left + wBase;
  const top = topBase - (offsetY * hBase) / Math.max(1, height);
  const bottom = top - hBase;

  return {
    near,
    m0: (2 * near) / (right - left),
    m5: (2 * near) / (top - bottom),
    m8: (right + left) / (right - left),
    m9: (top + bottom) / (top - bottom),
  };
}

function hexToRgbString(hex) {
  const clean = Number.isFinite(hex) ? (hex >>> 0) : 0x7bc9e8;
  return `${(clean >> 16) & 255}, ${(clean >> 8) & 255}, ${clean & 255}`;
}

export function createBootHologramWire(canvas, {
  color = 0x7bc9e8,
  railHidden = false,
  frozen = false,
  reduced = false,
} = {}) {
  let destroyed = false;
  let asset = null;
  let wireRgb = hexToRgbString(color);
  let hideMount = Boolean(railHidden);
  let isFrozen = Boolean(frozen);
  let isReduced = Boolean(reduced);
  let rafId = 0;
  let startTs = 0;

  let cssW = 0;
  let cssH = 0;
  let dpr = 1;
  let projectedGroups = [];
  let lensPt = { x: 0, y: 0 };
  let modelScreenTop = 0;
  let modelScreenBot = 0;

  function projectAll(w, h) {
    if (!asset || w <= 0 || h <= 0) return;
    const p = computeInterviewProjection(asset, w, h);
    const halfW = w * 0.5;
    const halfH = h * 0.5;
    let minSy = h;
    let maxSy = 0;

    projectedGroups = asset.groups.map((g) => {
      const segs = g.segments;
      const pts = new Float32Array(segs * 4);
      const vc = g.vCoords;
      let valid = 0;
      const yKeep = new Float32Array(segs);
      for (let s = 0; s < segs; s += 1) {
        const o = s * 6;
        const vz0 = vc[o + 2];
        const vz1 = vc[o + 5];
        if (vz0 >= -p.near || vz1 >= -p.near) continue;
        const inv0 = -1 / vz0;
        const inv1 = -1 / vz1;
        const sx0 = (p.m0 * vc[o] * inv0 - p.m8) * halfW + halfW;
        const sy0 = halfH - (p.m5 * vc[o + 1] * inv0 - p.m9) * halfH;
        const sx1 = (p.m0 * vc[o + 3] * inv1 - p.m8) * halfW + halfW;
        const sy1 = halfH - (p.m5 * vc[o + 4] * inv1 - p.m9) * halfH;
        const k = valid * 4;
        pts[k] = sx0; pts[k + 1] = sy0; pts[k + 2] = sx1; pts[k + 3] = sy1;
        yKeep[valid] = g.yNorm[s];
        if (sy0 < minSy) minSy = sy0;
        if (sy1 < minSy) minSy = sy1;
        if (sy0 > maxSy) maxSy = sy0;
        if (sy1 > maxSy) maxSy = sy1;
        valid += 1;
      }
      return { surface: g.surface, count: valid, pts, yNorm: yKeep };
    });

    const lv = asset.lensView;
    if (lv && lv[2] < -p.near) {
      const inv = -1 / lv[2];
      lensPt = {
        x: (p.m0 * lv[0] * inv - p.m8) * halfW + halfW,
        y: halfH - (p.m5 * lv[1] * inv - p.m9) * halfH,
      };
    } else {
      lensPt = { x: halfW, y: halfH };
    }
    modelScreenTop = Math.max(0, minSy);
    modelScreenBot = Math.min(h, Math.max(minSy + 40, maxSy));
  }

  function syncCanvasSize() {
    if (!canvas || destroyed) return false;
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width));
    const h = Math.max(1, Math.round(rect.height));
    const nextDpr = Math.min(2, window.devicePixelRatio || 1);
    if (w !== cssW || h !== cssH || nextDpr !== dpr) {
      cssW = w;
      cssH = h;
      dpr = nextDpr;
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      projectAll(w, h);
      return true;
    }
    return false;
  }

  function drawFrame(now) {
    if (destroyed || !canvas) return;
    syncCanvasSize();
    const ctx = canvas.getContext('2d');
    if (!ctx || cssW <= 1 || cssH <= 1) return;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);
    if (!projectedGroups.length) return;

    if (!startTs) startTs = now;
    const staticMode = isFrozen || isReduced;
    const elapsed = staticMode ? SCAN_IN_MS : Math.max(0, now - startTs);
    const buildRaw = Math.min(1, elapsed / SCAN_IN_MS);
    const buildEase = 1 - Math.pow(1 - buildRaw, 3);
    const sweepCycle = staticMode ? -1 : ((elapsed - SCAN_IN_MS) % SCAN_CYCLE_MS) / SCAN_CYCLE_MS;
    const scanY = buildRaw < 1
      ? modelScreenTop + (modelScreenBot - modelScreenTop) * buildEase
      : (sweepCycle >= 0 ? modelScreenTop + (modelScreenBot - modelScreenTop) * sweepCycle : -100);

    // Resolve live WE2 accent color & crimson optical eye color from tokens
    const cs = getComputedStyle(canvas);
    const eyeCol = cs.getPropertyValue('--we2-eye').trim() || '#e5281b';

    ctx.lineWidth = 1;
    for (const grp of projectedGroups) {
      if (hideMount && grp.surface === 'mount') continue;
      const isOptic = grp.surface === 'optic';
      const baseAlpha = isOptic ? 0.80 : 0.44;
      ctx.strokeStyle = `rgba(${wireRgb}, ${baseAlpha})`;
      ctx.beginPath();
      const pts = grp.pts;
      const yn = grp.yNorm;
      const cnt = grp.count;
      if (buildRaw >= 1) {
        for (let i = 0; i < cnt; i += 1) {
          const k = i * 4;
          ctx.moveTo(pts[k], pts[k + 1]);
          ctx.lineTo(pts[k + 2], pts[k + 3]);
        }
      } else {
        // Holographic top-down architectural blueprint draw-in
        for (let i = 0; i < cnt; i += 1) {
          if (yn[i] > buildEase) continue;
          const k = i * 4;
          ctx.moveTo(pts[k], pts[k + 1]);
          ctx.lineTo(pts[k + 2], pts[k + 3]);
        }
      }
      ctx.stroke();
    }

    // Subtle crisp 1px horizontal optical scan-in / telemetry pass
    if (!staticMode && scanY >= modelScreenTop && scanY <= modelScreenBot) {
      const scanAlpha = buildRaw < 1 ? 0.72 : 0.24 * Math.sin(sweepCycle * Math.PI);
      if (scanAlpha > 0.02) {
        const halfSpan = Math.min(cssW * 0.34, 180);
        const cx = lensPt.x || cssW * 0.5;
        ctx.strokeStyle = `rgba(${wireRgb}, ${scanAlpha.toFixed(3)})`;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(cx - halfSpan, Math.round(scanY) + 0.5);
        ctx.lineTo(cx + halfSpan, Math.round(scanY) + 0.5);
        ctx.stroke();
      }
    }

    // Authentic 550W crimson optical iris charge reticle at exact lensWorld projection
    if (lensPt.x > 0 && lensPt.y > 0) {
      const pulse = staticMode ? 0.65 : 0.52 + 0.48 * Math.sin(elapsed * 0.0042);
      const rCore = Math.max(4, Math.min(9, cssH * 0.011));
      const rRing = rCore * (2.2 + 0.35 * pulse);
      ctx.save();
      ctx.strokeStyle = eyeCol;
      ctx.globalAlpha = 0.35 + 0.45 * pulse;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(lensPt.x, lensPt.y, rRing, 0, Math.PI * 2);
      ctx.stroke();
      ctx.fillStyle = eyeCol;
      ctx.globalAlpha = 0.75 + 0.25 * pulse;
      ctx.beginPath();
      ctx.arc(lensPt.x, lensPt.y, rCore * 0.55, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  }

  function loop(now) {
    rafId = 0;
    if (destroyed) return;
    drawFrame(now);
    if (!isFrozen && !isReduced && !document.hidden) {
      rafId = requestAnimationFrame(loop);
    }
  }

  function kick() {
    if (destroyed || rafId) return;
    rafId = requestAnimationFrame(loop);
  }

  const ro = typeof ResizeObserver === 'function'
    ? new ResizeObserver(() => {
        if (!destroyed && asset) {
          cssW = 0;
          kick();
        }
      })
    : null;
  ro?.observe(canvas);

  loadContourAsset()
    .then((loaded) => {
      if (destroyed) return;
      asset = loaded;
      cssW = 0;
      startTs = performance.now();
      kick();
    })
    .catch(() => {
      // If binary fails, real 3D WebGL stage still boots directly.
    });

  return {
    setColor(nextHex) {
      wireRgb = hexToRgbString(nextHex);
      kick();
    },
    setRailHidden(nextHidden) {
      hideMount = Boolean(nextHidden);
      kick();
    },
    setFrozen(nextFrozen) {
      isFrozen = Boolean(nextFrozen);
      if (isFrozen && rafId) { cancelAnimationFrame(rafId); rafId = 0; }
      kick();
    },
    renderOnce() {
      drawFrame(performance.now());
    },
    destroy() {
      destroyed = true;
      if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
      ro?.disconnect();
    },
  };
}
