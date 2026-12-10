/**
 * score-fintech.js — FiRadar Programmatic Scoring API
 * POST /.netlify/functions/score-fintech
 *
 * Headers:  x-firadar-key: <FIRADAR_API_KEY env var>
 * Body:     { "url": "https://example.com", "companyName": "Example Co" }
 *
 * Response: { companyName, url, score, tier, preliminary, scoringMethod, timestamp }
 *
 * Flow:
 *   1. Try the company's own website.
 *   2. If it is blocked / empty / a bot wall, research the public domain
 *      (live web search, then model knowledge) and return preliminary: true.
 *   3. Never return a 0 caused by a failure. Failures return an error status.
 *
 * Optional env var ANTHROPIC_MODEL overrides the default model, so a model
 * retirement is fixed in the Netlify dashboard with no code change.
 */

const MODEL = process.env.ANTHROPIC_MODEL || 'claude-sonnet-4-6';

const DIMENSIONS = `SCORING DIMENSIONS (max points each):
1. Digital Product & UX Innovation (0–200): Mobile-first design, frictionless onboarding, personalization, real-time features, AI/ML integration
2. Business Model & Market Fit (0–200): Revenue clarity, target market definition, scalability, competitive differentiation, product-market fit evidence
3. Technology & API Infrastructure (0–150): Tech stack signals, API-first architecture, security/compliance mentions, integration ecosystem, infrastructure maturity
4. Financial Inclusion & Accessibility (0–150): Underserved market focus, low/no fee structures, multilingual support, accessibility features, community impact
5. Regulatory Compliance & Trust Signals (0–150): Licensing mentions, security certifications, privacy policy quality, regulatory partnerships, transparency
6. Growth Traction & Ecosystem Position (0–150): Partnership signals, customer testimonials, press/awards, geographic expansion, investor backing signals`;

const OUTPUT_FORMAT = `After analysis, output EXACTLY this block as the last thing in your reply:
SCORES
Digital_Product_UX: [0-200]
Business_Model: [0-200]
Technology_Infrastructure: [0-150]
Financial_Inclusion: [0-150]
Regulatory_Trust: [0-150]
Growth_Traction: [0-150]
END_SCORES`;

const SCORING_SYSTEM_PROMPT = `You are FiRadar's Fintech Intelligence Engine — an expert analyst benchmarking fintech companies and financial-institution service providers against world-class digital financial services leaders (Chime, SoFi, Revolut, Stripe, Plaid).

You score on a 0–1000 scale across 6 dimensions, based on the company's website content.

${DIMENSIONS}

IMPORTANT: Score based ONLY on what is visible on the website. If information is absent, score conservatively. Do not assume capabilities not shown.

${OUTPUT_FORMAT}`;

const PRELIMINARY_SYSTEM_PROMPT = `You are FiRadar's Fintech Intelligence Engine — an expert analyst benchmarking fintech companies and financial-institution service providers (including credit union service organizations, CUSOs) against world-class digital financial services leaders (Chime, SoFi, Revolut, Stripe, Plaid).

The company's website could not be read directly. Produce a PRELIMINARY score on a 0–1000 scale from public-domain evidence: press coverage, LinkedIn, app store listings, regulatory and trade-association listings (NCUA, CUSO registries, state filings), Crunchbase/PitchBook, partner and customer announcements, conference and award listings, and industry reports. If a web search tool is available, use it.

${DIMENSIONS}

RULES:
- Score only what public evidence supports. Where evidence is thin, score conservatively — thin evidence means a lower score, not a zero.
- A real operating company with a verifiable public footprint should not score below 150 total, even when little detail is public.
- Never output all zeros. If you truly cannot identify the company, still output your best conservative estimate.

${OUTPUT_FORMAT}`;

const BOT_WALL_PATTERNS = [
  /access denied/i, /just a moment/i, /attention required/i, /verify you are (a )?human/i,
  /enable javascript and cookies/i, /checking your browser/i, /request blocked/i,
  /you have been blocked/i, /unusual traffic/i, /captcha/i, /akamai/i, /incapsula/i,
  /pardon our interruption/i, /bot detection/i
];

function parseTier(score) {
  if (score >= 850) return 'FI Foundational';
  if (score >= 800) return 'FI Elite';
  if (score >= 700) return 'FI Proven';
  if (score >= 550) return 'FI Active';
  if (score >= 400) return 'FI Limited Signal';
  return 'FI Minimal Signal';
}

const MAXES = {
  Digital_Product_UX: 200, Business_Model: 200, Technology_Infrastructure: 150,
  Financial_Inclusion: 150, Regulatory_Trust: 150, Growth_Traction: 150
};

// Returns null unless all six dimensions parse and the total is above zero.
function parseScores(text) {
  const match = text.match(/SCORES\s*(Digital_Product_UX[\s\S]*?)END_SCORES/);
  if (!match) return null;
  const fields = {};
  for (const key of Object.keys(MAXES)) {
    const m = match[1].match(new RegExp(key + ':\\s*\\[?(\\d+)'));
    if (!m) return null;
    fields[key] = Math.min(parseInt(m[1], 10), MAXES[key]);
  }
  const total = Object.values(fields).reduce((a, b) => a + b, 0);
  if (total <= 0) return null;
  return { dimensions: fields, total: Math.min(total, 1000) };
}

async function callClaude(anthropicKey, { system, userMessage, useWebSearch, timeoutMs, maxTokens }) {
  const body = {
    model: MODEL,
    max_tokens: maxTokens,
    system,
    messages: [{ role: 'user', content: userMessage }]
  };
  if (useWebSearch) {
    body.tools = [{ type: 'web_search_20250305', name: 'web_search', max_uses: 3 }];
  }

  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': anthropicKey,
      'anthropic-version': '2023-06-01'
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs)
  });

  const data = await res.json();
  if (data.error) {
    throw new Error('Anthropic API: ' + (data.error.message || JSON.stringify(data.error)));
  }
  // With web search the reply has several blocks; keep only the text ones.
  const text = (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n');
  if (!text) throw new Error('Scoring model returned no text');
  return text;
}

async function scrapeSite(url) {
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.5'
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(6000)
  });
  if (!res.ok) return { ok: false, reason: 'HTTP ' + res.status };

  const html = await res.text();
  const cleaned = html
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<nav[^>]*>[\s\S]*?<\/nav>/gi, ' ')
    .replace(/<footer[^>]*>[\s\S]*?<\/footer>/gi, ' ')
    .replace(/<header[^>]*>[\s\S]*?<\/header>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (cleaned.length < 300) return { ok: false, reason: 'thin content (' + cleaned.length + ' chars)' };
  // Short pages that read like a bot wall are not real site content.
  if (cleaned.length < 1500 && BOT_WALL_PATTERNS.some(re => re.test(cleaned))) {
    return { ok: false, reason: 'bot wall detected' };
  }
  return { ok: true, content: cleaned.slice(0, 8000) };
}

exports.handler = async function(event) {
  const headers = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, x-firadar-key',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Content-Type': 'application/json'
  };
  const respond = (statusCode, obj) => ({ statusCode, headers, body: JSON.stringify(obj) });

  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers, body: '' };
  if (event.httpMethod !== 'POST') return respond(405, { error: 'Method not allowed' });

  const apiKey = process.env.FIRADAR_API_KEY;
  if (!apiKey) return respond(500, { error: 'API key not configured on server' });
  const providedKey = event.headers['x-firadar-key'] || event.headers['X-Firadar-Key'];
  if (!providedKey || providedKey !== apiKey) return respond(401, { error: 'Unauthorized' });

  let url, companyName;
  try {
    ({ url, companyName } = JSON.parse(event.body));
  } catch {
    return respond(400, { error: 'Invalid JSON body' });
  }
  if (!url || !companyName) return respond(400, { error: 'url and companyName are required' });
  if (!/^https?:\/\//i.test(url)) url = 'https://' + url;

  const anthropicKey = process.env.ANTHROPIC_API_KEY;
  if (!anthropicKey) return respond(500, { error: 'Anthropic API key not configured' });

  const cleanUrl = (() => {
    try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return url; }
  })();

  try {
    // ── Step 1: try the website ──────────────────────────────────────────────
    let site = { ok: false, reason: 'not attempted' };
    try {
      site = await scrapeSite(url);
    } catch (e) {
      site = { ok: false, reason: e.message };
    }

    let aiText;
    let usedFallback = !site.ok;

    if (site.ok) {
      aiText = await callClaude(anthropicKey, {
        system: SCORING_SYSTEM_PROMPT,
        userMessage: `Company: ${companyName}\nURL: ${url}\n\nWebsite content:\n${site.content}\n\nScore this company now. End with the SCORES block.`,
        useWebSearch: false, timeoutMs: 20000, maxTokens: 400
      });
    } else {
      console.warn('Website unusable for', url, '—', site.reason, '— using public domain research');
      const userMessage = `Company: ${companyName}\nWebsite: ${url} (could not be read: ${site.reason})\n\nResearch this company from public sources and produce a preliminary FiRadar score. End with the SCORES block.`;

      // 2a: live web research. 2b: model knowledge only, if search fails or times out.
      try {
        aiText = await callClaude(anthropicKey, {
          system: PRELIMINARY_SYSTEM_PROMPT, userMessage,
          useWebSearch: true, timeoutMs: 14000, maxTokens: 1200
        });
      } catch (searchErr) {
        console.warn('Web-search scoring failed:', searchErr.message, '— falling back to model knowledge');
        aiText = await callClaude(anthropicKey, {
          system: PRELIMINARY_SYSTEM_PROMPT, userMessage,
          useWebSearch: false, timeoutMs: 6000, maxTokens: 400
        });
      }
    }

    // ── Step 3: parse; never return a failure as a 0 ─────────────────────────
    const parsed = parseScores(aiText);
    if (!parsed) {
      console.error('Could not parse a valid score from:', aiText);
      return respond(502, { error: 'Could not parse a valid score from model response', raw: aiText.slice(0, 500) });
    }

    return respond(200, {
      companyName,
      url: cleanUrl,
      score: parsed.total,
      tier: parseTier(parsed.total),
      preliminary: usedFallback,
      scoringMethod: usedFallback ? 'public_domain_research' : 'website_analysis',
      timestamp: new Date().toISOString()
    });

  } catch (err) {
    console.error('score-fintech error:', err);
    return respond(500, { error: err.message });
  }
};

exports._test = { parseScores, parseTier };
