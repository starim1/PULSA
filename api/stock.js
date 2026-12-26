// 시세 API
//   ?symbols=A,B,C        현재가 묶음 조회 → { quotes: { A: { p, pc, t, src } }, missing }
//   ?symbol=A&range=1y    차트 (Yahoo 차트 응답 형식)
//
// Yahoo는 Vercel 공용 IP를 수시로 429로 막는다. 그래서 종류별로 다른 공급원을 쓰고,
// 마지막 정상값을 Runtime Cache에 보관해 모든 기기가 같은 값을 본다.
//   미국 종목·ETF : Finnhub → Yahoo
//   지수·금       : Yahoo → FMP (하루 250회 한도라 간격 제한)
//   코인          : Coinbase → Yahoo
//   환율          : Yahoo → Frankfurter (유럽중앙은행 일별 고시)
//   한국 종목     : Yahoo → KRX 종가
//   WTI           : Yahoo → 마지막 정상값
import { getCache } from '@vercel/functions';

const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36',
  'Accept': 'application/json',
};
const MIN = 60000, DAY = 86400000;
const FMP_SYMBOL = { '^GSPC': '^GSPC', '^IXIC': '^IXIC', '^DJI': '^DJI', '^RUT': '^RUT', '^VIX': '^VIX', 'GC=F': 'GCUSD' };
const isUS = s => /^[A-Z]{1,5}([.-][A-Z])?$/.test(s);
const isCrypto = s => /^[A-Z]{2,6}-USD$/.test(s);
const isFx = s => /^[A-Z]{3}(USD)?=X$/.test(s);
let coolUntil = 0;   // 429를 받으면 이 시각까지 Yahoo 묶음 조회를 쉰다

const store = () => getCache({ namespace: 'pulsa' });
const cacheGet = async k => { try { return await store().get(k); } catch { return null; } };
const cacheSet = async (k, v, ttl) => { try { await store().set(k, v, { ttl }); } catch {} };

async function getJson(url, headers) {
  try {
    const r = await fetch(url, { headers, signal: AbortSignal.timeout(6000) });
    return { status: r.status, data: r.ok ? await r.json() : null };
  } catch { return { status: 0, data: null }; }
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  const { symbol, symbols, range = '1y', interval = '1d' } = req.query;
  if (symbols) return batchQuotes(symbols, res);
  if (!symbol) return res.status(400).json({ error: 'symbol required' });
  return chart(String(symbol), String(range), String(interval), res);
}

// ─────────────── 현재가 묶음 ───────────────
async function batchQuotes(symbols, res) {
  const list = [...new Set(String(symbols).split(',').map(s => s.trim()).filter(s => /^[\w.^=\-]{1,20}$/.test(s)))].slice(0, 20);
  if (!list.length) return res.status(400).json({ error: 'symbols required' });

  const saved = Object.fromEntries(await Promise.all(list.map(async s => [s, await cacheGet('q:' + s)])));
  const got = {};
  // t: 조회 시각, mt: 실제 마지막 체결 시각(아는 경우만)
  const put = (s, p, pc, src, t = Date.now(), mt = null) => { if (p > 0) got[s] = { p, pc: pc > 0 ? pc : null, t, src, ...(mt ? { mt } : {}) }; };
  const need = test => list.filter(s => !got[s] && !(saved[s] && Date.now() - saved[s].t < 50000) && test(s));

  // 1) Yahoo보다 안정적인 전용 공급원
  await Promise.all([
    ...need(isUS).map(async s => {
      const m = (await buildFromFinnhub(s))?.chart.result[0].meta;
      if (m) put(s, m.regularMarketPrice, m.previousClose, 'finnhub', undefined, m.regularMarketTime * 1000);
    }),
    ...need(isCrypto).map(async s => {
      const { data } = await getJson(`https://api.exchange.coinbase.com/products/${s}/stats`, HEADERS);
      if (data) put(s, +data.last, +data.open, 'coinbase');   // 24시간 전 대비
    }),
  ]);

  // 2) Yahoo: 묶음 1회, 실패하면 개별 차트
  let yahooStatus = null;
  let rest = need(() => true);
  if (rest.length && Date.now() >= coolUntil) {
    const r = await getJson(`https://query1.finance.yahoo.com/v8/finance/spark?symbols=${rest.map(encodeURIComponent).join(',')}&range=1d&interval=5m`, HEADERS);
    yahooStatus = r.status;
    for (const [s, x] of Object.entries(r.data || {})) {
      if (list.includes(s) && x) put(s, (x.close || []).filter(v => v != null).pop(), x.previousClose ?? x.chartPreviousClose, 'yahoo', undefined, ((x.timestamp || []).at(-1) || 0) * 1000);
    }
    if (r.status === 429) coolUntil = Date.now() + MIN;
    rest = need(() => true);
    await Promise.all(rest.slice(0, 8).map(async s => {
      const { data } = await getJson(`https://query2.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(s)}?range=1d&interval=5m`, HEADERS);
      const m = data?.chart?.result?.[0]?.meta;
      if (m) put(s, m.regularMarketPrice, m.previousClose ?? m.chartPreviousClose, 'yahoo', undefined, (m.regularMarketTime || 0) * 1000);
    }));
  }

  // 3) 그래도 없으면 보조 공급원
  const closed = marketClosedInfo();
  const settled = s => {   // 장이 닫혀 있고 마감 뒤에 받은 값이면 그 값이 곧 현재가
    const q = saved[s];
    if (!q || q.src === 'ecb') return false;
    return (s.startsWith('^') && closed.stock && q.t >= closed.lastClose) || (s === 'GC=F' && closed.weekend && q.t >= closed.lastClose);
  };
  await Promise.all([
    ...need(s => FMP_SYMBOL[s] && !settled(s) && !(saved[s] && Date.now() - saved[s].t < 20 * MIN)).map(async s => {
      if (!process.env.FMP_API_KEY) return;
      const { data } = await getJson(`https://financialmodelingprep.com/stable/quote?symbol=${encodeURIComponent(FMP_SYMBOL[s])}&apikey=${process.env.FMP_API_KEY}`);
      const q = data?.[0];
      if (q) put(s, q.price, q.previousClose, 'fmp');
    }),
    fillFx(need(isFx), put, saved),
    fillKrx(need(s => /^\d{6}\.K[SQ]$/.test(s)), put, saved),
  ]);

  await Promise.all(Object.entries(got).map(([s, q]) => cacheSet('q:' + s, q, 14 * 86400)));
  const quotes = {};
  for (const s of list) {
    if (got[s]) quotes[s] = got[s];
    else if (saved[s]) quotes[s] = settled(s) ? { ...saved[s], t: Date.now() } : saved[s];
  }
  const missing = list.filter(s => !quotes[s]);
  res.setHeader('Cache-Control', missing.length ? 's-maxage=30' : 's-maxage=60, stale-while-revalidate=300');
  return res.json({ quotes, missing, yahooStatus });
}

// KRW=X → USD/KRW, EURUSD=X → EUR/USD. 하루 한 번 고시되는 값이라 t를 고시일로 둔다
async function fillFx(list, put, saved) {
  if (!list.length) return;
  const from = new Date(Date.now() - 10 * DAY).toISOString().slice(0, 10);
  await Promise.all(list.map(async s => {
    const [base, quote] = s.length === 8 ? [s.slice(0, 3), s.slice(3, 6)] : ['USD', s.slice(0, 3)];
    const { data } = await getJson(`https://api.frankfurter.dev/v1/${from}..?base=${base}&symbols=${quote}`, HEADERS);
    const days = Object.keys(data?.rates || {}).sort();
    if (days.length < 2) return;
    const t = Date.parse(days.at(-1) + 'T14:00:00Z');
    if (saved[s] && saved[s].t > t) return;   // 더 최근에 받아 둔 시장 환율이 있으면 유지
    put(s, data.rates[days.at(-1)][quote], data.rates[days.at(-2)][quote], 'ecb', t);
  }));
}

// 한국 종목: 자체 KRX API의 최근 영업일 종가 (ETF는 KRX 종목 목록에 없어 제외됨)
async function fillKrx(list, put, saved) {
  const host = process.env.VERCEL_PROJECT_PRODUCTION_URL;
  if (!list.length || !host) return;
  let data = null;
  try {
    const r = await fetch(`https://${host}/api/krx-stocks`, { signal: AbortSignal.timeout(9000) });
    if (r.ok) data = await r.json();
  } catch {}
  if (!data?.stocks || !data.basDd) return;
  const t = Date.parse(data.basDd.replace(/(\d{4})(\d{2})(\d{2})/, '$1-$2-$3') + 'T15:30:00+09:00');
  for (const s of list) {
    const k = data.stocks[s.slice(0, 6)];
    if (k?.price && !(saved[s] && saved[s].t > t)) put(s, k.price, k.price - (k.change || 0), 'krx', t);
  }
}

function marketClosedInfo(now = Date.now()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric',
  }).formatToParts(now).map(x => [x.type, +x.value]));
  const wall = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);   // 뉴욕 벽시계 시각을 UTC처럼 취급
  const dow = new Date(wall).getUTCDay(), mins = p.hour * 60 + p.minute;
  const CLOSE = 16 * 60 + 30;                                            // 지연 시세 반영까지 30분 여유
  let d = Date.UTC(p.year, p.month - 1, p.day) + CLOSE * MIN;
  while (d > wall || [0, 6].includes(new Date(d).getUTCDay())) d -= DAY;
  return {
    stock: dow === 0 || dow === 6 || mins < 570 || mins >= CLOSE,
    weekend: dow === 6 || (dow === 0 && mins < 18 * 60),
    lastClose: now - (wall - d),
  };
}

// ─────────────── 차트 ───────────────
async function chart(symbol, range, interval, res) {
  const short = range === '1d' || range === '5d';
  const key = `c:${symbol}:${range}:${interval}`;
  const send = (data, cc) => { res.setHeader('Cache-Control', cc); return res.json(data); };
  const okCache = short ? 's-maxage=60, stale-while-revalidate=600' : 's-maxage=900, stale-while-revalidate=86400';

  let yahooStatus = 0;
  for (const host of ['query1', 'query2']) {
    const r = await getJson(`https://${host}.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=${interval}&range=${range}`, HEADERS);
    yahooStatus = r.status;
    if (r.data?.chart?.result?.[0]) {
      if (!short) await cacheSet(key, r.data, 3 * 86400);
      return send(r.data, okCache);
    }
  }

  if (short) {
    const data = (isUS(symbol) && await buildFromFinnhub(symbol)) || null;
    if (data) return send(data, okCache);
  } else {
    const saved = await cacheGet(key);
    if (saved) return send(saved, 's-maxage=300');
    const data = await buildFromTwelveSeries(symbol, range) || await buildFromFmpHistory(symbol, range);
    if (data) {
      await cacheSet(key, data, 6 * 3600);
      return send(data, okCache);
    }
  }
  res.setHeader('Cache-Control', 'no-store');
  return res.status(502).json({ error: 'fetch failed', yahooStatus });
}

// 일봉 예비 공급원. 무료 한도가 작아 Yahoo가 막혔을 때만 부르고 6시간 보관한다
const RANGE_DAYS = { '1mo': 31, '3mo': 92, '6mo': 183, '1y': 366, '2y': 731, '5y': 1827 };

async function buildFromTwelveSeries(symbol, range) {
  if (!process.env.TWELVE_DATA_KEY || !isUS(symbol) || !RANGE_DAYS[range]) return null;
  const weekly = range === '5y';
  const size = Math.ceil(RANGE_DAYS[range] * (weekly ? 1 / 7 : 5 / 7));
  const { data } = await getJson(`https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(symbol)}&interval=${weekly ? '1week' : '1day'}&outputsize=${size}&order=ASC&apikey=${process.env.TWELVE_DATA_KEY}`);
  return seriesToChart(symbol, (data?.values || []).map(v => ({ ...v, date: v.datetime })), 'twelve-series');
}

async function buildFromFmpHistory(symbol, range) {
  if (!process.env.FMP_API_KEY || !RANGE_DAYS[range] || !(isUS(symbol) || FMP_SYMBOL[symbol])) return null;
  const from = new Date(Date.now() - RANGE_DAYS[range] * DAY).toISOString().slice(0, 10);
  const { data } = await getJson(`https://financialmodelingprep.com/stable/historical-price-eod/full?symbol=${encodeURIComponent(FMP_SYMBOL[symbol] || symbol)}&from=${from}&apikey=${process.env.FMP_API_KEY}`);
  return Array.isArray(data) ? seriesToChart(symbol, data.sort((a, b) => a.date < b.date ? -1 : 1), 'fmp-history') : null;
}

function seriesToChart(symbol, rows, source) {
  if (rows.length < 2) return null;
  const col = k => rows.map(r => r[k] == null ? null : +r[k]);
  const close = col('close');
  return { chart: { result: [{
    meta: { symbol, regularMarketPrice: close.at(-1), chartPreviousClose: close.at(-2), previousClose: close.at(-2), _source: source },
    timestamp: rows.map(r => Date.parse(String(r.date).slice(0, 10) + 'T14:30:00Z') / 1000),
    indicators: { quote: [{ open: col('open'), high: col('high'), low: col('low'), close, volume: col('volume') }] },
  }] } };
}

// Finnhub 현재가 (미국 종목, 무료 60회/분)
async function buildFromFinnhub(symbol) {
  if (!process.env.FINNHUB_API_KEY) return null;
  const { data: q } = await getJson(`https://finnhub.io/api/v1/quote?symbol=${encodeURIComponent(symbol.replace('-', '.'))}&token=${process.env.FINNHUB_API_KEY}`);
  if (!q?.c) return null;
  return { chart: { result: [{
    meta: { symbol, regularMarketPrice: q.c, chartPreviousClose: q.pc, previousClose: q.pc, regularMarketTime: q.t || 0, _source: 'finnhub-quote-fallback' },
    indicators: { quote: [{ open: [q.o], high: [q.h], low: [q.l], close: [q.c], volume: [0] }] },
    timestamp: [Math.floor(Date.now() / 1000)],
  }] } };
}
