// Finnhub 실적 캘린더는 응답당 1,500건에서 잘리고 먼 날짜부터 채워진다.
// 한 번에 90일을 요청하면 최근 실적이 통째로 빠지므로 구간을 나눠 받아 합친다.
async function earningsCalendar(res) {
  const DAY = 86400000;
  const day = n => new Date(Date.now() + n * DAY).toISOString().slice(0, 10);
  const windows = [];
  for (let d = -28; d < 21; d += 4) windows.push([d, d + 3]);   // 최근·임박: 촘촘하게
  for (let d = 24; d < 90; d += 14) windows.push([d, d + 13]);  // 먼 미래: 넓게 (Alpha Vantage가 보강)

  const results = await Promise.allSettled(windows.map(async ([a, b]) => {
    const r = await fetch(`https://finnhub.io/api/v1/calendar/earnings?from=${day(a)}&to=${day(b)}&token=${process.env.FINNHUB_API_KEY}`);
    if (!r.ok) throw new Error(`Finnhub ${r.status}`);
    return (await r.json()).earningsCalendar || [];
  }));
  const ok = results.filter(r => r.status === 'fulfilled');
  if (!ok.length) return res.status(502).json({ error: 'Finnhub earnings unavailable', details: results[0].reason?.message });

  const seen = new Set();
  const earningsCalendar = [];
  for (const e of ok.flatMap(r => r.value)) {
    const key = `${e.symbol}_${e.date}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const { symbol, date, hour, epsActual, epsEstimate, revenueActual, revenueEstimate } = e;
    earningsCalendar.push({ symbol, date, hour, epsActual, epsEstimate, revenueActual, revenueEstimate });
  }
  const failed = results.length - ok.length;
  // 전부 성공했을 때만 CDN에 1시간 캐시 (분당 60회 한도 보호)
  res.setHeader('Cache-Control', failed ? 'no-store' : 's-maxage=3600, stale-while-revalidate=3600');
  return res.json({ earningsCalendar, failedWindows: failed });
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  const { symbol, type } = req.query;

  if (!process.env.FINNHUB_API_KEY) {
    return res.status(500).json({ error: 'FINNHUB_API_KEY not set' });
  }

  // symbol 없이도 호출 가능한 타입
  const symbolFreeTypes = new Set(['general_news', 'forex_news', 'crypto_news', 'merger_news', 'earnings_calendar', 'ipo_calendar']);
  if (!symbol && !symbolFreeTypes.has(type)) {
    return res.status(400).json({ error: 'symbol required' });
  }

  // 종목별 뉴스: 최근 30일 범위
  const today = new Date();
  const fromDate = new Date(today);
  fromDate.setDate(fromDate.getDate() - 30);
  const fromStr = fromDate.toISOString().split('T')[0];
  const toStr = today.toISOString().split('T')[0];

  // IPO 캘린더: 과거 60일 ~ 미래 180일 (최근 상장 + 예정 IPO 모두 추적)
  const ipoFrom = new Date(today.getTime() - 60*24*60*60*1000).toISOString().slice(0,10);
  const ipoTo = new Date(today.getTime() + 180*24*60*60*1000).toISOString().slice(0,10);

  const endpoints = {
    recommend: `/stock/recommendation?symbol=${symbol}`,
    target: `/stock/price-target?symbol=${symbol}`,
    profile: `/stock/profile2?symbol=${symbol}`,
    metric: `/stock/metric?symbol=${symbol}&metric=all`,
    quote: `/quote?symbol=${symbol}`,
    etf_holdings: `/etf/holdings?symbol=${symbol}`,
    etf_profile: `/etf/profile?symbol=${symbol}`,
    company_news: `/company-news?symbol=${symbol}&from=${fromStr}&to=${toStr}`,
    general_news: `/news?category=general`,
    forex_news: `/news?category=forex`,
    crypto_news: `/news?category=crypto`,
    merger_news: `/news?category=merger`,
    basic_financials: `/stock/metric?symbol=${symbol}&metric=all`,
    financials_quarterly: `/stock/financials-reported?symbol=${symbol}&freq=quarterly`,
    financials_annual: `/stock/financials-reported?symbol=${symbol}&freq=annual`,
    earnings: `/stock/earnings?symbol=${symbol}&limit=20`,
    ipo_calendar: `/calendar/ipo?from=${ipoFrom}&to=${ipoTo}`,
  };

  if (type === 'earnings_calendar') return earningsCalendar(res);

  const path = endpoints[type];
  if (!path) {
    return res.status(400).json({ error: `Unknown type: ${type}`, available: Object.keys(endpoints) });
  }
  const url = `https://finnhub.io/api/v1${path}&token=${process.env.FINNHUB_API_KEY}`;

  try {
    const r = await fetch(url);
    const data = await r.json();
    if (!r.ok) return res.status(r.status).json({ error: 'Finnhub error', details: data });
    return res.json(data);
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}
