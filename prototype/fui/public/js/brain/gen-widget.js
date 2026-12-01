/**
 * Safe Declarative Generative FUI Widget Renderer (sliders, comparison tables, checklists, KPI metrics)
 * + Safe Recursive-Descent Arithmetic Evaluator.
 *
 * Pure DOM factory module — zero bare DOM queries, zero dynamic code execution.
 */
import { escapeHtml as esc } from '../hud/utils.js';

/* ── Safe Recursive-Descent Arithmetic Evaluator for Generative FUI Calculators ── */
export function safeEvalExpr(expr, vars) {
  const src = String(expr || '').replaceAll('**', '^').replaceAll('Math.', '').trim();
  if (!src || src.length > 260) return NaN;
  const tokens = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (/\s/.test(ch)) { i += 1; continue; }
    if ('+-*/()^,'.includes(ch)) { tokens.push({ type: 'op', val: ch }); i += 1; continue; }
    if (/[0-9.]/.test(ch)) {
      let j = i;
      while (j < src.length && /[0-9.]/.test(src[j])) j += 1;
      if ((src[j] === 'e' || src[j] === 'E') && j + 1 < src.length && /[0-9+-]/.test(src[j + 1])) {
        j += 1;
        if (src[j] === '+' || src[j] === '-') j += 1;
        while (j < src.length && /[0-9]/.test(src[j])) j += 1;
      }
      tokens.push({ type: 'num', val: Number(src.slice(i, j)) });
      i = j;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i;
      while (j < src.length && /[A-Za-z0-9_]/.test(src[j])) j += 1;
      tokens.push({ type: 'id', val: src.slice(i, j) });
      i = j;
      continue;
    }
    return NaN;
  }
  let pos = 0;
  const peek = () => tokens[pos];
  const take = () => tokens[pos++];

  function parseExpr() {
    let left = parseTerm();
    while (peek()?.type === 'op' && (peek().val === '+' || peek().val === '-')) {
      const op = take().val;
      const right = parseTerm();
      left = op === '+' ? left + right : left - right;
    }
    return left;
  }
  function parseTerm() {
    let left = parsePow();
    while (peek()?.type === 'op' && (peek().val === '*' || peek().val === '/')) {
      const op = take().val;
      const right = parsePow();
      left = op === '*' ? left * right : (right === 0 ? NaN : left / right);
    }
    return left;
  }
  function parsePow() {
    let base = parseUnary();
    if (peek()?.type === 'op' && peek().val === '^') {
      take();
      base = Math.pow(base, parsePow());
    }
    return base;
  }
  function parseUnary() {
    if (peek()?.type === 'op' && (peek().val === '+' || peek().val === '-')) {
      const op = take().val;
      const v = parseUnary();
      return op === '-' ? -v : v;
    }
    return parsePrimary();
  }
  function parsePrimary() {
    const tok = peek();
    if (!tok) return NaN;
    if (tok.type === 'num') { take(); return tok.val; }
    if (tok.type === 'id') {
      take();
      if (peek()?.type === 'op' && peek().val === '(') {
        take();
        const args = [];
        if (peek()?.val !== ')') {
          args.push(parseExpr());
          while (peek()?.val === ',') { take(); args.push(parseExpr()); }
        }
        if (peek()?.val === ')') take();
        if (tok.val === 'pow') return Math.pow(args[0], args[1]);
        if (tok.val === 'sqrt') return Math.sqrt(args[0]);
        if (tok.val === 'round') return Math.round(args[0]);
        if (tok.val === 'floor') return Math.floor(args[0]);
        if (tok.val === 'ceil') return Math.ceil(args[0]);
        if (tok.val === 'log') return Math.log(args[0]);
        if (tok.val === 'min') return Math.min(...args);
        if (tok.val === 'max') return Math.max(...args);
        if (tok.val === 'abs') return Math.abs(args[0]);
        return NaN;
      }
      return Number(vars?.[tok.val] ?? NaN);
    }
    if (tok.type === 'op' && tok.val === '(') {
      take();
      const val = parseExpr();
      if (peek()?.val === ')') take();
      return val;
    }
    return NaN;
  }
  try {
    const out = parseExpr();
    return Number.isFinite(out) && pos === tokens.length ? out : NaN;
  } catch {
    return NaN;
  }
}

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
