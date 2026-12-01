/**
 * MOSS 550W Mobile Tactical UI Sub-Controller:
 *  1) Live Tool Execution Steps (`turn.tool_trace` in thinking / done turns)
 *  2) Collapsible Mini Neural Trace Pill + Detail (`turn.trace`, preserving expand state)
 *  3) Smart Follow-up Suggestion Chips (`turn.suggestions`, latest replied turn only, <= 3)
 *  4) Dynamic Tactical Skills Tray (CS syncs `/api/skills`, C gets read-only safe presets, 0 403s)
 *
 * Factory-injected DOM & callbacks — zero bare document.getElementById calls.
 */
import { escapeHtml } from '../hud/utils.js';
import { t } from '../i18n.js';

const C_SAFE_SKILLS = [
  { id: 'c-weather', name: '今日天气', category: 'safe', prompt: '查一下今天的天气和穿衣建议' },
  { id: 'c-news', name: '热点速览', category: 'safe', prompt: '帮我汇总一下今天的重点新闻' },
  { id: 'c-time', name: '校时历法', category: 'safe', prompt: '现在几点了，今天农历星期几' },
  { id: 'c-music', name: '轻音伴听', category: 'safe', prompt: '先放一首舒缓的音乐吧' },
  { id: 'c-caps', name: '能力边界', category: 'safe', prompt: '你现在有哪些可以用的功能' },
];

function traceRouteState(route) {
  const r = String(route || '').toLowerCase();
  if (r.includes('failover') || r.includes('error')) return 'warn';
  if (r === 'local' || r === 'direct_rule' || r === 'direct') return 'ok';
  return 'data';
}

function formatTraceItem(item) {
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

function buildToolStepNode(tr) {
  const row = document.createElement('li');
  row.className = 'm-tool-step fui-num';
  const st = tr?.status === 'error' ? 'crit' : tr?.status === 'running' ? 'warn' : 'ok';
  row.dataset.state = st;

  const nameSpan = document.createElement('span');
  nameSpan.className = 'm-tool-step__name';
  const label = String(tr?.label || tr?.name || 'TOOL').trim();
  const args = tr?.args ? ` (${String(tr.args).slice(0, 36)})` : '';
  nameSpan.textContent = `${label}${args}`;

  const metaSpan = document.createElement('span');
  metaSpan.className = 'm-tool-step__meta';
  if (tr?.status === 'running') {
    metaSpan.textContent = 'RUN…';
  } else if (tr?.status === 'error') {
    metaSpan.textContent = tr?.error ? `ERR · ${String(tr.error).slice(0, 24)}` : 'ERR';
  } else {
    const ms = Number.isFinite(Number(tr?.ms)) ? `${Math.round(Number(tr.ms))}ms` : 'OK';
    metaSpan.textContent = ms;
  }

  row.append(nameSpan, metaSpan);
  return row;
}

export function createMobileTacticalUi({
  skillsToggleBtn,
  skillsTray,
  onSendText,
  onAuthRequired,
}) {
  const expandedTraceIds = new Set();
  let isAdmin = false;
  let trayOpen = false;
  let skillsAbort = null;
  let lastSkillsFetchAt = 0;
  let skillsCache = [];
  let skillsLoading = false;

  function renderSkillsTray() {
    if (!skillsTray) return;
    skillsTray.hidden = !trayOpen;
    if (skillsToggleBtn) {
      skillsToggleBtn.setAttribute('aria-expanded', String(trayOpen));
    }
    if (!trayOpen) return;

    const items = isAdmin ? skillsCache : C_SAFE_SKILLS;
    const roleLabel = isAdmin ? 'CS · 战术技能库' : 'C · 安全快捷指令';
    const countLabel = skillsLoading && isAdmin ? 'SYNC…' : `${items.length} ITEMS`;

    const head = `<div class="m-skills__head">`
      + `<span class="fui-label">${escapeHtml(roleLabel)}</span>`
      + `<span class="fui-badge fui-num" data-state="${isAdmin ? 'act' : 'data'}">${escapeHtml(countLabel)}</span>`
      + `</div>`;

    if (!items.length) {
      const emptyMsg = skillsLoading ? '正在同步 550W 技能库…' : '暂无可用技能';
      skillsTray.innerHTML = `${head}<span class="fui-label">${escapeHtml(emptyMsg)}</span>`;
      return;
    }

    skillsTray.innerHTML = `${head}<div class="m-skills__grid"></div>`;
    const grid = skillsTray.querySelector('.m-skills__grid');
    for (const sk of items.slice(0, 18)) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'm-skills__btn';
      btn.dataset.state = isAdmin ? (sk.category === 'custom' ? 'act' : 'ok') : 'data';
      btn.textContent = String(sk.name || sk.slug || 'SKILL').slice(0, 18);
      btn.title = String(sk.description || sk.prompt || '');
      btn.addEventListener('click', () => {
        const prompt = String(sk.prompt || '').trim();
        if (!prompt) return;
        if (isAdmin && typeof sk.id === 'number') {
          void fetch('/api/skills', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ mark_used: sk.id }),
          }).catch(() => {});
        }
        setTrayOpen(false);
        void onSendText?.(prompt);
      });
      grid.append(btn);
    }
  }

  function setTrayOpen(next) {
    trayOpen = Boolean(next);
    if (trayOpen && isAdmin && (!skillsCache.length || Date.now() - lastSkillsFetchAt > 15000)) {
      void loadAdminSkills();
    }
    renderSkillsTray();
  }

  async function loadAdminSkills({ force = false } = {}) {
    if (!isAdmin) return;
    if (skillsLoading && !force) return;
    if (skillsAbort) {
      skillsAbort.abort();
      skillsAbort = null;
    }
    skillsAbort = new AbortController();
    skillsLoading = true;
    if (trayOpen) renderSkillsTray();
    try {
      const resp = await fetch('/api/skills', { cache: 'no-store', signal: skillsAbort.signal });
      if (resp.status === 401) {
        onAuthRequired?.('需要重新验证 4 位授权码');
        return;
      }
      if (!resp.ok) return;
      const data = await resp.json().catch(() => null);
      if (!isAdmin) return;
      skillsCache = Array.isArray(data?.skills) ? data.skills : [];
      lastSkillsFetchAt = Date.now();
    } catch {
      /* ignore aborted or transient network errors */
    } finally {
      skillsLoading = false;
      if (trayOpen) renderSkillsTray();
    }
  }

  skillsToggleBtn?.addEventListener('click', () => {
    setTrayOpen(!trayOpen);
  });

  function renderToolSteps(turn) {
    const list = Array.isArray(turn?.tool_trace) ? turn.tool_trace : [];
    if (!list.length) return null;

    if (turn.status === 'thinking' || turn.status === 'pending' || turn.status === 'saving') {
      const box = document.createElement('div');
      box.className = 'm-tool-steps';
      box.setAttribute('aria-label', '实时工具执行');
      const ul = document.createElement('ul');
      ul.className = 'm-tool-steps__list';
      for (const tr of list) ul.append(buildToolStepNode(tr));
      box.append(ul);
      return box;
    }

    if (turn.trace && typeof turn.trace === 'object') {
      return null;
    }

    const details = document.createElement('details');
    details.className = 'm-tool-steps';
    const totalMs = list.reduce((acc, item) => acc + (Number(item?.ms) || 0), 0);
    const sum = document.createElement('summary');
    sum.className = 'm-tool-steps__sum fui-num';
    sum.textContent = t('turn.trace_label', { n: list.length, ms: Math.round(totalMs) });
    const ul = document.createElement('ul');
    ul.className = 'm-tool-steps__list';
    for (const tr of list) ul.append(buildToolStepNode(tr));
    details.append(sum, ul);
    return details;
  }

  function renderMiniTrace(turn) {
    const tr = turn?.trace;
    if (!tr || typeof tr !== 'object' || turn?.status === 'thinking') return null;

    const tid = String(turn.id || '');
    const routeRaw = String(tr.route || 'local').trim();
    const routeCode = routeRaw.toUpperCase();
    const routeState = traceRouteState(routeRaw);
    const provider = String(tr.provider || '').trim();
    const model = String(tr.model || '').trim();
    const msVal = Number.isFinite(Number(tr.reply_ms))
      ? Math.round(Number(tr.reply_ms))
      : (Number.isFinite(Number(turn.reply_ms)) ? Math.round(Number(turn.reply_ms)) : null);

    const tools = (Array.isArray(tr.tools) ? tr.tools : []).map(formatTraceItem).filter(Boolean);
    const soulHits = (Array.isArray(tr.soul_hits) ? tr.soul_hits : []).map(formatTraceItem).filter(Boolean);
    const sagHits = (Array.isArray(tr.sag_hits) ? tr.sag_hits : []).map(formatTraceItem).filter(Boolean);
    const rsiApplied = (Array.isArray(tr.rsi_applied) ? tr.rsi_applied : []).map(formatTraceItem).filter(Boolean);
    const rsiSuppressed = (Array.isArray(tr.rsi_suppressed) ? tr.rsi_suppressed : []).map(formatTraceItem).filter(Boolean);

    const pillParts = [routeCode];
    if (msVal !== null) pillParts.push(`${msVal}ms`);
    if (tools.length) pillParts.push(t('trace.badge_tools', { n: tools.length }));
    if (soulHits.length) pillParts.push(`SOUL ${soulHits.length}`);
    if (sagHits.length) pillParts.push(`SAG ${sagHits.length}`);
    if (rsiApplied.length) pillParts.push(`RSI +${rsiApplied.length}`);
    if (rsiSuppressed.length) pillParts.push(`BLK ${rsiSuppressed.length}`);

    const isOpen = expandedTraceIds.has(tid);
    const wrap = document.createElement('div');
    wrap.className = 'm-trace';
    wrap.dataset.state = routeState;

    const pill = document.createElement('button');
    pill.type = 'button';
    pill.className = 'm-trace-pill fui-num';
    pill.setAttribute('aria-expanded', String(isOpen));
    pill.innerHTML = `<span class="m-trace-pill__text">${escapeHtml(pillParts.join(' · '))}</span>`
      + `<span class="m-trace-pill__chev" aria-hidden="true">${isOpen ? '▾' : '▸'}</span>`;

    const detail = document.createElement('div');
    detail.className = 'm-trace-detail';
    detail.hidden = !isOpen;

    const engineLabel = [provider ? provider.toUpperCase() : '', model].filter(Boolean).join(' / ') || '—';
    const toolTraceItems = Array.isArray(turn.tool_trace) ? turn.tool_trace : [];
    const toolChips = toolTraceItems.length
      ? toolTraceItems.slice(0, 8).map((item) => {
        const st = item?.status === 'error' ? 'warn' : 'ok';
        const ms = Number.isFinite(Number(item?.ms)) ? ` ${Math.round(Number(item.ms))}ms` : '';
        return `<span class="m-trace-chip fui-num" data-state="${st}">${escapeHtml(`${item?.label || item?.name || 'TOOL'}${ms}`)}</span>`;
      }).join('')
      : (tools.length
        ? tools.slice(0, 8).map((name) => `<span class="m-trace-chip fui-num" data-state="ok">${escapeHtml(name)}</span>`).join('')
        : `<span class="fui-num">${escapeHtml(t('trace.none'))}</span>`);

    const makeSection = (label, arr, state) => {
      if (!arr.length) return '';
      const chips = arr.slice(0, 6).map((x) => `<span class="m-trace-chip" data-state="${state}">${escapeHtml(x)}</span>`).join('');
      return `<div class="m-trace-detail__row"><span class="fui-label">${escapeHtml(label)}</span><div class="m-trace-detail__chips">${chips}</div></div>`;
    };

    detail.innerHTML = `<div class="m-trace-detail__row fui-num">`
      + `<span class="fui-label">${escapeHtml(t('trace.route'))}</span><span>${escapeHtml(routeCode)}</span>`
      + `<span class="fui-label">${escapeHtml(t('trace.provider'))}</span><span>${escapeHtml(engineLabel)}</span>`
      + (msVal !== null ? `<span class="fui-label">${escapeHtml(t('trace.latency'))}</span><span>${msVal}ms</span>` : '')
      + `</div>`
      + `<div class="m-trace-detail__row"><span class="fui-label">${escapeHtml(t('trace.tools'))}</span><div class="m-trace-detail__chips">${toolChips}</div></div>`
      + makeSection('SOUL', soulHits, 'data')
      + makeSection('SAG', sagHits, 'data')
      + makeSection('RSI +', rsiApplied, 'ok')
      + makeSection('RSI BLK', rsiSuppressed, 'warn');

    pill.addEventListener('click', () => {
      const nextOpen = detail.hidden;
      detail.hidden = !nextOpen;
      pill.setAttribute('aria-expanded', String(nextOpen));
      const chev = pill.querySelector('.m-trace-pill__chev');
      if (chev) chev.textContent = nextOpen ? '▾' : '▸';
      if (tid) {
        if (nextOpen) expandedTraceIds.add(tid);
        else expandedTraceIds.delete(tid);
      }
    });

    wrap.append(pill, detail);
    return wrap;
  }

  return {
    setRole(nextIsAdmin) {
      const admin = Boolean(nextIsAdmin);
      if (admin === isAdmin && (!admin || lastSkillsFetchAt > 0)) {
        renderSkillsTray();
        return;
      }
      isAdmin = admin;
      if (!isAdmin) {
        if (skillsAbort) {
          skillsAbort.abort();
          skillsAbort = null;
        }
        skillsCache = [];
        lastSkillsFetchAt = 0;
        skillsLoading = false;
        renderSkillsTray();
        return;
      }
      renderSkillsTray();
      void loadAdminSkills({ force: true });
    },
    buildTurnSig(turn) {
      const tt = Array.isArray(turn?.tool_trace)
        ? turn.tool_trace.map((x) => `${x?.id || ''}:${x?.name || ''}:${x?.status || ''}:${x?.ms ?? ''}:${x?.error || ''}`).join(';')
        : '';
      const tr = turn?.trace && typeof turn.trace === 'object' ? JSON.stringify(turn.trace) : '';
      return `${tt}|${tr}`;
    },
    renderToolSteps(bodyEl, turn) {
      const node = renderToolSteps(turn);
      if (node && bodyEl) bodyEl.append(node);
    },
    renderMiniTrace(bodyEl, turn) {
      const node = renderMiniTrace(turn);
      if (node && bodyEl) bodyEl.append(node);
    },
    syncSuggestions(msgEl, turn, isLatest) {
      if (!msgEl) return;
      const existing = msgEl.querySelector('.m-suggest');
      const canShow = Boolean(isLatest && turn?.status === 'replied' && turn?.reply && Array.isArray(turn?.suggestions) && turn.suggestions.length);
      if (!canShow) {
        existing?.remove();
        return;
      }
      const items = turn.suggestions
        .filter((s) => s && typeof s === 'object' && (String(s.prompt || '').trim() || String(s.label || '').trim()))
        .slice(0, 3);
      if (!items.length) {
        existing?.remove();
        return;
      }
      const sig = JSON.stringify(items.map((s) => [s.label || '', s.prompt || '', s.kind || '']));
      if (existing && existing.dataset.sugSig === sig) return;

      const wrap = document.createElement('div');
      wrap.className = 'm-suggest';
      wrap.dataset.sugSig = sig;
      wrap.setAttribute('aria-label', '智能追问');
      for (const item of items) {
        const prompt = String(item.prompt || item.label || '').trim();
        const label = String(item.label || item.prompt || '').trim().slice(0, 20);
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'm-suggest__chip';
        chip.dataset.kind = String(item.kind || 'general');
        chip.textContent = label;
        chip.title = prompt;
        chip.setAttribute('aria-label', prompt);
        chip.addEventListener('click', () => {
          void onSendText?.(prompt);
        });
        wrap.append(chip);
      }
      if (existing) existing.replaceWith(wrap);
      else msgEl.append(wrap);
    },
    reset() {
      expandedTraceIds.clear();
      setTrayOpen(false);
    },
    teardown() {
      if (skillsAbort) {
        skillsAbort.abort();
        skillsAbort = null;
      }
    },
  };
}
