/**
 * WE1 Instant-Boot Real-550W Orthogonal CAD Wireframe Preloader (1:1 Pixel-Locked).
 *
 * Reuses the authentic 10,650-segment 550W contour binary (/fui-we2/vendor/models/550w-contours-v2.bin)
 * to display the exact Three.js r180 zt('interview') wireframe within ~30ms while the 41MB PBR
 * model loads in the background, complete with alternating CT scan + radial lens wavefront +
 * dual counter-rotating optical reticle + triggerIgnition() handoff flare tuned to WE1's
 * ice-cyan (--fui-data) & warm aerospace orange-red (--fui-intel) cockpit palette.
 */

const CONTOUR_BIN_URL = '/fui-we2/vendor/models/550w-contours-v2.bin';
const SCAN_IN_MS = 1000;
const LOOP_CYCLE_MS = 2600;
const SUBSYS_CYCLE_MS = 3200;
const SONAR_CYCLE_MS = 2200;
const IGNITION_MS = 420;
const SURFACE_PHASE = { mount: 0, arm: 0.25, body: 0.5, optic: 0.75 };
const SURFACE_TAG = { mount: 'MOUNT 01', arm: 'ARM 02', body: 'CHASSIS 03', optic: 'OPTIC 04' };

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
  const toView = (wx, wy, wz) => [
    vm[0] * wx + vm[4] * wy + vm[8] * wz + vm[12],
    vm[1] * wx + vm[5] * wy + vm[9] * wz + vm[13],
    vm[2] * wx + vm[6] * wy + vm[10] * wz + vm[14],
  ];

  const groups = [];
  let cursor = 0;
  const ySpan = Math.max(1e-5, maxY - minY);
  for (const g of header.groups || []) {
    const segCount = Number(g.segments) || 0;
    const vCoords = new Float32Array(segCount * 6);
    const yNorm = new Float32Array(segCount);
    for (let s = 0; s < segCount; s += 1) {
      const i = cursor + s * 6;
      const wx0 = cx + qData[i] * sx;
      const wy0 = cy + qData[i + 1] * sy;
      const wz0 = cz + qData[i + 2] * sz;
      const wx1 = cx + qData[i + 3] * sx;
      const wy1 = cy + qData[i + 4] * sy;
      const wz1 = cz + qData[i + 5] * sz;
      const [vx0, vy0, vz0] = toView(wx0, wy0, wz0);
      const [vx1, vy1, vz1] = toView(wx1, wy1, wz1);
      const o = s * 6;
      vCoords[o] = vx0; vCoords[o + 1] = vy0; vCoords[o + 2] = vz0;
      vCoords[o + 3] = vx1; vCoords[o + 4] = vy1; vCoords[o + 5] = vz1;
      yNorm[s] = Math.max(0, Math.min(1, 1 - (((wy0 + wy1) * 0.5 - minY) / ySpan)));
    }
    cursor += segCount * 6;
    groups.push({ surface: g.surface, segments: segCount, vCoords, yNorm });
  }

  const anchorView = Array.isArray(header.mountAnchor)
    ? toView(header.mountAnchor[0], header.mountAnchor[1], header.mountAnchor[2])
    : null;
  const lensView = Array.isArray(header.lensWorld)
    ? toView(header.lensWorld[0], header.lensWorld[1], header.lensWorld[2])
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

function computeInterviewProjection(asset, width, height) {
  const { fov = 29, near = 0.025, mountTop = 0.06684 } = asset.header;
  const aspect = width / Math.max(1, height);
  const zoom = Math.min(1, aspect / 0.63);
  const halfTan = Math.tan(((fov * Math.PI) / 180) * 0.5);
  const topBase = (near * halfTan) / zoom;
  const hBase = 2 * topBase;
  const wBase = aspect * hBase;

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

function readToken(el, name, fallback) {
  try {
    const val = getComputedStyle(el || document.documentElement).getPropertyValue(name).trim();
    if (val) return val;
  } catch { /* ignore */ }
  return fallback;
}

function parseHexToRgb(hex, fallback = '79, 208, 230') {
  const m = String(hex || '').trim().match(/^#([0-9a-f]{6})$/i);
  if (!m) return fallback;
  const n = parseInt(m[1], 16);
  return `${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}`;
}

export function createStageBootWire(canvas, {
  frozen = false,
  reduced = false,
} = {}) {
  let destroyed = false;
  let asset = null;
  let isFrozen = Boolean(frozen);
  let isReduced = Boolean(reduced);
  let rafId = 0;
  let startTs = 0;
  let ignitionTs = 0;

  let cssW = 0;
  let cssH = 0;
  let dpr = 1;
  let projectedGroups = [];
  let lensPt = { x: 0, y: 0 };
  let modelScreenLeft = 0;
  let modelScreenRight = 0;
  let modelScreenTop = 0;
  let modelScreenBot = 0;
  let modelScreenMaxR = 120;

  function projectAll(w, h) {
    if (!asset || w <= 0 || h <= 0) return;
    const p = computeInterviewProjection(asset, w, h);
    const halfW = w * 0.5;
    const halfH = h * 0.5;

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

    let minSx = w, maxSx = 0, minSy = h, maxSy = 0, maxR = 40;
    projectedGroups = asset.groups.map((g) => {
      const segs = g.segments;
      const pts = new Float32Array(segs * 4);
      const vc = g.vCoords;
      let valid = 0;
      const yKeep = new Float32Array(segs);
      const rKeep = new Float32Array(segs);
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
        const dist = Math.hypot((sx0 + sx1) * 0.5 - lensPt.x, (sy0 + sy1) * 0.5 - lensPt.y);
        rKeep[valid] = dist;
        if (dist > maxR) maxR = dist;
        if (sx0 < minSx) minSx = sx0;
        if (sx1 < minSx) minSx = sx1;
        if (sx0 > maxSx) maxSx = sx0;
        if (sx1 > maxSx) maxSx = sx1;
        if (sy0 < minSy) minSy = sy0;
        if (sy1 < minSy) minSy = sy1;
        if (sy0 > maxSy) maxSy = sy0;
        if (sy1 > maxSy) maxSy = sy1;
        valid += 1;
      }
      return { surface: g.surface, count: valid, pts, yNorm: yKeep, rDist: rKeep };
    });

    const invMaxR = 1 / Math.max(40, maxR);
    for (const grp of projectedGroups) {
      for (let i = 0; i < grp.count; i += 1) grp.rDist[i] *= invMaxR;
    }

    modelScreenLeft = Math.max(8, minSx);
    modelScreenRight = Math.min(w - 8, Math.max(minSx + 40, maxSx));
    modelScreenTop = Math.max(0, minSy);
    modelScreenBot = Math.min(h, Math.max(minSy + 40, maxSy));
    modelScreenMaxR = maxR;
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
    const loopElapsed = Math.max(0, elapsed - SCAN_IN_MS);
    const cycleIdx = Math.floor(loopElapsed / LOOP_CYCLE_MS);
    const cycleT = staticMode ? -1 : (loopElapsed % LOOP_CYCLE_MS) / LOOP_CYCLE_MS;
    const isRadialLoop = buildRaw >= 1 && (cycleIdx % 2 === 1);
    const wavePos = buildRaw < 1
      ? buildEase
      : (cycleT >= 0 ? (0.5 - 0.5 * Math.cos(Math.min(1, cycleT / 0.88) * Math.PI)) : -1);
    const waveFade = buildRaw < 1 ? 1 : (cycleT > 0.88 ? Math.max(0, 1 - (cycleT - 0.88) / 0.12) : Math.min(1, cycleT / 0.08));
    const bandHalf = buildRaw < 1 ? 0.075 : 0.085;
    const subsysT = (loopElapsed % SUBSYS_CYCLE_MS) / SUBSYS_CYCLE_MS;

    const dataHex = readToken(canvas, '--fui-data', '#4fd0e6');
    const intelCol = readToken(canvas, '--fui-intel', '#ff6b3d');
    const inkCol = readToken(canvas, '--fui-text-hi', '#f1f6f8');
    const wireRgb = parseHexToRgb(dataHex, '79, 208, 230');

    const ignRaw = ignitionTs > 0 && !staticMode ? Math.min(1, Math.max(0, (now - ignitionTs) / IGNITION_MS)) : 0;
    const ignEase = 1 - Math.pow(1 - ignRaw, 3);
    const ignActive = ignitionTs > 0 && !staticMode;

    // Pass 1: Authentic 10,650-segment 550W CAD wireframe with 4-module travelling sync breathe
    ctx.lineWidth = 1;
    let activeSurface = 'body';
    let bestModBoost = -1;
    for (const grp of projectedGroups) {
      const isOptic = grp.surface === 'optic';
      const ph = SURFACE_PHASE[grp.surface] ?? 0.5;
      const dPh = Math.min(Math.abs(subsysT - ph), 1 - Math.abs(subsysT - ph));
      const modBoost = staticMode || buildRaw < 1 ? 0 : Math.max(0, 1 - dPh / 0.24);
      if (modBoost > bestModBoost) { bestModBoost = modBoost; activeSurface = grp.surface; }
      const ignBoost = ignActive ? (1 - ignRaw) * 0.34 : 0;
      const baseAlpha = Math.min(0.95, (isOptic ? 0.78 : 0.42) + modBoost * (isOptic ? 0.14 : 0.16) + ignBoost);
      ctx.strokeStyle = `rgba(${wireRgb}, ${baseAlpha.toFixed(3)})`;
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
        for (let i = 0; i < cnt; i += 1) {
          if (yn[i] > buildEase) continue;
          const k = i * 4;
          ctx.moveTo(pts[k], pts[k + 1]);
          ctx.lineTo(pts[k + 2], pts[k + 3]);
        }
      }
      ctx.stroke();
    }

    // Pass 2: Volumetric CT / radial contour highlight wave
    if (!staticMode && wavePos >= 0 && waveFade > 0.02) {
      ctx.save();
      ctx.strokeStyle = inkCol;
      ctx.globalAlpha = (buildRaw < 1 ? 0.88 : 0.78) * waveFade;
      ctx.lineWidth = 1.25;
      ctx.beginPath();
      for (const grp of projectedGroups) {
        const pts = grp.pts;
        const metric = isRadialLoop ? grp.rDist : grp.yNorm;
        const cnt = grp.count;
        const lo = wavePos - bandHalf;
        const hi = buildRaw < 1 ? wavePos : (wavePos + bandHalf);
        for (let i = 0; i < cnt; i += 1) {
          const m = metric[i];
          if (m < lo || m > hi) continue;
          const k = i * 4;
          ctx.moveTo(pts[k], pts[k + 1]);
          ctx.lineTo(pts[k + 2], pts[k + 3]);
        }
      }
      ctx.stroke();
      ctx.restore();
    }

    // Pass 3: 1px Aerospace CT scan cursor OR radial wavefront ring
    if (!staticMode && wavePos >= 0 && waveFade > 0.02) {
      if (!isRadialLoop) {
        const scanY = Math.round(modelScreenTop + (modelScreenBot - modelScreenTop) * wavePos) + 0.5;
        if (scanY >= modelScreenTop && scanY <= modelScreenBot) {
          const pad = Math.min(26, cssW * 0.04);
          const xL = Math.max(8, modelScreenLeft - pad);
          const xR = Math.min(cssW - 8, modelScreenRight + pad);
          ctx.save();
          ctx.strokeStyle = `rgba(${wireRgb}, ${(0.72 * waveFade).toFixed(3)})`;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(xL, scanY); ctx.lineTo(xR, scanY);
          ctx.moveTo(xL, scanY - 4); ctx.lineTo(xL, scanY + 4);
          ctx.moveTo(xR, scanY - 4); ctx.lineTo(xR, scanY + 4);
          ctx.stroke();
          if (cssW >= 320) {
            ctx.font = '600 10px "JetBrains Mono", monospace';
            ctx.fillStyle = `rgba(${wireRgb}, ${(0.84 * waveFade).toFixed(3)})`;
            ctx.textAlign = 'right';
            ctx.textBaseline = 'bottom';
            const tag = buildRaw < 1
              ? `CAD SCAN ${Math.round(buildEase * 100)}%`
              : `${SURFACE_TAG[activeSurface] || 'SYNC'} · Y${wavePos.toFixed(2)}`;
            ctx.fillText(tag, xR - 4, scanY - 3);
          }
          ctx.restore();
        }
      } else {
        const ringR = Math.max(10, modelScreenMaxR * wavePos);
        ctx.save();
        ctx.strokeStyle = `rgba(${wireRgb}, ${(0.58 * waveFade).toFixed(3)})`;
        ctx.lineWidth = 1;
        ctx.setLineDash([8, 5]);
        ctx.beginPath();
        ctx.arc(lensPt.x, lensPt.y, ringR, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }
    }

    // Pass 4: Dual counter-rotating optical iris reticle + sonar ping + ignition lock-on burst
    if (lensPt.x > 0 && lensPt.y > 0) {
      const pulse = staticMode ? 0.65 : 0.5 + 0.5 * Math.sin(elapsed * 0.0046);
      const rCore = Math.max(4, Math.min(9, cssH * 0.011));
      const lockContract = ignActive ? (1 - 0.42 * ignEase) : 1;
      const rInner = rCore * (2.1 + 0.25 * pulse) * lockContract;
      const rOuter = rCore * 3.45 * lockContract;
      const rotCw = staticMode ? 0 : elapsed * 0.0009 + (ignActive ? ignEase * 1.4 : 0);
      const rotCcw = staticMode ? 0 : -elapsed * 0.00062 - (ignActive ? ignEase * 1.9 : 0);

      ctx.save();
      ctx.translate(lensPt.x, lensPt.y);

      if (ignActive) {
        const flareA = Math.sin(ignRaw * Math.PI);
        const spanX = Math.min(cssW * 0.46, Math.max(72, modelScreenMaxR * (0.35 + 0.78 * ignEase)));
        const spanY = Math.min(cssH * 0.26, Math.max(36, modelScreenMaxR * (0.20 + 0.36 * ignEase)));
        ctx.save();
        ctx.globalAlpha = Math.min(1, flareA * 0.95);
        ctx.strokeStyle = inkCol;
        ctx.lineWidth = 1.25;
        ctx.beginPath();
        ctx.moveTo(-spanX, 0); ctx.lineTo(spanX, 0);
        ctx.moveTo(0, -spanY); ctx.lineTo(0, spanY);
        ctx.stroke();

        const shockR = rCore * 1.5 + ignEase * modelScreenMaxR * 0.48;
        ctx.strokeStyle = inkCol;
        ctx.lineWidth = 1.6;
        ctx.globalAlpha = (1 - ignRaw) * 0.92;
        ctx.beginPath();
        ctx.arc(0, 0, shockR, 0, Math.PI * 2);
        ctx.stroke();

        const echoR = Math.max(rCore, shockR * 0.74);
        ctx.strokeStyle = intelCol;
        ctx.lineWidth = 1.3;
        ctx.globalAlpha = (1 - ignRaw * 0.85) * 0.85;
        ctx.beginPath();
        ctx.arc(0, 0, echoR, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      } else if (!staticMode) {
        const sonarT = (elapsed % SONAR_CYCLE_MS) / SONAR_CYCLE_MS;
        const sonarR = rCore * 1.4 + sonarT * Math.min(modelScreenMaxR * 0.58, rCore * 14);
        const sonarA = Math.pow(1 - sonarT, 1.8) * 0.46;
        if (sonarA > 0.02) {
          ctx.strokeStyle = intelCol;
          ctx.globalAlpha = sonarA;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.arc(0, 0, sonarR, 0, Math.PI * 2);
          ctx.stroke();
        }
      }

      ctx.save();
      ctx.rotate(rotCcw);
      ctx.strokeStyle = `rgba(${wireRgb}, 0.75)`;
      ctx.globalAlpha = 1;
      ctx.lineWidth = 1;
      for (let q = 0; q < 4; q += 1) {
        const a0 = q * (Math.PI * 0.5) + 0.22;
        ctx.beginPath();
        ctx.arc(0, 0, rOuter, a0, a0 + 0.68);
        ctx.stroke();
      }
      ctx.restore();

      ctx.save();
      ctx.rotate(rotCw);
      ctx.strokeStyle = intelCol;
      ctx.globalAlpha = 0.45 + 0.45 * pulse;
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.arc(0, 0, rInner, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();

      ctx.fillStyle = intelCol;
      ctx.globalAlpha = 0.80 + 0.20 * pulse;
      ctx.beginPath();
      ctx.arc(0, 0, rCore * 0.55, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  }

  function loop(now) {
    rafId = 0;
    if (destroyed) return;
    drawFrame(now);
    if (!isFrozen && !isReduced && !document.hidden) {
      rafId = requestAnimationFrame(loop); // fui-lint-ignore: R15 bounded preboot 550W CAD wireframe loop; destroyed upon 3D handoff, pauses when frozen/hidden/reduced-motion
    }
  }

  function kick() {
    if (destroyed || rafId) return;
    rafId = requestAnimationFrame(loop); // fui-lint-ignore: R15 one-shot schedule for bounded preboot CAD wireframe loop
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
      // If contour asset is unavailable, live 3D entity still boots normally.
    });

  return {
    setFrozen(nextFrozen) {
      isFrozen = Boolean(nextFrozen);
      if (isFrozen && rafId) { cancelAnimationFrame(rafId); rafId = 0; }
      kick();
    },
    triggerIgnition() {
      if (destroyed) return;
      ignitionTs = performance.now();
      kick();
    },
    destroy() {
      destroyed = true;
      if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
      ro?.disconnect();
    },
  };
}

export function createBootWireLifecycle({
  bootWireCanvas,
  getCanvas,
  isFrozen = () => false,
  isReduced = () => false,
} = {}) {
  let bootWire = null;
  let fadeTimer = 0;
  let handoffDone = false;

  function stop() {
    if (fadeTimer) { clearTimeout(fadeTimer); fadeTimer = 0; }
    bootWire?.destroy();
    bootWire = null;
    if (bootWireCanvas) { bootWireCanvas.hidden = true; bootWireCanvas.dataset.fadeOut = 'false'; }
    const canvas = getCanvas?.();
    if (canvas) delete canvas.dataset.bootHidden;
  }

  function start() {
    stop();
    handoffDone = false;
    if (!bootWireCanvas) return;
    bootWireCanvas.hidden = false;
    bootWireCanvas.dataset.fadeOut = 'false';
    const canvas = getCanvas?.();
    if (canvas) canvas.dataset.bootHidden = 'true';
    try {
      bootWire = createStageBootWire(bootWireCanvas, { frozen: isFrozen(), reduced: isReduced() });
    } catch { stop(); }
  }

  function handoff() {
    if (handoffDone) return;
    handoffDone = true;
    const canvas = getCanvas?.();
    if (canvas) delete canvas.dataset.bootHidden;
    if (!bootWire || !bootWireCanvas) { stop(); return; }
    const animated = !isFrozen() && !isReduced();
    if (animated) bootWire.triggerIgnition();
    fadeTimer = setTimeout(() => { // fui-lint-ignore: R15 one-shot crossfade handoff from preboot CAD wireframe to live 3D entity
      if (bootWireCanvas) bootWireCanvas.dataset.fadeOut = 'true';
      fadeTimer = setTimeout(() => { // fui-lint-ignore: R15 one-shot teardown after preboot wireframe opacity fade completes
        fadeTimer = 0;
        stop();
      }, 260);
    }, animated ? 180 : 60);
  }

  return {
    start,
    stop,
    handoff,
    setFrozen(next) { bootWire?.setFrozen(Boolean(next)); },
  };
}
