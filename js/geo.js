// Pure geometry helpers (no DOM). Coordinates are [lon, lat]; distances in metres.

const R = 6371008.8;
const toRad = (d) => (d * Math.PI) / 180;
const toDeg = (r) => (r * 180) / Math.PI;

export function haversine(a, b) {
  const dLat = toRad(b[1] - a[1]);
  const dLon = toRad(b[0] - a[0]);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a[1])) * Math.cos(toRad(b[1])) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

/** Initial bearing a -> b in degrees [0, 360). */
export function bearing(a, b) {
  const y = Math.sin(toRad(b[0] - a[0])) * Math.cos(toRad(b[1]));
  const x =
    Math.cos(toRad(a[1])) * Math.sin(toRad(b[1])) -
    Math.sin(toRad(a[1])) * Math.cos(toRad(b[1])) * Math.cos(toRad(b[0] - a[0]));
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

/**
 * Project p onto segment a-b using a local equirectangular plane (accurate to
 * well under 1 m for segments of a few km at delta latitudes).
 * Returns {t (0..1), dist (m), point [lon,lat]}.
 */
export function projectOnSegment(p, a, b) {
  const kx = Math.cos(toRad(p[1])) * (Math.PI / 180) * R;
  const ky = (Math.PI / 180) * R;
  const ax = (a[0] - p[0]) * kx, ay = (a[1] - p[1]) * ky;
  const bx = (b[0] - p[0]) * kx, by = (b[1] - p[1]) * ky;
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 > 0 ? -(ax * dx + ay * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  const qx = ax + t * dx, qy = ay + t * dy;
  return {
    t,
    dist: Math.hypot(qx, qy),
    point: [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])],
  };
}

/** Precompute cumulative distances along a polyline. */
export function buildLine(coords) {
  const cum = [0];
  for (let i = 1; i < coords.length; i++) cum.push(cum[i - 1] + haversine(coords[i - 1], coords[i]));
  return { coords, cum, total: cum[cum.length - 1] || 0 };
}

/**
 * Locate p on the line. Optional window [minAlong, maxAlong] restricts the
 * candidate segments (used to keep progress monotonic on looping routes).
 * Returns {along, dist, seg, point}.
 */
export function locateOnLine(line, p, opts = {}) {
  const { coords, cum } = line;
  const minAlong = opts.minAlong ?? -Infinity;
  const maxAlong = opts.maxAlong ?? Infinity;
  let best = null;
  if (coords.length === 1) {
    return { along: 0, dist: haversine(p, coords[0]), seg: 0, point: coords[0] };
  }
  for (let i = 0; i < coords.length - 1; i++) {
    if (cum[i + 1] < minAlong || cum[i] > maxAlong) continue;
    const r = projectOnSegment(p, coords[i], coords[i + 1]);
    if (!best || r.dist < best.dist) {
      best = { along: cum[i] + r.t * (cum[i + 1] - cum[i]), dist: r.dist, seg: i, point: r.point };
    }
  }
  if (!best) return locateOnLine(line, p); // window excluded everything
  return best;
}

/** Distance (m) from p to the polyline. */
export function distanceToLine(line, p) {
  return locateOnLine(line, p).dist;
}

/** Point and heading at a given distance along the line. */
export function pointAlong(line, along) {
  const { coords, cum, total } = line;
  if (coords.length === 0) return null;
  if (coords.length === 1 || along <= 0) {
    return { point: coords[0], bearing: coords.length > 1 ? bearing(coords[0], coords[1]) : 0, seg: 0 };
  }
  if (along >= total) {
    const n = coords.length;
    return { point: coords[n - 1], bearing: bearing(coords[n - 2], coords[n - 1]), seg: n - 2 };
  }
  // binary search for the segment
  let lo = 0, hi = cum.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (cum[mid] <= along) lo = mid; else hi = mid;
  }
  const segLen = cum[hi] - cum[lo];
  const t = segLen > 0 ? (along - cum[lo]) / segLen : 0;
  const a = coords[lo], b = coords[hi];
  return { point: [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])], bearing: bearing(a, b), seg: lo };
}

/** Coordinates of the line between two along-distances (for drawing the travelled part). */
export function sliceLine(line, from, to) {
  const { coords, cum } = line;
  const out = [];
  const a = pointAlong(line, from), b = pointAlong(line, to);
  if (!a || !b) return out;
  out.push(a.point);
  for (let i = 0; i < coords.length; i++) if (cum[i] > from && cum[i] < to) out.push(coords[i]);
  out.push(b.point);
  return out;
}

export function bboxOf(coords) {
  let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
  for (const [x, y] of coords) {
    if (x < w) w = x; if (x > e) e = x;
    if (y < s) s = y; if (y > n) n = y;
  }
  return [w, s, e, n];
}
