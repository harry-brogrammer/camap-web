// Navigation mode: follow GPS (via platform.js Foreground Service on native or Web Geolocation)
// or simulated boat, announce Miền Tây instructions, show Contextual Hazard Pill (< 1 km),
// trigger haptics, detect off-route and re-route.

import { $, toast, fillIcons, restoreFocus } from "./ui.js";
import { bearing, haversine, pointAlong, sliceLine } from "./geo.js";
import {
  RouteProgress, OffRouteDetector, nextInstructionIndex, dueStage, markStage, announcementText,
  GPS_LOST_MS, GPS_WEAK_ACCURACY_M, REROUTE_COOLDOWN_MS, routeOffRouteThreshold, routesOverlap, isWeakGps,
  smoothSpeedKmh, estimateRemainingSeconds, filterStationaryJitter, joinLimit, joinTarget, navPhase,
} from "./nav.js";
import { saveActiveNav, clearActiveNav } from "./store.js";
import { esc, fmtDistance, fmtSpeed, fmtDuration, speakDistance, toVnInputValue, isLowConfidence, isGuessedGate, friendlyErrorVi, firstSentence } from "./format.js";
import { headroomShown, inWords, shortText, stepIcon, thenText } from "./steps.js";
import { dotted, glued } from "./parts.js";
import { maneuverSvg, uiSvg } from "./icons.js";
import { speak, stopSpeaking, voiceStatus } from "./voice.js";
import * as platform from "./platform.js";
import * as mv from "./mapview.js";

const NOTIF_THROTTLE_MS = 3000;
const HAZARD_LOOKAHEAD_M = 1000;

let nav = null;
let exitFocus = null; // where focus goes back when the exit question closes

export function isNavigating() { return !!nav; }

/**
 * opts: { model, simulate, settings, speedKmh, reroute(fromLonLat) -> Promise<model|null>,
 *         onReroute(model, fromLonLat) – the new route is now the one being followed,
 *         onExit({ userInitiated, simulate, arrived }), saveSettings() }
 * Browser history is handled by main.js (BackStack); this module only answers handleBack().
 */
export function startNavigation(opts) {
  if (nav) stopNavigation({ userInitiated: false });
  const { model } = opts;
  if (!model || !model.line) { toast("Chưa có tuyến để dẫn đường."); return; }

  const initialThreshold = routeOffRouteThreshold(model, 0);
  nav = {
    ...opts,
    progress: new RouteProgress(model.line),
    detector: new OffRouteDetector({
      threshold: initialThreshold,
      needed: 3,
      maxAccuracy: GPS_WEAK_ACCURACY_M,
      cooldownMs: REROUTE_COOLDOWN_MS,
      requireEntry: !opts.simulate,
    }),
    announced: new Map(),
    hazardsHapticked: new Set(),
    follow: true,
    lastFix: null,
    lastFixAt: Date.now(),
    gpsLost: false,
    gpsLostAt: 0,
    gpsWatchdog: null,
    rerouting: false,
    phase: null,          // last navPhase()
    briefed: false,       // first instruction spoken (needs a fix on the route first)
    approachSaid: false,
    startFocus: document.activeElement,
    arrived: false,
    unsubGps: null,
    sim: null,
    lastNotifAt: 0,
    lastNotifTitle: "",
    smoothedSpeedKmh: null,
    lastPersistAt: 0,
  };
  if (!opts.simulate) saveActiveNav({ simulate: false, along: 0 });

  document.body.classList.add("navigating");
  $("#nav-top").hidden = false;
  $("#nav-bottom").hidden = false;
  $("#nav-hazard").hidden = true;
  $("#sim-ctrls").hidden = !opts.simulate;
  $("#sim-mult").value = String(opts.settings.simMult || 20);
  syncButtons();
  syncExitButton();
  mv.closePopup();
  mv.setNavigating(true);

  const map = mv.getMap();
  if (map) map.jumpTo({ zoom: Math.max(map.getZoom(), 14), center: model.line.coords[0], padding: mv.computePadding() });

  const vs = voiceStatus();
  $("#nav-speed").textContent = "";
  if (opts.simulate) {
    nav.briefed = true;
    setBanner(firstInstruction(), null, opts.settings.units, null);
    say("Bắt đầu chạy thử. " + firstInstructionText(), { urgent: true });
  } else {
    // No instruction and no arrival time until GPS says the boat is on this route.
    setBanner({ kind: "warn", icon: "info", short: "Đang tìm vị trí ghe…" }, null, opts.settings.units, null);
    showNoEta(opts.settings.units);
    say("Bắt đầu dẫn đường.", { urgent: true });
  }
  if (opts.settings.voice && vs !== "voice") {
    toast("Máy chưa có giọng tiếng Việt: chỉ hiện chữ trên màn hình.", 4500);
  }

  if (opts.simulate) {
    void platform.setKeepAwake(true);
    startSim();
  } else {
    void platform.startNavigation({
      title: "caMap đang dẫn đường",
      text: "Đang theo dõi vị trí trên sông…",
    });
    startGps();
    nav.gpsWatchdog = setInterval(() => {
      if (!nav || nav.simulate || nav.arrived) return;
      if (!nav.gpsLost && Date.now() - nav.lastFixAt >= GPS_LOST_MS) {
        enterGpsLost(nav.lastFixAt);
      }
    }, 2000);
  }
}

function firstInstruction() {
  const { instructions } = nav.model;
  return instructions.find((i) => i.kind === "depart") || instructions[0];
}

function firstInstructionText() {
  const first = firstInstruction();
  return first ? shortText(first, { withDistance: true, units: nav.settings.units }) + "." : "";
}

function enterGpsLost(sinceMs) {
  if (!nav || nav.gpsLost || nav.arrived) return;
  nav.gpsLost = true;
  nav.gpsLostAt = sinceMs || Date.now();
  const hhmm = toVnInputValue(new Date(nav.gpsLostAt)).slice(11, 16);
  const top = $("#nav-top");
  top.classList.remove("offroute", "gps-weak", "approach", "danger");
  top.classList.add("gps-lost");
  $("#nav-act").hidden = true;
  $("#nav-bottom").classList.add("gps-lost");
  setBanner({ kind: "warn", icon: "warn", short: `Mất GPS từ ${hhmm}` }, null, nav.settings.units, null);
  alertReader(`Mất GPS từ ${hhmm}`);
  say(`Mất GPS từ ${hhmm}.`, { urgent: true });
}

export function stopNavigation(opts = {}) {
  if (!nav) return;
  const userInitiated = opts.userInitiated !== false;
  const wasSim = !!nav.simulate;
  const arrived = nav.arrived;
  if (nav.unsubGps) {
    try { void nav.unsubGps(); } catch { /* ignore */ }
  }
  if (nav.sim) clearInterval(nav.sim.timer);
  if (nav.gpsWatchdog) clearInterval(nav.gpsWatchdog);
  if (wasSim) void platform.setKeepAwake(false);
  else { void platform.stopNavigation(); clearActiveNav(); }
  stopSpeaking();

  const { onExit, startFocus } = nav;
  nav = null;
  exitFocus = null;
  document.body.classList.remove("navigating");
  $("#nav-top").hidden = true;
  $("#nav-top").classList.remove("offroute", "gps-lost", "gps-weak", "approach", "danger");
  alertReader("");
  $("#nav-act").hidden = true;
  $("#nav-hazard").hidden = true;
  $("#nav-bottom").hidden = true;
  $("#nav-bottom").classList.remove("gps-lost", "no-eta");
  $("#sim-ctrls").hidden = true;
  $("#btn-recenter").hidden = true;
  const exitDlg = $("#nav-exit-dialog");
  if (exitDlg) exitDlg.hidden = true;
  mv.setUserPosition(null);
  mv.setTravelled(null);
  mv.setNavigating(false);
  const map = mv.getMap();
  mv.updatePadding();
  if (map) map.easeTo({ bearing: 0, duration: 500 });
  onExit && onExit({ userInitiated, simulate: wasSim, arrived });
  restoreFocus(startFocus);
}

export function recenter() {
  if (!nav) return false;
  nav.follow = true;
  $("#btn-recenter").hidden = true;
  void platform.haptic("click");
  if (nav.lastFix) camera(nav.lastFix.lonlat, nav.lastFix.heading, 400);
  return true;
}

export function userPanned() {
  if (!nav) return;
  nav.follow = false;
  $("#btn-recenter").hidden = false;
}

function say(text, { urgent = false, queue = false } = {}) {
  return speak(text, nav && nav.settings.voice, { urgent, queue });
}

function syncButtons() {
  const v = $("#nav-voice");
  v.classList.toggle("off", !nav.settings.voice);
  v.innerHTML = `<i data-icon="${nav.settings.voice ? "sound" : "mute"}"></i>`;
  v.setAttribute("aria-label", nav.settings.voice ? "Tắt giọng nói" : "Bật giọng nói");
  fillIcons(v);
  const h = $("#nav-heading");
  h.innerHTML = `<i data-icon="${nav.settings.headingUp ? "heading" : "compass"}"></i>`; // off: north stays up, as the compass says
  h.setAttribute("aria-pressed", String(!!nav.settings.headingUp));
  fillIcons(h);
}

/** "Qua cầu Quang Trung, dư 3,4 m": a number stays on one line with its unit and the word before it. */
const gluedNumbers = (text) => text.replace(/(?:(dư|chỉ dư|khoảng) )?([\d.,]+) (m|cm|km|phút|giờ)(?![a-zà-ỹ])/gi, (m) => m.replace(/ /g, "\u00a0"));

/** Off the route, no position: said once to a screen reader, at once, whatever the voice setting is. */
function alertReader(text) {
  const el = $("#nav-alert");
  if (el && el.textContent !== text) el.textContent = text;
}

function setBanner(it, dist, units, next) {
  if (!it) return;
  const key = it.icon || stepIcon(it);
  const ico = $("#nav-ico");
  if (ico.dataset.k !== key) { ico.innerHTML = maneuverSvg(key); ico.dataset.k = key; }
  if (dist != null) {
    const d = fmtDistance(dist, units).split(" ");
    $("#nav-dist").textContent = d[0];
    $("#nav-dist-unit").textContent = d.slice(1).join(" ");
  } else {
    $("#nav-dist").textContent = "";
    $("#nav-dist-unit").textContent = "";
  }
  const text = inWords(it.kind === "bridge" ? shortText(it, { exact: true }) : it.short || shortText(it));
  $("#nav-text").textContent = gluedNumbers(text.replace(/ – /g, ", "));
  const row = $("#nav-then-row");
  if (next === undefined) return;
  row.hidden = !next;
  if (next) {
    const nk = next.icon || stepIcon(next);
    const ni = $("#nav-then-ico");
    if (ni.dataset.k !== nk) { ni.innerHTML = maneuverSvg(nk); ni.dataset.k = nk; }
    $("#nav-then").textContent = gluedNumbers(thenText(next));
  }
}

/** Show Contextual Hazard Pill ONLY when a low bridge (< 1 m) or closed/wait gate is < 1 km ahead. */
function updateHazardPill(instrs, along, units) {
  const el = $("#nav-hazard");
  const top = $("#nav-top");
  if (!el) return;
  let hazard = null;
  for (let i = 0; i < instrs.length; i++) {
    const it = instrs[i];
    if (it.along == null) continue;
    const dist = it.along - along;
    if (dist <= 0 || dist >= HAZARD_LOOKAHEAD_M) continue;
    if (it.kind === "bridge" && it.headroom_m != null && it.headroom_m < 1) {
      const danger = it.headroom_m < 0;
      const lowConf = isLowConfidence(it.confidence);
      const name = it.title || it.name || "Cầu phía trước";
      const what = danger ? (lowConf ? "có thể không qua được (chưa ai đo)" : "không qua được")
        : lowConf ? `có thể sát (khoảng ${headroomShown(it.headroom_m)}, tự ngó)` : `chỉ dư ${headroomShown(it.headroom_m)}`;
      hazard = { key: `b:${i}`, danger, facts: [danger ? "" : "Chạy chậm", name, fmtDistance(dist, units), what] };
      break;
    }
    if ((it.kind === "gate" && it.state && it.state !== "open") || it.kind === "wait") {
      const shut = it.state === "closed_no_passage";
      const guess = isGuessedGate(it); // season guess or low confidence: never "đang đóng"
      const danger = shut && !guess;
      const name = it.name || it.title || "Cống phía trước";
      const what = guess ? `có thể đóng, ${shut ? "hỏi trước" : "chú ý chờ cống"}` : shut ? "đang đóng" : "chú ý chờ cống";
      hazard = { key: `g:${i}`, danger, facts: [name, fmtDistance(dist, units), what] };
      break;
    }
  }

  const blockedState = top && (top.classList.contains("offroute") || top.classList.contains("gps-lost") || top.classList.contains("gps-weak"));
  if (!hazard) {
    el.hidden = true;
    if (top) top.classList.remove("danger");
    return;
  }
  el.hidden = false;
  el.classList.toggle("danger", hazard.danger);
  if (top && !blockedState) top.classList.toggle("danger", !!hazard.danger);
  const ico = $("#nav-hazard-ico");
  if (ico) {
    ico.className = `disc ${hazard.danger ? "danger" : "warn"}`;
    if (!ico.firstElementChild) ico.innerHTML = uiSvg("warn");
  }
  const html = dotted(hazard.facts.filter(Boolean).map(glued));
  const said = $("#nav-hazard-text");
  if (said.dataset.k !== html) { said.innerHTML = html; said.dataset.k = html; } // role="alert": written again, it is read again
  if (!nav.hazardsHapticked.has(hazard.key)) {
    nav.hazardsHapticked.add(hazard.key);
    void platform.haptic("hazard");
  }
}

function requestExitNavigation() {
  if (!nav) return;
  const dlg = $("#nav-exit-dialog");
  if (!dlg || nav.arrived) {
    stopNavigation({ userInitiated: true });
    return;
  }
  exitFocus = document.activeElement;
  dlg.hidden = false;
  $("#btn-nav-keep")?.focus();
}

function closeExitDialog() {
  const dlg = $("#nav-exit-dialog");
  if (!dlg || dlg.hidden) return;
  dlg.hidden = true;
  restoreFocus(exitFocus);
  exitFocus = null;
}

/** Back while navigating: ask before stopping, a second Back keeps going. After arrival it just closes. */
export function handleBack() {
  if (!nav) return false;
  const dlg = $("#nav-exit-dialog");
  if (dlg && !dlg.hidden) closeExitDialog();
  else requestExitNavigation();
  return true;
}

/** "Thoát" while under way, "Xong" once arrived. */
function syncExitButton() {
  const b = $("#nav-stop");
  b.textContent = nav.arrived ? "Xong" : "Thoát";
  b.classList.toggle("stop", !nav.arrived);
  b.classList.toggle("primary", nav.arrived); // the size of a button under way comes from .nav
  b.setAttribute("aria-label", nav.arrived ? "Kết thúc chuyến" : "Thoát dẫn đường");
}

/** The warning hangs under the banner: follow its real height, not the map's own updates. The boat stays between the two bars. */
function syncHudOffsets() {
  if (!nav) return;
  const bottom = Math.round($("#nav-top").getBoundingClientRect().bottom);
  if (Math.abs(bottom - (nav.topBottom || 0)) > 24) nav.padTick = 0; // the next position moves the map as well
  nav.topBottom = bottom;
  document.documentElement.style.setProperty("--nav-top-bottom", bottom + "px");
  document.body.style.setProperty("--nav-bottom-h", Math.round(window.innerHeight - $("#nav-bottom").getBoundingClientRect().top) + "px");
}

export function bindNavControls() {
  const act = document.createElement("div");
  act.id = "nav-act";
  act.className = "nav-act";
  act.hidden = true;
  act.innerHTML = '<button id="nav-from-here" class="btn primary big" type="button">Tìm đường từ chỗ tôi</button>';
  $("#nav-top").append(act);
  act.addEventListener("click", (e) => {
    if (!e.target.closest("#nav-from-here") || !nav || nav.rerouting || !nav.lastFix) return;
    void platform.haptic("click");
    void reroute(nav.lastFix.lonlat, { manual: true });
  });
  if (typeof ResizeObserver !== "undefined") {
    const ro = new ResizeObserver(syncHudOffsets);
    ro.observe($("#nav-top"));
    ro.observe($("#nav-bottom"));
    window.addEventListener("resize", syncHudOffsets); // turned on its side, a bar may keep its size
  }
  $("#nav-stop").addEventListener("click", () => {
    void platform.haptic("click");
    requestExitNavigation();
  });
  $("#btn-nav-keep")?.addEventListener("click", closeExitDialog);
  $("#btn-nav-confirm-stop")?.addEventListener("click", () => {
    void platform.haptic("click");
    stopNavigation({ userInitiated: true });
  });
  $("#nav-exit-dialog")?.addEventListener("click", (e) => {
    if (e.target === e.currentTarget) closeExitDialog();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") handleBack();
  });
  $("#nav-voice").addEventListener("click", () => {
    if (!nav) return;
    nav.settings.voice = !nav.settings.voice;
    nav.saveSettings && nav.saveSettings();
    void platform.haptic("click");
    if (!nav.settings.voice) stopSpeaking();
    toast(nav.settings.voice
      ? (voiceStatus() === "voice" ? "Đã bật giọng nói" : "Máy chưa có giọng tiếng Việt – chỉ hiện chữ")
      : "Đã tắt giọng nói");
    syncButtons();
  });
  $("#nav-heading").addEventListener("click", () => {
    if (!nav) return;
    nav.settings.headingUp = !nav.settings.headingUp;
    nav.saveSettings && nav.saveSettings();
    void platform.haptic("click");
    syncButtons();
    if (!nav.settings.headingUp) mv.getMap().easeTo({ bearing: 0, duration: 400 });
    else if (nav.lastFix) camera(nav.lastFix.lonlat, nav.lastFix.heading, 400);
  });
  $("#sim-mult").addEventListener("change", (e) => {
    if (!nav) return;
    nav.settings.simMult = +e.target.value;
    nav.saveSettings && nav.saveSettings();
  });
  $("#sim-pause").addEventListener("click", (e) => {
    if (!nav || !nav.sim) return;
    nav.sim.paused = !nav.sim.paused;
    e.currentTarget.textContent = nav.sim.paused ? "Chạy tiếp" : "Tạm dừng";
  });
  $("#sim-off").addEventListener("click", () => {
    if (!nav || !nav.sim) return;
    nav.sim.offTicks = 8;
    toast("Chạy thử: đẩy ghe lệch khỏi tuyến…");
  });
}

// ------------------------------------------------------------------------------------------
// position sources

function startGps() {
  nav.unsubGps = platform.watchPosition(
    (pos) => {
      if (!nav) return;
      onFix({
        lonlat: [pos.lon, pos.lat],
        accuracy: pos.accuracy,
        heading: pos.heading != null && !Number.isNaN(pos.heading) && (pos.speed || 0) > 0.5 ? pos.heading : null,
        speedKmh: pos.speed != null ? pos.speed * 3.6 : null,
      });
    },
    (err) => {
      if (!nav) return;
      const denied = err?.code === 1 || err?.code === "PERMISSION_DENIED" || /permission|denied/i.test(String(err?.message));
      if (denied) {
        toast("Bạn đã tắt quyền vị trí. Vào Cài đặt trình duyệt / điện thoại → Quyền → Vị trí → Cho phép caMap, rồi thử lại.", 6500);
        stopNavigation({ userInitiated: false });
        return;
      }
      enterGpsLost(nav.lastFixAt || Date.now());
    },
  );
}

function startSim() {
  const TICK = 500;
  nav.sim = { along: 0, paused: false, offTicks: 0, timer: null };
  const step = () => {
    if (!nav || !nav.sim || nav.sim.paused || nav.rerouting) return;
    const line = nav.model.line;
    const mult = +(nav.settings.simMult || 20);
    const mps = (nav.speedKmh || 10) / 3.6;
    nav.sim.along = Math.min(line.total, nav.sim.along + mps * mult * (TICK / 1000));
    const p = pointAlong(line, nav.sim.along);
    let lonlat = p.point;
    if (nav.sim.offTicks > 0) {
      nav.sim.offTicks--;
      lonlat = offset(lonlat, (p.bearing + 90) % 360, 150);
    }
    onFix({ lonlat, accuracy: 5, heading: p.bearing, speedKmh: nav.speedKmh || 10, simMult: mult, simulated: true });
    if (nav && nav.sim.along >= line.total) clearInterval(nav.sim.timer);
  };
  nav.sim.timer = setInterval(step, TICK);
  step();
}

function offset(lonlat, brg, meters) {
  const R = 6371008.8, b = (brg * Math.PI) / 180;
  const dLat = (meters * Math.cos(b)) / R;
  const dLon = (meters * Math.sin(b)) / (R * Math.cos((lonlat[1] * Math.PI) / 180));
  return [lonlat[0] + (dLon * 180) / Math.PI, lonlat[1] + (dLat * 180) / Math.PI];
}

// ------------------------------------------------------------------------------------------
// per-fix logic

function onFix(fix) {
  if (!nav) return;
  const nowMs = Date.now();
  nav.lastFixAt = nowMs;
  if (nav.gpsLost) {
    nav.gpsLost = false;
    nav.gpsLostAt = 0;
    $("#nav-top").classList.remove("gps-lost");
    $("#nav-bottom").classList.remove("gps-lost");
    say("Đã có lại GPS.", { urgent: true });
  }
  const prev = nav.lastFix;
  fix = filterStationaryJitter(prev, fix);
  if (fix.heading == null && prev && haversine(prev.lonlat, fix.lonlat) > 5) fix.heading = bearing(prev.lonlat, fix.lonlat);
  if (fix.heading == null && prev) fix.heading = prev.heading;
  nav.lastFix = fix;

  mv.setUserPosition(fix.lonlat, fix.heading);
  if (nav.follow) camera(fix.lonlat, fix.heading, fix.simulated ? 480 : 900);
  if (nav.arrived) return; // the trip is over: keep the dot live, nothing more to say

  const model = nav.model;
  const r = nav.progress.update(fix.lonlat);

  const threshold = routeOffRouteThreshold(model, r.along);
  const weakGps = isWeakGps(fix.accuracy, GPS_WEAK_ACCURACY_M);

  // off-route -> re-route (unified river-width threshold + 30s cooldown + entry gate)
  if (!nav.rerouting && nav.detector.update(r.dist, fix.accuracy, nowMs, threshold)) {
    void platform.haptic("offroute");
    void reroute(fix.lonlat, { threshold });
    return;
  }
  const joined = nav.detector.hasEntered;
  const was = nav.phase;
  const phase = nav.phase = navPhase({
    entered: joined, weak: weakGps, dist: r.dist, threshold, limit: joinLimit(model, fix.accuracy), was,
  });
  // The matched point on the line only means something once the boat is on it (or at its start).
  const placed = joined || phase === "on";
  mv.setTravelled(placed ? sliceLine(model.line, 0, r.along) : null);
  const top = $("#nav-top");
  if (!nav.rerouting) {
    top.classList.toggle("offroute", phase === "off");
    top.classList.toggle("gps-weak", phase === "weak");
    top.classList.toggle("approach", phase === "approach");
    $("#nav-act").hidden = phase !== "approach";
    alertReader(phase === "off" ? "Lệch tuyến" : phase === "weak" ? "GPS yếu" : "");
    if (phase !== "weak") mv.setOffTheRoute(phase !== "on"); // a poor fix does not tell that the boat is back
  }

  const instrs = model.instructions;
  const i = nextInstructionIndex(instrs, r.along);
  const units = nav.settings.units;

  let notifTitle = "";
  if (phase === "on" && !nav.rerouting) {
    if (was === "approach") say("Đã vào tuyến.", { urgent: true });
    if (!nav.briefed && r.along < 200) say(firstInstructionText(), { queue: true });
    nav.briefed = true;
  }
  if (phase === "approach") {
    if (!nav.rerouting) {
      const to = joinTarget(model.line, fix.lonlat, r.dist);
      notifTitle = `Chưa vào tuyến, còn ${fmtDistance(to.dist, units)} tới ${to.place}`;
      // The number is a straight line, not the way by river: say so when it matters.
      const short = to.dist >= 2000 ? `${notifTitle} (đường chim bay)` : notifTitle;
      setBanner({ kind: "warn", icon: "warn", short }, null, units, null);
      if (!nav.approachSaid) {
        nav.approachSaid = true;
        void platform.haptic("offroute");
        say(`Ghe chưa vào tuyến. Còn ${speakDistance(to.dist, units)} tới ${to.place}.`, { urgent: true });
      }
    }
  } else if (i >= 0) {
    const it = instrs[i];
    const dist = Math.max(0, it.along - r.along);
    const done = nav.announced.get(i) || new Set();
    nav.announced.set(i, done);
    const stage = dueStage(dist, done);
    // Off the route, "quẹo phải" or "tới nơi" would be wrong; bridges and gates are still worth a warning.
    const steering = it.kind === "maneuver" || it.kind === "arrive";
    if (stage && !weakGps && !(phase === "off" && steering)) {
      markStage(done, stage);
      const urgent = stage === "now" || dist <= 80;
      say(announcementText(it, stage, dist, units), { urgent });
      if (it.kind === "maneuver" && (stage === "near" || stage === "now")) {
        void platform.haptic("turn");
      }
    }
    if (!nav.rerouting) {
      // No big number in the two warning banners: it is the distance to the next bridge or turn, and
      // next to "Lệch tuyến" it reads as how far off the boat is.
      if (weakGps) {
        setBanner({ kind: "warn", icon: "warn", short: `GPS yếu (sai số ~${Math.round(fix.accuracy)} m)` }, null, units, joined ? it : null);
        notifTitle = `GPS yếu (~${Math.round(fix.accuracy)} m)`;
      } else if (phase === "off") {
        setBanner({ kind: "warn", icon: "uturn-left", short: `Lệch tuyến ${fmtDistance(r.dist, units)} – quay lại tuyến` }, null, units, it);
        notifTitle = `Lệch tuyến ${fmtDistance(r.dist, units)}`;
      } else {
        setBanner(it, dist, units, instrs[i + 1] || null);
        notifTitle = `${fmtDistance(dist, units)} · ${it.short || shortText(it)}`;
      }
    }
  }

  updateHazardPill(placed ? instrs : [], r.along, units);

  // P1-10: track smoothed GPS speed and include remaining lock/wait time in ETA
  if (!fix.simulated) nav.smoothedSpeedKmh = smoothSpeedKmh(nav.smoothedSpeedKmh, fix.speedKmh);
  const leftS = estimateRemainingSeconds({
    remainingM: r.remaining,
    presetSpeedKmh: nav.speedKmh || 10,
    smoothedSpeedKmh: fix.simulated ? null : nav.smoothedSpeedKmh,
    instrs,
    along: r.along,
  });
  const leftStr = fmtDuration(leftS / 60);
  const remStr = fmtDistance(r.remaining, units);
  const etaStr = toVnInputValue(new Date(Date.now() + leftS * 1000)).slice(11, 16);
  if (placed) {
    $("#nav-bottom").classList.remove("no-eta");
    $("#nav-remain").textContent = remStr;
    $("#nav-left").textContent = leftStr;
    $("#nav-eta").textContent = etaStr;
  } else {
    showNoEta(units);
  }
  $("#nav-speed").textContent = fix.speedKmh != null
    ? fmtSpeed(fix.speedKmh, units).replace(/ /g, "\u00a0")
    : "";

  // P1-9: persist active navigation progress periodically for reload recovery
  if (!nav.simulate && nowMs - nav.lastPersistAt >= 15000) {
    nav.lastPersistAt = nowMs;
    saveActiveNav({ simulate: false, along: Math.round(r.along) });
  }

  // Update Android Foreground Service notification (throttled)
  if (!nav.simulate && notifTitle) {
    const now = Date.now();
    if (now - nav.lastNotifAt >= NOTIF_THROTTLE_MS || notifTitle !== nav.lastNotifTitle) {
      nav.lastNotifAt = now;
      nav.lastNotifTitle = notifTitle;
      void platform.updateNotification({ title: notifTitle, text: placed ? `Còn ${leftStr} · ${remStr} · tới ${etaStr}` : "Chưa có giờ tới" });
    }
  }

  if (!nav.padTick || ++nav.padTick % 10 === 0) { nav.padTick = nav.padTick || 1; mv.updatePadding(); }

  if (joined && phase === "on" && !nav.rerouting && r.remaining < 25) arrive(units);
}

/** Bottom bar before the boat is on the route: route length only, no time left and no arrival time. */
function showNoEta(units) {
  $("#nav-bottom").classList.add("no-eta");
  $("#nav-left").textContent = "Chưa có giờ tới";
  $("#nav-remain").textContent = `Tuyến dài ${fmtDistance(nav.model.line.total, units).replace(" ", "\u00a0")}`;
  $("#nav-eta").textContent = "–";
}

/** End of the trip: stop guiding, let the screen sleep again, and offer "Xong" (no exit question). */
function arrive(units) {
  nav.arrived = true;
  closeExitDialog();
  if (nav.sim) clearInterval(nav.sim.timer);
  if (nav.simulate) void platform.setKeepAwake(false);
  else { clearActiveNav(); void platform.stopNavigation(); }
  $("#sim-ctrls").hidden = true;
  $("#nav-hazard").hidden = true;
  $("#nav-top").classList.remove("danger");
  setBanner({ kind: "arrive", icon: "arrive", short: "Đã tới nơi" }, null, units, null);
  $("#nav-bottom").classList.add("no-eta");
  $("#nav-left").textContent = "Hết tuyến";
  $("#nav-remain").textContent = `Tuyến dài ${fmtDistance(nav.model.line.total, units).replace(" ", "\u00a0")}`;
  $("#nav-eta").textContent = nav.simulate ? "–" : toVnInputValue().slice(11, 16);
  $("#nav-speed").textContent = "";
  syncExitButton();
  const done = nav.announced.get(nav.model.instructions.findIndex((x) => x.kind === "arrive"));
  if (!done || !done.has("now")) say("Đã tới nơi.", { urgent: true });
}

function camera(lonlat, heading, duration) {
  const map = mv.getMap();
  // the padding goes with every move: the banner grows and shrinks, and a map that follows never stands still
  const opts = { center: lonlat, duration, padding: mv.computePadding() };
  if (nav && nav.settings.headingUp && heading != null) opts.bearing = heading;
  if (map) map.easeTo(opts);
}

/** Look for a new route from here: after leaving the route, or (`manual`) from "Tìm đường từ chỗ tôi". */
async function reroute(lonlat, { threshold = 80, manual = false } = {}) {
  const session = nav;
  nav.rerouting = true;
  const oldLine = nav.model && nav.model.line;
  const top = $("#nav-top");
  $("#nav-act").hidden = true;
  if (!manual) {
    top.classList.add("offroute");
    alertReader("Lệch tuyến");
    mv.setOffTheRoute(true);
  }
  setBanner(manual
    ? { kind: "warn", icon: "info", short: "Đang tìm đường từ chỗ ghe…" }
    : { kind: "warn", icon: "uturn-left", short: "Lệch tuyến – đang tìm đường lại…" }, null, nav.settings.units, null);
  say(manual ? "Đang tìm đường từ chỗ ghe." : "Ghe đã lệch tuyến. Đang tìm đường lại.", { urgent: true });
  let model = null;
  try {
    model = await nav.reroute(lonlat);
  } catch (e) {
    if (nav !== session) return;
    toast("Không tìm được đường mới. " + firstSentence(friendlyErrorVi(e, "Thử lại sau.")), 6000); // short: read while steering
    say(manual ? "Không tìm được đường." : "Không tìm lại được đường. Quay lại tuyến cũ.", { urgent: true });
  }
  if (nav !== session) return; // the driver left (or restarted) while we were searching
  const nowMs = Date.now();
  if (model && model.ok && model.line) {
    // A route picked by hand always counts, even when only its first part is new.
    if (!manual && routesOverlap(oldLine, model.line, threshold)) {
      // New route is practically identical to the old route -> don't loop or announce
      top.classList.remove("offroute");
      if (nav.sim) nav.sim.offTicks = 0;
      nav.detector.reset({ keepEntered: true, cooldown: true, nowMs });
      nav.rerouting = false;
      return;
    }
    nav.model = model;
    nav.progress = new RouteProgress(model.line);
    nav.announced = new Map();
    nav.hazardsHapticked = new Set();
    nav.phase = null;
    nav.approachSaid = false;
    if (manual) nav.briefed = false;
    nav.onReroute && nav.onReroute(model, lonlat);
    const r = nav.progress.update(lonlat);
    nav.detector.threshold = routeOffRouteThreshold(model, r.along);
    if (nav.sim) { nav.sim.along = r.along; nav.sim.offTicks = 0; }
    top.classList.remove("offroute", "approach");
    $("#nav-text").textContent = "Đã có đường mới";
    say("Đã có đường mới.", { urgent: true });
  } else if (model && !model.ok) {
    toast("Không có tuyến từ chỗ ghe tới điểm đến. Vẫn giữ tuyến cũ.", 6000);
    if (nav.sim) nav.sim.offTicks = 0;
  }
  nav.detector.reset({ keepEntered: true, cooldown: true, nowMs });
  nav.rerouting = false;
}
