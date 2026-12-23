// Keeps a copy of the app on the phone, so it opens without internet.
// Online, the newest version always wins. If the network is slow, the saved copy is used.
const PREFIX = 'solo-cards-';
const CACHE = PREFIX + 'v1';
const FONT_CSS = 'https://fonts.googleapis.com/css2?family=Rubik:wght@400;500;700&display=swap';
const FILES = [
  './', 'engine.js', 'manifest.webmanifest', 'icons/icon-180.png', 'icons/icon-192.png',
  'games/scoundrel.json', 'games/klondike.json', 'games/freecell.json', 'games/spider.json',
];
const WAIT = 2500;
let slowUntil = 0;

async function saveFonts(cache) {
  const css = await fetch(FONT_CSS);
  const text = await css.clone().text();
  await cache.put(FONT_CSS, css);
  const latin = text.split('/* latin */').slice(1).map((part) => part.match(/url\((https:[^)]+)\)/)[1]);
  await Promise.all([...new Set(latin)].map((url) => cache.add(url)));
}

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await cache.addAll(FILES.map((f) => new Request(f, { cache: 'reload' })));
    await saveFonts(cache).catch(() => {}); // the app is fine with the phone's own font
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const key of await caches.keys()) if (key.startsWith(PREFIX) && key !== CACHE) await caches.delete(key);
    await self.clients.claim();
  })());
});

async function newestOrSaved(e) {
  const cache = await caches.open(CACHE);
  const key = e.request.mode === 'navigate' ? './' : e.request.url;
  const saved = await cache.match(key, { ignoreSearch: true });
  const network = fetch(e.request.url, { cache: 'no-cache' }).then(async (r) => {
    if (r.ok) await cache.put(key, r.clone());
    return r;
  });
  e.waitUntil(network.catch(() => {}));
  if (!saved) return network;
  if (Date.now() < slowUntil) return saved;
  const giveUp = () => { slowUntil = Date.now() + 30000; return saved; };
  return Promise.race([
    network.then((r) => (r.ok ? r : saved), giveUp),
    new Promise((done) => setTimeout(done, WAIT)).then(giveUp),
  ]);
}

async function savedFont(request) {
  const cache = await caches.open(CACHE);
  const saved = await cache.match(request.url);
  if (saved) return saved;
  const r = await fetch(request);
  if (r.ok) cache.put(request.url, r.clone());
  return r;
}

self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  const url = new URL(e.request.url);
  if (url.href.startsWith(self.registration.scope)) e.respondWith(newestOrSaved(e));
  else if (url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com') e.respondWith(savedFont(e.request));
});
