/**
 * HUD Viewer 3 Media Player & Navidrome/Online Library Browser View.
 */
import { createOrbit, drawEnvelope, drawOrbit, drawSpectrum, pushEnvelope, toBands } from '../../vendor/fui-audio.js';
import { t } from '../i18n.js';
import { safeUuid } from '../safe-web.js';
import { escapeHtml, safePopupUrl } from './utils.js';

export function createMediaPlayerView({
  stage,
  layerEl,
  onMediaEvent,
  onMediaLyricSync,
  onManualSleepTimer,
  getLatestState,
  onSelectQueueItem,
  onRenderOpenCards,
  onRecoveringTrack,
  onClearRecoveringTrack,
}) {
  let activeMediaEl = null;
  let activeMediaIdentity = null;
  let sleepTimerEnd = 0;
  let sleepTimerTick = 0;
  let sleepFadeTimer = 0;
  let mediaAbort = null;
  let repaintIdlePlayer = null;
  let lastStartedAtUs = 0;
  const attemptedPlay = new Set();
  let simAudioTimer = 0;
  let simAudioPlaying = false;
  let simAudioPos = 0;
  let simAudioDuration = 228;
  let lastLyricSyncSig = '';

  function emitLyricSync(payload) {
    if (!onMediaLyricSync) return;
    const normalized = payload?.active ? {
      active: true,
      title: String(payload.title || '').trim(),
      artist: String(payload.artist || '').trim(),
      line: String(payload.line || '').trim(),
      nextLine: String(payload.nextLine || '').trim(),
      progress: Number.isFinite(Number(payload.progress)) ? Math.min(1, Math.max(0, Number(payload.progress))) : 0,
    } : { active: false, title: '', artist: '', line: '', nextLine: '', progress: 0 };
    const sig = normalized.active
      ? `${normalized.title}\0${normalized.artist}\0${normalized.line}\0${normalized.nextLine}\0${Math.round(normalized.progress * 200)}`
      : 'inactive';
    if (sig === lastLyricSyncSig) return;
    lastLyricSyncSig = sig;
    onMediaLyricSync(normalized);
  }

  const simAudioOrbit = createOrbit(24);
  const simAudioHist = new Float32Array(192);
  let channelAudioStyle = (() => {
    try {
      const saved = localStorage.getItem('moss-fui.channel-wave');
      if (['fui', 'bars', 'orbit'].includes(saved)) return saved;
    } catch { /* ignore */ }
    return 'bars';
  })();

  function clearSleepFade() {
    if (sleepFadeTimer) {
      clearInterval(sleepFadeTimer);
      sleepFadeTimer = 0;
    }
  }

  function updateSleepButtons(rootEl = null) {
    const remMin = sleepTimerEnd ? Math.max(0, Math.ceil((sleepTimerEnd - Date.now()) / 60000)) : 0;
    const text = remMin > 0 ? t('hud.sleep_min', { m: remMin }) : t('hud.sleep_off');
    const nodes = new Set([
      ...(rootEl ? rootEl.querySelectorAll('[data-media-sleep]') : []),
      ...((layerEl || document).querySelectorAll('[data-media-sleep]')),
    ]);
    for (const btn of nodes) {
      btn.textContent = text;
      if (remMin > 0) btn.dataset.active = 'true';
      else delete btn.dataset.active;
    }
  }

  function armSleepTimer(minutes) {
    clearInterval(sleepTimerTick);
    sleepTimerTick = 0;
    clearSleepFade();
    const mins = Math.max(0, Math.min(240, Number(minutes) || 0));
    if (mins <= 0) {
      sleepTimerEnd = 0;
      updateSleepButtons();
      return;
    }
    sleepTimerEnd = Date.now() + mins * 60000;
    updateSleepButtons();
    sleepTimerTick = setInterval(() => { // fui-lint-ignore: R15 bounded countdown only while user-armed sleep timer is active
      const rem = sleepTimerEnd - Date.now();
      if (rem <= 0) {
        clearInterval(sleepTimerTick);
        sleepTimerTick = 0;
        sleepTimerEnd = 0;
        updateSleepButtons();
        // Smooth 1.2s fade-out then pause
        const media = activeMediaEl;
        if (media && media.isConnected && !media.paused) {
          const origVol = media.volume;
          let step = 0;
          clearSleepFade();
          sleepFadeTimer = setInterval(() => { // fui-lint-ignore: R15 bounded 12-step volume fade-out timer
            step += 1;
            if (!media.isConnected || activeMediaEl !== media) {
              clearSleepFade();
              return;
            }
            media.volume = Math.max(0, origVol * (1 - step / 12));
            if (step >= 12) {
              clearSleepFade();
              media.pause();
              media.volume = origVol;
            }
          }, 100);
        }
        return;
      }
      updateSleepButtons();
    }, 5000);
  }

  function stopSimAudio() {
    clearInterval(simAudioTimer);
    simAudioTimer = 0;
    simAudioPlaying = false;
    stage?.pushAudioFrame?.('standby', null);
    emitLyricSync({ active: false });
  }

  function startSimAudio(track, onTick) {
    stopSimAudio();
    simAudioPlaying = true;
    simAudioDuration = track.duration_sec || 228;
    simAudioPos = Math.min(simAudioPos, simAudioDuration - 1);
    const freq = new Uint8Array(256);
    const time = new Float32Array(512);
    let step = 0;
    simAudioTimer = setInterval(() => { // fui-lint-ignore: R15 active strictly while simulated demo media track plays
      if (!simAudioPlaying || document.hidden) return;
      step += 1;
      simAudioPos = (simAudioPos + 0.2) % simAudioDuration;
      for (let i = 0; i < freq.length; i++) {
        const wave = 0.5 + 0.5 * Math.sin(step * 0.35 + i * 0.14);
        const env = Math.exp(-((i - 28) ** 2) / 900);
        freq[i] = Math.round(255 * env * (0.28 + 0.62 * wave));
      }
      for (let i = 0; i < time.length; i++) {
        time[i] = 0.16 * Math.sin(step * 0.4 + i * 0.09) * Math.cos(i * 0.02);
      }
      stage?.pushAudioFrame?.('speaking', { freq, time, sampleRate: 48000 });
      onTick?.(simAudioPos, simAudioDuration, freq);
    }, 200);
  }

  function formatMmSs(sec) {
    if (!Number.isFinite(sec)) return '00:00';
    const s = Math.max(0, Math.floor(sec));
    return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  }

  function releasePlayer() {
    clearSleepFade();
    if (mediaAbort) {
      mediaAbort.abort();
      mediaAbort = null;
    }
    stopSimAudio();
    if (activeMediaEl) {
      if (!activeMediaEl.paused) activeMediaEl.pause();
      activeMediaEl.removeAttribute('src');
      try { activeMediaEl.load(); } catch { /* ignore */ }
    }
    activeMediaEl = null;
    activeMediaIdentity = null;
    repaintIdlePlayer = null;
    stage?.stopMediaTap?.();
    emitLyricSync({ active: false });
  }

  function drawPlayerViz(canvas, bands, hist, orbitState, { playing = false, dt = 0.032 } = {}) {
    if (!canvas) return;
    if (channelAudioStyle === 'fui') {
      if (!playing) hist.fill(0);
      drawEnvelope(canvas, hist, { solid: true });
    } else if (channelAudioStyle === 'bars') {
      drawSpectrum(canvas, playing ? bands : new Float32Array(bands.length).fill(0.08), {
        style: 'bars',
        segments: 8,
        gap: 2,
        ink: 'data',
      });
    } else {
      drawOrbit(canvas, orbitState, {
        bands: playing ? bands : new Float32Array(bands.length),
        dt: playing ? dt : 0,
        layout: 'line',
        waves: 3,
        glow: true,
        particles: true,
        ambient: true,
        ink: 'data',
      });
    }
  }

  function populateMediaCard(card, titleEl, body, autoplay) {
    if (card.pendingQuery) {
      titleEl.textContent = t('hud.media_searching');
      body.innerHTML = `
        <div class="moss-hud-pending">
          <span class="fui-label">${escapeHtml(t('hud.media_query_label'))}</span>
          <p class="moss-hud-summary">${escapeHtml(card.pendingQuery)}</p>
          <div class="fui-progress" role="progressbar" aria-busy="true"></div>
        </div>`;
      return;
    }

    const m = card.customMedia || card.turn?.media || {};
    const items = m.items || [];
    const selected = m.selected || items[0] || null;
    const selIdx = selected ? items.findIndex((x) => x.media_id === selected.media_id) : -1;
    titleEl.textContent = selected?.title || m.title || t('hud.media_title');

    const isSimTrack = Boolean(selected?.simulated || String(selected?.media_id || '').startsWith('sim-media'));
    const kind = selected?.kind || 'audio';
    const clip = m.playback?.status === 'played' ? m.playback : null;
    const clipStart = Number(clip?.clip_start_s || 0);
    const clipEnd = clipStart + Number(clip?.clip_s || 0);
    const hasClip = Number.isFinite(clipStart) && Number.isFinite(clipEnd) && clipStart >= 0 && clipEnd > clipStart;
    const source = selected?.url || (selected?.media_id ? `/media/${encodeURIComponent(selected.media_id)}` : '');
    const mediaSrc = hasClip && source ? `${source.split('#', 1)[0]}#t=${clipStart},${clipEnd}` : source;
    const coverSrc = !isSimTrack && kind !== 'video' ? safePopupUrl(selected?.cover_url) : null;

    const mediaStage = document.createElement('div');
    mediaStage.className = 'moss-hud-media-stage';

    if (selected && !isSimTrack && mediaSrc) {
      // 100% Custom Wandering Earth FUI Media Transport Deck (zero native browser pill controls)
      const isVideo = kind === 'video';
      const isLive = Boolean(selected.live);
      const isOnline = selected.source_kind === 'online';
      const badgeLabel = isVideo ? 'VIDEO' : isLive ? 'LIVE RADIO' : isOnline ? String(selected.source_label || 'ONLINE').toUpperCase() : 'AUDIO';
      const el = document.createElement(isVideo ? 'video' : 'audio');
      el.controls = false;
      el.preload = isLive ? 'none' : 'metadata';
      el.playsInline = true;
      el.src = mediaSrc;
      const isCustom = Boolean(card.customMedia);
      const identity = (card.local || (!isCustom && m.selected?.media_id !== selected.media_id)) ? null : {
        chat_id: card.turn?.chat_id || 'browse',
        turn_id: isCustom ? card.key : card.turn.id,
        media_id: selected.media_id,
        custom: isCustom,
      };
      let playId = null;
      let playing = false;
      let pausedByUser = false;
      let failureReported = false;
      let scrobbledStart = false;
      let scrobbledDone = false;
      function reportPlayback(event, extra = {}) {
        if (!identity || identity.custom || !el.isConnected) return;
        return onMediaEvent?.({ ...identity, event, play_id: playId, ...extra });
      }
      function pingScrobble(submission) {
        if (document.body?.dataset?.authRole === 'C') return;
        if (selected.provider !== 'navidrome' || !selected.media_id || card.local) return;
        fetch('/api/online-music/scrobble', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ media_id: selected.media_id, submission: Boolean(submission) }),
        }).catch(() => {});
      }
      const startPosition = Number.isFinite(m.resume_position_s) ? m.resume_position_s : hasClip ? clipStart : 0;
      if (startPosition > 0) {
        el.addEventListener('loadedmetadata', () => { el.currentTime = startPosition; }, { once: true });
      }
      el.setAttribute('aria-label', selected.title || 'Media player');
      el.dataset.mossMedia = '1';
      if (isVideo) {
        el.className = 'moss-fui-video';
      } else {
        el.className = 'media-audio';
        el.hidden = true;
      }

      const hasPrev = selIdx > 0;
      const hasNext = selIdx >= 0 && selIdx < items.length - 1;
      const miniSkip = items.length > 1;
      const deck = document.createElement('div');
      deck.className = 'moss-hud-media-deck';
      deck.innerHTML = `
        <div class="moss-hud-media-meta">
          ${coverSrc ? `<img class="moss-hud-cover" data-media-cover src="${escapeHtml(coverSrc)}" alt="" loading="lazy">` : ''}
          <span class="fui-badge" data-media-badge data-state="${isLive ? 'warn' : isVideo ? 'data' : 'ok'}">${escapeHtml(badgeLabel)}</span>
          <span class="moss-hud-media-artist">${escapeHtml(selected.artist || selected.source_label || selected.title || '550W MEDIA')}</span>
          <span class="fui-num" data-media-time>${isLive ? 'LIVE · 00:00' : '00:00 / --:--'}</span>
          <div class="moss-hud-media-mini-nav">
            ${miniSkip ? `<button class="moss-hud-ctrl moss-hud-media-mini-btn" type="button" data-media-mini-prev aria-label="${escapeHtml(t('hud.prev'))}" ${hasPrev ? '' : 'disabled'}>‹</button>` : ''}
            <button class="moss-hud-ctrl moss-hud-media-mini-play" type="button" data-media-mini-play>${escapeHtml(t('hud.play'))}</button>
            ${miniSkip ? `<button class="moss-hud-ctrl moss-hud-media-mini-btn" type="button" data-media-mini-next aria-label="${escapeHtml(t('hud.next'))}" ${hasNext ? '' : 'disabled'}>›</button>` : ''}
          </div>
        </div>
        ${isVideo ? '' : '<canvas class="moss-hud-audio-viz" data-media-viz role="img" aria-label="音频波形监测"></canvas>'}
        ${isVideo ? '' : '<div class="moss-hud-lyrics" data-media-lyrics hidden><span class="moss-hud-lyrics__cur" data-lrc-cur></span><span class="moss-hud-lyrics__nxt" data-lrc-nxt></span></div>'}
        <div class="moss-fui-scrub" data-media-scrub data-accent="${isLive ? 'warn' : isVideo ? 'data' : 'ok'}" role="slider" tabindex="${isLive ? '-1' : '0'}" aria-label="Playback progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" ${isLive ? 'aria-disabled="true"' : ''}>
          <div class="moss-fui-scrub__ticks" aria-hidden="true"></div>
          <div class="moss-fui-scrub__fill" data-media-fill style="width: 0%"></div>
          <div class="moss-fui-scrub__head" data-media-head style="left: 0%"></div>
        </div>
        <div class="moss-fui-media-controls">
          <div class="moss-row moss-row--tight">
            <button class="fui-btn fui-btn--primary" type="button" data-media-play>${escapeHtml(t('hud.play'))}</button>
            <button class="moss-hud-ctrl" type="button" data-media-seek="-10" ${isLive ? 'disabled' : ''}>-10s</button>
            <button class="moss-hud-ctrl" type="button" data-media-seek="10" ${isLive ? 'disabled' : ''}>+10s</button>
            <button class="moss-hud-ctrl" type="button" data-media-rate ${isLive ? 'disabled' : ''}>1.0x</button>
            ${isVideo ? `<button class="moss-hud-ctrl" type="button" data-media-fs>${escapeHtml(t('strip.fullscreen'))}</button>` : `<button class="moss-hud-ctrl" type="button" data-media-fav aria-pressed="false" title="${escapeHtml(t('hud.fav_title'))}">${escapeHtml(t('hud.fav'))}</button><button class="moss-hud-ctrl" type="button" data-media-sleep title="${escapeHtml(t('hud.sleep_title'))}">${escapeHtml(t('hud.sleep_off'))}</button>${!card.local ? `<button class="moss-hud-ctrl" type="button" data-media-nav aria-expanded="false" title="${escapeHtml(t('hud.nav_browse_title'))}">${escapeHtml(t('hud.nav_browse'))}</button>` : ''}`}
          </div>
          <div class="moss-fui-vol-wrap">
            <button class="moss-hud-ctrl" type="button" data-media-mute aria-pressed="false">${escapeHtml(t('hud.vol'))}</button>
            <div class="moss-fui-vol" data-media-vol role="slider" tabindex="0" aria-label="Volume" aria-valuemin="0" aria-valuemax="100" aria-valuenow="100">
              <div class="moss-fui-vol__fill" data-media-vol-fill style="width: 100%"></div>
            </div>
          </div>
        </div>
        ${!isVideo && !card.local ? '<div class="moss-hud-nav-shelf" data-media-nav-shelf hidden></div>' : ''}`;

      mediaStage.append(el, deck);
      const coverEl = deck.querySelector('[data-media-cover]');
      coverEl?.addEventListener('error', () => { coverEl.hidden = true; });

      const playBtn = deck.querySelector('[data-media-play]');
      const miniPlayBtn = deck.querySelector('[data-media-mini-play]');
      const timeEl = deck.querySelector('[data-media-time]');
      const badgeEl = deck.querySelector('[data-media-badge]');
      const scrubEl = deck.querySelector('[data-media-scrub]');
      const fillEl = deck.querySelector('[data-media-fill]');
      const headEl = deck.querySelector('[data-media-head]');
      const rateBtn = deck.querySelector('[data-media-rate]');
      const favBtn = deck.querySelector('[data-media-fav]');
      const sleepBtn = deck.querySelector('[data-media-sleep]');
      const navBtn = deck.querySelector('[data-media-nav]');
      const navShelf = deck.querySelector('[data-media-nav-shelf]');
      const lyricsBox = deck.querySelector('[data-media-lyrics]');
      const lrcCurEl = deck.querySelector('[data-lrc-cur]');
      const lrcNxtEl = deck.querySelector('[data-lrc-nxt]');
      const muteBtn = deck.querySelector('[data-media-mute]');
      const volEl = deck.querySelector('[data-media-vol]');
      const volFillEl = deck.querySelector('[data-media-vol-fill]');
      const vizCanvas = deck.querySelector('[data-media-viz]');

      let lrcLines = [];
      let currentLrcLine = '';
      let currentLrcNext = '';
      let isFavorited = false;
      const trackTitle = selected.title || m.title || '';
      const trackArtist = selected.artist || selected.source_label || '';
      const pushTrackLyric = (active) => {
        if (isVideo) return;
        if (!active || el.paused || el.ended || !el.isConnected) {
          if (activeMediaEl === el || !activeMediaEl) emitLyricSync({ active: false });
          return;
        }
        const hasElDur = Number.isFinite(el.duration) && el.duration > 0;
        const dur = hasElDur ? el.duration : (!isLive && fallbackDur > 0 ? fallbackDur : 0);
        const cur = Number.isFinite(el.currentTime) ? el.currentTime : 0;
        const progress = isLive ? 1 : (dur > 0 ? Math.min(1, Math.max(0, cur / dur)) : 0);
        emitLyricSync({
          active: true,
          title: trackTitle,
          artist: trackArtist,
          line: currentLrcLine,
          nextLine: currentLrcNext,
          progress,
        });
      };
      const syncLyrics = (sec) => {
        if (!lyricsBox || !lrcLines.length) return;
        let idx = -1;
        for (let i = 0; i < lrcLines.length; i++) {
          if (lrcLines[i].time <= sec + 0.15) idx = i;
          else break;
        }
        if (idx < 0) idx = 0;
        currentLrcLine = lrcLines[idx]?.text || '';
        currentLrcNext = lrcLines[idx + 1]?.text || '';
        if (lrcCurEl) lrcCurEl.textContent = currentLrcLine;
        if (lrcNxtEl) lrcNxtEl.textContent = currentLrcNext;
        if (playing) pushTrackLyric(true);
      };

      if (!isVideo && selected.media_id && !card.local) {
        if (mediaAbort) mediaAbort.abort();
        mediaAbort = new AbortController();
        const { signal } = mediaAbort;
        if (!isLive) {
          const lrcQs = new URLSearchParams();
          if (selected.title) lrcQs.set('title', selected.title);
          if (selected.artist) lrcQs.set('artist', selected.artist);
          const lrcSuffix = lrcQs.toString() ? `?${lrcQs}` : '';
          fetch(`/api/media/${encodeURIComponent(selected.media_id)}/lyrics${lrcSuffix}`, { cache: 'no-store', signal })
            .then((r) => (r.ok ? r.json() : null))
            .then((d) => {
              if (d?.lines?.length && lyricsBox?.isConnected) {
                lrcLines = d.lines;
                lyricsBox.hidden = false;
                if (d.synced === false) {
                  currentLrcLine = lrcLines[0]?.text || '';
                  currentLrcNext = lrcLines[1]?.text || '';
                  if (lrcCurEl) lrcCurEl.textContent = currentLrcLine;
                  if (lrcNxtEl) lrcNxtEl.textContent = currentLrcNext;
                  if (playing) pushTrackLyric(true);
                } else {
                  syncLyrics(el.currentTime || 0);
                }
              }
            }).catch(() => {});
        }
        const isAdminRole = !document.body.dataset.authRole || document.body.dataset.authRole === 'CS';
        if (isAdminRole) {
          fetch('/api/music/prefs', { cache: 'no-store', signal })
            .then((r) => (r.ok ? r.json() : null))
            .then((d) => {
              if (!favBtn?.isConnected || !d) return;
              isFavorited = Array.isArray(d.favorite_ids) && d.favorite_ids.includes(selected.media_id);
              favBtn.setAttribute('aria-pressed', String(isFavorited));
              favBtn.textContent = t(isFavorited ? 'hud.faved' : 'hud.fav');
              if (isFavorited) favBtn.dataset.active = 'true';
            }).catch(() => {});
        }
      }

      favBtn?.addEventListener('click', async () => {
        if (!selected.media_id) return;
        if (document.body.dataset.authRole && document.body.dataset.authRole !== 'CS') return;
        const nextStatus = isFavorited ? 'clear' : 'favorite';
        try {
          const resp = await fetch('/api/music/prefs', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              media_id: selected.media_id, status: nextStatus,
              title: selected.title || '', artist: selected.artist || '',
            }),
          });
          if (resp.ok) {
            isFavorited = nextStatus === 'favorite';
            favBtn.setAttribute('aria-pressed', String(isFavorited));
            favBtn.textContent = t(isFavorited ? 'hud.faved' : 'hud.fav');
            if (isFavorited) favBtn.dataset.active = 'true';
            else delete favBtn.dataset.active;
          }
        } catch { /* ignore */ }
      });

      const SLEEP_STEPS = [0, 15, 30, 60];
      sleepBtn?.addEventListener('click', () => {
        const curRem = sleepTimerEnd ? Math.ceil((sleepTimerEnd - Date.now()) / 60000) : 0;
        const nextIdx = SLEEP_STEPS.findIndex((min) => min > curRem);
        const nextMin = nextIdx >= 0 ? SLEEP_STEPS[nextIdx] : 0;
        onManualSleepTimer?.(nextMin);
        armSleepTimer(nextMin);
      });

      let navMode = 'playlists';
      async function loadNavBrowse(kindArg, itemId = '') {
        if (!navShelf) return;
        if (document.body.dataset.authRole && document.body.dataset.authRole !== 'CS') {
          navShelf.innerHTML = `<p class="moss-hud-nav-empty">${escapeHtml(t('hud.nav_empty'))}</p>`;
          return;
        }
        navShelf.innerHTML = `<p class="moss-hud-nav-empty">${escapeHtml(t('hud.nav_loading'))}</p>`;
        try {
          const qs = new URLSearchParams({ kind: kindArg, ...(itemId ? { id: itemId } : {}) });
          const resp = await fetch(`/api/online-music/browse?${qs}`, { cache: 'no-store' });
          const data = await resp.json().catch(() => null);
          if (!resp.ok || !data) {
            navShelf.innerHTML = `<p class="moss-hud-nav-empty">${escapeHtml(data?.error || t('hud.nav_empty'))}</p>`;
            return;
          }
          if (Array.isArray(data.tracks)) {
            if (!data.tracks.length) {
              navShelf.innerHTML = `<p class="moss-hud-nav-empty">${escapeHtml(t('hud.nav_empty'))}</p>`;
              return;
            }
            card.customMedia = {
              ...m,
              title: data.name || m.title,
              items: data.tracks,
              selected: data.tracks[0],
              autoplay: true,
              playback: null,
              online: true,
            };
            onRenderOpenCards?.({ autoplayKey: card.key });
            return;
          }
          const rows = data.items || [];
          navShelf.innerHTML = `
            <div class="moss-hud-nav-tabs">
              <button class="moss-hud-ctrl" type="button" data-nav-tab="playlists" data-active="${String(kindArg === 'playlists')}">${escapeHtml(t('hud.nav_playlists'))}</button>
              <button class="moss-hud-ctrl" type="button" data-nav-tab="albums" data-active="${String(kindArg === 'albums')}">${escapeHtml(t('hud.nav_albums'))}</button>
            </div>
            ${rows.length ? '' : `<p class="moss-hud-nav-empty">${escapeHtml(t('hud.nav_empty'))}</p>`}`;
          for (const tabBtn of navShelf.querySelectorAll('[data-nav-tab]')) {
            tabBtn.addEventListener('click', () => {
              navMode = tabBtn.dataset.navTab || 'playlists';
              void loadNavBrowse(navMode);
            });
          }
          for (const entry of rows) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'moss-hud-track';
            const sub = entry.artist ? ` · ${entry.artist}` : '';
            btn.innerHTML = `<span class="fui-num">${kindArg === 'playlists' ? 'PL' : 'AL'}</span><span class="moss-hud-track__name">${escapeHtml(entry.name)}${escapeHtml(sub)}</span><span class="fui-num moss-hud-track__kind">${escapeHtml(t('hud.nav_tracks', { n: entry.song_count || 0 }))}</span>`;
            btn.addEventListener('click', () => {
              void loadNavBrowse(kindArg === 'playlists' ? 'playlist' : 'album', entry.id);
            });
            navShelf.append(btn);
          }
        } catch {
          navShelf.innerHTML = `<p class="moss-hud-nav-empty">${escapeHtml(t('hud.nav_empty'))}</p>`;
        }
      }
      navBtn?.addEventListener('click', () => {
        if (!navShelf) return;
        const willOpen = navShelf.hidden;
        navShelf.hidden = !willOpen;
        navBtn.setAttribute('aria-expanded', String(willOpen));
        if (willOpen) navBtn.dataset.active = 'true';
        else delete navBtn.dataset.active;
        if (willOpen) void loadNavBrowse(navMode);
      });

      const RATES = [1, 1.25, 1.5, 2, 0.75];
      let rateIdx = 0;
      const trackHist = new Float32Array(192);
      const trackOrbit = createOrbit(24);
      const idleBands = new Float32Array(20);
      let lastVizTs = performance.now();

      const paintIdleViz = () => {
        if (!vizCanvas?.isConnected) return;
        drawPlayerViz(vizCanvas, idleBands, trackHist, trackOrbit, { playing: false, dt: 0 });
      };
      repaintIdlePlayer = () => {
        if (el.paused || el.ended) paintIdleViz();
      };
      requestAnimationFrame(paintIdleViz); // fui-lint-ignore: R15 one-shot initial canvas paint after DOM attach

      const fallbackDur = Number(selected.duration_s || selected.duration_sec || 0);
      const syncProgress = () => {
        const hasElDur = Number.isFinite(el.duration) && el.duration > 0;
        const dur = hasElDur ? el.duration : (!isLive && fallbackDur > 0 ? fallbackDur : 0);
        const isLiveStream = isLive || (!dur && !Number.isFinite(el.duration) && el.readyState >= 1);
        const cur = Number.isFinite(el.currentTime) ? el.currentTime : 0;
        const pct = isLiveStream ? 100 : (dur > 0 ? Math.min(100, Math.max(0, (cur / dur) * 100)) : 0);
        if (fillEl) fillEl.style.width = `${pct.toFixed(2)}%`;
        if (headEl) headEl.style.left = isLiveStream ? '100%' : `${pct.toFixed(2)}%`;
        if (scrubEl) scrubEl.setAttribute('aria-valuenow', String(Math.round(pct)));
        if (timeEl) timeEl.textContent = isLiveStream ? `LIVE · ${formatMmSs(cur)}` : `${formatMmSs(cur)} / ${dur > 0 ? formatMmSs(dur) : '--:--'}`;
      };

      const syncVolume = () => {
        const v = el.muted ? 0 : Math.round(el.volume * 100);
        if (volFillEl) volFillEl.style.width = `${v}%`;
        if (volEl) volEl.setAttribute('aria-valuenow', String(v));
        if (muteBtn) {
          muteBtn.setAttribute('aria-pressed', String(el.muted || v === 0));
          muteBtn.textContent = t(el.muted || v === 0 ? 'hud.muted' : 'hud.vol');
        }
      };

      const paintLiveViz = ({ freq, time, sampleRate }) => {
        if (!vizCanvas || !deck.isConnected) return;
        const now = performance.now();
        const dt = Math.min(0.05, Math.max(0.008, (now - lastVizTs) / 1000));
        lastVizTs = now;
        const bands = toBands(freq, sampleRate, 20);
        const energy = Math.sqrt(time.reduce((total, sample) => total + sample * sample, 0) / time.length);
        pushEnvelope(trackHist, Math.min(1, energy * 3));
        drawPlayerViz(vizCanvas, bands, trackHist, trackOrbit, { playing: true, dt });
      };

      el.addEventListener('loadedmetadata', syncProgress);
      el.addEventListener('durationchange', syncProgress);
      el.addEventListener('timeupdate', () => {
        if (hasClip && !el.paused && el.currentTime >= clipEnd) el.pause();
        syncProgress();
        if (lrcLines.length) syncLyrics(el.currentTime);
        if (playing) pushTrackLyric(true);
      });
      el.addEventListener('volumechange', syncVolume);
      el.addEventListener('play', () => {
        clearSleepFade();
        delete el.dataset.mossStopped;
        pausedByUser = false;
        activeMediaEl = el;
        if (hasClip && (el.currentTime < clipStart || el.currentTime >= clipEnd)) el.currentTime = clipStart;
        if (new URL(mediaSrc, location.href).origin === location.origin) stage?.attachMediaElement?.(el, paintLiveViz);
      });
      el.addEventListener('playing', (event) => {
        if (playing || el.paused || !el.isConnected) return;
        playing = true;
        failureReported = false;
        if (playBtn) playBtn.textContent = t('hud.pause');
        if (miniPlayBtn) miniPlayBtn.textContent = t('hud.pause');
        if (badgeEl) { badgeEl.dataset.state = 'ok'; badgeEl.classList.add('fui-badge--solid'); }
        playId = safeUuid();
        const micros = Math.round((performance.timeOrigin + event.timeStamp) * 1000);
        lastStartedAtUs = Math.max(micros, lastStartedAtUs + 1);
        Promise.resolve(reportPlayback('started', { started_at_us: lastStartedAtUs })).catch(() => {});
        if (!scrobbledStart) {
          scrobbledStart = true;
          pingScrobble(false);
        }
        window.dispatchEvent(new CustomEvent('moss-media-start', { detail: { turnId: card.turn?.id, title: selected.title, element: el } }));
        pushTrackLyric(true);
      });
      const onStop = () => {
        playing = false;
        if (!el.error) pausedByUser = true;
        if (playBtn) playBtn.textContent = t('hud.play');
        if (miniPlayBtn) miniPlayBtn.textContent = t('hud.play');
        if (badgeEl) { badgeEl.dataset.state = isVideo ? 'data' : 'ok'; badgeEl.classList.remove('fui-badge--solid'); }
        if (activeMediaEl === el) stage?.stopMediaTap?.();
        pushTrackLyric(false);
        paintIdleViz();
      };
      el.addEventListener('pause', onStop);
      el.addEventListener('ended', () => {
        if (!scrobbledDone) {
          scrobbledDone = true;
          pingScrobble(true);
        }
        playId = null;
        onStop();
      });

      function reportFailure() {
        if (!identity || !el.isConnected || failureReported) return;
        failureReported = true;
        const latestState = getLatestState?.();
        const mayRecover = latestState?.turns?.at(-1)?.id === identity.turn_id && m.autoplay && !m.recovered_from;
        const resume = mayRecover && latestState.media_resume && !pausedByUser && el.error?.code === 2 &&
          playId && el.played.length && el.currentTime >= 0.05;
        const recover = Boolean(resume || (mayRecover && !playId && m.retry_track_source));
        const ticket = recover ? identity : null;
        if (ticket) onRecoveringTrack?.(ticket);
        Promise.resolve(reportPlayback('failed', { ...(recover ? { recover: true } : {}),
          ...(resume ? { position_s: el.currentTime } : {}) })).catch(() => {}).finally(() => {
          if (ticket) onClearRecoveringTrack?.(ticket);
        });
      }

      const play = () => el.play().catch((error) => {
        if (!el.isConnected || error.name === 'AbortError') return;
        if (error.name === 'NotAllowedError') {
          Promise.resolve(reportPlayback('blocked')).catch(() => {});
        } else reportFailure();
      });
      el.addEventListener('error', () => {
        if (el.error?.code !== 1) {
          if (badgeEl) {
            badgeEl.dataset.state = 'crit';
            badgeEl.textContent = 'ERR';
          }
          reportFailure();
        }
      });

      const togglePlay = () => {
        if (!identity && !card.local) { onSelectQueueItem?.(card, selected, selIdx + 1); return; }
        if (el.paused || el.ended) play();
        else el.pause();
      };
      playBtn?.addEventListener('click', togglePlay);
      miniPlayBtn?.addEventListener('click', togglePlay);
      deck.querySelector('[data-media-mini-prev]')?.addEventListener('click', () => {
        const prev = items[selIdx - 1];
        if (prev) onSelectQueueItem?.(card, prev, selIdx);
      });
      deck.querySelector('[data-media-mini-next]')?.addEventListener('click', () => {
        const next = items[selIdx + 1];
        if (next) onSelectQueueItem?.(card, next, selIdx + 2);
      });
      if (isVideo) el.addEventListener('click', togglePlay);

      for (const sb of deck.querySelectorAll('[data-media-seek]')) {
        sb.addEventListener('click', () => {
          const dur = Number.isFinite(el.duration) ? el.duration : 0;
          el.currentTime = Math.min(dur || el.currentTime + 10, Math.max(0, el.currentTime + Number(sb.dataset.mediaSeek)));
          syncProgress();
        });
      }

      rateBtn?.addEventListener('click', () => {
        rateIdx = (rateIdx + 1) % RATES.length;
        el.playbackRate = RATES[rateIdx];
        rateBtn.textContent = `${RATES[rateIdx]}x`;
      });

      deck.querySelector('[data-media-fs]')?.addEventListener('click', () => {
        el.requestFullscreen?.().catch(() => {});
      });

      muteBtn?.addEventListener('click', () => {
        el.muted = !el.muted;
        syncVolume();
      });

      // Click & drag FUI scrub bar
      const bindRail = (railEl, onFraction) => {
        if (!railEl) return;
        let dragging = false;
        const apply = (ev) => {
          const rect = railEl.getBoundingClientRect();
          if (rect.width <= 0) return;
          const frac = Math.min(1, Math.max(0, (ev.clientX - rect.left) / rect.width));
          onFraction(frac);
        };
        railEl.addEventListener('pointerdown', (ev) => {
          dragging = true;
          railEl.setPointerCapture?.(ev.pointerId);
          apply(ev);
        });
        railEl.addEventListener('pointermove', (ev) => { if (dragging) apply(ev); });
        railEl.addEventListener('pointerup', () => { dragging = false; });
        railEl.addEventListener('pointercancel', () => { dragging = false; });
        railEl.addEventListener('keydown', (event) => {
          const position = Number(railEl.getAttribute('aria-valuenow')) / 100;
          const values = { Home: 0, End: 1, ArrowLeft: position - 0.05, ArrowDown: position - 0.05,
            ArrowRight: position + 0.05, ArrowUp: position + 0.05 };
          if (!(event.key in values)) return;
          event.preventDefault();
          onFraction(Math.max(0, Math.min(1, values[event.key])));
        });
      };

      bindRail(scrubEl, (frac) => {
        if (!isLive && Number.isFinite(el.duration) && el.duration > 0) {
          el.currentTime = frac * el.duration;
          syncProgress();
        }
      });
      bindRail(volEl, (frac) => {
        el.muted = false;
        el.volume = frac;
        syncVolume();
      });

      syncProgress();
      syncVolume();
      updateSleepButtons(deck);
      activeMediaEl = el;
      activeMediaIdentity = identity;
      const key = identity ? JSON.stringify([identity.chat_id, identity.turn_id, identity.media_id, clip?.command_id]) : '';
      if (autoplay && key && m.autoplay && !attemptedPlay.has(key)) {
        attemptedPlay.add(key);
        queueMicrotask(() => { if (el.isConnected) play(); });
      }
    } else if (selected) {
      // Simulated interactive audio/video HUD deck using the exact 3-mode FUI waveform canvas
      const dur = selected.duration_sec || selected.duration_s || 228;
      const pct = Math.min(1, simAudioPos / dur);
      const miniSkip = items.length > 1;
      mediaStage.innerHTML = `
        <div class="moss-hud-media-deck">
          <div class="moss-hud-media-meta">
            <span class="fui-badge" data-state="${kind === 'video' ? 'data' : 'ok'}">${escapeHtml(kind.toUpperCase())}</span>
            <span class="moss-hud-media-artist">${escapeHtml(selected.artist || '550W MEDIA ARCHIVE')}</span>
            <span class="fui-num" data-sim-time>${formatMmSs(simAudioPos)} / ${formatMmSs(dur)}</span>
            <div class="moss-hud-media-mini-nav">
              ${miniSkip ? `<button class="moss-hud-ctrl moss-hud-media-mini-btn" type="button" data-media-mini-prev aria-label="${escapeHtml(t('hud.prev'))}" ${selIdx <= 0 ? 'disabled' : ''}>‹</button>` : ''}
              <button class="moss-hud-ctrl moss-hud-media-mini-play" type="button" data-sim-mini-play>${escapeHtml(t('hud.play'))}</button>
              ${miniSkip ? `<button class="moss-hud-ctrl moss-hud-media-mini-btn" type="button" data-media-mini-next aria-label="${escapeHtml(t('hud.next'))}" ${selIdx < 0 || selIdx >= items.length - 1 ? 'disabled' : ''}>›</button>` : ''}
            </div>
          </div>
          <canvas class="moss-hud-audio-viz" data-sim-viz role="img" aria-label="音频波形监测"></canvas>
          <div class="fui-gauge moss-seek-bar" data-sim-bar data-state="${kind === 'video' ? 'data' : 'ok'}" style="--segments: 24; --fui-value: ${pct.toFixed(3)}" role="meter" aria-label="Playback progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(pct * 100)}"></div>
          <div class="moss-hud-media-transport">
            <button class="fui-btn" type="button" data-media-prev ${selIdx <= 0 ? 'disabled' : ''}>${escapeHtml(t('hud.prev'))}</button>
            <button class="fui-btn fui-btn--primary" type="button" data-sim-play>${escapeHtml(t('hud.play'))}</button>
            <button class="fui-btn" type="button" data-media-next ${selIdx < 0 || selIdx >= items.length - 1 ? 'disabled' : ''}>${escapeHtml(t('hud.next'))}</button>
          </div>
        </div>`;

      const playBtn = mediaStage.querySelector('[data-sim-play]');
      const simMiniPlayBtn = mediaStage.querySelector('[data-sim-mini-play]');
      const timeEl = mediaStage.querySelector('[data-sim-time]');
      const barEl = mediaStage.querySelector('[data-sim-bar]');
      const simViz = mediaStage.querySelector('[data-sim-viz]');
      const simBands = new Float32Array(20);
      repaintIdlePlayer = () => {
        if (simViz?.isConnected && !simAudioPlaying) {
          drawPlayerViz(simViz, simBands, simAudioHist, simAudioOrbit, { playing: false, dt: 0 });
        }
      };
      requestAnimationFrame(repaintIdlePlayer); // fui-lint-ignore: R15 one-shot initial canvas paint

      barEl?.addEventListener('click', (ev) => {
        const rect = barEl.getBoundingClientRect();
        const frac = Math.min(1, Math.max(0, (ev.clientX - rect.left) / rect.width));
        simAudioPos = Math.round(frac * dur);
        barEl.style.setProperty('--fui-value', frac.toFixed(3));
        if (timeEl) timeEl.textContent = `${formatMmSs(simAudioPos)} / ${formatMmSs(dur)}`;
      });

      const toggleSimPlay = () => {
        if (simAudioPlaying) {
          stopSimAudio();
          if (playBtn) playBtn.textContent = t('hud.play');
          if (simMiniPlayBtn) simMiniPlayBtn.textContent = t('hud.play');
          drawPlayerViz(simViz, simBands, simAudioHist, simAudioOrbit, { playing: false, dt: 0 });
        } else {
          if (playBtn) playBtn.textContent = t('hud.pause');
          if (simMiniPlayBtn) simMiniPlayBtn.textContent = t('hud.pause');
          startSimAudio(selected, (pos, total, freq) => {
            if (timeEl) timeEl.textContent = `${formatMmSs(pos)} / ${formatMmSs(total)}`;
            if (barEl) barEl.style.setProperty('--fui-value', Math.min(1, pos / total).toFixed(3));
            if (kind !== 'video') {
              emitLyricSync({
                active: true,
                title: selected.title || m.title || '',
                artist: selected.artist || '550W MEDIA ARCHIVE',
                line: '',
                nextLine: '',
                progress: total > 0 ? pos / total : 0,
              });
            }
            let acc = 0;
            for (let i = 0; i < simBands.length; i++) {
              simBands[i] = Math.min(1, (freq[i * 3 + 2] || 40) / 255);
              acc += simBands[i];
            }
            pushEnvelope(simAudioHist, Math.min(1, (acc / simBands.length) * 1.4));
            drawPlayerViz(simViz, simBands, simAudioHist, simAudioOrbit, { playing: true, dt: 0.032 });
          });
        }
      };
      playBtn?.addEventListener('click', toggleSimPlay);
      simMiniPlayBtn?.addEventListener('click', toggleSimPlay);
      for (const btn of mediaStage.querySelectorAll('[data-media-prev], [data-media-mini-prev]')) {
        btn.addEventListener('click', () => {
          const prev = items[selIdx - 1];
          if (prev) onSelectQueueItem?.(card, prev, selIdx);
        });
      }
      for (const btn of mediaStage.querySelectorAll('[data-media-next], [data-media-mini-next]')) {
        btn.addEventListener('click', () => {
          const next = items[selIdx + 1];
          if (next) onSelectQueueItem?.(card, next, selIdx + 2);
        });
      }
    }

    body.append(mediaStage);

    if (items.length) {
      const list = document.createElement('div');
      list.className = 'moss-hud-tracklist';
      items.forEach((item, i) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'moss-hud-track';
        btn.setAttribute('aria-current', String(i === selIdx));
        const artist = item.artist ? ` · ${item.artist}` : '';
        const tag = item.live ? 'LIVE' : item.source_kind === 'online' ? String(item.provider || 'ONLINE').toUpperCase() : String(item.kind || 'AUDIO').toUpperCase();
        btn.innerHTML = `<span class="fui-num">${String(i + 1).padStart(2, '0')}</span><span class="moss-hud-track__name">${escapeHtml(item.title || item.filename || item.media_id)}${escapeHtml(artist)}</span><span class="fui-num moss-hud-track__kind">${escapeHtml(tag)}</span>`;
        btn.addEventListener('click', () => {
          onSelectQueueItem?.(card, item, i + 1);
        });
        list.append(btn);
      });
      body.append(list);
    }
  }

  return {
    populateMediaCard,
    releasePlayer,
    repaintIdle() {
      repaintIdlePlayer?.();
    },
    hasActiveElement: () => Boolean(activeMediaEl),
    clearAttemptedPlay(needle) {
      if (!needle) return;
      for (const k of [...attemptedPlay]) {
        if (k.includes(needle)) attemptedPlay.delete(k);
      }
    },
    player(chatId) {
      const target = activeMediaIdentity;
      const node = activeMediaEl;
      if (!node?.isConnected || !target || target.chat_id !== chatId) return { snapshot: { state: 'idle' } };
      const state = node.error ? 'failed' : node.ended ? 'ended' : node.paused
        ? (node.dataset.mossStopped ? 'stopped' : 'paused')
        : node.readyState < HTMLMediaElement.HAVE_FUTURE_DATA ? 'buffering' : 'playing';
      return { node, snapshot: { state, turn_id: target.turn_id, media_id: target.media_id } };
    },
    hasPlayingMedia: () => Boolean(simAudioPlaying || (activeMediaEl && !activeMediaEl.paused && !activeMediaEl.ended)),
    getMediaElements: () => (activeMediaEl?.isConnected ? [activeMediaEl] : []),
    pauseMedia() {
      onClearRecoveringTrack?.();
      stopSimAudio();
      if (activeMediaEl && !activeMediaEl.paused) activeMediaEl.pause();
    },
    seekActiveMedia(deltaSec = 10) {
      if (activeMediaEl && activeMediaEl.isConnected && Number.isFinite(activeMediaEl.duration)) {
        activeMediaEl.currentTime = Math.min(activeMediaEl.duration, Math.max(0, activeMediaEl.currentTime + deltaSec));
        return true;
      }
      return false;
    },
    pauseActiveMedia(mountedCards, openKeys) {
      if (activeMediaEl && activeMediaEl.isConnected && !activeMediaEl.paused) {
        activeMediaEl.pause();
        return true;
      }
      for (const [key, mounted] of mountedCards.entries()) {
        if (mounted.type === 'media' && openKeys.has(key)) {
          const media = mounted.el?.querySelector('audio, video');
          if (media && !media.paused) { media.pause(); return true; }
        }
      }
      return false;
    },
    setSleepTimer(minutes) {
      armSleepTimer(minutes);
    },
    setChannelAudioStyle(style) {
      channelAudioStyle = ['fui', 'bars', 'orbit'].includes(style) ? style : 'bars';
      repaintIdlePlayer?.();
    },
  };
}
