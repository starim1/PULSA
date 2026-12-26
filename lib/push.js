// 휴대폰 푸시 알림 공용 코드 (구독 저장, 발송, 조건 확인)
// 저장소: 비공개 Vercel Blob
//   push/vapid.json    서명 키 (서버가 처음 한 번 만들고 밖으로 내보내지 않음)
//   push/devices.json  기기별 구독 주소와 알림 조건
//   push/state.json    이미 보낸 알림 (알림을 보냈을 때만 기록 → 무료 한도 절약)
import { createHash } from 'node:crypto';
import { get, put } from '@vercel/blob';
import { generateVAPIDKeys, sendNotification } from 'web-push';

const MIN = 60000, HOUR = 3600000, DAY = 86400000;
const SITE = `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL || 'pulsa-kohl.vercel.app'}`;
export const MAX_DEVICES = 10;

async function readJson(name, fallback) {
  const r = await get(`push/${name}.json`, { access: 'private', useCache: false });
  return r?.statusCode === 200 ? new Response(r.stream).json() : fallback;
}
const writeJson = (name, value, extra = {}) => put(`push/${name}.json`, JSON.stringify(value), {
  access: 'private', contentType: 'application/json', addRandomSuffix: false, allowOverwrite: true, ...extra,
});

let vapid = null;
export async function vapidKeys() {
  if (vapid) return vapid;
  vapid = await readJson('vapid', null);
  if (!vapid) {
    // 동시에 두 번 만들어지면 먼저 저장된 키를 쓴다
    try { await writeJson('vapid', generateVAPIDKeys(), { allowOverwrite: false }); } catch {}
    vapid = await readJson('vapid', null);
    if (!vapid) throw new Error('VAPID key unavailable');
  }
  return vapid;
}

export const loadDevices = () => readJson('devices', {});
export const saveDevices = d => writeJson('devices', d);
export const deviceId = endpoint => createHash('sha256').update(endpoint).digest('hex').slice(0, 24);

// 실제 푸시 서비스 주소만 허용 (서버가 임의의 주소로 요청을 보내지 않도록)
export function validSubscription(sub) {
  try {
    const u = new URL(sub.endpoint);
    return u.protocol === 'https:' && !u.port && sub.endpoint.length < 1000
      && /(^|\.)push\.apple\.com$|^fcm\.googleapis\.com$|(^|\.)push\.services\.mozilla\.com$|(^|\.)notify\.windows\.com$/.test(u.hostname)
      && /^[\w\-+/=]{20,200}$/.test(sub.keys?.p256dh) && /^[\w\-+/=]{10,60}$/.test(sub.keys?.auth);
  } catch { return false; }
}

const TICKER = /^[A-Z0-9.\-^=]{1,15}$/;
export function cleanConfig(c = {}) {
  const arr = x => Array.isArray(x) ? x : [];
  const on = k => c.prefs?.[k] !== false;
  return {
    prefs: { breaking: on('breaking'), price: on('price'), move: on('move'), events: on('events'), earnings: on('earnings'), morning: on('morning') },
    tickers: [...new Set(arr(c.tickers).map(String).filter(t => TICKER.test(t)))].slice(0, 60),
    alerts: arr(c.alerts).filter(a => TICKER.test(a?.tk) && ['above', 'below'].includes(a.type) && Number.isFinite(+a.val))
      .slice(0, 50).map(a => ({ id: String(a.id).slice(0, 20), tk: a.tk, type: a.type, val: +a.val })),
    events: arr(c.events).map(String).filter(e => /^\d{12,14}_/.test(e)).slice(0, 60).map(e => e.slice(0, 120)),
  };
}

// 결과: 'ok' | 'gone'(구독 만료) | 오류 설명
export async function send(sub, msg) {
  const keys = await vapidKeys();
  try {
    await sendNotification(sub, JSON.stringify(msg), {
      TTL: msg.ttl || 3600, urgency: 'high', timeout: 8000,
      vapidDetails: { subject: SITE, publicKey: keys.publicKey, privateKey: keys.privateKey },
    });
    return 'ok';
  } catch (e) {
    return e.statusCode === 404 || e.statusCode === 410 ? 'gone' : `${e.statusCode || ''} ${String(e.body || e.message).slice(0, 120)}`.trim();
  }
}

// ─────────────── 조건 확인 ───────────────
async function api(path) {
  try {
    const r = await fetch(SITE + path, { signal: AbortSignal.timeout(25000) });
    if (r.ok) return await r.json();
    console.warn('[push-check] fail', path.split('?')[0], r.status);
  } catch (e) { console.warn('[push-check] fail', path.split('?')[0], e.name); }
  return null;
}

const zoned = (t, tz) => Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
  timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short',
}).formatToParts(t).map(p => [p.type, p.value]));
const dateOf = (t, tz) => { const p = zoned(t, tz); return `${p.year}-${p.month}-${p.day}`; };
const isKR = tk => /\.K[SQ]$/.test(tk);
const pct = q => q?.pc ? (q.p - q.pc) / q.pc * 100 : null;
const signed = v => `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`;
const money = (tk, v) => isKR(tk) ? `${Math.round(v).toLocaleString('en-US')}원` : `$${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const nameOf = tk => tk.replace(/\.K[SQ]$/, '');

const grams = t => { const c = t.toLowerCase().replace(/[^\p{L}\p{N}]/gu, ''), g = new Set(); for (let i = 0; i < c.length - 1; i++) g.add(c.slice(i, i + 2)); return g; };
export function sameStory(a, b) { const x = grams(a), y = grams(b); let k = 0; for (const v of x) if (y.has(v)) k++; return 2 * k / (x.size + y.size || 1) > 0.42; }

async function loadQuotes(tickers) {
  const list = [...tickers].sort(), out = {};
  for (let i = 0; i < list.length; i += 20) {
    const d = await api(`/api/stock?symbols=${list.slice(i, i + 20).map(encodeURIComponent).join(',')}`);
    Object.assign(out, d?.quotes);
  }
  return out;
}

// 한 기기에 보낼 알림 후보. key는 중복 발송을 막는 이름
export function buildMessages(cfg, data, now = Date.now()) {
  const out = [], { quotes, breaking, earnings } = data, p = cfg.prefs;
  if (p.breaking) for (const n of breaking) {
    if (now - n.t > 3 * HOUR) continue;
    const title = (n.ko || n.title).replace(/^[\[(<【]?\s*속보\s*[\])>】:]?\s*/, '');
    out.push({ story: n.title, title: '속보', body: `${title}\n${n.src}${n.others?.length ? ` 외 ${n.others.length}개 매체` : ''}`, url: n.url, tag: 'brk-' + n.id });
  }
  if (p.price) for (const a of cfg.alerts) {
    const q = quotes[a.tk];
    if (!q || now - q.t > 30 * MIN || !(a.type === 'above' ? q.p >= a.val : q.p <= a.val)) continue;
    out.push({ key: `price:${a.id}:${a.val}`, title: `${nameOf(a.tk)} ${money(a.tk, a.val)} ${a.type === 'above' ? '이상' : '이하'} 도달`, body: `현재가 ${money(a.tk, q.p)}${pct(q) != null ? ` (${signed(pct(q))})` : ''}`, url: '/', tag: 'price-' + a.id });
  }
  if (p.move) for (const tk of cfg.tickers) {
    const q = quotes[tk], c = pct(q);
    // 실제 체결 시각이 최근일 때만 (주말·휴장일에 지난 변동을 다시 알리지 않도록)
    if (c == null || Math.abs(c) < 5 || !q.mt || now - q.mt > 90 * MIN) continue;
    const level = Math.floor(Math.abs(c) / 5) * 5;
    out.push({ key: `move:${tk}:${dateOf(q.mt, isKR(tk) ? 'Asia/Seoul' : 'America/New_York')}:${c > 0 ? 'u' : 'd'}${level}`, title: `${nameOf(tk)} ${signed(c)} ${c > 0 ? '급등' : '급락'}`, body: `현재가 ${money(tk, q.p)} · 전일 ${money(tk, q.pc)}`, url: '/', tag: 'move-' + tk });
  }
  if (p.events) for (const id of cfg.events) {
    const i = id.indexOf('_'), left = +id.slice(0, i) - now;
    if (left > 45 * MIN || left < -5 * MIN) continue;
    const m = Math.round(left / MIN);
    out.push({ key: 'event:' + id, title: id.slice(i + 1), body: m > 1 ? `약 ${m}분 후 예정입니다` : '지금 발표 시간입니다', url: '/', tag: 'event', ttl: 1800 });
  }
  if (p.earnings) for (const e of earnings) {
    if (!cfg.tickers.includes(e.symbol) || e.epsActual == null) continue;
    const eps = `EPS $${(+e.epsActual).toFixed(2)}${e.epsEstimate ? ` (예상 $${(+e.epsEstimate).toFixed(2)}, ${signed((e.epsActual - e.epsEstimate) / Math.abs(e.epsEstimate) * 100)})` : ''}`;
    const rev = e.revenueActual ? `\n매출 $${(e.revenueActual / 1e9).toFixed(2)}B${e.revenueEstimate ? ` (예상 $${(e.revenueEstimate / 1e9).toFixed(2)}B)` : ''}` : '';
    out.push({ key: `earn:${e.symbol}:${e.date}`, title: `${e.symbol} 실적 발표`, body: eps + rev, url: '/', tag: 'earn-' + e.symbol, ttl: 6 * 3600 });
  }
  if (p.morning) {
    const k = zoned(now, 'Asia/Seoul'), mins = +k.hour * 60 + +k.minute, spy = quotes.SPY;
    // 한국 06:30~09:00, 간밤에 미국장이 실제로 열렸을 때만
    if (mins >= 390 && mins < 540 && spy?.mt && now - spy.mt < 6 * HOUR) {
      const line = [['S&P 500', '^GSPC'], ['나스닥', '^IXIC']].filter(([, s]) => pct(quotes[s]) != null).map(([n, s]) => `${n} ${signed(pct(quotes[s]))}`).join(' · ');
      const mine = cfg.tickers.filter(t => !isKR(t) && quotes[t]?.mt && now - quotes[t].mt < 12 * HOUR && pct(quotes[t]) != null)
        .sort((a, b) => Math.abs(pct(quotes[b])) - Math.abs(pct(quotes[a]))).slice(0, 3).map(t => `${t} ${signed(pct(quotes[t]))}`).join(', ');
      if (line) out.push({ key: `morning:${dateOf(now, 'Asia/Seoul')}`, title: '간밤 미국 증시', body: line + (mine ? `\n내 종목: ${mine}` : ''), url: '/', tag: 'morning', ttl: 4 * 3600 });
    }
  }
  return out;
}

export async function runChecks(now = Date.now()) {
  const devices = await loadDevices(), ids = Object.keys(devices);
  if (!ids.length) return { devices: 0 };
  const cfgs = ids.map(i => devices[i].config), any = k => cfgs.some(c => c.prefs[k]);

  const k = zoned(now, 'Asia/Seoul'), kst = +k.hour * 60 + +k.minute, morning = kst >= 390 && kst < 540;
  const need = new Set();
  for (const c of cfgs) {
    if (c.prefs.price) c.alerts.forEach(a => need.add(a.tk));
    if (c.prefs.move || (morning && c.prefs.morning)) c.tickers.forEach(t => need.add(t));
    if (morning && c.prefs.morning) ['^GSPC', '^IXIC', 'SPY'].forEach(t => need.add(t));
  }
  const [quotes, brk, earn] = await Promise.all([
    need.size ? loadQuotes(need) : {},
    any('breaking') ? api('/api/news?type=breaking') : null,
    any('earnings') && cfgs.some(c => c.tickers.length) ? api('/api/finnhub?type=earnings_calendar') : null,
  ]);
  const since = new Date(now - 1.5 * DAY).toISOString().slice(0, 10);
  const data = { quotes, breaking: brk?.items || [], earnings: (earn?.earningsCalendar || []).filter(e => e.date >= since && e.epsActual != null) };

  const plans = ids.map(id => [id, buildMessages(devices[id].config, data, now)]).filter(([, m]) => m.length);
  const summary = { devices: ids.length, tickers: cfgs.map(c => c.tickers.length), alerts: cfgs.map(c => c.alerts.length), events: cfgs.map(c => c.events.length), wanted: need.size, quotes: Object.keys(quotes).length, breaking: data.breaking.length, sent: 0, errors: [] };
  if (!plans.length) return summary;

  const state = await readJson('state', {});
  let stateDirty = false, devicesDirty = false;
  for (const [id, msgs] of plans) {
    const st = state[id] ??= { sent: {}, stories: [] };
    const fresh = msgs.filter(m => m.story ? !st.stories.some(s => sameStory(s, m.story)) : !st.sent[m.key]).slice(0, 6);
    for (const m of fresh) {
      if (m.story && st.stories.some(s => sameStory(s, m.story))) continue;
      const r = await send(devices[id].sub, { title: m.title, body: m.body, url: m.url, tag: m.tag, ttl: m.ttl });
      if (r === 'gone') { delete devices[id]; delete state[id]; stateDirty = devicesDirty = true; break; }
      if (r !== 'ok') { summary.errors.push(r); continue; }   // 다음 확인 때 다시 시도
      if (m.story) st.stories = [m.story, ...st.stories].slice(0, 40); else st.sent[m.key] = now;
      stateDirty = true; summary.sent++;
    }
    // 가격 알림은 한 번만 울려야 하므로 오래 보관하고, 나머지는 10일 뒤 정리
    if (stateDirty) for (const k in st.sent) if (now - st.sent[k] > (k.startsWith('price:') ? 365 : 10) * DAY) delete st.sent[k];
  }
  if (stateDirty) await writeJson('state', state);
  if (devicesDirty) {   // 확인하는 사이 바뀐 설정을 덮어쓰지 않도록 다시 읽고 만료된 기기만 제거
    const latest = await loadDevices();
    for (const i of ids) if (!devices[i]) delete latest[i];
    await saveDevices(latest);
  }
  return summary;
}
