// Field reports: "Qua được / Không qua được / Tuyến sai" on the bridge/gate card and at the end of the
// route card. Two taps: pick one, then "Gửi" under a line that says exactly what is sent. A report goes
// into a queue on this device first and leaves it only when the server confirms it, so "Đã gửi" is never
// shown for a report that is still here. The user's GPS position is never part of a report.
import { loadRaw, save, loadVessel } from "./store.js";
import { isStatic, onServerStatus } from "./api.js";
import { esc, numVi } from "./format.js";
import { itemPoint } from "./nav.js";
import { haversine, pointAlong } from "./geo.js";

const QUEUE_KEY = "reportQueue";
export const MAX_QUEUE = 100;
const NOTE_MAX = 200;
const RETRY_MS = 120_000;
const POST_TIMEOUT_MS = 15_000;
const ROUTE_POINTS = 20;
// A route often starts at the user's own position: never send its first and last stretch.
const ROUTE_TRIM_M = 1000;

const KINDS = [["passable", "Qua được"], ["not_passable", "Không qua được"], ["wrong_route", "Tuyến sai"]];
const KIND_VI = Object.fromEntries(KINDS);

// ------------------------------------------------------------------------------------------
// what is sent

function newId() {
  if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16)); // plain http on a LAN has no randomUUID
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

function vesselNumbers(v) {
  const out = {};
  for (const k of ["air_draft_m", "draft_m", "beam_m"]) {
    if (v && v[k] != null && Number.isFinite(+v[k])) out[k] = +v[k];
  }
  return out;
}

/** Points that identify a route without its ends; for "no route", the bridges/gates that block it. */
export function routeReportPoints(model) {
  const r = (model && model.result) || {};
  const round = (p) => [+p[0].toFixed(3), +p[1].toFixed(3)]; // ~100 m
  const line = model && model.line;
  if (r.ok && line?.total > 0) {
    const span = line.total - 2 * ROUTE_TRIM_M;
    if (span < 500) return [round(pointAlong(line, line.total / 2).point)];
    return Array.from({ length: ROUTE_POINTS }, (_, i) =>
      round(pointAlong(line, ROUTE_TRIM_M + (span * i) / (ROUTE_POINTS - 1)).point));
  }
  return (r.blocks_on_shortest_route || []).map(itemPoint).filter(Boolean).slice(0, ROUTE_POINTS).map(round);
}

export function buildReport(target, kind, note = "", now = new Date()) {
  const vn = new Date(now.getTime() + 7 * 3600 * 1000).toISOString().slice(0, 16);
  const rep = {
    report_id: newId(), kind, target: target.target, points: target.points, vessel: target.vessel || {}, at: vn + "+07:00",
  };
  if (target.target_id) rep.target_id = String(target.target_id);
  const n = String(note || "").trim().slice(0, NOTE_MAX);
  if (n) rep.note = n;
  return rep;
}

/** The line shown before sending. It must cover every field of buildReport()
 *  (except the random report_id, which only prevents duplicates). */
export function disclosure(target, kind) {
  const v = target.vessel || {};
  const boat = [
    v.air_draft_m != null ? `cao ${numVi(v.air_draft_m, 1)} m` : null,
    v.beam_m != null ? `rộng ${numVi(v.beam_m, 1)} m` : null,
    v.draft_m != null ? `mớn ${numVi(v.draft_m, 1)} m` : null,
  ].filter(Boolean).join(", ");
  return `Sẽ gửi: “${KIND_VI[kind]}”, ${target.what}${boat ? `, ghe ${boat}` : ""}, giờ báo và ghi chú (nếu có). ` +
    "Không gửi vị trí GPS, tên hay số điện thoại của bạn.";
}

// ------------------------------------------------------------------------------------------
// queue on this device

const readQueue = () => { const q = loadRaw(QUEUE_KEY, []); return Array.isArray(q) ? q : []; };
export const pendingReports = () => readQueue().length;
const inQueue = (id) => readQueue().some((r) => r.report_id === id);

function enqueue(rep) {
  const q = readQueue();
  if (q.length >= MAX_QUEUE) return false;
  save(QUEUE_KEY, [...q, rep]);
  return inQueue(rep.report_id); // save() hides quota errors
}
const dequeue = (id) => save(QUEUE_KEY, readQueue().filter((r) => r.report_id !== id));

/** Where reports go, or null for a static build without a caMap server. */
export function reportUrl() {
  const cfg = globalThis.window?.CAMAP_CONFIG || {};
  if (cfg.mode === "static") {
    const base = String(cfg.apiBase || "").replace(/\/$/, "");
    return base ? base + "/api/report" : null;
  }
  return isStatic() ? null : "api/report";
}

/** -> {status: "sent" | "rejected" | "queued", message?, stop?}. "sent" only on the server's own confirmation. */
async function post(url, rep) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), POST_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(rep),
      signal: ctl.signal, cache: "no-store", credentials: "omit",
    });
    const data = await res.json().catch(() => null);
    if (res.ok && data && data.ok === true && data.report_id === rep.report_id) return { status: "sent" };
    if ((res.status === 400 || res.status === 413) && data && data.error) return { status: "rejected", message: data.error };
    // a 500 may concern this report only; anything else (429, 503, 404, a Wi-Fi login page) stops the round
    return { status: "queued", stop: res.status !== 500 };
  } catch {
    return { status: "queued", stop: true };
  } finally {
    clearTimeout(timer);
  }
}

let inFlight = null;
/** Send what is waiting, oldest first. Resolves to Map(report_id -> outcome) of this round. */
export function flushReports() {
  if (!inFlight) inFlight = drain().finally(() => { inFlight = null; });
  return inFlight;
}

async function drain() {
  const seen = new Map();
  const url = reportUrl();
  if (!url || globalThis.navigator?.onLine === false) return seen;
  for (;;) {
    const rep = readQueue().find((r) => !seen.has(r.report_id));
    if (!rep) return seen;
    const out = await post(url, rep);
    seen.set(rep.report_id, out);
    if (out.status !== "queued") dequeue(rep.report_id);
    if (out.stop) return seen;
  }
}

/** Queue and try to send one report. -> "sent" | "queued" | "no-server" | "rejected" | "failed" (+ message) */
export async function submitReport(rep) {
  const url = reportUrl();
  if (!enqueue(rep)) {
    const out = url ? await post(url, rep) : { status: "queued" };
    return out.status === "queued" ? { status: "failed" } : out;
  }
  if (!url) return { status: "no-server" };
  return (await flushReports()).get(rep.report_id) || { status: "queued" };
}

export function resultText({ status, message } = {}) {
  switch (status) {
    case "sent": return "Đã gửi, cảm ơn bạn. Cảnh báo trên bản đồ không tự đổi theo báo cáo.";
    case "queued": return "Chưa gửi được, đã lưu trong máy. Có mạng app sẽ tự gửi.";
    case "no-server": return "Đã lưu trong máy, chưa gửi: bản này chưa nối máy chủ caMap.";
    case "rejected": return `Máy chủ không nhận báo cáo này. ${message || ""}`.trim();
    default: return "Chưa gửi và chưa lưu được báo cáo. Thử lại sau.";
  }
}

// ------------------------------------------------------------------------------------------
// buttons

const targets = new Map(); // data-fb id -> target
let nextKey = 1;
let lastRoute = null;      // route model on screen (ids and vessel for the cards of its bridges)

export function feedbackHtml(target) {
  const key = String(nextKey++);
  targets.set(key, target);
  if (targets.size > 20) targets.delete(targets.keys().next().value);
  const n = pendingReports();
  return `<div class="fb" data-fb="${key}">
    <p class="fb-q">Đã tới tận nơi? Báo thực tế</p>
    <div class="fb-row chips">${KINDS.map(([k, t]) => `<button class="chip" type="button" data-fb-kind="${k}" aria-pressed="false">${t}</button>`).join("")}</div>
    <div class="fb-ask" hidden></div>
    <p class="fb-msg muted" role="status">${n ? `${n} báo cáo đang chờ gửi trong máy.` : ""}</p></div>`;
}

/** Block for the end of the route card ("" when there is nothing to locate). */
export function routeFeedbackHtml(model) {
  lastRoute = model;
  const points = routeReportPoints(model);
  if (!points.length) return "";
  const ok = !!model.result.ok;
  return feedbackHtml({
    target: "route", points, vessel: vesselNumbers(model.result.vessel),
    what: ok ? "vài điểm dọc tuyến (bỏ khúc đầu và khúc cuối)" : "vị trí các cầu, cống bị vướng",
  });
}

const CARD_LAYERS = {
  "app-route-bridges": "bridge", "app-route-gates": "gate", "app-blocks": "block", "app-gates-live": "gate", bridge: "bridge", gate: "gate",
};
/** The label of a mark stands for its dot. */
const cardLayer = (id) => id.replace(/^(app-(?:route|blocks).*)-label$/, "$1");
const TAPPABLE = [...Object.keys(CARD_LAYERS), "app-route-bridges-label", "app-route-gates-label", "app-blocks-label"];

/** Report target for a clicked bridge/gate feature at `ll`. */
export function featureTarget(f, ll, route = lastRoute) {
  const P = f.properties || {};
  const r = (route && route.result) || {};
  const layer = cardLayer(f.layer.id);
  const list = { "app-route-bridges": r.bridges, "app-route-gates": r.gates, "app-blocks": r.blocks_on_shortest_route }[layer];
  let item = list ? list[P.idx] : P;
  const at = list && itemPoint(item);
  if (list && (!at || haversine(at, ll) > 200)) item = null; // not the route we know: send the place only
  const gate = item && CARD_LAYERS[layer] === "block" ? item.kind === "gate" : CARD_LAYERS[layer] === "gate";
  const id = item && (gate ? item.gate_id : item.osm_way_id || item.bridge_id);
  return {
    target: gate ? "gate" : "bridge", target_id: id ? String(id) : null, points: [at && item ? at : ll],
    vessel: vesselNumbers(list && item ? r.vessel : loadVessel()),
    what: gate ? "mã và vị trí cống này" : "mã và vị trí cầu này",
  };
}

let wiredMap = null;
/** Add the buttons to the bridge/gate card that a tap on the map just opened. */
export function attachMapFeedback(map) {
  if (!map || wiredMap === map) return;
  wiredMap = map;
  // mapview.js registered its own click handler first, so its popup is already there
  map.on("click", (e) => {
    const card = [...map.getContainer().querySelectorAll(".maplibregl-popup-content")].pop();
    const pick = card && card.querySelector("[data-pick]");
    if (!pick || card.querySelector("[data-fb]")) return;
    const { x, y } = e.point;
    const f = map.queryRenderedFeatures([[x - 8, y - 8], [x + 8, y + 8]], { layers: TAPPABLE.filter((id) => map.getLayer(id)) })
      .find((q) => q.geometry?.type === "Point" && q.geometry.coordinates.join(",") === pick.dataset.ll);
    if (!f) return;
    card.classList.add("has-fb");
    card.insertAdjacentHTML("beforeend", feedbackHtml(featureTarget(f, f.geometry.coordinates)));
  });
}

/** The card or panel grew: scroll to its end. js/mapview.js keeps the card itself on the map. */
function keepInView(scroller) {
  if (scroller) scroller.scrollTop = scroller.scrollHeight;
}

/** Delegated click handler: first tap shows what will be sent, second tap sends it. */
export function onClick(e) {
  const box = e.target?.closest?.("[data-fb]");
  const target = box && targets.get(box.dataset.fb);
  if (!target) return;
  const ask = box.querySelector(".fb-ask");
  const msg = box.querySelector(".fb-msg");
  const kindBtn = e.target.closest("[data-fb-kind]");
  if (kindBtn) {
    box.dataset.kind = kindBtn.dataset.fbKind;
    const note = ask.querySelector("input")?.value || "";
    box.querySelectorAll("[data-fb-kind]").forEach((b) => b.setAttribute("aria-pressed", String(b === kindBtn)));
    ask.innerHTML = `<p class="muted">${esc(disclosure(target, box.dataset.kind))}</p>
      <input type="text" maxlength="${NOTE_MAX}" autocomplete="off" aria-label="Ghi chú" placeholder="Ghi chú, ví dụ: nước lớn, đụng mui" value="${esc(note)}">
      <button class="btn" type="button" data-fb-send>Gửi</button>`;
    ask.hidden = false;
    msg.textContent = "";
    keepInView(box.closest(".has-fb, #panel-scroll"));
    return;
  }
  if (e.target.closest("[data-fb-send]")) {
    const rep = buildReport(target, box.dataset.kind, ask.querySelector("input")?.value);
    targets.delete(box.dataset.fb); // one report per card: no double sending
    ask.hidden = true;
    box.querySelector(".fb-row").hidden = true;
    msg.textContent = "Đang gửi…";
    submitReport(rep).then((res) => { msg.textContent = resultText(res); });
  }
}

if (typeof document !== "undefined" && typeof document.addEventListener === "function" && typeof window !== "undefined") {
  document.addEventListener("click", onClick);
  window.addEventListener?.("online", () => flushReports());
  onServerStatus((ok) => { if (ok) flushReports(); });
  setTimeout(flushReports, 8000);
  setInterval(flushReports, RETRY_MS);
}
