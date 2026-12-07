/**
 * WE2 Optical Tactical Camera & Hand-Gesture Floating Deck (`OPT-CAM`).
 *
 * Replaces the tiny inline 144x96 raw webcam stamp with a film-grade, freely
 * draggable & resizable WE2 optical viewfinder deck matching the cold-black
 * Wandering Earth II FUI design language:
 *  - Off-main-thread MediaPipe HandLandmarker Web Worker (`./gesture-worker.js`)
 *    with automatic delegate fallback and zero 3D WebGL2 contention.
 *  - Dual operating modes: `preview` (pure local optical camera feed, 0% ML CPU)
 *    and `gesture` (live 21-point hand skeleton + 6-gesture 550W control).
 *  - Optical filter modes (`tactical` desaturated cold-dark default / `cyan`
 *    blueprint / `raw` natural color) while snapshots & SAG always capture clean
 *    unfiltered full-resolution frames.
 *  - Pixel-accurate `object-fit: cover` landmark projection + EMA-smoothed
 *    continuous controls + 3-frame drop-tolerant hold locks + live 6-gesture matrix.
 *  - One-click `抓拍入框` (composer vision attachment) & CS-only `识图入库 SAG`
 *    (`POST /api/context/vision-to-sag`).
 *  - Strict privacy lifecycle: never auto-starts; always calls `track.stop()`
 *    and terminates worker on close, tab hide, freeze, pagehide, or track end.
 */

const GESTURE_ASSETS = '/conversation-assets/hand-gesture';
const WORKER_URL = new URL('./gesture-worker.js', import.meta.url).href;
const STORAGE_WIDTH_KEY = 'moss.we2.camDeckWidth.v1';
const STORAGE_FILTER_KEY = 'moss.we2.camDeckFilter.v1';

const FILTER_MODES = [
  { id: 'tactical', label: '战术', title: '冷黑战术滤镜（与 WE2 控制台视觉统一，抓拍仍保留原彩）' },
  { id: 'cyan',     label: '蓝图', title: 'UEG 光学蓝图滤镜（抓拍仍保留原彩）' },
  { id: 'raw',      label: '原彩', title: '原始自然色彩画面' },
];

const GESTURE_MATRIX = [
  { id: 'point', code: '01', glyph: '☝', name: '食指', action: '下一机位', holdMs: 300, tone: 'signal' },
  { id: 'peace', code: '02', glyph: '✌', name: '剪刀', action: '上一机位', holdMs: 300, tone: 'signal' },
  { id: 'fist',  code: '03', glyph: '✊', name: '握拳', action: '复位主镜', holdMs: 380, tone: 'alert' },
  { id: 'palm',  code: '04', glyph: '🖐', name: '张掌', action: '旋转机身', holdMs: 0,   tone: 'focus' },
  { id: 'pinch', code: '05', glyph: '🤏', name: '捏合', action: '变焦推拉', holdMs: 0,   tone: 'ueg' },
  { id: 'rail',  code: '06', glyph: '🤟', name: '三指', action: '顶轨平移', holdMs: 0,   tone: 'ok' },
];

const HAND_CONNECTIONS = [
  [0, 1], [1, 2], [2, 3], [3, 4],
  [0, 5], [5, 6], [6, 7], [7, 8],
  [5, 9], [9, 10], [10, 11], [11, 12],
  [9, 13], [13, 14], [14, 15], [15, 16],
  [13, 17], [17, 18], [18, 19], [19, 20],
  [0, 17],
];

const FINGERTIP_IDS = new Set([4, 8, 12, 16, 20]);

const MIN_DECK_WIDTH = 272;
const MAX_DECK_WIDTH = 560;
const DEFAULT_DECK_WIDTH = 344;
const FRAME_INTERVAL_MS = 38;

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function readStore(key, fallback) {
  try {
    const val = localStorage.getItem(key);
    return val === null ? fallback : val;
  } catch {
    return fallback;
  }
}

function writeStore(key, val) {
  try {
    localStorage.setItem(key, String(val));
  } catch { /* ignore */ }
}

function readToken(doc, name, fallback) {
  try {
    const val = getComputedStyle(doc.documentElement).getPropertyValue(name).trim();
    if (val) return val;
  } catch { /* ignore */ }
  return fallback;
}

export function classifyHandGesture(points) {
  if (!Array.isArray(points) || points.length !== 21) return 'none';
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const wrist = points[0];
  const palm = dist(wrist, points[9]);
  if (palm < 0.025) return 'none';
  const reach = (joint, tip) => dist(wrist, points[tip]) / Math.max(0.001, dist(wrist, points[joint]));

  const indexReach = reach(6, 8);
  const middleReach = reach(10, 12);
  const ringReach = reach(14, 16);
  const pinkyReach = reach(18, 20);

  const indexExt = indexReach > 1.15;
  const middleExt = middleReach > 1.15;
  const ringExt = ringReach > 1.12;
  const pinkyExt = pinkyReach > 1.24 && pinkyReach >= ringReach * 0.85;

  const indexCurled = indexReach < 1.06;
  const middleCurled = middleReach < 1.06;
  const ringCurled = ringReach < 1.06;
  const pinkyCurled = pinkyReach < 1.09;

  const pinchDist = dist(points[4], points[8]) / palm;
  const openFingers4 = (indexExt ? 1 : 0) + (middleExt ? 1 : 0) + (ringExt ? 1 : 0) + (pinkyExt ? 1 : 0);

  if (indexExt && (points[6].y - points[8].y) / palm > 0.18 && middleCurled && ringCurled && pinkyCurled) {
    return 'point';
  }
  if (indexExt && middleExt && ringCurled && pinkyCurled && pinchDist > 0.35) {
    return 'peace';
  }
  if (indexExt && middleExt && ringExt && !pinkyExt && pinchDist > 0.35) {
    return 'rail';
  }
  if (pinchDist < 0.37 && openFingers4 >= 2) {
    return 'pinch';
  }
  if (indexCurled && middleCurled && ringCurled && pinkyCurled) {
    return 'fist';
  }
  if (indexExt && middleExt && ringExt && pinkyExt) {
    return 'palm';
  }
  return 'none';
}

export function createCameraGestureDeck({
  doc = document,
  api = null,
  getEntityCanvas = () => null,
  getLastOptics = () => ({ yaw: 0, pitch: 0, x: 0.5 }),
  onCycleCamera = null,
  onSetCamera = null,
  onCameraCapture = null,
  onStateChange = null,
  onToast = null,
  onLog = null,
} = {}) {
  const savedWidth = Number(readStore(STORAGE_WIDTH_KEY, DEFAULT_DECK_WIDTH));
  let deckWidth = Number.isFinite(savedWidth)
    ? clamp(Math.round(savedWidth), MIN_DECK_WIDTH, MAX_DECK_WIDTH)
    : DEFAULT_DECK_WIDTH;

  const savedFilter = readStore(STORAGE_FILTER_KEY, 'tactical');
  let filterMode = FILTER_MODES.some((f) => f.id === savedFilter) ? savedFilter : 'tactical';
  let mirrored = true;
  let guideOpen = true;
  let userMoved = false;

  let isOpen = false;
  let mode = 'gesture'; // 'gesture' | 'preview'
  let sessionToken = 0;
  let stream = null;
  let worker = null;
  let workerReady = false;
  let workerDelegate = 'CPU';
  let workerBusy = false;
  let workerFailed = false;
  let rafId = 0;
  let lastFrameSentTs = 0;
  let lastVideoTime = -1;
  let lastInferMs = 0;
  let sagBusy = false;
  let destroyed = false;

  // Gesture smoothing & hold state
  let lastHand = null;
  let lastGesture = 'none';
  let holdState = { name: 'none', since: 0, fired: false, missFrames: 0, progress: 0 };
  let palmState = null;
  let pinchState = null;
  let railState = null;

  // ── Build Floating WE2 Optical Tactical Deck DOM ──
  const deckEl = doc.createElement('section');
  deckEl.className = 'we2-cam-deck we2-corners';
  deckEl.dataset.camDeck = 'true';
  deckEl.dataset.mode = mode;
  deckEl.dataset.filter = filterMode;
  deckEl.dataset.guide = 'true';
  deckEl.setAttribute('aria-label', '550W 光学摄像头与手势控机舱');
  deckEl.hidden = true;
  deckEl.style.width = `${deckWidth}px`;

  deckEl.innerHTML = `
    <header class="we2-cam-deck__head" data-cam-drag title="拖拽移动位置 · 双击复位默认槽位">
      <div class="we2-cam-deck__id">
        <span class="we2-cam-deck__dot" data-cam-dot data-state="idle" aria-hidden="true"></span>
        <span class="we2-cam-deck__title">OPT-CAM // 光学手势舱</span>
      </div>
      <div class="we2-cam-deck__head-ctl">
        <div class="we2-keys" data-joined role="group" aria-label="摄像头工作模式">
          <button type="button" class="we2-key" data-cam-mode="preview" aria-pressed="false" title="仅开启本地光学预览，不加载手势推理">预览</button>
          <button type="button" class="we2-key" data-cam-mode="gesture" aria-pressed="true" title="开启离屏 Worker 21点手势控机">手势</button>
        </div>
        <button type="button" class="we2-key" data-cam-close aria-label="关闭摄像头与手势" title="关闭并立即释放摄像头硬件">×</button>
      </div>
    </header>
    <div class="we2-cam-deck__stage" data-cam-stage>
      <video class="we2-cam-deck__video" data-cam-video muted playsinline data-mirrored="true"></video>
      <canvas class="we2-cam-deck__overlay" data-cam-overlay></canvas>
      <div class="we2-cam-deck__reticle" aria-hidden="true">
        <i></i><i></i><i></i><i></i>
        <span class="we2-cam-deck__cross-h"></span>
        <span class="we2-cam-deck__cross-v"></span>
      </div>
      <div class="we2-cam-deck__flash" data-cam-flash aria-hidden="true"></div>
      <div class="we2-cam-deck__hud-top">
        <span class="we2-cam-deck__tag" data-cam-rec>OPT-01 · STANDBY</span>
        <span class="we2-cam-deck__telemetry" data-cam-telemetry>WORKER · STANDBY</span>
      </div>
      <div class="we2-cam-deck__hud-bot">
        <span class="we2-cam-deck__gesture-pill" data-cam-gesture-pill data-tone="idle">等待启动…</span>
        <span class="we2-cam-deck__res" data-cam-res>-- × --</span>
      </div>
      <div class="we2-cam-deck__notice" data-cam-notice hidden></div>
    </div>
    <div class="we2-cam-deck__fuse" aria-hidden="true">
      <div class="we2-cam-deck__fuse-bar" data-cam-fuse-bar></div>
    </div>
    <div class="we2-cam-deck__bar">
      <div class="we2-keys" data-joined>
        <button type="button" class="we2-key" data-tone="focus" data-cam-snap title="抓拍原彩画面并送入对话输入框">抓拍入框</button>
        <button type="button" class="we2-key" data-tone="ok" data-cam-sag data-cs-only="true" title="抓拍原彩画面由视觉模型解析并直接写入本地 SAG 知识库">识图入库</button>
      </div>
      <div class="we2-keys" data-joined>
        <button type="button" class="we2-key" data-cam-filter title="切换光学滤镜：战术 / 蓝图 / 原彩">战术</button>
        <button type="button" class="we2-key" data-cam-mirror aria-pressed="true" title="切换水平镜像">镜像</button>
        <button type="button" class="we2-key" data-cam-guide aria-pressed="true" title="展开或折叠 6 态手势识别矩阵">矩阵</button>
      </div>
    </div>
    <div class="we2-cam-deck__matrix" data-cam-matrix>
      ${GESTURE_MATRIX.map((g) => `
        <div class="we2-cam-deck__gcard" data-gcard="${g.id}" data-tone="${g.tone}" data-active="false">
          <span class="we2-cam-deck__gcard-code">${g.code}</span>
          <span class="we2-cam-deck__gcard-glyph" aria-hidden="true">${g.glyph}</span>
          <span class="we2-cam-deck__gcard-name">${g.name}</span>
          <span class="we2-cam-deck__gcard-act">${g.action}</span>
        </div>
      `).join('')}
    </div>
    <div class="we2-cam-deck__resize" data-cam-resize title="拖拽自由缩放摄像头视窗大小" aria-hidden="true"></div>
  `;

  doc.body.append(deckEl);

  // Cached DOM references
  const dragHeadEl = deckEl.querySelector('[data-cam-drag]');
  const dotEl = deckEl.querySelector('[data-cam-dot]');
  const modeBtns = [...deckEl.querySelectorAll('[data-cam-mode]')];
  const closeBtn = deckEl.querySelector('[data-cam-close]');
  const stageEl = deckEl.querySelector('[data-cam-stage]');
  const videoEl = deckEl.querySelector('[data-cam-video]');
  const overlayEl = deckEl.querySelector('[data-cam-overlay]');
  const flashEl = deckEl.querySelector('[data-cam-flash]');
  const recEl = deckEl.querySelector('[data-cam-rec]');
  const telemetryEl = deckEl.querySelector('[data-cam-telemetry]');
  const gesturePillEl = deckEl.querySelector('[data-cam-gesture-pill]');
  const resEl = deckEl.querySelector('[data-cam-res]');
  const noticeEl = deckEl.querySelector('[data-cam-notice]');
  const fuseBarEl = deckEl.querySelector('[data-cam-fuse-bar]');
  const snapBtn = deckEl.querySelector('[data-cam-snap]');
  const sagBtn = deckEl.querySelector('[data-cam-sag]');
  const filterBtn = deckEl.querySelector('[data-cam-filter]');
  const mirrorBtn = deckEl.querySelector('[data-cam-mirror]');
  const guideBtn = deckEl.querySelector('[data-cam-guide]');
  const matrixEl = deckEl.querySelector('[data-cam-matrix]');
  const resizeEl = deckEl.querySelector('[data-cam-resize]');
  const gcardEls = new Map(
    [...deckEl.querySelectorAll('[data-gcard]')].map((el) => [el.dataset.gcard, el]),
  );

  function logDeck(text, level = 'info') {
    onLog?.({ time: Date.now(), source: 'OPT-CAM', text, level });
  }

  function emitState() {
    onStateChange?.({
      open: isOpen,
      mode,
      gestureActive: isOpen && mode === 'gesture',
    });
  }

  function syncFilterUI() {
    const meta = FILTER_MODES.find((f) => f.id === filterMode) || FILTER_MODES[0];
    deckEl.dataset.filter = meta.id;
    if (filterBtn) {
      filterBtn.textContent = meta.label;
      filterBtn.title = meta.title;
    }
  }

  function syncMirrorUI() {
    if (videoEl) videoEl.dataset.mirrored = String(mirrored);
    if (mirrorBtn) mirrorBtn.setAttribute('aria-pressed', String(mirrored));
  }

  function syncGuideUI() {
    deckEl.dataset.guide = String(guideOpen);
    if (matrixEl) matrixEl.hidden = !guideOpen;
    if (guideBtn) guideBtn.setAttribute('aria-pressed', String(guideOpen));
  }

  function syncModeUI() {
    deckEl.dataset.mode = mode;
    modeBtns.forEach((btn) => {
      btn.setAttribute('aria-pressed', String(btn.dataset.camMode === mode));
    });
  }

  function setStatusPill(text, tone = 'idle') {
    if (gesturePillEl) {
      gesturePillEl.textContent = text;
      gesturePillEl.dataset.tone = tone;
    }
  }

  function setFuseProgress(ratio, tone = 'focus') {
    if (!fuseBarEl) return;
    const pct = clamp(Math.round((Number(ratio) || 0) * 100), 0, 100);
    fuseBarEl.style.width = `${pct}%`;
    fuseBarEl.dataset.tone = tone;
  }

  function highlightGestureMatrix(activeId) {
    gcardEls.forEach((el, id) => {
      el.dataset.active = String(id === activeId);
    });
  }

  function showNotice(msg) {
    if (!noticeEl) return;
    if (!msg) {
      noticeEl.hidden = true;
      noticeEl.textContent = '';
      return;
    }
    noticeEl.textContent = msg;
    noticeEl.hidden = false;
  }

  function clearOverlay() {
    if (!overlayEl) return;
    const ctx = overlayEl.getContext('2d');
    ctx?.clearRect(0, 0, overlayEl.width, overlayEl.height);
  }

  function syncOverlaySize() {
    if (!overlayEl || !stageEl) return;
    const rect = stageEl.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width));
    const h = Math.max(1, Math.round(rect.height));
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const pw = Math.round(w * dpr);
    const ph = Math.round(h * dpr);
    if (overlayEl.width !== pw || overlayEl.height !== ph) {
      overlayEl.width = pw;
      overlayEl.height = ph;
    }
  }

  /**
   * Computes pixel-accurate normalized -> overlay canvas coordinate mapping
   * matching CSS `object-fit: cover` crop & optional horizontal mirror.
   */
  function mapLandmarkToStage(p, cssW, cssH, vidW, vidH) {
    const nx = mirrored ? (1 - p.x) : p.x;
    const ny = p.y;
    if (!vidW || !vidH) return { x: nx * cssW, y: ny * cssH };
    const videoRatio = vidW / vidH;
    const boxRatio = cssW / Math.max(1, cssH);
    let drawW = cssW;
    let drawH = cssH;
    let offX = 0;
    let offY = 0;
    if (videoRatio > boxRatio) {
      drawH = cssH;
      drawW = cssH * videoRatio;
      offX = (cssW - drawW) * 0.5;
    } else {
      drawW = cssW;
      drawH = cssW / videoRatio;
      offY = (cssH - drawH) * 0.5;
    }
    return {
      x: offX + nx * drawW,
      y: offY + ny * drawH,
    };
  }

  function drawSkeleton(points, gesture, progress = 0) {
    if (!overlayEl || !stageEl) return;
    syncOverlaySize();
    const ctx = overlayEl.getContext('2d');
    if (!ctx) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const cssW = overlayEl.width / dpr;
    const cssH = overlayEl.height / dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);
    if (!points?.length) return;

    const vidW = videoEl?.videoWidth || 640;
    const vidH = videoEl?.videoHeight || 480;
    const mapped = points.map((p) => mapLandmarkToStage(p, cssW, cssH, vidW, vidH));

    const stroke = gesture === 'rail'
      ? readToken(doc, '--we2-ok', '#46d99a')
      : gesture === 'fist'
        ? readToken(doc, '--we2-alert', '#ff4f45')
        : (gesture === 'point' || gesture === 'peace')
          ? readToken(doc, '--we2-signal', '#f5b938')
          : gesture === 'palm'
            ? readToken(doc, '--we2-focus', '#5ad7f5')
            : readToken(doc, '--we2-ueg', '#7bc9e8');
    const ink = readToken(doc, '--we2-ink', '#f2f6f8');

    // Bone connections
    ctx.lineWidth = 1.6;
    ctx.strokeStyle = stroke;
    ctx.beginPath();
    for (const [a, b] of HAND_CONNECTIONS) {
      const pa = mapped[a];
      const pb = mapped[b];
      if (!pa || !pb) continue;
      ctx.moveTo(pa.x, pa.y);
      ctx.lineTo(pb.x, pb.y);
    }
    ctx.stroke();

    // Sharp WE2 square joints + diamond fingertip target reticles
    for (let i = 0; i < mapped.length; i += 1) {
      const pt = mapped[i];
      if (FINGERTIP_IDS.has(i)) {
        ctx.strokeStyle = stroke;
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.moveTo(pt.x, pt.y - 5);
        ctx.lineTo(pt.x + 5, pt.y);
        ctx.lineTo(pt.x, pt.y + 5);
        ctx.lineTo(pt.x - 5, pt.y);
        ctx.closePath();
        ctx.stroke();
        ctx.fillStyle = ink;
        ctx.fillRect(pt.x - 1.5, pt.y - 1.5, 3, 3);
      } else {
        ctx.fillStyle = stroke;
        ctx.fillRect(pt.x - 1.5, pt.y - 1.5, 3, 3);
      }
    }

    // Hold-lock indicator around index tip or palm center when triggering discrete gestures
    if (progress > 0.04) {
      const anchor = gesture === 'fist' ? mapped[9] : mapped[8];
      if (anchor) {
        ctx.strokeStyle = stroke;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(anchor.x, anchor.y, 13, -Math.PI * 0.5, -Math.PI * 0.5 + Math.PI * 2 * clamp(progress, 0, 1));
        ctx.stroke();
      }
    }
  }

  function resetGestureTrackers() {
    lastHand = null;
    lastGesture = 'none';
    holdState = { name: 'none', since: 0, fired: false, missFrames: 0, progress: 0 };
    palmState = null;
    pinchState = null;
    railState = null;
    highlightGestureMatrix('none');
    setFuseProgress(0, 'focus');
    clearOverlay();
  }

  function applyHandControl(hand, gesture, now) {
    if (gesture !== 'palm') palmState = null;
    if (gesture !== 'pinch') pinchState = null;
    if (gesture !== 'rail') railState = null;

    // 3 discrete hold gestures with 3-frame glitch tolerance
    const meta = GESTURE_MATRIX.find((g) => g.id === gesture) || null;
    if (meta && meta.holdMs > 0) {
      if (holdState.name !== gesture) {
        holdState = { name: gesture, since: now, fired: false, missFrames: 0, progress: 0 };
      } else {
        holdState.missFrames = 0;
        const elapsed = now - holdState.since;
        holdState.progress = clamp(elapsed / meta.holdMs, 0, 1);
        if (!holdState.fired && elapsed >= meta.holdMs) {
          holdState.fired = true;
          if (gesture === 'point') {
            onCycleCamera?.(1);
            logDeck('Hand gesture POINT -> next camera preset', 'ok');
          } else if (gesture === 'peace') {
            onCycleCamera?.(-1);
            logDeck('Hand gesture PEACE -> prev camera preset', 'ok');
          } else if (gesture === 'fist') {
            onSetCamera?.('interview');
            logDeck('Hand gesture FIST -> reset main camera', 'ok');
          }
        }
      }
      setFuseProgress(holdState.fired ? 1 : holdState.progress, meta.tone);
      setStatusPill(
        holdState.fired
          ? `${meta.glyph} ${meta.action} · 已触发`
          : `${meta.glyph} ${meta.action} · ${Math.round(holdState.progress * 100)}%`,
        meta.tone,
      );
      return holdState.progress;
    }

    // Tolerate 2 dropped frames before clearing hold lock
    if (holdState.name !== 'none' && gesture === 'none' && holdState.missFrames < 2) {
      holdState.missFrames += 1;
      return holdState.progress;
    }
    holdState = { name: 'none', since: 0, fired: false, missFrames: 0, progress: 0 };

    const entityCanvas = getEntityCanvas?.();
    const ready = entityCanvas && entityCanvas.dataset?.ready === 'true';

    if (gesture === 'palm') {
      const rawX = mirrored ? (1 - hand[9].x) : hand[9].x;
      const rawY = hand[9].y;
      if (!palmState) {
        palmState = { x: rawX, y: rawY };
      } else {
        const smoothX = palmState.x + (rawX - palmState.x) * 0.44;
        const smoothY = palmState.y + (rawY - palmState.y) * 0.44;
        const dx = (smoothX - palmState.x) * 480;
        const dy = (smoothY - palmState.y) * 920;
        palmState = { x: smoothX, y: smoothY };
        if (ready && (Math.abs(dx) > 0.8 || Math.abs(dy) > 0.8)) {
          entityCanvas.dispatchEvent(new CustomEvent('moss-palm-drag', {
            detail: { dx: clamp(dx, -85, 85), dy: clamp(dy, -75, 75) },
          }));
        }
      }
      setFuseProgress(1, 'focus');
      setStatusPill('🖐 张掌追踪 · 旋转 550W', 'focus');
      return 0;
    }

    if (gesture === 'pinch') {
      const rawY = (hand[4].y + hand[8].y) * 0.5;
      if (pinchState === null) {
        pinchState = rawY;
      } else {
        const smoothY = pinchState + (rawY - pinchState) * 0.42;
        const dy = smoothY - pinchState;
        pinchState = smoothY;
        if (ready && Math.abs(dy) > 0.0035) {
          entityCanvas.dispatchEvent(new CustomEvent('moss-pinch-zoom', {
            detail: { deltaY: clamp(dy * 1550, -165, 165) },
          }));
        }
      }
      setFuseProgress(1, 'ueg');
      setStatusPill('🤏 捏合变焦 · 推拉景深', 'ueg');
      return 0;
    }

    if (gesture === 'rail') {
      const rawX = mirrored ? (1 - hand[9].x) : hand[9].x;
      const lastOpt = getLastOptics?.() || { x: 0.5 };
      if (!railState) {
        railState = { x: rawX, travel: clamp(Number(lastOpt.x) || 0.5, 0.08, 0.92) };
      } else {
        const smoothX = railState.x + (rawX - railState.x) * 0.45;
        const dx = smoothX - railState.x;
        railState.x = smoothX;
        if (ready && Math.abs(dx) > 0.0018) {
          railState.travel = clamp(railState.travel + dx * 1.75, 0.08, 0.92);
          entityCanvas.dispatchEvent(new CustomEvent('moss-rail-slide', {
            detail: { x: railState.travel },
          }));
        }
      }
      setFuseProgress(1, 'ok');
      setStatusPill('🤟 三指滑轨 · 顶轨平移', 'ok');
      return 0;
    }

    setFuseProgress(0, 'focus');
    if (hand) {
      setStatusPill('手部锁定 · 请摆出指令手势', 'ueg');
    } else if (workerReady) {
      setStatusPill('等待手势 · 举手入镜控机', 'idle');
    }
    return 0;
  }

  // ── Smart Viewport Positioning (Non-Exile Default + Drag + Resize) ──
  function clampDeckToViewport(left, top, width = deckWidth) {
    const vw = window.innerWidth || 1600;
    const vh = window.innerHeight || 960;
    const h = deckEl.offsetHeight || (guideOpen ? 378 : 292);
    const maxL = Math.max(8, vw - width - 8);
    const maxT = Math.max(40, vh - h - 32);
    return {
      left: clamp(Math.round(left), 8, maxL),
      top: clamp(Math.round(top), 40, maxT),
    };
  }

  function applyDefaultPlacement() {
    if (userMoved) {
      const rect = deckEl.getBoundingClientRect();
      const clamped = clampDeckToViewport(rect.left, rect.top, deckWidth);
      deckEl.style.left = `${clamped.left}px`;
      deckEl.style.top = `${clamped.top}px`;
      return;
    }
    const vw = window.innerWidth || 1600;
    const vh = window.innerHeight || 960;
    const layout = doc.documentElement.dataset.layout || 'tri-wing';
    const estH = deckEl.offsetHeight || (guideOpen ? 378 : 292);

    let left = 24;
    let top = vh - estH - 120;

    if (layout === 'cinema-stage') {
      // Layout B: park cleanly on the left flank beside 550W (never exiled to far right edge, zero HUD overlap!)
      const devRect = doc.querySelector('.we2-moss-device-slot')?.getBoundingClientRect();
      const voxRect = doc.querySelector('.we2-moss-vox-slot')?.getBoundingClientRect();
      const gimbalRect = doc.querySelector('.we2-stage-gimbal-hud')?.getBoundingClientRect();
      const topLimit = devRect && devRect.height > 40 ? devRect.bottom + 14 : 64;
      const voxTop = gimbalRect && gimbalRect.height > 10
        ? gimbalRect.top
        : (voxRect && voxRect.height > 20 ? voxRect.top : vh - 126);
      const botLimit = voxTop - 12;
      if (botLimit - topLimit >= estH + 6) {
        // Tall screens (e.g. 2K): nests cleanly between left telemetry & bottom-left VOX deck
        left = 18;
        top = botLimit - estH;
      } else {
        // Standard 1600x960 screens: park in open left flank beside telemetry, cleanly above bottom dialogue & left of 550W
        left = devRect && devRect.width > 40 ? Math.round(devRect.right + 16) : 244;
        const dlgRect = doc.querySelector('.we2-moss-centre')?.getBoundingClientRect();
        const maxBottom = dlgRect && dlgRect.top > estH + 80 ? dlgRect.top - 14 : vh - 120;
        top = Math.max(78, Math.min(92, maxBottom - estH));
      }
    } else {
      // Layout A: park cleanly right beside the 550W left wing & above the composer bar
      const leftWing = doc.querySelector('.we2-moss-left')?.getBoundingClientRect();
      const composer = doc.querySelector('.we2-composer')?.getBoundingClientRect();
      const baseLeft = leftWing && leftWing.width > 120 ? leftWing.right + 16 : 24;
      const baseBottom = composer && composer.height > 40 ? composer.top - 16 : vh - 148;
      left = baseLeft;
      top = baseBottom - estH;
    }

    const pos = clampDeckToViewport(left, top, deckWidth);
    deckEl.style.left = `${pos.left}px`;
    deckEl.style.top = `${pos.top}px`;
  }

  // ── Off-Main-Thread Worker Lifecycle ──
  function stopWorker() {
    workerReady = false;
    workerBusy = false;
    if (worker) {
      try { worker.postMessage({ type: 'close' }); } catch { /* ignore */ }
      try { worker.terminate(); } catch { /* ignore */ }
      worker = null;
    }
    resetGestureTrackers();
  }

  function startWorker(token) {
    stopWorker();
    workerFailed = false;
    if (typeof Worker !== 'function') {
      workerFailed = true;
      if (telemetryEl) telemetryEl.textContent = 'PREVIEW ONLY';
      setStatusPill('仅光学预览（无 Worker）', 'signal');
      return;
    }
    if (telemetryEl) telemetryEl.textContent = 'WORKER · INIT…';
    setStatusPill('正在装载离屏手势引擎…', 'ueg');
    try {
      // Classic Worker (not type:'module') so MediaPipe WASM's internal importScripts() succeeds alongside dynamic import()
      const w = new Worker(WORKER_URL, { name: 'WE2-HandGesture' });
      worker = w;
      w.onmessage = (ev) => {
        if (destroyed || token !== sessionToken || worker !== w) return;
        const msg = ev.data || {};
        if (msg.type === 'ready') {
          workerReady = true;
          workerDelegate = msg.delegate || 'CPU';
          if (telemetryEl) telemetryEl.textContent = `WORKER · ${workerDelegate} · READY`;
          if (dotEl) dotEl.dataset.state = 'ok';
          setStatusPill('手势就绪 · 举手入镜控机', 'ok');
          logDeck(`HandLandmarker worker ready (${workerDelegate})`, 'ok');
          return;
        }
        if (msg.type === 'landmarks') {
          workerBusy = false;
          lastInferMs = Number(msg.inferMs) || 0;
          lastHand = msg.hand || null;
          lastGesture = lastHand ? classifyHandGesture(lastHand) : 'none';
          highlightGestureMatrix(lastGesture);
          const progress = applyHandControl(lastHand, lastGesture, performance.now());
          drawSkeleton(lastHand, lastGesture, progress);
          if (telemetryEl) {
            telemetryEl.textContent = lastHand
              ? `WORKER · ${workerDelegate} · ${lastInferMs}ms · LOCK`
              : `WORKER · ${workerDelegate} · ${lastInferMs}ms`;
          }
          if (dotEl) dotEl.dataset.state = lastHand ? 'live' : 'ok';
          return;
        }
        if (msg.type === 'error' || msg.type === 'fatal') {
          workerBusy = false;
          workerFailed = true;
          stopWorker();
          if (telemetryEl) telemetryEl.textContent = 'WORKER · FALLBACK';
          setStatusPill('手势推理降级 · 光学预览可用', 'signal');
          logDeck(`Hand gesture worker error: ${msg.message || 'unknown'}`, 'warn');
        }
      };
      w.onerror = (err) => {
        if (destroyed || token !== sessionToken || worker !== w) return;
        workerFailed = true;
        stopWorker();
        if (telemetryEl) telemetryEl.textContent = 'WORKER · ERR';
        setStatusPill('手势引擎异常 · 预览仍可用', 'signal');
        logDeck(`Hand gesture worker crashed: ${err?.message || 'error'}`, 'warn');
      };
      w.postMessage({ type: 'init', assets: GESTURE_ASSETS, delegate: 'CPU' });
    } catch (err) {
      workerFailed = true;
      if (telemetryEl) telemetryEl.textContent = 'PREVIEW ONLY';
      setStatusPill('仅光学预览模式', 'signal');
      logDeck(`Worker spawn failed: ${err?.message || 'unsupported'}`, 'warn');
    }
  }

  function pumpFrameLoop(token) {
    if (destroyed || !isOpen || token !== sessionToken) return;
    if (
      mode === 'gesture'
      && worker
      && workerReady
      && !workerBusy
      && videoEl
      && videoEl.readyState >= 2
      && videoEl.videoWidth > 0
      && typeof createImageBitmap === 'function'
    ) {
      const now = performance.now();
      const vt = videoEl.currentTime;
      if (vt !== lastVideoTime && now - lastFrameSentTs >= FRAME_INTERVAL_MS) {
        lastVideoTime = vt;
        lastFrameSentTs = now;
        workerBusy = true;
        createImageBitmap(videoEl)
          .then((bitmap) => {
            if (destroyed || !isOpen || token !== sessionToken || !worker || mode !== 'gesture') {
              try { bitmap.close(); } catch { /* ignore */ }
              workerBusy = false;
              return;
            }
            worker.postMessage({ type: 'frame', bitmap, ts: now }, [bitmap]);
          })
          .catch(() => {
            workerBusy = false;
          });
      }
    }
    rafId = requestAnimationFrame(() => pumpFrameLoop(token));
  }

  // ── Core Open / Close / Mode Switch ──
  function close({ silent = false } = {}) {
    const wasOpen = isOpen;
    sessionToken += 1;
    isOpen = false;
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    stopWorker();
    if (stream) {
      for (const track of stream.getTracks()) {
        try { track.stop(); } catch { /* ignore */ }
      }
      stream = null;
    }
    if (videoEl) {
      try { videoEl.pause(); } catch { /* ignore */ }
      videoEl.srcObject = null;
    }
    lastVideoTime = -1;
    deckEl.hidden = true;
    showNotice('');
    if (dotEl) dotEl.dataset.state = 'idle';
    if (recEl) recEl.textContent = 'OPT-01 · STANDBY';
    if (telemetryEl) telemetryEl.textContent = 'WORKER · STANDBY';
    if (resEl) resEl.textContent = '-- × --';
    emitState();
    if (wasOpen && !silent) {
      logDeck('OPT-CAM closed (MediaStream tracks stopped & worker terminated)', 'info');
    }
  }

  function setDeckMode(nextMode) {
    const target = nextMode === 'preview' ? 'preview' : 'gesture';
    if (mode === target && isOpen) return;
    mode = target;
    syncModeUI();
    if (!isOpen) return;
    if (mode === 'gesture') {
      guideOpen = true;
      syncGuideUI();
      if (recEl) recEl.textContent = 'OPT-01 · GESTURE';
      startWorker(sessionToken);
    } else {
      stopWorker();
      if (dotEl) dotEl.dataset.state = 'live';
      if (recEl) recEl.textContent = 'OPT-01 · PREVIEW';
      if (telemetryEl) telemetryEl.textContent = 'OPTICAL FEED · 0% ML';
      setStatusPill('纯预览模式 · 支持抓拍与识图入库', 'ueg');
    }
    emitState();
  }

  async function open({ mode: reqMode = 'gesture' } = {}) {
    if (destroyed) return false;
    const targetMode = reqMode === 'preview' ? 'preview' : 'gesture';
    if (isOpen && stream) {
      setDeckMode(targetMode);
      applyDefaultPlacement();
      return true;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      onToast?.('当前浏览器不支持摄像头采集。', 'warn');
      return false;
    }

    const token = ++sessionToken;
    mode = targetMode;
    guideOpen = targetMode === 'gesture';
    isOpen = true;
    syncModeUI();
    syncFilterUI();
    syncMirrorUI();
    syncGuideUI();
    showNotice('');
    deckEl.hidden = false;
    if (dotEl) dotEl.dataset.state = 'warn';
    if (recEl) recEl.textContent = 'OPT-01 · ACQUIRING';
    if (telemetryEl) telemetryEl.textContent = 'CAMERA · HANDSHAKE';
    setStatusPill('正在请求本地光学摄像头…', 'signal');
    emitState();

    requestAnimationFrame(() => applyDefaultPlacement());

    try {
      const mediaStream = await navigator.mediaDevices.getUserMedia({
        video: {
          width: { ideal: 640 },
          height: { ideal: 480 },
          facingMode: 'user',
        },
        audio: false,
      });

      if (destroyed || !isOpen || token !== sessionToken) {
        mediaStream.getTracks().forEach((t) => { try { t.stop(); } catch { /* ignore */ } });
        return false;
      }

      stream = mediaStream;
      for (const track of mediaStream.getTracks()) {
        track.addEventListener('ended', () => {
          if (token === sessionToken && isOpen) close({ silent: false });
        }, { once: true });
      }

      if (videoEl) {
        videoEl.srcObject = mediaStream;
        await videoEl.play();
      }
      if (destroyed || !isOpen || token !== sessionToken) {
        close({ silent: true });
        return false;
      }

      const vw = videoEl?.videoWidth || 640;
      const vh = videoEl?.videoHeight || 480;
      if (resEl) resEl.textContent = `${vw} × ${vh}`;
      syncOverlaySize();

      if (mode === 'gesture') {
        if (recEl) recEl.textContent = 'OPT-01 · GESTURE';
        startWorker(token);
      } else {
        if (dotEl) dotEl.dataset.state = 'live';
        if (recEl) recEl.textContent = 'OPT-01 · PREVIEW';
        if (telemetryEl) telemetryEl.textContent = 'OPTICAL FEED · 0% ML';
        setStatusPill('纯预览模式 · 支持抓拍与识图入库', 'ueg');
      }

      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => pumpFrameLoop(token));
      logDeck(`OPT-CAM started (${mode.toUpperCase()} · ${vw}x${vh})`, 'ok');
      return true;
    } catch (err) {
      close({ silent: true });
      const msg = err?.message || '权限被拒绝或未检测到摄像头';
      onToast?.(`摄像头启动失败：${msg}`, 'warn');
      logDeck(`OPT-CAM start failed: ${msg}`, 'warn');
      return false;
    }
  }

  // ── Clean Unfiltered Raw Frame Capture (Reuses live stream or one-shot) ──
  function triggerShutterFlash() {
    if (!flashEl) return;
    flashEl.dataset.flash = 'true';
    setTimeout(() => {
      if (flashEl) flashEl.dataset.flash = 'false';
    }, 150);
  }

  async function grabRawFrame({ mime = 'image/jpeg', quality = 0.88 } = {}) {
    if (isOpen && videoEl && videoEl.readyState >= 2 && videoEl.videoWidth > 0) {
      const c = doc.createElement('canvas');
      c.width = videoEl.videoWidth;
      c.height = videoEl.videoHeight;
      c.getContext('2d')?.drawImage(videoEl, 0, 0, c.width, c.height);
      triggerShutterFlash();
      return mime === 'image/png' ? c.toDataURL('image/png') : c.toDataURL(mime, quality);
    }

    if (!navigator.mediaDevices?.getUserMedia) {
      onToast?.('当前环境不支持摄像头抓拍。', 'warn');
      return null;
    }
    let tempStream = null;
    try {
      tempStream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: 'user' },
        audio: false,
      });
      const tmpVideo = doc.createElement('video');
      tmpVideo.muted = true;
      tmpVideo.playsInline = true;
      tmpVideo.srcObject = tempStream;
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('camera frame timeout')), 5000);
        tmpVideo.onloadeddata = () => { clearTimeout(timer); resolve(); };
        tmpVideo.onerror = () => { clearTimeout(timer); reject(new Error('camera video error')); };
        tmpVideo.play().catch((e) => { clearTimeout(timer); reject(e); });
      });
      const c = doc.createElement('canvas');
      c.width = Math.max(1, tmpVideo.videoWidth || 640);
      c.height = Math.max(1, tmpVideo.videoHeight || 480);
      c.getContext('2d')?.drawImage(tmpVideo, 0, 0, c.width, c.height);
      const dataUrl = mime === 'image/png' ? c.toDataURL('image/png') : c.toDataURL(mime, quality);
      tmpVideo.pause();
      tmpVideo.srcObject = null;
      return dataUrl;
    } catch (err) {
      onToast?.(`摄像头抓拍失败：${err?.message || '权限拒绝'}`, 'warn');
      return null;
    } finally {
      if (tempStream) {
        for (const track of tempStream.getTracks()) {
          try { track.stop(); } catch { /* ignore */ }
        }
      }
    }
  }

  async function captureCameraFrame({ fromDeck = false } = {}) {
    const dataUrl = await grabRawFrame({ mime: 'image/jpeg', quality: 0.88 });
    if (dataUrl) {
      onCameraCapture?.(dataUrl, { fromDeck });
      logDeck(fromDeck ? 'OPT-CAM deck snapshot attached' : 'Single-frame camera snapshot captured', 'ok');
    }
    return dataUrl;
  }

  async function captureToSag() {
    if (sagBusy) return null;
    if (typeof api?.visionToSag !== 'function') {
      onToast?.('未接入 SAG 视觉入库接口。', 'signal');
      return null;
    }
    sagBusy = true;
    const prevLabel = sagBtn?.textContent || '识图入库';
    if (sagBtn) {
      sagBtn.disabled = true;
      sagBtn.textContent = '入库中…';
    }
    try {
      const pngDataUrl = await grabRawFrame({ mime: 'image/png' });
      if (!pngDataUrl) return null;
      const stamp = new Date().toLocaleTimeString('zh-CN', { hour12: false });
      const res = await api.visionToSag({
        image: pngDataUrl,
        title: `OPT-CAM 视觉采集 (${stamp})`,
      });
      const summary = String(res?.summary || '').trim().slice(0, 72);
      onToast?.(summary ? `已识图入库 SAG：${summary}` : '已将镜头画面识图入库至本地 SAG 知识库。', 'ok');
      logDeck(`OPT-CAM vision_to_sag committed (${res?.method || 'vision'})`, 'ok');
      return res;
    } catch (err) {
      onToast?.(`识图入库失败：${err?.message || '仅 CS 管理员可执行或模型暂不可用'}`, 'alert');
      logDeck(`OPT-CAM vision_to_sag failed: ${err?.message || 'error'}`, 'warn');
      return null;
    } finally {
      sagBusy = false;
      if (sagBtn) {
        sagBtn.disabled = false;
        sagBtn.textContent = prevLabel;
      }
    }
  }

  // ── Drag & Resize Pointer Capture ──
  let dragCtx = null;
  dragHeadEl?.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0 || ev.target.closest('button')) return;
    ev.preventDefault();
    const rect = deckEl.getBoundingClientRect();
    dragCtx = {
      id: ev.pointerId,
      offsetX: ev.clientX - rect.left,
      offsetY: ev.clientY - rect.top,
    };
    dragHeadEl.setPointerCapture?.(ev.pointerId);
    deckEl.dataset.dragging = 'true';
  });
  dragHeadEl?.addEventListener('pointermove', (ev) => {
    if (!dragCtx || ev.pointerId !== dragCtx.id) return;
    userMoved = true;
    const pos = clampDeckToViewport(ev.clientX - dragCtx.offsetX, ev.clientY - dragCtx.offsetY, deckWidth);
    deckEl.style.left = `${pos.left}px`;
    deckEl.style.top = `${pos.top}px`;
  });
  const endDrag = (ev) => {
    if (!dragCtx || ev.pointerId !== dragCtx.id) return;
    dragHeadEl?.releasePointerCapture?.(ev.pointerId);
    dragCtx = null;
    delete deckEl.dataset.dragging;
  };
  dragHeadEl?.addEventListener('pointerup', endDrag);
  dragHeadEl?.addEventListener('pointercancel', endDrag);
  dragHeadEl?.addEventListener('dblclick', (ev) => {
    if (ev.target.closest('button')) return;
    userMoved = false;
    deckWidth = DEFAULT_DECK_WIDTH;
    deckEl.style.width = `${deckWidth}px`;
    writeStore(STORAGE_WIDTH_KEY, deckWidth);
    applyDefaultPlacement();
    syncOverlaySize();
  });

  let resizeCtx = null;
  resizeEl?.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0) return;
    ev.preventDefault();
    const rect = deckEl.getBoundingClientRect();
    resizeCtx = {
      id: ev.pointerId,
      startX: ev.clientX,
      startW: rect.width,
      left: rect.left,
      top: rect.top,
    };
    resizeEl.setPointerCapture?.(ev.pointerId);
    deckEl.dataset.resizing = 'true';
  });
  resizeEl?.addEventListener('pointermove', (ev) => {
    if (!resizeCtx || ev.pointerId !== resizeCtx.id) return;
    const vw = window.innerWidth || 1600;
    const maxW = Math.min(MAX_DECK_WIDTH, Math.max(MIN_DECK_WIDTH, vw - resizeCtx.left - 12));
    deckWidth = clamp(Math.round(resizeCtx.startW + (ev.clientX - resizeCtx.startX)), MIN_DECK_WIDTH, maxW);
    deckEl.style.width = `${deckWidth}px`;
    const pos = clampDeckToViewport(resizeCtx.left, resizeCtx.top, deckWidth);
    deckEl.style.left = `${pos.left}px`;
    deckEl.style.top = `${pos.top}px`;
    syncOverlaySize();
  });
  const endResize = (ev) => {
    if (!resizeCtx || ev.pointerId !== resizeCtx.id) return;
    resizeEl?.releasePointerCapture?.(ev.pointerId);
    resizeCtx = null;
    delete deckEl.dataset.resizing;
    writeStore(STORAGE_WIDTH_KEY, deckWidth);
    syncOverlaySize();
  };
  resizeEl?.addEventListener('pointerup', endResize);
  resizeEl?.addEventListener('pointercancel', endResize);

  // ── Control Bindings ──
  modeBtns.forEach((btn) => {
    btn.addEventListener('click', () => setDeckMode(btn.dataset.camMode));
  });
  closeBtn?.addEventListener('click', () => close({ silent: false }));
  snapBtn?.addEventListener('click', () => { void captureCameraFrame({ fromDeck: true }); });
  sagBtn?.addEventListener('click', () => { void captureToSag(); });
  filterBtn?.addEventListener('click', () => {
    const idx = FILTER_MODES.findIndex((f) => f.id === filterMode);
    filterMode = FILTER_MODES[(idx + 1) % FILTER_MODES.length].id;
    writeStore(STORAGE_FILTER_KEY, filterMode);
    syncFilterUI();
  });
  mirrorBtn?.addEventListener('click', () => {
    mirrored = !mirrored;
    syncMirrorUI();
    if (lastHand) drawSkeleton(lastHand, lastGesture, holdState.progress);
  });
  guideBtn?.addEventListener('click', () => {
    guideOpen = !guideOpen;
    syncGuideUI();
    if (isOpen) requestAnimationFrame(() => applyDefaultPlacement());
  });

  const onWindowResize = () => {
    if (!isOpen) return;
    applyDefaultPlacement();
    syncOverlaySize();
  };
  window.addEventListener('resize', onWindowResize);

  // React to A/B layout switch so default placement re-docks cleanly
  const layoutObs = new MutationObserver(() => {
    if (isOpen && !userMoved) requestAnimationFrame(() => applyDefaultPlacement());
  });
  layoutObs.observe(doc.documentElement, { attributes: true, attributeFilter: ['data-layout'] });

  syncFilterUI();
  syncMirrorUI();
  syncGuideUI();
  syncModeUI();

  return {
    open,
    close,
    async setGestureEnabled(on) {
      if (on) return open({ mode: 'gesture' });
      if (isOpen && mode === 'gesture') close({ silent: false });
      return false;
    },
    async openPreview() {
      if (isOpen && mode === 'preview') {
        close({ silent: false });
        return false;
      }
      return open({ mode: 'preview' });
    },
    captureCameraFrame,
    captureToSag,
    isOpen: () => isOpen,
    isGestureActive: () => isOpen && mode === 'gesture',
    getMode: () => mode,
    getStatus: () => ({
      open: isOpen,
      mode,
      gestureActive: isOpen && mode === 'gesture',
      workerReady,
      workerDelegate,
      workerFailed,
      filterMode,
      mirrored,
      width: deckWidth,
    }),
    destroy() {
      destroyed = true;
      close({ silent: true });
      window.removeEventListener('resize', onWindowResize);
      layoutObs.disconnect();
      deckEl.remove();
    },
  };
}
