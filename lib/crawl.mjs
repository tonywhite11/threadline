// The exploration engine: reads the starting source, follows the best links
// breadth-first, analyzes each page, and streams every change as an event.
import { randomUUID } from 'node:crypto';
import { safeFetch, decodeBody } from './net.mjs';
import { extractArticle, textToArticle, normalizeURL } from './extract.mjs';
import { pdfToArticle } from './pdf.mjs';
import { youtubeId, youtubeToArticle } from './youtube.mjs';
import { analyzeArticle } from './analyze.mjs';

// Wayback Machine pages wrap the archived copy in a toolbar frame; the "id_"
// form returns the original bytes (HTML or PDF) instead.
export function rawWayback(url) {
  const m = url.match(/^https?:\/\/web\.archive\.org\/web\/(\d{4,14})[a-z_]*\/(.+)$/i);
  return m ? `https://web.archive.org/web/${m[1]}id_/${m[2]}` : url;
}
const doiOf = url => { const m = decodeURIComponent(url).match(/doi\.org\/(10\.\d{4,9}\/[^\s?#]+)/i); return m ? m[1] : null; };

async function loadOne(url, signal) {
  if (youtubeId(url)) return youtubeToArticle(url, { signal });
  const page = await safeFetch(rawWayback(url), { signal });
  const type = page.type.toLowerCase();
  if (type.includes('application/pdf') || page.body.subarray(0, 5).toString('latin1') === '%PDF-') {
    return { ...(await pdfToArticle(page.body, { url: page.url, signal })), url: page.url };
  }
  if (type.includes('text/plain') || type.includes('text/markdown')) {
    const a = textToArticle(decodeBody(page), decodeURIComponent(new URL(page.url).pathname.split('/').pop() || page.url));
    return { ...a, kind: 'web', url: page.url };
  }
  if (!/html|xml/.test(type) && type) throw Error(`This link is not a readable page (${type.split(';')[0]}).`);
  const finalUrl = (() => { try { return normalizeURL(page.url); } catch { return page.url; } })();
  const a = extractArticle(decodeBody(page), finalUrl);
  const bodyChars = a.paragraphs.filter(p => !p.heading).reduce((n, p) => n + p.text.length, 0);
  if (bodyChars < 120) throw Error('No readable article text was found. The page may need JavaScript, a login, or block automated readers.');
  return { ...a, url: finalUrl };
}

// Scholarly works behind publisher bot-walls: ask OpenAlex (free, no key)
// for an open-access copy, or at least the title and abstract.
async function loadViaOpenAlex(doi, signal) {
  const res = await safeFetch(`https://api.openalex.org/works/https://doi.org/${encodeURIComponent(doi)}`, { signal, accept: 'application/json' });
  const w = JSON.parse(res.body.toString('utf8'));
  const oa = w.best_oa_location?.pdf_url || w.open_access?.oa_url;
  if (oa) { try { return await loadOne(oa, signal); } catch {} }
  const inv = w.abstract_inverted_index;
  if (!inv) throw Error('Only the citation is available for this paper (no open copy or abstract).');
  const words = [];
  for (const [word, positions] of Object.entries(inv)) for (const i of positions) words[i] = word;
  const abstract = words.filter(Boolean).join(' ');
  const venue = w.primary_location?.source?.display_name;
  const meta = [venue, w.publication_year].filter(Boolean).join(', ');
  const paragraphs = [
    { id: 'p1', text: String(w.display_name || w.title || doi).normalize('NFKC'), heading: true },
    { id: 'p2', text: abstract.normalize('NFKC'), heading: false }
  ];
  if (meta) paragraphs.push({ id: 'p3', text: `Published in ${meta}. Abstract only: the full text is not openly available.`, heading: false });
  return { kind: 'web', title: w.display_name || doi, description: '', siteName: 'OpenAlex · abstract', paragraphs, links: [], truncated: false, url: `https://doi.org/${doi}` };
}

// Try the link, then the reference's other links, then an archived copy.
export async function loadSource(url, signal, alts = []) {
  const tried = [];
  const attempt = async (u, how) => {
    try { return await loadOne(u, signal); }
    catch (e) { if (signal?.aborted) throw e; tried.push(e); return null; }
  };
  let a = await attempt(url);
  if (a) return a;
  // A pasted link can pick up punctuation from the sentence around it
  // ("...wiki/Intermittent_fasting."). Try it without.
  const trimmed = url.replace(/[.,;:!?'"\u201d\u2019)\]]+$/, '');
  if (trimmed !== url && /^https?:\/\/[^/]+\/./.test(trimmed)) { a = await attempt(trimmed); if (a) return { ...a, url: trimmed }; }
  for (const alt of alts) { a = await attempt(alt); if (a) return { ...a, via: alt }; }
  const doi = doiOf(url) || alts.map(doiOf).find(Boolean);
  if (doi) {
    try { return { ...(await loadViaOpenAlex(doi, signal)), via: 'OpenAlex' }; } catch (e) { if (signal?.aborted) throw e; tried.push(e); }
  }
  if (!/web\.archive\.org/.test(url) && !youtubeId(url)) {
    try {
      const r = await safeFetch(`https://archive.org/wayback/available?url=${encodeURIComponent(url)}`, { signal, accept: 'application/json' });
      const snap = JSON.parse(r.body.toString('utf8'))?.archived_snapshots?.closest;
      if (snap?.available && snap.url) { a = await attempt(snap.url); if (a) return { ...a, via: 'Wayback Machine' }; }
    } catch (e) { if (signal?.aborted) throw e; }
  }
  throw tried[0] || Error('Could not read this source.');
}

// Sites that refuse automated readers; never offered or followed.
const KNOWN_BLOCKERS = /(^|\.)(congress\.gov|facebook\.com|instagram\.com|x\.com|twitter\.com|linkedin\.com|tiktok\.com)$/i;
const hostOf = u => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };

// Links to follow when the AI picked none: cited sources first, then links
// from the body text, skipping sites that block readers.
export function fallbackLinks(candidates, blockedHosts = new Set(), count = 3) {
  const ok = candidates.filter(l => { const h = hostOf(l.url); return h && !KNOWN_BLOCKERS.test(h) && !blockedHosts.has(h); });
  return [...ok.filter(l => l.cited), ...ok.filter(l => !l.cited && l.inText), ...ok.filter(l => !l.cited && !l.inText)].slice(0, count);
}

/**
 * @param {object} o
 * @param {{type:'url'|'text'|'pdf', url?:string, text?:string, title?:string, data?:Buffer, name?:string}} o.input
 * @param {{provider:string, model:string, key:string, cfg:object, depth:number, perPage:number, maxPages:number, linkMode:'smart'|'fast', concurrency:number}} o.opts
 * @param {(type:string, data:object)=>void} o.emit
 * @param {(map:object)=>Promise<void>} o.save
 */
export async function explore({ input, opts, emit, save, signal, base = null }) {
  const now = () => new Date().toISOString();
  // base: an existing map to add a source to. The new source hangs off the
  // starting source and is read in light of the map's topic.
  const map = base || {
    id: randomUUID(), title: 'New map', createdAt: now(), updatedAt: now(), status: 'running',
    provider: opts.provider, model: opts.model, depth: opts.depth, perPage: opts.perPage, linkMode: opts.linkMode,
    usage: { input: 0, output: 0 }, nodes: [], edges: [], log: [], appVersion: opts.appVersion || undefined
  };
  const seen = new Map(); // normalized url -> node id
  const blockedHosts = new Set(); // hosts that refused us during this map
  const queue = [];
  let active = 0, counter = 0;
  if (base) {
    map.status = 'running';
    map.log = Array.isArray(map.log) ? map.log : [];
    map.usage = map.usage || { input: 0, output: 0 };
    for (const n of map.nodes) {
      const k = Number(String(n.id).slice(1)); if (k > counter) counter = k;
      if (n.url) { try { seen.set(normalizeURL(n.url), n.id); } catch {} }
    }
    const root = map.nodes.find(n => !n.parent);
    if (!map.focus && root?.title) map.focus = `${root.title}${root.summary ? ' — ' + root.summary : ''}`.slice(0, 600);
  }
  let saveTimer = null;
  const persist = (soon = false) => {
    map.updatedAt = now();
    if (soon) { clearTimeout(saveTimer); saveTimer = null; return save(map).catch(() => {}); }
    if (!saveTimer) saveTimer = setTimeout(() => { saveTimer = null; save(map).catch(() => {}); }, 1500);
  };
  const log = (message, level = 'info', nodeId) => {
    const entry = { message, level, nodeId, at: now() };
    map.log.push(entry); if (map.log.length > 300) map.log.shift();
    emit('log', entry);
  };
  const patch = (node, fields) => { Object.assign(node, fields); emit('node', { id: node.id, ...fields }); persist(); };

  function addNode({ url, parent = null, depth = 0, label = '', preloaded = null, alts = [], added = false }) {
    if (map.nodes.length >= opts.maxPages) return null;
    let key = url;
    if (url) { try { key = normalizeURL(url); } catch { return null; } }
    if (key && seen.has(key) && added) { log('That source is already on this map.', 'warn'); return null; }
    if (key && seen.has(key)) {
      // Already on the map: record the cross-link so the graph shows it.
      const target = seen.get(key);
      if (parent && target !== parent && !map.edges.some(e => e.from === parent && e.to === target)) {
        const edge = { from: parent, to: target, cross: true };
        map.edges.push(edge); emit('edge', edge);
      }
      return null;
    }
    const node = { id: 'n' + (++counter), url: key || null, parent, depth, label, alts: alts.slice(0, 4), status: 'queued', insights: [], kind: preloaded?.kind || (key && youtubeId(key) ? 'youtube' : 'web'), ...(added ? { added: true } : {}) };
    if (key) seen.set(key, node.id);
    map.nodes.push(node);
    if (parent) { const edge = { from: parent, to: node.id, ...(added ? { added: true } : {}) }; map.edges.push(edge); emit('edge', edge); }
    emit('node', { ...node });
    queue.push({ node, preloaded });
    pump();
    return node;
  }

  let finish;
  const finished = new Promise(r => (finish = r));
  function pump() {
    if (signal.aborted) { if (!active) finish(); return; }
    while (active < opts.concurrency && queue.length) {
      const job = queue.shift();
      active++;
      work(job).finally(() => { active--; if (!queue.length && !active) finish(); else pump(); });
    }
    if (!queue.length && !active) finish();
  }

  function enqueueChildren(node, links) {
    if (node.depth >= opts.depth) return;
    let added = 0;
    for (const l of links) {
      if (added >= opts.perPage || map.nodes.length >= opts.maxPages) break;
      if (addNode({ url: l.url, parent: node.id, depth: node.depth + 1, label: l.label, alts: l.alts || [] })) added++;
    }
    if (map.nodes.length >= opts.maxPages && !map.capped) { map.capped = true; log(`Reached the ${opts.maxPages}-page limit for this map.`, 'warn'); }
  }

  function dropDuplicate(node, target) {
    map.nodes = map.nodes.filter(n => n !== node);
    map.edges = map.edges.filter(e => e.to !== node.id && e.from !== node.id);
    emit('drop', { id: node.id, into: target });
    if (node.parent && node.parent !== target && !map.edges.some(e => (e.from === node.parent && e.to === target) || (e.from === target && e.to === node.parent))) {
      const edge = { from: node.parent, to: target, cross: true };
      map.edges.push(edge); emit('edge', edge);
    }
    persist();
  }

  async function work({ node, preloaded }) {
    if (signal.aborted) return;
    try {
      let article = preloaded;
      if (!article) {
        patch(node, { status: 'reading' });
        article = await loadSource(node.url, signal, node.alts || []);
        // A different link can land on a page that is already on the map
        // (redirects, language switches). Fold it into the existing node.
        let finalKey = null;
        try { finalKey = normalizeURL(article.url || node.url); } catch {}
        const existing = finalKey && seen.get(finalKey);
        if (existing && existing !== node.id) { dropDuplicate(node, existing); return; }
        if (finalKey) seen.set(finalKey, node.id);
        if (article.via) log(`“${node.label || node.url}” was blocked or missing; read it via ${/^https?:/.test(article.via) ? new URL(article.via).hostname : article.via}.`, 'info', node.id);
      }
      const { links = [], ...rest } = article;
      patch(node, { ...rest, url: article.url || node.url, links, status: 'analyzing', message: 'Finding key insights' });
      if (node.parent === null && map.title === 'New map') { map.title = article.title; emit('map', { id: map.id, title: map.title }); }

      // Links to sources already on the map become cross-links in the graph
      // (sources that cite each other), not new nodes.
      for (const l of links) {
        let k; try { k = normalizeURL(l.url); } catch { continue; }
        const target = seen.get(k);
        if (target && target !== node.id && target !== node.parent && !map.edges.some(e => (e.from === node.id && e.to === target) || (e.from === target && e.to === node.id))) {
          const edge = { from: node.id, to: target, cross: true };
          map.edges.push(edge); emit('edge', edge);
        }
      }
      // Candidate links that are not already on the map.
      // Offer a mix: links from the body text plus cited sources (reference
      // lists), which are often the primary sources worth reading.
      const fresh = links.filter(l => { try { if (seen.has(normalizeURL(l.url))) return false; const h = hostOf(l.url); return !KNOWN_BLOCKERS.test(h) && !blockedHosts.has(h); } catch { return false; } });
      const candidates = [...fresh.filter(l => l.inText).slice(0, 22), ...fresh.filter(l => l.cited && !l.inText).slice(0, 14), ...fresh.filter(l => !l.inText && !l.cited).slice(0, 4)];
      const canFollow = node.depth < opts.depth && candidates.length > 0 && map.nodes.length < opts.maxPages;
      const smart = opts.linkMode === 'smart' && canFollow;
      if (canFollow && !smart) enqueueChildren(node, candidates);

      const result = await analyzeArticle({ ...article, url: article.url || node.url }, {
        provider: opts.provider, model: opts.model, key: opts.key, cfg: opts.cfg, signal,
        candidates: smart ? candidates : [], followCount: smart ? opts.perPage : 0,
        focus: node.parent ? map.focus : null
      });
      map.usage.input += result.usage.input; map.usage.output += result.usage.output;
      emit('usage', { ...map.usage });
      if (result.parts > 1) log(`“${truncateTitle(article.title)}” is long, so it was read in ${result.parts} parts and the best insights were kept.${result.failedParts ? ` ${result.failedParts} part${result.failedParts > 1 ? 's' : ''} could not be analyzed.` : ''}`, 'info', node.id);
      if (article.truncated || result.cut) log(`“${truncateTitle(article.title)}” is very long; only the first part was analyzed.`, 'warn', node.id);
      if (result.navigation) log(`“${truncateTitle(result.title)}” is a menu or link page with no content of its own, so it has no insights.${smart ? ' Its links were still considered.' : ''}`, 'info', node.id);
      if (result.dropped) log(`${result.dropped} insight${result.dropped > 1 ? 's' : ''} from “${truncateTitle(result.title)}” removed: quote not found in the source.`, 'warn', node.id);
      // Keep the page's own title when it has one; the model's is a fallback.
      const title = pickTitle(article, node, result);
      patch(node, { title, summary: result.summary, insights: result.insights, dropped: result.dropped || 0, proposed: result.proposed || 0, navigation: !!result.navigation, parts: result.parts || 1, status: 'done', message: '' });
      if (result.retried) log(`First answer for “${truncateTitle(result.title)}” was unusable (insights: ${result.shape}); asked the AI again.`, 'info', node.id);
      if (!result.insights.length && !result.navigation) log(result.proposed ? `No verifiable insights found in “${truncateTitle(title)}”: none of the AI's ${result.proposed} quotes matched the source.` : `The AI returned no insights for “${truncateTitle(title)}” (it may have judged the page off-topic).`, 'warn', node.id);
      if (node.parent === null) {
        map.title = title; emit('map', { id: map.id, title: map.title });
        // Everything deeper is read in light of the starting source's topic.
        map.focus = `${title}${result.summary ? ' — ' + result.summary : ''}`.slice(0, 600);
      }
      if (smart) {
        // Fall back to in-page order if the model picked nothing usable.
        let follow = result.follow;
        if (!follow.length) {
          follow = fallbackLinks(candidates, blockedHosts, opts.perPage);
          log(follow.length ? `The AI picked no links from “${truncateTitle(title)}”, so its top ${follow.length} source link${follow.length > 1 ? 's were' : ' was'} followed instead.` : `No followable links were found in “${truncateTitle(title)}”.`, 'info', node.id);
        }
        enqueueChildren(node, follow);
      }
    } catch (e) {
      if (signal.aborted) { patch(node, { status: 'stopped', message: '' }); return; }
      if (node.url && /HTTP (401|403|429)|block automated/i.test(e.message)) blockedHosts.add(hostOf(node.url));
      patch(node, { status: 'error', message: e.message });
      log(e.message, 'error', node.id);
    }
  }

  emit('map', { id: map.id, title: map.title, provider: map.provider, model: map.model, createdAt: map.createdAt });
  log(base ? `Adding a source with ${opts.providerLabel} · ${opts.model}` : `Using ${opts.providerLabel} · ${opts.model}`);
  const root = base ? map.nodes.find(n => !n.parent) : null;
  const at = root ? { parent: root.id, depth: 1, added: true } : {};
  if (input.type === 'url') {
    const n = addNode({ url: input.url, ...at });
    if (base && !n && !queue.length) { map.status = 'complete'; emit('done', { status: 'complete', ...(map.stats || {}), usage: map.usage, nothingAdded: true }); return map; }
  } else if (input.type === 'text') {
    addNode({ preloaded: { ...textToArticle(input.text, input.title || firstLine(input.text)), url: null }, ...at });
  } else if (input.type === 'pdf') {
    const article = await pdfToArticle(input.data, { name: input.name, signal });
    if (article.engine === 'built-in') log('Read the PDF with the built-in reader. Installing Poppler (pdftotext) improves complex layouts.', 'info');
    addNode({ preloaded: { ...article, url: null }, ...at });
  }
  await finished;
  clearTimeout(saveTimer);
  for (const { node } of queue.splice(0)) node.status = 'stopped';
  map.status = signal.aborted ? 'stopped' : 'complete';
  const done = map.nodes.filter(n => n.status === 'done').length;
  const failed = map.nodes.filter(n => n.status === 'error').length;
  map.stats = { done, failed, total: map.nodes.length, insights: map.nodes.reduce((a, n) => a + (n.insights?.length || 0), 0) };
  await persist(true);
  emit('done', { status: map.status, ...map.stats, usage: map.usage });
  return map;
}

// Prefer the page's own title, unless it is generic ("Read", "Wayback
// Machine", "PDF"), in which case the citation label is more useful.
const GENERIC = /^(read|home|index|untitled|article|document|pdf|download|view|full text|abstract|wayback machine|just a moment.*|access denied|attention required.*|error|404.*|page not found)$/i;
function pickTitle(article, node, result) {
  const good = t => t && t.trim().length >= 6 && !GENERIC.test(t.trim()) && !/^10\.\d{4,}\//.test(t.trim()) && !/^https?:/.test(t.trim());
  if (article.kind === 'web' || article.kind === 'youtube') {
    if (good(article.title)) return article.title;
    if (good(node.label)) return node.label.replace(/^["“]|["”]$/g, '');
    return result.title || article.title || node.label;
  }
  return good(result.title) ? result.title : (article.title || node.label);
}
const truncateTitle = t => (t.length > 50 ? t.slice(0, 49) + '…' : t);
const firstLine = t => String(t).trim().split('\n')[0].slice(0, 90) || 'Pasted text';
