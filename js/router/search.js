// Time-dependent multi-label A* (port of pipeline/router/search.py; see router/README.md "Search").
// The static web router has no tide model: bridges are evaluated at H5 (clearance_now = clearance_m), so
// waiting is only ever useful for gates.

import { haversineM, sliceByFrac } from "./geo.js";
import { GATE_CONFIRMED, isGateGuess } from "./graph.js";
import { bridgeTitle, gateTitle, num } from "./instructions.js";
import { cmpNum, cmpStr, fixed, pyRound } from "./pyfmt.js";

export const CONF_PENALTY_S = { verified: 0.0, official: 0.0, estimated: 120.0, unverified: 300.0, default: 300.0 };

const TIME_EPS_S = 1e-3; // two arrivals closer than this are the same: clock times are sums of large floats

export function routeOptions(o = {}) {
  return {
    departure: 0, // POSIX seconds
    max_wait_min: 120.0,
    wait_step_min: 10.0,
    bridge_conf_penalty_s: CONF_PENALTY_S,
    gate_unknown_penalty_s: 120.0,
    default_lock_passage_min: 30.0,
    ignore_constraints: false,
    snap_max_m: 5000.0,
    wait_cost_weight: null,
    time_resolution_min: null,
    max_labels_per_node: 6,
    max_labels_total: 400000,
    optimistic_window: null,
    gates_shut: null, // GateLog.shut of earlier searches (departure scan)
    snap_radius_m: 500.0,
    snap_attempts: 3,
    snap_retry_window_m: 300.0,
    scan_departures: true,
    scan_hours: 24.0,
    scan_step_min: 30.0,
    scan_timeout_s: 2.0,
    deadline_ms: null,
    alt_extra_wait_min: 120.0,
    ...o,
  };
}

export class RouteError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = "RouteError";
    this.status = status;
  }
}

/**
 * Gates met shut while waiting. A gate in `shut` was closed (or passable only through its lock) at that time,
 * so a boat still waiting later may pass it only in a state in GATE_CONFIRMED. A gate that was never met shut
 * keeps the plain rules: 'unknown' or a guessed closure is passable with a warning.
 */
class GateLog {
  constructor(shut = null) {
    this.shut = new Map(shut || []); // gate_id -> earliest clock time it was met shut
    this.guessed = new Set(); // gates with a lock met guessed shut at this stop: never a reason to refuse one, but
    // 'unknown' later does not save the delay
    this.unconfirmed = false; // some gate was refused because its opening is not known
  }

  metShut(gateId, t) {
    this.shut.set(gateId, Math.min(t, this.shut.get(gateId) ?? t));
  }

  merge(other) {
    for (const [gateId, t] of other.shut) this.metShut(gateId, t);
    this.unconfirmed = this.unconfirmed || other.unconfirmed;
  }
}

// ----------------------------------------------------------------- traversal helpers

export function trFromNode(tr) {
  return tr.forward ? tr.edge.u : tr.edge.v;
}

export function trToNode(tr) {
  return tr.forward ? tr.edge.v : tr.edge.u;
}

export function trGeom(tr) {
  return tr.forward ? tr.edge.geom : tr.edge.geom.slice().reverse();
}

export function trEnd(tr) {
  return tr.t_start + tr.wait_s + tr.delay_s + tr.travel_s;
}

function makeTr(edge, forward, tStart, waitS, delayS, travelS, events) {
  return { edge, forward, t_start: tStart, wait_s: waitS, delay_s: delayS, travel_s: travelS, events,
    wait_reason: "", cost: 0.0 };
}

// ----------------------------------------------------------------- query overlay (virtual endpoints)

function piece(e, f0, f1, a, b, k) {
  const span = Math.max(f1 - f0, 1e-12);
  const last = f1 >= 1.0;
  const br = [], gt = [];
  for (const [f, x] of e.bridges) if ((f0 <= f && f < f1) || (last && f === 1.0)) br.push([(f - f0) / span, x]);
  for (const [f, x] of e.gates) if ((f0 <= f && f < f1) || (last && f === 1.0)) gt.push([(f - f0) / span, x]);
  return {
    idx: -1, edge_id: `${e.edge_id}#${k}`, u: a, v: b, length_m: e.length_m * (f1 - f0), waterway: e.waterway,
    name: e.name, osm_way_id: e.osm_way_id, route_no: e.route_no, route_class: e.route_class,
    geom: sliceByFrac(e.geom, f0, f1), bridges: br, gates: gt, width_median_m: e.width_median_m,
    width_p10_m: e.width_p10_m, component: e.component, virtual: true, parent_id: e.edge_id, cost_mult: e.cost_mult,
  };
}

class QueryGraph {
  constructor(net, src, dst) {
    this.net = net;
    this.SRC = net.nNodes;
    this.DST = net.nNodes + 1;
    this.removed = new Set();
    this.extra = new Map();
    this.coords = new Map([[this.SRC, src.point], [this.DST, dst.point]]);
    const cuts = new Map();
    const push = (e, item) => {
      if (!cuts.has(e.idx)) cuts.set(e.idx, []);
      cuts.get(e.idx).push(item);
    };
    push(src.edge, [src.frac, "__SRC__", this.SRC]);
    push(dst.edge, [dst.frac, "__DST__", this.DST]);
    for (const [eidx, cl] of cuts) {
      const e = net.edges[eidx];
      cl.sort((x, y) => cmpNum(x[0], y[0]) || cmpStr(x[1], y[1]));
      const pts = [[0.0, null, e.u], ...cl, [1.0, null, e.v]];
      this.removed.add(eidx);
      for (let k = 0; k + 1 < pts.length; k++) {
        const [f0, , a] = pts[k];
        const [f1, , b] = pts[k + 1];
        const p = piece(e, f0, f1, a, b, k);
        this.addExtra(a, p);
        if (b !== a) this.addExtra(b, p);
      }
    }
  }

  addExtra(n, p) {
    let l = this.extra.get(n);
    if (!l) this.extra.set(n, (l = []));
    l.push(p);
  }

  coord(n) {
    return this.coords.get(n) || this.net.nodes[n];
  }

  neighbors(n) {
    const out = [];
    if (n < this.net.nNodes) {
      for (const ei of this.net.adj[n]) {
        if (this.removed.has(ei)) continue;
        const e = this.net.edges[ei];
        out.push([e, e.u === n]);
      }
    }
    const ex = this.extra.get(n);
    if (ex) for (const e of ex) out.push([e, e.u === n]);
    return out;
  }
}

// ----------------------------------------------------------------- snapping

const SNAP_TIER_PENALTY_M = [0.0, 60.0, 150.0, 300.0];
const ASSUMED_HALF_WIDTH_M = { river: 15.0, canal: 5.0 };
const SNAP_MISFIT_PENALTY_M = 1000.0;

/** 0: national route or >= 100 m wide; 1: river or >= 30 m; 2: named or >= 10 m; 3: other. */
export function waterwayTier(e) {
  const w = e.width_median_m;
  const has = w !== null && w !== undefined;
  if ((e.route_no || "").trim() || (has && w >= 100)) return 0;
  if ((e.waterway || "").toLowerCase() === "river" || (has && w >= 30)) return 1;
  if ((e.name || "").trim() || (has && w >= 10)) return 2;
  return 3;
}

export function snapScore(distM, e, vessel) {
  const w = e.width_median_m;
  const has = w !== null && w !== undefined;
  const half = has ? w / 2.0 : (ASSUMED_HALF_WIDTH_M[(e.waterway || "").toLowerCase()] ?? 2.0);
  const bank = Math.max(0.0, distM - half);
  const tier = waterwayTier(e);
  let score = bank + (bank === 0.0 ? 0.0 : SNAP_TIER_PENALTY_M[tier]);
  if (vessel && vessel.beam_m !== null && vessel.beam_m !== undefined && has && w < 2 * vessel.beam_m) {
    score += SNAP_MISFIT_PENALTY_M;
  }
  return [score, tier, bank];
}

function snapCandidates(net, ll, vessel, opts, component = null) {
  const near = net.index.nearest(ll[0], ll[1], 24, opts.snap_max_m, component === null ? null : (e) => e.component === component);
  if (!near.length) return [];
  const lim = near[0][0] + opts.snap_radius_m;
  const out = [];
  for (const [d, frac, p, e] of near) {
    if (d > lim) continue;
    const [sc, tier, bank] = snapScore(d, e, vessel);
    out.push({ lon: ll[0], lat: ll[1], edge: e, frac, point: p, dist_m: d, score: sc, tier, bank_m: bank });
  }
  out.sort((a, b) => cmpNum(pyRound(a.score, 3), pyRound(b.score, 3)) || cmpNum(pyRound(a.dist_m, 3), pyRound(b.dist_m, 3)) ||
    cmpStr(a.edge.edge_id, b.edge.edge_id));
  return out;
}

/** The connected component within snap_max_m of both points, the nearest to them in all; null without one. */
function sharedComponent(net, srcLL, dstLL, opts) {
  const [src, dst] = [srcLL, dstLL].map((ll) => {
    const near = new Map();
    for (const [d, , , e] of net.index.nearest(ll[0], ll[1], Infinity, opts.snap_max_m)) if (!near.has(e.component)) near.set(e.component, d);
    return near;
  });
  const both = [...src.keys()].filter((c) => dst.has(c)).map((c) => [pyRound(src.get(c) + dst.get(c), 3), c]);
  both.sort((a, b) => cmpNum(a[0], b[0]) || cmpNum(a[1], b[1]));
  return both.length ? both[0][1] : null;
}

/**
 * Up to opts.snap_attempts (src, dst) snap pairs in one connected component, best first. Where everything near
 * one point is cut off from the other, both snap to the nearest water they share.
 */
export function snapPairs(net, srcLL, dstLL, vessel, opts) {
  let cs = snapCandidates(net, srcLL, vessel, opts);
  let cd = snapCandidates(net, dstLL, vessel, opts);
  if (!cs.length || !cd.length) {
    throw new RouteError(`không tìm thấy sông/kênh trong bán kính ${fixed(opts.snap_max_m, 0)} m quanh ` +
      `${!cs.length ? "điểm đi" : "điểm đến"}`);
  }
  if (!cs.some((a) => cd.some((b) => a.edge.component === b.edge.component))) {
    const shared = sharedComponent(net, srcLL, dstLL, opts);
    if (shared === null) throw new RouteError("điểm đi và điểm đến nằm trên hai mạng sông/kênh không nối với nhau");
    cs = snapCandidates(net, srcLL, vessel, opts, shared);
    cd = snapCandidates(net, dstLL, vessel, opts, shared);
  }
  const pairs = [];
  for (let i = 0; i < cs.length; i++) {
    for (let j = 0; j < cd.length; j++) {
      if (cs[i].edge.component === cd[j].edge.component) pairs.push([pyRound(cs[i].score + cd[j].score, 3), i, j]);
    }
  }
  pairs.sort((a, b) => cmpNum(a[0], b[0]) || cmpNum(a[1], b[1]) || cmpNum(a[2], b[2]));
  const best = pairs[0][0];
  const out = [];
  const seen = new Set();
  for (const [sc, i, j] of pairs) {
    if (out.length >= Math.max(1, opts.snap_attempts) || sc > best + opts.snap_retry_window_m) break;
    const key = (cs[i].edge.osm_way_id || cs[i].edge.edge_id) + "\u0000" + (cd[j].edge.osm_way_id || cd[j].edge.edge_id);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push([cs[i], cd[j]]);
  }
  return out;
}

// ----------------------------------------------------------------- edge traversal

export function widthBlock(e, vessel) {
  if (vessel.beam_m === null || vessel.beam_m === undefined || e.width_median_m === null || e.width_median_m === undefined) {
    return null;
  }
  if (e.width_median_m < 2 * vessel.beam_m) {
    return `${e.name || e.edge_id}: bề rộng ~${fixed(e.width_median_m, 0)} m < 2 × bề rộng tàu ` +
      `(${num(2 * vessel.beam_m)} m)`;
  }
  return null;
}

function lockBlock(g, vessel) {
  if (vessel.beam_m !== null && vessel.beam_m !== undefined && g.lock_width_m !== null &&
    g.lock_width_m !== undefined && g.lock_width_m < vessel.beam_m) {
    return `${gateTitle(g)}: âu rộng ${num(g.lock_width_m)} m < bề rộng tàu ${num(vessel.beam_m)} m`;
  }
  return null;
}

function lockTimeS(g, opts) {
  return (g.lock_passage_min || opts.default_lock_passage_min) * 60.0;
}

/**
 * [delay_s, opening time or null] for a boat reaching at t a gate that is guessed shut and has a lock: wait for the
 * next opening in the schedule, then lock through unless the gate stands open. If the schedule has no opening, the
 * lock time alone: the gate must not cost less when it is probably shut than when the lock works. null without a
 * lock the boat fits in: that guess has its penalty only.
 */
function guessedShutDelay(net, g, t, vessel, opts) {
  if (!g.has_lock || lockBlock(g, vessel)) return null;
  const opening = net.gateStatus.nextOpening(g, t);
  if (opening === null) return [lockTimeS(g, opts), null];
  const [opensT, state] = opening;
  return [opensT - t + (state === "closed_lock_operating" ? lockTimeS(g, opts) : 0.0), opensT];
}

/** No tide in the web version: level = H5 -> (clearance_m, delta null, station null). */
export function evalBridge(b) {
  return [b.clearance_m, null, null];
}

function edgeEvents(e, forward) {
  const ev = [];
  for (const [f, b] of e.bridges) ev.push([(forward ? f : 1.0 - f) * e.length_m, "bridge", b]);
  for (const [f, g] of e.gates) ev.push([(forward ? f : 1.0 - f) * e.length_m, "gate", g]);
  ev.sort((a, b) => cmpNum(a[0], b[0]) || cmpStr(a[1], b[1]));
  return ev;
}

/** `log` holds the gates met shut at earlier departures and is updated. */
function evalEvents(net, events, tDep, vessel, opts, log) {
  const speed = vessel.speed_mps;
  const window = opts.optimistic_window;
  let delay = 0.0;
  const evals = [];
  for (const [pos, kind, obj] of events) {
    const t = tDep + pos / speed + delay;
    let ev;
    if (kind === "bridge") {
      const [cn, delta, st] = evalBridge(obj);
      const good = cn >= vessel.required_clearance_m;
      ev = { kind: "bridge", obj, pos_m: pos, t, ok: good, clearance_now_m: cn, required_m: vessel.required_clearance_m,
        delta_m: delta, tide_station: st, state: null, state_confidence: null, state_reason: "", delay_s: 0.0,
        opens_t: null, reason: "" };
      if (!good) {
        ev.reason = `${bridgeTitle(obj)}: tĩnh không ước tính ${num(cn, 2)} m < cần ${num(vessel.required_clearance_m, 2)} m`;
      }
    } else {
      const s = window !== null
        ? { state: "open", confidence: 0.0, reason: "giả định mở (kiểm tra khả thi)" }
        : net.gateStatus.state(obj, t);
      ev = { kind: "gate", obj, pos_m: pos, t, ok: true, clearance_now_m: null, required_m: null, delta_m: null,
        tide_station: null, state: s.state, state_confidence: s.confidence, state_reason: s.reason, delay_s: 0.0,
        opens_t: null, reason: "" };
      const metShutBefore = (log.shut.get(obj.gate_id) ?? t) < t;
      const guessedShut = s.state === "closed_no_passage" && isGateGuess(s.confidence);
      const hold = guessedShut || (s.state === "unknown" && log.guessed.has(obj.gate_id))
        ? guessedShutDelay(net, obj, t, vessel, opts) : null; // [delay, opening time] of a gate with a lock
      if (s.state === "closed_no_passage" && !guessedShut) {
        ev.ok = false;
        ev.reason = `${gateTitle(obj)} đóng, không cho qua`;
        log.metShut(obj.gate_id, t);
      } else if (metShutBefore && !GATE_CONFIRMED.has(s.state) && !(hold && hold[1] !== null)) {
        ev.ok = false;
        ev.reason = `${gateTitle(obj)}: chưa rõ đã mở lại chưa`;
        log.unconfirmed = true;
      } else if (s.state === "closed_no_passage") {
        // P1-16: low-confidence seasonal guess must not hard-block; warn and penalize instead
        const note = "có thể đóng, gọi hỏi trước";
        ev.state_reason = ev.state_reason ? `${ev.state_reason} · ${note}` : note;
        ev.reason = `${gateTitle(obj)}: ${note}`;
        if (hold) log.guessed.add(obj.gate_id);
      } else if (s.state === "closed_lock_operating") { // only on a gate with a lock (graph.js)
        log.metShut(obj.gate_id, t);
        const lb = lockBlock(obj, vessel);
        if (lb) {
          ev.ok = false;
          ev.reason = lb;
        } else {
          ev.delay_s = lockTimeS(obj, opts);
        }
      }
      if (ev.ok && hold) [ev.delay_s, ev.opens_t] = hold;
      delay += ev.delay_s;
    }
    evals.push(ev);
    if (!ev.ok) return [false, delay, evals, ev.reason, kind];
  }
  return [true, delay, evals, "", null];
}

/** All useful ways to traverse edge e arriving at its tail at tStart: [[Traversal], blockReason].
 * Gates met shut are added to `log`. */
export function traverseOptions(net, e, forward, tStart, vessel, opts, endpointEdge = false, log = null) {
  const travelS = e.length_m / vessel.speed_mps;
  if (opts.ignore_constraints) return [[makeTr(e, forward, tStart, 0.0, 0.0, travelS, [])], ""];
  const wb = widthBlock(e, vessel);
  if (wb && !endpointEdge) return [[], wb];
  const events = edgeEvents(e, forward);
  if (!events.length) return [[makeTr(e, forward, tStart, 0.0, 0.0, travelS, [])], ""];
  if (opts.optimistic_window !== null) {
    const [ok, delay, evals, reason] = evalEvents(net, events, tStart, vessel, opts, new GateLog());
    return ok ? [[makeTr(e, forward, tStart, 0.0, delay, travelS, evals)], ""] : [[], reason];
  }
  const step = Math.max(1.0, opts.wait_step_min) * 60.0;
  const maxWait = Math.max(0.0, opts.max_wait_min) * 60.0;
  const out = [];
  let firstReason = "", wait = 0.0, bestEnd = Infinity;
  const met = new GateLog(opts.gates_shut); // of this stop only: another path may reach the gate later
  while (wait <= maxWait + 1e-6) {
    if (out.length && tStart + wait + travelS >= bestEnd - 1e-6) break;
    const [ok, delay, evals, reason, failKind] = evalEvents(net, events, tStart + wait, vessel, opts, met);
    if (ok) {
      const tr = makeTr(e, forward, tStart, wait, delay, travelS, evals);
      if (wait > 0) {
        let wr = firstReason;
        if (!wr) {
          for (const ev of out[out.length - 1].events) {
            if (ev.kind === "gate" && ev.delay_s > 0) {
              wr = `${gateTitle(ev.obj)} đóng, âu vận hành`;
              break;
            }
          }
        }
        tr.wait_reason = wr;
      }
      if (trEnd(tr) < bestEnd - TIME_EPS_S) {
        out.push(tr);
        bestEnd = trEnd(tr);
      }
      if (delay <= 0) break;
    } else {
      if (!firstReason) firstReason = reason;
      // No tide: a bridge blocks at every departure time, so no wait can help (the Python loop would try
      // every wait and fail the same way; the outcome is identical, gates on the edge are to be logged though).
      if (failKind === "bridge" && !e.gates.length) return [[], firstReason];
    }
    wait += step;
  }
  if (log !== null && e.gates.length) log.merge(met);
  return [out, out.length ? "" : firstReason];
}

export function traverse(net, e, forward, tStart, vessel, opts, endpointEdge = false) {
  const [trs, why] = traverseOptions(net, e, forward, tStart, vessel, opts, endpointEdge);
  return trs.length ? [trs[0], ""] : [null, why];
}

export function waitWeight(net, opts) {
  if (opts.wait_cost_weight !== null && opts.wait_cost_weight !== undefined) return opts.wait_cost_weight;
  return Math.min(1.0, net.minCostMult);
}

function traversalCost(tr, opts, wWait) {
  if (opts.ignore_constraints) return tr.travel_s;
  let c = tr.travel_s * tr.edge.cost_mult + wWait * tr.wait_s + tr.delay_s;
  for (const ev of tr.events) {
    if (ev.kind === "bridge") c += opts.bridge_conf_penalty_s[ev.obj.confidence] ?? 300.0;
    else if (ev.state === "unknown") c += opts.gate_unknown_penalty_s;
    else if (ev.kind === "gate" && (ev.state === "closed_no_passage" || ev.state === "closed_lock_operating") &&
      isGateGuess(ev.state_confidence)) {
      c += opts.gate_unknown_penalty_s * 2.0;
    }
  }
  return c;
}

// ----------------------------------------------------------------- binary heap on (f, counter)

class Heap {
  constructor() {
    this.f = [];
    this.c = [];
    this.i = [];
  }

  get size() {
    return this.f.length;
  }

  less(a, b) {
    return this.f[a] < this.f[b] || (this.f[a] === this.f[b] && this.c[a] < this.c[b]);
  }

  swap(a, b) {
    const F = this.f, C = this.c, I = this.i;
    [F[a], F[b]] = [F[b], F[a]];
    [C[a], C[b]] = [C[b], C[a]];
    [I[a], I[b]] = [I[b], I[a]];
  }

  push(f, c, i) {
    this.f.push(f);
    this.c.push(c);
    this.i.push(i);
    let k = this.f.length - 1;
    while (k > 0) {
      const p = (k - 1) >> 1;
      if (!this.less(k, p)) break;
      this.swap(k, p);
      k = p;
    }
  }

  pop() {
    const top = this.i[0];
    const n = this.f.length - 1;
    if (n > 0) {
      this.f[0] = this.f[n];
      this.c[0] = this.c[n];
      this.i[0] = this.i[n];
    }
    this.f.pop();
    this.c.pop();
    this.i.pop();
    let k = 0;
    const len = this.f.length;
    for (;;) {
      const l = 2 * k + 1, r = l + 1;
      let m = k;
      if (l < len && this.less(l, m)) m = l;
      if (r < len && this.less(r, m)) m = r;
      if (m === k) break;
      this.swap(k, m);
      k = m;
    }
    return top;
  }
}

// ----------------------------------------------------------------- multi-label A*

export function astar(net, src, dst, vessel, opts) {
  const q = new QueryGraph(net, src, dst);
  const SRC = q.SRC, DST = q.DST;
  const t0 = opts.departure;
  const timeFree = opts.ignore_constraints || opts.optimistic_window !== null;
  const W = waitWeight(net, opts);
  const resS = Math.max(1.0, opts.time_resolution_min || opts.wait_step_min) * 60.0;
  const maxWait = Math.max(0.0, opts.max_wait_min) * 60.0;
  const K = Math.max(1, opts.max_labels_per_node);
  const [dlon, dlat] = q.coord(DST);
  const hk = (opts.ignore_constraints ? 1.0 : Math.min(net.minCostMult, 1.0)) / vessel.speed_mps;
  const hcache = new Map();
  const h = (n) => {
    let v = hcache.get(n);
    if (v === undefined) {
      const [lon, lat] = q.coord(n);
      v = haversineM(lon, lat, dlon, dlat) * hk;
      hcache.set(n, v);
    }
    return v;
  };

  const Lnode = [], Lg = [], LT = [], Lpred = [], Ltr = [], Ldead = [], Ldone = [];
  const atNode = new Map();
  let counter = 0;
  const pq = new Heap();
  const st = { labels: 0, settled: 0, dominated: 0, loops: 0, evicted: 0, cap_rejected: 0, peak_live: 0,
    max_labels_node: 0, peak_heap: 0, truncated: false, timed_out: false };
  let live = 0;

  const dom = (ga, Ta, gb, Tb) => {
    if (timeFree) return ga <= gb;
    const dt = Tb - Ta;
    if (dt < 0.0) return false;
    return (dt <= maxWait && ga + W * dt <= gb + 1e-6) || (dt < resS && ga <= gb);
  };

  const isLoop = (n, g, T, pred, lst) => {
    let tFrom = null;
    for (const j of lst) {
      if (LT[j] <= T && Lg[j] + W * (T - LT[j]) <= g + W * resS) tFrom = tFrom === null ? LT[j] : Math.min(tFrom, LT[j]);
    }
    if (tFrom === null) return false;
    let j = pred;
    while (j >= 0 && LT[j] >= tFrom - 1e-6) {
      if (Lnode[j] === n) return true;
      j = Lpred[j];
    }
    return false;
  };

  const kill = (i) => {
    if (!Ldead[i]) {
      Ldead[i] = true;
      live -= 1;
    }
  };

  const add = (n, g, T, pred, tr) => {
    let lst = atNode.get(n);
    if (lst === undefined) {
      lst = [];
      atNode.set(n, lst);
    }
    for (const j of lst) {
      if (dom(Lg[j], LT[j], g, T)) {
        st.dominated += 1;
        return;
      }
    }
    if (!timeFree && lst.length && isLoop(n, g, T, pred, lst)) {
      st.loops += 1;
      return;
    }
    const keep = [];
    for (const j of lst) {
      if (dom(g, T, Lg[j], LT[j])) {
        kill(j);
        st.dominated += 1;
      } else keep.push(j);
    }
    if (keep.length >= K) {
      let tMin = Infinity, gMin = Infinity;
      for (const j of keep) {
        if (LT[j] < tMin) tMin = LT[j];
        if (Lg[j] < gMin) gMin = Lg[j];
      }
      const earliest = T < tMin;
      const cheapest = g < gMin;
      if (!(earliest || cheapest)) {
        st.cap_rejected += 1;
        atNode.set(n, keep);
        return;
      }
      // evict the costliest label that is neither the earliest nor the cheapest (an open one first)
      let worst = -1;
      for (const j of keep) {
        if (LT[j] === tMin || Lg[j] === gMin) continue;
        if (worst < 0) {
          worst = j;
          continue;
        }
        // max by (not done, g, j)
        const a = Ldone[j] ? 0 : 1, b = Ldone[worst] ? 0 : 1;
        if (a > b || (a === b && (Lg[j] > Lg[worst] || (Lg[j] === Lg[worst] && j > worst)))) worst = j;
      }
      if (worst >= 0) {
        if (!Ldone[worst]) kill(worst);
        keep.splice(keep.indexOf(worst), 1);
        st.evicted += 1;
      }
    }
    const i = Lnode.length;
    Lnode.push(n); Lg.push(g); LT.push(T); Lpred.push(pred); Ltr.push(tr); Ldead.push(false); Ldone.push(false);
    keep.push(i);
    atNode.set(n, keep);
    live += 1;
    st.labels += 1;
    if (live > st.peak_live) st.peak_live = live;
    if (keep.length > st.max_labels_node) st.max_labels_node = keep.length;
    pq.push(g + h(n), counter++, i);
    if (pq.size > st.peak_heap) st.peak_heap = pq.size;
  };

  add(SRC, 0.0, t0, -1, null);
  const blocked = new Map();
  const passed = new Set();
  const log = new GateLog(); // gates met shut anywhere during the search
  let goal = -1;
  while (pq.size) {
    const i = pq.pop();
    if (Ldead[i]) continue;
    Ldone[i] = true;
    st.settled += 1;
    const n = Lnode[i];
    if (n === DST) {
      goal = i;
      break;
    }
    if (st.labels >= opts.max_labels_total) {
      st.truncated = true;
      break;
    }
    if ((st.settled & 255) === 0 && opts.deadline_ms !== null && opts.deadline_ms !== undefined && Date.now() >= opts.deadline_ms) {
      st.truncated = true;
      st.timed_out = true;
      break;
    }
    const came = Ltr[i] !== null ? Ltr[i].edge.edge_id : null;
    for (const [e, fwd] of q.neighbors(n)) {
      if (e.u === e.v || e.edge_id === came) continue;
      const m = fwd ? e.v : e.u;
      const endpoint = e.virtual && (e.u === SRC || e.v === SRC || e.u === DST || e.v === DST);
      const [trs, why] = traverseOptions(net, e, fwd, LT[i], vessel, opts, endpoint, log);
      const eid = e.parent_id || e.edge_id;
      if (!trs.length) {
        if (!passed.has(eid)) blocked.set(eid, why); // Map.set keeps the key's position, as a Python dict
        continue;
      }
      passed.add(eid);
      blocked.delete(eid);
      for (const tr of trs) {
        tr.cost = traversalCost(tr, opts, W);
        add(m, Lg[i] + tr.cost, trEnd(tr), i, tr);
      }
    }
  }
  st.wait_cost_weight = pyRound(W, 4);
  const res = { found: false, steps: [], t0, expanded: st.settled, blocked, src, dst, stats: st, gates: log, SRC, DST, q };
  if (goal < 0) return res;
  const steps = [];
  let i = goal;
  while (Lpred[i] >= 0) {
    steps.push(Ltr[i]);
    i = Lpred[i];
  }
  steps.reverse();
  res.found = true;
  res.steps = steps;
  return res;
}

// ----------------------------------------------------------------- replays of a fixed path

export function isEndpointEdge(e, nNodes) {
  return e.virtual && (e.u >= nNodes || e.v >= nNodes);
}

/** Evaluate a fixed path with no waiting and report EVERY obstacle on it. */
export function replay(net, steps, vessel, t0, opts) {
  let t = t0;
  const problems = [];
  for (const s of steps) {
    const e = s.edge;
    const eid = e.parent_id || e.edge_id;
    const wb = widthBlock(e, vessel);
    if (wb) problems.push({ kind: "width", edge_id: eid, name: e.name, reason: wb });
    let delay = 0.0;
    for (const [f, b] of e.bridges) {
      const pos = (s.forward ? f : 1.0 - f) * e.length_m;
      const tb = t + pos / vessel.speed_mps;
      const [cn] = evalBridge(b);
      if (cn < vessel.required_clearance_m) {
        problems.push({
          kind: "bridge", edge_id: eid, name: b.name, osm_way_id: b.osm_way_id, clearance_now_m: pyRound(cn, 2),
          required_m: vessel.required_clearance_m, confidence: b.confidence, lon: b.lon, lat: b.lat, t: tb,
          reason: `${bridgeTitle(b)}: tĩnh không ước tính ${num(cn, 2)} m < cần ${num(vessel.required_clearance_m, 2)} m`,
        });
      }
    }
    for (const [f, g] of e.gates) {
      const pos = (s.forward ? f : 1.0 - f) * e.length_m;
      const gs = net.gateStatus.state(g, t + pos / vessel.speed_mps);
      if (gs.state === "closed_no_passage" && !isGateGuess(gs.confidence)) {
        problems.push({ kind: "gate", edge_id: eid, name: g.name, gate_id: g.gate_id, state: gs.state,
          reason: `${gateTitle(g)} đóng` });
      } else if (gs.state === "closed_lock_operating") {
        const lb = lockBlock(g, vessel);
        if (lb) problems.push({ kind: "gate", edge_id: eid, name: g.name, gate_id: g.gate_id, state: gs.state, reason: lb });
        else delay += lockTimeS(g, opts);
      } else if (gs.state === "closed_no_passage") {
        const hold = guessedShutDelay(net, g, t + pos / vessel.speed_mps, vessel, opts);
        if (hold) delay += hold[0];
      }
    }
    t += e.length_m / vessel.speed_mps + delay;
  }
  return problems;
}

/** Re-time a fixed path, waiting (<= opts.max_wait_min per stop) where it is blocked; null if impassable. */
export function replayWithWaits(net, steps, vessel, t0, opts) {
  let t = t0;
  const out = [];
  for (const s of steps) {
    const e = s.edge;
    const endpoint = isEndpointEdge(e, net.nNodes);
    const [tr] = traverse(net, e, s.forward, t, vessel, opts, endpoint);
    if (tr === null) return null;
    out.push(tr);
    t = trEnd(tr);
  }
  return out;
}

// ----------------------------------------------------------------- "passable later?" scan

/**
 * Earliest departure in (departure, departure + scan_hours] that has a route, tried every scan_step_min.
 * A cheap optimistic search first (no tide: bridges at H5; gates open) proves a static block.
 * Leaving later is a wait too: a gate met shut by the search at opts.departure (`gates`, its GateLog) or by
 * an earlier try must be known to be passable, a schedule that has run out does not open it.
 */
export function earliestDeparture(net, src, dst, vessel, opts, gates = null) {
  const t0 = opts.departure;
  const horizon = opts.scan_hours * 3600.0;
  const scanBudgetMs = Math.max(50, (opts.scan_timeout_s ?? 2.0) * 1000);
  const scanDeadline = opts.deadline_ms != null ? Math.min(opts.deadline_ms, Date.now() + scanBudgetMs) : Date.now() + scanBudgetMs;
  const scanOpts = { ...opts, deadline_ms: scanDeadline };
  const pre = astar(net, src, dst, vessel, { ...scanOpts, optimistic_window: [t0, t0 + horizon + 48 * 3600.0] });
  if (pre.stats && pre.stats.timed_out) {
    return { found: false, checked: 0, static_block: false, timed_out: true };
  }
  if (!pre.found) {
    const reasons = [...new Set([...pre.blocked.values()].filter((r) => r))].sort(cmpStr).slice(0, 10);
    return { found: false, checked: 0, static_block: true, reasons };
  }
  const step = Math.max(1.0, opts.scan_step_min) * 60.0;
  let k = 1, checked = 0;
  const log = new GateLog();
  if (gates) log.merge(gates);
  while (k * step <= horizon + 1e-6) {
    if (Date.now() >= scanDeadline) {
      return { found: false, checked, static_block: false, timed_out: true };
    }
    const dep = opts.departure + k * step;
    const r = astar(net, src, dst, vessel, { ...scanOpts, departure: dep, gates_shut: log.shut });
    checked += 1;
    if (r.found) {
      return { found: true, checked, static_block: false, depart: dep, eta: trEnd(r.steps[r.steps.length - 1]), result: r };
    }
    if (r.stats && r.stats.timed_out) {
      return { found: false, checked, static_block: false, timed_out: true };
    }
    log.merge(r.gates);
    k += 1;
  }
  return { found: false, checked, static_block: false, gate_unconfirmed: log.unconfirmed };
}
