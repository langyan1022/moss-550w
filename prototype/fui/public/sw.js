const MOSS_CACHE_PREFIX = 'moss-fui-';
const MOSS_CACHE = `${MOSS_CACHE_PREFIX}v12.11-shell-v1`;
const PUSH_SESSION_CACHE = 'moss-push-session-v1';
const PUSH_OWNER_KEY = '/moss-push-owner';
const PRECACHE_URLS = [
  '/mobile',
  '/vendor/fui.css',
  '/styles/console.css',
  '/styles/console-neural.css',
  '/styles/console-emotion-think.css',
  '/styles/fonts.css',
  '/vendor/logos/550w.svg',
  '/vendor/logos/ueg-emblem.svg',
  '/fui-core/audio-routing.js',
  '/fui-core/cognition-catalog.js',
  '/fui-core/media-utils.js',
  '/fui-core/oled-log-bridge.js',
  '/fui-core/safe-eval.js',
  '/fui-core/speech-utils.js',
  '/fui-core/streaming-vox-queue.js',
  '/fui-core/text-utils.js',
  '/fui-core/vox-arbiter.js',
  '/js/mobile.js',
  '/js/i18n.js',
  '/js/dialogue-markdown.js',
  '/js/brain/gen-widget.js',
  '/js/weather-submission.js',
  '/js/safe-web.js',
  '/js/mic-selector.js',
  '/js/hud/utils.js',
  '/js/hud/media-embed-deck.js',
  '/js/mobile/auth-session.js',
  '/js/mobile/event-stream.js',
  '/js/mobile/voice-bridge.js',
  '/js/mobile/tactical-ui.js',
  '/js/mobile/media-bar.js',
  '/js/mobile/pwa-push-mcp.js',
  '/js/mobile/bilibili-turn-view.js',
  '/js/mobile/delegated-vox-queue.js',
];

const IMMUTABLE_EXT_RE = /\.(?:glb|bin|wasm|tflite|task|svg|woff2?|png|webp)$/i;
const SHELL_EXT_RE = /\.(?:css|js|mjs|html)$/i;

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(MOSS_CACHE)
      .then((cache) => cache.addAll(PRECACHE_URLS.map((url) => new Request(url, { cache: 'reload' }))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys
        .filter((key) => key.startsWith(MOSS_CACHE_PREFIX) && key !== MOSS_CACHE)
        .map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (req.method === 'POST' && url.pathname === '/api/auth/logout') {
    event.respondWith(fetch(req).then(async (response) => {
      if (response.ok && !response.redirected) {
        await caches.open(PUSH_SESSION_CACHE).then(clearPushOwner).catch(() => {});
      }
      return response;
    }));
    return;
  }
  if (req.method !== 'GET') return;
  if (url.searchParams.has('theme')) return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/media/') || url.pathname.startsWith('/drafts/')) return;
  if (url.pathname === '/sw.js' || url.pathname === '/manifest.webmanifest') return;

  // Heavy 3D binaries, WASM, models, SVGs, and fonts: Cache-First + background revalidation
  if (IMMUTABLE_EXT_RE.test(url.pathname)) {
    event.respondWith(
      caches.open(MOSS_CACHE).then(async (cache) => {
        const hit = await cache.match(req);
        const net = fetch(req).then((resp) => {
          if (resp && resp.ok && resp.status === 200) {
            void cache.put(req, resp.clone());
          }
          return resp;
        }).catch(() => hit);
        return hit || net;
      }),
    );
    return;
  }

  // App shell HTML/JS/CSS (preserving fresh updates on upgrade with offline cache fallback)
  if (url.pathname.startsWith('/conversation-assets/') || SHELL_EXT_RE.test(url.pathname) || url.pathname === '/mobile') {
    event.respondWith(
      caches.open(MOSS_CACHE).then(async (cache) => {
        try {
          const resp = await fetch(req);
          if (resp && resp.ok && resp.status === 200) {
            void cache.put(req, resp.clone());
          }
          return resp;
        } catch {
          const hit = await cache.match(req);
          if (hit) return hit;
          throw new Error('Offline and not cached');
        }
      }),
    );
  }
});

async function readPushOwner(state) {
  return (await state.match(PUSH_OWNER_KEY))?.text();
}

async function clearPushOwner(state) {
  await state.delete(PUSH_OWNER_KEY);
  for (const notification of await self.registration.getNotifications()) notification.close();
}

async function fetchPushIdentity() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3500);
  try {
    const response = await fetch('/api/auth/status', {
      cache: 'no-store', credentials: 'same-origin', redirect: 'manual', signal: controller.signal,
    });
    return response.ok ? (await response.json().catch(() => ({}))) ?? {} : {};
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

self.addEventListener('push', (event) => {
  event.waitUntil((async () => {
    let payload;
    try { payload = event.data?.json(); } catch { return; }
    const owner = payload?.owner_code;
    if (typeof owner !== 'string' || !owner.trim()) return;
    const state = await caches.open(PUSH_SESSION_CACHE);
    if (await readPushOwner(state) !== owner) return;
    const identity = await fetchPushIdentity();
    if (await readPushOwner(state) !== owner) return;
    const icons = {
      icon: '/vendor/logos/550w.svg',
      badge: '/vendor/logos/550w.svg',
    };
    if (identity === null) {
      await self.registration.showNotification('MOSS 550W', {
        ...icons, body: '有一条新的状态提醒', tag: 'moss-offline-push',
      });
      return;
    }
    if (identity.authorized !== true || identity.code !== owner) {
      await clearPushOwner(state);
      return;
    }
    await self.registration.showNotification(payload.title || 'MOSS 550W', {
      ...icons,
      body: payload.body || '',
      tag: payload.dedup_key || (payload.alert_id ? `moss-alert-${payload.alert_id}` : `moss-${payload.kind || 'pulse'}`),
      renotify: true,
      actions: [
        { action: 'accept', title: '查看详情' },
        { action: 'dismiss', title: '忽略' },
      ],
      data: {
        url: payload.url || '/mobile',
        alert_id: payload.alert_id || null,
        owner_code: owner,
        action_token: payload.action_token || '',
      },
    });
  })());
});

function sendSwAlertFeedback(data, accepted) {
  const aid = Number(data?.alert_id || 0);
  if (!aid) return Promise.resolve();
  return fetch('/api/push/feedback', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      alert_id: aid,
      owner_code: data?.owner_code || 'MOSS',
      token: data?.action_token || '',
      accepted: Boolean(accepted),
    }),
  }).catch(() => {});
}

self.addEventListener('notificationclick', (event) => {
  const data = event.notification?.data || {};
  const isDismiss = event.action === 'dismiss';
  event.notification.close();
  const targetUrl = data.url || '/mobile';
  const tasks = [sendSwAlertFeedback(data, !isDismiss)];
  if (!isDismiss) {
    tasks.push(
      self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (clients) => {
        const wantPath = new URL(targetUrl, self.location.origin).pathname;
        const exact = clients.find((c) => {
          try { return new URL(c.url).pathname === wantPath; } catch { return false; }
        });
        if (exact) {
          if ('focus' in exact) return exact.focus();
        }
        if (self.clients.openWindow) return self.clients.openWindow(targetUrl);
        return null;
      }),
    );
  }
  event.waitUntil(Promise.all(tasks));
});

self.addEventListener('notificationclose', (event) => {
  const data = event.notification?.data || {};
  if (!data?.alert_id) return;
  event.waitUntil(sendSwAlertFeedback(data, false));
});
