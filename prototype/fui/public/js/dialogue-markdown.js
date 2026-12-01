/**
 * Safe Markdown, Code-Block, Trace Matrix, Tool Stepper & Card Renderers for MOSS Dialogue.
 *
 * Pure DOM factory helpers (zero global DOM queries, zero eval, zero circular ESM):
 *  - renderSafeMarkdown: fenced code blocks (.moss-code-block) with language badge, line count,
 *    and 1-click Copy Code via safeCopyText; tables, headings, quotes, lists, inline links/code
 *  - renderTurnTraceMatrix: collapsible neural decision trace pill & 4-cell matrix
 *  - renderToolSteps: live streaming tool stepper & completed collapsible tool trace
 *  - renderPendingAndReceiptCards: draft/desktop approval preview & verified receipt cards
 *  - renderFollowUpSuggestions: deterministic post-reply suggestion chips
 *  - turnStatusLine: localized turn status / delegated job status line
 */
import { escapeHtml } from './hud/utils.js';
import { t } from './i18n.js';
import { safeCopyText } from './safe-web.js';
import { delegatedKindMeta, getDelegatedJob } from './weather-submission.js';

function traceRouteState(route) {
  const r = String(route || '').toLowerCase();
  if (r.includes('failover') || r.includes('error')) return 'warn';
  if (r === 'local' || r === 'direct_rule' || r === 'direct') return 'ok';
  return 'data';
}

function formatTraceEntry(item) {
  if (item == null) return '';
  if (typeof item === 'string' || typeof item === 'number') return String(item);
  if (typeof item !== 'object') return '';
  if (item.rule && item.reason) return `${item.id ? `L#${item.id} ` : ''}${item.rule} (${item.reason})`;
  if (item.rule) return `${item.id ? `L#${item.id} ` : ''}${item.rule}`;
  if (item.key && item.value) return `${item.key}: ${item.value}`;
  if (item.statement) return String(item.statement);
  if (item.title && item.id) return `E#${item.id} ${item.title}`;
  if (item.title) return String(item.title);
  if (item.name && item.ms != null) return `${item.name} (${Math.round(Number(item.ms))}ms)`;
  if (item.name) return String(item.name);
  if (item.label) return String(item.label);
  if (item.summary) return String(item.summary);
  if (item.reason) return String(item.reason);
  return '';
}

export function renderTurnTraceMatrix(turn, expandedSet) {
  const tr = turn?.trace;
  if (!tr || typeof tr !== 'object') return null;

  const routeRaw = String(tr.route || 'local').trim();
  const routeCode = routeRaw.toUpperCase();
  const routeState = traceRouteState(routeRaw);
  const provider = String(tr.provider || '').trim();
  const model = String(tr.model || '').trim();
  const msVal = Number.isFinite(Number(tr.reply_ms))
    ? Math.round(Number(tr.reply_ms))
    : (Number.isFinite(Number(turn.reply_ms)) ? Math.round(Number(turn.reply_ms)) : null);
  const tools = (Array.isArray(tr.tools) ? tr.tools : []).map(formatTraceEntry).filter(Boolean);
  const soulHits = (Array.isArray(tr.soul_hits) ? tr.soul_hits : []).map(formatTraceEntry).filter(Boolean);
  const sagHits = (Array.isArray(tr.sag_hits) ? tr.sag_hits : []).map(formatTraceEntry).filter(Boolean);
  const rsiApplied = (Array.isArray(tr.rsi_applied) ? tr.rsi_applied : []).map(formatTraceEntry).filter(Boolean);
  const rsiSuppressed = (Array.isArray(tr.rsi_suppressed) ? tr.rsi_suppressed : []).map(formatTraceEntry).filter(Boolean);

  const pillParts = [routeCode];
  if (msVal !== null) pillParts.push(`${msVal}ms`);
  if (tools.length) pillParts.push(t('trace.badge_tools', { n: tools.length }));
  if (soulHits.length) pillParts.push(t('trace.badge_soul', { n: soulHits.length }));
  if (sagHits.length) pillParts.push(t('trace.badge_sag', { n: sagHits.length }));
  if (rsiApplied.length) pillParts.push(t('trace.badge_rsi', { n: rsiApplied.length }));
  if (rsiSuppressed.length) pillParts.push(t('trace.badge_blocked', { n: rsiSuppressed.length }));

  const isOpen = expandedSet.has(turn.id);
  const wrap = document.createElement('div');
  wrap.className = 'moss-turn-trace';
  wrap.dataset.state = routeState;

  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'moss-trace-pill fui-num';
  trigger.setAttribute('aria-expanded', String(isOpen));
  trigger.innerHTML = `<span class="moss-trace-pill__bar" aria-hidden="true"></span>`
    + `<span class="moss-trace-pill__text">${escapeHtml(pillParts.join(' · '))}</span>`
    + `<span class="moss-trace-pill__chev" aria-hidden="true">${isOpen ? '▾' : '▸'}</span>`;

  const matrix = document.createElement('div');
  matrix.className = 'moss-trace-matrix';
  matrix.hidden = !isOpen;

  const engineLabel = [provider ? provider.toUpperCase() : '', model].filter(Boolean).join(' / ') || '—';
  const toolsHtml = tools.length
    ? tools.map((name) => `<span class="moss-trace-chip fui-num" data-state="ok">${escapeHtml(name)}</span>`).join('')
    : `<span class="moss-trace-empty fui-num">${escapeHtml(t('trace.none'))}</span>`;

  const renderCell = (labelKey, items, state) => {
    const itemsHtml = items.length
      ? `<ul class="moss-trace-cell__list">${items.slice(0, 6).map((x) => `<li>${escapeHtml(x)}</li>`).join('')}</ul>`
      : `<span class="moss-trace-empty fui-num">${escapeHtml(t('trace.none'))}</span>`;
    return `<div class="moss-trace-cell" data-state="${items.length ? state : 'idle'}">`
      + `<div class="moss-trace-cell__head"><span class="fui-label">${escapeHtml(t(labelKey))}</span><span class="fui-badge fui-num" data-state="${items.length ? state : 'idle'}">${items.length}</span></div>`
      + `${itemsHtml}</div>`;
  };

  matrix.innerHTML = `<div class="moss-trace-matrix__head">`
    + `<span class="fui-label">${escapeHtml(t('trace.matrix_title'))}</span>`
    + `<button type="button" class="fui-btn moss-trace-brain-btn" data-cs-only="true">${escapeHtml(t('trace.open_brain'))}</button>`
    + `</div>`
    + `<div class="moss-trace-kv">`
    + `<div><span class="fui-label">${escapeHtml(t('trace.route'))}</span><span class="fui-badge fui-num" data-state="${routeState}">${escapeHtml(routeCode)}</span></div>`
    + `<div><span class="fui-label">${escapeHtml(t('trace.provider'))}</span><span class="fui-num moss-trace-kv__val">${escapeHtml(engineLabel)}</span></div>`
    + `<div><span class="fui-label">${escapeHtml(t('trace.latency'))}</span><span class="fui-num moss-trace-kv__val">${msVal !== null ? `${msVal}ms` : '—'}</span></div>`
    + `</div>`
    + `<div class="moss-trace-tools-row"><span class="fui-label">${escapeHtml(t('trace.tools'))}</span><div class="moss-trace-chips">${toolsHtml}</div></div>`
    + `<div class="moss-trace-grid">`
    + renderCell('trace.soul_hits', soulHits, 'data')
    + renderCell('trace.sag_hits', sagHits, 'data')
    + renderCell('trace.rsi_applied', rsiApplied, 'ok')
    + renderCell('trace.rsi_suppressed', rsiSuppressed, 'warn')
    + `</div>`;

  const brainJump = matrix.querySelector('.moss-trace-brain-btn');
  brainJump?.addEventListener('click', () => {
    window.dispatchEvent(new CustomEvent('moss-open-brain', { detail: { tab: 'rsi', turnId: turn.id } }));
  });

  trigger.addEventListener('click', () => {
    const nextOpen = matrix.hidden;
    matrix.hidden = !nextOpen;
    trigger.setAttribute('aria-expanded', String(nextOpen));
    const chev = trigger.querySelector('.moss-trace-pill__chev');
    if (chev) chev.textContent = nextOpen ? '▾' : '▸';
    if (nextOpen) expandedSet.add(turn.id);
    else expandedSet.delete(turn.id);
  });

  wrap.append(trigger, matrix);
  return wrap;
}

export function renderToolSteps(turn, isStreaming) {
  if (!Array.isArray(turn?.tool_trace) || !turn.tool_trace.length) return null;
  if (isStreaming) {
    const stepsBox = document.createElement('div');
    stepsBox.className = 'moss-tool-steps';
    stepsBox.dataset.live = 'true';
    const runningCnt = turn.tool_trace.filter((item) => item?.status === 'running').length;
    const headRow = document.createElement('div');
    headRow.className = 'moss-tool-steps__head';
    headRow.innerHTML = `<span class="fui-label moss-tool-steps__title">${escapeHtml(t('turn.tool_steps_live', { n: turn.tool_trace.length }))}</span>`
      + `<span class="fui-badge fui-num" data-state="${runningCnt ? 'warn' : 'ok'}">${escapeHtml(runningCnt ? t('stage_ops.tool_running') : t('stage_ops.tool_ok'))}</span>`;
    stepsBox.append(headRow);
    const ol = document.createElement('ol');
    ol.className = 'moss-tool-steps__list';
    turn.tool_trace.forEach((tr, stepIdx) => {
      const st = tr.status === 'error' ? 'crit' : tr.status === 'running' ? 'warn' : 'ok';
      const stepLi = document.createElement('li');
      stepLi.className = 'moss-tool-step';
      stepLi.dataset.state = st;
      stepLi.dataset.toolStatus = tr.status || 'ok';
      const labelTxt = `${tr.label || tr.name || 'tool'}${tr.args ? ` (${tr.args})` : ''}`;
      const statTxt = tr.status === 'running'
        ? t('stage_ops.tool_running')
        : tr.status === 'error'
          ? t('stage_ops.tool_error')
          : `${t('stage_ops.tool_ok')} ${Math.round(Number(tr.ms) || 0)}ms`;
      stepLi.innerHTML = `<span class="moss-tool-step__idx fui-num">${String(stepIdx + 1).padStart(2, '0')}</span>`
        + `<i class="moss-tool-step__dot" aria-hidden="true"></i>`
        + `<span class="moss-tool-step__name" title="${escapeHtml(tr.error ? `${labelTxt} · ${tr.error}` : labelTxt)}">${escapeHtml(labelTxt)}</span>`
        + `<span class="moss-tool-step__stat fui-num">${escapeHtml(statTxt)}</span>`;
      ol.append(stepLi);
    });
    stepsBox.append(ol);
    return stepsBox;
  }

  const traceBox = document.createElement('details');
  traceBox.className = 'moss-tool-trace';
  const totalMs = turn.tool_trace.reduce((acc, item) => acc + (Number(item.ms) || 0), 0);
  const anyPar = turn.tool_trace.some((item) => item.parallel);
  const sum = document.createElement('summary');
  sum.className = 'moss-tool-trace__sum fui-num';
  sum.textContent = `${t('turn.trace_label', { n: turn.tool_trace.length, ms: totalMs })}${anyPar ? ` · ${t('turn.trace_parallel')}` : ''}`;
  traceBox.append(sum);
  const ul = document.createElement('ul');
  ul.className = 'moss-tool-trace__list';
  for (const tr of turn.tool_trace) {
    const li = document.createElement('li');
    li.className = 'moss-tool-trace__item fui-num';
    li.dataset.state = tr.status === 'error' ? 'crit' : tr.status === 'running' ? 'warn' : 'ok';
    const argsTxt = tr.args ? ` (${tr.args})` : '';
    const errTxt = tr.error ? ` · ERR: ${tr.error}` : '';
    li.textContent = `${tr.label || tr.name}${argsTxt} · ${tr.status === 'running' ? '…' : `${tr.ms ?? 0}ms`}${errTxt}`;
    ul.append(li);
  }
  traceBox.append(ul);
  return traceBox;
}

export function renderPendingAndReceiptCards(turn) {
  const nodes = [];
  if (turn.status === 'pending') {
    const card = document.createElement('div');
    card.className = 'moss-card';
    card.dataset.state = 'warn';
    const title = turn.desktop_confirmation?.title || t('turn.draft_preview');
    const detail = turn.desktop_confirmation?.detail || turn.preview || '';
    card.innerHTML = `<div class="moss-card__head"><span class="moss-card__title">${escapeHtml(title)}</span><span class="fui-badge" data-state="warn">${escapeHtml(t('level.warn'))}</span></div><p class="moss-card__body"></p>`;
    card.querySelector('.moss-card__body').textContent = detail;
    nodes.push(card);
  }
  if (turn.receipt) {
    const card = document.createElement('div');
    card.className = 'moss-card';
    card.dataset.state = 'ok';
    const linkHtml = turn.receipt.filename
      ? `<a class="fui-chat__attach" href="/drafts/${encodeURIComponent(turn.receipt.filename)}" target="_blank" rel="noopener">${escapeHtml(t('turn.open_draft'))}</a>`
      : '';
    card.innerHTML = `<div class="moss-card__head"><span class="moss-card__title">${escapeHtml(t('turn.draft_receipt'))}</span><span class="fui-badge" data-state="ok">${escapeHtml(t('level.ok'))}</span></div><p class="moss-card__body"></p>${linkHtml}`;
    card.querySelector('.moss-card__body').textContent = turn.receipt.text || '';
    nodes.push(card);
  }
  return nodes;
}

function suggestionState(kind) {
  switch (String(kind || '').toLowerCase()) {
    case 'weather':
    case 'search': return 'data';
    case 'news':
    case 'calendar': return 'intel';
    case 'media': return 'ok';
    case 'system': return 'warn';
    default: return 'info';
  }
}

export function renderFollowUpSuggestions(turn, { isLatestTurn = false, isBusy, onSelect, onError } = {}) {
  const validSuggestions = (isLatestTurn && turn.status === 'replied' && String(turn.reply || '').trim() && Array.isArray(turn.suggestions))
    ? turn.suggestions
      .filter((item) => item && typeof item === 'object' && String(item.label || '').trim() && String(item.prompt || '').trim())
      .slice(0, 3)
    : [];
  if (!validSuggestions.length) return null;

  const sugWrap = document.createElement('div');
  sugWrap.className = 'moss-suggestions';
  sugWrap.setAttribute('role', 'group');
  sugWrap.setAttribute('aria-label', t('turn.suggestions_label'));
  sugWrap.innerHTML = `<div class="moss-suggestions__head"><span class="fui-label moss-suggestions__kicker">${escapeHtml(t('turn.suggestions_label'))}</span></div>`;
  const row = document.createElement('div');
  row.className = 'moss-suggestions__row';
  let chipBusy = false;
  for (const item of validSuggestions) {
    const label = String(item.label).trim();
    const prompt = String(item.prompt).trim();
    const kind = String(item.kind || 'general').trim();
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'moss-suggestion-chip';
    btn.dataset.suggestionKind = kind;
    btn.dataset.state = suggestionState(kind);
    btn.title = prompt;
    btn.innerHTML = `<span class="moss-suggestion-chip__arrow" aria-hidden="true">▸</span>`
      + `<span class="moss-suggestion-chip__text">${escapeHtml(label)}</span>`;
    btn.addEventListener('click', async () => {
      if (chipBusy || isBusy?.()) return;
      chipBusy = true;
      const siblings = [...row.querySelectorAll('button')];
      for (const b of siblings) b.disabled = true;
      try {
        const res = await onSelect?.(prompt, item, turn);
        if (res === false && row.isConnected) {
          chipBusy = false;
          for (const b of siblings) b.disabled = false;
        }
      } catch (err) {
        if (err?.message) onError?.(err.message);
        if (row.isConnected) {
          chipBusy = false;
          for (const b of siblings) b.disabled = false;
        }
      }
    });
    row.append(btn);
  }
  sugWrap.append(row);
  return sugWrap;
}

export function turnStatusLine(turn) {
  const job = getDelegatedJob(turn);
  if (job) {
    const meta = delegatedKindMeta(job.kind);
    if (job.status === 'pending') {
      const base = t(meta.pendingKey);
      return job.label ? `${base} · ${job.label}` : base;
    }
    if (job.status === 'cancelled') return t(meta.cancelledKey);
    if (job.status === 'failed') return turn.error ? '' : t('turn.delegated_failed');
  }
  switch (turn.status) {
    case 'thinking': return t('turn.thinking');
    case 'pending': return turn.desktop_confirmation ? t('turn.pending_desktop') : t('turn.pending_draft');
    case 'saving': return t('turn.saving');
    case 'saved': return turn.reply ? '' : t('turn.saved');
    case 'cancelled': return t('turn.cancelled');
    case 'error': return turn.error ? '' : t('turn.error');
    default: return '';
  }
}

function appendInlineMarkdown(parent, text) {
  const tokenRe = /(\*\*[^*\n]+?\*\*|`[^`\n]+?`|\[[^\]]+\]\(https?:\/\/[^\s)]+\)|https?:\/\/[^\s<>()]+)/g;
  let last = 0;
  let m;
  while ((m = tokenRe.exec(text)) !== null) {
    if (m.index > last) parent.append(document.createTextNode(text.slice(last, m.index)));
    const tok = m[0];
    if (tok.startsWith('**') && tok.endsWith('**')) {
      const strong = document.createElement('strong');
      strong.textContent = tok.slice(2, -2);
      parent.append(strong);
    } else if (tok.startsWith('`') && tok.endsWith('`')) {
      const code = document.createElement('code');
      code.className = 'moss-md-inline-code';
      code.textContent = tok.slice(1, -1);
      parent.append(code);
    } else if (tok.startsWith('[')) {
      const lm = /^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/.exec(tok);
      if (lm) {
        const a = document.createElement('a');
        a.className = 'moss-md-link';
        a.href = lm[2];
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = lm[1];
        parent.append(a);
      } else {
        parent.append(document.createTextNode(tok));
      }
    } else {
      const a = document.createElement('a');
      a.className = 'moss-md-link';
      a.href = tok;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = tok;
      parent.append(a);
    }
    last = m.index + tok.length;
  }
  if (last < text.length) parent.append(document.createTextNode(text.slice(last)));
}

function normalizeCodeLang(raw) {
  const clean = String(raw || '').trim().split(/\s+/)[0].replace(/[^A-Za-z0-9_+#.-]/g, '').slice(0, 20);
  return (clean || 'CODE').toUpperCase();
}

export function renderSafeMarkdown(rawText) {
  const wrap = document.createElement('div');
  wrap.className = 'moss-md';
  const lines = String(rawText ?? '').replace(/\r\n?/g, '\n').split('\n');
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    // 1. Fenced code block ```lang (must match paragraph termination condition `startsWith('```')`)
    const fence = /^```([^\n]*)$/.exec(line.trim());
    if (fence) {
      const langLabel = normalizeCodeLang(fence[1]);
      const buf = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        buf.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      const codeText = buf.join('\n');
      const lineCount = buf.length;
      const block = document.createElement('div');
      block.className = 'moss-md-code moss-code-block';
      if (block.dataset) block.dataset.lang = langLabel.toLowerCase();

      const head = document.createElement('div');
      head.className = 'moss-md-code__head moss-code-block__head';

      const meta = document.createElement('div');
      meta.className = 'moss-code-block__meta';

      const langSpan = document.createElement('span');
      langSpan.className = 'fui-badge fui-num moss-md-code__lang moss-code-block__lang';
      if (langSpan.dataset) langSpan.dataset.state = 'data';
      langSpan.textContent = langLabel;

      const countSpan = document.createElement('span');
      countSpan.className = 'fui-num moss-code-block__lines';
      countSpan.textContent = t('code.lines', { n: lineCount });
      meta.append(langSpan, countSpan);

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'moss-turn-tool-btn moss-code-block__copy';
      if (copyBtn.dataset) copyBtn.dataset.copyCode = 'true';
      copyBtn.textContent = t('code.copy');
      copyBtn.title = t('code.copy');
      let copyTimer = 0;
      copyBtn.addEventListener('click', async () => {
        if (!(await safeCopyText(codeText))) return;
        clearTimeout(copyTimer);
        copyBtn.textContent = t('code.copied');
        if (copyBtn.dataset) {
          copyBtn.dataset.copied = 'true';
          copyBtn.dataset.state = 'ok';
        }
        copyTimer = setTimeout(() => {
          if (copyBtn.isConnected === false) return;
          copyBtn.textContent = t('code.copy');
          if (copyBtn.dataset) {
            delete copyBtn.dataset.copied;
            delete copyBtn.dataset.state;
          }
        }, 1500);
      });
      head.append(meta, copyBtn);

      const pre = document.createElement('pre');
      pre.className = 'moss-code-block__pre';
      const codeEl = document.createElement('code');
      codeEl.textContent = codeText;
      pre.append(codeEl);
      block.append(head, pre);
      wrap.append(block);
      continue;
    }

    // 2. Compact Markdown Table
    if (line.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
      const parseRow = (r) => r.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
      const headers = parseRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        rows.push(parseRow(lines[i]));
        i++;
      }
      const tblWrap = document.createElement('div');
      tblWrap.className = 'moss-md-table-wrap';
      const tbl = document.createElement('table');
      tbl.className = 'moss-md-table';
      const thead = document.createElement('thead');
      const htr = document.createElement('tr');
      for (const h of headers) {
        const th = document.createElement('th');
        appendInlineMarkdown(th, h);
        htr.append(th);
      }
      thead.append(htr);
      const tbody = document.createElement('tbody');
      for (const r of rows) {
        const tr = document.createElement('tr');
        for (let ci = 0; ci < headers.length; ci++) {
          const td = document.createElement('td');
          appendInlineMarkdown(td, r[ci] || '');
          tr.append(td);
        }
        tbody.append(tr);
      }
      tbl.append(thead, tbody);
      tblWrap.append(tbl);
      wrap.append(tblWrap);
      continue;
    }

    // 3. Heading
    const hm = /^(#{1,3})\s+(.+)$/.exec(line.trim());
    if (hm) {
      const h = document.createElement('p');
      h.className = 'moss-md-heading';
      appendInlineMarkdown(h, hm[2]);
      wrap.append(h);
      i++;
      continue;
    }

    // 4. Blockquote
    if (line.trim().startsWith('> ')) {
      const bq = document.createElement('blockquote');
      bq.className = 'moss-md-quote';
      const qLines = [];
      while (i < lines.length && lines[i].trim().startsWith('> ')) {
        qLines.push(lines[i].trim().slice(2));
        i++;
      }
      appendInlineMarkdown(bq, qLines.join('\n'));
      wrap.append(bq);
      continue;
    }

    // 5. Unordered list
    if (/^\s*[-*•]\s+/.test(line)) {
      const ul = document.createElement('ul');
      ul.className = 'moss-md-list';
      while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i])) {
        const li = document.createElement('li');
        appendInlineMarkdown(li, lines[i].replace(/^\s*[-*•]\s+/, ''));
        ul.append(li);
        i++;
      }
      wrap.append(ul);
      continue;
    }

    // 6. Blank line
    if (!line.trim()) {
      i++;
      continue;
    }

    // 7. Regular paragraph (merge consecutive plain lines cleanly)
    const pLines = [];
    const startI = i;
    while (
      i < lines.length && lines[i].trim()
      && !lines[i].trim().startsWith('```')
      && !lines[i].trim().startsWith('> ')
      && !/^(#{1,3})\s+/.test(lines[i].trim())
      && !/^\s*[-*•]\s+/.test(lines[i])
      && !(lines[i].includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1]))
    ) {
      pLines.push(lines[i]);
      i++;
    }
    if (i === startI) {
      pLines.push(lines[i]);
      i++;
    }
    const p = document.createElement('p');
    pLines.forEach((pl, idx) => {
      if (idx > 0) p.append(document.createElement('br'));
      appendInlineMarkdown(p, pl);
    });
    wrap.append(p);
  }
  return wrap;
}
