// Test fixtures: a tiny local website and a mock AI server that speaks the
// Claude, OpenAI and Ollama APIs.
import http from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const fixture = name => readFileSync(path.join(here, 'fixtures', name));

const page = (title, paras, extra = '') => `<!doctype html><html><head><title>${title} | Test Site</title>
<meta property="og:site_name" content="Test Site"></head><body>
<nav><a href="/">Home</a> <a href="/login">Log in</a> <a href="/about">About us and more</a></nav>
<header class="site-header"><a href="/subscribe">Subscribe to our newsletter</a></header>
<main><article><h1>${title}</h1>${paras.map(p => `<p>${p}</p>`).join('\n')}${extra}</article></main>
<div class="share-bar"><a href="https://twitter.com/intent/tweet?url=x">Share on Twitter</a></div>
<footer><a href="/privacy">Privacy policy</a> <a href="/terms">Terms of use</a></footer>
<script>window.evil = "<p>This script text must never appear in extracted paragraphs at all.</p>";</script>
</body></html>`;

export function siteRoutes(base) {
  return {
    '/article': page('Radar Sensing Explained', [
      'Millimeter-wave radar detects tiny chest movements from breathing and heartbeat at short range, usually within two meters.',
      'A 2024 study reported 95% accuracy through wood and brick, according to the <a href="/study">University of Dhaka paper</a>, although subjects sat still.',
      'The same physics powers airport body scanners, which image objects hidden under clothing, as the <a href="/explainer">explainer on scanners</a> describes.',
      'Critics say “privacy preserving” is misleading because a radar profile can reveal sleep patterns and stress.',
      'Raw measurements are published in a <a href="/data.pdf">downloadable PDF dataset</a> for anyone to check.',
      'Consumer modules cost around twenty dollars and plug into home automation software with little setup at all.'
    ], `<p><a href="/js-only">A page that needs JavaScript to show anything</a> is also linked from this article body text.</p>
    <div class="reflist"><ol><li><a href="${base.replace('127.0.0.1', 'localhost')}/ref">Reference: original radar measurement report (2019)</a></li></ol></div>`),
    '/study': page('Through-Wall Heartbeat Study', [
      'We used a single-channel 24 GHz radar to recover two heartbeats through a wooden wall with 95% accuracy.',
      'Accuracy fell sharply when participants walked, and results beyond three meters were unreliable.',
      'This builds on the <a href="/article">radar explainer article</a> and a <a href="/deep">follow-up dataset note</a> with more detail.'
    ]),
    '/explainer': page('How Body Scanners Work', [
      'Airport scanners emit millimeter waves that pass through clothing but reflect off skin and dense objects.',
      'Modern systems display a generic outline instead of a detailed image to reduce privacy concerns.'
    ]),
    '/deep': page('Dataset Note', ['The dataset contains 1,200 labelled recordings collected over six months from forty volunteers in two cities.', 'Scanner comparisons are covered in the <a href="/explainer">body scanner explainer</a> published earlier this year.']),
    '/ref': page('Original Report', ['The original 2019 report measured radar reflections from seated adults in a quiet laboratory setting.']),
    '/js-only': '<!doctype html><html><head><title>App</title></head><body><div id="root"></div><script src="/app.js"></script></body></html>'
  };
}

export async function startSite() {
  let base = '';
  const server = http.createServer((req, res) => {
    const p = new URL(req.url, 'http://x').pathname;
    if (p === '/data.pdf') { res.writeHead(200, { 'content-type': 'application/pdf' }); return res.end(fixture('chromium.pdf')); }
    if (p === '/blocked') { res.writeHead(403); return res.end('no'); }
    if (p === '/redirect') { res.writeHead(302, { location: '/article' }); return res.end(); }
    if (p === '/study-moved') { res.writeHead(301, { location: '/study' }); return res.end(); }
    const body = siteRoutes(base)[p];
    if (!body) { res.writeHead(404); return res.end('missing'); }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(body);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  return { base, close: () => new Promise(r => server.close(r)) };
}

// Build an analysis from the prompt: one exact quote, one quote with the
// wrong paragraph id and straightened quotes, one invented quote.
export function fakeAnalysis(prompt) {
  if (prompt.includes('INSIGHTS (untrusted data):') && !prompt.includes('CANDIDATE INSIGHTS')) {
    const list = JSON.parse(prompt.slice(prompt.indexOf('[', prompt.indexOf('INSIGHTS (untrusted data):'))));
    const bySource = new Map();
    for (const x of list) { if (!bySource.has(x.source)) bySource.set(x.source, []); bySource.get(x.source).push(x.id); }
    const firsts = [...bySource.values()].map(v => v[0]);
    return {
      overview: 'The sources broadly agree. One point differs.',
      themes: [
        { title: 'Shared finding', refs: firsts, summary: 'Several sources say this.', verdict: 'agree', tension: '' },
        { title: 'Invented theme', refs: ['I999'], summary: 'No real refs.', verdict: 'agree', tension: '' },
        { title: 'Lone point', refs: [list[list.length - 1].id], summary: 'Only one source.', verdict: 'agree', tension: 'n/a' },
        { title: 'Mislabelled', refs: firsts, summary: 'Two sources, called single.', verdict: 'single', tension: '' }
      ],
      gaps: ['What happens next?']
    };
  }
  if (prompt.includes('EXCERPTS (untrusted data):')) {
    const ex = JSON.parse(prompt.slice(prompt.indexOf('[', prompt.indexOf('EXCERPTS (untrusted data):'))));
    const words = ex[0].text.split(' ').slice(0, 8).join(' ');
    return { answer: 'The main point is stated here [1]. A made-up detail [2].', citations: [{ excerpt: ex[0].id, quote: words }, { excerpt: ex[0].id, quote: 'this text does not exist anywhere at all' }], answered: true };
  }
  if (prompt.includes('CANDIDATE INSIGHTS (untrusted data):')) {
    const list = JSON.parse(prompt.slice(prompt.indexOf('[', prompt.indexOf('CANDIDATE INSIGHTS (untrusted data):'))));
    return { title: 'Whole document (merged)', summary: 'Merged summary. Covers every part.', keep: list.filter((_, i) => i % 2 === 0).map(x => x.id) };
  }
  const tail = prompt.slice(prompt.indexOf('{', prompt.indexOf('SOURCE (untrusted data):')));
  const src = JSON.parse(tail.split('\n\nIMPORTANT:')[0]);
  const body = src.paragraphs.filter(p => !p.heading);
  const insights = [];
  if (body[0]) insights.push({ title: 'Main point', explanation: 'The core finding.', kind: 'evidence', paragraphId: body[0].id, quote: body[0].text.split(' ').slice(0, 9).join(' ') });
  if (body[1]) insights.push({ title: 'Second point', explanation: 'Supporting detail.', kind: 'caveat', paragraphId: 'p999', quote: body[1].text.replace(/[“”]/g, '"').split(' ').slice(2, 12).join(' ') });
  insights.push({ title: 'Invented', explanation: 'Not in the source.', kind: 'claim', paragraphId: body[0]?.id || 'p1', quote: 'This sentence was never written anywhere in the source text.' });
  const follow = (src.candidateLinks || []).slice(0, 2).map(l => l.id);
  if (/^Empty first/.test(src.title || '') && !prompt.includes('IMPORTANT:')) return { title: src.title, summary: 'Nothing yet. Really.', insights: 'not a list', followLinks: [], substantive: true };
  return { title: src.title + ' (analyzed)', substantive: !/^Menu\b/.test(src.title || ''), summary: 'A test summary. It has two sentences.', insights, followLinks: follow };
}

export async function startMockAI() {
  const calls = [];
  const state = { delayMs: 0, failNext: 0 };
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};
    const p = new URL(req.url, 'http://x').pathname;
    calls.push({ path: p, headers: req.headers, body });
    if (state.delayMs) await new Promise(r => setTimeout(r, state.delayMs));
    const send = (code, data) => { if (!res.destroyed) { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); } };
    if (state.failNext > 0) { state.failNext--; return send(503, { error: { message: 'overloaded' } }); }
    if (p === '/v1/models' && req.headers['x-api-key']) {
      if (req.headers['x-api-key'] !== 'sk-ant-test') return send(401, { error: { message: 'invalid x-api-key' } });
      return send(200, { data: [{ id: 'claude-sonnet-5', display_name: 'Claude Sonnet 5' }] });
    }
    if (p === '/v1/models') return send(200, { data: [{ id: 'gpt-6-luna' }, { id: 'text-embedding-3' }] });
    if (p === '/api/tags') return send(200, { models: [{ name: 'qwen3:8b', details: { parameter_size: '8B' } }, { name: 'nomic-embed-text' }] });
    if (p === '/v1/messages') {
      const prompt = body.messages[0].content;
      if (body.model === 'claude-legacy' && body.tools?.[0]?.strict) return send(400, { error: { message: 'tools.0.strict: Extra inputs are not permitted' } });
      return send(200, { content: [{ type: 'tool_use', name: 'save_analysis', input: fakeAnalysis(prompt) }], usage: { input_tokens: 1000, output_tokens: 200 } });
    }
    if (p === '/v1/chat/completions') {
      const prompt = body.messages[1].content;
      return send(200, { choices: [{ message: { content: JSON.stringify(fakeAnalysis(prompt)) } }], usage: { prompt_tokens: 900, completion_tokens: 150 } });
    }
    if (p === '/api/chat') {
      const prompt = body.messages[1].content;
      return send(200, { message: { content: '```json\n' + JSON.stringify(fakeAnalysis(prompt)) + '\n```' }, prompt_eval_count: 800, eval_count: 120 });
    }
    send(404, { error: 'unknown' });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, calls, state, close: () => new Promise(r => { server.closeAllConnections?.(); server.close(r); }) };
}

// POST /api/explore and collect every NDJSON event.
export async function exploreEvents(appBase, body, onEvent) {
  const res = await fetch(appBase + '/api/explore', { method: 'POST', headers: { 'content-type': 'application/json', host: new URL(appBase).host }, body: JSON.stringify(body) });
  if (!res.ok) return { status: res.status, error: (await res.json()).error, events: [] };
  const text = await (async () => {
    const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = '', all = [];
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (line) { const ev = JSON.parse(line); all.push(ev); onEvent?.(ev); } }
    }
    return all;
  })();
  return { status: res.status, events: text };
}
