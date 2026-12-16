self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('push', function (event) {
  var payload = {};
  try { payload = event.data ? event.data.json() : {}; } catch (e) { payload = {}; }
  var n = payload.notification || {};
  var d = payload.data || {};
  event.waitUntil(
    self.registration.showNotification(n.title || d.title || 'JJ Playbook', {
      body: n.body || d.body || '',
      icon: '/assets/icon-192.png',
      badge: '/assets/icon-192.png',
      tag: 'jj-playbook',
      data: { url: d.url || '/', go: d.go || '' }
    })
  );
});

self.addEventListener('notificationclick', function (event) {
  event.notification.close();
  var data = event.notification.data || {};
  var url = data.url || '/';
  var go = data.go || '';
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (list) {
    for (var i = 0; i < list.length; i++) {
      var c = list[i];
      if ('focus' in c) {
        // Already-open app: tell it which screen to show, then bring it forward.
        if (go) { try { c.postMessage({ type: 'jj-navigate', go: go }); } catch (e) {} }
        return c.focus();
      }
    }
    // Cold open: the URL carries ?go=… which the app reads on boot.
    if (self.clients.openWindow) return self.clients.openWindow(url);
  }));
});
