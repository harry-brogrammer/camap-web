// caMap web app entry point: wires the home map, the search page, the route sheet, guidance, the three
// themes (day / sun / night), the Android platform bridge and the sheets.

import { $, $$, toast, hideToast, placeToast, openSheet, closeSheet, sheetOpen, initSheets, debounce, isMobile, fillIcons } from "./ui.js";
import { api, ApiError, onServerStatus, onRemoteChange, errorKind, errorText, initApi, isStatic, isRemote } from "./api.js";
import {
  resolveVessel, roundVesselField, sameVessel, themeFor,
  loadSettings, saveSettings, loadVessel, saveVessel, loadOwnBoat, saveOwnBoat, loadRaw, save,
  recentPlaces, addRecent, searchRecents, saveLastRoute, loadLastRoute,
  isGpsPoint, isFreshGps, forgetOldPoints,
  placeDedupeKey, loadActiveNav, clearActiveNav, buildShareUrl, parseShareUrl, parsePlaceUrl, withoutPlace,
} from "./store.js";
import { esc, numVi, toVnInputValue, inputToIso, isoToVnInput, fmtDistance, fmtDuration, fmtClock, parseDecimalVi, friendlyErrorVi, endInError, isNoWebgl } from "./format.js";
import { haversine } from "./geo.js";
import { BackStack, buildRouteModel } from "./nav.js";
import * as mv from "./mapview.js";
import { idleButton, renderResult, renderWaiting, waitingBody } from "./routeview.js";
import { listSkeleton, logoHtml, noticeHtml } from "./parts.js";
import { OWN_BOAT_NAME, patchVehicleList } from "./vehicles.js";
import { listDownloaded } from "./tilecache.js";
import * as navi from "./navigation.js";
import { waitForGps, gpsWaiting, gpsDenied, leaveGpsWait } from "./gpswait.js";
import * as panels from "./panels.js";
import * as platform from "./platform.js";
import { initVoice } from "./voice.js";
import { uiSvg } from "./icons.js";

// Used only when /api/meta was never reachable (first start offline). Mirrors server/API.md.
const FALLBACK_META = {
  bbox: [104.4, 8.4, 107.1, 11.3], center: [105.79, 10.03], zoom: 9,
  presets: {
    xuong: { label: "Xuồng máy / ghe nhỏ", air_draft_m: 1.2, draft_m: 0.6, beam_m: 1.8, speed_kmh: 15.0 },
    ghe: { label: "Ghe/tàu hàng 50–100 tấn", air_draft_m: 3.0, draft_m: 1.5, beam_m: 4.5, speed_kmh: 12.0 },
    salan: { label: "Sà lan", air_draft_m: 6.0, draft_m: 2.5, beam_m: 8.0, speed_kmh: 9.0 },
  },
  safety_margin_m: 0.5,
  attribution: "© OpenStreetMap contributors (ODbL)",
  packages: [],
  style_url: "tiles/style.json",
};

const KIND_VI = { market: "Chợ", place: "Địa danh", waterway: "Sông, kênh, rạch", ferry: "Bến phà, bến đò", bridge: "Cầu", gate: "Cống", port: "Bến, cảng", recent: "Gần đây", coord: "Tọa độ" };
const KIND_ICON = { market: "market", place: "pin", waterway: "water", ferry: "boat", bridge: "bridge", gate: "gate", port: "boat", recent: "clock", coord: "locate" };

/**
 * Boats people in Miền Tây name, mapped to the router presets from /api/meta. "Tắc ráng" is the
 * xuồng preset with a canopy (a bit taller, a bit wider) – a UI-side custom profile.
 */
const BOATS = [
  { ui: "xuong", preset: "xuong", name: "Xuồng / vỏ lãi" },
  { ui: "tacrang", preset: "xuong", name: "Tắc ráng", tweak: (p) => ({ ...p, air_draft_m: +(p.air_draft_m + 0.5).toFixed(1), beam_m: Math.max(p.beam_m, 2.2), speed_kmh: Math.min(p.speed_kmh, 14) }) },
  { ui: "ghe", preset: "ghe", name: "Ghe hàng" },
  { ui: "salan", preset: "salan", name: "Sà lan" },
];

const THEME_COLORS = { day: "#ffffff", sun: "#ffffff", night: "#131517" }; // --surface, behind the status bar

const state = {
  meta: null,
  settings: loadSettings(),
  vessel: loadVessel(),     // the chosen boat (the last one, or the one of a shared link)
  ownBoat: loadOwnBoat(),   // measurements entered by the user, null when there are none
  link: null,               // the shared link the app was opened with
  place: null,              // the part of the map it was opened on (?at, ?box), until the map is moved
  from: null,
  to: null,
  departNow: true,
  trip: null,               // what is on the route card: the boats and their routes, see newTrip()
  model: null,              // route of the chosen boat
  lastRequest: null,
  active: "to",
  searchCtl: null,
  searchQuery: "",
  results: [],
  serverOk: true,
  savedRoute: null,
  searchOpen: false,
  sheet: "peek",
  ambientLux: null,
  lastGps: null,
  lastGpsAt: 0,
  staticNoticeText: "",
};
const persistSettings = () => saveSettings(state.settings);

// ------------------------------------------------------------------------------------------
// boot

async function boot() {
  // Wire everything a finger can touch before the first network or native call: on a weak signal
  // the server probe alone takes seconds, and "Đi đâu?" must answer meanwhile.
  state.meta = FALLBACK_META;
  applyTheme();
  fillIcons();
  initSheets();
  navi.bindNavControls();
  bindPanel();
  bindSearch();
  bindPlanner();
  bindControls();
  bindConnectivity();
  initVessel();
  renderQuickRecents();
  await platform.initPlatform({
    onBack: handleHardwareBack,
    onAmbientLight: ({ lux }) => {
      if (typeof lux === "number" && Number.isFinite(lux)) {
        state.ambientLux = lux;
        if (state.settings.theme === "auto") applyTheme();
      }
    },
  });
  initVoice();
  registerServiceWorker();
  setInterval(applyTheme, 5 * 60 * 1000);
  if (state.settings.theme === "auto") platform.startLightSensor();

  // P2: Parse shareable URL query params (?from=...&to=...&v=...). A trip wins over a place (?at, ?box).
  const shared = parseShareUrl(location.search);
  const place = state.place = shared ? null : parsePlaceUrl(location.search);

  const apiReady = startApi();
  const mapReady = startMap(apiReady);

  if (shared) {
    state.link = shared;
    if (shared.vesselUi) {
      const boat = boatList().find((x) => x.ui === shared.vesselUi || x.preset === shared.vesselUi);
      if (boat) {
        useLinkVessel(shared, { preset: boat.preset, ui: boat.ui, ...boat.nums });
      } else if (shared.vesselUi === "custom" && shared.air_draft_m != null) {
        useLinkVessel(shared, { ...state.vessel, ui: "custom", air_draft_m: shared.air_draft_m });
      }
    }
    if (shared.from) setPoint("from", shared.from, { route: false, fly: false });
    if (shared.to) setPoint("to", shared.to, { route: false, fly: false });
  } else forgetOldPoints(); // a new visit is a new trip, and it starts where the user is

  state.savedRoute = await loadLastRoute();
  syncMenuDot();
  const activeNav = loadActiveNav();
  if (shared && state.from && state.to) {
    computeRoute();
  } else if (place) {
    // the last trip would move the map away from it; it stays in the menu
  } else if (activeNav && state.savedRoute && state.savedRoute.response?.result?.ok) {
    // P1-9: recover active navigation session after accidental page reload
    showSavedRoute();
    toast("Trang vừa tải lại nên dẫn đường bị ngắt.", 10000, {
      undoLabel: "Đi tiếp",
      onUndo: async () => {
        await mapReady;
        if (mv.getMap()) startNav(false);
        else toast(MAP_NOT_READY, 4500);
      },
    });
  } else if (!navigator.onLine && state.savedRoute) {
    showSavedRoute();
  }
  updateOfflineUi();

  Promise.all([apiReady, mapReady]).then(() => {
    if (!isStatic()) {
      setInterval(() => { if (navigator.onLine) api.health().catch(() => {}); }, 60000);
      return;
    }
    // the routing graph is large: let the first map tiles through before it
    const m = mv.getMap();
    if (m && !m.loaded()) m.once("idle", () => api.prefetch());
    else api.prefetch();
  });
  setInterval(() => {
    if (state.departNow) {
      $("#in-depart").value = toVnInputValue();
      renderDepart();
    }
  }, 30000);
  setPanel("peek");
}

/** Find the server and its presets in the background; until then FALLBACK_META is in use. */
async function startApi() {
  const showMode = () => {
    document.body.classList.toggle("static-mode", isStatic());
    renderDepart();
    updateOfflineUi();
    if (isStatic()) prepareStaticNotice();
  };
  onRemoteChange(showMode);
  await initApi();
  showMode();
  try {
    state.meta = await api.meta();
  } catch { /* keep the built-in one */ }
  $("#badge-mock").hidden = !state.meta.mock;
  initVessel({ final: true });
  showMode();
}

/** The map is there: the opening screen (js/splash.js) may go once the shark is back. It also goes by itself. */
const leaveSplash = () => window.camapSplash?.done();

const MAP_NOT_READY = "Bản đồ chưa tải xong. Chờ một chút rồi bấm lại.";
let mapStarting = false;

/** Load the map in the background. Safe to call again after a failure. */
async function startMap(apiReady = null) {
  if (mapStarting || mv.getMap()) return;
  mapStarting = true;
  $("#sheet-about > .body").append($("#about")); // out of the card that is about to go
  $("#map").innerHTML = "";
  const slow = [setTimeout(showMapStatus, 2500, "loading"), setTimeout(showMapStatus, 20000, "slow")];
  try {
    const downloaded = new Set((await listDownloaded()).keys());
    // The style URL normally comes with the meta, but a slow answer must not hold the map.
    if (apiReady) await Promise.race([apiReady, new Promise((r) => setTimeout(r, 1000))]);
    const meta = state.meta;
    await mv.initMap("map", {
      meta,
      styleUrl: meta.style_url || "tiles/style.json",
      downloaded,
      offline: !navigator.onLine,
      view: state.place || loadRaw("view", null),
      on: {
        onPick: async (which, ll) => {
          setPoint(which, { lonlat: ll, label: coordLabel(ll) }, { reverse: true, route: true });
          // P1-2: tapping 'Đến đây' on map popup immediately routes from GPS (or prompts for start)
          if (which === "to" && !state.from) await routeFromGpsOrPrompt();
        },
        onDragPoint: (which, ll) => setPoint(which, { lonlat: ll, label: coordLabel(ll) }, { reverse: true, route: true, fly: false }),
        onBasemap: showMapStatus,
        isNavigating: navi.isNavigating,
        onUserPan: navi.userPanned,
        onMoveEnd: debounce(() => {
          keepView();
          if (!state.place) return;
          state.place = null; // from now on a reload shows what the user was looking at, not the place of the link again
          history.replaceState(history.state, "", withoutPlace(location.href));
        }, 500),
        onRotate: (bearing) => {
          const btn = $("#btn-compass");
          if (btn) {
            const rotated = Math.abs(bearing) > 2;
            btn.hidden = !rotated;
            const i = btn.querySelector("i");
            if (i) i.style.transform = `rotate(${-bearing}deg)`;
          }
        },
      },
    });
    applyTheme(); // before the map draws its first frame: no white flash at night
    if (state.place) keepView();
    showMapStatus("ok");
    if (mv.getMap().loaded()) leaveSplash();
    else mv.getMap().once("idle", leaveSplash);
    for (const [k, on] of Object.entries(state.settings.layers)) panels.applyLayer(k, on);
  } catch (e) {
    console.error(e);
    showMapStatus("ok");
    showMapInitError(e);
  } finally {
    slow.forEach(clearTimeout);
    mapStarting = false;
  }
}

/** What the map shows now is where the next visit starts. */
function keepView() {
  const m = mv.getMap();
  if (m) save("view", { center: m.getCenter().toArray(), zoom: m.getZoom() });
}

let mapStatus = "ok";
let mapRetryTimer = null;

/** Small notice over the map: "loading" | "slow" | "error" (parts missing) | "retrying" | "ok". */
function showMapStatus(status) {
  if (status === mapStatus) return;
  mapStatus = status;
  writeMapStatus();
  // hands may be busy or wet: also try again without a tap ("online" covers a lost connection)
  clearTimeout(mapRetryTimer);
  if (status === "error") mapRetryTimer = setTimeout(() => { if (navigator.onLine) mv.retryBasemap(); }, 20000);
}

function writeMapStatus() {
  const text = {
    loading: "Đang tải bản đồ…",
    slow: "Mạng yếu, bản đồ tải lâu.",
    error: navigator.onLine ? "Còn chỗ bản đồ chưa tải được." : "Đang mất mạng, chỗ này chưa tải bản đồ về máy.",
    retrying: "Đang tải lại bản đồ…",
  }[mapStatus];
  $("#map-status").hidden = !text;
  if ($("#map-status-text").textContent !== (text || "")) $("#map-status-text").textContent = text || ""; // written again, it is read out again
  $("#btn-map-status").hidden = mapStatus !== "slow" && mapStatus !== "error";
  $("#badge-offline").hidden = navigator.onLine || mapStatus === "error"; // that notice says it already, and the map needs the room
}

function retryMap() {
  if (mv.getMap()) mv.retryBasemap();
  else startMap();
}

function registerServiceWorker() {
  if (platform.isNative()) return;
  if (!("serviceWorker" in navigator)) return;
  navigator.serviceWorker.register("sw.js", { scope: "./" }).catch((e) => console.warn("SW registration failed", e));
}

// ------------------------------------------------------------------------------------------
// Back: browser button (history entries, see BackStack) and Android hardware button

const hasRoute = () => document.body.classList.contains("has-route");

/** Close the top layer. False when only the Home map is left. */
function dismissTopLayer() {
  if (gpsWaiting()) leaveGpsWait();
  else if (sheetOpen()) closeSheet();
  else if (state.searchOpen) closeSearchSheet();
  else if (navi.isNavigating()) navi.handleBack();
  else if (hasRoute()) clearTrip();
  else return false;
  return true;
}

const backStack = new BackStack({
  history: window.history,
  layers: () => [gpsWaiting(), sheetOpen(), state.searchOpen, navi.isNavigating(), hasRoute()].filter(Boolean).length,
  dismiss: dismissTopLayer,
});
window.addEventListener("popstate", (e) => backStack.onPop(e.state));
document.addEventListener("click", () => backStack.sync());

function handleHardwareBack() {
  const onlyRoute = hasRoute() && !sheetOpen() && !state.searchOpen && !navi.isNavigating();
  if (onlyRoute && state.sheet !== "peek") {
    setPanel("peek");
    return true;
  }
  if (dismissTopLayer()) return true;
  platform.minimizeApp();
  return false;
}

// ------------------------------------------------------------------------------------------
// static build info (moved inside Menu & Layers sheet, never blocks Home map)

const vnDate = (iso) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || "");
  return m ? `${m[3]}/${m[2]}/${m[1]}` : "";
};

async function prepareStaticNotice() {
  const cfg = window.CAMAP_CONFIG || {};
  const st = (state.meta && state.meta.static) || {};
  const dataVersion = cfg.dataVersion || st.data_version || "";
  let untilMs = Date.parse(st.gates_valid_until || "");
  try {
    const info = await api.timelineInfo();
    if (info && info.validUntil) untilMs = info.validUntil;
  } catch { /* ignore */ }
  let gates = "chưa có lịch cống tính sẵn";
  if (Number.isFinite(untilMs)) {
    const v = toVnInputValue(new Date(untilMs));
    gates = v.slice(11, 16) === "00:00"
      ? `lịch cống tính sẵn tới hết ${vnDate(toVnInputValue(new Date(untilMs - 60000))).slice(0, 5)}`
      : `lịch cống tính sẵn tới ${v.slice(11, 16)} ${vnDate(v).slice(0, 5)}`;
  }
  state.staticNoticeText = isRemote()
    ? "Đang tìm đường bằng máy chủ caMap, có tính con nước, cống đóng mở và bản tin mới nhất. Mất mạng thì app tự tìm ngay trên máy, không tính con nước."
    : `Đang tìm đường ngay trên máy. Chưa tính con nước, coi như nước đang cao (H5); ${gates}. Dữ liệu ngày ${vnDate(dataVersion) || dataVersion}.`;
}

// ------------------------------------------------------------------------------------------
// connectivity

function bindConnectivity() {
  window.addEventListener("online", () => { updateOfflineUi(); if (!isStatic()) api.health().catch(() => {}); retryMap(); toast("Đã có mạng lại."); });
  window.addEventListener("offline", () => { updateOfflineUi(); toast("Mất mạng, đang dùng dữ liệu có sẵn trong máy."); });
  onServerStatus((ok) => { state.serverOk = ok; updateOfflineUi(); });
}

function updateOfflineUi() {
  const offline = !navigator.onLine;
  writeMapStatus();
  $("#badge-server").hidden = offline || state.serverOk !== false;
  const noRouting = !isStatic() && (offline || state.serverOk === false);
  $("#offline-route-note").hidden = !noRouting;
  const [short, long] = offline
    ? ["Đang mất mạng, chưa tìm đường mới được.", "Đang mất mạng, mà tìm đường phải có máy chủ caMap. Bản đồ đã tải và tuyến đã lưu vẫn xem được."]
    : ["Mất kết nối máy chủ, chưa tìm đường mới được.", "Chưa kết nối được máy chủ caMap nên chưa tìm đường được. Bản đồ đã tải và tuyến đã lưu vẫn xem được."];
  $("#offline-route-note").innerHTML = `<span class="peek-only">${short}</span><span class="open-only">${long}</span>`;
  if (document.body.classList.contains("has-route")) setPanel(state.sheet); // the note takes a line of the folded sheet
}

function syncMenuDot() {
  const dot = $("#menu-dot");
  if (dot) dot.hidden = !state.savedRoute;
}

// ------------------------------------------------------------------------------------------
// panel: left column on a wide screen, bottom sheet on a phone (peek / half / full)

const SHEET_MODES = ["peek", "half", "full"];
/** Of the window, for the folded sheet; the rest is for the map. A low phone needs more, and so does a boat that cannot go: it has places to list. */
const peekShare = () => ($("#result .fail-head") ? 0.5 : window.innerHeight < 700 ? 0.55 : 0.45);

/** Pulled up all the way, the sheet leaves a strip of map: it can still be pulled down, and the OpenStreetMap line stays in sight. */
const fullHeight = () => {
  const statusBar = Math.max(0, ($("#map-top")?.offsetTop || 0) - 12); // the top of the map leaves 12 px under it
  return Math.max(260, Math.round(window.innerHeight - statusBar - 24 - ($("#osm")?.offsetHeight || 16)));
};

function sheetHeights() {
  const H = window.innerHeight;
  const full = fullHeight();
  const share = Math.floor(H * peekShare());
  // Too much for the folded sheet: the time of the trip and the departure share a row. What is still too much is scrolled to.
  $("#panel").classList.remove("tight");
  let natural = peekHeight();
  if (natural > share) { $("#panel").classList.add("tight"); natural = peekHeight(); }
  const peek = Math.min(natural, share, full);
  const half = Math.min(full, Math.max(peek + 60, Math.round(H * 0.56)));
  return { peek, half, full, over: natural - peek };
}

/** Height of the folded sheet: its handle, the trip (or why there is none) and the buttons. */
function peekHeight() {
  const mode = document.body.dataset.sheet;
  document.body.dataset.sheet = "peek"; // the buttons stand on a shorter sentence when folded
  const h = ["#panel-handle", "#offline-route-note", "#result [data-peek]", "#result .foot"]
    .reduce((sum, sel) => sum + ($(sel)?.getBoundingClientRect().height || 0), 0);
  document.body.dataset.sheet = mode || "peek";
  return Math.max(150, Math.ceil(h));
}

function setPanel(mode) {
  if (!SHEET_MODES.includes(mode)) mode = "peek";
  state.sheet = mode;
  document.body.dataset.sheet = mode;
  const panel = $("#panel");
  for (const m of SHEET_MODES) panel.classList.toggle(m, m === mode);
  if (!isMobile()) { panel.style.removeProperty("--sheet-h"); return; }
  const hs = sheetHeights();
  panel.style.setProperty("--sheet-h", hs[mode] + "px");
  // large text on a small phone: what does not fit is scrolled to, and the handle moves the sheet
  panel.classList.toggle("over", mode === "peek" && hs.over > 0);
  if (mode === "peek") $("#panel-scroll").scrollTop = 0;
  placeToast();
}

function bindPanel() {
  const panel = $("#panel");
  const handle = $("#panel-handle");
  const cycle = () => setPanel(state.sheet === "peek" ? "half" : state.sheet === "half" ? "full" : "peek");
  handle.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); cycle(); } });

  let drag = null;
  let suppressClick = false;
  panel.addEventListener("pointerdown", (e) => {
    if (!isMobile() || e.button > 0) return;
    // folded, the whole card moves the sheet, buttons included: a drag is not a tap
    const grab = e.target.closest(".handle, [data-grab]")
      || (state.sheet === "peek" && !panel.classList.contains("over") && !e.target.closest("input, select, textarea"));
    if (!grab) return;
    drag = { x0: e.clientX, y0: e.clientY, h0: panel.getBoundingClientRect().height, t0: performance.now(), active: false, id: e.pointerId, onHandle: !!e.target.closest(".handle") };
  });
  window.addEventListener("pointermove", (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const dy = e.clientY - drag.y0;
    if (!drag.active) {
      if (Math.abs(e.clientX - drag.x0) > Math.max(8, Math.abs(dy))) { drag = null; return; } // sideways: chips and tabs scroll
      if (Math.abs(dy) < 8) return;
      drag.active = true;
      panel.classList.add("dragging");
      try { panel.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    }
    const h = Math.max(96, Math.min(fullHeight(), drag.h0 - dy));
    panel.style.setProperty("--sheet-h", h + "px");
  });
  const end = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const d = drag;
    drag = null;
    if (!d.active) {
      if (d.onHandle && e.type === "pointerup") cycle();
      return;
    }
    suppressClick = true;
    setTimeout(() => { suppressClick = false; }, 50);
    panel.classList.remove("dragging");
    const dy = e.clientY - d.y0;
    const v = dy / Math.max(1, performance.now() - d.t0);
    const hs = sheetHeights();
    const h = d.h0 - dy;
    let mode;
    if (v < -0.5) mode = h > hs.half + 20 ? "full" : "half";
    else if (v > 0.5) mode = h < hs.half - 20 ? "peek" : "half";
    else mode = SHEET_MODES.reduce((a, b) => (Math.abs(hs[b] - h) < Math.abs(hs[a] - h) ? b : a), "peek");
    setPanel(mode);
  };
  window.addEventListener("pointerup", end);
  window.addEventListener("pointercancel", end);
  panel.addEventListener("click", (e) => { if (suppressClick) { e.stopPropagation(); e.preventDefault(); } }, true);

  const ro = new ResizeObserver(() => {
    document.body.style.setProperty("--panel-bottom", isMobile() ? panel.getBoundingClientRect().height + "px" : "0px");
  });
  ro.observe(panel);
  // on a wide screen the two ends of the trip stand at the top of the same column
  new ResizeObserver(() => {
    const h = $("#route-top").getBoundingClientRect().bottom;
    if (h > 0) document.body.style.setProperty("--ends-bottom", `${Math.round(h) + 8}px`);
  }).observe($("#route-top"));
  new ResizeObserver(() => mv.keepInSight()).observe($("#badges"));
  let lastMobile = isMobile();
  window.addEventListener("resize", debounce(() => {
    if (isMobile() !== lastMobile) { lastMobile = isMobile(); }
    setPanel(state.sheet);
    mv.updatePadding();
  }, 150));
  panel.addEventListener("transitionend", (e) => { if (e.target === panel) mv.updatePadding(); });
}

// ------------------------------------------------------------------------------------------
// Home: recent places. Search page: one field for either end of the trip

function renderQuickRecents() {
  const wrap = $("#quick-recents");
  if (!wrap) return;
  const list = recentPlaces().slice(0, 4);
  if (!list.length) {
    wrap.hidden = true;
    wrap.innerHTML = "";
    return;
  }
  wrap.hidden = false;
  wrap.innerHTML = list.map((r, i) => `
    <button class="chip map" type="button" data-qrecent="${i}">${uiSvg(KIND_ICON[r.kind] || "clock")}<span class="clip">${esc(r.label)}</span></button>`).join("");
}

const SEARCH_HINT = "Tìm bến, chợ, sông, cầu";

/** Search for one end of the trip. What is typed changes nothing until a place is chosen. */
function openSearchSheet(focusWhich = "to") {
  state.searchOpen = true;
  backStack.sync();
  document.body.classList.add("search-open");
  $("#search-sheet").hidden = false;
  placeToast();
  if (focusWhich === "to" && !state.from) askPositionEarly();
  searchFor(focusWhich);
}

/** The search bar of the map, as in Google Maps: only the destination is asked for, the trip starts where the user is. */
function searchDestination() {
  setPoint("to", null); // of a trip that is no longer on the screen
  openSearchSheet("to");
}

function searchFor(which) {
  state.active = which;
  const input = $("#in-q");
  const name = which === "from" ? "Điểm đi" : "Điểm đến";
  $("#search-sheet").setAttribute("aria-label", `Tìm ${name.toLowerCase()}`);
  input.setAttribute("aria-label", name);
  input.placeholder = which === "from" ? "Tìm điểm đi" : SEARCH_HINT;
  input.value = state[which] ? state[which].label : "";
  showSuggestions();
  setTimeout(() => { input.focus(); input.select?.(); }, 40);
}

function closeSearchSheet() {
  state.searchOpen = false;
  document.body.classList.remove("search-open");
  placeToast();
  $("#search-sheet").hidden = true;
  if (state.searchCtl) state.searchCtl.abort();
  clearResults();
  document.activeElement?.blur?.();
  syncRouteTop();
}

/** Before anything is typed: the two shortcuts and the recent places. */
function showSuggestions() {
  if (state.searchCtl) state.searchCtl.abort();
  state.searchQuery = "";
  const recs = recentPlaces().slice(0, 6).map((r) => ({
    name: r.label,
    kind: r.kind || "recent",
    lon: r.lonlat[0],
    lat: r.lonlat[1],
    detail: r.detail || "",
  }));
  renderResults(recs, recs.length ? "" : "Gõ tên bến, chợ, sông hoặc cầu.", { shortcuts: true });
}

function syncRouteTop() {
  const rt = $("#route-top");
  if (!rt) return;
  const show = document.body.classList.contains("has-route") && !navi.isNavigating() && !state.searchOpen;
  rt.hidden = !show;
  if (show) {
    $("#rt-from-ico").innerHTML = `<span class="${isGpsPoint(state.from) ? "me-dot" : "start-dot"}"></span>`;
    $("#rt-from").textContent = (state.from && state.from.label) || "Điểm đi";
    $("#rt-to").textContent = (state.to && state.to.label) || "Điểm đến";
  }
  backStack.sync();
}

function bindSearch() {
  $("#search-pill").addEventListener("click", () => {
    platform.haptic("click");
    searchDestination();
  });
  $("#quick-recents").addEventListener("click", async (e) => {
    const b = e.target.closest("[data-qrecent]");
    if (!b) return;
    platform.haptic("click");
    const rec = recentPlaces()[+b.dataset.qrecent];
    if (!rec) return;
    setPoint("to", { lonlat: rec.lonlat, label: rec.label }, { route: false, fly: false });
    if (state.from) computeRoute(); // picked on the map a moment ago
    else await routeFromGpsOrPrompt();
  });
  $("#btn-search-close").addEventListener("click", () => closeSearchSheet());
  $("#btn-pick-on-map").addEventListener("click", () => {
    closeSearchSheet();
    toast("Chạm giữ trên bản đồ để chọn điểm đi hoặc điểm đến.", 4500);
  });
  // P1-2: 'Vị trí của bạn' always fills start point ('from'), never destination
  $("#btn-search-myloc").addEventListener("click", () => useMyLocation("from"));

  // the two ends of the trip
  for (const b of $$("#route-top [data-edit]")) b.addEventListener("click", () => openSearchSheet(b.dataset.edit));
  $("#btn-route-more").addEventListener("click", openRouteMore);
  $("#btn-route-swap").addEventListener("click", swapPoints);
}

function swapPoints() {
  const f = state.from, t = state.to;
  setPoint("from", t, { route: false, fly: false });
  setPoint("to", f, { route: false, fly: false });
  if (state.from && state.to) {
    closeSearchSheet();
    computeRoute();
  }
}

/** Close the trip: back to the plain map. */
function clearTrip() {
  document.body.classList.remove("has-route"); // first: the calls below count open layers
  dropTrip();
  closeSearchSheet();
  setPoint("from", null);
  setPoint("to", null); // the boat of a shared link stops applying with its trip
  // P1-7: reset departure time to 'now' so a bad date never sticks across trips
  state.departNow = true;
  const dep = $("#in-depart");
  if (dep) dep.value = toVnInputValue();
  renderDepart();
  clearActiveNav();
  mv.setRoute(null);
  $("#result").innerHTML = "";
  syncRouteTop();
  setPanel("peek");
}

// ------------------------------------------------------------------------------------------
// planner: points, search, vessel, departure

function bindPlanner() {
  const input = $("#in-q");
  const typed = () => {
    if (input.value.trim()) debouncedSearch(input.value);
    else showSuggestions();
    $("#btn-search-clear").hidden = !input.value;
  };
  input.addEventListener("focus", () => { $("#btn-search-clear").hidden = !input.value; });
  input.addEventListener("input", typed);
  input.addEventListener("keydown", async (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      const q = input.value.trim();
      if (q.length < 2) return;
      if (state.searchQuery !== q) await runSearch(q);
      if (state.searchOpen && state.results.length) choose(state.results[0]);
    }
    if (e.key === "Escape") closeSearchSheet();
  });
  $("#btn-search-clear").addEventListener("click", () => {
    input.value = "";
    typed();
    input.focus();
  });
  $("#search-results").addEventListener("mousedown", (e) => e.preventDefault());
  $("#search-results").addEventListener("click", (e) => {
    const b = e.target.closest("[data-r]");
    if (b) choose(state.results[+b.dataset.r]);
  });

  // departure time (P1-7: clamp input to +/-60 days to match API bounds)
  const dep = $("#in-depart");
  syncDepartBounds();
  dep.value = toVnInputValue();
  dep.addEventListener("change", () => { state.departNow = !dep.value; departDirty = true; renderDepart(); });
  $("#btn-now").addEventListener("click", () => {
    state.departNow = true; dep.value = toVnInputValue(); departDirty = true; renderDepart();
  });
  $("#depart-quick").addEventListener("click", (e) => {
    const b = e.target.closest("[data-plus]");
    if (!b) return;
    state.departNow = false;
    dep.value = toVnInputValue(new Date(Date.now() + +b.dataset.plus * 60000));
    departDirty = true;
    renderDepart();
  });
  renderDepart();

  document.addEventListener("sheetclose", (e) => {
    if ((e.detail === "sheet-settings" || e.detail === "sheet-menu") && marginDirty) {
      marginDirty = false;
      if (state.from && state.to && state.trip) computeRoute();
    }
    if (e.detail === "sheet-depart" && departDirty) {
      departDirty = false;
      if (state.from && state.to) computeRoute();
    }
  });
}
let departDirty = false;

function departLabel() {
  const dep = $("#in-depart");
  if (state.departNow || !dep.value) return "Đi ngay";
  const today = toVnInputValue().slice(0, 10);
  const v = dep.value;
  return v.slice(0, 10) === today ? v.slice(11, 16) : `${v.slice(11, 16)} ${+v.slice(8, 10)}/${+v.slice(5, 7)}`;
}

function syncDepartBounds() {
  const dep = $("#in-depart");
  if (!dep) return;
  const spanMs = 60 * 86400 * 1000;
  dep.min = toVnInputValue(new Date(Date.now() - spanMs));
  dep.max = toVnInputValue(new Date(Date.now() + spanMs));
}

function renderDepart() {
  $("#btn-now").setAttribute("aria-pressed", String(state.departNow));
  const hint = $("#depart-hint");
  if (hint) {
    hint.textContent = isStatic() && !isRemote()
      ? "Bản web chưa tính con nước, coi như nước đang cao. Giờ đi chỉ dùng để xem cống đóng hay mở."
      : "Giờ đi quyết định con nước lớn hay ròng khi qua cầu, và cống đóng hay mở.";
  }
}

const debouncedSearch = debounce((q) => { if (state.searchOpen && $("#in-q").value === q) runSearch(q); }, 250);

function parseCoords(q) {
  const m = /^\s*(-?\d{1,3}(?:\.\d+)?)\s*[, ]\s*(-?\d{1,3}(?:\.\d+)?)\s*$/.exec(q);
  if (!m) return null;
  let a = +m[1], b = +m[2];
  if (a > 90 || (a > 30 && b < 30)) [a, b] = [b, a];
  if (Math.abs(a) > 90 || Math.abs(b) > 180) return null;
  return [b, a];
}

async function runSearch(q) {
  q = q.trim();
  if (state.searchCtl) state.searchCtl.abort();
  if (q.length < 2) { showSuggestions(); return; }
  const out = [];
  const ll = parseCoords(q);
  if (ll) out.push({ name: `${ll[1].toFixed(5)}, ${ll[0].toFixed(5)}`, kind: "coord", lon: ll[0], lat: ll[1], detail: "Tọa độ" });
  for (const r of searchRecents(q).slice(0, 3)) out.push({ name: r.label, kind: "recent", lon: r.lonlat[0], lat: r.lonlat[1], detail: r.detail });
  const local = isStatic();
  if (!navigator.onLine && !local) {
    state.searchQuery = q;
    renderResults(out, "Đang mất mạng, chỉ tìm được trong nơi gần đây.");
    return;
  }
  renderResults(out, "Đang tìm…", { busy: true });
  const ctl = new AbortController();
  state.searchCtl = ctl;
  try {
    const m = mv.getMap();
    const res = await api.search(q, m ? m.getCenter().toArray() : null, ctl.signal);
    if (ctl.signal.aborted) return;
    // P1-18: dedupe by name + coords (~110 m) so distinct places with the same name stay visible
    const seen = new Set(out.map((x) => placeDedupeKey(x.name, [x.lon, x.lat])));
    for (const r of res || []) {
      const k = placeDedupeKey(r.name, [r.lon, r.lat]);
      if (!seen.has(k)) { seen.add(k); out.push(r); }
    }
    state.searchQuery = q;
    renderResults(out, out.length ? "" : "Không tìm thấy. Thử tên khác hoặc chọn trên bản đồ.");
  } catch (e) {
    if (ctl.signal.aborted) return;
    state.searchQuery = q;
    renderResults(out, e instanceof ApiError ? e.message : "Không tìm được. Thử lại sau.");
  }
}

/** The list under the search field. busy: rows are on their way, `msg` is then for the screen reader only. */
function renderResults(list, msg, { busy = false, shortcuts = false } = {}) {
  state.results = list;
  $("#search-shortcuts").hidden = !shortcuts;
  $("#btn-search-myloc").hidden = state.active !== "from"; // it is the start already: nothing to choose
  const ref = (state.lastGps && isFreshGps(state.lastGpsAt)) ? state.lastGps : (mv.getMap()?.getCenter().toArray() || null);
  $("#search-results").innerHTML = list.map((r, i) => {
    const dist = ref && r.lon != null && r.lat != null ? fmtDistance(haversine(ref, [+r.lon, +r.lat]), state.settings.units) : "";
    const sub = [KIND_VI[r.kind] || r.kind || "", r.kind === "coord" ? "" : String(r.detail || "").replace(/ · (?=[\d.,]+ km$)/, " · dài ")].filter(Boolean).join(" · ");
    return `<li><button class="row" type="button" data-r="${i}">
      <span class="lead">${uiSvg(KIND_ICON[r.kind] || "pin")}</span>
      <span class="txt"><span class="row-main"><span class="t-item clip">${esc(r.name)}</span><span class="t-body muted clip">${esc(sub)}</span></span>
      ${dist ? `<span class="end t-body tnum"><span class="sr">cách </span>${esc(dist)}</span>` : ""}</span></button></li>`;
  }).join("")
    + (busy ? `<li class="wait"><span class="sr" role="status">${esc(msg)}</span>${listSkeleton(3)}</li>`
      : msg ? `<li class="msg t-item" role="status">${esc(msg)}</li>` : "");
}

function clearResults() { state.results = []; $("#search-results").innerHTML = ""; }

const HERE = "Vị trí của bạn";
let positionAsked = null;

/** Where the phone is, as [lon, lat]. One question to the phone at a time, whoever asks. */
function currentPosition() {
  positionAsked ??= platform.getCurrentPosition().then((pos) => {
    state.lastGps = [pos.lon, pos.lat];
    state.lastGpsAt = Date.now();
    mv.setUserPosition(state.lastGps, null);
    return state.lastGps;
  }).finally(() => { positionAsked = null; });
  return positionAsked;
}

/** While the destination is being typed, and only when the phone may be asked without a question to the user. */
async function askPositionEarly() {
  if (isFreshGps(state.lastGpsAt)) return;
  try {
    if ((await navigator.permissions.query({ name: "geolocation" })).state === "granted") await currentPosition();
  } catch { /* asked again, aloud, once the destination is chosen */ }
}

/** A destination is chosen: go from where the user is. Only when the phone cannot tell, ask for the start. */
async function routeFromGpsOrPrompt() {
  const to = state.to;
  const waiting = () => state.to === to && !state.from; // nothing else was chosen meanwhile
  try {
    if (!isFreshGps(state.lastGpsAt)) {
      toast("Đang lấy vị trí của bạn…", 21000); // as long as the phone may take
      await currentPosition();
      if (!waiting()) return false;
      hideToast();
    }
    setPoint("from", { lonlat: state.lastGps, label: HERE, source: "gps" }, { route: true, fly: false });
    return true;
  } catch (err) {
    if (!waiting()) return false;
    openSearchSheet("from");
    toast(`${gpsDenied(err) ? "Bạn chưa cho app xem vị trí" : "Chưa lấy được vị trí của bạn"}. Chọn điểm đi trong danh sách hoặc trên bản đồ.`, 6000);
    return false;
  }
}

async function choose(r) {
  if (!r) return;
  platform.haptic("click");
  clearResults();
  const p = { lonlat: [+r.lon, +r.lat], label: r.name, kind: r.kind, detail: r.detail || "" };
  if (r.kind !== "coord") {
    addRecent(p);
    renderQuickRecents();
  }
  const which = state.active;
  setPoint(which, p, { route: false });
  if (which === "from" && !state.to) {
    searchFor("to");
    return;
  }
  closeSearchSheet();
  if (state.from) computeRoute();
  else await routeFromGpsOrPrompt();
}

function coordLabel(ll) { return `${ll[1].toFixed(5)}, ${ll[0].toFixed(5)}`; }

/** Set start/end. opts: route (auto-route when both set), reverse (look up a name), fly. */
function setPoint(which, p, { route = false, reverse = false, fly = true } = {}) {
  const source = p ? (p.source || (isGpsPoint(p) ? "gps" : undefined)) : undefined;
  state[which] = p ? { lonlat: p.lonlat, label: p.label, ...(source ? { source } : {}) } : null;
  mv.setEndpoint(which, p ? p.lonlat : null, { here: isGpsPoint(p) });
  syncRouteTop();
  if (!p) return;
  if (fly && !(state.from && state.to)) mv.flyTo(p.lonlat, 13);
  if (reverse && (navigator.onLine || isStatic())) {
    api.reverse(p.lonlat).then((rv) => {
      if (!rv || (state[which] !== null && state[which].lonlat !== p.lonlat)) return;
      const name = rv.waterway ? `${rv.waterway}${rv.place ? " – " + rv.place : ""}` : rv.place;
      if (name && state[which]) {
        state[which].label = name;
        syncRouteTop();
      }
    }).catch(() => {});
  }
  if (route && state.from && state.to) {
    closeSearchSheet();
    computeRoute();
  }
}

async function useMyLocation(which) {
  toast("Đang lấy vị trí…", 6000);
  try {
    const pos = await platform.getCurrentPosition();
    const ll = [pos.lon, pos.lat];
    state.lastGps = ll;
    state.lastGpsAt = Date.now();
    toast(`Đã lấy vị trí (sai số khoảng ${Math.round(pos.accuracy || 0)} m).`);
    mv.setUserPosition(ll, null);
    if (which) setPoint(which, { lonlat: ll, label: HERE, source: "gps" }, { route: true });
    else mv.flyTo(ll, 14);
    if (which === "from" && state.searchOpen && !state.to) searchFor("to");
  } catch (err) {
    const denied = err && (err.code === 1 || /permission|denied/i.test(String(err.message)));
    toast(denied ? "Bạn chưa cho app xem vị trí." : "Không lấy được vị trí. Hãy thử lại ngoài trời.", 5000);
  }
}

// ---- vessel ----
let marginDirty = false;
const VFIELDS = { air_draft_m: "#v-air", draft_m: "#v-draft", beam_m: "#v-beam", speed_kmh: "#v-speed" };

function presets() { return (state.meta && state.meta.presets) || FALLBACK_META.presets; }

function boatList() {
  const ps = presets();
  const list = BOATS.filter((b) => ps[b.preset]).map((b) => ({ ...b, nums: (b.tweak || ((x) => x))(pickNums(ps[b.preset])) }));
  for (const [k, p] of Object.entries(ps)) {
    if (!BOATS.some((b) => b.preset === k)) list.push({ ui: k, preset: k, name: p.label || k, nums: pickNums(p) });
  }
  return list;
}

function initVessel(opts) {
  // runs again when the server's presets arrive: a shared link may be open by then
  const key = state.ownVessel ? "ownVessel" : "vessel";
  const v = resolveVessel(state[key], boatList(), opts);
  // measurements saved before the list of boats existed, or a named boat with other numbers than today
  if (v.ui === "custom" && !state.ownBoat) saveOwnBoat(state.ownBoat = v);
  state[key] = v.ui === "custom" ? state.ownBoat : v;
}

function pickNums(p) {
  return { air_draft_m: p.air_draft_m, draft_m: p.draft_m, beam_m: p.beam_m, speed_kmh: p.speed_kmh };
}

function vesselName(v) {
  if (v.ui === "custom") return OWN_BOAT_NAME;
  const b = boatList().find((x) => x.ui === v.ui);
  return b ? b.name : (presets()[v.preset] || {}).label || v.preset;
}

const vesselText = (v) => `${vesselName(v)} cao ${numVi(v.air_draft_m, 1)} m`;

/** The boats offered for a trip: the one of a shared link when it has its own measurements, the user's own, then the usual ones. */
function boatChoices() {
  const out = [];
  if (state.ownVessel && state.vessel.ui === "custom") out.push({ key: "link", name: "Ghe trong link", vessel: state.vessel });
  if (state.ownBoat) out.push({ key: "custom", name: OWN_BOAT_NAME, vessel: state.ownBoat });
  for (const b of boatList()) out.push({ key: b.ui, name: b.name, vessel: { preset: b.preset, ui: b.ui, ...b.nums } });
  const key = chosenKey();
  if (!out.some((o) => o.key === key)) out.unshift({ key, name: vesselName(state.vessel), vessel: state.vessel });
  return out;
}

function chosenKey() {
  const v = state.vessel;
  return v.ui === "custom" && state.ownVessel ? "link" : v.ui || v.preset;
}

/** Measurements of the user's own boat; nothing changes until the button is pressed. */
function openVessel() {
  let draft = { ...(state.ownBoat || state.ownVessel || state.vessel), ui: "custom" };
  const show = (k, input) => { input.value = String(draft[k]).replace(".", ","); };
  for (const [k, sel] of Object.entries(VFIELDS)) show(k, $(sel));
  $("#v-margin").textContent = `${numVi(state.settings.safety_margin_m ?? state.meta.safety_margin_m ?? 0.5, 1)} m`;
  const setField = (k, raw, input) => {
    const v = parseDecimalVi(raw);
    if (!Number.isFinite(v) || v <= 0) {
      show(k, input);
      toast("Chưa hiểu số vừa nhập, vẫn giữ số cũ. Nhập kiểu 2,5.", 4500);
      return;
    }
    const min = +(input.dataset.min || input.min) || 0.1, max = +(input.dataset.max || input.max) || 99;
    const val = roundVesselField(k, v, min, max);
    if (k !== "speed_kmh" && val > v && val > min) toast(`Đã làm tròn lên ${numVi(val, 1)} m cho chắc.`);
    draft = { ...draft, [k]: val };
    show(k, input);
  };
  for (const [k, sel] of Object.entries(VFIELDS)) {
    $(sel).onchange = (e) => setField(k, e.target.value, e.target);
  }
  $("#vessel-fields").onclick = (e) => {
    const b = e.target.closest("[data-step]");
    if (!b) return;
    const input = document.getElementById(b.dataset.step);
    const k = Object.keys(VFIELDS).find((x) => VFIELDS[x] === "#" + b.dataset.step);
    setField(k, (parseDecimalVi(input.value) || 0) + +b.dataset.d, input);
  };
  $("#vessel-done").onclick = () => {
    platform.haptic("click");
    closeSheet();
    state.ownBoat = draft;
    saveOwnBoat(draft);
    chooseBoat("custom", draft);
    const trip = state.trip;
    if (!trip) return;
    if (trip.single) { computeRoute(); return; }
    syncOwnBoat(trip);
    trip.selected = "custom";
    showCard({ keepPanel: true });
    fillTrip(trip);
  };
  openSheet("sheet-vessel");
}

/** Remember the chosen boat. The one of a shared link is never saved: it is somebody else's. */
function chooseBoat(key, vessel) {
  if (key === "link") { useLinkVessel(state.link, vessel); return; }
  state.vessel = vessel;
  saveVessel(vessel);
}

// ------------------------------------------------------------------------------------------
// routing

/**
 * A trip and the boats that could make it, as the travel modes in Google Maps.
 * options: [{ key, name, vessel, body, response, model, error }] – no model and no error: not computed yet.
 * They are computed one after another, the chosen one first: the server and the router in the browser both
 * work on one search at a time. `single`: a saved or rerouted trip, known for one boat only.
 */
function newTrip(maxWaitMin) {
  return {
    from: state.from, to: state.to, ctl: new AbortController(), maxWaitMin,
    base: buildRequest(maxWaitMin ? { max_wait_min: maxWaitMin } : {}),
    depart: { now: state.departNow, input: $("#in-depart").value, label: departLabel() },
    options: boatChoices(), selected: chosenKey(), single: false, savedLabel: null,
  };
}

function singleTrip({ name, vessel, body, response, model, savedLabel = null }) {
  return {
    from: state.from, to: state.to, ctl: new AbortController(), maxWaitMin: null, base: body,
    depart: { now: false, input: "", label: `Đi ${fmtClock(model.result.departure)}` },
    options: [{ key: "single", name, vessel, body, response, model }], selected: "single", single: true, savedLabel,
  };
}

const chosen = (trip = state.trip) => trip && trip.options.find((o) => o.key === trip.selected);
const answered = (trip) => !!trip && trip.options.some((o) => o.model);

let tripBehind = null; // {trip, nodes, onclick}: the card a running search has covered (null: there was none)

function dropTrip() {
  if (state.trip) state.trip.ctl.abort();
  state.trip = null;
  state.model = null;
  tripBehind = null;
}

const vesselBody = (v, margin) => ({ preset: v.preset, air_draft_m: v.air_draft_m, draft_m: v.draft_m, beam_m: v.beam_m, speed_kmh: v.speed_kmh, safety_margin_m: margin });
const safetyMargin = () => state.settings.safety_margin_m ?? state.meta.safety_margin_m ?? 0.5;

function buildRequest(extra = {}) {
  return {
    from: state.from.lonlat.map((x) => +x.toFixed(6)),
    to: state.to.lonlat.map((x) => +x.toFixed(6)),
    depart: state.departNow ? inputToIso(toVnInputValue()) : inputToIso($("#in-depart").value),
    vessel: vesselBody(state.vessel, safetyMargin()),
    ...extra,
  };
}

/** position: asks the phone; null when the user would rather not wait. */
async function ensureFreshGpsEndpoints(position) {
  for (const which of ["from", "to"]) {
    const pt = state[which];
    if (pt && isGpsPoint(pt) && !isFreshGps(state.lastGpsAt)) {
      try {
        if (!position) toast("Đang cập nhật vị trí GPS mới…", 5000);
        const pos = await (position || platform.getCurrentPosition)();
        if (!pos) return false;
        if (!position) hideToast();
        const ll = [pos.lon, pos.lat];
        state.lastGps = ll;
        state.lastGpsAt = Date.now();
        mv.setUserPosition(ll, null);
        setPoint(which, { lonlat: ll, label: HERE, source: "gps" }, { route: false, fly: false });
      } catch {
        toast("Vị trí GPS đã cũ hơn 1 phút mà chưa lấy được vị trí mới. Hãy tự chọn điểm đi.", 5500);
        setPoint(which, null);
        openSearchSheet(which);
        return false;
      }
    }
  }
  return true;
}

/** The user's own boat has new measurements: its old route no longer counts. */
function syncOwnBoat(trip) {
  if (!state.ownBoat || trip.single) return;
  const i = trip.options.findIndex((o) => o.key === "custom");
  if (i >= 0 && sameVessel(trip.options[i].vessel, state.ownBoat)) return;
  trip.options.splice(Math.max(i, 0), i < 0 ? 0 : 1, { key: "custom", name: OWN_BOAT_NAME, vessel: state.ownBoat });
}

/** "Hủy": back to the card that was there, with its own endpoints and departure time. */
function restoreTrip({ trip, nodes, onclick }) {
  const model = chosen(trip).model;
  trip.ctl = new AbortController();
  state.trip = trip;
  for (const which of ["from", "to"]) setPoint(which, trip[which], { route: false, fly: false });
  if (!trip.single) {
    state.departNow = trip.depart.now;
    $("#in-depart").value = trip.depart.now ? toVnInputValue() : trip.depart.input;
    renderDepart();
  }
  // the boat may have been changed over the "searching" card
  syncOwnBoat(trip);
  if (!trip.single && trip.options.some((o) => o.key === chosenKey())) trip.selected = chosenKey();
  if (model && chosen(trip).model === model) {
    $("#result").replaceChildren(...nodes);
    $("#result").onclick = onclick;
    state.model = model;
    renderVehicles();
    setPanel("peek");
  } else showCard();
  $("#stale-margin")?.remove();
  const margin = trip.base.vessel.safety_margin_m;
  if (margin != null && +margin !== +safetyMargin()) {
    const note = document.createElement("div");
    note.id = "stale-margin";
    note.innerHTML = noticeHtml({
      tone: "warn", icon: "bridge", title: `Tuyến này chừa khoảng dư an toàn ${numVi(margin, 1)} m`,
      sub: `Bạn đang chọn ${numVi(safetyMargin(), 1)} m`, action: `<span><button class="btn" type="button">Tính lại</button></span>`,
    });
    note.querySelector("button").addEventListener("click", () => computeRoute());
    ($("#result .veh-panel") || $("#result")).prepend(note);
    setPanel("peek");
  }
  fillTrip(trip);
}

async function computeRoute({ maxWaitMin = null } = {}) {
  if (!state.from || !state.to) {
    toast("Chọn nơi đi và nơi đến trước.");
    openSearchSheet(state.to ? "from" : "to");
    return;
  }
  if (navi.isNavigating()) return;
  if (!(await ensureFreshGpsEndpoints())) return;
  if (haversine(state.from.lonlat, state.to.lonlat) < 30) {
    toast("Điểm đi và điểm đến gần như một chỗ (cách nhau dưới 30 m). Chọn lại một điểm.", 4500);
    return;
  }
  clearResults();
  const before = state.trip;
  if (before) before.ctl.abort();
  // a search started from a "searching" or error card inherits the card behind that one
  if (answered(before)) tripBehind = { trip: before, nodes: [...$("#result").childNodes], onclick: $("#result").onclick };
  const trip = newTrip(maxWaitMin);
  state.trip = trip;
  showCard();
  await fillTrip(trip);
  return state.trip === trip && !!state.model;
}

function cancelSearch() {
  const behind = tripBehind;
  dropTrip();
  if (behind) restoreTrip(behind);
  else clearTrip(); // the next one starts where the user is again
  syncRouteTop();
  toast("Đã hủy tìm đường.");
}

/** Compute the boats that have no answer yet, the chosen one first. Resolves as soon as that one is known. */
async function fillTrip(trip) {
  if (trip.single || trip.filling === trip.ctl) return; // already on it: the next round takes the chosen boat
  const { ctl } = trip;
  trip.filling = ctl;
  const next = () => {
    const left = ctl.signal.aborted ? [] : trip.options.filter((o) => !o.model && !o.error);
    return left.find((o) => o.key === trip.selected) || left[0];
  };
  const rest = async () => {
    for (let o = next(); o; o = next()) await computeOption(trip, o, ctl.signal);
    if (trip.filling === ctl) trip.filling = null;
  };
  const first = next();
  if (first) await computeOption(trip, first, ctl.signal);
  rest();
}

async function computeOption(trip, option, signal) {
  const body = { ...trip.base, vessel: vesselBody(option.vessel, trip.base.vessel.safety_margin_m) };
  const current = () => !signal.aborted && trip.options.includes(option); // its measurements may have been changed meanwhile
  try {
    const response = await api.route(body, signal, {
      onRemoteUpdate: (fresh) => {
        if (state.trip !== trip || !current()) return;
        if (option === chosen(trip) && navi.isNavigating()) return;
        Object.assign(option, { response: fresh, model: buildRouteModel(fresh) });
        optionReady(trip, option, { fit: false });
        if (option === chosen(trip)) toast("Đã cập nhật tuyến theo con nước mới nhất.");
      },
    });
    if (!current()) return;
    Object.assign(option, { body, response, model: buildRouteModel(response), error: null });
    if (state.trip === trip) tripBehind = null;
  } catch (e) {
    if (!current()) return;
    console.warn("caMap: route failed", e);
    // what stopped this boat would stop the others too: no point in asking again for each of them
    for (const o of trip.options) if (!o.model) o.error = e;
  }
  optionReady(trip, option);
}

function optionReady(trip, option, { fit = true } = {}) {
  if (state.trip !== trip) return;
  if (option !== chosen(trip) && !chosen(trip).error) {
    // the first answer, for a boat no longer chosen: from now on there is nothing to cancel
    if ($("#btn-cancel-route")) showCard();
    else renderVehicles();
    return;
  }
  showCard({ fit, keepPanel: !fit });
  saveChosenRoute();
}

/** Keep the route on screen for the next time without a signal. */
function saveChosenRoute() {
  const o = chosen();
  // P1-19: only overwrite saved route with a successful route, and record vesselLabel
  if (!o || !o.model || !o.model.ok || state.trip.single) return;
  state.savedRoute = { request: o.body, response: o.response, from: state.trip.from, to: state.trip.to, vesselLabel: optionText(o) };
  saveLastRoute(state.savedRoute).then(syncMenuDot);
}

const optionText = (o) => `${o.name} cao ${numVi(o.vessel.air_draft_m, 1)} m`;

/** A tap in the list. Boats already computed show at once. */
function selectVehicle(key) {
  const trip = state.trip;
  const option = trip && !trip.single && trip.options.find((o) => o.key === key);
  if (!option || (key === trip.selected && !option.error)) return;
  platform.haptic("click");
  option.error = null; // tapping a boat that failed tries again
  trip.selected = key;
  chooseBoat(key, option.vessel);
  showCard({ keepPanel: true });
  $(`#result [data-veh="${key}"]`)?.focus({ preventScroll: true });
  saveChosenRoute();
  fillTrip(trip);
}

function vehicleViews(trip) {
  return trip.options.map((o) => ({
    key: o.key, name: o.name, air: o.vessel.air_draft_m, ill: o.vessel.ui,
    result: o.model ? o.model.result : null, loading: !o.model && !o.error, selected: o.key === trip.selected,
    error: o.error ? "Chưa tính được, chạm để thử lại" : null,
  }));
}

/** A boat in the background is done: only its tab changes, open steps and the scroll position stay. */
function renderVehicles() {
  if (state.trip) patchVehicleList($("#result"), vehicleViews(state.trip), { units: state.settings.units });
}

/**
 * Boat of a shared link: `state.vessel` returns it only while the trip is the one in the link, and it is
 * never saved. Leaving that trip or choosing a boat brings back the user's own, kept in `state.ownVessel`
 * (null when the link's boat is not in use).
 */
function useLinkVessel(link, vessel) {
  let own = state.vessel;
  if (Object.keys(VFIELDS).every((k) => +own[k] === +vessel[k])) return;
  const inTrip = (p) => !p || [state.from, state.to].some((s) => s && String(s.lonlat) === String(p.lonlat));
  const active = () => !!vessel && inTrip(link.from) && inTrip(link.to);
  Object.defineProperties(state, {
    vessel: { configurable: true, enumerable: true, get: () => (active() ? vessel : own), set: (v) => { own = v; vessel = null; } },
    ownVessel: { configurable: true, get: () => (active() ? own : null), set: (v) => { own = v; } },
  });
}

/** Draw the card of the trip: the chosen boat's route, why it has none, or how far the search is. */
function showCard({ fit = true, keepPanel = false } = {}) {
  const trip = state.trip;
  const option = chosen(trip);
  const model = option.model || null;
  const own = trip.single ? null : state.ownVessel;
  state.model = model;
  if (model) state.lastRequest = option.body;
  const ctx = {
    units: state.settings.units,
    savedLabel: trip.savedLabel,
    departLabel: trip.depart.label,
    toLabel: trip.to && trip.to.label,
    vehicles: vehicleViews(trip),
    vehicleMore: trip.single ? "all" : null,
    vehicleName: option.name,
    linkLabel: option.key === "link" ? `cao ${numVi(option.vessel.air_draft_m, 1)} m` : optionText(option),
    ownVesselLabel: own ? vesselText(own) : null,
    onSelectVehicle: selectVehicle,
    onAllVessels: () => computeRoute(),
    onOwnVessel: () => selectVehicle(own.ui || own.preset),
    onFly: (p) => {
      mv.highlight(p);
      if (isMobile()) setPanel("peek");
      mv.flyTo(p, 15);
    },
    onOpenDepart: () => openSheet("sheet-depart"),
    onSetDepart: (iso) => {
      state.departNow = false;
      $("#in-depart").value = isoToVnInput(iso) || iso.slice(0, 16);
      renderDepart();
      computeRoute();
    },
    onLongerWait: (min) => computeRoute({ maxWaitMin: min }),
    onVessel: openVessel,
    onNavigate: (simulate) => startNav(simulate),
    onSteps: () => setPanel("full"),
    onEditTo: () => openSearchSheet("to"),
    onClose: clearTrip,
    onWhy: (why) => toast(why),
  };
  document.body.classList.add("has-route");
  syncRouteTop();
  // the first search keeps the old line until it has an answer: "Hủy" goes back to it
  try {
    if (model || !tripBehind) mv.setRoute(model);
    if (model) renderResult($("#result"), model, ctx);
  } catch (e) { // an answer we cannot draw: say so on the card instead of leaving it half done
    console.error("caMap: cannot draw the route", e);
    Object.assign(option, { model: null, error: e });
    showCard({ fit, keepPanel });
    return;
  }
  if (!model && option.error) showRouteError(trip, option, ctx);
  else if (!model) showSearching(trip, option, ctx);
  $('#veh-list [aria-selected="true"]')?.scrollIntoView?.({ block: "nearest", inline: "nearest" }); // five boats: the last tab may be out of sight
  setPanel(keepPanel && model ? state.sheet : "peek");
  if (fit && model) fitModel(model);
}

function showSearching(trip, option, ctx) {
  // once a boat has an answer there is nothing to go back to: tap that boat instead
  const cancel = answered(trip) ? "" : `<button class="btn big" id="btn-cancel-route" type="button">Hủy</button>`;
  renderWaiting($("#result"), { ...ctx, ownVesselLabel: null }, waitingBody(`Đang tìm đường cho ${option.name.toLowerCase()}…`),
    idleButton("go", "Bắt đầu đi", "Đang tìm đường. Chờ một chút.") + cancel);
  $("#btn-cancel-route")?.addEventListener("click", cancelSearch);
}

function showRouteError(trip, option, ctx) {
  const refused = errorKind(option.error) === "request";
  const end = refused ? endInError(option.error && option.error.message) : null;
  const wrongTime = refused && !end;
  const msg = errorText(option.error, "caMap gặp lỗi khi tìm đường. Bấm Thử lại; nếu vẫn lỗi, hãy tải lại trang.");
  // P1-7: always include quick recovery actions on route error cards
  renderWaiting($("#result"), ctx, noticeHtml({ tone: "danger", icon: "warn", title: "Chưa tính được tuyến", sub: msg }), end
    ? `<button class="btn primary big" type="button" id="btn-err-end">${uiSvg("search")}Đổi ${end === "from" ? "điểm đi" : "điểm đến"}</button>`
    : wrongTime
    ? `<button class="btn primary big" type="button" id="btn-err-now">${uiSvg("clock")}Đi ngay</button>
       <button class="btn big" type="button" id="btn-err-depart">Đổi giờ đi</button>`
    : `<button class="btn primary big" type="button" id="btn-err-retry">${uiSvg("sync")}Thử lại</button>`);
  $("#btn-err-retry")?.addEventListener("click", () => {
    if (answered(trip)) selectVehicle(option.key);
    else computeRoute({ maxWaitMin: trip.maxWaitMin });
  });
  $("#btn-err-end")?.addEventListener("click", () => openSearchSheet(end));
  $("#btn-err-now")?.addEventListener("click", () => {
    state.departNow = true;
    $("#in-depart").value = toVnInputValue();
    renderDepart();
    computeRoute();
  });
  $("#btn-err-depart")?.addEventListener("click", () => { syncDepartBounds(); openSheet("sheet-depart"); });
}

/** The ⋮ next to the two ends: what can be done with the trip, besides setting off. */
function openRouteMore() {
  const model = state.model;
  const need = (act) => (model && model.ok && model.line ? act() : toast("Chưa có tuyến đi được cho ghe này."));
  panels.openRouteMore({
    ready: !!(model && model.ok && model.line),
    tide: !(isStatic() && !isRemote()),
    onSim: () => need(() => startNav(true)),
    onFit: () => fitModel(model),
    onDepart: () => openSheet("sheet-depart"),
    onVessel: openVessel,
    onShare: () => shareRoute(model),
  });
}

async function shareRoute(model) {
  const r = (model && model.result) || {};
  const from = (state.from && state.from.label) || "Điểm đi";
  const to = (state.to && state.to.label) || "Điểm đến";
  const url = buildShareUrl(location.href, { from: state.from, to: state.to, vessel: chosen()?.vessel || state.vessel });
  const text = `caMap: ${from} → ${to} (${fmtDuration(r.duration_min)}, ${fmtDistance((r.distance_km || 0) * 1000, state.settings.units)}, tới nơi ${fmtClock(r.eta, r.departure)})`;
  try {
    if (navigator.share) {
      await navigator.share({ title: "Tuyến đường sông caMap", text, url });
      return;
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(`${text}\n${url}`);
      toast("Đã sao chép liên kết tuyến.");
      return;
    }
  } catch { /* user cancelled or denied */ }
  toast(text, 5000);
}

function fitModel(model) {
  if (model && model.line) return mv.fitTo(model.line.coords);
  const pts = [state.from && state.from.lonlat, state.to && state.to.lonlat].filter(Boolean);
  const r = (model && model.result) || {};
  for (const b of r.blocks_on_shortest_route || []) if (b.lon != null) pts.push([b.lon, b.lat]);
  if (pts.length) mv.fitTo(pts);
}

function showSavedRoute() {
  closeSheet();
  const s = state.savedRoute;
  if (!s || !s.response) { toast("Chưa có tuyến đã lưu."); return; }
  if (s.from) setPoint("from", s.from, { route: false, fly: false });
  if (s.to) setPoint("to", s.to, { route: false, fly: false });
  const v = toVnInputValue(new Date(s.savedAt || Date.now()));
  const vessel = { ...s.response.result?.vessel, ...s.request?.vessel };
  const name = String(s.vesselLabel || "Ghe").replace(/ cao [\d,.]+ m$/, "");
  dropTrip();
  state.trip = singleTrip({
    name, body: s.request || { vessel }, response: s.response, model: buildRouteModel(s.response),
    vessel: { ...vessel, ui: BOATS.find((b) => b.name === name)?.ui || "custom" },
    savedLabel: `${v.slice(11, 16)} ngày ${+v.slice(8, 10)}/${+v.slice(5, 7)}`,
  });
  showCard();
}

// ------------------------------------------------------------------------------------------
// navigation

async function startNav(simulate) {
  let model = state.model;
  if (!model || !model.line) { toast("Chưa có tuyến để dẫn đường."); return; }
  // P1-11: if route was planned for >15 min away from now, recompute for 'now' before live navigation
  const position = () => { const p = waitForGps(); backStack.sync(); return p; };
  const outOfDate = (m) => Math.abs(Date.now() - Date.parse(m.result?.departure || "")) > 15 * 60 * 1000;
  if (!simulate && state.from && state.to) {
    if (outOfDate(model)) {
      if (!(await ensureFreshGpsEndpoints(position))) return; // before the hour changes: leaving here leaves the trip as it was
      toast("Đang tính lại tuyến theo giờ hiện tại…", 4000);
      state.departNow = true;
      const dep = $("#in-depart");
      if (dep) dep.value = toVnInputValue();
      renderDepart();
      if (!(await computeRoute())) return;
      model = state.model;
      if (!model || !model.ok || !model.line) return;
    }
  }
  // P0-4: check GPS permission before entering live navigation so denied users never see a blank nav screen
  if (!simulate) {
    try {
      if (navigator.permissions && navigator.permissions.query) {
        const perm = await navigator.permissions.query({ name: "geolocation" });
        if (perm && perm.state === "denied") {
          toast("Bạn đã tắt quyền vị trí. Vào Cài đặt trình duyệt / điện thoại → Quyền → Vị trí → Cho phép caMap, rồi thử lại.", 6500);
          return;
        }
      }
    } catch { /* permissions API optional */ }
    if (!state.lastGps || !isFreshGps(state.lastGpsAt)) {
      try {
        const pos = await position(); // stays on the screen until there is one
        if (!pos) return;
        state.lastGps = [pos.lon, pos.lat];
        state.lastGpsAt = Date.now();
        mv.setUserPosition(state.lastGps, null);
      } catch (err) {
        toast(
          gpsDenied(err)
            ? "Bạn đã tắt quyền vị trí. Vào Cài đặt trình duyệt / điện thoại → Quyền → Vị trí → Cho phép caMap, rồi thử lại."
            : "Không lấy được tín hiệu GPS. Hãy ra chỗ thoáng hoặc dùng “Chạy thử” trong menu ⋮.",
          6500,
        );
        return;
      }
      if (state.from && state.to && outOfDate(model)) { state.lastGpsAt = 0; startNav(false); return; } // a very long wait: the hour of the trip has gone by
    }
  }
  platform.haptic("turn");
  navi.startNavigation({
    model,
    simulate,
    settings: state.settings,
    speedKmh: chosen().vessel.speed_kmh || state.vessel.speed_kmh,
    saveSettings: persistSettings,
    reroute: async (lonlat) => {
      if (!navigator.onLine && !isStatic()) throw new Error("đang mất mạng, chưa tìm lại đường được.");
      const body = { ...(state.lastRequest || buildRequest()), from: lonlat.map((x) => +x.toFixed(6)), depart: inputToIso(toVnInputValue()) };
      const resp = await api.route(body);
      return Object.assign(buildRouteModel(resp), { request: body, response: resp });
    },
    onReroute: (m, lonlat) => {
      mv.setRoute(m);
      if (simulate) return; // a trial run must not replace the planned trip
      const { name, vessel } = chosen();
      dropTrip(); // the other boats were computed from the old starting point
      setPoint("from", { lonlat, label: "Vị trí lúc tìm lại đường", source: "gps" }, { route: false, fly: false });
      state.trip = singleTrip({ name, vessel, body: m.request, response: m.response, model: m });
      state.model = m;
      state.lastRequest = m.request;
      saveLastRoute({ request: m.request, response: m.response, from: state.from, to: state.to, vesselLabel: optionText(chosen()) });
    },
    onExit: ({ userInitiated, simulate: wasSim, arrived } = {}) => {
      if (state.model === model) {
        // Same trip: its card is still in the panel, only the map and the top bar need restoring.
        mv.setRoute(model);
        syncRouteTop();
        setPanel("peek");
        fitModel(model);
      } else if (state.trip) showCard();
      if (userInitiated && !arrived) {
        toast("Đã kết thúc dẫn đường", 4500, {
          undoLabel: "Đi tiếp",
          onUndo: () => startNav(!!wasSim),
        });
      }
    },
  });
  backStack.sync();
}

// ------------------------------------------------------------------------------------------
// top controls, unified menu, 3-theme engine

function openUnifiedMenu() {
  // P1-12: reflect actual routing source of the currently displayed route
  const notice = state.model?.result?._noTide
    ? "Máy chủ chậm hoặc mất mạng nên tuyến này tìm ngay trên máy: chưa tính con nước, coi như nước đang cao (H5)."
    : state.staticNoticeText;
  panels.openMenu(state.settings, persistSettings, state.meta, {
    hasSavedRoute: !!state.savedRoute,
    staticNotice: notice,
    onThemeChange: () => {
      if (state.settings.theme === "auto") platform.startLightSensor();
      else platform.stopLightSensor();
      applyTheme();
    },
    onMargin: () => { marginDirty = true; },
    onSavedRoute: showSavedRoute,
    onOffline: () => panels.openOffline(state.meta, { local: isStatic() }),
    onSettings: openSettingsSheet,
    onAbout: openAbout,
  });
}

/** "Về caMap" is written once, in index.html (#about): it is in its sheet, or in place of a map that cannot be drawn. */
function openAbout() {
  $("#sheet-about > .body").append($("#about"));
  openSheet("sheet-about");
}
const aboutOnMap = () => { if (sheetOpen() !== "sheet-about") $("#about-slot")?.append($("#about")); };
document.addEventListener("sheetclose", (e) => { if (e.detail === "sheet-about") aboutOnMap(); });

function openSettingsSheet() {
  panels.openSettings(state.settings, persistSettings, state.meta, {
    onChange: (key) => {
      if (key === "theme") {
        if (state.settings.theme === "auto") platform.startLightSensor();
        else platform.stopLightSensor();
        applyTheme();
      }
      if (key === "units") {
        if (state.trip) showCard({ fit: false });
      }
      if (key === "safety_margin_m") marginDirty = true;
      if (key === "lastRoute") { state.savedRoute = null; syncMenuDot(); }
    },
  });
}

function bindControls() {
  $("#btn-menu").addEventListener("click", () => {
    platform.haptic("click");
    openUnifiedMenu();
  });
  $("#btn-compass").addEventListener("click", () => {
    const m = mv.getMap();
    if (m) m.easeTo({ bearing: 0, pitch: 0, duration: 400 });
  });
  $("#btn-locate").addEventListener("click", () => {
    platform.haptic("click");
    if (!navi.recenter()) useMyLocation(null);
  });
  $("#btn-recenter").addEventListener("click", () => navi.recenter());
  $("#btn-map-status").addEventListener("click", () => {
    if (mv.getMap()) mv.retryBasemap();
    else location.reload(); // a download that hangs can only be dropped this way
  });
  // Guidance moves the map at once: until the map is there, say so instead of failing halfway.
  document.addEventListener("click", (e) => {
    if (mv.getMap() || !e.target.closest('[data-nav], [data-more="sim"]')) return;
    e.stopPropagation();
    toast(MAP_NOT_READY, 4500);
  }, true);
}

function resolveTheme() {
  return themeFor(state.settings.theme, +toVnInputValue().slice(11, 13), state.ambientLux);
}

function applyTheme() {
  const theme = resolveTheme();
  document.documentElement.dataset.theme = theme;
  document.body.classList.toggle("night", theme === "night");
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) metaTheme.content = THEME_COLORS[theme] || THEME_COLORS.day;
  platform.setStatusBarStyle(theme === "night");
  mv.setTheme(theme);
}

/**
 * Card in place of the map. The rest of the app keeps working, so the retry is in place too. Without WebGL the retry seldom
 * helps, so "Về caMap" and its pages stand under it.
 */
function showMapInitError(err, { title = "Không tải được bản đồ", fallback = "Trình duyệt không vẽ được bản đồ (WebGL).", retry = startMap } = {}) {
  const mapEl = $("#map");
  leaveSplash();
  if (!mapEl) return;
  const offlineNote = navigator.onLine ? "" : " Máy đang mất mạng và chưa tải bản đồ về.";
  const msg = `${errorText(err, fallback)}${offlineNote}`;
  mapEl.innerHTML = `<div class="map-init-error">
    <div class="map-init-card" role="alert">
      <h3 class="t-head">${esc(title)}</h3>
      <p class="muted">${esc(msg)}</p>
      <button class="btn primary big" type="button" id="btn-map-retry">${uiSvg("sync")}Thử lại</button>
    </div>
    ${isNoWebgl(err) ? `<div class="map-init-card about"><div class="brand">${logoHtml(48)}<h2 class="t-title">Về caMap</h2></div><div id="about-slot"></div></div>` : ""}
  </div>`;
  aboutOnMap();
  $("#btn-map-retry")?.addEventListener("click", () => retry());
}

boot().catch((e) => {
  console.error(e);
  showMapInitError(e, {
    title: "caMap gặp lỗi khi mở",
    fallback: "Có lỗi trong ứng dụng. Bấm Thử lại để tải lại trang.",
    retry: () => location.reload(),
  });
});
