// Service Worker: permite abrir y usar el panel sin internet.
// Sube CACHE_VERSION cada vez que cambies la lista APP_SHELL o archivos de vendor/.
const CACHE_VERSION = 'v11';
const SHELL_CACHE = `bettermancera-shell-${CACHE_VERSION}`;
// Debe coincidir con FOTOS_CACHE_NAME en app.js (no borrar al actualizar SHELL_CACHE).
const FOTOS_CACHE = 'bettermancera-fotos-v1';
const MAX_FOTOS = 400;
const NETWORK_TIMEOUT_MS = 4000;
const FOTO_TIMEOUT_MS = 8000;

const APP_SHELL = [
  './',
  './index.html',
  './app.js',
  './offline.js',
  './prefs.js',
  './register-sw.js',
  './styles.css',
  './config.js',
  './manifest.webmanifest',
  './vendor/chart.umd.min.js',
  './vendor/supabase-2.119.0.min.js',
  './vendor/browser-image-compression-2.0.1.js',
  './vendor/fonts/hanken-grotesk-latin-400-normal.woff2',
  './vendor/fonts/hanken-grotesk-latin-600-normal.woff2',
  './vendor/fonts/hanken-grotesk-latin-700-normal.woff2',
  './vendor/fonts/material-symbols-outlined-subset.woff2',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png',
];

// Archivos con versión en el nombre (no cambian): se sirven directo de caché.
const INMUTABLES = /\/(vendor|icons)\//;
// Fotos públicas de Supabase Storage: nombre único por archivo, no cambian.
const FOTO_PUBLICA = /\/storage\/v1\/object\/public\//;
// Fotos privadas de INE: nunca deben guardarse en caché persistente.
const INE_FOTOS_PATH = /\/storage\/v1\/object\/(?:(?:public|authenticated|sign)\/)?ine_fotos\//;

function esUrlIne(urlStr) {
  try {
    return INE_FOTOS_PATH.test(new URL(urlStr).pathname);
  } catch {
    return INE_FOTOS_PATH.test(String(urlStr || ''));
  }
}

async function limpiarIneDeCacheFotos() {
  const cache = await caches.open(FOTOS_CACHE);
  const keys = await cache.keys();
  await Promise.all(
    keys
      .filter((req) => esUrlIne(req.url))
      .map((req) => cache.delete(req))
  );
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) =>
        // config.js puede no existir en desarrollo: no debe romper la instalación.
        Promise.all(
          APP_SHELL.map((url) =>
            cache.add(new Request(url, { cache: 'reload' })).catch((err) => {
              if (!url.endsWith('config.js')) throw err;
            })
          )
        )
      )
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    Promise.all([
      caches
        .keys()
        .then((keys) =>
          Promise.all(
            keys
              .filter((key) => key.startsWith('bettermancera-') && key !== SHELL_CACHE && key !== FOTOS_CACHE)
              .map((key) => caches.delete(key))
          )
        ),
      // Al actualizar, elimina SOLO las entradas de ine_fotos de FOTOS_CACHE
      // sin tocar movimientos_fotos ni ninguna otra caché.
      limpiarIneDeCacheFotos().catch(() => {}),
    ]).then(() => self.clients.claim())
  );
});

function fetchConTimeout(request, ms, options) {
  const hasAbort = typeof AbortController === 'function';
  const controller = hasAbort ? new AbortController() : null;
  const fetchOpts = controller
    ? { ...(options || {}), signal: controller.signal }
    : options;

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (controller) {
        try { controller.abort(); } catch {}
      }
      reject(new Error('timeout'));
    }, ms);
    const promise = fetchOpts ? fetch(request, fetchOpts) : fetch(request);
    promise.then(
      (res) => {
        clearTimeout(timer);
        resolve(res);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

// HTML/JS/CSS propios: red primero (para recibir actualizaciones juntas y
// evitar mezclar versiones), con caché como respaldo si no hay señal.
async function redPrimero(request, esNavegacion) {
  const cache = await caches.open(SHELL_CACHE);
  try {
    const response = await fetchConTimeout(request, NETWORK_TIMEOUT_MS);
    if (response.ok) cache.put(esNavegacion ? './index.html' : request, response.clone());
    return response;
  } catch (err) {
    const cached = await cache.match(esNavegacion ? './index.html' : request, { ignoreSearch: true });
    if (cached) return cached;
    throw err;
  }
}

async function cachePrimero(request) {
  const cached = await caches.match(request, { ignoreSearch: true });
  if (cached) return cached;
  const response = await fetch(request);
  if (response.ok) {
    const cache = await caches.open(SHELL_CACHE);
    cache.put(request, response.clone());
  }
  return response;
}

async function recortarCacheFotos(cache) {
  const keys = await cache.keys();
  if (keys.length <= MAX_FOTOS) return;
  await Promise.all(keys.slice(0, keys.length - MAX_FOTOS).map((k) => cache.delete(k)));
}

// Fotos de Supabase: se piden en modo CORS (Storage lo permite) para poder
// guardarlas sin el sobrecosto de las respuestas "opacas".
// Si la red/DNS falla no se reintenta a ciegas: devuelve Response.error() para
// que la UI muestre el marcador de foto no disponible de inmediato.
async function fotoCachePrimero(request) {
  if (esUrlIne(request.url)) return fetch(request);
  const cache = await caches.open(FOTOS_CACHE);
  const cached = await cache.match(request.url);
  if (cached) return cached;
  try {
    const response = await fetchConTimeout(request.url, FOTO_TIMEOUT_MS, {
      mode: 'cors',
      credentials: 'omit',
    });
    if (response.ok) {
      await cache.put(request.url, response.clone());
      recortarCacheFotos(cache).catch(() => {});
    }
    return response;
  } catch (err) {
    return Response.error();
  }
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);

  if (url.origin !== self.location.origin) {
    if (INE_FOTOS_PATH.test(url.pathname)) return;
    if (FOTO_PUBLICA.test(url.pathname)) event.respondWith(fotoCachePrimero(request));
    // API, auth y demás: siempre red (los datos los guarda app.js en IndexedDB).
    return;
  }

  if (request.mode === 'navigate') {
    event.respondWith(redPrimero(request, true));
    return;
  }

  if (INMUTABLES.test(url.pathname)) {
    event.respondWith(cachePrimero(request));
    return;
  }

  event.respondWith(redPrimero(request, false));
});
