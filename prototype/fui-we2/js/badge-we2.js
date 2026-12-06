/**
 * Authentic Wandering Earth II BSC · IQC Dual-Sided Personnel Access Badge.
 *
 * Direct migration of the film-grade physical credential pass:
 *  - Official `/conversation-assets/staff-badge-print.svg?v=staff-cs-barcode` (#back front identity + #front lab back)
 *  - Official badge typography (`ZiHun ChuangCuHei` + `Taobao Maicai`)
 *  - Real ISO/IEC 15417 Code-128B vector barcode
 *  - Standard 1-inch (`25x35mm`) biometric portrait with top-to-bottom scan wipe reveal
 *  - Dual-sided modal (`#we2-dlg-badge`) with Dual/Single toggle, Flip, Voice Greeting Audition, Edit, and Verify
 */
import { escapeHtml } from './markdown.js';

export const BADGE_STORAGE_KEY = 'moss-fui.badge.v1';
const PRINT_ASSET = '/conversation-assets/staff-badge-print.svg?v=staff-cs-barcode';

const REFERENCE = {
  name: '马兆',
  latin: 'MAZHAO',
  idCode: 'IQC-001',
  serial: '222179',
  clearance: 'CS',
  role: '实验室主任',
  serialLine: 'BSC–IQC001 222179 MAZHAO',
  barcodeValue: 'BSC-IQC001 222179 MAZHAO',
};

export const DEFAULT_BADGE = {
  name: REFERENCE.name,
  latin: REFERENCE.latin,
  idCode: REFERENCE.idCode,
  serial: REFERENCE.serial,
  clearance: REFERENCE.clearance,
  dept: '智能量子计算机重点实验室',
  role: REFERENCE.role,
  customBarcode: '',
  customGreeting: '',
  photoDataUrl: '',
  photoArchiveTone: false,
  speakGreeting: true,
};

const CODE128_PATTERNS = [
  '212222','222122','222221','121223','121322','131222','122213','122312','132212','221213',
  '221312','231212','112232','122132','122231','113222','123122','123221','223211','221132',
  '221231','213212','223112','312131','311222','321122','321221','312212','322112','322211',
  '212123','212321','232121','111323','131123','131321','112313','132113','132311','211313',
  '231113','231311','112133','112331','132131','113123','113321','133121','313121','211331',
  '231131','213113','213311','213131','311123','311321','331121','312113','312311','332111',
  '314111','221411','431111','111224','111422','121124','121421','141122','141221','112214',
  '112412','122114','122411','142112','142211','241211','221114','413111','241112','134111',
  '111242','121142','121241','114212','124112','124211','411212','421112','421211','212141',
  '214121','412121','111143','111341','131141','114113','114311','411113','411311','113141',
  '114131','311141','411131','211412','211214','211232','2331112',
];

export function loadBadgeConfig() {
  try {
    const raw = localStorage.getItem(BADGE_STORAGE_KEY);
    if (raw) return { ...DEFAULT_BADGE, ...JSON.parse(raw) };
  } catch { /* ignore */ }
  return { ...DEFAULT_BADGE };
}

export function saveBadgeConfig(cfg) {
  const next = { ...DEFAULT_BADGE, ...(cfg || {}) };
  try {
    localStorage.setItem(BADGE_STORAGE_KEY, JSON.stringify(next));
  } catch { /* ignore */ }
  try {
    window.dispatchEvent(new CustomEvent('moss-badge-changed', { detail: next }));
  } catch { /* ignore */ }
  return next;
}

export function computeBarcodeString(cfg) {
  const custom = String(cfg?.customBarcode || '').trim();
  if (custom) return custom;
  const idClean = String(cfg?.idCode || REFERENCE.idCode).replace(/[^A-Za-z0-9]/g, '').toUpperCase() || 'IQC001';
  const serial = String(cfg?.serial || '').trim();
  const latin = String(cfg?.latin || '').trim().toUpperCase();
  return [`BSC-${idClean}`, serial, latin].filter(Boolean).join(' ');
}

export function buildGreetingSpeech(cfg) {
  const isEn = String(document.documentElement.lang || '').toLowerCase().startsWith('en');
  const fallback = isEn
    ? '{role} {name}. Identity verified. ID {id}, clearance {clearance} confirmed. 550W online. MOSS welcomes your access.'
    : '{role}，{name}。身份核验通过。编号 {id}，{clearance} 级操作权限已确认。550W 在线，MOSS 欢迎您接入。';
  const template = String(cfg?.customGreeting || '').trim() || fallback;
  const vars = {
    name: String(cfg?.name || DEFAULT_BADGE.name).trim(),
    role: String(cfg?.role || DEFAULT_BADGE.role).trim(),
    id: String(cfg?.idCode || DEFAULT_BADGE.idCode).trim(),
    clearance: String(cfg?.clearance || DEFAULT_BADGE.clearance).trim().toUpperCase(),
    dept: String(cfg?.dept || DEFAULT_BADGE.dept).trim(),
  };
  return template.replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? '');
}

function buildBarcodeSvg(rawText, ariaLabel) {
  const clean = String(rawText || REFERENCE.barcodeValue)
    .replace(/[^\x20-\x7E]/g, '')
    .trim() || REFERENCE.barcodeValue;
  const codes = [104];
  let checksum = 104;
  for (let i = 0; i < clean.length; i += 1) {
    const symbol = clean.charCodeAt(i) - 32;
    codes.push(symbol);
    checksum = (checksum + symbol * (i + 1)) % 103;
  }
  codes.push(checksum, 106);

  const QUIET = 10;
  const BAR_H = 32;
  const bars = [];
  let x = QUIET;
  for (const code of codes) {
    const widths = CODE128_PATTERNS[code] || CODE128_PATTERNS[0];
    for (let i = 0; i < widths.length; i += 1) {
      const w = Number(widths[i]);
      if (i % 2 === 0) bars.push(`M${x} 0h${w}v${BAR_H}h-${w}Z`);
      x += w;
    }
  }
  return `<svg class="we2-cred-card__barcode" viewBox="0 0 ${x + QUIET} ${BAR_H}" preserveAspectRatio="none" shape-rendering="crispEdges" role="img" aria-label="${escapeHtml(ariaLabel)}"><path fill="currentColor" d="${bars.join('')}"/></svg>`;
}

function safePortraitUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/i.test(s)) return s;
  if (s.startsWith('/') && !s.startsWith('//')) return s;
  return /^(?:https?:|blob:)/i.test(s) ? s : '';
}

/**
 * Render the exact film-grade BSC · IQC physical pass face.
 * Note: In staff-badge-print.svg:
 *  - `#back`  = Ma Zhao / CS / BSC Identity Front Face
 *  - `#front` = IQC / BEIJING SPACE CENTER Lab Back Face
 */
export function renderCredentialCardHtml(cfg, face = 'identity') {
  const merged = { ...DEFAULT_BADGE, ...(cfg || {}) };
  const barcodeStr = computeBarcodeString(merged);
  const isIdentityFace = face === 'identity';
  const artworkSide = isIdentityFace ? 'back' : 'front';
  const name = String(merged.name || DEFAULT_BADGE.name).trim();
  const idCode = String(merged.idCode || DEFAULT_BADGE.idCode).trim();
  const role = String(merged.role || DEFAULT_BADGE.role).trim();

  const isRefId = idCode === REFERENCE.idCode;
  const isRefSerial = barcodeStr === REFERENCE.barcodeValue;

  const layers = [artworkSide];
  if (isRefId) layers.push(`${artworkSide}-reference-id`);
  if (isIdentityFace && isRefSerial) layers.push('reference-serial');

  const serialDisplay = isRefSerial ? REFERENCE.serialLine : barcodeStr;
  const printSvg = `<svg class="we2-cred-card__print" viewBox="0 0 450 282" role="img" aria-label="${escapeHtml(isIdentityFace ? '工牌正面 · 人员身份页' : '工牌背面 · 实验室标识页')}">${layers.map((id) => `<use href="${PRINT_ASSET}#${id}"></use>`).join('')}</svg>`;
  const barcodeSvg = buildBarcodeSvg(barcodeStr, `CODE-128B ${barcodeStr}`);
  const idGlyphCount = [...idCode].length;

  if (isIdentityFace) {
    const nameGlyphCount = [...name].length;
    const nameHasHan = /\p{Script=Han}/u.test(name);
    const nameWrap = nameGlyphCount > 6;
    const isRefPair = name === REFERENCE.name;
    const nameInner = isRefPair ? '马<span>兆</span>' : escapeHtml(name);
    const roleGlyphCount = [...role].length;
    const roleHasHan = /\p{Script=Han}/u.test(role);
    const idWrap = idGlyphCount > 12;

    return `
      <article class="we2-cred-card" data-side="front" aria-label="工牌正面 · 身份面">
        ${printSvg}
        <div class="we2-cred-card__identity we2-cred-card__number" lang="en" title="${escapeHtml(idCode)}" style="--glyph-count:${idGlyphCount}"${idWrap ? ' data-wrap=""' : ''}${isRefId ? ' data-reference=""' : ''}>${escapeHtml(idCode)}</div>
        <div class="we2-cred-card__name" title="${escapeHtml(name)}" data-glyph-count="${nameGlyphCount}" style="--glyph-count:${nameGlyphCount}"${nameHasHan ? ' data-han=""' : ''}${nameWrap ? ' data-wrap=""' : ''}${isRefPair ? ' data-reference-pair=""' : ''}>${nameInner}</div>
        <div class="we2-cred-card__role" title="${escapeHtml(role)}" style="--glyph-count:${roleGlyphCount}"${roleHasHan ? ' data-han=""' : ''}>${escapeHtml(role)}</div>
        <div class="we2-cred-card__serial" title="${escapeHtml(serialDisplay)}" style="--glyph-count:${[...serialDisplay].length}"${isRefSerial ? ' data-reference=""' : ''}>${escapeHtml(serialDisplay)}</div>
        ${barcodeSvg}
      </article>`;
  }

  return `
    <article class="we2-cred-card" data-side="back" aria-label="工牌背面 · 实验室面">
      ${printSvg}
      <div class="we2-cred-card__stripe" lang="en" title="${escapeHtml(idCode)}" style="--glyph-count:${idGlyphCount + 5}"${isRefId ? ' data-reference=""' : ''}><span>IDL. <span class="we2-cred-card__number">${escapeHtml(idCode)}</span></span></div>
      ${barcodeSvg}
    </article>`;
}

export function renderPortraitHtml(cfg, { compact = false, scanReveal = false } = {}) {
  const merged = { ...DEFAULT_BADGE, ...(cfg || {}) };
  const idCode = escapeHtml(merged.idCode || DEFAULT_BADGE.idCode);
  const nameRaw = escapeHtml(merged.name || DEFAULT_BADGE.name);
  const safePhoto = safePortraitUrl(merged.photoDataUrl);
  const toneClass = merged.photoArchiveTone ? ' we2-id-photo__img--archive' : '';

  if (safePhoto) {
    return `
      <div class="we2-id-photo${compact ? ' we2-id-photo--compact' : ''}${scanReveal ? ' we2-id-photo--scanning' : ''}">
        <div class="we2-id-photo__backdrop" aria-hidden="true"></div>
        <img class="we2-id-photo__img${toneClass}${scanReveal ? ' we2-id-photo__img--reveal' : ''}" src="${escapeHtml(safePhoto)}" alt="${nameRaw} · 1寸证件照">
        ${scanReveal ? '<span class="we2-id-photo__scanbeam" aria-hidden="true"></span>' : ''}
        <span class="we2-id-photo__reticle" aria-hidden="true"></span>
        <span class="we2-id-photo__stamp" aria-hidden="true">${compact ? '1-IN' : `25×35MM · ${idCode}`}</span>
      </div>`;
  }

  return `
    <div class="we2-id-photo we2-id-photo--empty${compact ? ' we2-id-photo--compact' : ''}${scanReveal ? ' we2-id-photo--scanning' : ''}">
      <div class="we2-id-photo__backdrop" aria-hidden="true"></div>
      <svg class="we2-id-photo__placeholder" viewBox="0 0 250 350" role="img" aria-label="未上传一寸照">
        <g stroke="currentColor" stroke-opacity="0.22" stroke-width="1" fill="none">
          <line x1="0" y1="70" x2="250" y2="70"/>
          <line x1="0" y1="140" x2="250" y2="140"/>
          <line x1="0" y1="210" x2="250" y2="210"/>
          <line x1="0" y1="280" x2="250" y2="280"/>
          <line x1="62" y1="0" x2="62" y2="350"/>
          <line x1="125" y1="0" x2="125" y2="350"/>
          <line x1="188" y1="0" x2="188" y2="350"/>
        </g>
        <g stroke="currentColor" stroke-opacity="0.82" stroke-width="2" fill="none">
          <path d="M18 42 V18 H42"/>
          <path d="M208 18 H232 V42"/>
          <path d="M18 308 V332 H42"/>
          <path d="M208 332 H232 V308"/>
        </g>
        <circle cx="125" cy="126" r="44" fill="currentColor" fill-opacity="0.14" stroke="currentColor" stroke-opacity="0.72" stroke-width="1.5"/>
        <path d="M38 318 C42 238 78 200 125 200 C172 200 208 238 212 318 Z" fill="currentColor" fill-opacity="0.1" stroke="currentColor" stroke-opacity="0.72" stroke-width="1.5"/>
        <text x="125" y="42" text-anchor="middle" fill="currentColor" fill-opacity="0.7" font-size="15" font-weight="600" letter-spacing="2">25×35MM</text>
        <text x="125" y="314" text-anchor="middle" fill="currentColor" font-size="16" font-weight="600">点击上传一寸照</text>
      </svg>
      ${scanReveal ? '<span class="we2-id-photo__scanbeam" aria-hidden="true"></span>' : ''}
      <span class="we2-id-photo__reticle" aria-hidden="true"></span>
      <span class="we2-id-photo__stamp" aria-hidden="true">${compact ? '1-IN' : `25×35MM · ${idCode}`}</span>
    </div>`;
}

export function createWe2BadgeModal(dialogEl, { onSpeak, onEdit, onToast, onLog } = {}) {
  if (!dialogEl) {
    return { open() {}, close() {}, refresh() {}, destroy() {} };
  }

  const stageEl = dialogEl.querySelector('#we2-badge-stage');
  const metaEl = dialogEl.querySelector('#we2-badge-meta');
  const greetingEl = dialogEl.querySelector('#we2-badge-greeting');
  const dualBtn = dialogEl.querySelector('#we2-badge-dual');
  const flipBtn = dialogEl.querySelector('#we2-badge-flip');
  const speakBtn = dialogEl.querySelector('#we2-badge-speak');
  const editBtn = dialogEl.querySelector('#we2-badge-edit');
  const verifyBtn = dialogEl.querySelector('#we2-badge-verify');

  let viewMode = 'dual'; // 'dual' | 'front' | 'back'
  let focusReturn = null;

  function render({ scanReveal = false } = {}) {
    const cfg = loadBadgeConfig();
    const barcode = computeBarcodeString(cfg);
    if (metaEl) metaEl.textContent = `CODE-128B · ${barcode}`;
    if (greetingEl) greetingEl.textContent = buildGreetingSpeech(cfg);

    if (stageEl) {
      stageEl.dataset.view = viewMode;
      stageEl.innerHTML = `
        <div class="we2-id-slot we2-id-slot--photo">
          <span class="we2-id-slot__tag">00 · BIOMETRIC 1-IN</span>
          <button type="button" class="we2-id-photo-frame" data-badge-edit-photo title="点击前往工牌设置更换一寸证件照">
            ${renderPortraitHtml(cfg, { compact: false, scanReveal })}
          </button>
        </div>
        <div class="we2-id-slot we2-id-slot--front">
          <span class="we2-id-slot__tag">01 · FRONT IDENTITY · 身份正面</span>
          <div class="we2-id-frame">${renderCredentialCardHtml(cfg, 'identity')}</div>
        </div>
        <div class="we2-id-slot we2-id-slot--back">
          <span class="we2-id-slot__tag">02 · BACK LAB · 实验室背面</span>
          <div class="we2-id-frame">${renderCredentialCardHtml(cfg, 'lab')}</div>
        </div>`;

      stageEl.querySelector('[data-badge-edit-photo]')?.addEventListener('click', () => {
        close();
        onEdit?.();
      });
    }

    if (dualBtn) {
      dualBtn.setAttribute('aria-pressed', String(viewMode === 'dual'));
      dualBtn.textContent = viewMode === 'dual' ? '单面放大' : '双面并排';
    }
    if (flipBtn) {
      flipBtn.textContent = viewMode === 'back' ? '翻转正面' : '翻转背面';
    }
  }

  function open({ mode = 'dual' } = {}) {
    viewMode = ['dual', 'front', 'back'].includes(mode) ? mode : 'dual';
    render({ scanReveal: true });
    if (!dialogEl.open) {
      focusReturn = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      dialogEl.showModal();
      requestAnimationFrame(() => {
        try { verifyBtn?.focus?.({ preventScroll: true }); } catch { /* ignore */ }
      });
    }
  }

  function close() {
    if (dialogEl.open) dialogEl.close();
  }

  dualBtn?.addEventListener('click', () => {
    viewMode = viewMode === 'dual' ? 'front' : 'dual';
    render({ scanReveal: false });
  });

  flipBtn?.addEventListener('click', () => {
    viewMode = viewMode === 'back' ? 'front' : 'back';
    render({ scanReveal: false });
  });

  speakBtn?.addEventListener('click', () => {
    const cfg = loadBadgeConfig();
    const speech = buildGreetingSpeech(cfg);
    onSpeak?.(speech);
    onToast?.('正在播报工牌核验问候语…', 'focus');
  });

  editBtn?.addEventListener('click', () => {
    close();
    onEdit?.();
  });

  verifyBtn?.addEventListener('click', () => {
    const cfg = loadBadgeConfig();
    const speech = buildGreetingSpeech(cfg);
    onLog?.({
      time: Date.now(),
      source: 'AUTH',
      text: `ID VERIFIED · IDL.${cfg.idCode} ${cfg.name} (${cfg.clearance})`,
      level: 'ok',
    });
    if (cfg.speakGreeting !== false) onSpeak?.(speech);
    onToast?.(`身份核验通过 · ${cfg.name} (${cfg.idCode})`, 'ok');
    close();
  });

  dialogEl.addEventListener('click', (ev) => {
    if (ev.target === dialogEl) close();
  });
  dialogEl.addEventListener('close', () => {
    if (focusReturn && focusReturn.isConnected) {
      try { focusReturn.focus(); } catch { /* ignore */ }
    }
    focusReturn = null;
  });

  const onBadgeChanged = () => {
    if (dialogEl.open) render({ scanReveal: false });
  };
  window.addEventListener('moss-badge-changed', onBadgeChanged);

  return {
    open,
    close,
    refresh: () => render({ scanReveal: false }),
    destroy() {
      window.removeEventListener('moss-badge-changed', onBadgeChanged);
      close();
    },
  };
}
