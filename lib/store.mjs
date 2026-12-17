// Storage for settings and saved maps.
//
// On your own computer: JSON files under ./data.
// Hosted (memory: true): one store per visitor session, held only in server
// memory. Nothing is written to disk, the server owner's environment keys are
// never used, and only Claude and OpenAI at their official addresses are allowed.
import { mkdir, readFile, writeFile, rename, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { PROVIDERS } from './providers.mjs';

export function createStore(dir, { memory = false, seed = [], maxMaps = Infinity } = {}) {
  const hosted = memory;
  dir = memory ? 'session' : dir;
  const mapsDir = path.join(dir, 'maps');
  const settingsFile = path.join(dir, 'settings.json');
  // memory mode: file path -> JSON text. Seed maps share one string, so they cost nothing until changed.
  const mem = memory ? new Map(seed.map(text => [path.join(mapsDir, JSON.parse(text).id + '.json'), text])) : null;
  const ready = memory ? Promise.resolve() : mkdir(mapsDir, { recursive: true });

  async function writeJSON(file, data) {
    if (mem) {
      if (file !== settingsFile && !mem.has(file) && [...mem.keys()].filter(k => k !== settingsFile).length >= maxMaps) {
        throw Object.assign(Error(`This session holds up to ${maxMaps} maps. Delete one to make room.`), { status: 409 });
      }
      mem.set(file, JSON.stringify(data)); return;
    }
    await ready;
    const tmp = file + '.' + randomUUID().slice(0, 8) + '.tmp';
    await writeFile(tmp, JSON.stringify(data));
    await rename(tmp, file);
  }
  async function readJSON(file, fallback) {
    try { return JSON.parse(mem ? mem.get(file) : await readFile(file, 'utf8')); } catch { return fallback; }
  }
  async function listFiles() {
    if (mem) return [...mem.keys()].filter(k => path.dirname(k) === mapsDir).map(k => path.basename(k));
    await ready; return readdir(mapsDir);
  }

  const DEFAULTS = {
    provider: 'claude',
    models: { claude: PROVIDERS.claude.defaultModel, openai: PROVIDERS.openai.defaultModel, ollama: '' },
    keys: { claude: '', openai: '' },
    openaiBaseUrl: 'https://api.openai.com/v1',
    ollamaHost: 'http://127.0.0.1:11434',
    ollamaContext: 16384,
    linkMode: 'smart',
    depth: 2,
    perPage: 4,
    maxPages: 31
  };

  async function settings() {
    const s = await readJSON(settingsFile, {});
    return {
      ...DEFAULTS, ...s,
      models: { ...DEFAULTS.models, ...(s.models || {}) },
      keys: { ...DEFAULTS.keys, ...(s.keys || {}) }
    };
  }

  // The browser only ever sees whether a key exists, never the key itself.
  // Hosted sessions never fall back to the server's environment keys.
  const envKey = provider => (!hosted && PROVIDERS[provider]?.env && process.env[PROVIDERS[provider].env]) || '';
  function keyInfo(s, provider) {
    const env = envKey(provider);
    const k = s.keys[provider] || env || '';
    return { set: !!k, source: s.keys[provider] ? 'settings' : env ? 'environment' : null, hint: k ? '…' + k.slice(-4) : '' };
  }
  function keyFor(s, provider) {
    return s.keys[provider] || envKey(provider);
  }
  async function publicSettings() {
    const s = await settings();
    const { keys, ...rest } = s;
    return { ...rest, keys: Object.fromEntries(['claude', 'openai'].map(p => [p, keyInfo(s, p)])) };
  }

  async function updateSettings(patch) {
    const s = await settings();
    const next = { ...s };
    if (patch.provider && PROVIDERS[patch.provider] && !(hosted && patch.provider === 'ollama')) next.provider = patch.provider;
    if (patch.models && typeof patch.models === 'object') {
      for (const p of Object.keys(PROVIDERS)) if (typeof patch.models[p] === 'string') next.models[p] = patch.models[p].trim().slice(0, 200);
    }
    if (patch.keys && typeof patch.keys === 'object') {
      for (const p of ['claude', 'openai']) {
        if (patch.keys[p] === null) next.keys[p] = '';
        else if (typeof patch.keys[p] === 'string' && patch.keys[p].trim()) next.keys[p] = patch.keys[p].trim().slice(0, 500);
      }
    }
    if (typeof patch.openaiBaseUrl === 'string' && !hosted) {
      const u = patch.openaiBaseUrl.trim() || DEFAULTS.openaiBaseUrl;
      if (!/^https?:\/\//i.test(u)) throw Error('The OpenAI base URL must start with http:// or https://');
      next.openaiBaseUrl = u;
    }
    if (typeof patch.ollamaHost === 'string' && !hosted) {
      const u = patch.ollamaHost.trim() || DEFAULTS.ollamaHost;
      if (!/^https?:\/\//i.test(u)) throw Error('The Ollama address must start with http:// or https://');
      next.ollamaHost = u;
    }
    const int = (v, lo, hi, d) => (Number.isInteger(+v) && +v >= lo && +v <= hi ? +v : d);
    if ('ollamaContext' in patch) next.ollamaContext = int(patch.ollamaContext, 2048, 262144, s.ollamaContext);
    if (patch.linkMode === 'smart' || patch.linkMode === 'fast') next.linkMode = patch.linkMode;
    if ('depth' in patch) next.depth = int(patch.depth, 0, 3, s.depth);
    if ('perPage' in patch) next.perPage = int(patch.perPage, 1, 6, s.perPage);
    if ('maxPages' in patch) next.maxPages = int(patch.maxPages, 1, hosted ? 31 : 60, s.maxPages);
    await writeJSON(settingsFile, next);
    return publicSettings();
  }

  const mapFile = id => {
    if (!/^[\w-]{6,64}$/.test(id)) throw Error('Invalid map id.');
    return path.join(mapsDir, id + '.json');
  };

  async function listMaps() {
    const files = (await listFiles()).filter(f => f.endsWith('.json'));
    const out = [];
    for (const f of files) {
      const m = await readJSON(path.join(mapsDir, f), null);
      if (!m) continue;
      out.push({
        id: m.id, title: m.title, createdAt: m.createdAt, updatedAt: m.updatedAt, status: m.status,
        provider: m.provider, model: m.model, rootKind: m.nodes?.[0]?.kind || 'web',
        pages: m.nodes?.filter(n => n.status === 'done').length || 0,
        insights: m.nodes?.reduce((a, n) => a + (n.insights?.length || 0), 0) || 0
      });
    }
    return out.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  }

  return {
    dir, settings, publicSettings, updateSettings, keyFor,
    listMaps,
    getMap: id => readJSON(mapFile(id), null),
    saveMap: m => writeJSON(mapFile(m.id), m),
    deleteMap: async id => { if (mem) mem.delete(mapFile(id)); else await rm(mapFile(id), { force: true }); },
    renameMap: async (id, title) => {
      const m = await readJSON(mapFile(id), null);
      if (!m) throw Error('Map not found.');
      m.title = String(title).trim().slice(0, 160) || m.title;
      m.updatedAt = new Date().toISOString();
      await writeJSON(mapFile(id), m);
      return m;
    },
    exists: async id => { if (mem) return mem.has(mapFile(id)); try { await stat(mapFile(id)); return true; } catch { return false; } },
    hosted
  };
}
