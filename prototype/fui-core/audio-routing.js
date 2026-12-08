/**
 * MOSS 550W Shared Headless Microphone & Speaker Ranking + setSinkId Routing.
 *
 * Single source of truth consumed by WE1 (mic-selector.js) and WE2 (voice-duplex.js,
 * telemetry-vox.js). Handles Win11 Chinese/English "默认值 - " prefixes, virtual
 * loopback rejection, Bluetooth HFP deprioritization, and dual-path setSinkId.
 */

export const VIRTUAL_MIC_RE = /stereo\s*mix|立体声混音|what u hear|vb-?audio|cable\s*(?:output|input|a|b)|voicemeeter|virtual\s*audio|虚拟(?:音频|麦克风|声卡|设备|线路)|网易虚拟|内录|steam\s*streaming|blackhole|soundflower|loopback|obs\s*(?:audio|virtual)|scream|line[\s-]*in|线路输入/i;
export const DEDICATED_MIC_RE = /usb.*(?:mic|audio|headset|condenser|dac)|blue\s*(?:yeti|snowball)|shure|rode|elgato|hyperx|razer|sennheiser|audio-?technica|fifine|maono|dji\s*mic|logitech.*(?:pro|g\d|headset|zone)|jabra|poly|plantronics|steelseries|sony.*wh|airpods|耳麦|头戴式|外接麦克风|独立麦克风|桌面麦克风|领夹/i;
export const BT_HANDSFREE_RE = /hands-?free|hf\s*audio|\bhfp\b|\bhsp\b|ag\s*audio|蓝牙免提/i;
export const ARRAY_MIC_RE = /microphone\s*array|realtek|intel.*smart\s*sound|amd\s*audio|conexant|synaptics|cirrus|macbook|internal|built-?in|麦克风阵列|内置麦克风/i;
export const WEBCAM_MIC_RE = /webcam|camera|brio|c920|c922|c930|streamcam|摄像头|display\s*audio/i;
export const DEDICATED_SPEAKER_RE = /usb.*(?:audio|dac|headset|speaker|sound)|headphone|headset|earphone|airpods|sony.*wh|bose|sennheiser|beyer|audio-?technica|focusrite|scarlett|fiio|shure|jabra|steelseries|logitech.*(?:pro|g\d|headset|zone)|hyperx|razer|耳机|头戴|耳麦|外接音箱|外置声卡/i;
export const BUILTIN_SPEAKER_RE = /speakers?|realtek|intel.*smart\s*sound|amd\s*audio|conexant|synaptics|macbook|internal|built-?in|hdmi|displayport|monitor|nvidia\s*high\s*definition|扬声器|内置扬声器|显示器/i;
export const DEFAULT_PREFIX_RE = /^(?:default|默认(?:值|设备)?|communications|通信(?:设备)?)\s*[-–—:]\s*(.+)$/i;

export function stripDevicePrefix(label) {
  const clean = String(label || '').trim();
  const match = DEFAULT_PREFIX_RE.exec(clean);
  return match && match[1] ? match[1].trim() : clean;
}

export function extractDefaultSuffix(devices = [], kind = 'audioinput') {
  for (const d of devices) {
    if (d?.kind === kind && d.deviceId === 'default' && d.label) {
      const m = DEFAULT_PREFIX_RE.exec(String(d.label).trim());
      if (m && m[1]) return m[1].trim().toLowerCase();
    }
  }
  return '';
}

export function isSpeakerSinkSupported(AudioCtx = globalThis.AudioContext, AudioEl = globalThis.HTMLMediaElement) {
  return Boolean(typeof AudioCtx?.prototype?.setSinkId === 'function' || typeof AudioEl?.prototype?.setSinkId === 'function');
}

export function scoreSpeakerDevice(device, index = 0, { defaultSuffix = '' } = {}) {
  const label = String(device?.label || '').trim();
  const id = String(device?.deviceId || '');
  if (!id || id === 'default' || id === 'communications') {
    return { score: -10, tier: 'system', virtual: false, isSystemDefault: false };
  }
  let score = 16;
  let tier = 'standard';
  let virtual = false;
  if (!label) { score = 5; tier = 'unknown'; }
  else if (VIRTUAL_MIC_RE.test(label)) { score = -80; tier = 'virtual'; virtual = true; }
  else if (BT_HANDSFREE_RE.test(label)) { score = -18; tier = 'bluetooth_hf'; }
  else if (DEDICATED_SPEAKER_RE.test(label)) { score = 40; tier = 'dedicated'; }
  else if (BUILTIN_SPEAKER_RE.test(label)) { score = 24; tier = 'builtin'; }
  const isSystemDefault = Boolean(defaultSuffix && label && label.toLowerCase() === defaultSuffix);
  if (isSystemDefault && !virtual) score += 8;
  score -= index * 0.05;
  return { score: Math.round(score * 100) / 100, tier, virtual, isSystemDefault };
}

export function rankSpeakerDevices(devices = []) {
  const defaultSuffix = extractDefaultSuffix(devices, 'audiooutput');
  const seen = new Set();
  const ranked = [];
  let idx = 0;
  for (const d of devices) {
    if (!d || d.kind !== 'audiooutput') continue;
    const id = String(d.deviceId || '');
    if (!id || id === 'default' || id === 'communications' || seen.has(id)) continue;
    seen.add(id);
    const meta = scoreSpeakerDevice(d, idx++, { defaultSuffix });
    ranked.push({ id, deviceId: id, groupId: d.groupId || '', label: String(d.label || '').trim(), ...meta });
  }
  ranked.sort((a, b) => b.score - a.score);
  return ranked.map((item, pos) => ({ ...item, recommended: pos === 0 && !item.virtual }));
}

export function scoreMicDevice(device, index = 0, { defaultSuffix = '' } = {}) {
  const label = String(device?.label || '').trim();
  const id = String(device?.deviceId || '');
  if (!id || id === 'default' || id === 'communications') {
    return { score: -10, tier: 'system', virtual: false, isSystemDefault: false };
  }
  let score = 16;
  let tier = 'standard';
  let virtual = false;
  if (!label) { score = 5; tier = 'unknown'; }
  else if (VIRTUAL_MIC_RE.test(label)) { score = -80; tier = 'virtual'; virtual = true; }
  else if (BT_HANDSFREE_RE.test(label)) { score = -18; tier = 'bluetooth_hf'; }
  else if (DEDICATED_MIC_RE.test(label)) { score = 40; tier = 'dedicated'; }
  else if (ARRAY_MIC_RE.test(label)) { score = 24; tier = 'array'; }
  else if (WEBCAM_MIC_RE.test(label)) { score = 10; tier = 'webcam'; }
  const isSystemDefault = Boolean(defaultSuffix && label && label.toLowerCase() === defaultSuffix);
  if (isSystemDefault && !virtual) score += 8;
  score -= index * 0.05;
  return { score: Math.round(score * 100) / 100, tier, virtual, isSystemDefault };
}

export function rankMicDevices(devices = []) {
  const defaultSuffix = extractDefaultSuffix(devices, 'audioinput');
  const seen = new Set();
  const ranked = [];
  let idx = 0;
  for (const d of devices) {
    if (!d || d.kind !== 'audioinput') continue;
    const id = String(d.deviceId || '');
    if (!id || id === 'default' || id === 'communications' || seen.has(id)) continue;
    seen.add(id);
    const meta = scoreMicDevice(d, idx++, { defaultSuffix });
    ranked.push({ id, deviceId: id, groupId: d.groupId || '', label: String(d.label || '').trim(), ...meta });
  }
  ranked.sort((a, b) => b.score - a.score);
  return ranked.map((item, pos) => ({ ...item, recommended: pos === 0 && !item.virtual }));
}

export async function applySinkIdToTarget(target, sinkId = '') {
  if (!target || typeof target.setSinkId !== 'function') {
    return { ok: false, supported: false, applied: false, sinkId: '' };
  }
  const desired = String(sinkId || '').trim();
  try {
    await target.setSinkId(desired);
    return { ok: true, supported: true, applied: true, sinkId: desired };
  } catch (err) {
    if (desired) {
      try { await target.setSinkId(''); } catch { /* ignore fallback failure */ }
    }
    return {
      ok: false, supported: true, applied: false,
      fallback: Boolean(desired), sinkId: '', reason: err?.name || err?.message || 'sink_error',
    };
  }
}

export function resolveSystemDefaultDevice(devices = [], kind = 'audiooutput') {
  const defaultSuffix = extractDefaultSuffix(devices, kind);
  if (!defaultSuffix) return null;
  for (const d of devices) {
    if (!d || d.kind !== kind) continue;
    const id = String(d.deviceId || '');
    if (!id || id === 'default' || id === 'communications') continue;
    const label = String(d.label || '').trim();
    if (label && label.toLowerCase() === defaultSuffix) {
      return { id, deviceId: id, label, virtual: VIRTUAL_MIC_RE.test(label) };
    }
  }
  return null;
}

export function resolveEffectiveSpeakerSink({ pinnedId = '', devices = [] } = {}) {
  const pinned = String(pinnedId || '').trim();
  const ranked = rankSpeakerDevices(devices);
  const sysDefault = resolveSystemDefaultDevice(devices, 'audiooutput');
  const sysNonVirtual = sysDefault && !sysDefault.virtual ? sysDefault : null;
  const virtualFallback = sysDefault?.virtual ? (ranked.find((d) => !d.virtual) || null) : null;
  if (pinned) {
    const matched = ranked.find((d) => d.id === pinned);
    if (matched) {
      return { sinkId: pinned, mode: 'pinned', label: matched.label, missingPinned: false, systemDefault: sysNonVirtual };
    }
    if (ranked.length > 0) {
      return {
        sinkId: virtualFallback?.id || '',
        mode: 'system-fallback',
        label: virtualFallback?.label || sysNonVirtual?.label || '',
        missingPinned: true,
        systemDefault: sysNonVirtual,
      };
    }
    return { sinkId: pinned, mode: 'pinned', label: '', missingPinned: false, systemDefault: sysNonVirtual };
  }
  if (virtualFallback) {
    return {
      sinkId: virtualFallback.id,
      mode: 'system-avoid-virtual',
      label: virtualFallback.label,
      missingPinned: false,
      systemDefault: null,
    };
  }
  return {
    sinkId: '',
    mode: 'system',
    label: sysNonVirtual?.label || '',
    missingPinned: false,
    systemDefault: sysNonVirtual,
  };
}

export function buildSystemFirstMicCandidates({ preferredId = '', devices = [], baseAudio = {}, skipIds = [] } = {}) {
  const skip = new Set(skipIds || []);
  const ranked = rankMicDevices(devices);
  const candidates = [];
  const addedIds = new Set();
  const push = (id, label, constraints, extra = {}) => {
    if (id) addedIds.add(id);
    candidates.push({ id, deviceId: id, label, constraints, ...extra });
  };
  if (preferredId && !skip.has(preferredId)) {
    const known = ranked.find((d) => d.id === preferredId);
    push(preferredId, known?.label || '', { ...baseAudio, deviceId: { exact: preferredId } }, { preferred: true });
  }
  const sysDef = resolveSystemDefaultDevice(devices, 'audioinput');
  if (sysDef && !sysDef.virtual && !skip.has(sysDef.id) && !addedIds.has(sysDef.id)) {
    push(sysDef.id, sysDef.label, { ...baseAudio, deviceId: { exact: sysDef.id } }, { isSystemDefault: true });
  } else if (!preferredId && !sysDef) {
    push('', '', { ...baseAudio, deviceId: { ideal: 'default' } }, { isSystemDefault: true });
  }
  const hasReal = ranked.some((d) => !d.virtual && !skip.has(d.id));
  for (const d of ranked) {
    if (addedIds.has(d.id) || skip.has(d.id) || (d.virtual && hasReal)) continue;
    push(d.id, d.label, { ...baseAudio, deviceId: { exact: d.id } });
  }
  push('', '', { ...baseAudio });
  return candidates;
}

export function watchAudioDeviceChanges(onChange, { debounceMs = 160, mediaDevices = globalThis.navigator?.mediaDevices } = {}) {
  if (typeof onChange !== 'function' || typeof mediaDevices?.addEventListener !== 'function') return () => {};
  let timer = 0;
  let disposed = false;
  const handler = () => {
    if (disposed) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = 0;
      if (!disposed) onChange();
    }, debounceMs);
  };
  mediaDevices.addEventListener('devicechange', handler);
  return () => {
    disposed = true;
    clearTimeout(timer);
    timer = 0;
    try { mediaDevices.removeEventListener('devicechange', handler); } catch { /* ignore */ }
  };
}
