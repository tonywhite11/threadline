// Hosted mode: every visitor gets a private, in-memory session.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startSite, startMockAI } from './helpers.mjs';

process.env.THREADLINE_ALLOW_PRIVATE = '1';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let site, ai, app, base;

// A tiny browser: keeps its own cookie, like one visitor's tab.
function visitor() {
  let cookie = '';
  async function call(p, { method = 'GET', body, origin } = {}) {
    const headers = { 'content-type': 'application/json' };
    if (cookie) headers.cookie = cookie;
    if (origin) headers.origin = origin;
    const res = await fetch(base + p, { method, headers, body: body && JSON.stringify(body) });
    const set = res.headers.get('set-cookie');
    if (set) cookie = /Max-Age=0/.test(set) ? '' : set.split(';')[0];
    const type = res.headers.get('content-type') || '';
    return { status: res.status, cookie: set, data: type.includes('json') ? await res.json() : await res.text() };
  }
  return { call, get cookie() { return cookie; } };
}
async function explore(v, body) {
  const res = await fetch(base + '/api/explore', { method: 'POST', headers: { 'content-type': 'application/json', cookie: v.cookie }, body: JSON.stringify(body) });
  const lines = (await res.text()).split('\n').filter(Boolean).map(l => JSON.parse(l));
  return { status: res.status, events: lines };
}

test.before(async () => {
  site = await startSite();
  ai = await startMockAI();
  process.env.THREADLINE_ANTHROPIC_URL = ai.base;
  process.env.ANTHROPIC_API_KEY = 'sk-ant-OWNER-must-never-be-used';
  const { createServer } = await import('../server.mjs');
  const port = 20000 + Math.floor(Math.random() * 20000);
  app = createServer({ port, hosted: true });
  await app.listen();
  base = `http://127.0.0.1:${port}`;
});
test.after(async () => {
  delete process.env.ANTHROPIC_API_KEY;
  app.server.closeAllConnections?.();
  await new Promise(r => app.server.close(r));
  await site.close(); await ai.close();
});

test('each visitor starts with the example map and no key, not the owner\'s key', async () => {
  const a = visitor();
  const page = await a.call('/');
  assert.equal(page.status, 200);
  assert.match(page.cookie, /^tl_sid=[a-f0-9]{48}; Path=\/; HttpOnly; SameSite=Lax/);
  const { data } = await a.call('/api/maps');
  assert.equal(data.maps.length, 1);
  assert.match(data.maps[0].title, /Geospatial/);
  const s = (await a.call('/api/settings')).data;
  assert.equal(s.keys.claude.set, false, 'the server owner\'s environment key must not be offered to visitors');
  assert.equal((await a.call('/api/health')).data.hosted, true);
});

test('one visitor cannot see or change another visitor\'s maps, keys or settings', async () => {
  const a = visitor(), b = visitor();
  await a.call('/'); await b.call('/');
  assert.notEqual(a.cookie, b.cookie);

  await a.call('/api/settings', { method: 'PUT', body: { keys: { claude: 'sk-ant-test' }, depth: 0 } });
  assert.equal((await a.call('/api/settings')).data.keys.claude.set, true);
  assert.equal((await b.call('/api/settings')).data.keys.claude.set, false);
  assert.notEqual((await b.call('/api/settings')).data.depth, 0);

  const id = (await a.call('/api/maps')).data.maps[0].id;
  await a.call(`/api/maps/${id}`, { method: 'PATCH', body: { title: 'Visitor A notes' } });
  assert.equal((await a.call(`/api/maps/${id}`)).data.title, 'Visitor A notes');
  assert.match((await b.call(`/api/maps/${id}`)).data.title, /Geospatial/);

  // A maps a new source with their own key; B never sees it.
  const r = await explore(a, { type: 'url', url: site.base + '/article', depth: 0, provider: 'claude' });
  assert.equal(r.status, 200);
  const done = r.events.find(e => e.type === 'done' || e.type === 'complete') || r.events.at(-1);
  assert.ok(!r.events.some(e => e.type === 'fatal'), JSON.stringify(r.events.filter(e => e.type === 'fatal')));
  const aMaps = (await a.call('/api/maps')).data.maps;
  assert.equal(aMaps.length, 2, JSON.stringify(done));
  const newId = aMaps.find(m => m.id !== id).id;
  assert.equal((await b.call('/api/maps')).data.maps.length, 1);
  assert.equal((await b.call(`/api/maps/${newId}`)).status, 404);
  assert.equal((await b.call(`/api/maps/${newId}/export.md`)).status, 404);

  await a.call(`/api/maps/${id}`, { method: 'DELETE' });
  assert.equal((await b.call('/api/maps')).data.maps.length, 1, 'deleting in A must not touch B');
});

test('a visitor with no key cannot run anything, even though the server has one', async () => {
  const c = visitor(); await c.call('/');
  const r = await explore(c, { type: 'url', url: site.base + '/article', depth: 0, provider: 'claude' });
  assert.equal(r.status, 400);
});

test('hosted sessions cannot use Ollama or point OpenAI at another address', async () => {
  const v = visitor(); await v.call('/');
  const s = (await v.call('/api/settings', { method: 'PUT', body: { provider: 'ollama', openaiBaseUrl: 'http://169.254.169.254/', ollamaHost: 'http://10.0.0.1:11434' } })).data;
  assert.equal(s.provider, 'claude');
  assert.equal(s.openaiBaseUrl, 'https://api.openai.com/v1');
  assert.equal(s.ollamaHost, 'http://127.0.0.1:11434');
  assert.equal((await v.call('/api/models', { method: 'POST', body: { provider: 'ollama' } })).status, 400);
  assert.equal((await v.call('/api/shutdown', { method: 'POST', body: {} })).status, 404);
});

test('cross-site requests are refused, and ending a session deletes it', async () => {
  const v = visitor(); await v.call('/');
  assert.equal((await v.call('/api/maps', { origin: 'https://evil.example' })).status, 403);
  await v.call('/api/settings', { method: 'PUT', body: { keys: { claude: 'sk-ant-test' } } });
  const before = app.sessions.size;
  const end = await v.call('/api/session', { method: 'DELETE' });
  assert.equal(end.status, 200);
  assert.equal(app.sessions.size, before - 1);
  assert.equal(v.cookie, '');
  // Coming back gives a brand-new session: example map only, no key.
  assert.equal((await v.call('/api/settings')).data.keys.claude.set, false);
  assert.equal((await v.call('/api/maps')).data.maps.length, 1);
});

test('nothing is written to disk in hosted mode', () => {
  assert.equal(existsSync(path.join(ROOT, 'session')), false);
  assert.equal(existsSync(path.join(process.cwd(), 'session')), false);
});
