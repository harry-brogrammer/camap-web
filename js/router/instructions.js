// Vietnamese junction-based instructions (port of pipeline/router/instructions.py).
// Wording rules: never "an toàn"; clearances are always "ước tính" with their confidence label;
// numbers use a decimal comma (3,2 m); times are local (+07:00).

import { bearingAlong, turnAngle } from "./geo.js";
import { fixed, fmtDuration, hhmm, pyRound } from "./pyfmt.js";

const GENERIC_WORDS = new Set(["sông", "kênh", "kinh", "rạch", "vàm", "ngọn", "mương", "xẻo", "lạch", "cửa", "luồng",
  "ngã", "hói", "tắc", "cù", "lao"]);
const PREFIX_BY_WATERWAY = { river: "sông", canal: "kênh", stream: "rạch", tidal_channel: "rạch", ditch: "mương", drain: "mương" };
const UNNAMED_BY_WATERWAY = { river: "nhánh sông không tên", canal: "kênh không tên", connector: "đoạn nối" };

export const CONF_LABEL = {
  verified: "đã xác minh",
  official: "theo số liệu công bố",
  estimated: "ước tính theo cấp, chưa xác minh",
  default: "giá trị mặc định thận trọng, chưa xác minh",
  unverified: "chưa xác minh",
};
export const LOW_CONF = new Set(["estimated", "default", "unverified"]);

export const GATE_STATE_LABEL = {
  open: "đang mở",
  closed_lock_operating: "đang đóng, âu thuyền vận hành",
  closed_no_passage: "đóng, không cho qua",
  unknown: "chưa rõ trạng thái",
};

const HIGHWAY_LABEL = {};
for (const k of ["motorway", "trunk", "primary", "secondary", "tertiary"]) HIGHWAY_LABEL[k] = "đường lớn";
for (const k of ["residential", "unclassified", "service", "living_street", "road"]) HIGHWAY_LABEL[k] = "đường dân sinh";
for (const k of ["path", "footway", "track", "cycleway", "pedestrian", "steps", "bridleway"]) HIGHWAY_LABEL[k] = "cầu đi bộ";

/** num(3.25) -> '3,2' (Python f"{x:.1f}" with a decimal comma). */
export function num(x, nd = 1) {
  return fixed(x, nd).replace(".", ",");
}

export function fmtDist(m) {
  if (m < 975) return `${Math.max(50, pyRound(m / 50.0) * 50)} m`;
  if (m < 10000) return `${num(m / 1000.0)} km`;
  return `${pyRound(m / 1000.0)} km`;
}

const PY_WS = /[\s\u001c-\u001f\u0085]+/u;

export function waterwayLabel(name, waterway) {
  name = (name || "").trim().normalize("NFC");
  if (!name) return UNNAMED_BY_WATERWAY[(waterway || "").toLowerCase()] || "rạch không tên";
  const first = name.split(PY_WS)[0];
  if (GENERIC_WORDS.has(first.toLowerCase())) return first.toLowerCase() + name.slice(first.length);
  return `${PREFIX_BY_WATERWAY[(waterway || "").toLowerCase()] || "kênh"} ${name}`;
}

export function junctionWord(deg) {
  return { 3: "ngã ba", 4: "ngã tư", 5: "ngã năm", 6: "ngã sáu", 7: "ngã bảy" }[deg] || (deg > 7 ? "nút giao" : "");
}

export function maneuver(angle) {
  const a = Math.abs(angle);
  const side = angle > 0 ? "phải" : "trái";
  if (a < 20) return "đi thẳng";
  if (a < 50) return `chếch ${side}`;
  if (a < 140) return `rẽ ${side}`;
  return `quay ngoặt ${side}`;
}

export function cardinal(b) {
  const names = ["bắc", "đông bắc", "đông", "đông nam", "nam", "tây nam", "tây", "tây bắc"];
  return names[Math.floor(((b % 360) + 22.5) / 45) % 8];
}

export function bridgeTitle(b) {
  const n = (b.name || "").trim();
  if (n) return n.toLowerCase().startsWith("cầu") ? n : `Cầu ${n}`;
  const hl = HIGHWAY_LABEL[(b.highway || "").toLowerCase()];
  return hl ? `Cầu không tên (${hl})` : "Cầu không tên";
}

export function gateTitle(g) {
  const n = (g.name || g.gate_id).trim();
  const l = n.toLowerCase();
  return l.startsWith("cống") || l.startsWith("âu") ? n : `Cống ${n}`;
}

function upperFirst(s) {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

/** Group traversals into legs (router/instructions.py build_legs). */
export function buildLegs(net, steps, geomOf, fromNodeOf) {
  const legs = [];
  let cum = 0.0;
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    const e = s.edge;
    const label = waterwayLabel(e.name, e.waterway);
    const g = geomOf(s);
    if (i === 0) {
      legs.push({ label, start_m: 0.0, length_m: 0.0, first: i, straight_junctions: 0,
        bearing: bearingAlong(g, true, 300.0), junction: null });
    } else {
      const prev = steps[i - 1];
      const node = fromNodeOf(s);
      const deg = net.degree(node);
      const ang = turnAngle(bearingAlong(geomOf(prev), false), bearingAlong(g, true));
      const same = label === legs[legs.length - 1].label;
      if ((same && Math.abs(ang) < 45) || (same && deg <= 2)) {
        if (deg >= 3) legs[legs.length - 1].straight_junctions += 1;
      } else {
        legs.push({ label, start_m: cum, length_m: 0.0, first: i, straight_junctions: 0,
          bearing: bearingAlong(g, true, 300.0),
          junction: { node, deg, angle: ang, in_label: legs[legs.length - 1].label, lon: g[0][0], lat: g[0][1], t: s.t_start } });
      }
    }
    legs[legs.length - 1].length_m += e.length_m;
    cum += e.length_m;
  }
  return legs;
}

export function legTexts(legs, t0) {
  const out = [];
  for (const leg of legs) {
    let follow = (leg.straight_junctions ? "Đi thẳng theo" : "Đi theo") + ` ${leg.label} ${fmtDist(leg.length_m)}`;
    if (leg.straight_junctions) follow += ` (qua ${leg.straight_junctions} ngã rẽ, giữ hướng)`;
    follow += ".";
    const j = leg.junction;
    let text;
    if (j === null) {
      text = `Xuất phát lúc ${hhmm(t0)}, hướng ${cardinal(leg.bearing)}. ${follow}`;
    } else {
      const jw = junctionWord(j.deg);
      const mv = maneuver(j.angle);
      if (!jw) text = `Tiếp tục vào ${leg.label}. ${follow}`;
      else if (j.in_label === leg.label) text = `Tại ${jw}, ${mv} theo ${leg.label}. ${follow}`;
      else text = `Tại ${jw} ${j.in_label}, ${mv} vào ${leg.label}. ${follow}`;
      text = upperFirst(text);
    }
    out.push(text);
  }
  return out;
}

export function bridgeText(item, t0) {
  const conf = item.confidence;
  let s = `${item.title}: tĩnh không ước tính ${num(item.clearance_now_m)} m lúc ${hhmm(item.t, t0)} ` +
    `(${CONF_LABEL[conf] || "chưa xác minh"}`;
  if (item.level_minus_h5_m === null || item.level_minus_h5_m === undefined) s += ", giả định mực nước bằng H5";
  s += `); tàu cần ${num(item.required_m)} m, dư ${num(item.headroom_m)} m.`;
  if (LOW_CONF.has(conf) || item.headroom_m < 1.0) s += " Tự quan sát trước khi qua.";
  return s;
}

/** Texts say "có thể" below this (instructions.py), as isGuessedGate in ../format.js does on the cards. */
export const GATE_SAID_AS_GUESS_BELOW = 0.5;
const EARLIER_IF_OPEN = "Có thể tới sớm hơn nếu âu mở đêm.";

/** Warning of a route whose arrival time waits for a gate with a lock that is only guessed shut. */
export function openingWaitText(item, t0) {
  return `Giờ tới đã tính chờ ${item.title} mở lúc ${hhmm(item.opens_t, t0)}. ${EARLIER_IF_OPEN}`;
}

export function gateText(item, t0) {
  let label = GATE_STATE_LABEL[item.state] || "chưa rõ trạng thái";
  if (item.confidence !== null && item.confidence !== undefined && item.confidence < GATE_SAID_AS_GUESS_BELOW) {
    if (item.state === "open") return `${item.title}: có thể đang mở lúc ${hhmm(item.t, t0)}. Gọi hỏi trước khi tới.`;
    if (item.state === "closed_no_passage") {
      let s = `${item.title}: có thể đóng lúc ${hhmm(item.t, t0)}`;
      const waits = item.opens_t !== null && item.opens_t !== undefined;
      if (waits) s += `, tính chờ tới ${hhmm(item.opens_t, t0)}`;
      const lockS = waits ? item.delay_s - (item.opens_t - item.t) : item.delay_s;
      // else the gate stands open then, or it has no lock
      if (lockS >= 30.0) s += `${waits ? " rồi" : ", tính"} qua âu khoảng ${fmtDuration(lockS)}`;
      return `${s}. ${waits ? EARLIER_IF_OPEN + " " : ""}Gọi hỏi trước khi tới.`;
    }
    if (item.state === "closed_lock_operating") label = "có thể đóng, âu thuyền vận hành";
  }
  let s = `${item.title}: ${label} lúc ${hhmm(item.t, t0)}`;
  if (item.state === "closed_lock_operating") s += `, qua âu khoảng ${fmtDuration(item.delay_s)}`;
  s += ".";
  if (item.state === "unknown") s += " Hỏi đơn vị vận hành trước khi tới.";
  else if (item.confidence !== null && item.confidence !== undefined && item.confidence < 0.8) {
    s += ` (Suy ra từ quy tắc, độ tin cậy ${num(item.confidence)}.)`;
  }
  return s;
}

export function waitText(item, t0) {
  const where = item.where ? `tại ${item.where}` : "tại đây";
  const why = item.reason || "";
  const low = why.toLowerCase();
  let purpose;
  if (low.startsWith("cầu")) purpose = "chờ nước ròng để qua " + why.split(":")[0];
  else if (low.startsWith("cống") || low.startsWith("âu")) purpose = "chờ " + why.split(" đóng")[0].split(":")[0] + " mở";
  else purpose = "chờ điều kiện qua được";
  const s = `Dừng ${where} khoảng ${fmtDuration(item.wait_s)} (từ ${hhmm(item.t, t0)} ` +
    `đến ${hhmm(item.t + item.wait_s, t0)}), ${purpose}.`;
  return upperFirst(s);
}
