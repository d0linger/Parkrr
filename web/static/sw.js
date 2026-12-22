/* Parkrr service worker – offline shell with fresh-first assets. */
// Cache name carries the build version, substituted by the server when it serves
// this file (see server.go). Every deploy therefore gets a fresh cache and the
// activate handler drops the old one — no hand-maintained bump to forget. The
// literal fallback only applies if the file is served unsubstituted (e.g. straight
// from disk in a dev setup).
const CACHE = "parkrr-__APP_VERSION__";
const SHELL = [
    '/',
    '/css/style.css',
    '/css/print.css',
    '/js/route-modules.js',
    '/js/geometry.js',
    '/js/plan-core.js',
    '/js/plan-export.js',
    '/js/plan-underlay.js',
    '/js/hall-view.js',
    '/js/hall-editor.js',
    '/js/api.js',
    '/js/tax-review.js',
    '/js/tax-import.js',
    '/js/revenue-chart.js',
    '/js/app.js',
    '/manifest.webmanifest',
    '/icons/icon.svg',
    '/icons/icon-maskable.svg',
    '/fonts/hanken.woff2',
    '/fonts/bricolage.woff2',
    '/fonts/jbmono.woff2',
];

self.addEventListener('install', (event) => {
    // Let existing tabs finish with their worker and its exact asset versions.
    event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)));
});

self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys().then((keys) =>
            Promise.all(keys.filter((k) => k.startsWith('parkrr-') && k !== CACHE).map((k) => caches.delete(k)))
        ).then(() => self.clients.claim())
    );
});

self.addEventListener('fetch', (event) => {
    const { request } = event;
    if (request.method !== 'GET') return;
    const url = new URL(request.url);

    // Never cache API calls or dynamic status endpoints – always go to the network,
    // so they never enter the cache or use the offline fallback below.
    // /ical/ is a revocable capability link: a cached copy would outlive revocation.
    // Matched on the DECODED path, as the server routes it: /%69cal/… is /ical/….
    let path = url.pathname;
    try { path = decodeURIComponent(path); } catch (_) { /* malformed: keep the raw path */ }
    if (path.startsWith('/api/') || path.startsWith('/ical/') ||
        path === '/healthz' || path === '/readyz' || path === '/metrics') {
        return;
    }

    // Network-first for navigations and same-origin assets (JS/CSS/fonts/icons):
    // an online client always gets the latest deploy; the cache is only the offline
    // fallback. This avoids the classic PWA trap where a cache-first shell pins stale
    // JS/CSS until the cache name changes.
    event.respondWith(
        fetch(request).then((res) => {
            // no-store is the server's word that no cache may keep this response —
            // whatever path it came from.
            const noStore = /no-store/i.test((res && res.headers.get('Cache-Control')) || '');
            if (res && res.ok && !noStore && url.origin === self.location.origin) {
                const copy = res.clone();
                // Keep the worker alive until the cache write finishes.
                event.waitUntil(caches.open(CACHE).then((c) => c.put(request, copy)).catch(() => {}));
            }
            return res;
        }).catch(async () => {
            const cache = await caches.open(CACHE);
            const cached = await cache.match(request);
            if (cached) return cached;
            // Only fall back to the app shell for navigations; a failed sub-resource
            // (image/script/API) must not receive the HTML shell.
            if (request.mode === 'navigate') return await cache.match('/') || Response.error();
            return Response.error();
        })
    );
});
