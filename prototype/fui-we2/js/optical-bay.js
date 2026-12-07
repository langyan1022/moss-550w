/**
 * WE2 North-Arc Optical Projection Bay — Multi-Card Floating Engine.
 *
 * Orchestrates 4 independent, concurrent holographic floating card types via
 * bay-floating-stage.js (replaces the old single-slot right-wing BAY tab):
 *   01. Media Player  — 96-pt acoustic needle / envelope / phase oscilloscope, LRC, Bilibili 16:9
 *   02. Optical Image — FIT/1:1/2x zoom, pan, 90° rotate, mirror, crosshair reticle, blueprint filter
 *   03. Archival Doc  — Paper / Dark terminal dossier, Weather telemetry, Host overview, PDF, Markdown
 *   04. 3D Wireframe  — Multi-instance we2-wire.js 3D CAD viewer (12 official models, build/drive/scan/explode)
 */
import { copyText, escapeHtml, renderMarkdown } from './markdown.js';
import { formatCoord, weatherIconSvg, wmoCondition } from './weather-geo-we2.js';
import { applyLocale, getLocale, localized, onLocaleChange } from './i18n-we2.js';
import { Wire } from '../vendor/we2/we2-wire.js';
import { catalogue, models } from '../vendor/we2/we2-wire-models.js';
import { createFloatingProjectionStage } from './bay-floating-stage.js';

const FMT_TIME = (sec) => {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
};

function safeUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.startsWith('/') || s.startsWith('./') || s.startsWith('../') || s.startsWith('blob:') || s.startsWith('data:image/')) return s;
  try {
    const u = new URL(s, location.href);
    if (u.protocol === 'http:' || u.protocol === 'https:') return u.href;
  } catch { /* ignore */ }
  return '';
}

function isTrustedBilibiliUrl(raw) {
  try {
    const u = new URL(String(raw || '').trim());
    return u.protocol === 'https:' && u.hostname === 'player.bilibili.com' && u.pathname.startsWith('/player.html');
  } catch {
    return false;
  }
}

export function createOpticalBay(_legacyHostEl, {
  anchorBtn = null,
  telemetryVox,
  onAssetsReady,
  onSendPrompt,
  onToast,
  onLog,
} = {}) {
  let destroyed = false;
  const reducedQuery = typeof matchMedia === 'function'
    ? matchMedia('(prefers-reduced-motion: reduce)')
    : { matches: false };

  const isMotionRestricted = () => (
    document.documentElement?.dataset?.frozen === 'true' || Boolean(reducedQuery.matches)
  );

  // Shared session archives (indexed for quick re-open in Dock Launcher & cross-card switching)
  let mediaSnap = telemetryVox?.getMediaSnapshot?.() || { active: false, items: [], lrcLines: [] };
  let hydratedMedia = null;
  let hydratedMediaSig = '';
  const imageGallery = []; // [{ id, url, title, caption, source }]
  const dossierShelf = []; // [{ id, kind, title, subtitle, format, ... }]
  let wireTurnHits = [];
  const objectUrls = [];

  // Live media card subscriber hook (only 1 media card mounts at a time for shared audio engine)
  let activeMediaUpdater = null;

  const unsubMediaGlobal = telemetryVox?.subscribeMedia?.((snap) => {
    mediaSnap = snap || mediaSnap;
    activeMediaUpdater?.(mediaSnap);
  }) || (() => {});

  const floatingStage = createFloatingProjectionStage({
    anchorBtn,
    onQuickLaunch(kind) {
      if (kind === 'media') openMedia(null, null, { auto: false });
      else if (kind === 'image') openImage(imageGallery[imageGallery.length - 1] || {}, { auto: false });
      else if (kind === 'dossier') openDossier(dossierShelf[0] || { id: 'dossier:welcome', kind: 'document', format: 'ARCHIVE', title: '图文档案阅览舱', content: '点击对话中的文档、气象预报或「档案阅览」，也可直接拖入本地 `.md / .txt / .pdf` 文件弹出检视。' }, { auto: false });
      else if (kind === 'wire') {
        const seed = wireTurnHits[0] || catalogue.find((c) => c.id === 'quantum550w') || catalogue[0];
        if (seed) openWireframe(seed, { list: wireTurnHits, autoAnimate: true, auto: false });
      }
    },
    onDropLocalFile(file) {
      void ingestLocalFile(file);
    },
    onOpenRegistryItem(rec) {
      if (!rec) return;
      if (rec.kind === 'media') openMedia(rec.payload?.media || null, rec.payload?.turnContext || null, { auto: false });
      else if (rec.kind === 'image') openImage(rec.payload || {}, { auto: false });
      else if (rec.kind === 'wire') openWireframe(rec.payload || rec.key.replace(/^wire:/, ''), { list: wireTurnHits, autoAnimate: true, auto: false });
      else openDossier(rec.payload || {}, { auto: false });
    },
  });

  /* ═══════════════════════════════════════════════════════════════════════
   * 01. FLOATING MEDIA PLAYER CARD BODY (Acoustic Telemetry + Bili + LRC)
   * ═══════════════════════════════════════════════════════════════════════ */
  function buildMediaCardMount(bodyEl, cardEntry) {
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
      if (!bmCanvas || cardDestroyed || destroyed) return;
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

      const playing = Boolean(mediaSnap?.playing);
      const raw = mediaSnap?.spectrum;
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

      const curSec = Number(mediaSnap?.currentTime || 0);
      const durSec = Number(mediaSnap?.duration || 0);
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
      if (cardDestroyed || destroyed) return;
      if (!isMotionRestricted() && !document.hidden) {
        vizPhase += mediaSnap?.playing ? 0.08 : 0.03;
        drawVizFrame();
        vizRaf = requestAnimationFrame(tickViz);
      } else {
        drawVizFrame();
      }
    }

    function renderMediaDeck(snap) {
      mediaSnap = snap || mediaSnap;
      const active = Boolean(mediaSnap.active);
      const isBili = Boolean(mediaSnap.isBili && mediaSnap.biliSrc);
      const hydratedList = Array.isArray(hydratedMedia?.items) ? hydratedMedia.items : [];
      if (cuedIdx >= hydratedList.length) cuedIdx = 0;
      const cuedTrack = !active ? (hydratedList[cuedIdx] || hydratedMedia?.selected || hydratedList[0] || null) : null;
      const cuedCount = hydratedList.length;

      const cardTitle = active ? (mediaSnap.title || '声学播放舱') : (cuedTrack?.title || '550W 声学播放舱');
      const cardSub = active ? (mediaSnap.artist || mediaSnap.sourceLabel || '') : (cuedTrack?.artist || '');
      cardEntry.setTitle(cardTitle, cardSub);

      if (bmSourceEl) {
        bmSourceEl.textContent = active ? String(mediaSnap.sourceLabel || 'MEDIA').toUpperCase() : (cuedTrack ? 'CUED' : 'STANDBY');
        bmSourceEl.dataset.state = !active ? (cuedTrack ? 'live' : 'idle') : isBili ? 'live' : mediaSnap.playing ? 'ok' : 'warn';
      }
      if (bmStateEl) {
        bmStateEl.textContent = !active
          ? (cuedTrack ? `已预装 ${cuedCount} 轨 · 点击播放启动` : '未挂载音轨')
          : isBili ? 'BILIBILI 视频剧场' : mediaSnap.playing ? 'PLAYING · 正在播放' : 'PAUSED · 已暂停';
      }
      if (bmTitleEl) bmTitleEl.textContent = cardTitle;
      if (bmArtistEl) {
        bmArtistEl.textContent = active
          ? (mediaSnap.artist || 'MOSS 声学通道')
          : (cuedTrack ? `${cuedTrack.artist || 'MOSS 声学队列'} · 独立播放舱已就绪` : '与对话流解耦 · 支持无损曲库、LRC 同步歌词与 Bilibili 剧场');
      }

      const rawCover = safeUrl(active ? mediaSnap.coverUrl : (cuedTrack?.cover_url || cuedTrack?.album_art || cuedTrack?.cover || cuedTrack?.thumbnail));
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
        bmCoverBox.dataset.playing = String(Boolean(mediaSnap.playing));
      }

      if (bmVisualBox) bmVisualBox.hidden = isBili;
      if (bmBiliBox) bmBiliBox.hidden = !isBili;
      if (bmTransport) bmTransport.hidden = isBili;

      if (isBili && bmBiliStage) {
        const biliKey = `${mediaSnap.bvid}:${mediaSnap.biliPage}:${mediaSnap.biliStartS}:${mediaSnap.biliSrc}`;
        if (biliKey !== lastBiliKey) {
          lastBiliKey = biliKey;
          if (isTrustedBilibiliUrl(mediaSnap.biliSrc)) {
            bmBiliStage.innerHTML = `<iframe class="we2-bm-bili-iframe" src="${escapeHtml(mediaSnap.biliSrc)}" title="${escapeHtml(mediaSnap.title || 'Bilibili')}" allow="autoplay; fullscreen; picture-in-picture" allowfullscreen referrerpolicy="no-referrer" sandbox="allow-scripts allow-same-origin allow-popups allow-presentation"></iframe>`;
          } else {
            bmBiliStage.innerHTML = '<p class="we2-field-error"><span>视频地址未通过安全校验。</span></p>';
          }
        }
        if (bmBiliPages) {
          const pages = Array.isArray(mediaSnap.biliPages) ? mediaSnap.biliPages : [];
          bmBiliPages.innerHTML = pages.length > 1
            ? pages.map((pg, idx) => {
                const pNum = Math.max(1, Math.floor(Number(pg?.page || idx + 1)));
                return `<button type="button" class="we2-key we2-moss-key-xs" data-bili-page="${pNum}" aria-pressed="${String(pNum === mediaSnap.biliPage)}" title="${escapeHtml(pg?.part || `P${pNum}`)}">P${pNum}</button>`;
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

      const cur = Number(mediaSnap.currentTime || 0);
      const dur = Number(mediaSnap.duration || 0);
      const pct = dur > 0 ? Math.min(100, Math.max(0, (cur / dur) * 100)) : 0;
      if (bmCurEl) bmCurEl.textContent = FMT_TIME(cur);
      if (bmDurEl) bmDurEl.textContent = dur > 0 ? FMT_TIME(dur) : '--:--';
      if (bmScrubFill) bmScrubFill.style.width = `${pct.toFixed(1)}%`;
      if (bmScrubHead) bmScrubHead.style.left = `${pct.toFixed(1)}%`;
      if (bmScrubEl) bmScrubEl.setAttribute('aria-valuenow', String(Math.round(pct)));

      const items = Array.isArray(mediaSnap.items) ? mediaSnap.items : [];
      const selIdx = Number(mediaSnap.selIdx ?? -1);
      const navCount = active ? items.length : cuedCount;
      const navIdx = active ? selIdx : (cuedCount > 0 ? cuedIdx : -1);
      if (bmPrevBtn) bmPrevBtn.disabled = navCount <= 1 || navIdx <= 0;
      if (bmNextBtn) bmNextBtn.disabled = navCount <= 1 || navIdx < 0 || navIdx >= navCount - 1;
      if (bmPlayBtn) {
        bmPlayBtn.disabled = !active && !cuedTrack;
        bmPlayBtn.textContent = mediaSnap.playing ? '⏸ 暂停' : '▶ 播放';
      }
      if (bmSpeedBtn) bmSpeedBtn.textContent = `${mediaSnap.playbackRate || 1}x`;
      if (bmSleepBtn) {
        const m = Number(mediaSnap.sleepRemainingMin || 0);
        bmSleepBtn.textContent = m > 0 ? `${m}m` : '定时';
        bmSleepBtn.setAttribute('aria-pressed', String(m > 0));
      }
      if (bmStopBtn) bmStopBtn.disabled = !active;
      if (bmVolInput && document.activeElement !== bmVolInput) {
        bmVolInput.value = String(Math.round((mediaSnap.volume ?? 1) * 100));
      }

      const lrcLines = Array.isArray(mediaSnap.lrcLines) ? mediaSnap.lrcLines : [];
      if (bmLrcBox && bmLrcList) {
        bmLrcBox.hidden = isBili || !lrcLines.length;
        if (!bmLrcBox.hidden) {
          if (bmLrcCount) bmLrcCount.textContent = `${lrcLines.length} LINES`;
          const curLrcIdx = Number(mediaSnap.lrcIndex ?? -1);
          if (bmLrcList.dataset.lrcSig !== `${mediaSnap.title}:${lrcLines.length}`) {
            bmLrcList.dataset.lrcSig = `${mediaSnap.title}:${lrcLines.length}`;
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
              + `<span class="we2-bm-qrow__dur">${isCur && !isHydratedPreview && mediaSnap.playing ? '▶ LIVE' : escapeHtml(durTxt || (it.bvid ? 'BILI' : (isHydratedPreview ? (isCur ? 'CUED' : 'READY') : '')))}</span>`
              + `</button>`;
          }).join('');
          bmQueueEl.querySelectorAll('[data-q-idx]').forEach((btn) => {
            btn.addEventListener('click', () => {
              const idx = Number(btn.dataset.qIdx);
              if (isHydratedPreview && hydratedMedia?.media) {
                const target = queueItems[idx] || hydratedMedia.selected;
                telemetryVox?.showMedia?.({ ...hydratedMedia.media, selected: target, items: queueItems }, hydratedMedia.turnContext);
                renderMediaDeck(telemetryVox?.getMediaSnapshot?.() || mediaSnap);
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
      const dur = Number(mediaSnap?.duration || 0);
      if (dur <= 0) return;
      const rect = bmCanvas.getBoundingClientRect();
      telemetryVox?.seekMedia?.(Math.min(1, Math.max(0, (ev.clientX - rect.left) / Math.max(1, rect.width))) * dur);
    });
    bmPlayBtn?.addEventListener('click', () => {
      if (!mediaSnap?.active && hydratedMedia?.media && hydratedMedia?.items?.length) {
        const target = hydratedMedia.items[cuedIdx] || hydratedMedia.selected || hydratedMedia.items[0];
        telemetryVox?.showMedia?.({ ...hydratedMedia.media, selected: target, items: hydratedMedia.items, autoplay: true }, hydratedMedia.turnContext);
        renderMediaDeck(telemetryVox?.getMediaSnapshot?.() || mediaSnap);
        return;
      }
      telemetryVox?.toggleMediaPlay?.();
    });
    bmPrevBtn?.addEventListener('click', () => {
      if (!mediaSnap?.active && hydratedMedia?.items?.length) {
        cuedIdx = Math.max(0, cuedIdx - 1);
        renderMediaDeck(mediaSnap);
        return;
      }
      telemetryVox?.stepMedia?.(-1);
    });
    bmNextBtn?.addEventListener('click', () => {
      if (!mediaSnap?.active && hydratedMedia?.items?.length) {
        cuedIdx = Math.min(hydratedMedia.items.length - 1, cuedIdx + 1);
        renderMediaDeck(mediaSnap);
        return;
      }
      telemetryVox?.stepMedia?.(1);
    });
    bmSpeedBtn?.addEventListener('click', () => telemetryVox?.cycleMediaSpeed?.());
    bmSleepBtn?.addEventListener('click', () => telemetryVox?.cycleSleepTimer?.());
    bmStopBtn?.addEventListener('click', () => telemetryVox?.clearMedia?.());
    bmVolInput?.addEventListener('input', () => telemetryVox?.setMediaVolume?.(Number(bmVolInput.value) / 100));
    bmBiliReset?.addEventListener('click', () => telemetryVox?.setBiliOptions?.({ startS: 0 }));
    bmBiliFwd?.addEventListener('click', () => telemetryVox?.setBiliOptions?.({ startS: (mediaSnap.biliStartS || 0) + 30 }));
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
        const dur = Number(mediaSnap?.duration || 0);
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

    activeMediaUpdater = renderMediaDeck;
    telemetryVox?.setBayMediaVisible?.(true);
    renderMediaDeck(telemetryVox?.getMediaSnapshot?.() || mediaSnap);
    vizRaf = requestAnimationFrame(tickViz);

    return {
      update: () => renderMediaDeck(telemetryVox?.getMediaSnapshot?.() || mediaSnap),
      resize: () => drawVizFrame(),
      destroy() {
        cardDestroyed = true;
        stopVizLoop();
        if (activeMediaUpdater === renderMediaDeck) activeMediaUpdater = null;
        telemetryVox?.setBayMediaVisible?.(false);
        document.documentElement.removeEventListener('we2:freeze', onFreeze);
      },
    };
  }

  /* ═══════════════════════════════════════════════════════════════════════
   * 02. FLOATING OPTICAL IMAGE INSPECTOR CARD BODY (Multi-Instance)
   * ═══════════════════════════════════════════════════════════════════════ */
  function buildImageCardMount(bodyEl, cardEntry, initialItem) {
    let curUrl = safeUrl(initialItem?.url || initialItem?.src) || imageGallery[imageGallery.length - 1]?.url || '';
    let curTitle = String(initialItem?.title || initialItem?.alt || '光学影像帧');
    let curCaption = String(initialItem?.caption || '');
    let imgZoom = 1, imgRotate = 0, imgFlipH = false, imgPanX = 0, imgPanY = 0;
    let imgReticle = true;
    let imgFilter = 'raw';
    let imgNatural = { w: 0, h: 0 };

    bodyEl.innerHTML = `
      <section class="we2-bay__pane we2-bay-img">
        <div class="we2-bi-toolbar">
          <div class="we2-keys" data-joined role="group" aria-label="光学倍率">
            <button type="button" class="we2-key we2-moss-key-xs" data-bi-lens="fit" aria-pressed="true">FIT</button>
            <button type="button" class="we2-key we2-moss-key-xs" data-bi-lens="1" aria-pressed="false">1:1</button>
            <button type="button" class="we2-key we2-moss-key-xs" data-bi-lens="2" aria-pressed="false">2×</button>
          </div>
          <div class="we2-keys" data-joined>
            <button type="button" class="we2-key we2-moss-key-xs" data-bi-zoom="-0.25" title="缩小">−</button>
            <span class="we2-bi-pct we2-num" data-bi-pct>100%</span>
            <button type="button" class="we2-key we2-moss-key-xs" data-bi-zoom="0.25" title="放大">+</button>
          </div>
          <div class="we2-keys" data-joined>
            <button type="button" class="we2-key we2-moss-key-xs" data-bi-rot title="旋转 90°">↻</button>
            <button type="button" class="we2-key we2-moss-key-xs" data-bi-flip aria-pressed="false" title="镜像">⇄</button>
            <button type="button" class="we2-key we2-moss-key-xs" data-bi-reticle aria-pressed="true" title="标尺">标尺</button>
          </div>
          <div class="we2-keys" data-joined role="group" aria-label="光学滤镜">
            <button type="button" class="we2-key we2-moss-key-xs" data-bi-filter="raw" aria-pressed="true">原片</button>
            <button type="button" class="we2-key we2-moss-key-xs" data-bi-filter="contrast" aria-pressed="false">增强</button>
            <button type="button" class="we2-key we2-moss-key-xs" data-bi-filter="cyan" aria-pressed="false">蓝图</button>
          </div>
        </div>
        <div class="we2-bi-stage we2-field we2-corners" data-bi-stage data-reticle="true" data-filter="raw">
          <div class="we2-ruler we2-bi-ruler-x" aria-hidden="true"></div>
          <div class="we2-ruler we2-bi-ruler-y" data-axis="y" aria-hidden="true"></div>
          <div class="we2-bi-crosshair" aria-hidden="true"></div>
          <div class="we2-bi-canvas-wrap" data-bi-pan-wrap>
            <img class="we2-bi-img" data-bi-img alt="" hidden draggable="false" referrerpolicy="no-referrer">
            <div class="we2-bi-empty" data-bi-empty>
              <span class="we2-code-badge" data-tone="ueg">OPTICAL BAY · NO FRAME</span>
              <p>点击对话影像或直接拖入本地图片，即可在此悬浮倍镜复核。</p>
              <input type="file" data-bi-file hidden accept="image/*">
              <button type="button" class="we2-key we2-moss-key-sm" data-tone="ueg" data-bi-pick>选择本地影像</button>
            </div>
          </div>
          <div class="we2-bi-hud-top">
            <span class="we2-bi-hud-id" data-bi-hud-id>OPTIC · STANDBY</span>
            <span class="we2-bi-hud-xy we2-num" data-bi-hud-xy>X:--- Y:---</span>
          </div>
        </div>
        <div class="we2-bi-foot">
          <div class="we2-bi-caption" data-bi-caption>未载入影像帧</div>
          <a class="we2-key we2-moss-key-xs" data-bi-raw href="#" target="_blank" rel="noopener noreferrer" hidden>原图</a>
        </div>
        <div class="we2-bi-strip we2-moss-scroll" data-bi-strip aria-label="会话影像缩略索引"></div>
      </section>
    `;

    const q = (sel) => bodyEl.querySelector(sel);
    const biStage = q('[data-bi-stage]');
    const biPanWrap = q('[data-bi-pan-wrap]');
    const biImg = q('[data-bi-img]');
    const biEmpty = q('[data-bi-empty]');
    const biFile = q('[data-bi-file]');
    const biPickBtn = q('[data-bi-pick]');
    const biPctEl = q('[data-bi-pct]');
    const biHudId = q('[data-bi-hud-id]');
    const biHudXy = q('[data-bi-hud-xy]');
    const biCaption = q('[data-bi-caption]');
    const biRawLink = q('[data-bi-raw]');
    const biStrip = q('[data-bi-strip]');
    const biLensBtns = [...bodyEl.querySelectorAll('[data-bi-lens]')];
    const biZoomBtns = [...bodyEl.querySelectorAll('[data-bi-zoom]')];
    const biRotBtn = q('[data-bi-rot]');
    const biFlipBtn = q('[data-bi-flip]');
    const biReticleBtn = q('[data-bi-reticle]');
    const biFilterBtns = [...bodyEl.querySelectorAll('[data-bi-filter]')];

    function applyTransform() {
      if (!biImg) return;
      const sx = imgFlipH ? -imgZoom : imgZoom;
      biImg.style.transform = `translate(${imgPanX}px, ${imgPanY}px) scale(${sx}, ${imgZoom}) rotate(${imgRotate}deg)`;
      const pct = Math.round(imgZoom * 100);
      if (biPctEl) biPctEl.textContent = `${pct}%`;
      biLensBtns.forEach((b) => {
        const m = b.dataset.biLens;
        const on = (m === 'fit' && imgZoom === 1 && imgPanX === 0 && imgPanY === 0)
          || (m === '1' && Math.abs(imgZoom - 1.25) < 0.05)
          || (m === '2' && Math.abs(imgZoom - 2) < 0.05);
        b.setAttribute('aria-pressed', String(on));
      });
      if (biHudId) {
        const dims = imgNatural.w && imgNatural.h ? `${imgNatural.w}×${imgNatural.h}` : 'FRAME';
        biHudId.textContent = curUrl ? `${dims} · ${pct}% · ${imgRotate}°` : 'OPTIC · STANDBY';
      }
    }

    function render() {
      cardEntry.setTitle(curTitle || '光学影像台', curCaption);
      if (!curUrl) {
        if (biImg) { biImg.hidden = true; biImg.removeAttribute('src'); }
        if (biEmpty) biEmpty.hidden = false;
        if (biCaption) biCaption.textContent = '未载入影像帧';
        if (biRawLink) biRawLink.hidden = true;
      } else {
        if (biEmpty) biEmpty.hidden = true;
        if (biImg) {
          if (biImg.getAttribute('src') !== curUrl) {
            imgNatural = { w: 0, h: 0 };
            biImg.src = curUrl;
          }
          biImg.alt = curTitle;
          biImg.hidden = false;
        }
        if (biCaption) biCaption.textContent = [curTitle, curCaption].filter(Boolean).join(' — ');
        if (biRawLink) { biRawLink.href = curUrl; biRawLink.hidden = false; }
      }
      if (biStrip) {
        biStrip.hidden = imageGallery.length <= 1;
        if (!biStrip.hidden) {
          biStrip.innerHTML = imageGallery.map((im, i) => (
            `<button type="button" class="we2-bi-thumb" data-bi-idx="${i}" aria-current="${im.url === curUrl ? 'true' : 'false'}" title="${escapeHtml(im.title)}">`
            + `<img src="${escapeHtml(im.url)}" alt="" loading="lazy" referrerpolicy="no-referrer"><span>${String(i + 1).padStart(2, '0')}</span></button>`
          )).join('');
          biStrip.querySelectorAll('[data-bi-idx]').forEach((b) => {
            b.addEventListener('click', () => {
              const target = imageGallery[Number(b.dataset.biIdx)];
              if (!target) return;
              curUrl = target.url;
              curTitle = target.title;
              curCaption = target.caption;
              imgZoom = 1; imgRotate = 0; imgFlipH = false; imgPanX = 0; imgPanY = 0;
              render();
            });
          });
        }
      }
      applyTransform();
    }

    biImg?.addEventListener('load', () => {
      imgNatural = { w: biImg.naturalWidth || 0, h: biImg.naturalHeight || 0 };
      applyTransform();
    });
    biPickBtn?.addEventListener('click', () => biFile?.click());
    biFile?.addEventListener('change', () => {
      const f = biFile.files?.[0];
      if (f) void ingestLocalFile(f);
      biFile.value = '';
    });
    biLensBtns.forEach((b) => b.addEventListener('click', () => {
      imgPanX = 0; imgPanY = 0;
      imgZoom = b.dataset.biLens === '2' ? 2 : b.dataset.biLens === '1' ? 1.25 : 1;
      applyTransform();
    }));
    biZoomBtns.forEach((b) => b.addEventListener('click', () => {
      imgZoom = Math.min(4, Math.max(0.5, +(imgZoom + Number(b.dataset.biZoom)).toFixed(2)));
      applyTransform();
    }));
    biRotBtn?.addEventListener('click', () => { imgRotate = (imgRotate + 90) % 360; applyTransform(); });
    biFlipBtn?.addEventListener('click', () => { imgFlipH = !imgFlipH; biFlipBtn.setAttribute('aria-pressed', String(imgFlipH)); applyTransform(); });
    biReticleBtn?.addEventListener('click', () => {
      imgReticle = !imgReticle;
      biReticleBtn.setAttribute('aria-pressed', String(imgReticle));
      if (biStage) biStage.dataset.reticle = String(imgReticle);
    });
    biFilterBtns.forEach((b) => b.addEventListener('click', () => {
      imgFilter = b.dataset.biFilter || 'raw';
      biFilterBtns.forEach((x) => x.setAttribute('aria-pressed', String(x.dataset.biFilter === imgFilter)));
      if (biStage) biStage.dataset.filter = imgFilter;
    }));

    if (biPanWrap) {
      let panDrag = null;
      biPanWrap.addEventListener('pointerdown', (ev) => {
        if (!curUrl) return;
        panDrag = { x: ev.clientX, y: ev.clientY, px: imgPanX, py: imgPanY };
        biPanWrap.setPointerCapture?.(ev.pointerId);
      });
      biPanWrap.addEventListener('pointermove', (ev) => {
        const rect = biPanWrap.getBoundingClientRect();
        if (biHudXy && rect.width > 0 && rect.height > 0) {
          const nx = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
          const ny = Math.max(0, Math.min(1, (ev.clientY - rect.top) / rect.height));
          const px = imgNatural.w ? Math.round(nx * imgNatural.w) : Math.round(nx * 1000);
          const py = imgNatural.h ? Math.round(ny * imgNatural.h) : Math.round(ny * 1000);
          biHudXy.textContent = `X:${String(px).padStart(4, '0')} Y:${String(py).padStart(4, '0')}`;
        }
        if (!panDrag) return;
        imgPanX = panDrag.px + (ev.clientX - panDrag.x);
        imgPanY = panDrag.py + (ev.clientY - panDrag.y);
        applyTransform();
      });
      const endPan = () => { panDrag = null; };
      biPanWrap.addEventListener('pointerup', endPan);
      biPanWrap.addEventListener('pointercancel', endPan);
      biPanWrap.addEventListener('wheel', (ev) => {
        if (!curUrl) return;
        ev.preventDefault();
        imgZoom = Math.min(4, Math.max(0.5, +(imgZoom + (ev.deltaY < 0 ? 0.18 : -0.18)).toFixed(2)));
        applyTransform();
      }, { passive: false });
    }

    render();
    return {
      update(nextItem) {
        if (nextItem?.url || nextItem?.src) {
          curUrl = safeUrl(nextItem.url || nextItem.src) || curUrl;
          curTitle = String(nextItem.title || nextItem.alt || curTitle);
          curCaption = String(nextItem.caption ?? curCaption);
        }
        render();
      },
      destroy() {},
    };
  }

  /* ═══════════════════════════════════════════════════════════════════════
   * 03. FLOATING ARCHIVAL PAPER / DARK DOSSIER CARD BODY (Multi-Instance)
   * ═══════════════════════════════════════════════════════════════════════ */
  function buildDossierCardMount(bodyEl, cardEntry, initialDoc) {
    let doc = { ...initialDoc };
    let surface = (doc.kind === 'forecast' || doc.kind === 'weather' || doc.kind === 'status' || doc.kind === 'local_overview') ? 'dark' : 'paper';
    let fontScale = 1;

    bodyEl.innerHTML = `
      <section class="we2-bay__pane we2-bay-doc">
        <div class="we2-bd-toolbar">
          <div class="we2-keys" data-joined role="group" aria-label="档案纸面切换">
            <button type="button" class="we2-key we2-moss-key-xs" data-bd-surface="paper" aria-pressed="${String(surface === 'paper')}">档案纸</button>
            <button type="button" class="we2-key we2-moss-key-xs" data-bd-surface="dark" aria-pressed="${String(surface === 'dark')}">暗底</button>
          </div>
          <div class="we2-keys" data-joined>
            <button type="button" class="we2-key we2-moss-key-xs" data-bd-font="-1">A−</button>
            <button type="button" class="we2-key we2-moss-key-xs" data-bd-font="1">A+</button>
          </div>
          <div class="we2-keys" data-joined>
            <button type="button" class="we2-key we2-moss-key-xs" data-bd-copy>复制</button>
            <button type="button" class="we2-key we2-moss-key-xs" data-bd-export>导出 .md</button>
            <a class="we2-key we2-moss-key-xs" data-bd-ext href="#" target="_blank" rel="noopener noreferrer" hidden>外部</a>
          </div>
        </div>
        <div class="we2-bd-viewport we2-moss-scroll" data-bd-viewport data-surface="${surface}">
          <article class="we2-bd-sheet" data-bd-sheet></article>
        </div>
      </section>
    `;

    const q = (sel) => bodyEl.querySelector(sel);
    const bdSurfaceBtns = [...bodyEl.querySelectorAll('[data-bd-surface]')];
    const bdFontBtns = [...bodyEl.querySelectorAll('[data-bd-font]')];
    const bdCopyBtn = q('[data-bd-copy]');
    const bdExportBtn = q('[data-bd-export]');
    const bdExtLink = q('[data-bd-ext]');
    const bdViewport = q('[data-bd-viewport]');
    const bdSheet = q('[data-bd-sheet]');

    function render() {
      cardEntry.setTitle(doc.title || '图文档案', doc.subtitle || '');
      if (bdViewport) bdViewport.dataset.surface = surface;
      bdSurfaceBtns.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.bdSurface === surface)));
      if (bdSheet) bdSheet.style.setProperty('--bd-scale', String(fontScale));

      const extUrl = safeUrl(doc.url);
      if (bdExtLink) {
        bdExtLink.hidden = !extUrl;
        if (extUrl) bdExtLink.href = extUrl;
      }

      const fmt = String(doc.format || doc.kind || 'ARCHIVE').toUpperCase();
      const stamp = `UEG · BSC-IQC · ${fmt}`;
      let bodyHtml = '';

      if (fmt === 'PDF' && extUrl) {
        bodyHtml = `<iframe class="we2-bd-pdf" src="${escapeHtml(extUrl)}" title="${escapeHtml(doc.title)}"></iframe>`;
      } else if (doc.kind === 'forecast' || doc.kind === 'weather') {
        const w = doc.weather || {};
        const cur = w.current || {};
        const days = Array.isArray(w.days) ? w.days : (Array.isArray(w.forecast) ? w.forecast : (Array.isArray(w.daily) ? w.daily : []));
        const city = cur.station_name || w.city || doc.title || '气象遥测';
        const rawTemp = cur.temperature ?? w.temperature_c ?? w.temperature;
        const fallbackLo = w.temperature_min ?? w.temp_low ?? days[0]?.temperature_min ?? days[0]?.temp_low;
        const fallbackHi = w.temperature_max ?? w.temp_high ?? days[0]?.temperature_max ?? days[0]?.temp_high;
        const subRangeMatch = String(doc.subtitle || '').match(/(-?\d+(?:\.\d+)?°C?\s*[~–-]\s*-?\d+(?:\.\d+)?°C)/);
        const curTemp = rawTemp != null && Number.isFinite(Number(rawTemp))
          ? `${Number(rawTemp).toFixed(1)}°C`
          : (fallbackLo != null && fallbackHi != null
            ? `${Number(fallbackLo).toFixed(1)}° ~ ${Number(fallbackHi).toFixed(1)}°C`
            : (subRangeMatch ? subRangeMatch[1] : '--'));
        const curCond = wmoCondition(cur.code ?? w.code, cur.condition ?? w.condition, false);
        const curPop = cur.precipitation_probability ?? w.precipitation_probability;
        const curWind = [cur.wind_dir, cur.wind_power].filter(Boolean).join(' ')
          || (Number.isFinite(Number(cur.wind_speed ?? w.wind_speed)) ? `${Number(cur.wind_speed ?? w.wind_speed).toFixed(1)} km/h` : '--');
        const coords = formatCoord(w.latitude, w.longitude);
        bodyHtml = `
          <div class="we2-bd-kpi-strip">
            <div><small>观测站 SITE</small><strong>${escapeHtml(city)}</strong></div>
            <div><small>实况 TEMP</small><strong>${escapeHtml(curTemp)}</strong></div>
            <div><small>天气 COND</small><strong>${weatherIconSvg(cur.code ?? w.code, curCond, 16)} ${escapeHtml(curCond)}</strong></div>
            <div><small>风场 / 降水</small><strong>${escapeHtml(curWind)}${curPop != null ? ` · ${Math.round(Number(curPop))}%` : ''}</strong></div>
          </div>
          ${coords !== '--' ? `<p class="we2-bd-note">坐标 ${escapeHtml(coords)} · 气象源 ${escapeHtml(w.authority || w.source || 'Open-Meteo')}</p>` : ''}
          <div class="we2-bd-weather-grid">
            ${days.map((d) => {
              const lo = d.temperature_min ?? d.temp_low;
              const hi = d.temperature_max ?? d.temp_high;
              const dCond = wmoCondition(d.code, d.condition || d.text, false);
              const dPop = d.precipitation_probability;
              const range = lo != null && hi != null ? `${Math.round(Number(lo))}° ~ ${Math.round(Number(hi))}°C` : (d.temp || '--');
              return `<div class="we2-bd-wday"><strong>${escapeHtml(d.date || d.day || '--')}</strong><em>${escapeHtml(range)}</em><span>${weatherIconSvg(d.code, dCond, 15)} ${escapeHtml(dCond)}${dPop != null ? ` · ${Math.round(Number(dPop))}%` : ''}</span></div>`;
            }).join('') || `<p class="we2-bd-note">${escapeHtml(doc.content || '暂无多日预报明细。')}</p>`}
          </div>`;
      } else if (doc.kind === 'status' || doc.kind === 'local_overview') {
        const rows = Array.isArray(doc.items) ? doc.items : [];
        bodyHtml = rows.length
          ? `<table class="we2-bd-table"><thead><tr><th>测项 ITEM</th><th>遥测读数 VALUE</th></tr></thead><tbody>${rows.map((r) => {
              const [k, v] = Array.isArray(r) ? r : [r.label || r.kind || r.name || 'SYS', r.reply ?? r.value ?? r.detail ?? ''];
              return `<tr><td>${escapeHtml(String(k))}</td><td>${escapeHtml(typeof v === 'object' ? JSON.stringify(v) : String(v))}</td></tr>`;
            }).join('')}</tbody></table>`
          : `<pre class="we2-bd-pre">${escapeHtml(doc.content || '')}</pre>`;
      } else if (Array.isArray(doc.slides) && doc.slides.length) {
        const sIdx = Math.min(Math.max(0, doc.slideIdx || 0), doc.slides.length - 1);
        const slide = doc.slides[sIdx];
        const slideImg = safeUrl(slide?.src || slide?.url);
        bodyHtml = `
          ${slideImg ? `<figure class="we2-bd-figure"><img src="${escapeHtml(slideImg)}" data-bd-open-img alt="${escapeHtml(slide.caption || doc.title)}">${slide.caption ? `<figcaption>${escapeHtml(slide.caption)}</figcaption>` : ''}</figure>` : ''}
          ${doc.slides.length > 1 ? `<div class="we2-bd-pager"><button type="button" class="we2-key we2-moss-key-xs" data-bd-slide="-1" ${sIdx <= 0 ? 'disabled' : ''}>‹ 上一页</button><span class="we2-num">${String(sIdx + 1).padStart(2, '0')} / ${String(doc.slides.length).padStart(2, '0')}</span><button type="button" class="we2-key we2-moss-key-xs" data-bd-slide="1" ${sIdx >= doc.slides.length - 1 ? 'disabled' : ''}>下一页 ›</button></div>` : ''}
          ${doc.content ? `<div class="we2-bd-prose">${renderMarkdown(doc.content)}</div>` : ''}`;
      } else if (Array.isArray(doc.blocks) && doc.blocks.length) {
        bodyHtml = `<div class="we2-bd-prose">${doc.blocks.map((b) => {
          if (b.kind === 'heading') return `<h3>${escapeHtml(b.text || '')}</h3>`;
          if (b.kind === 'image' && safeUrl(b.url || b.src)) {
            return `<figure class="we2-bd-figure"><img src="${escapeHtml(safeUrl(b.url || b.src))}" data-bd-open-img alt="${escapeHtml(b.caption || '')}">${b.caption ? `<figcaption>${escapeHtml(b.caption)}</figcaption>` : ''}</figure>`;
          }
          if (b.kind === 'table' && Array.isArray(b.rows)) {
            return `<table class="we2-bd-table"><tbody>${b.rows.map((r) => `<tr>${r.map((c) => `<td>${escapeHtml(String(c))}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
          }
          return `<p>${escapeHtml(b.text || '')}</p>`;
        }).join('')}</div>`;
      } else {
        const figs = Array.isArray(doc.images) && doc.images.length
          ? `<div class="we2-bd-fig-row">${doc.images.map((im) => {
              const u = safeUrl(typeof im === 'string' ? im : (im?.url || im?.src));
              if (!u) return '';
              const cap = typeof im === 'object' ? (im.title || im.caption || '') : '';
              return `<figure class="we2-bd-figure"><img src="${escapeHtml(u)}" data-bd-open-img alt="${escapeHtml(cap)}">${cap ? `<figcaption>${escapeHtml(cap)}</figcaption>` : ''}</figure>`;
            }).join('')}</div>`
          : '';
        bodyHtml = `${figs}<div class="we2-bd-prose">${renderMarkdown(String(doc.content || '（空文档）'))}</div>`;
      }

      bdSheet.innerHTML = `
        <header class="we2-bd-sheet__head">
          <div class="we2-bd-sheet__meta">
            <span class="we2-bd-stamp">${escapeHtml(stamp)}</span>
            <span class="we2-bd-ts">${escapeHtml(doc.createdAt || '')}</span>
          </div>
          <h2 class="we2-bd-sheet__title">${escapeHtml(doc.title || '图文档案')}</h2>
          ${doc.subtitle ? `<p class="we2-bd-sheet__sub">${escapeHtml(doc.subtitle)}</p>` : ''}
        </header>
        <div class="we2-bd-sheet__body">${bodyHtml}</div>
      `;

      bdSheet.querySelectorAll('[data-bd-slide]').forEach((btn) => {
        btn.addEventListener('click', () => {
          doc.slideIdx = Math.min(doc.slides.length - 1, Math.max(0, (doc.slideIdx || 0) + Number(btn.dataset.bdSlide)));
          render();
        });
      });
      bdSheet.querySelectorAll('img').forEach((imgEl) => {
        imgEl.classList.add('we2-bd-clickable-img');
        imgEl.title = '点击另弹独立光学影像卡放大复核';
        imgEl.addEventListener('click', () => {
          openImage({ url: imgEl.getAttribute('src'), title: imgEl.alt || doc.title, caption: `摘自图文档案：${doc.title}` }, { auto: false });
        });
      });
    }

    bdSurfaceBtns.forEach((b) => b.addEventListener('click', () => {
      surface = b.dataset.bdSurface === 'dark' ? 'dark' : 'paper';
      render();
    }));
    bdFontBtns.forEach((b) => b.addEventListener('click', () => {
      fontScale = Math.min(1.3, Math.max(0.85, +(fontScale + Number(b.dataset.bdFont) * 0.08).toFixed(2)));
      render();
    }));
    bdCopyBtn?.addEventListener('click', async () => {
      const txt = doc.content || bdSheet?.innerText || '';
      if (!txt) return;
      const ok = await copyText(txt);
      onToast?.(ok ? '已复制图文档案全文。' : '复制失败', ok ? 'ok' : 'alert');
    });
    bdExportBtn?.addEventListener('click', () => {
      const md = `# ${doc.title || '图文档案'}\n\n${doc.content || bdSheet?.innerText || ''}`;
      const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `${String(doc.title || 'moss-dossier').replace(/[\\/:*?"<>|]+/g, '_')}.md`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1500);
      onToast?.('已导出 Markdown 档案。', 'ok');
    });

    render();
    return {
      update(nextDoc) {
        if (nextDoc) doc = { ...doc, ...nextDoc };
        render();
      },
      destroy() {},
    };
  }

  /* ═══════════════════════════════════════════════════════════════════════
   * 04. FLOATING 3D ENGINEERING WIREFRAME CARD BODY (Multi-Instance!)
   * ═══════════════════════════════════════════════════════════════════════ */
  function buildWireframeCardMount(bodyEl, cardEntry, initialEntry, { autoAnimate = true } = {}) {
    let wireInstance = null;
    let wireModelObj = null;
    let wireCurrentEntry = null;
    let wireSelectedPart = null;
    let wireUserOperate = true;
    let wireUserSpin = true;
    let wireScanOn = false;
    let wireExplodeVal = 0;
    let wirePendingSpin = false;
    let wireErrorMsg = '';
    let cardDestroyed = false;

    bodyEl.innerHTML = `
      <section class="we2-bay__pane we2-bay-wire we2-moss-scroll">
        <div class="we2-bw-main-col">
          <div class="we2-bw-toolbar">
            <div class="we2-keys" data-joined role="group" aria-label="Wireframe motion controls">
              <button type="button" class="we2-key we2-moss-key-xs" data-bw-replay data-i18n="bay.wire.replay">重播生长</button>
              <button type="button" class="we2-key we2-moss-key-xs" data-bw-operate data-i18n="bay.wire.operate" aria-pressed="true">机械运转</button>
              <button type="button" class="we2-key we2-moss-key-xs" data-bw-spin data-i18n="bay.wire.spin" aria-pressed="true">旋转</button>
            </div>
            <div class="we2-keys" data-joined role="group" aria-label="Wireframe inspection tools">
              <button type="button" class="we2-key we2-moss-key-xs" data-bw-scan data-i18n="bay.wire.scan" aria-pressed="false">剖扫</button>
              <button type="button" class="we2-key we2-moss-key-xs" data-bw-explode data-i18n="bay.wire.explode" aria-pressed="false">爆炸分解</button>
              <button type="button" class="we2-key we2-moss-key-xs" data-bw-reset data-i18n="bay.wire.reset">复位</button>
            </div>
          </div>

          <div class="we2-bw-sliders">
            <label class="we2-bw-slider-row">
              <span class="we2-label">SCAN</span>
              <input type="range" min="0" max="100" value="0" data-bw-scan-range aria-label="Scan cut position">
              <span class="we2-num" data-bw-scan-pct>0%</span>
            </label>
            <label class="we2-bw-slider-row">
              <span class="we2-label">EXPLODE</span>
              <input type="range" min="0" max="100" value="0" data-bw-explode-range aria-label="Explode factor">
              <span class="we2-num" data-bw-explode-pct>0%</span>
            </label>
          </div>

          <div class="we2-bw-stage we2-field we2-corners" data-bw-stage>
            <div class="we2-bw-hud-top">
              <span class="we2-tag" data-bw-status data-state="idle">STANDBY</span>
              <span class="we2-bw-drive-tag" data-bw-drive-tag>WE2 · 3D WIRE</span>
            </div>
            <canvas class="we2-bw-canvas" data-bw-canvas aria-label="3D Engineering Wireframe Stage"></canvas>
            <div class="we2-bw-build-bar" data-bw-build-bar hidden>
              <i class="we2-bw-build-bar__fill" data-bw-build-fill></i>
            </div>
            <div class="we2-bw-fallback" data-bw-fallback hidden>
              <span class="we2-code-badge" data-tone="signal">WIREFRAME · ARCHIVE FALLBACK</span>
              <h3 data-bw-fallback-title>工程档案文字视图</h3>
              <p class="we2-bw-fallback__msg" data-bw-fallback-msg></p>
              <p class="we2-bw-fallback__note" data-bw-fallback-note></p>
            </div>
            <div class="we2-bw-hud-bot">
              <span data-i18n="bay.wire.hint">拖拽旋转 · 滚轮缩放 · 点选部件</span>
              <span class="we2-bw-part-hud" data-bw-part-hud>—</span>
            </div>
          </div>
        </div>

        <div class="we2-bw-side-col">
          <div class="we2-bw-info we2-corners">
            <div class="we2-bw-info__meta">
              <span class="we2-tag" data-bw-badge data-state="idle">CATALOGUE</span>
              <span class="we2-bw-film" data-bw-film>WE2</span>
              <span class="we2-code-badge" data-tone="ueg" data-bw-score hidden>SAG</span>
            </div>
            <h3 class="we2-bw-info__title" data-bw-title>3D 工程线框</h3>
            <p class="we2-bw-info__en" data-bw-en></p>
            <p class="we2-bw-info__note" data-bw-note></p>
            <div class="we2-bw-part-detail" data-bw-part-detail hidden></div>
          </div>

          <details class="we2-bw-fold" open>
            <summary class="we2-bw-fold__sum"><span>部件拆解 PARTS</span><span class="we2-num" data-bw-parts-count>0</span></summary>
            <div class="we2-bw-parts" data-bw-parts></div>
          </details>

          <details class="we2-bw-fold">
            <summary class="we2-bw-fold__sum"><span>12 套工程线框目录（点击另弹新卡）</span><span class="we2-num" data-bw-cat-count>12</span></summary>
            <div class="we2-bw-catalogue" data-bw-catalogue></div>
          </details>
        </div>
      </section>
    `;
    applyLocale(bodyEl);

    const q = (sel) => bodyEl.querySelector(sel);
    const bwReplayBtn = q('[data-bw-replay]');
    const bwOperateBtn = q('[data-bw-operate]');
    const bwSpinBtn = q('[data-bw-spin]');
    const bwScanBtn = q('[data-bw-scan]');
    const bwExplodeBtn = q('[data-bw-explode]');
    const bwResetBtn = q('[data-bw-reset]');
    const bwScanRange = q('[data-bw-scan-range]');
    const bwScanPctEl = q('[data-bw-scan-pct]');
    const bwExplodeRange = q('[data-bw-explode-range]');
    const bwExplodePctEl = q('[data-bw-explode-pct]');
    const bwStatusEl = q('[data-bw-status]');
    const bwDriveTagEl = q('[data-bw-drive-tag]');
    const bwCanvas = q('[data-bw-canvas]');
    const bwBuildBar = q('[data-bw-build-bar]');
    const bwBuildFill = q('[data-bw-build-fill]');
    const bwFallbackEl = q('[data-bw-fallback]');
    const bwFallbackTitleEl = q('[data-bw-fallback-title]');
    const bwFallbackMsgEl = q('[data-bw-fallback-msg]');
    const bwFallbackNoteEl = q('[data-bw-fallback-note]');
    const bwPartHudEl = q('[data-bw-part-hud]');
    const bwBadgeEl = q('[data-bw-badge]');
    const bwFilmEl = q('[data-bw-film]');
    const bwScoreEl = q('[data-bw-score]');
    const bwTitleEl = q('[data-bw-title]');
    const bwEnEl = q('[data-bw-en]');
    const bwNoteEl = q('[data-bw-note]');
    const bwPartDetailEl = q('[data-bw-part-detail]');
    const bwPartsCountEl = q('[data-bw-parts-count]');
    const bwPartsEl = q('[data-bw-parts]');
    const bwCatCountEl = q('[data-bw-cat-count]');
    const bwCatalogueEl = q('[data-bw-catalogue]');

    function syncControls() {
      const hasModel = Boolean(wireInstance && !wireErrorMsg);
      const restricted = isMotionRestricted();
      const prog = wireInstance ? wireInstance.progress : 1;
      const building = hasModel && prog < 1 && !restricted;

      if (bwOperateBtn) {
        bwOperateBtn.disabled = !hasModel || !wireInstance?._hasDrive;
        bwOperateBtn.setAttribute('aria-pressed', String(wireUserOperate && Boolean(wireInstance?._hasDrive)));
      }
      if (bwSpinBtn) {
        bwSpinBtn.disabled = !hasModel;
        bwSpinBtn.setAttribute('aria-pressed', String(wireUserSpin));
      }
      if (bwScanBtn) {
        bwScanBtn.disabled = !hasModel;
        bwScanBtn.setAttribute('aria-pressed', String(wireScanOn));
      }
      if (bwExplodeBtn) {
        bwExplodeBtn.disabled = !hasModel;
        bwExplodeBtn.setAttribute('aria-pressed', String(wireExplodeVal > 0));
      }
      if (bwReplayBtn) bwReplayBtn.disabled = !hasModel;
      if (bwResetBtn) bwResetBtn.disabled = !hasModel;

      const expPct = Math.round(wireExplodeVal * 100);
      if (bwExplodeRange) {
        bwExplodeRange.disabled = !hasModel;
        if (document.activeElement !== bwExplodeRange) bwExplodeRange.value = String(expPct);
      }
      if (bwExplodePctEl) bwExplodePctEl.textContent = `${expPct}%`;

      const scanPct = Math.round((wireInstance?.inspection?.mode === 'scan' ? (wireInstance.inspection.progress || 0) : 0) * 100);
      if (bwScanRange) {
        bwScanRange.disabled = !hasModel;
        if (document.activeElement !== bwScanRange) bwScanRange.value = String(scanPct);
      }
      if (bwScanPctEl) bwScanPctEl.textContent = `${scanPct}%`;

      if (bwBuildBar && bwBuildFill) {
        bwBuildBar.hidden = !building;
        bwBuildFill.style.width = `${Math.round(prog * 100)}%`;
      }
      if (bwStatusEl) {
        if (wireErrorMsg) { bwStatusEl.textContent = 'DEGRADED'; bwStatusEl.dataset.state = 'warn'; }
        else if (!hasModel) { bwStatusEl.textContent = 'STANDBY'; bwStatusEl.dataset.state = 'idle'; }
        else if (restricted) { bwStatusEl.textContent = 'FROZEN'; bwStatusEl.dataset.state = 'warn'; }
        else if (building) { bwStatusEl.textContent = `BUILD ${Math.round(prog * 100)}%`; bwStatusEl.dataset.state = 'live'; }
        else if (wireScanOn) { bwStatusEl.textContent = 'SCAN'; bwStatusEl.dataset.state = 'live'; }
        else if (wireExplodeVal > 0) { bwStatusEl.textContent = 'EXPLODE'; bwStatusEl.dataset.state = 'live'; }
        else if (wireUserOperate && wireInstance?.operating) { bwStatusEl.textContent = 'OPERATING'; bwStatusEl.dataset.state = 'ok'; }
        else { bwStatusEl.textContent = 'READY'; bwStatusEl.dataset.state = 'ok'; }
      }
    }

    function getParts() {
      if (Array.isArray(wireModelObj?.parts) && wireModelObj.parts.length) return wireModelObj.parts;
      if (Array.isArray(wireCurrentEntry?.parts)) return wireCurrentEntry.parts;
      return [];
    }

    function renderPartSelection() {
      const parts = getParts();
      const sel = wireSelectedPart ? parts.find((p) => p.id === wireSelectedPart) : null;
      if (bwPartHudEl) {
        bwPartHudEl.textContent = sel
          ? `${sel.zh || sel.id}${sel.en ? ` · ${sel.en}` : ''}`
          : (wireCurrentEntry?.zh || '未选中部件');
      }
      if (bwPartDetailEl) {
        if (sel) {
          const edgeInfo = Number.isFinite(Number(sel.edges)) ? ` · ${sel.edges} EDGES` : '';
          bwPartDetailEl.hidden = false;
          bwPartDetailEl.innerHTML = `<span class="we2-code-badge" data-tone="focus">PART</span><strong>${escapeHtml(sel.zh || sel.id)}</strong><span>${escapeHtml((sel.en || sel.id) + edgeInfo)}</span>`;
        } else {
          bwPartDetailEl.hidden = true;
          bwPartDetailEl.replaceChildren();
        }
      }
      bwPartsEl?.querySelectorAll('[data-bw-part]').forEach((btn) => {
        btn.setAttribute('aria-pressed', String(btn.dataset.bwPart === wireSelectedPart));
      });
    }

    function handlePartSelect(partId) {
      wireSelectedPart = partId || null;
      wireInstance?.select?.(wireSelectedPart);
      renderPartSelection();
    }

    function renderParts() {
      const parts = getParts();
      if (bwPartsCountEl) bwPartsCountEl.textContent = `${parts.length} PARTS`;
      if (!bwPartsEl) return;
      if (!parts.length) {
        bwPartsEl.innerHTML = '<div class="we2-bw-empty-note">当前模型暂无可拆解部件清单。</div>';
        return;
      }
      bwPartsEl.innerHTML = parts.map((p) => {
        const pid = String(p.id || '');
        const edgesTxt = Number.isFinite(Number(p.edges)) ? `${p.edges}E` : '';
        return `<button type="button" class="we2-bw-part-btn" data-bw-part="${escapeHtml(pid)}" aria-pressed="${String(pid === wireSelectedPart)}">`
          + `<span class="we2-bw-part-btn__zh">${escapeHtml(p.zh || pid)}</span>`
          + `<span class="we2-bw-part-btn__en">${escapeHtml(p.en || '')}${edgesTxt ? ` · ${edgesTxt}` : ''}</span></button>`;
      }).join('');
      bwPartsEl.querySelectorAll('[data-bw-part]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const pid = btn.dataset.bwPart;
          handlePartSelect(wireSelectedPart === pid ? null : pid);
        });
      });
      renderPartSelection();
    }

    function renderCatalogue() {
      if (!bwCatalogueEl) return;
      const hitMap = new Map(wireTurnHits.map((w) => [String(w?.id || ''), w]));
      if (bwCatCountEl) bwCatCountEl.textContent = hitMap.size ? `${hitMap.size} HIT / ${catalogue.length}` : `${catalogue.length}`;
      const curId = wireCurrentEntry?.id || '';
      bwCatalogueEl.innerHTML = catalogue.map((item, idx) => {
        const hit = hitMap.get(item.id);
        const isCur = item.id === curId;
        return `<button type="button" class="we2-bw-cat-row" data-bw-cat-id="${escapeHtml(item.id)}" aria-pressed="${String(isCur)}">`
          + `<span class="we2-bw-cat-row__idx">${String(idx + 1).padStart(2, '0')}</span>`
          + `<span class="we2-bw-cat-row__main"><strong>${escapeHtml(item.zh)}</strong><small>${escapeHtml(item.en)} · ${escapeHtml(item.film || 'WE2')}</small></span>`
          + (hit ? '<span class="we2-tag" data-state="live">HIT</span>' : `<span class="we2-bw-cat-row__order">${escapeHtml(String(item.buildOrder || 'y').toUpperCase())}</span>`)
          + `</button>`;
      }).join('');
      bwCatalogueEl.querySelectorAll('[data-bw-cat-id]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const cid = btn.dataset.bwCatId;
          const hit = hitMap.get(cid);
          const cat = catalogue.find((c) => c.id === cid);
          if (cat || hit) {
            // Spawns a sibling concurrent 3D wireframe floating card (or focuses it if already open)!
            openWireframe(hit ? { ...cat, ...hit } : cat, { list: wireTurnHits, autoAnimate: true, auto: false });
          }
        });
      });
    }

    function renderMeta() {
      const entry = wireCurrentEntry || {};
      const hitMap = new Map(wireTurnHits.map((w) => [String(w?.id || ''), w]));
      const isHit = Boolean(entry.id && (hitMap.has(entry.id) || entry.score != null || entry.hit_title));
      const zhTitle = getLocale() === 'en' ? (entry.en || entry.zh || entry.id || '3D Wireframe') : (entry.zh || entry.id || '3D 工程线框');
      cardEntry.setTitle(zhTitle, entry.en || entry.film || 'WE2 · 3D WIRE');

      if (bwBadgeEl) {
        bwBadgeEl.textContent = wireErrorMsg ? 'ARCHIVE FALLBACK' : isHit ? 'SAG HIT' : 'CATALOGUE';
        bwBadgeEl.dataset.state = wireErrorMsg ? 'warn' : isHit ? 'live' : 'idle';
      }
      if (bwFilmEl) bwFilmEl.textContent = entry.film || 'WE2 · WIRE';
      if (bwScoreEl) {
        const sc = Number(entry.score);
        if (Number.isFinite(sc) && sc > 0) {
          bwScoreEl.hidden = false;
          bwScoreEl.textContent = `SAG ${sc <= 1 ? `${Math.round(sc * 100)}%` : sc.toFixed(2)}`;
        } else {
          bwScoreEl.hidden = true;
        }
      }
      if (bwTitleEl) bwTitleEl.textContent = zhTitle;
      if (bwEnEl) bwEnEl.textContent = entry.en || (entry.hit_title ? `SAG: ${entry.hit_title}` : 'Engineering CAD Wireframe');
      if (bwNoteEl) {
        const notes = [entry.note, wireModelObj?.study?.note].filter((s, i, a) => s && a.indexOf(s) === i);
        bwNoteEl.textContent = notes.join(' ') || localized('拖拽旋转 · 滚轮缩放 · 剖扫截面 · 爆炸分解', 'Drag to orbit, wheel to zoom, scan or explode parts.');
      }
      if (bwDriveTagEl) bwDriveTagEl.textContent = wireModelObj?.study?.drive || entry.film || 'WE2 · 3D WIRE';
      if (bwFallbackEl && bwCanvas) {
        bwCanvas.hidden = Boolean(wireErrorMsg);
        bwFallbackEl.hidden = !wireErrorMsg;
        if (wireErrorMsg) {
          if (bwFallbackTitleEl) bwFallbackTitleEl.textContent = entry.zh || entry.id || '工程档案';
          if (bwFallbackMsgEl) bwFallbackMsgEl.textContent = wireErrorMsg;
          if (bwFallbackNoteEl) bwFallbackNoteEl.textContent = entry.note || '';
        }
      }
    }

    function onWireRenderFrame() {
      if (!wireInstance || cardDestroyed || destroyed) return;
      if (wirePendingSpin && wireInstance.progress >= 1) {
        wirePendingSpin = false;
        if (!isMotionRestricted()) {
          wireInstance.setOperating(wireUserOperate);
          wireInstance.setSpin(wireUserSpin);
        }
      }
      syncControls();
    }

    function loadModel(entryOrId, wantAnim = true) {
      const raw = typeof entryOrId === 'string' ? { id: entryOrId } : (entryOrId && typeof entryOrId === 'object' ? entryOrId : {});
      const id = String(raw.id || '').trim();
      const cat = catalogue.find((c) => c.id === id) || null;
      wireCurrentEntry = { ...(cat || {}), ...raw, id };
      wireSelectedPart = null;
      wireScanOn = false;
      wireExplodeVal = 0;
      wireErrorMsg = '';

      const factory = id && Object.prototype.hasOwnProperty.call(models, id) ? models[id] : null;
      if (!factory || !bwCanvas) {
        wireInstance?.destroy?.();
        wireInstance = null;
        wireModelObj = null;
        wireErrorMsg = id ? `未找到模型 "${id}" 的 3D 几何体，已降级显示工程档案。` : '未指定线框模型标识。';
        renderMeta(); renderParts(); renderCatalogue(); syncControls();
        return;
      }

      try {
        const built = factory();
        wireModelObj = built;
        const view = wireCurrentEntry.view || cat?.view || { yaw: -30, pitch: 18, zoom: 1 };
        const buildOrder = wireCurrentEntry.buildOrder || cat?.buildOrder || 'y';
        const restricted = isMotionRestricted();
        const wantBuild = Boolean(wantAnim) && !restricted;
        wireUserOperate = true;
        wireUserSpin = true;
        wirePendingSpin = wantBuild;

        if (!wireInstance) {
          wireInstance = new Wire(bwCanvas, {
            model: built,
            yaw: view.yaw ?? -30,
            pitch: view.pitch ?? 18,
            zoom: view.zoom ?? 1,
            build: wantBuild,
            buildMs: 1800,
            buildOrder,
            spin: !wantBuild && wireUserSpin && !restricted,
            spinSpeed: 8,
            operating: wireUserOperate && !restricted,
            interactive: true,
            onSelect: handlePartSelect,
          });
          bwCanvas.addEventListener('we2wire:render', onWireRenderFrame);
        } else {
          wireInstance.o.buildOrder = buildOrder;
          wireInstance.setExplode(0);
          wireInstance.setInspection('off', 0);
          wireInstance.select(null);
          wireInstance.setSpin(false);
          wireInstance.setModel(built, { build: wantBuild });
          wireInstance.setView({ yaw: view.yaw ?? -30, pitch: view.pitch ?? 18, zoom: view.zoom ?? 1 });
          wireInstance.setOperating(wireUserOperate && !restricted);
          if (!wantBuild) wireInstance.setSpin(wireUserSpin && !restricted);
        }
        requestAnimationFrame(() => {
          if (!cardDestroyed && wireInstance) {
            wireInstance._size?.();
            wireInstance.render();
          }
        });
      } catch (err) {
        wireInstance?.destroy?.();
        wireInstance = null;
        wireModelObj = null;
        wireErrorMsg = `3D 线框画布初始化异常（${err?.message || 'Canvas unavailable'}）。`;
      }
      renderMeta(); renderParts(); renderCatalogue(); syncControls();
    }

    bwReplayBtn?.addEventListener('click', () => {
      if (!wireInstance || wireErrorMsg) return;
      wireScanOn = false; wireExplodeVal = 0; wireInstance.setExplode(0);
      if (isMotionRestricted()) { wireInstance.skipBuild(); syncControls(); return; }
      wirePendingSpin = true;
      wireInstance.setSpin(false);
      wireInstance.replayBuild();
      wireInstance.setOperating(wireUserOperate);
      syncControls();
    });
    bwOperateBtn?.addEventListener('click', () => {
      if (!wireInstance || wireErrorMsg || !wireInstance._hasDrive) return;
      wireUserOperate = !wireUserOperate;
      if (!isMotionRestricted()) wireInstance.setOperating(wireUserOperate);
      syncControls();
    });
    bwSpinBtn?.addEventListener('click', () => {
      if (!wireInstance || wireErrorMsg) return;
      wireUserSpin = !wireUserSpin;
      if (!isMotionRestricted() && wireInstance.progress >= 1) wireInstance.setSpin(wireUserSpin);
      syncControls();
    });
    bwScanBtn?.addEventListener('click', () => {
      if (!wireInstance || wireErrorMsg) return;
      wireScanOn = !wireScanOn;
      if (wireScanOn) {
        if (isMotionRestricted()) wireInstance.setInspection('scan', 0.5);
        else wireInstance.playInspection('scan', { from: 0.05, to: 0.95, duration: 3000 });
      } else {
        wireInstance.setInspection('off', 0);
      }
      syncControls();
    });
    bwScanRange?.addEventListener('input', () => {
      if (!wireInstance || wireErrorMsg) return;
      const val = Math.min(100, Math.max(0, Number(bwScanRange.value) || 0)) / 100;
      wireScanOn = val > 0;
      if (wireScanOn) wireInstance.setInspection('scan', val);
      else wireInstance.setInspection('off', 0);
      syncControls();
    });
    bwExplodeBtn?.addEventListener('click', () => {
      if (!wireInstance || wireErrorMsg) return;
      wireExplodeVal = wireExplodeVal > 0 ? 0 : 0.65;
      wireInstance.setExplode(wireExplodeVal);
      syncControls();
    });
    bwExplodeRange?.addEventListener('input', () => {
      if (!wireInstance || wireErrorMsg) return;
      wireExplodeVal = Math.min(100, Math.max(0, Number(bwExplodeRange.value) || 0)) / 100;
      wireInstance.setExplode(wireExplodeVal);
      syncControls();
    });
    bwResetBtn?.addEventListener('click', () => {
      if (!wireInstance || wireErrorMsg) return;
      const cat = catalogue.find((c) => c.id === wireCurrentEntry?.id);
      const view = wireCurrentEntry?.view || cat?.view || { yaw: -30, pitch: 18, zoom: 1 };
      wireScanOn = false; wireExplodeVal = 0; wireSelectedPart = null;
      wireInstance.setExplode(0);
      wireInstance.setInspection('off', 0);
      wireInstance.select(null);
      wireInstance.setView({ yaw: view.yaw ?? -30, pitch: view.pitch ?? 18, zoom: view.zoom ?? 1 });
      renderPartSelection(); syncControls();
    });

    const onSceneChange = () => {
      if (!cardDestroyed && wireInstance) {
        requestAnimationFrame(() => {
          if (!cardDestroyed && wireInstance) { wireInstance._colors?.(); wireInstance.render(); }
        });
      }
    };
    const onFreeze = () => {
      if (!wireInstance) return;
      if (isMotionRestricted()) {
        wireInstance.setSpin(false);
        wireInstance.setOperating(false);
        wireInstance.skipBuild?.();
      } else {
        wireInstance.setOperating(wireUserOperate);
        wireInstance.setSpin(wireUserSpin && wireInstance.progress >= 1);
      }
      syncControls();
    };
    const unsubLocale = onLocaleChange(() => {
      applyLocale(bodyEl);
      if (wireCurrentEntry) { renderMeta(); renderPartSelection(); renderCatalogue(); }
    });
    window.addEventListener('we2:scene-change', onSceneChange);
    document.documentElement.addEventListener('we2:freeze', onFreeze);

    loadModel(initialEntry, autoAnimate);

    return {
      update(nextEntry, opts = {}) {
        if (nextEntry) loadModel(nextEntry, opts.autoAnimate !== false);
      },
      resize() {
        if (!cardDestroyed && wireInstance) {
          wireInstance._size?.();
          wireInstance.render();
        }
      },
      destroy() {
        cardDestroyed = true;
        window.removeEventListener('we2:scene-change', onSceneChange);
        document.documentElement.removeEventListener('we2:freeze', onFreeze);
        unsubLocale();
        bwCanvas?.removeEventListener('we2wire:render', onWireRenderFrame);
        wireInstance?.destroy?.();
        wireInstance = null;
      },
    };
  }

  /* ═══════════════════════════════════════════════════════════════════════
   * PUBLIC ORCHESTRATION API (Multi-Card Concurrent Launchers)
   * ═══════════════════════════════════════════════════════════════════════ */
  function recordImage(item) {
    const url = safeUrl(item?.url || item?.src);
    if (!url) return null;
    let found = imageGallery.find((x) => x.url === url);
    if (!found) {
      found = {
        id: item.id || `img-${imageGallery.length + 1}`,
        url,
        title: String(item.title || item.alt || `影像帧 #${imageGallery.length + 1}`),
        caption: String(item.caption || ''),
        source: String(item.source || 'ARCHIVE'),
      };
      imageGallery.push(found);
      floatingStage.registerAsset({ key: `image:${url}`, kind: 'image', title: found.title, subtitle: found.caption, payload: found });
    }
    return found;
  }

  function recordDossier(payload) {
    const title = String(payload?.title || payload?.filename || payload?.name || '图文档案');
    const content = String(payload?.content || payload?.text || payload?.excerpt || '');
    const id = String(payload?.id || `${payload?.kind || 'doc'}:${title}:${content.slice(0, 28)}`);
    const entry = {
      id,
      kind: String(payload?.kind || 'document'),
      format: String(payload?.format || (String(payload?.url || '').toLowerCase().endsWith('.pdf') ? 'PDF' : payload?.kind === 'forecast' ? 'METEO' : 'MARKDOWN')),
      title,
      subtitle: String(payload?.subtitle || ''),
      content,
      blocks: Array.isArray(payload?.blocks) ? payload.blocks : null,
      images: Array.isArray(payload?.images) ? payload.images : null,
      slides: Array.isArray(payload?.slides) ? payload.slides : null,
      slideIdx: 0,
      weather: payload?.weather || payload?.data || null,
      items: Array.isArray(payload?.items) ? payload.items : null,
      url: payload?.url || '',
      createdAt: payload?.createdAt || new Date().toLocaleTimeString('zh-CN', { hour12: false }),
    };
    const existing = dossierShelf.findIndex((d) => d.id === id);
    if (existing >= 0) dossierShelf[existing] = entry;
    else {
      dossierShelf.unshift(entry);
      if (dossierShelf.length > 16) dossierShelf.pop();
    }
    floatingStage.registerAsset({ key: `dossier:${id}`, kind: 'dossier', title: entry.title, subtitle: entry.subtitle || entry.format, payload: entry });
    return entry;
  }

  function openMedia(media, turnContext, { auto = false, staggerMs = 0 } = {}) {
    if (media) telemetryVox?.showMedia?.(media, turnContext);
    const snap = telemetryVox?.getMediaSnapshot?.() || mediaSnap;
    const title = snap.title || media?.selected?.title || hydratedMedia?.selected?.title || '550W 声学播放舱';
    const sub = snap.artist || media?.selected?.artist || '';
    let handle = null;
    floatingStage.openCard({
      key: 'media:main',
      kind: 'media',
      title,
      subtitle: sub,
      auto: Boolean(auto),
      staggerMs,
      payload: { media, turnContext },
      isBusy: () => Boolean(mediaSnap?.playing || (mediaSnap?.isBili && mediaSnap?.biliSrc)),
      mountBody(bodyEl, entry) {
        handle = buildMediaCardMount(bodyEl, entry);
      },
      updateBody() {
        handle?.update?.();
      },
      onResize() {
        handle?.resize?.();
      },
      onDestroy() {
        handle?.destroy?.();
        handle = null;
      },
    });
    onLog?.({ source: 'BAY', text: `悬浮弹出媒体舱：${title}`, level: 'info' });
  }

  function openImage(payload, { auto = false, staggerMs = 0 } = {}) {
    const list = Array.isArray(payload?.images) ? payload.images : (payload?.url || payload?.src ? [payload] : []);
    const recorded = list.map((im) => recordImage(typeof im === 'string' ? { url: im } : im)).filter(Boolean);
    const target = recorded[payload?.index ?? 0] || recorded[0] || imageGallery[imageGallery.length - 1] || null;
    const key = target ? `image:${target.url}` : 'image:gallery';
    let handle = null;
    floatingStage.openCard({
      key,
      kind: 'image',
      title: target?.title || '光学影像台',
      subtitle: target?.caption || '',
      auto: Boolean(auto),
      staggerMs,
      payload: target || {},
      mountBody(bodyEl, entry) {
        handle = buildImageCardMount(bodyEl, entry, target);
      },
      updateBody() {
        handle?.update?.(target);
      },
      onDestroy() {
        handle?.destroy?.();
        handle = null;
      },
    });
  }

  function openDossier(payload, { auto = false, staggerMs = 0 } = {}) {
    const entryDoc = recordDossier(payload);
    let handle = null;
    floatingStage.openCard({
      key: `dossier:${entryDoc.id}`,
      kind: 'dossier',
      title: entryDoc.title,
      subtitle: entryDoc.subtitle || entryDoc.format,
      auto: Boolean(auto),
      staggerMs,
      payload: entryDoc,
      mountBody(bodyEl, entry) {
        handle = buildDossierCardMount(bodyEl, entry, entryDoc);
      },
      updateBody() {
        handle?.update?.(entryDoc);
      },
      onDestroy() {
        handle?.destroy?.();
        handle = null;
      },
    });
  }

  function openWireframe(entryOrId, { list = null, autoAnimate = true, auto = false, staggerMs = 0 } = {}) {
    if (Array.isArray(list)) {
      wireTurnHits = list.filter((item) => item && typeof item === 'object' && item.id);
    }
    const raw = typeof entryOrId === 'string'
      ? { id: entryOrId }
      : (entryOrId && typeof entryOrId === 'object' ? entryOrId : (wireTurnHits[0] || catalogue.find((c) => c.id === 'quantum550w') || catalogue[0]));
    const id = String(raw?.id || 'quantum550w').trim();
    const cat = catalogue.find((c) => c.id === id) || null;
    const merged = { ...(cat || {}), ...raw, id };
    const key = `wire:${id}`;
    let handle = null;
    floatingStage.openCard({
      key,
      kind: 'wire',
      title: merged.zh || id,
      subtitle: merged.en || merged.film || 'WE2 · 3D WIRE',
      auto: Boolean(auto),
      staggerMs,
      payload: merged,
      mountBody(bodyEl, entry) {
        handle = buildWireframeCardMount(bodyEl, entry, merged, { autoAnimate });
      },
      updateBody() {
        handle?.update?.(merged, { autoAnimate });
      },
      onResize() {
        handle?.resize?.();
      },
      onDestroy() {
        handle?.destroy?.();
        handle = null;
      },
    });
  }

  function openPayload(payload, { auto = false, staggerMs = 0 } = {}) {
    const kind = String(payload?.kind || 'document').toLowerCase();
    if (kind === 'media-bay' || kind === 'media') {
      openMedia(payload?.media || null, payload?.turnContext, { auto, staggerMs });
      return true;
    }
    if (kind === 'bilibili' && payload?.url) {
      openMedia({ title: payload.title || 'Bilibili', selected: { title: payload.title || 'Bilibili', bvid: payload.bvid, url: payload.url }, autoplay: true }, null, { auto, staggerMs });
      return true;
    }
    if (kind === 'image') {
      openImage(payload, { auto, staggerMs });
      return true;
    }
    if (kind === 'wireframe' || kind === 'wire') {
      openWireframe(payload?.wireframe || payload?.model || payload, {
        list: Array.isArray(payload?.list) ? payload.list : (Array.isArray(payload?.wireframes) ? payload.wireframes : null),
        autoAnimate: payload?.autoAnimate !== false,
        auto,
        staggerMs,
      });
      return true;
    }
    if (kind === 'opening' || kind === 'video') return false;
    openDossier(payload, { auto, staggerMs });
    return true;
  }

  async function ingestLocalFile(file) {
    if (!file) return;
    const name = file.name || 'local-file';
    const type = String(file.type || '').toLowerCase();
    if (type.startsWith('image/') || /\.(png|jpe?g|webp|gif|svg|bmp)$/i.test(name)) {
      const url = URL.createObjectURL(file);
      objectUrls.push(url);
      openImage({ url, title: name, caption: `本地导入 · ${Math.round(file.size / 1024)} KB` }, { auto: false });
      onToast?.(`已悬浮弹出光学影像：${name}`, 'ok');
      return;
    }
    if (type === 'application/pdf' || /\.pdf$/i.test(name)) {
      const url = URL.createObjectURL(file);
      objectUrls.push(url);
      openDossier({ id: `pdf:${name}:${file.size}`, kind: 'document', format: 'PDF', title: name, url, subtitle: `本地 PDF · ${Math.round(file.size / 1024)} KB` }, { auto: false });
      onToast?.(`已悬浮弹出 PDF 档案：${name}`, 'ok');
      return;
    }
    const text = await file.text().catch(() => '');
    openDossier({ id: `txt:${name}:${file.size}`, kind: 'document', format: name.split('.').pop()?.toUpperCase() || 'TEXT', title: name, content: text, subtitle: `本地文件 · ${text.length} 字符` }, { auto: false });
    onToast?.(`已悬浮弹出图文档案：${name}`, 'ok');
  }

  function syncConversationAssets(state) {
    const turns = Array.isArray(state?.turns) ? state.turns : [];
    let latestMediaPayload = null;
    let latestWireHits = [];
    turns.forEach((t) => {
      if (Array.isArray(t?.images)) {
        t.images.forEach((im, idx) => {
          const u = typeof im === 'string' ? im : (im?.url || im?.src || im?.path);
          if (u) recordImage({ url: u, title: (typeof im === 'object' && (im.title || im.name)) || `影像 #${idx + 1}` });
        });
      }
      const mediaObj = t?.media || t?.media_player || null;
      if (mediaObj && typeof mediaObj === 'object') {
        const list = Array.isArray(mediaObj.items) && mediaObj.items.length
          ? mediaObj.items
          : (mediaObj.selected ? [mediaObj.selected] : []);
        if (list.length) {
          latestMediaPayload = {
            media: mediaObj,
            items: list,
            selected: mediaObj.selected || list[0],
            turnContext: { turnId: t.id || t.turn_id || '', chatId: state?.chat_id || '' },
          };
        }
      }
      const docObj = t?.document || t?.dossier || null;
      if (docObj && typeof docObj === 'object' && (docObj.content || docObj.blocks || docObj.url)) {
        recordDossier({
          id: `doc:${t.id || docObj.title || ''}`,
          title: docObj.title || docObj.filename || docObj.name || '图文档案',
          format: docObj.format || 'DOC',
          content: docObj.content || docObj.text || '',
          blocks: Array.isArray(docObj.blocks) ? docObj.blocks : null,
          url: safeUrl(docObj.url || docObj.href),
        });
      }
      if (t?.weather && typeof t.weather === 'object') {
        const w = t.weather;
        const city = w.city || w.location || '本地气象';
        const range = (w.temperature_min != null && w.temperature_max != null)
          ? `${w.temperature_min}°C ~ ${w.temperature_max}°C`
          : (w.temperature != null ? `${w.temperature}°C` : '');
        recordDossier({
          id: `weather:${t.id || city}`,
          kind: 'forecast',
          format: 'METEO',
          title: `${city} · 气象遥测预报`,
          subtitle: [w.date, w.condition, range].filter(Boolean).join(' · '),
          weather: w,
        });
      }
      const overview = Array.isArray(t?.local_overview) && t.local_overview.length
        ? t.local_overview
        : (Array.isArray(t?.local_overview_partial) ? t.local_overview_partial : []);
      if (overview.length) {
        recordDossier({
          id: `host:${t.id || 'overview'}`,
          kind: 'status',
          format: 'TELEM',
          title: '本机态势快照 · HOST OVERVIEW',
          subtitle: `${overview.length} 项遥测通道`,
          items: overview,
        });
      }
      const rawReply = String(t?.reply || '').replace(/\[EMO:[^\]]+\]/gi, '').trim();
      if (rawReply.length >= 220) {
        recordDossier({
          id: `reply:${t.id || rawReply.slice(0, 24)}`,
          kind: 'document',
          format: 'MARKDOWN',
          title: String(t?.user || 'MOSS 深度答复').slice(0, 42),
          subtitle: `MOSS 550W · ${rawReply.length} 字符`,
          content: rawReply,
        });
      }
      if (Array.isArray(t?.wireframes) && t.wireframes.length) {
        latestWireHits = t.wireframes.filter((item) => item && typeof item === 'object' && item.id);
        latestWireHits.forEach((wf) => {
          const cat = catalogue.find((c) => c.id === wf.id) || {};
          floatingStage.registerAsset({
            key: `wire:${wf.id}`,
            kind: 'wire',
            title: wf.zh || cat.zh || wf.id,
            subtitle: wf.en || cat.en || '3D 工程线框',
            payload: { ...cat, ...wf },
          });
        });
      }
    });
    wireTurnHits = latestWireHits;
    if (latestMediaPayload) {
      const sig = `${latestMediaPayload.items.length}:${latestMediaPayload.selected?.media_id || latestMediaPayload.selected?.title || ''}`;
      if (sig !== hydratedMediaSig) {
        hydratedMediaSig = sig;
        hydratedMedia = latestMediaPayload;
        floatingStage.registerAsset({
          key: 'media:main',
          kind: 'media',
          title: latestMediaPayload.selected?.title || '550W 声学播放舱',
          subtitle: `${latestMediaPayload.items.length} 轨已就绪`,
          payload: latestMediaPayload,
        });
        if (!mediaSnap.active) activeMediaUpdater?.(mediaSnap);
      }
    }
    const mediaCount = mediaSnap.items?.length || hydratedMedia?.items?.length || 0;
    const wireframeCount = wireTurnHits.length;
    if (mediaCount || imageGallery.length || dossierShelf.length || wireframeCount) {
      onAssetsReady?.({ mediaCount, imageCount: imageGallery.length, dossierCount: dossierShelf.length, wireframeCount });
    }
  }

  return {
    openMedia,
    openImage,
    openDossier,
    openWireframe,
    openPayload,
    syncConversationAssets,
    notifySpeechState: (st) => floatingStage.notifySpeechState(st),
    toggleLauncher: () => floatingStage.toggleDock(),
    closeAll: (opts) => floatingStage.closeAll(opts),
    resetPositions: () => floatingStage.resetPositions(),
    getOpenCount: () => floatingStage.getOpenCount(),
    getOpenKeys: () => floatingStage.getOpenKeys(),
    setDeck() {},
    setVisible() {},
    setExpanded() {},
    getActiveDeck: () => 'floating',
    destroy() {
      destroyed = true;
      unsubMediaGlobal();
      floatingStage.destroy();
      for (const u of objectUrls) {
        try { URL.revokeObjectURL(u); } catch { /* ignore */ }
      }
      objectUrls.length = 0;
    },
  };
}
