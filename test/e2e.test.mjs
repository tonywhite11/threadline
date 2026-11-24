// End-to-end: real server, fixture website, mock Claude/OpenAI/Ollama APIs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { startSite, startMockAI, exploreEvents, fixture } from './helpers.mjs';

process.env.THREADLINE_ALLOW_PRIVATE = '1';
let site, ai, app, appBase, dataDir;

test.before(async () => {
  site = await startSite();
  ai = await startMockAI();
  process.env.THREADLINE_ANTHROPIC_URL = ai.base;
  delete process.env.ANTHROPIC_API_KEY; delete process.env.OPENAI_API_KEY;
  dataDir = await mkdtemp(path.join(os.tmpdir(), 'threadline-test-'));
  const { createServer } = await import('../server.mjs');
  const port = 20000 + Math.floor(Math.random() * 20000);
  app = createServer({ port, dataDir });
  await app.listen();
  appBase = `http://127.0.0.1:${port}`;
});
test.after(async () => {
  app.server.closeAllConnections?.();
  await new Promise(r => app.server.close(r));
  await site.close(); await ai.close();
  await rm(dataDir, { recursive: true, force: true });
});

const api = async (p, opts = {}) => {
  const res = await fetch(appBase + p, { ...opts, headers: { 'content-type': 'application/json', ...(opts.headers || {}) } });
  return { status: res.status, body: await res.json().catch(() => null) };
};
const put = body => api('/api/settings', { method: 'PUT', body: JSON.stringify(body) });

test('settings never expose API keys', async () => {
  const r = await put({ keys: { claude: 'sk-ant-test', openai: 'sk-openai-secret-1234' }, models: { claude: 'claude-sonnet-5' } });
  assert.equal(r.status, 200);
  const g = await api('/api/settings');
  const raw = JSON.stringify(g.body);
  assert.ok(!raw.includes('sk-ant-test') && !raw.includes('secret'), 'key leaked');
  assert.equal(g.body.keys.claude.set, true);
  assert.equal(g.body.keys.openai.hint, '…1234');
  assert.equal(g.body.provider, 'claude');
  assert.equal(g.body.models.openai, 'gpt-6-luna');
});

test('model listing works for every provider', async () => {
  await put({ openaiBaseUrl: ai.base + '/v1', ollamaHost: ai.base });
  const c = await api('/api/models', { method: 'POST', body: JSON.stringify({ provider: 'claude' }) });
  assert.deepEqual(c.body.models.map(m => m.id), ['claude-sonnet-5']);
  const o = await api('/api/models', { method: 'POST', body: JSON.stringify({ provider: 'openai' }) });
  assert.deepEqual(o.body.models.map(m => m.id), ['gpt-6-luna']);
  const l = await api('/api/models', { method: 'POST', body: JSON.stringify({ provider: 'ollama' }) });
  assert.deepEqual(l.body.models.map(m => m.id), ['qwen3:8b']);
  await put({ keys: { claude: 'sk-ant-wrong' } });
  const bad = await api('/api/models', { method: 'POST', body: JSON.stringify({ provider: 'claude' }) });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /rejected the API key/);
  await put({ keys: { claude: 'sk-ant-test' } });
});

function summarize(events) {
  const nodes = new Map();
  for (const e of events) if (e.type === 'node') nodes.set(e.id, { ...(nodes.get(e.id) || {}), ...e });
  return { nodes: [...nodes.values()], edges: events.filter(e => e.type === 'edge'), done: events.find(e => e.type === 'done'), logs: events.filter(e => e.type === 'log'), map: events.find(e => e.type === 'map') };
}

test('Claude: smart exploration follows AI-picked links and verifies quotes', async () => {
  ai.calls.length = 0;
  const { status, events } = await exploreEvents(appBase, { type: 'url', url: site.base + '/article', depth: 2, perPage: 2, linkMode: 'smart', provider: 'claude' });
  assert.equal(status, 200);
  const r = summarize(events);
  assert.equal(r.done.status, 'complete');
  const root = r.nodes.find(n => n.parent === null);
  assert.equal(root.status, 'done');
  assert.equal(root.title, 'Radar Sensing Explained', 'web pages keep their own title');
  assert.equal(root.insights.length, 2, 'invented quote should be dropped');
  assert.ok(root.insights.every(i => typeof i.start === 'number' && i.end > i.start));
  // The mock always picks the first two candidates: /study and /explainer.
  const kids = r.nodes.filter(n => n.parent === root.id).map(n => new URL(n.url).pathname);
  assert.deepEqual(kids, ['/study', '/explainer']);
  const deep = r.nodes.find(n => n.url?.endsWith('/deep'));
  assert.ok(deep && deep.depth === 2 && deep.status === 'done');
  // /deep links to /explainer, already on the map: a cross edge, not a new node.
  const explainer = r.nodes.find(n => n.url?.endsWith('/explainer'));
  assert.ok(r.edges.some(e => e.cross && e.from === deep.id && e.to === explainer.id));
  assert.equal(r.nodes.filter(n => n.url?.endsWith('/explainer')).length, 1);
  assert.ok(r.logs.some(l => /removed: quote not found/.test(l.message)));
  // Claude request shape: forced tool call with schema, key header.
  const call = ai.calls.find(c => c.path === '/v1/messages');
  assert.equal(call.headers['x-api-key'], 'sk-ant-test');
  assert.equal(call.body.tool_choice.name, 'save_analysis');
  assert.equal(call.body.model, 'claude-sonnet-5');
  assert.match(call.body.messages[0].content, /candidateLinks/);
  assert.doesNotMatch(call.body.messages[0].content, /reached while researching/);
  const childCall = ai.calls.filter(c => c.path === '/v1/messages').find(c => /Through-Wall Heartbeat Study/.test(c.body.messages[0].content));
  assert.match(childCall.body.messages[0].content, /reached while researching: "Radar Sensing Explained/);
});

test('OpenAI: fast mode, PDF child, blocked and JS-only pages', async () => {
  await put({ provider: 'openai' });
  const { events } = await exploreEvents(appBase, { type: 'url', url: site.base + '/article', depth: 1, perPage: 5, linkMode: 'fast' });
  const r = summarize(events);
  assert.equal(r.done.status, 'complete');
  const pdf = r.nodes.find(n => n.url?.endsWith('/data.pdf'));
  assert.equal(pdf.kind, 'pdf');
  assert.equal(pdf.status, 'done');
  const js = r.nodes.find(n => n.url?.endsWith('/js-only'));
  assert.equal(js.status, 'error');
  assert.match(js.message, /No readable article text/);
  const call = ai.calls.findLast(c => c.path === '/v1/chat/completions');
  assert.equal(call.headers.authorization, 'Bearer sk-openai-secret-1234');
  assert.equal(call.body.response_format.json_schema.strict, true);
  assert.equal(call.body.model, 'gpt-6-luna');
  assert.doesNotMatch(call.body.messages[1].content, /candidateLinks/);
});

test('Ollama: pasted text and uploaded PDF', async () => {
  await put({ provider: 'ollama', models: { ollama: 'qwen3:8b' } });
  const text = 'Radar sensing is spreading into homes and hospitals.\n\nConsumer modules now cost very little and plug into home automation hubs without much effort.\n\nResearchers caution that accuracy falls when people move. See https://example.org/study for the data.';
  let r = summarize((await exploreEvents(appBase, { type: 'text', text, title: 'My notes', depth: 0 })).events);
  assert.equal(r.done.status, 'complete');
  assert.equal(r.nodes[0].kind, 'text');
  assert.equal(r.nodes[0].insights.length, 2);
  const call = ai.calls.findLast(c => c.path === '/api/chat');
  assert.equal(call.body.model, 'qwen3:8b');
  assert.equal(call.body.format.type, 'object');
  r = summarize((await exploreEvents(appBase, { type: 'pdf', name: 'report.pdf', data: fixture('reportlab.pdf').toString('base64'), depth: 0 })).events);
  assert.equal(r.nodes[0].kind, 'pdf');
  assert.equal(r.nodes[0].status, 'done');
  await put({ provider: 'claude' });
});

test('retries a temporarily overloaded provider', async () => {
  ai.state.failNext = 1;
  const r = summarize((await exploreEvents(appBase, { type: 'url', url: site.base + '/deep', depth: 0 })).events);
  assert.equal(r.nodes[0].status, 'done');
});

test('stop ends a run and keeps finished work', async () => {
  ai.state.delayMs = 400;
  const seen = [];
  const run = exploreEvents(appBase, { type: 'url', url: site.base + '/article', depth: 2, perPage: 5, linkMode: 'fast' }, ev => seen.push(ev));
  await new Promise(r => setTimeout(r, 700));
  const busy = await exploreEvents(appBase, { type: 'url', url: site.base + '/deep' });
  assert.equal(busy.status, 409);
  await api('/api/stop', { method: 'POST', body: '{}' });
  const { events } = await run;
  ai.state.delayMs = 0;
  const r = summarize(events);
  assert.equal(r.done.status, 'stopped');
  const map = (await api('/api/maps')).body.maps.find(m => m.id === r.map.id);
  assert.equal(map.status, 'stopped');
});

test('blocked sources fall back to the reference\'s other links', async () => {
  const { loadSource } = await import('../lib/crawl.mjs');
  const a = await loadSource(site.base + '/blocked', AbortSignal.timeout(10000), [site.base + '/deep']);
  assert.equal(a.title, 'Dataset Note');
  assert.equal(a.via, site.base + '/deep');
  await assert.rejects(loadSource(site.base + '/blocked', AbortSignal.timeout(10000), []), /HTTP 403/);
});

test('a pasted link with trailing punctuation still opens', async () => {
  const { events } = await exploreEvents(appBase, { type: 'url', url: site.base + '/article.', depth: 0, provider: 'claude' });
  const r = summarize(events);
  const root = r.nodes[0];
  assert.equal(root.status, 'done');
  assert.ok(root.url.endsWith('/article'));
});

test('add source: a new link joins an existing map under its topic', async () => {
  const first = summarize((await exploreEvents(appBase, { type: 'url', url: site.base + '/explainer', depth: 0, provider: 'claude' })).events);
  const id = first.map?.id || (await api('/api/maps')).body.maps[0].id;
  ai.calls.length = 0;
  const { status, events } = await exploreEvents(appBase, { type: 'url', url: site.base + '/study', provider: 'claude', mapId: id });
  assert.equal(status, 200);
  const map = (await api('/api/maps/' + id)).body;
  assert.equal(map.nodes.length, 2);
  const root = map.nodes.find(n => !n.parent), added = map.nodes.find(n => n.added);
  assert.ok(added && added.parent === root.id && added.depth === 1 && added.status === 'done');
  assert.ok(added.insights.length > 0);
  assert.ok(map.edges.some(e => e.added && e.from === root.id && e.to === added.id));
  assert.equal(map.title, root.title, 'the map keeps its title');
  assert.match(ai.calls.find(c => c.path === '/v1/messages').body.messages[0].content, /reached while researching/);
  assert.ok(events.some(e => e.type === 'done'));
  // Adding the same link again changes nothing.
  const again = await exploreEvents(appBase, { type: 'url', url: site.base + '/study', provider: 'claude', mapId: id });
  assert.ok(again.events.some(e => e.type === 'done' && e.nothingAdded));
  assert.equal((await api('/api/maps/' + id)).body.nodes.length, 2);
  // A link that redirects to a page already on the map is folded into it.
  await exploreEvents(appBase, { type: 'url', url: site.base + '/study-moved', provider: 'claude', mapId: (await api('/api/maps/' + id)).body.id });
  const afterRedirect = (await api('/api/maps/' + id)).body;
  assert.equal(afterRedirect.nodes.length, 2);
  // Pasted text can be added too.
  await exploreEvents(appBase, { type: 'text', title: 'My notes', text: 'Radar can sense breathing through walls. '.repeat(12), provider: 'claude', mapId: id });
  assert.equal((await api('/api/maps/' + id)).body.nodes.length, 3);
  assert.equal((await api('/api/explore', { method: 'POST', body: JSON.stringify({ type: 'url', url: site.base + '/study', mapId: 'nope-not-real' }) })).status, 404);
});

test('synthesis and questions: only verified references survive', async () => {
  const list = (await api('/api/maps')).body.maps;
  const id = list.find(m => m.status === 'complete' && m.pages > 2 && m.provider === 'claude').id;
  const syn = await api(`/api/maps/${id}/synthesize`, { method: 'POST', body: JSON.stringify({ provider: 'claude' }) });
  assert.equal(syn.status, 200, JSON.stringify(syn.body));
  const t = syn.body.result.themes;
  assert.equal(t.length, 3, 'the theme with only invented refs is dropped');
  assert.equal(t[2].verdict, 'agree', 'several sources are never labelled one source');
  assert.equal(t[0].verdict, 'agree');
  assert.ok(t[0].sources >= 2);
  assert.equal(t[1].verdict, 'single', 'one source cannot agree with itself');
  assert.equal(t[1].tension, '');
  const map = (await api('/api/maps/' + id)).body;
  for (const r of t.flatMap(x => x.refs)) assert.ok(map.nodes.find(n => n.id === r.node).insights[r.i]);
  assert.ok(map.synthesis && map.synthesis.themes.length === 3);

  const ask = await api(`/api/maps/${id}/ask`, { method: 'POST', body: JSON.stringify({ question: 'What does radar sensing detect through walls?', provider: 'claude' }) });
  assert.equal(ask.status, 200, JSON.stringify(ask.body));
  const a = ask.body.result;
  assert.equal(a.citations.length, 1, 'the invented quote is dropped');
  assert.equal(a.unverified, 1);
  assert.match(a.answer, /\[1\]/);
  assert.doesNotMatch(a.answer, /\[2\]/);
  const c = a.citations[0];
  const para = map.nodes.find(n => n.id === c.node).paragraphs.find(p => p.id === c.paragraphId);
  assert.equal(para.text.slice(c.start, c.end), c.quote);
  assert.equal((await api('/api/maps/' + id)).body.qa.length, 1);
  assert.equal((await api(`/api/maps/${id}/qa`, { method: 'DELETE' })).status, 200);
  assert.equal((await api('/api/maps/' + id)).body.qa.length, 0);
  assert.equal((await api(`/api/maps/${id}/ask`, { method: 'POST', body: JSON.stringify({ question: '' }) })).status, 400);
});

test('library: list, open, export, rename, delete', async () => {
  const list = (await api('/api/maps')).body.maps;
  assert.ok(list.length >= 5);
  const id = list.find(m => m.status === 'complete' && m.pages > 2).id;
  const map = (await api('/api/maps/' + id)).body;
  assert.ok(map.nodes[0].paragraphs.length > 0);
  const md = await fetch(`${appBase}/api/maps/${id}/export.md`);
  assert.match(md.headers.get('content-disposition'), /attachment; filename=".+\.md"/);
  const mdText = await md.text();
  assert.match(mdText, /#:~:text=/);
  assert.match(mdText, /checked against the source text/);
  const js = await (await fetch(`${appBase}/api/maps/${id}/export.json`)).json();
  assert.ok(js.sources[0].insights[0].link);
  const renamed = await api('/api/maps/' + id, { method: 'PATCH', body: JSON.stringify({ title: 'Renamed map' }) });
  assert.equal(renamed.body.title, 'Renamed map');
  await api('/api/maps/' + id, { method: 'DELETE' });
  assert.equal((await api('/api/maps/' + id)).status, 404);
  assert.equal((await api('/api/maps/..%2F..%2Fsettings')).status, 404);
});

test('rejects bad input and missing setup clearly', async () => {
  let r = await exploreEvents(appBase, { type: 'url', url: 'javascript:alert(1)' });
  assert.equal(r.status, 400);
  r = await exploreEvents(appBase, { type: 'text', text: 'too short' });
  assert.equal(r.status, 400);
  await put({ keys: { claude: null } });
  r = await exploreEvents(appBase, { type: 'url', url: site.base + '/article' });
  assert.equal(r.status, 400);
  assert.match(r.error, /API key/);
  await put({ keys: { claude: 'sk-ant-test' } });
});

test('server only answers local, same-origin requests', async () => {
  const http = await import('node:http');
  const get = headers => new Promise(resolve => {
    const req = http.request(appBase + '/api/settings', { headers }, res => { res.resume(); resolve(res.statusCode); });
    req.end();
  });
  assert.equal(await get({ host: 'evil.example' }), 403);
  assert.equal(await get({ origin: 'https://evil.example' }), 403);
  assert.equal(await get({}), 200);
  const page = await fetch(appBase + '/');
  assert.match(page.headers.get('content-security-policy'), /script-src 'self'/);
  assert.equal((await fetch(appBase + '/../server.mjs')).status, 404);
});
