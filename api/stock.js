// 시세 API
//   ?symbols=A,B,C        현재가 묶음 조회 (Yahoo 호출 1번) → { quotes, missing }
//   ?symbol=A&range=1y    차트 (Yahoo → Finnhub → Twelve Data)
// 응답은 CDN에 캐시한다. 캐시 없이 종목마다 호출하면 Yahoo가 429로 막는다.
const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36',
  'Accept': 'application/json',
};
const MAX_BATCH = 20;
const lastGood = new Map();   // 같은 인스턴스 안에서 재사용하는 마지막 정상 시세
let coolUntil = 0;            // 429를 받으면 이 시각까지 묶음 조회로 Yahoo를 부르지 않는다

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  const { symbol, symbols, range = '1y', interval = '1d' } = req.query;
  if (symbols) return batchQuotes(symbols, res);
  if (!symbol) return res.status(400).json({ error: 'symbol required' });

  const sym = encodeURIComponent(symbol);
  const short = range === '1d' || range === '5d';
  let chartData = null;
  let lastYahooStatus = 0;
  for (const host of ['query1', 'query2']) {
    try {
      const r = await fetch(`https://${host}.finance.yahoo.com/v8/finance/chart/${sym}?interval=${interval}&range=${range}`, { headers: HEADERS });
      lastYahooStatus = r.status;
      if (!r.ok) continue;
      const data = await r.json();
      if (data?.chart?.result?.[0]) { chartData = data; break; }
    } catch (e) { continue; }
  }

  // 짧은 기간만 가격 전용 대체 데이터 사용 (긴 차트는 캔들이 필요하므로 정직하게 실패)
  if (!chartData && short) {
    chartData = await buildFromFinnhub(symbol);
    if (!chartData && process.env.TWELVE_DATA_KEY) chartData = await buildFromTwelveQuote(symbol);
  }
  if (!chartData) {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(502).json({ error: 'fetch failed', yahooStatus: lastYahooStatus });
  }
  // 만료 뒤에도 옛 응답을 먼저 주고 뒤에서 갱신하므로, Yahoo가 잠시 막혀도 화면이 비지 않는다
  res.setHeader('Cache-Control', short
    ? 's-maxage=60, stale-while-revalidate=600'
    : 's-maxage=900, stale-while-revalidate=86400');
  return res.json(chartData);
}

async function batchQuotes(symbols, res) {
  const list = [...new Set(String(symbols).split(',').map(s => s.trim()).filter(s => /^[\w.^=\-]{1,20}$/.test(s)))].slice(0, MAX_BATCH);
  if (!list.length) return res.status(400).json({ error: 'symbols required' });

  const quotes = {};
  let yahooStatus = null;
  if (Date.now() >= coolUntil) {
    const r = await sparkQuotes(list);
    yahooStatus = r.status;
    Object.assign(quotes, r.quotes);
    if (r.status === 429) coolUntil = Date.now() + 60000;
  }
  // 빠진 미국 종목은 Finnhub로 보충 (지수·선물·환율·한국 종목은 무료 플랜 미지원)
  await Promise.all(list.filter(s => !quotes[s] && /^[A-Z]{1,5}$/.test(s)).map(async s => {
    const m = (await buildFromFinnhub(s))?.chart.result[0].meta;
    if (m) quotes[s] = { p: m.regularMarketPrice, pc: m.previousClose, t: Date.now(), src: 'finnhub' };
  }));
  for (const s in quotes) lastGood.set(s, quotes[s]);
  // 그래도 없으면 마지막 정상값. t(조회 시각)가 그대로라 화면에서 '이전 값'으로 구분된다
  for (const s of list) if (!quotes[s] && lastGood.has(s)) quotes[s] = lastGood.get(s);

  const missing = list.filter(s => !quotes[s]);
  const fresh = list.every(s => quotes[s] && Date.now() - quotes[s].t < 60000);
  res.setHeader('Cache-Control', fresh ? 's-maxage=60, stale-while-revalidate=300' : 's-maxage=20');
  return res.json({ quotes, missing, yahooStatus });
}

// Yahoo spark: 여러 종목을 요청 1번으로 조회
async function sparkQuotes(list) {
  const q = `symbols=${list.map(encodeURIComponent).join(',')}&range=1d&interval=5m`;
  let status = 0;
  for (const url of [
    `https://query1.finance.yahoo.com/v8/finance/spark?${q}`,
    `https://query2.finance.yahoo.com/v7/finance/spark?${q}`,
  ]) {
    try {
      const r = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(6000) });
      status = r.status;
      if (!r.ok) continue;
      const quotes = parseSpark(await r.json());
      if (Object.keys(quotes).length) return { status, quotes };
    } catch (e) { continue; }
  }
  return { status, quotes: {} };
}

// v7: { spark: { result: [{ symbol, response: [{ meta, indicators }] }] } }
// v8: { AAPL: { close: [], chartPreviousClose, previousClose } }
function parseSpark(data) {
  const out = {};
  const last = arr => (arr || []).filter(v => v != null).pop();
  const add = (s, p, pc) => { if (p > 0) out[s] = { p, pc: pc > 0 ? pc : null, t: Date.now(), src: 'yahoo' }; };
  if (data?.spark?.result) {
    for (const r of data.spark.result) {
      const x = r.response?.[0];
      if (x) add(r.symbol, x.meta?.regularMarketPrice ?? last(x.indicators?.quote?.[0]?.close), x.meta?.previousClose ?? x.meta?.chartPreviousClose);
    }
  } else {
    for (const [s, x] of Object.entries(data || {})) {
      if (x && typeof x === 'object') add(s, last(x.close), x.previousClose ?? x.chartPreviousClose);
    }
  }
  return out;
}

// Finnhub /quote fallback (US stocks, free 60/min)
async function buildFromFinnhub(symbol) {
  if (!process.env.FINNHUB_API_KEY) return null;
  // Finnhub doesn't support indices with ^ prefix or commodities with =F
  if (symbol.startsWith('^') || symbol.includes('=')) return null;
  try {
    const r = await fetch(`https://finnhub.io/api/v1/quote?symbol=${encodeURIComponent(symbol)}&token=${process.env.FINNHUB_API_KEY}`);
    if (!r.ok) return null;
    const q = await r.json();
    // Finnhub returns { c, h, l, o, pc, d, dp, t }
    if (!q?.c || q.c === 0) return null;
    return makeQuoteResponse(symbol, q.c, q.pc, q.h, q.l, q.o, 'finnhub-quote-fallback');
  } catch (e) { return null; }
}

// Twelve Data /quote only (1 credit, saves quota)
async function buildFromTwelveQuote(symbol) {
  const tdSym = tdSymbolMap(symbol);
  try {
    const r = await fetch(`https://api.twelvedata.com/quote?symbol=${encodeURIComponent(tdSym)}&apikey=${process.env.TWELVE_DATA_KEY}`);
    if (!r.ok) return null;
    const q = await r.json();
    if (q?.code || !q?.close) return null;
    return makeQuoteResponse(symbol,
      parseFloat(q.close),
      q.previous_close ? parseFloat(q.previous_close) : null,
      q.high ? parseFloat(q.high) : null,
      q.low ? parseFloat(q.low) : null,
      q.open ? parseFloat(q.open) : null,
      'twelve-quote-fallback',
      q.is_market_open ? 'REGULAR' : 'CLOSED',
      q.fifty_two_week
    );
  } catch (e) { return null; }
}

function makeQuoteResponse(symbol, price, pc, high, low, open, source, marketState='CLOSED', fiftyTwoWeek=null) {
  return {
    chart: {
      result: [{
        meta: {
          symbol,
          regularMarketPrice: price,
          chartPreviousClose: pc,
          previousClose: pc,
          marketState,
          fiftyTwoWeekHigh: fiftyTwoWeek?.high ? parseFloat(fiftyTwoWeek.high) : null,
          fiftyTwoWeekLow: fiftyTwoWeek?.low ? parseFloat(fiftyTwoWeek.low) : null,
          regularMarketVolume: null,
          _source: source,
          _note: 'Price-only fallback — chart candles unavailable until Yahoo recovers',
        },
        indicators: {
          quote: [{
            open: open != null ? [open] : [price],
            high: high != null ? [high] : [price],
            low: low != null ? [low] : [price],
            close: [price],
            volume: [0],
          }],
        },
        timestamp: [Math.floor(Date.now() / 1000)],
      }],
    },
  };
}

function tdSymbolMap(ySym) {
  const map = {
    '^GSPC': 'SPX', '^IXIC': 'IXIC', '^DJI': 'DJI', '^RUT': 'RUT', '^VIX': 'VIX',
    'GC=F': 'XAU/USD', 'CL=F': 'CL', 'SI=F': 'XAG/USD',
    'KRW=X': 'USD/KRW', 'EURUSD=X': 'EUR/USD', 'JPY=X': 'USD/JPY',
    'BTC-USD': 'BTC/USD', 'ETH-USD': 'ETH/USD',
  };
  if (map[ySym]) return map[ySym];
  if (ySym.endsWith('.KS') || ySym.endsWith('.KQ')) {
    return ySym.replace(/\.(KS|KQ)$/, '') + ':KRX';
  }
  return ySym;
}
