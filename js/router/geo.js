// Geometry helpers, ported 1:1 from pipeline/router/model.py. Points are [lon, lat].

import { pySum } from "./pyfmt.js";

export const R_EARTH_M = 6371008.8;
const DEG = Math.PI / 180.0;
const RAD2DEG = 180.0 / Math.PI;

export function haversineM(lon1, lat1, lon2, lat2) {
  const p1 = lat1 * DEG, p2 = lat2 * DEG;
  const dp = p2 - p1;
  const dl = (lon2 - lon1) * DEG;
  const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * R_EARTH_M * Math.asin(Math.min(1.0, Math.sqrt(a)));
}

/** Initial great-circle bearing 0..360 (0 = north, 90 = east). */
export function bearingDeg(lon1, lat1, lon2, lat2) {
  const p1 = lat1 * DEG, p2 = lat2 * DEG;
  const dl = (lon2 - lon1) * DEG;
  const x = Math.sin(dl) * Math.cos(p2);
  const y = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return (Math.atan2(x, y) * RAD2DEG + 360.0) % 360.0;
}

/** Cumulative planar (equirectangular) lengths in metres along a polyline. */
function planarCum(pts) {
  if (!pts.length) return [];
  const lat0 = pySum(pts.map((p) => p[1])) / pts.length;
  const kx = DEG * R_EARTH_M * Math.cos(lat0 * DEG);
  const ky = DEG * R_EARTH_M;
  const cum = [0.0];
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    cum.push(cum[cum.length - 1] + Math.hypot((b[0] - a[0]) * kx, (b[1] - a[1]) * ky));
  }
  return cum;
}

/** Point at fraction 0..1 of the (planar) length of a polyline. */
export function pointAtFrac(pts, frac) {
  if (pts.length === 1) return pts[0];
  const cum = planarCum(pts);
  const total = cum[cum.length - 1];
  if (total <= 0) return pts[0];
  const s = Math.max(0.0, Math.min(1.0, frac)) * total;
  for (let i = 0; i < pts.length - 1; i++) {
    if (cum[i + 1] >= s) {
      const seg = cum[i + 1] - cum[i];
      const t = seg <= 0 ? 0.0 : (s - cum[i]) / seg;
      return [pts[i][0] + t * (pts[i + 1][0] - pts[i][0]), pts[i][1] + t * (pts[i + 1][1] - pts[i][1])];
    }
  }
  return pts[pts.length - 1];
}

/** Sub-polyline between fractions f0 < f1 of the planar length. */
export function sliceByFrac(pts, f0, f1) {
  if (pts.length < 2) return pts.slice();
  const cum = planarCum(pts);
  const total = cum[cum.length - 1] || 1.0;
  const s0 = f0 * total, s1 = f1 * total;
  const out = [pointAtFrac(pts, f0)];
  for (let i = 1; i < pts.length - 1; i++) {
    if (s0 < cum[i] && cum[i] < s1) out.push(pts[i]);
  }
  out.push(pointAtFrac(pts, f1));
  return out;
}

/** Project a point onto a polyline: [distance_m, frac (planar), [plon, plat]]. */
export function projectToPolyline(pts, lon, lat) {
  const kx = DEG * R_EARTH_M * Math.cos(lat * DEG);
  const ky = DEG * R_EARTH_M;
  const px = lon * kx, py = lat * ky;
  let bestD = Infinity, bestS = 0.0, bestP = pts[0];
  let cum = 0.0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    const ax = a[0] * kx, ay = a[1] * ky, bx = b[0] * kx, by = b[1] * ky;
    const dx = bx - ax, dy = by - ay;
    const l2 = dx * dx + dy * dy;
    const t = l2 === 0 ? 0.0 : Math.max(0.0, Math.min(1.0, ((px - ax) * dx + (py - ay) * dy) / l2));
    const qx = ax + t * dx, qy = ay + t * dy;
    const d = Math.hypot(px - qx, py - qy);
    const seg = Math.sqrt(l2);
    if (d < bestD) {
      bestD = d;
      bestS = cum + t * seg;
      bestP = [qx / kx, qy / ky];
    }
    cum += seg;
  }
  if (pts.length === 1) return [haversineM(lon, lat, pts[0][0], pts[0][1]), 0.0, pts[0]];
  const total = cum || 1.0;
  return [bestD, bestS / total, bestP];
}

/** Bearing of a polyline near one end, looking `lookM` metres inwards. */
export function bearingAlong(pts, fromStart, lookM = 80.0) {
  const seq = fromStart ? pts : pts.slice().reverse();
  const a = seq[0];
  let acc = 0.0;
  let b = seq[seq.length - 1];
  for (let i = 1; i < seq.length; i++) {
    const p = seq[i - 1], q = seq[i];
    acc += haversineM(p[0], p[1], q[0], q[1]);
    if (acc >= lookM) {
      b = q;
      break;
    }
  }
  if (fromStart) return bearingDeg(a[0], a[1], b[0], b[1]);
  return bearingDeg(b[0], b[1], a[0], a[1]);
}

/** Signed turn angle in (-180, 180]; positive = right (clockwise). */
export function turnAngle(bearingIn, bearingOut) {
  const a = ((bearingOut - bearingIn + 540.0) % 360.0) - 180.0;
  return a === -180.0 ? 180.0 : a;
}
