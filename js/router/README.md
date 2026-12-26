# js/router — caMap boat router in the browser

Exact port of the Python reference router (`pipeline/router/`, rules in its README) for the static site.
ES modules, no bundler, no dependencies. Data: `route_graph.json` + `gates_timeline.json` written by
`python -m router.export_web` (see "Web (static) router" in `pipeline/router/README.md`).

**No tide** (p5 predictions are internal): water level = H5 everywhere, so bridge clearances never get a
low-water bonus; waits and "xuất phát sớm nhất" are driven by gate states only. The disclaimer says so.

## API

```js
import { loadRouter, planRoute, routerInfo, RouteError } from "./js/router/index.js";
const router = await loadRouter("data/router/");   // fetches route_graph.json + gates_timeline.json (relative OK)
const { result, geojson, compute_s } = planRoute(router, {
  from: [106.706, 10.775], to: [105.788, 10.034], depart: "2026-12-16T06:00+07:00",   // depart optional (now)
  vessel: { preset: "xuong" /* or air_draft_m, draft_m, beam_m, speed_kmh, safety_margin_m */ }, max_wait_min: 120,
});
```

- `result` / `geojson` have the same keys (and key order) as the server's `POST /api/route` (`router summary.json`
  and `output.to_geojson`), `level_minus_h5_m` stripped like the server. Bad input or unroutable points throw
  `RouteError` (`.status = 400`, Vietnamese `.message`, same texts as the server).
- `loadRouter(baseUrl, {fetch})`: a missing timeline is tolerated (all gates `unknown`). After the timeline's
  `valid_until`, gates are `unknown`. `buildRouter(graphJson, timelineJson)` builds from parsed JSON.
- Web Worker (`worker.js`, module worker): post `{type: "load", id, baseUrl}` then `{type: "route", id, request}`;
  replies `{id, ok: true, data}` or `{id, ok: false, error, status}`. A relative `baseUrl` resolves against the
  worker script, so pass an absolute one, e.g. `new URL("data/router/", document.baseURI).href`.

## Files

`pyfmt.js` (Python-compatible round/format/sum/time), `geo.js` (model.py), `graph.js` (loader.py: network,
snapping grid, gate timeline), `search.js` (search.py), `instructions.js`, `output.js`, `route.js`
(plan_route + server request validation), `index.js` (public API), `worker.js`.

## Tests

`node --test webapp/tests/router.test.mjs`: parity with Python goldens (`webapp/tests/fixtures/router/`) on the
synthetic network (always) and on the real export (when `pipeline/data/derived/router/web/` matches the goldens),
request validation, output shape, and HCMC → Cần Thơ timing (< 2 s; ~20–40 ms warm in Node).
`webapp/tests/parity_danger.test.mjs`: the dangerous branches (closed gates, locks, waits, expired schedule, low
bridges), see `webapp/tests/fixtures/router/README.md`.
