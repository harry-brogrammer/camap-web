// Pure navigation logic (no DOM): route model, progress, next instruction,
// voice-announcement stages and off-route detection.

import { buildLine, haversine, locateOnLine, pointAlong } from "./geo.js";
import { firstSentence, speakDistance } from "./format.js";
import { annotateSteps, voiceText } from "./steps.js";

export const GPS_LOST_MS = 10_000;
export const GPS_WEAK_ACCURACY_M = 100;
export const REROUTE_COOLDOWN_MS = 30_000;

const WIDE_RIVER_RE = /(?:^|\b)sông\s+(?:hậu|tiền|cửu\s+long|cổ\s+chiên|hàm\s+luông|mỹ\s+tho|sài\s+gòn|đồng\s+nai|nhà\s+bè|soài\s+rạp)/i;

/** Unified off-route threshold: max(80 m, riverWidth / 2 + 50 m). */
export function offRouteThreshold(riverWidthM) {
  const w = Number(riverWidthM);
  if (!Number.isFinite(w) || w <= 0) return 80;
  return Math.max(80, Math.round(w / 2 + 50));
}

/** Off-route threshold for a route model at position `along` (m). */
export function routeOffRouteThreshold(model, along = 0) {
  const res = (model && model.result) || {};
  let widthM = 0;
  const fromW = Number(res.snap?.from?.width_m);
  const toW = Number(res.snap?.to?.width_m);
  if (Number.isFinite(fromW) && fromW > widthM) widthM = fromW;
  if (Number.isFinite(toW) && toW > widthM) widthM = toW;
  const instrs = (model && model.instructions) || [];
  let curWaterway = res.snap?.from?.name || "";
  for (const it of instrs) {
    if (it.along != null && it.along <= along + 100 && it.waterway) curWaterway = it.waterway;
  }
  if (WIDE_RIVER_RE.test(curWaterway) && widthM < 600) widthM = 600;
  return offRouteThreshold(widthM);
}

/** True when `newLine` substantially overlaps `oldLine` (same river centerline). */
export function routesOverlap(oldLine, newLine, threshold = 80) {
  if (!oldLine || !newLine || !oldLine.total || !newLine.total) return false;
  const tol = Math.max(threshold, 120);
  const samples = 10;
  let near = 0;
  for (let i = 1; i <= samples; i++) {
    const frac = 0.15 + (0.8 * i) / samples;
    const p = pointAlong(newLine, newLine.total * Math.min(0.98, frac)).point;
    if (locateOnLine(oldLine, p).dist <= tol) near++;
  }
  return near / samples >= 0.8;
}

/** Pull the route LineString out of the router GeoJSON (kind=route). */
export function routeCoords(geojson) {
  const feats = (geojson && geojson.features) || [];
  const f =
    feats.find((x) => x.geometry && x.geometry.type === "LineString" && x.properties && x.properties.kind === "route") ||
    feats.find((x) => x.geometry && x.geometry.type === "LineString");
  if (f) return f.geometry.coordinates;
  const m = feats.find((x) => x.geometry && x.geometry.type === "MultiLineString");
  return m ? m.geometry.coordinates.flat() : null;
}

/** [lon, lat] of an instruction / bridge / gate / wait item (accepts `point` or `lon`/`lat`). */
export function itemPoint(it) {
  if (!it) return null;
  if (Array.isArray(it.point) && it.point.length >= 2) return [+it.point[0], +it.point[1]];
  if (it.lon != null && it.lat != null) return [+it.lon, +it.lat];
  return null;
}

/** Distance along route the router reports for an item, in metres (at_m or at_km). */
export function itemAtM(it) {
  if (it.at_m != null) return +it.at_m;
  if (it.at_km != null) return +it.at_km * 1000;
  return null;
}

/**
 * Attach `along` (m, measured on our polyline) to each instruction. Projection is
 * kept monotonic so an instruction never maps to an earlier pass of a looping route.
 */
export function prepareInstructions(line, instructions, distanceKm) {
  const list = (instructions || []).map((x) => ({ ...x, point: itemPoint(x), atM: itemAtM(x) }));
  if (!line || !line.coords.length) return list.map((x) => ({ ...x, along: x.atM ?? 0 }));
  const scale = distanceKm ? line.total / (distanceKm * 1000) : 1;
  let prev = 0;
  for (const it of list) {
    if (it.kind === "depart") { it.along = 0; continue; }
    if (it.kind === "arrive") { it.along = line.total; prev = line.total; continue; }
    if (!it.point) { it.along = it.atM != null ? it.atM * scale : prev; prev = it.along; continue; }
    const maxAlong = it.atM != null ? it.atM * scale + 3000 : Infinity;
    const r = locateOnLine(line, it.point, { minAlong: prev - 20, maxAlong });
    it.along = Math.max(prev, r.along);
    prev = it.along;
  }
  return list;
}

/** Build a navigation model from an /api/route response. */
export function buildRouteModel(resp) {
  const result = (resp && resp.result) || {};
  const coords = routeCoords(resp && resp.geojson);
  const line = coords && coords.length >= 2 ? buildLine(coords) : null;
  return {
    ok: !!result.ok,
    result,
    geojson: resp && resp.geojson,
    line,
    instructions: line ? annotateSteps(prepareInstructions(line, result.instructions, result.distance_km)) : [],
  };
}

/**
 * Index of the next instruction ahead of `along` (skips "depart"); the arrive
 * instruction is returned at the end; -1 if there is none.
 */
export function nextInstructionIndex(instrs, along, eps = 15) {
  for (let i = 0; i < instrs.length; i++) {
    const it = instrs[i];
    if (it.kind === "depart") continue;
    if (it.along > along + eps) return i;
  }
  // past every instruction: stay on the arrive instruction if any
  for (let i = instrs.length - 1; i >= 0; i--) if (instrs[i].kind === "arrive") return i;
  return -1;
}

export const STAGES = [
  { key: "far", dist: 500 },
  { key: "near", dist: 100 },
  { key: "now", dist: 30 },
];

/**
 * Which announcement is due for an instruction at `dist` metres ahead.
 * `done` is a Set of stage keys already spoken for that instruction. When the
 * boat jumps past several thresholds at once only the closest one is returned;
 * the caller should mark it and every farther stage as done (see markStage).
 */
export function dueStage(dist, done) {
  let due = null;
  for (const s of STAGES) if (dist <= s.dist) due = s;
  if (!due || done.has(due.key)) return null;
  return due.key;
}

export function markStage(done, key) {
  for (const s of STAGES) {
    done.add(s.key);
    if (s.key === key) break;
  }
  return done;
}

/**
 * Text to speak for a stage: the same short wording as the screen ("Còn 500 mét, quẹo phải vô
 * kênh Tẻ."). Falls back to the router's first sentence when the structured fields are missing.
 */
export function announcementText(instr, stage, dist, units = "metric") {
  if (instr.kind === "arrive") {
    return stage === "now" ? "Đã tới nơi." : `Còn ${speakDistance(dist, units)} là tới nơi.`;
  }
  const structured = instr.kind === "maneuver" ? instr.waterway && instr.turn_deg != null
    : instr.kind === "bridge" || instr.kind === "gate" ? (instr.title || instr.name) != null
      : instr.kind === "wait" ? !!instr.wait_s : false;
  if (structured) return voiceText(instr, stage, speakDistance(dist, units));
  const base = firstSentence(instr.text || "");
  if (stage === "now") return base;
  return `Còn ${speakDistance(dist, units)}. ${base}`;
}

/** True when GPS accuracy is too poor (> 100 m) to trust off-route detection. */
export function isWeakGps(accuracy, maxAccuracy = GPS_WEAK_ACCURACY_M) {
  return accuracy != null && Number.isFinite(accuracy) && accuracy > maxAccuracy;
}

/** Off-route if more than `threshold` m from the route for `needed` consecutive fixes. */
export class OffRouteDetector {
  constructor({ threshold = 80, needed = 3, maxAccuracy = GPS_WEAK_ACCURACY_M, cooldownMs = REROUTE_COOLDOWN_MS, requireEntry = false } = {}) {
    this.threshold = threshold;
    this.needed = needed;
    this.maxAccuracy = maxAccuracy;
    this.cooldownMs = cooldownMs;
    this.requireEntry = requireEntry;
    this.hasEntered = !requireEntry;
    this.cooldownUntil = 0;
    this.count = 0;
  }
  /** Returns true exactly once when the boat is judged off-route. */
  update(dist, accuracy = 0, nowMs = Date.now(), thresholdOverride = null) {
    if (isWeakGps(accuracy, this.maxAccuracy)) return false; // unreliable fix: ignore
    const thr = thresholdOverride != null ? thresholdOverride : this.threshold;
    if (dist <= thr) {
      this.hasEntered = true;
      this.count = 0;
      return false;
    }
    if (!this.hasEntered) return false; // don't alert before boat enters route first time
    if (nowMs < this.cooldownUntil) return false; // 30s cooldown after reroute
    this.count++;
    if (this.count === this.needed) {
      this.cooldownUntil = nowMs + this.cooldownMs;
      return true;
    }
    return false;
  }
  startCooldown(nowMs = Date.now()) {
    this.count = 0;
    this.cooldownUntil = Math.max(this.cooldownUntil, nowMs + this.cooldownMs);
  }
  reset({ keepEntered = false, cooldown = false, nowMs = Date.now() } = {}) {
    this.count = 0;
    if (!keepEntered) this.hasEntered = !this.requireEntry;
    this.cooldownUntil = cooldown ? nowMs + this.cooldownMs : 0;
  }
}

/**
 * How far from the line a boat may still be "at the start": the off-route threshold (river width),
 * widened by the gap the router reported between the picked start and the river, plus the GPS error.
 */
export function joinLimit(model, accuracy = 0) {
  const snapM = Number(model?.result?.snap?.from?.dist_m);
  const gap = Number.isFinite(snapM) && snapM > 0 ? Math.min(snapM, 500) + 50 : 0;
  const err = Number.isFinite(accuracy) && accuracy > 0 ? accuracy : 0;
  return Math.max(routeOffRouteThreshold(model, 0), gap) + err;
}

/**
 * What the HUD may claim for one fix:
 *   "approach" – not on the route yet: no instruction, no arrival time;
 *   "weak"     – GPS error too large to place the boat;
 *   "off"      – left the route after joining it;
 *   "on"       – on the route, or close enough to the start.
 * `was` is the previous phase: once "approach" is shown it stays until the boat really joins.
 */
export function navPhase({ entered, weak = false, dist, threshold, limit, was = null }) {
  if (!entered && (dist > limit || (was === "approach" && !weak))) return "approach";
  if (weak) return "weak";
  return entered && dist > threshold ? "off" : "on";
}

/** Where a boat that is not on the route should head: the start, or a much closer point of the line. */
export function joinTarget(line, lonlat, distToLine) {
  const startM = haversine(lonlat, line.coords[0]);
  return distToLine < startM / 2 ? { place: "tuyến", dist: distToLine } : { place: "điểm đi", dist: startM };
}

/**
 * Browser Back for a single page. Each open layer (route, navigation, search, sheet) owns one history
 * entry, and the entry's depth is stored in history.state so it survives a reload.
 *   layers()  -> how many layers are open now
 *   dismiss() -> closes the top one
 * Closing a layer with an on-screen button leaves its entry behind; the next Back skips it, so one
 * press always does one thing.
 */
export class BackStack {
  constructor({ history, layers, dismiss }) {
    this.history = history;
    this.layers = layers;
    this.dismiss = dismiss;
    this.depth = BackStack.depthOf(history.state);
  }
  static depthOf(state) { return Number(state && state.camapDepth) || 0; }
  /** Add the missing entries. Call when a layer opens. */
  sync() {
    while (this.depth < this.layers()) {
      try { this.history.pushState({ camapDepth: this.depth + 1 }, ""); } catch { return; }
      this.depth++;
    }
  }
  onPop(state) {
    const was = this.depth;
    this.depth = BackStack.depthOf(state);
    if (this.depth >= was) return; // Forward button
    if (this.depth >= this.layers()) { this.history.back(); return; } // entry of an already closed layer
    this.dismiss();
    // Entries added without a tap may be skipped by the browser, so wait for the next tap (which
    // calls sync) unless this was the last entry before leaving the app.
    if (this.depth === 0) this.sync();
  }
}

/** Tracks progress along a line, keeping it (mostly) monotonic. */
export class RouteProgress {
  constructor(line) {
    this.line = line;
    this.along = 0;
  }
  update(p) {
    const r = locateOnLine(this.line, p, { minAlong: this.along - 150, maxAlong: this.along + 8000 });
    // If the windowed match is poor, try the whole route (e.g. after a GPS gap).
    let best = r;
    if (r.dist > 80) {
      const g = locateOnLine(this.line, p);
      if (g.dist < r.dist - 40) best = g;
    }
    this.along = best.along;
    return { along: best.along, dist: best.dist, point: best.point, remaining: this.line.total - best.along };
  }
}

/** P1-10: EMA-smoothed GPS speed (km/h); ignores stationary/invalid readings (< 1 km/h). */
export function smoothSpeedKmh(prevSmoothed, gpsSpeedKmh, alpha = 0.25) {
  if (gpsSpeedKmh == null || !Number.isFinite(gpsSpeedKmh) || gpsSpeedKmh < 1.0) return prevSmoothed;
  return prevSmoothed == null ? gpsSpeedKmh : prevSmoothed * (1 - alpha) + gpsSpeedKmh * alpha;
}

/** P1-10: Total remaining wait_s + delay_s for upcoming instructions ahead of `along`. */
export function remainingWaitAndDelayS(instrs, along = 0) {
  let total = 0;
  for (const it of instrs || []) {
    if (it.along == null || it.along <= along) continue;
    if (it.wait_s > 0) total += +it.wait_s;
    if (it.delay_s > 0) total += +it.delay_s;
  }
  return total;
}

/** P1-10: Remaining trip seconds combining smoothed GPS speed (when moving) and upcoming wait/lock delays. */
export function estimateRemainingSeconds({ remainingM, presetSpeedKmh = 10, smoothedSpeedKmh = null, instrs = [], along = 0 }) {
  const preset = presetSpeedKmh > 0 ? presetSpeedKmh : 10;
  const effSpeedKmh = (smoothedSpeedKmh != null && Number.isFinite(smoothedSpeedKmh) && smoothedSpeedKmh >= 1.0)
    ? Math.max(2.0, 0.75 * smoothedSpeedKmh + 0.25 * preset)
    : preset;
  const travelS = Math.max(0, remainingM || 0) / (effSpeedKmh / 3.6);
  return travelS + remainingWaitAndDelayS(instrs, along);
}

/** P2: Suppress GPS marker/heading jitter while moored/stationary (speed < 1 km/h and drift < 3.5 m). */
export function filterStationaryJitter(prev, fix, { minSpeedKmh = 1.0, minMoveM = 3.5 } = {}) {
  if (!prev || !fix || fix.simulated || !prev.lonlat || !fix.lonlat) return fix;
  const dist = haversine(prev.lonlat, fix.lonlat);
  const slow = fix.speedKmh != null && Number.isFinite(fix.speedKmh) && fix.speedKmh < minSpeedKmh;
  if (slow && dist < minMoveM) {
    return { ...fix, lonlat: prev.lonlat, heading: prev.heading ?? fix.heading, stationary: true };
  }
  return fix;
}
