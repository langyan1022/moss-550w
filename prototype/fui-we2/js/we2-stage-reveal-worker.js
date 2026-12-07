/**
 * WE2 550W Stage Reveal Worker Wrapper (/we2-stage/moss-render.js).
 *
 * Wraps the locked /conversation-assets/moss-render.js via Three.js r180's
 * self.__THREE_DEVTOOLS__ observe hook without modifying any locked asset.
 * Listens on BroadcastChannel('we2-550w-stage') for zero-reload live commands:
 *   - we2-reveal      : switch between solid / wire / pulse / assembly (0ms cache)
 *   - we2-rail        : toggle overhead rail ('mount' exteriorGroup) live
 *   - we2-pause       : pause/resume WebGL draws when entity layer is offscreen
 *   - we2-wire-color  : sync contour wireframe tint with active WE2 data-scene
 */
const url = new URL(import.meta.url);
const lockedUrl = new URL('/conversation-assets/moss-render.js', url);
if (url.searchParams.has('v')) lockedUrl.searchParams.set('v', url.searchParams.get('v'));

const CHANNEL_NAME = 'we2-550w-stage';
const pending = [];
self.onmessage = (event) => {
  if (pending.length === 64) pending.splice(1, 1);
  pending.push(event);
};

let revealState = {
  mode: 'pulse',
  phase: 'waiting',
  progress: 0,
  lineSegments: 0,
  railHidden: false,
  software: false,
};
const revealHistory = [];
const assemblySteps = [];
let stopObserving = () => {};
let lastOptics = null;
let sentPhase = '';
const originalPostMessage = self.postMessage;
const postToView = originalPostMessage.bind(self);

let channel = null;
try {
  if (typeof BroadcastChannel === 'function') {
    channel = new BroadcastChannel(CHANNEL_NAME);
  }
} catch {
  channel = null;
}

function broadcastState(state) {
  if (!channel) return;
  try {
    channel.postMessage({
      type: 'we2-reveal-state',
      phase: state.phase,
      mode: state.mode,
      progress: state.progress,
      lineSegments: state.lineSegments,
      railHidden: state.railHidden,
      software: Boolean(state.software),
      part: state.assembly?.part || '',
    });
  } catch {
    // Channel may be closed during teardown.
  }
}

function postOptics(message, transferArgs = [], phaseOnly = false) {
  const phase = revealState.phase;
  const next = phase === sentPhase
    ? message
    : {
        ...message,
        optics: { ...message.optics, modelReveal: { phase, phaseOnly } },
      };
  postToView(next, ...transferArgs);
  sentPhase = phase;
}

self.postMessage = (message, ...transferArgs) => {
  if (message?.type === 'optics') {
    lastOptics = { type: 'optics', optics: message.optics, grip: message.grip };
    return postOptics(message, transferArgs);
  }
  if (message?.type === 'ready' && !captured && revealState.phase === 'waiting') {
    showSolid('unavailable');
  }
  return postToView(message, ...transferArgs);
};

function onState(state) {
  const part = state.assembly?.part;
  if (state.phase === 'sweep' && part && assemblySteps.at(-1) !== part) {
    assemblySteps.push(part);
  }
  if (revealHistory.at(-1)?.phase !== state.phase) {
    const { phase, progress, lineSegments } = state;
    revealHistory.push({ phase, progress, lineSegments, ms: performance.now() });
    if (lastOptics) {
      queueMicrotask(() => {
        if (revealState.phase !== sentPhase) postOptics(lastOptics, [], true);
      });
    }
  }
  revealState = { ...revealState, ...state };
  broadcastState(revealState);
}

function showSolid(reason) {
  onState({
    phase: 'solid',
    mode: 'solid',
    progress: 1,
    lineSegments: revealState.lineSegments || 0,
    railHidden: revealState.railHidden,
    reason,
  });
}

let reveal = null;
let locked = null;
let captured = false;

try {
  const revealUrl = url.pathname.startsWith('/we2-stage/')
    ? new URL('/fui-we2/js/reveal/we2-stage-reveal.js', url)
    : new URL('../js/reveal/we2-stage-reveal.js', url);
  const { createWe2StageReveal } = await import(revealUrl.href);
  reveal = createWe2StageReveal({
    onState,
    initialMode: 'pulse',
    initialRailHidden: false,
    holdUntilHandoff: true,
  });

  if (typeof CustomEvent !== 'function') {
    showSolid('unavailable');
  } else {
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
        if (rendering || typeof locked?.inspectScene !== 'function') return next(scene, camera);
        rendering = true;
        try {
          return reveal.render(next, renderer, scene, camera);
        } finally {
          rendering = false;
        }
      };
      captured = true;
    }
  }
} catch {
  showSolid('unavailable');
}

if (channel) {
  channel.onmessage = ({ data }) => {
    if (!data || typeof data !== 'object' || !reveal) return;
    if (data.type === 'we2-reveal') {
      reveal.setRevealMode(data.mode, {
        color: data.color,
        forceSoftware: data.forceSoftware,
        hold: Boolean(data.hold),
      });
    } else if (data.type === 'we2-boot-handoff') {
      reveal.releaseHandoff({
        mode: data.mode,
        color: data.color,
        forceSoftware: data.forceSoftware,
        seamlessBoot: Boolean(data.seamlessBoot),
      });
    } else if (data.type === 'we2-rail') {
      reveal.setRailHidden(Boolean(data.hidden), {
        explicit: data.explicit !== false,
      });
    } else if (data.type === 'we2-pause') {
      reveal.setPaused(Boolean(data.paused));
    } else if (data.type === 'we2-wire-color') {
      reveal.setWireColor(Number(data.color));
    } else if (data.type === 'we2-export-contours') {
      const snapshot = reveal.exportContours?.();
      try {
        channel.postMessage({ type: 'we2-contours-snapshot', snapshot });
      } catch {
        // Ignore channel errors.
      }
    }
  };
  try {
    channel.postMessage({ type: 'we2-worker-hello' });
  } catch {
    // Ignore early channel errors.
  }
}

locked = await import(lockedUrl.href);
const lockedHandler = self.onmessage;
self.onmessage = (event) => {
  const { type, status, detail } = event.data ?? {};
  if ((type === 'init' || type === 'status') && reveal) {
    try {
      reveal.setStatus(status);
    } catch {
      showSolid('unavailable');
    }
  }
  if (type === 'signal' && reveal) {
    reveal.setFirstVoice(Boolean(detail?.firstVoice));
  }
  lockedHandler.call(self, event);
};
for (const event of pending) self.onmessage(event);
pending.length = 0;

export function inspectScene() {
  const scene = locked?.inspectScene?.();
  if (!scene) return null;
  if (scene.ready && !captured && revealState.phase === 'waiting') showSolid('unavailable');
  return {
    ...scene,
    reveal: { ...(reveal?.getState?.() || revealState) },
    revealHistory: revealHistory.slice(),
    assemblySteps: assemblySteps.slice(),
  };
}
