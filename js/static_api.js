// Static (no server) implementation of the caMap API: everything comes from data/*.json next to the
// app (or from the native Local HTTP Range Server via platform.getAssetBaseUrl()), routing runs in
// a Web Worker (js/router/worker.js). Same response shapes as server/API.md.

import {
  SearchIndex, WaterwayIndex, parseTimeline, gatesAt, withAgeDays, stripKeys,
} from "./staticdata.js";
import { getAssetBaseUrl } from "./platform.js";

export const H5_WARNING =
  "Bản web chưa tính con nước: độ hở cầu tính theo mực nước cao (H5). Luôn tự nhìn trước khi qua cầu.";

/** App base URL without trailing slash, e.g. https://host/ca-map/song or http://127.0.0.1:41234 */
export function appBase() {
  return getAssetBaseUrl();
}

export function dataUrl(name) {
  const base = appBase();
  return base ? `${base}/data/${name}` : `data/${name}`;
}

export class StaticError extends Error {
  constructor(message, status = 0, network = false) {
    super(message);
    this.status = status;
    this.network = network;
  }
}

const cache = new Map();
/** Fetch data/<name> once per page (the service worker or native server keeps a copy for offline use). */
function loadJson(name) {
  if (cache.has(name)) return cache.get(name);
  const p = (async () => {
    let res;
    try {
      res = await fetch(dataUrl(name), { cache: "no-cache" });
    } catch {
      throw new StaticError(
        navigator.onLine === false
          ? "Đang mất mạng, phần này chưa lưu trong máy."
          : "Không tải được dữ liệu của bản web, hãy thử lại.", 0, true);
    }
    if (!res.ok) throw new StaticError(`Không tải được dữ liệu (${name}, HTTP ${res.status}).`, res.status);
    return res.json();
  })();
  cache.set(name, p);
  p.catch(() => cache.delete(name));
  return p;
}

let searchIndex = null;
function getSearch() {
  if (!searchIndex) {
    searchIndex = loadJson("search.json").then((d) => new SearchIndex(d));
    searchIndex.catch(() => { searchIndex = null; });
  }
  return searchIndex;
}

let waterways = null;
function getWaterways() {
  if (!waterways) {
    waterways = loadJson("reverse.json").then((d) => new WaterwayIndex(d));
    waterways.catch(() => { waterways = null; });
  }
  return waterways;
}

let timeline = null;
/** Router timeline (gates on the routing graph) + the build's own timelines for the other gates. */
function getTimeline() {
  if (!timeline) {
    timeline = Promise.all([
      loadJson("gates_timeline.json").catch(() => null),
      loadJson("gates.json").catch(() => null),
    ]).then(([tl, g]) => {
      if (!tl && !g) {
        timeline = null;
        return parseTimeline({ gates: {} });
      }
      const gatesData = g || { gates: [] };
      const out = parseTimeline(tl || { valid_from: gatesData.valid_from, valid_until: gatesData.valid_until, gates: {} });
      const extra = parseTimeline({ gates: Object.fromEntries((gatesData.gates || []).filter((x) => x.timeline).map((x) => [x.gate_id, x.timeline])) });
      for (const [id, v] of extra.byId) if (!out.byId.has(id)) out.byId.set(id, v);
      return out;
    });
    timeline.catch(() => { timeline = null; });
  }
  return timeline;
}

// ------------------------------------------------------------------------------------------
// router (Web Worker owned by js/router/)

let router = null;     // Promise<{route(request): Promise}>
let routerError = null;
let seq = 0;

function makeWorkerRouter() {
  return new Promise((resolve, reject) => {
    let w;
    try {
      w = new Worker(new URL("./router/worker.js", import.meta.url), { type: "module" });
    } catch (e) {
      reject(e);
      return;
    }
    const pending = new Map();
    const failAll = (msg) => {
      routerError = msg;
      router = null;
      try { w.terminate(); } catch { /* ignore */ }
      for (const { rej } of pending.values()) rej(new StaticError(msg, 503, true));
      pending.clear();
    };
    w.onmessage = (ev) => {
      const m = ev.data || {};
      if (m.id == null || m.id === 0) {
        if (m.type === "error" || m.ok === false) failAll(m.error || "Không mở được dữ liệu tìm đường.");
        return;
      }
      const p = pending.get(m.id);
      if (!p) return;
      pending.delete(m.id);
      if (m.ok) p.res(m.data);
      else p.rej(new StaticError(m.error || "Không tìm được tuyến cho yêu cầu này.", m.status || 400, (m.status || 400) >= 500));
    };
    w.onerror = (ev) => {
      ev.preventDefault?.();
      failAll("Không mở được phần tìm đường (js/router/worker.js). Hãy tải lại trang.");
    };
    w.postMessage({ type: "load", id: 0, baseUrl: dataUrl("") });
    resolve({
      route(request) {
        if (routerError) return Promise.reject(new StaticError(routerError, 503, true));
        const id = ++seq;
        return new Promise((res, rej) => {
          pending.set(id, { res, rej });
          w.postMessage({ type: "route", id, request });
        });
      },
    });
  });
}

async function makeInlineRouter() {
  const mod = await import("./router/index.js");
  const r = await mod.loadRouter(dataUrl(""));
  return { route: (request) => Promise.resolve(mod.planRoute(r, request)) };
}

function getRouter() {
  if (!router) {
    routerError = null;
    router = makeWorkerRouter().catch(() => makeInlineRouter());
    router.catch(() => { router = null; });
  }
  return router;
}

function abortable(promise, signal) {
  if (!signal) return promise;
  return new Promise((res, rej) => {
    if (signal.aborted) { rej(new DOMException("aborted", "AbortError")); return; }
    signal.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), { once: true });
    promise.then(res, rej);
  });
}

function addStaticWarning(data) {
  const r = data && data.result;
  if (!r) return data;
  r.warnings = Array.isArray(r.warnings) ? r.warnings : [];
  if (!r.warnings.some((w) => /\bH5\b|con nước/i.test(String(w)))) r.warnings.push(H5_WARNING);
  return data;
}

// ------------------------------------------------------------------------------------------

export const staticApi = {
  health: async () => ({ ok: true, static: true }),
  meta: async () => {
    const m = await loadJson("meta.json");
    return { ...m, style_url: m.style_url || "tiles/style.json" };
  },
  route: async (body, signal) => {
    let r;
    try {
      r = await abortable(getRouter(), signal);
    } catch (e) {
      if (e && e.name === "AbortError") throw e;
      throw new StaticError("Không mở được phần tìm đường hoặc dữ liệu của nó. Hãy tải lại trang.", 503, true);
    }
    const data = await abortable(r.route(body), signal);
    return addStaticWarning(stripKeys(data));
  },
  search: async (q, near, signal) => {
    const idx = await abortable(getSearch(), signal);
    return idx.search(q, 10, near);
  },
  reverse: async (lonlat) => {
    const [idx, ww] = await Promise.all([getSearch(), getWaterways().catch(() => null)]);
    const hit = ww ? ww.nearest(lonlat[0], lonlat[1], 3000) : null;
    return { waterway: hit ? hit[0] : null, dist_m: hit ? Math.round(hit[1]) : null, place: idx.placeLabel(lonlat[0], lonlat[1]) || null };
  },
  gates: async (at) => {
    const [g, tl] = await Promise.all([loadJson("gates.json"), getTimeline()]);
    return gatesAt(g.gates, tl, at || Date.now());
  },
  levels: async () => withAgeDays(await loadJson("levels.json")),
  salinity: () => loadJson("salinity.json"),
  /** Start loading the routing graph and the search index in the background. */
  prefetch: () => {
    getSearch().catch(() => {});
    getRouter().catch(() => {});
  },
  timelineInfo: async () => {
    const tl = await getTimeline();
    return { generatedAt: tl.generatedAt, validUntil: tl.validUntil };
  },
};
