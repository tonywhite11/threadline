// Threadline server. Node 22+, no dependencies.
//
// Default: a local app that only answers on this computer, with one library in ./data.
// Hosted (THREADLINE_HOSTED=1): a public web app where every visitor gets a private
// session of their own. Each session starts with one example map, keeps its maps and
// API key in server memory only, and is deleted after SESSION_IDLE_MIN of inactivity,
// when the visitor ends it, or when the server restarts. Visitors never see each
// other's sessions, and the server owner's keys are never used.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStore } from './lib/store.mjs';
import { PROVIDERS, listModels } from './lib/providers.mjs';
import { explore } from './lib/crawl.mjs';
import { normalizeURL } from './lib/extract.mjs';
import { findPdftotext } from './lib/pdf.mjs';
import { toMarkdown, toJSON } from './lib/export.mjs';
import { synthesizeMap, askMap } from './lib/synthesis.mjs';
import { spawn } from 'node:child_process';

const APP_DIR = path.dirname(fileURLToPath(import.meta.url));
const VERSION = '2.2.0';

const SESSION_IDLE_MIN = 120;
const MAX_SESSIONS = 400;          // oldest idle session is dropped past this
const MAX_MAPS_PER_SESSION = 12;
const MAX_ACTIVE_JOBS = 4;         // explorations + syntheses running at once, server-wide
const EXAMPLE_MAP = '0bbac611-3494-41d1-9192-cb0c0336bf06'; // a demo map whose sources are openly licensed

export function createServer({ port = 4321, dataDir = path.join(APP_DIR, 'data'), hosted = false, example = EXAMPLE_MAP } = {}) {
  // ---- sessions. Local mode has exactly one, backed by ./data.
  const local = hosted ? null : { store: createStore(dataDir), run: null, mapJob: null };
  const sessions = new Map(); // sid -> { store, run, mapJob, last }
  let seed = [];
  if (hosted) {
    try { seed = [readFileSync(path.join(APP_DIR, 'docs', 'maps', example + '.json'), 'utf8')]; } catch { seed = []; }
  }
  const newSession = () => ({ store: createStore(null, { memory: true, seed, maxMaps: MAX_MAPS_PER_SESSION }), run: null, mapJob: null, last: Date.now() });
  const cookieOf = req => (String(req.headers.cookie || '').match(/(?:^|;\s*)tl_sid=([a-f0-9]{48})(?:;|$)/) || [])[1];
  function sessionFor(req, res) {
    if (!hosted) return local;
    let sid = cookieOf(req), sess = sid && sessions.get(sid);
    if (!sess) {
      if (sessions.size >= MAX_SESSIONS) {
        const idle = [...sessions].filter(([, v]) => !v.run && !v.mapJob).sort((a, b) => a[1].last - b[1].last)[0];
        if (!idle) throw Object.assign(Error('Threadline is full right now. Try again in a few minutes.'), { status: 503 });
        sessions.delete(idle[0]);
      }
      sid = randomBytes(24).toString('hex'); sess = newSession(); sessions.set(sid, sess);
      const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
      res.setHeader('Set-Cookie', `tl_sid=${sid}; Path=/; HttpOnly; SameSite=Lax${secure}`);
    }
    sess.last = Date.now(); sess.sid = sid;
    return sess;
  }
  if (hosted) {
    setInterval(() => {
      const cutoff = Date.now() - SESSION_IDLE_MIN * 60_000;
      for (const [sid, v] of sessions) if (v.last < cutoff && !v.run && !v.mapJob) sessions.delete(sid);
    }, 60_000).unref();
  }
  let activeJobs = 0;
  const busy = () => hosted && activeJobs >= MAX_ACTIVE_JOBS;

  const allowedHosts = () => [`127.0.0.1:${port}`, `localhost:${port}`];
  const STATIC = { '/': 'index.html', '/index.html': 'index.html', '/app.js': 'app.js', '/graph.js': 'graph.js', '/app.css': 'app.css', '/favicon.svg': 'favicon.svg' };
  const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };

  const json = (res, status, data) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(data)); };

  async function readBody(req, limit) {
    const chunks = []; let size = 0;
    for await (const c of req) { size += c.length; if (size > limit) throw Object.assign(Error('That upload is too large.'), { status: 413 }); chunks.push(c); }
    const text = Buffer.concat(chunks).toString('utf8');
    try { return text ? JSON.parse(text) : {}; } catch { throw Object.assign(Error('Invalid JSON.'), { status: 400 }); }
  }

  async function resolveProvider(store, overrides = {}) {
    const s = await store.settings();
    const provider = PROVIDERS[overrides.provider] ? overrides.provider : s.provider;
    const model = (overrides.model || s.models[provider] || PROVIDERS[provider].defaultModel || '').trim();
    const key = store.keyFor(s, provider);
    return { s, provider, model, key };
  }

  async function handleExplore(req, res, sess) {
    const { store } = sess;
    const body = await readBody(req, hosted ? 22_000_000 : 40_000_000);
    if (sess.run) return json(res, 409, { error: 'An exploration is already running. Stop it first.' });
    if (busy()) return json(res, 503, { error: 'Threadline is busy with other people\'s maps. Try again in a minute.' });
    const { s, provider, model, key } = await resolveProvider(store, body);
    if (PROVIDERS[provider].needsKey && !key && !(provider === 'openai' && !/api\.openai\.com/.test(s.openaiBaseUrl))) {
      return json(res, 400, { error: `Add your ${PROVIDERS[provider].label} API key in Settings, or switch provider.`, needsSettings: true });
    }
    if (!model) return json(res, 400, { error: `Choose a ${PROVIDERS[provider].label} model in Settings.`, needsSettings: true });

    let base = null;
    if (body.mapId) {
      if (!/^[\w-]{6,64}$/.test(String(body.mapId))) return json(res, 400, { error: 'Invalid map id.' });
      base = await store.getMap(body.mapId);
      if (!base) return json(res, 404, { error: 'Map not found.' });
      if (!base.nodes?.some(n => !n.parent)) return json(res, 400, { error: 'This map has no starting source to add to.' });
    }
    let input;
    if (body.type === 'text') {
      const text = String(body.text || '');
      if (text.trim().length < 200) return json(res, 400, { error: 'Paste at least a few paragraphs of text (200+ characters).' });
      input = { type: 'text', text: text.slice(0, 400_000), title: String(body.title || '').slice(0, 200) };
    } else if (body.type === 'pdf') {
      const data = Buffer.from(String(body.data || ''), 'base64');
      if (data.length < 100) return json(res, 400, { error: 'Choose a PDF file first.' });
      if (data.length > (hosted ? 15_000_000 : 28_000_000)) return json(res, 413, { error: `PDFs up to ${hosted ? 15 : 28} MB are supported.` });
      input = { type: 'pdf', data, name: String(body.name || 'document.pdf').slice(0, 200) };
    } else {
      try { input = { type: 'url', url: normalizeURL(body.url) }; } catch (e) { return json(res, 400, { error: e.message }); }
    }
    const int = (v, lo, hi, d) => (Number.isInteger(+v) && +v >= lo && +v <= hi ? +v : d);
    const opts = {
      provider, model, key, providerLabel: PROVIDERS[provider].label, appVersion: VERSION,
      cfg: { openaiBaseUrl: s.openaiBaseUrl, ollamaHost: s.ollamaHost, ollamaContext: s.ollamaContext },
      // Adding a source: it sits one level below the start, and may follow
      // up to two levels of its own links.
      depth: base ? 1 + int(body.follow, 0, 2, 0) : int(body.depth, 0, 3, s.depth),
      perPage: int(body.perPage, 1, 6, s.perPage),
      maxPages: base ? base.nodes.length + 1 + int(body.follow, 0, 2, 0) * int(body.perPage, 1, 6, s.perPage) * 4 : int(body.maxPages, 1, hosted ? 31 : 60, s.maxPages),
      linkMode: body.linkMode === 'fast' || body.linkMode === 'smart' ? body.linkMode : s.linkMode,
      concurrency: provider === 'ollama' ? 1 : 4
    };

    if (!base && hosted && (await store.listMaps()).length >= MAX_MAPS_PER_SESSION) {
      return json(res, 409, { error: `This session holds up to ${MAX_MAPS_PER_SESSION} maps. Delete one to make room.` });
    }
    const controller = new AbortController();
    const run = sess.run = { controller };
    activeJobs++;
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    const emit = (type, data = {}) => { if (!res.writableEnded) res.write(JSON.stringify({ type, ...data }) + '\n'); };
    res.on('close', () => { if (!res.writableFinished) controller.abort(Error('Stopped.')); });
    const beat = setInterval(() => emit('ping'), 10000);
    try {
      const map = await explore({ input, opts, emit, save: m => store.saveMap(m), signal: controller.signal, base });
      run.id = map.id;
    } catch (e) {
      emit('fatal', { error: e.message });
    } finally {
      clearInterval(beat);
      sess.run = null; activeJobs--;
      res.end();
    }
  }

  // Map-level AI work (synthesis, questions). One at a time, and never while
  // an exploration is running, so a local model is not asked to do two jobs.
  async function handleMapAI(req, res, id, what, sess) {
    const { store } = sess;
    const body = await readBody(req, 20000);
    if (sess.run) return json(res, 409, { error: 'Wait for the exploration to finish first.' });
    if (sess.mapJob) return json(res, 409, { error: 'Threadline is already working on a request. Try again in a moment.' });
    if (busy()) return json(res, 503, { error: 'Threadline is busy with other people\'s maps. Try again in a minute.' });
    const map = await store.getMap(id);
    if (!map) return json(res, 404, { error: 'Map not found.' });
    const { s, provider, model, key } = await resolveProvider(store, body);
    if (PROVIDERS[provider].needsKey && !key && !(provider === 'openai' && !/api\.openai\.com/.test(s.openaiBaseUrl))) {
      return json(res, 400, { error: `Add your ${PROVIDERS[provider].label} API key in Settings, or switch provider.`, needsSettings: true });
    }
    if (!model) return json(res, 400, { error: `Choose a ${PROVIDERS[provider].label} model in Settings.`, needsSettings: true });
    const controller = new AbortController();
    res.on('close', () => { if (!res.writableFinished) controller.abort(Error('Stopped.')); });
    sess.mapJob = controller; activeJobs++;
    try {
      const ctx = { provider, model, key, signal: controller.signal, cfg: { openaiBaseUrl: s.openaiBaseUrl, ollamaHost: s.ollamaHost, ollamaContext: s.ollamaContext } };
      const result = what === 'synthesize' ? await synthesizeMap(map, ctx) : await askMap(map, body.question, ctx);
      const fresh = (await store.getMap(id)) || map;
      fresh.usage = fresh.usage || { input: 0, output: 0 };
      fresh.usage.input += result.usage.input; fresh.usage.output += result.usage.output;
      result.appVersion = VERSION;
      if (what === 'synthesize') fresh.synthesis = result;
      else fresh.qa = [...(Array.isArray(fresh.qa) ? fresh.qa : []), result].slice(-30);
      fresh.updatedAt = new Date().toISOString();
      await store.saveMap(fresh);
      return json(res, 200, { result, usage: fresh.usage });
    } finally { sess.mapJob = null; activeJobs--; }
  }

  const server = http.createServer(async (req, res) => {
    const origin = `http://127.0.0.1:${port}`;
    if (hosted) {
      // Same-origin only: the page's own host, over http or https.
      const host = String(req.headers.host || '');
      if (req.headers.origin && ![`https://${host}`, `http://${host}`].includes(req.headers.origin)) return json(res, 403, { error: 'Cross-site requests are blocked.' });
    } else {
      if (!allowedHosts().includes(req.headers.host)) return json(res, 403, { error: 'Threadline only answers on this computer.' });
      if (req.headers.origin && ![origin, `http://localhost:${port}`].includes(req.headers.origin)) return json(res, 403, { error: 'Cross-site requests are blocked.' });
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    const url = new URL(req.url, origin);
    const p = url.pathname;
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD' && !String(req.headers['content-type'] || '').startsWith('application/json') && p.startsWith('/api/') && req.method !== 'DELETE') {
        return json(res, 415, { error: 'JSON required.' });
      }
      if (p === '/api/health' && req.method === 'GET') {
        return json(res, 200, { app: 'threadline', version: VERSION, running: !!local?.run, hosted, sessionIdleMin: hosted ? SESSION_IDLE_MIN : null, pdftotext: !!findPdftotext() });
      }
      if (req.method === 'GET' && STATIC[p]) {
        if (hosted && p !== '/' && p !== '/index.html') { /* assets need no session */ } else sessionFor(req, res);
        const file = STATIC[p];
        const body = await readFile(path.join(APP_DIR, 'public', file));
        res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)], 'Cache-Control': 'no-cache' });
        return res.end(body);
      }
      const sess = sessionFor(req, res);
      const { store } = sess;
      if (hosted && p === '/api/session' && req.method === 'DELETE') {
        sess.run?.controller.abort(Error('Session ended.')); sess.mapJob?.abort(Error('Session ended.'));
        sessions.delete(sess.sid);
        res.setHeader('Set-Cookie', 'tl_sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
        return json(res, 200, { ok: true });
      }
      if (p === '/api/settings' && req.method === 'GET') return json(res, 200, { ...(await store.publicSettings()), providers: PROVIDERS });
      if (p === '/api/settings' && req.method === 'PUT') {
        const updated = await store.updateSettings(await readBody(req, 64_000));
        return json(res, 200, { ...updated, providers: PROVIDERS });
      }
      if (p === '/api/models' && req.method === 'POST') {
        const body = await readBody(req, 16_000);
        const { s, provider, key } = await resolveProvider(store, body);
        if (PROVIDERS[provider].needsKey && !key && provider === 'claude') return json(res, 400, { error: 'Add your Claude API key first.' });
        if (hosted && provider === 'ollama') return json(res, 400, { error: 'Ollama runs on your own computer, so it is not available online.' });
        if (hosted && provider === 'openai' && !key) return json(res, 400, { error: 'Add your OpenAI API key first.' });
        const models = await listModels({ provider, key, cfg: s, signal: AbortSignal.timeout(20000) });
        return json(res, 200, { provider, models });
      }
      if (p === '/api/explore' && req.method === 'POST') return await handleExplore(req, res, sess);
      if (p === '/api/shutdown' && req.method === 'POST' && !hosted) {
        // Used by the launcher to swap an old running copy for updated code.
        if (sess.run) return json(res, 409, { error: 'An exploration is running.' });
        json(res, 200, { ok: true });
        setTimeout(() => process.exit(0), 150);
        return;
      }
      if (p === '/api/stop' && req.method === 'POST') { sess.run?.controller.abort(Error('Stopped.')); return json(res, 200, { ok: true }); }
      if (p === '/api/maps' && req.method === 'GET') return json(res, 200, { maps: await store.listMaps() });
      const ai = p.match(/^\/api\/maps\/([\w-]{6,64})\/(synthesize|ask)$/);
      if (ai && req.method === 'POST') return await handleMapAI(req, res, ai[1], ai[2], sess);
      const qa = p.match(/^\/api\/maps\/([\w-]{6,64})\/qa$/);
      if (qa && req.method === 'DELETE') {
        const map = await store.getMap(qa[1]);
        if (!map) return json(res, 404, { error: 'Map not found.' });
        map.qa = []; await store.saveMap(map); return json(res, 200, { ok: true });
      }
      const m = p.match(/^\/api\/maps\/([\w-]{6,64})(?:\/(export\.md|export\.json))?$/);
      if (m) {
        const [, id, exp] = m;
        if (req.method === 'GET') {
          const map = await store.getMap(id);
          if (!map) return json(res, 404, { error: 'Map not found.' });
          if (!exp) return json(res, 200, map);
          const safe = (map.title || 'threadline').replace(/[^\w\- ]+/g, '').trim().slice(0, 60) || 'threadline';
          if (exp === 'export.md') {
            res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8', 'Content-Disposition': `attachment; filename="${safe}.md"` });
            return res.end(toMarkdown(map));
          }
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': `attachment; filename="${safe}.json"` });
          return res.end(JSON.stringify(toJSON(map), null, 2));
        }
        if (req.method === 'DELETE' && !exp) { await store.deleteMap(id); return json(res, 200, { ok: true }); }
        if (req.method === 'PATCH' && !exp) { const b = await readBody(req, 8000); return json(res, 200, await store.renameMap(id, b.title)); }
      }
      return json(res, 404, { error: 'Not found.' });
    } catch (e) {
      if (!res.headersSent) json(res, e.status || 400, { error: e.message });
      else res.end();
    }
  });
  return { server, store: local?.store, sessions, listen: () => new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, hosted ? '0.0.0.0' : '127.0.0.1', () => resolve(server)); }) };
}

function openBrowser(url) {
  const [cmd, args] = process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try { spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true }).unref(); } catch {}
}

// Start when run directly: `node server.mjs`
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [major] = process.versions.node.split('.').map(Number);
  if (major < 22) { console.error(`Threadline needs Node.js 22 or newer (you have ${process.version}). Get it from https://nodejs.org`); process.exit(1); }
  const port = Number(process.env.PORT || 4321);
  const url = `http://127.0.0.1:${port}/`;
  if (process.env.THREADLINE_HOSTED === '1') {
    createServer({ port, hosted: true }).listen().then(() => console.log(`Threadline v${VERSION} (hosted, private sessions) on port ${port}`), e => { console.error(e.message); process.exit(1); });
  } else {
  const { listen } = createServer({ port, dataDir: process.env.THREADLINE_DATA || undefined });
  listen().then(() => {
    console.log(`Threadline v${VERSION} is running at ${url}`);
    console.log(`PDF reader: ${findPdftotext() || 'built-in (install Poppler for the best PDF results)'}`);
    console.log('Keep this window open while you use Threadline. Press Ctrl+C to stop.');
    if (process.env.THREADLINE_OPEN === '1') openBrowser(url);
  }, async e => {
    if (e.code === 'EADDRINUSE') {
      // An older copy is running: ask it to close so this (possibly updated)
      // code takes over, unless it is in the middle of an exploration.
      const health = await fetch(url + 'api/health').then(r => r.json()).catch(() => null);
      if (health?.app === 'threadline') {
        const bye = await fetch(url + 'api/shutdown', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).catch(() => null);
        if (bye?.ok) {
          console.log(`Replacing the running Threadline (v${health.version}) with v${VERSION}…`);
          await new Promise(r => setTimeout(r, 800));
          return listen().then(() => {
            console.log(`Threadline v${VERSION} is running at ${url}`);
            console.log('Keep this window open while you use Threadline. Press Ctrl+C to stop.');
            if (process.env.THREADLINE_OPEN === '1') openBrowser(url);
          }, err => { console.error(err.message); process.exit(1); });
        }
        console.log(`Threadline is already running at ${url}${bye?.status === 409 ? ' (an exploration is in progress, so it was left running)' : ''}.`);
        if (process.env.THREADLINE_OPEN === '1') openBrowser(url);
        process.exit(0);
      }
      console.error(`Port ${port} is used by another program. Set PORT to a different number (for example: set PORT=4322) and start again.`);
    } else console.error(e.message);
    process.exit(1);
  });
  }
}
