import { t } from './i18n.js';
import { openBestMicStream } from './mic-selector.js';

const endpoint = '/api/voice/voiceprint';
const captureFailed = Symbol('voiceprint capture failed');

async function recordVoiceprintAudio(seconds, signal, encodeWavPcm16, onMic) {
  let preferredId = '';
  try { preferredId = localStorage.getItem('moss-fui.mic') || ''; } catch { /* Storage is optional. */ }
  const { stream, meta } = await openBestMicStream({ preferredId, baseAudio: { channelCount: 1 }, signal });
  let context;
  try {
    signal.throwIfAborted();
    onMic(meta.label);
    const Audio = window.AudioContext || window.webkitAudioContext;
    context = new Audio();
    await context.audioWorklet.addModule('/static/voice-capture.js');
    signal.throwIfAborted();
    const source = context.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(context, 'moss-voice-capture', { channelCount: 1 });
    const silent = context.createGain();
    silent.gain.value = 0;
    const pcm = new Float32Array(Math.round(context.sampleRate * seconds));
    let offset = 0;
    let timeout;
    let abort;
    try {
      await new Promise((resolve, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        timeout = setTimeout(() => reject(new Error('capture timeout')), seconds * 1000 + 2000);
        node.port.onmessage = ({ data }) => {
          if (!(data instanceof Float32Array)) return;
          const frame = data.subarray(0, pcm.length - offset);
          pcm.set(frame, offset);
          offset += frame.length;
          if (offset === pcm.length) resolve();
        };
        source.connect(node).connect(silent).connect(context.destination);
        void context.resume().catch(reject);
      });
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener('abort', abort);
      node.port.onmessage = null;
    }
    return encodeWavPcm16([pcm], context.sampleRate);
  } finally {
    for (const track of stream.getTracks()) track.stop();
    if (context) await context.close().catch(() => {});
  }
}

export function createSettingsVoiceprintPanel({
  dom, canAccess, fetchImpl = (...args) => fetch(...args), encodeWavPcm16,
  recordAudio = (seconds, signal, onMic) => recordVoiceprintAudio(seconds, signal, encodeWavPcm16, onMic),
}) {
  const { status, enabled, strictness, enrollBtn, verifyBtn, clearBtn, samples, sampleCount, feedback, result, mic } = dom;
  let visible = false;
  let action = null;
  let snapshot = null;
  let notice = null;
  let verdict = null;
  let micLabel = null;

  function render() {
    const data = canAccess?.() ? snapshot : null;
    const disabled = Boolean(action) || !data;
    if (status) {
      const key = !data ? (notice ? 'set.vp_unavailable' : 'set.vp_loading')
        : !data.model_available ? 'set.vp_model_unavailable'
        : !data.enabled ? 'set.vp_disabled'
        : data.active ? 'set.vp_active' : 'set.vp_open';
      status.textContent = t(key);
      status.dataset.state = data?.active ? 'ok' : data && !data.model_available ? 'warn' : 'idle';
    }
    if (enabled) {
      enabled.disabled = disabled;
      if (!action) enabled.checked = Boolean(data?.enabled);
    }
    if (strictness) {
      strictness.disabled = disabled;
      if (!action) strictness.value = data?.strictness || 'standard';
    }
    if (enrollBtn) enrollBtn.disabled = disabled || !data?.model_available || data.sample_count >= data.max_samples;
    if (verifyBtn) verifyBtn.disabled = disabled || !data?.active;
    if (clearBtn) clearBtn.disabled = disabled || !data?.sample_count;
    if (sampleCount) {
      sampleCount.textContent = data ? t('set.vp_sample_count', { count: data.sample_count, max: data.max_samples }) : '';
    }
    if (mic) {
      mic.hidden = !data || micLabel === null;
      mic.textContent = mic.hidden ? '' : t('set.vp_mic_label', { label: micLabel || t('set.vp_mic_default') });
    }
    if (samples) {
      const create = tag => samples.ownerDocument.createElement(tag);
      const rows = (data?.samples || []).map(sample => {
        const row = create('li');
        const summary = create('span');
        const name = t('set.vp_sample', { id: sample.id });
        summary.textContent = t('set.vp_sample_details', {
          name: sample.label || name, duration: Number(sample.duration_sec).toFixed(2),
        });
        const del = create('button');
        del.type = 'button';
        del.className = 'fui-btn';
        del.dataset.vpSampleId = String(sample.id);
        del.disabled = disabled;
        del.textContent = t('set.vp_delete');
        del.setAttribute('aria-label', t('set.vp_delete_sample', { name: sample.label || name }));
        row.append(summary, del);
        return row;
      });
      samples.replaceChildren(...rows);
    }
    if (feedback) {
      feedback.textContent = notice ? t(notice.key) : '';
      feedback.hidden = !notice;
      feedback.dataset.state = notice?.error ? 'crit' : 'data';
    }
    if (result) {
      result.hidden = !verdict;
      result.dataset.state = !verdict?.gated ? 'idle' : verdict.allowed ? 'ok' : 'warn';
      result.textContent = !verdict ? '' : !verdict.gated ? t('set.vp_test_open') : t('set.vp_test_score', {
        decision: t(verdict.allowed ? 'set.vp_test_allowed' : 'set.vp_test_rejected'),
        score: verdict.score.toFixed(4), threshold: verdict.threshold.toFixed(2),
      });
    }
  }

  async function request(path, options, signal) {
    if (!canAccess?.() || signal.aborted) throw new DOMException('Aborted', 'AbortError');
    const response = await fetchImpl(endpoint + path, { cache: 'no-store', ...options, signal });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || String(response.status));
    return data;
  }

  async function run(operation, { pending, success, error = 'set.vp_request_failed' } = {}) {
    if (!visible || !canAccess?.() || action) return;
    const controller = new AbortController();
    action = controller;
    notice = pending ? { key: pending } : null;
    verdict = null;
    render();
    try {
      const data = await operation(controller.signal);
      if (action !== controller || !canAccess?.()) return;
      snapshot = data.status || data;
      if (typeof data.allowed === 'boolean') verdict = data;
      notice = success ? { key: success } : null;
    } catch (err) {
      if (action === controller && canAccess?.() && !controller.signal.aborted) {
        notice = { key: err === captureFailed ? 'set.vp_mic_failed' : error, error: true };
      }
    } finally {
      if (action === controller) {
        action = null;
        render();
      }
    }
  }

  function configure(body) {
    return run(signal => request('/config', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }, signal), { pending: 'console.saving', success: 'console.saved' });
  }

  function capture(path, seconds) {
    return run(async signal => {
      micLabel = null;
      render();
      let wav;
      try {
        wav = await recordAudio(seconds, signal, label => {
          if (signal.aborted) return;
          micLabel = label;
          render();
        });
      }
      catch { throw captureFailed; }
      return request(path, { method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: wav }, signal);
    }, { pending: 'set.vp_recording', error: path === '/enroll' ? 'set.vp_enroll_failed' : 'set.vp_request_failed' });
  }

  function reset() {
    visible = false;
    action?.abort();
    action = snapshot = notice = verdict = micLabel = null;
    render();
  }

  enabled?.addEventListener('change', () => configure({ enabled: enabled.checked }));
  strictness?.addEventListener('change', () => configure({ strictness: strictness.value }));
  enrollBtn?.addEventListener('click', () => capture('/enroll', 2.8));
  verifyBtn?.addEventListener('click', () => capture('/verify', 2.2));
  clearBtn?.addEventListener('click', () => run(signal => request('/samples', { method: 'DELETE' }, signal)));
  samples?.addEventListener('click', event => {
    const id = event.target.closest('[data-vp-sample-id]')?.dataset.vpSampleId;
    if (id) return run(signal => request(`/samples/${encodeURIComponent(id)}`, { method: 'DELETE' }, signal));
  });

  return {
    syncVisibility(show) {
      if (!show || !canAccess?.()) { reset(); return; }
      visible = true;
      if (!snapshot) return run(signal => request('', {}, signal));
    },
    reset,
    refreshI18n: render,
  };
}
