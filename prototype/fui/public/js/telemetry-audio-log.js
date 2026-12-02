/**
 * Bottom Dock Audio Channel Strips, Live Runtime Log Stream, Reminders & Media Queue.
 * Pure factory injection — all DOM nodes supplied via els (zero bare DOM ID lookups).
 */
import { escapeHtml } from './hud/utils.js';
import { createOrbit, drawEnvelope, drawOrbit, drawSpectrum, holdPeaks, pushEnvelope, toBands } from '../vendor/fui-audio.js';
import { fixed, formatClock, t } from './i18n.js';

export function computeTimeLevel(time) {
  if (!time?.length) return { peak: 0, rms: 0, rmsDb: -Infinity };
  const isFloat = time instanceof Float32Array || time instanceof Float64Array;
  let peak = 0;
  let sum = 0;
  for (let i = 0; i < time.length; i++) {
    const v = isFloat ? time[i] : (time[i] - 128) / 128;
    const a = Math.abs(v);
    if (a > peak) peak = a;
    sum += v * v;
  }
  const rms = Math.sqrt(sum / time.length);
  return { peak: Math.min(1, peak), rms, rmsDb: rms > 1e-6 ? 20 * Math.log10(rms) : -Infinity };
}

export function createTelemetryAudioLog({
  els = {},
  onDismissTimer,
  onOpenTimerSource,
  onSelectMedia,
  onGetLogSource,
  canDismissTimer,
}) {
  const {
    dockTabs = [],
    dockPanes = [],
    logBody,
    logWrap,
    logOledRx,
    logOledSeq,
    logFollowBtn,
    logSourceBadge,
    remCountEl,
    remListEl,
    remEmptyEl,
    mediaCountEl,
    mediaListEl,
    mediaEmptyEl,
    micBadge,
    micCanvas,
    micNoSig,
    micDbEl,
    mossBadge,
    mossCanvas,
    mossNoSig,
    mossDbEl,
    footerLastEventEl,
  } = els;

  const micHistory = new Float32Array(120);
  const mossHistory = new Float32Array(120);
  const micPeaks = new Float32Array(22);
  const mossPeaks = new Float32Array(22);
  const standbyBands = Float32Array.from({ length: 22 }, (_, i) => 0.04 + 0.025 * Math.sin(i * 0.65));
  const micOrbit = createOrbit(22);
  const mossOrbit = createOrbit(22);
  let micLastTick = performance.now();
  let mossLastTick = performance.now();
  let lastMicFrame = null;
  let lastMossFrame = null;
  let channelAudioStyle = (() => {
    try {
      const saved = localStorage.getItem('moss-fui.channel-wave');
      if (['fui', 'bars', 'orbit'].includes(saved)) return saved;
    } catch { /* ignore */ }
    return 'bars';
  })();
  let lastDbWrite = 0;
  let lastMicDrawAt = 0;
  let lastMossDrawAt = 0;
  let lastMicUiState = '';
  let lastMossUiState = '';
  let logFollow = true;
  let oledFrameSeq = 0;
  let oledPulseTimer = 0;
  let logRows = [];
  let activeReminders = [];
  let activeMediaQueue = { turnId: null, chatId: null, items: [], selectedId: null };
  let mossMuted = false;

  /* ── Dual Audio Channel Strips (MIC = crit red when live, MOSS = ok emerald when live / warn amber when muted) ── */
  function setMossMuted(muted) {
    mossMuted = Boolean(muted);
    if (!mossCanvas || mossCanvas.hidden) updateAudioChannel('moss', null);
  }

  function renderChannelCanvas(canvas, isMic, hist, frame) {
    if (!canvas) return;
    const isActive = Boolean(frame);
    const chState = isMic ? (isActive ? 'crit' : 'warn') : (!isActive && mossMuted ? 'crit' : undefined);
    const chInk = isMic ? (isActive ? 'hi' : 'dim') : (isActive ? 'data' : 'dim');

    if (channelAudioStyle === 'fui' && isActive) {
      drawEnvelope(canvas, hist, { state: chState });
      return;
    }

    const now = performance.now();
    const dt = Math.min(0.1, Math.max(0.01, (now - (isMic ? micLastTick : mossLastTick)) / 1000));
    if (isMic) micLastTick = now;
    else mossLastTick = now;

    // Build 22-band voice-range FFT spectrum (80 Hz–8 kHz) with perceptual lift
    let bands;
    if (!isActive) {
      bands = standbyBands;
      (isMic ? micPeaks : mossPeaks).fill(0);
    } else if (frame?.freq?.length) {
      bands = toBands(frame.freq, frame.sampleRate || 48000, 22, { fMin: 80, fMax: 8000 });
      for (let i = 0; i < bands.length; i++) {
        bands[i] = Math.min(1, bands[i] > 0.01 ? Math.pow(bands[i], 0.72) : bands[i]);
      }
    } else {
      bands = new Float32Array(22);
      const stride = Math.max(1, Math.floor(hist.length / 22));
      for (let i = 0; i < 22; i++) {
        let peak = 0;
        for (let j = i * stride; j < Math.min(hist.length, (i + 1) * stride); j++) {
          if (hist[j] > peak) peak = hist[j];
        }
        bands[i] = Math.min(1, peak * 1.15);
      }
    }

    const peaks = isActive ? holdPeaks(isMic ? micPeaks : mossPeaks, bands, dt, 0.85) : undefined;
    if (channelAudioStyle === 'orbit' && isActive) {
      drawOrbit(canvas, isMic ? micOrbit : mossOrbit, {
        bands,
        dt: 0.032,
        layout: 'line',
        waves: 2,
        glow: true,
        particles: true,
        ambient: false,
        ink: chInk,
        state: chState,
      });
    } else {
      drawSpectrum(canvas, bands, {
        style: 'bars',
        segments: 7,
        gap: 2,
        ink: chInk,
        state: chState,
        peaks,
      });
    }
  }

  function setChannelAudioStyle(style) {
    channelAudioStyle = ['fui', 'bars', 'orbit'].includes(style) ? style : 'bars';
    try { localStorage.setItem('moss-fui.channel-wave', channelAudioStyle); } catch { /* ignore */ }
    renderChannelCanvas(micCanvas, true, micHistory, lastMicFrame);
    renderChannelCanvas(mossCanvas, false, mossHistory, lastMossFrame);
  }

  function updateAudioChannel(channel, frame) {
    const isMic = channel === 'mic';
    if (isMic) lastMicFrame = frame || null;
    else lastMossFrame = frame || null;
    const badge = isMic ? micBadge : mossBadge;
    const canvas = isMic ? micCanvas : mossCanvas;
    const noSig = isMic ? micNoSig : mossNoSig;
    const dbEl = isMic ? micDbEl : mossDbEl;
    const hist = isMic ? micHistory : mossHistory;
    const rowEl = badge?.closest('.fui-voice');

    if (!frame) {
      hist.fill(0);
      const nextUi = !isMic && mossMuted ? 'muted' : 'standby';
      const prevUi = isMic ? lastMicUiState : lastMossUiState;
      if (isMic) lastMicUiState = nextUi;
      else lastMossUiState = nextUi;
      if (prevUi !== nextUi) {
        if (canvas) canvas.hidden = false;
        if (noSig) noSig.hidden = true;
        if (badge) {
          badge.classList.remove('fui-badge--solid');
          if (!isMic && mossMuted) {
            badge.dataset.state = 'crit';
            badge.textContent = t('audio.muted');
          } else {
            badge.dataset.state = isMic ? 'warn' : 'data';
            badge.textContent = t('audio.standby');
          }
        }
        if (rowEl) rowEl.dataset.channelState = nextUi;
        if (dbEl) dbEl.textContent = !isMic && mossMuted ? 'MUTE' : '—';
      }
      renderChannelCanvas(canvas, isMic, hist, null);
      return;
    }

    const nextUi = isMic ? 'capturing' : 'speaking';
    const prevUi = isMic ? lastMicUiState : lastMossUiState;
    if (isMic) lastMicUiState = nextUi;
    else lastMossUiState = nextUi;
    if (prevUi !== nextUi) {
      if (canvas) canvas.hidden = false;
      if (noSig) noSig.hidden = true;
      if (badge) {
        badge.classList.add('fui-badge--solid');
        badge.dataset.state = isMic ? 'crit' : 'ok';
        badge.textContent = t(isMic ? 'audio.capturing' : 'audio.speaking');
      }
      if (rowEl) rowEl.dataset.channelState = nextUi;
    }
    if (frame.envelopeHistory) {
      hist.set(frame.envelopeHistory.subarray(0, hist.length));
      renderChannelCanvas(canvas, isMic, hist, frame);
      if (dbEl) dbEl.textContent = `${fixed(frame.db ?? -14.2, 1)} dB`;
      return;
    }
    const now = performance.now();
    const lv = computeTimeLevel(frame.time);
    pushEnvelope(hist, lv.peak);
    const lastDraw = isMic ? lastMicDrawAt : lastMossDrawAt;
    if (!document.hidden && !document.fullscreenElement && now - lastDraw >= 42) {
      if (isMic) lastMicDrawAt = now;
      else lastMossDrawAt = now;
      renderChannelCanvas(canvas, isMic, hist, frame);
    }
    if (dbEl && now - lastDbWrite > 180) {
      lastDbWrite = now;
      dbEl.textContent = Number.isFinite(lv.rmsDb) ? `${fixed(lv.rmsDb, 1)} dB` : '—';
    }
  }

  for (const chCanvas of [micCanvas, mossCanvas]) {
    if (chCanvas) {
      new ResizeObserver(() => {
        if (chCanvas === micCanvas) renderChannelCanvas(micCanvas, true, micHistory, lastMicFrame);
        else renderChannelCanvas(mossCanvas, false, mossHistory, lastMossFrame);
      }).observe(chCanvas);
    }
  }

  /* ── Bottom Dock Tabs + Live Scrolling Backend Log + Reminders + Media Queue ── */
  function setDockTab(tabId) {
    for (const btn of dockTabs) btn.setAttribute('aria-selected', String(btn.dataset.dockTab === tabId));
    for (const pane of dockPanes) pane.hidden = pane.dataset.dockPane !== tabId;
    if (tabId === 'audio-log' && logFollow && logWrap) {
      logWrap.scrollTop = logWrap.scrollHeight;
    }
  }
  dockTabs.forEach((btn) => btn.addEventListener('click', () => setDockTab(btn.dataset.dockTab)));

  function syncFollowBtn() {
    if (!logFollowBtn) return;
    logFollowBtn.setAttribute('aria-pressed', String(logFollow));
    logFollowBtn.dataset.state = logFollow ? 'ok' : 'warn';
    logFollowBtn.textContent = t(logFollow ? 'log.follow_on' : 'log.follow_off');
  }

  logFollowBtn?.addEventListener('click', () => {
    logFollow = !logFollow;
    syncFollowBtn();
    if (logFollow && logWrap) logWrap.scrollTop = logWrap.scrollHeight;
  });

  logWrap?.addEventListener('scroll', () => {
    const nearBottom = logWrap.scrollHeight - logWrap.scrollTop - logWrap.clientHeight <= 24;
    if (!nearBottom && logFollow) {
      logFollow = false;
      syncFollowBtn();
    } else if (nearBottom && !logFollow) {
      logFollow = true;
      syncFollowBtn();
    }
  });

  function updateLogSourceUi(info) {
    if (!info) return;
    const activeName = info.runtime_log ? info.runtime_log.split(/[\\/]/).at(-1) : 'moss-runtime.log';
    if (logSourceBadge) {
      logSourceBadge.textContent = `LIVE · ${activeName}`;
      logSourceBadge.title = info.runtime_log || '';
    }
  }

  async function refreshLogSource() {
    if (!onGetLogSource) return;
    try { updateLogSourceUi(await onGetLogSource()); } catch { /* ignore */ }
  }

  function formatLogStamp(ts) {
    const d = new Date(ts || Date.now());
    const pad2 = (n) => String(n).padStart(2, '0');
    const pad3 = (n) => String(n).padStart(3, '0');
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}.${pad3(d.getMilliseconds())}`;
  }

  function buildLogRow(row, fresh = false) {
    const tr = document.createElement('tr');
    tr.className = fresh ? 'moss-log-row moss-log-row--fresh' : 'moss-log-row';
    tr.dataset.level = row.level;
    const solid = row.level === 'crit' ? ' fui-badge--solid' : '';
    const srcLabel = row.file ? `${row.source}:${row.file}` : row.source;
    tr.innerHTML = `<td class="fui-num moss-log-ts">${formatLogStamp(row.time)}</td>`
      + `<td class="fui-num moss-log-src">${escapeHtml(srcLabel)}</td>`
      + `<td class="fui-table__text moss-log-msg">${escapeHtml(row.text)}</td>`
      + `<td><span class="fui-badge${solid}" data-state="${row.level}">${escapeHtml(t(`level.${row.level}`))}</span></td>`;
    return tr;
  }

  function pulseOledRx() {
    oledFrameSeq += 1;
    if (logOledSeq) logOledSeq.textContent = `RX #${String(oledFrameSeq % 1000).padStart(3, '0')}`;
    if (logOledRx) {
      logOledRx.dataset.pulse = 'true';
      clearTimeout(oledPulseTimer);
      oledPulseTimer = setTimeout(() => { if (logOledRx) delete logOledRx.dataset.pulse; }, 220);
    }
  }

  function addLog(entry) {
    const row = {
      time: entry.time || Date.now(),
      source: entry.source || 'SYS',
      text: entry.text || '',
      level: ['ok', 'info', 'warn', 'crit'].includes(entry.level) ? entry.level : 'info',
      file: entry.file || null,
    };
    logRows.push(row);
    if (logRows.length > 160) logRows.shift();
    if (logBody) {
      logBody.append(buildLogRow(row, true));
      while (logBody.children.length > 160) logBody.firstElementChild.remove();
      if (logFollow && logWrap) logWrap.scrollTop = logWrap.scrollHeight;
    }
    pulseOledRx();
    if (footerLastEventEl) footerLastEventEl.textContent = `${formatClock(row.time)} ${row.source}`;
  }

  function renderLog() {
    if (!logBody) return;
    logBody.replaceChildren(...logRows.map((row) => buildLogRow(row, false)));
    if (logFollow && logWrap) logWrap.scrollTop = logWrap.scrollHeight;
    const newest = logRows.at(-1);
    if (footerLastEventEl && newest) {
      footerLastEventEl.textContent = `${formatClock(newest.time)} ${newest.source}`;
    }
  }

  function clearLogs() {
    logRows = [];
    if (logBody) logBody.replaceChildren();
    if (logSourceBadge) {
      logSourceBadge.textContent = 'LIVE';
      logSourceBadge.title = '';
    }
  }

  function renderReminders(timers = []) {
    activeReminders = timers;
    if (remCountEl) remCountEl.textContent = String(timers.length);
    if (!remListEl || !remEmptyEl) return;
    remListEl.replaceChildren();
    remEmptyEl.hidden = timers.length > 0;
    const now = Date.now();
    const allowDismiss = canDismissTimer ? canDismissTimer() : document.body?.dataset?.authRole !== 'C';
    for (const item of timers) {
      const dueMs = (item.due_at || 0) * 1000;
      const isDue = dueMs <= now;
      const li = document.createElement('li');
      li.className = 'moss-modal-row';
      const main = document.createElement('div');
      main.className = 'moss-modal-row__main';
      main.innerHTML = `<p class="moss-modal-row__text">${escapeHtml(item.label)}</p><span class="moss-modal-row__meta fui-num">${t('rem.due')} ${formatClock(dueMs)}</span>`;
      const actions = document.createElement('div');
      actions.className = 'moss-row moss-row--tight';
      if (isDue) {
        const badge = document.createElement('span');
        badge.className = 'fui-badge';
        badge.dataset.state = 'warn';
        badge.textContent = t('level.warn');
        actions.append(badge);
      }
      if (item.chat_id) {
        const openBtn = document.createElement('button');
        openBtn.type = 'button';
        openBtn.className = 'fui-btn';
        openBtn.textContent = t('rem.open');
        openBtn.addEventListener('click', () => onOpenTimerSource?.(item));
        actions.append(openBtn);
      }
      if (allowDismiss) {
        const dismissBtn = document.createElement('button');
        dismissBtn.type = 'button';
        dismissBtn.className = 'fui-btn';
        dismissBtn.textContent = t('rem.dismiss');
        dismissBtn.addEventListener('click', () => onDismissTimer?.(item.id));
        actions.append(dismissBtn);
      }
      li.append(main, actions);
      remListEl.append(li);
    }
  }

  function renderMediaQueue({ turnId, chatId, items = [], selectedId = null } = {}) {
    activeMediaQueue = { turnId, chatId, items, selectedId };
    if (mediaCountEl) mediaCountEl.textContent = String(items.length);
    if (!mediaListEl || !mediaEmptyEl) return;
    mediaListEl.replaceChildren();
    mediaEmptyEl.hidden = items.length > 0;
    items.forEach((item, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'moss-hud-track';
      btn.setAttribute('aria-current', String(item.media_id === selectedId));
      const artist = item.artist ? ` · ${item.artist}` : '';
      btn.innerHTML = `<span class="fui-num">${String(idx + 1).padStart(2, '0')}</span><span class="moss-hud-track__name">${escapeHtml(item.title || item.filename)}${escapeHtml(artist)}</span><span class="fui-badge" data-state="idle">${escapeHtml((item.kind || 'AUDIO').toUpperCase())}</span>`;
      btn.addEventListener('click', () => onSelectMedia?.({ chatId, turnId, item, index: idx + 1 }));
      mediaListEl.append(btn);
    });
  }

  syncFollowBtn();
  updateAudioChannel('mic', null);
  updateAudioChannel('moss', null);

  return {
    updateAudioChannel,
    setChannelAudioStyle,
    getChannelAudioStyle: () => channelAudioStyle,
    setMossMuted,
    addLog,
    clearLogs,
    refreshLogSource,
    renderReminders,
    renderMediaQueue,
    setDockTab,
    refreshI18n() {
      syncFollowBtn();
      renderLog();
      renderReminders(activeReminders);
      renderMediaQueue(activeMediaQueue);
    },
  };
}
