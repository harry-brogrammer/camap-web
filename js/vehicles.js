// The boats as tabs on the route card (as the travel modes of Google Maps) and the words for "this boat
// cannot go". Same rules and wording as RefusalText.kt of the Android app.
import { esc, numVi, fmtClock, fmtDistance, fmtDuration, fmtShort, isLowConfidence } from "./format.js";
import { itemPoint } from "./nav.js";
import { haversine } from "./geo.js";
import { uiSvg } from "./icons.js";
import { noticeHtml, skeleton } from "./parts.js";
import { inWords } from "./steps.js";

export const OWN_BOAT_NAME = "Ghe của tôi";
export const NO_WAY = "Chưa tìm được đường cho ghe này";
const NO_NAME_CANAL = "Kênh không tên";
const MAX_BLOCKERS = 3;

// ------------------------------------------------------------------------------------------
// why a boat cannot go

const CANAL_RE = /bề rộng ~(\d+) m < 2 × bề rộng tàu \(([\d,]+) m\)/;
const LOCK_RE = /âu rộng ([\d,]+) m < bề rộng tàu ([\d,]+) m/;
const KIND_WORD_RE = /^(Cầu|Cống|Âu|Kênh|Kinh|Sông|Rạch) /;
const num = (s) => (s == null ? null : +String(s).replace(",", "."));

/** An item of blocks_on_shortest_route (replay() in pipeline/router/search.py). `time`: when the boat gets there. */
const blocker = (b) => ({ ...readBlock(b), id: b.gate_id || b.osm_way_id || b.edge_id || b.reason, time: b.time || null });

function readBlock(b) {
  const reason = b.reason || "";
  const head = reason.includes(": ") ? reason.slice(0, reason.indexOf(": ")) : "";
  if (b.kind === "bridge") {
    return {
      kind: "bridge", title: head || b.name || "Cầu không tên", have: b.clearance_now_m ?? null, need: b.required_m ?? null,
      guessed: isLowConfidence(b.confidence), point: itemPoint(b),
    };
  }
  if (b.kind === "width") {
    const m = CANAL_RE.exec(reason) || [];
    return { kind: "canal", title: b.name || NO_NAME_CANAL, have: num(m[1]), need: num(m[2]), guessed: false, point: itemPoint(b) };
  }
  const m = LOCK_RE.exec(reason);
  return {
    kind: m ? "lock" : "gate", title: (head || reason).replace(/ đóng$/, "") || b.name || "Cống",
    have: num(m && m[1]), need: num(m && m[2]), guessed: false, point: itemPoint(b),
  };
}

/** Twins of one bridge stand closer together than this; further apart, the same name is another bridge. */
const SAME_PLACE_M = 30;

/** Many bridges have no name, and many share one: a place is told by where it is, never by its name alone. */
function samePlace(a, b) {
  if (a.kind !== b.kind || a.title !== b.title) return false;
  if (a.point && b.point) return haversine(a.point, b.point) < SAME_PLACE_M;
  if (a.kind === "canal" && a.title !== NO_NAME_CANAL) return a.have === b.have; // one narrow canal, cut in pieces
  return a.id === b.id;
}

/** Distinct places, the surest and worst first: a measured bridge says more than a guessed one. */
export function blockersOf(r) {
  const short = (b) => (b.have != null && b.need != null ? b.need - b.have : 0);
  const out = [];
  for (const b of ((r && r.blocks_on_shortest_route) || []).map(blocker).sort((a, c) => a.guessed - c.guessed || short(c) - short(a))) {
    if (!out.some((x) => samePlace(x, b))) out.push(b);
  }
  return out;
}

/** Another departure time would do: the boat is late or early, not too big. */
export const canLeaveLater = (r) => !!(r && !r.ok && r.earliest_departure?.found && r.earliest_departure.depart);

/** "hở 5,1 m, cần 6,5 m", rounded apart so that 2,46 m against 2,5 m never reads "hở 2,5 m, cần 2,5 m". */
function measures(b) {
  if (b.have == null || b.need == null) return "";
  const m = (x) => numVi(x, 1).replace(/,0$/, "");
  const have = m(Math.floor(b.have * 10 + 1e-6) / 10), need = m(Math.ceil(b.need * 10 - 1e-6) / 10);
  return `${b.kind === "bridge" ? "hở" : "rộng"} ${b.guessed || b.kind === "canal" ? "~" : ""}${have} m, cần ${need} m`;
}

/** "Cầu Hưng Lợi" -> "cầu Hưng Lợi"; a bare name keeps its capital. */
const inSentence = (t) => (KIND_WORD_RE.test(t) ? t[0].toLowerCase() + t.slice(1) : t);

/** Why the boat cannot go, in one line: read out after the name of its tab. */
export function refusalShort(r) {
  if (canLeaveLater(r)) return `Giờ này chưa qua được, sớm nhất ${fmtClock(r.earliest_departure.depart, r.departure)}`;
  const all = blockersOf(r);
  if (!all.length) return NO_WAY;
  const b = all[0], m = measures(b);
  const more = all.length > 1 ? ` và ${all.length - 1} chỗ khác` : "";
  if (b.kind === "gate") return `Vướng ${inSentence(b.title)} đang đóng${more}`;
  return `${b.guessed && m ? "Có thể vướng" : "Vướng"} ${inSentence(b.title)}${m ? ` (${m})` : ""}${more}`;
}

/** What is missing at one place: "Hở 5,1 m, cần 6,5 m". */
export function blockerDetail(b) {
  const m = inWords(measures(b));
  if (b.kind === "gate") return "Đang đóng";
  return m ? m[0].toUpperCase() + m.slice(1) + (b.guessed ? ", chưa ai đo" : "") : b.guessed ? "Chưa ai đo" : "";
}

/** The heading of the card of a boat that cannot go. */
export function refusalTitle(r) {
  const all = blockersOf(r);
  if (canLeaveLater(r)) return `Chưa đi được lúc ${fmtClock(r.departure)}`;
  if (!all.length) return "Không đi được tuyến này";
  return all.every((b) => b.guessed) ? "Có thể không qua được" : "Không qua được tuyến này";
}

/** One place in the way, a tap away on the map. Places of the same name are told apart by when the boat gets there. */
function blockerRow(b, all, r) {
  const twins = all.some((x) => x !== b && x.title === b.title);
  return noticeHtml({
    tone: b.guessed ? "warn" : "danger", icon: b.kind === "bridge" ? "bridge" : b.kind === "canal" ? "water" : "gate",
    title: b.title, sub: [blockerDetail(b), twins && b.time ? `tới đó lúc ${fmtClock(b.time, r.departure)}` : ""].filter(Boolean).join(", "), fly: b.point,
  });
}

/** The places that stop the boat, the worst first; the others are in moreBlockers(r). */
export function refusalHtml(r) {
  const all = blockersOf(r);
  if (!all.length) return "";
  const rows = all.slice(0, MAX_BLOCKERS).map((b) => `<li>${blockerRow(b, all, r)}</li>`);
  if (all.length > MAX_BLOCKERS) rows.push(`<li class="why-more muted">và ${all.length - MAX_BLOCKERS} chỗ khác</li>`);
  return `<ul class="why-list">${rows.join("")}</ul>`;
}

/** Every place in the way that refusalHtml(r) has no room for, one row each. */
export function moreBlockers(r) {
  const all = blockersOf(r);
  return all.slice(MAX_BLOCKERS).map((b) => blockerRow(b, all, r));
}

// ------------------------------------------------------------------------------------------
// the tabs

const DRAWN = new Set(["xuong", "tacrang", "ghe", "salan"]);

/**
 * One boat. v: { key, name, ill, air (m), result (router result or null), loading, error, selected }.
 * The tab has room for its drawing and the time in short ("13g 15p"), the screen reader hears the rest. A boat that cannot
 * make the trip keeps its tab ("—"): choosing it says why.
 */
function tabParts(v, units) {
  const r = v.result;
  const ok = !!(r && r.ok);
  const side = ok ? `<span>${esc(fmtShort(r.duration_min))}</span>` : !r && v.loading ? skeleton("40px") : "<span>—</span>";
  const says = v.error || (ok
    ? `${fmtDuration(r.duration_min)}, ${fmtDistance((r.distance_km || 0) * 1000, units)}, tới ${fmtClock(r.eta, r.departure)}`
    : r ? inWords(refusalShort(r)) : "đang tìm đường");
  return { label: `${v.name}, cao ${numVi(v.air, 1)} m, ${says}`, html: `${uiSvg(DRAWN.has(v.ill) ? v.ill : "boat")}${side}` };
}

export function vehicleListHtml(views, { units } = {}) {
  if (!views || !views.length) return "";
  return `<div id="veh-list" class="tabs" role="tablist" aria-label="Loại ghe">${views.map((v) => {
    const { label, html } = tabParts(v, units);
    return `<button class="tab" type="button" role="tab" data-veh="${esc(v.key)}" aria-selected="${!!v.selected}" tabindex="${v.selected ? 0 : -1}" aria-label="${esc(label)}">${html}</button>`;
  }).join("")}</div>`;
}

/** Update the tabs in place: the rest of the card (open steps, scroll position) is left alone. */
export function patchVehicleList(root, views, { units } = {}) {
  for (const v of views) {
    const tab = root.querySelector(`[data-veh="${v.key}"]`);
    if (!tab) continue;
    const { label, html } = tabParts(v, units);
    tab.setAttribute("aria-selected", String(!!v.selected));
    tab.setAttribute("tabindex", v.selected ? "0" : "-1");
    tab.setAttribute("aria-label", label);
    tab.innerHTML = html;
  }
}

/** Left and right between the tabs, as a tab list should. */
export function moveBetweenTabs(e) {
  const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
  const tab = step && e.target.closest?.('[role="tab"]');
  if (!tab) return;
  const tabs = [...tab.parentElement.querySelectorAll('[role="tab"]')];
  e.preventDefault();
  tabs[(tabs.indexOf(tab) + step + tabs.length) % tabs.length].click();
}
