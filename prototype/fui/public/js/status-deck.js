/**
 * Top Status Strip, Alert Banner, Right-Rail Authority Deck, Left-Rail Subsystem Chips & Split Chronometer.
 * Receives all DOM references and callbacks via factory injection (zero bare getElementById).
 */
import { fixed, formatClock, t } from './i18n.js';

const GIB = 1024 ** 3;

function setSubRow(entry, state, chipText, readingText) {
  if (!entry?.row) return;
  if (state) entry.row.dataset.state = state;
  else entry.row.removeAttribute('data-state');
  if (entry.chip) entry.chip.textContent = chipText;
  if (entry.val) entry.val.textContent = readingText;
}

function createSplitChronoUpdater(el) {
  if (!el) return null;
  el.innerHTML = '<span class="moss-chrono__major" data-ck="y"></span><span class="moss-chrono__unit">Y</span>'
    + '<span class="moss-chrono__major" data-ck="m"></span><span class="moss-chrono__unit">M</span>'
    + '<span class="moss-chrono__major" data-ck="d"></span><span class="moss-chrono__unit">D</span>'
    + '<span class="moss-chrono__gap" aria-hidden="true"></span>'
    + '<span class="moss-chrono__minor" data-ck="h"></span><span class="moss-chrono__unit">H</span>'
    + '<span class="moss-chrono__minor" data-ck="min"></span><span class="moss-chrono__unit">MIN</span>'
    + '<span class="moss-chrono__minor moss-chrono__sec" data-ck="s"></span><span class="moss-chrono__unit">S</span>';
  const slots = Object.fromEntries([...el.querySelectorAll('[data-ck]')].map((n) => [n.dataset.ck, n]));
  const prev = {};
  return (parts) => {
    for (const [k, v] of Object.entries(parts)) {
      if (prev[k] !== v && slots[k]) {
        prev[k] = v;
        slots[k].textContent = v;
      }
    }
  };
}

function createUptimeUpdater(el) {
  if (!el) return null;
  el.innerHTML = '<span data-uk="h">00</span><span class="moss-chrono__unit">H</span> '
    + '<span data-uk="m">00</span><span class="moss-chrono__unit">MIN</span> '
    + '<span data-uk="s">00</span><span class="moss-chrono__unit">S</span>';
  const slots = Object.fromEntries([...el.querySelectorAll('[data-uk]')].map((n) => [n.dataset.uk, n]));
  const prev = {};
  return (h, m, s) => {
    if (prev.h !== h && slots.h) { prev.h = h; slots.h.textContent = h; }
    if (prev.m !== m && slots.m) { prev.m = m; slots.m.textContent = m; }
    if (prev.s !== s && slots.s) { prev.s = s; slots.s.textContent = s; }
  };
}

export function createStatusDeckController({
  els,
  subEls,
  getLink,
  getMode,
  getBeat,
  isPaused,
  getModelName,
  getMicActive,
  getSpeaking,
  getWorking,
  getReminderCount,
  getTtsEnabled,
  getHudAutoEnabled,
  getHudCardCount,
  getStageStatus,
  getBadgeConfig,
  getDevice,
  getHardwareSeverity,
  isReady,
  onSyncMossMuted,
  onUpdateStagePhase,
  onUpdateMiniMossPhase,
  onUpdateAudioChannel,
  onSetCaption,
  onToggleTts,
  onToggleHudAuto,
  onOpenSettings,
  onReconnect,
  onCycleOrEnableScene,
  onOpenBadge,
  onOpenReminders,
  onToggleFreeze,
  onAckAlert,
  onReplayOpening,
}) {
  const sessionStartMs = Date.now();
  let bannerAcknowledged = false;

  function computeStagePhase() {
    if (getMode?.() === 'simulated') {
      const beat = getBeat?.();
      if (beat?.phase && beat.phase !== 'standby') return beat.phase;
    }
    if (getMicActive?.()) return 'listening';
    if (getSpeaking?.()) return 'speaking';
    if (getWorking?.()) return 'thinking';
    return 'standby';
  }

  function syncSubsystemChipRows() {
    if (!isReady?.()) return;
    const currentLink = getLink?.() || { mode: 'connecting', online: false };
    const currentModelName = getModelName?.() || 'DEEPSEEK';
    const voiceMicActive = Boolean(getMicActive?.());
    const lastReminderCount = Number(getReminderCount?.() || 0);
    let nominal = 0;

    // 1. Link
    const linkLive = currentLink.mode === 'live' && currentLink.online;
    const linkSim = currentLink.mode !== 'live' && currentLink.online;
    if (linkLive || linkSim) nominal++;
    setSubRow(
      subEls.link,
      linkLive ? 'ok' : linkSim ? 'warn' : 'crit',
      linkLive ? t('tag.live') : linkSim ? t('tag.sim') : t('tag.lost'),
      linkLive ? ':18221' : linkSim ? t('sub.sim_mode') : t('auth.lost'),
    );

    // 2. 550W 3D Stage
    const st = getStageStatus?.();
    if (st) {
      if (st.sceneActive) nominal++;
      setSubRow(
        subEls.scene,
        st.sceneActive ? 'data' : 'warn',
        st.sceneActive ? t('tag.active') : t('tag.paused'),
        `${t(st.cameraKey)} ${String(st.cameraIndex + 1).padStart(2, '0')}/06`,
      );
    }

    // 3. Operator Badge ID
    const bCfg = getBadgeConfig?.() || {};
    nominal++;
    setSubRow(subEls.auth, 'ok', t('sub.pass'), bCfg.name || bCfg.idCode || '');

    // 4. Core LLM
    const shortCore = currentModelName.toUpperCase().replace(/-V\d+$/, '').slice(0, 8);
    if (currentLink.online) nominal++;
    setSubRow(
      subEls.core,
      currentLink.online ? 'data' : 'crit',
      currentLink.online ? t('tag.active') : t('tag.lost'),
      shortCore,
    );

    // 5. Voice Engine
    const ttsOn = Boolean(getTtsEnabled?.());
    if (ttsOn || voiceMicActive) nominal++;
    setSubRow(
      subEls.voice,
      voiceMicActive ? 'crit' : ttsOn ? 'ok' : '',
      voiceMicActive ? t('tag.mic_live') : ttsOn ? t('tag.on') : t('tag.off'),
      voiceMicActive ? t('state.listening') : ttsOn ? t('mode.on') : t('mode.off'),
    );

    // 6. Contextual HUD Deck
    const hudAuto = Boolean(getHudAutoEnabled?.());
    const hudCnt = Number(getHudCardCount?.() || 0);
    nominal++;
    setSubRow(
      subEls.hud,
      hudAuto ? 'data' : 'warn',
      hudAuto ? t('tag.auto') : t('tag.manual'),
      t('sub.ready_items', { n: String(hudCnt).padStart(2, '0') }),
    );

    // 7. Active Reminders
    nominal++;
    setSubRow(
      subEls.rem,
      lastReminderCount > 0 ? 'warn' : '',
      lastReminderCount > 0 ? t('sub.due') : t('tag.null'),
      lastReminderCount > 0 ? t('sub.rem_active', { n: lastReminderCount }) : t('sub.none'),
    );

    if (els.subReadyCountEl) els.subReadyCountEl.textContent = `${nominal} / 7`;
  }

  function syncAuthorityDeck() {
    const currentLink = getLink?.() || { mode: 'connecting', online: false };
    const currentModelName = getModelName?.() || 'DEEPSEEK';
    const voiceMicActive = Boolean(getMicActive?.());
    const ttsOn = Boolean(getTtsEnabled?.());

    if (els.modeTtsBtn) {
      els.modeTtsBtn.setAttribute('aria-pressed', String(ttsOn));
      if (ttsOn) els.modeTtsBtn.removeAttribute('data-state');
      else els.modeTtsBtn.dataset.state = 'warn';
    }
    if (els.modeTtsOn) els.modeTtsOn.dataset.on = String(ttsOn);
    if (els.modeTtsOff) els.modeTtsOff.dataset.on = String(!ttsOn);
    if (els.modeTtsVal) els.modeTtsVal.textContent = ttsOn ? 'TTS-01' : t('mode.off');

    const hudAuto = Boolean(getHudAutoEnabled?.());
    if (els.modeHudBtn) {
      els.modeHudBtn.setAttribute('aria-pressed', String(hudAuto));
      if (hudAuto) els.modeHudBtn.removeAttribute('data-state');
      else els.modeHudBtn.dataset.state = 'warn';
    }
    if (els.modeHudAuto) els.modeHudAuto.dataset.on = String(hudAuto);
    if (els.modeHudManual) els.modeHudManual.dataset.on = String(!hudAuto);
    if (els.modeHudVal) {
      const cnt = String(Number(getHudCardCount?.() || 0)).padStart(2, '0');
      els.modeHudVal.textContent = `HUD · ${cnt}`;
    }

    const shortCore = currentModelName.toUpperCase().replace(/-V\d+$/, '').slice(0, 10);
    if (els.modeCoreVal) els.modeCoreVal.textContent = shortCore;
    if (els.tagCoreCodeEl) els.tagCoreCodeEl.textContent = shortCore;
    if (els.modeCoreLink) {
      els.modeCoreLink.textContent = currentLink.mode === 'live'
        ? (currentLink.online ? t('mode.online_short') : t('mode.lost_short'))
        : (currentLink.online ? t('mode.sim_short') : t('mode.lost_short'));
      els.modeCoreLink.dataset.on = String(currentLink.online);
    }
    if (els.modeCoreBtn) {
      if (!currentLink.online) els.modeCoreBtn.dataset.state = 'crit';
      else if (currentLink.mode !== 'live') els.modeCoreBtn.dataset.state = 'warn';
      else els.modeCoreBtn.removeAttribute('data-state');
    }

    if (els.authorityLinkBadge) {
      els.authorityLinkBadge.dataset.state = currentLink.mode === 'live'
        ? (currentLink.online ? 'ok' : 'crit')
        : (currentLink.online ? 'warn' : 'crit');
      els.authorityLinkBadge.textContent = currentLink.mode === 'live'
        ? (currentLink.online ? t('auth.live') : t('auth.lost'))
        : (currentLink.online ? t('auth.sim') : t('auth.lost'));
    }

    if (els.tagLinkEl && els.tagLinkChipEl) {
      els.tagLinkEl.dataset.state = currentLink.mode === 'live'
        ? (currentLink.online ? 'ok' : 'crit')
        : (currentLink.online ? 'warn' : 'crit');
      els.tagLinkChipEl.textContent = currentLink.mode === 'live'
        ? (currentLink.online ? t('tag.live') : t('tag.lost'))
        : (currentLink.online ? t('tag.sim') : t('tag.lost'));
    }
    if (els.tagMicEl && els.tagMicChipEl) {
      if (voiceMicActive) els.tagMicEl.dataset.state = 'crit';
      else els.tagMicEl.removeAttribute('data-state');
      els.tagMicChipEl.textContent = voiceMicActive ? t('tag.mic_live') : t('tag.null');
    }
    if (els.tagTtsEl && els.tagTtsChipEl) {
      if (ttsOn) els.tagTtsEl.dataset.state = 'ok';
      else els.tagTtsEl.removeAttribute('data-state');
      els.tagTtsChipEl.textContent = ttsOn ? t('tag.on') : t('tag.off');
    }
    if (els.tagHudEl && els.tagHudChipEl) {
      els.tagHudEl.dataset.state = hudAuto ? 'data' : 'warn';
      els.tagHudChipEl.textContent = hudAuto ? t('tag.auto') : t('tag.manual');
    }

    if (els.setTtsEl) els.setTtsEl.checked = ttsOn;
    onSyncMossMuted?.(!ttsOn);
    syncSubsystemChipRows();
  }

  function updateBannerAndStage() {
    const currentLink = getLink?.() || { mode: 'connecting', online: false };
    const dev = getDevice?.();
    const hwSev = getHardwareSeverity?.();
    const isLinkCrit = !currentLink.online && (currentLink.mode === 'live' || (currentLink.mode === 'simulated' && getBeat?.()?.linkLost));
    const isHwCrit = hwSev === 'crit';
    const isDegraded = hwSev === 'warn';

    let showBanner = false;
    let state = 'warn';
    let title = '';
    let detail = '';
    let showRetry = false;

    if (isLinkCrit && !bannerAcknowledged) {
      showBanner = true;
      state = 'crit';
      title = t('banner.crit_title');
      detail = t('banner.crit_detail');
      showRetry = true;
    } else if (isHwCrit && !bannerAcknowledged) {
      showBanner = true;
      state = 'crit';
      title = t('banner.hw_crit_title');
      detail = t('banner.hw_crit_detail', {
        cpu: dev?.cpu_percent !== undefined ? fixed(dev.cpu_percent, 0) : '—',
        disk: dev?.disk ? fixed(dev.disk.free / GIB, 1) : '—',
        bat: dev?.battery?.percent !== undefined ? fixed(dev.battery.percent, 0) : '—',
      });
    } else if (isDegraded && !bannerAcknowledged) {
      showBanner = true;
      state = 'warn';
      title = t('banner.degraded_title');
      detail = t('banner.degraded_detail', {
        cpu: dev?.cpu_percent !== undefined ? fixed(dev.cpu_percent, 0) : '—',
        ram: dev?.memory ? fixed(dev.memory.available / GIB, 1) : '—',
      });
    }

    if (els.bannerEl) {
      els.bannerEl.hidden = !showBanner;
      if (showBanner) {
        els.bannerEl.dataset.state = state;
        if (els.bannerBadgeEl) {
          els.bannerBadgeEl.dataset.state = state;
          els.bannerBadgeEl.textContent = t(state === 'crit' ? 'level.crit' : 'level.warn');
        }
        if (els.bannerTitleEl) els.bannerTitleEl.textContent = title;
        if (els.bannerDetailEl) els.bannerDetailEl.textContent = detail;
        if (els.bannerTimeEl) els.bannerTimeEl.textContent = formatClock();
        if (els.bannerRetryBtn) els.bannerRetryBtn.hidden = !showRetry;
      }
    }

    const phase = computeStagePhase();
    onUpdateStagePhase?.(phase, { model: getModelName?.() || 'DEEPSEEK', bannerActive: showBanner });
    onUpdateMiniMossPhase?.(phase, phase === 'speaking' ? 0.72 : phase === 'listening' ? 0.56 : phase === 'thinking' ? 0.35 : 0);

    if (getMode?.() === 'simulated') {
      const beatId = getBeat?.()?.id;
      const voiceMicActive = Boolean(getMicActive?.());
      const voiceSpeaking = Boolean(getSpeaking?.());
      const makeEnvelope = (seed) => Float32Array.from({ length: 120 }, (_, i) => {
        const syll = Math.max(0, Math.sin(i * 0.23 + seed) * Math.cos(i * 0.09 + seed * 0.5));
        const detailVal = 0.2 + 0.8 * Math.abs(Math.sin(i * 0.71 + seed * 1.7));
        return Math.min(0.92, syll * detailVal * 0.85 + 0.05);
      });
      if (beatId === 'listening' && !voiceMicActive) {
        onUpdateAudioChannel?.('mic', { envelopeHistory: makeEnvelope(1.2), db: -18.4 });
        if (!voiceSpeaking) onUpdateAudioChannel?.('moss', null);
      } else if (beatId === 'speaking' && !voiceSpeaking) {
        if (!voiceMicActive) onUpdateAudioChannel?.('mic', null);
        onUpdateAudioChannel?.('moss', { envelopeHistory: makeEnvelope(2.7), db: -12.6 });
        onSetCaption?.('白日依山尽，黄河入海流。欲穷千里目，更上一层楼。');
      } else {
        if (!voiceMicActive) onUpdateAudioChannel?.('mic', null);
        if (!voiceSpeaking) {
          onUpdateAudioChannel?.('moss', null);
          onSetCaption?.('');
        }
      }
    }
  }

  function updateStripLink() {
    const currentLink = getLink?.() || { mode: 'connecting', online: false, beatId: 'nominal' };
    const paused = Boolean(isPaused?.());
    document.body.dataset.frozen = String(paused);
    if (els.simBadgeEl) {
      els.simBadgeEl.hidden = currentLink.mode !== 'simulated';
      els.simBadgeEl.dataset.state = 'warn';
    }
    if (els.liveEl) {
      els.liveEl.dataset.live = String(!paused && currentLink.online);
      els.liveEl.dataset.linkState = paused ? 'warn' : currentLink.online ? 'ok' : 'crit';
    }
    if (els.liveWordEl) {
      els.liveWordEl.textContent = paused
        ? t('strip.paused')
        : currentLink.online
          ? t('strip.live')
          : currentLink.mode === 'connecting'
            ? t('strip.connecting')
            : t('strip.offline');
    }
    if (els.pauseBtn) {
      els.pauseBtn.setAttribute('aria-pressed', String(paused));
      els.pauseBtn.textContent = t(paused ? 'strip.resume' : 'strip.pause');
    }
    if (els.footerLinkEl) {
      const liveHost = location.host || '127.0.0.1:18221';
      els.footerLinkEl.textContent = currentLink.mode === 'live'
        ? (currentLink.online ? `LIVE ${liveHost}` : `RECONNECTING :${location.port || '18221'}`)
        : currentLink.mode === 'simulated' ? 'SIMULATION' : t('strip.offline');
    }
    if (els.footerBeatEl) {
      els.footerBeatEl.textContent = currentLink.mode === 'live' ? 'live' : (currentLink.beatId || 'nominal');
    }
    syncAuthorityDeck();
  }

  function resetBannerAck() {
    bannerAcknowledged = false;
  }

  const updateStripClock = createSplitChronoUpdater(els.clockEl);
  const updateStageClock = createSplitChronoUpdater(els.stageChronoTimeEl);
  const updateStageUptime = createUptimeUpdater(els.stageUptimeEl);
  let lastClockSec = -1;
  function tickClock() {
    if (document.fullscreenElement) return;
    const nowMs = Date.now();
    const curSec = Math.floor(nowMs / 1000);
    if (curSec === lastClockSec) return;
    lastClockSec = curSec;
    const now = new Date(nowMs);
    const pad2 = (n) => String(n).padStart(2, '0');
    const parts = {
      y: String(now.getFullYear()), m: pad2(now.getMonth() + 1), d: pad2(now.getDate()),
      h: pad2(now.getHours()), min: pad2(now.getMinutes()), s: pad2(now.getSeconds()),
    };
    if (updateStripClock) {
      updateStripClock(parts);
      els.clockEl.dateTime = now.toISOString();
    }
    if (updateStageClock && !els.stageChronoTimeEl.closest('[hidden]')) {
      updateStageClock(parts);
    }
    if (updateStageUptime && !els.stageUptimeEl.closest('[hidden]')) {
      const sec = Math.max(0, Math.floor((nowMs - sessionStartMs) / 1000));
      updateStageUptime(
        pad2(Math.floor(sec / 3600)),
        pad2(Math.floor((sec % 3600) / 60)),
        pad2(sec % 60),
      );
    }
  }

  // Bind authority mode deck & subsystem chip row actions
  els.modeTtsBtn?.addEventListener('click', () => { onToggleTts?.(); syncAuthorityDeck(); });
  els.modeHudBtn?.addEventListener('click', () => { onToggleHudAuto?.(); syncAuthorityDeck(); });
  els.modeCoreBtn?.addEventListener('click', () => onOpenSettings?.('model'));
  els.tagPersCodeEl?.closest('li')?.addEventListener('click', () => onOpenSettings?.('model'));
  els.setTtsEl?.addEventListener('change', () => syncAuthorityDeck());

  subEls.link?.row?.addEventListener('click', () => {
    const link = getLink?.();
    if (!link?.online) onReconnect?.();
    else onOpenSettings?.('model');
  });
  subEls.scene?.row?.addEventListener('click', () => onCycleOrEnableScene?.());
  subEls.auth?.row?.addEventListener('click', () => onOpenBadge?.());
  subEls.core?.row?.addEventListener('click', () => onOpenSettings?.('model'));
  subEls.voice?.row?.addEventListener('click', () => { onToggleTts?.(); syncAuthorityDeck(); });
  subEls.hud?.row?.addEventListener('click', () => { onToggleHudAuto?.(); syncAuthorityDeck(); });
  subEls.rem?.row?.addEventListener('click', () => onOpenReminders?.());

  // Strip & banner controls
  els.pauseBtn?.addEventListener('click', () => { onToggleFreeze?.(); updateStripLink(); });
  els.bannerAckBtn?.addEventListener('click', () => {
    bannerAcknowledged = true;
    onAckAlert?.();
    updateBannerAndStage();
  });
  els.bannerRetryBtn?.addEventListener('click', () => {
    bannerAcknowledged = false;
    onReconnect?.();
  });
  els.brandReplayBtn?.addEventListener('click', () => onReplayOpening?.());
  els.badgeStripBtn?.addEventListener('click', () => onOpenBadge?.());
  els.settingsBtn?.addEventListener('click', () => onOpenSettings?.());
  els.fullscreenBtn?.addEventListener('click', async () => {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await document.documentElement.requestFullscreen();
    } catch { /* ignored */ }
  });
  document.addEventListener('fullscreenchange', () => {
    if (!els.fullscreenBtn) return;
    const full = Boolean(document.fullscreenElement);
    els.fullscreenBtn.setAttribute('aria-pressed', String(full));
    els.fullscreenBtn.textContent = t(full ? 'strip.exit_fullscreen' : 'strip.fullscreen');
  });

  tickClock();
  setInterval(() => { // fui-lint-ignore: R15 real 1 Hz wall clock; skips while paused or tab hidden
    if (!isPaused?.() && !document.hidden) tickClock();
  }, 1000);

  return {
    computeStagePhase,
    syncAuthorityDeck,
    syncSubsystemChipRows,
    updateBannerAndStage,
    updateStripLink,
    resetBannerAck,
    tickClock,
  };
}
