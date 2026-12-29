// Sheets over the map: layers and settings, options of a trip, offline packages, official data lists.

import { $, openSheet, closeSheet, toast } from "./ui.js";
import { uiSvg } from "./icons.js";
import { listSkeleton, logoHtml, noticeHtml, pageRow } from "./parts.js";
import { esc, numVi, gateState, issuedAgeInfo, friendlyErrorVi, DISCLAIMER, INDEPENDENT, KTTV_TITLE, KTTV_SUB, sourcesLink } from "./format.js";
import { api } from "./api.js";
import * as mv from "./mapview.js";
import { cap } from "./steps.js";
import * as platform from "./platform.js";
import { listDownloaded, downloadPackage, deletePackage, absUrl } from "./tilecache.js";
import { voiceStatus, voiceName, speak } from "./voice.js";
import { clearLastRoute } from "./store.js";
import { attachMapFeedback } from "./feedback.js";

// ------------------------------------------------------------------------------------------
// layers

const LAYERS = [
  { key: "bridges", title: "Cầu", sub: "Độ hở từng cầu, nhiều chỗ là số ước tính" },
  { key: "gates", title: "Cống, âu thuyền", sub: "Đóng, mở theo lịch vận hành (ước tính)" },
  { key: "ferry", title: "Bến phà, bến đò", sub: "Chỗ phà, đò chạy cắt ngang sông" },
  { key: "levels", official: true, title: "Mực nước", sub: "Số đã đo và bản tin dự báo" },
  { key: "salinity", official: true, title: "Độ mặn", sub: "Bản tin dự báo, lấy số mặn cao nhất" },
];

/** What the marks on the map mean: [status, icon or null for a dot, words]. */
const MARK_LEGEND = [
  ["ok", "check", "Trên tuyến: cầu có số công bố, dư từ 1 m; cống đang mở"],
  ["", "info", "Trên tuyến: chỉ là ước tính, chưa ai đo"],
  ["warn", "warn", "Sát, phải chờ, hoặc có thể không qua được"],
  ["danger", "close", "Không qua được"],
  ["", null, "Cầu ngoài tuyến có số công bố; cống chưa rõ đóng hay mở"],
  ["open", null, "Cầu ngoài tuyến chỉ có số ước tính, hoặc chưa có số"],
  ["ok", null, "Cống đang mở; độ mặn dưới 1 ‰"],
  ["warn", null, "Cống đóng, qua âu, hoặc có thể đóng; độ mặn 1 đến 4 ‰"],
  ["danger", null, "Cống đóng, không qua được; độ mặn từ 4 ‰"],
];

const loaded = { gates: false, levels: false, salinity: false };
let levelsCache = null;
let salinityCache = null;

export async function applyLayer(key, on) {
  mv.setGroupVisible(key, on);
  attachMapFeedback(mv.getMap()); // report buttons on the bridge/gate cards (once per map)
  if (!on) return;
  try {
    if (key === "gates" && !loaded.gates) {
      mv.setGatesLive(await api.gates());
      loaded.gates = true;
      mv.setGroupVisible("gates", true);
    } else if (key === "levels" && !loaded.levels) {
      levelsCache = await api.levels();
      mv.setLevels(levelsCache);
      loaded.levels = true;
    } else if (key === "salinity" && !loaded.salinity) {
      salinityCache = await api.salinity();
      mv.setSalinity(salinityRows(salinityCache));
      loaded.salinity = true;
    }
  } catch (e) {
    if (key !== "gates") toast(`Không tải được ${key === "levels" ? "mực nước" : "độ mặn"}: ${friendlyErrorVi(e)}`, 5000);
  }
}

function salinityRows(d) {
  if (!d) return [];
  if (Array.isArray(d)) return d;
  return d.forecast || d.rows || d.stations || [];
}

/** Reload server-backed layers (e.g. gate states change with time). */
export function refreshLiveLayers(settings) {
  loaded.gates = false;
  if (settings.layers.gates) applyLayer("gates", true);
}

// ------------------------------------------------------------------------------------------
// layers, colour mode, safety margin, and the way to the other sheets

const seg = (key, label, options, current) => `<div class="seg" role="group" aria-label="${esc(label)}" data-set="${key}">${options.map(([v, t]) =>
  `<button type="button" data-v="${v}" aria-pressed="${v === current}">${esc(t)}</button>`).join("")}</div>`;
const themeSeg = (settings) => seg("theme", "Chế độ màu", [["auto", "Tự động"], ["day", "Sáng"], ["sun", "Nắng gắt"], ["night", "Đêm"]], settings.theme || "auto");

const switchRow = ({ title, sub, data, on }) => `<label class="set"><span class="set-txt"><span class="t-item">${esc(title)}</span><span class="t-body muted">${esc(sub)}</span></span>
  <input class="sw" type="checkbox" role="switch" ${data} ${on ? "checked" : ""}></label>`;

const menuRow = (attr, icon, title, sub, { idle = false } = {}) => `<button class="menu-row" type="button" ${attr}${idle ? ' aria-disabled="true"' : ""}>${icon === "logo" ? logoHtml(24) : uiSvg(icon)}
  <span><span class="t-item">${esc(title)}</span><span class="t-body muted">${esc(sub)}</span></span></button>`;

const marginOf = (settings, meta) => settings.safety_margin_m ?? meta?.safety_margin_m ?? 0.5;
const marginRow = (settings, meta) => `<div class="set" role="group" aria-label="Khoảng dư an toàn">
  <div class="set-txt"><p class="t-item">Khoảng dư an toàn</p><p class="t-body muted">Chừa thêm khi qua cầu cho chắc, để sẵn ${numVi(meta?.safety_margin_m ?? 0.5, 1)}&nbsp;m</p></div>
  <div class="stepper"><button class="ib" type="button" data-margin="-0.1" aria-label="Bớt khoảng dư an toàn">${uiSvg("minus")}</button>
    <output class="val" aria-live="polite">${numVi(marginOf(settings, meta), 1)} m</output>
    <button class="ib" type="button" data-margin="0.1" aria-label="Thêm khoảng dư an toàn">${uiSvg("plus")}</button></div></div>`;

/** A tap on the segments or the stepper, the same in both sheets. Calls onChange(key) once the setting is saved. */
function changeSetting(e, settings, save, meta, onChange) {
  const choice = e.target.closest("[data-set] [data-v]");
  const step = e.target.closest("[data-margin]");
  if (choice) {
    const group = choice.closest("[data-set]");
    settings[group.dataset.set] = choice.dataset.v;
    group.querySelectorAll("[data-v]").forEach((x) => x.setAttribute("aria-pressed", String(x === choice)));
    save();
    onChange(group.dataset.set);
  } else if (step) {
    const next = Math.max(0, Math.min(3, +(marginOf(settings, meta) + +step.dataset.margin).toFixed(1)));
    settings.safety_margin_m = next;
    step.parentElement.querySelector(".val").textContent = `${numVi(next, 1)} m`;
    save();
    onChange("safety_margin_m");
  } else return false;
  return true;
}

export function openMenu(settings, save, meta, callbacks = {}) {
  const body = $("#menu-body");
  const native = platform.isNative();
  const hasSaved = !!callbacks.hasSavedRoute;
  const staticNotice = callbacks.staticNotice || "";

  const layer = (l) => switchRow({ title: l.title, sub: l.sub, data: `data-layer="${l.key}"`, on: settings.layers[l.key] });
  body.innerHTML = `
    ${themeSeg(settings)}
    ${LAYERS.filter((l) => !l.official).map(layer).join("")}
    <div class="band"></div>
    <h3 class="sec t-head">${KTTV_TITLE}</h3>
    <p class="hint">${KTTV_SUB}.</p>
    ${LAYERS.filter((l) => l.official).map(layer).join("")}
    <div class="band"></div>
    ${marginRow(settings, meta)}
    <div class="band"></div>
    <h3 class="sec t-head">Dữ liệu và cài đặt</h3>
    ${menuRow('data-list="levels"', "level", "Mực nước theo trạm", "Số mới nhất của từng trạm, kèm nguồn")}
    ${menuRow('data-list="salinity"', "water", "Độ mặn theo trạm", "Dự báo của từng trạm, kèm nguồn")}
    ${hasSaved ? menuRow('data-menu-action="saved"', "saved", "Tuyến đã lưu gần nhất", "Xem lại được cả khi mất mạng") : ""}
    ${menuRow('data-menu-action="offline"', "download", "Tải bản đồ về máy", "Ra sông mất sóng vẫn xem được")}
    ${menuRow('data-menu-action="settings"', "settings", "Cài đặt", "Đơn vị, giọng nói, quyền riêng tư")}
    ${native ? menuRow('data-menu-action="sync"', "sync", "Cập nhật dữ liệu sông rạch", "Bản tin mực nước, độ mặn và lịch cống") : ""}
    <div class="band"></div>
    <h3 class="sec t-head">Coi thêm</h3>
    ${menuRow('data-menu-action="about"', "logo", "Về caMap", "App này là gì, danh sách sông, cầu, cống")}
    ${pageRow("app/", "info", "Cách dùng caMap", "Có hình từng bước")}
    ${pageRow("tinh-khong-cau/", "bridge", "Độ hở cầu", "Những cầu đã có số công\u00a0bố, kèm\u00a0nguồn")}
    <div class="band"></div>
    <h3 class="sec t-head">Dấu trên bản đồ</h3>
    <ul class="legend">${MARK_LEGEND.map(([status, icon, text]) => `<li>${icon ? `<span class="disc ${status}">${uiSvg(icon)}</span>` : `<span class="mark ${status}"></span>`}<span>${esc(text)}</span></li>`).join("")}</ul>
    ${staticNotice ? `<p class="hint">${esc(staticNotice)}</p>` : ""}`;

  body.onchange = (e) => {
    const cb = e.target.closest("[data-layer]");
    if (!cb) return;
    settings.layers[cb.dataset.layer] = cb.checked;
    save();
    applyLayer(cb.dataset.layer, cb.checked);
  };

  body.onclick = async (e) => {
    if (changeSetting(e, settings, save, meta, (key) => {
      if (key === "theme" && callbacks.onThemeChange) callbacks.onThemeChange(settings.theme);
      if (key === "safety_margin_m" && callbacks.onMargin) callbacks.onMargin();
    })) return;
    const listBtn = e.target.closest("[data-list]");
    if (listBtn) {
      if (listBtn.dataset.list === "levels") openLevelsList();
      else openSalinityList();
      return;
    }
    const act = e.target.closest("[data-menu-action]");
    if (!act) return;
    const kind = act.dataset.menuAction;
    if (kind === "saved" && callbacks.onSavedRoute) callbacks.onSavedRoute();
    else if (kind === "offline" && callbacks.onOffline) callbacks.onOffline();
    else if (kind === "settings" && callbacks.onSettings) callbacks.onSettings();
    else if (kind === "about" && callbacks.onAbout) callbacks.onAbout();
    else if (kind === "sync") {
      toast("Đang cập nhật dữ liệu…", 4000);
      try {
        await platform.triggerDataSync();
        refreshLiveLayers(settings);
        toast("Đã yêu cầu cập nhật dữ liệu mới nhất.");
      } catch (err) {
        toast(`Không cập nhật được: ${friendlyErrorVi(err)}`, 4000);
      }
    }
  };

  openSheet("sheet-menu");
}

// ------------------------------------------------------------------------------------------
// options of the trip (⋮ next to its two ends)

/**
 * ready: there is a route to run and share; without one those rows stay, and say why when tapped.
 * tide: false where no server works out the water level, another hour then changes the gates only.
 */
export function openRouteMore({ ready = true, tide = true, ...callbacks } = {}) {
  const body = $("#route-more-body");
  const idle = !ready;
  body.innerHTML = menuRow('data-more="sim"', "play", "Chạy thử tuyến này", "Xem trước các khúc quẹo, cầu, cống", { idle })
    + menuRow('data-more="fit"', "overview", "Xem toàn tuyến", "Thu bản đồ lại cho vừa cả tuyến")
    + menuRow('data-more="depart"', "clock", "Đổi giờ đi", tide ? "Tính lại con nước và lịch cống theo giờ mới" : "Tính lại lịch cống, chưa tính con nước")
    + menuRow('data-more="vessel"', "sliders", "Nhập số đo ghe", "Chiều cao, mớn nước, bề rộng và tốc độ")
    + menuRow('data-more="share"', "share", "Chia sẻ tuyến", "Gửi qua tin nhắn hoặc sao chép liên kết", { idle });
  body.onclick = (e) => {
    const b = e.target.closest("[data-more]");
    if (!b) return;
    closeSheet();
    const a = b.dataset.more;
    if (a === "sim" && callbacks.onSim) callbacks.onSim();
    else if (a === "fit" && callbacks.onFit) callbacks.onFit();
    else if (a === "depart" && callbacks.onDepart) callbacks.onDepart();
    else if (a === "vessel" && callbacks.onVessel) callbacks.onVessel();
    else if (a === "share" && callbacks.onShare) callbacks.onShare();
  };
  openSheet("sheet-route-more");
}

// ------------------------------------------------------------------------------------------
// Lists of the figures in the KTTV bulletins

const officialNote = () => noticeHtml({ icon: "info", title: KTTV_TITLE, html: `${KTTV_SUB}. ${INDEPENDENT} ${sourcesLink()}` });

async function openLevelsList() {
  $("#h-info").textContent = "Mực nước";
  const body = $("#info-body");
  body.innerHTML = `<p class="sr" role="status">Đang tải…</p>${listSkeleton(5)}`;
  openSheet("sheet-info");
  try {
    levelsCache = levelsCache || await api.levels();
    const st = levelsCache.stations || [];
    body.innerHTML = officialNote() +
      st.map((s) => `<div class="pkg">${mv.levelHtml(s, { alone: false })}</div>`).join("");
  } catch (e) {
    body.innerHTML = noticeHtml({ tone: "danger", icon: "warn", title: "Không tải được số liệu", sub: friendlyErrorVi(e) });
  }
}

async function openSalinityList() {
  $("#h-info").textContent = "Độ mặn";
  const body = $("#info-body");
  body.innerHTML = `<p class="sr" role="status">Đang tải…</p>${listSkeleton(5)}`;
  openSheet("sheet-info");
  try {
    salinityCache = salinityCache || await api.salinity();
    const rows = salinityRows(salinityCache);
    body.innerHTML = officialNote() + rows.map((r) => {
      const age = issuedAgeInfo(r.issued_at);
      const issued = age.known ? `${cap(mv.issuedText(r.issued_at))}${age.stale ? `, <span class="fact warn">${esc(age.label)}</span>` : ""}` : `<span class="fact warn">${esc(cap(age.label))}</span>`;
      const link = r.source_url && /^https?:/.test(r.source_url)
        ? `<a class="src" href="${esc(r.source_url)}" target="_blank" rel="noopener noreferrer" aria-label="Nguồn của trạm ${esc(r.station)}">Nguồn</a>` : "";
      return `<div class="pkg"><div class="top"><div><h3 class="t-item">${esc(r.station)}</h3>
        <p class="muted">Từ ${esc(dm(r.period_start))} đến ${esc(dm(r.period_end))}. ${issued}</p>
        ${r.source ? `<p class="muted">${esc(r.source)}</p>` : ""}</div>
        <p class="amount"><b class="t-item">${numVi(r.salinity_max_permille, 1)} ‰</b>${link}</p></div></div>`;
    }).join("");
  } catch (e) {
    body.innerHTML = noticeHtml({ tone: "danger", icon: "warn", title: "Không tải được số liệu", sub: friendlyErrorVi(e) });
  }
}
const dm = (d) => (d ? String(d).split("-").reverse().slice(0, 2).join("/") : "");

// ------------------------------------------------------------------------------------------
// offline packages (Web Cache Storage + Android Native AssetServer)

const downloading = new Map(); // url -> {loaded,total,ctl}

const mb = (b) => (b ? `${numVi(b / 1048576, b < 10485760 ? 1 : 0)} MB` : "–");

let offlineOpts = {};
export async function openOffline(meta, opts = {}) {
  offlineOpts = opts;
  openSheet("sheet-offline");
  await renderOffline(meta);
}

async function renderOffline(meta) {
  const native = platform.isNative();
  const routingNote = native
    ? "Bản đồ lưu trong máy, không có mạng vẫn dùng được."
    : offlineOpts.local
      ? "Bản web tìm đường ngay trên máy bạn. Dùng một lần là dữ liệu tìm đường được lưu lại."
      : "<b>Tìm đường vẫn cần có mạng</b>. Tuyến tìm gần nhất được lưu, mất mạng vẫn xem lại được.";
  const body = $("#offline-body");
  const pkgs = (meta && meta.packages) || [];

  let nativeStatus = new Map();
  let have = new Map();
  if (native) {
    try {
      const st = await platform.getOfflinePackagesStatus();
      for (const p of (st && st.packages) || []) {
        if (p.installed || p.downloaded) {
          if (p.id) nativeStatus.set(p.id, p);
          if (p.file) nativeStatus.set(p.file, p);
        }
      }
    } catch { /* ignore */ }
  } else {
    have = await listDownloaded();
  }

  let est = "";
  if (!native) {
    try {
      const e = await navigator.storage.estimate();
      est = `Đã dùng ${mb(e.usage)}, còn trống khoảng ${mb(e.quota - e.usage)}.`;
    } catch { /* ignore */ }
  }

  const pkgFile = (p, u) => {
    if (p.file) return String(p.file);
    try {
      const seg = new URL(u).pathname.split("/").pop();
      if (seg) return seg;
    } catch { /* ignore */ }
    return String(p.url || p.id || "").split("?")[0].split("/").pop() || "";
  };

  const remotePkgUrl = (rawUrl) => {
    if (/^https?:\/\//i.test(String(rawUrl || ""))) return String(rawUrl);
    const apiBase = (window.CAMAP_CONFIG && window.CAMAP_CONFIG.apiBase || "").replace(/\/$/, "");
    if (native && apiBase) return `${apiBase}/${String(rawUrl || "").replace(/^\/+/, "")}`;
    return absUrl(rawUrl);
  };

  body.innerHTML = `
    <p class="hint">Tải trước khi còn sóng để ra sông vẫn xem được bản đồ. ${routingNote}</p>
    ${pkgs.length ? "" : noticeHtml({ tone: "warn", icon: "warn", title: "Chưa có danh sách bản đồ", sub: "Lần đầu cần có mạng để lấy danh sách" })}
    ${pkgs.map((p) => {
      const url = remotePkgUrl(p.url);
      const id = p.id || url;
      const file = pkgFile(p, url);
      const h = native ? (nativeStatus.get(id) || nativeStatus.get(file)) : have.get(url);
      const d = downloading.get(url);
      return `<div class="pkg" data-url="${esc(url)}" data-id="${esc(id)}" data-file="${esc(file)}">
        <div class="top"><div><h3 class="t-item">${esc(p.name || p.id)}</h3><p class="muted">${mb(p.bytes || h?.sizeBytes)}${h ? ` · đã tải${h.downloadedAt ? " " + esc(new Date(h.downloadedAt).toLocaleDateString("vi-VN")) : ""}` : ""}</p></div>
        ${d ? `<button class="btn neutral" type="button" data-cancel>Hủy</button>`
          : h ? `<button class="btn neutral" type="button" data-del>Xóa</button>` : `<button class="btn" type="button" data-dl data-bytes="${p.bytes || 0}" data-sha256="${esc(p.sha256 || "")}">${uiSvg("download")}Tải</button>`}
        </div>
        ${d ? `<progress max="${d.total || 1}" value="${d.loaded}"></progress><p class="muted tnum" data-pct>${pct(d)}</p>` : ""}
      </div>`;
    }).join("")}
    <p class="hint">${esc(est)} Tải gói nào cũng kèm gói “Tổng quan” (nhỏ).</p>`;

  body.onclick = async (e) => {
    const box = e.target.closest(".pkg");
    if (!box) return;
    const url = box.dataset.url;
    const id = box.dataset.id;
    const file = box.dataset.file;
    if (e.target.closest("[data-dl]")) {
      const dlBtn = e.target.closest("[data-dl]");
      const bytes = +dlBtn.dataset.bytes;
      const sha256 = dlBtn.dataset.sha256 || "";
      if (native) {
        try {
          toast("Bắt đầu tải bản đồ…");
          await platform.downloadTilePackage({ id, url, file });
          toast("Đã tải xong. Mất mạng vẫn xem được bản đồ này.");
        } catch (err) {
          toast(`Không tải được: ${friendlyErrorVi(err)}`, 5000);
        }
        renderOffline(meta);
        return;
      }
      startDownload(meta, url, bytes, sha256);
      const ov = pkgs.find((p) => /overview/.test(p.id || p.url));
      if (ov && absUrl(ov.url) !== url && !have.has(absUrl(ov.url)) && !downloading.has(absUrl(ov.url))) {
        startDownload(meta, absUrl(ov.url), ov.bytes, ov.sha256 || "");
      }
      renderOffline(meta);
    } else if (e.target.closest("[data-cancel]")) {
      downloading.get(url)?.ctl.abort();
    } else if (e.target.closest("[data-del]")) {
      if (native) await platform.deleteTilePackage({ file });
      else await deletePackage(url);
      toast("Đã xóa bản đồ này khỏi máy.");
      renderOffline(meta);
    }
  };
}

const pct = (d) => (d.total ? `${Math.floor((d.loaded / d.total) * 100)}% · ${mb(d.loaded)} / ${mb(d.total)}` : mb(d.loaded));

async function startDownload(meta, url, bytes, sha256 = "") {
  if (downloading.has(url)) return;
  try { await navigator.storage?.persist?.(); } catch { /* ignore */ }
  const ctl = new AbortController();
  const d = { loaded: 0, total: bytes || 0, ctl };
  downloading.set(url, d);
  let lastPaint = 0;
  try {
    await downloadPackage(url, {
      expectedBytes: bytes,
      expectedSha256: sha256 || undefined,
      signal: ctl.signal,
      onProgress: (loaded, total) => {
        d.loaded = loaded; d.total = total;
        const now = performance.now();
        if (now - lastPaint < 150) return;
        lastPaint = now;
        const box = document.querySelector(`.pkg[data-url="${CSS.escape(url)}"]`);
        if (box) {
          const pr = box.querySelector("progress");
          if (pr) { pr.max = total || 1; pr.value = loaded; }
          const t = box.querySelector("[data-pct]");
          if (t) t.textContent = pct(d);
        }
      },
    });
    toast("Đã tải xong. Mất mạng vẫn xem được bản đồ này.");
  } catch (e) {
    toast(ctl.signal.aborted ? "Đã hủy tải." : `Không tải được: ${friendlyErrorVi(e)}`, 5000);
  } finally {
    downloading.delete(url);
    if (!$("#sheet-offline").hidden) renderOffline(meta);
  }
}

// ------------------------------------------------------------------------------------------
// settings

/** Privacy summary in "Giới thiệu" (works offline). Keep it in step with docs/PRIVACY_POLICY_VI.md. */
export const PRIVACY_SUMMARY = [
  "Tìm đường khi có mạng: điểm đi, điểm đến, giờ đi và số đo ghe được gửi lên máy chủ caMap để tính con nước và lịch cống. Nếu điểm đi là “Vị trí của bạn”, hoặc app tìm lại đường khi bạn đi lệch, thì đó là vị trí GPS của bạn lúc đó.",
  "Báo “Qua được / Không qua được / Tuyến sai”: chỉ gửi khi bạn bấm Gửi. Gửi vị trí cầu, cống hoặc tuyến, số đo ghe, giờ báo và ghi chú; không gửi vị trí GPS của bạn.",
  "Khi app mở thẳng từ máy chủ caMap: chữ bạn gõ để tìm, điểm giữa bản đồ và điểm bạn chọn cũng được gửi lên máy chủ đó.",
  "Lưu ngay trên máy bạn: loại ghe, cài đặt, nơi đã tìm, tuyến gần nhất, báo cáo chờ gửi. Xóa dữ liệu của trang web này là mất hết.",
  "Không cần tài khoản, không quảng cáo, không công cụ theo dõi. Máy chủ và nơi đặt trang web vẫn thấy địa chỉ mạng (IP) của máy bạn.",
];

export function openSettings(settings, save, meta, { onChange }) {
  const body = $("#settings-body");
  const vs = voiceStatus();
  const native = platform.isNative();
  const voice = vs === "voice" ? `Giọng: ${voiceName()}`
    : vs === "text-only" ? "Máy chưa có giọng tiếng Việt, chỉ hiện chữ. Cài giọng Tiếng Việt trong cài đặt máy để nghe." : "Trình duyệt không hỗ trợ giọng nói.";
  body.innerHTML = `
    <h3 class="sec t-head">Đơn vị đường dài</h3>
    ${seg("units", "Đơn vị đường dài", [["metric", "km, m"], ["nautical", "Hải lý"]], settings.units)}
    <h3 class="sec t-head">Chế độ màu</h3>
    ${themeSeg(settings)}
    <p class="hint">Tự động: Sáng ban ngày, Nắng gắt khi ngoài trời chói, Đêm từ 18:00 đến 6:00.</p>
    <div class="band"></div>
    ${switchRow({ title: "Giọng nói dẫn đường", sub: voice, data: 'data-check="voice"', on: settings.voice })}
    <div class="set-more"><button class="btn" type="button" data-test-voice${vs === "voice" ? "" : ' aria-disabled="true"'}>${uiSvg("sound")}Nghe thử</button>
      ${native && vs !== "voice" ? `<button class="btn" type="button" data-install-voice>Cài giọng Tiếng Việt</button>` : ""}</div>
    ${switchRow({ title: "Bản đồ xoay theo hướng đi", sub: "Khi dẫn đường", data: 'data-check="headingUp"', on: settings.headingUp })}
    ${marginRow(settings, meta)}
    <div class="set"><label class="set-txt" for="set-sim"><span class="t-item">Tốc độ chạy thử</span><span class="t-body muted">So với tốc độ của ghe</span></label>
      <span class="chip select"><select id="set-sim">${[1, 5, 20, 60, 200].map((m) => `<option value="${m}" ${+settings.simMult === m ? "selected" : ""}>${m}×</option>`).join("")}</select>${uiSvg("down")}</span></div>
    ${menuRow("data-clear-route", "saved", "Xóa tuyến đã lưu", "Tuyến giữ trong máy để xem khi mất mạng")}
    <div class="band"></div>
    <h3 class="sec t-head">Giới thiệu</h3>
    <p class="hint">caMap gợi ý tuyến đường thủy cho xuồng, ghe, sà lan ở Miền Tây và TP.HCM. Không cần tài khoản. Khi mất sóng, app tự tìm đường ngay trên máy của bạn.</p>
    <p class="hint">${INDEPENDENT}</p>
    <a class="menu-row" href="du-lieu.html" target="_blank" rel="opener">${uiSvg("info")}<span><span class="t-item">Số liệu trong caMap từ đâu ra</span><span class="t-body muted">Số nào caMap ước tính, số nào trích từ bản tin</span></span>${uiSvg("outside")}</a>
    <h3 class="sec t-head">Quyền riêng tư</h3>
    <ul class="privacy-list muted">${PRIVACY_SUMMARY.map((t) => `<li>${esc(t)}</li>`).join("")}</ul>
    <a class="menu-row" href="privacy.html" target="_blank" rel="opener">${uiSvg("info")}<span><span class="t-item">Chính sách quyền riêng tư</span><span class="t-body muted">Gửi gì, giữ bao lâu, viết thư cho ai</span></span>${uiSvg("outside")}</a>
    <h3 class="sec t-head">Lưu ý an toàn</h3>
    <p class="hint">${DISCLAIMER}</p>
    <p class="hint">Bản đồ: ${esc(meta?.attribution || "© OpenStreetMap contributors (ODbL)")}. Lớp Mực nước, Độ mặn: trích nguyên văn bản tin của cơ quan khí tượng thủy văn, kèm nguồn. Con nước dùng để tính độ hở cầu và giờ chờ là số caMap ước tính, không phải dự báo thủy văn.</p>`;

  body.onclick = (e) => { changeSetting(e, settings, save, meta, onChange); };
  body.querySelectorAll("[data-check]").forEach((cb) => cb.addEventListener("change", () => {
    settings[cb.dataset.check] = cb.checked; save(); onChange(cb.dataset.check);
  }));
  $("#set-sim").addEventListener("change", (e) => { settings.simMult = +e.target.value; save(); });
  body.querySelector("[data-test-voice]").addEventListener("click", () => {
    if (voiceStatus() !== "voice") toast(voice, 4500);
    else speak("Còn 500 mét, quẹo phải vô kênh Tẻ.", true);
  });
  const inst = body.querySelector("[data-install-voice]");
  if (inst) {
    inst.addEventListener("click", () => {
      platform.openInstallVoiceData();
    });
  }
  body.querySelector("[data-clear-route]").addEventListener("click", async () => {
    await clearLastRoute(); toast("Đã xóa tuyến đã lưu."); onChange("lastRoute");
  });
  openSheet("sheet-settings");
}

export { gateState };
