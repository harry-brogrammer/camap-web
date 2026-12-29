// Inline SVG icons, one style: 24×24 grid, 2 px round strokes in currentColor.
// Maneuver icons (step list, navigation banner), UI icons and the four boats of the tabs.
// Pure strings, no DOM, so they can be unit-tested and used from any module.

const S = (d, extra = "") =>
  `<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"${extra}>${d}</svg>`;

const WAVE = `<path d="M2.5 21.2c1.6-1.2 3.2-1.2 4.8 0s3.2 1.2 4.8 0 3.2-1.2 4.8 0 3.2 1.2 4.6 0" stroke-width="1.8"/>`;

const MANEUVER = {
  depart: `<circle cx="12" cy="18.5" r="2.6" fill="currentColor"/><path d="M12 15V4.5M7 9.5l5-5 5 5"/>`,
  straight: `<path d="M12 21V4.5M6.5 10 12 4.5 17.5 10"/>`,
  right: `<path d="M7 21v-7.5a4.5 4.5 0 0 1 4.5-4.5H19M15 5l4 4-4 4"/>`,
  left: `<path d="M17 21v-7.5A4.5 4.5 0 0 0 12.5 9H5M9 5 5 9l4 4"/>`,
  "slight-right": `<path d="M9 21v-7l8.5-8.5M11 5h6.5v6.5"/>`,
  "slight-left": `<path d="M15 21v-7L6.5 5.5M13 5H6.5v6.5"/>`,
  "uturn-right": `<path d="M6.5 21V10a5.5 5.5 0 0 1 11 0v6.5M14 13.5l3.5 3.5 3.5-3.5"/>`,
  "uturn-left": `<path d="M17.5 21V10a5.5 5.5 0 0 0-11 0v6.5M3 13.5l3.5 3.5 3.5-3.5"/>`,
  "enter-canal": `<path d="M12 18V5M8 9l4-4 4 4M3.5 21 7 7.5M20.5 21 17 7.5"/>`,
  "exit-river": `<path d="M12 18V5M8 9l4-4 4 4M8.5 21 4 3.5M15.5 21 20 3.5"/>`,
  bridge: `<path d="M2 7.5h20M4.5 7.5v9.5M19.5 7.5v9.5M4.5 17a7.5 6 0 0 1 15 0"/>${WAVE}`,
  gate: `<path d="M5 3.5v14M19 3.5v14M5 6.5h14M5 11h14"/>${WAVE}`,
  lock: `<path d="M4 3.5v14M20 3.5v14M4 7.5h5.5v6H4M20 7.5h-5.5v6H20"/>${WAVE}`,
  wait: `<circle cx="12" cy="12.5" r="8.5"/><path d="M12 7.5v5l3.5 2.2M9.5 2h5"/>`,
  arrive: `<path d="M6 21.5V3.5M6 4h11.5l-2.5 4 2.5 4H6"/>`,
  warn: `<path d="M12 3.2 1.8 20.5h20.4Z"/><path d="M12 9.5v5M12 17.6v.1"/>`,
  info: `<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5v.1"/>`,
};

/** SVG for a maneuver icon key (see steps.js ICONS); unknown keys draw "straight". */
export function maneuverSvg(key) {
  return S(MANEUVER[key] || MANEUVER.straight);
}

export const MANEUVER_KEYS = Object.keys(MANEUVER);

// ---- UI icons (same style) ----
const UI = {
  search: `<circle cx="10.5" cy="10.5" r="6.5"/><path d="m15.5 15.5 5 5"/>`,
  layers: `<path d="M12 3 2.5 8.2 12 13.4l9.5-5.2L12 3Z"/><path d="m2.5 12.4 9.5 5.2 9.5-5.2M2.5 16.6l9.5 5.2 9.5-5.2"/>`,
  locate: `<circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2.6" fill="currentColor"/><path d="M12 1.8v3M12 19.2v3M1.8 12h3M19.2 12h3"/>`,
  compass: `<path class="north" d="M12 2.5 16.5 12h-9Z"/><path d="M7.5 12h9L12 21.5Z"/>`,
  moon: `<path d="M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5Z"/>`,
  sun: `<circle cx="12" cy="12" r="4.2"/><path d="M12 2v2.5M12 19.5V22M2 12h2.5M19.5 12H22M4.9 4.9l1.8 1.8M17.3 17.3l1.8 1.8M4.9 19.1l1.8-1.8M17.3 6.7l1.8-1.8"/>`,
  menu: `<path d="M4 6.5h16M4 12h16M4 17.5h16"/>`,
  close: `<path d="M6 6l12 12M18 6 6 18"/>`,
  back: `<path d="M15 5 8 12l7 7"/>`,
  swap: `<path d="M7.5 4v15.5m0 0L4 16m3.5 3.5L11 16M16.5 20V4.5m0 0L13 8m3.5-3.5L20 8"/>`,
  clock: `<circle cx="12" cy="12" r="8.8"/><path d="M12 7v5.2l3.4 2"/>`,
  boat: `<path d="M3 14h18l-2.6 4.6a2 2 0 0 1-1.7 1H7.3a2 2 0 0 1-1.7-1Z"/><path d="M8 14V9.5h7.5L18 14M11.5 9.5V5.5"/>`,
  download: `<path d="M12 3.5v11.5m-5-5 5 5 5-5M4.5 20h15"/>`,
  settings: `<path d="M10.6 5 10.9 2.5h2.2L13.4 5l2.5 1.1 2-1.6 1.6 1.6-1.6 2L19 10.6l2.5.3v2.2l-2.5.3-1.1 2.5 1.6 2-1.6 1.6-2-1.6-2.5 1.1-.3 2.5h-2.2l-.3-2.5-2.5-1.1-2 1.6-1.6-1.6 1.6-2L5 13.4l-2.5-.3v-2.2l2.5-.3 1.1-2.5-1.6-2 1.6-1.6 2 1.6Z"/><circle cx="12" cy="12" r="2.8"/>`,
  sound: `<path d="M3.5 9.5h3.8L12 5.5v13l-4.7-4H3.5Z"/><path d="M15.5 9a4.2 4.2 0 0 1 0 6M18.3 6.3a8 8 0 0 1 0 11.4"/>`,
  mute: `<path d="M3.5 9.5h3.8L12 5.5v13l-4.7-4H3.5Z"/><path d="m16 9.5 5 5M21 9.5l-5 5"/>`,
  go: `<path d="M12 2.8 19.5 20 12 16.2 4.5 20Z" fill="currentColor"/>`,
  play: `<path d="M7.5 4.8v14.4L19 12Z"/>`,
  pause: `<path d="M8 5v14M16 5v14"/>`,
  overview: `<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>`,
  chevron: `<path d="m9 5 7 7-7 7"/>`,
  outside: `<path d="M13.5 4.5h6v6M19.5 4.5 11 13"/><path d="M9.5 5.5h-3a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-3"/>`, // a page beside the map
  down: `<path d="m5 9 7 7 7-7"/>`,
  pin: `<path d="M12 21.5s-7-6.6-7-12a7 7 0 0 1 14 0c0 5.4-7 12-7 12Z"/><circle cx="12" cy="9.5" r="2.5"/>`,
  route: `<circle cx="6" cy="18" r="2.5"/><circle cx="18" cy="6" r="2.5"/><path d="M8.5 18H15a3.5 3.5 0 0 0 0-7H9a3.5 3.5 0 0 1 0-7h6.5"/>`,
  saved: `<path d="M6.5 3.5h11v17L12 16.5l-5.5 4Z"/>`,
  ruler: `<path d="m3.5 15.5 12-12 5 5-12 12Z"/><path d="m7.5 11.5 2 2M10.5 8.5l2 2M13.5 5.5l2 2"/>`,
  offroute: `<path d="M12 3.2 1.8 20.5h20.4Z"/><path d="M12 9.5v5M12 17.6v.1"/>`,
  heading: `<circle cx="12" cy="12" r="9"/><path d="m12 6 3.5 9.5L12 13.5l-3.5 2Z" fill="currentColor"/>`,
  level: `<path d="M6 3v15M6 5h3M6 9h2M6 13h3M6 17h2"/><path d="M11 13.5c1.5-1.2 3-1.2 4.5 0s3 1.2 4.5 0M11 18c1.5-1.2 3-1.2 4.5 0s3 1.2 4.5 0"/>`,
  salt: `<path d="M12 3.5s-6 6.6-6 11a6 6 0 0 0 12 0c0-4.4-6-11-6-11Z"/><path d="M9.5 15.5a2.5 2.5 0 0 0 2.5 2.5"/>`,
  ferry: `<path d="M3 15h18l-2.4 4.3a2 2 0 0 1-1.7 1H7.1a2 2 0 0 1-1.7-1Z"/><path d="M6 15v-4.5h12V15M9 10.5V7.5h6v3"/>`,
  shuffle: `<path d="M3.5 7h4l9 10h4M3.5 17h4l2.6-2.9M14 9.9 16.5 7h4M18 4.5 20.5 7 18 9.5M18 14.5l2.5 2.5-2.5 2.5"/>`,
  more: `<circle cx="12" cy="5.5" r="1.8" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.8" fill="currentColor" stroke="none"/><circle cx="12" cy="18.5" r="1.8" fill="currentColor" stroke="none"/>`,
  share: `<circle cx="18" cy="5.5" r="2.5"/><circle cx="6" cy="12" r="2.5"/><circle cx="18" cy="18.5" r="2.5"/><path d="m8.3 10.7 7.4-3.9M8.3 13.3l7.4 3.9"/>`,
  sync: `<path d="M20 11a8 8 0 0 0-14.5-4.5M4 4v4h4M4 13a8 8 0 0 0 14.5 4.5M20 20v-4h-4"/>`,
  sliders: `<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>`,
  list: `<path d="M9 6.5h11M9 12h11M9 17.5h11M4.5 6.5v.1M4.5 12v.1M4.5 17.5v.1"/>`,
  market: `<path d="M4 9.5 5.5 4.5h13L20 9.5M4 9.5a2.7 2.7 0 0 0 5.3 0 2.7 2.7 0 0 0 5.4 0 2.7 2.7 0 0 0 5.3 0M5.5 12.5v7h13v-7"/>`,
  water: `<path d="M3 9c2-1.6 4-1.6 6 0s4 1.6 6 0 4-1.6 6 0M3 15c2-1.6 4-1.6 6 0s4 1.6 6 0 4-1.6 6 0"/>`,
  check: `<path d="m5 12.5 4.5 4.5L19 7.5"/>`,
  minus: `<path d="M5 12h14"/>`,
  plus: `<path d="M12 5v14M5 12h14"/>`,
  // the boats of the tabs
  xuong: `<path d="M2.5 12.5c5.5 2.4 13 2 19-1.8l-3.2 6.8H6.6Z"/>`,
  tacrang: `<path d="M2.5 14h19l-2.8 4.5H5.5Z"/><path d="M6 9h11M8 9v5M15 9v5"/>`,
  ghe: `<path d="M2.5 13h14.5l4.5-2.5-2.6 8H5.4Z"/><path d="M5.5 13V7h6.5v6"/>`,
  salan: `<path d="M2 13.5h20l-1.5 5H3.5Z"/><path d="M4.5 13.5v-6h4v6M12 13.5l2.2-3h4l2.3 3"/>`,
};

/** UI icon (falls back to the maneuver set, then "info"). */
export function uiSvg(key) { return S(UI[key] || MANEUVER[key] || MANEUVER.info); }
export const UI_KEYS = Object.keys(UI);
