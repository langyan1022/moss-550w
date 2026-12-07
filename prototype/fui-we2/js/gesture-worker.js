/**
 * Off-main-thread Web Worker running MediaPipe HandLandmarker on ImageBitmaps.
 *
 * Uses WASM SIMD CPU delegate by default (zero VRAM/WebGL2 contention with the
 * 550W OffscreenCanvas renderer on 8 GiB laptops) and automatically falls back
 * from GPU to CPU whenever GPU delegate is requested and unavailable.
 */
let tracker = null;
let activeDelegate = 'CPU';

async function createTracker(files, modelAssetPath, preferredDelegate) {
  const order = preferredDelegate === 'GPU' ? ['GPU', 'CPU'] : ['CPU', 'GPU'];
  let lastErr = null;
  for (const delegate of order) {
    try {
      const instance = await trackerCtor.createFromOptions(files, {
        baseOptions: { modelAssetPath, delegate },
        runningMode: 'VIDEO',
        numHands: 1,
        minHandDetectionConfidence: 0.45,
        minHandPresenceConfidence: 0.45,
        minTrackingConfidence: 0.45,
      });
      activeDelegate = delegate;
      return instance;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('hand_landmarker_init_failed');
}

let trackerCtor = null;

self.addEventListener('message', async (ev) => {
  const msg = ev.data || {};
  if (msg.type === 'init') {
    try {
      const assets = msg.assets || '/conversation-assets/hand-gesture';
      const { FilesetResolver, HandLandmarker } = await import(`${assets}/vision_bundle.mjs`);
      trackerCtor = HandLandmarker;
      const files = await FilesetResolver.forVisionTasks(`${assets}/wasm`);
      const preferred = msg.delegate === 'GPU' ? 'GPU' : 'CPU';
      tracker = await createTracker(files, `${assets}/hand_landmarker.task`, preferred);
      self.postMessage({ type: 'ready', delegate: activeDelegate });
    } catch (err) {
      self.postMessage({ type: 'error', message: err?.message || 'worker_init_failed' });
    }
    return;
  }

  if (msg.type === 'frame') {
    const bitmap = msg.bitmap;
    if (!tracker || !bitmap) {
      try { bitmap?.close?.(); } catch { /* ignore */ }
      self.postMessage({ type: 'landmarks', hand: null, inferMs: 0 });
      return;
    }
    const t0 = performance.now();
    try {
      const detected = tracker.detectForVideo(bitmap, msg.ts || t0);
      const hand = detected?.landmarks?.[0] || null;
      const handedness = detected?.handednesses?.[0]?.[0]?.categoryName || '';
      const inferMs = Math.max(0, Math.round(performance.now() - t0));
      self.postMessage({ type: 'landmarks', hand, handedness, inferMs });
    } catch (err) {
      self.postMessage({ type: 'fatal', message: err?.message || 'worker_detect_failed' });
    } finally {
      try { bitmap.close(); } catch { /* ignore */ }
    }
    return;
  }

  if (msg.type === 'close') {
    try { tracker?.close?.(); } catch { /* ignore */ }
    tracker = null;
  }
});
