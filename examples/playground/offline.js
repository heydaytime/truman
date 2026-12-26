// The playground injects CACHE and FILES for this exact build.
// Never intercept calls, session endpoints, runtime settings or other origins.
self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(FILES)));
});
self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys()) {
        if (key.startsWith("truman-playground-") && key !== CACHE) await caches.delete(key);
      }
      await self.clients.claim();
    })(),
  );
});
self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (
    event.request.method !== "GET" ||
    url.origin !== self.location.origin ||
    url.search ||
    !FILES.includes(url.pathname)
  )
    return;
  event.respondWith(
    (async () => {
      const cached = await (await caches.open(CACHE)).match(event.request);
      return cached ?? fetch(event.request);
    })(),
  );
});
