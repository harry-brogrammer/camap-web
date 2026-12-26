// planRoute: the browser equivalent of the server's POST /api/route (server/camap_server/routing.py +
// pipeline/router/route.py plan_route). Returns {result, geojson, compute_s} shaped exactly like the server.

import * as ins from "./instructions.js";
import { buildResult, stripKeys, toGeojson } from "./output.js";
import { fmtDuration, hhmm, isoMinutes, isoVn, parseDeparture, pyRound, pySum } from "./pyfmt.js";
import { astar, earliestDeparture, replay, replayWithWaits, routeOptions, RouteError, snapPairs, trEnd, trFromNode }
  from "./search.js";

const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now()) / 1000;
const r3 = (x) => pyRound(x, 3);

// field -> [min, max, Vietnamese label] (server/camap_server/routing.py VESSEL_LIMITS)
const VESSEL_LIMITS = {
  air_draft_m: [0.0, 60.0, "chiều cao tĩnh không của tàu"],
  draft_m: [0.0, 20.0, "mớn nước"],
  beam_m: [0.3, 60.0, "bề rộng tàu"],
  speed_kmh: [1.0, 80.0, "tốc độ"],
  safety_margin_m: [0.0, 5.0, "biên an toàn"],
};
const MAX_WAIT_RANGE = [0.0, 720.0];
const DEPART_WINDOW_DAYS = 60;
const DEFAULT_PRESET = "xuong";
const DEFAULT_MARGIN_M = 0.5;

function g(x) {
  // Python f"{x:g}" for the small limit values used here
  return String(Number(x));
}

function numArg(v, label) {
  if (typeof v === "boolean" || (typeof v !== "number" && typeof v !== "string")) {
    throw new RouteError(`Giá trị ${label} không hợp lệ.`);
  }
  if (typeof v === "string") {
    const s = v.trim().replaceAll(",", ".");
    if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(s) && !/^[+-]?(inf|infinity|nan)$/i.test(s)) {
      throw new RouteError(`Giá trị ${label} không hợp lệ.`);
    }
    v = parseFloat(s);
  }
  if (!Number.isFinite(v)) throw new RouteError(`Giá trị ${label} không hợp lệ.`);
  return v;
}

function pointArg(v, label, bbox) {
  if (!Array.isArray(v) || v.length !== 2) throw new RouteError(`${label} phải có dạng [kinh độ, vĩ độ].`);
  const lon = numArg(v[0], label), lat = numArg(v[1], label);
  const [x0, y0, x1, y1] = bbox;
  if (!(x0 <= lon && lon <= x1 && y0 <= lat && lat <= y1)) {
    throw new RouteError(`${label} nằm ngoài vùng hỗ trợ (ĐBSCL và TP.HCM).`);
  }
  return [lon, lat];
}

function distM(a, b) {
  // flat-earth distance, as routing.py _dist_m
  const latM = 111320.0;
  const lonM = 111320.0 * Math.cos((a[1] + b[1]) * 0.5 * (Math.PI / 180));
  return Math.hypot((b[0] - a[0]) * lonM, (b[1] - a[1]) * latM);
}

export function makeVessel(vp) {
  const v = {
    air_draft_m: vp.air_draft_m, draft_m: vp.draft_m ?? null, beam_m: vp.beam_m ?? null,
    speed_kmh: vp.speed_kmh ?? 10.0, safety_margin_m: vp.safety_margin_m ?? 0.5,
  };
  if (v.speed_kmh <= 0) throw new RouteError("speed_kmh must be > 0");
  if (v.air_draft_m < 0) throw new RouteError("air_draft_m must be >= 0");
  v.required_clearance_m = v.air_draft_m + v.safety_margin_m;
  v.speed_mps = v.speed_kmh / 3.6;
  return v;
}

/** Validate a POST /api/route body exactly like the server (parse_route_request). */
export function parseRouteRequest(net, body, nowS = Date.now() / 1000) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new RouteError("Yêu cầu phải là một đối tượng JSON.");
  if (!("from" in body) || !("to" in body)) throw new RouteError("Thiếu điểm đi (from) hoặc điểm đến (to).");
  const bbox = net.appBbox || [103.4, 8.3, 107.7, 11.6];
  const src = pointArg(body.from, "Điểm đi", bbox);
  const dst = pointArg(body.to, "Điểm đến", bbox);
  if (distM(src, dst) < 30.0) {
    throw new RouteError("Điểm đi và điểm đến trùng nhau (cách nhau dưới 30 m). Chọn hai điểm khác nhau.");
  }
  const depRaw = body.depart;
  let depart, offsetMin = 7 * 60;
  if (depRaw === null || depRaw === undefined || depRaw === "" || depRaw === "now") {
    depart = Math.floor(nowS / 60) * 60; // now, seconds dropped (+07:00 has whole minutes)
  } else {
    const bad = "Giờ xuất phát không hợp lệ (cần dạng 2026-12-16T06:00+07:00).";
    if (typeof depRaw !== "string") throw new RouteError(bad);
    let p;
    try {
      p = parseDeparture(depRaw);
    } catch {
      throw new RouteError(bad);
    }
    depart = p.t;
    offsetMin = p.offsetMin;
    if (Math.abs(depart - nowS) > DEPART_WINDOW_DAYS * 86400) {
      throw new RouteError(`Giờ xuất phát phải trong khoảng ${DEPART_WINDOW_DAYS} ngày quanh hiện tại.`);
    }
  }
  let v = body.vessel;
  if (v === null || v === undefined) v = { preset: DEFAULT_PRESET };
  if (typeof v !== "object" || Array.isArray(v)) throw new RouteError("Thông tin tàu (vessel) phải là một đối tượng.");
  let preset = v.preset;
  let vp;
  const presets = net.presets || {};
  if (preset !== null && preset !== undefined && preset !== "") {
    if (!Object.prototype.hasOwnProperty.call(presets, preset)) {
      throw new RouteError(`Loại tàu '${preset}' không có. Chọn: ${Object.keys(presets).sort().join(", ")}.`);
    }
    vp = { ...presets[preset] };
  } else {
    preset = null;
    vp = {};
  }
  for (const [key, [lo, hi, label]] of Object.entries(VESSEL_LIMITS)) {
    if (v[key] === null || v[key] === undefined) continue;
    const x = numArg(v[key], label);
    if (!(lo <= x && x <= hi)) throw new RouteError(`Giá trị ${label} phải từ ${g(lo)} đến ${g(hi)}.`);
    vp[key] = x;
  }
  if (!("air_draft_m" in vp)) {
    throw new RouteError("Cần chiều cao tĩnh không của tàu (air_draft_m) hoặc chọn loại tàu (preset).");
  }
  if (!("safety_margin_m" in vp)) vp.safety_margin_m = DEFAULT_MARGIN_M;
  const vessel = makeVessel(vp);
  const mw = body.max_wait_min;
  const maxWait = mw === null || mw === undefined ? 120.0 : numArg(mw, "thời gian chờ tối đa");
  if (!(MAX_WAIT_RANGE[0] <= maxWait && maxWait <= MAX_WAIT_RANGE[1])) {
    throw new RouteError(`Thời gian chờ tối đa phải từ ${g(MAX_WAIT_RANGE[0])} đến ${g(MAX_WAIT_RANGE[1])} phút.`);
  }
  const vReq = { preset };
  for (const k of Object.keys(VESSEL_LIMITS)) if (k in vp) vReq[k] = vp[k];
  const request = { from: src, to: dst, depart: isoMinutes(depart, offsetMin), vessel: vReq, max_wait_min: maxWait };
  return { from: src, to: dst, depart, vessel, max_wait_min: maxWait, request };
}

function searchStats(res) {
  const o = {};
  for (const k of ["labels", "settled", "peak_live", "max_labels_node", "peak_heap", "dominated", "loops", "evicted",
    "cap_rejected", "truncated"]) if (k in res.stats) o[k] = res.stats[k];
  return o;
}

function snapInfo(snap) {
  return { edge_id: snap.edge.edge_id, name: snap.edge.name, waterway: snap.edge.waterway, tier: snap.tier,
    width_m: snap.edge.width_median_m, dist_m: pyRound(snap.dist_m, 1), bank_m: pyRound(snap.bank_m, 1),
    score: pyRound(snap.score, 1) };
}

/** router/route.py plan_route. */
export function planRouteCore(net, fromLL, toLL, vessel, opts, { diagnose = true, request = null } = {}) {
  const tBegin = now();
  const gs = net.gateStatus;
  const calls0 = gs.calls;
  const pairs = snapPairs(net, fromLL, toLL, vessel, opts);
  let res = null;
  const attempts = [];
  for (const [src, dst] of pairs) {
    const t = now();
    const r = astar(net, src, dst, vessel, opts);
    attempts.push({ from: snapInfo(src), to: snapInfo(dst), found: r.found, search_s: r3(now() - t), p3_s: 0.0,
      ...searchStats(r) });
    if (res === null || r.found) res = r;
    if (r.found) break;
  }
  const src = res.src, dst = res.dst;
  const searchS = now() - tBegin;
  let diagnosis = null, shortestKm = null, fr = null;
  if (diagnose) {
    const free = routeOptions({ departure: opts.departure, ignore_constraints: true });
    fr = astar(net, src, dst, vessel, free);
    if (fr.found) {
      shortestKm = pyRound(pySum(fr.steps.map((s) => s.edge.length_m)) / 1000.0, 2);
      diagnosis = replay(net, fr.steps, vessel, fr.t0, opts);
      for (const p of diagnosis) {
        if ("t" in p) {
          const t = p.t;
          delete p.t;
          p.time = isoVn(t);
        }
      }
    }
  }
  const out = buildResult(net, res, vessel, { diagnosis, shortestKm, request });
  for (const [side, snap] of [["from", src], ["to", dst]]) {
    for (const [k, v] of Object.entries(snapInfo(snap))) if (!(k in out.snap[side])) out.snap[side][k] = v;
  }
  out.snap.attempts = attempts;
  const ci = attempts.findIndex((a) => a.found);
  out.snap.chosen_attempt = ci >= 0 ? ci + 1 : null;
  Object.assign(out.search, searchStats(res));
  out.search.max_wait_min = opts.max_wait_min;
  out.search.search_s = r3(searchS);
  out.search.search_p3_s = 0.0;
  out.search.search_router_s = r3(searchS);
  if (diagnose && fr !== null && fr.found) {
    const freeEdges = fr.steps.map((s) => s.edge.parent_id || s.edge.edge_id);
    out.shortest_is_chosen = !!res.found && Array.isArray(out.edges) && out.edges.length === freeEdges.length &&
      out.edges.every((x, i) => x === freeEdges[i]);
    if (res.found && !out.shortest_is_chosen && opts.alt_extra_wait_min > 0) {
      const alt = longerWaitAlternative(net, fr.steps, vessel, opts, trEnd(res.steps[res.steps.length - 1]));
      if (alt) out.shorter_with_longer_wait = alt;
    }
  }
  if (!res.found && opts.scan_departures) {
    const t = now();
    const ed = earliestDeparture(net, pairs[0][0], pairs[0][1], vessel, opts, res.gates);
    out.earliest_departure = earliestSummary(ed, res.t0);
    out.earliest_departure.scan_s = pyRound(now() - t, 2);
    out.earliest_departure.scan_p3_s = 0.0;
  }
  out.search.p3_calls = gs.calls - calls0; // gate-timeline lookups (a table lookup here, p3 in Python)
  out.search.p3_s = 0.0;
  return out;
}

function longerWaitAlternative(net, freeSteps, vessel, opts, chosenEta) {
  const longer = { ...opts, max_wait_min: opts.max_wait_min + opts.alt_extra_wait_min };
  const steps = replayWithWaits(net, freeSteps, vessel, opts.departure, longer);
  if (!steps || trEnd(steps[steps.length - 1]) > chosenEta - 300) return null;
  const t0 = opts.departure;
  const eta = trEnd(steps[steps.length - 1]);
  const waits = steps.filter((s) => s.wait_s > 0);
  const longest = waits.length ? Math.max(...waits.map((s) => s.wait_s)) : 0.0;
  const km = pySum(steps.map((s) => s.edge.length_m));
  let where = "";
  if (waits.length) {
    // max over (wait_s, -i): the first of the longest stops
    let k = 0;
    for (let i = 1; i < steps.length; i++) if (steps[i].wait_s > steps[k].wait_s) k = i;
    const node = trFromNode(steps[k]);
    const here = k > 0 ? steps[k - 1].edge : steps[k].edge;
    const jw = node < net.nNodes ? ins.junctionWord(net.degree(node)) : "";
    where = jw ? ` tại ${jw} ${ins.waterwayLabel(here.name, here.waterway)}` : "";
  }
  const text = `Nếu chịu chờ lâu hơn (một lần chờ ${fmtDuration(longest)}${where}, quá giới hạn ` +
    `${fmtDuration(opts.max_wait_min * 60)}): đi tuyến ngắn nhất ${ins.fmtDist(km)}, đến lúc ` +
    `${hhmm(eta, t0)}, sớm hơn ${fmtDuration(chosenEta - eta)}.`;
  return {
    distance_km: pyRound(km / 1000.0, 2), eta: isoVn(eta), wait_min: pyRound(pySum(waits.map((s) => s.wait_s)) / 60.0, 1),
    longest_stop_min: pyRound(longest / 60.0, 1), earlier_by_min: pyRound((chosenEta - eta) / 60.0, 1),
    edges: steps.map((s) => s.edge.parent_id || s.edge.edge_id), text,
  };
}

function earliestSummary(ed, t0) {
  const out = { found: ed.found, checked: ed.checked, static_block: ed.static_block };
  const nowTxt = hhmm(t0);
  if (ed.found) {
    const r = ed.result;
    const km = pySum(r.steps.map((s) => s.edge.length_m));
    Object.assign(out, {
      depart: isoVn(ed.depart), eta: isoVn(ed.eta), distance_km: pyRound(km / 1000.0, 2),
      wait_min: pyRound(pySum(r.steps.map((s) => s.wait_s)) / 60.0, 1),
      edges: r.steps.map((s) => s.edge.parent_id || s.edge.edge_id),
    });
    out.text = `Chưa qua được lúc ${nowTxt}; sớm nhất xuất phát lúc ${hhmm(ed.depart, t0)} ` +
      `(đến ${hhmm(ed.eta, t0)}, ${ins.fmtDist(km)}).`;
  } else if (ed.static_block) {
    out.reasons = ed.reasons || [];
    out.text = "Không có giờ xuất phát nào qua được: kể cả lúc nước ròng thấp nhất và cống mở, " +
      "vẫn bị chặn bởi cầu thấp hoặc kênh hẹp.";
  } else if (ed.gate_unconfirmed) {
    out.text = `Chưa qua được lúc ${nowTxt}. Trong 24 giờ tới chưa rõ khi nào cống mở lại: ` +
      "gọi hỏi đơn vị vận hành.";
  } else {
    out.text = `Chưa qua được lúc ${nowTxt} và cả trong 24 giờ tới (thử mỗi 30 phút).`;
  }
  return out;
}

/**
 * planRoute(router, request[, {now}]) -> {result, geojson, compute_s}, as the server's POST /api/route.
 * Throws RouteError (status 400, Vietnamese message) for bad input or unroutable points.
 */
export function planRoute(net, request, { now: nowS } = {}) {
  const t = now();
  const req = parseRouteRequest(net, request, nowS ?? Date.now() / 1000);
  const opts = routeOptions({ departure: req.depart, max_wait_min: req.max_wait_min });
  const result = planRouteCore(net, req.from, req.to, req.vessel, opts, { request: req.request });
  const gj = toGeojson(result);
  const computeS = r3(now() - t);
  const clean = {};
  for (const [k, v] of Object.entries(result)) if (!k.startsWith("_")) clean[k] = v;
  clean.search.route_s = computeS;
  return { result: stripKeys(clean), geojson: stripKeys(gj), compute_s: computeS };
}
