/**
 * WE2 Optical Bay 01 — Floating Acoustic Media & Bilibili Theatre Card.
 *
 * Extracted from fui-we2/js/optical-bay.js. Uses shared fui-core/speech-utils & media-utils.
 */
import { escapeHtml } from './markdown.js';
import { formatMmSs as FMT_TIME } from '../../fui-core/speech-utils.js';
import { isTrustedBilibiliUrl } from '../../fui-core/media-utils.js';

export function mountBayMediaCard(bodyEl, cardEntry, {
  telemetryVox,
  safeUrl,
  getDestroyed,
  isMotionRestricted,
  getMediaSnap,
  setMediaSnap,
  getHydratedMedia,
  getActiveMediaUpdater,
  setActiveMediaUpdater,
  onSendPrompt,
  onToast,
} = {}) {
  let vizMode = 'needle';
  let vizRaf = 0;
  let vizPhase = 0;
  const NEEDLE_COUNT = 96;
  const peakHold = new Float32Array(NEEDLE_COUNT);
  const envHistory = new Float32Array(128);
  let envSampleAccum = 0;
  let lastBiliKey = '';
  let cuedIdx = 0;
  let mediaQuickLoading = false;
  const failedCoverUrls = new Set();
  const loadedCoverUrls = new Set();
  let cardDestroyed = false;

  bodyEl.innerHTML = `
    <section class="we2-bay__pane we2-bay-media we2-moss-scroll">
      <div class="we2-bm-main-col">
        <div class="we2-bm-hero we2-corners">
          <div class="we2-bm-cover" data-bm-cover>
            <div class="we2-bm-cover__emblem" aria-hidden="true">
              <i class="we2-bm-cover__cross" aria-hidden="true"></i>
              <span>550W</span><small>ACOUSTIC</small>
            </div>
            <img class="we2-bm-cover__img" data-bm-cover-img alt="" referrerpolicy="no-referrer" hidden>
          </div>
          <div class="we2-bm-meta">
            <div class="we2-bm-meta__top">
              <span class="we2-tag" data-bm-source data-state="idle">STANDBY</span>
              <span class="we2-bm-state" data-bm-state>未挂载音轨</span>
            </div>
            <h3 class="we2-bm-title" data-bm-title>550W 独立声学播放舱</h3>
            <p class="we2-bm-artist" data-bm-artist>与对话流解耦 · 支持无损曲库、LRC 同步歌词与 Bilibili 剧场</p>
          </div>
        </div>

        <div class="we2-bm-visual-box we2-field" data-bm-visual-box>
          <div class="we2-bm-viz-bar">
            <span class="we2-label">ACOUSTIC TELEMETRY · 550W-AUD</span>
            <div class="we2-keys" data-joined role="group" aria-label="声学测绘仪器模式">
              <button type="button" class="we2-key we2-moss-key-xs" data-bm-viz="needle" aria-pressed="true">针谱</button>
              <button type="button" class="we2-key we2-moss-key-xs" data-bm-viz="envelope" aria-pressed="false">包络</button>
              <button type="button" class="we2-key we2-moss-key-xs" data-bm-viz="phase" aria-pressed="false">相位</button>
            </div>
          </div>
          <canvas class="we2-bm-canvas" data-bm-canvas aria-label="550W 声学测绘示波器"></canvas>
        </div>

        <div class="we2-bm-bili-box" data-bm-bili-box hidden>
          <div class="we2-bm-bili-stage" data-bm-bili-stage></div>
          <div class="we2-bm-bili-bar">
            <div class="we2-bm-bili-pages" data-bm-bili-pages></div>
            <div class="we2-keys" data-joined>
              <button type="button" class="we2-key we2-moss-key-xs" data-bm-bili-reset>00:00</button>
              <button type="button" class="we2-key we2-moss-key-xs" data-bm-bili-fwd>+30s</button>
            </div>
          </div>
        </div>

        <div class="we2-bm-transport" data-bm-transport>
          <div class="we2-bm-scrub-row">
            <span class="we2-bm-tc we2-num" data-bm-cur>00:00</span>
            <div class="we2-bm-scrub" data-bm-scrub role="slider" tabindex="0" aria-label="播放进度" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">
              <span class="we2-bm-scrub__ticks" aria-hidden="true"></span>
              <i class="we2-bm-scrub__fill" data-bm-scrub-fill></i>
              <b class="we2-bm-scrub__head" data-bm-scrub-head></b>
            </div>
            <span class="we2-bm-tc we2-num" data-bm-dur>00:00</span>
          </div>
          <div class="we2-bm-controls">
            <div class="we2-keys" data-joined>
              <button type="button" class="we2-key we2-moss-key-sm" data-bm-prev title="上一首">‹</button>
              <button type="button" class="we2-key we2-moss-key-sm" data-tone="primary" data-bm-play title="播放 / 暂停">▶ 播放</button>
              <button type="button" class="we2-key we2-moss-key-sm" data-bm-next title="下一首">›</button>
            </div>
            <div class="we2-keys" data-joined>
              <button type="button" class="we2-key we2-moss-key-xs" data-bm-speed title="切换倍速">1x</button>
              <button type="button" class="we2-key we2-moss-key-xs" data-bm-sleep title="睡眠定时淡出">定时</button>
              <button type="button" class="we2-key we2-moss-key-xs" data-bm-stop title="停止并清空播放舱">停播</button>
            </div>
            <label class="we2-bm-vol" title="音量调节">
              <span class="we2-label">VOL</span>
              <input type="range" min="0" max="100" value="100" data-bm-vol aria-label="媒体音量">
            </label>
          </div>
        </div>
      </div>

      <div class="we2-bm-side-col">
        <div class="we2-bm-lrc" data-bm-lrc hidden>
          <div class="we2-bm-lrc__head">
            <span class="we2-label">SYNC LYRICS · LRC 时码字幕</span>
            <span class="we2-tag" data-state="live" data-bm-lrc-count>0 LINES</span>
          </div>
          <div class="we2-bm-lrc__list we2-moss-scroll" data-bm-lrc-list></div>
        </div>
        <div class="we2-bm-queue-wrap">
          <div class="we2-section" data-tone="ueg">
            <span class="we2-section__idx">Q</span>
            <span class="we2-section__title"><b>播放队列</b><span>TRACK QUEUE</span></span>
            <span class="we2-section__rule"></span>
            <span class="we2-section__meta" data-bm-q-count>0 TRACKS</span>
            <button type="button" class="we2-key we2-moss-key-xs" data-bm-random>随机点播</button>
          </div>
          <div class="we2-bm-queue" data-bm-queue></div>
        </div>
      </div>
    </section>
  `;

  const q = (sel) => bodyEl.querySelector(sel);
  const bmCoverImg = q('[data-bm-cover-img]');
  const bmCoverBox = q('[data-bm-cover]');
  const bmSourceEl = q('[data-bm-source]');
  const bmStateEl = q('[data-bm-state]');
  const bmTitleEl = q('[data-bm-title]');
  const bmArtistEl = q('[data-bm-artist]');
  const bmVisualBox = q('[data-bm-visual-box]');
  const bmCanvas = q('[data-bm-canvas]');
  const bmVizBtns = [...bodyEl.querySelectorAll('[data-bm-viz]')];
  const bmBiliBox = q('[data-bm-bili-box]');
  const bmBiliStage = q('[data-bm-bili-stage]');
  const bmBiliPages = q('[data-bm-bili-pages]');
  const bmBiliReset = q('[data-bm-bili-reset]');
  const bmBiliFwd = q('[data-bm-bili-fwd]');
  const bmTransport = q('[data-bm-transport]');
  const bmCurEl = q('[data-bm-cur]');
  const bmDurEl = q('[data-bm-dur]');
  const bmScrubEl = q('[data-bm-scrub]');
  const bmScrubFill = q('[data-bm-scrub-fill]');
  const bmScrubHead = q('[data-bm-scrub-head]');
  const bmPrevBtn = q('[data-bm-prev]');
  const bmPlayBtn = q('[data-bm-play]');
  const bmNextBtn = q('[data-bm-next]');
  const bmSpeedBtn = q('[data-bm-speed]');
  const bmSleepBtn = q('[data-bm-sleep]');
  const bmStopBtn = q('[data-bm-stop]');
  const bmVolInput = q('[data-bm-vol]');
  const bmLrcBox = q('[data-bm-lrc]');
  const bmLrcCount = q('[data-bm-lrc-count]');
  const bmLrcList = q('[data-bm-lrc-list]');
  const bmQCount = q('[data-bm-q-count]');
  const bmQueueEl = q('[data-bm-queue]');
  const bmRandomBtn = q('[data-bm-random]');

  function stopVizLoop() {
    if (vizRaf) { cancelAnimationFrame(vizRaf); vizRaf = 0; }
  }

  function drawVizFrame() {
    if (!bmCanvas || cardDestroyed || getDestroyed()) return;
    const rect = bmCanvas.getBoundingClientRect();
    const w = Math.max(220, Math.round(rect.width || 380));
    const h = Math.max(96, Math.round(rect.height || 112));
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const pw = Math.round(w * dpr);
    const ph = Math.round(h * dpr);
    if (bmCanvas.width !== pw || bmCanvas.height !== ph) {
      bmCanvas.width = pw;
      bmCanvas.height = ph;
    }
    const ctx = bmCanvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const cs = getComputedStyle(bmCanvas);
    const tok = (n, fb) => cs.getPropertyValue(n).trim() || fb;
    const cVoid = tok('--we2-void', '#030507');
    const cLine1 = tok('--we2-line-1', '#182029');
    const cLine2 = tok('--we2-line-2', '#283340');
    const cLine3 = tok('--we2-line-3', '#506173');
    const cUeg = tok('--we2-ueg', '#7bc9e8');
    const cEye = tok('--we2-eye', '#e5281b');
    const cInk = tok('--we2-ink', '#f5f8fa');
    const cDim = tok('--we2-dim', '#8c9ba8');
    const cFaint = tok('--we2-faint', '#52606d');

    ctx.fillStyle = cVoid;
    ctx.fillRect(0, 0, w, h);

    const playing = Boolean(getMediaSnap()?.playing);
    const raw = getMediaSnap()?.spectrum;
    const vals = new Float32Array(NEEDLE_COUNT);
    let hasSignal = false;
    if (raw && raw.length) {
      for (let i = 0; i < NEEDLE_COUNT; i += 1) {
        const pos = (i / (NEEDLE_COUNT - 1)) * (raw.length - 1);
        const i0 = Math.floor(pos);
        const i1 = Math.min(raw.length - 1, i0 + 1);
        const f = pos - i0;
        const v = (Number(raw[i0]) || 0) * (1 - f) + (Number(raw[i1]) || 0) * f;
        if (v > 0.015) hasSignal = true;
        vals[i] = Math.min(1, Math.max(0, v));
      }
    }
    if (!hasSignal) {
      for (let i = 0; i < NEEDLE_COUNT; i += 1) {
        const u = i / (NEEDLE_COUNT - 1);
        const centerBell = Math.exp(-Math.pow((u - 0.5) * 2.15, 2));
        if (playing) {
          const h1 = 0.45 + 0.55 * Math.abs(Math.sin(vizPhase * 2.1 + i * 0.23));
          const h2 = 0.5 + 0.5 * Math.cos(vizPhase * 1.35 - i * 0.41);
          const spike = Math.exp(-Math.pow((u - (0.34 + 0.32 * Math.sin(vizPhase * 0.55))) * 9, 2)) * 0.42;
          vals[i] = Math.min(1, 0.06 + centerBell * h1 * h2 * 0.72 + spike);
        } else {
          vals[i] = 0.03 + centerBell * (0.09 + 0.05 * Math.abs(Math.sin(vizPhase * 0.7 + i * 0.19)));
        }
      }
    }

    let sumSq = 0;
    let peakVal = 0;
    let peakIdx = Math.floor(NEEDLE_COUNT * 0.45);
    for (let i = 0; i < NEEDLE_COUNT; i += 1) {
      const v = vals[i];
      sumSq += v * v;
      if (v > peakVal) { peakVal = v; peakIdx = i; }
      peakHold[i] = v >= peakHold[i] ? v : Math.max(0, peakHold[i] - (playing ? 0.014 : 0.02));
    }
    const rms = Math.sqrt(sumSq / NEEDLE_COUNT);
    const dbVal = rms > 0.004 ? Math.max(-48, Math.round((20 * Math.log10(rms) - 2) * 10) / 10) : -48.0;
    const peakHz = Math.round(60 * Math.pow(260, peakIdx / (NEEDLE_COUNT - 1)));
    const peakHzLabel = peakHz >= 1000 ? `${(peakHz / 1000).toFixed(2)}kHz` : `${peakHz}Hz`;

    envSampleAccum += playing ? 1 : 0.35;
    if (envSampleAccum >= 1) {
      envSampleAccum = 0;
      for (let i = 0; i < envHistory.length - 1; i += 1) envHistory[i] = envHistory[i + 1];
      envHistory[envHistory.length - 1] = Math.min(1, rms * 1.35 + peakVal * 0.25);
    }

    const curSec = Number(getMediaSnap()?.currentTime || 0);
    const durSec = Number(getMediaSnap()?.duration || 0);
    const prog = durSec > 0 ? Math.min(1, Math.max(0, curSec / durSec)) : 0;

    if (vizMode === 'needle') {
      const padL = 8, padR = 8, topY = 16, botY = h - 16;
      const midY = Math.round((topY + botY) * 0.5) + 0.5;
      const halfSpan = Math.max(12, (botY - topY) * 0.5 - 3);
      const plotW = w - padL - padR;

      ctx.strokeStyle = cLine1;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(padL, midY);
      ctx.lineTo(w - padR, midY);
      for (let g = 1; g < 6; g += 1) {
        const gx = Math.round(padL + (plotW * g) / 6) + 0.5;
        ctx.moveTo(gx, topY);
        ctx.lineTo(gx, botY);
      }
      ctx.stroke();

      ctx.save();
      ctx.strokeStyle = cLine2;
      ctx.setLineDash([2, 4]);
      const limOff = Math.round(halfSpan * 0.72);
      ctx.beginPath();
      ctx.moveTo(padL, midY - limOff); ctx.lineTo(w - padR, midY - limOff);
      ctx.moveTo(padL, midY + limOff); ctx.lineTo(w - padR, midY + limOff);
      ctx.stroke();
      ctx.restore();

      for (let i = 0; i < NEEDLE_COUNT; i += 1) {
        const u = i / (NEEDLE_COUNT - 1);
        const x = Math.round(padL + u * plotW);
        const v = vals[i];
        const amp = Math.max(1, Math.round(v * halfSpan));
        const isPeak = i === peakIdx && playing && peakVal > 0.12;
        const centerDist = Math.abs(u - 0.5) * 2;
        ctx.fillStyle = isPeak ? cInk : v > 0.45 || centerDist < 0.24 ? cInk : v > 0.18 ? cUeg : cLine3;
        ctx.globalAlpha = isPeak ? 1 : 0.35 + v * 0.65;
        ctx.fillRect(x, Math.round(midY - amp), 1, amp * 2 + 1);

        const pk = Math.round(peakHold[i] * halfSpan);
        if (pk > amp + 2) {
          ctx.fillStyle = cUeg;
          ctx.globalAlpha = 0.75;
          ctx.fillRect(x, Math.round(midY - pk), 1, 1);
          ctx.fillRect(x, Math.round(midY + pk), 1, 1);
        }
      }
      ctx.globalAlpha = 1;

      const px = Math.round(padL + (peakIdx / (NEEDLE_COUNT - 1)) * plotW) + 0.5;
      const py = Math.round(midY - peakVal * halfSpan) + 0.5;
      ctx.save();
      ctx.strokeStyle = cEye;
      ctx.lineWidth = 1;
      ctx.setLineDash([2, 2]);
      ctx.beginPath(); ctx.moveTo(px, topY); ctx.lineTo(px, botY); ctx.stroke();
      ctx.setLineDash([]);
      ctx.strokeRect(Math.round(px) - 3, Math.round(py) - 3, 6, 6);
      ctx.restore();

      ctx.font = '600 9px "JetBrains Mono", monospace';
      ctx.fillStyle = cFaint;
      ctx.textBaseline = 'bottom';
      ['60Hz', '250Hz', '1kHz', '4kHz', '16kHz'].forEach((lbl, idx, arr) => {
        const fx = padL + (plotW * idx) / (arr.length - 1);
        ctx.textAlign = idx === 0 ? 'left' : idx === arr.length - 1 ? 'right' : 'center';
        ctx.fillText(lbl, fx, h - 2);
      });
      ctx.textBaseline = 'top';
      ctx.textAlign = 'left';
      ctx.fillStyle = cDim;
      ctx.fillText(`COMB 96-PT · RMS ${dbVal.toFixed(1)}dB`, padL, 3);
      ctx.textAlign = 'right';
      ctx.fillStyle = playing ? cEye : cUeg;
      ctx.fillText(`PK ${peakHzLabel}`, w - padR, 3);
    } else if (vizMode === 'envelope') {
      const padL = 8, padR = 8, topY = 16, botY = h - 14;
      const midY = Math.round((topY + botY) * 0.5) + 0.5;
      const halfSpan = Math.max(12, (botY - topY) * 0.5 - 3);
      const plotW = w - padL - padR;
      const count = envHistory.length;

      ctx.strokeStyle = cLine1;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(padL, midY); ctx.lineTo(w - padR, midY);
      for (let gx = padL + 40; gx < w - padR; gx += 40) {
        const x = Math.round(gx) + 0.5;
        ctx.moveTo(x, topY); ctx.lineTo(x, botY);
      }
      ctx.stroke();

      const yAt = (i) => Math.max(1.5, envHistory[i] * halfSpan);
      ctx.beginPath();
      for (let i = 0; i < count; i += 1) {
        const x = padL + (i / (count - 1)) * plotW;
        const y = midY - yAt(i);
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      for (let i = count - 1; i >= 0; i -= 1) {
        ctx.lineTo(padL + (i / (count - 1)) * plotW, midY + yAt(i));
      }
      ctx.closePath();
      ctx.fillStyle = cUeg;
      ctx.globalAlpha = 0.14;
      ctx.fill();
      ctx.globalAlpha = 1;

      ctx.strokeStyle = cInk;
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let i = 0; i < count; i += 1) {
        const x = padL + (i / (count - 1)) * plotW;
        if (i === 0) ctx.moveTo(x, midY - yAt(i)); else ctx.lineTo(x, midY - yAt(i));
      }
      for (let i = 0; i < count; i += 1) {
        const x = padL + (i / (count - 1)) * plotW;
        if (i === 0) ctx.moveTo(x, midY + yAt(i)); else ctx.lineTo(x, midY + yAt(i));
      }
      ctx.stroke();

      if (prog > 0) {
        const px = Math.round(padL + prog * plotW) + 0.5;
        ctx.strokeStyle = cUeg;
        ctx.beginPath(); ctx.moveTo(px, topY); ctx.lineTo(px, botY); ctx.stroke();
      }
      ctx.font = '600 9px "JetBrains Mono", monospace';
      ctx.textBaseline = 'top';
      ctx.textAlign = 'left';
      ctx.fillStyle = cDim;
      ctx.fillText(`ENVELOPE TAPE · ${FMT_TIME(curSec)}/${durSec > 0 ? FMT_TIME(durSec) : '--:--'}`, padL, 3);
      ctx.textAlign = 'right';
      ctx.fillStyle = cEye;
      ctx.fillText(`CREST ${dbVal.toFixed(1)} dB`, w - padR, 3);
    } else {
      const cx = Math.round(w * 0.5) + 0.5;
      const cy = Math.round(h * 0.5) + 0.5;
      const maxR = Math.max(30, Math.min(h * 0.44, w * 0.24));
      const innerR = maxR * 0.46;
      ctx.strokeStyle = cLine2;
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.arc(cx, cy, maxR, 0, Math.PI * 2); ctx.stroke();
      const spokes = 72;
      for (let i = 0; i < spokes; i += 1) {
        const a = (i / spokes) * Math.PI * 2 - Math.PI * 0.5 + vizPhase * 0.08;
        const v = vals[Math.floor((i / spokes) * NEEDLE_COUNT)];
        const r1 = innerR + 2;
        const r2 = r1 + Math.max(2, v * (maxR - innerR - 5));
        ctx.strokeStyle = v > 0.72 ? cEye : v > 0.35 ? cInk : cUeg;
        ctx.globalAlpha = 0.32 + v * 0.68;
        ctx.beginPath();
        ctx.moveTo(cx + Math.cos(a) * r1, cy + Math.sin(a) * r1);
        ctx.lineTo(cx + Math.cos(a) * r2, cy + Math.sin(a) * r2);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
      const sweepA = vizPhase * (playing ? 1.15 : 0.45);
      ctx.strokeStyle = cUeg;
      ctx.lineWidth = 1.4;
      ctx.beginPath(); ctx.arc(cx, cy, innerR, sweepA - 1.1, sweepA); ctx.stroke();
      ctx.fillStyle = playing ? cEye : cLine3;
      ctx.fillRect(Math.round(cx) - 2, Math.round(cy) - 2, 4, 4);
    }
  }

  function tickViz() {
    vizRaf = 0;
    if (cardDestroyed || getDestroyed?.()) return;
    if (!isMotionRestricted() && !document.hidden) {
      vizPhase += getMediaSnap()?.playing ? 0.08 : 0.03;
      drawVizFrame();
      vizRaf = requestAnimationFrame(tickViz);
    } else {
      drawVizFrame();
    }
  }

  function renderMediaDeck(snap) {
    const curSnap = snap || getMediaSnap();
    setMediaSnap(curSnap);
    const active = Boolean(getMediaSnap().active);
    const isBili = Boolean(getMediaSnap().isBili && getMediaSnap().biliSrc);
    const hydrated = getHydratedMedia();
    const hydratedList = Array.isArray(hydrated?.items) ? hydrated.items : [];
    if (cuedIdx >= hydratedList.length) cuedIdx = 0;
    const cuedTrack = !active ? (hydratedList[cuedIdx] || hydrated?.selected || hydratedList[0] || null) : null;
    const cuedCount = hydratedList.length;

    const cardTitle = active ? (getMediaSnap().title || '声学播放舱') : (cuedTrack?.title || '550W 声学播放舱');
    const cardSub = active ? (getMediaSnap().artist || getMediaSnap().sourceLabel || '') : (cuedTrack?.artist || '');
    cardEntry.setTitle(cardTitle, cardSub);

    if (bmSourceEl) {
      bmSourceEl.textContent = active ? String(getMediaSnap().sourceLabel || 'MEDIA').toUpperCase() : (cuedTrack ? 'CUED' : 'STANDBY');
      bmSourceEl.dataset.state = !active ? (cuedTrack ? 'live' : 'idle') : isBili ? 'live' : getMediaSnap().playing ? 'ok' : 'warn';
    }
    if (bmStateEl) {
      bmStateEl.textContent = !active
        ? (cuedTrack ? `已预装 ${cuedCount} 轨 · 点击播放启动` : '未挂载音轨')
        : isBili ? 'BILIBILI 视频剧场' : getMediaSnap().playing ? 'PLAYING · 正在播放' : 'PAUSED · 已暂停';
    }
    if (bmTitleEl) bmTitleEl.textContent = cardTitle;
    if (bmArtistEl) {
      bmArtistEl.textContent = active
        ? (getMediaSnap().artist || 'MOSS 声学通道')
        : (cuedTrack ? `${cuedTrack.artist || 'MOSS 声学队列'} · 独立播放舱已就绪` : '与对话流解耦 · 支持无损曲库、LRC 同步歌词与 Bilibili 剧场');
    }

    const rawCover = safeUrl(active ? getMediaSnap().coverUrl : (cuedTrack?.cover_url || cuedTrack?.album_art || cuedTrack?.cover || cuedTrack?.thumbnail));
    const cover = rawCover && !failedCoverUrls.has(rawCover) ? rawCover : '';
    if (bmCoverImg && bmCoverBox) {
      if (cover) {
        const curSrc = bmCoverImg.getAttribute('src') || '';
        const alreadyReady = loadedCoverUrls.has(cover) || (curSrc === cover && bmCoverImg.complete && bmCoverImg.naturalWidth > 0);
        if (curSrc !== cover) {
          bmCoverImg.hidden = true;
          bmCoverBox.dataset.hasCover = 'false';
          bmCoverImg.referrerPolicy = 'no-referrer';
          bmCoverImg.src = cover;
        }
        if (alreadyReady) {
          loadedCoverUrls.add(cover);
          bmCoverImg.hidden = false;
          bmCoverBox.dataset.hasCover = 'true';
        }
      } else {
        bmCoverImg.hidden = true;
        bmCoverBox.dataset.hasCover = 'false';
      }
      bmCoverBox.dataset.playing = String(Boolean(getMediaSnap().playing));
    }

    if (bmVisualBox) bmVisualBox.hidden = isBili;
    if (bmBiliBox) bmBiliBox.hidden = !isBili;
    if (bmTransport) bmTransport.hidden = isBili;

    if (isBili && bmBiliStage) {
      const biliKey = `${getMediaSnap().bvid}:${getMediaSnap().biliPage}:${getMediaSnap().biliStartS}:${getMediaSnap().biliSrc}`;
      if (biliKey !== lastBiliKey) {
        lastBiliKey = biliKey;
        if (isTrustedBilibiliUrl(getMediaSnap().biliSrc)) {
          bmBiliStage.innerHTML = `<iframe class="we2-bm-bili-iframe" src="${escapeHtml(getMediaSnap().biliSrc)}" title="${escapeHtml(getMediaSnap().title || 'Bilibili')}" allow="autoplay; fullscreen; picture-in-picture" allowfullscreen referrerpolicy="no-referrer" sandbox="allow-scripts allow-same-origin allow-popups allow-presentation"></iframe>`;
        } else {
          bmBiliStage.innerHTML = '<p class="we2-field-error"><span>视频地址未通过安全校验。</span></p>';
        }
      }
      if (bmBiliPages) {
        const pages = Array.isArray(getMediaSnap().biliPages) ? getMediaSnap().biliPages : [];
        bmBiliPages.innerHTML = pages.length > 1
          ? pages.map((pg, idx) => {
              const pNum = Math.max(1, Math.floor(Number(pg?.page || idx + 1)));
              return `<button type="button" class="we2-key we2-moss-key-xs" data-bili-page="${pNum}" aria-pressed="${String(pNum === getMediaSnap().biliPage)}" title="${escapeHtml(pg?.part || `P${pNum}`)}">P${pNum}</button>`;
            }).join('')
          : '';
        bmBiliPages.querySelectorAll('[data-bili-page]').forEach((b) => {
          b.addEventListener('click', () => telemetryVox?.setBiliOptions?.({ page: Number(b.dataset.biliPage), startS: 0 }));
        });
      }
    } else if (lastBiliKey) {
      lastBiliKey = '';
      if (bmBiliStage) bmBiliStage.replaceChildren();
    }

    const cur = Number(getMediaSnap().currentTime || 0);
    const dur = Number(getMediaSnap().duration || 0);
    const pct = dur > 0 ? Math.min(100, Math.max(0, (cur / dur) * 100)) : 0;
    if (bmCurEl) bmCurEl.textContent = FMT_TIME(cur);
    if (bmDurEl) bmDurEl.textContent = dur > 0 ? FMT_TIME(dur) : '--:--';
    if (bmScrubFill) bmScrubFill.style.width = `${pct.toFixed(1)}%`;
    if (bmScrubHead) bmScrubHead.style.left = `${pct.toFixed(1)}%`;
    if (bmScrubEl) bmScrubEl.setAttribute('aria-valuenow', String(Math.round(pct)));

    const items = Array.isArray(getMediaSnap().items) ? getMediaSnap().items : [];
    const selIdx = Number(getMediaSnap().selIdx ?? -1);
    const navCount = active ? items.length : cuedCount;
    const navIdx = active ? selIdx : (cuedCount > 0 ? cuedIdx : -1);
    if (bmPrevBtn) bmPrevBtn.disabled = navCount <= 1 || navIdx <= 0;
    if (bmNextBtn) bmNextBtn.disabled = navCount <= 1 || navIdx < 0 || navIdx >= navCount - 1;
    if (bmPlayBtn) {
      bmPlayBtn.disabled = !active && !cuedTrack;
      bmPlayBtn.textContent = getMediaSnap().playing ? '⏸ 暂停' : '▶ 播放';
    }
    if (bmSpeedBtn) bmSpeedBtn.textContent = `${getMediaSnap().playbackRate || 1}x`;
    if (bmSleepBtn) {
      const m = Number(getMediaSnap().sleepRemainingMin || 0);
      bmSleepBtn.textContent = m > 0 ? `${m}m` : '定时';
      bmSleepBtn.setAttribute('aria-pressed', String(m > 0));
    }
    if (bmStopBtn) bmStopBtn.disabled = !active;
    if (bmVolInput && document.activeElement !== bmVolInput) {
      bmVolInput.value = String(Math.round((getMediaSnap().volume ?? 1) * 100));
    }

    const lrcLines = Array.isArray(getMediaSnap().lrcLines) ? getMediaSnap().lrcLines : [];
    if (bmLrcBox && bmLrcList) {
      bmLrcBox.hidden = isBili || !lrcLines.length;
      if (!bmLrcBox.hidden) {
        if (bmLrcCount) bmLrcCount.textContent = `${lrcLines.length} LINES`;
        const curLrcIdx = Number(getMediaSnap().lrcIndex ?? -1);
        if (bmLrcList.dataset.lrcSig !== `${getMediaSnap().title}:${lrcLines.length}`) {
          bmLrcList.dataset.lrcSig = `${getMediaSnap().title}:${lrcLines.length}`;
          bmLrcList.innerHTML = lrcLines.map((ln, idx) => {
            const ts = Number(ln.time ?? ln.t) || 0;
            return `<button type="button" class="we2-bm-lrc__row" data-lrc-idx="${idx}" data-lrc-t="${ts}">`
              + `<span class="we2-bm-lrc__ts">${FMT_TIME(ts)}</span>`
              + `<span class="we2-bm-lrc__txt">${escapeHtml(ln.text)}</span>`
              + `</button>`;
          }).join('');
          bmLrcList.querySelectorAll('[data-lrc-t]').forEach((row) => {
            row.addEventListener('click', () => telemetryVox?.seekMedia?.(Number(row.dataset.lrcT)));
          });
        }
        const prevActive = bmLrcList.querySelector('.we2-bm-lrc__row[data-active="true"]');
        const nextActive = curLrcIdx >= 0 ? bmLrcList.querySelector(`.we2-bm-lrc__row[data-lrc-idx="${curLrcIdx}"]`) : null;
        if (prevActive !== nextActive) {
          if (prevActive) delete prevActive.dataset.active;
          if (nextActive) {
            nextActive.dataset.active = 'true';
            nextActive.scrollIntoView({ block: 'center', behavior: 'smooth' });
          }
        }
      }
    }

    const queueItems = items.length ? items : hydratedList;
    const isHydratedPreview = !items.length && queueItems.length > 0;
    if (bmQCount) bmQCount.textContent = `${queueItems.length} TRACKS`;
    if (bmQueueEl) {
      if (!queueItems.length) {
        bmQueueEl.innerHTML = '<div class="we2-bm-empty">播放队列空闲 · 点击上方「随机点播」或在对话中输入「来首歌」，音轨将自动装载。</div>';
      } else {
        bmQueueEl.innerHTML = queueItems.map((it, idx) => {
          const isCur = isHydratedPreview ? idx === cuedIdx : idx === selIdx;
          const durTxt = Number(it.duration_s || it.duration_sec) > 0 ? FMT_TIME(it.duration_s || it.duration_sec) : '';
          return `<button type="button" class="we2-bm-qrow" data-q-idx="${idx}" aria-pressed="${String(isCur)}">`
            + `<span class="we2-bm-qrow__num">${String(idx + 1).padStart(2, '0')}</span>`
            + `<span class="we2-bm-qrow__main"><strong>${escapeHtml(it.title || it.name || it.media_id || '未命名音轨')}</strong>`
            + `${it.artist ? `<small>${escapeHtml(it.artist)}</small>` : ''}</span>`
            + `<span class="we2-bm-qrow__dur">${isCur && !isHydratedPreview && getMediaSnap().playing ? '▶ LIVE' : escapeHtml(durTxt || (it.bvid ? 'BILI' : (isHydratedPreview ? (isCur ? 'CUED' : 'READY') : '')))}</span>`
            + `</button>`;
        }).join('');
        bmQueueEl.querySelectorAll('[data-q-idx]').forEach((btn) => {
          btn.addEventListener('click', () => {
            const idx = Number(btn.dataset.qIdx);
            const hydrated = getHydratedMedia();
            if (isHydratedPreview && hydrated?.media) {
              const target = queueItems[idx] || hydrated.selected;
              telemetryVox?.showMedia?.({ ...hydrated.media, selected: target, items: queueItems }, hydrated.turnContext);
              renderMediaDeck(telemetryVox?.getMediaSnapshot?.() || getMediaSnap());
            } else {
              telemetryVox?.selectMediaIndex?.(idx);
            }
          });
        });
      }
    }
  }

  bmCoverImg?.addEventListener('load', () => {
    const src = bmCoverImg.getAttribute('src');
    if (src && bmCoverImg.naturalWidth > 0) {
      loadedCoverUrls.add(src);
      bmCoverImg.hidden = false;
      if (bmCoverBox) bmCoverBox.dataset.hasCover = 'true';
    }
  });
  bmCoverImg?.addEventListener('error', () => {
    const failedSrc = bmCoverImg.getAttribute('src');
    if (failedSrc) failedCoverUrls.add(failedSrc);
    bmCoverImg.hidden = true;
    if (bmCoverBox) bmCoverBox.dataset.hasCover = 'false';
  });
  bmVizBtns.forEach((b) => {
    b.addEventListener('click', () => {
      vizMode = b.dataset.bmViz || 'needle';
      bmVizBtns.forEach((x) => x.setAttribute('aria-pressed', String(x.dataset.bmViz === vizMode)));
      drawVizFrame();
    });
  });
  bmCanvas?.addEventListener('click', (ev) => {
    if (vizMode !== 'envelope') return;
    const dur = Number(getMediaSnap()?.duration || 0);
    if (dur <= 0) return;
    const rect = bmCanvas.getBoundingClientRect();
    telemetryVox?.seekMedia?.(Math.min(1, Math.max(0, (ev.clientX - rect.left) / Math.max(1, rect.width))) * dur);
  });
  bmPlayBtn?.addEventListener('click', () => {
    const hydrated = getHydratedMedia();
    if (!getMediaSnap()?.active && hydrated?.media && hydrated?.items?.length) {
      const target = hydrated.items[cuedIdx] || hydrated.selected || hydrated.items[0];
      telemetryVox?.showMedia?.({ ...hydrated.media, selected: target, items: hydrated.items, autoplay: true }, hydrated.turnContext);
      renderMediaDeck(telemetryVox?.getMediaSnapshot?.() || getMediaSnap());
      return;
    }
    telemetryVox?.toggleMediaPlay?.();
  });
  bmPrevBtn?.addEventListener('click', () => {
    if (!getMediaSnap()?.active && getHydratedMedia()?.items?.length) {
      cuedIdx = Math.max(0, cuedIdx - 1);
      renderMediaDeck(getMediaSnap());
      return;
    }
    telemetryVox?.stepMedia?.(-1);
  });
  bmNextBtn?.addEventListener('click', () => {
    const hydrated = getHydratedMedia();
    if (!getMediaSnap()?.active && hydrated?.items?.length) {
      cuedIdx = Math.min(hydrated.items.length - 1, cuedIdx + 1);
      renderMediaDeck(getMediaSnap());
      return;
    }
    telemetryVox?.stepMedia?.(1);
  });
  bmSpeedBtn?.addEventListener('click', () => telemetryVox?.cycleMediaSpeed?.());
  bmSleepBtn?.addEventListener('click', () => telemetryVox?.cycleSleepTimer?.());
  bmStopBtn?.addEventListener('click', () => telemetryVox?.clearMedia?.());
  bmVolInput?.addEventListener('input', () => telemetryVox?.setMediaVolume?.(Number(bmVolInput.value) / 100));
  bmBiliReset?.addEventListener('click', () => telemetryVox?.setBiliOptions?.({ startS: 0 }));
  bmBiliFwd?.addEventListener('click', () => telemetryVox?.setBiliOptions?.({ startS: (getMediaSnap().biliStartS || 0) + 30 }));
  bmRandomBtn?.addEventListener('click', () => {
    if (mediaQuickLoading) return;
    mediaQuickLoading = true;
    bmRandomBtn.disabled = true;
    onSendPrompt?.('先来首歌吧');
    onToast?.('已向 MOSS 发起随机点播，音轨将自动接入悬浮播放舱。', 'ok');
    setTimeout(() => { mediaQuickLoading = false; bmRandomBtn.disabled = false; }, 2000);
  });

  if (bmScrubEl) {
    let scrubbing = false;
    const seekAt = (clientX) => {
      const rect = bmScrubEl.getBoundingClientRect();
      const dur = Number(getMediaSnap()?.duration || 0);
      if (rect.width > 0 && dur > 0) {
        telemetryVox?.seekMedia?.(Math.min(1, Math.max(0, (clientX - rect.left) / rect.width)) * dur);
      }
    };
    bmScrubEl.addEventListener('pointerdown', (ev) => {
      scrubbing = true;
      bmScrubEl.setPointerCapture?.(ev.pointerId);
      seekAt(ev.clientX);
    });
    bmScrubEl.addEventListener('pointermove', (ev) => { if (scrubbing) seekAt(ev.clientX); });
    const endScrub = () => { scrubbing = false; };
    bmScrubEl.addEventListener('pointerup', endScrub);
    bmScrubEl.addEventListener('pointercancel', endScrub);
  }

  const onFreeze = () => {
    if (isMotionRestricted()) stopVizLoop();
    else if (!vizRaf) vizRaf = requestAnimationFrame(tickViz);
  };
  document.documentElement.addEventListener('we2:freeze', onFreeze);

  setActiveMediaUpdater(renderMediaDeck);
  telemetryVox?.setBayMediaVisible?.(true);
  renderMediaDeck(telemetryVox?.getMediaSnapshot?.() || getMediaSnap());
  vizRaf = requestAnimationFrame(tickViz);

  return {
    update: () => renderMediaDeck(telemetryVox?.getMediaSnapshot?.() || getMediaSnap()),
    resize: () => drawVizFrame(),
    destroy() {
      cardDestroyed = true;
      stopVizLoop();
      if (getActiveMediaUpdater() === renderMediaDeck) setActiveMediaUpdater(null);
      telemetryVox?.setBayMediaVisible?.(false);
      document.documentElement.removeEventListener('we2:freeze', onFreeze);
    },
  };
}
