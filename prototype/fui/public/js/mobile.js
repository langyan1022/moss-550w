import { escapeHtml } from '/js/hud/utils.js';
import { t } from '/js/i18n.js';
import { renderSafeMarkdown } from '/js/dialogue.js';
import { renderGenerativeWidget } from '/js/brain-deck.js';
import { createWeatherSubmissions, delegatedKindMeta, getDelegatedJob } from '/js/weather-submission.js';
import { createMobileVoiceBridge } from './mobile/voice-bridge.js';
import { createMobileTacticalUi } from './mobile/tactical-ui.js';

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
const alertBanner = document.getElementById('m-alert-banner');
const alertBadge = document.getElementById('m-alert-badge');
const alertTitle = document.getElementById('m-alert-title');
const alertBody = document.getElementById('m-alert-body');
const alertDismiss = document.getElementById('m-alert-dismiss');
const mcpRack = document.getElementById('m-mcp-rack');
const mediaBar = document.getElementById('m-media-bar');
const mediaCover = document.getElementById('m-media-cover');
const mediaBadge = document.getElementById('m-media-badge');
const mediaTitle = document.getElementById('m-media-title');
const mediaArtist = document.getElementById('m-media-artist');
const mediaPrev = document.getElementById('m-media-prev');
const mediaToggle = document.getElementById('m-media-toggle');
const mediaNext = document.getElementById('m-media-next');
const mediaSleep = document.getElementById('m-media-sleep');
const mediaSpeed = document.getElementById('m-media-speed');
const mediaSeek = document.getElementById('m-media-seek');
const mediaTime = document.getElementById('m-media-time');
const mediaLrc = document.getElementById('m-media-lrc');
const mediaQueue = document.getElementById('m-media-queue');
const audioEl = document.getElementById('m-audio');
const vizCanvas = document.getElementById('m-viz');
const authOverlay = document.getElementById('m-auth');
const authForm = document.getElementById('m-auth-form');
const authInput = document.getElementById('m-auth-input');
const authErr = document.getElementById('m-auth-err');
const authChip = document.getElementById('m-auth-chip');
const pushBtn = document.getElementById('m-push');
const shellEl = document.querySelector('.m-shell');

let vizCtx = null;
let vizAnalyser = null;
let vizSource = null;
let vizFreq = null;
let vizRaf = 0;
const vizPeaks = new Float32Array(28);

function formatSec(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

function drawMobileViz(playing) {
  if (!vizCanvas) return;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const cw = Math.max(180, vizCanvas.clientWidth || 320);
  const ch = 26;
  if (vizCanvas.width !== Math.round(cw * dpr) || vizCanvas.height !== Math.round(ch * dpr)) {
    vizCanvas.width = Math.round(cw * dpr);
    vizCanvas.height = Math.round(ch * dpr);
  }
  const ctx = vizCanvas.getContext('2d');
  if (!ctx) return;
  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, cw, ch);
  const styles = getComputedStyle(document.documentElement);
  const cOk = styles.getPropertyValue('--fui-ok').trim() || '#34d399';
  const cInfo = styles.getPropertyValue('--fui-info').trim() || '#38bdf8';
  const cAct = styles.getPropertyValue('--fui-act').trim() || '#f97316';
  const cLine = styles.getPropertyValue('--fui-line-2').trim() || '#334155';

  const bars = 28;
  const gap = 3;
  const bw = Math.max(3, (cw - gap * (bars - 1)) / bars);
  if (playing && vizAnalyser && vizFreq) {
    vizAnalyser.getByteFrequencyData(vizFreq);
  }
  for (let i = 0; i < bars; i++) {
    let v = 0.08;
    if (playing && vizFreq) {
      const bin = Math.min(vizFreq.length - 1, Math.floor((i / bars) * (vizFreq.length * 0.68)));
      v = Math.max(0.08, (vizFreq[bin] || 0) / 255);
    }
    vizPeaks[i] = v > vizPeaks[i] ? v : Math.max(0.08, vizPeaks[i] - 0.025);
    const h = Math.max(2, Math.round(v * (ch - 4)));
    const x = i * (bw + gap);
    ctx.fillStyle = playing ? (v > 0.72 ? cAct : i % 3 === 0 ? cInfo : cOk) : cLine;
    ctx.fillRect(x, ch - h, bw, h);
    if (playing) {
      const py = Math.max(0, ch - Math.round(vizPeaks[i] * (ch - 2)) - 2);
      ctx.fillStyle = cAct;
      ctx.fillRect(x, py, bw, 2);
    }
  }
  ctx.restore();
}

function ensureAudioTap() {
  if (vizAnalyser) {
    if (vizCtx?.state === 'suspended') vizCtx.resume().catch(() => {});
    return;
  }
  try {
    const src = audioEl.currentSrc || audioEl.getAttribute('src') || '';
    if (src && !src.startsWith('blob:') && !src.startsWith('data:')) {
      const parsed = new URL(src, location.href);
      if (parsed.origin !== location.origin) return;
    }
    vizCtx = new (window.AudioContext || window.webkitAudioContext)();
    vizSource = vizCtx.createMediaElementSource(audioEl);
    vizAnalyser = vizCtx.createAnalyser();
    vizAnalyser.fftSize = 128;
    vizAnalyser.smoothingTimeConstant = 0.78;
    vizSource.connect(vizAnalyser);
    vizAnalyser.connect(vizCtx.destination);
    vizFreq = new Uint8Array(vizAnalyser.frequencyBinCount);
  } catch { /* ignore */ }
}

function stopVizLoop() {
  if (vizRaf) { cancelAnimationFrame(vizRaf); vizRaf = 0; }
  drawMobileViz(false);
}

function startVizLoop() {
  if (vizRaf) return;
  const tick = () => {
    if (audioEl.paused || audioEl.ended || document.hidden) {
      vizRaf = 0;
      drawMobileViz(false);
      return;
    }
    drawMobileViz(true);
    vizRaf = requestAnimationFrame(tick); // fui-lint-ignore: R15 bounded media playback spectrum loop
  };
  vizRaf = requestAnimationFrame(tick); // fui-lint-ignore: R15 bounded media playback spectrum loop
}

let chatId = '';
let latestMobileState = null;
let latestRevision = -1;
let sseDisconnected = false;
const delegatedSubmissions = createWeatherSubmissions();
let visibleLimit = 20;
let firstRenderDone = false;
let lastSpokenTurn = '';
let activeAlertId = null;
let activeMediaId = '';
let activeMediaProvider = '';
let mobileMediaItems = [];
let mobileMediaTurnId = '';
let mobileLrcLines = [];
let mobileLrcAbort = null;
let mobileSleepEnd = 0;
let mobileSleepTick = 0;
let mobileScrobbledStart = false;
let mobileScrobbledDone = false;
let seekingMedia = false;
let isAdminRole = true;
let activeOwnerCode = 'MOSS';
let authRequiredMode = true;
let modeArmedSleep = false;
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

function showMobileAlert(al) {
  if (!alertBanner || !al || al.dismissed) return;
  activeAlertId = al.id ?? null;
  alertBanner.hidden = false;
  alertBanner.dataset.state = al.level || 'info';
  if (alertBadge) alertBadge.textContent = String(al.level || 'pulse').toUpperCase();
  if (alertTitle) alertTitle.textContent = al.title || '主动感知提醒';
  if (alertBody) alertBody.textContent = al.body || '';
}

alertBanner?.addEventListener('click', (ev) => {
  if (ev.target === alertDismiss || !activeAlertId) return;
  const curId = activeAlertId;
  activeAlertId = null;
  alertBanner.hidden = true;
  if (curId && isAdminRole) {
    void postJson(`/api/proactive/alerts/${encodeURIComponent(curId)}/dismiss`, { accepted: true });
  }
});

alertDismiss?.addEventListener('click', () => {
  const curId = activeAlertId;
  activeAlertId = null;
  if (alertBanner) alertBanner.hidden = true;
  if (curId && isAdminRole) {
    void postJson(`/api/proactive/alerts/${encodeURIComponent(curId)}/dismiss`, { accepted: false });
  }
});

function _urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replaceAll('-', '+').replaceAll('_', '/');
  const rawData = atob(base64);
  const out = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; i++) out[i] = rawData.charCodeAt(i);
  return out;
}

let swRegistration = null;
async function initMobilePwaAndPush() {
  if (!('serviceWorker' in navigator)) return;
  try {
    swRegistration = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
  } catch {
    return;
  }
  if (!pushBtn || !('PushManager' in window) || !window.isSecureContext) return;
  pushBtn.hidden = false;
  try {
    const existing = await swRegistration.pushManager.getSubscription();
    pushBtn.setAttribute('aria-pressed', String(Boolean(existing)));
    pushBtn.textContent = existing ? '推送 开' : '推送';
  } catch { /* ignore */ }
}

pushBtn?.addEventListener('click', async () => {
  if (!swRegistration?.pushManager) return;
  pushBtn.disabled = true;
  try {
    const existing = await swRegistration.pushManager.getSubscription();
    if (existing) {
      await fetch('/api/push/unsubscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpoint: existing.endpoint }),
      });
      await existing.unsubscribe();
      pushBtn.setAttribute('aria-pressed', 'false');
      pushBtn.textContent = '推送';
      return;
    }
    const perm = typeof Notification !== 'undefined' ? await Notification.requestPermission() : 'denied';
    if (perm !== 'granted') {
      flashLinkError('PUSH DENY');
      return;
    }
    const keyRes = await fetch('/api/push/vapid-key', { cache: 'no-store' });
    const keyData = await keyRes.json().catch(() => ({}));
    if (!keyRes.ok || !keyData?.publicKey) {
      flashLinkError(keyData?.error || `HTTP ${keyRes.status}`);
      return;
    }
    const sub = await swRegistration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: _urlBase64ToUint8Array(keyData.publicKey),
    });
    const saveRes = await fetch('/api/push/subscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subscription: sub.toJSON() }),
    });
    if (saveRes.ok) {
      pushBtn.setAttribute('aria-pressed', 'true');
      pushBtn.textContent = '推送 开';
    } else {
      const errData = await saveRes.json().catch(() => ({}));
      await sub.unsubscribe().catch(() => {});
      flashLinkError(errData?.error || `PUSH ${saveRes.status}`);
    }
  } catch (err) {
    flashLinkError(err?.message || 'PUSH ERR');
  } finally {
    pushBtn.disabled = false;
  }
});

const voiceBridge = createMobileVoiceBridge({
  micBtn,
  ttsBtn,
  audioEl,
  onSendText: (text) => sendText(text),
  onFlashError: flashLinkError,
  onAuthRequired: (msg) => openAuthPrompt(msg),
  onCaptionState: (meta) => tacticalUi.renderVoxCaption(meta),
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
  onModeApplied(data) {
    const pers = data?.applied?.personality;
    if (pers && [...persSel.options].some((o) => o.value === pers)) persSel.value = pers;
    if (latestMobileState && pers) latestMobileState.personality_id = pers;
    const sleepMin = Number(data?.applied?.sleep_timer_min || 0);
    if (sleepMin > 0) { modeArmedSleep = true; armMobileSleep(sleepMin); }
    else if (modeArmedSleep) { modeArmedSleep = false; armMobileSleep(0); }
  },
});

function syncMobileSleepBtn() {
  const rem = mobileSleepEnd ? Math.max(0, Math.ceil((mobileSleepEnd - Date.now()) / 60000)) : 0;
  mediaSleep.textContent = rem > 0 ? `⏱ ${rem}m` : '⏱';
  if (rem > 0) mediaSleep.dataset.active = 'true';
  else delete mediaSleep.dataset.active;
}

function armMobileSleep(minutes) {
  clearInterval(mobileSleepTick);
  mobileSleepTick = 0;
  if (!minutes) {
    mobileSleepEnd = 0;
    syncMobileSleepBtn();
    return;
  }
  mobileSleepEnd = Date.now() + minutes * 60000;
  syncMobileSleepBtn();
  mobileSleepTick = setInterval(() => { // fui-lint-ignore: R15 bounded sleep countdown while armed
    if (mobileSleepEnd - Date.now() <= 0) {
      clearInterval(mobileSleepTick);
      mobileSleepTick = 0;
      mobileSleepEnd = 0;
      if (!audioEl.paused) audioEl.pause();
    }
    syncMobileSleepBtn();
  }, 5000);
}

function syncMobileLrc(sec) {
  if (!mediaLrc || !mobileLrcLines.length) return;
  let idx = 0;
  for (let i = 0; i < mobileLrcLines.length; i++) {
    if (mobileLrcLines[i].time <= sec + 0.15) idx = i;
    else break;
  }
  mediaLrc.textContent = mobileLrcLines[idx]?.text || '';
}

function loadMobileLyrics(sel) {
  if (mobileLrcAbort) { mobileLrcAbort.abort(); mobileLrcAbort = null; }
  mobileLrcLines = [];
  mediaLrc.hidden = true;
  mediaLrc.textContent = '';
  if (!sel?.media_id || sel.live) return;
  mobileLrcAbort = new AbortController();
  const qs = new URLSearchParams();
  if (sel.title) qs.set('title', sel.title);
  if (sel.artist) qs.set('artist', sel.artist);
  fetch(`/api/media/${encodeURIComponent(sel.media_id)}/lyrics?${qs}`, { cache: 'no-store', signal: mobileLrcAbort.signal })
    .then((r) => (r.ok ? r.json() : null))
    .then((d) => {
      if (d?.lines?.length && sel.media_id === activeMediaId) {
        mobileLrcLines = d.lines;
        mediaLrc.hidden = false;
        mediaLrc.textContent = d.lines[0]?.text || '';
        if (d.synced !== false) syncMobileLrc(audioEl.currentTime || 0);
      }
    }).catch(() => {});
}

async function selectMobileTrack(item, index) {
  if (!item?.media_id) return;
  if (mobileMediaTurnId && chatId) {
    const res = await postJson('/api/media-select', { chat_id: chatId, turn_id: mobileMediaTurnId, media_id: item.media_id, index });
    if (res && Array.isArray(res.turns)) render(res);
  }
  ensureAudioTap();
  audioEl.play().catch(() => {});
}

function renderMobileQueue(sel) {
  const audioItems = mobileMediaItems.filter((it) => it && it.kind !== 'video');
  if (audioItems.length <= 1) {
    mediaQueue.hidden = true;
    mediaQueue.replaceChildren();
    mediaPrev.disabled = true;
    mediaNext.disabled = true;
    return;
  }
  const curIdx = audioItems.findIndex((it) => it.media_id === sel.media_id);
  mediaPrev.disabled = curIdx <= 0;
  mediaNext.disabled = curIdx < 0 || curIdx >= audioItems.length - 1;
  mediaQueue.hidden = false;
  mediaQueue.replaceChildren();
  audioItems.forEach((item, i) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'm-media__qbtn';
    btn.setAttribute('aria-current', String(item.media_id === sel.media_id));
    const nameSpan = document.createElement('span');
    nameSpan.className = 'm-media__qname';
    nameSpan.textContent = `${String(i + 1).padStart(2, '0')} · ${item.title || item.media_id}${item.artist ? ` - ${item.artist}` : ''}`;
    const tagSpan = document.createElement('span');
    tagSpan.className = 'fui-num';
    tagSpan.textContent = item.live ? 'LIVE' : String(item.provider || 'LOC').toUpperCase();
    btn.append(nameSpan, tagSpan);
    const rawIdx = mobileMediaItems.indexOf(item);
    btn.addEventListener('click', () => { void selectMobileTrack(item, rawIdx >= 0 ? rawIdx + 1 : i + 1); });
    mediaQueue.append(btn);
  });
}

function syncMedia(turns) {
  const mTurn = [...turns].reverse().find((t) => t.media?.selected?.media_id);
  const sel = mTurn?.media?.selected;
  if (!sel || sel.kind !== 'audio') {
    if (!mediaBar.hidden || activeMediaId) {
      audioEl.pause();
      audioEl.removeAttribute('src');
      try { audioEl.load(); } catch { /* ignore */ }
      activeMediaId = '';
      activeMediaProvider = '';
      mobileMediaItems = [];
      mobileMediaTurnId = '';
      mobileLrcLines = [];
      mediaLrc.hidden = true;
      mediaCover.hidden = true;
      mediaQueue.hidden = true;
      if (mediaSeek) { mediaSeek.value = '0'; mediaSeek.disabled = true; }
      if (mediaTime) mediaTime.textContent = '00:00 / 00:00';
      mediaToggle.textContent = '播放';
      stopVizLoop();
    }
    mediaBar.hidden = true;
    return;
  }
  mediaBar.hidden = false;
  mobileMediaTurnId = mTurn.id || '';
  mobileMediaItems = Array.isArray(mTurn.media?.items) ? mTurn.media.items : [sel];
  mediaBadge.textContent = sel.live ? 'LIVE' : sel.source_kind === 'online' ? String(sel.provider || 'ONL').slice(0, 4).toUpperCase() : 'AUD';
  mediaTitle.textContent = sel.title || sel.media_id;
  mediaArtist.textContent = sel.source_label ? `${sel.artist ? `${sel.artist} · ` : ''}${sel.source_label}` : (sel.artist || '550W MEDIA');
  if (sel.cover_url && String(sel.cover_url).startsWith('/')) {
    if (mediaCover.getAttribute('src') !== sel.cover_url) {
      mediaCover.src = sel.cover_url;
      mediaCover.hidden = false;
    }
  } else {
    mediaCover.hidden = true;
  }
  if (mediaSeek) mediaSeek.disabled = Boolean(sel.live);
  renderMobileQueue(sel);
  const src = sel.url || `/media/${encodeURIComponent(sel.media_id)}`;
  if (activeMediaId !== sel.media_id) {
    activeMediaId = sel.media_id;
    activeMediaProvider = sel.provider || '';
    mobileScrobbledStart = false;
    mobileScrobbledDone = false;
    audioEl.src = src;
    if (mediaSeek) mediaSeek.value = '0';
    if (mediaTime) mediaTime.textContent = sel.live ? 'LIVE STREAM' : '00:00 / --:--';
    mediaToggle.textContent = '播放';
    stopVizLoop();
    loadMobileLyrics(sel);
  } else if (audioEl.paused) {
    drawMobileViz(false);
  }
}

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

function buildExtrasHtml(turn) {
  const tags = [];
  if (turn.weather?.condition) {
    const city = turn.weather.city || turn.weather.location || '';
    const tempVal = turn.weather.temperature ?? turn.weather.temp_c;
    const rangeVal = (turn.weather.temperature_min != null && turn.weather.temperature_max != null)
      ? `${turn.weather.temperature_min}~${turn.weather.temperature_max}°C`
      : '';
    const tmp = tempVal != null ? `${tempVal}°C` : rangeVal;
    tags.push(`WX · ${city} ${turn.weather.condition} ${tmp}`.trim());
  }
  const docLabel = turn.document?.title || turn.document?.filename || turn.document?.name || turn.file?.filename;
  if (docLabel) {
    tags.push(`DOC · ${docLabel}`);
  }
  if (Array.isArray(turn.local_overview) && turn.local_overview.length) {
    tags.push(`HOST · ${turn.local_overview.length} ITEMS`);
  }
  if (turn.media?.selected?.kind === 'video') {
    tags.push(`VID · ${turn.media.selected.title || turn.media.selected.media_id}`);
  }
  if (Array.isArray(turn.images) && turn.images.length) {
    tags.push(`IMG · ${turn.images.length}`);
  }
  if (turn.receipt?.filename) {
    tags.push(`DRAFT · ${turn.receipt.filename}`);
  }
  if (turn.desktop_confirmation?.action) {
    tags.push(`EXEC · ${turn.desktop_confirmation.action}`);
  }
  return tags;
}

function renderMobileMcpRack(items, tasks = []) {
  if (!mcpRack) return;
  const list = Array.isArray(items) ? items : [];
  const runningTasks = (Array.isArray(tasks) ? tasks : []).filter((tk) => tk && tk.status === 'running');
  if (!list.length && !runningTasks.length) {
    mcpRack.hidden = true;
    mcpRack.replaceChildren();
    return;
  }
  mcpRack.hidden = false;
  const activeIds = new Set(list.map((it) => it.id));
  const activeTaskIds = new Set(runningTasks.map((tk) => tk.id));
  for (const child of [...mcpRack.children]) {
    if (child.dataset.mcpTaskId && !activeTaskIds.has(child.dataset.mcpTaskId)) child.remove();
    else if (child.dataset.elicitId && !activeIds.has(child.dataset.elicitId)) child.remove();
  }
  for (const tk of runningTasks) {
    if (!tk.id) continue;
    let card = mcpRack.querySelector(`[data-mcp-task-id="${CSS.escape(tk.id)}"]`);
    const pct = tk.total ? Math.max(0, Math.min(100, Math.round((Number(tk.progress || 0) / Math.max(1e-6, Number(tk.total))) * 100))) : 35;
    if (!card) {
      card = document.createElement('div');
      card.className = 'm-elicit-card';
      card.dataset.kind = 'task';
      card.dataset.mcpTaskId = tk.id;
      card.innerHTML = `<div style="display:flex;justify-content:space-between;gap:6px"><strong class="m-mcp-title"></strong><span class="fui-badge" data-state="info">MCP</span></div>`
        + `<div class="m-mcp-bar"><div class="m-mcp-bar__fill"></div></div><span class="fui-num m-mcp-meta"></span>`;
      mcpRack.prepend(card);
    }
    const tEl = card.querySelector('.m-mcp-title');
    if (tEl) tEl.textContent = `${tk.server || 'MCP'} · ${tk.tool || ''}`;
    const fEl = card.querySelector('.m-mcp-bar__fill');
    if (fEl) fEl.style.width = `${pct}%`;
    const mEl = card.querySelector('.m-mcp-meta');
    if (mEl) mEl.textContent = tk.message || `${pct}%`;
  }
  const rendered = new Set([...mcpRack.children].map((c) => c.dataset.elicitId).filter(Boolean));
  for (const item of list) {
    if (!item?.id || rendered.has(item.id)) continue;
    const card = document.createElement('form');
    card.className = 'm-elicit-card';
    card.dataset.elicitId = item.id;
    const head = document.createElement('div');
    head.style.cssText = 'display:flex;justify-content:space-between;gap:6px;align-items:center';
    const title = document.createElement('strong');
    title.textContent = `${item.server || 'MCP'} (${String(item.mode || 'form').toUpperCase()})`;
    const badge = document.createElement('span');
    badge.className = 'fui-badge';
    badge.dataset.state = 'warn';
    badge.textContent = 'ELICIT';
    head.append(title, badge);
    const msg = document.createElement('p');
    msg.style.margin = '0';
    msg.textContent = item.message || '';
    card.append(head, msg);
    const fieldRefs = [];
    const props = item.schema?.properties;
    if (item.mode !== 'url' && props && typeof props === 'object') {
      const reqSet = new Set(Array.isArray(item.schema.required) ? item.schema.required : []);
      const formGrid = document.createElement('div');
      formGrid.className = 'm-elicit-form';
      for (const [key, spec] of Object.entries(props)) {
        const s = spec && typeof spec === 'object' ? spec : {};
        const wrap = document.createElement('label');
        wrap.style.cssText = s.type === 'boolean' ? 'display:flex;align-items:center;gap:6px' : 'display:grid;gap:3px';
        const lbl = document.createElement('span');
        lbl.className = 'fui-label';
        lbl.textContent = s.title || key;
        let ctrl;
        const isReq = reqSet.has(key);
        if (Array.isArray(s.enum) && s.enum.length) {
          ctrl = document.createElement('select');
          ctrl.className = 'm-select';
          if (!isReq) {
            const blankOpt = document.createElement('option');
            blankOpt.value = '';
            blankOpt.textContent = '— 可选留空 —';
            if (s.default === undefined) blankOpt.selected = true;
            ctrl.append(blankOpt);
          }
          for (const optVal of s.enum) {
            const opt = document.createElement('option');
            opt.value = String(optVal);
            opt.textContent = String(optVal);
            if (s.default !== undefined && String(s.default) === String(optVal)) opt.selected = true;
            ctrl.append(opt);
          }
          ctrl.required = isReq;
          wrap.append(lbl, ctrl);
        } else if (s.type === 'boolean') {
          ctrl = document.createElement('input');
          ctrl.type = 'checkbox';
          ctrl.checked = Boolean(s.default);
          wrap.append(ctrl, lbl);
        } else {
          ctrl = document.createElement('input');
          ctrl.className = 'm-input';
          ctrl.type = s.type === 'number' || s.type === 'integer' ? 'number' : /secret|token|password|key/i.test(key) ? 'password' : 'text';
          if (s.type === 'number') ctrl.step = 'any';
          else if (s.type === 'integer') ctrl.step = '1';
          if (s.default !== undefined) ctrl.value = String(s.default);
          ctrl.required = isReq;
          wrap.append(lbl, ctrl);
        }
        ctrl.disabled = !isAdminRole;
        formGrid.append(wrap);
        fieldRefs.push({ key, spec: s, ctrl, required: reqSet.has(key) });
      }
      card.append(formGrid);
    }
    if (item.mode === 'url' && typeof item.url === 'string' && /^https?:\/\//i.test(item.url)) {
      const link = document.createElement('a');
      link.className = 'fui-btn fui-btn--primary';
      link.href = item.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = '打开授权页';
      card.append(link);
    }
    const actions = document.createElement('div');
    actions.className = 'm-elicit-actions';
    if (!isAdminRole) {
      const note = document.createElement('span');
      note.className = 'fui-label';
      note.textContent = '仅 CS 管理员可确认此交互';
      actions.append(note);
    } else {
      const sendDecision = async (action) => {
        for (const b of actions.querySelectorAll('button')) b.disabled = true;
        const content = {};
        if (action === 'accept') {
          for (const { key, spec, ctrl, required } of fieldRefs) {
            if (Array.isArray(spec.enum) && spec.enum.length) {
              const rawSel = String(ctrl.value ?? '');
              if (rawSel === '' && !required) continue;
              const matchedEnum = spec.enum.find((v) => String(v) === rawSel);
              content[key] = matchedEnum !== undefined ? matchedEnum : rawSel;
            } else if (spec.type === 'boolean') {
              content[key] = Boolean(ctrl.checked);
            } else if (spec.type === 'integer' || spec.type === 'number') {
              const raw = String(ctrl.value ?? '').trim();
              if (!raw) {
                if (!required) continue;
                flashLinkError(`${spec.title || key} 不能为空`);
                for (const b of actions.querySelectorAll('button')) b.disabled = false;
                return;
              }
              const parsed = spec.type === 'integer' ? Number.parseInt(raw, 10) : Number(raw);
              if (!Number.isFinite(parsed) || (spec.type === 'integer' && !Number.isInteger(Number(raw)))) {
                flashLinkError(`${spec.title || key} 须为数字`);
                for (const b of actions.querySelectorAll('button')) b.disabled = false;
                return;
              }
              content[key] = parsed;
            } else {
              const strVal = String(ctrl.value ?? '');
              if (strVal === '' && !required) continue;
              content[key] = strVal;
            }
          }
        }
        const ok = await postJson(`/api/mcp/elicitations/${encodeURIComponent(item.id)}`, action === 'accept' ? { action, content } : { action });
        if (ok) {
          card.remove();
          if (!mcpRack.children.length) mcpRack.hidden = true;
        } else {
          for (const b of actions.querySelectorAll('button')) b.disabled = false;
        }
      };
      const okBtn = document.createElement('button');
      okBtn.type = 'submit';
      okBtn.className = 'fui-btn fui-btn--primary';
      okBtn.textContent = '确认';
      const decBtn = document.createElement('button');
      decBtn.type = 'button';
      decBtn.className = 'fui-btn';
      decBtn.textContent = '拒绝';
      decBtn.addEventListener('click', () => void sendDecision('decline'));
      card.addEventListener('submit', (ev) => {
        ev.preventDefault();
        void sendDecision('accept');
      });
      actions.append(okBtn, decBtn);
    }
    card.append(actions);
    mcpRack.append(card);
  }
}

function getMobileState() {
  return latestMobileState || { chat_id: chatId, owner_code: activeOwnerCode, turns: [] };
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
  if (prevChat && chatId && prevChat !== chatId) visibleLimit = 20;
  syncChatSwitcher(state);
  renderMobileMcpRack(state.mcp_elicitations || [], state.mcp_tasks || []);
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
  if (state.model_id && [...modelSel.options].some((o) => o.value === state.model_id)) {
    modelSel.value = state.model_id;
  }
  const allTurns = state.turns || [];
  const startIdx = Math.max(0, allTurns.length - visibleLimit);
  const turns = startIdx > 0 ? allTurns.slice(startIdx) : allTurns;
  const nearBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 64;
  syncMedia(allTurns);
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
      turn.media?.selected?.kind || '',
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
      if (jobMeta) {
        const kBadge = document.createElement('span');
        kBadge.className = 'fui-badge';
        kBadge.dataset.state = jobMeta.state;
        kBadge.textContent = jobMeta.code;
        roleEl.append(kBadge);
      }
      if (job?.status === 'pending') {
        const stBadge = document.createElement('span');
        stBadge.className = 'fui-badge';
        stBadge.dataset.state = 'data';
        stBadge.textContent = t('turn.delegated_running');
        roleEl.append(stBadge);
      } else if (job?.late && job.status === 'completed') {
        const lateBadge = document.createElement('span');
        lateBadge.className = 'fui-badge';
        lateBadge.dataset.state = 'ok';
        lateBadge.textContent = t('turn.delegated_late');
        roleEl.append(lateBadge);
      } else if (job?.status === 'cancelled') {
        const cBadge = document.createElement('span');
        cBadge.className = 'fui-badge';
        cBadge.dataset.state = 'idle';
        cBadge.textContent = t('turn.delegated_badge_cancelled');
        roleEl.append(cBadge);
      } else if (job?.status === 'failed') {
        const fBadge = document.createElement('span');
        fBadge.className = 'fui-badge';
        fBadge.dataset.state = 'crit';
        fBadge.textContent = t('turn.failed');
        roleEl.append(fBadge);
      }
      const bodyEl = a.querySelector('.m-msg__body');
      bodyEl.replaceChildren();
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
        for (const tag of extras) {
          const sp = document.createElement('span');
          sp.className = 'fui-badge';
          sp.dataset.state = 'info';
          sp.textContent = tag;
          exRow.append(sp);
        }
        bodyEl.append(exRow);
      }
      if (turn.fui_widget) {
        const wNode = renderGenerativeWidget(turn.fui_widget);
        if (wNode) bodyEl.append(wNode);
      }
      tacticalUi.renderMiniTrace(bodyEl, turn);
      a.querySelector('.m-msg__actions')?.remove();
      const actions = document.createElement('div');
      actions.className = 'm-msg__actions';
      if (job?.status === 'pending') {
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'fui-btn';
        cancelBtn.dataset.cancelDelegated = turn.id;
        if (job.kind === 'weather' || turn.weather_job) cancelBtn.dataset.cancelWeather = turn.id;
        cancelBtn.textContent = t(jobMeta.cancelKey);
        cancelBtn.addEventListener('click', async () => {
          cancelBtn.disabled = true;
          const r = await postJson('/api/cancel-delegated', { chat_id: turn.chat_id || chatId, turn_id: turn.id });
          if (r && Array.isArray(r.turns)) acceptMobileState(r);
          else if (cancelBtn.isConnected) cancelBtn.disabled = false;
        });
        actions.append(cancelBtn);
      } else if (turn.status === 'pending') {
        if (isAdminRole) {
          const okBtn = document.createElement('button');
          okBtn.type = 'button';
          okBtn.className = 'fui-btn fui-btn--primary';
          okBtn.textContent = '确认执行';
          okBtn.addEventListener('click', () => {
            void postJson('/api/approve', { turn_id: turn.id }).then((r) => { if (r && Array.isArray(r.turns)) acceptMobileState(r); });
          });
          actions.append(okBtn);
        }
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'fui-btn';
        cancelBtn.textContent = '取消';
        cancelBtn.addEventListener('click', () => {
          void postJson('/api/cancel', { turn_id: turn.id }).then((r) => { if (r && Array.isArray(r.turns)) acceptMobileState(r); });
        });
        actions.append(cancelBtn);
      } else if (turn.status === 'replied' && turn.reply) {
        const cp = tacticalUi.createCopyButton(turn);
        const sagBtn = tacticalUi.createSaveSagButton(turn);
        const spk = document.createElement('button');
        spk.type = 'button';
        spk.className = 'fui-btn';
        spk.textContent = '朗读';
        spk.addEventListener('click', () => void voiceBridge.speakReply(turn.reply, { force: true }));
        const rty = document.createElement('button');
        rty.type = 'button';
        rty.className = 'fui-btn';
        rty.textContent = '重答';
        rty.addEventListener('click', () => void sendText(turn.user));
        if (cp) actions.append(cp);
        if (sagBtn) actions.append(sagBtn);
        actions.append(spk, rty);
      } else if ((turn.status === 'error' || turn.status === 'cancelled' || job?.status === 'failed' || job?.status === 'cancelled') && turn.user) {
        const rty = document.createElement('button');
        rty.type = 'button';
        rty.className = 'fui-btn';
        rty.textContent = '重答';
        rty.addEventListener('click', () => void sendText(turn.user));
        actions.append(rty);
      }
      if (actions.children.length) a.append(actions);
    }
    tacticalUi.syncSuggestions(a, turn, idx === turns.length - 1);
  }
  if (nearBottom) feed.scrollTop = feed.scrollHeight;
  const latest = allTurns.at(-1);
  if (!firstRenderDone) {
    firstRenderDone = true;
    lastSpokenTurn = latest?.id || '';
    return;
  }
  const latestJob = getDelegatedJob(latest);
  if (voiceBridge.shouldAutoSpeak() && latest && latest.status === 'replied' && latest.reply && latest.id !== lastSpokenTurn && !latestJob?.late) {
    lastSpokenTurn = latest.id;
    void voiceBridge.speakReply(latest.reply);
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
  if (r && Array.isArray(r.turns)) render(r);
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
mediaToggle.addEventListener('click', () => {
  if (audioEl.paused) {
    ensureAudioTap();
    audioEl.play().then(() => { mediaToggle.textContent = '暂停'; startVizLoop(); }).catch(() => {});
  } else {
    audioEl.pause();
    mediaToggle.textContent = '播放';
    stopVizLoop();
  }
});
mediaCover.addEventListener('error', () => { mediaCover.hidden = true; });
mediaPrev.addEventListener('click', () => {
  const audioItems = mobileMediaItems.filter((it) => it && it.kind !== 'video');
  const cur = audioItems.findIndex((it) => it.media_id === activeMediaId);
  if (cur > 0) {
    const prevItem = audioItems[cur - 1];
    const rawIdx = mobileMediaItems.indexOf(prevItem);
    void selectMobileTrack(prevItem, rawIdx >= 0 ? rawIdx + 1 : cur);
  }
});
mediaNext.addEventListener('click', () => {
  const audioItems = mobileMediaItems.filter((it) => it && it.kind !== 'video');
  const cur = audioItems.findIndex((it) => it.media_id === activeMediaId);
  if (cur >= 0 && cur + 1 < audioItems.length) {
    const nextItem = audioItems[cur + 1];
    const rawIdx = mobileMediaItems.indexOf(nextItem);
    void selectMobileTrack(nextItem, rawIdx >= 0 ? rawIdx + 1 : cur + 2);
  }
});
const MOBILE_SLEEP_STEPS = [0, 15, 30, 60];
mediaSleep.addEventListener('click', () => {
  const curRem = mobileSleepEnd ? Math.ceil((mobileSleepEnd - Date.now()) / 60000) : 0;
  const nextIdx = MOBILE_SLEEP_STEPS.findIndex((m) => m > curRem);
  armMobileSleep(nextIdx >= 0 ? MOBILE_SLEEP_STEPS[nextIdx] : 0);
});
const MOBILE_SPEEDS = [1, 1.25, 1.5, 2];
mediaSpeed?.addEventListener('click', () => {
  const cur = audioEl.playbackRate || 1;
  const idx = MOBILE_SPEEDS.findIndex((s) => Math.abs(s - cur) < 0.05);
  const next = MOBILE_SPEEDS[(idx + 1) % MOBILE_SPEEDS.length];
  audioEl.playbackRate = next;
  mediaSpeed.textContent = `${next}x`;
});
mediaSeek?.addEventListener('pointerdown', () => { seekingMedia = true; });
mediaSeek?.addEventListener('input', () => {
  if (!Number.isFinite(audioEl.duration) || audioEl.duration <= 0) return;
  const target = (Number(mediaSeek.value) / 1000) * audioEl.duration;
  if (mediaTime) mediaTime.textContent = `${formatSec(target)} / ${formatSec(audioEl.duration)}`;
});
mediaSeek?.addEventListener('change', () => {
  seekingMedia = false;
  if (Number.isFinite(audioEl.duration) && audioEl.duration > 0) {
    audioEl.currentTime = (Number(mediaSeek.value) / 1000) * audioEl.duration;
  }
});
audioEl.addEventListener('timeupdate', () => {
  if (mobileLrcLines.length) syncMobileLrc(audioEl.currentTime);
  if (!seekingMedia) {
    const cur = audioEl.currentTime || 0;
    const dur = audioEl.duration;
    if (Number.isFinite(dur) && dur > 0) {
      if (mediaSeek) mediaSeek.value = String(Math.round((cur / dur) * 1000));
      if (mediaTime) mediaTime.textContent = `${formatSec(cur)} / ${formatSec(dur)}`;
    } else if (mediaTime) {
      mediaTime.textContent = activeMediaId ? `${formatSec(cur)} / LIVE` : '00:00 / 00:00';
    }
  }
});
audioEl.addEventListener('play', () => {
  mediaToggle.textContent = '暂停';
  startVizLoop();
  if (isAdminRole && activeMediaProvider === 'navidrome' && activeMediaId && !mobileScrobbledStart) {
    mobileScrobbledStart = true;
    fetch('/api/online-music/scrobble', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ media_id: activeMediaId, submission: false }),
    }).catch(() => {});
  }
});
audioEl.addEventListener('pause', () => { mediaToggle.textContent = '播放'; stopVizLoop(); });
audioEl.addEventListener('ended', () => {
  mediaToggle.textContent = '播放';
  stopVizLoop();
  if (isAdminRole && activeMediaProvider === 'navidrome' && activeMediaId && !mobileScrobbledDone) {
    mobileScrobbledDone = true;
    fetch('/api/online-music/scrobble', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ media_id: activeMediaId, submission: true }),
    }).catch(() => {});
  }
});
newChatBtn.addEventListener('click', () => {
  if (pendingNewChat) return;
  newChatBtn.disabled = true;
  pendingNewChat = postJson('/api/new-chat', {})
    .then((r) => { if (r && Array.isArray(r.turns)) render(r); })
    .finally(() => {
      pendingNewChat = null;
      newChatBtn.disabled = false;
    });
});

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && !audioEl.paused && !audioEl.ended) startVizLoop();
});
window.addEventListener('pagehide', () => {
  voiceBridge.teardown();
  tacticalUi.teardown();
  clearInterval(mobileSleepTick);
  mobileSleepTick = 0;
  if (mobileLrcAbort) { mobileLrcAbort.abort(); mobileLrcAbort = null; }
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
    try { showMobileAlert(JSON.parse(ev.data)); } catch { /* ignore */ }
  });
  es.addEventListener('brain-alert-sync', (ev) => {
    try {
      const data = JSON.parse(ev.data);
      const ids = Array.isArray(data?.dismissed_ids) ? data.dismissed_ids : [];
      if (activeAlertId && ids.includes(activeAlertId)) {
        activeAlertId = null;
        if (alertBanner) alertBanner.hidden = true;
      }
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
    activeAlertId = null;
    voiceBridge.stopSpeakAudio();
    tacticalUi.reset();
    window.dispatchEvent(new CustomEvent('moss-auth-switched'));
    if (alertBanner) alertBanner.hidden = true;
    if (mcpRack) { mcpRack.replaceChildren(); mcpRack.hidden = true; }
    feed.replaceChildren();
    syncMedia([]);
  } else if (!isAdminRole && mcpRack) {
    mcpRack.replaceChildren();
    mcpRack.hidden = true;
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
  void initMobilePwaAndPush();
})();
