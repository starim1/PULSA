// Yahoo chart primary, with Twelve Data fallback for all symbols (not just indices)
// TD supports time_series (candles) and quote (live price) for US stocks + indices + crypto + forex
export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  const { symbol, range = '1y', interval = '1d' } = req.query;
  if (!symbol) return res.status(400).json({ error: 'symbol required' });

  const sym = encodeURIComponent(symbol);

  // Rotating user agents to avoid Vercel-IP rate-limit patterns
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

  // 1) Try Yahoo Chart API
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

  // 2) Yahoo failed — fall back to Twelve Data (for ANY symbol, not just indices)
  if (!chartData && process.env.TWELVE_DATA_KEY) {
    chartData = await buildFromTwelveData(symbol, range, interval);
  }

  if (!chartData) {
    return res.status(502).json({
      error: 'fetch failed',
      yahooStatus: lastYahooStatus,
      hint: lastYahooStatus === 502 ? 'Yahoo rate-limited this Vercel IP. Twelve Data fallback also failed.' : undefined,
    });
  }

  const meta = chartData.chart.result[0].meta;
  const shouldEnrich = (range === '1d' || range === '5d') &&
    !meta._source &&  // TD fallback 응답은 enrich 안 함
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

// ────────── Twelve Data fallback ──────────
async function buildFromTwelveData(symbol, range, interval) {
  const tdSym = tdSymbolMap(symbol);
  const tdKey = process.env.TWELVE_DATA_KEY;

  // Map Yahoo range/interval to TD outputsize + interval
  const tdMap = rangeToTD(range, interval);
  const tdInterval = tdMap.interval;
  const outputsize = tdMap.outputsize;

  // Fetch time_series (candles) + quote (live price) in parallel
  try {
    const [tsRes, qRes] = await Promise.all([
      fetch(`https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(tdSym)}&interval=${tdInterval}&outputsize=${outputsize}&apikey=${tdKey}`),
      fetch(`https://api.twelvedata.com/quote?symbol=${encodeURIComponent(tdSym)}&apikey=${tdKey}`),
    ]);

    const ts = tsRes.ok ? await tsRes.json() : null;
    const q = qRes.ok ? await qRes.json() : null;

    // Candles (reverse — TD returns newest first)
    const values = Array.isArray(ts?.values) ? ts.values.slice().reverse() : [];
    if (values.length === 0 && !q) return null;

    const opens = values.map(v => parseFloat(v.open));
    const highs = values.map(v => parseFloat(v.high));
    const lows = values.map(v => parseFloat(v.low));
    const closes = values.map(v => parseFloat(v.close));
    const volumes = values.map(v => parseInt(v.volume || 0));
    const timestamps = values.map(v => Math.floor(new Date(v.datetime).getTime() / 1000));

    const livePrice = q?.close ? parseFloat(q.close) : (closes[closes.length - 1] || null);
    const pc = q?.previous_close ? parseFloat(q.previous_close)
            : (closes.length >= 2 ? closes[closes.length - 2] : null);

    if (livePrice == null) return null;

    return {
      chart: {
        result: [{
          meta: {
            symbol: symbol,
            regularMarketPrice: livePrice,
            chartPreviousClose: pc,
            previousClose: pc,
            marketState: q?.is_market_open ? 'REGULAR' : 'CLOSED',
            fiftyTwoWeekHigh: q?.fifty_two_week?.high ? parseFloat(q.fifty_two_week.high) : Math.max(...highs.filter(Number.isFinite)) || null,
            fiftyTwoWeekLow: q?.fifty_two_week?.low ? parseFloat(q.fifty_two_week.low) : Math.min(...lows.filter(Number.isFinite)) || null,
            regularMarketVolume: q?.volume ? parseInt(q.volume) : (volumes[volumes.length - 1] || null),
            exchangeName: q?.exchange || null,
            instrumentType: q?.type || 'EQUITY',
            _source: 'twelve-data-fallback',
          },
          indicators: {
            quote: [{
              open: opens,
              high: highs,
              low: lows,
              close: closes,
              volume: volumes,
            }],
          },
          timestamp: timestamps,
        }],
      },
    };
  } catch (e) {
    return null;
  }
}

function tdSymbolMap(ySym) {
  // Yahoo-only symbols (indices, commodities, FX, crypto) → Twelve Data equivalents
  const map = {
    '^GSPC': 'SPX', '^IXIC': 'IXIC', '^DJI': 'DJI', '^RUT': 'RUT', '^VIX': 'VIX',
    'GC=F': 'XAU/USD', 'CL=F': 'CL', 'SI=F': 'XAG/USD',
    'KRW=X': 'USD/KRW', 'EURUSD=X': 'EUR/USD', 'JPY=X': 'USD/JPY',
    'BTC-USD': 'BTC/USD', 'ETH-USD': 'ETH/USD',
  };
  if (map[ySym]) return map[ySym];
  // Korean: 005930.KS → 005930:KRX (approximate; TD may not support)
  if (ySym.endsWith('.KS') || ySym.endsWith('.KQ')) {
    return ySym.replace(/\.(KS|KQ)$/, '') + ':KRX';
  }
  // Default: pass through (NVDA, AAPL, etc.)
  return ySym;
}

function rangeToTD(range, interval) {
  // Yahoo interval → TD interval + outputsize (max candles)
  // Default to 1day/400 for most things
  switch (range) {
    case '1d': return { interval: '5min', outputsize: 80 };
    case '5d': return { interval: '30min', outputsize: 100 };
    case '1mo': return { interval: '1h', outputsize: 180 };
    case '3mo': return { interval: '1day', outputsize: 90 };
    case '6mo': return { interval: '1day', outputsize: 180 };
    case '1y': return { interval: '1day', outputsize: 260 };
    case '2y': return { interval: '1day', outputsize: 520 };
    case '5y': return { interval: '1week', outputsize: 260 };
    case 'max': return { interval: '1month', outputsize: 300 };
    default: return { interval: '1day', outputsize: 260 };
  }
}
