// The stage entry stays byte-identical. Its sibling worker URL selects this wrapper.
const url = new URL(import.meta.url);
const mode = url.pathname === '/conversation-assets/stage/assembly/moss-render.js' ? 'assembly' : 'pulse';
const lockedUrl = new URL('/conversation-assets/moss-render.js', url);
if (url.searchParams.has('v')) lockedUrl.searchParams.set('v', url.searchParams.get('v'));

const pending = [];
self.onmessage = event => {
  // The locked entry sends init first. Keep it if loading delays other updates.
  if (pending.length === 64) pending.splice(1, 1);
  pending.push(event);
};

let revealState = { mode, phase: 'waiting', progress: 0, lineSegments: 0 };
const revealHistory = [];
const assemblySteps = [];
let restoreRenderer = () => {};
let stopObserving = () => {};
let lastOptics, sentPhase, lastSentProgress = -1;
const originalPostMessage = self.postMessage;
const postToView = originalPostMessage.bind(self);

function postOptics(message, transferArgs = [], phaseOnly = false) {
  const phase = revealState.phase;
  const progress = Number.isFinite(revealState.progress) ? Math.round(revealState.progress * 100) / 100 : 0;
  const shouldTag = phase !== sentPhase || (phase === 'sweep' && Math.abs(progress - lastSentProgress) >= 0.03);
  const next = !shouldTag ? message : {
    ...message,
    optics: {
      ...message.optics,
      modelReveal: {
        phase,
        phaseOnly,
        mode,
        progress,
        part: revealState.assembly?.part || '',
      },
    },
  };
  postToView(next, ...transferArgs);
  sentPhase = phase;
  lastSentProgress = progress;
  if (phase === 'solid') {
    self.postMessage = originalPostMessage;
    lastOptics = null;
  }
}

// The locked viewer forwards its optics detail to this worker's own canvas.
self.postMessage = (message, ...transferArgs) => {
  if (message?.type === 'optics') {
    lastOptics = { type: 'optics', optics: message.optics, grip: message.grip };
    return postOptics(message, transferArgs);
  }
  if (message?.type === 'ready' && !captured && revealState.phase === 'waiting') showSolid('unavailable');
  return postToView(message, ...transferArgs);
};

function onState(state) {
  const part = state.assembly?.part;
  if (state.phase === 'sweep' && part && assemblySteps.at(-1) !== part) assemblySteps.push(part);
  if (revealHistory.at(-1)?.phase !== state.phase) {
    const { phase, progress, lineSegments } = state;
    revealHistory.push({ phase, progress, lineSegments, ms: performance.now() });
    // Prefer fresh telemetry from the same draw. If the camera stood still,
    // forward just the phase with the last measured optics.
    if (lastOptics) queueMicrotask(() => {
      if (revealState.phase !== sentPhase) postOptics(lastOptics, [], true);
    });
  }
  revealState = { ...state, mode };
  if (state.phase === 'sweep' && lastOptics && Math.abs((state.progress || 0) - lastSentProgress) >= 0.04) {
    queueMicrotask(() => {
      if (revealState.phase === 'sweep') postOptics(lastOptics, [], true);
    });
  }
  if (state.phase === 'solid') {
    restoreRenderer();
    stopObserving();
  }
}

function showSolid(reason) {
  onState({ phase: 'solid', progress: 1, lineSegments: 0, reason });
}

let reveal;
let locked;
let captured = false;
try {
  const { createStageModelReveal } = await import('/js/stage-model-reveal.js');
  reveal = createStageModelReveal({ onState, mode });
  if (typeof CustomEvent !== 'function') showSolid('unavailable');
  else if (revealState.phase !== 'solid') {
    // Three r180 supplies its live renderer to the DevTools observe hook in this worker.
    const existing = self.__THREE_DEVTOOLS__;
    const observer = existing ?? new EventTarget();
    observer.addEventListener('observe', captureRenderer);
    if (!existing) self.__THREE_DEVTOOLS__ = observer;
    stopObserving = () => {
      observer.removeEventListener('observe', captureRenderer);
      if (!existing && self.__THREE_DEVTOOLS__ === observer) delete self.__THREE_DEVTOOLS__;
    };

    function captureRenderer({ detail: renderer }) {
      if (!renderer?.isWebGLRenderer || typeof renderer.render !== 'function') return;
      stopObserving();
      const original = renderer.render;
      const next = original.bind(renderer);
      let rendering = false;
      renderer.render = (scene, camera) => {
        // The worker defines its inspection function after installing the real model.
        if (rendering || typeof locked?.inspectScene !== 'function') return next(scene, camera);
        rendering = true;
        try {
          return reveal.render(next, renderer, scene, camera);
        } finally {
          rendering = false;
        }
      };
      restoreRenderer = () => { renderer.render = original; };
      captured = true;
    }
  }
} catch {
  showSolid('unavailable');
}

locked = await import(lockedUrl.href);
const lockedHandler = self.onmessage;
self.onmessage = event => {
  const { type, status, detail } = event.data ?? {};
  if ((type === 'init' || type === 'status') && revealState.phase !== 'solid') {
    try {
      reveal.setStatus(status);
      if (type === 'init' && status.reduced && revealState.phase !== 'solid') showSolid('reduced');
    } catch {
      showSolid('unavailable');
    }
  }
  if (type === 'signal' && revealState.phase !== 'solid') reveal?.setFirstVoice?.(Boolean(detail?.firstVoice));
  lockedHandler.call(self, event);
};
for (const event of pending) self.onmessage(event);
pending.length = 0;

export function inspectScene() {
  const scene = locked.inspectScene?.();
  if (!scene) return null;
  if (scene.ready && !captured && revealState.phase !== 'solid') showSolid('unavailable');
  return { ...scene, reveal: { ...revealState }, revealHistory: revealHistory.slice(), assemblySteps: assemblySteps.slice() };
}
