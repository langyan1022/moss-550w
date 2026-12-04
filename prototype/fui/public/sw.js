const MOSS_CACHE_PREFIX = 'moss-fui-';
const MOSS_CACHE = `${MOSS_CACHE_PREFIX}v12.2-shell-v1`;
const PRECACHE_URLS = [
  '/mobile',
  '/vendor/fui.css',
  '/styles/console.css',
  '/styles/console-neural.css',
  '/styles/console-emotion-think.css',
  '/styles/fonts.css',
  '/vendor/logos/550w.svg',
  '/vendor/logos/ueg-emblem.svg',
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

const IMMUTABLE_EXT_RE = /\.(?:glb|wasm|tflite|task|svg|woff2?|png|webp)$/i;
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
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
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

self.addEventListener('push', (event) => {
  let payload = { title: 'MOSS 550W', body: '有一条新的状态提醒', url: '/mobile', kind: 'pulse' };
  if (event.data) {
    try {
      payload = { ...payload, ...event.data.json() };
    } catch {
      payload.body = event.data.text() || payload.body;
    }
  }
  event.waitUntil((async () => {
    const state = await caches.open('moss-push-session-v1');
    const owner = await (await state.match('/moss-push-owner'))?.text();
    if (owner && payload.owner_code !== owner) return;
    await self.registration.showNotification(payload.title || 'MOSS 550W', {
      body: payload.body || '',
      icon: '/vendor/logos/550w.svg',
      badge: '/vendor/logos/550w.svg',
      tag: payload.dedup_key || (payload.alert_id ? `moss-alert-${payload.alert_id}` : `moss-${payload.kind || 'pulse'}`),
      renotify: true,
      actions: [
        { action: 'accept', title: '查看详情' },
        { action: 'dismiss', title: '忽略' },
      ],
      data: {
        url: payload.url || '/mobile',
        alert_id: payload.alert_id || null,
        owner_code: payload.owner_code || 'MOSS',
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
