// Persistent settings (localStorage) and the last computed route (Cache Storage).
import { foldVi } from "./format.js";

const K = "camap.";
const DATA_CACHE = "camap-data-v1";
const LAST_ROUTE_URL = "__camap/last-route.json"; // Cache Storage key, relative to the app
const VALID_THEMES = new Set(["auto", "day", "sun", "night"]);

export function load(key, def) {
  try {
    const v = localStorage.getItem(K + key);
    return v == null ? def : { ...(typeof def === "object" && !Array.isArray(def) ? def : {}), ...JSON.parse(v) };
  } catch {
    return def;
  }
}
export function loadRaw(key, def) {
  try {
    const v = localStorage.getItem(K + key);
    return v == null ? def : JSON.parse(v);
  } catch {
    return def;
  }
}
export function save(key, value) {
  try { localStorage.setItem(K + key, JSON.stringify(value)); } catch { /* quota / private mode */ }
}

export const DEFAULT_SETTINGS = {
  units: "metric",          // metric | nautical
  voice: true,
  safety_margin_m: null,    // null = server default from /api/meta
  theme: "auto",            // auto | day | sun | night
  night: "auto",            // legacy: auto | on | off
  headingUp: true,
  simMult: 20,
  layers: { bridges: true, gates: true, ferry: true, levels: false, salinity: false },
};

export function loadSettings() {
  const raw = loadRaw("settings", null);
  const s = load("settings", DEFAULT_SETTINGS);
  s.layers = { ...DEFAULT_SETTINGS.layers, ...(s.layers || {}) };
  if (!raw || !VALID_THEMES.has(raw.theme)) {
    if (s.night === "on") s.theme = "night";
    else if (s.night === "off") s.theme = "day";
    else s.theme = "auto";
  }
  return s;
}
export const saveSettings = (s) => save("settings", s);

export const loadVessel = () => loadRaw("vessel", null);
export const saveVessel = (v) => save("vessel", v);

/** The user's own boat, measured by hand; it stays in the list when another boat is chosen. */
export function loadOwnBoat() {
  const v = loadRaw("ownBoat", null);
  return v && ["air_draft_m", "draft_m", "beam_m", "speed_kmh"].every((k) => +v[k] > 0) ? { ...v, ui: "custom" } : null;
}
export const saveOwnBoat = (v) => save("ownBoat", v);

/** The theme shown for a setting. index.html repeats this (without the light sensor) before the first paint. */
export function themeFor(pref, hourVn, lux = null) {
  if (pref === "day" || pref === "sun" || pref === "night") return pref;
  if (hourVn >= 18 || hourVn < 6) return "night";
  return lux != null && lux > 40000 ? "sun" : "day";
}

/**
 * Boat to compute with. boats: [{ui, preset, nums}], the default first. A saved boat always keeps its
 * own numbers: swapping it for the low default would let it under bridges it cannot pass. A named boat
 * saved with bigger numbers than that name stands for today becomes the user's own ("custom"). `final`:
 * the server's presets are known, so a preset that is not among them will never exist.
 */
export function resolveVessel(saved, boats, { final = false } = {}) {
  const def = { preset: boats[0].preset, ui: boats[0].ui, ...boats[0].nums };
  if (!saved || !(+saved.air_draft_m > 0)) return def;
  const v = { ...def, ui: undefined, ...saved };
  if (!boats.some((b) => b.preset === v.preset)) return final ? { ...v, preset: def.preset, ui: "custom" } : v;
  if (v.ui === "custom") return v;
  const b = boats.find((x) => x.ui === (v.ui || v.preset));
  const same = b && (v.ui
    ? ["air_draft_m", "draft_m", "beam_m"].every((k) => +v[k] <= +b.nums[k])
    : Object.keys(b.nums).every((k) => +b.nums[k] === +v[k]));
  return same ? { preset: b.preset, ui: b.ui, ...b.nums } : { ...v, ui: "custom" };
}

/** One decimal, sizes rounded UP: 2.55 m must not become 2.5 m, a boat lower than the real one. */
export function roundVesselField(key, value, min, max) {
  const v = Math.min(max, Math.max(min, value));
  return +(key === "speed_kmh" ? v : Math.ceil(v * 10 - 1e-6) / 10).toFixed(1);
}

/** The same measurements? */
export function sameVessel(a, b) {
  return ["air_draft_m", "draft_m", "beam_m", "speed_kmh"].every((k) => +a[k] === +b[k]);
}

// ---- GPS point hygiene (P0-6): never persist stale GPS coordinates ----
export const GPS_MAX_AGE_MS = 60_000;

export function isGpsPoint(p) {
  if (!p) return false;
  if (p.source === "gps") return true;
  const lbl = String(p.label || "").trim().toLowerCase();
  return lbl === "vị trí của bạn" || lbl === "vị trí của tôi" /* saved by an older version */ || lbl === "vị trí lúc tìm lại đường";
}

export function isFreshGps(atMs, nowMs = Date.now(), maxAgeMs = GPS_MAX_AGE_MS) {
  return typeof atMs === "number" && Number.isFinite(atMs) && atMs > 0 && (nowMs - atMs) <= maxAgeMs;
}

/** Older versions kept the ends of the last trip, and the next visit then asked for the start instead of the destination. */
export function forgetOldPoints() {
  try { localStorage.removeItem(K + "points"); } catch { /* ignore */ }
}

// ---- recent places (also used for offline search & Home quick chips) ----
// P1-18: dedupe by name + ~110 m coordinate grid so distinct places with the same name stay separate
export function placeDedupeKey(label, lonlat) {
  const f = foldVi(label || "");
  if (!Array.isArray(lonlat) || lonlat.length < 2) return f;
  return `${f}@${Math.round(+lonlat[0] * 1000)},${Math.round(+lonlat[1] * 1000)}`;
}

export function recentPlaces() { return loadRaw("recents", []); }
export function addRecent(p) {
  if (!p || !p.lonlat || !p.label) return;
  const key = placeDedupeKey(p.label, p.lonlat);
  const list = recentPlaces().filter((x) => placeDedupeKey(x.label, x.lonlat) !== key);
  list.unshift({ label: p.label, lonlat: p.lonlat, kind: p.kind || "recent", detail: p.detail || "" });
  save("recents", list.slice(0, 15));
}
export function searchRecents(q) {
  const f = foldVi(q);
  if (!f) return [];
  return recentPlaces().filter((x) => foldVi(x.label + " " + (x.detail || "")).includes(f));
}

// ---- active navigation session (P1-9: recover after accidental reload) ----
export const ACTIVE_NAV_MAX_AGE_MS = 12 * 3600 * 1000;

export function saveActiveNav(session) {
  if (!session) return;
  save("activeNav", { ...session, updatedAt: Date.now() });
}
export function loadActiveNav(nowMs = Date.now()) {
  const s = loadRaw("activeNav", null);
  if (!s || typeof s.updatedAt !== "number" || (nowMs - s.updatedAt) > ACTIVE_NAV_MAX_AGE_MS) return null;
  return s;
}
export function clearActiveNav() {
  try { localStorage.removeItem(K + "activeNav"); } catch { /* ignore */ }
}

// ---- last route ----
export async function saveLastRoute(entry) {
  const body = JSON.stringify({ ...entry, savedAt: new Date().toISOString() });
  try {
    const c = await caches.open(DATA_CACHE);
    await c.put(LAST_ROUTE_URL, new Response(body, { headers: { "Content-Type": "application/json" } }));
    return true;
  } catch {
    try { localStorage.setItem(K + "lastRoute", body); return true; } catch { return false; }
  }
}
export async function loadLastRoute() {
  try {
    const c = await caches.open(DATA_CACHE);
    const r = await c.match(LAST_ROUTE_URL);
    if (r) return await r.json();
  } catch { /* fall through */ }
  return loadRaw("lastRoute", null);
}
export async function clearLastRoute() {
  try { const c = await caches.open(DATA_CACHE); await c.delete(LAST_ROUTE_URL); } catch { /* ignore */ }
  try { localStorage.removeItem(K + "lastRoute"); } catch { /* ignore */ }
}

// ---- shareable route URL (P2) ----
export function buildShareUrl(baseUrl, { from, to, vessel } = {}) {
  const u = new URL(baseUrl);
  u.search = "";
  const fmtLL = (ll) => `${(+ll[0]).toFixed(5)},${(+ll[1]).toFixed(5)}`;
  if (from && Array.isArray(from.lonlat) && from.lonlat.length >= 2) {
    u.searchParams.set("from", fmtLL(from.lonlat));
    if (from.label) u.searchParams.set("fl", String(from.label).slice(0, 60));
  }
  if (to && Array.isArray(to.lonlat) && to.lonlat.length >= 2) {
    u.searchParams.set("to", fmtLL(to.lonlat));
    if (to.label) u.searchParams.set("tl", String(to.label).slice(0, 60));
  }
  if (vessel) {
    if (vessel.ui) u.searchParams.set("v", String(vessel.ui));
    else if (vessel.preset) u.searchParams.set("v", String(vessel.preset));
    if (vessel.ui === "custom" && Number.isFinite(+vessel.air_draft_m)) {
      u.searchParams.set("air", String(+vessel.air_draft_m));
    }
  }
  return u.toString();
}

/** "105.4,9.7,14" as `count` numbers, or null. */
function numbersParam(raw, count) {
  const parts = String(raw || "").split(",");
  const nums = parts.map((x) => (x.trim() ? Number(x) : NaN));
  return nums.length === count && nums.every(Number.isFinite) ? nums : null;
}
const inRegion = ([lon, lat]) => lon >= 100 && lon <= 112 && lat >= 7 && lat <= 14;

function parseLLParam(raw) {
  const ll = numbersParam(raw, 2);
  return ll && inRegion(ll) ? ll : null;
}

/** The part of the map a page links to: ?at=lon,lat,zoom or ?box=west,south,east,north. Null when there is none, or a wrong one. */
export function parsePlaceUrl(search) {
  const p = new URLSearchParams(search || "");
  const at = numbersParam(p.get("at"), 3);
  if (at && inRegion(at) && at[2] >= 5 && at[2] <= 17) return { center: at.slice(0, 2), zoom: at[2] };
  const box = numbersParam(p.get("box"), 4);
  if (!box) return null;
  const [w, s, e, n] = box;
  if (!inRegion([w, s]) || !inRegion([e, n]) || w >= e || s >= n) return null;
  return { center: [(w + e) / 2, (s + n) / 2], box };
}

/** The address without the place, once the map has been moved away from it. */
export function withoutPlace(href) {
  const u = new URL(href);
  u.searchParams.delete("at");
  u.searchParams.delete("box");
  return u.toString();
}

export function parseShareUrl(search) {
  const p = new URLSearchParams(search || "");
  const fromLL = parseLLParam(p.get("from"));
  const toLL = parseLLParam(p.get("to"));
  if (!fromLL && !toLL) return null;
  const airRaw = p.get("air");
  const air = airRaw != null ? Number(airRaw) : null;
  return {
    from: fromLL ? { lonlat: fromLL, label: (p.get("fl") || `${fromLL[1].toFixed(5)}, ${fromLL[0].toFixed(5)}`).slice(0, 80) } : null,
    to: toLL ? { lonlat: toLL, label: (p.get("tl") || `${toLL[1].toFixed(5)}, ${toLL[0].toFixed(5)}`).slice(0, 80) } : null,
    vesselUi: p.get("v") || null,
    air_draft_m: air != null && Number.isFinite(air) && air > 0 && air <= 40 ? air : null,
  };
}
