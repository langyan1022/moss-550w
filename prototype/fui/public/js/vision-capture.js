/**
 * Pure helpers for MOSS 550W AI Vision capture:
 *  - Screen/window frame capture via getDisplayMedia (always stops all tracks)
 *  - Live camera <video> frame capture (CAM-IN -> MOSS vision)
 *  - Clipboard image extraction on Ctrl+V
 * Pure module: zero bare DOM selector queries.
 */

function fail(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function estimateDataUrlBytes(dataUrl) {
  const commaIdx = dataUrl.indexOf(',');
  const payload = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;
  const pad = payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0;
  return Math.max(1, Math.floor((payload.length * 3) / 4) - pad);
}

function stopStreamTracks(stream) {
  const tracks = typeof stream?.getTracks === 'function' ? stream.getTracks() : [];
  for (const track of tracks) {
    try { track?.stop?.(); } catch { /* ignore */ }
  }
}

function renderVideoToPng(videoEl, { doc, maxWidth, prefix }) {
  const targetDoc = doc || videoEl?.ownerDocument || globalThis.document;
  if (!targetDoc || typeof targetDoc.createElement !== 'function') {
    throw fail('Document canvas factory is unavailable.', 'NO_DOCUMENT');
  }
  const srcW = Number(videoEl?.videoWidth) || 0;
  const srcH = Number(videoEl?.videoHeight) || 0;
  if (srcW <= 0 || srcH <= 0) throw fail('Video dimensions are not available.', 'VIDEO_NOT_READY');
  const limit = Number.isFinite(maxWidth) && maxWidth > 0 ? maxWidth : srcW;
  const scale = srcW > limit ? limit / srcW : 1;
  const width = Math.max(1, Math.round(srcW * scale));
  const height = Math.max(1, Math.round(srcH * scale));
  const canvas = targetDoc.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext?.('2d');
  if (!ctx || typeof ctx.drawImage !== 'function' || typeof canvas.toDataURL !== 'function') {
    throw fail('2D canvas rendering context is unavailable.', 'NO_CANVAS_CTX');
  }
  ctx.drawImage(videoEl, 0, 0, width, height);
  const data_b64 = canvas.toDataURL('image/png');
  if (typeof data_b64 !== 'string' || !data_b64.startsWith('data:image/')) {
    throw fail('Failed to encode captured frame as PNG.', 'ENCODE_FAILED');
  }
  return {
    name: `${prefix}-${Date.now()}.png`,
    mime: 'image/png',
    size: estimateDataUrlBytes(data_b64),
    data_b64,
    width,
    height,
  };
}

function waitForFirstFrame(videoEl, timeoutMs = 2500) {
  const hasFrame = () => Number(videoEl.videoWidth) > 0 && Number(videoEl.videoHeight) > 0;
  if (Number(videoEl.readyState) >= 2 && hasFrame()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let settled = false;
    let graceTimer = null;
    const cleanup = () => {
      clearTimeout(hardTimer);
      clearTimeout(graceTimer);
      for (const [ev, fn] of [['loadeddata', onFrame], ['canplay', onFrame], ['loadedmetadata', onMeta], ['error', onError]]) {
        videoEl.removeEventListener?.(ev, fn);
      }
    };
    const finish = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err); else resolve();
    };
    const onFrame = () => { if (hasFrame()) finish(); };
    const onMeta = () => {
      if (!hasFrame()) return;
      if (Number(videoEl.readyState) >= 2) { finish(); return; }
      clearTimeout(graceTimer);
      graceTimer = setTimeout(() => { if (hasFrame()) finish(); }, 120);
    };
    const onError = () => finish(fail('Failed to read video frame from display stream.', 'VIDEO_ERROR'));
    const hardTimer = setTimeout(() => {
      if (hasFrame()) finish();
      else finish(fail('Timed out waiting for screen capture frame.', 'CAPTURE_TIMEOUT'));
    }, Math.min(3000, Math.max(50, Number(timeoutMs) || 2500)));
    videoEl.addEventListener?.('loadeddata', onFrame);
    videoEl.addEventListener?.('canplay', onFrame);
    videoEl.addEventListener?.('loadedmetadata', onMeta);
    videoEl.addEventListener?.('error', onError);
    if (hasFrame() && Number(videoEl.readyState) >= 2) finish();
  });
}

export async function captureScreenPng({ mediaDevices, doc, maxWidth = 1440 } = {}) {
  const devices = mediaDevices || globalThis.navigator?.mediaDevices;
  if (typeof devices?.getDisplayMedia !== 'function') {
    throw fail('Screen capture is unavailable in this browser.', 'UNAVAILABLE');
  }
  const targetDoc = doc || globalThis.document;
  if (!targetDoc || typeof targetDoc.createElement !== 'function') {
    throw fail('Document factory is unavailable for screen capture.', 'NO_DOCUMENT');
  }
  const stream = await devices.getDisplayMedia({ video: { frameRate: 1 }, audio: false });
  const video = targetDoc.createElement('video');
  try {
    video.muted = true;
    video.playsInline = true;
    video.srcObject = stream;
    const frameReady = waitForFirstFrame(video, 2500);
    try { await Promise.resolve(video.play?.()).catch(() => {}); } catch { /* ignore */ }
    await frameReady;
    return renderVideoToPng(video, { doc: targetDoc, maxWidth, prefix: 'screen' });
  } finally {
    stopStreamTracks(stream);
    try { video.srcObject = null; } catch { /* ignore */ }
  }
}

export function captureVideoFramePng(videoEl, { doc, maxWidth = 1280 } = {}) {
  if (!videoEl || Number(videoEl.readyState) < 2 || Number(videoEl.videoWidth) <= 0 || Number(videoEl.videoHeight) <= 0) {
    throw fail('Camera video element is not ready.', 'VIDEO_NOT_READY');
  }
  return renderVideoToPng(videoEl, { doc, maxWidth, prefix: 'camera' });
}

export function extractClipboardImageFile(clipboardData) {
  for (const item of clipboardData?.items || []) {
    if (item && (item.kind === 'file' || !item.kind) && typeof item.type === 'string' && item.type.startsWith('image/')) {
      const file = typeof item.getAsFile === 'function' ? item.getAsFile() : null;
      if (file) return file;
    }
  }
  for (const file of clipboardData?.files || []) {
    if (file && typeof file.type === 'string' && file.type.startsWith('image/')) return file;
  }
  return null;
}
