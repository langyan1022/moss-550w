/**
 * WE2 Authentic Planetary-Engine 8-Sector Radial Matrix + TH/RX/CH Telemetry Bulletins.
 *
 * Strictly derived from official Wandering Earth II FUI geometry:
 *  1) createRadialSectorMatrix(canvas, { onSelect })
 *     - 8 radial micro-mesh thermal/subsystem apertures (01..08) around a precision red core
 *     - 96 outer rim ticks + cardinal datum marks + throat-to-mouth concentric pulse waves
 *     - Flanking Left [01,08,07,06] & Right [02,03,04,05] linear tracks with 2px white cursors
 *     - White arc lock bracket + 4-segment elbow leader line + illuminated readout bar
 *     - Interactive click/hover picking on both dial sectors and bank rows
 *     - Strictly honors html[data-frozen="true"] and prefers-reduced-motion
 *  2) createBulletinStack(hostEl, { onReviewTurn, onInspectReadiness })
 *     - Authentic .we2-bulletin TH / RX / CH control-room telemetry bulletins:
 *       TH: 8GB VRAM / thermal margin bar + T-head threshold pin + percentage-point delta
 *       RX: Bidirectional OP-01 <-> 550W transmission rail + TX/RX timestamps + review key
 *       CH: 07/07 subsystem readiness bulletin with degraded channel jump cues
 */
import { escapeHtml } from './markdown.js';

const TAU = Math.PI * 2;
const SECTION = TAU / 8;
const LEFT_BANK = [0, 7, 6, 5];
const RIGHT_BANK = [1, 2, 3, 4];

export const DEFAULT_SECTORS = Object.freeze([
  { id: 'llm',              code: 'LLM', label: '核心大模型' },
  { id: 'voice',            code: 'VOX', label: '语音引擎' },
  { id: 'smart_turn',       code: 'TRN', label: '端点判停' },
  { id: 'realtime_live',    code: 'LIV', label: '全双工 LIVE' },
  { id: 'affect',           code: 'EMO', label: '情感共鸣' },
  { id: 'memory_cognition', code: 'MEM', label: '认知记忆' },
  { id: 'desktop_shell',    code: 'SHL', label: '桌面壳层' },
  { id: 'hardware',         code: 'HW',  label: '算力总线' },
]);

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const polar = (r, a) => [Math.cos(a) * r, Math.sin(a) * r];
const rgba = (rgb, a) => `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${a})`;

function fmtClock(isoOrMs) {
  if (!isoOrMs) return '--:--:--';
  const d = new Date(isoOrMs);
  if (Number.isNaN(d.getTime())) return '--:--:--';
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function readRgbPalette(el) {
  const styles = getComputedStyle(el || document.documentElement);
  const swatch = document.createElement('canvas');
  swatch.width = 1;
  swatch.height = 1;
  const ctx = swatch.getContext('2d', { willReadFrequently: true });
  const read = (token, fb) => {
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = fb;
    const val = styles.getPropertyValue(token).trim();
    if (val) ctx.fillStyle = val;
    ctx.fillRect(0, 0, 1, 1);
    const d = ctx.getImageData(0, 0, 1, 1).data;
    return [d[0], d[1], d[2]];
  };
  return {
    void:    read('--we2-void', '#04070a'),
    base:    read('--we2-base', '#090e14'),
    feed:    read('--we2-ueg', '#7bc9e8'),
    exhaust: read('--we2-heat', '#ff6e42'),
    eye:     read('--we2-eye', '#e5281b'),
    signal:  read('--we2-signal', '#f5b938'),
    ok:      read('--we2-ok', '#46d99a'),
    ink:     read('--we2-ink', '#f2f6f8'),
    steel:   read('--we2-dim', '#92a4b2'),
    rest:    read('--we2-line-2', '#2b3946'),
  };
}

function polyline(ctx, pts, ink, w = 1) {
  ctx.beginPath();
  pts.forEach(([x, y], i) => {
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.strokeStyle = ink;
  ctx.lineWidth = w;
  ctx.stroke();
}

function arcRing(ctx, r, a0, a1, ink, w = 1) {
  ctx.beginPath();
  ctx.arc(0, 0, r, a0, a1);
  ctx.strokeStyle = ink;
  ctx.lineWidth = w;
  ctx.stroke();
}

/**
 * Derive 8 real-data sector entries from MOSS readiness + hardware device stats.
 */
export function buildMossSectorData(readinessData, deviceData, phase = 'standby') {
  const subList = Array.isArray(readinessData?.subsystems) ? readinessData.subsystems : [];
  const byId = new Map(subList.map((s) => [String(s?.id || '').toLowerCase(), s]));
  const cpuPct = Number.isFinite(deviceData?.cpu_percent) ? Math.round(deviceData.cpu_percent) : 32;
  const g = deviceData?.gpu || {};
  const vUsed = Number.isFinite(g.vram_used_mib) ? g.vram_used_mib : (Number.isFinite(g.memory_used_mb) ? g.memory_used_mb : g.memory_used);
  const vTot = Number.isFinite(g.vram_total_mib) ? g.vram_total_mib : (Number.isFinite(g.memory_total_mb) ? g.memory_total_mb : g.memory_total);
  const vramUsed = Number.isFinite(vUsed) && Number.isFinite(vTot) && vTot > 0
    ? Math.round((vUsed / vTot) * 100)
    : (Number.isFinite(g.percent) ? Math.round(g.percent) : 22);
  const vramFreeG = Number.isFinite(g.free_vram_mib)
    ? `${(g.free_vram_mib / 1024).toFixed(1)}G余`
    : (Number.isFinite(vTot) && Number.isFinite(vUsed) ? `${(Math.max(0, vTot - vUsed) / 1024).toFixed(1)}G余` : '');
  const phaseBoost = phase === 'thinking' ? 14 : phase === 'speaking' ? 10 : phase === 'listening' ? 8 : 0;

  return DEFAULT_SECTORS.map((sec, idx) => {
    if (sec.id === 'hardware') {
      const hwLoad = clamp(Math.round(cpuPct * 0.55 + vramUsed * 0.45), 8, 99);
      const st = hwLoad >= 90 ? 'crit' : hwLoad >= 80 ? 'warn' : 'ok';
      return {
        ...sec,
        load: hwLoad,
        state: st,
        detail: `CPU ${cpuPct}% · VRAM ${vramUsed}%${vramFreeG ? ` (${vramFreeG})` : ''}`,
      };
    }
    const sub = byId.get(sec.id);
    if (!sub) {
      return { ...sec, load: 82 + ((idx * 3) % 12), state: 'idle', detail: 'STANDBY' };
    }
    const raw = String(sub.state || sub.status || (sub.ready ? 'ok' : 'warn')).toLowerCase();
    const isCrit = raw === 'crit' || raw === 'error' || raw === 'offline' || sub.ready === false;
    const isWarn = !isCrit && (raw === 'warn' || raw === 'degraded');
    const baseLoad = isCrit ? 0 : isWarn ? 54 : clamp(84 + ((idx * 5) % 12) + (idx === 0 || idx === 5 ? phaseBoost : 0), 65, 99);
    return {
      ...sec,
      load: baseLoad,
      state: isCrit ? 'crit' : isWarn ? 'warn' : 'ok',
      detail: String(sub.detail || sub.badge || (isCrit ? 'OFFLINE' : isWarn ? 'DEGRADED' : 'READY')),
    };
  });
}

export function createRadialSectorMatrix(canvas, { onSelect, onFocusChange, initialSelected = 0, autoPatrol = true } = {}) {
  const output = canvas?.getContext?.('2d');
  if (!output) {
    return { update() {}, setSelected() {}, setPhase() {}, setFrozen() {}, getSelected() { return null; }, resize() {}, destroy() {} };
  }

  const plate = document.createElement('canvas');
  const pCtx = plate.getContext('2d');
  const reducedQuery = typeof matchMedia === 'function'
    ? matchMedia('(prefers-reduced-motion: reduce)')
    : { matches: false };

  const PATROL_INTERVAL_S = 3.8;
  const PIN_RELEASE_S = 20.0;

  let palette = readRgbPalette(canvas);
  let numberFamily = getComputedStyle(canvas).getPropertyValue('--we2-font-num').trim() || '"DINish", monospace';
  let sectors = buildMossSectorData(null, null, 'standby');
  let selectedIdx = clamp(initialSelected, 0, 7);
  let hoveredIdx = -1;
  let currentPhase = 'standby';
  let liveLinked = [];
  let pinned = false;
  let pinElapsed = 0;
  let patrolTimer = 0;
  let lastAnnouncedKey = '';
  let frozen = document.documentElement?.dataset?.frozen === 'true';
  let destroyed = false;
  let rafId = 0;
  let lastTs = 0;
  let elapsed = 0;
  let cacheKey = '';
  let cachedFrame = null;

  function computeLinkedSectors() {
    // 1. Alert override: automatically multi-link all degraded/critical channels
    const abnormal = [];
    sectors.forEach((s, i) => {
      if (s.state === 'crit' || s.state === 'warn') abnormal.push(i);
    });
    if (abnormal.length) return { mode: 'ALERT', indices: abnormal.slice(0, 3) };

    // 2. Active cognitive / acoustic phase multi-link engagement
    if (currentPhase === 'thinking') return { mode: 'LINK', indices: [0, 5, 7] }; // LLM + MEM + HW
    if (currentPhase === 'listening') {
      const liveReady = sectors[3]?.state === 'ok';
      return { mode: 'LINK', indices: liveReady ? [2, 1, 3] : [2, 1] }; // TRN + VOX (+ LIV)
    }
    if (currentPhase === 'speaking') return { mode: 'LINK', indices: [1, 4] }; // VOX + EMO
    if (currentPhase === 'takeover' || currentPhase === 'critical') return { mode: 'ALERT', indices: [0, 1, 7] };
    return { mode: pinned ? 'PIN' : (autoPatrol ? 'PATROL' : 'LOCK'), indices: [selectedIdx] };
  }

  function resolveFocusState() {
    if (hoveredIdx >= 0) {
      return { primary: hoveredIdx, linked: [hoveredIdx], mode: 'HOVER' };
    }
    if (pinned) {
      return { primary: selectedIdx, linked: [selectedIdx], mode: 'PIN' };
    }
    const comp = computeLinkedSectors();
    if (liveLinked.length) {
      return { primary: liveLinked[0], linked: liveLinked.slice(0, 3), mode: 'LINK' };
    }
    if (comp.mode === 'ALERT' || comp.mode === 'LINK') {
      return { primary: comp.indices[0], linked: comp.indices, mode: comp.mode };
    }
    return { primary: selectedIdx, linked: [selectedIdx], mode: comp.mode };
  }

  function announceFocus(force = false) {
    const st = resolveFocusState();
    const sec = sectors[st.primary];
    if (!sec) return;
    const key = `${st.mode}:${st.linked.join(',')}:${sec.load}:${sec.detail}`;
    if (!force && key === lastAnnouncedKey) return;
    lastAnnouncedKey = key;
    onFocusChange?.(sec, st.primary, {
      mode: st.mode,
      linkedIndices: st.linked,
      linkedSectors: st.linked.map((i) => sectors[i]).filter(Boolean),
    });
  }

  function computeFrame(width, height) {
    const cx = width / 2;
    const cy = height / 2;
    const compact = width < 380;
    const radius = Math.max(
      20,
      compact
        ? Math.min(height * 0.37, width * 0.25)
        : Math.min(height * 0.385, width * 0.195),
    );
    const bankHeight = Math.min(height * 0.78, 132);
    const bayWidth = Math.max(0, cx - radius * 1.36 - 12);
    return {
      width,
      height,
      cx,
      cy,
      radius,
      bayWidth,
      bankHeight,
      top: cy - bankHeight / 2,
      rowHeight: bankHeight / 4,
    };
  }

  function bankRow(frame, index) {
    const right = RIGHT_BANK.includes(index);
    const row = (right ? RIGHT_BANK : LEFT_BANK).indexOf(index);
    return {
      right,
      x: right ? frame.width - 8 - frame.bayWidth : 8,
      y: frame.top + (row + 0.5) * frame.rowHeight,
    };
  }

  function sectorColor(sec, fallback) {
    if (sec.state === 'crit') return palette.eye;
    if (sec.state === 'warn') return palette.signal;
    return fallback;
  }

  function drawAperture(ctx, radius, color, angle, stopped) {
    const inner = radius * 0.345;
    const outer = radius * 0.825;
    const left = angle - 0.266;
    const right = angle + 0.266;

    ctx.beginPath();
    ctx.arc(0, 0, inner, left, right);
    ctx.arc(0, 0, outer, right, left, true);
    ctx.closePath();
    ctx.fillStyle = rgba(color, stopped ? 0.06 : 0.18);
    ctx.fill();
    ctx.strokeStyle = rgba(color, stopped ? 0.85 : 0.36);
    ctx.lineWidth = stopped ? 1.1 : 0.8;
    ctx.stroke();

    ctx.save();
    ctx.clip();
    // Concentric radial mesh ribs
    for (let step = 1; step < 9; step += 1) {
      const rib = inner + ((outer - inner) * step) / 9;
      arcRing(ctx, rib, left + 0.015, right - 0.015, rgba(color, stopped ? 0.16 : step % 3 === 0 ? 0.42 : 0.18), 0.75);
    }
    // Longitudinal spokes
    for (const off of [-0.175, -0.09, 0, 0.09, 0.175]) {
      polyline(ctx, [polar(inner, angle + off), polar(outer, angle + off * 0.74)], rgba(color, off === 0 ? 0.56 : 0.26), 0.75);
    }
    // Center nozzle block
    const center = polar(radius * 0.59, angle);
    ctx.translate(center[0], center[1]);
    ctx.rotate(angle);
    ctx.strokeStyle = rgba(palette.ink, stopped ? 0.86 : 0.54);
    ctx.lineWidth = 0.9;
    ctx.strokeRect(-4, -2.2, 8, 4.4);
    ctx.fillStyle = rgba(color, stopped ? 0.8 : 0.74);
    ctx.fillRect(-2, -1, 4, 2);
    if (stopped) {
      polyline(ctx, [[-5, -5], [5, 5]], rgba(palette.ink, 0.8), 0.8);
      polyline(ctx, [[-5, 5], [5, -5]], rgba(palette.ink, 0.8), 0.8);
    }
    ctx.restore();

    arcRing(ctx, radius * 0.943, left, right, rgba(color, stopped ? 0.94 : 0.56), stopped ? 2 : 1);
  }

  function renderStaticPlate(frame, scaleX, scaleY) {
    const { width, height, cx, cy, radius, bayWidth, bankHeight, top } = frame;
    plate.width = canvas.width;
    plate.height = canvas.height;
    pCtx.setTransform(scaleX, 0, 0, scaleY, 0, 0);
    pCtx.clearRect(0, 0, width, height);

    pCtx.fillStyle = rgba(palette.void, 1);
    pCtx.fillRect(0, 0, width, height);

    // Fine calibrated coordinate grid
    const gridStep = Math.max(12, Math.round(radius / 3.8));
    for (let x = cx % gridStep; x < width; x += gridStep) {
      polyline(pCtx, [[Math.round(x) + 0.5, 1], [Math.round(x) + 0.5, height - 1]], rgba(palette.rest, 0.34), 0.7);
    }
    for (let y = cy % gridStep; y < height; y += gridStep) {
      polyline(pCtx, [[1, Math.round(y) + 0.5], [width - 1, Math.round(y) + 0.5]], rgba(palette.rest, 0.34), 0.7);
    }
    // Principal datum axes
    polyline(pCtx, [[2, Math.round(cy) + 0.5], [width - 2, Math.round(cy) + 0.5]], rgba(palette.steel, 0.22), 0.8);
    polyline(pCtx, [[Math.round(cx) + 0.5, 2], [Math.round(cx) + 0.5, height - 2]], rgba(palette.steel, 0.22), 0.8);

    // Center 8-sector turbine rotor
    pCtx.save();
    pCtx.translate(cx, cy);
    arcRing(pCtx, radius * 0.985, 0, TAU, rgba(palette.steel, 0.32), 0.9);
    arcRing(pCtx, radius * 0.912, 0, TAU, rgba(palette.steel, 0.52), 0.9);
    arcRing(pCtx, radius * 0.88, 0, TAU, rgba(palette.feed, 0.54), 0.95);
    arcRing(pCtx, radius * 0.32, 0, TAU, rgba(palette.steel, 0.32), 0.9);
    arcRing(pCtx, radius * 0.278, 0, TAU, rgba(palette.steel, 0.5), 0.9);

    for (let t = 0; t < 96; t += 1) {
      const a = (t * TAU) / 96;
      const major = t % 6 === 0;
      polyline(pCtx, [polar(radius * (major ? 0.955 : 0.975), a), polar(radius * 1.02, a)], rgba(palette.steel, major ? 0.65 : 0.3), 0.75);
    }
    for (const a of [-Math.PI / 2, 0, Math.PI / 2, Math.PI]) {
      polyline(pCtx, [polar(radius * 1.11, a), polar(radius * 1.04, a)], rgba(palette.ink, 0.65), 1);
    }
    for (let i = 0; i < 8; i += 1) {
      const a = i * SECTION + SECTION / 2;
      const fp = polar(radius * 0.848, a);
      pCtx.strokeStyle = rgba(palette.steel, 0.52);
      pCtx.lineWidth = 0.8;
      pCtx.strokeRect(fp[0] - 1.1, fp[1] - 1.1, 2.2, 2.2);
    }

    pCtx.font = `600 ${Math.max(9.5, Math.min(11.5, radius * 0.165))}px ${numberFamily}`;
    pCtx.textAlign = 'center';
    pCtx.textBaseline = 'middle';

    for (let i = 0; i < 8; i += 1) {
      const a = -Math.PI / 2 + i * SECTION;
      const sec = sectors[i];
      const stopped = sec.state === 'crit' || sec.load <= 0;
      const ink = sectorColor(sec, palette.exhaust);
      drawAperture(pCtx, radius, ink, a, stopped);
      const lp = polar(radius * 1.19, a);
      pCtx.fillStyle = rgba(stopped ? ink : palette.steel, stopped ? 1 : 0.9);
      pCtx.fillText(String(i + 1).padStart(2, '0'), lp[0], lp[1]);
    }

    // Center 550W crimson optical hub
    arcRing(pCtx, radius * 0.195, 0, TAU, rgba(palette.exhaust, 0.35), 1);
    arcRing(pCtx, radius * 0.135, 0, TAU, rgba(palette.exhaust, 0.96), 2);
    arcRing(pCtx, radius * 0.08, 0, TAU, rgba(palette.ink, 0.94), 1.2);
    pCtx.fillStyle = rgba(palette.ink, 0.95);
    pCtx.fillRect(-1.2, -1.2, 2.4, 2.4);
    polyline(pCtx, [[-radius * 0.21, 0], [-radius * 0.1, 0]], rgba(palette.feed, 0.86), 1);
    polyline(pCtx, [[radius * 0.1, 0], [radius * 0.21, 0]], rgba(palette.feed, 0.86), 1);
    pCtx.restore();

    // Left & Right 4-row linear mechanical track banks
    if (bayWidth >= 46) {
      const drawBank = (bx, indices) => {
        const rh = bankHeight / indices.length;
        pCtx.font = `600 10px ${numberFamily}`;
        pCtx.textAlign = 'left';
        pCtx.textBaseline = 'middle';
        indices.forEach((secIdx, row) => {
          const y = top + rh * (row + 0.5);
          const sec = sectors[secIdx];
          const stopped = sec.state === 'crit' || sec.load <= 0;
          const accent = sectorColor(sec, palette.feed);
          const tx = bx + 20;
          const tw = Math.max(18, bayWidth - 20);
          pCtx.fillStyle = rgba(stopped ? accent : palette.ink, stopped ? 0.96 : 0.65);
          pCtx.fillText(String(secIdx + 1).padStart(2, '0'), bx, y);

          pCtx.strokeStyle = rgba(stopped ? accent : palette.steel, stopped ? 0.82 : 0.42);
          pCtx.lineWidth = 0.85;
          pCtx.strokeRect(tx, y - 3.2, tw, 6.4);

          if (stopped) {
            for (let off = 2; off < tw - 4; off += 5) {
              polyline(pCtx, [[tx + off, y + 2.4], [tx + off + 4, y - 2.4]], rgba(accent, 0.55), 0.8);
            }
          } else {
            const segGap = (tw - 4) / 8;
            for (let s = 0; s < 8; s += 1) {
              pCtx.fillStyle = rgba(accent, 0.18);
              pCtx.fillRect(tx + 2 + s * segGap, y - 1.4, segGap * 0.64, 2.8);
            }
          }
          polyline(pCtx, [[bx, y + rh * 0.5 - 1], [bx + bayWidth, y + rh * 0.5 - 1]], rgba(palette.rest, 0.46), 0.75);
        });
      };
      drawBank(8, LEFT_BANK);
      drawBank(width - 8 - bayWidth, RIGHT_BANK);
    }
  }

  function drawFrame() {
    if (destroyed) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width < 4 || rect.height < 4) return;
    const width = rect.width;
    const height = rect.height;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const pw = Math.max(2, Math.round(width * dpr));
    const ph = Math.max(2, Math.round(height * dpr));
    const scaleX = pw / width;
    const scaleY = ph / height;
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
    }

    const frame = computeFrame(width, height);
    cachedFrame = frame;
    const sceneKey = `${document.documentElement?.dataset?.scene || '550w'}:${pw}x${ph}:${Math.round(width * 10)}x${Math.round(height * 10)}:${sectors.map((s) => `${s.state}:${s.load}`).join(',')}`;
    if (sceneKey !== cacheKey) {
      cacheKey = sceneKey;
      palette = readRgbPalette(canvas);
      numberFamily = getComputedStyle(canvas).getPropertyValue('--we2-font-num').trim() || '"DINish", monospace';
      renderStaticPlate(frame, scaleX, scaleY);
    }

    output.setTransform(1, 0, 0, 1, 0, 0);
    output.clearRect(0, 0, pw, ph);
    output.drawImage(plate, 0, 0);
    output.setTransform(scaleX, 0, 0, scaleY, 0, 0);

    const { cx, cy, radius, bayWidth, rowHeight } = frame;
    const focusState = resolveFocusState();
    const activeIdx = focusState.primary;
    const linkedSet = new Set(focusState.linked);

    // 1. Live concentric drive arcs inside each aperture + sliding cursor on each linear track
    for (let i = 0; i < 8; i += 1) {
      const sec = sectors[i];
      const strength = clamp(sec.load / 100, 0, 1);
      if (strength <= 0 || sec.state === 'crit') continue;
      const offset = ((i * 3) % 8) / 8;
      const speedMult = linkedSet.has(i) && focusState.linked.length > 1 ? 1.45 : 1.0;
      const cycle = (elapsed * 0.62 * speedMult + offset) % 1;
      const angle = -Math.PI / 2 + i * SECTION;
      const driveInk = sectorColor(sec, palette.exhaust);

      output.save();
      output.translate(cx, cy);
      for (let echo = 0; echo < 3; echo += 1) {
        const rp = cycle - echo * 0.085;
        if (rp <= 0 || rp >= 1) continue;
        const travel = radius * (0.365 + rp * 0.43);
        const span = 0.18 + 0.045 * rp;
        const env = Math.min(1, rp * 9, (1 - rp) * 9);
        const alpha = ((0.42 + strength * 0.56) * env) / (1 + echo);
        arcRing(output, travel, angle - span, angle + span, rgba(driveInk, alpha), echo ? 1.05 : 2.1);
        if (!echo) arcRing(output, travel, angle - 0.085, angle + 0.085, rgba(palette.ink, alpha * 0.85), 1);
      }
      output.restore();

      if (bayWidth >= 46 && !linkedSet.has(i)) {
        const { x, y, right } = bankRow(frame, i);
        const tx = x + 20;
        const tw = Math.max(18, bayWidth - 20);
        const start = tx + 2;
        const avail = tw - 4;
        const reach = Math.max(4, strength * avail);
        const dir = right ? -1 : 1;
        const gate = right ? start + avail : start;
        const litStart = right ? gate - reach : gate;
        const trackInk = sectorColor(sec, palette.feed);

        output.fillStyle = rgba(trackInk, 0.28);
        output.fillRect(litStart, y - 1.35, reach, 2.7);
        const lead = reach * cycle;
        const tail = Math.max(0, lead - Math.max(8, reach * 0.22));
        const from = gate + dir * tail;
        const to = gate + dir * lead;
        output.fillStyle = rgba(trackInk, 0.82);
        output.fillRect(Math.min(from, to), y - 1.6, Math.abs(to - from), 3.2);
        output.fillStyle = rgba(palette.ink, 0.96);
        output.fillRect(clamp(to - 1, start, start + avail - 2), y - 2.1, 2, 4.2);
      }
    }

    // 2. Render linked sector callouts: secondary co-active links first (ice-cyan), then primary focus (crisp white)
    const drawLinkedSector = (idx, isPrimary) => {
      const sel = sectors[idx];
      if (!sel) return;
      const angle = -Math.PI / 2 + idx * SECTION;
      const { x, y, right } = bankRow(frame, idx);
      const accent = sectorColor(sel, palette.feed);
      const pen = isPrimary ? rgba(palette.ink, 0.96) : rgba(accent, 0.92);

      output.save();
      output.translate(cx, cy);
      arcRing(output, radius * 0.865, angle - 0.268, angle + 0.268, pen, isPrimary ? 2.3 : 1.75);
      for (const edge of [angle - 0.268, angle + 0.268]) {
        polyline(output, [polar(radius * 0.78, edge), polar(radius * 0.87, edge)], pen, isPrimary ? 1.4 : 1.1);
      }
      const upper = idx === 0 || idx === 4;
      const offA = upper ? -0.22 : Math.cos(angle) * 0.18;
      const anchor = polar(radius * 0.86, angle + offA);
      const elbow = polar(radius * (isPrimary ? 1.08 : 1.04), angle + offA);
      const dir = right ? 1 : -1;
      const bankEdge = right ? x : x + bayWidth;
      if (bayWidth >= 46) {
        if (!isPrimary) output.setLineDash([3, 2]);
        polyline(
          output,
          [anchor, elbow, [dir * radius * (isPrimary ? 1.24 : 1.18), y - cy], [bankEdge - cx, y - cy]],
          isPrimary ? rgba(palette.ink, 0.82) : rgba(accent, 0.78),
          isPrimary ? 1 : 0.95,
        );
        output.setLineDash([]);
      }
      output.restore();

      const hasBank = bayWidth >= 46;
      if (!hasBank && !isPrimary) return;
      const boxW = hasBank ? bayWidth : Math.min(width - 12, 112);
      const boxH = hasBank ? Math.max(22, rowHeight - (isPrimary ? 2 : 5)) : 22;
      const boxX = hasBank ? x : 6;
      const boxY = hasBank ? y - boxH / 2 : 6;
      const railX = right ? boxX : boxX + boxW - 2;

      output.save();
      output.fillStyle = rgba(palette.base, isPrimary ? 0.96 : 0.90);
      output.fillRect(boxX, boxY, boxW, boxH);
      output.fillStyle = rgba(accent, isPrimary ? 0.15 : 0.10);
      output.fillRect(boxX, boxY, boxW, boxH);
      output.fillStyle = pen;
      output.fillRect(railX, boxY, 2, boxH);

      const fs = clamp(boxH * (isPrimary ? 0.62 : 0.56), 10.5, isPrimary ? 16 : 13.5);
      const baseline = boxY + boxH * 0.48 + fs * 0.28;
      output.textAlign = 'left';
      output.textBaseline = 'alphabetic';
      const loadStr = String(sel.load);
      output.font = `700 ${Math.round(fs)}px ${numberFamily}`;
      const valW = output.measureText(loadStr).width;
      output.font = `500 ${Math.max(8, Math.round(fs * 0.72))}px ${numberFamily}`;
      const unitW = output.measureText('%').width;
      const valX = boxX + boxW - 6 - unitW - 1 - valW;

      output.fillStyle = pen;
      output.font = `600 ${Math.round(fs * 0.78)}px ${numberFamily}`;
      const numStr = String(idx + 1).padStart(2, '0');
      output.fillText(numStr, boxX + 5, baseline);
      const codeX = boxX + (boxW >= 112 ? 24 : 19);
      if (boxW >= 68 && valX - codeX >= 18) {
        output.fillStyle = rgba(palette.steel, isPrimary ? 0.92 : 0.80);
        output.font = `600 ${Math.max(8, Math.round(fs * 0.58))}px "JetBrains Mono", monospace`;
        output.fillText(sel.code, codeX, baseline - 0.5);
      }

      output.fillStyle = rgba(accent, 1);
      output.font = `500 ${Math.max(8, Math.round(fs * 0.72))}px ${numberFamily}`;
      output.fillText('%', valX + valW + 1, baseline);
      output.font = `700 ${Math.round(fs)}px ${numberFamily}`;
      output.fillText(loadStr, valX, baseline);

      const trkW = boxW - 12;
      const trkY = boxY + boxH - 3.5;
      polyline(output, [[boxX + 6, trkY], [boxX + 6 + trkW, trkY]], rgba(palette.steel, 0.45), 1);
      if (sel.load > 0) {
        output.fillStyle = rgba(accent, isPrimary ? 1 : 0.85);
        output.fillRect(boxX + 6, trkY - 1, trkW * clamp(sel.load / 100, 0, 1), isPrimary ? 2 : 1.5);
      }
      output.restore();
    };

    for (const idx of focusState.linked) {
      if (idx !== activeIdx) drawLinkedSector(idx, false);
    }
    drawLinkedSector(activeIdx, true);
  }

  function pickAt(clientX, clientY) {
    if (!cachedFrame) return -1;
    const rect = canvas.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    const f = cachedFrame;
    const row = Math.floor((y - f.top) / f.rowHeight);
    if (f.bayWidth >= 46 && row >= 0 && row < 4) {
      if (x >= 8 && x <= 8 + f.bayWidth) return LEFT_BANK[row];
      if (x >= f.width - 8 - f.bayWidth && x <= f.width - 8) return RIGHT_BANK[row];
    }
    const dx = x - f.cx;
    const dy = y - f.cy;
    const dist = Math.hypot(dx, dy) / Math.max(1, f.radius);
    if (dist < 0.28 || dist > 1.28) return -1;
    const turn = (Math.atan2(dy, dx) + Math.PI / 2 + TAU) % TAU;
    return Math.round(turn / SECTION) % 8;
  }

  const onMove = (ev) => {
    const hit = pickAt(ev.clientX, ev.clientY);
    canvas.style.cursor = hit >= 0 ? 'pointer' : 'default';
    if (hit !== hoveredIdx) {
      hoveredIdx = hit;
      drawFrame();
      announceFocus();
    }
  };
  const onLeave = () => {
    if (hoveredIdx !== -1) {
      hoveredIdx = -1;
      drawFrame();
      announceFocus();
    }
  };
  const onClick = (ev) => {
    const hit = pickAt(ev.clientX, ev.clientY);
    if (hit >= 0) {
      if (pinned && selectedIdx === hit) {
        pinned = false;
        patrolTimer = 0;
      } else {
        selectedIdx = hit;
        pinned = true;
        pinElapsed = 0;
      }
      drawFrame();
      announceFocus(true);
      onSelect?.(sectors[hit], hit, { pinned });
    }
  };
  canvas.addEventListener('pointermove', onMove);
  canvas.addEventListener('pointerleave', onLeave);
  canvas.addEventListener('click', onClick);

  function tick(ts) {
    rafId = 0;
    if (destroyed) return;
    const dt = lastTs ? Math.min(0.08, (ts - lastTs) / 1000) : 0.016;
    lastTs = ts;
    if (!frozen && !reducedQuery.matches && !document.hidden) {
      elapsed += dt;
      if (pinned) {
        pinElapsed += dt;
        if (pinElapsed >= PIN_RELEASE_S) {
          pinned = false;
          patrolTimer = 0;
          announceFocus();
        }
      } else if (autoPatrol && hoveredIdx < 0 && currentPhase === 'standby' && !liveLinked.length) {
        patrolTimer += dt;
        if (patrolTimer >= PATROL_INTERVAL_S) {
          patrolTimer = 0;
          selectedIdx = (selectedIdx + 1) % 8;
          announceFocus();
        }
      }
      drawFrame();
      rafId = requestAnimationFrame(tick);
    } else {
      drawFrame();
    }
  }

  function startLoop() {
    if (destroyed || rafId) return;
    lastTs = 0;
    if (frozen || reducedQuery.matches) {
      drawFrame();
      return;
    }
    rafId = requestAnimationFrame(tick);
  }

  const onFreeze = () => {
    frozen = document.documentElement?.dataset?.frozen === 'true';
    if (frozen && rafId) { cancelAnimationFrame(rafId); rafId = 0; drawFrame(); }
    else if (!frozen) startLoop();
  };
  const onScene = () => { cacheKey = ''; drawFrame(); };
  let resizeObserver = null;
  if (typeof ResizeObserver === 'function') {
    resizeObserver = new ResizeObserver(() => {
      cacheKey = '';
      drawFrame();
    });
    resizeObserver.observe(canvas);
  }
  document.documentElement.addEventListener('we2:freeze', onFreeze);
  window.addEventListener('we2:scene-change', onScene);
  startLoop();

  return {
    update(nextSectors) {
      if (Array.isArray(nextSectors) && nextSectors.length === 8) {
        sectors = nextSectors;
        cacheKey = '';
        drawFrame();
        announceFocus();
      }
    },
    setPhase(phase, { activeIndices } = {}) {
      const next = String(phase || 'standby').toLowerCase();
      if (next !== 'standby' && next !== currentPhase) {
        pinned = false;
      }
      currentPhase = next;
      liveLinked = Array.isArray(activeIndices)
        ? activeIndices.map((n) => clamp(Number(n) || 0, 0, 7)).slice(0, 3)
        : [];
      drawFrame();
      announceFocus();
    },
    setSelected(idx) {
      selectedIdx = clamp(Number(idx) || 0, 0, 7);
      pinned = true;
      pinElapsed = 0;
      drawFrame();
      announceFocus(true);
    },
    getSelected: () => sectors[resolveFocusState().primary] || null,
    getFocusState: () => resolveFocusState(),
    setFrozen(flag) {
      frozen = Boolean(flag);
      if (frozen && rafId) { cancelAnimationFrame(rafId); rafId = 0; }
      drawFrame();
      if (!frozen) startLoop();
    },
    resize: () => { cacheKey = ''; drawFrame(); },
    destroy() {
      destroyed = true;
      if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
      resizeObserver?.disconnect();
      resizeObserver = null;
      canvas.removeEventListener('pointermove', onMove);
      canvas.removeEventListener('pointerleave', onLeave);
      canvas.removeEventListener('click', onClick);
      document.documentElement.removeEventListener('we2:freeze', onFreeze);
      window.removeEventListener('we2:scene-change', onScene);
    },
  };
}

/**
 * Authentic Wandering Earth II Control-Room TH / RX / CH Telemetry Bulletin Stack.
 */
export function createBulletinStack(hostEl, { onReviewTurn, onInspectReadiness } = {}) {
  if (!hostEl) {
    return { updateDevice() {}, updateState() {}, updateReadiness() {}, destroy() {} };
  }

  const wrap = document.createElement('div');
  wrap.className = 'we2-bul-stack';
  wrap.innerHTML = `
    <section class="we2-bulletin we2-bul we2-bul--th" data-bul-th data-state="ok">
      <span class="we2-bulletin__code" aria-hidden="true">TH</span>
      <div class="we2-bulletin__body">
        <h3 data-th-title>显存余量正常</h3>
        <p class="we2-bul__sub">实测 <strong class="we2-num" data-th-val>--</strong> · 下限 <span class="we2-num">20%</span></p>
        <div class="we2-bul-range" data-th-range style="--pin: 20%">
          <i class="we2-bul-range__fill" data-th-fill style="width: 72%"></i>
        </div>
        <p class="we2-bul__delta" data-th-delta>等待显存采样…</p>
      </div>
    </section>

    <section class="we2-bulletin we2-bul we2-bul--rx" data-bul-rx data-rx-stage="confirmed">
      <span class="we2-bulletin__code" aria-hidden="true">RX</span>
      <div class="we2-bulletin__body">
        <div class="we2-bul-rx__head">
          <h3 data-rx-title>链路就绪</h3>
          <button type="button" class="we2-bul-rx__btn" data-rx-review title="聚焦最新回执轮次">回看</button>
        </div>
        <div class="we2-bul-rx__route">
          <span data-rx-src>OP-01</span>
          <i class="we2-bul-rx__track" aria-hidden="true"></i>
          <span data-rx-dst>550W</span>
        </div>
        <div class="we2-bul-rx__time"><span>发出</span><time class="we2-num" data-rx-sent>--:--:--</time></div>
        <div class="we2-bul-rx__time"><span data-rx-last-lbl>本笔回执</span><time class="we2-num" data-rx-reply>--:--:--</time></div>
      </div>
    </section>

    <section class="we2-bulletin we2-bul we2-bul--ch" data-bul-ch data-state="ok">
      <span class="we2-bulletin__code" aria-hidden="true">CH</span>
      <div class="we2-bulletin__body">
        <div class="we2-bul-rx__head">
          <h3 data-ch-title>通道全组就绪</h3>
          <button type="button" class="we2-bul-rx__btn" data-ch-open title="查看子系统矩阵与诊断">矩阵</button>
        </div>
        <p class="we2-bul__sub"><strong class="we2-num" data-ch-ratio>07 / 07</strong> 可用 · <span data-ch-note>全组在线</span></p>
      </div>
    </section>
  `;
  hostEl.replaceChildren(wrap);

  const thEl = wrap.querySelector('[data-bul-th]');
  const thTitle = wrap.querySelector('[data-th-title]');
  const thVal = wrap.querySelector('[data-th-val]');
  const thFill = wrap.querySelector('[data-th-fill]');
  const thDelta = wrap.querySelector('[data-th-delta]');

  const rxEl = wrap.querySelector('[data-bul-rx]');
  const rxTitle = wrap.querySelector('[data-rx-title]');
  const rxSrc = wrap.querySelector('[data-rx-src]');
  const rxDst = wrap.querySelector('[data-rx-dst]');
  const rxSent = wrap.querySelector('[data-rx-sent]');
  const rxLastLbl = wrap.querySelector('[data-rx-last-lbl]');
  const rxReply = wrap.querySelector('[data-rx-reply]');
  const rxReviewBtn = wrap.querySelector('[data-rx-review]');

  const chEl = wrap.querySelector('[data-bul-ch]');
  const chTitle = wrap.querySelector('[data-ch-title]');
  const chRatio = wrap.querySelector('[data-ch-ratio]');
  const chNote = wrap.querySelector('[data-ch-note]');
  const chOpenBtn = wrap.querySelector('[data-ch-open]');

  rxReviewBtn?.addEventListener('click', () => onReviewTurn?.());
  chOpenBtn?.addEventListener('click', () => onInspectReadiness?.());

  const FLOOR_PCT = 20;

  return {
    updateDevice(dev) {
      if (!dev || typeof dev !== 'object') return;
      const gUsed = dev.gpu?.memory_used;
      const gTotal = dev.gpu?.memory_total;
      const gTemp = dev.gpu?.temperature_c;
      const mAvail = dev.memory?.available;
      const mTotal = dev.memory?.total;

      let freePct = null;
      let freeLabel = '';
      if (Number.isFinite(gUsed) && Number.isFinite(gTotal) && gTotal > 0) {
        freePct = clamp(((gTotal - gUsed) / gTotal) * 100, 0, 100);
        const freeGib = Math.max(0, (gTotal - gUsed) / (1024 ** 3));
        freeLabel = `${freePct.toFixed(1)}% (${freeGib.toFixed(1)}G)`;
      } else if (Number.isFinite(mAvail) && Number.isFinite(mTotal) && mTotal > 0) {
        freePct = clamp((mAvail / mTotal) * 100, 0, 100);
        freeLabel = `${freePct.toFixed(1)}%`;
      }
      if (freePct === null) return;

      const delta = freePct - FLOOR_PCT;
      const isCrit = freePct < FLOOR_PCT;
      const isWarn = !isCrit && (freePct < 32 || (Number.isFinite(gTemp) && gTemp >= 82));
      if (thEl) thEl.dataset.state = isCrit ? 'crit' : isWarn ? 'warn' : 'ok';
      if (thTitle) thTitle.textContent = isCrit ? '显存余量告警' : isWarn ? '显存余量趋紧' : '显存余量正常';
      if (thVal) thVal.textContent = freeLabel;
      if (thFill) thFill.style.width = `${freePct.toFixed(1)}%`;
      if (thDelta) {
        const tempNote = Number.isFinite(gTemp) ? ` · ${Math.round(gTemp)}°C` : '';
        thDelta.textContent = delta >= 0
          ? `高于下限 ${delta.toFixed(1)} 个百分点${tempNote}`
          : `低于下限 ${Math.abs(delta).toFixed(1)} 个百分点${tempNote}`;
      }
    },

    updateState(state) {
      const turns = Array.isArray(state?.turns) ? state.turns : [];
      const last = turns[turns.length - 1];
      if (!last) {
        if (rxTitle) rxTitle.textContent = '通道待命';
        if (rxEl) rxEl.dataset.rxStage = 'idle';
        if (rxSent) rxSent.textContent = '--:--:--';
        if (rxReply) rxReply.textContent = '--:--:--';
        return;
      }
      const thinking = last.status === 'thinking';
      const err = last.status === 'error';
      if (rxEl) rxEl.dataset.rxStage = thinking ? 'tx' : err ? 'err' : 'confirmed';
      if (rxTitle) rxTitle.textContent = thinking ? '推演回传中' : err ? '链路异常' : '回执已收';
      if (rxSrc) rxSrc.textContent = `OP-${String(turns.length).padStart(2, '0')}`;
      const routeCode = String(last.route || last.source || '550W').toUpperCase().slice(0, 6);
      if (rxDst) rxDst.textContent = routeCode === 'DIRECT_RULE' ? 'LOCAL' : routeCode;
      if (rxSent) rxSent.textContent = fmtClock(last.created_at);
      if (rxLastLbl) {
        rxLastLbl.textContent = Number.isFinite(Number(last.reply_ms))
          ? `本笔回执 · ${Math.round(Number(last.reply_ms))}ms`
          : '本笔回执';
      }
      if (rxReply) rxReply.textContent = thinking ? 'PENDING' : fmtClock(last.replied_at || last.created_at);
    },

    updateReadiness(data) {
      const subs = Array.isArray(data?.subsystems) ? data.subsystems : [];
      if (!subs.length) return;
      const ready = subs.filter((s) => {
        const st = String(s.state || s.status || '').toLowerCase();
        return s.ready === true || st === 'ok' || st === 'data' || st === 'ready';
      }).length;
      const total = subs.length;
      const degraded = total - ready;
      if (chEl) chEl.dataset.state = degraded === 0 ? 'ok' : degraded >= 2 ? 'crit' : 'warn';
      if (chTitle) chTitle.textContent = degraded === 0 ? '通道全组就绪' : `${degraded} 路子系统降级`;
      if (chRatio) chRatio.textContent = `${String(ready).padStart(2, '0')} / ${String(total).padStart(2, '0')}`;
      if (chNote) chNote.textContent = degraded === 0 ? '全组在线 · 标称运行' : '点击矩阵查看详情';
    },

    destroy() {
      hostEl.replaceChildren();
    },
  };
}
