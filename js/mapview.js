// MapLibre map: basemap style from the server or native Local Range Server, the route and what stands on it,
// the colours of the three themes (day / sun / night), popups, point picking, layer toggles.
/* global maplibregl */

import { registerProtocol, registerArchive } from "./tilecache.js";
import { getAssetBaseUrl, isNative } from "./platform.js";
import {
  esc, numVi, fmtClock, fmtDuration, headroomClass, toneStatus, STATUS_ICON, CONFIDENCE_VI, gateState, isGuessedGate,
  isLowConfidence, issuedAgeInfo, toVnInputValue, INDEPENDENT, KTTV_SUB, sourcesLink,
} from "./format.js";
import { itemPoint } from "./nav.js";
import { bboxOf, pointAlong } from "./geo.js";
import { MAP_COLORS, markImage } from "./mapmarks.js";
import { uiSvg } from "./icons.js";
import { headroomShown } from "./steps.js";
import { bridgePageRow } from "./parts.js";
import { isMobile } from "./ui.js";
import { blockerDetail, blockersOf } from "./vehicles.js";

export const OSM_ATTRIBUTION = "© OpenStreetMap contributors (ODbL)";

let map = null;
let textFont = ["Noto Sans Regular"];
let handlers = {};
let current = { route: null, blocks: [] };
let markers = { from: null, to: null, me: null, time: null };
let currentTheme = "day";
let baseOriginals = null;
let navOriginals = null;
let routeDimActive = false;

// `map` stays null until its style and our own layers are in, so `if (!map)` means "not drawable
// yet". Calls that come earlier (weak signal) wait here, the latest of each kind, and are replayed.
const waiting = new Map();
function whenReady(key, fn) {
  if (map) return false;
  waiting.delete(key);
  waiting.set(key, fn);
  return true;
}

const popup = () => new maplibregl.Popup({ closeButton: true, maxWidth: "min(310px, calc(100vw - 88px))", focusAfterOpen: false, anchor: "bottom", offset: 10 });

// Basemap layer ids per toggle group (from pipeline/tiles_app style).
const GROUPS = {
  bridges: ["bridge", "bridge-label", "app-route-bridges-dim"],
  gates: ["gate", "gate-label", "app-gates-live", "app-gates-live-label"],
  ferry: ["ferry-line", "ferry-terminal", "ferry-terminal-label"],
  levels: ["app-levels", "app-levels-label"],
  salinity: ["app-salinity", "app-salinity-label"],
};

const EMPTY = { type: "FeatureCollection", features: [] };

/**
 * Rewrite style URLs so everything is served by our own origin (or native 127.0.0.1 asset server).
 */
export function normalizeStyle(style, { downloaded = new Set(), offline = false, base = null } = {}) {
  const native = isNative();
  const resolvedBase = (base || getAssetBaseUrl() || (typeof location !== "undefined" ? new URL(".", location.href).href : "")).replace(/\/$/, "");
  let allowedOrigin = typeof location !== "undefined" ? location.origin : "";
  try {
    if (resolvedBase) allowedOrigin = new URL(resolvedBase + "/").origin;
  } catch { /* ignore */ }
  const fix = (s) => String(s).replaceAll("{origin}", resolvedBase);
  const pmtilesUrls = [];
  const overviewish = (u) => /overview/i.test(u);

  for (const [id, src] of Object.entries(style.sources || {})) {
    if (typeof src.url !== "string" || !src.url.startsWith("pmtiles://")) continue;
    const target = fix(src.url.slice("pmtiles://".length));
    let abs;
    try { abs = new URL(target, resolvedBase + "/tiles/"); } catch { continue; }
    if (abs.origin !== allowedOrigin) {
      abs = new URL(resolvedBase + "/tiles/" + abs.pathname.split("/").pop());
    }
    let url = abs.href;
    if (!native && offline && !downloaded.has(url) && !overviewish(id + url)) {
      const alt = [...downloaded].find((u) => u.endsWith(".pmtiles") && !overviewish(u));
      if (alt) url = alt;
    }
    src.url = "pmtiles://" + url;
    if (!src.attribution) src.attribution = OSM_ATTRIBUTION;
    pmtilesUrls.push(url);
  }
  if (style.glyphs) {
    let g = fix(style.glyphs);
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(g)) {
      g = g.startsWith("/") ? allowedOrigin + g : resolvedBase + "/" + g;
    }
    let ok = false;
    try {
      ok = new URL(g.replace("{fontstack}", "f").replace("{range}", "r"), resolvedBase + "/").origin === allowedOrigin;
    } catch { /* ignore */ }
    style.glyphs = ok ? g : resolvedBase + "/glyphs/{fontstack}/{range}.pbf";
  }
  if (style.sprite) {
    try {
      if (new URL(fix(style.sprite), resolvedBase + "/").origin !== allowedOrigin) delete style.sprite;
    } catch { delete style.sprite; }
  }
  const lab = (style.layers || []).find((l) => l.layout && Array.isArray(l.layout["text-font"]));
  if (lab) textFont = lab.layout["text-font"];
  return { style, pmtilesUrls };
}

const VENDOR = { maplibregl: "vendor/maplibre-gl.js", pmtiles: "vendor/pmtiles.js" };

/** The map libraries are 1 MB: loaded here, not in index.html, so the rest of the app never waits. */
function loadVendor(name) {
  if (globalThis[name]) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = VENDOR[name];
    s.onload = resolve;
    s.onerror = () => { s.remove(); reject(new Error("Không tải được bản đồ. Kiểm tra sóng rồi thử lại.")); };
    document.head.append(s);
  });
}

/** Resolves when the map can be drawn on; may be called again after a failure. view: {center, zoom}, or a `box` to show all of. */
export async function initMap(container, { meta, styleUrl, downloaded, offline, view, on }) {
  handlers = on || {};
  await Promise.all(Object.keys(VENDOR).map(loadVendor));
  registerProtocol(maplibregl);
  const base = getAssetBaseUrl();
  const fullStyleUrl = /^[a-z][a-z0-9+.-]*:\/\//i.test(styleUrl)
    ? styleUrl
    : (base ? `${base}/${styleUrl.replace(/^\/+/, "")}` : styleUrl);
  const res = await fetch(fullStyleUrl);
  if (!res.ok) throw new Error(`Không tải được bản đồ (${res.status}).`);
  const { style, pmtilesUrls } = normalizeStyle(await res.json(), { downloaded, offline, base });
  style.transition = { duration: 0, delay: 0 }; // else the first frames fade from day to night colours: a white flash
  archives = pmtilesUrls;
  archives.forEach(registerArchive);

  const m = new maplibregl.Map({
    container,
    style,
    center: (view && view.center) || meta?.center || style.center || [105.8, 10.1],
    zoom: (view && view.zoom) ?? meta?.zoom ?? style.zoom ?? 8,
    ...(view?.box && { bounds: view.box, fitBoundsOptions: { padding: { top: 84, bottom: 40, left: 20, right: 20 }, maxZoom: 15 } }), // clear of the search bar
    minZoom: 4.5,
    maxZoom: 17,
    attributionControl: false,
    pitchWithRotate: false,
    dragRotate: true,
    touchPitch: false,
    locale: {
      "NavigationControl.ZoomIn": "Phóng to",
      "NavigationControl.ZoomOut": "Thu nhỏ",
      "NavigationControl.ResetBearing": "Quay về hướng bắc",
    },
  });
  // Whole Vietnam incl. Hoàng Sa / Trường Sa must stay reachable (sovereignty labels).
  m.setMaxBounds([[97, 0], [123, 26]]);
  // The OSM attribution is the link #osm in index.html: always visible, also before the map is there.
  m.addControl(new maplibregl.ScaleControl({ unit: "metric" }), "bottom-left");
  if (!matchMedia("(pointer: coarse)").matches) {
    m.addControl(new maplibregl.NavigationControl({ showZoom: true, showCompass: false }), "bottom-right");
  }

  m.on("error", onMapError);
  m.on("styleimagemissing", (e) => { // the marks of bridges and gates are drawn when first needed, see mapmarks.js
    const img = markImage(e.id);
    if (img && !m.hasImage(e.id)) m.addImage(e.id, img.data, img.options);
  });
  // "style.load", not "load": the latter also waits for every tile in view, which may take minutes.
  try {
    await new Promise((resolve, reject) => {
      m.once("style.load", resolve);
      m.once("error", (e) => reject((e && e.error) || new Error("Bản đồ bị lỗi.")));
    });
    map = m;
    addAppLayers();
    bindEvents();
    captureOriginals();
  } catch (e) {
    map = null;
    baseOriginals = null;
    m.remove();
    throw e;
  }
  window.camapMap = map;
  const calls = [...waiting.values()];
  waiting.clear();
  for (const fn of calls) {
    try { fn(); } catch (e) { console.error(e); }
  }
  return map;
}

// ---- basemap download failures: remember what failed, so that a retry reloads only that ----
let archives = [];
const failed = { sources: new Set(), tiles: new Map() };
let retryTimer = null;

function onMapError(e) {
  console.warn("caMap: map error", (e && e.error) || e);
  const id = e && e.sourceId;
  if (!id || id.startsWith("app-")) return; // not a basemap download
  const c = e.tile && e.tile.tileID && e.tile.tileID.canonical;
  if (c) {
    if (!failed.tiles.has(id)) failed.tiles.set(id, new Map());
    failed.tiles.get(id).set(`${c.z}/${c.x}/${c.y}`, { z: c.z, x: c.x, y: c.y });
  } else {
    failed.sources.add(id);
  }
  if (handlers.onBasemap) handlers.onBasemap("error");
}

/** Reload the basemap parts that failed. Reports "retrying", then "ok" or "error", via onBasemap. */
export function retryBasemap() {
  if (!map || !(failed.sources.size || failed.tiles.size)) return;
  const sources = [...failed.sources];
  const tiles = [...failed.tiles].filter(([id]) => !failed.sources.has(id));
  failed.sources.clear();
  failed.tiles.clear();
  if (handlers.onBasemap) handlers.onBasemap("retrying");
  // pmtiles keeps a failed header/directory read for ever: only a fresh archive asks the network again
  archives.forEach(registerArchive);
  for (const id of sources) { const s = map.getSource(id); if (s && s.setUrl) s.setUrl(s.url); }
  for (const [id, t] of tiles) map.refreshTiles(id, [...t.values()]);
  const settle = () => {
    if (failed.sources.size || failed.tiles.size) return; // onMapError has reported it
    if (!map.areTilesLoaded()) { retryTimer = setTimeout(settle, 1000); return; }
    if (handlers.onBasemap) handlers.onBasemap("ok");
  };
  clearTimeout(retryTimer);
  retryTimer = setTimeout(settle, 1000);
}

export function getMap() { return map; }

function firstSymbolId() {
  const l = map.getStyle().layers.find((x) => x.type === "symbol");
  return l ? l.id : undefined;
}

function addAppLayers() {
  for (const id of ["app-route", "app-done", "app-points", "app-blocks", "app-highlight", "app-gates-live", "app-levels", "app-salinity", "app-taken"]) {
    map.addSource(id, { type: "geojson", data: EMPTY });
  }
  const beforeLabels = firstSymbolId();

  const round = { "line-join": "round", "line-cap": "round" };
  const width = (far, near) => ["interpolate", ["linear"], ["zoom"], 6, far, 12, near];
  map.addLayer({ id: "app-route-casing", type: "line", source: "app-route", layout: round, paint: { "line-width": width(7, 10) } }, beforeLabels);
  map.addLayer({ id: "app-route-line", type: "line", source: "app-route", layout: round, paint: { "line-width": width(4, 6) } }, beforeLabels);
  map.addLayer({ id: "app-done-line", type: "line", source: "app-done", layout: round, paint: { "line-width": width(4, 6) } }, beforeLabels);

  // Live gates, official level stations, salinity stations
  const dot = (id, source, radius, more = {}) => map.addLayer({ id, type: "circle", source, ...more, paint: { "circle-radius": radius, "circle-stroke-width": 2, ...more.paint } });
  const name = (id, source, minzoom) => map.addLayer({
    id, type: "symbol", source, minzoom,
    layout: { "text-field": ["get", "label"], "text-font": textFont, "text-size": 12, "text-offset": [0, 0.9], "text-anchor": "top", "text-optional": true },
    paint: { "text-halo-width": 1.5 },
  });
  dot("app-gates-live", "app-gates-live", ["interpolate", ["linear"], ["zoom"], 7, 3, 12, 5, 15, 7], { minzoom: 7 });
  name("app-gates-live-label", "app-gates-live", 12);
  dot("app-levels", "app-levels", 7);
  name("app-levels-label", "app-levels", 8);
  dot("app-salinity", "app-salinity", 7);
  name("app-salinity-label", "app-salinity", 8);

  // What stands on the route. The dot marks the place at any scale, the label next to it says what it means;
  // where labels would cover each other the most serious one stays.
  const near = ["interpolate", ["linear"], ["zoom"], 7, 3.5, 12, 5];
  for (const type of ["bridge", "gate", "wait"]) {
    dot(MARKS[type], "app-points", near, { filter: ["==", ["get", "type"], type] });
  }
  dot("app-blocks", "app-blocks", near);
  for (const [type, id] of Object.entries(MARKS)) {
    map.addLayer({
      id: `${id}-label`, type: "symbol", source: type === "block" ? "app-blocks" : "app-points",
      ...(type === "block" ? {} : { filter: ["==", ["get", "type"], type] }),
      layout: {
        "text-field": ["get", "label"], "text-font": textFont, "text-size": 12, "text-variable-anchor-offset": LABEL_PLACES, "text-justify": "auto", "text-padding": 6, "icon-text-fit": "width", "symbol-sort-key": ["get", "rank"],
      },
    });
  }
  // The pins and the time of the trip are HTML on top of the map: this layer keeps their places free of labels.
  map.addLayer({
    id: "app-taken", type: "symbol", source: "app-taken",
    layout: {
      "text-field": ["get", "text"], "text-font": textFont, "text-size": ["get", "size"], "text-offset": ["get", "offset"], "text-padding": 4,
      "text-allow-overlap": true,
    },
    paint: { "text-opacity": 0 },
  });
  map.addLayer({
    id: "app-highlight", type: "circle", source: "app-highlight",
    paint: { "circle-color": "rgba(0,0,0,0)", "circle-radius": 18, "circle-stroke-width": 3 },
  });
  // A bridge off the route is a small dot; open when nobody measured or published its height (P1-15: never green).
  if (map.getLayer("bridge")) {
    try {
      map.setPaintProperty("bridge", "circle-radius", ["interpolate", ["linear"], ["zoom"], 12, 2.5, 15, 4]);
      map.setPaintProperty("bridge", "circle-stroke-width", 1.5);
    } catch { /* ignore */ }
  }
}

/** Where the label may stand around its dot (in em of 12 px); its icon makes it reach 25 px to the left of the text and 8 to the right. */
const LABEL_PLACES = [
  "left", [2.8, 0], "top", [0.7, 1.4], "bottom", [0.7, -1.4], "top-left", [2.5, 1.1], "bottom-left", [2.5, -1.1],
  "right", [-1.4, 0], "top-right", [-1.1, 1.1], "bottom-right", [-1.1, -1.1],
];

/** Layer of each kind of mark; its label is the same id with "-label". */
const MARKS = { bridge: "app-route-bridges", gate: "app-route-gates", wait: "app-route-waits", block: "app-blocks" };
const RANK = { danger: 0, warn: 1 };
const mark = (status, icon, label) => ({ status, icon, label, rank: RANK[status] ?? 2 });

/** "dư 3,4 m", "chỉ dư 40 cm", "khoảng 3 m" next to a bridge. */
function bridgeMark(b) {
  const tone = headroomClass(b.headroom_m, b.confidence);
  const guess = isLowConfidence(b.confidence) ? "khoảng " : "";
  const m = headroomShown(b.headroom_m);
  const label = m == null ? "chưa có số đo" : tone === "block" ? "không qua được" : tone === "block-est" ? "có thể không qua"
    : tone.startsWith("tight") ? `chỉ dư ${guess}${m}` : `dư ${guess}${m}`;
  return mark(toneStatus(tone), STATUS_ICON[toneStatus(tone)], label);
}

/** The same few words as on Android: the label has room for no more, the card of the gate says the rest. */
const GATE_WORD = { open: "mở", closed_lock_operating: "qua âu", closed_no_passage: "đóng" };
function gateMark(g) {
  const { status } = gateState(g);
  const label = !GATE_WORD[g.state] ? "chưa rõ" : isGuessedGate(g) ? (g.state === "open" ? "có thể mở" : "có thể đóng") : GATE_WORD[g.state];
  return mark(status, STATUS_ICON[status], label);
}

/** A place in the way: "hở 5,1 m" when its size is known, else its name. */
function blockMark(b) {
  const [x] = blockersOf({ blocks_on_shortest_route: [b] });
  const have = x.have != null ? `${x.kind === "bridge" ? "hở" : "rộng"} ${x.guessed ? "khoảng " : ""}${numVi(Math.floor(x.have * 10 + 1e-6) / 10, 1).replace(/,0$/, "")} m` : x.title;
  return mark(x.guessed ? "warn" : "danger", x.guessed ? "warn" : "close", x.kind === "gate" ? "cống đóng" : have);
}

// ------------------------------------------------------------------------------------------
// data setters

export function setRoute(model) {
  if (whenReady("route", () => setRoute(model))) return;
  current.route = model;
  const r = model ? model.result : null;
  map.getSource("app-route").setData(model && model.line
    ? { type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: model.line.coords } } : EMPTY);
  map.getSource("app-done").setData(EMPTY);
  map.getSource("app-highlight").setData(EMPTY);
  const feats = [];
  if (r && model.ok) {
    (r.bridges || []).forEach((b, i) => {
      const p = itemPoint(b);
      if (p) feats.push(pt(p, { type: "bridge", idx: i, ...bridgeMark(b) }));
    });
    (r.gates || []).forEach((g, i) => {
      const p = itemPoint(g);
      if (p) feats.push(pt(p, { type: "gate", idx: i, ...gateMark(g) }));
    });
    (r.waits || []).forEach((w, i) => {
      const p = itemPoint(w);
      if (p) feats.push(pt(p, { type: "wait", idx: i, ...mark("warn", "clock", `chờ ${fmtDuration((w.wait_s || 0) / 60)}`) }));
    });
  }
  map.getSource("app-points").setData({ type: "FeatureCollection", features: feats });
  const blocks = r && !r.ok ? (r.blocks_on_shortest_route || []) : [];
  current.blocks = blocks;
  map.getSource("app-blocks").setData({
    type: "FeatureCollection",
    features: blocks.map((b, i) => { const p = itemPoint(b); return p && pt(p, { idx: i, ...blockMark(b) }); }).filter(Boolean),
  });
  setOffRouteStructuresDim(Boolean(model));
  showRouteTime(model, feats);
}

/** The time of the trip, next to its line near the middle. */
function showRouteTime(model, marks) {
  if (markers.time) { markers.time.remove(); markers.time = null; }
  Object.assign(current, { marks: marks.map((f) => f.geometry.coordinates), time: null });
  const line = model && model.ok && model.line;
  if (!line || !(line.total > 0)) return syncTaken();
  const el = document.createElement("div");
  el.className = "call";
  el.textContent = fmtDuration(model.result.duration_min);
  markers.time = new maplibregl.Marker({ element: el, anchor: "center" }).setLngLat(pointAlong(line, line.total / 2).point).addTo(map);
  placeRouteTime();
}

/** Put the label where it covers no bridge, gate or pin at this zoom. It stays where it is as long as that place will do. */
function placeRouteTime() {
  const line = current.route && current.route.line;
  if (!markers.time || !line) return syncTaken();
  const el = markers.time.getElement();
  const w = el.offsetWidth || 72, h = el.offsetHeight || 28, gap = 12;
  const sides = [[0, -h / 2 - gap], [0, h / 2 + gap], [w / 2 + gap, 0], [-w / 2 - gap, 0]]; // above the line, below, right, left
  const pad = viewPadding(), box = map.getContainer();
  const dot = (at, r, cost, up = 0) => { const p = map.project(at); return { x: p.x, y: p.y - up, r, cost }; };
  const taken = (current.marks || []).map((c) => dot(c, 9, 10));
  if (markers.from) taken.push(dot(markers.from.getLngLat(), 16, 30));
  if (markers.to) taken.push(dot(markers.to.getLngLat(), 18, 30, 14)); // the head of the pin
  for (let i = 0; i <= 60; i++) taken.push(dot(pointAlong(line, (line.total * i) / 60).point, 3, 0.2)); // better next to the line than on it
  const look = (at, side) => {
    const c = pointAlong(line, line.total * at).point, p = map.project(c);
    const x = p.x + sides[side][0], y = p.y + sides[side][1];
    const over = taken.reduce((sum, d) => sum + (Math.abs(d.x - x) < w / 2 + d.r && Math.abs(d.y - y) < h / 2 + d.r ? d.cost : 0), 0);
    const out = x - w / 2 < pad.left || x + w / 2 > box.clientWidth - pad.right || y - h / 2 < pad.top || y + h / 2 > box.clientHeight - pad.bottom;
    return { at, side, c, cost: over + (out ? 20 : 0) + Math.abs(at - 0.5) + (side ? 0.3 : 0) };
  };
  if (!current.time || look(current.time.at, current.time.side).cost >= 5) {
    for (let i = 0; i <= 36; i++) for (const side of sides.keys()) {
      const x = look(0.05 + i * 0.025, side);
      if (!i && !side || x.cost < current.time.cost) current.time = x;
    }
    markers.time.setLngLat(current.time.c).setOffset(sides[current.time.side]);
  }
  current.time.offset = sides[current.time.side];
  syncTaken();
}

/** Tell the map which places the pins and the time of the trip take. */
function syncTaken() {
  const feats = [];
  const take = (marker, text, size, dy, dx = 0) => {
    if (!marker) return;
    const { lng, lat } = marker.getLngLat();
    feats.push(pt([lng, lat], { text, size, offset: [dx, dy] }));
  };
  if (!navOriginals) {
    const [dx, dy] = current.time?.offset || [0, 0];
    take(markers.time, `\u00a0${markers.time?.getElement().textContent}\u00a0`, 16, dy / 16, dx / 16);
    take(markers.from, "OO", 18, 0);
  }
  take(markers.to, "OO", 24, -0.8);
  map.getSource("app-taken").setData({ type: "FeatureCollection", features: feats });
}

function setOffRouteStructuresDim(dim) {
  if (!map || routeDimActive === dim) return;
  routeDimActive = dim;
  for (const id of ["bridge", "gate"]) {
    if (!map.getLayer(id)) continue;
    for (const k of ["circle-opacity", "circle-stroke-opacity"]) {
      try { map.setPaintProperty(id, k, dim ? 0.4 : 1); } catch { /* ignore */ }
    }
  }
}

function pt(coords, props) {
  return { type: "Feature", properties: props, geometry: { type: "Point", coordinates: coords } };
}

export function setTravelled(coords) {
  if (!map) return;
  map.getSource("app-done").setData(coords && coords.length > 1
    ? { type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: coords } } : EMPTY);
}

export function highlight(point) {
  if (!map) return;
  map.getSource("app-highlight").setData(point ? pt(point, {}) : EMPTY);
}

/** The parts of the map that are under the panel, the top bar or the guidance banner. */
export function computePadding() {
  const pad = { top: 0, bottom: 0, left: 0, right: 0 };
  const narrow = isMobile();
  const box = (id) => {
    const el = document.getElementById(id);
    return el && !el.hidden ? el.getBoundingClientRect() : null;
  };
  if (document.body.classList.contains("navigating")) {
    const top = box("nav-top"), bottom = box("nav-bottom");
    if (!narrow) { // both stand in the left column
      if (bottom) pad.left = Math.round(bottom.right + 12);
      return pad;
    }
    if (top) pad.top = Math.round(top.bottom + (box("nav-hazard") ? 64 : 12));
    if (bottom) pad.bottom = Math.round(window.innerHeight - bottom.top) + 12;
  } else if (document.body.classList.contains("has-route")) {
    const panel = document.getElementById("panel");
    if (!narrow) {
      if (panel) pad.left = Math.round(panel.getBoundingClientRect().right + 10);
      const card = box("route-top"); // on a phone on its side it stands on the map, next to the panel
      if (card && card.left >= pad.left - 10) pad.top = Math.round(card.bottom + 10);
      return pad;
    }
    if (panel) {
      const target = parseFloat(panel.style.getPropertyValue("--sheet-h"));
      pad.bottom = Math.min(Number.isFinite(target) ? target : panel.getBoundingClientRect().height, window.innerHeight * 0.66);
    }
    const ends = box("route-top");
    if (ends) pad.top = Math.round(ends.bottom + 10);
  }
  return pad;
}

/** What a whole route keeps clear of on the trip sheet: also the round buttons at the right edge, the OpenStreetMap line, and room for the head of a pin. */
function viewPadding() {
  const pad = computePadding();
  const badges = document.getElementById("badges").getBoundingClientRect(); // "Ngoại tuyến", "Bản đồ còn thiếu chỗ…": under the two ends
  return document.body.classList.contains("has-route") && !document.body.classList.contains("navigating")
    ? { ...pad, top: (badges.height ? Math.max(pad.top, Math.round(badges.bottom) + 8) : pad.top) + 20, right: pad.right + 40, bottom: pad.bottom + (document.getElementById("osm")?.offsetHeight || 16) + 4 } : pad;
}

/**
 * Padding for cameraForBounds, which adds it to the padding the map already has: only the difference is passed,
 * else the panel counts twice, nothing fits and MapLibre leaves the map where it was. The margin around the
 * route shrinks on low screens.
 */
export function fitPadding(covered, current, height) {
  const margin = Math.min(56, Math.max(8, (height - covered.top - covered.bottom - 80) / 2));
  const want = { top: covered.top + margin, bottom: covered.bottom + margin, left: covered.left + 40, right: covered.right + 40 };
  return Object.fromEntries(Object.entries(want).map(([k, v]) => [k, v - (current[k] || 0)]));
}

let fitted = null; // { coords, covered }: the map shows all of this, until the user or a tap on a place moves it

/** Show all of `coords`, and the two pins of the trip: they may stand off its line. */
export function fitTo(coords, { animate = true, duration = 800 } = {}) {
  if (!coords || !coords.length || whenReady("camera", () => fitTo(coords, { animate: false }))) return;
  const pins = [markers.from, markers.to].filter(Boolean).map((m) => m.getLngLat()).filter(Boolean).map(({ lng, lat }) => [lng, lat]);
  const [w, s, e, n] = bboxOf([...coords, ...pins]);
  const covered = viewPadding();
  fitted = { coords, covered };
  const cam = map.cameraForBounds([[w, s], [e, n]], {
    padding: fitPadding(covered, map.getPadding(), map.getContainer().clientHeight), maxZoom: 15,
  });
  if (!cam) return; // no room at all
  // The covered part becomes the map's own padding (not only a margin for this move): when the panel changes
  // height later, for another boat or under the finger, the route moves with it instead of jumping out of sight.
  const view = { center: [(w + e) / 2, middleLat(s, n)], zoom: cam.zoom, bearing: 0, padding: covered };
  if (animate) map.flyTo({ ...view, duration });
  else map.jumpTo(view);
}

/** The latitude halfway between two others on the (Mercator) screen. */
function middleLat(a, b) {
  const y = (lat) => Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));
  return (Math.atan(Math.exp((y(a) + y(b)) / 2)) * 360) / Math.PI - 90;
}

export function flyTo(point, zoom = 15) {
  if (whenReady("camera", () => flyTo(point, zoom))) return;
  fitted = null;
  const pad = viewPadding();
  map.flyTo({ center: point, zoom: Math.max(map.getZoom(), zoom), padding: pad, duration: 850 });
}

let paddingLater = false;
export function updatePadding() {
  if (!map) return;
  if (typeof map.isMoving === "function" && map.isMoving()) { // setPadding would cut the move short
    if (paddingLater || document.body.classList.contains("navigating")) return; // guidance asks again by itself
    paddingLater = true;
    map.once("moveend", () => { paddingLater = false; updatePadding(); });
    return;
  }
  const covered = viewPadding();
  // The sheet or the screen has another height: a route seen whole stays so. Pulled up all the way, the sheet leaves nothing to fit.
  if (fitted && document.body.classList.contains("has-route") && !document.body.classList.contains("navigating")) {
    const same = Object.keys(covered).every((k) => Math.abs(covered[k] - fitted.covered[k]) < 2);
    if (same || (isMobile() && document.body.dataset.sheet === "full")) return;
    fitTo(fitted.coords, { duration: 250 });
    return;
  }
  map.setPadding(covered);
}

/** A notice came to the top of the map, or left it: a route seen whole stays so, a map the user has moved stays put. */
export function keepInSight() {
  if (fitted) updatePadding();
}

/** here: the start is where the user is, drawn like their position. */
export function setEndpoint(which, lonlat, { here = false } = {}) {
  if (whenReady("point-" + which, () => setEndpoint(which, lonlat, { here }))) return;
  if (markers[which]) { markers[which].remove(); markers[which] = null; }
  if (!lonlat) return syncTaken();
  const el = document.createElement("div");
  el.className = "pin " + which;
  el.title = which === "from" ? "Điểm đi (kéo để đổi)" : "Điểm đến (kéo để đổi)";
  el.innerHTML = which === "from" ? `<span class="${here ? "me-dot" : "start-dot"}"></span>` : uiSvg("pin");
  const m = new maplibregl.Marker({ element: el, draggable: true, ...(which === "from" ? { anchor: "center" } : { anchor: "bottom", offset: [0, 4] }) })
    .setLngLat(lonlat).addTo(map);
  m.on("dragend", () => {
    const ll = m.getLngLat();
    handlers.onDragPoint && handlers.onDragPoint(which, [ll.lng, ll.lat]);
  });
  markers[which] = m;
  syncTaken();
}

export function setUserPosition(lonlat, heading) {
  if (whenReady("me", () => setUserPosition(lonlat, heading))) return;
  if (!lonlat) { if (markers.me) { markers.me.remove(); markers.me = null; } return; }
  if (!markers.me) {
    const el = document.createElement("div");
    el.className = "me";
    el.innerHTML = `<span class="me-dot"></span><span class="boat">${uiSvg("go")}</span>`;
    markers.me = new maplibregl.Marker({ element: el, rotationAlignment: "map" }).setLngLat(lonlat).addTo(map);
  }
  markers.me.setLngLat(lonlat);
  if (heading != null && !Number.isNaN(heading)) markers.me.setRotation(heading);
}

let gatesLive = [];
let levelsData = [];
let salinityData = [];

export function setGatesLive(fc) {
  if (whenReady("gates", () => setGatesLive(fc))) return;
  const feats = ((fc && fc.features) || []).filter((f) => f.geometry).map((f, i) => ({
    ...f, properties: { ...f.properties, idx: i, status: gateState(f.properties).status, label: f.properties.name || "" },
  }));
  gatesLive = feats;
  map.getSource("app-gates-live").setData({ type: "FeatureCollection", features: feats });
  for (const id of ["gate", "gate-label"]) {
    if (map.getLayer(id)) map.setLayoutProperty(id, "visibility", feats.length ? "none" : "visible");
  }
}

export function setLevels(data) {
  if (whenReady("levels", () => setLevels(data))) return;
  levelsData = (data && data.stations) || [];
  const feats = levelsData.map((s, i) => (s.lon != null && s.lat != null)
    ? pt([s.lon, s.lat], { idx: i, label: s.station }) : null).filter(Boolean);
  map.getSource("app-levels").setData({ type: "FeatureCollection", features: feats });
}

/** Under 1 ‰ is fresh water, from 4 ‰ on it harms crops and is not fit to drink. */
export function salinityStatus(v) {
  if (v == null) return "";
  return v < 1 ? "ok" : v < 4 ? "warn" : "danger";
}

export function setSalinity(rows) {
  if (whenReady("salinity", () => setSalinity(rows))) return;
  salinityData = rows || [];
  const byStation = new Map();
  for (const r of salinityData) {
    if (r.lon == null || r.lat == null) continue;
    const prev = byStation.get(r.station);
    if (!prev || (r.salinity_max_permille ?? 0) > (prev.salinity_max_permille ?? 0)) byStation.set(r.station, r);
  }
  const feats = [...byStation.values()].map((r) => pt([r.lon, r.lat], {
    station: r.station, status: salinityStatus(r.salinity_max_permille), label: `${r.station} ${numVi(r.salinity_max_permille, 1)} ‰`,
  }));
  map.getSource("app-salinity").setData({ type: "FeatureCollection", features: feats });
}

export function setGroupVisible(group, on) {
  if (!map) return;
  for (const id of GROUPS[group] || []) {
    if (!map.getLayer(id)) continue;
    const vis = on && !((id === "gate" || id === "gate-label") && gatesLive.length) ? "visible" : "none";
    map.setLayoutProperty(id, "visibility", vis);
  }
}

// ------------------------------------------------------------------------------------------
// colours of the three themes, on top of the basemap style (sovereignty layers are never touched)

const landFill = (vietnam, abroad) => ["match", ["get", "class"], "vietnam", vietnam, abroad];
const byStatus = (c) => ["match", ["get", "status"], "ok", c.ok, "warn", c.warn, "danger", c.danger, c["ink-muted"]];

/** Shades the tokens do not have: land abroad, sea, borders, roads, small canals. */
const BASE = {
  day: { abroad: "#eceef1", sea: "#9cc4f4", pond: "#badbfc", province: "#c5c9ce", country: "#8e959e", halo: "#e1e4e8", minor: "#eceff3", major: "#ffffff", small: "#9cc5fb", canal: "#7db4fa" },
  sun: { abroad: "#e8eaed", sea: "#7eb2f2", pond: "#a5ccfa", province: "#9aa0a6", country: "#5f6368", halo: "#dadce0", minor: "#e5e8ec", major: "#d5d9df", small: "#669df6", canal: "#4285f4" },
  night: { abroad: "#171b20", sea: "#12243a", pond: "#1c3957", province: "#3c434d", country: "#5b636e", halo: "#282e36", minor: "#2a3038", major: "#343a44", small: "#1e4368", canal: "#224e7a" },
};

/** Paint of every layer that depends on the theme: { layer: { property: value } }. */
export function themePaint(theme) {
  const c = MAP_COLORS[theme], b = BASE[theme];
  const fill = (x) => ({ "fill-color": x });
  const line = (x) => ({ "line-color": x });
  const dot = (x) => ({ "circle-color": x, "circle-stroke-color": c["surface-map"] });
  const text = { "text-color": c["ink-muted"], "text-halo-color": c["map-land"] };
  const published = ["match", ["coalesce", ["get", "confidence"], ""], ["verified", "official"]];
  return {
    background: { "background-color": b.abroad },
    land: fill(landFill(c["map-land"], b.abroad)), "ov-land": fill(landFill(c["map-land"], b.abroad)),
    ocean: fill(b.sea), "ov-ocean": fill(b.sea), water: fill(c["map-water"]), "ov-water": fill(c["map-water"]), "water-pond": fill(b.pond),
    "boundary-province": line(b.province), "ov-boundary-province": line(b.province),
    "boundary-country": line(b.country), "ov-boundary-country": line(b.country),
    "boundary-country-halo": line(b.halo), "ov-boundary-country-halo": line(b.halo),
    "road-minor": line(b.minor), "road-major": line(b.major), "ov-road": line(b.major),
    "waterway-connector": line(b.small), "waterway-canal": line(b.canal), "waterway-river": line(c["map-river"]),
    "waterway-national-casing": { "line-color": c["map-land"], "line-opacity": 0.7 },
    "waterway-national": line(c["map-river"]), "ov-waterway-national": line(c["map-river"]),
    "ferry-line": line(c.control),
    "poi-market": dot(c.control), "ferry-terminal": dot(c.control), gate: dot(c["ink-muted"]),
    bridge: { "circle-color": [...published, c["ink-muted"], c["surface-map"]], "circle-stroke-color": [...published, c["surface-map"], c["ink-muted"]] },
    "poi-market-label": text, "poi-market-floating-label": text, "ferry-terminal-label": text, "gate-label": text, "bridge-label": text,
    "app-route-casing": line("#ffffff"), "app-route-line": line(c.route), "app-done-line": line(c.control),
    "app-gates-live": dot(byStatus(c)), "app-salinity": dot(byStatus(c)), "app-levels": dot(c.accent),
    "app-gates-live-label": text, "app-salinity-label": text, "app-levels-label": text,
    ...Object.fromEntries(Object.values(MARKS).flatMap((id) => [[id, dot(byStatus(c))], [`${id}-label`, { "text-color": c.ink }]])),
    "app-highlight": { "circle-stroke-color": c.accent },
  };
}

function captureOriginals() {
  if (!map || baseOriginals) return;
  baseOriginals = {};
  const themed = themePaint("day"); // every theme sets the same properties
  for (const layer of map.getStyle().layers) {
    // NEVER touch sovereignty layers
    if (/sovereignty/i.test(layer.id)) continue;
    if (themed[layer.id] || layer.type === "symbol") {
      baseOriginals[layer.id] = {};
      const keys = new Set(Object.keys(themed[layer.id] || {}));
      if (layer.type === "symbol") { keys.add("text-color"); keys.add("text-halo-color"); }
      for (const k of keys) {
        try { baseOriginals[layer.id][k] = map.getPaintProperty(layer.id, k); } catch { /* ignore */ }
      }
    }
  }
}

export function setTheme(theme = "day") {
  currentTheme = theme === "night" || theme === "sun" ? theme : "day";
  if (!map) return;
  captureOriginals();

  // Restore originals first so switching night -> sun or sun -> day is exact
  for (const [id, props] of Object.entries(baseOriginals || {})) {
    if (!map.getLayer(id) || /sovereignty/i.test(id)) continue;
    for (const [k, v] of Object.entries(props)) {
      try { map.setPaintProperty(id, k, v); } catch { /* ignore */ }
    }
  }

  const c = MAP_COLORS[currentTheme];
  const overrides = themePaint(currentTheme);
  for (const layer of map.getStyle().layers) {
    // NEVER touch sovereignty layers
    if (/sovereignty/i.test(layer.id)) continue;
    const over = { ...(overrides[layer.id] || {}) };
    if (layer.type === "symbol" && !overrides[layer.id]) { // names on the basemap
      if (/waterway|sea/i.test(layer.id)) {
        if (currentTheme === "night") Object.assign(over, { "text-color": "#8ab4f8", "text-halo-color": "#16263a" });
        else if (currentTheme === "day") Object.assign(over, { "text-color": "#1967d2", "text-halo-color": "#ffffff" });
      } else {
        const quiet = /province|country|road/i.test(layer.id);
        Object.assign(over, { "text-color": quiet ? c["ink-muted"] : c.ink, "text-halo-color": c["map-land"] });
      }
    }
    for (const [k, v] of Object.entries(over)) {
      try { map.setPaintProperty(layer.id, k, v); } catch { /* ignore */ }
    }
  }
  setMarkImages();
}

/** The marks are pictures, one set for each theme. */
function setMarkImages() {
  for (const id of Object.values(MARKS)) {
    try { map.setLayoutProperty(`${id}-label`, "icon-image", ["concat", `mark-${currentTheme}-`, ["get", "icon"], "-", ["get", "status"]]); } catch { /* ignore */ }
  }
}

export function setNight(on) {
  setTheme(on ? "night" : "day");
}

/** Off the route and of no use under way: names of roads, markets, ferries, other bridges and gates. */
const HIDDEN_UNDER_WAY = [
  "road-label", "poi-market", "poi-market-label", "poi-market-floating-label", "ferry-terminal", "ferry-terminal-label",
  "bridge", "bridge-label", "gate", "gate-label", "app-gates-live", "app-gates-live-label",
];

/** Bridges and gates off the route: back on the map while the boat is off it, nobody has checked them for this boat. */
const AROUND_THE_BOAT = ["bridge", "bridge-label", "gate", "gate-label", "app-gates-live", "app-gates-live-label"];
let offTheRoute = false;

/** The boat has left the route, or is not on it yet. */
export function setOffTheRoute(on) {
  if (!map || !navOriginals || offTheRoute === on) return;
  offTheRoute = on;
  setOffRouteStructuresDim(!on);
  for (const id of AROUND_THE_BOAT) {
    if (!navOriginals[id]) continue; // back as the user left them: what was turned off stays off
    try { map.setLayoutProperty(id, "visibility", on ? navOriginals[id].vis || "visible" : "none"); } catch { /* ignore */ }
  }
}

/** Under way: fainter roads, and only what stands on the route. */
export function setNavigating(on) {
  if (!map) return;
  if (on) fitted = null;
  else setOffTheRoute(false);
  if (on && !navOriginals) {
    navOriginals = {};
    for (const id of ["road-major", "road-minor", "ov-road"]) {
      if (!map.getLayer(id)) continue;
      navOriginals[id] = { opacity: map.getPaintProperty(id, "line-opacity") };
      try { map.setPaintProperty(id, "line-opacity", 0.28); } catch { /* ignore */ }
    }
    for (const id of HIDDEN_UNDER_WAY) {
      if (!map.getLayer(id)) continue;
      navOriginals[id] = { vis: map.getLayoutProperty(id, "visibility") };
      try { map.setLayoutProperty(id, "visibility", "none"); } catch { /* ignore */ }
    }
  } else if (!on && navOriginals) {
    for (const [id, orig] of Object.entries(navOriginals)) {
      if (!map.getLayer(id)) continue;
      if ("opacity" in orig) {
        try { map.setPaintProperty(id, "line-opacity", orig.opacity ?? 1); } catch { /* ignore */ }
      }
      if ("vis" in orig) {
        try { map.setLayoutProperty(id, "visibility", orig.vis || "visible"); } catch { /* ignore */ }
      }
    }
    navOriginals = null;
  }
  syncTaken();
}

// ------------------------------------------------------------------------------------------
// interaction: popups, tap / long-press to pick points

const CLICKABLE = [
  ...Object.values(MARKS), ...Object.values(MARKS).map((id) => `${id}-label`), "app-gates-live",
  "app-levels", "app-salinity", "bridge", "ferry-terminal", "gate", "poi-market",
];

function bindEvents() {
  map.on("click", (e) => {
    if (handlers.isNavigating && handlers.isNavigating()) return;
    const layers = CLICKABLE.filter((id) => map.getLayer(id));
    const f = map.queryRenderedFeatures([[e.point.x - 8, e.point.y - 8], [e.point.x + 8, e.point.y + 8]], { layers })[0];
    if (f) return featurePopup(f, e.lngLat);
    pickPopup([e.lngLat.lng, e.lngLat.lat]);
  });
  map.on("contextmenu", (e) => pickPopup([e.lngLat.lng, e.lngLat.lat]));
  let timer = null, start = null;
  map.on("touchstart", (e) => {
    if (e.originalEvent.touches.length !== 1) return;
    start = e.point;
    const ll = e.lngLat;
    timer = setTimeout(() => { timer = null; pickPopup([ll.lng, ll.lat]); }, 600);
  });
  const cancel = (e) => {
    if (!timer) return;
    if (e.type === "touchmove" && start && Math.hypot(e.point.x - start.x, e.point.y - start.y) < 10) return;
    clearTimeout(timer); timer = null;
  };
  map.on("touchmove", cancel);
  map.on("touchend", cancel);
  map.on("touchcancel", cancel);
  for (const id of CLICKABLE) {
    map.on("mouseenter", id, () => { map.getCanvas().style.cursor = "pointer"; });
    map.on("mouseleave", id, () => { map.getCanvas().style.cursor = ""; });
  }
  for (const type of ["dragstart", "zoomstart", "rotatestart"]) map.on(type, (e) => { if (e && e.originalEvent) fitted = null; });
  map.on("moveend", () => {
    if (markers.time && !navOriginals) placeRouteTime();
    if (handlers.onMoveEnd) handlers.onMoveEnd();
  });
  map.on("dragstart", () => handlers.onUserPan && handlers.onUserPan());
  map.on("rotate", () => handlers.onRotate && handlers.onRotate(map.getBearing()));
}

let openPopup = null;
function showPopup(lnglat, html) {
  if (openPopup) openPopup.remove();
  openPopup = popup().setLngLat(lnglat).setHTML(html).addTo(map);
  const el = openPopup.getElement();
  const content = el?.querySelector?.(".maplibregl-popup-content");
  if (content) {
    const watch = new ResizeObserver(() => fitPopup(el)); // now, and when it grows (js/feedback.js)
    watch.observe(content);
    openPopup.once("close", () => watch.disconnect());
  }
  return openPopup;
}

/** The part of `room` for a card this wide: under the search field `field` when it does not fit next to it. */
export function popupRoom(width, room, field) {
  return field?.width && field.right + 12 + width > room.right ? { ...room, top: Math.max(room.top, field.bottom + 8) } : room;
}

/** How far the map moves so that card `r` stands inside `room`, and next to the search field instead of under it. */
export function popupShift(r, room, field) {
  let dx = Math.min(0, r.left - room.left) || Math.max(0, r.right - room.right);
  const dy = Math.min(0, r.top - room.top) || Math.max(0, r.bottom - room.bottom);
  if (field?.width && r.left - dx < field.right + 12 && r.top - dy < field.bottom + 8) dx = r.left - field.right - 12;
  return [dx, dy];
}

/** The card of a place stands above it: keep it clear of the panel, the bars and the round buttons, moving the map if need be. */
function fitPopup(el) {
  const close = el.querySelector(".maplibregl-popup-close-button");
  if (close && !close.firstElementChild) close.innerHTML = uiSvg("close");
  const pad = computePadding(), side = 72; // the round buttons
  const field = isMobile() ? null : document.getElementById("home-top")?.getBoundingClientRect(); // over the map, in the left column
  const room = popupRoom(el.offsetWidth, {
    left: pad.left + 12, right: window.innerWidth - side,
    top: Math.max(pad.top, isMobile() ? 124 : 12), bottom: window.innerHeight - pad.bottom - 40, // the OpenStreetMap line
  }, field);
  el.style.setProperty("--popup-max", `${Math.max(140, Math.round(room.bottom - room.top - 24))}px`);
  const [dx, dy] = popupShift(el.getBoundingClientRect(), room, field);
  if (dx || dy) map.panBy([dx, dy], { duration: matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 250 });
}
export function closePopup() { if (openPopup) { openPopup.remove(); openPopup = null; } }

/** One filled button per screen: next to an open trip sheet that is "Bắt đầu đi". */
function pickActions(lonlat) {
  return `<div class="pick-actions">
    <button class="btn${document.body.classList.contains("has-route") ? "" : " primary"}" type="button" data-pick="from" data-ll="${lonlat.join(",")}">Đi từ đây</button>
    <button class="btn" type="button" data-pick="to" data-ll="${lonlat.join(",")}">Đến đây</button></div>`;
}

function pickPopup(lonlat) {
  if (handlers.isNavigating && handlers.isNavigating()) return;
  const p = showPopup(lonlat, `<h4>Điểm đã chọn</h4>
    <div class="muted">${lonlat[1].toFixed(5)}, ${lonlat[0].toFixed(5)}</div>${pickActions(lonlat)}`);
  wirePick(p);
}

function wirePick(p) {
  p.getElement().addEventListener("click", (ev) => {
    const b = ev.target.closest("[data-pick]");
    if (!b) return;
    const ll = b.dataset.ll.split(",").map(Number);
    p.remove();
    handlers.onPick && handlers.onPick(b.dataset.pick, ll);
  });
}

const KIND_VI = { gate: "Cống", lock: "Âu thuyền" };

function featurePopup(f, lngLat) {
  const P = f.properties || {};
  const ll = f.geometry && f.geometry.type === "Point" ? f.geometry.coordinates : [lngLat.lng, lngLat.lat];
  let html = "";
  const r = current.route && current.route.result;
  switch (f.layer.id.replace(/^(app-(?:route|blocks).*)-label$/, "$1")) {
    case "app-route-bridges": html = bridgeHtml(r.bridges[P.idx]); break;
    case "app-route-gates": html = gateHtml(r.gates[P.idx]); break;
    case "app-route-waits": {
      const w = r.waits[P.idx];
      html = `<h4>Điểm chờ</h4><p>${esc(w.text || w.reason)}</p>`;
      break;
    }
    case "app-blocks": html = blockHtml(current.blocks[P.idx]); break;
    case "app-gates-live": html = gateHtml(gatesLive[P.idx] ? gatesLive[P.idx].properties : P, true); break;
    case "app-levels": html = levelHtml(levelsData[P.idx]); break;
    case "app-salinity": html = salinityHtml(P.station); break;
    case "bridge": {
      html = `<h4>${esc(P.name || "Cầu không tên")}</h4><table class="kv">
        <tr><td>Gầm cầu cao (ước tính, ở mực nước chuẩn)</td><td><b>${P.clearance_m != null ? numVi(P.clearance_m, 1) + " m" : "chưa có"}</b></td></tr>
        <tr><td>Số liệu</td><td class="short">${esc(CONFIDENCE_VI[P.confidence] || P.confidence || "–")}</td></tr>
        ${P.province ? `<tr><td>Tỉnh</td><td class="short">${esc(P.province)}</td></tr>` : ""}</table>
        <p class="muted">Độ hở thật lên xuống theo con nước. Luôn tự nhìn trước khi qua cầu. ${sourcesLink()}</p>${bridgePageRow(P.bridge_id)}`;
      break;
    }
    case "poi-market": html = `<h4>${esc(P.name || "Chợ")}</h4><div class="muted">Chợ</div>`; break;
    case "gates":
    case "gate": html = `<h4>${esc(P.name || "Cống")}</h4><div>${esc(KIND_VI[P.kind] || "Cống")}${P.waterway_name ? " · " + esc(P.waterway_name) : ""}</div>
      <p class="muted">Bật “Cống, âu thuyền” trong Lớp bản đồ để xem cống đang đóng hay mở.</p>`; break;
    case "ferry-terminal": html = `<h4>${esc(P.name || "Bến phà / bến đò")}</h4><div class="muted">Bến phà</div>`; break;
    default: html = `<h4>${esc(P.name || "")}</h4>`;
  }
  const p = showPopup(ll, html + pickActions(ll));
  wirePick(p);
}

/** What the card is about, in one line: a status icon and the words for it. */
const verdict = (status, text) => `<p class="verdict"><span class="disc ${status}">${uiSvg(STATUS_ICON[status])}</span><span>${esc(text)}</span></p>`;

export function bridgeHtml(b) {
  if (!b) return "";
  const cls = headroomClass(b.headroom_m, b.confidence);
  const lowConf = isLowConfidence(b.confidence);
  const words = {
    ok: b.confidence === "official" ? "Qua được theo số công bố" : "Qua được",
    "ok-est": "Đoán qua được, chưa ai đo",
    tight: "Sát, dư dưới 1 m",
    "tight-est": "Có thể sát, phải tự ngó",
    block: "Không qua được",
    "block-est": "Có thể không qua được, chưa ai đo",
    unknown: "Chưa rõ",
  }[cls];
  return `<h4>${esc(b.title || b.name || "Cầu không tên")}</h4>
    ${verdict(toneStatus(cls), `${words}${b.headroom_m != null ? `, ${b.headroom_m < 0 ? "thiếu" : "dư"} ${lowConf ? "khoảng " : ""}${headroomShown(b.headroom_m)}` : ""}`)}
    <table class="kv">
      <tr><td>Gầm cầu cách nước lúc qua (ước tính)</td><td><b>${b.clearance_now_m != null ? numVi(b.clearance_now_m, 2) + " m" : "–"}</b></td></tr>
      <tr><td>Ghe cần (đã cộng khoảng dư an toàn)</td><td>${b.required_m != null ? numVi(b.required_m, 2) + " m" : "–"}</td></tr>
      <tr><td>Giờ qua dự kiến</td><td>${esc(fmtClock(b.time))}</td></tr>
      <tr><td>Số liệu</td><td class="short">${esc(CONFIDENCE_VI[b.confidence] || b.confidence || "–")}</td></tr>
    </table>
    <p class="muted">${lowConf ? "Chỉ là số ước tính. Tự nhìn trước khi qua. " : ""}${sourcesLink()}</p>${bridgePageRow(b.osm_way_id, ...(b.osm_way_ids || []))}`;
}

/** A place that stops the boat, in the words of the list on the trip sheet. */
export function blockHtml(b) {
  const [x] = blockersOf({ blocks_on_shortest_route: [b] });
  const bridge = x.kind === "bridge";
  const about = [b.time && `Lúc qua: ${fmtClock(b.time)}.`, bridge && !x.guessed && b.confidence && `Số liệu: ${CONFIDENCE_VI[b.confidence] || b.confidence}.`]
    .filter(Boolean).map(esc).concat(bridge ? sourcesLink() : []).join(" ");
  return `<h4>${esc(x.title)}</h4>${verdict(x.guessed ? "warn" : "danger", blockerDetail(x) || "Không qua được")}
    ${about ? `<p class="muted">${about}</p>` : ""}${bridge ? bridgePageRow(b.osm_way_id) : ""}`;
}

export function gateHtml(g, live = false) {
  if (!g) return "";
  const st = gateState(g);
  const nc = g.next_change ? `<tr><td>Đổi lần tới</td><td>${esc(fmtClock(g.next_change, new Date().toISOString()))}</td></tr>` : "";
  // state_text and text state the gate as open or closed: not for a guess
  const text = isGuessedGate(g) ? "Chỉ là ước đoán, chưa ai xác nhận." : live ? (g.state_text || st.text) : (g.text || st.text);
  const src = g.source_url && /^https?:\/\//.test(g.source_url)
    ? `<a href="${esc(g.source_url)}" target="_blank" rel="noopener noreferrer">Nguồn thông tin</a>` : "";
  return `<h4>${esc(g.name || g.title || "Cống")}</h4>
    ${verdict(st.status, st.text)}
    ${text !== st.text ? `<p>${esc(text)}</p>` : ""}
    <table class="kv">
      ${g.reason ? `<tr><td>Lý do</td><td>${esc(g.reason)}</td></tr>` : ""}
      ${nc}
      ${g.has_lock === true || g.has_lock === "true" ? `<tr><td>Âu thuyền</td><td>Có</td></tr>` : ""}
      ${g.delay_s ? `<tr><td>${g.opens_at ? "Chờ và qua âu" : "Thời gian qua âu"}</td><td>${fmtDuration(g.delay_s / 60)}</td></tr>` : ""}
    </table>
    <p class="muted">Cống đóng hay mở là số caMap ước tính theo quy tắc vận hành và thông báo đã có, không phải thông báo chính thức. ${src}</p>
    <p class="muted">${sourcesLink()}</p>`;
}

const LEVEL_KIND = {
  obs_max: "Cao nhất đã đo", obs_min: "Thấp nhất đã đo",
  fc_max: "Đỉnh (cơ quan KTTV dự báo)", fc_min: "Chân (cơ quan KTTV dự báo)",
  tide_fc_high: "Triều cao (cơ quan KTTV dự báo)", tide_fc_low: "Triều thấp (cơ quan KTTV dự báo)",
  alarm_I: "Báo động I", alarm_II: "Báo động II", alarm_III: "Báo động III",
};
const DATUM_VI = { hon_dau: "hệ cao độ Hòn Dấu", station: "hệ cao độ trạm" };

const dayAndHour = (o) => `${o.date || ""} ${o.time || ""}`;
const inOrder = (rows, dir) => [...(rows || [])].sort((a, b) => dir * (dayAndHour(a) > dayAndHour(b) ? 1 : dayAndHour(a) < dayAndHour(b) ? -1 : 0));

/**
 * What was measured last, newest first, and the forecast from today on; the bulletins come in any order.
 * A forecast that has run out keeps its last days: the badge says how old it is.
 */
export function levelRows(s, n = 4, today = toVnInputValue().slice(0, 10)) {
  const fc = inOrder(s.official_forecast, 1);
  const ahead = fc.filter((o) => (o.date || "") >= today);
  return { obs: inOrder(s.obs, -1).slice(0, n), fc: ahead.length ? ahead.slice(0, n) : fc.slice(-n) };
}

/** alone: a card on the map says by itself whose figures these are; in the list one notice on top says it for all. */
export function levelHtml(s, { alone = true } = {}) {
  if (!s) return "";
  const row = (o) => `<tr><td>${esc(o.date ? o.date.split("-").reverse().slice(0, 2).join("/") : "")}${o.time ? " " + esc(o.time) : ""}</td>
    <td>${esc(LEVEL_KIND[o.kind] || o.kind)}</td><td><b>${esc(o.value_cm)} cm</b></td></tr>`;
  const { obs, fc } = levelRows(s);
  const datum = [...new Set([...obs, ...fc].map((o) => o.datum).filter(Boolean))].map((d) => DATUM_VI[d] || d).join(", ");
  const link = s.source_url && /^https?:\/\//.test(s.source_url)
    ? `<a class="src" href="${esc(s.source_url)}" target="_blank" rel="noopener noreferrer">Bản tin gốc</a>` : "";
  const age = issuedAgeInfo(s.issued_at);
  const ageBadge = age.stale ? ` <span class="fact warn">${esc(age.label)}</span>` : "";
  return `<h4>Trạm ${esc(s.station)}</h4>
    <p class="muted">Trích từ bản tin KTTV${ageBadge}</p>
    ${obs.length ? `<h3>Đã đo</h3><table class="kv">${obs.map(row).join("")}</table>` : ""}
    ${fc.length ? `<h3>Bản tin dự báo của cơ quan KTTV</h3><table class="kv">${fc.map(row).join("")}</table>` : ""}
    <p class="muted">Nguồn: ${esc(s.source || "–")}, ${esc(issuedText(s.issued_at))}. ${datum ? "Cao độ theo " + esc(datum) + "." : ""} ${link}</p>${alone ? quoted() : ""}`;
}

const quoted = () => `<p class="muted">${KTTV_SUB}. ${INDEPENDENT} ${sourcesLink()}</p>`;

/** "phát hành 10:30 ngày 15/12/2026 (hôm nay)"; what is wrong with an old one stands in its badge. */
export function issuedText(iso) {
  const age = issuedAgeInfo(iso);
  if (!age.known) return age.label;
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}:\d{2}))?/.exec(iso.trim());
  return `phát hành ${m[4] ? `${m[4]} ` : ""}ngày ${+m[3]}/${+m[2]}/${m[1]}${age.stale ? "" : ` (${age.label})`}`;
}

export function salinityHtml(station) {
  const rows = salinityData.filter((r) => r.station === station);
  if (!rows.length) return "";
  const s = rows[0];
  const link = s.source_url && /^https?:\/\//.test(s.source_url)
    ? `<a class="src" href="${esc(s.source_url)}" target="_blank" rel="noopener noreferrer">Bản tin gốc</a>` : "";
  const age = issuedAgeInfo(s.issued_at);
  const ageBadge = age.stale ? ` <span class="fact warn">${esc(age.label)}</span>` : "";
  return `<h4>Độ mặn, trạm ${esc(station)}</h4><p class="muted">Trích từ bản tin KTTV${ageBadge}</p>
    <table class="kv"><tr><th>Thời kỳ</th><th>Độ mặn lớn nhất (dự báo)</th></tr>
    ${rows.map((r) => `<tr><td>${esc(dm(r.period_start))}–${esc(dm(r.period_end))}</td><td><b>${numVi(r.salinity_max_permille, 1)} ‰</b></td></tr>`).join("")}</table>
    <p class="muted">Nguồn: ${esc(s.source || "–")}, ${esc(issuedText(s.issued_at))}. ${link}</p>${quoted()}`;
}
const dm = (d) => (d ? d.split("-").reverse().slice(0, 2).join("/") : "");
