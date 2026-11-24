// One interface over Claude, OpenAI (or any OpenAI-compatible server) and
// Ollama. Plain fetch, no SDKs. Each call returns {data, usage}.

export const PROVIDERS = {
  claude: { label: 'Claude', defaultModel: 'claude-sonnet-5', needsKey: true, env: 'ANTHROPIC_API_KEY' },
  openai: { label: 'OpenAI', defaultModel: 'gpt-6-luna', needsKey: true, env: 'OPENAI_API_KEY' },
  ollama: { label: 'Ollama (local)', defaultModel: '', needsKey: false, env: null }
};

const ANTHROPIC = () => (process.env.THREADLINE_ANTHROPIC_URL || 'https://api.anthropic.com').replace(/\/+$/, '');
const RETRY = new Set([408, 409, 425, 429, 500, 502, 503, 504, 529]);
const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason); }, { once: true });
});

async function request(url, { method = 'POST', headers = {}, body, signal, timeoutMs = 180000, label }) {
  for (let attempt = 0; ; attempt++) {
    const timeout = AbortSignal.timeout(timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let res;
    try {
      res = await fetch(url, { method, headers: { 'content-type': 'application/json', ...headers }, body: body && JSON.stringify(body), signal: combined });
    } catch (e) {
      if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : Error('Stopped.');
      if (timeout.aborted) throw Error(`${label} took longer than ${Math.round(timeoutMs / 1000)} seconds to answer.`);
      if (attempt < 2) { await sleep(1500 * (attempt + 1), signal); continue; }
      const hint = /ECONNREFUSED|fetch failed/i.test(String(e.cause?.code || e.message)) && label === 'Ollama' ? ' Is Ollama running? Start the Ollama app and try again.' : '';
      throw Error(`Could not reach ${label}.${hint}`);
    }
    if (res.ok) return res.json();
    const text = await res.text().catch(() => '');
    let detail = '';
    try { const j = JSON.parse(text); detail = j.error?.message || j.error || j.message || ''; } catch { detail = text.slice(0, 300); }
    if (RETRY.has(res.status) && attempt < 3) {
      const ra = Number(res.headers.get('retry-after'));
      await sleep(Math.min(30000, (Number.isFinite(ra) && ra > 0 ? ra * 1000 : 2000 * 2 ** attempt)), signal);
      continue;
    }
    if (res.status === 401 || res.status === 403) throw Error(`${label} rejected the API key. Check it in Settings.`);
    if (res.status === 404) throw Error(`${label}: ${detail || 'model or endpoint not found'}.`);
    if (res.status === 429) throw Object.assign(Error(`${label} rate limit or quota reached. ${detail}`.trim()), { status: 429 });
    throw Error(`${label} error ${res.status}${detail ? ': ' + detail : ''}`);
  }
}

// ---------- structured generation ----------
const strictUnsupported = new Set();
export async function generate({ provider, model, key, system, prompt, schema, signal, cfg = {} }) {
  if (provider === 'claude') {
    // Strict tool use makes Claude's answer follow the schema exactly (no
    // lists sent as text, no missing fields). Older models that do not
    // support it get the same request without the flag.
    const call = strict => request(ANTHROPIC() + '/v1/messages', {
      label: 'Claude', signal,
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      body: {
        model, max_tokens: 8192, system,
        messages: [{ role: 'user', content: prompt }],
        tools: [{ name: 'save_analysis', description: 'Save the structured analysis of the source.', input_schema: schema, ...(strict ? { strict: true } : {}) }],
        tool_choice: { type: 'tool', name: 'save_analysis' }
      }
    });
    let r;
    if (strictUnsupported.has(model)) r = await call(false);
    else {
      try { r = await call(true); }
      catch (e) {
        if (signal?.aborted || !/strict|structured|not supported|unsupported|unknown field|extra inputs/i.test(e.message)) throw e;
        strictUnsupported.add(model);
        r = await call(false);
      }
    }
    const use = r.content?.find(c => c.type === 'tool_use');
    if (!use) {
      // Some responses answer in plain text instead of calling the tool.
      const text = r.content?.filter(c => c.type === 'text').map(c => c.text).join('\n');
      if (text) return { data: coerce(parseJSON(text, 'Claude')), usage: { input: r.usage?.input_tokens || 0, output: r.usage?.output_tokens || 0 } };
      throw Error('Claude did not return a structured analysis.');
    }
    return { data: coerce(use.input), usage: { input: r.usage?.input_tokens || 0, output: r.usage?.output_tokens || 0 } };
  }
  if (provider === 'openai') {
    const base = (cfg.openaiBaseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
    const r = await request(base + '/chat/completions', {
      label: 'OpenAI', signal,
      headers: key ? { authorization: `Bearer ${key}` } : {},
      body: {
        model,
        messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }],
        response_format: { type: 'json_schema', json_schema: { name: 'analysis', schema, strict: true } }
      }
    });
    const msg = r.choices?.[0]?.message;
    if (msg?.refusal) throw Error('OpenAI declined to analyze this source.');
    return { data: coerce(parseJSON(msg?.content, 'OpenAI')), usage: { input: r.usage?.prompt_tokens || 0, output: r.usage?.completion_tokens || 0 } };
  }
  if (provider === 'ollama') {
    const host = (cfg.ollamaHost || 'http://127.0.0.1:11434').replace(/\/+$/, '');
    const r = await request(host + '/api/chat', {
      label: 'Ollama', signal, timeoutMs: 600000,
      body: {
        model, stream: false, format: schema, keep_alive: '15m',
        options: { temperature: 0.2, num_ctx: cfg.ollamaContext || 16384 },
        messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }]
      }
    });
    return { data: coerce(parseJSON(r.message?.content, 'Ollama')), usage: { input: r.prompt_eval_count || 0, output: r.eval_count || 0 } };
  }
  throw Error('Unknown AI provider.');
}

// ---------- model catalog hygiene ----------
// /v1/models lists everything a key can touch: speech, images, embeddings,
// dated snapshots and retired generations. Keep chat models that work with
// Chat Completions + JSON schema and sort them into groups.
const DATED = /-(\d{4}-\d{2}-\d{2}|\d{4}|\d{8})$/;
export function openaiUsable(id) {
  if (!/^(gpt-|o\d|chatgpt-)/i.test(id)) return false;
  if (/embed|tts|whisper|dall-e|image|moderation|audio|realtime|transcribe|search|computer-use|instruct|codex|deep-research|-pro\b|oss/i.test(id)) return false;
  return true;
}
export function openaiGroup(id) {
  if (DATED.test(id) || /preview/i.test(id)) return 'snapshot';
  if (/^gpt-3|^gpt-4(-|$)|^gpt-4-turbo|^gpt-4o|^gpt-4\.5|^chatgpt-4o|^o1(-|$)|^o3-mini/i.test(id)) return 'legacy';
  if (/^gpt-6/i.test(id)) return 'recommended';
  return 'other';
}
export function claudeGroup(id) {
  if (/claude-3|claude-2|claude-instant/i.test(id)) return 'legacy';
  if (/-5(-|$)|-5-\d|fable|opus-5|sonnet-5/i.test(id)) return 'recommended';
  return 'other';
}
const ORDER = { recommended: 0, other: 1, legacy: 2, snapshot: 3 };
function sortGrouped(list) {
  return list.sort((a, b) => (ORDER[a.group] - ORDER[b.group]) || b.id.localeCompare(a.id, undefined, { numeric: true }));
}

// Models occasionally return the right content in a slightly wrong shape:
// the whole object as a JSON string, nested under one wrapper key, or with
// array fields sent as JSON strings. Normalise all of those.
export function coerce(data) {
  const tryParse = v => { if (typeof v !== 'string') return v; const t = v.trim(); if (!/^[[{]/.test(t)) return v; try { return JSON.parse(t); } catch { return t[0] === '[' ? salvageObjects(t) ?? v : v; } };
  data = tryParse(data);
  const KEYS = ['insights', 'summary', 'themes', 'overview', 'answer'];
  const known = v => v && typeof v === 'object' && !Array.isArray(v) && KEYS.some(k => k in v);
  if (data && typeof data === 'object' && !Array.isArray(data) && !known(data)) {
    const inner = Object.values(data).map(tryParse).find(known);
    if (inner) data = inner;
  }
  if (data && typeof data === 'object') {
    for (const k of ['insights', 'followLinks', 'keep', 'themes', 'gaps', 'citations']) if (k in data) data[k] = tryParse(data[k]);
    for (const k of ['insights', 'themes', 'citations']) if (Array.isArray(data[k])) data[k] = data[k].map(tryParse);
  }
  return data;
}

// A list sent as broken JSON text (for example cut off, or with one bad
// escape): recover every complete {...} object that still parses.
export function salvageObjects(text) {
  const out = [];
  let depth = 0, start = -1, inStr = false, esc = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === '{') { if (depth++ === 0) start = i; }
    else if (c === '}' && depth > 0 && --depth === 0) {
      try { out.push(JSON.parse(text.slice(start, i + 1))); } catch { /* skip this one */ }
    }
  }
  return out.length ? out : null;
}

function parseJSON(text, label) {
  if (!text) throw Error(`${label} returned an empty answer.`);
  const clean = String(text).trim().replace(/^```(?:json)?\s*|\s*```$/g, '');
  try { return JSON.parse(clean); } catch {}
  const m = clean.match(/\{[\s\S]*\}/);
  if (m) try { return JSON.parse(m[0]); } catch {}
  throw Error(`${label} did not return valid JSON.`);
}

// ---------- model lists / connection tests ----------
export async function listModels({ provider, key, cfg = {}, signal }) {
  if (provider === 'claude') {
    const r = await request(ANTHROPIC() + '/v1/models?limit=100', { method: 'GET', label: 'Claude', signal, timeoutMs: 20000, headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' } });
    return sortGrouped((r.data || []).map(m => ({ id: m.id, label: m.display_name || m.id, group: claudeGroup(m.id) })));
  }
  if (provider === 'openai') {
    const base = (cfg.openaiBaseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
    const r = await request(base + '/models', { method: 'GET', label: 'OpenAI', signal, timeoutMs: 20000, headers: key ? { authorization: `Bearer ${key}` } : {} });
    const official = /api\.openai\.com/.test(base);
    return sortGrouped((r.data || [])
      .map(m => m.id)
      .filter(id => official ? openaiUsable(id) : !/embed|tts|whisper|moderation|dall-e|image|audio|transcribe|rerank/i.test(id))
      .map(id => ({ id, label: id, group: official ? openaiGroup(id) : 'recommended' })));
  }
  if (provider === 'ollama') {
    const host = (cfg.ollamaHost || 'http://127.0.0.1:11434').replace(/\/+$/, '');
    const r = await request(host + '/api/tags', { method: 'GET', label: 'Ollama', signal, timeoutMs: 8000 });
    return (r.models || [])
      .filter(m => !/embed/i.test(m.name))
      .map(m => ({ id: m.name, label: `${m.name}${m.details?.parameter_size ? ' · ' + m.details.parameter_size : ''}` }));
  }
  return [];
}
