/**
 * MOSS 550W Mobile Tactical UI Sub-Controller:
 *  1) Live Tool Execution Steps & Collapsible Mini Neural Trace (`turn.tool_trace` / `turn.trace`)
 *  2) Smart Follow-up Suggestion Chips (`turn.suggestions`, latest replied turn only, <= 3)
 *  3) Dynamic Tactical Skills Tray (`CS` syncs `/api/skills`, `C` gets read-only safe presets, 0 403s)
 *  4) Tactical Modes Switcher (`#m-mode-btn` + `#m-mode-strip`, GET/POST `/api/tactical-mode`)
 *  5) Read-Only Voice Engine Backend Chip (`VOX:AUTO` / `VOX:OMNI` / `VOX:STRM` / `VOX:CLD`)
 *  6) One-Click Reply Copy / SAG Save / Code Block Copy & Delegated VOX Queue Delegation
 *
 * Factory-injected DOM & callbacks — zero bare DOM ID/selector lookups.
 */
import { escapeHtml } from '../hud/utils.js';
import { getLocale, onLocaleChange, t } from '../i18n.js';
import { safeCopyText } from '../safe-web.js';
import { createMobileDelegatedVoxQueue } from './delegated-vox-queue.js';

const DEFAULT_TACTICAL_MODES = [
  { id: 'companion', name_zh: '日常伴侣', name_en: 'Companion', personality: 'partner', dnd: false },
  { id: 'focus', name_zh: '专注工作', name_en: 'Focus', personality: 'rational', dnd: true },
  { id: 'night', name_zh: '深夜轻语', name_en: 'Night', personality: 'partner', dnd: true },
  { id: 'briefing', name_zh: '战情简报', name_en: 'Briefing', personality: 'rational', dnd: false },
];

const MODE_META = {
  companion: { label: '伴侣', state: 'ok' },
  focus: { label: '专注', state: 'act' },
  night: { label: '深夜', state: 'info' },
  briefing: { label: '简报', state: 'intel' },
};
const MODE_ALIASES = { brief: 'briefing', ops: 'focus' };

const C_SAFE_SKILLS = [
  { id: 'c-weather', name: '今日天气', category: 'safe', prompt: '查一下今天的天气和穿衣建议' },
  { id: 'c-news', name: '热点速览', category: 'safe', prompt: '帮我汇总一下今天的重点新闻' },
  { id: 'c-time', name: '校时历法', category: 'safe', prompt: '现在几点了，今天农历星期几' },
  { id: 'c-music', name: '轻音伴听', category: 'safe', prompt: '先放一首舒缓的音乐吧' },
  { id: 'c-caps', name: '能力边界', category: 'safe', prompt: '你现在有哪些可以用的功能' },
];

const THINK_STAGES = [
  ['perceive', '01', 'think.stage_perceive'],
  ['memory', '02', 'think.stage_memory'],
  ['route', '03', 'think.stage_route'],
  ['tools', '04', 'think.stage_tools'],
  ['synthesize', '05', 'think.stage_synthesize'],
  ['affect', '06', 'think.stage_affect'],
];
const EMO_FILTER_FAMILIES = ['all', 'core', 'warmth', 'joy', 'wonder', 'gravity'];
const ACTIVE_TURN_STATES = new Set(['thinking', 'pending', 'saving']);
const MISSION_PRESETS = [
  ['focus', 'SCN:FOCUS', 'data'], ['cinema', 'SCN:ZEN', 'data'], ['duplex', 'SCN:LIVE', 'ok'],
  ['night', 'SCN:NIGHT', 'idle'], ['briefing', 'SCN:BRIEF', 'ok'],
];

function mkEl(tag, className = '', text = '') {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function wireCopyFeedback(btn, idleLabel, getText) {
  let resetTimer = 0;
  btn.addEventListener('click', async () => {
    const ok = await safeCopyText(getText());
    if (!btn.isConnected) return;
    clearTimeout(resetTimer);
    btn.textContent = ok ? '已复制' : '复制失败';
    if (ok) btn.dataset.copied = 'true';
    else delete btn.dataset.copied;
    resetTimer = setTimeout(() => {
      if (!btn.isConnected) return;
      btn.textContent = idleLabel;
      delete btn.dataset.copied;
    }, 1400);
  });
}

function traceRouteState(route) {
  const r = String(route || '').toLowerCase();
  if (r.includes('failover') || r.includes('error')) return 'warn';
  return (r === 'local' || r === 'direct_rule' || r === 'direct') ? 'ok' : 'data';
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
  return String(item.name || item.label || item.summary || item.reason || '');
}

function buildToolStepNode(tr) {
  const row = mkEl('li', 'm-tool-step fui-num');
  row.dataset.state = tr?.status === 'error' ? 'crit' : tr?.status === 'running' ? 'warn' : 'ok';
  const label = String(tr?.label || tr?.name || 'TOOL').trim();
  const args = tr?.args ? ` (${String(tr.args).slice(0, 36)})` : '';
  const metaText = tr?.status === 'running' ? 'RUN…'
    : tr?.status === 'error' ? (tr?.error ? `ERR · ${String(tr.error).slice(0, 24)}` : 'ERR')
      : (Number.isFinite(Number(tr?.ms)) ? `${Math.round(Number(tr.ms))}ms` : 'OK');
  row.append(mkEl('span', 'm-tool-step__name', `${label}${args}`), mkEl('span', 'm-tool-step__meta', metaText));
  return row;
}

function detectCodeLang(pre, codeEl) {
  const rawClass = `${codeEl?.className || ''} ${pre?.className || ''}`;
  const match = /(?:language|lang)-([a-z0-9_+#.-]+)/i.exec(rawClass);
  const raw = match?.[1] || codeEl?.dataset?.lang || pre?.dataset?.lang || 'code';
  return String(raw).trim().slice(0, 24).toUpperCase() || 'CODE';
}

export function enhanceCodeBlocks(bodyEl) {
  if (!bodyEl || typeof bodyEl.querySelectorAll !== 'function') return;
  for (const pre of bodyEl.querySelectorAll('pre')) {
    if (pre.dataset.mCodeEnhanced === '1') continue;
    const codeEl = pre.querySelector('code');
    if (!codeEl) continue;
    pre.dataset.mCodeEnhanced = '1';

    const existingWrap = pre.closest('.moss-md-code, .moss-code-block, .m-code-block');
    const firstChild = existingWrap?.firstElementChild;
    const existingHead = firstChild && firstChild !== pre && firstChild.querySelector('button') ? firstChild : null;
    const existingBtn = existingHead?.querySelector('button') || null;
    if (existingWrap && existingHead && existingBtn) {
      existingWrap.classList.add('m-code-block');
      existingHead.classList.add('m-code-block__head');
      existingHead.querySelector('.moss-md-code__lang, .moss-code-block__lang, .m-code-block__lang')?.classList.add('m-code-block__lang');
      existingBtn.classList.add('m-code-block__copy');
      continue;
    }

    const block = existingWrap || mkEl('div');
    block.classList.add('m-code-block');
    if (!existingWrap) {
      pre.parentNode?.insertBefore(block, pre);
      block.append(pre);
    }
    const head = mkEl('div', 'm-code-block__head');
    const copyBtn = mkEl('button', 'fui-key fui-key--sm m-code-block__copy', '复制');
    copyBtn.type = 'button';
    copyBtn.setAttribute('aria-label', '复制代码块');
    wireCopyFeedback(copyBtn, '复制', () => codeEl.textContent || '');
    head.append(mkEl('span', 'fui-num m-code-block__lang', detectCodeLang(pre, codeEl)), copyBtn);
    block.insertBefore(head, pre);
  }
}

export function createMobileTacticalUi({
  skillsToggleBtn, skillsTray, modeBtn, modeStrip, quickBar, voxCaptionEl, voiceBackendEl,
  renameBtn, renameBar, renameInput, renameCancelBtn,
  getActiveChat, onChatRenamed, onSendText, onAuthRequired, onFlashError, onModeApplied,
  onStopSpeak, isVoiceBusy, shouldAutoSpeak, onSpeakDelegated, onDelegatedNotice,
  onEmotionFilterChange, onSelectPreset,
}) {
  const expandedTraceIds = new Set();
  let isAdmin = false, trayOpen = false, skillsLoading = false, skillsAbort = null, lastSkillsFetchAt = 0;
  let skillsCache = [];
  let currentMode = 'companion', modesList = DEFAULT_TACTICAL_MODES;
  let modeStripOpen = false, modeBusy = false, modeAbort = null, modeLoadedOwner = null;
  let renameBarOpen = false, renameBusy = false, renameAbort = null, activeRenameChatId = '';
  let backendChip = voiceBackendEl || null, presetChip = null, activePreset = '', presetBusy = false;
  let activeEmoFamily = 'all', emoFilterEl = null, lastEmoTurns = [];

  const voxQueue = createMobileDelegatedVoxQueue({
    voxCaptionEl, onStopSpeak, isVoiceBusy, shouldAutoSpeak, onSpeakDelegated, onDelegatedNotice,
  });

  function ensurePresetChip() {
    if (presetChip) return presetChip;
    const host = modeBtn?.parentElement;
    if (!host || typeof host.append !== 'function') return null;
    const chip = mkEl('button', 'fui-badge fui-num m-preset-chip');
    chip.type = 'button'; chip.id = 'm-preset-chip';
    chip.addEventListener('click', () => {
      if (presetBusy) return;
      const idx = MISSION_PRESETS.findIndex(([k]) => k === activePreset);
      const nextId = MISSION_PRESETS[(idx + 1) % MISSION_PRESETS.length][0];
      presetBusy = true; renderPresetChip();
      Promise.resolve(onSelectPreset?.(nextId)).finally(() => { presetBusy = false; renderPresetChip(); });
    });
    host.append(chip);
    return (presetChip = chip);
  }

  function renderPresetChip() {
    const chip = ensurePresetChip();
    if (!chip) return;
    const meta = MISSION_PRESETS.find(([k]) => k === activePreset);
    const tag = meta ? meta[1] : 'SCN:STD';
    const isEn = getLocale().startsWith('en');
    chip.textContent = tag; chip.dataset.preset = meta ? activePreset : ''; chip.dataset.state = meta ? meta[2] : 'data';
    chip.disabled = presetBusy;
    chip.title = isEn ? `550W Preset: ${tag} (tap to cycle)` : `550W 任务场景: ${tag}（点击循环切换）`;
    chip.setAttribute('aria-label', isEn ? `Cycle mission preset, current ${tag}` : `切换任务场景，当前 ${tag}`);
  }

  function ensureBackendChip() {
    if (backendChip) return backendChip;
    const host = modeBtn?.parentElement;
    if (!host || typeof host.append !== 'function') return null;
    const chip = mkEl('span', 'fui-badge fui-num m-vox-backend');
    chip.id = 'm-vox-backend'; chip.dataset.voxBackend = 'true'; chip.dataset.state = 'data'; chip.hidden = true;
    host.append(chip);
    return (backendChip = chip);
  }

  function setVoiceBackend(info) {
    const chip = ensureBackendChip();
    if (!chip) return;
    if (!info || !info.tag) {
      chip.hidden = true;
      return;
    }
    const active = String(info.active || 'omnivoice');
    chip.textContent = String(info.tag);
    chip.dataset.backend = active;
    chip.dataset.smartTurn = info.smartTurnReady ? 'ready' : 'off';
    chip.dataset.state = active === 'omnivoice' ? 'ok' : active === 'cloud_tts' ? 'intel' : 'data';
    chip.title = `语音引擎: ${info.tag}${info.smartTurnReady ? ' · Smart-Turn 就绪' : ''}`;
    chip.hidden = false;
  }

  function startAbort(prev) {
    if (prev) prev.abort();
    return new AbortController();
  }

  async function postJsonRequest(url, payload, signal) {
    const resp = await fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload), ...(signal ? { signal } : {}),
    });
    return { ok: resp.ok, status: resp.status, data: await resp.json().catch(() => null) };
  }

  function setRenameBarOpen(next) {
    const canOpen = Boolean(next && activeRenameChatId);
    renameBarOpen = canOpen;
    if (canOpen) {
      if (trayOpen) { trayOpen = false; renderSkillsTray(); }
      if (modeStripOpen) { modeStripOpen = false; renderModeUi(); }
      if (renameInput) renameInput.value = String(getActiveChat?.()?.title || '').trim();
    }
    if (renameBar) renameBar.hidden = !canOpen;
    renameBtn?.setAttribute('aria-expanded', String(canOpen));
    if (canOpen && renameInput) { renameInput.focus(); renameInput.select(); }
  }

  function syncRenameTarget(nextChatId) {
    const cid = String(nextChatId || '').trim();
    const changed = cid !== activeRenameChatId;
    activeRenameChatId = cid;
    if (renameBtn) renameBtn.hidden = !cid;
    if (!cid || changed) setRenameBarOpen(false);
  }

  async function submitRename() {
    if (renameBusy) return;
    const cid = String(getActiveChat?.()?.id || activeRenameChatId || '').trim();
    if (!cid) return;
    const title = String(renameInput?.value || '').replace(/[\r\n]+/g, ' ').trim();
    if (!title || title.length > 60) { onFlashError?.('标题须为 1~60 字'); renameInput?.focus(); return; }
    renameAbort = startAbort(renameAbort);
    renameBusy = true;
    const controls = renameBar ? [...renameBar.querySelectorAll('input, button')] : [];
    for (const el of controls) el.disabled = true;
    try {
      const { ok, status, data } = await postJsonRequest(`/api/chats/${encodeURIComponent(cid)}/rename`, { title }, renameAbort.signal);
      if (status === 401) { onAuthRequired?.(data?.error || '需要重新验证 4 位授权码'); return; }
      if (!ok) { onFlashError?.(data?.error || `HTTP ${status}`); return; }
      onChatRenamed?.({ chat_id: cid, title: String(data?.title || title).trim() || title });
      setRenameBarOpen(false);
    } catch (err) {
      if (err?.name !== 'AbortError') onFlashError?.('重命名失败');
    } finally {
      renameBusy = false;
      for (const el of controls) el.disabled = false;
    }
  }

  renameBtn?.addEventListener('click', () => setRenameBarOpen(!renameBarOpen));
  renameCancelBtn?.addEventListener('click', () => setRenameBarOpen(false));
  renameBar?.addEventListener('submit', (ev) => { ev.preventDefault(); void submitRename(); });
  renameInput?.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') { ev.preventDefault(); setRenameBarOpen(false); } });

  function syncQuickBar() {
    if (!quickBar) return;
    for (const btn of quickBar.querySelectorAll('[data-role-quick]')) {
      const label = isAdmin ? btn.dataset.csLabel : btn.dataset.cLabel;
      const quick = isAdmin ? btn.dataset.csQuick : btn.dataset.cQuick;
      if (label) btn.textContent = label;
      if (quick) { btn.dataset.quick = quick; btn.title = quick; }
    }
  }

  function renderModeUi() {
    const meta = MODE_META[currentMode] || MODE_META.companion;
    const activeInfo = modesList.find((m) => m.id === currentMode);
    if (modeBtn) {
      modeBtn.textContent = `情境·${meta.label}`;
      modeBtn.dataset.mode = currentMode;
      modeBtn.dataset.state = meta.state;
      modeBtn.setAttribute('aria-expanded', String(modeStripOpen));
      modeBtn.title = `${activeInfo?.name_zh || meta.label}（${isAdmin ? 'CS 全局联动' : '个人语气模式'}）`;
    }
    if (!modeStrip) return;
    modeStrip.hidden = !modeStripOpen;
    if (!modeStripOpen) return;
    modeStrip.replaceChildren(...modesList.map((m) => {
      const id = String(m.id || ''), mMeta = MODE_META[id] || { label: m.name_zh || id, state: 'data' };
      const btn = mkEl('button', 'fui-key fui-key--sm m-mode-opt', mMeta.label);
      btn.type = 'button'; btn.dataset.mode = id;
      btn.setAttribute('aria-pressed', String(id === currentMode));
      btn.disabled = modeBusy; btn.title = m.name_zh || mMeta.label;
      btn.addEventListener('click', () => void selectTacticalMode(id));
      return btn;
    }));
  }

  function setModeStripOpen(next) {
    modeStripOpen = Boolean(next);
    if (modeStripOpen && trayOpen) { trayOpen = false; renderSkillsTray(); }
    if (modeStripOpen && renameBarOpen) setRenameBarOpen(false);
    renderModeUi();
  }

  async function loadTacticalMode() {
    modeAbort = startAbort(modeAbort);
    try {
      const resp = await fetch('/api/tactical-mode', { cache: 'no-store', signal: modeAbort.signal });
      if (resp.status === 401) { onAuthRequired?.('需要重新验证 4 位授权码'); return; }
      if (!resp.ok) return;
      const data = await resp.json().catch(() => null);
      if (!data || typeof data !== 'object') return;
      if (Array.isArray(data.modes) && data.modes.length) modesList = data.modes;
      if (typeof data.mode === 'string' && data.mode) currentMode = data.mode;
      renderModeUi();
    } catch { /* ignore aborted or transient network errors */ }
  }

  async function selectTacticalMode(modeId) {
    if (!modeId || modeBusy) return;
    modeBusy = true; renderModeUi();
    try {
      const { ok, status, data } = await postJsonRequest('/api/tactical-mode', { mode: modeId });
      if (status === 401) { onAuthRequired?.(data?.error || '需要重新验证 4 位授权码'); return; }
      if (!ok) { onFlashError?.(data?.error || `HTTP ${status}`); return; }
      if (Array.isArray(data?.modes) && data.modes.length) modesList = data.modes;
      currentMode = String(data?.mode || modeId);
      modeStripOpen = false;
      onModeApplied?.(data || { mode: currentMode });
    } catch { onFlashError?.('情境模式切换失败'); } finally { modeBusy = false; renderModeUi(); }
  }

  modeBtn?.addEventListener('click', () => setModeStripOpen(!modeStripOpen));

  function renderSkillsTray() {
    if (!skillsTray) return;
    skillsTray.hidden = !trayOpen;
    skillsToggleBtn?.setAttribute('aria-expanded', String(trayOpen));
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
      const btn = mkEl('button', 'm-skills__btn', String(sk.name || sk.slug || 'SKILL').slice(0, 18));
      btn.type = 'button';
      btn.dataset.state = isAdmin ? (sk.category === 'custom' ? 'act' : 'ok') : 'data';
      btn.title = String(sk.description || sk.prompt || '');
      btn.addEventListener('click', () => {
        const prompt = String(sk.prompt || '').trim();
        if (!prompt) return;
        if (isAdmin && typeof sk.id === 'number') {
          void postJsonRequest('/api/skills', { mark_used: sk.id }).catch(() => {});
        }
        setTrayOpen(false);
        void onSendText?.(prompt);
      });
      grid.append(btn);
    }
  }

  function setTrayOpen(next) {
    trayOpen = Boolean(next);
    if (trayOpen && modeStripOpen) { modeStripOpen = false; renderModeUi(); }
    if (trayOpen && renameBarOpen) setRenameBarOpen(false);
    if (trayOpen && isAdmin && (!skillsCache.length || Date.now() - lastSkillsFetchAt > 15000)) {
      void loadAdminSkills();
    }
    renderSkillsTray();
  }

  async function loadAdminSkills({ force = false } = {}) {
    if (!isAdmin || (skillsLoading && !force)) return;
    skillsAbort = startAbort(skillsAbort);
    skillsLoading = true;
    if (trayOpen) renderSkillsTray();
    try {
      const resp = await fetch('/api/skills', { cache: 'no-store', signal: skillsAbort.signal });
      if (resp.status === 401) { onAuthRequired?.('需要重新验证 4 位授权码'); return; }
      if (!resp.ok) return;
      const data = await resp.json().catch(() => null);
      if (!isAdmin) return;
      skillsCache = Array.isArray(data?.skills) ? data.skills : [];
      lastSkillsFetchAt = Date.now();
    } catch { /* ignore aborted or transient network errors */ } finally {
      skillsLoading = false;
      if (trayOpen) renderSkillsTray();
    }
  }

  skillsToggleBtn?.addEventListener('click', () => setTrayOpen(!trayOpen));

  function buildToolSteps(turn) {
    const list = Array.isArray(turn?.tool_trace) ? turn.tool_trace : [];
    if (!list.length) return null;
    const active = turn.status === 'thinking' || turn.status === 'pending' || turn.status === 'saving';
    if (!active && turn.trace && typeof turn.trace === 'object') return null;

    const ul = mkEl('ul', 'm-tool-steps__list');
    for (const tr of list) ul.append(buildToolStepNode(tr));
    if (active) {
      const box = mkEl('div', 'm-tool-steps');
      box.setAttribute('aria-label', '实时工具执行');
      box.append(ul);
      return box;
    }
    const details = mkEl('details', 'm-tool-steps');
    const totalMs = list.reduce((acc, item) => acc + (Number(item?.ms) || 0), 0);
    details.append(
      mkEl('summary', 'm-tool-steps__sum fui-num', t('turn.trace_label', { n: list.length, ms: Math.round(totalMs) })),
      ul,
    );
    return details;
  }

  function buildMiniTrace(turn) {
    const tr = turn?.trace;
    if (!tr || typeof tr !== 'object' || turn?.status === 'thinking') return null;

    const tid = String(turn.id || '');
    const routeRaw = String(tr.route || 'local').trim();
    const routeCode = routeRaw.toUpperCase();
    const provider = String(tr.provider || '').trim();
    const model = String(tr.model || '').trim();
    const rawMs = Number.isFinite(Number(tr.reply_ms)) ? Number(tr.reply_ms) : Number(turn.reply_ms);
    const msVal = Number.isFinite(rawMs) ? Math.round(rawMs) : null;

    const toTextList = (arr) => (Array.isArray(arr) ? arr : []).map(formatTraceItem).filter(Boolean);
    const [tools, soulHits, sagHits, rsiApplied, rsiSuppressed] = [
      tr.tools, tr.soul_hits, tr.sag_hits, tr.rsi_applied, tr.rsi_suppressed,
    ].map(toTextList);
    const pillParts = [
      routeCode, msVal !== null && `${msVal}ms`,
      tools.length && t('trace.badge_tools', { n: tools.length }),
      soulHits.length && `SOUL ${soulHits.length}`, sagHits.length && `SAG ${sagHits.length}`,
      rsiApplied.length && `RSI +${rsiApplied.length}`, rsiSuppressed.length && `BLK ${rsiSuppressed.length}`,
    ].filter(Boolean);

    const isOpen = expandedTraceIds.has(tid);
    const wrap = mkEl('div', 'm-trace');
    wrap.dataset.state = traceRouteState(routeRaw);

    const pill = mkEl('button', 'm-trace-pill fui-num');
    pill.type = 'button';
    pill.setAttribute('aria-expanded', String(isOpen));
    pill.innerHTML = `<span class="m-trace-pill__text">${escapeHtml(pillParts.join(' · '))}</span>`
      + `<span class="m-trace-pill__chev" aria-hidden="true">${isOpen ? '▾' : '▸'}</span>`;

    const detail = mkEl('div', 'm-trace-detail');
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

    const makeSection = (label, arr, state) => (!arr.length ? '' : (
      `<div class="m-trace-detail__row"><span class="fui-label">${escapeHtml(label)}</span>`
      + `<div class="m-trace-detail__chips">${arr.slice(0, 6).map((x) => `<span class="m-trace-chip" data-state="${state}">${escapeHtml(x)}</span>`).join('')}</div></div>`
    ));

    detail.innerHTML = `<div class="m-trace-detail__row fui-num">`
      + `<span class="fui-label">${escapeHtml(t('trace.route'))}</span><span>${escapeHtml(routeCode)}</span>`
      + `<span class="fui-label">${escapeHtml(t('trace.provider'))}</span><span>${escapeHtml(engineLabel)}</span>`
      + (msVal !== null ? `<span class="fui-label">${escapeHtml(t('trace.latency'))}</span><span>${msVal}ms</span>` : '')
      + `</div><div class="m-trace-detail__row"><span class="fui-label">${escapeHtml(t('trace.tools'))}</span><div class="m-trace-detail__chips">${toolChips}</div></div>`
      + makeSection('SOUL', soulHits, 'data') + makeSection('SAG', sagHits, 'data')
      + makeSection('RSI +', rsiApplied, 'ok') + makeSection('RSI BLK', rsiSuppressed, 'warn');

    pill.addEventListener('click', () => {
      const nextOpen = detail.hidden;
      detail.hidden = !nextOpen;
      pill.setAttribute('aria-expanded', String(nextOpen));
      const chev = pill.querySelector('.m-trace-pill__chev');
      if (chev) chev.textContent = nextOpen ? '▾' : '▸';
      if (tid) (nextOpen ? expandedTraceIds.add(tid) : expandedTraceIds.delete(tid));
    });

    wrap.append(pill, detail);
    return wrap;
  }

  function ensureEmoFilterEl() {
    if (emoFilterEl) return emoFilterEl;
    const anchor = quickBar || modeStrip || skillsTray;
    const parent = anchor?.parentElement;
    if (!parent || typeof parent.insertBefore !== 'function') return null;
    const doc = anchor.ownerDocument || document;
    const bar = doc.createElement('div');
    bar.className = 'm-emo-filter';
    bar.setAttribute('role', 'toolbar');
    bar.setAttribute('aria-label', t('dialogue.emo_filter_label'));
    bar.hidden = true;
    const btns = EMO_FILTER_FAMILIES.map((key) => {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'm-emo-filter__btn';
      btn.dataset.emoFamily = key;
      btn.addEventListener('click', () => {
        if (activeEmoFamily === key) return;
        activeEmoFamily = key;
        syncEmotionFilter(lastEmoTurns);
        onEmotionFilterChange?.(activeEmoFamily);
      });
      return btn;
    });
    const cnt = doc.createElement('span');
    cnt.className = 'm-emo-filter__count fui-num';
    cnt.hidden = true;
    bar.replaceChildren(...btns, cnt);
    parent.insertBefore(bar, anchor.nextSibling);
    return (emoFilterEl = bar);
  }

  function syncEmotionFilter(turns) {
    lastEmoTurns = Array.isArray(turns) ? turns : [];
    if (!lastEmoTurns.some((tr) => Boolean(tr?.emotion?.family))) {
      activeEmoFamily = 'all';
      if (emoFilterEl) emoFilterEl.hidden = true;
      return;
    }
    const bar = ensureEmoFilterEl();
    if (!bar) return;
    bar.hidden = false;
    bar.setAttribute('aria-label', t('dialogue.emo_filter_label'));
    for (const b of bar.querySelectorAll('[data-emo-family]')) {
      const key = b.dataset.emoFamily, lbl = t(`dialogue.emo_filter_${key}`);
      b.textContent = lbl === `dialogue.emo_filter_${key}` ? key.toUpperCase() : lbl;
      b.setAttribute('aria-pressed', String(key === activeEmoFamily));
    }
    const cntEl = bar.querySelector('.m-emo-filter__count');
    if (cntEl) {
      const filtered = activeEmoFamily !== 'all';
      cntEl.hidden = !filtered;
      cntEl.textContent = filtered
        ? t('dialogue.emo_filter_count', { shown: lastEmoTurns.filter((tr) => tr?.emotion?.family === activeEmoFamily || ACTIVE_TURN_STATES.has(tr?.status)).length, total: lastEmoTurns.length })
        : '';
    }
  }

  function resetEmotionFilter() {
    activeEmoFamily = 'all';
    syncEmotionFilter(lastEmoTurns);
  }

  function refreshI18n() {
    if (lastEmoTurns.length) syncEmotionFilter(lastEmoTurns);
    renderPresetChip();
  }
  const stopLocaleSub = onLocaleChange(refreshI18n);

  syncQuickBar();
  renderModeUi();
  renderPresetChip();

  return {
    setRole(nextIsAdmin, ownerCode = '') {
      const admin = Boolean(nextIsAdmin);
      const code = String(ownerCode || (admin ? 'MOSS' : 'C'));
      const ownerChanged = code !== modeLoadedOwner;
      isAdmin = admin;
      syncQuickBar();
      renderModeUi();
      if (ownerChanged) { modeLoadedOwner = code; void loadTacticalMode(); }
      if (!isAdmin) {
        skillsAbort?.abort(); skillsAbort = null; skillsCache = []; lastSkillsFetchAt = 0; skillsLoading = false;
        renderSkillsTray();
        return;
      }
      renderSkillsTray();
      if (ownerChanged || lastSkillsFetchAt === 0) void loadAdminSkills({ force: true });
    },
    syncMode(modeId) {
      const raw = String(modeId || '').trim().toLowerCase();
      const norm = MODE_ALIASES[raw] || raw;
      if (MODE_META[norm] && !modeBusy && norm !== currentMode) {
        currentMode = norm;
        renderModeUi();
      }
    },
    syncPreset(presetId) {
      const id = String(presetId || '').trim().toLowerCase();
      activePreset = MISSION_PRESETS.some(([k]) => k === id) ? id : '';
      renderPresetChip();
    },
    refreshI18n,
    setVoiceBackend,
    createCopyButton(turn) {
      const replyText = String(turn?.reply ?? '');
      if (turn?.status !== 'replied' || !replyText.trim()) return null;
      const btn = mkEl('button', 'fui-btn m-copy-btn', '复制');
      btn.type = 'button';
      btn.setAttribute('aria-label', '复制回复');
      wireCopyFeedback(btn, '复制', () => replyText);
      return btn;
    },
    createSaveSagButton(turn) {
      if (!isAdmin) return null;
      const replyText = String(turn?.reply ?? '').trim();
      if (turn?.status !== 'replied' || !replyText) return null;
      const btn = mkEl('button', 'fui-btn m-sag-btn', '存知识');
      btn.type = 'button'; btn.dataset.csOnly = 'true';
      btn.setAttribute('aria-label', '存入 SAG 知识库');
      let resetTimer = 0, busy = false;
      const markError = (msg) => {
        onFlashError?.(msg); btn.textContent = '失败'; btn.dataset.sagState = 'error'; btn.disabled = false;
        resetTimer = setTimeout(() => { if (btn.isConnected) { btn.textContent = '存知识'; delete btn.dataset.sagState; } }, 1600);
      };
      btn.addEventListener('click', async () => {
        if (!isAdmin || busy || btn.dataset.sagState === 'saved') return;
        busy = true; clearTimeout(resetTimer); btn.disabled = true; btn.textContent = '存入中…'; delete btn.dataset.sagState;
        const title = String(turn?.user || replyText).replace(/\s+/g, ' ').trim().slice(0, 48);
        const sourceRef = turn?.id ? `turn:${turn.id}` : '';
        try {
          const { ok, status, data } = await postJsonRequest('/api/sag/ingest', { title, content: replyText, source: 'chat', source_ref: sourceRef });
          if (!btn.isConnected) return;
          if (status === 401) { onAuthRequired?.(data?.error || '需要重新验证 4 位授权码'); btn.textContent = '存知识'; btn.disabled = false; return; }
          if (!ok) { markError(data?.error || `SAG ${status}`); return; }
          btn.textContent = '已存'; btn.dataset.sagState = 'saved'; btn.title = '已存入 SAG 知识库'; btn.disabled = false;
        } catch { if (btn.isConnected) markError('存入 SAG 失败'); } finally { busy = false; }
      });
      return btn;
    },
    enhanceCodeBlocks,
    syncRenameTarget,
    buildTurnSig(turn) {
      const tt = Array.isArray(turn?.tool_trace)
        ? turn.tool_trace.map((x) => `${x?.id || ''}:${x?.name || ''}:${x?.status || ''}:${x?.ms ?? ''}:${x?.error || ''}`).join(';')
        : '';
      const tr = turn?.trace && typeof turn.trace === 'object' ? JSON.stringify(turn.trace) : '';
      const em = turn?.emotion?.id ? `${turn.emotion.id}:${turn.emotion.state || ''}` : '';
      const ts = turn?.thinking_stage && typeof turn.thinking_stage === 'object'
        ? `${turn.thinking_stage.phase || ''}:${turn.thinking_stage.route || ''}:${turn.thinking_stage.detail || ''}:${turn.thinking_stage.updated_at || ''}`
        : '';
      return `${isAdmin ? 'CS' : 'C'}|${tt}|${tr}|${em}|${ts}`;
    },
    renderThinkingStrip(turn) {
      if (!turn || turn.status !== 'thinking' || String(turn.reply || '').trim()) return null;
      const st = turn.thinking_stage && typeof turn.thinking_stage === 'object' ? turn.thinking_stage : {};
      const phase = String(st.phase || 'perceive').trim().toLowerCase();
      let activeIdx = THINK_STAGES.findIndex(([id]) => id === phase);
      if (activeIdx < 0) activeIdx = 0;
      const [activeId, activeCode, activeKey] = THINK_STAGES[activeIdx];
      const wrap = mkEl('div', 'm-think-strip');
      wrap.dataset.phase = activeId;
      const head = mkEl('div', 'm-think-strip__head fui-num');
      head.append(
        mkEl('span', 'm-think-strip__cur', `${activeCode} ${t(activeKey)}`),
        mkEl('span', 'm-think-strip__detail', String(st.detail || st.route || t('think.active_hint'))),
      );
      const rail = mkEl('div', 'm-think-strip__rail');
      for (let i = 0; i < THINK_STAGES.length; i++) {
        const [id, code, key] = THINK_STAGES[i];
        const seg = mkEl('span', 'm-think-strip__seg fui-num');
        seg.dataset.phase = id;
        seg.dataset.state = i < activeIdx ? 'done' : i === activeIdx ? 'active' : 'idle';
        seg.title = `${code} ${t(key)}`;
        seg.append(mkEl('i', 'm-think-strip__dot'), mkEl('span', 'm-think-strip__code', code));
        rail.append(seg);
      }
      wrap.append(head, rail);
      return wrap;
    },
    renderEmotionChip(turn) {
      const emo = turn?.emotion;
      const id = String(emo?.id || '').trim().toLowerCase();
      if (!id) return null;
      const isEn = getLocale().startsWith('en');
      const key = `emotion.${id}`;
      const tr = t(key);
      const label = tr && tr !== key ? tr : String((isEn ? emo.label_en : emo.label_zh) || emo.label_zh || emo.label_en || id);
      const el = mkEl('span', 'm-emo-tag fui-num', label);
      el.dataset.emotion = id;
      el.dataset.state = String(emo.state || 'data');
      const hint = [emo.code, emo.family, emo.streaming_style].filter(Boolean).join(' · ');
      if (hint) el.title = hint;
      return el;
    },
    renderToolSteps(bodyEl, turn) { const node = buildToolSteps(turn); if (node && bodyEl) bodyEl.append(node); },
    renderMiniTrace(bodyEl, turn) { const node = buildMiniTrace(turn); if (node && bodyEl) bodyEl.append(node); },
    syncSuggestions(msgEl, turn, isLatest) {
      if (!msgEl) return;
      const existing = msgEl.querySelector('.m-suggest');
      const canShow = Boolean(isLatest && turn?.status === 'replied' && turn?.reply && Array.isArray(turn?.suggestions) && turn.suggestions.length);
      const items = canShow
        ? turn.suggestions.filter((s) => s && typeof s === 'object' && (String(s.prompt || '').trim() || String(s.label || '').trim())).slice(0, 3)
        : [];
      if (!items.length) { existing?.remove(); return; }
      const sig = JSON.stringify(items.map((s) => [s.label || '', s.prompt || '', s.kind || '']));
      if (existing && existing.dataset.sugSig === sig) return;

      const wrap = mkEl('div', 'm-suggest');
      wrap.dataset.sugSig = sig;
      wrap.setAttribute('aria-label', '智能追问');
      for (const item of items) {
        const prompt = String(item.prompt || item.label || '').trim();
        const chip = mkEl('button', 'm-suggest__chip', String(item.label || item.prompt || '').trim().slice(0, 20));
        chip.type = 'button'; chip.dataset.kind = String(item.kind || 'general');
        chip.title = prompt; chip.setAttribute('aria-label', prompt);
        chip.addEventListener('click', () => void onSendText?.(prompt));
        wrap.append(chip);
      }
      if (existing) existing.replaceWith(wrap);
      else msgEl.append(wrap);
    },
    syncEmotionFilter, getEmotionFamily: () => activeEmoFamily, resetEmotionFilter,
    renderVoxCaption: voxQueue.renderVoxCaption, observeDelegatedTurns: voxQueue.observeDelegatedTurns,
    enqueueDelegatedResult: voxQueue.enqueueDelegatedResult, cancelDelegatedResult: voxQueue.cancelDelegatedResult,
    flushDelegatedQueue: voxQueue.flushDelegatedQueue, clearDelegatedQueue: voxQueue.clearDelegatedQueue,
    getDelegatedQueueState: voxQueue.getDelegatedQueueStatus,
    reset() {
      expandedTraceIds.clear(); setTrayOpen(false); setModeStripOpen(false); syncRenameTarget('');
      activePreset = ''; renderPresetChip(); lastEmoTurns = []; resetEmotionFilter(); voxQueue.reset();
    },
    teardown() {
      stopLocaleSub?.();
      for (const ac of [skillsAbort, modeAbort, renameAbort]) ac?.abort();
      skillsAbort = modeAbort = renameAbort = null;
    },
  };
}
