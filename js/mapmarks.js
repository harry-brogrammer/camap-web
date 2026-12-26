// Colours the map takes from the design system, and the marks of bridges, gates and waiting places: a small
// label with a status icon, so that nobody has to remember what the colour of a dot stands for.
import { uiSvg } from "./icons.js";

/** The variables of css/app.css the map needs; it cannot read CSS (tests/routecard.test.js compares the two). */
export const MAP_COLORS = {
  day: {
    "map-land": "#f8f9fa", "map-water": "#a8d0fc", "map-river": "#5a9bf6", "surface-map": "#ffffff", "surface-high": "#eceff1",
    ink: "#1b1d1f", "ink-muted": "#565c61", control: "#747a80", accent: "#006b73", route: "#1d2fc0",
    ok: "#137333", "ok-soft": "#e6f4ea", warn: "#8c4a00", "warn-soft": "#fef7e0", danger: "#c5221f", "danger-soft": "#fce8e6",
  },
  sun: {
    "map-land": "#ffffff", "map-water": "#8ec1fb", "map-river": "#1967d2", "surface-map": "#ffffff", "surface-high": "#e0e4e7",
    ink: "#000000", "ink-muted": "#2b2f33", control: "#3c4043", accent: "#00474d", route: "#091157",
    ok: "#0d652d", "ok-soft": "#ceead6", warn: "#7a4000", "warn-soft": "#feefc3", danger: "#a50e0e", "danger-soft": "#fad2cf",
  },
  night: {
    "map-land": "#1f242b", "map-water": "#17314d", "map-river": "#2a5f94", "surface-map": "#2a2e33", "surface-high": "#2a2c2f",
    ink: "#e3e4e6", "ink-muted": "#a8abaf", control: "#8b9095", accent: "#55bdc4", route: "#a6b8ff",
    ok: "#81c995", "ok-soft": "#1b3324", warn: "#fdd663", "warn-soft": "#3b3014", danger: "#f28b82", "danger-soft": "#422224",
  },
};

// The label in CSS px: 4 for the shadow, 4, a disc of 16, 5, the text (stretched), 8, 4 for the shadow; 24 high.
const SHADOW = 4, H = 24, DISC = 16, TEXT_X = SHADOW + 4 + DISC + 5, STRETCH = 8, W = TEXT_X + STRETCH + 8 + SHADOW;

/** The shapes of an icon of icons.js as one path (24 x 24). */
function iconPath(key) {
  const path = new Path2D();
  const svg = uiSvg(key);
  for (const [, d] of svg.matchAll(/<path[^>]* d="([^"]+)"/g)) path.addPath(new Path2D(d));
  for (const [, x, y, r] of svg.matchAll(/<circle cx="([\d.]+)" cy="([\d.]+)" r="([\d.]+)"/g)) {
    path.moveTo(+x + +r, +y);
    path.arc(+x, +y, +r, 0, 2 * Math.PI);
  }
  return path;
}

/** The picture behind the text of a mark: "mark-<theme>-<icon>-<status>". Null for any other name. */
export function markImage(id) {
  const [, theme, icon, status] = /^mark-(day|sun|night)-([a-z]+)-([a-z]*)$/.exec(id) || [];
  if (!theme) return null;
  const c = MAP_COLORS[theme];
  const ratio = Math.min(3, Math.max(1, Math.ceil(globalThis.devicePixelRatio || 1)));
  const canvas = document.createElement("canvas");
  canvas.width = W * ratio;
  canvas.height = (H + 2 * SHADOW) * ratio;
  const g = canvas.getContext("2d");
  g.scale(ratio, ratio);

  g.beginPath();
  g.roundRect(SHADOW, SHADOW, W - 2 * SHADOW, H, H / 2);
  g.fillStyle = c["surface-map"];
  if (theme === "sun") {
    g.fill();
    g.lineWidth = 1.5;
    g.strokeStyle = c.control;
    g.stroke();
  } else {
    g.shadowColor = `rgba(0, 0, 0, ${theme === "night" ? 0.5 : 0.32})`;
    g.shadowBlur = 3 * ratio;
    g.shadowOffsetY = ratio;
    g.fill();
    g.shadowColor = "transparent";
  }

  const x = SHADOW + 4, y = SHADOW + (H - DISC) / 2;
  g.beginPath();
  g.arc(x + DISC / 2, y + DISC / 2, DISC / 2, 0, 2 * Math.PI);
  g.fillStyle = c[`${status}-soft`] || c["surface-high"];
  g.fill();
  const size = 11;
  g.translate(x + (DISC - size) / 2, y + (DISC - size) / 2);
  g.scale(size / 24, size / 24);
  g.strokeStyle = c[status] || c.ink;
  g.lineWidth = 3;
  g.lineCap = g.lineJoin = "round";
  g.stroke(iconPath(icon));

  return {
    data: g.getImageData(0, 0, canvas.width, canvas.height),
    options: {
      pixelRatio: ratio,
      stretchX: [[(TEXT_X + 1) * ratio, (TEXT_X + STRETCH - 1) * ratio]],
      content: [TEXT_X * ratio, 0, (TEXT_X + STRETCH) * ratio, canvas.height], // the full height: only the width follows the text
    },
  };
}
