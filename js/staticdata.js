// Pure logic for the static (no server) build: search + reverse geocoding over data/search.json and
// data/reverse.json, and gate states from data/gates_timeline.json. No DOM, unit-tested.
// Search/reverse are ports of server/camap_server/search.py (same folding, scores and tie-breaks);
// gate output mirrors GET /api/gates (server/camap_server/gates.py).
import { issuedMs } from "./format.js";

// ------------------------------------------------------------------------------------------
// text folding (server/camap_server/textnorm.py)

const COMBINING = /[̀-ͯ҃-҉֑-ֽ᪰-᫿᷀-᷿⃐-⃿︠-︯]/g;

/** 'Chợ nổi Cái Răng' -> 'cho noi cai rang'. NFD, drop marks, đ->d, lower, non [0-9a-z] runs -> ' '. */
export function fold(text) {
  if (!text) return "";
  let s = String(text).normalize("NFD").replace(COMBINING, "");
  s = s.replace(/đ/g, "d").replace(/Đ/g, "D").replace(/ð/g, "d").toLowerCase();
  return s.replace(/[^0-9a-z]+/g, " ").trim();
}

export function haversineM(lon1, lat1, lon2, lat2) {
  const r = 6371008.8;
  const rad = Math.PI / 180;
  const p1 = lat1 * rad, p2 = lat2 * rad;
  const dp = p2 - p1, dl = (lon2 - lon1) * rad;
  const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * r * Math.asin(Math.min(1, Math.sqrt(a)));
}

// ------------------------------------------------------------------------------------------
// search (server/camap_server/search.py)

export const MATCH = { EXACT: 100, PREFIX: 80, WORD: 60, TOKENS: 40, SUB: 25, DETAIL: 20, FUZZY: 18 };
const NEAR_BONUS = 30.0;
const NEAR_SCALE_KM = 300.0;
const DETAIL_PLACE_SUBS = ["city", "town"];
const REVERSE_PLACE_SUBS = ["suburb", "quarter", "neighbourhood", "village", "hamlet", "town", "city"];

const SEARCH_ALIASES = {
  tphcm: "ho chi minh",
  "tp hcm": "ho chi minh",
  "tp ho chi minh": "ho chi minh",
  "sai gon": "ho chi minh",
  saigon: "ho chi minh",
  sg: "ho chi minh",
  cantho: "can tho",
  tiengiang: "tien giang",
  angiang: "an giang",
  kiengiang: "kien giang",
  bentre: "ben tre",
  vinhlong: "vinh long",
  dongthap: "dong thap",
  haugiang: "hau giang",
  soctrang: "soc trang",
  travinh: "tra vinh",
  baclieu: "bac lieu",
  camau: "ca mau",
  longan: "long an",
};

function normWaterwayPrefix(q) {
  return q.split(" ").map((t) => (t === "kenh" ? "kinh" : t)).join(" ");
}

function queryVariants(q) {
  const out = [q];
  const aliased = SEARCH_ALIASES[q];
  if (aliased && !out.includes(aliased)) out.push(aliased);
  const nk = normWaterwayPrefix(q);
  if (!out.includes(nk)) out.push(nk);
  if (aliased) {
    const nk2 = normWaterwayPrefix(aliased);
    if (!out.includes(nk2)) out.push(nk2);
  }
  return out;
}

function editDistLe1(a, b) {
  const la = a.length, lb = b.length;
  if (Math.abs(la - lb) > 1) return false;
  if (a === b) return true;
  if (la === lb) {
    const diffs = [];
    for (let i = 0; i < la; i++) if (a[i] !== b[i]) diffs.push(i);
    if (diffs.length === 1) return true;
    if (diffs.length === 2) {
      const [i, j] = diffs;
      return j === i + 1 && a[i] === b[j] && a[j] === b[i];
    }
    return false;
  }
  if (la > lb) return editDistLe1(b, a);
  let i = 0, j = 0, skipped = false;
  while (i < la && j < lb) {
    if (a[i] === b[j]) { i++; j++; }
    else if (!skipped) { skipped = true; j++; }
    else return false;
  }
  return true;
}

class PlaceGrid {
  constructor(rows, subs, cell = 0.05) {
    this.cell = cell;
    this.grid = new Map();
    const ok = new Set(subs);
    for (const r of rows) {
      if (!ok.has(r.sub)) continue;
      const k = `${Math.floor(r.lon / cell)},${Math.floor(r.lat / cell)}`;
      if (!this.grid.has(k)) this.grid.set(k, []);
      this.grid.get(k).push(r);
    }
  }

  nearest(lon, lat, subs, maxM, excludeName = "") {
    let best = null;
    const rad = Math.floor(maxM / (this.cell * 108000)) + 1;
    const cx = Math.floor(lon / this.cell), cy = Math.floor(lat / this.cell);
    for (let x = cx - rad; x <= cx + rad; x++) {
      for (let y = cy - rad; y <= cy + rad; y++) {
        for (const r of this.grid.get(`${x},${y}`) || []) {
          if (!subs.includes(r.sub) || r.name === excludeName) continue;
          const d = haversineM(lon, lat, r.lon, r.lat);
          if (d <= maxM && (best === null || d < best[0])) best = [d, r];
        }
      }
    }
    return best;
  }
}

/** In-browser search index built from data/search.json. */
export class SearchIndex {
  constructor(data) {
    const f = data.fields || ["name", "kind", "sub", "lon", "lat", "detail", "weight"];
    const ix = Object.fromEntries(f.map((k, i) => [k, i]));
    this.entries = (data.entries || []).map((a) => {
      const key = fold(a[ix.name]);
      const normKey = normWaterwayPrefix(key);
      const detail = a[ix.detail] || "";
      return {
        name: a[ix.name], kind: a[ix.kind], sub: a[ix.sub], lon: +a[ix.lon], lat: +a[ix.lat],
        detail, weight: +a[ix.weight], key, padded: " " + key + " ", tokens: key.split(" "),
        normKey, normPadded: " " + normKey + " ", normTokens: normKey.split(" "), detailKey: fold(detail),
      };
    });
    const places = (data.places || []).map(([name, sub, lon, lat]) => ({ name, sub, lon: +lon, lat: +lat }));
    this.grid = new PlaceGrid(places, REVERSE_PLACE_SUBS);
    this.towns = new PlaceGrid(places, DETAIL_PLACE_SUBS);
  }

  static _scoreKey(key, padded, tokens, q, qtokens) {
    if (key === q) return MATCH.EXACT;
    if (key.startsWith(q)) return MATCH.PREFIX;
    if (padded.includes(" " + q)) return MATCH.WORD;
    if (qtokens.length > 1 && qtokens.every((qt) => tokens.some((t) => t.startsWith(qt)))) return MATCH.TOKENS;
    if (q.length >= 3 && key.includes(q)) return MATCH.SUB;
    return 0;
  }

  static matchScore(e, q, qtokens) {
    let best = 0;
    const variants = queryVariants(q);
    for (const v of variants) {
      const vt = v.split(" ");
      let s = SearchIndex._scoreKey(e.key, e.padded, e.tokens, v, vt);
      if (s === 0 && (e.normKey !== e.key || v !== q)) {
        s = SearchIndex._scoreKey(e.normKey, e.normPadded, e.normTokens, v, vt);
      }
      if (s > best) best = s;
      if (best >= MATCH.EXACT) return best;
    }
    if (best === 0 && q.length >= 3 && e.detailKey) {
      for (const v of variants) {
        if (e.detailKey.includes(v)) return MATCH.DETAIL;
      }
    }
    return best;
  }

  static _fuzzyMatch(e, qtokens) {
    if (!qtokens.length) return false;
    for (const qt of qtokens) {
      let ok = false;
      for (const t of e.normTokens) {
        if (t.startsWith(qt) || (qt.length >= 3 && editDistLe1(qt, t))) { ok = true; break; }
      }
      if (!ok) return false;
    }
    return true;
  }

  /** Same result list as GET /api/search?q=&limit=&near=lon,lat. */
  search(text, limit = 10, near = null) {
    const q = fold(text);
    if (!q) return [];
    const maxRes = Math.max(1, Math.min(50, limit));
    const qtokens = q.split(" ");
    const scored = [];
    const matched = new Set();
    for (let idx = 0; idx < this.entries.length; idx++) {
      const e = this.entries[idx];
      const m = SearchIndex.matchScore(e, q, qtokens);
      if (!m) continue;
      matched.add(idx);
      let s = m + e.weight - 0.05 * e.key.length;
      if (near) {
        const dKm = haversineM(near[0], near[1], e.lon, e.lat) / 1000;
        s += NEAR_BONUS * Math.max(0, 1 - Math.log10(1 + dKm) / Math.log10(1 + NEAR_SCALE_KM));
      }
      scored.push([s, e]);
    }
    if (scored.length < maxRes && q.length >= 4) {
      const normTokens = normWaterwayPrefix(q).split(" ");
      for (let idx = 0; idx < this.entries.length; idx++) {
        if (matched.has(idx)) continue;
        const e = this.entries[idx];
        if (!SearchIndex._fuzzyMatch(e, normTokens)) continue;
        let s = MATCH.FUZZY + e.weight - 0.05 * e.key.length;
        if (near) {
          const dKm = haversineM(near[0], near[1], e.lon, e.lat) / 1000;
          s += NEAR_BONUS * Math.max(0, 1 - Math.log10(1 + dKm) / Math.log10(1 + NEAR_SCALE_KM));
        }
        scored.push([s, e]);
      }
    }
    scored.sort((a, b) => (b[0] - a[0]) || (a[1].name < b[1].name ? -1 : a[1].name > b[1].name ? 1 : 0));
    return scored.slice(0, maxRes).map(([, e]) => ({
      name: e.name, kind: e.kind, lon: Math.round(e.lon * 1e6) / 1e6, lat: Math.round(e.lat * 1e6) / 1e6,
      detail: e.detail, sub: e.sub,
    }));
  }

  placeLabel(lon, lat) {
    const local = this.grid.nearest(lon, lat, REVERSE_PLACE_SUBS, 6000);
    const town = this.towns.nearest(lon, lat, DETAIL_PLACE_SUBS, 40000);
    const parts = [];
    if (local) parts.push(local[1].name);
    if (town && (!local || town[1].name !== local[1].name)) parts.push(town[1].name);
    return parts.join(", ");
  }
}

// ------------------------------------------------------------------------------------------
// reverse: nearest named waterway (data/reverse.json, simplified graph edges)

export class WaterwayIndex {
  constructor(data, cell = 0.02) {
    const scale = data.scale || 1e5;
    this.names = data.names || [];
    this.cell = cell;
    this.segs = [];            // [nameIdx, x0, y0, x1, y1]
    this.grid = new Map();
    for (const [ni, flat] of data.edges || []) {
      let x = 0, y = 0, px = null, py = null;
      for (let i = 0; i < flat.length; i += 2) {
        x += flat[i]; y += flat[i + 1];
        const lon = x / scale, lat = y / scale;
        if (px !== null) this._add(ni, px, py, lon, lat);
        px = lon; py = lat;
      }
    }
  }

  _add(ni, x0, y0, x1, y1) {
    const id = this.segs.length;
    this.segs.push([ni, x0, y0, x1, y1]);
    const c = this.cell;
    for (let gx = Math.floor(Math.min(x0, x1) / c); gx <= Math.floor(Math.max(x0, x1) / c); gx++) {
      for (let gy = Math.floor(Math.min(y0, y1) / c); gy <= Math.floor(Math.max(y0, y1) / c); gy++) {
        const k = `${gx},${gy}`;
        if (!this.grid.has(k)) this.grid.set(k, []);
        this.grid.get(k).push(id);
      }
    }
  }

  /** [name, dist_m] of the nearest named waterway within maxM, else null. */
  nearest(lon, lat, maxM = 3000) {
    const kx = 111320 * Math.cos((lat * Math.PI) / 180), ky = 110574;
    const rx = Math.ceil(maxM / kx / this.cell), ry = Math.ceil(maxM / ky / this.cell);
    const cx = Math.floor(lon / this.cell), cy = Math.floor(lat / this.cell);
    let best = null;
    const seen = new Set();
    for (let gx = cx - rx; gx <= cx + rx; gx++) {
      for (let gy = cy - ry; gy <= cy + ry; gy++) {
        for (const id of this.grid.get(`${gx},${gy}`) || []) {
          if (seen.has(id)) continue;
          seen.add(id);
          const [ni, x0, y0, x1, y1] = this.segs[id];
          const ax = (x0 - lon) * kx, ay = (y0 - lat) * ky, bx = (x1 - lon) * kx, by = (y1 - lat) * ky;
          const dx = bx - ax, dy = by - ay;
          const L2 = dx * dx + dy * dy;
          const t = L2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L2)) : 0;
          const d = Math.hypot(ax + t * dx, ay + t * dy);
          if (d <= maxM && (!best || d < best[1])) best = [this.names[ni], d];
        }
      }
    }
    return best;
  }
}

// ------------------------------------------------------------------------------------------
// gates (GET /api/gates shape) from a pre-computed state timeline

export const SLOT_S = 600;
const NEXT_CHANGE_HORIZON_S = 24 * 3600;
export const STATE_LABEL = {
  open: "Đang mở",
  closed_lock_operating: "Đóng, tàu qua âu",
  closed_no_passage: "Đóng, không qua được",
  unknown: "Chưa rõ đóng hay mở",
};

/** Date -> "2026-12-16T18:00+07:00" (Vietnam wall time). */
export function toVnIso(ms) {
  const d = new Date(ms + 7 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}T${p(d.getUTCHours())}:${p(d.getUTCMinutes())}+07:00`;
}

function pointOf(p) {
  // [iso_start, state, reason, confidence?] or {t|start|at, state, reason|reason_text}
  if (Array.isArray(p)) return { t: Date.parse(p[0]), state: p[1], reason: p[2] || "", confidence: p[3] ?? null };
  if (p && typeof p === "object") {
    return { t: Date.parse(p.t || p.start || p.iso_start || p.at || p.from), state: p.state, reason: p.reason || p.reason_text || p.text || "", confidence: p.confidence ?? null };
  }
  return null;
}

/**
 * Normalise data/gates_timeline.json (pipeline/router/export_web.py, format camap-gates-timeline:
 * {generated_at, valid_from, valid_until, out_of_range_reason, gates: {gate_id: [[iso, state, reason,
 * confidence], ...]}}) to {generatedAt, validFrom, validUntil (ms|null), outOfRange, byId: Map(id -> {meta, points})}.
 * Accepts gates as an object keyed by gate id (value: points array or an object with
 * changes|timeline|points + metadata) or as an array of such objects with gate_id.
 */
export function parseTimeline(tl) {
  const byId = new Map();
  if (!tl) return { generatedAt: null, validFrom: null, validUntil: null, outOfRange: "", byId };
  const add = (id, v) => {
    if (!id) return;
    let pts = null, meta = {};
    if (Array.isArray(v)) pts = v;
    else if (v && typeof v === "object") {
      pts = v.changes || v.timeline || v.points || v.states || [];
      meta = v;
    }
    const points = (pts || []).map(pointOf).filter((x) => x && Number.isFinite(x.t) && x.state)
      .sort((a, b) => a.t - b.t);
    byId.set(String(id), { meta, points });
  };
  const g = tl.gates || tl.timeline || {};
  if (Array.isArray(g)) for (const v of g) add(v.gate_id || v.id, v);
  else for (const [id, v] of Object.entries(g)) add(id, v);
  const vu = Date.parse(tl.valid_until || "");
  const vf = Date.parse(tl.valid_from || "");
  return {
    generatedAt: tl.generated_at || null, validFrom: Number.isFinite(vf) ? vf : null,
    validUntil: Number.isFinite(vu) ? vu : null, outOfRange: tl.out_of_range_reason || "", byId,
  };
}

/** State of one gate at `ms` from its sorted points (null outside [validFrom, validUntil]). */
export function stateAt(points, ms, validUntil, validFrom = null) {
  if (validUntil != null && ms > validUntil) return null;
  if (validFrom != null && ms < validFrom) return null;
  let lo = 0, hi = points.length - 1, idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid].t <= ms) { idx = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return idx < 0 ? null : { ...points[idx], idx };
}

/**
 * GET /api/gates?at= FeatureCollection. gatesMeta: data/gates.json `gates` (coordinates etc.),
 * timeline: parseTimeline() result. at: Date|ms|ISO (default now).
 */
export function gatesAt(gatesMeta, timeline, at = Date.now()) {
  const ms0 = typeof at === "number" ? at : at instanceof Date ? at.getTime() : Date.parse(at);
  const slot = Math.floor((Number.isFinite(ms0) ? ms0 : Date.now()) / 1000 / SLOT_S) * SLOT_S * 1000;
  const tl = timeline || { byId: new Map(), validUntil: null };
  const metas = new Map();
  for (const g of gatesMeta || []) metas.set(String(g.gate_id), g);
  for (const [id, v] of tl.byId) {
    if (!metas.has(id) && v.meta && v.meta.lon != null && v.meta.lat != null) metas.set(id, { gate_id: id, ...v.meta });
  }
  const feats = [];
  for (const [id, g] of metas) {
    if (g.lon == null || g.lat == null) continue;
    const entry = tl.byId.get(id);
    const cur = entry ? stateAt(entry.points, slot, tl.validUntil, tl.validFrom) : null;
    const state = cur && STATE_LABEL[cur.state] ? cur.state : "unknown";
    let next = null;
    if (cur) {
      const horizon = slot + NEXT_CHANGE_HORIZON_S * 1000;
      for (let i = cur.idx + 1; i < entry.points.length; i++) {
        const p = entry.points[i];
        if (p.t > horizon || (tl.validUntil != null && p.t > tl.validUntil)) break;
        if (p.state !== cur.state) { next = toVnIso(p.t); break; }
      }
    }
    let reason = cur ? cur.reason : "";
    if (!cur && entry) reason = tl.outOfRange || "Ngoài thời hạn dữ liệu cống của bản web: chưa rõ đóng hay mở.";
    if (!entry) reason = "Cống này không có trong dữ liệu tìm đường của bản web: chưa có lịch đóng mở.";
    feats.push({
      type: "Feature",
      geometry: { type: "Point", coordinates: [+g.lon, +g.lat] },
      properties: {
        gate_id: id, name: g.name || "", system: g.system || "", has_lock: g.has_lock ?? null,
        state, state_text: STATE_LABEL[state], reason, next_change: next, source_url: g.source_url || "",
        confidence: cur ? cur.confidence : 0,
        waterway_name: g.waterway_name || "", province: g.province || "", on_route_graph: !!g.on_route_graph,
      },
    });
  }
  return {
    type: "FeatureCollection", at: toVnIso(slot),
    attribution: "© OpenStreetMap contributors (ODbL)",
    note: "Cống đóng hay mở là suy ra từ quy tắc vận hành, thông báo và số liệu, không phải thông báo chính thức. Bản web dùng lịch tính sẵn.",
    features: feats,
  };
}

/** Recompute age_days (the static levels.json is a snapshot). */
export function withAgeDays(levels, now = Date.now()) {
  if (!levels || !Array.isArray(levels.stations)) return levels;
  return {
    ...levels,
    stations: levels.stations.map((s) => {
      const t = issuedMs(s.issued_at);
      return { ...s, age_days: Number.isFinite(t) ? Math.round(((now - t) / 86400000) * 10) / 10 : null };
    }),
  };
}

/** Remove keys that must never reach the UI (p5 level vs H5), as the server's legal filter does. */
export function stripKeys(obj, keys = ["level_minus_h5_m"]) {
  if (Array.isArray(obj)) return obj.map((v) => stripKeys(v, keys));
  if (obj && typeof obj === "object") {
    const out = {};
    for (const [k, v] of Object.entries(obj)) if (!keys.includes(k)) out[k] = stripKeys(v, keys);
    return out;
  }
  return obj;
}
