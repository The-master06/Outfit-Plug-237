/**
 * Outfit Plug 237 — service worker (v0.8.0).
 *
 * Caches ONLY the static app shell listed in PRECACHE, under a cache name
 * that changes with every build. It never intercepts:
 *   - cross-origin requests (the Apps Script API, Google sign-in), and
 *   - any non-GET request,
 * so business data, ID tokens and API responses are never stored in Cache
 * Storage. Offline, the shell still opens and shows the offline banner; data
 * operations fail fast with E_OFFLINE instead of serving stale records.
 *
 * Update flow: a new build installs alongside the old one and WAITS. The
 * page offers "Reload to update"; only then does it post SKIP_WAITING, so an
 * admin is never reloaded mid-edit.
 *
 * __OP237_BUILD__ and __OP237_PRECACHE__ are replaced by scripts/build-pwa.ts.
 */
const BUILD_ID = "0.8.0-b35e2a795a9f";
const PRECACHE = JSON.parse("[\"./\",\"./app.css\",\"./app.js\",\"./brand.css\",\"./icons/apple-touch-icon-180.png\",\"./icons/favicon-16.png\",\"./icons/favicon-32.png\",\"./icons/favicon.ico\",\"./icons/mark.svg\",\"./icons/pwa-192.png\",\"./icons/pwa-512.png\",\"./icons/pwa-maskable-192.png\",\"./icons/pwa-maskable-512.png\",\"./index.html\",\"./manifest.webmanifest\",\"./shell.js\"]");
const CACHE_PREFIX = 'op237-shell-';
const CACHE_NAME = CACHE_PREFIX + BUILD_ID;
const INDEX_PATH = './index.html';
function scopeUrl(path) {
    return new URL(path, self.registration.scope).href;
}
self.addEventListener('install', (event) => {
    event.waitUntil(caches.open(CACHE_NAME).then((cache) => 
    // cache: 'reload' bypasses the HTTP cache so a new build never
    // precaches a stale copy of a file served by the CDN.
    cache.addAll(PRECACHE.map((p) => new Request(scopeUrl(p), { cache: 'reload' })))));
});
self.addEventListener('activate', (event) => {
    event.waitUntil(caches.keys()
        .then((keys) => Promise.all(keys.filter((k) => k.startsWith(CACHE_PREFIX) && k !== CACHE_NAME).map((k) => caches.delete(k))))
        .then(() => self.clients.claim()));
});
self.addEventListener('message', (event) => {
    const data = event.data;
    if (data && data.type === 'SKIP_WAITING')
        void self.skipWaiting();
});
self.addEventListener('fetch', (event) => {
    const req = event.request;
    if (req.method !== 'GET')
        return;
    const url = new URL(req.url);
    if (url.origin !== self.location.origin)
        return; // API + Google sign-in: straight to network
    if (req.mode === 'navigate') {
        // Network first so a deployed fix is seen at once; cached shell offline.
        event.respondWith(fetch(req).catch(() => caches.open(CACHE_NAME)
            .then((c) => c.match(scopeUrl(INDEX_PATH)))
            .then((hit) => hit || new Response('Offline and the app is not cached yet.', {
            status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' }
        }))));
        return;
    }
    const precached = PRECACHE.some((p) => scopeUrl(p) === url.origin + url.pathname);
    if (!precached)
        return;
    event.respondWith(caches.open(CACHE_NAME)
        .then((c) => c.match(req, { ignoreSearch: true }))
        .then((hit) => hit || fetch(req)));
});
