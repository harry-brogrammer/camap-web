// Python-compatible number formatting, rounding, summation and time display.
// The router output must match the Python reference (router/*.py) to the character, so these mirror
// CPython: round() and f"{x:.nf}" are round-half-even on the exact binary value, sum() of floats is
// Neumaier-compensated (CPython >= 3.12), datetimes are shown in Vietnam time (+07:00).

const VN_OFFSET_S = 7 * 3600;

/** Is |x| * 10^nd exactly k + 1/2 (an exact decimal tie)? Exact BigInt arithmetic on the double's bits. */
function isExactTie(ax, nd) {
  const dv = new DataView(new ArrayBuffer(8));
  dv.setFloat64(0, ax);
  const hi = dv.getUint32(0), lo = dv.getUint32(4);
  const bexp = (hi >>> 20) & 0x7ff;
  let mant = (BigInt(hi & 0xfffff) << 32n) | BigInt(lo);
  let e;
  if (bexp === 0) e = -1074;
  else {
    mant |= 1n << 52n;
    e = bexp - 1075;
  }
  if (e >= 0) return false; // integer
  // x * 10^nd * 2 = mant * 10^nd * 2 / 2^-e must be an odd integer
  const num = mant * 10n ** BigInt(nd) * 2n;
  const den = 1n << BigInt(-e);
  return num % den === 0n && (num / den) % 2n === 1n;
}

/** f"{x:.{nd}f}" */
export function fixed(x, nd = 0) {
  if (!Number.isFinite(x)) return String(x);
  let s = x.toFixed(nd); // rounds the exact binary value; exact ties go away from zero
  const ax = Math.abs(x);
  const p = 10 ** nd;
  const y = ax * p;
  const fl = Math.floor(y);
  if (y - fl === 0.5 && isExactTie(ax, nd)) {
    // exact decimal tie: Python rounds half to even
    const even = fl % 2 === 0 ? fl : fl + 1;
    s = (x < 0 ? "-" : "") + (even / p).toFixed(nd);
  }
  return s;
}

/** round(x, nd) (nd = 0: round(x) -> integer) */
export function pyRound(x, nd = 0) {
  if (x === null || x === undefined) return x;
  return parseFloat(fixed(x, nd));
}

/** sum() of floats, as CPython >= 3.12 (Neumaier compensated). */
export function pySum(values) {
  let f = 0.0;
  let c = 0.0;
  let any = false;
  for (const x of values) {
    any = true;
    const t = f + x;
    if (Math.abs(f) >= Math.abs(x)) c += (f - t) + x;
    else c += (x - t) + f;
    f = t;
  }
  if (!any) return 0;
  if (c && Number.isFinite(c)) f += c;
  return f;
}

/** Python string comparison for sort keys (code point order; identical to UTF-16 order in the BMP). */
export function cmpStr(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function cmpNum(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

// ------------------------------------------------------------------ time

function pad2(n) {
  return n < 10 ? "0" + n : String(n);
}

/** Local (+07:00) broken-down time of POSIX seconds t, as datetime.fromtimestamp(t, VN_TZ) (µs rounding). */
function vnParts(t) {
  const us = Math.round(t * 1e6);
  const ms = Math.floor(us / 1000) + VN_OFFSET_S * 1000;
  const d = new Date(ms);
  return { y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, d: d.getUTCDate(), h: d.getUTCHours(), mi: d.getUTCMinutes() };
}

/** iso_vn(t): '2026-12-16T06:00+07:00' (seconds truncated). */
export function isoVn(t) {
  const p = vnParts(t);
  return `${p.y}-${pad2(p.mo)}-${pad2(p.d)}T${pad2(p.h)}:${pad2(p.mi)}+07:00`;
}

/** hhmm(t, ref): '14:20', or '14:20 ngày 17/12' if the local day differs from ref. */
export function hhmm(t, ref = null) {
  const p = vnParts(t);
  let s = `${pad2(p.h)}:${pad2(p.mi)}`;
  if (ref !== null && ref !== undefined) {
    const r = vnParts(ref);
    if (r.y !== p.y || r.mo !== p.mo || r.d !== p.d) s += ` ngày ${pad2(p.d)}/${pad2(p.mo)}`;
  }
  return s;
}

/** fmt_duration(seconds): '45 phút', '2 giờ', '1 giờ 50 phút'. */
export function fmtDuration(seconds) {
  const m = pyRound(seconds / 60.0);
  if (m < 60) return `${m} phút`;
  const h = Math.floor(m / 60);
  const mm = m - h * 60;
  return mm === 0 ? `${h} giờ` : `${h} giờ ${mm} phút`;
}

const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2})(?::?(\d{2})(?::?(\d{2})(?:[.,](\d{1,6}))?)?)?)?\s*(Z|[+-]\d{2}(?::?\d{2})?)?$/;

/**
 * parse_departure(s): ISO 8601; naive times are +07:00. Returns {t (POSIX s), offsetMin}.
 * Throws on malformed input.
 */
export function parseDeparture(s) {
  const m = ISO_RE.exec(String(s).trim());
  if (!m) throw new Error("bad datetime");
  const [, Y, Mo, D, H = "0", Mi = "0", S = "0", frac = "", tz] = m;
  let off = 7 * 60;
  if (tz) {
    if (tz === "Z") off = 0;
    else {
      const sign = tz[0] === "-" ? -1 : 1;
      const digits = tz.slice(1).replace(":", "");
      off = sign * (parseInt(digits.slice(0, 2), 10) * 60 + (digits.length > 2 ? parseInt(digits.slice(2, 4), 10) : 0));
    }
  }
  const y = +Y, mo = +Mo, d = +D, h = +H, mi = +Mi, sec = +S;
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || sec > 59) throw new Error("bad datetime");
  const ms = Date.UTC(y, mo - 1, d, h, mi, sec);
  const chk = new Date(ms);
  if (chk.getUTCDate() !== d) throw new Error("bad datetime");
  const us = frac ? parseInt((frac + "000000").slice(0, 6), 10) : 0;
  const t = ms / 1000 - off * 60 + us / 1e6;
  return { t, offsetMin: off };
}

/** datetime.isoformat(timespec="minutes") in the given UTC offset (minutes). */
export function isoMinutes(t, offsetMin) {
  const d = new Date(Math.floor(Math.round(t * 1e6) / 1000) + offsetMin * 60000);
  const sign = offsetMin < 0 ? "-" : "+";
  const a = Math.abs(offsetMin);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}T${pad2(d.getUTCHours())}:` +
    `${pad2(d.getUTCMinutes())}${sign}${pad2(Math.floor(a / 60))}:${pad2(a % 60)}`;
}

/** Python str.capitalize() for our short Vietnamese phrases. */
export function capitalize(s) {
  return s ? s.charAt(0).toUpperCase() + s.slice(1).toLowerCase() : s;
}
