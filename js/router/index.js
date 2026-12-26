// caMap static (browser) boat router — public API.
//
//   import { loadRouter, planRoute } from "./js/router/index.js";
//   const router = await loadRouter("data/router/");          // relative to the page (any sub-path)
//   const { result, geojson, compute_s } = planRoute(router, {from, to, depart, vessel, max_wait_min});
//
// The output has the same shape as the local server's POST /api/route. No tide: water level = H5.

import { buildRouter } from "./graph.js";
import { planRoute as planRouteImpl } from "./route.js";

export { buildRouter } from "./graph.js";
export { RouteError } from "./search.js";
export { parseRouteRequest } from "./route.js";

function resolveBase(baseUrl) {
  let base = baseUrl ?? "";
  if (base && !base.endsWith("/")) base += "/";
  const here = typeof location !== "undefined" ? location.href : undefined;
  return here ? new URL(base, here) : new URL(base);
}

async function getJson(url, fetchFn) {
  const r = await fetchFn(url.href);
  if (!r.ok) throw new Error(`Không tải được ${url.pathname.split("/").pop()} (HTTP ${r.status})`);
  return r.json();
}

/**
 * Fetch baseUrl + 'route_graph.json' and 'gates_timeline.json' and build the indexes.
 * baseUrl may be relative (resolved against the page, or the worker script inside a Worker).
 * A missing/broken timeline is tolerated: every gate is then 'unknown'.
 */
export async function loadRouter(baseUrl = "", { fetch: fetchFn = globalThis.fetch } = {}) {
  const base = resolveBase(baseUrl);
  const [graph, timeline] = await Promise.all([
    getJson(new URL("route_graph.json", base), fetchFn),
    getJson(new URL("gates_timeline.json", base), fetchFn).catch(() => null),
  ]);
  const router = buildRouter(graph, timeline);
  router.index; // build the snapping grid now, not on the first query
  return router;
}

/** Plan one route. request = POST /api/route body. opts.now (POSIX s) overrides the clock (tests). */
export function planRoute(router, request, opts = {}) {
  return planRouteImpl(router, request, opts);
}

/** Small summary of a loaded router (counts and gate-data validity). */
export function routerInfo(router) {
  const g = router.graph;
  return {
    counts: g.counts, generated_at: g.generated_at, presets: g.presets, preset_labels: router.presetLabels,
    disclaimer: router.disclaimer, attribution: router.attribution,
    gates_valid_from: router.gateStatus.validFrom, gates_valid_until: router.gateStatus.validUntil,
    gates_generated_at: router.gateStatus.generatedAt,
  };
}
