/**
 * Smart real-time microphone ranking, best-device selection, and live failover.
 * Pure ranking and setSinkId primitives live in shared ../../../fui-core/audio-routing.js.
 */
import {
  VIRTUAL_MIC_RE,
  DEDICATED_MIC_RE,
  BT_HANDSFREE_RE,
  ARRAY_MIC_RE,
  WEBCAM_MIC_RE,
  DEDICATED_SPEAKER_RE,
  BUILTIN_SPEAKER_RE,
  DEFAULT_PREFIX_RE,
  extractDefaultSuffix,
  isSpeakerSinkSupported,
  scoreSpeakerDevice,
  rankSpeakerDevices,
  scoreMicDevice,
  rankMicDevices,
  applySinkIdToTarget,
} from '../../../fui-core/audio-routing.js';

export {
  extractDefaultSuffix,
  isSpeakerSinkSupported,
  scoreSpeakerDevice,
  rankSpeakerDevices,
  scoreMicDevice,
  rankMicDevices,
  applySinkIdToTarget,
};

export function buildCandidateConstraints({ preferredId = '', devices = [], baseAudio = {}, skipIds = [] } = {}) {
  const skip = new Set(skipIds || []);
  const ranked = rankMicDevices(devices);
  const candidates = [];
  const addedIds = new Set();

  if (preferredId && !skip.has(preferredId)) {
    const known = ranked.find((d) => d.id === preferredId);
    candidates.push({
      deviceId: preferredId,
      label: known?.label || '',
      tier: known?.tier || 'pinned',
      score: known?.score ?? 100,
      preferred: true,
      constraints: { ...baseAudio, deviceId: { exact: preferredId } },
    });
    addedIds.add(preferredId);
  }

  for (const d of ranked) {
    if (addedIds.has(d.id) || skip.has(d.id)) continue;
    // Skip virtual loopback traps as long as non-virtual hardware exists.
    if (d.virtual && ranked.some((other) => !other.virtual && !skip.has(other.id))) continue;
    candidates.push({
      deviceId: d.id,
      label: d.label,
      tier: d.tier,
      score: d.score,
      preferred: false,
      fallbackFromPreferred: Boolean(preferredId),
      constraints: { ...baseAudio, deviceId: { exact: d.id } },
    });
    addedIds.add(d.id);
  }

  // Always end with browser/system default unconstrained audio as last resort.
  candidates.push({
    deviceId: '',
    label: '',
    tier: 'system',
    score: -50,
    preferred: false,
    fallbackFromPreferred: Boolean(preferredId),
    constraints: { ...baseAudio },
  });
  return candidates;
}

function isPermissionError(err) {
  return Boolean(err && (
    err.name === 'NotAllowedError'
    || err.name === 'PermissionDeniedError'
    || err.name === 'SecurityError'
  ));
}

export async function openBestMicStream({ preferredId = '', baseAudio = {}, skipIds = [], onSelected, signal } = {}) {
  if (!navigator.mediaDevices?.getUserMedia) {
    const err = new Error('Microphone API unavailable');
    err.name = 'NotSupportedError';
    throw err;
  }

  const audioBase = {
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
    ...baseAudio,
  };
  function open(audio) {
    signal?.throwIfAborted();
    return navigator.mediaDevices.getUserMedia({ audio });
  }
  function checkStream(stream) {
    if (signal?.aborted) {
      stream.getTracks().forEach(t => t.stop());
      signal.throwIfAborted();
    }
    return stream;
  }
  let devices = [];
  try {
    devices = (await navigator.mediaDevices.enumerateDevices()) || [];
  } catch {
    devices = [];
  }

  const hadBlankLabels = devices.some((d) => d.kind === 'audioinput' && !d.label);
  const candidates = buildCandidateConstraints({ preferredId, devices, baseAudio: audioBase, skipIds });
  let lastErr = null;
  let opened = null;
  let pickedMeta = null;
  const failedIds = [];

  for (const cand of candidates) {
    try {
      const stream = checkStream(await open(cand.constraints));
      const track = stream.getAudioTracks()[0];
      if (!track || track.readyState !== 'live') {
        stream.getTracks().forEach((t) => t.stop());
        if (cand.deviceId) failedIds.push(cand.deviceId);
        continue;
      }
      const settings = typeof track.getSettings === 'function' ? track.getSettings() : {};
      opened = stream;
      pickedMeta = {
        deviceId: settings.deviceId || cand.deviceId || '',
        label: track.label || cand.label || '',
        tier: cand.tier,
        score: cand.score,
        autoSelected: !preferredId,
        fallbackFromPreferred: Boolean(cand.fallbackFromPreferred),
      };
      break;
    } catch (err) {
      signal?.throwIfAborted();
      if (isPermissionError(err)) throw err;
      if (cand.deviceId) failedIds.push(cand.deviceId);
      lastErr = err;
    }
  }

  if (!opened) {
    throw lastErr || new Error('没有可用的麦克风输入设备。');
  }

  const release = () => opened.getTracks().forEach(t => t.stop());
  signal?.addEventListener('abort', release, { once: true });
  try {
    // First-time permission grants can reveal a better microphone in AUTO mode.
    try {
      devices = (await navigator.mediaDevices.enumerateDevices()) || devices;
    } catch { /* ignore */ }
    signal?.throwIfAborted();

    const skipSet = new Set([...(skipIds || []), ...failedIds]);
    if (!preferredId && hadBlankLabels && devices.length) {
      const ranked = rankMicDevices(devices);
      const cur = ranked.find((d) => d.id === pickedMeta.deviceId) || null;
      const best = ranked.find((d) => !d.virtual && !skipSet.has(d.id)) || null;
      if (best && best.id !== pickedMeta.deviceId && (!cur || cur.virtual || best.score >= cur.score + 8)) {
        try {
          const better = checkStream(await open({ ...audioBase, deviceId: { exact: best.id } }));
          const bTrack = better.getAudioTracks()[0];
          if (bTrack && bTrack.readyState === 'live') {
            release();
            opened = better;
            const bSet = typeof bTrack.getSettings === 'function' ? bTrack.getSettings() : {};
            pickedMeta = {
              deviceId: bSet.deviceId || best.id,
              label: bTrack.label || best.label,
              tier: best.tier,
              score: best.score,
              autoSelected: true,
              fallbackFromPreferred: false,
            };
          } else {
            better.getTracks().forEach((t) => t.stop());
            failedIds.push(best.id);
          }
        } catch {
          signal?.throwIfAborted();
          failedIds.push(best.id);
        }
      }
    }
    const track = opened.getAudioTracks()[0];
    onSelected?.({ ...pickedMeta, devices, failedIds });
    return { stream: opened, track, meta: pickedMeta, devices, failedIds };
  } finally {
    signal?.removeEventListener('abort', release);
  }
}

export function watchBestMicChange({
  getPreferredId,
  getActiveDeviceId,
  getSkipIds,
  isTrackLive,
  onUpgradeOrFailover,
  onDevicesChanged,
} = {}) {
  const md = navigator.mediaDevices;
  if (!md?.addEventListener) return () => {};
  let timer = 0;

  const evaluate = async () => {
    let devices = [];
    try {
      devices = (await md.enumerateDevices()) || [];
    } catch {
      return;
    }
    const ranked = rankMicDevices(devices);
    onDevicesChanged?.(ranked);

    const activeId = String(getActiveDeviceId?.() || '');
    if (!activeId) return;
    const preferredId = String(getPreferredId?.() || '');
    const skipSet = new Set(getSkipIds?.() || []);
    const isAlias = activeId === 'default' || activeId === 'communications';
    const activeEntry = isAlias ? null : ranked.find((d) => d.id === activeId);
    const best = ranked.find((d) => !d.virtual && !skipSet.has(d.id)) || ranked.find((d) => !skipSet.has(d.id)) || ranked[0] || null;

    if (!isAlias && !activeEntry) {
      onUpgradeOrFailover?.({ reason: 'unplugged', target: best, ranked });
      return;
    }
    if (isAlias && isTrackLive && !isTrackLive()) {
      onUpgradeOrFailover?.({ reason: 'unplugged', target: best, ranked });
      return;
    }
    const pinnedMissing = Boolean(preferredId && ranked.some((d) => d.label) && !ranked.some((d) => d.id === preferredId));
    if ((!preferredId || pinnedMissing) && best && !best.virtual && !skipSet.has(best.id) && best.id !== activeId) {
      if (!activeEntry || activeEntry.virtual || best.score >= activeEntry.score + 12) {
        onUpgradeOrFailover?.({ reason: 'better_device', target: best, current: activeEntry, ranked });
      }
    }
  };

  const onDeviceChange = () => {
    clearTimeout(timer);
    timer = setTimeout(() => { void evaluate(); }, 260);
  };
  md.addEventListener('devicechange', onDeviceChange);
  return () => {
    clearTimeout(timer);
    md.removeEventListener('devicechange', onDeviceChange);
  };
}
