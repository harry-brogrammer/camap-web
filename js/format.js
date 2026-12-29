// Pure formatting helpers (Vietnamese). No DOM.

/** Fold Vietnamese text for accent-insensitive matching: "Cái Răng" -> "cai rang". */
export function foldVi(s) {
  return String(s ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/** Number with Vietnamese decimal comma. */
export function numVi(x, digits = 1) {
  if (x == null || Number.isNaN(+x)) return "–";
  return (+x).toFixed(digits).replace(".", ",");
}

const NM = 1852;

/** Distance for display. units: "metric" (m/km) or "nautical" (hải lý). */
export function fmtDistance(m, units = "metric") {
  if (m == null || Number.isNaN(+m)) return "–";
  m = Math.max(0, +m);
  if (units === "nautical") {
    const nm = m / NM;
    return nm < 10 ? `${numVi(nm, 1)} hải lý` : `${Math.round(nm)} hải lý`;
  }
  if (m < 1000) {
    const r = m < 100 ? Math.round(m / 5) * 5 : Math.round(m / 10) * 10;
    return `${r} m`;
  }
  const km = m / 1000;
  return km < 10 ? `${numVi(km, 1)} km` : `${Math.round(km)} km`;
}

/** Spoken distance: "500 mét", "1,2 ki lô mét". */
export function speakDistance(m, units = "metric") {
  if (units === "nautical") return `${numVi(m / NM, 1)} hải lý`;
  if (m < 1000) return `${Math.round(m / 10) * 10} mét`;
  return `${numVi(m / 1000, 1)} ki lô mét`;
}

export function fmtSpeed(kmh, units = "metric") {
  if (kmh == null) return "–";
  return units === "nautical" ? `${numVi(kmh / 1.852, 1)} hải lý/giờ` : `${numVi(kmh, 0)} km/giờ`;
}

/** Minutes -> "13 giờ 15 phút" / "45 phút" / "0 phút". */
export function fmtDuration(min) {
  if (min == null || Number.isNaN(+min)) return "–";
  const total = Math.round(+min);
  const h = Math.floor(total / 60);
  const m = total % 60;
  if (h === 0) return `${m} phút`;
  if (m === 0) return `${h} giờ`;
  return `${h} giờ ${m} phút`;
}

const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/;

/**
 * Clock time from an ISO string that already carries +07:00 (router output):
 * "19:15", or "02:00 ngày 17/12" when the date differs from refIso's date.
 */
/** 795 -> "13g 15p", where there is no room for the words (the boat tabs). */
export const fmtShort = (min) => fmtDuration(min).replace(" giờ", "g").replace(" phút", "p");

export function fmtClock(iso, refIso) {
  const m = ISO_RE.exec(iso || "");
  if (!m) return "–";
  const hhmm = `${m[4]}:${m[5]}`;
  const r = ISO_RE.exec(refIso || "");
  if (r && (r[1] !== m[1] || r[2] !== m[2] || r[3] !== m[3])) return `${hhmm} ngày ${+m[3]}/${+m[2]}`;
  return hhmm;
}

/** Date -> "YYYY-MM-DDTHH:MM" wall time in Vietnam (UTC+7), for <input type=datetime-local>. */
export function toVnInputValue(date = new Date()) {
  const d = new Date(date.getTime() + 7 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}T${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

/** "2026-12-16T06:00" (VN wall time) -> "2026-12-16T06:00+07:00". Accepts full ISO unchanged. */
export function inputToIso(v) {
  if (!v) return null;
  if (/[+-]\d{2}:\d{2}$|Z$/.test(v)) return v;
  return v.slice(0, 16) + "+07:00";
}

/** ISO with offset -> value for datetime-local in VN time. */
export function isoToVnInput(iso) {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  return toVnInputValue(new Date(t));
}

/** Bridge headroom class (6-cell matrix: headroom x confidence):
 *  Published or verified (official/verified/omitted): ok (>=1m, green), tight (0..1m, yellow), block (<0, red).
 *  Guessed (default/estimated/unverified): ok-est (>=1m, neutral grey), tight-est (0..1m, yellow), block-est (<0, orange).
 */
export function headroomClass(h, confidence = null) {
  if (h == null || Number.isNaN(+h)) return "unknown";
  const est = confidence != null && isLowConfidence(confidence);
  if (+h < 0) return est ? "block-est" : "block";
  if (+h < 1) return est ? "tight-est" : "tight";
  return est ? "ok-est" : "ok";
}

/**
 * The status colour of a tone: "ok", "warn", "danger", or "" for no colour at all. A guess is never green
 * (nobody measured it) and never red (it may well be passable); the words next to it say which it is.
 */
const TONE_STATUS = {
  ok: "ok", "ok-est": "", tight: "warn", "tight-est": "warn", wait: "warn", block: "danger", "block-est": "warn", unknown: "",
};
export const TONES = Object.keys(TONE_STATUS);
export const toneStatus = (tone) => TONE_STATUS[tone] || "";
/** The icon that goes with a status, for those who cannot tell the colours apart. */
export const STATUS_ICON = { ok: "check", warn: "warn", danger: "close", "": "info" };

const LOW_CONF = new Set(["estimated", "default", "unverified", "unknown", ""]);
export function isLowConfidence(conf) {
  return LOW_CONF.has(String(conf ?? "").toLowerCase());
}

export const CONFIDENCE_VI = {
  verified: "đã kiểm chứng",
  official: "theo số công bố",
  estimated: "ước tính",
  default: "đoán theo loại cầu",
  unverified: "chưa kiểm chứng",
};

export const GATE_STATE = {
  open: { text: "Đang mở", status: "ok" },
  closed_lock_operating: { text: "Đóng, qua âu thuyền", status: "warn" },
  closed_no_passage: { text: "Đóng, không qua được", status: "danger" },
  unknown: { text: "Chưa rõ đóng hay mở", status: "" },
};

/** Same states when nobody reported them: never say a gate is open or closed as a fact. */
const GATE_STATE_GUESS = {
  open: { text: "Có thể đang mở", status: "" },
  closed_lock_operating: { text: "Có thể đóng, qua âu thuyền", status: "warn" },
  closed_no_passage: { text: "Có thể đóng, hỏi trước", status: "warn" },
};

/**
 * True when the gate state is only a guess: from the season (`basis`, sent by /api/gates) or, where there
 * is no basis (routes, gates_timeline.json), with a confidence below 0.5 (season guesses are 0.2–0.45).
 */
export function isGuessedGate(g) {
  if (!g || !GATE_STATE_GUESS[g.state] || g.basis === "notice") return false;
  return g.basis === "season_prior" || (g.confidence != null && +g.confidence < 0.5);
}

/** Shown with an arrival time that waits for a gate with a lock (`opens_at`) which is only guessed shut. */
export const EARLIER_IF_OPEN = "Có thể tới sớm hơn nếu âu mở đêm";

/** "05:30" from `opens_at` of a gate on a route. */
export function gateOpensHhmm(g) {
  return (/T(\d{2}:\d{2})/.exec((g && g.opens_at) || "") || [])[1] || "";
}

/** Text and status colour for a gate ({ state, confidence, basis }) or a bare state name. */
export function gateState(gate) {
  const g = gate && typeof gate === "object" ? gate : { state: gate };
  return (isGuessedGate(g) ? GATE_STATE_GUESS : GATE_STATE)[g.state] || GATE_STATE.unknown;
}

/** Tone of a gate state: ok | ok-est | wait | block | block-est | unknown. */
export function gateTone(g) {
  const guess = isGuessedGate(g);
  switch (g && g.state) {
    case "open": return guess ? "ok-est" : "ok";
    case "closed_lock_operating": return "wait";
    case "closed_no_passage": return guess ? "block-est" : "block";
    default: return "unknown";
  }
}

/** Escape text for innerHTML. */
export function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

/** First sentence of an instruction (for voice). */
export function firstSentence(text) {
  const t = String(text || "").trim();
  const i = t.search(/\.\s/);
  return i > 0 ? t.slice(0, i + 1) : t;
}

/** P2: Parse Vietnamese decimal strings like "2,5" or "2.5" -> 2.5 (NaN if invalid). */
export function parseDecimalVi(raw) {
  const s = String(raw ?? "").trim().replace(/\s+/g, "").replace(",", ".");
  if (!s || !/^-?\d+(?:\.\d+)?$/.test(s)) return NaN;
  return Number(s);
}

/** Time of an ISO date, with or without the hour (Vietnam time unless it says otherwise). NaN for anything else: "12/11/2026" would be read as December. */
export function issuedMs(iso) {
  const [, day, hour = "T00:00", zone = "+07:00"] = /^(\d{4}-\d{2}-\d{2})(?:(T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(Z|[+-]\d{2}:\d{2})?)?$/.exec(String(iso ?? "").trim()) || [];
  // 31 February would roll over to March
  return day && new Date(day).getUTCDate() === +day.slice(8) ? Date.parse(day + hour + zone) : NaN;
}

/**
 * P2: Age metadata for KTTV bulletins (salinity/levels). Stale when >= 7 days old.
 * No date, one that cannot be read, or one still to come: nobody can tell that the figures are new, so not `known`, and stale.
 */
export function issuedAgeInfo(iso, nowMs = Date.now(), staleDays = 7) {
  const t = issuedMs(iso);
  if (!Number.isFinite(t) || t - nowMs > 86400000) return { known: false, days: null, stale: true, label: "không rõ ngày phát hành" };
  const days = Math.max(0, Math.floor((nowMs - t) / 86400000));
  const stale = days >= staleDays;
  const label = days === 0 ? "hôm nay" : stale ? `cách đây ${days} ngày (có thể đã cũ)` : `cách đây ${days} ngày`;
  return { known: true, days, stale, label };
}

// ------------------------------------------------------------------------------------------
// whose figures these are: the same words on every screen, and on du-lieu.html

/** The router's own disclaimer (output.py), in plainer words. */
export const DISCLAIMER = "Độ hở cầu, con nước, cống đóng hay mở là số caMap ước tính, không phải dự báo hay thông báo chính thức. "
  + "Luôn tự nhìn trước khi qua cầu, cống và làm theo báo hiệu, hướng dẫn của cơ quan quản lý đường thủy.";
export const INDEPENDENT = "caMap là app độc lập, không đại diện cho cơ quan nhà nước nào.";
export const KTTV_TITLE = "Số liệu trích từ bản tin KTTV";
export const KTTV_SUB = "caMap chỉ trích lại, không phải số caMap tính";
/** Opens beside the app, so that the trip on the screen is still there afterwards (the page closes itself, see du-lieu.html). */
export const sourcesLink = (text = "Số liệu này từ đâu?") => `<a class="src" href="du-lieu.html" target="_blank" rel="opener">${text}</a>`;

/** P2: Translate common raw English browser/network error strings into clear Vietnamese. */
/** The end of the trip a refusal is about: "from", "to", or null when it is about something else (the time, the boat). */
export function endInError(msg) {
  const text = String(msg ?? "");
  if (/hai mạng sông/i.test(text)) return "from"; // the start is the user's own position, often inland
  const m = /điểm (đi|đến)/i.exec(text);
  if (!m || !/ngoài vùng|không tìm thấy sông|trùng nhau/i.test(text)) return null;
  return /trùng nhau/i.test(text) || m[1].toLowerCase() === "đến" ? "to" : "from";
}

/** The device or the browser cannot draw the map at all (MapLibre's own error text). */
export const isNoWebgl = (err) => /webgl|requestedattributes|context\s*creation/i.test(String((err && err.message) || err || ""));

export function friendlyErrorVi(err, fallback = "Có lỗi, hãy thử lại.") {
  const msg = String(err && typeof err === "object" ? (err.message || "") : (err ?? "")).trim();
  if (!msg) return fallback;
  if (/failed to fetch|networkerror|load failed|network request failed/i.test(msg)) {
    return "Không kết nối được mạng hoặc máy chủ. Kiểm tra sóng 4G rồi thử lại.";
  }
  if (/abort|timed?\s*out|timeout/i.test(msg)) {
    return "Chờ lâu mà chưa thấy trả lời. Hãy thử lại.";
  }
  if (/quotaexceeded|storage.*full/i.test(msg)) {
    return "Bộ nhớ máy gần đầy, không lưu thêm được. Xóa bớt bản đồ cũ rồi thử lại.";
  }
  if (/permission|denied|notallowed/i.test(msg)) {
    return "Trình duyệt chưa cho quyền này. Xem lại phần quyền trong cài đặt trình duyệt.";
  }
  if (isNoWebgl(msg)) {
    return "Máy hoặc trình duyệt không vẽ được bản đồ (WebGL). Thử tải lại trang hoặc dùng trình duyệt khác.";
  }
  if (/hai mạng sông/i.test(msg)) return "Hai điểm này nằm trên hai khúc sông không thông nhau. Chọn điểm khác, gần sông lớn hơn.";
  const dry = /không tìm thấy sông.*?(\d+) m quanh (điểm đi|điểm đến)/i.exec(msg);
  if (dry) return `Trong vòng ${Math.round(dry[1] / 1000)} km quanh ${dry[2]} không có sông, kênh nào. Chọn điểm khác gần sông hơn.`;
  // If message is raw JSON or looks like a raw JS exception, use fallback
  if (/^\s*[\[{]/.test(msg) || /^(TypeError|RangeError|SyntaxError|ReferenceError|DOMException|Error):/i.test(msg)) {
    return fallback;
  }
  return msg;
}
