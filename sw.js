// Service worker: app utilizzabile offline e immagini delle carte in cache
const VERSION = 'v34';
const SHELL = `shell-${VERSION}`;
const IMAGES = 'images-v2'; // v1 conteneva anche risposte "non trovata" salvate per sempre
const FILES = ['./', 'index.html', 'style.css', 'app.js', 'manifest.webmanifest', 'nomi.json', 'icons/icon-180.png', 'icons/icon-192.png', 'icons/icon-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => (k.startsWith('shell-') && k !== SHELL) || k === 'images-v1').map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET') return;

  // Immagini delle carte e dei loghi: prima la cache, poi la rete
  if (url.hostname === 'assets.tcgdex.net') {
    e.respondWith(
      caches.open(IMAGES).then(async (c) => {
        const hit = await c.match(e.request);
        if (hit) return hit;
        try {
          // in modalità cors posso vedere se l'immagine esiste davvero: salvo solo quelle trovate
          const r = await fetch(e.request.url, { mode: 'cors', credentials: 'omit' }).catch(() => fetch(e.request));
          if (r.ok) c.put(e.request, r.clone());
          return r;
        } catch {
          return new Response('', { status: 504 });
        }
      })
    );
    return;
  }

  if (url.pathname.endsWith('/version.json')) return; // sempre dalla rete

  // File dell'app: rete se c'è (così gli aggiornamenti arrivano), altrimenti cache
  if (url.origin === self.location.origin) {
    e.respondWith(
      fetch(e.request, { cache: 'no-cache' }) // ricontrolla sempre col server: gli aggiornamenti arrivano subito
        .then((r) => {
          if (r.ok) caches.open(SHELL).then((c) => c.put(e.request, r.clone()));
          return r;
        })
        .catch(() => caches.match(e.request, { ignoreSearch: true }).then((r) => r || caches.match('index.html')))
    );
  }
  // Le chiamate all'API sono già salvate dall'app in IndexedDB
});
