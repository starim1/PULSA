// PULSA AI endpoint
// Claude 우선 (Sonnet 4.5 for full analysis, Haiku 4.5 for short)
// Gemini는 폴백
// 2026-12 업그레이드

const CLAUDE_MODELS = {
  full: 'claude-sonnet-4-5',       // 긴 분석 (뉴스+기술적 종합, 아침 브리핑)
  short: 'claude-haiku-4-5',       // 한 줄 요약 (40자 이내)
  translate: 'claude-haiku-4-5',   // 번역
};

const GEMINI_MODELS = {
  full: 'gemini-2.5-flash-lite',       // 알려진 작동 모델 (안전)
  short: 'gemini-2.5-flash-lite',
  translate: 'gemini-2.5-flash-lite',
};

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const hasClaude = !!process.env.ANTHROPIC_API_KEY;
  const hasGemini = !!process.env.GEMINI_API_KEY;
  if (!hasClaude && !hasGemini) {
    return res.status(500).json({ error: 'No AI API key configured' });
  }

  try {
    const userPrompt = req.body?.prompt || req.body?.messages?.[0]?.content || '주식 분석';
    const isShort = !!req.body?.short;
    const useSearch = req.body?.search !== false;
    const mode = req.body?.mode || (isShort ? 'short' : 'full');
    // Opt-in extended thinking for deeper analysis (e.g. full morning brief)
    const useThinking = req.body?.thinking === true && mode === 'full';

    const now = new Date();
    const krDate = new Intl.DateTimeFormat('ko-KR', {
      timeZone: 'Asia/Seoul',
      year: 'numeric', month: 'long', day: 'numeric', weekday: 'long',
    }).format(now);

    let systemContext;
    if (mode === 'translate') {
      systemContext = `당신은 전문 번역가입니다. 자연스러운 한국어로만 번역하세요.`;
    } else if (isShort || mode === 'short') {
      systemContext = `당신은 주식 분석 전문가입니다. 답변은 반드시 한 문장(40자 이내)으로 핵심만.`;
    } else {
      systemContext = `당신은 전문 주식 애널리스트입니다.
**중요: 현재 시점은 ${krDate}입니다. 절대 다른 날짜를 사용하지 마세요.**
최신 뉴스는 검색을 활용하세요. 한국어로 답변합니다.`;
    }

    const errors = [];

    // === Claude 시도 (1순위) ===
    if (hasClaude) {
      const claudeResult = await callClaude({
        model: CLAUDE_MODELS[mode] || CLAUDE_MODELS.full,
        systemContext,
        userPrompt,
        mode,
        isShort,
        useSearch,
        useThinking,
      });
      if (claudeResult.ok) return res.status(200).json(claudeResult.body);
      errors.push({ provider: 'claude', ...claudeResult.error });
    }

    // === Gemini 폴백 (Claude 실패 시) ===
    if (hasGemini) {
      const geminiResult = await callGemini({
        model: GEMINI_MODELS[mode] || GEMINI_MODELS.full,
        systemContext,
        userPrompt,
        mode,
        isShort,
        useSearch,
      });
      if (geminiResult.ok) return res.status(200).json(geminiResult.body);
      errors.push({ provider: 'gemini', ...geminiResult.error });
    }

    // 모든 provider 실패 — 로그 남기고 자세한 정보 반환
    console.error('[ai.js] All providers failed', JSON.stringify(errors));
    return res.status(503).json({
      error: 'AI 서비스 일시 과부하. 잠시 후 다시 시도해주세요.',
      attempts: errors,
    });

  } catch (e) {
    return res.status(500).json({ error: 'Server error: ' + e.message });
  }
}

// === Claude caller ===
async function callClaude({ model, systemContext, userPrompt, mode, isShort, useSearch, useThinking }) {
  const maxTokens = mode === 'short' ? 200
    : (mode === 'translate' ? 1024 : 4096);

  const body = {
    model,
    max_tokens: maxTokens,
    system: systemContext,
    messages: [{ role: 'user', content: userPrompt }],
  };

  // Web search for full mode
  const needsSearch = useSearch && !isShort && mode !== 'translate';
  if (needsSearch) {
    body.tools = [{
      type: 'web_search_20250305',
      name: 'web_search',
      max_uses: 5,
    }];
  }

  // Extended thinking for deeper analysis (if requested)
  if (useThinking) {
    body.thinking = { type: 'enabled', budget_tokens: 2000 };
    body.max_tokens = Math.max(maxTokens, 5000);
  }

  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(body),
    });

    if (!r.ok) {
      const errText = await r.text();
      console.error('[ai.js Claude fail]', r.status, errText.substring(0, 300));
      return {
        ok: false,
        error: { status: r.status, body: errText.substring(0, 300) },
      };
    }

    const data = await r.json();
    // Text blocks only (skip thinking blocks)
    const aiText = (data?.content || [])
      .filter(b => b.type === 'text')
      .map(b => b.text)
      .join('\n');

    if (!aiText) {
      return { ok: false, error: { msg: 'no text in response' } };
    }

    if (isShort || mode === 'translate') {
      return {
        ok: true,
        body: { text: aiText.trim(), model, provider: 'claude' },
      };
    }

    return {
      ok: true,
      body: {
        content: [{ type: 'text', text: aiText }],
        model,
        provider: 'claude',
      },
    };
  } catch (e) {
    return { ok: false, error: { msg: e.message } };
  }
}

// === Gemini caller (fallback) ===
async function callGemini({ model, systemContext, userPrompt, mode, isShort, useSearch }) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${process.env.GEMINI_API_KEY}`;
  const body = {
    contents: [{ parts: [{ text: systemContext + '\n\n' + userPrompt }] }],
    generationConfig: {
      temperature: isShort ? 0.5 : 0.7,
      maxOutputTokens: mode === 'short' ? 200 : (mode === 'translate' ? 1024 : 2048),
    },
  };
  if (useSearch && !isShort && mode !== 'translate') {
    body.tools = [{ google_search: {} }];
  }

  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const text = await r.text();
    let data;
    try { data = JSON.parse(text); } catch { data = { raw: text }; }

    if (!r.ok) {
      return { ok: false, error: { status: r.status, body: text.substring(0, 200) } };
    }

    const aiText = data?.candidates?.[0]?.content?.parts
      ?.map(p => p.text).filter(Boolean).join('\n') || '';
    if (!aiText) {
      return { ok: false, error: { msg: 'no text in response' } };
    }

    if (isShort || mode === 'translate') {
      return { ok: true, body: { text: aiText.trim(), model, provider: 'gemini' } };
    }

    const sources = data?.candidates?.[0]?.groundingMetadata?.groundingChunks
      ?.map(c => c.web?.title).filter(Boolean).slice(0, 3);
    const sourceText = sources?.length ? '\n\n📚 참고 출처: ' + sources.join(', ') : '';
    return {
      ok: true,
      body: {
        content: [{ type: 'text', text: aiText + sourceText }],
        model,
        provider: 'gemini',
      },
    };
  } catch (e) {
    return { ok: false, error: { msg: e.message } };
  }
}
