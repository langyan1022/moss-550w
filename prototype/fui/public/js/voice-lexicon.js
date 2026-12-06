/**
 * MOSS 550W Mandarin 144K Acoustic Lexicon & Phonetic Alignment Track Controller.
 * Factory-injected DOM references and callbacks — zero bare DOM queries.
 */
import { escapeHtml } from './hud/utils.js';
import { t } from './i18n.js';
import { applySinkIdToTarget } from './mic-selector.js';

const SOURCE_ORDER = { user: 3, context: 2, dictionary: 1 };
const DEFAULT_OVERRIDE_MODEL = 'omnivoice';

function normalizeTermForm(term) {
  return String(term || '')
    .trim()
    .replace(/[^\S\r\n]+/g, ' ')
    .replace(/(?<=[0-9]) (?=[a-zA-Z])/g, '')
    .toLowerCase();
}

function formatCount(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return '—';
  return n.toLocaleString('en-US');
}

function sourceBadgeMeta(source) {
  if (source === 'user') return { key: 'lex.src_user', state: 'warn' };
  if (source === 'context') return { key: 'lex.src_context', state: 'data' };
  if (source === 'dictionary') return { key: 'lex.src_dictionary', state: 'ok' };
  return { key: 'lex.src_pass', state: 'idle' };
}

function buildAlignmentSegments(original, matches) {
  const text = String(original || '');
  if (!text) return [];
  const valid = (Array.isArray(matches) ? matches : [])
    .filter((m) => m && Number.isInteger(m.start) && Number.isInteger(m.end) && m.start >= 0 && m.end > m.start && m.end <= text.length)
    .sort((a, b) => (a.start - b.start) || ((SOURCE_ORDER[b.source] || 0) - (SOURCE_ORDER[a.source] || 0)) || (b.end - a.end));

  const segments = [];
  let cursor = 0;
  for (const m of valid) {
    if (m.start < cursor) continue;
    if (m.start > cursor) {
      segments.push({
        orig: text.slice(cursor, m.start),
        spoken: text.slice(cursor, m.start),
        source: 'pass',
        matched: false,
      });
    }
    segments.push({
      orig: text.slice(m.start, m.end),
      term: m.term || text.slice(m.start, m.end),
      spoken: m.spoken || text.slice(m.start, m.end),
      source: ['user', 'context', 'dictionary'].includes(m.source) ? m.source : 'dictionary',
      matched: true,
    });
    cursor = m.end;
  }
  if (cursor < text.length) {
    segments.push({
      orig: text.slice(cursor),
      spoken: text.slice(cursor),
      source: 'pass',
      matched: false,
    });
  }
  return segments;
}

export function createVoiceLexiconController({ dom, requestJson, isLive, isAdmin }) {
  const {
    card,
    refreshBtn,
    statWords,
    statIdioms,
    statContext,
    statUser,
    previewForm,
    previewInput,
    previewBtn,
    speakBtn,
    samplesWrap,
    trackEl,
    ttsOutEl,
    statusEl,
    overrideForm,
    termInput,
    spokenInput,
    modelSelect,
    saveBtn,
    cancelBtn,
    listEl,
  } = dom || {};

  if (!card) {
    return {
      syncVisibility() {},
      stopAudio() {},
      refreshI18n() {},
      resetCache() {},
    };
  }

  let loaded = false;
  let loading = false;
  let previewing = false;
  let saving = false;
  let canEdit = false;
  let entries = [];
  let lastStats = null;
  let lastPreview = null;
  let editingTerm = null;
  let statusState = { key: null, reason: '', state: 'data' };

  let activeAudio = null;
  let activeAudioUrl = '';
  let speakAbort = null;

  function setStatus(key, { reason = '', state = 'data' } = {}) {
    statusState = { key, reason, state };
    if (!statusEl) return;
    const msg = reason || (key ? t(key) : '');
    statusEl.textContent = msg;
    statusEl.hidden = !msg;
    statusEl.dataset.state = state;
  }

  function effectiveCanEdit() {
    return Boolean(isLive?.() && isAdmin?.() && canEdit);
  }

  function updateControlsState() {
    const live = Boolean(isLive?.());
    const editable = effectiveCanEdit();
    if (refreshBtn) refreshBtn.disabled = !live || loading;
    if (previewBtn) previewBtn.disabled = !live || previewing;
    if (speakBtn) speakBtn.disabled = !live && !activeAudio && !speakAbort;
    if (saveBtn) saveBtn.disabled = !editable || saving;
    if (cancelBtn) cancelBtn.hidden = editingTerm === null;
    if (saveBtn) {
      const lblKey = editingTerm !== null ? 'lex.update_btn' : 'lex.save_btn';
      saveBtn.textContent = t(lblKey);
    }
    if (speakBtn) {
      const playing = Boolean(activeAudio || speakAbort);
      speakBtn.textContent = t(playing ? 'lex.stop_btn' : 'lex.speak_btn');
      if (playing) speakBtn.dataset.state = 'warn';
      else speakBtn.removeAttribute('data-state');
    }
  }

  function renderStats(stats) {
    lastStats = stats || null;
    if (statWords) statWords.textContent = formatCount(stats?.dict_words);
    if (statIdioms) statIdioms.textContent = formatCount(stats?.dict_idioms);
    if (statContext) statContext.textContent = formatCount(stats?.context_count);
    if (statUser) statUser.textContent = formatCount(stats?.user_count);
  }

  function resolveTrackModel(term) {
    const norm = normalizeTermForm(term);
    if (!norm) return DEFAULT_OVERRIDE_MODEL;
    if (entries.some((item) => normalizeTermForm(item.term) === norm && item.model === DEFAULT_OVERRIDE_MODEL)) {
      return DEFAULT_OVERRIDE_MODEL;
    }
    if (entries.some((item) => normalizeTermForm(item.term) === norm && !item.model)) {
      return '';
    }
    return DEFAULT_OVERRIDE_MODEL;
  }

  function renderTrack(previewData) {
    lastPreview = previewData || null;
    if (!trackEl) return;
    if (!previewData) {
      trackEl.innerHTML = `<p class="moss-card__meta">${escapeHtml(t('lex.track_empty'))}</p>`;
      if (ttsOutEl) { ttsOutEl.hidden = true; ttsOutEl.textContent = ''; }
      return;
    }

    const segments = buildAlignmentSegments(previewData.original, previewData.matches);
    const grid = document.createElement('div');
    grid.className = 'moss-lex-rail';
    const editable = effectiveCanEdit();

    for (const seg of segments) {
      const meta = sourceBadgeMeta(seg.source);
      const cell = document.createElement(seg.matched && editable ? 'button' : 'div');
      if (cell.tagName === 'BUTTON') {
        cell.type = 'button';
        cell.addEventListener('click', () => {
          const term = seg.term || seg.orig;
          beginEdit({ term, spoken: seg.spoken || '', model: resolveTrackModel(term) });
        });
      }
      cell.className = `moss-lex-cell${seg.matched ? ' moss-lex-cell--hit' : ''}`;
      cell.dataset.lexSource = seg.source;
      cell.innerHTML = `<span class="moss-lex-cell__tag" data-state="${meta.state}">${escapeHtml(t(meta.key))}</span>`
        + `<span class="moss-lex-cell__orig">${escapeHtml(seg.orig)}</span>`
        + `<span class="moss-lex-cell__divider" aria-hidden="true"></span>`
        + `<span class="moss-lex-cell__spoken fui-num">${escapeHtml(seg.matched ? seg.spoken : '·')}</span>`;
      grid.append(cell);
    }

    trackEl.replaceChildren(grid);

    if (ttsOutEl) {
      const outText = previewData.tts_text || previewData.spoken || previewData.original || '';
      ttsOutEl.hidden = false;
      ttsOutEl.dataset.state = previewData.changed ? 'data' : 'idle';
      ttsOutEl.innerHTML = previewData.changed
        ? `<span class="fui-badge" data-state="data">${escapeHtml(t('lex.track_changed'))}</span> <span>${escapeHtml(outText)}</span>`
        : `<span class="fui-badge" data-state="idle">PASS</span> <span>${escapeHtml(t('lex.track_unchanged'))}</span>`;
    }
  }

  function beginEdit(entry) {
    if (!effectiveCanEdit() || !entry) return;
    editingTerm = entry.term || '';
    if (termInput) termInput.value = entry.term || '';
    if (spokenInput) spokenInput.value = entry.spoken || '';
    if (modelSelect) modelSelect.value = entry.model || '';
    updateControlsState();
    spokenInput?.focus();
  }

  function cancelEdit() {
    editingTerm = null;
    if (termInput) termInput.value = '';
    if (spokenInput) spokenInput.value = '';
    if (modelSelect) modelSelect.value = DEFAULT_OVERRIDE_MODEL;
    updateControlsState();
  }

  function renderEntries() {
    if (!listEl) return;
    if (!entries.length) {
      listEl.innerHTML = `<li class="moss-modal-row"><span class="moss-modal-row__meta">${escapeHtml(t('lex.entries_empty'))}</span></li>`;
      return;
    }
    const editable = effectiveCanEdit();
    listEl.replaceChildren(...entries.map((entry) => {
      const li = document.createElement('li');
      li.className = 'moss-modal-row moss-lex-entry';
      const modelTag = entry.model ? entry.model.toUpperCase() : 'ALL';
      const main = document.createElement('div');
      main.className = 'moss-modal-row__main';
      main.innerHTML = `<p class="moss-modal-row__text">`
        + `<span class="fui-badge" data-state="warn">${escapeHtml(modelTag)}</span> `
        + `<strong>${escapeHtml(entry.term)}</strong>`
        + `<span class="moss-lex-arrow" aria-hidden="true">→</span>`
        + `<span class="fui-num moss-lex-spoken-val">${escapeHtml(entry.spoken)}</span>`
        + `</p>`;
      li.append(main);

      if (editable) {
        const actions = document.createElement('div');
        actions.className = 'moss-row moss-row--tight';
        actions.dataset.csOnly = 'true';

        const editBtn = document.createElement('button');
        editBtn.type = 'button';
        editBtn.className = 'fui-btn';
        editBtn.dataset.csOnly = 'true';
        editBtn.textContent = t('lex.edit');
        editBtn.disabled = saving;
        editBtn.addEventListener('click', () => beginEdit(entry));

        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'fui-btn fui-btn--danger';
        delBtn.dataset.csOnly = 'true';
        delBtn.textContent = t('lex.delete');
        delBtn.disabled = saving;
        delBtn.addEventListener('click', () => { void deleteEntry(entry); });

        actions.append(editBtn, delBtn);
        li.append(actions);
      }
      return li;
    }));
  }

  async function load({ silent = false } = {}) {
    if (loading) return;
    if (!isLive?.()) {
      entries = [];
      canEdit = false;
      renderStats(null);
      renderEntries();
      if (!silent) setStatus('lex.sim_offline', { state: 'warn' });
      updateControlsState();
      return;
    }
    loading = true;
    updateControlsState();
    if (!silent) setStatus('lex.loading', { state: 'data' });
    try {
      const data = await requestJson('/api/voice/pronunciations');
      entries = Array.isArray(data.entries) ? data.entries : [];
      canEdit = Boolean(data.can_edit);
      loaded = true;
      renderStats(data.stats || {});
      renderEntries();
      if (lastPreview) renderTrack(lastPreview);
      if (!isAdmin?.() || !canEdit) {
        setStatus('lex.readonly_hint', { state: 'data' });
      } else if (!silent) {
        setStatus(null);
      }
    } catch (err) {
      setStatus(null, { reason: err.message, state: 'crit' });
    } finally {
      loading = false;
      updateControlsState();
    }
  }

  async function runPreview(rawText) {
    const text = String(rawText ?? previewInput?.value ?? '').trim();
    if (!text || text.length > 220) {
      setStatus('lex.input_required', { state: 'warn' });
      return;
    }
    if (!isLive?.()) {
      setStatus('lex.sim_offline', { state: 'warn' });
      return;
    }
    if (previewing) return;
    previewing = true;
    updateControlsState();
    setStatus('lex.previewing', { state: 'data' });
    try {
      const data = await requestJson('/api/voice/pronunciations/preview', { text, category: 'reply' });
      renderTrack(data);
      if (data.stats) renderStats(data.stats);
      setStatus(null);
    } catch (err) {
      setStatus(null, { reason: err.message, state: 'crit' });
    } finally {
      previewing = false;
      updateControlsState();
    }
  }

  function stopAudio() {
    if (speakAbort) {
      speakAbort.abort();
      speakAbort = null;
    }
    if (activeAudio) {
      try {
        activeAudio.pause();
        activeAudio.src = '';
      } catch { /* ignore */ }
      activeAudio = null;
    }
    if (activeAudioUrl) {
      URL.revokeObjectURL(activeAudioUrl);
      activeAudioUrl = '';
    }
    updateControlsState();
  }

  async function auditionSpeech() {
    if (activeAudio || speakAbort) {
      stopAudio();
      setStatus(null);
      return;
    }
    const text = String(previewInput?.value || '').trim();
    if (!text || text.length > 220) {
      setStatus('lex.input_required', { state: 'warn' });
      return;
    }
    if (!isLive?.()) {
      setStatus('lex.sim_offline', { state: 'warn' });
      return;
    }
    const ctrl = new AbortController();
    speakAbort = ctrl;
    updateControlsState();
    setStatus('lex.speaking', { state: 'data' });
    try {
      const resp = await fetch('/api/speak', {
        method: 'POST',
        cache: 'no-store',
        signal: ctrl.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, category: 'reply' }),
      });
      if (!resp.ok) {
        const errData = await resp.json().catch(() => ({}));
        throw new Error(errData.error || `HTTP ${resp.status}`);
      }
      const blob = await resp.blob();
      if (speakAbort !== ctrl) return;
      speakAbort = null;
      const url = URL.createObjectURL(blob);
      activeAudioUrl = url;
      const audio = new Audio(url);
      activeAudio = audio;
      let sinkId = '';
      try { sinkId = localStorage.getItem('moss-fui.speaker') || ''; } catch { /* ignore */ }
      if (sinkId) await applySinkIdToTarget(audio, sinkId);
      updateControlsState();
      audio.addEventListener('ended', () => {
        if (activeAudio === audio) {
          stopAudio();
          setStatus('lex.speak_done', { state: 'ok' });
        }
      }, { once: true });
      audio.addEventListener('error', () => {
        if (activeAudio === audio) {
          stopAudio();
          setStatus(null, { reason: t('voice.unavailable'), state: 'crit' });
        }
      }, { once: true });
      await audio.play();
    } catch (err) {
      if (ctrl.signal.aborted) return;
      stopAudio();
      setStatus(null, { reason: err.message, state: 'crit' });
    }
  }

  async function saveEntry(ev) {
    ev.preventDefault();
    if (!effectiveCanEdit() || saving) return;
    const term = String(termInput?.value || '').trim();
    const spoken = String(spokenInput?.value || '').trim();
    const model = String(modelSelect?.value || '').trim();
    if (!term || !spoken) {
      setStatus('lex.entry_required', { state: 'warn' });
      return;
    }
    saving = true;
    updateControlsState();
    renderEntries();
    setStatus('lex.saving', { state: 'data' });
    try {
      const body = { action: 'upsert', term, spoken };
      if (model) body.model = model;
      const data = await requestJson('/api/voice/pronunciations', body);
      entries = Array.isArray(data.entries) ? data.entries : entries;
      if (data.stats) renderStats(data.stats);
      cancelEdit();
      renderEntries();
      setStatus('lex.saved', { state: 'ok' });
      if (previewInput?.value?.trim()) {
        await runPreview(previewInput.value);
        setStatus('lex.saved', { state: 'ok' });
      }
    } catch (err) {
      setStatus(null, { reason: err.message, state: 'crit' });
    } finally {
      saving = false;
      updateControlsState();
      renderEntries();
    }
  }

  async function deleteEntry(entry) {
    if (!effectiveCanEdit() || saving || !entry?.term) return;
    saving = true;
    updateControlsState();
    renderEntries();
    setStatus('lex.saving', { state: 'data' });
    try {
      const body = { action: 'delete', term: entry.term };
      if (entry.model) body.model = entry.model;
      const data = await requestJson('/api/voice/pronunciations', body);
      entries = Array.isArray(data.entries) ? data.entries : [];
      if (data.stats) renderStats(data.stats);
      if (editingTerm === entry.term) cancelEdit();
      renderEntries();
      setStatus('lex.deleted', { state: 'ok' });
      if (previewInput?.value?.trim()) {
        await runPreview(previewInput.value);
        setStatus('lex.deleted', { state: 'ok' });
      }
    } catch (err) {
      setStatus(null, { reason: err.message, state: 'crit' });
    } finally {
      saving = false;
      updateControlsState();
      renderEntries();
    }
  }

  refreshBtn?.addEventListener('click', () => { void load(); });
  previewForm?.addEventListener('submit', (ev) => {
    ev.preventDefault();
    void runPreview();
  });
  speakBtn?.addEventListener('click', () => { void auditionSpeech(); });
  overrideForm?.addEventListener('submit', (ev) => { void saveEntry(ev); });
  cancelBtn?.addEventListener('click', cancelEdit);

  if (samplesWrap) {
    for (const btn of samplesWrap.querySelectorAll('[data-lex-sample]')) {
      btn.addEventListener('click', () => {
        const idx = btn.dataset.lexSample;
        const sampleText = t(`lex.sample_${idx}_text`);
        if (previewInput) previewInput.value = sampleText;
        void runPreview(sampleText);
      });
    }
  }

  function syncVisibility(isVisible) {
    if (!isVisible) {
      stopAudio();
      return;
    }
    updateControlsState();
    if (!loaded && !loading) {
      void load();
    }
  }

  function resetCache() {
    loaded = false;
    stopAudio();
  }

  function refreshI18n() {
    if (statusState.key && !statusState.reason) {
      setStatus(statusState.key, { state: statusState.state });
    }
    if (lastStats) renderStats(lastStats);
    renderTrack(lastPreview);
    renderEntries();
    updateControlsState();
  }

  renderTrack(null);
  updateControlsState();

  return {
    syncVisibility,
    stopAudio,
    refreshI18n,
    resetCache,
  };
}
