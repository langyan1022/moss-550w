/**
 * WE2 MOSS 550W Core Dialogue Terminal View (Centre Wing) — Full Parity.
 *
 * Exports:
 *   createDialogueView(rootEl, {
 *     api, onSpeak, onOpenMedia, onOpenViewer, onOpenChats,
 *     onToggleMic, onToggleAutoSpeak, onCaptureCamera, onSlashCommand,
 *     onOpenBrain, onToast, onLog
 *   }) -> {
 *     renderState(state, meta), setAuthRole(role), setPhase(phase),
 *     focusInput(), appendPrompt(text), fillComposer(text, opts), submitText(text),
 *     setMicActive(on), setAutoSpeak(on),
 *     captureScreenToComposer(), attachCapturedDataUrl(dataUrl, name, opts), openWindowRead(),
 *     destroy()
 *   }
 */
import { copyText, escapeHtml, isTrustedBilibiliUrl, renderMarkdown } from './markdown.js';

const THINK_STAGES = [
  { id: 'perceive',   code: '01', label: '感知' },
  { id: 'memory',     code: '02', label: '记忆' },
  { id: 'route',      code: '03', label: '路由' },
  { id: 'tools',      code: '04', label: '工具' },
  { id: 'synthesize', code: '05', label: '综合' },
  { id: 'affect',     code: '06', label: '情感' },
];

const EMOTION_FILTERS = [
  { id: 'all',     label: 'ALL' },
  { id: 'core',    label: '核心' },
  { id: 'warmth',  label: '温暖' },
  { id: 'joy',     label: '喜悦' },
  { id: 'wonder',  label: '惊奇' },
  { id: 'gravity', label: '凝重' },
];

const SLASH_COMMANDS = [
  { cmd: '/new',      label: '开启新会话',                    action: 'new' },
  { cmd: '/bay',      label: '打开 / 切换独立光学检视舱 BAY',  action: 'bay' },
  { cmd: '/layout',   label: '切换布局 (/layout a | b)',       action: 'layout' },
  { cmd: '/zen',      label: '切换沉浸专注模式 (Alt+Z)',       action: 'zen' },
  { cmd: '/live',     label: '切换云端全双工 LIVE',            action: 'live' },
  { cmd: '/duplex',   label: '切换本机连续双工',                action: 'duplex' },
  { cmd: '/mute',     label: '切换播报静音',                    action: 'mute' },
  { cmd: '/brain',    label: '打开 550W 大脑中枢',              action: 'brain', csOnly: true },
  { cmd: '/settings', label: '打开系统与语音设置',              action: 'settings' },
  { cmd: '/badge',    label: '查看/编辑人员工牌',               action: 'badge' },
  { cmd: '/wall',     label: '打开 16:9 态势大屏',              action: 'wall' },
  { cmd: '/sim',      label: '切换离线演练 / LIVE',             action: 'sim' },
  { cmd: '/clear',    label: '清空并新建对话',                  action: 'clear' },
  { cmd: '/screen',   label: '屏幕截图提问 (Alt+S)',            action: 'screen' },
  { cmd: '/cam',      label: '打开 / 关闭光学摄像头预览舱',     action: 'cam' },
  { cmd: '/gesture',  label: '开关 550W 手势控机舱 (Alt+G)',    action: 'gesture' },
  { cmd: '/winread',  label: '读取当前授权窗口',                action: 'winread', csOnly: true },
  { cmd: '/brief',    label: '生成当前态势简报',                prompt: '请给我一份当前时刻的态势简报' },
  { cmd: '/music',    label: '随机点播一首歌',                  prompt: '先来首歌吧' },
];

const FAILED_SLIP_COVERS = new Set();

const QUICK_PROMPTS = [
  { label: '查询上海天气', prompt: '明天上海天气怎么样？' },
  { label: '本机状态概览', prompt: '现在几点、电脑还有多少电、音量多大？' },
  { label: '550W 诗词朗诵', prompt: '朗诵王之涣的《登鹳雀楼》。' },
  { label: '起草核对清单', prompt: '帮我保存一份本地草稿，内容逐字写：550W 控制台巡检清单' },
];

const MAX_ATTACH_BYTES = 11 * 1024 * 1024;
const WINDOW_READ_TTL_MS = 120_000;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]', 'localhost']);

let opSeq = 1;
function nextOperationId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().replaceAll('-', '');
  }
  opSeq += 1;
  return `we2-${Date.now().toString(36)}-${opSeq}`;
}

export function stripEmoTags(raw) {
  return String(raw || '')
    .replace(/\[(?:emo|emotion)\s*[:=]\s*[^\]]+\]\s*/gi, '')
    .replace(/\[(?:emo|emotion)\s*[:=][^\]]*$/gi, '')
    .trim();
}

function formatClock(iso) {
  if (!iso) return '--:--:--';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '--:--:--';
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function safeResourceUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.startsWith('/') && !s.startsWith('//')) return s;
  return /^(?:https?:|blob:)/i.test(s) ? s : '';
}

function getDelegatedJob(turn) {
  if (!turn || typeof turn !== 'object') return null;
  if (turn.delegated_job && typeof turn.delegated_job === 'object') {
    return {
      kind: String(turn.delegated_job.kind || (turn.weather_job ? 'weather' : 'web_search')),
      status: String(turn.delegated_job.status || 'pending'),
      label: String(turn.delegated_job.label || ''),
      late: Boolean(turn.delegated_job.late || turn.weather_job?.late),
    };
  }
  if (turn.weather_job && typeof turn.weather_job === 'object') {
    return {
      kind: 'weather',
      status: String(turn.weather_job.status || 'pending'),
      label: String(turn.weather_job.label || turn.weather_job.city || turn.weather?.city || ''),
      late: Boolean(turn.weather_job.late),
    };
  }
  return null;
}

function mergeActiveTools(thinkingTools, liveOpsTools, toolTrace) {
  const byKey = new Map();
  const push = (raw, prefer) => {
    if (!raw) return;
    if (typeof raw === 'string') {
      const name = raw.trim();
      if (!name) return;
      if (!byKey.has(name)) byKey.set(name, { name, label: name, status: 'running', ms: null });
      return;
    }
    if (typeof raw === 'object') {
      const name = String(raw.name || raw.id || raw.label || '').trim();
      const label = String(raw.label || raw.name || '').trim();
      if (!name && !label) return;
      const key = name || label;
      const prev = byKey.get(key) || {};
      const status = String(raw.status || prev.status || 'ok').trim().toLowerCase();
      const ms = Number.isFinite(Number(raw.ms)) ? Math.round(Number(raw.ms)) : (prev.ms ?? null);
      byKey.set(key, {
        name: name || prev.name || label,
        label: prefer || !prev.label ? (label || prev.label || name) : prev.label,
        status,
        ms,
      });
    }
  };
  if (Array.isArray(thinkingTools)) thinkingTools.forEach((x) => push(x, false));
  if (Array.isArray(toolTrace)) toolTrace.forEach((x) => push(x, true));
  if (Array.isArray(liveOpsTools)) liveOpsTools.forEach((x) => push(x, true));
  return [...byKey.values()];
}

function formatTraceEntry(item) {
  if (item == null) return '';
  if (typeof item === 'string' || typeof item === 'number') return String(item);
  if (typeof item !== 'object') return '';
  if (item.rule) return `${item.id ? `L#${item.id} ` : ''}${item.rule}`;
  if (item.key && item.value) return `${item.key}: ${item.value}`;
  if (item.title) return `${item.id ? `E#${item.id} ` : ''}${item.title}`;
  if (item.name && item.ms != null) return `${item.name} (${Math.round(Number(item.ms))}ms)`;
  return String(item.name || item.label || item.statement || item.summary || '');
}

function readDataUrlParts(dataUrl) {
  const s = String(dataUrl || '').trim();
  const match = /^data:([^;]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(s);
  if (!match) return null;
  const b64 = match[2].replace(/\s+/g, '');
  const pad = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  const size = Math.max(1, Math.floor((b64.length * 3) / 4) - pad);
  return { mime: match[1] || 'image/png', b64, size, dataUrl: `data:${match[1]};base64,${b64}` };
}

function fileToAttachment(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = String(reader.result || '');
      const idx = res.indexOf(',');
      const b64 = idx >= 0 ? res.slice(idx + 1) : res;
      resolve({ data_b64: b64, dataUrl: (file.type || '').startsWith('image/') ? res : '' });
    };
    reader.onerror = () => reject(new Error('附件读取失败'));
    reader.readAsDataURL(file);
  });
}

function buildBilibiliUrl(item) {
  const bvid = String(item?.bvid || '').trim();
  if (/^BV[0-9A-Za-z]{10}$/.test(bvid)) {
    const candidate = `https://player.bilibili.com/player.html?bvid=${encodeURIComponent(bvid)}&high_quality=1&danmaku=0`;
    return isTrustedBilibiliUrl(candidate) ? candidate : '';
  }
  const url = String(item?.embed_url || item?.url || '').trim();
  return isTrustedBilibiliUrl(url) ? url : '';
}

function stopStreamTracks(stream) {
  const tracks = typeof stream?.getTracks === 'function' ? stream.getTracks() : [];
  for (const track of tracks) {
    try { track?.stop?.(); } catch { /* ignore */ }
  }
}

/* ── Safe Recursive-Descent Evaluator (Zero eval / Zero new Function) ── */
function safeEvalExpr(expr, vars) {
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

function renderSafeWidget(widget) {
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

export function createDialogueView(rootEl, {
  api,
  onSpeak,
  onOpenMedia,
  onOpenViewer,
  onOpenChats,
  onToggleMic,
  onToggleAutoSpeak,
  onCaptureCamera,
  onSlashCommand,
  onOpenBrain,
  onToast,
  onLog,
} = {}) {
  if (!rootEl) {
    return {
      renderState() {},
      setAuthRole() {},
      setPhase() {},
      focusInput() {},
      appendPrompt() {},
      fillComposer() {},
      submitText() {},
      setMicActive() {},
      setAutoSpeak() {},
      captureScreenToComposer: async () => false,
      attachCapturedDataUrl: () => false,
      openWindowRead: async () => {},
      destroy() {},
    };
  }

  let authRole = document.body?.dataset?.authRole || 'C';
  let currentPhase = 'standby';
  let latestState = null;
  let latestMeta = { loading: true };
  let sending = false;
  let activeEmoFamily = 'all';
  let pendingAttachment = null; // { name, mime, size, data_b64, dataUrl }
  let pendingScrollBottom = false;
  let lastTurnKey = '';
  let lastChatId = '';
  const expandedTraceTurns = new Set();

  // Window-Read inline composer preview state
  let activeWinRead = null; // { title, text, expiresAt, timerId }
  // Turn-bound /api/desktop/window-read/{turnId} cache
  const turnWinReadCache = new Map(); // turnId -> { text, errorMsg, expiresAt, timer, abort }

  rootEl.innerHTML = `
    <div class="we2-dlg">
      <div class="we2-dlg__head" data-dlg-drag-handle>
        <div class="we2-section" data-tone="ueg">
          <span class="we2-dlg__grip" aria-hidden="true" title="拖拽移动对话框位置 · 双击归位">⋮⋮</span>
          <span class="we2-section__idx">00</span>
          <span class="we2-section__title"><b data-dlg-title>核心终端</b><span data-dlg-subtitle>SYSTEM CONSOLE</span></span>
          <span class="we2-section__rule"></span>
          <span class="we2-section__meta" data-dlg-meta>INIT</span>
        </div>
        <div class="we2-dlg__head-actions">
          <span class="we2-dot" data-dlg-dot data-state="stale" aria-hidden="true"></span>
          <button type="button" class="we2-key we2-moss-key-sm we2-dlg__cinema-reset" data-dlg-cinema-reset hidden title="重置对话框位置回居中底部">⌖ 归位</button>
          <button type="button" class="we2-key we2-moss-key-sm we2-dlg__cinema-toggle" data-dlg-cinema-log aria-pressed="false" title="在电影字幕模式与完整历史记录间切换">▴ 展开历史</button>
          <button type="button" class="we2-key we2-moss-key-sm we2-moss-key-ghost" data-dlg-chats title="打开会话列表">会话</button>
          <button type="button" class="we2-key we2-moss-key-sm" data-dlg-new title="新建对话">+ 新会话</button>
        </div>
      </div>

      <!-- Precision Slim Emotion Resonance Filter Strip + Live Micro-Spectrum -->
      <div class="we2-dlg__emo-bar" data-emo-bar role="group" aria-label="情绪共鸣筛选">
        <span class="we2-dlg__emo-lbl">RESONANCE · 情绪滤波</span>
        <div class="we2-dlg__emo-tabs">
          ${EMOTION_FILTERS.map((f) => (
            `<button type="button" class="we2-dlg__emo-btn" data-emo-family="${f.id}" aria-pressed="${f.id === 'all' ? 'true' : 'false'}">${f.label}</button>`
          )).join('')}
        </div>
        <canvas class="we2-dlg__res-canvas" data-dlg-resonance width="112" height="14" aria-hidden="true"></canvas>
        <span class="we2-dlg__emo-count" data-emo-count></span>
      </div>

      <div class="we2-dlg__viewport">
        <div class="we2-dlg__stream we2-moss-scroll" data-dlg-stream aria-live="polite"></div>
        <div class="we2-ruler we2-dlg__ruler" data-axis="y" aria-hidden="true"></div>
      </div>

      <!-- MCP Interactive Elicitations & Running Task Rack (hidden when empty) -->
      <div class="we2-ops__block we2-dlg__mcp-rack" data-mcp-rack hidden></div>

      <!-- Authorized Windows Window-Read Preview Card -->
      <div class="we2-tcard we2-dlg__winread" data-winread-card data-tone="ueg" hidden>
        <div class="we2-tcard__head">
          <span class="we2-tcard__title" data-winread-title>窗口读取预览 · WINDOW READ</span>
          <span class="we2-tag" data-state="live" data-winread-ttl>TTL 120s</span>
        </div>
        <pre class="we2-tcard__pre we2-dlg__winread-pre" data-winread-text></pre>
        <div class="we2-ops__form-row" data-winread-reply-row hidden>
          <input type="text" class="we2-input" data-winread-goal placeholder="补充回复要求（可选，如：周四不行改周五）">
          <button type="button" class="we2-key we2-moss-key-sm" data-tone="primary" data-winread-send-reply>生成回复</button>
        </div>
        <div class="we2-keys">
          <button type="button" class="we2-key we2-moss-key-sm" data-tone="focus" data-winread-ask>问这段内容</button>
          <button type="button" class="we2-key we2-moss-key-sm" data-winread-reply>帮我回复</button>
          <button type="button" class="we2-key we2-moss-key-sm" data-winread-cancel>取消</button>
        </div>
      </div>

      <form class="we2-composer" data-dlg-form autocomplete="off">
        <!-- Slash Command Autocomplete -->
        <div class="we2-ops__list we2-composer__slash" data-slash-menu hidden></div>

        <div class="we2-composer__attach-bar" data-attach-bar hidden>
          <span class="we2-composer__attach-info">
            <img class="we2-composer__attach-thumb" data-attach-thumb alt="附件预览" hidden>
            <span data-attach-name></span>
          </span>
          <button type="button" class="we2-key we2-moss-key-xs" data-attach-clear>移除</button>
        </div>

        <!-- Quiet Utility Ribbon above OP> Terminal Input -->
        <div class="we2-composer__ribbon">
          <div class="we2-composer__tools">
            <input type="file" data-attach-file hidden accept="image/*,.txt,.md,.json,.csv,.pdf,.docx,.py,.js,.ts,.html,.css,.log">
            <button type="button" class="we2-composer__tool" data-btn-attach title="附加文件或图片">附件</button>
            <button type="button" class="we2-composer__tool" data-btn-screen title="屏幕截图识图 (Alt+S)">截屏</button>
            <button type="button" class="we2-composer__tool" data-btn-camera title="摄像头拍照识图">镜头</button>
            <button type="button" class="we2-composer__tool" data-btn-winread data-cs-only="true" title="读取授权窗口正文 (CS)">窗读</button>
          </div>
          <span class="we2-composer__model" data-composer-model>—</span>
        </div>

        <div class="we2-composer__row">
          <span class="we2-composer__prompt" aria-hidden="true">OP&gt;<i class="we2-prompt-caret"></i></span>
          <textarea class="we2-composer__input" data-dlg-input rows="1" placeholder="输入指令或 / 命令 · Enter 发送 · Ctrl+V 贴图" aria-label="操作员终端指令输入"></textarea>
          <div class="we2-composer__controls">
            <button type="button" class="we2-key we2-moss-key-sm" data-tone="alert" data-btn-abort hidden>ABORT</button>
            <button type="submit" class="we2-key we2-moss-key-sm we2-composer__exec" data-tone="primary" data-btn-exec>EXEC</button>
          </div>
        </div>
        <div class="we2-composer__meta">
          <span class="we2-composer__bus"><span class="we2-dot" data-composer-bus-dot data-state="live" aria-hidden="true"></span><span data-composer-hint>READY · 550W QUANTUM LINK</span></span>
          <span class="we2-composer__keys-hint">ENTER EXEC · SHIFT+ENTER LF · / CMD</span>
        </div>
      </form>
    </div>
  `;

  const dlgRootEl = rootEl.querySelector('.we2-dlg');
  const titleEl = rootEl.querySelector('[data-dlg-title]');
  const metaEl = rootEl.querySelector('[data-dlg-meta]');
  const dotEl = rootEl.querySelector('[data-dlg-dot]');
  const emoBarEl = rootEl.querySelector('[data-emo-bar]');
  const emoBtns = [...rootEl.querySelectorAll('[data-emo-family]')];
  const resCanvasEl = rootEl.querySelector('[data-dlg-resonance]');
  const emoCountEl = rootEl.querySelector('[data-emo-count]');
  const streamEl = rootEl.querySelector('[data-dlg-stream]');
  const mcpRackEl = rootEl.querySelector('[data-mcp-rack]');
  const winReadCard = rootEl.querySelector('[data-winread-card]');
  const winReadTitleEl = rootEl.querySelector('[data-winread-title]');
  const winReadTtlEl = rootEl.querySelector('[data-winread-ttl]');
  const winReadTextEl = rootEl.querySelector('[data-winread-text]');
  const winReadReplyRow = rootEl.querySelector('[data-winread-reply-row]');
  const winReadGoalInput = rootEl.querySelector('[data-winread-goal]');
  const winReadSendReplyBtn = rootEl.querySelector('[data-winread-send-reply]');
  const winReadAskBtn = rootEl.querySelector('[data-winread-ask]');
  const winReadReplyBtn = rootEl.querySelector('[data-winread-reply]');
  const winReadCancelBtn = rootEl.querySelector('[data-winread-cancel]');
  const slashMenuEl = rootEl.querySelector('[data-slash-menu]');
  const formEl = rootEl.querySelector('[data-dlg-form]');
  const inputEl = rootEl.querySelector('[data-dlg-input]');
  const attachBarEl = rootEl.querySelector('[data-attach-bar]');
  const attachThumbEl = rootEl.querySelector('[data-attach-thumb]');
  const attachNameEl = rootEl.querySelector('[data-attach-name]');
  const attachClearBtn = rootEl.querySelector('[data-attach-clear]');
  const attachFileEl = rootEl.querySelector('[data-attach-file]');
  const attachBtn = rootEl.querySelector('[data-btn-attach]');
  const screenBtn = rootEl.querySelector('[data-btn-screen]');
  const cameraBtn = rootEl.querySelector('[data-btn-camera]');
  const winReadBtn = rootEl.querySelector('[data-btn-winread]');
  const micBtn = rootEl.querySelector('[data-btn-mic]');
  const autoSpeakBtn = rootEl.querySelector('[data-btn-autospeak]');
  const abortBtn = rootEl.querySelector('[data-btn-abort]');
  const execBtn = rootEl.querySelector('[data-btn-exec]');
  const newChatBtn = rootEl.querySelector('[data-dlg-new]');
  const chatsBtn = rootEl.querySelector('[data-dlg-chats]');
  const cinemaLogBtn = rootEl.querySelector('[data-dlg-cinema-log]');
  const hintEl = rootEl.querySelector('[data-composer-hint]');
  const busDotEl = rootEl.querySelector('[data-composer-bus-dot]');
  const modelEl = rootEl.querySelector('[data-composer-model]');

  // Live Fine-Band Resonance Micro-Spectrum (WE2 instrument-motion 00:44-00:45.5)
  const reducedMotionQuery = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };
  let resRaf = 0;
  let resLastTs = 0;
  let resDestroyed = false;

  function drawResonanceStrip(now = 0) {
    if (!resCanvasEl || resDestroyed) return;
    const w = 92;
    const h = 14;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    if (resCanvasEl.width !== Math.round(w * dpr) || resCanvasEl.height !== Math.round(h * dpr)) {
      resCanvasEl.width = Math.round(w * dpr);
      resCanvasEl.height = Math.round(h * dpr);
    }
    const ctx = resCanvasEl.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const cs = getComputedStyle(resCanvasEl);
    const tok = (n, fb) => cs.getPropertyValue(n).trim() || fb;
    const cLine = tok('--we2-line-2', '#283340');
    const cInk = tok('--we2-ink', '#f5f8fa');
    const cAccent = currentPhase === 'thinking'
      ? tok('--we2-signal', '#f5b938')
      : currentPhase === 'speaking' || currentPhase === 'takeover'
        ? tok('--we2-eye', '#e5281b')
        : currentPhase === 'listening'
          ? tok('--we2-ok', '#46d99a')
          : tok('--we2-ueg', '#7bc9e8');

    const frozen = document.documentElement?.dataset?.frozen === 'true' || reducedMotionQuery.matches;
    const speed = currentPhase === 'thinking' ? 0.0042 : currentPhase === 'speaking' ? 0.0052 : 0.0017;
    const t = frozen ? 1.2 : now * speed;

    // Fine horizontal center baseline
    ctx.fillStyle = cLine;
    ctx.fillRect(0, Math.floor(h / 2), w, 1);

    // 23 variable-height vertical hairline ticks denser & taller at active center
    const count = 23;
    const span = w / count;
    const crestPos = ((t * 3.1) % (count + 6)) - 3;
    for (let i = 0; i < count; i += 1) {
      const centerDist = Math.abs(i - (count - 1) * 0.5) / (count * 0.5);
      const bell = Math.exp(-centerDist * centerDist * 2.4);
      const wave = 0.42 + 0.58 * Math.abs(Math.sin(t * 1.6 + i * 0.55));
      const crestBoost = Math.max(0, 1 - Math.abs(i - crestPos) / 2.8) * 0.45;
      const amp = Math.min(1, 0.16 + bell * wave * 0.72 + crestBoost);
      const bh = Math.max(2, Math.round(amp * (h - 2)));
      const x = Math.round(i * span + span * 0.5);
      const y = Math.round((h - bh) / 2);
      ctx.fillStyle = crestBoost > 0.22 || (centerDist < 0.22 && amp > 0.72) ? cInk : cAccent;
      ctx.globalAlpha = 0.35 + amp * 0.65;
      ctx.fillRect(x, y, 1, bh);
    }
    ctx.globalAlpha = 1;
  }

  function tickResonance(now) {
    resRaf = 0;
    if (resDestroyed) return;
    const frozen = document.documentElement?.dataset?.frozen === 'true' || reducedMotionQuery.matches;
    if (frozen || document.hidden) {
      drawResonanceStrip(0);
      return;
    }
    if (now - resLastTs >= 75) {
      resLastTs = now;
      drawResonanceStrip(now);
    }
    resRaf = requestAnimationFrame(tickResonance);
  }

  function startResonanceLoop() {
    if (resDestroyed || resRaf || !resCanvasEl) return;
    if (document.documentElement?.dataset?.frozen === 'true' || reducedMotionQuery.matches) {
      drawResonanceStrip(0);
      return;
    }
    resRaf = requestAnimationFrame(tickResonance);
  }

  const onDlgFreeze = () => {
    if (document.documentElement?.dataset?.frozen === 'true') {
      if (resRaf) { cancelAnimationFrame(resRaf); resRaf = 0; }
      drawResonanceStrip(0);
    } else {
      startResonanceLoop();
    }
  };
  document.documentElement.addEventListener('we2:freeze', onDlgFreeze);
  startResonanceLoop();

  const isAdmin = () => authRole === 'CS';

  async function fetchJson(url, opts = {}) {
    const resp = await fetch(url, {
      cache: 'no-store',
      ...opts,
      headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    });
    const data = await resp.json().catch(() => ({}));
    if (resp.status === 401 && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('moss-auth-required'));
    }
    if (!resp.ok) throw new Error(data.error || data.detail || `HTTP ${resp.status}`);
    return data;
  }

  function scrollToBottom(force = false) {
    if (!streamEl) return;
    if (streamEl.clientHeight <= 0) {
      pendingScrollBottom = true;
      return;
    }
    const nearBottom = (streamEl.scrollHeight - streamEl.scrollTop - streamEl.clientHeight) < 120;
    if (force || nearBottom) {
      streamEl.scrollTop = streamEl.scrollHeight;
    }
    pendingScrollBottom = false;
  }

  const resizeObserver = typeof ResizeObserver === 'function'
    ? new ResizeObserver(() => {
        if (pendingScrollBottom && streamEl.clientHeight > 0) {
          streamEl.scrollTop = streamEl.scrollHeight;
          pendingScrollBottom = false;
        }
      })
    : null;
  if (resizeObserver && streamEl) resizeObserver.observe(streamEl);

  function autoResizeInput() {
    if (!inputEl) return;
    inputEl.style.height = 'auto';
    const next = Math.max(40, Math.min(140, inputEl.scrollHeight));
    inputEl.style.height = `${next}px`;
  }

  function fillComposer(text, { submit = false } = {}) {
    if (submit) return submitText(text);
    if (!inputEl) return;
    inputEl.value = String(text || '');
    autoResizeInput();
    renderSlashMenu();
    inputEl.focus();
  }

  function syncAttachmentBar() {
    if (!attachBarEl || !attachNameEl) return;
    if (!pendingAttachment) {
      attachBarEl.hidden = true;
      attachNameEl.textContent = '';
      if (attachThumbEl) {
        attachThumbEl.hidden = true;
        attachThumbEl.removeAttribute('src');
      }
      return;
    }
    const kb = Math.max(1, Math.round(pendingAttachment.size / 1024));
    attachNameEl.textContent = `ATTACH · ${pendingAttachment.name} (${kb} KB)`;
    if (attachThumbEl) {
      if (pendingAttachment.dataUrl) {
        attachThumbEl.src = pendingAttachment.dataUrl;
        attachThumbEl.hidden = false;
      } else {
        attachThumbEl.hidden = true;
        attachThumbEl.removeAttribute('src');
      }
    }
    attachBarEl.hidden = false;
  }

  function attachCapturedDataUrl(dataUrl, name = `capture-${Date.now()}.png`, { prompt = '' } = {}) {
    const parsed = readDataUrlParts(dataUrl);
    if (!parsed) {
      onToast?.('无效的图像数据格式。', 'alert');
      return false;
    }
    if (parsed.size > MAX_ATTACH_BYTES) {
      onToast?.('图像附件超过 11 MB 限制。', 'alert');
      return false;
    }
    pendingAttachment = {
      name: String(name || `capture-${Date.now()}.png`),
      mime: parsed.mime,
      size: parsed.size,
      data_b64: parsed.b64,
      dataUrl: parsed.mime.startsWith('image/') ? parsed.dataUrl : '',
    };
    syncAttachmentBar();
    if (prompt && inputEl && !inputEl.value.trim()) {
      inputEl.value = prompt;
      autoResizeInput();
    }
    onToast?.(`已装载影像附件：${pendingAttachment.name}`, 'focus');
    inputEl?.focus();
    return true;
  }

  async function queueAttachmentFile(file) {
    if (!file) return;
    if (file.size > MAX_ATTACH_BYTES) {
      onToast?.('附件超过 11 MB 限制，请压缩后重试。', 'alert');
      return;
    }
    try {
      const encoded = await fileToAttachment(file);
      pendingAttachment = {
        name: file.name || `capture-${Date.now()}.png`,
        mime: file.type || 'application/octet-stream',
        size: file.size || 0,
        data_b64: encoded.data_b64,
        dataUrl: encoded.dataUrl,
      };
      syncAttachmentBar();
      onToast?.(`已装载附件：${pendingAttachment.name}`, 'focus');
      inputEl?.focus();
    } catch (err) {
      onToast?.(err?.message || '附件编码失败', 'alert');
    }
  }

  async function captureScreenToComposer({ defaultPrompt = '帮我分析这张屏幕截图的关键内容，如果有报错或重点请直接给出建议。' } = {}) {
    const devices = typeof navigator !== 'undefined' ? navigator.mediaDevices : null;
    if (typeof devices?.getDisplayMedia !== 'function') {
      onToast?.('当前浏览器环境不支持屏幕采集。', 'alert');
      return false;
    }
    let stream = null;
    const video = document.createElement('video');
    try {
      stream = await devices.getDisplayMedia({ video: { frameRate: 1 }, audio: false });
      video.muted = true;
      video.playsInline = true;
      video.srcObject = stream;
      await Promise.resolve(video.play?.()).catch(() => {});
      await new Promise((resolve, reject) => {
        if (video.videoWidth > 0 && video.videoHeight > 0 && video.readyState >= 2) {
          resolve();
          return;
        }
        let settled = false;
        const cleanup = () => {
          clearTimeout(timer);
          video.removeEventListener('loadeddata', onOk);
          video.removeEventListener('canplay', onOk);
          video.removeEventListener('error', onErr);
        };
        const onOk = () => {
          if (settled || !video.videoWidth || !video.videoHeight) return;
          settled = true;
          cleanup();
          resolve();
        };
        const onErr = () => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new Error('读取屏幕画面失败'));
        };
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          if (video.videoWidth > 0 && video.videoHeight > 0) resolve();
          else reject(new Error('屏幕采集超时'));
        }, 2500);
        video.addEventListener('loadeddata', onOk);
        video.addEventListener('canplay', onOk);
        video.addEventListener('error', onErr);
      });
      const maxWidth = 1440;
      const scale = video.videoWidth > maxWidth ? maxWidth / video.videoWidth : 1;
      const w = Math.max(1, Math.round(video.videoWidth * scale));
      const h = Math.max(1, Math.round(video.videoHeight * scale));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(video, 0, 0, w, h);
      const dataUrl = canvas.toDataURL('image/png');
      return attachCapturedDataUrl(dataUrl, `screen-${Date.now()}.png`, { prompt: defaultPrompt });
    } catch (err) {
      if (err?.name !== 'AbortError' && err?.name !== 'NotAllowedError') {
        onToast?.(err?.message || '截屏未完成', 'signal');
      } else {
        onToast?.('已取消屏幕共享采集。', 'focus');
      }
      return false;
    } finally {
      stopStreamTracks(stream);
      try { video.srcObject = null; } catch { /* ignore */ }
    }
  }

  /* ── Inline Authorized Windows Window-Read Preview Card (TTL countdown) ── */
  function clearComposerWindowRead() {
    if (activeWinRead?.timerId) clearInterval(activeWinRead.timerId);
    activeWinRead = null;
    if (winReadCard) winReadCard.hidden = true;
    if (winReadReplyRow) winReadReplyRow.hidden = true;
    if (winReadGoalInput) winReadGoalInput.value = '';
    if (winReadTextEl) winReadTextEl.textContent = '';
  }

  function showComposerWindowRead({ title = '授权窗口正文', text = '', ttlSec = 120 } = {}) {
    clearComposerWindowRead();
    if (!winReadCard || !winReadTextEl) return;
    const cleanText = String(text || '').trim();
    if (!cleanText) {
      onToast?.('未读取到有效窗口文字内容。', 'signal');
      return;
    }
    const expiresAt = Date.now() + Math.max(15, Number(ttlSec) || 120) * 1000;
    if (winReadTitleEl) winReadTitleEl.textContent = `窗口读取 · ${title}`;
    winReadTextEl.textContent = cleanText;
    winReadCard.hidden = false;

    const updateTtl = () => {
      if (!activeWinRead || !winReadTtlEl) return;
      const rem = Math.max(0, Math.ceil((activeWinRead.expiresAt - Date.now()) / 1000));
      winReadTtlEl.textContent = rem > 0 ? `TTL ${rem}s` : 'EXPIRED';
      winReadTtlEl.dataset.state = rem <= 15 ? 'warn' : 'live';
      if (rem <= 0) clearComposerWindowRead();
    };
    const timerId = setInterval(updateTtl, 1000);
    activeWinRead = { title, text: cleanText, expiresAt, timerId };
    updateTtl();
  }

  async function openWindowRead() {
    if (!isAdmin()) {
      onToast?.('授权窗口读取仅限 CS 管理员操作。', 'signal');
      return;
    }
    try {
      if (typeof api?.readDesktopWindow === 'function') {
        const latestWinTurn = [...(latestState?.turns || [])].reverse().find((t) => t.window_read_status === 'executed');
        const res = await api.readDesktopWindow({
          chat_id: latestState?.chat_id || '',
          turn_id: latestWinTurn?.id || '',
        });
        if (res?.text) {
          showComposerWindowRead({
            title: res.title || res.window_title || '前景授权窗口',
            text: res.text,
            ttlSec: res.ttl_sec || 120,
          });
          return;
        }
      }
      if (api?.getMode?.() === 'simulated') {
        showComposerWindowRead({
          title: '模拟窗口 · 550W 巡检备忘',
          text: '同事来信：周四下午两点评审 550W 散热与显存互斥方案，请确认是否可行。',
          ttlSec: 120,
        });
        return;
      }
      const uia = await fetchJson('/api/desktop/uia?limit=25');
      const els = Array.isArray(uia?.elements) ? uia.elements : [];
      const lines = els.map((e) => e.name || e.value || e.automation_id).filter(Boolean);
      const text = lines.length ? lines.join('\n') : (uia?.window_title || '');
      if (text) {
        showComposerWindowRead({ title: uia?.window_title || '当前前景窗口', text, ttlSec: 120 });
      } else {
        onToast?.('前景窗口暂无可读文本，将通过指令发起授权窗读。', 'focus');
        void submitText('读取当前窗口文字', { ignoreAttachment: true });
      }
    } catch (err) {
      onToast?.(err?.message || '窗口读取失败', 'alert');
    }
  }

  winReadAskBtn?.addEventListener('click', () => {
    if (!activeWinRead?.text) return;
    const excerpt = activeWinRead.text.slice(0, 1000);
    clearComposerWindowRead();
    fillComposer(`请帮我分析以下窗口内容：\n「${excerpt}」`, { submit: false });
  });
  winReadReplyBtn?.addEventListener('click', () => {
    if (!winReadReplyRow) return;
    winReadReplyRow.hidden = !winReadReplyRow.hidden;
    if (!winReadReplyRow.hidden) winReadGoalInput?.focus();
  });
  winReadSendReplyBtn?.addEventListener('click', () => {
    if (!activeWinRead?.text) return;
    const excerpt = activeWinRead.text.slice(0, 900);
    const goal = winReadGoalInput?.value?.trim();
    clearComposerWindowRead();
    const prompt = goal
      ? `帮我回复：“${excerpt}”\n回复要求：${goal}`
      : `帮我回复：“${excerpt}”`;
    void submitText(prompt, { ignoreAttachment: true });
  });
  winReadCancelBtn?.addEventListener('click', clearComposerWindowRead);

  /* ── Turn-Bound /api/desktop/window-read/{turnId} TTL Sync ── */
  function clearTurnWindowReadCache() {
    for (const entry of turnWinReadCache.values()) {
      try { entry.abort?.abort?.(); } catch { /* ignore */ }
      if (entry.timer) clearTimeout(entry.timer);
    }
    turnWinReadCache.clear();
  }

  function hydrateTurnWindowRead(slotEl, turn) {
    if (!slotEl || !turn?.id || turn.window_read_status !== 'executed') return;
    if (!isAdmin() || api?.getMode?.() !== 'live') return;
    const hostOk = typeof location !== 'undefined'
      && LOOPBACK_HOSTS.has(location.hostname)
      && ['http:', 'https:'].includes(location.protocol);
    if (!hostOk || !/^[0-9a-f]{32}$/.test(turn.id)) return;

    const existing = turnWinReadCache.get(turn.id);
    const renderEntry = (entry) => {
      if (!slotEl.isConnected) return;
      if (entry.text) {
        const rem = Math.max(0, Math.ceil((entry.expiresAt - Date.now()) / 1000));
        slotEl.hidden = false;
        slotEl.innerHTML = `
          <div class="we2-tcard__head">
            <span class="we2-tcard__title">授权窗口原文 · WINDOW READ</span>
            <span class="we2-tag" data-state="${rem <= 15 ? 'warn' : 'live'}">TTL ${rem}s</span>
          </div>
          <pre class="we2-tcard__pre" style="max-height:140px;overflow:auto;">${escapeHtml(entry.text)}</pre>
          <div class="we2-keys">
            <button type="button" class="we2-key we2-moss-key-sm" data-twr-ask>问这段内容</button>
            <button type="button" class="we2-key we2-moss-key-sm" data-twr-reply>帮我回复</button>
            <button type="button" class="we2-key we2-moss-key-sm" data-twr-hide>收起</button>
          </div>
        `;
        slotEl.querySelector('[data-twr-ask]')?.addEventListener('click', () => {
          fillComposer(`关于刚才读取的窗口内容：\n「${entry.text.slice(0, 900)}」\n请问：`);
        });
        slotEl.querySelector('[data-twr-reply]')?.addEventListener('click', () => {
          fillComposer(`帮我回复：“${entry.text.slice(0, 900)}”`);
        });
        slotEl.querySelector('[data-twr-hide]')?.addEventListener('click', () => {
          slotEl.hidden = true;
        });
      } else if (entry.errorMsg) {
        slotEl.hidden = false;
        slotEl.innerHTML = `<div class="we2-ops__item-meta">${escapeHtml(entry.errorMsg)}</div>`;
      }
    };

    if (existing) {
      renderEntry(existing);
      return;
    }

    const repliedMs = Date.parse(turn.replied_at || '');
    const lifetime = Number.isFinite(repliedMs)
      ? Math.min(WINDOW_READ_TTL_MS, repliedMs + WINDOW_READ_TTL_MS - Date.now())
      : WINDOW_READ_TTL_MS;
    if (lifetime <= 0) {
      const expired = { text: '', errorMsg: '本机窗口读取缓存已过期（TTL 120s）。', expiresAt: 0 };
      turnWinReadCache.set(turn.id, expired);
      renderEntry(expired);
      return;
    }

    const abort = new AbortController();
    const entry = { text: '', errorMsg: '', expiresAt: Date.now() + lifetime, abort, timer: 0 };
    entry.timer = setTimeout(() => {
      abort.abort();
      entry.text = '';
      entry.errorMsg = '本机窗口读取缓存已过期（TTL 120s）。';
      renderEntry(entry);
    }, lifetime);
    turnWinReadCache.set(turn.id, entry);

    const url = `/api/desktop/window-read/${encodeURIComponent(turn.id)}`;
    fetch(url, { cache: 'no-store', credentials: 'same-origin', redirect: 'error', signal: abort.signal })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((res) => {
        if (abort.signal.aborted) return;
        if (typeof res?.text === 'string' && res.text) {
          entry.text = res.text;
        } else {
          entry.errorMsg = '窗口正文已不可用。';
        }
        renderEntry(entry);
      })
      .catch(() => {
        if (abort.signal.aborted) return;
        entry.errorMsg = '窗口正文已不可用。';
        renderEntry(entry);
      });
  }

  /* ── MCP Interactive Elicitations & Running Task Rack ── */
  function renderMcpRack(state) {
    if (!mcpRackEl) return;
    const items = Array.isArray(state?.mcp_elicitations) ? state.mcp_elicitations : [];
    const tasks = (Array.isArray(state?.mcp_tasks) ? state.mcp_tasks : []).filter((tk) => tk && tk.status === 'running');
    if (!items.length && !tasks.length) {
      mcpRackEl.hidden = true;
      mcpRackEl.replaceChildren();
      return;
    }
    mcpRackEl.hidden = false;
    mcpRackEl.replaceChildren();

    tasks.forEach((tk) => {
      const pct = tk.total
        ? Math.max(0, Math.min(100, Math.round((Number(tk.progress || 0) / Math.max(1e-6, Number(tk.total))) * 100)))
        : 35;
      const card = document.createElement('div');
      card.className = 'we2-tcard';
      card.dataset.tone = 'ueg';
      card.innerHTML = `
        <div class="we2-tcard__head">
          <span class="we2-tcard__title">${escapeHtml(`${tk.server || 'MCP'} · ${tk.tool || ''}`)}</span>
          <span class="we2-tag" data-state="live">RUNNING ${pct}%</span>
        </div>
        <div style="height:4px;border:1px solid var(--we2-line-2);background:var(--we2-void);">
          <div style="height:100%;width:${pct}%;background:var(--we2-focus);"></div>
        </div>
        <div class="we2-ops__item-meta">${escapeHtml(tk.message || (tk.total ? `${tk.progress}/${tk.total}` : `${pct}%`))}</div>
      `;
      mcpRackEl.append(card);
    });

    items.forEach((item) => {
      if (!item?.id) return;
      const card = document.createElement('form');
      card.className = 'we2-tcard';
      card.dataset.tone = 'signal';
      card.dataset.elicitId = String(item.id);
      card.innerHTML = `
        <div class="we2-tcard__head">
          <span class="we2-tcard__title">${escapeHtml(`${item.server || 'MCP'} (${String(item.mode || 'form').toUpperCase()})`)}</span>
          <span class="we2-tag" data-state="warn">MCP ELICIT</span>
        </div>
        <div class="we2-ops__item-text">${escapeHtml(item.message || '')}</div>
      `;

      const fieldRefs = [];
      const props = item.schema?.properties;
      if (item.mode !== 'url' && props && typeof props === 'object') {
        const reqSet = new Set(Array.isArray(item.schema.required) ? item.schema.required : []);
        const grid = document.createElement('div');
        grid.className = 'we2-ops__grid-2';
        for (const [key, spec] of Object.entries(props)) {
          const s = spec && typeof spec === 'object' ? spec : {};
          const isReq = reqSet.has(key);
          const wrap = document.createElement('label');
          wrap.className = 'we2-field-group';
          const lbl = document.createElement('span');
          lbl.textContent = s.title || key;
          let ctrl;
          if (Array.isArray(s.enum) && s.enum.length) {
            ctrl = document.createElement('select');
            ctrl.className = 'we2-select';
            if (!isReq) {
              const blank = document.createElement('option');
              blank.value = '';
              blank.textContent = '— 可选留空 —';
              ctrl.append(blank);
            }
            s.enum.forEach((v) => {
              const opt = document.createElement('option');
              opt.value = String(v);
              opt.textContent = String(v);
              if (s.default !== undefined && String(s.default) === String(v)) opt.selected = true;
              ctrl.append(opt);
            });
          } else if (s.type === 'boolean') {
            ctrl = document.createElement('input');
            ctrl.type = 'checkbox';
            ctrl.checked = Boolean(s.default);
          } else {
            ctrl = document.createElement('input');
            ctrl.className = 'we2-input';
            ctrl.type = s.type === 'number' || s.type === 'integer'
              ? 'number'
              : (/secret|token|password|key/i.test(key) ? 'password' : 'text');
            if (s.type === 'number') ctrl.step = 'any';
            if (s.type === 'integer') ctrl.step = '1';
            if (s.default !== undefined) ctrl.value = String(s.default);
            if (s.description) ctrl.placeholder = String(s.description);
          }
          ctrl.required = isReq;
          ctrl.disabled = !isAdmin();
          wrap.append(lbl, ctrl);
          grid.append(wrap);
          fieldRefs.push({ key, spec: s, ctrl, required: isReq });
        }
        card.append(grid);
      }

      if (item.mode === 'url' && typeof item.url === 'string' && /^https?:\/\//i.test(item.url)) {
        const a = document.createElement('a');
        a.className = 'we2-key we2-moss-key-sm';
        a.dataset.tone = 'focus';
        a.href = item.url;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = '打开授权链接';
        card.append(a);
      }

      const acts = document.createElement('div');
      acts.className = 'we2-keys';
      if (!isAdmin()) {
        const note = document.createElement('span');
        note.className = 'we2-ops__item-meta';
        note.textContent = 'MCP 交互确认仅限 CS 管理员操作。';
        acts.append(note);
      } else {
        const sendDecision = async (action) => {
          acts.querySelectorAll('button').forEach((b) => { b.disabled = true; });
          const content = {};
          if (action === 'accept') {
            for (const { key, spec, ctrl, required } of fieldRefs) {
              if (Array.isArray(spec.enum) && spec.enum.length) {
                const rawSel = String(ctrl.value ?? '');
                if (rawSel === '' && !required) continue;
                const matched = spec.enum.find((v) => String(v) === rawSel);
                content[key] = matched !== undefined ? matched : rawSel;
              } else if (spec.type === 'boolean') {
                content[key] = Boolean(ctrl.checked);
              } else if (spec.type === 'integer' || spec.type === 'number') {
                const raw = String(ctrl.value ?? '').trim();
                if (!raw && !required) continue;
                const num = spec.type === 'integer' ? Number.parseInt(raw, 10) : Number(raw);
                if (!Number.isFinite(num)) {
                  onToast?.(`${spec.title || key} 须为有效数字`, 'alert');
                  acts.querySelectorAll('button').forEach((b) => { b.disabled = false; });
                  return;
                }
                content[key] = num;
              } else {
                const v = String(ctrl.value ?? '');
                if (v === '' && !required) continue;
                content[key] = v;
              }
            }
          }
          try {
            const payload = action === 'accept' ? { action, content } : { action };
            if (typeof api?.respondMcpElicitation === 'function') {
              await api.respondMcpElicitation(item.id, payload);
            } else {
              const ep = `/api/mcp/elicitations/${encodeURIComponent(item.id)}`;
              await fetchJson(ep, { method: 'POST', body: JSON.stringify(payload) });
            }
            card.remove();
            if (!mcpRackEl.children.length) mcpRackEl.hidden = true;
            onToast?.(`已提交 MCP 确认 (${action})`, 'ok');
          } catch (err) {
            onToast?.(err?.message || 'MCP 确认失败', 'alert');
            acts.querySelectorAll('button').forEach((b) => { b.disabled = false; });
          }
        };

        const okBtn = document.createElement('button');
        okBtn.type = 'submit';
        okBtn.className = 'we2-key we2-moss-key-sm';
        okBtn.dataset.tone = 'primary';
        okBtn.textContent = '批准提交';

        const decBtn = document.createElement('button');
        decBtn.type = 'button';
        decBtn.className = 'we2-key we2-moss-key-sm';
        decBtn.textContent = '拒绝';
        decBtn.addEventListener('click', () => void sendDecision('decline'));

        const canBtn = document.createElement('button');
        canBtn.type = 'button';
        canBtn.className = 'we2-key we2-moss-key-sm';
        canBtn.textContent = '取消';
        canBtn.addEventListener('click', () => void sendDecision('cancel'));

        card.addEventListener('submit', (ev) => {
          ev.preventDefault();
          void sendDecision('accept');
        });
        acts.append(okBtn, decBtn, canBtn);
      }
      card.append(acts);
      mcpRackEl.append(card);
    });
  }

  /* ── Slash Command Menu & Execution ── */
  function executeSlashAction(cmdObj, arg = '') {
    if (cmdObj.csOnly && !isAdmin()) {
      onToast?.(`${cmdObj.cmd} 仅限 CS 管理员执行。`, 'signal');
      return;
    }
    if (cmdObj.prompt) {
      void submitText(arg ? `${cmdObj.prompt} ${arg}` : cmdObj.prompt);
      return;
    }
    const act = cmdObj.action;
    if (act === 'screen') {
      void captureScreenToComposer();
      return;
    }
    if (act === 'winread') {
      void openWindowRead();
      return;
    }
    if (typeof onSlashCommand === 'function') {
      onSlashCommand(act || cmdObj.cmd.slice(1), arg);
      return;
    }
    if (act === 'new' || act === 'clear') {
      void api?.postAction?.('new-chat', {});
    } else if (act === 'sim') {
      const nextSim = api?.getMode?.() !== 'simulated';
      api?.forceSimulated?.(nextSim);
    } else if (act === 'brain') {
      onOpenBrain?.('soul');
    }
  }

  function renderSlashMenu() {
    if (!slashMenuEl || !inputEl) return;
    const raw = inputEl.value;
    if (!raw.startsWith('/') || raw.includes(' ') || raw.includes('\n')) {
      slashMenuEl.hidden = true;
      return;
    }
    const q = raw.toLowerCase();
    const matches = SLASH_COMMANDS.filter((c) => {
      if (c.csOnly && !isAdmin()) return false;
      return c.cmd.startsWith(q) || c.label.toLowerCase().includes(q.slice(1));
    });
    if (!matches.length) {
      slashMenuEl.hidden = true;
      return;
    }
    slashMenuEl.replaceChildren();
    matches.slice(0, 8).forEach((item) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'we2-moss-cmdk-row';
      btn.innerHTML = `<span class="we2-code-badge" data-tone="focus">${escapeHtml(item.cmd)}</span>`
        + `<span class="we2-ops__item-text">${escapeHtml(item.label)}</span>`
        + `<span class="we2-ops__item-meta">SLASH</span>`;
      btn.addEventListener('click', () => {
        slashMenuEl.hidden = true;
        inputEl.value = '';
        autoResizeInput();
        executeSlashAction(item);
      });
      slashMenuEl.append(btn);
    });
    slashMenuEl.hidden = false;
  }

  function isBusyState(state) {
    if (sending) return true;
    const turns = Array.isArray(state?.turns) ? state.turns : [];
    const last = turns[turns.length - 1];
    return Boolean(last && (last.status === 'thinking' || last.status === 'saving'));
  }

  function syncComposerControls() {
    const busy = isBusyState(latestState);
    if (abortBtn) abortBtn.hidden = !busy;
    if (execBtn) {
      execBtn.disabled = sending;
      execBtn.textContent = sending ? '发送中' : 'EXEC';
    }
    if (hintEl) {
      if (busy) hintEl.textContent = 'STREAMING · 550W 推理计算中';
      else if (currentPhase === 'listening') hintEl.textContent = 'MIC LIVE · 语音采集收音中';
      else if (currentPhase === 'speaking') hintEl.textContent = 'VOX OUT · 语音合成播报中';
      else hintEl.textContent = 'READY · 输入 / 命令 · Alt+S 截屏 · Ctrl+V 贴图';
    }
  }

  function renderThinkingBlock(turn, liveOps) {
    if (turn.status !== 'thinking') return null;
    const st = (turn.thinking_stage && typeof turn.thinking_stage === 'object')
      ? turn.thinking_stage
      : (liveOps?.thinking && typeof liveOps.thinking === 'object' ? liveOps.thinking : {});
    const rawPhase = String(st.phase || st.stage || 'perceive').trim().toLowerCase();
    const normPhase = rawPhase === 'synth' ? 'synthesize' : rawPhase;
    const activeIdx = Math.max(0, THINK_STAGES.findIndex((s) => s.id === normPhase));
    const tools = mergeActiveTools(st.active_tools, liveOps?.active_tools, turn.tool_trace);

    const wrap = document.createElement('div');
    wrap.className = 'we2-think';
    wrap.setAttribute('role', 'status');

    const detailParts = [
      st.route ? String(st.route).toUpperCase() : '',
      Number(st.memory_hits) > 0 ? `SAG:${st.memory_hits}` : '',
      st.detail ? String(st.detail) : '',
    ].filter(Boolean);

    const stepsHtml = THINK_STAGES.map((s, idx) => {
      const stateStr = idx < activeIdx ? 'done' : idx === activeIdx ? 'active' : 'idle';
      return `<li class="we2-think__step" data-phase="${s.id}" data-state="${stateStr}">`
        + `<span class="we2-think__code">${s.code}</span>`
        + `<span class="we2-think__lbl">${escapeHtml(s.label)}</span>`
        + `</li>`;
    }).join('');

    const toolsHtml = tools.length
      ? `<div class="we2-think__tools">${tools.map((tool) => {
          const tState = tool.status === 'error' ? 'crit' : tool.status === 'running' ? 'warn' : 'ok';
          const msTxt = tool.ms != null ? ` ${tool.ms}ms` : '';
          return `<span class="we2-tag" data-state="${tState}"><span class="we2-dot" data-state="${tState}"></span>${escapeHtml(tool.label)}${escapeHtml(msTxt)}</span>`;
        }).join('')}</div>`
      : '';

    wrap.innerHTML = `
      <div class="we2-think__head">
        <span class="we2-label">550W 认知推演 · COGNITIVE PIPELINE</span>
        <span class="we2-think__detail">${escapeHtml(detailParts.join(' · ') || 'ANALYZING')}</span>
      </div>
      <ol class="we2-think__steps">${stepsHtml}</ol>
      ${toolsHtml}
    `;
    return wrap;
  }

  function renderPendingCard(turn) {
    if (turn.status !== 'pending' && !turn.receipt) return null;
    const card = document.createElement('div');
    card.className = 'we2-tcard';
    if (turn.status === 'pending') {
      card.dataset.tone = 'signal';
      card.innerHTML = `
        <div class="we2-tcard__head">
          <span class="we2-tcard__title">待审批操作 · PENDING APPROVAL</span>
          <span class="we2-tag" data-state="warn">AUTH REQ</span>
        </div>
        ${turn.preview ? `<pre class="we2-tcard__pre">${escapeHtml(stripEmoTags(turn.preview))}</pre>` : ''}
        <div class="we2-keys">
          <button type="button" class="we2-key we2-moss-key-sm" data-tone="primary" data-cs-only="true" data-act="approve">批准执行 APPROVE</button>
          <button type="button" class="we2-key we2-moss-key-sm" data-act="cancel">取消 CANCEL</button>
        </div>
      `;
      const approveBtn = card.querySelector('[data-act="approve"]');
      const cancelBtn = card.querySelector('[data-act="cancel"]');
      approveBtn?.addEventListener('click', async () => {
        if (!isAdmin()) {
          onToast?.('该审批操作需要 CS 管理员权限。', 'signal');
          return;
        }
        approveBtn.disabled = true;
        try {
          await api?.postAction?.('approve', { turn_id: turn.id });
          onToast?.('已批准执行。', 'ok');
        } catch (err) {
          approveBtn.disabled = false;
          onToast?.(err?.message || '批准失败', 'alert');
        }
      });
      cancelBtn?.addEventListener('click', async () => {
        cancelBtn.disabled = true;
        try {
          await api?.postAction?.('cancel', { turn_id: turn.id });
          onToast?.('已取消待审草稿。', 'focus');
        } catch (err) {
          cancelBtn.disabled = false;
          onToast?.(err?.message || '取消失败', 'alert');
        }
      });
      return card;
    }

    if (turn.receipt) {
      card.dataset.tone = 'ok';
      const rName = turn.receipt.filename || turn.receipt.path || '已落盘回执';
      const rSummary = turn.receipt.preview || turn.receipt.message || '';
      card.innerHTML = `
        <div class="we2-tcard__head">
          <span class="we2-tcard__title">回执确认 · ${escapeHtml(rName)}</span>
          <span class="we2-tag" data-state="ok">VERIFIED</span>
        </div>
        ${rSummary ? `<pre class="we2-tcard__pre">${escapeHtml(rSummary)}</pre>` : ''}
      `;
      return card;
    }
    return null;
  }

  function renderWeatherCard(turn) {
    const w = turn.weather;
    if (!w || typeof w !== 'object') return null;
    const card = document.createElement('div');
    card.className = 'we2-tcard';
    card.dataset.tone = 'ueg';
    const city = w.city || w.location || '本地气象';
    const tempRange = (w.temperature_min != null && w.temperature_max != null)
      ? `${w.temperature_min}°C ~ ${w.temperature_max}°C`
      : (w.temperature != null ? `${w.temperature}°C` : '--');
    const days = Array.isArray(w.days) ? w.days.slice(0, 4) : [];
    const daysHtml = days.length
      ? `<div class="we2-weather-grid">${days.map((d) => (
          `<div class="we2-weather-day">`
          + `<span class="we2-label">${escapeHtml(d.date || '')}</span>`
          + `<span>${escapeHtml(d.condition || '')}</span>`
          + `<span class="we2-weather-day__temp">${escapeHtml(String(d.temperature_min ?? '--'))}° / ${escapeHtml(String(d.temperature_max ?? '--'))}°C</span>`
          + (d.precipitation_probability != null ? `<span class="we2-ops__item-meta">降水 ${escapeHtml(String(d.precipitation_probability))}%</span>` : '')
          + `</div>`
        )).join('')}</div>`
      : '';

    card.innerHTML = `
      <div class="we2-tcard__head">
        <span class="we2-tcard__title">气象遥测 · ${escapeHtml(city)} · ${escapeHtml(w.condition || '')}</span>
        <div class="we2-ops__item-actions">
          <span class="we2-code-badge" data-tone="focus">${escapeHtml(tempRange)}</span>
          <button type="button" class="we2-key we2-moss-key-sm" data-view-weather>全幅预报</button>
        </div>
      </div>
      <div class="we2-ops__item-meta">
        ${escapeHtml(w.date || '')}${w.precipitation_probability != null ? ` · 降水概率 ${escapeHtml(String(w.precipitation_probability))}%` : ''}${w.wind_speed != null ? ` · 风速 ${escapeHtml(String(w.wind_speed))} km/h` : ''}${w.source ? ` · ${escapeHtml(w.source)}` : ''}
      </div>
      ${daysHtml}
    `;
    card.querySelector('[data-view-weather]')?.addEventListener('click', () => {
      onOpenViewer?.({ kind: 'forecast', title: `${city} · 气象预报`, data: w });
    });
    return card;
  }

  function renderLocalOverviewCard(turn) {
    const list = Array.isArray(turn.local_overview) && turn.local_overview.length
      ? turn.local_overview
      : (Array.isArray(turn.local_overview_partial) ? turn.local_overview_partial : []);
    if (!list.length) return null;
    const card = document.createElement('div');
    card.className = 'we2-tcard';
    card.dataset.tone = 'ueg';
    const rows = list.map((item) => (
      `<dt>${escapeHtml(String(item.kind || 'SYS').toUpperCase())}</dt><dd>${escapeHtml(item.reply || item.value || '')}</dd>`
    )).join('');
    card.innerHTML = `
      <div class="we2-tcard__head">
        <span class="we2-tcard__title">本机态势快照 · HOST OVERVIEW</span>
        <div class="we2-ops__item-actions">
          <span class="we2-tag" data-state="live">${list.length} 项</span>
          <button type="button" class="we2-key we2-moss-key-sm" data-view-host>全幅态势</button>
        </div>
      </div>
      <dl class="we2-kv">${rows}</dl>
    `;
    card.querySelector('[data-view-host]')?.addEventListener('click', () => {
      onOpenViewer?.({ kind: 'status', title: '本机态势快照', items: list });
    });
    return card;
  }

  function renderMediaCard(turn) {
    const media = turn.media;
    if (!media || typeof media !== 'object') return null;
    const items = Array.isArray(media.items) ? media.items : [];
    const selected = media.selected || items[0] || null;
    if (!selected) return null;

    const list = items.length ? items : [selected];
    const slip = document.createElement('div');
    slip.className = 'we2-dispatch';
    slip.dataset.kind = 'media';

    const artist = selected.artist ? ` — ${selected.artist}` : '';
    const titleStr = `${selected.title || selected.name || selected.media_id || '音轨队列'}${artist}`;
    const isBili = Boolean(buildBilibiliUrl(selected));
    const rawCover = safeResourceUrl(selected.cover_url || selected.album_art || selected.cover || selected.thumbnail);
    const cover = rawCover && !FAILED_SLIP_COVERS.has(rawCover) ? rawCover : '';

    // Always render crisp instrument glyph immediately; reveal remote cover inside engineered frame ONLY after verified load
    slip.innerHTML = `
      <span class="we2-dispatch__glyph" data-dispatch-glyph aria-hidden="true">${isBili ? '▶' : '♪'}</span>
      ${cover ? `<span class="we2-dispatch__thumb-wrap" data-dispatch-cover-wrap hidden><img class="we2-dispatch__thumb" data-dispatch-cover src="${escapeHtml(cover)}" alt="" referrerpolicy="no-referrer"><i class="we2-dispatch__thumb-pip" aria-hidden="true">${isBili ? '▶' : '♪'}</i></span>` : ''}
      <div class="we2-dispatch__main">
        <div class="we2-dispatch__top">
          <span class="we2-tag" data-state="ok">${isBili ? 'BILI' : 'MEDIA'} · ${list.length} 项</span>
          <span class="we2-dispatch__title">${escapeHtml(titleStr)}</span>
        </div>
        <span class="we2-dispatch__sub">独立声学播放舱 · 与对话流解耦</span>
      </div>
      <div class="we2-dispatch__acts">
        <button type="button" class="we2-key we2-moss-key-sm" data-tone="focus" data-open-media-bay>▶ 播放舱打开</button>
      </div>
    `;

    const coverWrap = slip.querySelector('[data-dispatch-cover-wrap]');
    const coverImg = slip.querySelector('[data-dispatch-cover]');
    const glyphEl = slip.querySelector('[data-dispatch-glyph]');
    if (coverImg && coverWrap) {
      const revealCover = () => {
        if (coverImg.naturalWidth > 0) {
          coverWrap.hidden = false;
          if (glyphEl) glyphEl.hidden = true;
        }
      };
      coverImg.addEventListener('load', revealCover, { once: true });
      coverImg.addEventListener('error', () => {
        FAILED_SLIP_COVERS.add(cover);
        coverWrap.hidden = true;
        if (glyphEl) glyphEl.hidden = false;
      }, { once: true });
      if (coverImg.complete && coverImg.naturalWidth > 0) revealCover();
    }

    slip.querySelector('[data-open-media-bay]')?.addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      btn.disabled = true;
      try {
        const alreadySelected = Boolean(media.selected?.media_id && media.selected.media_id === selected.media_id);
        if (selected.media_id && !alreadySelected && api?.postAction) {
          await api.postAction('media-select', {
            turn_id: turn.id,
            chat_id: latestState?.chat_id,
            media_id: selected.media_id,
            index: 0,
          }).catch(() => {});
        }
        onOpenMedia?.(
          { ...media, selected, items: list, autoplay: true },
          { turn_id: turn.id, chat_id: latestState?.chat_id, turnId: turn.id, chatId: latestState?.chat_id },
        );
      } finally {
        btn.disabled = false;
      }
    });
    return slip;
  }

  function renderAttachmentsCard(turn) {
    const docObj = turn.document || turn.file || null;
    const rawImages = Array.isArray(turn.images) ? turn.images : [];
    const parsedImages = rawImages.map((img, idx) => {
      const url = safeResourceUrl(typeof img === 'string' ? img : (img?.url || img?.src || img?.path));
      if (!url) return null;
      return {
        url,
        title: (typeof img === 'object' && (img.title || img.name)) || `影像帧 #${idx + 1}`,
        caption: (typeof img === 'object' && img.caption) || '',
      };
    }).filter(Boolean);

    if (!docObj && !parsedImages.length) return null;
    const frag = document.createDocumentFragment();

    if (parsedImages.length) {
      const imgSlip = document.createElement('div');
      imgSlip.className = 'we2-dispatch';
      imgSlip.dataset.kind = 'image';
      imgSlip.innerHTML = `
        <div class="we2-dispatch__filmstrip" data-img-filmstrip></div>
        <div class="we2-dispatch__main">
          <div class="we2-dispatch__top">
            <span class="we2-tag" data-state="live">OPTIC · ${parsedImages.length} 帧</span>
            <span class="we2-dispatch__title">${escapeHtml(parsedImages[0].title)}</span>
          </div>
          <span class="we2-dispatch__sub">北弧光学影像台 · 倍率 / 旋转 / 标尺复核</span>
        </div>
        <div class="we2-dispatch__acts">
          <button type="button" class="we2-key we2-moss-key-sm" data-tone="focus" data-open-img-bay>◎ 光学复核</button>
        </div>
      `;
      const strip = imgSlip.querySelector('[data-img-filmstrip]');
      parsedImages.slice(0, 4).forEach((im, idx) => {
        const tb = document.createElement('button');
        tb.type = 'button';
        tb.className = 'we2-dispatch__mini-frame';
        tb.title = im.title;
        tb.innerHTML = `<img src="${escapeHtml(im.url)}" alt="${escapeHtml(im.title)}" loading="lazy" referrerpolicy="no-referrer">`;
        tb.addEventListener('click', () => onOpenViewer?.({ kind: 'image', images: parsedImages, index: idx }));
        strip?.append(tb);
      });
      imgSlip.querySelector('[data-open-img-bay]')?.addEventListener('click', () => {
        onOpenViewer?.({ kind: 'image', images: parsedImages, index: 0 });
      });
      frag.append(imgSlip);
    }

    if (docObj) {
      const dTitle = docObj.title || docObj.filename || docObj.name || '图文档案';
      const dFmt = String(docObj.format || (String(docObj.url || '').toLowerCase().endsWith('.pdf') ? 'PDF' : 'DOC')).toUpperCase();
      const docSlip = document.createElement('div');
      docSlip.className = 'we2-dispatch';
      docSlip.dataset.kind = 'dossier';
      docSlip.innerHTML = `
        <span class="we2-dispatch__glyph" aria-hidden="true">▤</span>
        <div class="we2-dispatch__main">
          <div class="we2-dispatch__top">
            <span class="we2-tag" data-state="on">${escapeHtml(dFmt)}</span>
            <span class="we2-dispatch__title">${escapeHtml(dTitle)}</span>
          </div>
          <span class="we2-dispatch__sub">图文档案舱 · 支持北弧档案纸与暗底切换</span>
        </div>
        <div class="we2-dispatch__acts">
          <button type="button" class="we2-key we2-moss-key-sm" data-tone="focus" data-open-doc-bay>◫ 档案阅览</button>
        </div>
      `;
      docSlip.querySelector('[data-open-doc-bay]')?.addEventListener('click', () => {
        onOpenViewer?.({
          kind: 'document',
          format: dFmt,
          title: dTitle,
          content: docObj.content || docObj.excerpt || docObj.text || JSON.stringify(docObj, null, 2),
          blocks: Array.isArray(docObj.blocks) ? docObj.blocks : null,
          images: parsedImages.length ? parsedImages : null,
          url: safeResourceUrl(docObj.url || docObj.href),
        });
      });
      frag.append(docSlip);
    }

    return frag;
  }

  function renderWireframesCard(turn) {
    const list = Array.isArray(turn?.wireframes)
      ? turn.wireframes.filter((w) => w && typeof w === 'object' && w.id)
      : [];
    if (!list.length) return null;
    const primary = list[0];
    const slip = document.createElement('div');
    slip.className = 'we2-dispatch';
    slip.dataset.kind = 'wire';
    const titleTxt = list.length > 1
      ? `${primary.zh || primary.id} 等 ${list.length} 套工程模型`
      : `${primary.zh || primary.id}${primary.en ? ` · ${primary.en}` : ''}`;
    const subTxt = primary.note || primary.hit_title || '独立 3D 线框检视舱 · CAD 生长 / 剖扫 / 爆炸分解';
    const filmTag = primary.film ? `3D WIREFRAME · ${primary.film}` : '3D WIREFRAME';
    slip.innerHTML = `
      <span class="we2-dispatch__glyph" aria-hidden="true">◈</span>
      <div class="we2-dispatch__main">
        <div class="we2-dispatch__top">
          <span class="we2-tag" data-state="live">${escapeHtml(filmTag)}</span>
          <span class="we2-dispatch__title">${escapeHtml(titleTxt)}</span>
        </div>
        <span class="we2-dispatch__sub">${escapeHtml(subTxt)}</span>
      </div>
      <div class="we2-dispatch__acts">
        <button type="button" class="we2-key we2-moss-key-sm" data-tone="focus" data-open-wire-bay>◈ 检视舱打开</button>
      </div>
    `;
    slip.querySelector('[data-open-wire-bay]')?.addEventListener('click', () => {
      onOpenViewer?.({
        kind: 'wireframe',
        wireframe: primary,
        list,
        autoAnimate: true,
      });
    });
    return slip;
  }

  function renderTraceBlock(turn) {
    const tr = turn.trace;
    if (!tr || typeof tr !== 'object') return null;
    const isOpen = expandedTraceTurns.has(turn.id);
    const route = String(tr.route || 'local').toUpperCase();
    const provider = [tr.provider ? String(tr.provider).toUpperCase() : '', tr.model || ''].filter(Boolean).join(' / ') || '—';
    const ms = Number.isFinite(Number(tr.reply_ms))
      ? Math.round(Number(tr.reply_ms))
      : (Number.isFinite(Number(turn.reply_ms)) ? Math.round(Number(turn.reply_ms)) : null);
    const tools = (Array.isArray(tr.tools) ? tr.tools : []).map(formatTraceEntry).filter(Boolean);
    const soulHits = (Array.isArray(tr.soul_hits) ? tr.soul_hits : []).map(formatTraceEntry).filter(Boolean);
    const sagHits = (Array.isArray(tr.sag_hits) ? tr.sag_hits : []).map(formatTraceEntry).filter(Boolean);
    const rsiApplied = (Array.isArray(tr.rsi_applied) ? tr.rsi_applied : []).map(formatTraceEntry).filter(Boolean);

    const wrap = document.createElement('div');
    wrap.className = 'we2-trace';
    const msPct = ms != null ? Math.max(8, Math.min(100, Math.round((ms / 5000) * 100))) : 16;
    const badges = [
      tools.length ? `TOOLS:${tools.length}` : '',
      sagHits.length ? `SAG:${sagHits.length}` : '',
      soulHits.length ? `SOUL:${soulHits.length}` : '',
    ].filter(Boolean).join(' · ');

    const listOrNone = (arr) => (arr.length
      ? `<ul class="we2-trace__list">${arr.slice(0, 6).map((x) => `<li>${escapeHtml(x)}</li>`).join('')}</ul>`
      : `<div class="we2-ops__item-meta">NONE</div>`);

    wrap.innerHTML = `
      <button type="button" class="we2-trace__toggle" aria-expanded="${String(isOpen)}">
        <span class="we2-trace__summary">
          <span class="we2-trace__k">TRACE</span>
          <span class="we2-trace__route">${escapeHtml(route)}</span>
          <span class="we2-trace__meter" aria-hidden="true"><i style="width:${msPct}%"></i></span>
          <span class="we2-trace__ms">${ms != null ? `${ms}ms` : '—'}</span>
          ${badges ? `<span class="we2-trace__badges">${escapeHtml(badges)}</span>` : ''}
        </span>
        <span data-trace-chev>${isOpen ? '▾' : '▸'}</span>
      </button>
      <div class="we2-trace__body"${isOpen ? '' : ' hidden'}>
        <div class="we2-trace__cell">
          <div class="we2-label">ROUTE / ENGINE</div>
          <div class="we2-ops__item-text">${escapeHtml(route)} · ${escapeHtml(provider)}</div>
        </div>
        <div class="we2-trace__cell">
          <div class="we2-label">TOOLS (${tools.length})</div>
          ${listOrNone(tools)}
        </div>
        <div class="we2-trace__cell">
          <div class="we2-label">SAG / SOUL (${sagHits.length + soulHits.length})</div>
          ${listOrNone([...sagHits, ...soulHits])}
        </div>
        <div class="we2-trace__cell">
          <div class="we2-label">RSI RULES (${rsiApplied.length})</div>
          ${listOrNone(rsiApplied)}
        </div>
      </div>
    `;

    const toggleBtn = wrap.querySelector('.we2-trace__toggle');
    const bodyEl = wrap.querySelector('.we2-trace__body');
    const chevEl = wrap.querySelector('[data-trace-chev]');
    toggleBtn?.addEventListener('click', () => {
      const next = bodyEl.hidden;
      bodyEl.hidden = !next;
      toggleBtn.setAttribute('aria-expanded', String(next));
      if (chevEl) chevEl.textContent = next ? '▾' : '▸';
      if (next) expandedTraceTurns.add(turn.id);
      else expandedTraceTurns.delete(turn.id);
    });

    return wrap;
  }

  function renderTurnPair(turn, index, total, state) {
    const frag = document.createDocumentFragment();
    const seq = String(index + 1).padStart(2, '0');
    const isLatest = index === total - 1;
    const job = getDelegatedJob(turn);

    // 1) User message
    const userLi = document.createElement('li');
    userLi.className = 'we2-turn';
    userLi.dataset.role = 'user';
    userLi.dataset.turnId = String(turn.id || seq);
    userLi.innerHTML = `
      <div class="we2-turn__head">
        <span class="we2-turn__seq">#${seq}</span>
        <span class="we2-turn__who">OP-01</span>
        <span class="we2-tag" data-state="idle">OPERATOR</span>
        <time class="we2-turn__time">${escapeHtml(formatClock(turn.created_at))}</time>
      </div>
      <div class="we2-turn__body"><p class="we2-turn__user-text"></p></div>
    `;
    const userP = userLi.querySelector('.we2-turn__user-text');
    if (userP) userP.textContent = String(turn.user || '');
    if (turn.user) {
      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'we2-turn__inline-edit';
      editBtn.textContent = '编辑重发';
      editBtn.addEventListener('click', () => fillComposer(turn.user));
      userLi.querySelector('.we2-turn__head')?.append(editBtn);
    }
    frag.append(userLi);

    // 2) Assistant turn
    const aiLi = document.createElement('li');
    aiLi.className = isLatest ? 'we2-turn we2-turn--ai we2-turn--latest' : 'we2-turn we2-turn--ai';
    aiLi.dataset.role = 'assistant';
    aiLi.dataset.turnId = String(turn.id || seq);
    aiLi.dataset.status = String(turn.status || 'replied');
    if (turn.status === 'thinking') aiLi.dataset.live = 'true';

    const statusBadge = turn.status === 'thinking'
      ? '<span class="we2-tag" data-state="warn">STREAMING</span>'
      : turn.status === 'pending'
        ? '<span class="we2-tag" data-state="warn">PENDING</span>'
        : turn.status === 'error'
          ? '<span class="we2-tag" data-state="crit">ERROR</span>'
          : job?.status === 'pending'
            ? `<span class="we2-tag" data-state="live">${escapeHtml(job.kind.toUpperCase())} · RUN</span>`
            : '<span class="we2-tag" data-state="ok">550W</span>';

    const emoTag = turn.emotion?.id
      ? `<span class="we2-tag" data-state="on">${escapeHtml(turn.emotion.label_zh || turn.emotion.id)}</span>`
      : '';

    const coreBars = isLatest
      ? '<span class="we2-core-bars" aria-hidden="true"><i></i><i></i><i></i><i></i></span>'
      : '';

    aiLi.innerHTML = `
      <div class="we2-turn__head">
        <span class="we2-turn__who">MOSS · 550W</span>
        ${coreBars}
        ${statusBadge}
        ${emoTag}
        <time class="we2-turn__time">${escapeHtml(formatClock(turn.replied_at || turn.created_at))}</time>
      </div>
      <div class="we2-turn__body" data-ai-body></div>
    `;
    const aiBody = aiLi.querySelector('[data-ai-body]');

    // Thinking 6-stage + active tools
    const thinkEl = renderThinkingBlock(turn, state?.live_ops);
    if (thinkEl) aiBody.append(thinkEl);

    // Pending approval or receipt
    const pendingEl = renderPendingCard(turn);
    if (pendingEl) aiBody.append(pendingEl);

    // Main reply or streaming partial_reply (strip [EMO:*] before rendering)
    const rawReply = turn.reply || (turn.status === 'thinking' ? turn.partial_reply : '');
    const replyText = stripEmoTags(rawReply);
    if (replyText) {
      const mdWrap = document.createElement('div');
      mdWrap.innerHTML = renderMarkdown(replyText);
      mdWrap.querySelectorAll('img').forEach((imEl) => {
        imEl.classList.add('we2-inline-optic-img');
        imEl.title = '点击在独立北弧光学影像台放大复核';
        imEl.addEventListener('click', () => {
          const u = safeResourceUrl(imEl.getAttribute('src'));
          if (u) onOpenViewer?.({ kind: 'image', url: u, title: imEl.alt || '对话影像' });
        });
      });
      if (turn.status === 'thinking') {
        const caret = document.createElement('span');
        caret.className = 'we2-caret';
        caret.setAttribute('aria-hidden', 'true');
        mdWrap.append(caret);
      }
      aiBody.append(mdWrap);
    }

    // Turn-bound Authorized Window-Read slot
    if (turn.window_read_status === 'executed') {
      const wrSlot = document.createElement('div');
      wrSlot.className = 'we2-tcard';
      wrSlot.dataset.tone = 'ueg';
      wrSlot.hidden = true;
      aiBody.append(wrSlot);
      hydrateTurnWindowRead(wrSlot, turn);
    }

    // Safe Generative UI Widget (supports both turn.widget and turn.fui_widget)
    const widgetPayload = turn.widget || turn.fui_widget;
    if (widgetPayload) {
      const wEl = renderSafeWidget(widgetPayload);
      if (wEl) aiBody.append(wEl);
    }

    // Structured domain cards
    const weatherEl = renderWeatherCard(turn);
    if (weatherEl) aiBody.append(weatherEl);

    const overviewEl = renderLocalOverviewCard(turn);
    if (overviewEl) aiBody.append(overviewEl);

    const mediaEl = renderMediaCard(turn);
    if (mediaEl) aiBody.append(mediaEl);

    const attachEl = renderAttachmentsCard(turn);
    if (attachEl) aiBody.append(attachEl);

    const wireEl = renderWireframesCard(turn);
    if (wireEl) aiBody.append(wireEl);

    // Error readout
    if (turn.error) {
      const errP = document.createElement('p');
      errP.className = 'we2-turn__error';
      errP.setAttribute('role', 'alert');
      errP.textContent = String(turn.error);
      aiBody.append(errP);
    }

    // Collapsible trace matrix
    const traceEl = renderTraceBlock(turn);
    if (traceEl) aiBody.append(traceEl);

    // Action Bar
    const actionsEl = document.createElement('div');
    actionsEl.className = 'we2-turn__actions';

    if (job?.status === 'pending') {
      const cancelJobBtn = document.createElement('button');
      cancelJobBtn.type = 'button';
      cancelJobBtn.className = 'we2-key we2-moss-key-sm';
      cancelJobBtn.dataset.tone = 'alert';
      cancelJobBtn.textContent = '取消后台委派';
      cancelJobBtn.addEventListener('click', async () => {
        cancelJobBtn.disabled = true;
        try {
          const verb = job.kind === 'weather' && !turn.delegated_job ? 'cancel-weather' : 'cancel-delegated';
          await api?.postAction?.(verb, { turn_id: turn.id, chat_id: state?.chat_id });
          onToast?.('已发送委派取消指令。', 'focus');
        } catch (err) {
          cancelJobBtn.disabled = false;
          onToast?.(err?.message || '取消委派失败', 'alert');
        }
      });
      actionsEl.append(cancelJobBtn);
    }

    if (replyText && turn.status !== 'thinking') {
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'we2-key we2-moss-key-sm';
      copyBtn.textContent = '复制';
      copyBtn.addEventListener('click', async () => {
        const ok = await copyText(replyText);
        onToast?.(ok ? '已复制回复内容。' : '复制失败', ok ? 'ok' : 'alert');
      });

      const speakBtn = document.createElement('button');
      speakBtn.type = 'button';
      speakBtn.className = 'we2-key we2-moss-key-sm';
      speakBtn.textContent = '朗读';
      speakBtn.addEventListener('click', () => {
        const emoId = typeof turn.emotion === 'object' ? String(turn.emotion?.id || '') : String(turn.emotion || '');
        const category = String(turn.narration?.category || turn.emotion?.voice_category || 'reply');
        onSpeak?.(replyText, { turnId: turn.id, emotion: emoId, category });
      });

      actionsEl.append(copyBtn, speakBtn);

      if (replyText.length >= 120 || /[#|`]|!\[/.test(replyText)) {
        const readBtn = document.createElement('button');
        readBtn.type = 'button';
        readBtn.className = 'we2-key we2-moss-key-sm';
        readBtn.textContent = '档案阅览';
        readBtn.title = '脱离聊天框，在独立图文档案舱精读';
        readBtn.addEventListener('click', () => {
          onOpenViewer?.({
            kind: 'document',
            format: 'MARKDOWN',
            title: String(turn.user || 'MOSS 图文答复').slice(0, 48),
            subtitle: `MOSS 550W · ${formatClock(turn.replied_at || turn.created_at)}`,
            content: replyText,
            images: Array.isArray(turn.images) ? turn.images : null,
          });
        });
        actionsEl.append(readBtn);
      }

      if (turn.user) {
        const retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = 'we2-key we2-moss-key-sm';
        retryBtn.textContent = '重试';
        retryBtn.addEventListener('click', () => { void submitText(turn.user, { ignoreAttachment: true }); });
        actionsEl.append(retryBtn);
      }

      // CS-only Save as Note button
      const noteBtn = document.createElement('button');
      noteBtn.type = 'button';
      noteBtn.className = 'we2-key we2-moss-key-sm';
      noteBtn.dataset.csOnly = 'true';
      noteBtn.textContent = '存便签';
      noteBtn.addEventListener('click', async () => {
        if (!isAdmin()) {
          onToast?.('保存便签仅限 CS 管理员。', 'signal');
          return;
        }
        noteBtn.disabled = true;
        try {
          await api?.saveNote?.({ text: replyText.slice(0, 600) });
          onToast?.('已保存至操作员便签。', 'ok');
          onLog?.({ source: 'NOTE', text: '已将回复存入便签', level: 'ok' });
        } catch (err) {
          onToast?.(err?.message || '保存便签失败', 'alert');
        } finally {
          noteBtn.disabled = false;
        }
      });
      actionsEl.append(noteBtn);

      // CS-only Save to SAG button
      const sagBtn = document.createElement('button');
      sagBtn.type = 'button';
      sagBtn.className = 'we2-key we2-moss-key-sm';
      sagBtn.dataset.csOnly = 'true';
      sagBtn.textContent = '存入 SAG';
      sagBtn.addEventListener('click', async () => {
        if (!isAdmin()) {
          onToast?.('知识图谱写入仅限 CS 管理员。', 'signal');
          return;
        }
        sagBtn.disabled = true;
        try {
          const title = String(turn.user || 'MOSS 对话摘录').slice(0, 48);
          await api?.sagIngest?.({ title, content: `Q: ${turn.user || ''}\n\nA: ${replyText}`, source: 'chat' });
          onToast?.('已写入 SAG 知识图谱。', 'ok');
          onLog?.({ source: 'SAG', text: `已归档对话：${title}`, level: 'ok' });
        } catch (err) {
          onToast?.(err?.message || 'SAG 入库失败', 'alert');
        } finally {
          sagBtn.disabled = false;
        }
      });
      actionsEl.append(sagBtn);

      // CS-only Jev Draft Handoff button
      if (turn.status === 'replied' && turn.jev?.candidate_count > 0 && state?.jev_handoff) {
        const jevBtn = document.createElement('button');
        jevBtn.type = 'button';
        jevBtn.className = 'we2-key we2-moss-key-sm';
        jevBtn.dataset.csOnly = 'true';
        jevBtn.dataset.tone = 'focus';
        jevBtn.textContent = '填入草稿窗';
        jevBtn.addEventListener('click', async () => {
          if (!isAdmin()) {
            onToast?.('草稿窗回填仅限 CS 管理员。', 'signal');
            return;
          }
          jevBtn.disabled = true;
          try {
            const payload = {
              chat_id: turn.chat_id || state?.chat_id,
              turn_id: turn.id,
              operation_id: nextOperationId(),
            };
            const res = typeof api?.jevHandoff === 'function'
              ? await api.jevHandoff(payload)
              : await fetchJson('/api/context/jev-handoff', { method: 'POST', body: JSON.stringify(payload) });
            onToast?.(res?.status === 'filled' ? '已填入本机草稿窗。' : '草稿窗回填已提交。', 'ok');
          } catch (err) {
            onToast?.(err?.message || '草稿窗回填失败', 'alert');
          } finally {
            jevBtn.disabled = false;
          }
        });
        actionsEl.append(jevBtn);
      }
    }

    if ((turn.status === 'error' || turn.status === 'cancelled') && turn.user) {
      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'we2-key we2-moss-key-sm';
      retryBtn.dataset.tone = 'focus';
      retryBtn.textContent = '重试';
      retryBtn.addEventListener('click', () => {
        void submitText(turn.user);
      });
      actionsEl.append(retryBtn);
    }

    const statsParts = [];
    if (turn.reply_ms != null) statsParts.push(`${Math.round(Number(turn.reply_ms))}ms`);
    if (turn.token_usage?.total) statsParts.push(`${turn.token_usage.total} tok`);
    if (statsParts.length) {
      const statsSpan = document.createElement('span');
      statsSpan.className = 'we2-turn__stats';
      statsSpan.textContent = statsParts.join(' · ');
      actionsEl.append(statsSpan);
    }

    if (actionsEl.children.length) aiLi.append(actionsEl);

    // Follow-up suggestions on latest completed turn
    const suggestions = isLatest && !isBusyState(state) && Array.isArray(turn.suggestions)
      ? turn.suggestions.slice(0, 4)
      : [];
    if (suggestions.length) {
      const sugWrap = document.createElement('div');
      sugWrap.className = 'we2-turn__suggestions';
      suggestions.forEach((item) => {
        const prompt = typeof item === 'string' ? item : String(item?.prompt || item?.label || '');
        const label = typeof item === 'string' ? item : String(item?.label || item?.prompt || '');
        if (!prompt) return;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'we2-key we2-moss-key-sm';
        btn.textContent = label;
        btn.addEventListener('click', () => { void submitText(prompt); });
        sugWrap.append(btn);
      });
      if (sugWrap.children.length) aiLi.append(sugWrap);
    }

    frag.append(aiLi);
    return frag;
  }

  function syncEmotionFilterButtons(shown, total) {
    emoBtns.forEach((btn) => {
      btn.setAttribute('aria-pressed', String(btn.dataset.emoFamily === activeEmoFamily));
    });
    if (emoCountEl) {
      emoCountEl.textContent = activeEmoFamily === 'all'
        ? (total ? `${total} 轮` : '')
        : `${shown}/${total}`;
    }
  }

  function renderState(state, meta = {}) {
    latestState = state || latestState;
    latestMeta = meta || {};

    const nextChatId = String(latestState?.chat_id || '');
    if (lastChatId && nextChatId && lastChatId !== nextChatId) {
      activeEmoFamily = 'all';
      clearTurnWindowReadCache();
    }
    lastChatId = nextChatId;

    const activeChat = (latestState?.chats || []).find((c) => c.id === latestState?.chat_id);
    if (titleEl) titleEl.textContent = activeChat?.title || '核心终端';
    const allTurns = Array.isArray(latestState?.turns) ? latestState.turns : [];
    const modeTag = meta?.simulated ? 'SIM' : (meta?.offline ? 'OFFLINE' : 'LIVE');
    if (metaEl) metaEl.textContent = `${modeTag} · ${allTurns.length} TURNS`;
    if (dotEl) dotEl.dataset.state = meta?.offline ? 'crit' : (meta?.simulated ? 'warn' : 'live');
    if (modelEl) {
      const mName = latestState?.model || latestState?.model_id || '550W';
      const pName = latestState?.personality_id ? ` · ${String(latestState.personality_id).toUpperCase()}` : '';
      modelEl.textContent = `${mName}${pName}`;
    }

    // Filter turns by emotion family (always keep active thinking/saving/pending turns)
    const filteredTurns = activeEmoFamily === 'all'
      ? allTurns
      : allTurns.filter((tr) => (
          tr?.emotion?.family === activeEmoFamily
          || tr?.status === 'thinking'
          || tr?.status === 'saving'
          || tr?.status === 'pending'
        ));
    syncEmotionFilterButtons(filteredTurns.length, allTurns.length);

    // Sync inline MCP Elicitations & Tasks rack
    renderMcpRack(latestState);

    // 1) Loading state
    if (meta?.loading && !allTurns.length) {
      streamEl.innerHTML = `
        <div class="we2-dlg__state we2-corners" data-state="focus">
          <div class="we2-dlg__state-kicker">550W · QUANTUM UPLINK HANDSHAKE</div>
          <h3>正在建立 550W 量子链路…</h3>
          <div class="we2-ruler" aria-hidden="true"></div>
          <p>正在同步终端状态、模型配置与会话记录。若本机后端未启动，可在右翼 OPS 栏一键切换离线演练模式。</p>
        </div>
      `;
      syncComposerControls();
      return;
    }

    // 2) Error state (with no turns)
    if (meta?.error && !allTurns.length) {
      streamEl.innerHTML = `
        <div class="we2-dlg__state we2-corners" data-state="crit">
          <div class="we2-dlg__state-kicker">550W · LINK DIAGNOSTIC</div>
          <h3>链路同步受阻 · LINK FAULT</h3>
          <div class="we2-ruler" aria-hidden="true"></div>
          <p>${escapeHtml(String(meta.error))}</p>
          <div class="we2-keys">
            <button type="button" class="we2-key we2-moss-key-sm" data-tone="focus" data-dlg-retry>重试连接</button>
            <button type="button" class="we2-key we2-moss-key-sm" data-dlg-sim>进入离线演练</button>
          </div>
        </div>
      `;
      streamEl.querySelector('[data-dlg-retry]')?.addEventListener('click', () => api?.reconnect?.());
      streamEl.querySelector('[data-dlg-sim]')?.addEventListener('click', () => api?.forceSimulated?.(true));
      syncComposerControls();
      return;
    }

    // 3) Empty state
    if (!allTurns.length) {
      streamEl.innerHTML = `
        <div class="we2-dlg__state we2-corners" data-state="focus">
          <div class="we2-dlg__state-kicker">BEIJING SPACE CENTER · 550W STANDBY</div>
          <h3>550W MOSS 智能量子终端就绪</h3>
          <div class="we2-ruler" aria-hidden="true"></div>
          <p>当前会话尚无对话记录。可直接输入自然语言指令、/ 斜杠命令、截屏（Alt+S）或粘贴截图（Ctrl+V）。</p>
          <div class="we2-dlg__prompts" data-quick-prompts></div>
        </div>
      `;
      const qpWrap = streamEl.querySelector('[data-quick-prompts]');
      QUICK_PROMPTS.forEach((qp) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'we2-key we2-moss-key-sm';
        btn.textContent = qp.label;
        btn.addEventListener('click', () => { void submitText(qp.prompt); });
        qpWrap.append(btn);
      });
      syncComposerControls();
      return;
    }

    // 4) Filtered empty state
    if (!filteredTurns.length) {
      streamEl.innerHTML = `
        <div class="we2-dlg__state" data-state="focus">
          <h3>当前情绪谱系无匹配轮次</h3>
          <p>当前过滤条件「${escapeHtml(activeEmoFamily.toUpperCase())}」下没有匹配的历史轮次，点击 ALL 恢复全部对话。</p>
          <div class="we2-keys">
            <button type="button" class="we2-key we2-moss-key-sm" data-tone="focus" data-reset-emo>显示全部轮次 ALL</button>
          </div>
        </div>
      `;
      streamEl.querySelector('[data-reset-emo]')?.addEventListener('click', () => {
        activeEmoFamily = 'all';
        renderState(latestState, latestMeta);
      });
      syncComposerControls();
      return;
    }

    // 5) Normal turn stream
    const list = document.createElement('ol');
    list.className = 'we2-dlg__list';
    filteredTurns.forEach((turn) => {
      const realIdx = allTurns.indexOf(turn);
      list.append(renderTurnPair(turn, realIdx >= 0 ? realIdx : 0, allTurns.length, latestState));
    });

    const lastTurn = filteredTurns[filteredTurns.length - 1];
    const nextKey = `${latestState?.chat_id || ''}:${activeEmoFamily}:${filteredTurns.length}:${lastTurn?.id || ''}:${lastTurn?.status || ''}:${(lastTurn?.reply || lastTurn?.partial_reply || '').length}:${Array.isArray(lastTurn?.wireframes) ? lastTurn.wireframes.length : 0}`;
    const shouldForceScroll = nextKey !== lastTurnKey;
    lastTurnKey = nextKey;

    streamEl.replaceChildren(list);
    scrollToBottom(shouldForceScroll);
    syncComposerControls();
  }

  async function submitText(rawText, opts = {}) {
    const ignoreAttachment = Boolean(opts?.ignoreAttachment);
    const text = String(rawText ?? inputEl?.value ?? '').trim();
    const attachCopy = ignoreAttachment ? null : pendingAttachment;
    if (!text && !attachCopy) return;
    if (sending) return;

    // Intercept slash commands when no attachment is queued
    if (!attachCopy && text.startsWith('/')) {
      const [rawCmd, ...rest] = text.split(/\s+/);
      const matched = SLASH_COMMANDS.find((c) => c.cmd === rawCmd.toLowerCase());
      if (matched) {
        if (inputEl && rawText == null) {
          inputEl.value = '';
          autoResizeInput();
        }
        if (slashMenuEl) slashMenuEl.hidden = true;
        executeSlashAction(matched, rest.join(' '));
        return;
      }
    }

    sending = true;
    syncComposerControls();
    try {
      if (attachCopy) {
        if (typeof api?.attachFile === 'function') {
          await api.attachFile({
            name: attachCopy.name,
            mime: attachCopy.mime,
            prompt: text || `请分析附件：${attachCopy.name}`,
            chat_id: latestState?.chat_id || '',
            data_b64: attachCopy.data_b64,
          });
        } else {
          await api?.postAction?.('message', { text: `${text}\n[附件: ${attachCopy.name}]`.trim(), chat_id: latestState?.chat_id });
        }
        pendingAttachment = null;
        syncAttachmentBar();
      } else {
        await api?.postAction?.('message', { text, chat_id: latestState?.chat_id });
      }
      if (inputEl && rawText == null) {
        inputEl.value = '';
        autoResizeInput();
      }
      if (slashMenuEl) slashMenuEl.hidden = true;
      onLog?.({ source: 'OP', text: text || `[ATTACH] ${attachCopy?.name || ''}`, level: 'info' });
      scrollToBottom(true);
    } catch (err) {
      onToast?.(err?.message || '发送指令失败', 'alert');
      onLog?.({ source: 'OP', text: `发送失败：${err?.message || err}`, level: 'error' });
    } finally {
      sending = false;
      syncComposerControls();
      inputEl?.focus();
    }
  }

  // Event wiring
  cinemaLogBtn?.addEventListener('click', () => {
    const next = document.body.dataset.cinemaLog !== 'true';
    document.body.dataset.cinemaLog = String(next);
    cinemaLogBtn.setAttribute('aria-pressed', String(next));
    const total = Array.isArray(latestState?.turns) ? latestState.turns.length : 0;
    cinemaLogBtn.textContent = next ? '▾ 收起字幕' : (total ? `▴ 展开历史 (${total})` : '▴ 展开历史');
    if (next) scrollToBottom(true);
  });

  emoBarEl?.addEventListener('click', (ev) => {
    const btn = ev.target?.closest?.('[data-emo-family]');
    const fam = btn?.dataset?.emoFamily;
    if (!fam || fam === activeEmoFamily) return;
    activeEmoFamily = fam;
    renderState(latestState, latestMeta);
  });

  formEl?.addEventListener('submit', (ev) => {
    ev.preventDefault();
    void submitText();
  });

  inputEl?.addEventListener('input', () => {
    autoResizeInput();
    renderSlashMenu();
  });
  inputEl?.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
      ev.preventDefault();
      void submitText();
    } else if (ev.key === 'Escape' && slashMenuEl && !slashMenuEl.hidden) {
      slashMenuEl.hidden = true;
    }
  });
  inputEl?.addEventListener('paste', (ev) => {
    const items = ev.clipboardData?.items;
    if (!items) return;
    for (const item of items) {
      if (item.kind === 'file') {
        const file = item.getAsFile();
        if (file) {
          ev.preventDefault();
          void queueAttachmentFile(file);
          return;
        }
      }
    }
  });

  attachBtn?.addEventListener('click', () => attachFileEl?.click());
  attachFileEl?.addEventListener('change', () => {
    const file = attachFileEl.files?.[0];
    if (file) void queueAttachmentFile(file);
    attachFileEl.value = '';
  });
  attachClearBtn?.addEventListener('click', () => {
    pendingAttachment = null;
    syncAttachmentBar();
  });

  screenBtn?.addEventListener('click', () => { void captureScreenToComposer(); });
  cameraBtn?.addEventListener('click', async () => {
    if (typeof onCaptureCamera !== 'function') {
      onToast?.('未接入光学摄像头采集回调。', 'signal');
      return;
    }
    cameraBtn.disabled = true;
    try {
      const dataUrl = await onCaptureCamera();
      if (dataUrl) {
        attachCapturedDataUrl(dataUrl, `camera-${Date.now()}.png`, { prompt: '请识别镜头拍摄到的画面内容。' });
      } else {
        onToast?.('未获取到摄像头画面，请确认摄像头已开启或授予权限。', 'signal');
      }
    } catch (err) {
      onToast?.(err?.message || '摄像头拍照失败', 'alert');
    } finally {
      cameraBtn.disabled = false;
    }
  });
  winReadBtn?.addEventListener('click', () => { void openWindowRead(); });

  micBtn?.addEventListener('click', () => onToggleMic?.());
  autoSpeakBtn?.addEventListener('click', () => onToggleAutoSpeak?.());

  abortBtn?.addEventListener('click', async () => {
    abortBtn.disabled = true;
    try {
      const turns = Array.isArray(latestState?.turns) ? latestState.turns : [];
      const activeTurn = [...turns].reverse().find((tr) => tr.status === 'thinking' || tr.status === 'saving' || tr.status === 'pending');
      if (activeTurn?.id) {
        await api?.postAction?.('cancel', { turn_id: activeTurn.id });
        onToast?.('已发送中止指令。', 'signal');
      } else {
        onToast?.('当前无可中止的进行中任务。', 'focus');
      }
    } catch (err) {
      onToast?.(err?.message || '中止失败', 'alert');
    } finally {
      abortBtn.disabled = false;
    }
  });

  newChatBtn?.addEventListener('click', async () => {
    newChatBtn.disabled = true;
    try {
      await api?.postAction?.('new-chat', {});
      onToast?.('已开启新会话。', 'ok');
    } catch (err) {
      onToast?.(err?.message || '新建会话失败', 'alert');
    } finally {
      newChatBtn.disabled = false;
    }
  });

  chatsBtn?.addEventListener('click', () => onOpenChats?.());

  // Initial loading render
  renderState(null, { loading: true });

  return {
    renderState,
    setAuthRole(role) {
      authRole = role === 'CS' ? 'CS' : 'C';
      if (!isAdmin()) {
        clearComposerWindowRead();
        clearTurnWindowReadCache();
      }
      if (latestState) renderState(latestState, latestMeta);
    },
    setPhase(phase) {
      currentPhase = String(phase || 'standby').toLowerCase();
      if (dlgRootEl) dlgRootEl.dataset.phase = currentPhase;
      if (busDotEl) {
        busDotEl.dataset.state = currentPhase === 'takeover' ? 'crit'
          : currentPhase === 'thinking' ? 'warn'
            : currentPhase === 'speaking' ? 'ok' : 'live';
      }
      drawResonanceStrip(performance.now());
      syncComposerControls();
    },
    focusInput() {
      inputEl?.focus();
    },
    appendPrompt(text) {
      if (!inputEl) return;
      const cur = inputEl.value.trim();
      inputEl.value = cur ? `${cur} ${text}` : String(text || '');
      autoResizeInput();
      inputEl.focus();
    },
    fillComposer,
    submitText,
    setMicActive(on) {
      if (!micBtn) return;
      micBtn.setAttribute('aria-pressed', String(Boolean(on)));
      micBtn.textContent = on ? '收音中' : '麦采';
      if (on) micBtn.dataset.tone = 'alert';
      else delete micBtn.dataset.tone;
    },
    setAutoSpeak(on) {
      if (!autoSpeakBtn) return;
      autoSpeakBtn.setAttribute('aria-pressed', String(Boolean(on)));
      autoSpeakBtn.textContent = on ? '播报 ON' : '自动播报';
    },
    captureScreenToComposer,
    attachCapturedDataUrl,
    openWindowRead,
    destroy() {
      resDestroyed = true;
      if (resRaf) { cancelAnimationFrame(resRaf); resRaf = 0; }
      document.documentElement.removeEventListener('we2:freeze', onDlgFreeze);
      resizeObserver?.disconnect();
      clearComposerWindowRead();
      clearTurnWindowReadCache();
    },
  };
}
