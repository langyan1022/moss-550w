/**
 * WE2 Optical Bay 04 — Floating Multi-Instance 3D Engineering Wireframe Card.
 *
 * Extracted from fui-we2/js/optical-bay.js.
 */
import { escapeHtml } from './markdown.js';
import { applyLocale, getLocale, localized, onLocaleChange } from './i18n-we2.js';
import { Wire } from '../vendor/we2/we2-wire.js';
import { catalogue, models } from '../vendor/we2/we2-wire-models.js';

export function mountBayWireframeCard(bodyEl, cardEntry, initialEntry, {
  autoAnimate = true,
  getDestroyed,
  isMotionRestricted,
  getWireTurnHits,
  onOpenWireframe,
} = {}) {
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
    const hitMap = new Map(getWireTurnHits().map((w) => [String(w?.id || ''), w]));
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
          onOpenWireframe?.(hit ? { ...cat, ...hit } : cat, { list: getWireTurnHits(), autoAnimate: true, auto: false });
        }
      });
    });
  }

  function renderMeta() {
    const entry = wireCurrentEntry || {};
    const hitMap = new Map(getWireTurnHits().map((w) => [String(w?.id || ''), w]));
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
    if (!wireInstance || cardDestroyed || getDestroyed?.()) return;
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
