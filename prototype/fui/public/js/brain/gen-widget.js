/**
 * Safe Declarative Generative FUI Widget Renderer (sliders, comparison tables, checklists, KPI metrics)
 * + Safe Recursive-Descent Arithmetic Evaluator.
 *
 * Pure DOM factory module — zero bare DOM queries, zero dynamic code execution.
 */
import { escapeHtml as esc } from '../hud/utils.js';
import { safeEvalExpr } from '../../../../fui-core/safe-eval.js';

export { safeEvalExpr };

export function renderGenerativeWidget(widget) {
  if (!widget || typeof widget !== 'object') return null;
  const spec = widget.spec || {};
  const kind = widget.kind || 'metrics';
  const wrap = document.createElement('section');
  wrap.className = 'moss-gen-widget';
  wrap.dataset.widgetKind = kind;
  wrap.innerHTML = `<header class="moss-gen-widget__head">`
    + `<span class="fui-badge" data-state="info">FUI · ${esc(kind.toUpperCase())}</span>`
    + `<strong class="moss-gen-widget__title">${esc(widget.title || 'FUI Widget')}</strong>`
    + (widget.subtitle ? `<span class="moss-gen-widget__sub">${esc(widget.subtitle)}</span>` : '')
    + `</header><div class="moss-gen-widget__body"></div>`;
  const body = wrap.querySelector('.moss-gen-widget__body');

  if (kind === 'calculator' && Array.isArray(spec.inputs)) {
    const state = {};
    const outEls = [];
    const controls = document.createElement('div');
    controls.className = 'moss-gen-calc__inputs';
    const outputsWrap = document.createElement('div');
    outputsWrap.className = 'moss-gen-calc__outputs';

    const recompute = () => {
      for (const item of outEls) {
        const val = safeEvalExpr(item.expr, state);
        const formatted = Number.isFinite(val)
          ? (Math.abs(val) >= 100 ? val.toLocaleString('zh-CN', { maximumFractionDigits: 1 }) : val.toFixed(2))
          : '—';
        item.valEl.textContent = formatted;
      }
    };

    for (const inp of spec.inputs.slice(0, 8)) {
      const id = String(inp.id || 'x');
      const min = Number.isFinite(Number(inp.min)) ? Number(inp.min) : 0;
      const max = Number.isFinite(Number(inp.max)) ? Number(inp.max) : 100;
      const step = Number.isFinite(Number(inp.step)) && Number(inp.step) > 0 ? Number(inp.step) : 1;
      const rawInit = Number.isFinite(Number(inp.value)) ? Number(inp.value) : min;
      const init = Math.min(max, Math.max(min, rawInit));
      state[id] = init;

      const row = document.createElement('label');
      row.className = 'moss-gen-slider';
      row.innerHTML = `<span class="moss-gen-slider__meta"><span>${esc(inp.label || id)}</span><strong class="fui-num">${esc(init)}</strong></span>`
        + `<input type="range" min="${min}" max="${max}" step="${step}" value="${init}">`;
      const range = row.querySelector('input');
      const readout = row.querySelector('strong');
      range.addEventListener('input', () => {
        state[id] = Number(range.value);
        readout.textContent = range.value;
        recompute();
      });
      controls.append(row);
    }

    for (const out of (spec.outputs || []).slice(0, 6)) {
      const card = document.createElement('div');
      card.className = 'moss-gen-kpi';
      card.innerHTML = `<span class="moss-gen-kpi__label">${esc(out.label || '')}</span>`
        + `<span class="moss-gen-kpi__val fui-num">—</span>`
        + (out.unit ? `<span class="moss-gen-kpi__unit">${esc(out.unit)}</span>` : '');
      outEls.push({ expr: out.expr, valEl: card.querySelector('.moss-gen-kpi__val') });
      outputsWrap.append(card);
    }
    body.append(controls, outputsWrap);
    recompute();
    return wrap;
  }

  if (kind === 'comparison' && Array.isArray(spec.columns) && Array.isArray(spec.rows)) {
    const tblWrap = document.createElement('div');
    tblWrap.className = 'fui-table-wrap moss-gen-table-wrap';
    const ths = spec.columns.slice(0, 8).map((c) => `<th>${esc(c)}</th>`).join('');
    const trs = spec.rows.slice(0, 12).map((row) => (
      `<tr>${(Array.isArray(row) ? row : []).slice(0, 8).map((cell) => `<td>${esc(cell)}</td>`).join('')}</tr>`
    )).join('');
    tblWrap.innerHTML = `<table class="fui-table"><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table>`;
    body.append(tblWrap);
    return wrap;
  }

  if (kind === 'checklist' && Array.isArray(spec.items)) {
    const list = document.createElement('ul');
    list.className = 'moss-gen-checklist';
    for (const it of spec.items.slice(0, 15)) {
      const li = document.createElement('li');
      const checked = it?.done ? ' checked' : '';
      const text = typeof it === 'string' ? it : (it?.text || '');
      li.innerHTML = `<label class="moss-check"><input type="checkbox"${checked}><span>${esc(text)}</span></label>`;
      const cb = li.querySelector('input');
      cb?.addEventListener('change', () => {
        if (it && typeof it === 'object') it.done = cb.checked;
        li.dataset.done = String(cb.checked);
      });
      list.append(li);
    }
    body.append(list);
    return wrap;
  }

  // Default: KPI metrics grid
  const grid = document.createElement('div');
  grid.className = 'moss-gen-calc__outputs';
  for (const it of (spec.items || []).slice(0, 8)) {
    const card = document.createElement('div');
    card.className = 'moss-gen-kpi';
    if (it?.state) card.dataset.state = it.state;
    card.innerHTML = `<span class="moss-gen-kpi__label">${esc(it?.label || '')}</span>`
      + `<span class="moss-gen-kpi__val fui-num">${esc(it?.value ?? '—')}</span>`
      + (it?.unit ? `<span class="moss-gen-kpi__unit">${esc(it.unit)}</span>` : '');
    grid.append(card);
  }
  body.append(grid);
  return wrap;
}
