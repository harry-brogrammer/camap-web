// "Bắt đầu đi" needs a position. Until the phone gives one, this stays on the screen: it goes away only
// with a position, with a refusal, or when the user leaves.
import { $, restoreFocus } from "./ui.js";
import { toVnInputValue } from "./format.js";
import { GPS_LOST_MS } from "./nav.js";
import * as platform from "./platform.js";

const RETRY_MS = 3000;  // after "no position": the sky may open up
const ANSWER_MS = 25000; // a phone that does not even say "timed out" (20 s, see platform.js) is asked once more
const NO_GPS = "Không lấy được tín hiệu GPS. Hãy ra chỗ thoáng hoặc dùng “Chạy thử” trong menu\u00a0⋮.";
const ASKING = "Nếu máy hỏi quyền vị trí, hãy chọn “Cho phép”.";

export const gpsDenied = (err) => !!err && (err.code === 1 || err.code === "PERMISSION_DENIED" || /permission|denied/i.test(String(err.message)));

let leave = null;
export const gpsWaiting = () => !!leave;
/** For Back; "Thoát" and Escape do the same. */
export function leaveGpsWait() { if (leave) leave(); }

/** The position; null when the user left. Rejects only when waiting on makes no sense: refused, or no GPS in this device. */
export function waitForGps() {
  leaveGpsWait();
  const dlg = $("#gps-wait");
  const since = toVnInputValue().slice(11, 16);
  const focus = document.activeElement;
  const write = (title, text) => { $("#h-gps-wait").textContent = title; $("#p-gps-wait").textContent = text; };
  let hint = "", long = false, timer = 0, next = 0;
  const show = () => (long ? write(`Vẫn đang chờ GPS, từ ${since}`, NO_GPS + hint) : write("Đang chờ GPS", "Đang kiểm tra tín hiệu GPS…" + hint));
  const takesLong = () => { if (!long) { long = true; show(); } };

  return new Promise((resolve, reject) => {
    const end = (settle, value) => {
      if (leave !== exit) return;
      leave = null;
      clearTimeout(timer);
      clearTimeout(next);
      document.removeEventListener("keydown", onKey);
      dlg.hidden = true;
      restoreFocus(focus);
      settle(value);
    };
    const exit = () => end(resolve, null);
    const onKey = (e) => { if (e.key === "Escape") exit(); };
    leave = exit;
    const ask = () => {
      clearTimeout(next);
      next = setTimeout(ask, ANSWER_MS);
      platform.getCurrentPosition().then((pos) => end(resolve, pos), (err) => {
        if (leave !== exit) return;
        if (gpsDenied(err) || err?.code === "UNSUPPORTED") { end(reject, err); return; }
        takesLong();
        clearTimeout(next);
        next = setTimeout(ask, RETRY_MS);
      });
    };
    show();
    dlg.hidden = false;
    $("#btn-gps-leave").onclick = exit;
    document.addEventListener("keydown", onKey);
    $("#btn-gps-leave").focus();
    timer = setTimeout(takesLong, GPS_LOST_MS);
    ask();
    // a question of the browser that nobody has answered looks just like a GPS that does not answer
    Promise.resolve(globalThis.navigator?.permissions?.query?.({ name: "geolocation" })).then((perm) => {
      if (leave !== exit || perm?.state !== "prompt") return;
      hint = " " + ASKING;
      show();
    }, () => {});
  });
}
