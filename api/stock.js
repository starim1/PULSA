// Yahoo chart primary, with Twelve Data quote fallback for critical price data
// (used by home screen fetchIdx which only needs current price + previous close)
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

  // 1) Chart API (candles)
  const chartUrls = [
    `https://query1.finance.yahoo.com/v8/finance/chart/${sym}?interval=${interval}&range=${range}`,
    `https://query2.finance.yahoo.com/v8/finance/chart/${sym}?interval=${interval}&range=${range}`,
  ];

  let chartData = null;
  let lastYahooStatus = 0;
  for (const url of chartUrls) {
    try {
      const r = await fetch(url, { headers });
      lastYahooStatus = r.status;
      if (!r.ok) continue;
      const data = await r.json();
      if (data?.chart?.result?.[0]) {
        chartData = data;
        break;
      }
    } catch (e) { continue; }
  }

  // 2) If Yahoo failed AND we only need a price (short range), try Twelve Data
  if (!chartData && process.env.TWELVE_DATA_KEY && (range === '1d' || range === '5d')) {
    try {
      // Twelve Data supports indices like ^GSPC via SPX, ^IXIC via NDX, etc.
      // Direct passthrough first — Twelve Data accepts many Yahoo-style symbols too
      const tdSym = tdSymbolMap(symbol);
      const tdUrl = `https://api.twelvedata.com/quote?symbol=${encodeURIComponent(tdSym)}&apikey=${process.env.TWELVE_DATA_KEY}`;
      const r = await fetch(tdUrl);
      if (r.ok) {
        const q = await r.json();
        if (q && q.close && !q.code) {
          // Build minimal chart-like response
          const price = parseFloat(q.close);
          const pc = parseFloat(q.previous_close);
          chartData = {
            chart: {
              result: [{
                meta: {
                  symbol: symbol,
                  regularMarketPrice: price,
                  chartPreviousClose: pc,
                  previousClose: pc,
                  marketState: q.is_market_open ? 'REGULAR' : 'CLOSED',
                  fiftyTwoWeekHigh: q.fifty_two_week?.high ? parseFloat(q.fifty_two_week.high) : null,
                  fiftyTwoWeekLow: q.fifty_two_week?.low ? parseFloat(q.fifty_two_week.low) : null,
                  regularMarketVolume: q.volume ? parseInt(q.volume) : null,
                  _source: 'twelve-data-fallback',
                },
                indicators: { quote: [{ close: [price], open: [price], high: [price], low: [price], volume: [q.volume ? parseInt(q.volume) : 0] }] },
                timestamp: [Math.floor(Date.now()/1000)],
              }]
            }
          };
        }
      }
    } catch (e) { /* swallow */ }
  }

  if (!chartData) {
    return res.status(502).json({
      error: 'fetch failed',
      yahooStatus: lastYahooStatus,
      hint: lastYahooStatus === 502 ? 'Yahoo rate-limited this Vercel IP. Will recover automatically.' : undefined,
    });
  }

  const meta = chartData.chart.result[0].meta;
  const shouldEnrich = (range === '1d' || range === '5d') &&
    (!meta.marketState || (meta.postMarketPrice == null && meta.preMarketPrice == null));

  if (shouldEnrich) {
    // v7/quote single attempt — best-effort, don't block
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 1500);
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

// Yahoo ^SYMBOL → Twelve Data equivalent
function tdSymbolMap(ySym) {
  const map = {
    '^GSPC': 'SPX',       // S&P 500
    '^IXIC': 'IXIC',      // NASDAQ Composite
    '^DJI': 'DJI',        // Dow Jones
    '^RUT': 'RUT',        // Russell 2000
    '^VIX': 'VIX',        // Volatility
    'GC=F': 'XAU/USD',    // Gold
    'CL=F': 'CL',         // Crude Oil
    'SI=F': 'XAG/USD',    // Silver
    'KRW=X': 'USD/KRW',
    'EURUSD=X': 'EUR/USD',
    'JPY=X': 'USD/JPY',
    'BTC-USD': 'BTC/USD',
    'ETH-USD': 'ETH/USD',
  };
  return map[ySym] || ySym;
}
