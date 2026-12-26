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
  // 시간외 보강은 1d/5d 짧은 range에서만 시도 (장기 차트는 등락만 알아도 충분)
  // 그리고 chart에 이미 marketState나 시간외가 있으면 스킵 (rate limit 보호)
  const shouldEnrich = (range === '1d' || range === '5d') &&
    (!meta.marketState || (meta.postMarketPrice == null && meta.preMarketPrice == null));

  if (shouldEnrich) {
    // v7/quote 단일 시도 (rate limit 보호를 위해 v10 제거)
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 1500);  // 짧게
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

  return res.json(chartData);
}
