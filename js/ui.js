// Small DOM helpers shared by the UI modules.
import { uiSvg } from "./icons.js";

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

let toastTimer = null;
export function toast(msg, ms = 3500, { undoLabel, onUndo } = {}) {
  const el = $("#toast");
  if (!el) return;
  const msgEl = $("#toast-msg");
  const undoBtn = $("#toast-undo");
  if (msgEl) msgEl.textContent = msg;
  else el.textContent = msg;
  if (undoBtn) {
    if (typeof onUndo === "function") {
      undoBtn.textContent = undoLabel || "Hoàn tác";
      undoBtn.hidden = false;
      undoBtn.onclick = () => {
        hideToast();
        undoBtn.hidden = true;
        onUndo();
      };
    } else {
      undoBtn.hidden = true;
      undoBtn.onclick = null;
    }
  }
  el.hidden = false;
  placeToast();
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.hidden = true;
    if (undoBtn) { undoBtn.hidden = true; undoBtn.onclick = null; }
    placeToast();
  }, ms);
}

let making = null; // the sheet that makes room for the message
/**
 * app.css puts the message above the trip sheet. Where a sheet covers the map, the message must not cover the
 * sheet: it stands on a short one, and in a tall one between the list, which gets shorter, and the buttons.
 */
export function placeToast() {
  const el = $("#toast");
  if (!el) return;
  if (making) making.classList.remove("under-toast");
  making = null;
  el.style.bottom = "";
  if (el.hidden || !isMobile()) return;
  const on = document.body.classList;
  const sheet = openId ? document.getElementById(openId) : on.contains("search-open") ? $("#search-sheet")
    : on.contains("has-route") && !on.contains("navigating") && document.body.dataset.sheet === "full" ? $("#panel") : null;
  if (!sheet) return;
  const room = el.offsetHeight + 16; // 8 px on both sides
  if (openId && sheet.offsetTop >= room + 8) { // offsetTop: where it will stand, also while it is still sliding up
    el.style.bottom = `${window.innerHeight - sheet.offsetTop + 8}px`;
    return;
  }
  making = sheet;
  sheet.classList.add("under-toast");
  sheet.style.setProperty("--toast-room", `${room}px`);
  const buttons = sheet.querySelector(".foot .actions, .sheet-foot");
  el.style.bottom = `${(buttons ? sheet.getBoundingClientRect().bottom - buttons.getBoundingClientRect().top : 0) + 8}px`;
}

/** The thing it was waiting for is there: no need to read on. */
export function hideToast() {
  clearTimeout(toastTimer);
  const el = $("#toast");
  if (el) el.hidden = true;
  placeToast();
}

let openId = null;
let lastFocus = null;
export function openSheet(id) {
  closeSheet();
  const el = document.getElementById(id);
  if (!el) return;
  lastFocus = document.activeElement;
  const bd = $("#backdrop");
  if (bd) bd.hidden = false;
  el.hidden = false;
  openId = id;
  placeToast();
  const f = el.querySelector("[data-close]");
  if (f) f.focus({ preventScroll: true });
}
export function closeSheet() {
  if (!openId) return;
  const id = openId;
  const el = document.getElementById(openId);
  if (el) el.hidden = true;
  const bd = $("#backdrop");
  if (bd) bd.hidden = true;
  openId = null;
  placeToast();
  document.dispatchEvent(new CustomEvent("sheetclose", { detail: id }));
  restoreFocus(lastFocus);
}
export function sheetOpen() { return openId; }

/** Put focus back where it was; a button that was re-rendered meanwhile is found again by its id. */
export function restoreFocus(el) {
  const target = el && el.isConnected === false && el.id ? document.getElementById(el.id) : el;
  if (target && target.focus) target.focus({ preventScroll: true });
}

const FOCUSABLE = "a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex='-1'])";
const isShown = (el) => (el.checkVisibility ? el.checkVisibility() : el.getClientRects().length > 0);

/** Keep Tab inside the top open dialog (the later one in the document is on top). */
export function trapTab(e) {
  if (e.key !== "Tab") return;
  const dialog = $$('[aria-modal="true"]:not([hidden])').pop();
  if (!dialog) return;
  const items = $$(FOCUSABLE, dialog).filter(isShown);
  const first = items[0], last = items[items.length - 1];
  const cur = document.activeElement;
  let to = null;
  if (!items.includes(cur)) to = e.shiftKey ? last : first; // focus was outside: bring it in
  else if (e.shiftKey && cur === first) to = last;
  else if (!e.shiftKey && cur === last) to = first;
  else return; // the browser's own next stop is inside the dialog
  e.preventDefault();
  if (to) to.focus();
}

export function initSheets() {
  const bd = $("#backdrop");
  if (bd) bd.addEventListener("click", closeSheet);
  document.addEventListener("click", (e) => {
    if (e.target.closest("[data-close]")) closeSheet();
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeSheet(); });
  document.addEventListener("keydown", trapTab);
}

export function debounce(fn, ms) {
  let t = null;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

/** Bottom sheets instead of the left column: the opposite of the "wide" media query in app.css. */
export function isMobile() {
  return window.matchMedia("(max-width: 599.98px), (max-width: 759.98px) and (min-height: 500.02px)").matches;
}

/** Fill every <i data-icon="name"> under root with its inline SVG (icons.js, one drawing style). */
export function fillIcons(root = document) {
  for (const el of root.querySelectorAll("i[data-icon]")) {
    if (el.firstElementChild) continue;
    const k = el.dataset.icon;
    el.innerHTML = uiSvg(k);
    el.setAttribute("aria-hidden", "true");
  }
}
