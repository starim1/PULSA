// 휴대폰 알림 구독 API
//   GET                      공개 키
//   POST { action, ... }     subscribe | unsubscribe | test
import { MAX_DEVICES, cleanConfig, deviceId, loadDevices, saveDevices, send, validSubscription, vapidKeys } from '../lib/push.js';

const lastTest = new Map();

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (req.method === 'GET') return res.json({ publicKey: (await vapidKeys()).publicKey });
    if (req.method !== 'POST') return res.status(405).json({ error: 'method not allowed' });
    const { action, sub, config } = req.body || {};
    if (!validSubscription(sub)) return res.status(400).json({ error: 'invalid subscription' });
    const id = deviceId(sub.endpoint), devices = await loadDevices();

    if (action === 'subscribe') {
      if (!devices[id] && Object.keys(devices).length >= MAX_DEVICES) return res.status(409).json({ error: '등록할 수 있는 기기 수를 넘었습니다' });
      const next = { sub: { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } }, config: cleanConfig(config) };
      const same = devices[id] && JSON.stringify({ sub: devices[id].sub, config: devices[id].config }) === JSON.stringify(next);
      if (!same) { devices[id] = { ...next, at: Date.now() }; await saveDevices(devices); }
      return res.json({ ok: true });
    }
    if (!devices[id]) return res.status(404).json({ error: 'not registered' });
    if (devices[id].sub.keys.auth !== sub.keys.auth) return res.status(403).json({ error: 'forbidden' });
    if (action === 'unsubscribe') {
      delete devices[id];
      await saveDevices(devices);
      return res.json({ ok: true });
    }
    if (action === 'test') {
      if (Date.now() - (lastTest.get(id) || 0) < 5000) return res.status(429).json({ error: '잠시 후 다시 눌러주세요' });
      lastTest.set(id, Date.now());
      const r = await send(devices[id].sub, { title: 'PULSA 알림 테스트', body: '알림이 정상으로 연결됐습니다. 앱을 닫아도 이렇게 도착합니다.', url: '/', tag: 'test' });
      return r === 'ok' ? res.json({ ok: true }) : res.status(502).json({ error: r });
    }
    return res.status(400).json({ error: 'unknown action' });
  } catch (e) {
    console.error('[push]', e);
    return res.status(500).json({ error: '알림 서버 오류' });
  }
}
