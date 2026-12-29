// Thin client for the caMap server API (server/API.md). All error messages are Vietnamese.
// Two modes: "server" (the local Python server, /api/*) and "static" (GitHub Pages build: data/*.json
// next to the app + in-browser router, see static_api.js). Static mode is chosen by
// window.CAMAP_CONFIG.mode === "static" (config.js written by build_static.py) or automatically when
// api/health does not answer but data/meta.json exists. All URLs are relative to the app.
import { staticApi, StaticError } from "./static_api.js";
import { friendlyErrorVi } from "./format.js";

export class ApiError extends Error {
  constructor(message, status = 0, network = false) {
    super(message);
    this.status = status;
    this.network = network;
  }
}

export const NO_SERVER_MSG =
  "Chưa kết nối được máy chủ caMap nên chưa tìm đường được. Bản đồ đã tải và tuyến đã lưu vẫn xem được.";

/** Who is at fault: "network", "server", "request" (the input was refused) or "app" (our own bug). */
export function errorKind(e) {
  if (e instanceof ApiError) {
    if (e.status >= 500) return "server";
    if (e.status >= 400) return "request";
    return e.network ? "network" : "app";
  }
  return /failed to fetch|networkerror|load failed/i.test(String(e && e.message)) ? "network" : "app";
}

/** Text for the screen: Vietnamese messages pass, raw exception text becomes the fallback. */
export function errorText(e, fallback) {
  const msg = friendlyErrorVi(e, fallback);
  return /[\u00c0-\u1ef9]/.test(msg) ? msg : fallback;
}

const listeners = new Set();
/** Subscribe to server reachability changes: fn(reachable:boolean). */
export function onServerStatus(fn) { listeners.add(fn); }
let lastReachable = null;
function setReachable(v) {
  if (v === lastReachable) return;
  lastReachable = v;
  listeners.forEach((fn) => fn(v));
}

async function request(path, { method = "GET", body, signal, timeout = 20000 } = {}) {
  if (signal && signal.aborted) throw new DOMException("aborted", "AbortError");
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(new DOMException("timeout", "TimeoutError")), timeout);
  if (signal) signal.addEventListener("abort", () => ctl.abort(signal.reason), { once: true });
  let res;
  let data = null;
  let unreadable = false;
  try {
    res = await fetch(path, {
      method,
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: ctl.signal,
    });
    // Still under the timer: on a weak signal the headers may arrive and the body never does.
    data = await res.json().catch((e) => {
      if (!(e instanceof SyntaxError)) throw e;
      unreadable = true;
      return null;
    });
  } catch (e) {
    clearTimeout(timer);
    if (signal && signal.aborted) throw e; // caller cancelled
    if (ctl.signal.reason && ctl.signal.reason.name === "TimeoutError") {
      throw new ApiError("Máy chủ trả lời quá lâu, hãy thử lại.", 0, true);
    }
    setReachable(false);
    throw new ApiError(NO_SERVER_MSG, 0, true);
  }
  clearTimeout(timer);
  // A response served from the service-worker cache while offline still counts as data, but
  // we only mark the server reachable on a genuine network answer.
  if (!res.headers.get("X-Camap-From-Cache")) setReachable(true);
  if (!res.ok) {
    const msg = (data && data.error) || `Máy chủ báo lỗi (${res.status}).`;
    throw new ApiError(msg, res.status, res.status === 503 || res.status === 504);
  }
  // e.g. the log-in page of a mobile operator or a public Wi-Fi
  if (unreadable) throw new ApiError("Không đọc được trả lời của máy chủ. Kiểm tra mạng rồi thử lại.", 502);
  return data;
}

const serverApi = {
  health: () => request("api/health", { timeout: 6000 }),
  meta: () => request("api/meta"),
  route: (body, signal) => request("api/route", { method: "POST", body, signal, timeout: 120000 }),
  search: (q, near, signal) => {
    const p = new URLSearchParams({ q, limit: "10" });
    if (near) p.set("near", `${near[0].toFixed(5)},${near[1].toFixed(5)}`);
    return request("api/search?" + p, { signal, timeout: 8000 });
  },
  reverse: (lonlat) => request(`api/reverse?lon=${lonlat[0].toFixed(6)}&lat=${lonlat[1].toFixed(6)}`, { timeout: 6000 }),
  gates: (at) => request("api/gates" + (at ? "?at=" + encodeURIComponent(at) : "")),
  levels: () => request("api/levels"),
  salinity: () => request("api/salinity"),
};

let mode = "server";
let decision = null; // pending while "auto" is still looking for a server; api calls wait for it
/** "server" | "static" (valid once initApi() has resolved). */
export const apiMode = () => mode;
export const isStatic = () => mode === "static";

// Static build + remote caMap server (window.CAMAP_CONFIG.apiBase, e.g. https://api.taolaolab.com):
// tide-aware routing, live gate states and fresh bulletins come from the server; search, reverse
// geocoding, meta and tiles stay local (fast, offline). Any network failure falls back to the static
// data for that call and for the rest of the session's next minutes.
const REMOTE_KEYS = new Set(["route", "gates", "levels", "salinity"]);
let apiBase = null;
let remoteOk = false;
let remoteRetryAt = 0;
/** True when the remote caMap server answers (static build with apiBase). */
export const isRemote = () => mode === "static" && remoteOk;
const remoteListeners = new Set();
/** Subscribe to isRemote() changes: the first probe ends after start-up, later calls may lose the server. */
export function onRemoteChange(fn) { remoteListeners.add(fn); }
function setRemoteOk(v) {
  if (v === remoteOk) return;
  remoteOk = v;
  remoteListeners.forEach((fn) => fn(v));
}
const remoteFns = (base) => ({
  route: (body, signal) => request(base + "/api/route", { method: "POST", body, signal, timeout: 60000 }),
  gates: (at) => request(base + "/api/gates" + (at ? "?at=" + encodeURIComponent(at) : ""), { timeout: 15000 }),
  levels: () => request(base + "/api/levels", { timeout: 15000 }),
  salinity: () => request(base + "/api/salinity", { timeout: 15000 }),
});
let probing = null;
/** Calls made while a probe is under way share it. */
function probeRemote() {
  if (!probing) probing = probeRemoteOnce().finally(() => { probing = null; });
  return probing;
}
async function probeRemoteOnce() {
  if (!apiBase) return false;
  let ok = false;
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 4000);
    const res = await fetch(apiBase + "/api/health", { signal: ctl.signal, cache: "no-store", mode: "cors" });
    const j = await res.json().catch(() => null);
    clearTimeout(t);
    ok = !!(res.ok && j && j.ok && !j.loading);
  } catch { /* no answer */ }
  setRemoteOk(ok);
  if (!ok) remoteRetryAt = Date.now() + 120000;
  return ok;
}

/** Decide the mode once at start-up. Do not hold the UI for it: it may take seconds. */
export function initApi() {
  decision = decideMode().finally(() => { decision = null; });
  return decision;
}

async function decideMode() {
  const cfg = (typeof window !== "undefined" && window.CAMAP_CONFIG) || {};
  if (cfg.mode === "static") {
    mode = "static";
    apiBase = (cfg.apiBase || "").replace(/\/$/, "") || null;
    probeRemote(); // in the background; route and gates calls wait for it
    return mode;
  }
  if (cfg.mode === "server") return mode;
  // auto: a caMap server answers api/health with JSON (even 503 while loading)
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 5000);
    const res = await fetch("api/health", { signal: ctl.signal, cache: "no-store" });
    const j = await res.json().catch(() => null);
    clearTimeout(t);
    if (j && typeof j === "object" && "ok" in j) return mode;
  } catch { /* no server here */ }
  // no server: static data next to the app?
  try {
    const res = await fetch("data/meta.json", { cache: "no-cache" });
    const j = res.ok ? await res.json().catch(() => null) : null;
    if (j && j.presets) {
      mode = "static";
      console.info("caMap: api/health unreachable, using the static data (data/*.json).");
    }
  } catch { /* stay in server mode (offline / server down) */ }
  return mode;
}

function wrapStatic(fn) {
  return async (...args) => {
    try {
      return await fn(...args);
    } catch (e) {
      if (e && e.name === "AbortError") throw e;
      const msg = errorText(e, "Lỗi dữ liệu của bản web.");
      if (e instanceof StaticError) throw new ApiError(msg, e.status, e.network);
      console.error(e);
      throw new ApiError(msg, 0, false);
    }
  };
}

export const REMOTE_FALLBACK_MS = 7000;

function markNoTide(resp) {
  if (resp && resp.result) resp.result._noTide = true;
  return resp;
}

/** Same functions and response shapes in both modes. */
async function viaRemote(k, args) {
  if (!remoteOk && apiBase && Date.now() > remoteRetryAt) await probeRemote();
  if (k === "route") {
    const [body, signal, opts = {}] = args;
    const onRemoteUpdate = typeof opts.onRemoteUpdate === "function" ? opts.onRemoteUpdate : null;
    if (remoteOk) {
      let fallbackTimer = null;
      let settled = false;
      const remotePromise = remoteFns(apiBase).route(body, signal);
      const timeoutPromise = new Promise((resolve) => {
        fallbackTimer = setTimeout(() => resolve({ __slow: true }), REMOTE_FALLBACK_MS);
        if (signal) signal.addEventListener("abort", () => clearTimeout(fallbackTimer), { once: true });
      });
      try {
        const winner = await Promise.race([
          remotePromise.then((data) => ({ __ok: true, data }), (err) => ({ __err: err })),
          timeoutPromise,
        ]);
        clearTimeout(fallbackTimer);
        if (winner.__ok) {
          settled = true;
          return winner.data;
        }
        if (winner.__err) {
          const e = winner.__err;
          if (e && e.name === "AbortError") throw e;
          if (e instanceof ApiError && e.status >= 400 && e.status < 500 && e.status !== 429) throw e;
          setRemoteOk(false);
          remoteRetryAt = Date.now() + 120000;
          console.warn("caMap: remote server failed, using the static data", e);
        } else if (winner.__slow) {
          console.warn(`caMap: remote /api/route > ${REMOTE_FALLBACK_MS}ms, returning local route first`);
          remotePromise.then((fresh) => {
            if (!settled && (!signal || !signal.aborted) && onRemoteUpdate) onRemoteUpdate(fresh);
          }).catch(() => {
            if (signal && signal.aborted) return; // the user moved on: says nothing about the server
            setRemoteOk(false);
            remoteRetryAt = Date.now() + 120000;
          });
        }
      } catch (e) {
        clearTimeout(fallbackTimer);
        if (e && e.name === "AbortError") throw e;
        if (e instanceof ApiError && e.status >= 400 && e.status < 500 && e.status !== 429) throw e;
      }
    }
    const localResp = await wrapStatic(staticApi.route)(body, signal);
    return markNoTide(localResp);
  }
  if (remoteOk) {
    try {
      return await remoteFns(apiBase)[k](...args);
    } catch (e) {
      if (e && e.name === "AbortError") throw e;
      // input errors (400) are real answers; anything else: use the in-browser data for now
      if (e instanceof ApiError && e.status >= 400 && e.status < 500) throw e;
      setRemoteOk(false);
      remoteRetryAt = Date.now() + 120000;
      console.warn("caMap: remote server failed, using the static data", e);
    }
  }
  return wrapStatic(staticApi[k])(...args);
}

export const api = Object.fromEntries(Object.keys(serverApi).map((k) => [k, function call(...args) {
  if (decision) return decision.then(() => call(...args));
  if (mode !== "static") return serverApi[k](...args);
  if (apiBase && REMOTE_KEYS.has(k)) return viaRemote(k, args);
  const res = wrapStatic(staticApi[k])(...args);
  return k === "route" ? res.then(markNoTide) : res;
}]));
api.prefetch = () => { if (mode === "static") staticApi.prefetch(); };
api.timelineInfo = () => (mode === "static" ? staticApi.timelineInfo() : Promise.resolve(null));
