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
