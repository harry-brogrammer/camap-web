// Module Web Worker wrapping the router, so routing never blocks the UI thread.
//
//   const w = new Worker(new URL("./js/router/worker.js", document.baseURI), { type: "module" });
//   w.postMessage({ type: "load", id: 0, baseUrl: new URL("data/router/", document.baseURI).href });
//   w.postMessage({ type: "route", id: 1, request: { from, to, depart, vessel, max_wait_min } });
//   w.onmessage = (e) => { const { id, ok, data, error } = e.data; ... };
//
// Replies: {id, ok: true, data} or {id, ok: false, error, status}. 'load' data = routerInfo(); 'route' data =
// {result, geojson, compute_s}. A 'route' sent before 'load' finished waits for it. A relative baseUrl is
// resolved against this worker script's URL, so pass an absolute URL built from the page's base.

import { loadRouter, planRoute, routerInfo } from "./index.js";

let loading = null;

function reply(id, ok, payload) {
  if (ok) self.postMessage({ id, ok: true, data: payload });
  else self.postMessage({ id, ok: false, error: String(payload && payload.message || payload), status: payload && payload.status || 500 });
}

self.onmessage = async (ev) => {
  const m = ev.data || {};
  if (m.type === "load") {
    loading = loadRouter(m.baseUrl);
    try {
      reply(m.id, true, routerInfo(await loading));
    } catch (err) {
      loading = null;
      reply(m.id, false, err);
    }
  } else if (m.type === "route") {
    try {
      if (!loading) throw Object.assign(new Error("Bộ tìm đường chưa được nạp (gửi 'load' trước)."), { status: 503 });
      const router = await loading;
      reply(m.id, true, planRoute(router, m.request));
    } catch (err) {
      reply(m.id, false, err);
    }
  } else {
    reply(m.id, false, new Error(`unknown message type: ${m.type}`));
  }
};
