// Yahoo chart primary, with Twelve Data + Finnhub fallbacks
// TD is quote-only in fallback (time_series eats quota fast)
// Finnhub = final backup for US stocks (free tier: 60/min)
export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  const { symbol, range = '1y', interval = '1d' } = req.query;
  if (!symbol) return res.status(400).json({ error: 'symbol required' });

  const sym = encodeURIComponent(symbol);

  const UAS = [
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
  ];
  const headers = {
    'User-Agent': UAS[Math.floor(Math.random() * UAS.length)],
    'Accept': 'application/json',
    'Accept-Language': 'en-US,en;q=0.9',
    'Referer': 'https://finance.yahoo.com',
  };

  // 1) Yahoo Chart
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
      if (data?.chart?.result?.[0]) { chartData = data; break; }
    } catch (e) { continue; }
  }

  // 2) Yahoo failed — try quote-only fallbacks (saves API credits)
  //    These build a minimal chart response with just price + previous close
  //    Charts (candles) will be empty — client gracefully handles missing data
  if (!chartData) {
    // Only build price-only response for short ranges (where candles don't matter much)
    // For long range (1y, etc.) the client needs candles → honestly return error
    if (range === '1d' || range === '5d') {
      // Try Finnhub first (60/min, generous)
      chartData = await buildFromFinnhub(symbol);
      if (!chartData && process.env.TWELVE_DATA_KEY) {
        chartData = await buildFromTwelveQuote(symbol);  // quote only, 1 credit
      }
    }
  }

  if (!chartData) {
    return res.status(502).json({
      error: 'fetch failed',
      yahooStatus: lastYahooStatus,
      hint: lastYahooStatus === 502
        ? 'Yahoo rate-limited this Vercel IP. For historical charts, retry in a few minutes.'
        : undefined,
    });
  }

  const meta = chartData.chart.result[0].meta;
  const shouldEnrich = (range === '1d' || range === '5d') &&
    !meta._source &&
    (!meta.marketState || (meta.postMarketPrice == null && meta.preMarketPrice == null));

  if (shouldEnrich) {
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
    } catch (e) { /* ignore */ }
  }

  return res.json(chartData);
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
