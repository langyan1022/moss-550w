/**
 * MOSS 550W Voice Backend, Smart-Turn Probe & 18-Tag Emotion Audition Panel.
 * Pure factory-injected DOM references & callbacks — zero bare DOM queries.
 */
import { escapeHtml } from './hud/utils.js';
import { getLocale, t } from './i18n.js';
import { applySinkIdToTarget } from './mic-selector.js';

export function createSettingsVoicePanel({
  dom, requestApi, feedback, canAccess, isLiveBackend, isDialogOpen, onPreviewEmotion,
}) {
  const {
    vbCard, vbRefresh, vbActiveBadge, vbRealtimeBadge, vbSmartTurnBadge, vbRouting, vbList,
    vbForm, vbFields, vbSelect, vbUrl, vbProbeBtn, vbProbeResult, vbFeedback,
    emoCard, emoCountEl, emoPaletteEl, emoPreviewEl, emoAuditionBtn,
  } = dom || {};

  let vbData = null, vbLoading = false, vbSaving = false, vbProbing = false;
  let vbLoaded = false, vbDirty = false, lastProbeResult = null;
  let routingData = null, routingRequest = null;
  let emoItems = [], emoSelectedId = '', emoLoading = false, emoLoaded = false, emoErrorMsg = '';
  let auditionState = 'idle', auditionSeq = 0, auditionAbort = null, auditionAudio = null, auditionAudioUrl = '';

  function syncAuditionButton() {
    if (!emoAuditionBtn) return;
    const playing = auditionState === 'playing', fetching = auditionState === 'fetching';
    emoAuditionBtn.disabled = !isLiveBackend?.() || fetching || emoLoading;
    emoAuditionBtn.textContent = t(
      playing ? 'settings.emotion_audition_stop' : (fetching ? 'settings.emotion_auditioning' : 'settings.emotion_audition'),
    );
    if (playing) { emoAuditionBtn.dataset.state = 'crit'; emoAuditionBtn.dataset.playing = 'true'; }
    else {
      delete emoAuditionBtn.dataset.playing;
      if (fetching) emoAuditionBtn.dataset.state = 'data';
      else emoAuditionBtn.removeAttribute('data-state');
    }
  }

  function stopAudition() {
    auditionSeq++;
    if (auditionAbort) { auditionAbort.abort(); auditionAbort = null; }
    if (auditionAudio) {
      try { auditionAudio.pause(); auditionAudio.src = ''; } catch { /* ignore cleanup errors */ }
      auditionAudio = null;
    }
    if (auditionAudioUrl) { URL.revokeObjectURL(auditionAudioUrl); auditionAudioUrl = ''; }
    auditionState = 'idle';
    syncAuditionButton();
  }

  function syncVoiceFormState() {
    const admin = Boolean(canAccess?.()), live = Boolean(isLiveBackend?.());
    const disabled = !admin || vbLoading || vbSaving || vbProbing || !vbData;
    if (vbFields) vbFields.disabled = disabled;
    if (vbProbeBtn) {
      vbProbeBtn.disabled = disabled;
      vbProbeBtn.textContent = t(vbProbing ? 'set.voice_engine_probing' : 'set.voice_engine_probe');
    }
    if (vbSmartTurnBadge) {
      const clickable = admin && live && !vbLoading && !vbSaving && !vbProbing;
      vbSmartTurnBadge.dataset.clickable = clickable ? 'true' : 'false';
      if (clickable) { vbSmartTurnBadge.setAttribute('role', 'button'); vbSmartTurnBadge.tabIndex = 0; }
      else { vbSmartTurnBadge.removeAttribute('role'); vbSmartTurnBadge.removeAttribute('tabindex'); }
    }
  }

  function renderProbeResult(res) {
    if (!vbProbeResult) return;
    if (!res || !canAccess?.()) { vbProbeResult.hidden = true; vbProbeResult.replaceChildren(); return; }
    const ok = Boolean(res.ok);
    const rawBackend = String(res.backend || vbSelect?.value || vbData?.active || 'omnivoice').trim().toLowerCase();
    const backendId = rawBackend === 'smart_turn' ? 'SMART-TURN v3.2' : rawBackend.toUpperCase();
    const rawMs = Number(res.latency_ms);
    const latency = Number.isFinite(rawMs)
      ? (rawMs > 0 && rawMs < 10 && !Number.isInteger(rawMs) ? `${rawMs.toFixed(1)} ms` : `${Math.round(rawMs)} ms`) : '—';
    const gpuName = res.resident_gpu_backend ? String(res.resident_gpu_backend).toUpperCase() : t('set.voice_probe_gpu_none');
    const runtimeMetric = rawBackend === 'smart_turn' && res.runtime ? `<span>CPU · ${escapeHtml(String(res.runtime).toUpperCase())}</span>` : '';
    const detail = String(res.detail || '');
    vbProbeResult.hidden = false;
    vbProbeResult.dataset.state = ok ? 'ok' : 'crit';
    vbProbeResult.innerHTML = `<div class="moss-voice-probe-readout__head"><span class="moss-voice-probe-readout__title">`
      + `<span class="fui-badge" data-state="${ok ? 'ok' : 'crit'}">${escapeHtml(t(ok ? 'set.voice_probe_ok' : 'set.voice_probe_fail'))}</span>`
      + `<code class="fui-num">${escapeHtml(backendId)}</code></span>`
      + `<span class="moss-voice-probe-readout__metrics fui-num"><span>${escapeHtml(latency)}</span>${runtimeMetric}`
      + `<span>${escapeHtml(t('set.voice_probe_gpu'))}: ${escapeHtml(gpuName)}</span></span></div>`
      + (detail ? `<p class="moss-voice-probe-readout__detail">${escapeHtml(detail)}</p>` : '');
  }

  function renderVoiceBackends() {
    if (!vbCard) return;
    syncVoiceFormState();
    if (!vbData) { if (vbList) vbList.replaceChildren(); return; }
    const activeId = String(vbData.active || 'omnivoice');
    if (vbActiveBadge) {
      vbActiveBadge.textContent = activeId.toUpperCase();
      vbActiveBadge.dataset.state = activeId === 'auto' ? 'data' : 'ok';
    }
    const rt = vbData.realtime_live || {};
    if (vbRealtimeBadge) {
      const avail = Boolean(rt.available);
      vbRealtimeBadge.dataset.state = avail ? 'ok' : 'idle';
      vbRealtimeBadge.textContent = avail
        ? `${t('set.voice_realtime_ready')}${rt.model ? ' · ' + rt.model : ''}` : t('set.voice_realtime_unavail');
    }
    const st = vbData.smart_turn || {};
    if (vbSmartTurnBadge) {
      const stReady = Boolean(st.ready);
      vbSmartTurnBadge.dataset.state = stReady ? 'ok' : 'idle';
      vbSmartTurnBadge.textContent = t(stReady ? 'set.voice_smartturn_ready' : 'set.voice_smartturn_unavail');
      const parts = [st.model, st.runtime].filter(Boolean);
      if (canAccess?.() && isLiveBackend?.()) parts.push(t('set.voice_smartturn_probe_hint'));
      vbSmartTurnBadge.title = parts.join(' · ');
    }
    if (vbSelect && !vbDirty && [...vbSelect.options].some((opt) => opt.value === activeId)) vbSelect.value = activeId;
    const backends = Array.isArray(vbData.backends) ? vbData.backends : [];
    const streamingEntry = backends.find((item) => item.id === 'streaming_local');
    if (vbUrl && !vbDirty) vbUrl.value = String(vbData.streaming_url || streamingEntry?.url || '');
    if (vbList) {
      vbList.innerHTML = backends.map((item) => {
        const isCurrent = item.id === activeId;
        const availState = item.available ? 'ok' : (item.configured ? 'warn' : 'idle');
        const availText = item.available
          ? t('set.voice_engine_avail')
          : (item.configured ? t('set.voice_engine_unavail') : t('set.voice_engine_unconfigured'));
        const streamChip = item.streaming
          ? `<span class="fui-badge" data-state="data">${escapeHtml(t('set.voice_engine_streaming_tag'))}</span>` : '';
        return `<li class="moss-voice-backend-row"${isCurrent ? ' data-active="true"' : ''}>`
          + `<span class="moss-voice-backend-row__name"><strong>${escapeHtml(item.label || item.id)}</strong><code class="fui-num">${escapeHtml(item.id)}</code></span>`
          + `<span class="moss-voice-backend-row__tags">${streamChip}<span class="fui-badge" data-state="${availState}">${escapeHtml(availText)}</span></span></li>`;
      }).join('');
    }
  }

  function renderVoiceRouting() {
    if (!vbRouting) return;
    vbRouting.hidden = !canAccess?.() || !isLiveBackend?.() || !routingData;
    if (vbRouting.hidden) { vbRouting.replaceChildren(); return; }
    const badge = (label, state) => `<span class="fui-badge" data-state="${state}">${escapeHtml(label)}</span>`;
    const heading = `<span class="moss-card__meta">${escapeHtml(t('set.voice_routing_title'))}</span>`;
    if (!routingData.ok) {
      vbRouting.innerHTML = heading + badge(t('set.voice_routing_unavailable'), 'warn');
      return;
    }
    const engines = [...new Set((routingData.cpu_onnx?.candidates || []).map(({ backend }) => backend))];
    const cpu = engines.length
      ? engines.map((engine) => badge(t('set.voice_routing_cpu', { engine: engine.toUpperCase() }), 'ok')).join('')
      : badge(t('set.voice_routing_no_cpu'), 'idle');
    const short = badge(t('set.voice_routing_short', { engine: routingData.short?.engine }), 'data');
    const long = badge(t('set.voice_routing_long', { engine: routingData.long?.engine }), 'data');
    vbRouting.innerHTML = heading + cpu + short + long;
  }

  async function loadVoiceRouting({ force = false } = {}) {
    if (!vbRouting || !canAccess?.() || !isLiveBackend?.() || routingRequest || (!force && routingData)) return;
    const request = new AbortController();
    routingRequest = request;
    try {
      const result = await requestApi('/api/voice/vram-routing', undefined, request.signal);
      if (routingRequest === request) routingData = result;
    } catch {
      if (routingRequest === request) routingData = { ok: false };
    } finally {
      if (routingRequest === request) {
        routingRequest = null;
        renderVoiceRouting();
      }
    }
  }

  async function loadVoiceBackends() {
    if (!vbCard || vbLoading || vbSaving || vbProbing) return;
    if (vbFields) vbFields.disabled = true;
    if (!isLiveBackend?.()) {
      if (vbRealtimeBadge) { vbRealtimeBadge.dataset.state = 'idle'; vbRealtimeBadge.textContent = t('set.voice_realtime_unavail'); }
      if (vbSmartTurnBadge) { vbSmartTurnBadge.dataset.state = 'idle'; vbSmartTurnBadge.textContent = t('set.voice_smartturn_unavail'); }
      feedback(vbFeedback, 'console.offline', { error: true });
      return;
    }
    vbLoading = true;
    feedback(vbFeedback, 'console.loading');
    try {
      vbData = await requestApi('/api/voice/backends');
      vbLoaded = true;
      vbDirty = false;
      renderVoiceBackends();
      feedback(vbFeedback);
    } catch (error) {
      vbData = null;
      renderVoiceBackends();
      feedback(vbFeedback, null, { reason: error.message, error: true });
    } finally {
      vbLoading = false;
      syncVoiceFormState();
    }
  }

  async function probeVoiceBackend(overrideBackend = null) {
    if (!canAccess?.() || !isLiveBackend?.() || vbLoading || vbSaving || vbProbing) return;
    const backend = String(overrideBackend || vbSelect?.value || vbData?.active || 'omnivoice');
    const payload = { backend };
    if (backend !== 'smart_turn') {
      const rawUrl = String(vbUrl?.value || '').trim();
      if (rawUrl) payload.streaming_url = rawUrl;
    }
    vbProbing = true;
    syncVoiceFormState();
    feedback(vbFeedback, backend === 'smart_turn' ? 'set.voice_smartturn_probing' : 'set.voice_probe_running');
    try {
      const res = await requestApi('/api/voice/backends/probe', payload);
      if (backend === 'smart_turn' && vbData && typeof res.ok === 'boolean') {
        vbData = {
          ...vbData,
          smart_turn: { ...(vbData.smart_turn || {}), ready: res.ok, ...(res.runtime ? { runtime: res.runtime } : {}) },
        };
        renderVoiceBackends();
      }
      lastProbeResult = res;
      renderProbeResult(res);
      feedback(vbFeedback);
    } catch (error) {
      lastProbeResult = {
        ok: false, backend, latency_ms: null,
        resident_gpu_backend: vbData?.resident_gpu_backend || null, detail: error.message,
      };
      renderProbeResult(lastProbeResult);
      feedback(vbFeedback, null, { reason: error.message, error: true });
    } finally {
      vbProbing = false;
      syncVoiceFormState();
    }
  }

  vbRefresh?.addEventListener('click', () => {
    vbDirty = false;
    void loadVoiceBackends();
    void loadVoiceRouting({ force: true });
  });
  vbProbeBtn?.addEventListener('click', () => { void probeVoiceBackend(); });
  vbSmartTurnBadge?.addEventListener('click', () => {
    if (canAccess?.() && isLiveBackend?.()) void probeVoiceBackend('smart_turn');
  });
  vbSmartTurnBadge?.addEventListener('keydown', (ev) => {
    if ((ev.key !== 'Enter' && ev.key !== ' ') || !canAccess?.() || !isLiveBackend?.()) return;
    ev.preventDefault();
    void probeVoiceBackend('smart_turn');
  });
  window.addEventListener('moss-voice-backend-changed', (ev) => {
    const detail = ev.detail;
    if (!detail || typeof detail !== 'object') return;
    if (Array.isArray(detail.backends)) {
      vbData = detail; vbLoaded = true; vbDirty = false; renderVoiceBackends(); return;
    }
    if (typeof detail.active === 'string') {
      if (vbData) {
        vbData = {
          ...vbData, active: detail.active,
          ...(detail.resident_gpu_backend !== undefined ? { resident_gpu_backend: detail.resident_gpu_backend } : {}),
          ...(typeof detail.smart_turn_ready === 'boolean'
            ? { smart_turn: { ...(vbData.smart_turn || {}), ready: detail.smart_turn_ready } } : {}),
        };
        vbDirty = false;
        renderVoiceBackends();
      } else if (isDialogOpen?.() && !vbCard?.closest('[hidden]')) {
        void loadVoiceBackends();
      }
    }
  });
  vbForm?.addEventListener('input', () => { vbDirty = true; });
  vbForm?.addEventListener('change', () => { vbDirty = true; });
  vbForm?.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!canAccess?.() || vbLoading || vbSaving || vbProbing) return;
    const payload = { active: String(vbSelect?.value || 'omnivoice') };
    const rawUrl = String(vbUrl?.value || '').trim();
    if (rawUrl || vbData?.streaming_url) payload.streaming_url = rawUrl;
    vbSaving = true;
    syncVoiceFormState();
    feedback(vbFeedback, 'console.saving');
    try {
      vbData = await requestApi('/api/voice/backends', payload);
      vbLoaded = true; vbDirty = false;
      renderVoiceBackends();
      feedback(vbFeedback, 'set.voice_engine_saved');
      window.dispatchEvent(new CustomEvent('moss-voice-backend-changed', { detail: vbData }));
    } catch (error) {
      feedback(vbFeedback, null, { reason: error.message, error: true });
    } finally {
      vbSaving = false;
      syncVoiceFormState();
    }
  });

  function emotionLabel(item) {
    if (!item) return '';
    const key = `emotion.${item.id}`;
    const localized = t(key);
    if (localized && localized !== key) return localized;
    return getLocale().startsWith('en')
      ? String(item.label_en || item.label_zh || item.id) : String(item.label_zh || item.label_en || item.id);
  }

  function renderEmotionPreviewStatus() {
    if (!emoPreviewEl) return;
    if (emoErrorMsg) {
      emoPreviewEl.textContent = emoErrorMsg;
      emoPreviewEl.dataset.state = 'crit';
      emoPreviewEl.hidden = false;
      return;
    }
    const sel = emoItems.find((item) => item.id === emoSelectedId) || null;
    if (!sel) {
      if (emoLoaded && !emoItems.length) {
        const emptyMsg = t('settings.emotion_palette_empty');
        emoPreviewEl.textContent = emptyMsg && emptyMsg !== 'settings.emotion_palette_empty' ? emptyMsg : '—';
        emoPreviewEl.dataset.state = 'idle';
        emoPreviewEl.hidden = false;
      } else {
        emoPreviewEl.hidden = true;
        emoPreviewEl.textContent = '';
      }
      return;
    }
    const label = emotionLabel(sel);
    const code = sel.code || String(sel.id || '').toUpperCase();
    const family = sel.family ? String(sel.family).toUpperCase() : '';
    const speed = Number.isFinite(Number(sel.speed_scale)) ? Number(sel.speed_scale).toFixed(2) : '1.00';
    const mode = sel.warm_voice ? 'WARM' : 'NEUTRAL';
    const cue = sel.vocal_cue ? ` · cue=${sel.vocal_cue}` : '';
    const style = sel.streaming_style ? ` · style=${sel.streaming_style}` : '';
    const formatted = t('settings.emotion_previewing', { code, label, family, speed, mode, cue, style });
    const fallback = `${code} · ${label}${family ? ` · ${family}` : ''} · ${speed}x · ${mode}${cue}${style}`;
    emoPreviewEl.textContent = (formatted && formatted !== 'settings.emotion_previewing') ? formatted : fallback;
    emoPreviewEl.dataset.state = String(sel.state || 'data');
    emoPreviewEl.hidden = false;
  }

  function syncEmotionChipSelection() {
    if (!emoPaletteEl) return;
    for (const btn of emoPaletteEl.querySelectorAll('.moss-emo-chip')) {
      const active = btn.dataset.emotion === emoSelectedId;
      btn.setAttribute('aria-pressed', String(active));
      if (active) btn.dataset.selected = 'true';
      else delete btn.dataset.selected;
    }
  }

  function renderEmotionPalette() {
    if (!emoCard) return;
    if (emoCountEl) emoCountEl.textContent = String(emoItems.length);
    if (emoPaletteEl) {
      const doc = emoPaletteEl.ownerDocument || document;
      emoPaletteEl.replaceChildren(...emoItems.map((item) => {
        const btn = doc.createElement('button');
        btn.type = 'button';
        btn.className = 'moss-emo-chip';
        btn.dataset.emotion = String(item.id || '');
        btn.dataset.state = String(item.state || 'data');
        btn.textContent = emotionLabel(item);
        btn.title = [item.code, item.family, item.streaming_style, item.vocal_cue].filter(Boolean).join(' · ');
        return btn;
      }));
      syncEmotionChipSelection();
    }
    renderEmotionPreviewStatus();
    syncAuditionButton();
  }

  async function loadEmotionPalette({ force = false } = {}) {
    if (!emoCard || emoLoading || (emoLoaded && !force)) return;
    if (!isLiveBackend?.()) { emoItems = []; emoLoaded = true; renderEmotionPalette(); return; }
    emoLoading = true;
    syncAuditionButton();
    try {
      const data = await requestApi('/api/voice/emotions');
      emoItems = Array.isArray(data?.emotions) ? data.emotions : [];
    } catch { emoItems = []; }
    emoLoaded = true;
    emoLoading = false;
    renderEmotionPalette();
  }

  async function auditionEmotion() {
    if (auditionState === 'playing') { stopAudition(); return; }
    if (auditionState === 'fetching' || !emoAuditionBtn) return;
    if (!isLiveBackend?.()) {
      emoErrorMsg = t('settings.emotion_audition_err', { reason: t('console.offline') });
      renderEmotionPreviewStatus();
      return;
    }
    const selected = emoItems.find((e) => e.id === emoSelectedId) || emoItems[0] || { id: 'calm', voice_category: 'reply' };
    if (!emoSelectedId && selected.id) { emoSelectedId = String(selected.id); syncEmotionChipSelection(); onPreviewEmotion?.(selected); }
    stopAudition();
    emoErrorMsg = '';
    renderEmotionPreviewStatus();
    const ctrl = new AbortController();
    const seq = ++auditionSeq;
    auditionAbort = ctrl;
    auditionState = 'fetching';
    syncAuditionButton();
    try {
      const resp = await fetch('/api/speak', {
        method: 'POST', cache: 'no-store', signal: ctrl.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: t('settings.emotion_audition_phrase'), category: selected.voice_category || 'reply', emotion: selected.id }),
      });
      if (!resp.ok) { const errData = await resp.json().catch(() => ({})); throw new Error(errData.error || `HTTP ${resp.status}`); }
      const blob = await resp.blob();
      if (seq !== auditionSeq || auditionAbort !== ctrl || ctrl.signal.aborted) return;
      auditionAbort = null;
      const url = URL.createObjectURL(blob);
      auditionAudioUrl = url;
      const audio = new Audio(url);
      auditionAudio = audio;
      let sinkId = '';
      try { sinkId = localStorage.getItem('moss-fui.speaker') || ''; } catch { /* ignore */ }
      if (sinkId) await applySinkIdToTarget(audio, sinkId);
      const markPlaying = () => { if (seq === auditionSeq && auditionAudio === audio && auditionState === 'fetching') { auditionState = 'playing'; syncAuditionButton(); } };
      audio.addEventListener('playing', markPlaying, { once: true });
      audio.addEventListener('ended', () => { if (seq === auditionSeq && auditionAudio === audio) stopAudition(); }, { once: true });
      audio.addEventListener('error', () => {
        if (seq !== auditionSeq || auditionAudio !== audio) return;
        stopAudition();
        emoErrorMsg = t('settings.emotion_audition_err', { reason: t('voice.unavailable') });
        renderEmotionPreviewStatus();
      }, { once: true });
      await audio.play();
      markPlaying();
    } catch (err) {
      if (seq !== auditionSeq || ctrl.signal.aborted) return;
      stopAudition();
      emoErrorMsg = t('settings.emotion_audition_err', { reason: err?.message || 'error' });
      renderEmotionPreviewStatus();
    }
  }

  emoPaletteEl?.addEventListener('click', (ev) => {
    const btn = ev.target instanceof Element ? ev.target.closest('.moss-emo-chip') : null;
    const item = btn ? emoItems.find((entry) => entry.id === btn.dataset.emotion) : null;
    if (!item) return;
    emoSelectedId = String(item.id || '');
    emoErrorMsg = '';
    syncEmotionChipSelection();
    renderEmotionPreviewStatus();
    onPreviewEmotion?.(item);
  });
  emoAuditionBtn?.addEventListener('click', () => { if (auditionState === 'playing') stopAudition(); else void auditionEmotion(); });

  function resetOnAuthSwitch() {
    vbLoaded = false; vbDirty = false; lastProbeResult = null;
    routingRequest?.abort();
    routingRequest = routingData = null;
    renderVoiceRouting();
    renderProbeResult(null);
    stopAudition();
  }

  return {
    syncVisibility({ showVoiceBackend, showEmotionPalette, dialogOpen }) {
      if (!dialogOpen) resetOnAuthSwitch();
      if (showVoiceBackend && !vbLoaded && !vbDirty) void loadVoiceBackends();
      if (showVoiceBackend) void loadVoiceRouting();
      if (showEmotionPalette && !emoLoaded) void loadEmotionPalette();
      renderVoiceRouting();
      syncVoiceFormState();
      syncAuditionButton();
    },
    resetOnAuthSwitch,
    stopAudition,
    refreshI18n() { renderVoiceBackends(); renderVoiceRouting(); renderProbeResult(lastProbeResult); renderEmotionPalette(); },
    refreshEmotions: () => loadEmotionPalette({ force: true }),
  };
}
