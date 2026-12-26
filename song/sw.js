self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil((async () => {
  const scope = ":" + new URL("./", self.location.href).pathname;   // ":/ca-map/song/"
  for (const k of await caches.keys()) if (k.includes(scope)) await caches.delete(k);
  await self.registration.unregister();
  for (const c of await self.clients.matchAll({ type: "window" })) c.navigate(c.url);
})()));
