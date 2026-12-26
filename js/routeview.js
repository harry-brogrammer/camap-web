// The route sheet. Folded it shows the chosen boat (title), the boats as tabs, the trip in a few short lines and
// the buttons; pulled up, what to know before leaving, then the steps, in one scroll. A boat that cannot make the
// trip gets the places in its way instead. A short safety sentence stands under the buttons at all times, the
// whole of it closes the list.
// Works for ok=true and ok=false router results.

import {
  esc, numVi, fmtDistance, fmtDuration, fmtClock, headroomClass, toneStatus, CONFIDENCE_VI,
  isGuessedGate, isLowConfidence, sourcesLink, gateOpensHhmm, DISCLAIMER, EARLIER_IF_OPEN,
} from "./format.js";
import { itemPoint } from "./nav.js";
import { bridgeFullName, bridgeName, bridgeStatus, detailText, gateName, groupSteps, headroomShown, inWords, shortText, stepIcon, stepMeta, stepTone } from "./steps.js";
import { maneuverSvg, uiSvg } from "./icons.js";
import { bySeverity, dotted, glued, noticeHtml, skeleton, splitSentence } from "./parts.js";
import { NO_WAY, blockersOf, canLeaveLater, moreBlockers, moveBetweenTabs, refusalHtml, refusalTitle, vehicleListHtml } from "./vehicles.js";
import { routeFeedbackHtml } from "./feedback.js";

/** Two lines on a phone; DISCLAIMER stands at the end of the sheet. */
const SHORT_DISCLAIMER = "Độ hở cầu, con nước, giờ cống chỉ là số ước tính. Luôn tự nhìn trước khi qua cầu, cống.";

/** "02:00 ngày 17/12" -> { time: "02:00", day: "ngày 17/12" } */
function clockParts(iso, ref) {
  const s = fmtClock(iso, ref);
  const m = /^(\d{2}:\d{2})(?: (ngày .+))?$/.exec(s);
  return m ? { time: m[1], day: m[2] || "" } : { time: s, day: "" };
}

const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);
const lowerFirst = (s) => (s ? s[0].toLowerCase() + s.slice(1) : s);
const hhmm = (iso) => (/T(\d{2}:\d{2})/.exec(iso || "") || [])[1] || "";

/**
 * ctx: { units, savedLabel, departLabel, toLabel, linkLabel, ownVesselLabel,
 *        vehicles (boats of vehicles.js), vehicleMore ("all": offer to compute every boat), vehicleName, air (m) of the chosen one,
 *        onFly(point), onSetDepart(iso), onOpenDepart(), onNavigate(simulate), onLongerWait(maxWaitMin), onSteps(),
 *        onSelectVehicle(key), onVessel(), onAllVessels(), onOwnVessel(), onEditTo(), onClose() }
 * linkLabel and ownVesselLabel are set only when the route uses the boat of a shared link instead of the user's own.
 */
export function renderResult(el, model, ctx) {
  if (!model) { el.innerHTML = ""; return; }
  const r = model.result || {};
  const parts = r.ok ? okSheet(r, model, ctx) : failSheet(r, ctx);
  el.innerHTML = `${parts.top}${parts.more}
    ${routeFeedbackHtml(model)}
    <p class="attrib">${DISCLAIMER} ${sourcesLink()}</p>
    <p class="attrib">Bản đồ ${esc(r.attribution || "© OpenStreetMap contributors (ODbL)")}</p>
    ${footHtml(parts.buttons)}`;
  bindCard(el, ctx);
}

/** The sheet while there is no route for the chosen boat yet: `body` stands where the trip will be. */
export function renderWaiting(el, ctx, body, buttons) {
  el.innerHTML = topHtml(ctx, body) + footHtml(buttons);
  bindCard(el, ctx);
}

/** Grey bars with the shape of the trip, so that the sheet keeps its height. */
export const waitingBody = (text) => `<div class="sum" role="status">
    <p class="sum-time t-title">${skeleton("96px")}</p>
    <div class="sum-facts"><p>${esc(text)}</p><p class="sk-lines">${skeleton("80%")}</p></div></div>`;

/** A button that cannot work yet keeps its place, and says why when tapped. */
export const idleButton = (icon, text, why, cls = "btn big") =>
  `<button class="${cls}" type="button" aria-disabled="true" data-why="${esc(why)}">${uiSvg(icon)}${esc(text)}</button>`;

function bindCard(el, ctx) {
  el.onkeydown = moveBetweenTabs;
  el.onclick = (e) => {
    const veh = e.target.closest("[data-veh]");
    if (veh) return ctx.onSelectVehicle && ctx.onSelectVehicle(veh.dataset.veh);
    const row = e.target.closest(".step-row");
    if (row) {
      const open = row.getAttribute("aria-expanded") !== "true";
      row.setAttribute("aria-expanded", String(open));
      row.closest(".step").querySelector(".step-detail").hidden = !open;
      return;
    }
    const fly = e.target.closest("[data-fly]");
    if (fly) return ctx.onFly(fly.dataset.fly.split(",").map(Number));
    const dep = e.target.closest("[data-depart]");
    if (dep) return ctx.onSetDepart(dep.dataset.depart);
    const lw = e.target.closest("[data-longer]");
    if (lw) return ctx.onLongerWait && ctx.onLongerWait(+lw.dataset.longer);
    const why = e.target.closest("[data-why]");
    if (why) return ctx.onWhy && ctx.onWhy(why.dataset.why);
    const navb = e.target.closest("[data-nav]");
    if (navb) return ctx.onNavigate(navb.dataset.nav === "sim");
    for (const [sel, act] of [
      ["[data-open-depart]", "onOpenDepart"], ["[data-vessel]", "onVessel"], ["[data-all-vessels]", "onAllVessels"],
      ["[data-own-vessel]", "onOwnVessel"], ["[data-steps]", "onSteps"], ["[data-edit-to]", "onEditTo"], ["[data-close-route]", "onClose"],
    ]) if (e.target.closest(sel)) return ctx[act] && ctx[act]();
  };
}

// ------------------------------------------------------------------------------------------
// shared by every state of the sheet

/** What the folded sheet shows above its buttons: the boat, the tabs, the departure time and `body`. depart: false when no hour would do. */
function topHtml(ctx, body, { depart = true } = {}) {
  const mine = (ctx.vehicles || []).find((v) => v.selected);
  const air = mine ? mine.air : null;
  return `<div data-peek>
    <div class="sh" data-grab><div class="boat"><h2 class="t-title">${esc(ctx.vehicleName || "Ghe này")}</h2>
      ${air != null ? `<p class="t-body muted">cao ${numVi(air, 1)}&nbsp;m</p>` : ""}</div><div class="ibs">
      <button class="ib" type="button" data-vessel aria-label="${mine && mine.key === "custom" ? "Sửa số đo ghe" : "Nhập số đo ghe"}" title="Số đo ghe">${uiSvg("sliders")}</button>
      <button class="ib" type="button" data-close-route aria-label="Đóng tuyến" title="Đóng tuyến">${uiSvg("close")}</button></div></div>
    ${vehicleListHtml(ctx.vehicles, { units: ctx.units })}
    <div class="veh-panel" role="tabpanel" aria-label="${esc(ctx.vehicleName || "Ghe này")}">
      ${depart || ctx.vehicleMore === "all" ? `<div class="chips">
        ${depart ? `<button class="chip depart" type="button" data-open-depart aria-label="Đổi giờ đi, đang chọn: ${esc(ctx.departLabel || "Đi ngay")}">${esc(ctx.departLabel || "Đi ngay")}${uiSvg("down")}</button>` : ""}
        ${ctx.vehicleMore === "all" ? `<button class="chip" type="button" data-all-vessels>Tính lại cho mọi loại ghe</button>` : ""}
      </div>` : ""}
      ${ctx.savedLabel ? noticeHtml({ icon: "saved", title: `Tuyến đã lưu lúc ${ctx.savedLabel}`, sub: "Cầu, cống có thể đã khác" }) : ""}
      ${linkNotice(ctx)}
      ${body}
    </div></div>`;
}

/** Trip of a shared link: it uses the sender's boat, which may be lower than the user's own. */
function linkNotice(ctx) {
  if (!ctx.ownVesselLabel) return "";
  return `<div class="note link"><span class="disc warn">${uiSvg("boat")}</span><span class="note-txt">
    <span class="t-item">Ghe trong link: <b>${esc(ctx.linkLabel)}</b></span>
    <button class="btn" type="button" data-own-vessel aria-label="Tính lại bằng ghe của tôi: ${esc(ctx.ownVesselLabel)}">Dùng ghe của tôi</button></span></div>`;
}

/** Buttons and the short safety sentence, pinned to the bottom of the sheet. */
function footHtml(buttons) {
  return `<div class="foot"><div class="actions">${buttons}</div>
    <p class="t-cap"><span class="sr">Lưu ý an toàn: </span>${SHORT_DISCLAIMER}</p></div>`;
}

const section = (title, body, { hidden = false } = {}) =>
  `<div class="band"></div><section><h3 class="${hidden ? "sr" : "sec t-head"}">${esc(title)}</h3>${body}</section>`;

// ------------------------------------------------------------------------------------------
// the boat can go

function okSheet(r, model, ctx) {
  const start = model.line
    ? `<button class="btn primary big" type="button" data-nav="gps">${uiSvg("go")}Bắt đầu đi</button>
       <button class="btn big peek-only" type="button" data-steps>${uiSvg("list")}Các bước</button>
       <button class="btn big open-only" type="button" data-nav="sim">${uiSvg("play")}Chạy thử</button>`
    : idleButton("go", "Bắt đầu đi", "Tuyến này thiếu đường vẽ nên chưa dẫn đường được.");
  const way = wayText(r, model), left = summaryFacts(r, { open: true });
  const top = topHtml(ctx, `<div class="sum">
      <p class="sum-time t-title">${glued(fmtDuration(r.duration_min))}</p>
      <div class="sum-facts"><p>${dotted([`<b class="fact">Tới ${glued(fmtClock(r.eta, r.departure))}</b>`, `<b class="fact">${glued(fmtDistance((r.distance_km || 0) * 1000, ctx.units))}</b>`])}</p>
      ${way ? `<p class="muted open-only">${way}</p>` : ""}
      <p class="peek-only">${dotted(summaryFacts(r))}</p>
      ${left.length ? `<p class="open-only">${dotted(left)}</p>` : ""}</div></div>`);
  const notices = routeNotices(r);
  return {
    top,
    more: section(`Lưu ý (${notices.length})`, notices.map(noticeHtml).join("") + longerWait(r), { hidden: true })
      + section("Các bước", stepList(model, ctx), { hidden: true }),
    buttons: start,
  };
}

/** A line of a 360 px phone holds about this many letters. */
const WAY_LINE = 46;

/**
 * "Phần lớn theo sông Cần Thơ, qua 3 cầu, 1 cống" or "Qua sông Hậu, sông Tiền, 3 cầu": only what the instructions say, as HTML. The second river is
 * named when the line stays short; where a line does break, it breaks between two names, never inside one.
 */
function wayText(r, model) {
  const length = new Map();
  for (const it of model.instructions || []) {
    if (it.waterway && it.length_m > 0) length.set(it.waterway, (length.get(it.waterway) || 0) + +it.length_m);
  }
  const names = [...length.keys()].sort((a, b) => length.get(b) - length.get(a));
  const total = [...length.values()].reduce((a, b) => a + b, 0);
  const nb = r.bridges_count ?? (r.bridges || []).length, ng = (r.gates || []).length;
  const pass = [nb ? `${nb} cầu` : "", ng ? `${ng} cống` : ""].filter(Boolean);
  const one = names.length === 1 || length.get(names[0]) >= total / 2;
  const way = !names.length ? [] : one ? [`${names.length === 1 ? "theo" : "phần lớn theo"} ${names[0]}`] : [`qua ${names[0]}`, names[1]];
  if ((one || !names.length) && pass.length) pass[0] = `qua ${pass[0]}`;
  if (!one && [...way, ...pass].join(", ").length > WAY_LINE) way.pop();
  return [...way, ...pass].map((t, i, all) => `<span class="fact">${glued(i ? t : cap(t))}${i < all.length - 1 ? "," : ""}</span>`).join(" ");
}

/** Confidence of the lowest-headroom bridge on the route ("estimated" if any candidate is guessed, null if unknown). */
function lowestBridgeConfidence(r, minH) {
  const bridges = r.bridges || [];
  if (bridges.length) {
    const near = bridges.filter((b) => b.headroom_m != null && Math.abs(b.headroom_m - minH) <= 0.05);
    const target = near.length ? near : bridges;
    if (target.some((b) => isLowConfidence(b.confidence))) return "estimated";
    return target.every((b) => b.confidence === "verified") ? "verified" : "official";
  }
  const nb = r.bridges_count || 0;
  const low = r.bridges_low_confidence || 0;
  if (nb > 0 && low > 0) return "estimated";
  return null;
}

/** P2: Warn when a chosen endpoint is > 300 m inland from the snapped waterway bank. */
export function bankSnapWarnings(r) {
  const out = [];
  const snap = r && r.snap;
  if (!snap) return out;
  if (snap.from && snap.from.bank_m > 300) {
    out.push(`Điểm đi cách mặt nước ~${fmtDistance(snap.from.bank_m)}: đã dời ra bờ sông gần nhất đi được, xem lại trên bản đồ.`);
  }
  if (snap.to && snap.to.bank_m > 300) {
    out.push(`Điểm đến cách mặt nước ~${fmtDistance(snap.to.bank_m)}: đã dời ra bờ sông gần nhất đi được, xem lại trên bản đồ.`);
  }
  return out;
}

const fact = (tone, text) => `<span class="fact ${toneStatus(tone)}">${glued(inWords(text))}</span>`;

/** Gates that are (or may be) closed when the boat gets there: "danger" is known to have no way through, "warn" is a lock or a guess. */
function closedGateFacts(r) {
  const facts = [];
  const names = (list) => cap(list.length === 1 ? gateName(list[0]) : `${list.length} cống`);
  const shut = (r.gates || []).filter((g) => g.state === "closed_no_passage");
  const sure = shut.filter((g) => !isGuessedGate(g));
  const guess = shut.filter(isGuessedGate);
  if (sure.length) {
    facts.push(fact("block", `${names(sure)} đóng, không qua được${guess.length ? `, ${guess.length} cống có thể đóng` : ""}`));
  } else if (guess.length) {
    // the arrival time counts the wait for a lock that is probably shut: say so, nobody confirmed it
    const until = guess.length === 1 && guess[0].opens_at ? ` tới ${gateOpensHhmm(guess[0])}` : "";
    facts.push(fact("block-est", `${names(guess)} có thể đóng${until}, hỏi trước`));
  }
  if (guess.some((g) => g.opens_at)) facts.push(fact("wait", EARLIER_IF_OPEN));
  const locks = (r.gates || []).filter((g) => g.state === "closed_lock_operating");
  if (locks.length) {
    const delay = locks.reduce((s, g) => s + (+g.delay_s || 0), 0) / 60 || r.lock_delay_min;
    facts.push(fact("wait", `${names(locks)} ${locks.every(isGuessedGate) ? "có thể đóng" : "đóng"}, qua âu${delay > 0 ? ` ~${fmtDuration(delay)}` : ""}`));
  }
  return facts;
}

/**
 * The last line of the trip, most important first: closed gates, then what needs care (no-tide notice, tight
 * or unmeasured lowest bridge, inland snap, estimated bridges, unknown gates), then the rest. No warning is left out.
 * open: the sheet is pulled up and routeNotices() stands right below, so a fact that has a notice of its own is not said twice.
 * Only a fact that needs care has a colour, see `.fact` in app.css.
 */
export function summaryFacts(r, { open = false } = {}) {
  const gates = open ? [] : closedGateFacts(r);
  const facts = [];
  if (r._noTide && !open) facts.push(fact("tight", "Chưa tính con nước"));
  const minH = r.min_bridge_headroom_m;
  const conf = minH != null ? lowestBridgeConfidence(r, minH) : null;
  if (minH != null) {
    const tone = headroomClass(minH, conf);
    const t = tone === "block" ? "Có cầu không qua được"
      : tone === "block-est" ? "Có thể không qua được, chưa ai đo"
        : tone === "tight" ? `Cầu thấp nhất chỉ dư ${headroomShown(minH)}`
          : tone === "tight-est" ? `Cầu thấp nhất có thể sát (~${headroomShown(minH)}), phải tự ngó`
            : tone === "ok-est" ? `Cầu thấp nhất đoán dư ~${headroomShown(minH)}, chưa ai đo`
              : `Cầu thấp nhất dư ${headroomShown(minH)}`;
    facts.push(fact(tone, t)); // whether the figure is published stands in the steps and on the card of the bridge
  }
  // P1-3: depth/draft is never checked by router -> always surface visibly
  if (!open) facts.push(fact("unknown", "Chưa kiểm tra độ sâu"));
  if (!open && bankSnapWarnings(r).length) facts.push(fact("tight", "Điểm chọn xa bờ (hơn 300 m)"));
  const wait = +(r.wait_min || 0);
  const lock = +(r.lock_delay_min || 0);
  if (wait > 0) facts.push(fact("wait", `Chờ con nước, cống ~${fmtDuration(wait)}`));
  if (open && (r.gates || []).some((g) => g.opens_at)) facts.push(fact("wait", EARLIER_IF_OPEN));
  if (lock > 0 && !(r.gates || []).some((g) => g.state === "closed_lock_operating" || g.opens_at)) facts.push(fact("wait", `Qua âu ~${fmtDuration(lock)}`));
  const nb = r.bridges_count ?? (r.bridges || []).length;
  if (nb && !(open && r.bridges)) {
    const low = r.bridges_low_confidence ?? (r.bridges || []).filter((b) => isLowConfidence(b.confidence)).length;
    const said = low === 1 && conf != null && isLowConfidence(conf); // the lowest bridge is the one, and "chưa ai đo" stands next to it
    if (low && !said) facts.push(fact("tight-est", `${low} cầu chỉ có số ước tính`));
  }
  const unk = (r.gates || []).filter((g) => g.state === "unknown").length;
  if (unk && !open) facts.push(fact("tight", `${unk} cống chưa rõ đóng hay mở`));
  const care = (html) => /class="fact (?:warn|danger)"/.test(html); // first, and never left out: a low phone may show only two lines
  return [...gates, ...facts.filter(care), ...facts.filter((f) => !care(f))];
}

// warnings of output.py, said in plainer words by plainWarning()
const GUESSED_BRIDGES_RE = /^(\d+)\/(\d+) cầu trên tuyến chỉ có tĩnh không/;
const DEPTH_RE = /^Chưa có dữ liệu độ sâu: mớn nước ([\d,]+ m) chưa được kiểm tra(?: \(([\d,]+ (?:km|m)) tuyến ngoài luồng quốc gia\))?/;
const UNKNOWN_GATES_RE = /^(\d+ cống) chưa rõ trạng thái trên tuyến/;
const NARROW_RE = /^(\d+ đoạn có chỗ hẹp) \(p10 bề rộng < 2 × bề rộng tàu\)\.?$/; // output.py
const NO_TIDE_RE = /chưa tính con nước/i; // static_api.js
const FAR_FROM_WATER_RE = /^Điểm (?:đi|đến) cách sông\/kênh gần nhất/; // output.py; bankSnapWarnings() counts from the bank
const NEEDS_CARE_RE = /chưa rõ|ngoại tuyến|không biết|cách mặt nước|chưa tính con nước|có thể/i;

/** A warning of the router as noticeHtml() options, or null when it is not one of those known here. */
function plainWarning(text) {
  let m = NARROW_RE.exec(text);
  if (m) return { tone: "warn", icon: "water", title: m[1], sub: "Có khúc hẹp hơn hai lần bề ngang ghe" };
  m = GUESSED_BRIDGES_RE.exec(text);
  if (m) return { tone: "warn", icon: "warn", title: `${m[1]} trong ${m[2]} cầu chỉ có số ước tính`, sub: "Tự nhìn trước khi qua" };
  m = DEPTH_RE.exec(text);
  if (m) return { icon: "info", title: "Chưa kiểm tra độ sâu", sub: `Ghe chìm ${m[1]}, chưa biết có chỗ nào cạn hơn không${m[2] ? `. ${m[2]} nằm ngoài luồng quốc gia` : ""}` };
  m = UNKNOWN_GATES_RE.exec(text);
  if (m) return { tone: "warn", icon: "warn", title: `${m[1]} chưa rõ đóng hay mở`, sub: "" };
  return null;
}

/** What to know before leaving, the most serious first: the options of noticeHtml(). */
export function routeNotices(r) {
  const out = [];
  for (const g of (r.gates || []).filter((x) => x.state !== "open")) {
    const tone = toneStatus(stepTone({ kind: "gate", ...g }));
    const { title, sub } = titleAndRest({ kind: "gate", ...g });
    const facts = [sub, isGuessedGate(g) ? "chỉ là ước đoán, chưa ai xác nhận" : "", g.reason].filter(Boolean).map((t) => String(t).replace(/\.$/, ""));
    out.push({ tone: tone || "warn", icon: stepIcon({ kind: "gate", ...g }), title, sub: cap(facts.join(". ")), fly: itemPoint(g) });
  }
  for (const b of r.bridges || []) {
    const tone = headroomClass(b.headroom_m, b.confidence);
    if (!toneStatus(tone) || tone === "ok") continue;
    out.push({ tone: toneStatus(tone), icon: "bridge", title: cap(bridgeFullName(b)), sub: cap(bridgeStatus(b)), fly: itemPoint(b) });
  }
  const guessed = (r.bridges || []).filter((b) => isLowConfidence(b.confidence));
  if (guessed.length) {
    // twin spans are one bridge to the eye: "(2 cầu song song)" is left for the steps
    const names = [...new Set(guessed.filter((b) => bridgeName(b) !== "cầu không tên").map((b) => bridgeFullName(b).replace(/ \(\d+ cầu song song\)$/, "").replace(/ /g, "\u00a0")))]; // a line breaks between two names
    out.push({
      tone: "warn", icon: "warn", title: `${guessed.length} trong ${r.bridges.length} cầu chỉ có số ước tính`,
      sub: `Tự nhìn trước khi qua ${names.length && names.length <= 3 && names.length === guessed.length ? names.join(", ") : "cầu"}`,
    });
  }
  out.push(...generalNotices(r, guessed.length > 0));
  if (!(r.warnings || []).some((t) => /độ sâu/.test(t))) out.push({ icon: "info", title: "Chưa kiểm tra độ sâu", sub: "Bản đồ chưa có số liệu độ sâu của tuyến này" });
  return out.sort(bySeverity);
}

/** The points chosen and the warnings of the router: they count whether the boat can go or not. */
function generalNotices(r, guessedSaid = false) {
  const out = [];
  if (r._noTide) out.push({ tone: "warn", icon: "level", title: "Chưa tính con nước", sub: "Độ hở của cầu tính theo mực nước cao. Luôn tự nhìn trước khi qua cầu." });
  const far = bankSnapWarnings(r);
  for (const text of [...far, ...(r.warnings || [])]) {
    if (guessedSaid && GUESSED_BRIDGES_RE.test(text)) continue; // said already, with the names
    if (r._noTide && NO_TIDE_RE.test(text)) continue; // said above
    if (far.length && FAR_FROM_WATER_RE.test(text) && far.some((x) => x.startsWith(text.split(" cách ")[0]))) continue; // the same point, measured from the bank
    out.push(plainWarning(text) || { tone: NEEDS_CARE_RE.test(text) ? "warn" : "", icon: NEEDS_CARE_RE.test(text) ? "warn" : "info", ...splitSentence(inWords(text)) });
  }
  return out;
}

const MAX_WAIT_MIN = 120; // max_wait_min of the routers when the request has none

/**
 * A shorter way that the boat gets if it accepts a longer stop. The router also returns ways that it left for
 * another reason (many guessed bridges on them), with a stop that is within the limit or none at all: asking for
 * a longer wait gives the same route again, so they are not offered.
 */
function longerWait(r) {
  const alt = r.shorter_with_longer_wait;
  const stop = +(alt?.longest_stop_min || 0);
  if (!(stop > (r.search?.max_wait_min ?? MAX_WAIT_MIN))) return "";
  const need = Math.min(720, Math.ceil(stop / 10) * 10 + 10);
  return noticeHtml({
    icon: "shuffle", title: `Có tuyến tới sớm hơn ${fmtDuration(alt.earlier_by_min)}`,
    sub: `Dài ${fmtDistance(alt.distance_km * 1000)}, phải dừng chờ một lần ${fmtDuration(stop)}`,
    action: `<span><button class="btn" type="button" data-longer="${need}">Đi tuyến này</button></span>`,
  });
}

// ------------------------------------------------------------------------------------------
// the boat cannot go

/** P1-4: true when the shortest-route blocks are ALL low-confidence/guessed bridges (no width/gate/measured bridge). */
export function isGuessedOnlyBlock(r) {
  const blocks = (r && r.blocks_on_shortest_route) || [];
  return blocks.length > 0 && blocks.every((b) => b.kind === "bridge" && isLowConfidence(b.confidence));
}

function failSheet(r, ctx) {
  const later = canLeaveLater(r) ? clockParts(r.earliest_departure.depart, r.departure).time : null;
  return {
    top: failSummary(r, ctx),
    more: reasons(r, ctx.units),
    buttons: `${later ? `<button class="btn primary big" type="button" data-depart="${esc(r.earliest_departure.depart)}">${uiSvg("clock")}Đặt giờ đi ${esc(later)}</button>` : ""}
      <button class="btn${later ? " big" : ""}" type="button" data-vessel>${uiSvg("sliders")}Sửa số đo ghe</button>
      <button class="btn${later ? " big" : ""}" type="button" data-edit-to>${uiSvg("search")}Đổi điểm đến</button>`,
  };
}

/** True when leaving at another hour was tried and does not help. Without the tide, or with a gate nobody knows about, it is not known. */
export function noHourWorks(r) {
  const ed = r.earliest_departure || {};
  if (canLeaveLater(r) || ed.found !== false) return false;
  return ed.static_block ? !r._noTide : / và cả trong 24 giờ tới/.test(ed.text || "");
}

const ASK_AROUND = "nên ngó tận nơi hoặc hỏi người địa phương.";

/** Why it cannot go and what would help: another hour, a lower boat, a look on the spot. */
export function failSummary(r, ctx = {}) {
  const ed = r.earliest_departure || {};
  const places = blockersOf(r).length;
  const guessed = isGuessedOnlyBlock(r) ? `${places > 1 ? `${places} cầu` : "Cầu này"} có thể không đủ hở, chưa ai đo: ${ASK_AROUND}` : "";
  const depart = !noHourWorks(r);
  let note = "";
  if (canLeaveLater(r)) {
    const d = clockParts(ed.depart, r.departure);
    const e = ed.eta ? clockParts(ed.eta, ed.depart) : null;
    const extra = [e ? `tới nơi ${e.time}${e.day ? " " + e.day : ""}` : null, ed.distance_km != null ? fmtDistance(ed.distance_km * 1000, ctx.units) : null]
      .filter(Boolean).join(", ");
    note = `Sớm nhất đi được lúc <b>${esc(d.time)}</b>${d.day ? " " + esc(d.day) : ""}${extra ? `, ${esc(extra)}` : ""}`;
  } else {
    const text = [];
    if (ed.static_block && r._noTide) {
      // The on-device router puts every bridge at high water (H5): it cannot say what a later departure would change.
      text.push("Chưa tính con nước, nên chưa biết đổi giờ có qua được không.", guessed || "Thử tìm lại khi mạng tốt hơn.");
    } else if (ed.static_block) {
      text.push(guessed ? "Chưa qua được trong 24 giờ tới, kể cả lúc nước ròng." : "Đổi giờ cũng không qua được. Chọn ghe thấp, nhỏ hơn hoặc nơi khác.", guessed);
    } else {
      text.push((ed.text || "").replace(" (thử mỗi 30 phút)", "") || (places ? "" : `${NO_WAY}.`), guessed, r._noTide ? "Chưa tính con nước." : "");
    }
    note = text.filter(Boolean).map((t) => glued(inWords(t))).join(" ");
  }
  const far = bankSnapWarnings(r).map((t) => `<p class="fact warn">${glued(inWords(t.replace(": đã dời ra bờ sông gần nhất đi được, xem lại trên bản đồ", ", xem lại vị trí")))}</p>`).join("");
  return topHtml(ctx, `<div class="fail-head"><h3 class="t-head">${esc(refusalTitle(r))}</h3>${far}${note ? `<p class="muted">${note}</p>` : ""}</div>
    ${refusalHtml(r)}`, { depart });
}

const cleanReason = (t) => inWords(String(t || "").replace(/^\d+_\d+: bề rộng/, "Kênh hẹp: bề rộng"))
  .replace(/bề rộng ((?:khoảng )?[\d,]+ m) < 2 × bề rộng tàu \(([\d,]+?)(?:,0)? m\)/, "rộng $1, cần $2 m")
  .replace(/tĩnh không ước tính ([\d,]+ m) < cần ([\d,]+ m)/, "hở ước tính $1, cần $2");

/** The other places in the way on the shortest route, then what stopped the search on other ways: those are not on this route. */
function reasons(r, units) {
  const blocks = r.blocks_on_shortest_route || [];
  const rows = moreBlockers(r);
  const known = new Set(blocks.map((b) => cleanReason(b.reason)));
  const elsewhere = [...new Set((r.no_route_reasons || []).slice(0, 20).map(cleanReason))].filter((t) => !known.has(t));
  const notes = generalNotices(r).sort(bySeverity);
  const km = r.shortest_unconstrained_km;
  const shortest = km ? `<p class="hint">Tuyến ngắn nhất nếu không vướng gì: ${esc(fmtDistance(km * 1000, units))}.</p>` : "";
  return [
    rows.length ? section(`Chỗ vướng khác trên tuyến này (${rows.length})`, rows.join("") + shortest) : shortest && section("Tuyến ngắn nhất", shortest, { hidden: true }),
    notes.length ? section(`Lưu ý (${notes.length})`, notes.map(noticeHtml).join("")) : "",
    elsewhere.length ? section(blocks.length ? `Tìm đường khác cũng vướng (${elsewhere.length})` : `Lý do (${elsewhere.length})`,
      (blocks.length ? `<p class="hint">Những chỗ này không nằm trên tuyến ngắn nhất.</p>` : "") + elsewhere.map((t) => noticeHtml(splitSentence(t))).join("")) : "",
  ].join("");
}

// ------------------------------------------------------------------------------------------
// steps

/** The short text of a bridge or gate in two halves: "Qua cống X" and "đang mở". */
function titleAndRest(it) {
  const [title, ...rest] = inWords(shortText(it)).split(" – ");
  return { title, sub: rest.join(", ") };
}

/** Directions, bridges and gates side by side in route order; the distance to the next one stands on the line between them. */
function stepList(model, ctx) {
  const instrs = model.instructions || [];
  if (!instrs.length) return `<p class="hint">Không có chỉ dẫn.</p>`;
  const rows = [];
  for (const g of groupSteps(instrs, { units: ctx.units })) {
    if (g.kind !== "none") rows.push(directionRow(g, instrs, ctx));
    for (const s of g.subs) rows.push(structureRow(instrs[s.idx]));
  }
  return `<ol class="steps">${rows.map((row, k) => {
    const next = rows[k + 1];
    const leg = next && row.at != null && next.at != null ? next.at - row.at : null;
    return `<li class="step"><button class="step-row" type="button" aria-expanded="false">${maneuverSvg(row.icon)}
      <span class="step-txt"><span class="t-item">${dotted([esc(row.title), row.guessed && `<span class="fact warn">ước tính</span>`])}</span>
      ${row.when || row.status ? `<span class="t-body muted">${esc(row.when)}${row.when && row.status ? ", " : ""}${row.status ? `<span class="fact ${row.tone}">${esc(row.status)}</span>` : ""}</span>` : ""}</span></button>
      <div class="step-detail" hidden>${row.detail}</div>
      ${next ? `<p class="leg">${leg != null && leg >= 5 ? esc(fmtDistance(leg, ctx.units)) : ""}</p>` : ""}</li>`;
  }).join("")}</ol>`;
}

const at = (it) => (it.along != null ? +it.along : it.at_km != null ? it.at_km * 1000 : null);
const onMap = (it) => {
  const p = it.point || itemPoint(it);
  return p ? `<button class="btn" type="button" data-fly="${p.join(",")}">${uiSvg("pin")}Xem trên bản đồ</button>` : "";
};

function directionRow(g, instrs, ctx) {
  const lead = instrs[g.lead];
  const time = hhmm(g.time);
  const meta = [g.kind === "arrive" ? ctx.toLabel : "", inWords(g.meta)].filter(Boolean).join(" · ").replace(/ · /g, ", ");
  return {
    at: at(lead), icon: g.icon, title: inWords(g.short), tone: "", status: "",
    when: time && !meta.includes(time) ? [time, g.kind === "arrive" ? meta : lowerFirst(meta)].filter(Boolean).join(", ") : meta,
    detail: g.idxs.map((i) => instrs[i].text).filter(Boolean).map((t) => `<p>${esc(t)}</p>`).join("") + onMap(lead),
  };
}

function structureRow(it) {
  const bridge = it.kind === "bridge";
  const tone = stepTone(it);
  const { title, sub } = titleAndRest(it);
  const guessed = bridge && isLowConfidence(it.confidence);
  const figures = bridge
    ? [it.clearance_now_m != null ? `Gầm cầu cách nước ${guessed ? "khoảng " : ""}${numVi(it.clearance_now_m, 1)} m` : "",
      it.required_m != null ? `ghe cần ${numVi(it.required_m, 1)} m` : "", CONFIDENCE_VI[it.confidence] || ""].filter(Boolean).join(", ")
    : it.reason || "";
  return {
    at: at(it), icon: stepIcon(it), title: bridge ? `Qua ${bridgeFullName(it)}` : title, guessed,
    when: hhmm(it.time) || inWords(stepMeta(it)), status: bridge ? bridgeStatus(it) : sub, tone: toneStatus(tone) === "ok" ? "" : toneStatus(tone),
    detail: [figures && figures + ".", inWords(detailText(it))].filter(Boolean).map((t) => `<p>${esc(cap(t))}</p>`).join("") + onMap(it),
  };
}
