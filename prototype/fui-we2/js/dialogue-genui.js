/**
 * WE2 Declarative Generative FUI Widget Renderer (sliders, comparison tables, checklists, metrics).
 *
 * Extracted from fui-we2/js/dialogue-view.js. Uses shared fui-core/safe-eval.js (zero eval).
 */
import { safeEvalExpr } from '../../fui-core/safe-eval.js';
import { escapeHtml } from './markdown.js';

export function renderSafeWidget(widget) {
  if (!widget || typeof widget !== 'object') return null;
  const spec = widget.spec && typeof widget.spec === 'object' ? widget.spec : {};
  const kind = String(widget.kind || 'metrics').trim().toLowerCase();

  const card = document.createElement('section');
  card.className = 'we2-tcard';
  card.dataset.tone = 'ueg';
  card.dataset.widgetKind = kind;
  card.innerHTML = `
    <div class="we2-tcard__head">
      <span class="we2-tcard__title">${escapeHtml(widget.title || 'WE2 交互组件')}</span>
      <span class="we2-tag" data-state="live">FUI · ${escapeHtml(kind.toUpperCase())}</span>
    </div>
    ${widget.subtitle ? `<div class="we2-ops__item-meta">${escapeHtml(widget.subtitle)}</div>` : ''}
    <div class="we2-ops__block" data-widget-body></div>
  `;
  const body = card.querySelector('[data-widget-body]');

  if (kind === 'calculator' && Array.isArray(spec.inputs)) {
    const vars = {};
    const outRefs = [];
    const inputsBox = document.createElement('div');
    inputsBox.className = 'we2-ops__block';
    const outputsGrid = document.createElement('div');
    outputsGrid.className = 'we2-ops__grid-2';

    const recompute = () => {
      outRefs.forEach((item) => {
        const val = safeEvalExpr(item.expr, vars);
        item.valEl.textContent = Number.isFinite(val)
          ? (Math.abs(val) >= 100 ? val.toLocaleString('zh-CN', { maximumFractionDigits: 1 }) : val.toFixed(2))
          : '—';
      });
    };

    spec.inputs.slice(0, 8).forEach((inp) => {
      const id = String(inp?.id || 'x');
      const min = Number.isFinite(Number(inp?.min)) ? Number(inp.min) : 0;
      const max = Number.isFinite(Number(inp?.max)) ? Number(inp.max) : 100;
      const step = Number.isFinite(Number(inp?.step)) && Number(inp.step) > 0 ? Number(inp.step) : 1;
      const rawInit = Number.isFinite(Number(inp?.value)) ? Number(inp.value) : min;
      const init = Math.min(max, Math.max(min, rawInit));
      vars[id] = init;

      const label = document.createElement('label');
      label.className = 'we2-field-group';
      label.innerHTML = `<span>${escapeHtml(inp?.label || id)} · <strong class="we2-num" data-val>${escapeHtml(String(init))}</strong></span>`
        + `<input type="range" min="${min}" max="${max}" step="${step}" value="${init}">`;
      const range = label.querySelector('input');
      const readout = label.querySelector('[data-val]');
      range.addEventListener('input', () => {
        vars[id] = Number(range.value);
        if (readout) readout.textContent = range.value;
        recompute();
      });
      inputsBox.append(label);
    });

    (Array.isArray(spec.outputs) ? spec.outputs : []).slice(0, 6).forEach((out) => {
      const kpi = document.createElement('div');
      kpi.className = 'we2-ops__item';
      kpi.innerHTML = `<div class="we2-ops__item-main">`
        + `<span class="we2-label">${escapeHtml(out?.label || '')}</span>`
        + `<span class="we2-readout__v we2-num" data-kpi-val>—</span>`
        + `</div>`
        + (out?.unit ? `<span class="we2-unit">${escapeHtml(out.unit)}</span>` : '');
      outRefs.push({ expr: out?.expr, valEl: kpi.querySelector('[data-kpi-val]') });
      outputsGrid.append(kpi);
    });
    body.append(inputsBox, outputsGrid);
    recompute();
    return card;
  }

  if ((kind === 'comparison' || kind === 'table') && Array.isArray(spec.columns) && Array.isArray(spec.rows)) {
    const wrap = document.createElement('div');
    wrap.className = 'we2-md-table-wrap';
    const ths = spec.columns.slice(0, 8).map((c) => `<th>${escapeHtml(String(c ?? ''))}</th>`).join('');
    const trs = spec.rows.slice(0, 14).map((row) => (
      `<tr>${(Array.isArray(row) ? row : []).slice(0, 8).map((cell) => `<td>${escapeHtml(String(cell ?? ''))}</td>`).join('')}</tr>`
    )).join('');
    wrap.innerHTML = `<table class="we2-table"><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table>`;
    body.append(wrap);
    return card;
  }

  if (kind === 'checklist' && Array.isArray(spec.items)) {
    const list = document.createElement('div');
    list.className = 'we2-ops__list';
    spec.items.slice(0, 16).forEach((it) => {
      const row = document.createElement('label');
      row.className = 'we2-ops__item';
      const checked = Boolean(it?.done || it?.checked);
      const text = typeof it === 'string' ? it : String(it?.text || it?.label || '');
      row.innerHTML = `<span class="we2-ops__item-text">${escapeHtml(text)}</span>`
        + `<input type="checkbox"${checked ? ' checked' : ''}>`;
      const cb = row.querySelector('input');
      cb?.addEventListener('change', () => {
        if (it && typeof it === 'object') it.done = cb.checked;
        row.setAttribute('aria-selected', String(cb.checked));
      });
      if (checked) row.setAttribute('aria-selected', 'true');
      list.append(row);
    });
    body.append(list);
    return card;
  }

  if ((kind === 'kv' || kind === 'kv-table') && (Array.isArray(spec.rows) || Array.isArray(spec.items))) {
    const rows = Array.isArray(spec.rows) ? spec.rows : spec.items;
    const dl = document.createElement('dl');
    dl.className = 'we2-kv';
    dl.innerHTML = rows.slice(0, 12).map((r) => {
      const k = Array.isArray(r) ? r[0] : (r?.key || r?.label || '');
      const v = Array.isArray(r) ? r[1] : (r?.value ?? '');
      return `<dt>${escapeHtml(String(k))}</dt><dd>${escapeHtml(String(v))}</dd>`;
    }).join('');
    body.append(dl);
    return card;
  }

  if (kind === 'cards' && Array.isArray(spec.cards || spec.items)) {
    const grid = document.createElement('div');
    grid.className = 'we2-ops__grid-2';
    const items = (spec.cards || spec.items || []).slice(0, 8);
    items.forEach((c) => {
      const el = document.createElement('div');
      el.className = 'we2-tcard';
      el.dataset.tone = c?.tone === 'alert' ? 'alert' : c?.tone === 'signal' ? 'signal' : 'ok';
      el.innerHTML = `<div class="we2-tcard__head"><span class="we2-tcard__title">${escapeHtml(c?.title || c?.label || '')}</span></div>`
        + `<div class="we2-ops__item-text">${escapeHtml(c?.body || c?.value || '')}</div>`;
      grid.append(el);
    });
    body.append(grid);
    return card;
  }

  const grid = document.createElement('div');
  grid.className = 'we2-ops__grid-2';
  (Array.isArray(spec.items) ? spec.items : []).slice(0, 8).forEach((it) => {
    const itemEl = document.createElement('div');
    itemEl.className = 'we2-ops__item';
    const st = it?.state === 'crit' ? 'crit' : it?.state === 'warn' ? 'warn' : it?.state === 'ok' ? 'ok' : '';
    itemEl.innerHTML = `<div class="we2-ops__item-main">`
      + `<span class="we2-label">${escapeHtml(it?.label || '')}</span>`
      + `<span class="we2-readout__v we2-num" data-state="${escapeHtml(st)}">${escapeHtml(String(it?.value ?? '—'))}</span>`
      + `</div>`
      + (it?.unit ? `<span class="we2-unit">${escapeHtml(it.unit)}</span>` : '');
    grid.append(itemEl);
  });
  body.append(grid);
  return card;
}
