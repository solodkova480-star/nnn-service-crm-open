/* NNN SERVICE — service worker.
 * Сеть в приоритете (CRM живёт на сервере), кэш только для оболочки и
 * офлайн-заглушки: приложение открывается даже без связи и честно говорит,
 * что нужна сеть. API-запросы никогда не кэшируются.
 *
 * v4: манифест больше не кэшируется «сначала кэш». Раньше он лежал в SHELL и
 * отдавался из кэша вечно — установленные приложения так и не узнали, что
 * описание теперь про кабинет клиента и клиентский ярлык стоит первым. Смена
 * имени кэша выбрасывает старую копию при активации, а манифест теперь идёт
 * из сети (кэш — только запасной вариант без связи). */
const CACHE = "nnn-shell-v4";
const OFFLINE_URL = "/offline.html";
const SHELL = [OFFLINE_URL, "/icons/icon-192.png", "/icons/icon-512.png"];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key)))).then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/")) return;
  if (request.mode === "navigate") {
    event.respondWith(fetch(request).catch(() => caches.match(OFFLINE_URL)));
    return;
  }
  // Манифест — из сети, свежая копия ложится в кэш на случай офлайна.
  if (url.pathname.endsWith(".webmanifest")) {
    event.respondWith(
      fetch(request).then((response) => {
        const copy = response.clone();
        caches.open(CACHE).then((cache) => cache.put(request, copy)).catch(() => undefined);
        return response;
      }).catch(() => caches.match(request).then((cached) => cached || Response.error())),
    );
    return;
  }
  if (/\.(?:png|svg|ico|woff2?)$/.test(url.pathname)) {
    event.respondWith(
      caches.match(request).then((cached) => cached || fetch(request).then((response) => {
        const copy = response.clone();
        caches.open(CACHE).then((cache) => cache.put(request, copy)).catch(() => undefined);
        return response;
      })),
    );
  }
});
