// caMap service worker: app shell + vendor + style + glyphs offline.
// .pmtiles are NOT handled here: whole packages live in the "camap-pmtiles-v1" cache and are
// read by the page's CachedSource (js/tilecache.js); Range requests go straight to the network.
const VERSION = "v9-s20261229T08583";
// Everything is relative to the service worker's own folder, so the same file works at "/" (local
// server) and under any sub-path (static build on GitHub Pages, e.g. /ca-map/song/).
const BASE = new URL("./", self.location.href);
const BASE_PATH = BASE.pathname;                       // "/" or "/ca-map/song/"
const SCOPE_KEY = BASE_PATH === "/" ? "" : ":" + BASE_PATH;
const SHELL_PREFIX = "camap-shell" + SCOPE_KEY + "-";
const SHELL = SHELL_PREFIX + VERSION;
const RUNTIME_PREFIX = "camap-runtime" + SCOPE_KEY + "-";
const RUNTIME = RUNTIME_PREFIX + VERSION;

const SHELL_FILES = [
  "./", "index.html", "du-lieu.html", "privacy.html", "config.js", "manifest.webmanifest",
  "icons/icon.svg", "icons/icon-maskable.svg", "icons/icon-180.png", "icons/icon-192.png", "icons/icon-512.png",
  "css/app.css", "css/page.css", "css/fonts/BeVietnamPro-Medium.woff2",
  "js/main.js", "js/splash.js", "js/platform.js", "js/api.js", "js/static_api.js", "js/staticdata.js", "js/store.js", "js/ui.js", "js/format.js",
  "js/geo.js", "js/nav.js", "js/mapview.js", "js/routeview.js", "js/vehicles.js", "js/navigation.js", "js/voice.js", "js/panels.js",
  "js/tilecache.js", "js/steps.js", "js/icons.js", "js/feedback.js", "js/parts.js", "js/mapmarks.js", "js/gpswait.js",
  "js/router/geo.js", "js/router/graph.js", "js/router/index.js", "js/router/instructions.js",
  "js/router/output.js", "js/router/pyfmt.js", "js/router/route.js", "js/router/search.js", "js/router/worker.js",
  "vendor/maplibre-gl.js", "vendor/maplibre-gl.css", "vendor/pmtiles.js",
];
// P1-13: best-effort precache for offline routing/search data on static builds
const DATA_PRECACHE = [
  "data/route_graph.json", "data/gates_timeline.json", "data/search.json", "data/reverse.json",
];
// Glyph ranges Vietnamese text needs (Latin, Latin Ext-A/B, combining marks, Latin Ext Additional).
const GLYPH_RANGES = ["0-255", "256-511", "512-767", "768-1023", "7680-7935", "8192-8447"];

const abs = (rel) => new URL(rel, BASE).href;
const isRoot = (url) => ["", "index.html"].includes(new URL(url).pathname.slice(BASE_PATH.length));

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const shell = await caches.open(SHELL);
    await Promise.allSettled(SHELL_FILES.map(async (rel) => {
      const u = abs(rel);
      const r = await fetch(u, { cache: "no-cache" });
      if (r.ok && new URL(r.url).origin === self.location.origin) await shell.put(u, r);
    }));
    // Best effort: style + glyphs for the font stacks the style uses.
    try {
      const rt = await caches.open(RUNTIME);
      const styleUrl = abs("tiles/style.json");
      const res = await fetch(styleUrl, { cache: "no-store" });
      if (res.ok) {
        const style = await res.clone().json();
        await rt.put(styleUrl, res);
        const fonts = new Set();
        for (const l of style.layers || []) {
          const f = l.layout && l.layout["text-font"];
          if (Array.isArray(f)) fonts.add(f.join(","));
        }
        // static build: the raw style has "{origin}" placeholders (= the app's base URL)
        const glyphs = String(style.glyphs || "glyphs/{fontstack}/{range}.pbf")
          .replaceAll("{origin}", BASE.href.replace(/\/$/, ""));
        const urls = [];
        for (const f of fonts) for (const r of GLYPH_RANGES) {
          urls.push(new URL(glyphs.replace("{fontstack}", f).replace("{range}", r), BASE).href);
        }
        await Promise.allSettled(urls.map(async (u) => {
          const g = await fetch(u);
          if (g.ok && new URL(g.url).origin === self.location.origin) await rt.put(u, g);
        }));
      }
      await Promise.allSettled(DATA_PRECACHE.map(async (rel) => {
        const u = abs(rel);
        const r = await fetch(u, { cache: "no-cache" });
        if (r.ok && new URL(r.url).origin === self.location.origin) await rt.put(u, r);
      }));
    } catch { /* offline install or no server: fine */ }
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    for (const k of await caches.keys()) {
      // only this deployment's old shells/runtimes (other caMap copies on the same origin keep theirs)
      const oldShell = k.startsWith(SHELL_PREFIX) && k !== SHELL && !k.slice(SHELL_PREFIX.length).includes(":");
      const oldRuntime = k.startsWith(RUNTIME_PREFIX) && k !== RUNTIME && !k.slice(RUNTIME_PREFIX.length).includes(":");
      if (oldShell || oldRuntime) await caches.delete(k);
    }
    await self.clients.claim();
  })());
});

// The modules import each other in several rounds, so on a weak signal waiting for each round adds up
// to half a minute. Once one app file has timed out, the others come straight from the cache.
const SHELL_TIMEOUT_MS = 3000;
const SHELL_SLOW_MS = 30000;
let shellSlowUntil = 0;

async function shellFirst(req) {
  if (Date.now() < shellSlowUntil) {
    const hit = await (await caches.open(SHELL)).match(req, { ignoreSearch: true });
    if (hit) return hit;
  }
  return networkFirst(req, SHELL, SHELL_TIMEOUT_MS, () => { shellSlowUntil = Date.now() + SHELL_SLOW_MS; });
}

async function networkFirst(req, cacheName, timeoutMs = 5000, onFail = null) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(req, { ignoreSearch: cacheName === SHELL });
  const ctl = cached && typeof AbortController !== "undefined" ? new AbortController() : null;
  let timer = null;
  try {
    if (ctl) timer = setTimeout(() => ctl.abort(), timeoutMs);
    const res = await fetch(req, ctl ? { signal: ctl.signal } : undefined);
    if (timer) clearTimeout(timer);
    if (res.ok) cache.put(req, res.clone()).catch(() => {});
    return res;
  } catch (e) {
    if (timer) clearTimeout(timer);
    if (onFail) onFail();
    const hit = cached || await cache.match(req, { ignoreSearch: cacheName === SHELL });
    if (hit) return markCached(hit);
    if (req.mode === "navigate") {
      const idx = await caches.match(abs("index.html"));
      // a page never opened before, e.g. duong-song/x/: the map would look for its files next to it, so go to where the map lives
      if (idx) return isRoot(req.url) ? idx : Response.redirect(BASE.href, 302);
    }
    throw e;
  }
}

async function cacheFirst(req, cacheName) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok) cache.put(req, res.clone());
  return res;
}

/** Tag responses served from cache so the app can tell "offline data" from a live answer. */
function markCached(res) {
  const h = new Headers(res.headers);
  h.set("X-Camap-From-Cache", "1");
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith(BASE_PATH)) return;
  const p = url.pathname.slice(BASE_PATH.length);       // path relative to the app, no leading "/"
  if (p.endsWith(".pmtiles") || p.startsWith("__camap/")) return;
  if (/^api\/(meta|gates|levels|salinity)$/.test(p)) {
    event.respondWith(networkFirst(req, RUNTIME, 8000));
    return;
  }
  if (p.startsWith("api/")) return; // search, reverse, health, route: live only
  // static build data (search index, routing graph, gate timeline, levels): kept for offline use
  if (p.startsWith("data/")) { event.respondWith(networkFirst(req, RUNTIME, 8000)); return; }
  if (p.startsWith("glyphs/")) { event.respondWith(cacheFirst(req, RUNTIME)); return; }
  if (p === "tiles/style.json") { event.respondWith(networkFirst(req, RUNTIME)); return; }
  if (p.startsWith("tiles/")) return;
  event.respondWith(shellFirst(req));
});
