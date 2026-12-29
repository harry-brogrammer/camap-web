// Offline map packages: whole .pmtiles files stored in Cache Storage, read back by a custom
// pmtiles Source (falls back to HTTP Range requests when the package is not downloaded).
/* global pmtiles */

export const TILE_CACHE = "camap-pmtiles-v1";

const blobs = new Map();   // absolute url -> Blob | null (null = known not cached)
let protocol = null;
let registered = false;

function getProtocol() {
  if (!protocol && typeof pmtiles !== "undefined") protocol = new pmtiles.Protocol();
  return protocol;
}

export function registerProtocol(maplibregl) {
  if (registered) return;
  const p = getProtocol();
  if (!p) return;
  maplibregl.addProtocol("pmtiles", p.tile);
  registered = true;
}

async function cachedBlob(url) {
  if (blobs.has(url)) return blobs.get(url);
  let blob = null;
  try {
    if (typeof caches !== "undefined") {
      const c = await caches.open(TILE_CACHE);
      const r = await c.match(url);
      if (r) blob = await r.blob();
    }
  } catch { /* Cache Storage unavailable (e.g. insecure context) */ }
  blobs.set(url, blob);
  return blob;
}

/** pmtiles Source: Cache Storage first, network (HTTP Range) otherwise. */
export class CachedSource {
  constructor(url, netSource = null) {
    this.url = url;
    this.net = netSource || (typeof pmtiles !== "undefined" ? new pmtiles.FetchSource(url) : null);
  }
  getKey() { return this.url; }
  async getBytes(offset, length, signal, etag) {
    const blob = await cachedBlob(this.url);
    if (blob) {
      const data = await blob.slice(offset, offset + length).arrayBuffer();
      return { data };
    }
    if (!this.net) throw new Error("Đang mất mạng và chưa tải bản đồ về máy.");
    return this.net.getBytes(offset, length, signal, etag);
  }
}

/** Make the global protocol use a CachedSource for this archive URL (absolute http URL). */
export function registerArchive(url) {
  const p = getProtocol();
  if (p && typeof pmtiles !== "undefined") p.add(new pmtiles.PMTiles(new CachedSource(url)));
}

export function absUrl(u) {
  if (typeof location !== "undefined" && location.href) return new URL(u, location.href).href;
  return String(u);
}

/** Map of absolute url -> {bytes, downloadedAt} for downloaded packages. */
export async function listDownloaded() {
  const out = new Map();
  try {
    const c = await caches.open(TILE_CACHE);
    for (const req of await c.keys()) {
      const r = await c.match(req);
      out.set(req.url, {
        bytes: +(r.headers.get("Content-Length") || 0),
        downloadedAt: r.headers.get("X-Camap-Downloaded-At"),
      });
    }
  } catch { /* ignore */ }
  return out;
}

async function sha256Hex(buffer) {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", buffer);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Download a whole package into Cache Storage. onProgress(loaded, total).
 * Resolves to the byte size. The service worker does not intercept .pmtiles.
 */
export async function downloadPackage(url, { expectedBytes, expectedSha256, onProgress, signal } = {}) {
  url = absUrl(url);
  const res = await fetch(url, { signal, cache: "no-store" });
  if (!res.ok || !res.body) throw new Error(`Tải không được (HTTP ${res.status}).`);
  const contentEncoding = (res.headers.get("Content-Encoding") || "").trim();
  const headerLen = +(res.headers.get("Content-Length") || 0);
  // Prefer uncompressed expectedBytes from meta.json so gzip/br Content-Length never breaks verification.
  const total = +(expectedBytes || (!contentEncoding ? headerLen : 0) || 0);
  const reader = res.body.getReader();
  const chunks = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.byteLength;
    if (onProgress) onProgress(loaded, total);
  }
  if (total && loaded !== total) throw new Error("Tải bị dở dang, hãy thử lại.");

  const merged = new Uint8Array(loaded);
  let off = 0;
  for (const ch of chunks) { merged.set(ch, off); off += ch.byteLength; }

  if (expectedSha256 && globalThis.crypto?.subtle) {
    const actual = await sha256Hex(merged.buffer);
    if (actual.toLowerCase() !== String(expectedSha256).trim().toLowerCase()) {
      throw new Error("Tệp bản đồ tải về bị hỏng, hãy thử lại.");
    }
  }

  const blob = new Blob([merged], { type: "application/octet-stream" });
  try {
    const c = await caches.open(TILE_CACHE);
    await c.put(url, new Response(blob, {
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(blob.size),
        "X-Camap-Downloaded-At": new Date().toISOString(),
      },
    }));
  } catch (e) {
    if (e && (e.name === "QuotaExceededError" || /quota/i.test(String(e.message)))) {
      throw new Error("Máy không đủ chỗ để lưu bản đồ này.");
    }
    throw e;
  }
  blobs.delete(url);
  registerArchive(url); // fresh instance: header/directories re-read from the cached copy
  return blob.size;
}

export async function deletePackage(url) {
  url = absUrl(url);
  const c = await caches.open(TILE_CACHE);
  await c.delete(url);
  blobs.delete(url);
  registerArchive(url);
}
