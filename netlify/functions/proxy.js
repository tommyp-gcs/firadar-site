exports.handler = async function(event) {
  const headers = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
    'Content-Type': 'application/json'
  };

  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers, body: '' };
  }

  if (event.httpMethod === 'GET') {
    return { statusCode: 200, headers, body: JSON.stringify({ status: 'FiRadar proxy live' }) };
  }

  try {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) return { statusCode: 500, headers, body: JSON.stringify({ error: { message: 'API key not configured' } }) };

    const body = JSON.parse(event.body);

    // If the client sent a fetchUrl, proxy that URL instead of Anthropic
    if (body.fetchUrl) {
      const siteRes = await fetch(body.fetchUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
        },
        signal: AbortSignal.timeout(8000)
      });
      const text = await siteRes.text();
      return { statusCode: 200, headers: { ...headers, 'Content-Type': 'text/plain' }, body: text };
    }

    // Forward to Anthropic with a 25-second timeout (under Netlify's 30s limit)
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(25000)
    });

    const data = await response.json();
    return { statusCode: 200, headers, body: JSON.stringify(data) };

  } catch (err) {
    console.error('proxy error:', err.name, err.message);
    return {
      statusCode: err.name === 'TimeoutError' ? 504 : 500,
      headers,
      body: JSON.stringify({ error: { message: err.name === 'TimeoutError' ? 'Request timed out — try again' : err.message } })
    };
  }
};
