// Threadline local server. Node 22+, no dependencies.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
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
const VERSION = '2.1.2';

export function createServer({ port = 4321, dataDir = path.join(APP_DIR, 'data') } = {}) {
  const store = createStore(dataDir);
  let run = null; // { controller, id }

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

  async function resolveProvider(overrides = {}) {
    const s = await store.settings();
    const provider = PROVIDERS[overrides.provider] ? overrides.provider : s.provider;
    const model = (overrides.model || s.models[provider] || PROVIDERS[provider].defaultModel || '').trim();
    const key = store.keyFor(s, provider);
    return { s, provider, model, key };
  }

  async function handleExplore(req, res) {
    const body = await readBody(req, 40_000_000);
    if (run) return json(res, 409, { error: 'An exploration is already running. Stop it first.' });
    const { s, provider, model, key } = await resolveProvider(body);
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
      if (data.length > 28_000_000) return json(res, 413, { error: 'PDFs up to 28 MB are supported.' });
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
      maxPages: base ? base.nodes.length + 1 + int(body.follow, 0, 2, 0) * int(body.perPage, 1, 6, s.perPage) * 4 : int(body.maxPages, 1, 60, s.maxPages),
      linkMode: body.linkMode === 'fast' || body.linkMode === 'smart' ? body.linkMode : s.linkMode,
      concurrency: provider === 'ollama' ? 1 : 4
    };

    const controller = new AbortController();
    run = { controller };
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
      run = null;
      res.end();
    }
  }

  // Map-level AI work (synthesis, questions). One at a time, and never while
  // an exploration is running, so a local model is not asked to do two jobs.
  let mapJob = null;
  async function handleMapAI(req, res, id, what) {
    const body = await readBody(req, 20000);
    if (run) return json(res, 409, { error: 'Wait for the exploration to finish first.' });
    if (mapJob) return json(res, 409, { error: 'Threadline is already working on a request. Try again in a moment.' });
    const map = await store.getMap(id);
    if (!map) return json(res, 404, { error: 'Map not found.' });
    const { s, provider, model, key } = await resolveProvider(body);
    if (PROVIDERS[provider].needsKey && !key && !(provider === 'openai' && !/api\.openai\.com/.test(s.openaiBaseUrl))) {
      return json(res, 400, { error: `Add your ${PROVIDERS[provider].label} API key in Settings, or switch provider.`, needsSettings: true });
    }
    if (!model) return json(res, 400, { error: `Choose a ${PROVIDERS[provider].label} model in Settings.`, needsSettings: true });
    const controller = new AbortController();
    res.on('close', () => { if (!res.writableFinished) controller.abort(Error('Stopped.')); });
    mapJob = controller;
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
    } finally { mapJob = null; }
  }

  const server = http.createServer(async (req, res) => {
    const origin = `http://127.0.0.1:${port}`;
    if (!allowedHosts().includes(req.headers.host)) return json(res, 403, { error: 'Threadline only answers on this computer.' });
    if (req.headers.origin && ![origin, `http://localhost:${port}`].includes(req.headers.origin)) return json(res, 403, { error: 'Cross-site requests are blocked.' });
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
        return json(res, 200, { app: 'threadline', version: VERSION, running: !!run, pdftotext: !!findPdftotext() });
      }
      if (p === '/api/settings' && req.method === 'GET') return json(res, 200, { ...(await store.publicSettings()), providers: PROVIDERS });
      if (p === '/api/settings' && req.method === 'PUT') {
        const updated = await store.updateSettings(await readBody(req, 64_000));
        return json(res, 200, { ...updated, providers: PROVIDERS });
      }
      if (p === '/api/models' && req.method === 'POST') {
        const body = await readBody(req, 16_000);
        const { s, provider, key } = await resolveProvider(body);
        if (PROVIDERS[provider].needsKey && !key && provider === 'claude') return json(res, 400, { error: 'Add your Claude API key first.' });
        const models = await listModels({ provider, key, cfg: s, signal: AbortSignal.timeout(20000) });
        return json(res, 200, { provider, models });
      }
      if (p === '/api/explore' && req.method === 'POST') return await handleExplore(req, res);
      if (p === '/api/shutdown' && req.method === 'POST') {
        // Used by the launcher to swap an old running copy for updated code.
        if (run) return json(res, 409, { error: 'An exploration is running.' });
        json(res, 200, { ok: true });
        setTimeout(() => process.exit(0), 150);
        return;
      }
      if (p === '/api/stop' && req.method === 'POST') { run?.controller.abort(Error('Stopped.')); return json(res, 200, { ok: true }); }
      if (p === '/api/maps' && req.method === 'GET') return json(res, 200, { maps: await store.listMaps() });
      const ai = p.match(/^\/api\/maps\/([\w-]{6,64})\/(synthesize|ask)$/);
      if (ai && req.method === 'POST') return await handleMapAI(req, res, ai[1], ai[2]);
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
      if (req.method === 'GET' && STATIC[p]) {
        const file = STATIC[p];
        const body = await readFile(path.join(APP_DIR, 'public', file));
        res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)], 'Cache-Control': 'no-cache' });
        return res.end(body);
      }
      return json(res, 404, { error: 'Not found.' });
    } catch (e) {
      if (!res.headersSent) json(res, e.status || 400, { error: e.message });
      else res.end();
    }
  });
  return { server, store, listen: () => new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', () => resolve(server)); }) };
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
