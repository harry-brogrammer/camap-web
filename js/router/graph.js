// Network built from route_graph.json (written by pipeline/router/export_web.py) and the gate-state
// timeline (gates_timeline.json). Mirrors router/loader.py: Network, EdgeIndex, GateStatusProvider,
// edge_cost_multiplier. No tide: the water level is H5 everywhere (clearance_now = clearance_m).

import { projectToPolyline } from "./geo.js";
import { parseDeparture } from "./pyfmt.js";

export const GRAPH_FORMAT = "camap-web-graph";

/** river 0.90, canal 1.00, other 1.15; x0.85 on a national route; x0.95 if width >= 150 m, x1.15 if < 15 m. */
export function edgeCostMultiplier(e) {
  const ww = (e.waterway || "").toLowerCase();
  let m = ww === "river" ? 0.90 : ww === "canal" ? 1.00 : 1.15;
  if ((e.route_no || "").trim()) m *= 0.85;
  const w = e.width_median_m;
  if (w !== null && w !== undefined) {
    if (w >= 150) m *= 0.95;
    else if (w < 15) m *= 1.15;
  }
  return m;
}

function decodePolyline(refX, refY, s) {
  const vals = [];
  let n = 0, shift = 0;
  for (let i = 0; i < s.length; i++) {
    const b = s.charCodeAt(i) - 63;
    n += (b & 0x1f) * 2 ** shift; // avoid 32-bit overflow on long chunks
    shift += 5;
    if (b < 0x20) {
      vals.push(n % 2 ? -(n + 1) / 2 : n / 2);
      n = 0;
      shift = 0;
    }
  }
  const pts = [];
  let px = refX, py = refY;
  for (let i = 0; i + 1 < vals.length; i += 2) {
    px += vals[i];
    py += vals[i + 1];
    pts.push([px / 1e6, py / 1e6]);
  }
  return pts;
}

/** Uniform lon/lat grid over edge bounding boxes, for snapping (router/loader.py EdgeIndex). */
class EdgeIndex {
  constructor(edges, cellDeg = 0.02) {
    this.cell = cellDeg;
    this.grid = new Map();
    this.edges = edges;
    for (const e of edges) {
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
      for (const p of e.geom) {
        if (p[0] < x0) x0 = p[0];
        if (p[0] > x1) x1 = p[0];
        if (p[1] < y0) y0 = p[1];
        if (p[1] > y1) y1 = p[1];
      }
      const cx1 = Math.floor(x1 / cellDeg), cy1 = Math.floor(y1 / cellDeg);
      for (let cx = Math.floor(x0 / cellDeg); cx <= cx1; cx++) {
        for (let cy = Math.floor(y0 / cellDeg); cy <= cy1; cy++) {
          const k = EdgeIndex.key(cx, cy);
          let l = this.grid.get(k);
          if (!l) this.grid.set(k, (l = []));
          l.push(e);
        }
      }
    }
  }

  static key(x, y) {
    return (x + 50000) * 100000 + (y + 50000);
  }

  /** Up to k nearest edges as [[dist_m, frac, [plon, plat], edge]], nearest first. */
  nearest(lon, lat, k = 8, maxM = 5000.0, accept = null) {
    const cell = this.cell;
    const cx = Math.floor(lon / cell), cy = Math.floor(lat / cell);
    const cellM = cell * 111000 * Math.cos(lat * (Math.PI / 180));
    const maxR = Math.trunc(maxM / cellM) + 2;
    const seen = new Set();
    let found = [];
    const visit = (x, y) => {
      const l = this.grid.get(EdgeIndex.key(x, y));
      if (!l) return;
      for (const e of l) {
        if (seen.has(e.idx)) continue;
        seen.add(e.idx);
        if (accept && !accept(e)) continue;
        const [d, frac, p] = projectToPolyline(e.geom, lon, lat);
        if (d <= maxM) found.push([d, frac, p, e]);
      }
    };
    for (let r = 0; r <= maxR; r++) {
      // same cell order as the Python double loop (x outer, y inner, ring cells only)
      for (let x = cx - r; x <= cx + r; x++) {
        if (Math.abs(x - cx) === r) {
          for (let y = cy - r; y <= cy + r; y++) visit(x, y);
        } else {
          visit(x, cy - r);
          if (r > 0) visit(x, cy + r);
        }
      }
      found.sort((a, b) => a[0] - b[0]);
      if (found.length >= k && found[k - 1][0] <= r * cellM) break;
    }
    return found.slice(0, k);
  }
}

/** The only copy (loader.py GATE_GUESS_BELOW): a closure less certain than this warns, it does not block. */
export const GATE_GUESS_BELOW = 0.4;

export function isGateGuess(confidence) {
  return confidence !== null && confidence !== undefined && confidence < GATE_GUESS_BELOW;
}

/** Boats get through, at once or through the lock. */
export const GATE_CONFIRMED = new Set(["open", "closed_lock_operating"]);
const SLOT_S = 600.0;
const OPENING_SLOTS = 144; // nextOpening looks this far ahead: 24 h

// more restrictive first, by what search.js does with it: a guessed closure lets the boat through, so it
// must never hide a certain one (or the delay of a lock) in the other half of a slot. At a gate with a lock
// it means waiting for the next opening, which is more than the lock alone
const RANK = { closed_no_passage: 0, closed_lock_operating: 2, unknown: 5, open: 6 };
const RANK_GUESS = { closed_lock_operating: 3, closed_no_passage: 4 };
const RANK_GUESS_WITH_LOCK = 1;

function gateRank(gate, s) {
  if (gate.has_lock && s.state === "closed_no_passage" && isGateGuess(s.confidence)) return RANK_GUESS_WITH_LOCK;
  return (isGateGuess(s.confidence) ? RANK_GUESS[s.state] : undefined) ?? RANK[s.state];
}

/**
 * Gate state for the 10 min slot containing t: the more restrictive of the states at the slot's two
 * boundary instants (router/loader.py GateStatusProvider), the instants read from the timeline. A gate
 * without a lock is never 'closed_lock_operating': it is 'closed_no_passage'.
 */
export class GateTimeline {
  constructor(tl) {
    this.tFrom = tl ? parseDeparture(tl.valid_from).t : Infinity;
    this.tUntil = tl ? parseDeparture(tl.valid_until).t : -Infinity;
    this.reasonOor = (tl && tl.out_of_range_reason) ||
      "Ngoài thời hạn dữ liệu trạng thái cống của bản web: chưa rõ trạng thái.";
    this.gates = new Map();
    if (tl) {
      for (const [gid, pts] of Object.entries(tl.gates || {})) {
        this.gates.set(gid, { times: pts.map((p) => parseDeparture(p[0]).t), pts });
      }
    }
    this.generatedAt = tl ? tl.generated_at : null;
    this.validFrom = tl ? tl.valid_from : null;
    this.validUntil = tl ? tl.valid_until : null;
    this.cache = new Map();
    this.calls = 0;
  }

  at(gateId, t) {
    const key = gateId + "@" + t;
    let res = this.cache.get(key);
    if (res) return res;
    this.calls += 1;
    const row = this.gates.get(gateId);
    if (!row || t < this.tFrom || t > this.tUntil) {
      res = { state: "unknown", confidence: 0.0, reason: this.reasonOor };
    } else {
      const ts = row.times;
      let lo = 0, hi = ts.length; // bisect_right
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (t < ts[mid]) hi = mid;
        else lo = mid + 1;
      }
      const p = row.pts[Math.max(0, lo - 1)];
      // a state outside the contract is unknown, never passable without a warning (as loader.py _at)
      res = p && Object.prototype.hasOwnProperty.call(RANK, p[1])
        ? { state: p[1], confidence: Number(p[3] || 0), reason: String(p[2] || "") }
        : { state: "unknown", confidence: 0.0, reason: "không có bộ suy luận trạng thái cống (p3)" };
    }
    this.cache.set(key, res);
    return res;
  }

  state(gate, t) {
    const slot = Math.floor(t / SLOT_S);
    const key = gate.gate_id + "#" + slot;
    let res = this.cache.get(key);
    if (!res) {
      const a = this.at(gate.gate_id, slot * SLOT_S);
      const b = this.at(gate.gate_id, (slot + 1) * SLOT_S);
      res = gateRank(gate, b) < gateRank(gate, a) ? b : a;
      if (res.state === "closed_lock_operating" && !gate.has_lock) res = { ...res, state: "closed_no_passage" };
      this.cache.set(key, res);
    }
    return res;
  }

  /** [time, state] of the first slot boundary after t, within 24 h, at which a gate with a lock is known to let
   * boats through; null if the schedule does not say (it runs out, or stays shut). */
  nextOpening(gate, t) {
    const slot = Math.floor(t / SLOT_S);
    for (let k = slot + 1; k <= slot + OPENING_SLOTS; k++) {
      const s = this.at(gate.gate_id, k * SLOT_S);
      if (GATE_CONFIRMED.has(s.state)) return [k * SLOT_S, s.state];
    }
    return null;
  }
}

/** Build the in-memory router from the parsed JSON files. */
export function buildRouter(graph, timeline) {
  if (!graph || graph.format !== GRAPH_FORMAT) throw new Error("route_graph.json: định dạng không đúng");
  const S = graph.s;
  const nx = graph.nodes.x, ny = graph.nodes.y;
  const nNodes = nx.length;
  const nodes = new Array(nNodes);
  for (let i = 0; i < nNodes; i++) nodes[i] = [nx[i] / 1e7, ny[i] / 1e7];
  const E = graph.edges;
  const nE = E.u.length;
  const edges = new Array(nE);
  const adj = new Array(nNodes);
  for (let i = 0; i < nNodes; i++) adj[i] = [];
  for (let i = 0; i < nE; i++) {
    const osm = String(E.osm[i]);
    const id = typeof E.id[i] === "number" ? `${osm}_${E.id[i]}` : E.id[i];
    const u = E.u[i], v = E.v[i];
    const inner = decodePolyline(Math.floor(nx[u] / 10), Math.floor(ny[u] / 10), E.g[i]);
    const e = {
      idx: i, edge_id: id, u, v, length_m: E.len[i], waterway: S[E.ww[i]], name: S[E.name[i]],
      osm_way_id: osm, route_no: S[E.rn[i]], route_class: S[E.rc[i]],
      geom: [nodes[u], ...inner, nodes[v]], bridges: [], gates: [],
      width_median_m: E.w[i], width_p10_m: E.w10[i], component: E.comp[i],
      virtual: false, parent_id: "", cost_mult: 1.0,
    };
    e.cost_mult = edgeCostMultiplier(e);
    edges[i] = e;
    adj[u].push(i);
    if (v !== u) adj[v].push(i);
  }
  const B = graph.bridges;
  const conf = graph.conf_codes;
  for (let j = 0; j < B.e.length; j++) {
    const b = {
      osm_way_id: String(B.o[j]), name: S[B.n[j]], highway: S[B.h[j]], clearance_m: B.c[j], width_m: null,
      tier: S[B.t[j]], confidence: conf[B.k[j]], ref_level: S[B.r[j]], basis: S[B.b[j]],
      lon: B.x[j] / 1e7, lat: B.y[j] / 1e7,
    };
    edges[B.e[j]].bridges.push([B.f[j], b]);
  }
  const gates = new Map();
  for (const g of graph.gates) {
    let gt = gates.get(g.id);
    if (!gt) {
      gt = {
        gate_id: g.id, name: g.name, lon: g.x / 1e7, lat: g.y / 1e7, has_lock: !!g.lock,
        lock_width_m: g.lw ?? null, lock_passage_min: g.lp ?? null, waterway_name: g.ww || "", system: g.sys || "",
      };
      gates.set(g.id, gt);
    }
    edges[g.e].gates.push([g.f, gt]);
  }
  let index = null;
  const net = {
    graph, nodes, edges, adj, gates, nNodes,
    sources: graph.sources, warnings: graph.warnings, disclaimer: graph.disclaimer,
    attribution: graph.attribution, presets: graph.presets, presetLabels: graph.preset_labels || {},
    appBbox: graph.app_bbox, minCostMult: graph.min_cost_mult,
    gateStatus: new GateTimeline(timeline),
    get index() {
      if (!index) index = new EdgeIndex(edges);
      return index;
    },
    degree(n) {
      return n < nNodes ? adj[n].length : 0;
    },
  };
  return net;
}
