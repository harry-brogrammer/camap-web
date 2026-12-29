// Route summary, instructions and GeoJSON (port of pipeline/router/output.py). Key order follows the
// Python dicts so the JSON matches the server's POST /api/route response.

import * as ins from "./instructions.js";
import { capitalize, fmtDuration, hhmm, isoVn, pyRound, pySum } from "./pyfmt.js";
import { trEnd, trFromNode, trGeom } from "./search.js";

export const ATTRIBUTION = "© OpenStreetMap contributors (ODbL)";

function vesselDict(v) {
  return { air_draft_m: v.air_draft_m, draft_m: v.draft_m, beam_m: v.beam_m, speed_kmh: v.speed_kmh,
    safety_margin_m: v.safety_margin_m, required_clearance_m: pyRound(v.required_clearance_m, 2) };
}

export function buildResult(net, res, vessel, { diagnosis = null, shortestKm = null, request = null } = {}) {
  const t0 = res.t0;
  const out = {
    ok: res.found,
    request: request || {},
    vessel: vesselDict(vessel),
    departure: isoVn(t0),
    snap: {
      from: { edge_id: res.src.edge.edge_id, name: res.src.edge.name, dist_m: pyRound(res.src.dist_m, 1),
        point: [pyRound(res.src.point[0], 6), pyRound(res.src.point[1], 6)] },
      to: { edge_id: res.dst.edge.edge_id, name: res.dst.edge.name, dist_m: pyRound(res.dst.dist_m, 1),
        point: [pyRound(res.dst.point[0], 6), pyRound(res.dst.point[1], 6)] },
    },
    data_sources: { ...net.sources },
    warnings: [...new Set(net.warnings)],
    search: { expanded_nodes: res.expanded, edges_rejected: res.blocked.size },
    disclaimer: net.disclaimer,
    attribution: ATTRIBUTION,
  };
  for (const [side, snap] of [["điểm đi", res.src], ["điểm đến", res.dst]]) {
    if (snap.dist_m > 300) out.warnings.push(`${capitalize(side)} cách sông/kênh gần nhất ${ins.fmtDist(snap.dist_m)}.`);
  }
  if (diagnosis !== null) {
    out.shortest_unconstrained_km = shortestKm;
    out.blocks_on_shortest_route = diagnosis;
  }
  if (!res.found) {
    out.instructions = [];
    out.no_route_reasons = [...new Set([...res.blocked.values()].filter((r) => r))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).slice(0, 20);
    return out;
  }

  const coords = [];
  let bridges = [];
  const gates = [], waits = [], items = [], lockWarnings = new Set();
  let cum = 0.0, totalWait = 0.0, totalDelay = 0.0;
  let prevEdge = null;
  for (const s of res.steps) {
    const g = trGeom(s);
    if (!coords.length) coords.push(...g);
    else coords.push(...g.slice(1));
    if (s.wait_s > 0) {
      const node = trFromNode(s);
      const deg = net.degree(node);
      const jw = ins.junctionWord(deg);
      const here = prevEdge || s.edge;
      const where = jw ? `${jw} ${ins.waterwayLabel(here.name, here.waterway)}` : "";
      const w = { t: s.t_start, wait_s: s.wait_s, reason: s.wait_reason, where, lon: g[0][0], lat: g[0][1], at_m: cum };
      w.text = ins.waitText(w, t0);
      waits.push(w);
      items.push([cum, 0, { kind: "wait", ...w }]);
      totalWait += s.wait_s;
    }
    totalDelay += s.delay_s;
    for (const ev of s.events) {
      const at = cum + ev.pos_m;
      if (ev.kind === "bridge") {
        const b = ev.obj;
        bridges.push({
          title: ins.bridgeTitle(b), name: b.name, osm_way_id: b.osm_way_id, lon: b.lon, lat: b.lat, at_m: at, t: ev.t,
          clearance_m: b.clearance_m, ref_level: b.ref_level, clearance_now_m: pyRound(ev.clearance_now_m, 2),
          required_m: pyRound(ev.required_m, 2), headroom_m: pyRound(ev.clearance_now_m - ev.required_m, 2),
          confidence: b.confidence, tier: b.tier, highway: b.highway, basis: b.basis, tide_station: ev.tide_station,
          level_minus_h5_m: ev.delta_m === null ? null : pyRound(ev.delta_m, 2),
        });
      } else {
        const gt = ev.obj;
        const it = { title: ins.gateTitle(gt), gate_id: gt.gate_id, name: gt.name, lon: gt.lon, lat: gt.lat, at_m: at,
          t: ev.t, state: ev.state, confidence: ev.state_confidence, reason: ev.state_reason, delay_s: ev.delay_s,
          opens_t: ev.opens_t, has_lock: gt.has_lock };
        if (ev.delay_s > 0 && gt.lock_width_m === null && vessel.beam_m !== null) {
          const note = "chưa rõ bề rộng âu, gọi hỏi trước";
          it.reason = it.reason ? `${it.reason} · ${note}` : note;
          lockWarnings.add(`${it.title}: ${note}.`);
        }
        if (ev.opens_t !== null) lockWarnings.add(ins.openingWaitText(it, t0));
        it.text = ins.gateText(it, t0);
        gates.push(it);
        items.push([at, 2, { kind: "gate", ...it }]);
      }
    }
    cum += s.edge.length_m;
    prevEdge = s.edge;
  }

  const rawBridgeWays = bridges.length;
  bridges = groupParallelBridges(bridges);
  for (const it of bridges) {
    it.text = ins.bridgeText(it, t0);
    items.push([it.at_m, 2, { kind: "bridge", ...it }]);
  }

  const legs = ins.buildLegs(net, res.steps, trGeom, trFromNode);
  const texts = ins.legTexts(legs, t0);
  legs.forEach((leg, k) => {
    const j = leg.junction;
    const first = res.steps[leg.first];
    const [lon, lat] = j ? [j.lon, j.lat] : trGeom(first)[0];
    items.push([leg.start_m, 1, { kind: j === null ? "depart" : "maneuver", at_m: leg.start_m,
      t: first.t_start + first.wait_s, lon, lat, text: texts[k], waterway: leg.label,
      length_m: pyRound(leg.length_m), turn_deg: j === null ? null : pyRound(j.angle) }]);
  });
  const eta = trEnd(res.steps[res.steps.length - 1]);
  const last = coords[coords.length - 1];
  items.push([cum, 9, { kind: "arrive", at_m: cum, t: eta, lon: last[0], lat: last[1],
    text: `Đến điểm đích lúc ${hhmm(eta, t0)}: tổng ${ins.fmtDist(cum)}, ${fmtDuration(eta - t0)}.` }]);
  const keyed = items.map((x) => [pyRound(x[0], 1), x[1], x[0], x[2]]);
  keyed.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const instr = [];
  for (const [, , at, it0] of keyed) {
    const it = { ...it0 };
    it.at_km = pyRound(at / 1000.0, 2);
    it.time = isoVn(it.t);
    instr.push(it);
  }

  const low = bridges.filter((b) => ins.LOW_CONF.has(b.confidence));
  if (low.length) {
    out.warnings.push(`${low.length}/${bridges.length} cầu trên tuyến chỉ có tĩnh không ước tính/mặc định: ` +
      "tự quan sát trước khi qua.");
  }
  const unknownG = gates.filter((g) => g.state === "unknown");
  if (unknownG.length) out.warnings.push(`${unknownG.length} cống chưa rõ trạng thái trên tuyến.`);
  out.warnings.push(...lockWarnings);
  if (vessel.draft_m !== null && vessel.draft_m !== undefined) {
    const nonnat = pySum(res.steps.filter((s) => !s.edge.route_no).map((s) => s.edge.length_m));
    out.warnings.push(`Chưa có dữ liệu độ sâu: mớn nước ${ins.num(vessel.draft_m)} m chưa được kiểm tra ` +
      `(${ins.fmtDist(nonnat)} tuyến ngoài luồng quốc gia).`);
  }
  if (vessel.beam_m !== null && vessel.beam_m !== undefined) {
    const narrow = res.steps.filter((s) => s.edge.width_p10_m !== null && s.edge.width_p10_m !== undefined &&
      s.edge.width_p10_m < 2 * vessel.beam_m);
    if (narrow.length) out.warnings.push(`${narrow.length} đoạn có chỗ hẹp (p10 bề rộng < 2 × bề rộng tàu).`);
  }

  Object.assign(out, {
    distance_km: pyRound(cum / 1000.0, 2),
    eta: isoVn(eta),
    duration_min: pyRound((eta - t0) / 60.0, 1),
    moving_min: pyRound(pySum(res.steps.map((s) => s.travel_s)) / 60.0, 1),
    wait_min: pyRound(totalWait / 60.0, 1),
    lock_delay_min: pyRound(totalDelay / 60.0, 1),
    national_route_km: pyRound(pySum(res.steps.filter((s) => s.edge.route_no).map((s) => s.edge.length_m)) / 1000.0, 2),
    min_bridge_headroom_m: bridges.length ? Math.min(...bridges.map((b) => b.headroom_m)) : null,
    bridges_count: bridges.length,
    bridge_ways_count: rawBridgeWays,
    bridges_low_confidence: low.length,
    bridges: bridges.map(clean),
    gates: gates.map(clean),
    waits: waits.map(clean),
    instructions: instr.map(clean),
    edges: res.steps.map((s) => s.edge.parent_id || s.edge.edge_id),
    _coords: coords,
  });
  return out;
}

const CONF_RANK = { verified: 0, official: 1, estimated: 2, unverified: 3, default: 4 };

/** Merge parallel OSM ways of one crossing; the group keeps the WORST values. */
export function groupParallelBridges(bridges, withinM = 150.0) {
  const out = [];
  const sorted = bridges.slice().sort((a, b) => a.at_m - b.at_m);
  for (const b of sorted) {
    const g = out.length ? out[out.length - 1] : null;
    if (g && g.title.split(" (")[0] === b.title && b.at_m - g._last_at <= withinM) {
      g.osm_way_ids.push(b.osm_way_id);
      g._last_at = b.at_m;
      if (b.headroom_m < g.headroom_m) {
        for (const k of ["clearance_m", "ref_level", "clearance_now_m", "headroom_m", "tier", "basis",
          "level_minus_h5_m", "tide_station", "t", "lon", "lat"]) g[k] = b[k];
      }
      if ((CONF_RANK[b.confidence] ?? 4) > (CONF_RANK[g.confidence] ?? 4)) g.confidence = b.confidence;
      g.title = `${b.title} (${g.osm_way_ids.length} cầu song song)`;
    } else {
      const ng = { ...b, osm_way_ids: [b.osm_way_id], _last_at: b.at_m };
      out.push(ng);
    }
  }
  for (const g of out) delete g._last_at;
  return out;
}

function clean(d) {
  d = { ...d };
  if ("t" in d) {
    const t = d.t;
    delete d.t;
    d.time = isoVn(t);
  }
  if ("opens_t" in d) {
    const o = d.opens_t;
    delete d.opens_t;
    d.opens_at = o === null ? null : isoVn(o);
  }
  if ("at_m" in d) {
    const a = d.at_m;
    delete d.at_m;
    d.at_km = pyRound(a / 1000.0, 2);
  }
  return d;
}

const r6 = (x) => pyRound(x, 6);

export function toGeojson(result) {
  const feats = [];
  const coords = result._coords || [];
  if (coords.length) {
    const props = {};
    for (const k of ["distance_km", "departure", "eta", "duration_min", "wait_min", "lock_delay_min", "bridges_count",
      "min_bridge_headroom_m"]) props[k] = result[k];
    Object.assign(props, { kind: "route", vessel: result.vessel, attribution: ATTRIBUTION, disclaimer: result.disclaimer });
    feats.push({ type: "Feature", properties: props,
      geometry: { type: "LineString", coordinates: coords.map(([x, y]) => [r6(x), r6(y)]) } });
  }
  for (const [kind, key] of [["bridge", "bridges"], ["gate", "gates"], ["wait", "waits"]]) {
    for (const it of result[key] || []) {
      const p = {};
      for (const [k, v] of Object.entries(it)) if (k !== "lon" && k !== "lat") p[k] = v;
      p.kind = kind;
      feats.push({ type: "Feature", properties: p, geometry: { type: "Point", coordinates: [r6(it.lon), r6(it.lat)] } });
    }
  }
  for (const it of result.instructions || []) {
    if (it.kind === "depart" || it.kind === "maneuver" || it.kind === "arrive") {
      const p = {};
      for (const [k, v] of Object.entries(it)) if (k !== "lon" && k !== "lat") p[k] = v;
      feats.push({ type: "Feature", properties: p, geometry: { type: "Point", coordinates: [r6(it.lon), r6(it.lat)] } });
    }
  }
  return { type: "FeatureCollection", attribution: ATTRIBUTION, features: feats };
}

/** Copy of a JSON-like structure without the given keys at any depth (server legal.strip_keys). */
export function stripKeys(obj, keys = new Set(["level_minus_h5_m"])) {
  if (Array.isArray(obj)) return obj.map((v) => stripKeys(v, keys));
  if (obj && typeof obj === "object") {
    const o = {};
    for (const [k, v] of Object.entries(obj)) if (!keys.has(k)) o[k] = stripKeys(v, keys);
    return o;
  }
  return obj;
}
