export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  const { symbol, range = '1y', interval = '1d' } = req.query;
  if (!symbol) return res.status(400).json({ error: 'symbol required' });

  const sym = encodeURIComponent(symbol);

  const headers = {
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36',
    'Accept': 'application/json',
    'Accept-Language': 'en-US,en;q=0.9',
    'Referer': 'https://finance.yahoo.com',
  };

  // 1) Chart API (캔들 데이터)
  const chartUrls = [
    `https://query1.finance.yahoo.com/v8/finance/chart/${sym}?interval=${interval}&range=${range}`,
    `https://query2.finance.yahoo.com/v8/finance/chart/${sym}?interval=${interval}&range=${range}`,
  ];

  let chartData = null;
  for (const url of chartUrls) {
    try {
      const r = await fetch(url, { headers });
      if (!r.ok) continue;
      const data = await r.json();
      if (data?.chart?.result?.[0]) {
        chartData = data;
        break;
      }
    } catch (e) { continue; }
  }

  if (!chartData) return res.status(502).json({ error: 'fetch failed' });

  const meta = chartData.chart.result[0].meta;
  // 시간외/프리마켓이 chart meta에 있으면 그대로. 없으면 v7/quote 또는 v10 quoteSummary로 보강.
  const hasLiveExtras = meta.marketState && (meta.postMarketPrice != null || meta.preMarketPrice != null);

  // 2) v7/quote 폴백 (first attempt — most accurate when it works)
  if (!hasLiveExtras) {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 2500);
      try {
        const r = await fetch(
          `https://query1.finance.yahoo.com/v7/finance/quote?symbols=${sym}`,
          { headers, signal: controller.signal }
        );
        clearTimeout(timeoutId);
        if (r.ok) {
          const data = await r.json();
          const q = data?.quoteResponse?.result?.[0];
          if (q) {
            if (q.marketState) meta.marketState = q.marketState;
            if (q.preMarketPrice != null) meta.preMarketPrice = q.preMarketPrice;
            if (q.preMarketChange != null) meta.preMarketChange = q.preMarketChange;
            if (q.preMarketChangePercent != null) meta.preMarketChangePercent = q.preMarketChangePercent;
            if (q.postMarketPrice != null) meta.postMarketPrice = q.postMarketPrice;
            if (q.postMarketChange != null) meta.postMarketChange = q.postMarketChange;
            if (q.postMarketChangePercent != null) meta.postMarketChangePercent = q.postMarketChangePercent;
          }
        }
      } catch (e) { clearTimeout(timeoutId); }
    } catch (e) { /* 무시 */ }
  }

  // 3) v10 quoteSummary price module 2차 폴백 — v7가 자주 막힘(2024년 이후)
  const stillMissing = !meta.marketState || (meta.postMarketPrice == null && meta.preMarketPrice == null);
  if (stillMissing) {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 2500);
      try {
        const url = `https://query1.finance.yahoo.com/v10/finance/quoteSummary/${sym}?modules=price`;
        const r = await fetch(url, { headers, signal: controller.signal });
        clearTimeout(timeoutId);
        if (r.ok) {
          const data = await r.json();
          const price = data?.quoteSummary?.result?.[0]?.price;
          if (price) {
            if (price.marketState) meta.marketState = price.marketState;
            // v10 wraps numbers as {raw, fmt}
            const rawOf = (f) => (f && typeof f === 'object' && 'raw' in f) ? f.raw : (typeof f === 'number' ? f : null);
            const pmp = rawOf(price.preMarketPrice);
            const pmc = rawOf(price.preMarketChange);
            const pmcp = rawOf(price.preMarketChangePercent);
            const psp = rawOf(price.postMarketPrice);
            const psc = rawOf(price.postMarketChange);
            const pscp = rawOf(price.postMarketChangePercent);
            if (pmp != null) meta.preMarketPrice = pmp;
            if (pmc != null) meta.preMarketChange = pmc;
            if (pmcp != null) meta.preMarketChangePercent = pmcp;
            if (psp != null) meta.postMarketPrice = psp;
            if (psc != null) meta.postMarketChange = psc;
            if (pscp != null) meta.postMarketChangePercent = pscp;
          }
        }
      } catch (e) { clearTimeout(timeoutId); }
    } catch (e) { /* 무시 */ }
  }

  return res.json(chartData);
}
