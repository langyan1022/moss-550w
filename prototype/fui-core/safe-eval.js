/**
 * Safe Recursive-Descent Arithmetic Evaluator for Generative FUI Widgets.
 *
 * Shared headless module consumed by WE1 (brain/gen-widget.js) and WE2 (dialogue-view.js).
 * Strictly zero DOM queries, zero eval, zero new Function.
 */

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
