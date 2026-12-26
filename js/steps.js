// Short, plain-language step texts (Miền Tây wording) built from the router's structured
// instruction fields, plus the maneuver-icon mapping and step grouping used by the step list,
// the navigation banner and the voice prompts. Pure logic, no DOM. Falls back to the router's
// own text whenever a field we need is missing.
//
// Router fields used (pipeline/router/instructions.py, webapp/js/router/output.js):
//   depart/maneuver: text, waterway, length_m, turn_deg (+ = right), time
//   bridge: title, name, headroom_m, confidence, time
//   gate:   title, name, state, delay_s, opens_at, time
//   wait:   wait_s, reason, where, time
//   arrive: text, time

import { numVi, fmtDistance, fmtDuration, firstSentence, headroomClass, isLowConfidence, isGuessedGate, gateTone, gateOpensHhmm, EARLIER_IF_OPEN } from "./format.js";

/** Maneuver icon keys (see icons.js). */
export const ICONS = [
  "depart", "straight", "slight-left", "slight-right", "left", "right", "uturn-left", "uturn-right",
  "enter-canal", "exit-river", "bridge", "gate", "lock", "wait", "arrive",
];

export const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);
const lowerFirst = (s) => (s ? s[0].toLowerCase() + s.slice(1) : s);
const isRiver = (label) => /^sông\b/i.test(String(label || "").trim());

/** Turn class from the router's turn angle (same thresholds as instructions.maneuver()). */
export function turnClass(deg) {
  if (deg == null || Number.isNaN(+deg)) return null;
  const a = Math.abs(+deg);
  const side = +deg > 0 ? "right" : "left";
  if (a < 20) return { kind: "straight", side: null };
  if (a < 50) return { kind: "slight", side };
  if (a < 140) return { kind: "turn", side };
  return { kind: "sharp", side };
}

/**
 * Junction info parsed from the router text of a maneuver:
 * "Tại ngã ba sông Sài Gòn, rẽ phải vào kênh Tẻ. Đi theo kênh Tẻ 4,0 km."
 *   -> { junction: "ngã ba", inLabel: "sông Sài Gòn", prep: "vào", keep: 0 }
 * "Tiếp tục vào kênh X. …" -> { junction: null, cont: true }
 */
export function parseManeuverText(text) {
  const t = String(text || "");
  const out = { junction: null, inLabel: null, prep: null, cont: false, keep: 0, heading: null };
  const keep = /\(qua (\d+) ngã rẽ, giữ hướng\)/.exec(t);
  if (keep) out.keep = +keep[1];
  const hd = /hướng ([a-zà-ỹ ]+?)\./i.exec(t);
  if (hd) out.heading = hd[1];
  if (/^Tiếp tục vào /.test(t)) { out.cont = true; return out; }
  const m = /^Tại (ngã \S+|nút giao)(?: ([^,]+))?, (?:đi thẳng|chếch \S+|rẽ \S+|quay ngoặt \S+) (vào|theo) /.exec(t);
  if (m) {
    out.junction = m[1];
    out.inLabel = m[2] || null;
    out.prep = m[3];
  }
  return out;
}

/** "Cầu Tân Thuận 2 (2 cầu song song)" -> "cầu Tân Thuận 2"; unnamed -> "cầu không tên". */
export function bridgeName(it) {
  let t = String(it.title || it.name || "").trim();
  if (!t || /^Cầu không tên/i.test(t)) return "cầu không tên";
  t = t.replace(/\s*\([^)]*\)\s*$/, "");
  if (!/^cầu\b/i.test(t)) t = "cầu " + t;
  return lowerFirst(t);
}

/** The whole name, for lists: "cầu Quang Trung (4 cầu song song)", "cầu không tên (đường dân sinh)". */
export function bridgeFullName(it) {
  const note = /\s*(\([^)]*\))\s*$/.exec(String(it.title || it.name || ""));
  return bridgeName(it) + (note ? ` ${note[1]}` : "");
}

/** "Cống ngăn triều Tân Thuận" -> "cống Tân Thuận"; "Âu X" -> "âu X". */
export function gateName(it) {
  let t = String(it.title || it.name || "").trim();
  if (!t) return "cống";
  t = t.replace(/^Cống ngăn (?:triều|mặn|lũ)\s+/i, "Cống ");
  if (!/^(cống|âu)\b/i.test(t)) t = "cống " + t;
  return lowerFirst(t);
}

/** Rounded to the unsafe side: 3,46 m of room is 3,4 m, 1,23 m too little is 1,3 m. */
const unsafe = (h, perMetre) => (h >= 0 ? Math.floor(h * perMetre + 1e-6) : Math.ceil(-h * perMetre - 1e-6)) / perMetre;

/** Headroom as people say it: "3 m" for ≥ 3 m, one decimal ("1,5 m") from 1 m, centimetres below. Never rounded up. */
export function headroomText(h) {
  if (h == null || Number.isNaN(+h)) return null;
  const v = Math.abs(+h);
  if (v >= 3) return `${unsafe(+h, 1)} m`;
  if (unsafe(+h, 100) >= 1) return `${numVi(unsafe(+h, 10), 1)} m`;
  if (v < 0.05) return "chưa tới 5 cm";
  return `${Math.round(unsafe(+h, 100) * 100)} cm`;
}

/** Headroom as every label, card and warning shows it, one decimal: "3,4 m". Speech says "3 m". */
export function headroomShown(h) {
  if (h == null || Number.isNaN(+h) || unsafe(+h, 100) < 1) return headroomText(h);
  return `${numVi(unsafe(+h, 10), 1).replace(/,0$/, "")} m`;
}

/** What to know about the room under a bridge: "dư 3,4 m", "chỉ dư 40 cm, chạy chậm", "có thể không qua được, chưa ai đo". */
export function bridgeStatus(b) {
  const m = headroomShown(b.headroom_m);
  if (m == null) return "chưa có số đo";
  switch (headroomClass(b.headroom_m, b.confidence)) {
    case "ok": return `dư ${m}`;
    case "ok-est": return `dư khoảng ${m}`;
    case "tight": return `chỉ dư ${m}, chạy chậm`;
    case "tight-est": return `có thể sát, khoảng ${m}, phải tự ngó`;
    case "block": return "không qua được";
    default: return "có thể không qua được, chưa ai đo";
  }
}

/** The same for a gate, after its name: "có thể đóng, hỏi trước". */
function gateStatus(g) {
  const guess = isGuessedGate(g);
  switch (g.state) {
    case "open": return guess ? "có thể đang mở, hỏi trước" : "đang mở";
    case "closed_lock_operating": return `${guess ? "có thể đóng, " : ""}qua âu${g.delay_s ? ` ${inWords(approx(g.delay_s))}` : ""}`;
    case "closed_no_passage": return guess ? `có thể đóng${g.opens_at ? ` tới ${gateOpensHhmm(g)}` : ""}, hỏi trước` : "đang đóng";
    default: return "chưa rõ đóng/mở, hỏi trước";
  }
}

/**
 * After "Sau đó" the icon says what is coming. A bridge or gate with nothing to worry about is down to its name;
 * anything tight, guessed or unknown keeps its warning: "cầu Hưng Lợi, chỉ dư 30 cm, chạy chậm".
 */
export function thenText(it) {
  if (it.title != null || it.name != null) {
    if (it.kind === "bridge") return stepTone(it) === "ok" ? bridgeName(it) : `${bridgeName(it)}, ${bridgeStatus(it)}`;
    if (it.kind === "gate") return stepTone(it) === "ok" ? gateName(it) : `${gateName(it)}, ${gateStatus(it)}`;
  }
  return lowerFirst(inWords(it.short || shortText(it)).replace(/ – /g, ", "));
}

/** On a screen an estimate is said in words: "~3 m" -> "khoảng 3 m". */
export const inWords = (text) => String(text || "").replace(/~/g, "khoảng ");

const approx = (s) => (s ? `~${fmtDuration(s / 60)}` : "");

function isStraightManeuver(it) {
  if (it.kind !== "maneuver") return false;
  const p = parseManeuverText(it.text);
  if (p.cont) return true;
  const tc = turnClass(it.turn_deg);
  return !!tc && tc.kind === "straight";
}

/** Icon key for one instruction. */
export function stepIcon(it) {
  if (!it) return "straight";
  switch (it.kind) {
    case "depart": return "depart";
    case "arrive": return "arrive";
    case "bridge": return "bridge";
    case "wait": return "wait";
    case "gate": return it.state === "closed_lock_operating" ? "lock" : "gate";
    case "maneuver": {
      const p = parseManeuverText(it.text);
      const tc = turnClass(it.turn_deg);
      if (p.cont || !tc || tc.kind === "straight") {
        if (!it.waterway) return "straight";
        if (p.inLabel && p.inLabel === it.waterway) return "straight";
        if (isRiver(it.waterway) && !isRiver(p.inLabel)) return "exit-river";
        if (!isRiver(it.waterway)) return "enter-canal";
        return "straight";
      }
      if (tc.kind === "slight") return `slight-${tc.side}`;
      if (tc.kind === "sharp") return `uturn-${tc.side}`;
      return tc.side;
    }
    default: return "straight";
  }
}

/** Colour tone: ok | tight | block (or -est when guessed) | wait | unknown | info. */
export function stepTone(it) {
  if (!it) return "info";
  if (it.kind === "bridge") {
    return headroomClass(it.headroom_m, it.confidence);
  }
  if (it.kind === "gate") {
    return gateTone(it);
  }
  if (it.kind === "wait") return "wait";
  if (it.kind === "arrive") return "arrive";
  return "info";
}

/** Preposition for entering a waterway: "ra" (out to a big river) or "vô" (into a canal). */
function prepFor(it, p) {
  if (p.prep === "theo" || (p.inLabel && p.inLabel === it.waterway)) return "theo";
  if (isRiver(it.waterway) && p.inLabel && !isRiver(p.inLabel)) return "ra";
  return "vô";
}

/**
 * One short line for an instruction, e.g. "Quẹo phải vô kênh Tẻ", "Qua cầu Quang Trung – dư 3 m",
 * "Chờ cống Tân Thuận mở ~30 phút". Never includes the leg distance (shown separately), except for
 * depart when opts.withDistance is set (voice). opts.exact: headroom with one decimal, as the rest of the screen shows it.
 */
export function shortText(it, opts = {}) {
  if (!it) return "";
  const fallback = () => firstSentence(it.text || "").replace(/\.$/, "");
  switch (it.kind) {
    case "depart": {
      if (!it.waterway) return fallback();
      const straight = /Đi thẳng theo/.test(it.text || "");
      const d = opts.withDistance && it.length_m ? ` ${fmtDistance(it.length_m, opts.units)}` : "";
      return `Chạy ${straight ? "thẳng" : "theo"} ${it.waterway}${d}`;
    }
    case "maneuver": {
      if (!it.waterway || it.turn_deg == null) return fallback();
      const p = parseManeuverText(it.text);
      const tc = turnClass(it.turn_deg);
      const prep = prepFor(it, p);
      if (p.cont || tc.kind === "straight") return `Chạy thẳng ${prep === "theo" ? "theo" : prep} ${it.waterway}`;
      const side = tc.side === "right" ? "phải" : "trái";
      const verb = tc.kind === "slight" ? "Chếch" : tc.kind === "sharp" ? "Quẹo gắt" : "Quẹo";
      return `${verb} ${side} ${prep} ${it.waterway}`;
    }
    case "bridge": {
      if (it.title == null && it.name == null) return fallback();
      const name = bridgeName(it);
      const h = it.headroom_m, gap = (opts.exact ? headroomShown : headroomText)(h);
      if (h == null || Number.isNaN(+h)) return `Qua ${name}`;
      const est = it.confidence != null && isLowConfidence(it.confidence);
      if (+h < 0) return est ? `${cap(name)} – có thể không qua được, chưa ai đo` : `${cap(name)} – không qua được`;
      if (+h < 1) {
        return est
          ? `Chạy chậm – qua ${name}, có thể sát (~${gap}), phải tự ngó`
          : `Chạy chậm – qua ${name}, chỉ dư ${gap}`;
      }
      return est
        ? `Qua ${name} – đoán hở ~${gap}, chưa ai đo`
        : `Qua ${name} – dư ${gap}`;
    }
    case "gate": {
      if (it.title == null && it.name == null) return fallback();
      const name = gateName(it);
      if (isGuessedGate(it)) {
        if (it.state === "open") return `Qua ${name} – có thể đang mở, hỏi trước`;
        if (it.state === "closed_no_passage") {
          return `${cap(name)} có thể đóng${it.opens_at ? ` tới ${gateOpensHhmm(it)}` : ""}, hỏi trước`;
        }
        return `${cap(name)} có thể đóng, qua âu${it.delay_s ? " " + approx(it.delay_s) : ""}`;
      }
      switch (it.state) {
        case "open": return `Qua ${name} – đang mở`;
        case "closed_lock_operating": return `Qua âu ${name.replace(/^âu /, "")}${it.delay_s ? " " + approx(it.delay_s) : ""}`;
        case "closed_no_passage": return `${cap(name)} đang đóng`;
        default: return `${cap(name)} – chưa rõ đóng/mở, hỏi trước`;
      }
    }
    case "wait": {
      if (!it.wait_s) return fallback();
      const dur = approx(it.wait_s);
      const r = String(it.reason || "").trim();
      if (/^cầu\b/i.test(r)) return `Chờ nước ròng qua ${bridgeName({ title: r.split(":")[0] })} ${dur}`;
      if (/^(cống|âu)\b/i.test(r)) return `Chờ ${gateName({ title: r.split(/ đóng|:/)[0] })} mở ${dur}`;
      return `Chờ ${dur}`;
    }
    case "arrive": return "Tới nơi";
    default: return fallback();
  }
}

/** Router text of an item for the step detail; it states a guessed gate as a fact, so that one is replaced. */
export function detailText(it) {
  if (it.kind !== "gate" || !isGuessedGate(it)) return it.text || "";
  const at = (/T(\d{2}:\d{2})/.exec(it.time || "") || [])[1];
  const waits = it.opens_at ? ` Đã tính chờ tới ${gateOpensHhmm(it)}. ${EARLIER_IF_OPEN}.` : "";
  return `${at ? `Tới lúc ${at}. ` : ""}Chỉ là ước đoán, chưa ai xác nhận.${waits}`;
}

/** Small secondary line: where / why (no distances). */
export function stepMeta(it, opts = {}) {
  if (!it) return "";
  const hhmm = (iso) => (/T(\d{2}:\d{2})/.exec(iso || "") || [])[1] || "";
  switch (it.kind) {
    case "depart": {
      const p = parseManeuverText(it.text);
      return [`Xuất phát ${hhmm(it.time)}`.trim(), p.heading ? `hướng ${p.heading}` : null].filter(Boolean).join(" · ");
    }
    case "maneuver": {
      const p = parseManeuverText(it.text);
      const where = p.junction ? cap(`${p.junction}${p.inLabel ? " " + p.inLabel : ""}`) : null;
      return [where, p.keep ? `giữ hướng qua ${p.keep} ngã rẽ` : null].filter(Boolean).join(" · ");
    }
    case "bridge": {
      const parts = [];
      if (isLowConfidence(it.confidence)) parts.push("số ước tính – tự quan sát");
      if (it.time) parts.push(`qua lúc ${hhmm(it.time)}`);
      return parts.join(" · ");
    }
    case "gate": return it.time ? `tới lúc ${hhmm(it.time)}` : "";
    case "wait": {
      const end = it.time && it.wait_s ? new Date(Date.parse(it.time) + it.wait_s * 1000) : null;
      const endS = end && !Number.isNaN(+end) ? vnHHMM(end) : "";
      return [it.where ? `tại ${it.where}` : null, it.time ? `${hhmm(it.time)}${endS ? "–" + endS : ""}` : null].filter(Boolean).join(" · ");
    }
    case "arrive": return it.time ? `lúc ${hhmm(it.time)}` : "";
    default: return opts.fallback || "";
  }
}

function vnHHMM(d) {
  const v = new Date(d.getTime() + 7 * 3600 * 1000);
  return `${String(v.getUTCHours()).padStart(2, "0")}:${String(v.getUTCMinutes()).padStart(2, "0")}`;
}

/** Voice wording for a stage ("far" | "near" | "now"); includes "ước tính" for low-confidence bridges. */
export function voiceText(it, stage, distWords) {
  let base = shortText(it).replace(/ – /g, ", ").replace(/~/g, "khoảng ").replace(/→/g, ", rồi");
  if (it.kind === "bridge" && isLowConfidence(it.confidence) && !/ước tính/i.test(base)) {
    base = `${base}, số ước tính`;
  }
  if (it.kind === "arrive") return stage === "now" ? "Đã tới nơi." : `Còn ${distWords} là tới nơi.`;
  if (stage === "now") return `${base}.`;
  return `Còn ${distWords}, ${lowerFirst(base)}.`;
}

/** Add `short`, `icon`, `tone` to every instruction (in place) and return the list. */
export function annotateSteps(instrs) {
  for (const it of instrs || []) {
    it.short = shortText(it);
    it.icon = stepIcon(it);
    it.tone = stepTone(it);
  }
  return instrs;
}

/**
 * Group instructions for the step list. Directions (depart, maneuver, wait, arrive) are rows;
 * bridges and gates become thin sub-rows of the row before them; a run of consecutive
 * "chạy thẳng" maneuvers (and a depart followed by them) is merged into one row.
 * Returns [{ lead, idxs, kind, icon, short, meta, distM, time, tone, labels, subs: [{ idx, icon, short, meta, tone }] }].
 */
export function groupSteps(instrs, opts = {}) {
  const groups = [];
  let cur = null;
  const units = opts.units;
  const newGroup = (it, i) => ({
    lead: i, idxs: [i], kind: it.kind, icon: stepIcon(it), short: shortText(it), meta: stepMeta(it),
    distM: it.length_m != null ? +it.length_m : null, time: it.time || null, tone: stepTone(it),
    labels: it.waterway ? [it.waterway] : [], straightRun: it.kind === "depart" || isStraightManeuver(it), subs: [],
  });
  (instrs || []).forEach((it, i) => {
    if (it.kind === "bridge" || it.kind === "gate") {
      if (!cur) { cur = { lead: i, idxs: [], kind: "none", subs: [], labels: [] }; groups.push(cur); }
      cur.subs.push({ idx: i, icon: stepIcon(it), short: shortText(it), meta: stepMeta(it), tone: stepTone(it),
        lowconf: it.kind === "bridge" && isLowConfidence(it.confidence) });
      return;
    }
    if (cur && cur.straightRun && isStraightManeuver(it) && cur.kind !== "none") {
      cur.idxs.push(i);
      if (it.waterway && cur.labels[cur.labels.length - 1] !== it.waterway) cur.labels.push(it.waterway);
      if (it.length_m != null) cur.distM = (cur.distM || 0) + +it.length_m;
      cur.baseShort = cur.baseShort || cur.short;
      cur.short = `${cur.baseShort} → ${chainLabels(cur.labels.slice(1))}`;
      if (cur.kind === "depart") cur.short = cur.short.replace(/^Chạy theo /, "Chạy thẳng ");
      else cur.icon = "straight";
      cur.merged = true;
      return;
    }
    cur = newGroup(it, i);
    groups.push(cur);
  });
  for (const g of groups) {
    g.dist = g.distM != null && g.kind !== "arrive" ? fmtDistance(g.distM, units) : "";
    delete g.straightRun;
    delete g.baseShort;
  }
  return groups;
}

function chainLabels(labels) {
  if (labels.length <= 2) return labels.join(" → ");
  return `… → ${labels[labels.length - 1]}`;
}
