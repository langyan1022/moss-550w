/**
 * Safe Markdown renderer, HTML escaper, Bilibili embed validator, and clipboard helper.
 *
 * Security invariants:
 * - Zero unescaped HTML pass-through (all text escaped before formatting).
 * - Zero javascript:/data:/vbscript: links (strict http:// and https:// allowlist).
 * - Zero eval / new Function.
 * - Code blocks include language badge, line count, and 1-click Copy button.
 */

import { isTrustedBilibiliUrl } from '../../fui-core/media-utils.js';
import { copyText, escapeHtml } from '../../fui-core/text-utils.js';

export { isTrustedBilibiliUrl, escapeHtml, copyText };

const SAFE_HTTP_RE = /^https?:\/\/[^\s<>"'`]+$/i;

function isSafeHttpUrl(raw) {
  const trimmed = String(raw || '').trim();
  if (!SAFE_HTTP_RE.test(trimmed)) return false;
  try {
    const u = new URL(trimmed);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

function normalizeCodeLang(raw) {
  const clean = String(raw || '')
    .trim()
    .split(/\s+/)[0]
    .replace(/[^A-Za-z0-9_+#.-]/g, '')
    .slice(0, 20);
  return (clean || 'CODE').toUpperCase();
}

const CODE_TOKEN_RE = /("""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`|\/\/[^\n]*|\/\*[\s\S]*?\*\/|#[^\n]*|@[A-Za-z_][A-Za-z0-9_.]*|\b(?:async|await|def|class|return|yield|import|from|as|if|elif|else|for|while|try|except|finally|with|raise|pass|break|continue|lambda|in|not|and|or|is|None|True|False|const|let|var|function|export|default|new|throw|catch|switch|case|type|interface|fn|pub|struct|enum|impl|match|mut|use|mod|go|defer|select|chan|func|package|SELECT|FROM|WHERE|JOIN|INSERT|UPDATE|DELETE|CREATE|TABLE|GROUP|ORDER|BY|LIMIT)\b|\b\d+(?:\.\d+)?\b)/g;

function highlightCode(rawCode, lang) {
  const src = String(rawCode ?? '');
  if (!src || src.length > 24000 || lang === 'TEXT' || lang === 'TXT' || lang === 'PLAIN') {
    return escapeHtml(src);
  }
  let out = '';
  let last = 0;
  CODE_TOKEN_RE.lastIndex = 0;
  let m;
  while ((m = CODE_TOKEN_RE.exec(src)) !== null) {
    if (m.index > last) out += escapeHtml(src.slice(last, m.index));
    const tok = m[0];
    let cls = 'kw';
    if (tok.startsWith('#') || tok.startsWith('//') || tok.startsWith('/*')) cls = 'cmt';
    else if (tok.startsWith('"') || tok.startsWith("'") || tok.startsWith('`')) cls = 'str';
    else if (tok.startsWith('@')) cls = 'dec';
    else if (/^\d/.test(tok)) cls = 'num';
    out += `<span class="we2-tok-${cls}">${escapeHtml(tok)}</span>`;
    last = m.index + tok.length;
  }
  if (last < src.length) out += escapeHtml(src.slice(last));
  return out;
}

function matchMarkdownLinkAt(text, startIdx) {
  let idx = startIdx;
  const isImage = text[idx] === '!';
  if (isImage) idx += 1;
  if (text[idx] !== '[') return null;

  const closeBracket = text.indexOf(']', idx + 1);
  if (closeBracket === -1 || text[closeBracket + 1] !== '(') return null;
  const label = text.slice(idx + 1, closeBracket);
  if (label.includes('\n')) return null;

  let cur = closeBracket + 2;
  let depth = 1;
  while (cur < text.length && depth > 0) {
    const ch = text[cur];
    if (ch === '\n') return null;
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    cur += 1;
  }
  if (depth !== 0) return null;

  const url = text.slice(closeBracket + 2, cur - 1).trim();
  return { isImage, label, url, end: cur };
}

function formatInlineSegment(segment) {
  if (!segment) return '';
  const tokenRe = /(https?:\/\/[^\s<>()]+|\*\*[^*\n]+?\*\*|~~[^~\n]+?~~|\*[^*\n]+?\*)/g;
  let out = '';
  let last = 0;
  let match;

  while ((match = tokenRe.exec(segment)) !== null) {
    if (match.index > last) {
      out += escapeHtml(segment.slice(last, match.index));
    }
    const tok = match[0];

    if (tok.startsWith('http://') || tok.startsWith('https://')) {
      let url = tok;
      let trailing = '';
      while (url.length > 8 && /[.,;:!?)\]]$/.test(url)) {
        trailing = url.slice(-1) + trailing;
        url = url.slice(0, -1);
      }
      if (isSafeHttpUrl(url)) {
        out += `<a class="we2-md-link" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(url)}</a>${escapeHtml(trailing)}`;
      } else {
        out += escapeHtml(tok);
      }
    } else if (tok.startsWith('**') && tok.endsWith('**') && tok.length > 4) {
      out += `<strong>${escapeHtml(tok.slice(2, -2))}</strong>`;
    } else if (tok.startsWith('~~') && tok.endsWith('~~') && tok.length > 4) {
      out += `<del>${escapeHtml(tok.slice(2, -2))}</del>`;
    } else if (tok.startsWith('*') && tok.endsWith('*') && tok.length > 2) {
      out += `<em>${escapeHtml(tok.slice(1, -1))}</em>`;
    } else {
      out += escapeHtml(tok);
    }
    last = match.index + tok.length;
  }

  if (last < segment.length) {
    out += escapeHtml(segment.slice(last));
  }
  return out;
}

function formatInline(rawText) {
  const text = String(rawText ?? '');
  if (!text) return '';

  // Single linear pass: inline code and balanced-paren links/images take priority
  // over emphasis/autolinks so nested parens in unsafe URLs (e.g. javascript:alert(1))
  // are completely swallowed with zero trailing punctuation leakage.
  let out = '';
  let plainStart = 0;
  let i = 0;

  while (i < text.length) {
    const ch = text[i];

    if (ch === '`') {
      const closeTick = text.indexOf('`', i + 1);
      if (closeTick !== -1 && !text.slice(i + 1, closeTick).includes('\n') && closeTick > i + 1) {
        if (i > plainStart) out += formatInlineSegment(text.slice(plainStart, i));
        out += `<code class="we2-md-inline-code">${escapeHtml(text.slice(i + 1, closeTick))}</code>`;
        i = closeTick + 1;
        plainStart = i;
        continue;
      }
    }

    if (ch === '[' || (ch === '!' && text[i + 1] === '[')) {
      const link = matchMarkdownLinkAt(text, i);
      if (link) {
        if (i > plainStart) out += formatInlineSegment(text.slice(plainStart, i));
        if (isSafeHttpUrl(link.url)) {
          const display = link.label || link.url;
          out += `<a class="we2-md-link" href="${escapeHtml(link.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(display)}</a>`;
        } else {
          out += escapeHtml(link.label);
        }
        i = link.end;
        plainStart = i;
        continue;
      }
    }

    i += 1;
  }

  if (plainStart < text.length) {
    out += formatInlineSegment(text.slice(plainStart));
  }
  return out;
}

function isTableSeparator(line) {
  return /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(line);
}

function parseTableRow(line) {
  return line
    .trim()
    .replace(/^\||\|$/g, '')
    .split('|')
    .map((cell) => cell.trim());
}

export function renderMarkdown(md) {
  const source = String(md ?? '').replace(/\r\n?/g, '\n');
  if (!source.trim()) return '';

  const lines = source.split('\n');
  const blocks = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    // 1. Blank line
    if (!trimmed) {
      i += 1;
      continue;
    }

    // 2. Fenced code block ```lang
    const fence = /^```([^\n]*)$/.exec(trimmed);
    if (fence) {
      const lang = normalizeCodeLang(fence[1]);
      const codeLines = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      const codeText = codeLines.join('\n');
      const lineCount = codeLines.length;
      blocks.push(
        `<div class="we2-md-code" data-lang="${escapeHtml(lang.toLowerCase())}">`
        + `<div class="we2-md-code__head">`
        + `<span class="we2-md-code__meta">`
        + `<span class="we2-tag we2-md-code__lang" data-state="live">${escapeHtml(lang)}</span>`
        + `<span class="we2-md-code__lines">${lineCount}L</span>`
        + `</span>`
        + `<button type="button" class="we2-key we2-md-code__copy" data-copy-code="true">COPY</button>`
        + `</div>`
        + `<pre class="we2-md-code__pre"><code>${highlightCode(codeText, lang)}</code></pre>`
        + `</div>`,
      );
      continue;
    }

    // 3. Markdown table
    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = parseTableRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        rows.push(parseTableRow(lines[i]));
        i += 1;
      }
      const headCells = headers.map((h) => `<th>${formatInline(h)}</th>`).join('');
      const bodyRows = rows
        .map((r) => {
          const tds = headers.map((_, ci) => `<td>${formatInline(r[ci] || '')}</td>`).join('');
          return `<tr>${tds}</tr>`;
        })
        .join('');
      blocks.push(
        `<div class="we2-md-table-wrap">`
        + `<table class="we2-table we2-md-table">`
        + `<thead><tr>${headCells}</tr></thead>`
        + `<tbody>${bodyRows}</tbody>`
        + `</table></div>`,
      );
      continue;
    }

    // 4. Horizontal rule
    if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed)) {
      blocks.push('<hr class="we2-md-hr">');
      i += 1;
      continue;
    }

    // 5. Heading (# to ####)
    const heading = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (heading) {
      const level = heading[1].length;
      blocks.push(`<p class="we2-md-heading" data-level="${level}">${formatInline(heading[2])}</p>`);
      i += 1;
      continue;
    }

    // 6. Blockquote
    if (trimmed.startsWith('> ')) {
      const qLines = [];
      while (i < lines.length && lines[i].trim().startsWith('> ')) {
        qLines.push(lines[i].trim().slice(2));
        i += 1;
      }
      blocks.push(`<blockquote class="we2-md-quote">${qLines.map(formatInline).join('<br>')}</blockquote>`);
      continue;
    }

    // 7. Unordered list
    if (/^\s*[-*•]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i])) {
        items.push(`<li>${formatInline(lines[i].replace(/^\s*[-*•]\s+/, ''))}</li>`);
        i += 1;
      }
      blocks.push(`<ul class="we2-md-list">${items.join('')}</ul>`);
      continue;
    }

    // 8. Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(`<li>${formatInline(lines[i].replace(/^\s*\d+\.\s+/, ''))}</li>`);
        i += 1;
      }
      blocks.push(`<ol class="we2-md-list we2-md-list--ol">${items.join('')}</ol>`);
      continue;
    }

    // 9. Paragraph
    const pLines = [];
    const startI = i;
    while (
      i < lines.length
      && lines[i].trim()
      && !lines[i].trim().startsWith('```')
      && !lines[i].trim().startsWith('> ')
      && !/^(#{1,4})\s+/.test(lines[i].trim())
      && !/^\s*[-*•]\s+/.test(lines[i])
      && !/^\s*\d+\.\s+/.test(lines[i])
      && !/^(?:---+|\*\*\*+|___+)$/.test(lines[i].trim())
      && !(lines[i].includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
    ) {
      pLines.push(lines[i]);
      i += 1;
    }
    if (i === startI) {
      pLines.push(lines[i]);
      i += 1;
    }
    blocks.push(`<p class="we2-md-p">${pLines.map(formatInline).join('<br>')}</p>`);
  }

  return `<div class="we2-md">${blocks.join('')}</div>`;
}

// Delegated copy handler so rendered code blocks work automatically in any container.
if (typeof document !== 'undefined') {
  document.addEventListener('click', (ev) => {
    if (ev.defaultPrevented) return;
    const btn = ev.target?.closest?.('button[data-copy-code="true"]');
    if (!btn) return;
    const block = btn.closest('.we2-md-code');
    const codeEl = block?.querySelector('pre code');
    if (!codeEl) return;
    const raw = codeEl.textContent || '';
    void copyText(raw).then((ok) => {
      if (!ok || !btn.isConnected) return;
      const prev = btn.dataset.origLabel || btn.textContent || 'COPY';
      btn.dataset.origLabel = prev;
      btn.textContent = 'COPIED';
      btn.dataset.copied = 'true';
      btn.dataset.state = 'ok';
      setTimeout(() => {
        if (!btn.isConnected) return;
        btn.textContent = prev;
        delete btn.dataset.copied;
        delete btn.dataset.state;
      }, 1500);
    });
  });
}
