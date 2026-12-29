// Small pieces of HTML used on more than one screen. Pure strings, no DOM.
import { esc } from "./format.js";
import { uiSvg } from "./icons.js";

/** A number and its unit never part at the end of a line. */
export const glued = (s) => esc(s).replace(/(\d) (m|km|cm|phút|giờ|ngày|cầu|cống)(?![\p{L}\p{N}])/gu, "$1\u00a0$2");

/** Facts in a row, "6,1 km · 1 cầu ước tính". The dot is drawn in the space between them: where the line breaks, it goes. */
export const dotted = (html) => html.filter(Boolean).join('<span class="sr">, </span><span class="dot-sep"> </span>');

/**
 * One thing to know: an icon in a disc, what it is, then the figures or what to do about it.
 * tone: "" (information) | "ok" | "warn" | "danger". fly: [lon, lat] makes the whole row a button to the map.
 * `sub` is plain text; `html` replaces it when it needs markup; `action` is a button under the text.
 */
export function noticeHtml({ tone = "", icon = "info", title, sub = "", html = "", fly = null, action = "" }) {
  const second = html || glued(sub);
  const body = `<span class="disc ${tone}">${uiSvg(icon)}</span>
    <span class="note-txt"><span class="t-item">${glued(title)}</span>${second ? `<span class="t-body muted">${second}</span>` : ""}${action}</span>`;
  return fly
    ? `<button type="button" class="note go" data-fly="${fly.join(",")}">${body}${uiSvg("chevron")}</button>`
    : `<div class="note">${body}</div>`;
}

const RANK = { danger: 0, warn: 1 };
/** The most serious first, otherwise in the order given. */
export const bySeverity = (a, b) => (RANK[a.tone] ?? 2) - (RANK[b.tone] ?? 2);

/** The sign of caMap, as it is: no other colour, no shadow. */
export const logoHtml = (size) => `<img class="logo" src="icons/icon.svg" width="${size}" height="${size}" alt="">`;

/** A row that opens a page beside the map, which keeps its trip. The arrow at its end says so. */
export const pageRow = (href, icon, title, sub) => `<a class="menu-row" href="${esc(href)}" target="_blank">${icon ? uiSvg(icon) : ""}
  <span><span class="t-item">${esc(title)}</span><span class="t-body muted">${esc(sub)}</span></span>${uiSvg("outside")}</a>`;

/**
 * The bridges with a page of their own, by OSM way id: `_PAGES` of pages/kit/bridges.py with the osm_way_ids of
 * pipeline/p2_bridges/known_source.csv. tests/pages.test.js compares them; the Android app has the same list (WebPages.kt).
 */
const BRIDGE_PAGES = new Map(Object.entries({
  "my-loi": "1173001137",
  "rach-mieu": "45483367 1170991776 1170991777 1418986611 1418986612", // both, and Mỹ Tho on the same way
  "my-thuan": "31096566 486124075 876513210 876513213",
  "vam-cong": "501200944 591620214 1169515714 1169515715",
  "can-tho": "166552096 566126248",
  "co-chien": "392265283",
  "ba-son": "321564423 1531738346 35470085 165919740", // and Thủ Thiêm
  "sai-gon": "306073179 306073180 32581944 192289478 1012023452 226572943 469364067", // both, and the metro beside them
  "phu-my": "1016747228 1169533028 1577670876 1591812147",
  "ben-luc": "126169071 126169069 126169068 136728945",
}).flatMap(([page, ids]) => ids.split(" ").map((id) => [id, page])));

/** The way to the page of a bridge, "" for all but the few that have one. Never found by name: many bridges share theirs. */
export function bridgePageRow(...ids) {
  const page = ids.map((id) => BRIDGE_PAGES.get(String(id))).find(Boolean);
  return page ? pageRow(`tinh-khong-cau/${page}/`, null, "Xem thêm về cầu này", "Chiều cao đã công\u00a0bố, kèm\u00a0nguồn") : "";
}

/** Grey bar where a text is about to stand. */
export const skeleton = (width) => `<span class="sk" style="width:${width}"></span>`;

/** "Chưa có dữ liệu độ sâu: mớn nước 0,6 m …" -> what it is, then the rest. */
export function splitSentence(text) {
  const t = String(text || "").trim();
  const cuts = [t.indexOf(": "), t.indexOf(". ")].filter((i) => i > 0);
  if (!cuts.length) return { title: t.replace(/\.$/, ""), sub: "" };
  const i = Math.min(...cuts);
  const rest = t.slice(i + 2).trim();
  return { title: t.slice(0, i), sub: rest[0].toUpperCase() + (/\. /.test(rest) ? rest.slice(1) : rest.slice(1).replace(/\.$/, "")) };
}

/** Bars that stand for a list of `n` rows that is on its way. */
export const listSkeleton = (n) => Array.from({ length: n }, (_, i) =>
  `<div class="row" aria-hidden="true"><span class="lead"></span><span class="txt"><span class="row-main sk-lines">${skeleton(`${70 - i * 8}%`)}${skeleton("40%")}</span></span></div>`).join("");
