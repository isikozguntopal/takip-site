// Service worker: shows the reminder notifications and brings the app to the front when one is tapped.
// It does not cache pages, so the app always loads the latest version.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

// The server sends an empty push at 21:00; it knows only which dates have a session, never names or times.
// The text is the one the app saved on this phone for tomorrow (the same as Önizleme). Without it, a fixed text is shown.
const TEXTS_CACHE = 'takip-reminder-texts';
const TEXTS_FILE = 'reminder-texts.json';
const FALLBACK = {
  title: 'Yarın seanslarınız var ♥',
  body: 'Ayrıntılar için uygulamayı açın. İyi akşamlar, yarın da harika bir gün olacak.',
};

function tomorrowKey() {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

async function tomorrowText() {
  try {
    const cache = await caches.open(TEXTS_CACHE);
    const saved = await cache.match(new URL(TEXTS_FILE, self.registration.scope).href);
    if (!saved) return FALLBACK;
    const text = (await saved.json())[tomorrowKey()];
    return text && text.title ? text : FALLBACK;
  } catch {
    return FALLBACK;
  }
}

self.addEventListener('push', (event) => {
  event.waitUntil((async () => {
    const { title, body } = await tomorrowText();
    await self.registration.showNotification(title, {
      body,
      icon: 'icons/icon-192.png',
      badge: 'icons/icon-192.png',
      tag: 'yarin-seanslar',
      renotify: true,
    });
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (windows.length) return windows[0].focus();
    return self.clients.openWindow('./');
  })());
});
