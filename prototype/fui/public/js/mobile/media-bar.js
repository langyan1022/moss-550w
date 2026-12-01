/**
 * MOSS 550W Mobile Media Bar Sub-Controller:
 *  - Audio playback / pause / seek / speed (1x..2x) / prev & next raw-index track switch
 *  - Sleep timer (15 / 30 / 60m) + tactical-mode derived sleep timer auto-arm / reset
 *  - LRC synced lyrics fetching & line tracking
 *  - AudioContext frequency spectrum Canvas rendering (bounded rAF loop)
 *  - Audio queue rendering & Navidrome scrobbling
 *
 * Factory-injected DOM & callbacks — zero direct DOM ID lookups.
 */

const MOBILE_SLEEP_STEPS = [0, 15, 30, 60];
const MOBILE_SPEEDS = [1, 1.25, 1.5, 2];

function formatSec(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

export function createMobileMediaBar({
  mediaBar,
  mediaCover,
  mediaBadge,
  mediaTitle,
  mediaArtist,
  mediaPrev,
  mediaToggle,
  mediaNext,
  mediaSleep,
  mediaSpeed,
  mediaSeek,
  mediaTime,
  mediaLrc,
  mediaQueue,
  audioEl,
  vizCanvas,
  getChatId,
  getIsAdmin,
  postJson,
  onRenderState,
}) {
  let vizCtx = null;
  let vizAnalyser = null;
  let vizSource = null;
  let vizFreq = null;
  let vizRaf = 0;
  const vizPeaks = new Float32Array(28);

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
  let modeArmedSleep = false;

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
    if (!audioEl) return;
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
    if (vizRaf || !audioEl) return;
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

  function syncMobileSleepBtn() {
    if (!mediaSleep) return;
    const rem = mobileSleepEnd ? Math.max(0, Math.ceil((mobileSleepEnd - Date.now()) / 60000)) : 0;
    mediaSleep.textContent = rem > 0 ? `⏱ ${rem}m` : '⏱';
    if (rem > 0) mediaSleep.dataset.active = 'true';
    else delete mediaSleep.dataset.active;
  }

  function armSleep(minutes) {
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
        if (audioEl && !audioEl.paused) audioEl.pause();
      }
      syncMobileSleepBtn();
    }, 5000);
  }

  function applyModeSleep(sleepMin) {
    const min = Number(sleepMin || 0);
    if (min > 0) {
      modeArmedSleep = true;
      armSleep(min);
    } else if (modeArmedSleep) {
      modeArmedSleep = false;
      armSleep(0);
    }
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
    if (mediaLrc) {
      mediaLrc.hidden = true;
      mediaLrc.textContent = '';
    }
    if (!sel?.media_id || sel.live) return;
    mobileLrcAbort = new AbortController();
    const qs = new URLSearchParams();
    if (sel.title) qs.set('title', sel.title);
    if (sel.artist) qs.set('artist', sel.artist);
    fetch(`/api/media/${encodeURIComponent(sel.media_id)}/lyrics?${qs}`, { cache: 'no-store', signal: mobileLrcAbort.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (d?.lines?.length && sel.media_id === activeMediaId && mediaLrc) {
          mobileLrcLines = d.lines;
          mediaLrc.hidden = false;
          mediaLrc.textContent = d.lines[0]?.text || '';
          if (d.synced !== false) syncMobileLrc(audioEl?.currentTime || 0);
        }
      }).catch(() => {});
  }

  async function selectMobileTrack(item, index) {
    if (!item?.media_id) return;
    const chatId = getChatId?.() || '';
    if (mobileMediaTurnId && chatId) {
      const res = await postJson('/api/media-select', { chat_id: chatId, turn_id: mobileMediaTurnId, media_id: item.media_id, index });
      if (res && Array.isArray(res.turns)) onRenderState?.(res);
    }
    ensureAudioTap();
    audioEl?.play().catch(() => {});
  }

  function renderMobileQueue(sel) {
    const audioItems = mobileMediaItems.filter((it) => it && it.kind !== 'video');
    if (audioItems.length <= 1) {
      if (mediaQueue) {
        mediaQueue.hidden = true;
        mediaQueue.replaceChildren();
      }
      if (mediaPrev) mediaPrev.disabled = true;
      if (mediaNext) mediaNext.disabled = true;
      return;
    }
    const curIdx = audioItems.findIndex((it) => it.media_id === sel.media_id);
    if (mediaPrev) mediaPrev.disabled = curIdx <= 0;
    if (mediaNext) mediaNext.disabled = curIdx < 0 || curIdx >= audioItems.length - 1;
    if (!mediaQueue) return;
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

  function sync(turns) {
    if (!mediaBar || !audioEl) return;
    const mTurn = [...(turns || [])].reverse().find((t) => t.media?.selected?.media_id);
    const sel = mTurn?.media?.selected;
    if (!sel || sel.kind !== 'audio') {
      if (!mediaBar.hidden || activeMediaId) {
        audioEl.pause();
        audioEl.removeAttribute('src');
        try { audioEl.load(); } catch { /* ignore */ }
        if (mobileLrcAbort) { mobileLrcAbort.abort(); mobileLrcAbort = null; }
        activeMediaId = '';
        activeMediaProvider = '';
        mobileMediaItems = [];
        mobileMediaTurnId = '';
        mobileLrcLines = [];
        if (mediaLrc) mediaLrc.hidden = true;
        if (mediaCover) mediaCover.hidden = true;
        if (mediaQueue) mediaQueue.hidden = true;
        if (mediaSeek) { mediaSeek.value = '0'; mediaSeek.disabled = true; }
        if (mediaTime) mediaTime.textContent = '00:00 / 00:00';
        if (mediaToggle) mediaToggle.textContent = '播放';
        stopVizLoop();
      }
      mediaBar.hidden = true;
      return;
    }
    mediaBar.hidden = false;
    mobileMediaTurnId = mTurn.id || '';
    mobileMediaItems = Array.isArray(mTurn.media?.items) ? mTurn.media.items : [sel];
    if (mediaBadge) {
      mediaBadge.textContent = sel.live ? 'LIVE' : sel.source_kind === 'online' ? String(sel.provider || 'ONL').slice(0, 4).toUpperCase() : 'AUD';
    }
    if (mediaTitle) mediaTitle.textContent = sel.title || sel.media_id;
    if (mediaArtist) {
      mediaArtist.textContent = sel.source_label ? `${sel.artist ? `${sel.artist} · ` : ''}${sel.source_label}` : (sel.artist || '550W MEDIA');
    }
    if (mediaCover) {
      if (sel.cover_url && String(sel.cover_url).startsWith('/')) {
        if (mediaCover.getAttribute('src') !== sel.cover_url) {
          mediaCover.src = sel.cover_url;
          mediaCover.hidden = false;
        }
      } else {
        mediaCover.hidden = true;
      }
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
      if (mediaToggle) mediaToggle.textContent = '播放';
      stopVizLoop();
      loadMobileLyrics(sel);
    } else if (audioEl.paused) {
      drawMobileViz(false);
    }
  }

  mediaToggle?.addEventListener('click', () => {
    if (!audioEl) return;
    if (audioEl.paused) {
      ensureAudioTap();
      audioEl.play().then(() => { if (mediaToggle) mediaToggle.textContent = '暂停'; startVizLoop(); }).catch(() => {});
    } else {
      audioEl.pause();
      if (mediaToggle) mediaToggle.textContent = '播放';
      stopVizLoop();
    }
  });
  mediaCover?.addEventListener('error', () => { mediaCover.hidden = true; });
  mediaPrev?.addEventListener('click', () => {
    const audioItems = mobileMediaItems.filter((it) => it && it.kind !== 'video');
    const cur = audioItems.findIndex((it) => it.media_id === activeMediaId);
    if (cur > 0) {
      const prevItem = audioItems[cur - 1];
      const rawIdx = mobileMediaItems.indexOf(prevItem);
      void selectMobileTrack(prevItem, rawIdx >= 0 ? rawIdx + 1 : cur);
    }
  });
  mediaNext?.addEventListener('click', () => {
    const audioItems = mobileMediaItems.filter((it) => it && it.kind !== 'video');
    const cur = audioItems.findIndex((it) => it.media_id === activeMediaId);
    if (cur >= 0 && cur + 1 < audioItems.length) {
      const nextItem = audioItems[cur + 1];
      const rawIdx = mobileMediaItems.indexOf(nextItem);
      void selectMobileTrack(nextItem, rawIdx >= 0 ? rawIdx + 1 : cur + 2);
    }
  });
  mediaSleep?.addEventListener('click', () => {
    const curRem = mobileSleepEnd ? Math.ceil((mobileSleepEnd - Date.now()) / 60000) : 0;
    const nextIdx = MOBILE_SLEEP_STEPS.findIndex((m) => m > curRem);
    armSleep(nextIdx >= 0 ? MOBILE_SLEEP_STEPS[nextIdx] : 0);
  });
  mediaSpeed?.addEventListener('click', () => {
    if (!audioEl) return;
    const cur = audioEl.playbackRate || 1;
    const idx = MOBILE_SPEEDS.findIndex((s) => Math.abs(s - cur) < 0.05);
    const next = MOBILE_SPEEDS[(idx + 1) % MOBILE_SPEEDS.length];
    audioEl.playbackRate = next;
    mediaSpeed.textContent = `${next}x`;
  });
  mediaSeek?.addEventListener('pointerdown', () => { seekingMedia = true; });
  mediaSeek?.addEventListener('input', () => {
    if (!audioEl || !Number.isFinite(audioEl.duration) || audioEl.duration <= 0) return;
    const target = (Number(mediaSeek.value) / 1000) * audioEl.duration;
    if (mediaTime) mediaTime.textContent = `${formatSec(target)} / ${formatSec(audioEl.duration)}`;
  });
  mediaSeek?.addEventListener('change', () => {
    seekingMedia = false;
    if (audioEl && Number.isFinite(audioEl.duration) && audioEl.duration > 0) {
      audioEl.currentTime = (Number(mediaSeek.value) / 1000) * audioEl.duration;
    }
  });
  audioEl?.addEventListener('timeupdate', () => {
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
  audioEl?.addEventListener('play', () => {
    if (mediaToggle) mediaToggle.textContent = '暂停';
    startVizLoop();
    if (getIsAdmin?.() && activeMediaProvider === 'navidrome' && activeMediaId && !mobileScrobbledStart) {
      mobileScrobbledStart = true;
      fetch('/api/online-music/scrobble', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ media_id: activeMediaId, submission: false }),
      }).catch(() => {});
    }
  });
  audioEl?.addEventListener('pause', () => {
    if (mediaToggle) mediaToggle.textContent = '播放';
    stopVizLoop();
  });
  audioEl?.addEventListener('ended', () => {
    if (mediaToggle) mediaToggle.textContent = '播放';
    stopVizLoop();
    if (getIsAdmin?.() && activeMediaProvider === 'navidrome' && activeMediaId && !mobileScrobbledDone) {
      mobileScrobbledDone = true;
      fetch('/api/online-music/scrobble', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ media_id: activeMediaId, submission: true }),
      }).catch(() => {});
    }
  });

  function onVisibilityChange() {
    if (!document.hidden && audioEl && !audioEl.paused && !audioEl.ended) startVizLoop();
  }

  function teardown() {
    clearInterval(mobileSleepTick);
    mobileSleepTick = 0;
    if (mobileLrcAbort) { mobileLrcAbort.abort(); mobileLrcAbort = null; }
    stopVizLoop();
  }

  return {
    sync,
    armSleep,
    applyModeSleep,
    onVisibilityChange,
    teardown,
  };
}
