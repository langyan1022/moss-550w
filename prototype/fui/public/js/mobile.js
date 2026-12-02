import { t } from '/js/i18n.js';
import { renderSafeMarkdown } from '/js/dialogue.js';
import { renderGenerativeWidget } from '/js/brain-deck.js';
import { createWeatherSubmissions, delegatedKindMeta, getDelegatedJob } from '/js/weather-submission.js';
import { createMobileVoiceBridge } from './mobile/voice-bridge.js';
import { createMobileTacticalUi } from './mobile/tactical-ui.js';
import { createMobileMediaBar } from './mobile/media-bar.js';
import { buildExtrasHtml, createMobilePwaPushMcp } from './mobile/pwa-push-mcp.js';
import { renderMobileBilibiliTurn } from './mobile/bilibili-turn-view.js';

const feed = document.getElementById('m-feed');
const form = document.getElementById('m-form');
const input = document.getElementById('m-input');
const linkEl = document.getElementById('m-link');
const chatSel = document.getElementById('m-chat-sel');
const persSel = document.getElementById('m-personality');
const modelSel = document.getElementById('m-model');
const ttsBtn = document.getElementById('m-tts');
const micBtn = document.getElementById('m-mic');
const newChatBtn = document.getElementById('m-new-chat');
const audioEl = document.getElementById('m-audio');
const authOverlay = document.getElementById('m-auth');
const authForm = document.getElementById('m-auth-form');
const authInput = document.getElementById('m-auth-input');
const authErr = document.getElementById('m-auth-err');
const authChip = document.getElementById('m-auth-chip');
const shellEl = document.querySelector('.m-shell');

function mkBadge(state, text) {
  const el = document.createElement('span');
  el.className = 'fui-badge';
  el.dataset.state = state;
  el.textContent = text;
  return el;
}

function mkBtn(text, onClick, cls = 'fui-btn') {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = cls;
  btn.textContent = text;
  btn.addEventListener('click', onClick);
  return btn;
}

let chatId = '';
let latestMobileState = null;
let latestRevision = -1;
let sseDisconnected = false;
const delegatedSubmissions = createWeatherSubmissions();
let visibleLimit = 20;
let firstRenderDone = false;
let lastSpokenTurn = '';
let isAdminRole = true;
let activeOwnerCode = 'MOSS';
let authRequiredMode = true;
let es = null;

function openAuthPrompt(msg, { switchMode = false } = {}) {
  authRequiredMode = !switchMode;
  if (!switchMode && es) { es.close(); es = null; }
  authOverlay.hidden = false;
  if (shellEl) shellEl.inert = true;
  authErr.textContent = msg || '';
  authErr.hidden = !msg;
  if (authInput) { authInput.value = ''; authInput.focus(); }
}
authOverlay?.addEventListener('click', (ev) => {
  if (!authRequiredMode && ev.target === authOverlay) {
    authOverlay.hidden = true;
    if (shellEl) shellEl.inert = false;
  }
});
document.addEventListener('keydown', (ev) => {
  if (!authRequiredMode && ev.key === 'Escape' && !authOverlay.hidden) {
    authOverlay.hidden = true;
    if (shellEl) shellEl.inert = false;
  }
});

function flashLinkError(msg) {
  linkEl.dataset.state = 'warn';
  linkEl.textContent = String(msg || 'ERR').slice(0, 18);
}

async function postJson(url, body) {
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await resp.json().catch(() => null);
  if (resp.status === 401) {
    openAuthPrompt((data && data.error) || '需要重新验证 4 位授权码');
    return null;
  }
  if (!resp.ok) {
    flashLinkError(`HTTP ${resp.status}`);
    return null;
  }
  return data || {};
}

async function loadModels() {
  try {
    const resp = await fetch('/api/models', { cache: 'no-store' });
    if (!resp.ok) return;
    const data = await resp.json();
    const items = data.models || [];
    modelSel.replaceChildren();
    for (const m of items) {
      const opt = document.createElement('option');
      opt.value = m.id;
      opt.textContent = m.label || m.model || m.id;
      opt.disabled = m.available === false;
      modelSel.append(opt);
    }
    if (data.selected) modelSel.value = data.selected;
  } catch { /* ignore */ }
}

async function loadPresets() {
  try {
    const resp = await fetch('/api/system/presets', { cache: 'no-store' });
    if (!resp.ok) return;
    const data = await resp.json().catch(() => null);
    if (data && typeof data === 'object') tacticalUi.syncPreset(data.active || '');
  } catch { /* ignore */ }
}

const PRESET_TO_MODE = {
  focus: 'focus', cinema: 'companion', duplex: 'companion', night: 'night', briefing: 'briefing',
};

async function applyMissionPreset(presetId) {
  const data = await postJson('/api/system/presets', { preset_id: presetId });
  if (!data) return;
  const activeId = data.active || presetId;
  tacticalUi.syncPreset(activeId);
  const modeId = data.mode || PRESET_TO_MODE[activeId] || data.tactical_mode || data.applied?.mode;
  if (modeId) tacticalUi.syncMode(modeId);
  const pers = data?.applied?.personality;
  if (pers && [...persSel.options].some((o) => o.value === pers)) persSel.value = pers;
  if (latestMobileState && pers) latestMobileState.personality_id = pers;
  if (data?.applied) mediaBarCtrl.applyModeSleep(data.applied.sleep_timer_min);
  if (data.voice_backend_applied) void voiceBridge.refreshVoiceBackend();
}

const pwaPushMcp = createMobilePwaPushMcp({
  alertBanner: document.getElementById('m-alert-banner'),
  alertBadge: document.getElementById('m-alert-badge'),
  alertTitle: document.getElementById('m-alert-title'),
  alertBody: document.getElementById('m-alert-body'),
  alertDismiss: document.getElementById('m-alert-dismiss'),
  mcpRack: document.getElementById('m-mcp-rack'),
  pushBtn: document.getElementById('m-push'),
  postJson,
  onFlashError: flashLinkError,
  getIsAdmin: () => isAdminRole,
});

const voiceBridge = createMobileVoiceBridge({
  micBtn,
  ttsBtn,
  audioEl,
  onSendText: (text) => sendText(text),
  onFlashError: flashLinkError,
  onAuthRequired: (msg) => openAuthPrompt(msg),
  onCaptionState: (meta) => tacticalUi.renderVoxCaption(meta),
  onVoiceBackendChange: (info) => tacticalUi.setVoiceBackend(info),
});

const tacticalUi = createMobileTacticalUi({
  skillsToggleBtn: document.getElementById('m-skills-toggle'),
  skillsTray: document.getElementById('m-skills-tray'),
  modeBtn: document.getElementById('m-mode-btn'),
  modeStrip: document.getElementById('m-mode-strip'),
  quickBar: document.getElementById('m-quick-bar'),
  voxCaptionEl: document.getElementById('m-vox-caption'),
  renameBtn: document.getElementById('m-rename-btn'),
  renameBar: document.getElementById('m-rename-bar'),
  renameInput: document.getElementById('m-rename-input'),
  renameCancelBtn: document.getElementById('m-rename-cancel'),
  getActiveChat: () => ({ id: chatId, title: chatSel?.selectedOptions?.[0]?.textContent || '' }),
  onChatRenamed(data) {
    const c = latestMobileState?.chats?.find((x) => x.id === data.chat_id);
    if (c) { c.title = data.title; syncChatSwitcher(latestMobileState); }
  },
  onSendText: (text) => sendText(text),
  onAuthRequired: (msg) => openAuthPrompt(msg),
  onFlashError: flashLinkError,
  onStopSpeak: () => voiceBridge.stopSpeakAudio(),
  isVoiceBusy: () => voiceBridge.isSpeaking() || voiceBridge.isMicActive(),
  shouldAutoSpeak: () => voiceBridge.shouldAutoSpeak(),
  onSpeakDelegated: (text) => voiceBridge.speakReply(text),
  onDelegatedNotice: (notice) => { if (!pwaPushMcp.hasActiveAlert()) pwaPushMcp.showMobileAlert(notice); },
  onEmotionFilterChange: () => { if (latestMobileState) render(latestMobileState); },
  onSelectPreset: (presetId) => applyMissionPreset(presetId),
  onModeApplied(data) {
    const pers = data?.applied?.personality;
    if (pers && [...persSel.options].some((o) => o.value === pers)) persSel.value = pers;
    if (latestMobileState && pers) latestMobileState.personality_id = pers;
    mediaBarCtrl.applyModeSleep(data?.applied?.sleep_timer_min);
  },
});
voiceBridge.onIdle(() => tacticalUi.flushDelegatedQueue());

const mediaBarCtrl = createMobileMediaBar({
  mediaBar: document.getElementById('m-media-bar'),
  mediaCover: document.getElementById('m-media-cover'),
  mediaBadge: document.getElementById('m-media-badge'),
  mediaTitle: document.getElementById('m-media-title'),
  mediaArtist: document.getElementById('m-media-artist'),
  mediaPrev: document.getElementById('m-media-prev'),
  mediaToggle: document.getElementById('m-media-toggle'),
  mediaNext: document.getElementById('m-media-next'),
  mediaSleep: document.getElementById('m-media-sleep'),
  mediaSpeed: document.getElementById('m-media-speed'),
  mediaSeek: document.getElementById('m-media-seek'),
  mediaTime: document.getElementById('m-media-time'),
  mediaLrc: document.getElementById('m-media-lrc'),
  mediaQueue: document.getElementById('m-media-queue'),
  audioEl,
  vizCanvas: document.getElementById('m-viz'),
  getChatId: () => chatId,
  getIsAdmin: () => isAdminRole,
  postJson,
  onRenderState: (res) => render(res),
});

function syncChatSwitcher(state) {
  tacticalUi.syncRenameTarget(state?.chat_id || '');
  if (!chatSel) return;
  const chats = Array.isArray(state?.chats) ? state.chats : [];
  if (!chats.length) {
    chatSel.hidden = true;
    return;
  }
  chatSel.hidden = false;
  const curSig = chats.map((c) => `${c.id}:${c.title || ''}`).join('|');
  if (chatSel.dataset.sig !== curSig) {
    chatSel.dataset.sig = curSig;
    chatSel.replaceChildren(...chats.map((c) => {
      const opt = document.createElement('option');
      opt.value = c.id;
      opt.textContent = c.title || c.id.slice(0, 8);
      return opt;
    }));
  }
  if (state.chat_id && chatSel.value !== state.chat_id) {
    chatSel.value = state.chat_id;
  }
}

function getMobileState() {
  return latestMobileState || { chat_id: chatId, owner_code: activeOwnerCode, turns: [] };
}

async function selectTurnMediaItem(tr, item, index) {
  const cid = tr?.chat_id || chatId;
  if (!cid || !tr?.id || !item?.media_id) return;
  try {
    const resp = await fetch('/api/media-select', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: cid, turn_id: tr.id, media_id: item.media_id, index }),
    });
    if (!resp.ok) return;
    const data = await resp.json().catch(() => null);
    if (data && Array.isArray(data.turns)) acceptMobileState(data);
  } catch { /* ignore in guest/offline modes */ }
}

function acceptMobileState(data) {
  if (!data || !Array.isArray(data.turns)) return false;
  const ownerChanged = Boolean(data.owner_code && latestMobileState?.owner_code && data.owner_code !== latestMobileState.owner_code);
  if (!ownerChanged && Number.isFinite(data.revision) && data.revision < latestRevision) return false;
  if (Number.isFinite(data.revision)) latestRevision = data.revision;
  render(data);
  return true;
}

const mobileApiAdapter = {
  getMode: () => 'live',
  getState: getMobileState,
  acceptState: acceptMobileState,
};

function render(state) {
  delegatedSubmissions.observe(state);
  const prevChat = chatId;
  chatId = state.chat_id || '';
  latestMobileState = state;
  if (Number.isFinite(state.revision) && state.revision > latestRevision) latestRevision = state.revision;
  const chatSwitched = Boolean(prevChat && chatId && prevChat !== chatId);
  if (chatSwitched) {
    visibleLimit = 20;
    voiceBridge.stopSpeakAudio();
    tacticalUi.resetEmotionFilter();
    lastSpokenTurn = state.turns?.at(-1)?.id || '';
  }
  syncChatSwitcher(state);
  pwaPushMcp.renderMobileMcpRack(state.mcp_elicitations || [], state.mcp_tasks || []);
  if (Array.isArray(state.personalities) && state.personalities.length && persSel.options.length !== state.personalities.length) {
    persSel.replaceChildren();
    for (const item of state.personalities) {
      const opt = document.createElement('option');
      opt.value = item.id;
      opt.textContent = item.label || item.id;
      persSel.append(opt);
    }
  }
  if (state.personality_id && persSel.value !== state.personality_id) {
    persSel.value = state.personality_id;
  }
  if (state.tactical_mode) tacticalUi.syncMode(state.tactical_mode);
  voiceBridge.syncVoiceBackendFromState(state?.voice_backend);
  if (state.model_id && [...modelSel.options].some((o) => o.value === state.model_id)) {
    modelSel.value = state.model_id;
  }
  const allTurns = state.turns || [];
  tacticalUi.syncEmotionFilter(allTurns);
  const emoFamily = tacticalUi.getEmotionFamily();
  const displayTurns = emoFamily === 'all'
    ? allTurns
    : allTurns.filter((tr) => tr?.emotion?.family === emoFamily || tr?.status === 'thinking' || tr?.status === 'pending' || tr?.status === 'saving');
  const startIdx = Math.max(0, displayTurns.length - visibleLimit);
  const turns = startIdx > 0 ? displayTurns.slice(startIdx) : displayTurns;
  const nearBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 64;
  mediaBarCtrl.sync(allTurns);
  const opTag = activeOwnerCode === 'MOSS' ? 'OP-01' : `OP-${activeOwnerCode}`;
  const keepIds = new Set(turns.map((tr) => String(tr.id || '')));
  for (const node of [...feed.children]) {
    if (node.dataset.loadOlder === '1') { node.remove(); continue; }
    if (!keepIds.has(node.dataset.turnId || '')) node.remove();
  }
  let cursor = null;
  if (startIdx > 0) {
    const loadLi = document.createElement('li');
    loadLi.dataset.loadOlder = '1';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'fui-btn';
    btn.style.width = '100%';
    btn.textContent = `展开更早 ${startIdx} 条对话`;
    btn.addEventListener('click', () => {
      visibleLimit += 20;
      if (latestMobileState) render(latestMobileState);
    });
    loadLi.append(btn);
    feed.prepend(loadLi);
    cursor = loadLi.nextElementSibling;
  } else {
    cursor = feed.firstElementChild;
  }
  const byKey = new Map();
  for (const el of [...feed.children]) {
    if (el.dataset.turnId && el.dataset.role) {
      byKey.set(`${el.dataset.turnId}:${el.dataset.role}`, el);
    }
  }
  for (const [idx, turn] of turns.entries()) {
    const tid = String(turn.id || '');
    const job = getDelegatedJob(turn);
    const jobMeta = job ? delegatedKindMeta(job.kind) : null;
    const jobSig = job ? `${job.kind}:${job.status}:${job.label}:${job.late}` : '';
    const widgetSig = turn.fui_widget ? JSON.stringify(turn.fui_widget) : '';
    const extraSig = [
      turn.weather ? `${turn.weather.city || turn.weather.location || ''}:${turn.weather.condition || ''}:${turn.weather.temperature ?? turn.weather.temp_c ?? ''}:${turn.weather.temperature_min ?? ''}:${turn.weather.temperature_max ?? ''}` : '',
      turn.document?.title || turn.document?.filename || turn.document?.name || '',
      turn.file?.filename || '',
      turn.local_overview?.length || 0,
      turn.images?.length || 0,
      `${turn.media?.selected?.kind || ''}:${turn.media?.selected?.media_id || ''}`,
      turn.preview || '',
      turn.receipt?.filename || '',
      turn.desktop_confirmation?.action || '',
    ].join('^');
    const sig = `${opTag}|${turn.status || ''}|${jobSig}|${turn.user || ''}|${turn.reply || turn.partial_reply || turn.error || ''}|${turn.reply_ms || ''}|${widgetSig}|${extraSig}|${tacticalUi.buildTurnSig(turn)}`;
    let u = byKey.get(`${tid}:user`);
    let a = byKey.get(`${tid}:assistant`);
    if (!u) {
      u = document.createElement('li');
      u.className = 'm-msg m-msg--user';
      u.dataset.turnId = tid;
      u.dataset.role = 'user';
      u.innerHTML = `<div class="m-msg__role fui-num"></div><p class="m-msg__text"></p>`;
      feed.insertBefore(u, cursor);
    } else if (cursor !== u) {
      feed.insertBefore(u, cursor);
    } else {
      cursor = u.nextElementSibling;
    }
    if (u.dataset.opTag !== opTag) {
      u.dataset.opTag = opTag;
      u.querySelector('.m-msg__role').textContent = opTag;
    }
    const uTextEl = u.querySelector('.m-msg__text');
    if (uTextEl.textContent !== (turn.user || '')) uTextEl.textContent = turn.user || '';

    if (!a) {
      a = document.createElement('li');
      a.className = 'm-msg';
      a.dataset.turnId = tid;
      a.dataset.role = 'assistant';
      a.innerHTML = `<div class="m-msg__role fui-num"></div><div class="m-msg__body"></div>`;
      feed.insertBefore(a, cursor);
    } else if (cursor !== a) {
      feed.insertBefore(a, cursor);
    } else {
      cursor = a.nextElementSibling;
    }
    if (a.dataset.sig !== sig) {
      a.dataset.sig = sig;
      if (job) {
        a.dataset.delegatedKind = job.kind;
        a.dataset.delegatedStatus = job.status;
        if (job.late) a.dataset.delegatedLate = 'true';
        else delete a.dataset.delegatedLate;
        if (job.kind === 'weather' || turn.weather_job) a.dataset.weatherStatus = job.status;
        else delete a.dataset.weatherStatus;
      } else {
        delete a.dataset.delegatedKind;
        delete a.dataset.delegatedStatus;
        delete a.dataset.delegatedLate;
        delete a.dataset.weatherStatus;
      }
      const msPart = turn.reply_ms != null ? ` · ${Math.round(turn.reply_ms)}ms` : '';
      const roleEl = a.querySelector('.m-msg__role');
      roleEl.replaceChildren();
      const roleTxt = document.createElement('span');
      roleTxt.textContent = `MOSS · ${String(turn.status || '').toUpperCase()}${msPart}`;
      roleEl.append(roleTxt);
      const emoChip = tacticalUi.renderEmotionChip(turn);
      if (emoChip) roleEl.append(emoChip);
      if (jobMeta) roleEl.append(mkBadge(jobMeta.state, jobMeta.code));
      if (job?.status === 'pending') roleEl.append(mkBadge('data', t('turn.delegated_running')));
      else if (job?.late && job.status === 'completed') roleEl.append(mkBadge('ok', t('turn.delegated_late')));
      else if (job?.status === 'cancelled') roleEl.append(mkBadge('idle', t('turn.delegated_badge_cancelled')));
      else if (job?.status === 'failed') roleEl.append(mkBadge('crit', t('turn.failed')));
      const bodyEl = a.querySelector('.m-msg__body');
      bodyEl.replaceChildren();
      const thinkStrip = tacticalUi.renderThinkingStrip(turn);
      if (thinkStrip) bodyEl.append(thinkStrip);
      tacticalUi.renderToolSteps(bodyEl, turn);
      if (job?.status === 'pending') {
        const p = document.createElement('p');
        p.className = 'm-msg__meta';
        const base = t(jobMeta.pendingKey);
        p.textContent = job.label ? `${base} · ${job.label}` : base;
        bodyEl.append(p);
      } else if (job?.status === 'cancelled' && !turn.reply) {
        const p = document.createElement('p');
        p.className = 'm-msg__meta';
        p.textContent = t(jobMeta.cancelledKey);
        bodyEl.append(p);
      } else if (job?.status === 'failed' && !turn.reply) {
        const p = document.createElement('p');
        p.className = 'moss-chat-error';
        p.setAttribute('role', 'alert');
        p.textContent = turn.error || t('turn.delegated_failed');
        bodyEl.append(p);
      } else {
        const rawTxt = turn.reply || turn.partial_reply || (turn.status === 'thinking' ? '处理中…' : (turn.error || ''));
        if (rawTxt) {
          if (turn.status === 'replied') {
            bodyEl.append(renderSafeMarkdown(rawTxt));
            tacticalUi.enhanceCodeBlocks(bodyEl);
          } else {
            const p = document.createElement('p');
            p.className = 'm-msg__text';
            p.textContent = rawTxt;
            bodyEl.append(p);
          }
        }
      }
      const extras = buildExtrasHtml(turn);
      if (extras.length) {
        const exRow = document.createElement('div');
        exRow.className = 'm-msg__extras';
        for (const tag of extras) exRow.append(mkBadge('info', tag));
        bodyEl.append(exRow);
      }
      const biliNode = renderMobileBilibiliTurn(turn, {
        doc: document,
        onSelectItem: (tr, item, idx) => void selectTurnMediaItem(tr, item, idx),
      });
      if (biliNode) bodyEl.append(biliNode);
      if (turn.fui_widget) {
        const wNode = renderGenerativeWidget(turn.fui_widget);
        if (wNode) bodyEl.append(wNode);
      }
      tacticalUi.renderMiniTrace(bodyEl, turn);
      a.querySelector('.m-msg__actions')?.remove();
      const actions = document.createElement('div');
      actions.className = 'm-msg__actions';
      if (job?.status === 'pending') {
        const cancelBtn = mkBtn(t(jobMeta.cancelKey), async () => {
          cancelBtn.disabled = true;
          tacticalUi.cancelDelegatedResult(turn.id);
          const r = await postJson('/api/cancel-delegated', { chat_id: turn.chat_id || chatId, turn_id: turn.id });
          if (r && Array.isArray(r.turns)) acceptMobileState(r);
          else if (cancelBtn.isConnected) cancelBtn.disabled = false;
        });
        cancelBtn.dataset.cancelDelegated = turn.id;
        if (job.kind === 'weather' || turn.weather_job) cancelBtn.dataset.cancelWeather = turn.id;
        actions.append(cancelBtn);
      } else if (turn.status === 'pending') {
        if (isAdminRole) {
          actions.append(mkBtn('确认执行', () => {
            void postJson('/api/approve', { turn_id: turn.id }).then((r) => { if (r && Array.isArray(r.turns)) acceptMobileState(r); });
          }, 'fui-btn fui-btn--primary'));
        }
        actions.append(mkBtn('取消', () => {
          void postJson('/api/cancel', { turn_id: turn.id }).then((r) => { if (r && Array.isArray(r.turns)) acceptMobileState(r); });
        }));
      } else if (turn.status === 'replied' && turn.reply) {
        const cp = tacticalUi.createCopyButton(turn);
        const sagBtn = tacticalUi.createSaveSagButton(turn);
        if (cp) actions.append(cp);
        if (sagBtn) actions.append(sagBtn);
        actions.append(
          mkBtn('朗读', () => void voiceBridge.speakReply(turn.reply, { force: true, emotion: turn.emotion?.id || '' })),
          mkBtn('重答', () => void sendText(turn.user)),
        );
      } else if ((turn.status === 'error' || turn.status === 'cancelled' || job?.status === 'failed' || job?.status === 'cancelled') && turn.user) {
        actions.append(mkBtn('重答', () => void sendText(turn.user)));
      }
      if (actions.children.length) a.append(actions);
    }
    tacticalUi.syncSuggestions(a, turn, turn === allTurns.at(-1));
  }
  if (nearBottom) feed.scrollTop = feed.scrollHeight;
  const latest = allTurns.at(-1);
  if (!firstRenderDone) {
    firstRenderDone = true;
    lastSpokenTurn = latest?.id || '';
    tacticalUi.observeDelegatedTurns(state, { initial: true });
    return;
  }
  const delegatedHandled = tacticalUi.observeDelegatedTurns(state, { initial: chatSwitched });
  const latestJob = getDelegatedJob(latest);
  if (latestJob && delegatedHandled?.has(latest?.id)) {
    lastSpokenTurn = latest.id;
  } else if (voiceBridge.shouldAutoSpeak() && latest && latest.status === 'replied' && latest.reply && latest.id !== lastSpokenTurn && !latestJob) {
    lastSpokenTurn = latest.id;
    void voiceBridge.speakReply(latest.reply, { emotion: latest.emotion?.id || '' });
  }
}

let sendingText = false;
let pendingNewChat = null;
async function sendText(text) {
  const clean = String(text || '').trim();
  if (!clean || sendingText) return false;
  sendingText = true;
  try {
    if (pendingNewChat) await pendingNewChat.catch(() => {});
    const state = getMobileState();
    const ticket = delegatedSubmissions.ticket(state, clean);
    if (!ticket) return true;
    const payload = {
      text: clean,
      chat_id: ticket.chat_id || undefined,
      ...(ticket.chat_id ? { background_delegate: true, delegate_request_id: ticket.id } : {}),
    };
    const res = await delegatedSubmissions.send(ticket, mobileApiAdapter, async (signal) => {
      const resp = await fetch('/api/message', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal,
      });
      const data = await resp.json().catch(() => ({}));
      if (resp.status === 401) {
        openAuthPrompt(data?.error || '需要重新验证 4 位授权码');
        throw new Error(data?.error || 'HTTP 401');
      }
      if (!resp.ok) {
        flashLinkError(data?.error || `HTTP ${resp.status}`);
        throw Object.assign(new Error(data?.error || `HTTP ${resp.status}`), { deliveryUnknown: resp.status >= 500 });
      }
      if (ticket.chat_id && !Array.isArray(data.turns)) {
        throw Object.assign(new Error('未收到完整的对话回执。'), { deliveryUnknown: true });
      }
      acceptMobileState(data);
      return data;
    });
    return Boolean(res);
  } catch (err) {
    if (err instanceof TypeError || err?.deliveryUnknown) flashLinkError('网络中断，请重试');
    return false;
  } finally {
    sendingText = false;
  }
}

chatSel?.addEventListener('change', async () => {
  const prev = chatId;
  const target = chatSel.value;
  if (!target || target === chatId) return;
  const r = await postJson('/api/switch-chat', { id: target });
  if (r && Array.isArray(r.turns)) { tacticalUi.resetEmotionFilter(); render(r); }
  else if (prev) chatSel.value = prev;
});
persSel.addEventListener('change', async () => {
  const prev = latestMobileState?.personality_id || persSel.value;
  const r = await postJson('/api/select-personality', { id: persSel.value });
  if (r && Array.isArray(r.turns)) render(r);
  else persSel.value = prev;
});
modelSel.addEventListener('change', async () => {
  const prev = latestMobileState?.model_id || '';
  const r = await postJson('/api/select-model', { id: modelSel.value });
  if (!r && prev) modelSel.value = prev;
});
newChatBtn.addEventListener('click', () => {
  if (pendingNewChat) return;
  newChatBtn.disabled = true;
  pendingNewChat = postJson('/api/new-chat', {})
    .then((r) => {
      if (r && Array.isArray(r.turns)) { tacticalUi.resetEmotionFilter(); render(r); }
    })
    .finally(() => {
      pendingNewChat = null;
      newChatBtn.disabled = false;
    });
});

document.addEventListener('visibilitychange', () => mediaBarCtrl.onVisibilityChange());
window.addEventListener('pagehide', () => {
  voiceBridge.teardown();
  tacticalUi.teardown();
  mediaBarCtrl.teardown();
  if (es) { es.close(); es = null; }
});

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const val = input.value;
  if (!val.trim()) return;
  if (await sendText(val)) input.value = '';
});
for (const btn of document.querySelectorAll('[data-quick]')) {
  btn.addEventListener('click', () => void sendText(btn.dataset.quick));
}

let sseAuthChecking = false;
function connectLive() {
  void loadModels();
  void voiceBridge.refreshVoiceBackend();
  void loadPresets();
  if (es) es.close();
  es = new EventSource('/api/events');
  es.addEventListener('open', () => {
    if (sseDisconnected) {
      sseDisconnected = false;
      void fetch('/api/state', { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null))
        .then((s) => { if (s) acceptMobileState(s); })
        .catch(() => {});
    }
  });
  es.addEventListener('state', (ev) => {
    linkEl.dataset.state = 'ok';
    linkEl.textContent = 'ONLINE';
    try { acceptMobileState(JSON.parse(ev.data)); } catch { /* ignore */ }
  });
  es.addEventListener('brain-alert', (ev) => {
    try { pwaPushMcp.showMobileAlert(JSON.parse(ev.data)); } catch { /* ignore */ }
  });
  es.addEventListener('brain-alert-sync', (ev) => {
    try {
      const data = JSON.parse(ev.data);
      pwaPushMcp.syncDismissedAlerts(data?.dismissed_ids);
    } catch { /* ignore */ }
  });
  es.addEventListener('auth-required', () => {
    openAuthPrompt('授权已变更，请重新验证 4 位授权码');
  });
  es.onerror = async () => {
    sseDisconnected = true;
    linkEl.dataset.state = 'warn';
    linkEl.textContent = 'RETRY';
    if (sseAuthChecking) return;
    sseAuthChecking = true;
    try {
      const r = await fetch('/api/auth/status', { cache: 'no-store' });
      if (r.ok) {
        const info = await r.json();
        if (info.enabled && !info.authorized) openAuthPrompt('需要验证 4 位授权码');
      }
    } catch { /* ignore */ } finally {
      sseAuthChecking = false;
    }
  };
}

function applyRole(info) {
  isAdminRole = info?.role === 'CS' || (Boolean(info?.is_admin) && info?.role !== 'C');
  const nextCode = String(info?.code || (isAdminRole ? 'MOSS' : '')).toUpperCase() || 'MOSS';
  if (nextCode !== activeOwnerCode) {
    activeOwnerCode = nextCode;
    chatId = '';
    latestMobileState = null;
    latestRevision = -1;
    firstRenderDone = false;
    lastSpokenTurn = '';
    voiceBridge.stopSpeakAudio();
    tacticalUi.reset();
    window.dispatchEvent(new CustomEvent('moss-auth-switched'));
    pwaPushMcp.clearAlert();
    pwaPushMcp.clearMcpRack();
    feed.replaceChildren();
    mediaBarCtrl.sync([]);
  } else if (!isAdminRole) {
    pwaPushMcp.clearMcpRack();
  }
  if (authChip) {
    authChip.textContent = `${isAdminRole ? 'CS' : 'C'} · ${activeOwnerCode}`;
    authChip.dataset.state = isAdminRole ? 'intel' : 'data';
  }
  modelSel.disabled = !isAdminRole;
  modelSel.title = isAdminRole ? '推理模型（管理级权限可切换）' : '仅系统管理员有权切换推理模型';
  tacticalUi.setRole(isAdminRole, activeOwnerCode);
}

authChip?.addEventListener('click', () => openAuthPrompt('', { switchMode: true }));

authForm.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  authErr.hidden = true;
  let resp;
  try {
    resp = await fetch('/api/auth/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: authInput.value }),
    });
  } catch {
    authErr.textContent = '网络或服务连接失败，请稍后重试';
    authErr.hidden = false;
    return;
  }
  if (resp.ok) {
    const d = await resp.json().catch(() => ({}));
    applyRole(d);
    authOverlay.hidden = true;
    if (shellEl) shellEl.inert = false;
    authInput.value = '';
    connectLive();
  } else {
    const d = await resp.json().catch(() => ({}));
    authErr.textContent = d.error || '授权码错误';
    authErr.hidden = false;
  }
});

(async () => {
  try {
    const r = await fetch('/api/auth/status', { cache: 'no-store' });
    if (r.ok) {
      const info = await r.json();
      if (info.enabled && !info.authorized) {
        openAuthPrompt('');
        return;
      }
      applyRole(info);
    } else {
      if (linkEl) { linkEl.textContent = 'OFFLINE'; linkEl.dataset.state = 'warn'; }
      return;
    }
  } catch {
    if (linkEl) { linkEl.textContent = 'OFFLINE'; linkEl.dataset.state = 'warn'; }
    return;
  }
  connectLive();
  void pwaPushMcp.initMobilePwaAndPush();
})();
