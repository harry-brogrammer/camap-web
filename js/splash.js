// The opening screen: the icon, the name, the version. The shark in the icon darts off past its pin and comes round again
// to its place, so the icon is whole at the start and at the end. That takes a second and is always seen whole; then the
// screen waits for the map (main.js calls camapSplash.done()), but no more than 0.4 seconds. A tap or a key ends it at once.
// A plain script run before the modules, so that it shows first. Android has the same screen: ui/Splash.kt.
// Units are those of the icon, 1024 across.
(function () {
  // shapes: written by scripts/make_icons.py
  const SHARK = [562,436,570,436,574,441,576,450,586,490,578,540,555,583,578,618,586,655,582,690,579,712,567,711,558,695,546,672,532,652,512,644,466,704,414,738,338,755,327,782,308,804,288,812,278,815,273,808,277,798,285,780,287,765,289,748,276,732,262,714,245,700,236,691,240,683,251,684,280,686,303,701,325,718,372,702,386,646,408,583,388,567,360,565,334,566,322,566,321,557,329,549,356,523,400,516,443,517,474,470,514,443,562,436];
  const PIN = [671.5,395,666,395,664,391,660,385,635,353,606,318,606.5,282,606.5,246.1,635.6,217,671.5,217,707.4,217,736.5,246.1,736.5,282,737,318,708,353,683,385,679,391,677,395,671.5,395];
  const BANKS = [
    [840,-200,826.2,-163.3,783.7,-32.5,757,20,730.3,72.5,711.7,88.5,680,115,648.3,141.5,609.7,156,567,179,524.3,202,462,222.8,424,253,386,283.2,362.8,322.2,339,360,315.2,397.8,307,444.2,281,480,255,515.8,223.2,552,183,575,142.8,598,103.8,609.7,40,618,-23.8,626.3,-160,623.8,-200,625,-200,-200],
    [1230,270,1193.3,273.2,1060.8,281.5,1010,289,959.2,296.5,953.3,301.5,925,315,896.7,328.5,865.5,344.2,840,370,814.5,395.8,789.8,431,772,470,754.2,509,747.5,560.3,733,604,718.5,647.7,711.3,692,685,732,658.7,772,611.3,810.7,575,844,538.7,877.3,497,897.7,467,932,437,966.3,416.2,1000.3,395,1050,373.8,1099.7,349.2,1200,340,1230,1230,1230],
  ];
  // end of shapes
  const WAY = [-3000, 930, -2200, 930, -1500, 930, -900, 930, -600, 935, -400, 930, -200, 915, -20, 880, 140, 815, 271, 747, 371, 645, 471, 543, 572, 440, 655, 350, 740, 245,
    850, 140, 1000, 20, 1200, -140, 1500, -380, 1800, -620, 2600, -1260, 3400, -1900, 4200, -2540];
  const HOME = 12;                 // the point of WAY where the nose is in the icon
  const GO = 0.12, BACK = 0.5, HOMED = 1.05; // the shark sets off, comes in again, is back in its place
  const WAIT = 400, FADE = 220, SIZE = 112;
  const C = { water: "#4285F4", land: "#5BB974", bank: "#CEEAD6", ring: "#8AB4F8", dark: "#174EA6", shark: "#FFFFFF", fin: "#AECBFA", pin: "#FBBC04" };

  const el = document.getElementById("splash");
  const canvas = el && el.querySelector("canvas");
  const ctx = canvas && canvas.getContext && canvas.getContext("2d");
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;

  let over = false, passed = still, mapDrawn = false;
  function leave() {
    if (over) return;
    over = true;
    removeEventListener("keydown", leave, true);
    if (!el) return;
    el.classList.add("leaving");
    setTimeout(() => el.remove(), still ? 0 : FADE);
  }
  window.camapSplash = { done() { mapDrawn = true; if (passed) leave(); } };
  if (!ctx) { leave(); return; }

  // the way of the nose, as short straight pieces with the distance up to each
  const px = [], py = [], len = [0];
  for (let i = 1; i < WAY.length / 2 - 2; i++) {
    for (let j = 0; j < 40; j++) {
      const t = j / 40, at = (k) => {
        const a = WAY[2 * i - 2 + k], b = WAY[2 * i + k], c = WAY[2 * i + 2 + k], e = WAY[2 * i + 4 + k];
        return 0.5 * (2 * b + (c - a) * t + (2 * a - 5 * b + 4 * c - e) * t * t + (3 * b - a - 3 * c + e) * t * t * t);
      };
      px.push(at(0)); py.push(at(1));
      const n = px.length - 1;
      if (n) len.push(len[n - 1] + Math.hypot(px[n] - px[n - 1], py[n] - py[n - 1]));
    }
  }
  const home = len[(HOME - 1) * 40];

  const OUT = 1000, IN = 760;      // from its place to all of it outside the icon, and from outside to its place
  const part = (t, from, to) => Math.max(0, Math.min(1, (t - from) / (to - from)));
  const went = (t) => OUT * part(t, GO, BACK) ** 1.8;
  const came = (t) => IN * (1 - (1 - part(t, BACK, HOMED)) ** 2.2);
  const nose = (t) => home + (t < BACK ? went(t) : came(t) - IN);
  const beat = (t) => 1.15 * t + (went(t) + came(t)) / 600;
  const stroke = (t) => part(t, GO, GO + 0.12) * part(t, HOMED, HOMED - 0.3); // at rest it lies as in the icon

  /** Where a point of the shark in the icon is at time t: along the way behind the nose, bent by the stroke of the tail. */
  function put(x, y, t) {
    const a = x - 572, b = y - 440;
    const back = -0.7 * a + 0.714 * b, r = Math.max(0, Math.min(1.1, back / 430));
    const side = 0.714 * a + 0.7 * b + stroke(t) * (5 + 40 * r ** 1.7) * Math.sin(2 * Math.PI * (beat(t) - 0.55 * r));
    const d = Math.max(1, Math.min(len[len.length - 1] - 1, nose(t) - back));
    let lo = 0, hi = len.length - 1;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (len[m] > d) hi = m; else lo = m; }
    const h = len[hi] - len[lo], dx = (px[hi] - px[lo]) / h, dy = (py[hi] - py[lo]) / h;
    return [px[lo] + dx * (d - len[lo]) - dy * side, py[lo] + dy * (d - len[lo]) + dx * side];
  }

  function trace(p, move) {
    const at = move || ((x, y) => [x, y]);
    ctx.beginPath();
    ctx.moveTo(...at(p[0], p[1]));
    let i = 2;
    for (; i + 5 < p.length; i += 6) ctx.bezierCurveTo(...at(p[i], p[i + 1]), ...at(p[i + 2], p[i + 3]), ...at(p[i + 4], p[i + 5]));
    if (i < p.length) ctx.lineTo(p[i], p[i + 1]);
    ctx.closePath();
  }
  function oval(x, y, rx, ry, turn, colour) {
    ctx.beginPath();
    ctx.ellipse(x, y, rx, ry, turn * Math.PI / 180, 0, 2 * Math.PI);
    ctx.fillStyle = colour;
    ctx.fill();
  }

  function draw(t) {
    const dpr = Math.min(devicePixelRatio || 1, 3), px = Math.round(SIZE * dpr);
    if (canvas.width !== px) canvas.width = canvas.height = px;
    const s = 1.1 * px / 1024;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, px, px);
    ctx.save();
    const r = px * 224 / 1024;
    ctx.beginPath();
    ctx.moveTo(r, 0);
    ctx.arcTo(px, 0, px, px, r);
    ctx.arcTo(px, px, 0, px, r);
    ctx.arcTo(0, px, 0, 0, r);
    ctx.arcTo(0, 0, px, 0, r);
    ctx.clip();
    ctx.fillStyle = C.water;
    ctx.fillRect(0, 0, px, px);
    ctx.setTransform(s, 0, 0, s, px / 2 - 491 * s, px / 2 - 517 * s);

    for (let e = GO + 0.06; !still && e < Math.min(t, HOMED - 0.2); e += 0.07) { // rings left behind by the tail
      const age = t - e;
      if (age > 0.6) continue;
      ctx.globalAlpha = 0.9 * (1 - age / 0.6);
      ctx.lineWidth = 12;
      ctx.strokeStyle = C.ring;
      ctx.beginPath();
      ctx.arc(...put(290, 745, e), 16 + 90 * age ** 0.7, 0, 2 * Math.PI);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
    ctx.lineWidth = 50;
    ctx.strokeStyle = C.bank;
    for (const b of BANKS) { trace(b); ctx.fillStyle = C.land; ctx.fill(); ctx.stroke(); }

    let up = 0, tall = 1;
    for (const [a, l, high] of still ? [] : [[GO + 0.08, 0.34, 120], [HOMED - 0.2, 0.26, 40]]) { // it jumps over the shark, and when it is back
      if (t >= a && t < a + l) { const q = (t - a) / l; up = high * 4 * q * (1 - q); tall = 1 + 0.06 * Math.sin(Math.PI * q); }
      else if (t >= a + l && t < a + l + 0.08) tall = 1 - 0.1 * Math.sin(Math.PI * (t - a - l) / 0.08);
    }
    const near = 1 - 0.6 * Math.min(1, up / 110);
    ctx.globalAlpha = 0.3;
    oval(671.5, 396, 38 * near, 11 * near, 0, C.dark);

    const move = (x, y) => put(x, y, t);
    ctx.globalAlpha = 0.25;
    trace(SHARK, (x, y) => { const p = move(x, y); return [p[0], p[1] + 14]; });
    ctx.fillStyle = C.dark;
    ctx.fill();
    ctx.globalAlpha = 1;
    trace(SHARK, move);
    ctx.fillStyle = C.shark;
    ctx.fill();
    oval(...move(472, 593), 13, 46, 30, C.fin);
    oval(...move(498, 478), 9, 12.5, 48, C.dark);
    oval(...move(563, 517), 9, 12.5, 12, C.dark);

    ctx.translate(671.5, 395 - up);
    ctx.scale(1 / tall, tall);
    ctx.translate(-671.5, -395);
    trace(PIN);
    ctx.fillStyle = C.pin;
    ctx.fill();
    oval(671.5, 282, 29, 29, 0, C.shark);
    ctx.restore();
  }

  let last = 0, t = 0;
  function frame(now) {
    if (!el.isConnected) return;
    t += last ? Math.min(now - last, 100) / 1000 : 0; // a page busy starting up slows the shark, it skips nothing
    last = now;
    draw(t);
    if (t >= HOMED + 0.15 && !passed) { passed = true; setTimeout(leave, mapDrawn ? 0 : WAIT); }
    requestAnimationFrame(frame);
  }
  draw(0);
  if (!still) requestAnimationFrame(frame);

  el.addEventListener("pointerdown", leave);
  addEventListener("keydown", leave, true);
  setTimeout(leave, still ? 1500 : 3000); // whatever happens
})();
