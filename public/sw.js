// 알림 표시 전용 서비스 워커 (화면 캐시는 하지 않는다 → 업데이트가 늦게 반영될 일이 없음)
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = e.notification.data?.url;
  e.waitUntil((async () => {
    if (url) return self.clients.openWindow(url);
    const [win] = await self.clients.matchAll({ type: 'window' });
    return win ? win.focus() : self.clients.openWindow('/');
  })());
});
