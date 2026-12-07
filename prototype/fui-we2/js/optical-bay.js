/**
 * WE2 North-Arc Optical Projection Bay — Multi-Card Floating Engine.
 *
 * Orchestrates 4 independent, concurrent holographic floating card types via
 * bay-floating-stage.js (replaces the old single-slot right-wing BAY tab):
 *   01. Media Player  — 96-pt acoustic needle / envelope / phase oscilloscope, LRC, Bilibili 16:9
 *   02. Optical Image — FIT/1:1/2x zoom, pan, 90° rotate, mirror, crosshair reticle, blueprint filter
 *   03. Archival Doc  — Paper / Dark terminal dossier, Weather telemetry, Host overview, PDF, Markdown
 */
import { copyText, escapeHtml, renderMarkdown } from './markdown.js';
import { formatCoord, weatherIconSvg, wmoCondition } from './weather-geo-we2.js';
import { applyLocale, getLocale, localized, onLocaleChange } from './i18n-we2.js';
import { createFloatingProjectionStage } from './bay-floating-stage.js';
import { formatMmSs as FMT_TIME } from '../../fui-core/speech-utils.js';

import { catalogue } from '../vendor/we2/we2-wire-models.js';
import { mountBayMediaCard } from './bay-media-card.js';
import { mountBayWireframeCard } from './bay-wire-card.js';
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
    return mountBayMediaCard(bodyEl, cardEntry, {
      telemetryVox,
      safeUrl,
      getDestroyed: () => destroyed,
      isMotionRestricted,
      getMediaSnap: () => mediaSnap,
      setMediaSnap: (s) => { mediaSnap = s; },
      getHydratedMedia: () => hydratedMedia,
      getActiveMediaUpdater: () => activeMediaUpdater,
      setActiveMediaUpdater: (fn) => { activeMediaUpdater = fn; },
      onSendPrompt,
      onToast,
    });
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
    return mountBayWireframeCard(bodyEl, cardEntry, initialEntry, {
      autoAnimate,
      getDestroyed: () => destroyed,
      isMotionRestricted,
      getWireTurnHits: () => wireTurnHits,
      onOpenWireframe: openWireframe,
    });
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
