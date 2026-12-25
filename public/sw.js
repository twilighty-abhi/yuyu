const CACHE_NAME = "yuyu-checkin-static-v6";
const MAX_STATIC_ENTRIES = 128;

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET" || new URL(request.url).origin !== self.location.origin) return;

  // Never cache navigations, API responses, ticket pages, or attendee data.
  // IndexedDB holds the explicitly downloaded offline roster; browser caches
  // must contain only versioned static assets.
  if (request.url.includes("/_next/static/") && ["script", "style", "font"].includes(request.destination)) {
    event.respondWith(
      (async () => {
        try {
          const response = await fetch(request);
          if (response.ok && response.type === "basic") {
            const cache = await caches.open(CACHE_NAME);
            await cache.put(request, response.clone());
            const keys = await cache.keys();
            await Promise.all(keys.slice(0, Math.max(0, keys.length - MAX_STATIC_ENTRIES)).map((key) => cache.delete(key)));
          }
          return response;
        } catch {
          return (await caches.match(request)) || Response.error();
        }
      })(),
    );
  }
});

// Push notifications (docs/PUSH_NOTIFICATIONS.md). The server sends short
// text and a path on this site, never a ticket or other private link. A
// notification only ever opens a page of this site: anything that is not a
// same-origin path is replaced by the home page.
function sitePath(value) {
  if (typeof value !== "string" || !/^\/([^/\\]|$)/.test(value) || value.length > 500) return "/";
  try {
    const url = new URL(value, self.location.origin);
    return url.origin === self.location.origin ? url.pathname + url.search + url.hash : "/";
  } catch {
    return "/";
  }
}

function text(value, max) {
  return typeof value === "string" ? value.slice(0, max) : "";
}

self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = {};
  }
  const title = text(data.title, 120) || "Yuyu";
  event.waitUntil(
    self.registration.showNotification(title, {
      body: text(data.body, 300),
      tag: text(data.tag, 80) || undefined,
      icon: "/brand/icon-192.png",
      badge: "/brand/icon-192.png",
      data: { url: sitePath(data.url) },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const target = new URL(sitePath(event.notification.data && event.notification.data.url), self.location.origin).href;
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const client of windows) {
        if (client.url === target && "focus" in client) return client.focus();
      }
      return self.clients.openWindow(target);
    })(),
  );
});

