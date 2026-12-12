// Agency OS service worker. It does one thing: when a page cannot be loaded
// because the device is offline, it shows a notice instead of the browser's
// error. Nothing from the tool is cached: every page and every number comes
// from the server each time, so the app can never show stale or another
// person's data.
const CACHE = "valiant-shell-v2";
const OFFLINE = "/offline.html";
const SHELL = [OFFLINE, "/app/icon-192.png"];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)));
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});



self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  // The notice's own two files come from the cache, so the notice is whole when offline.
  if (url.origin === self.location.origin && SHELL.includes(url.pathname) && event.request.method === "GET") {
    event.respondWith(caches.match(url.pathname).then((hit) => hit || fetch(event.request)));
    return;
  }
  // Otherwise only whole-page loads; requests for data, scripts and images go straight to the network.
  if (event.request.mode !== "navigate") return;
  event.respondWith(fetch(event.request).catch(() => caches.match(OFFLINE)));
});
