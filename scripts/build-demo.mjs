// Build the read-only web demo into docs/ (served by GitHub Pages).
//
//   node scripts/build-demo.mjs
//
// The demo is the real UI reading a few saved maps from static JSON instead of
// the local server, so it needs no API key and no backend.
//
// Saved maps hold the full text of every page Threadline read. Only openly
// licensed sources keep their full text here; every other source is cut down to
// the paragraphs its insights quote, which is all the reader needs to show and
// highlight them.

import { readFile, writeFile, mkdir, rm, copyFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { toMarkdown, toJSON } from '../lib/export.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAPS = path.join(process.env.THREADLINE_DATA || path.join(ROOT, 'data'), 'maps');
const OUT = path.join(ROOT, 'docs');

/** Shown in the library in this order; the first opens on load. */
const FEATURED = [
  '0bbac611-3494-41d1-9192-cb0c0336bf06', // Geospatial Creator in Unity (22 sources, synthesis)
  '34f231bd-1403-4532-9a47-bab3c6c5c3bd', // Intermittent fasting (synthesis)
  '74e037dc-fe7e-4a0f-983b-f46872942f6b', // Red meat (synthesis)
  'e4a22d20-c7c4-4fc0-a5cf-c33a511919b0', // Attention Is All You Need (synthesis)
];

/** Hosts whose text may be republished: CC BY / CC BY-SA, or US government public domain. */
const OPEN_HOSTS = [/(^|\.)wikipedia\.org$/, /^developers\.google\.com$/, /(^|\.)nih\.gov$/];

const isOpen = url => {
  try { return OPEN_HOSTS.some(re => re.test(new URL(url).hostname)); } catch { return false; }
};

/** Paragraph ids each node must keep: those its insights or saved answers quote. */
function quotedParagraphs(map) {
  const keep = new Map(map.nodes.map(n => [n.id, new Set((n.insights || []).map(i => i.paragraphId))]));
  (function walk(v) {
    if (Array.isArray(v)) return v.forEach(walk);
    if (v && typeof v === 'object') {
      if (typeof v.node === 'string' && typeof v.paragraphId === 'string') keep.get(v.node)?.add(v.paragraphId);
      Object.values(v).forEach(walk);
    }
  })(map.qa);
  return keep;
}

function forDemo(map) {
  const keep = quotedParagraphs(map);
  const nodes = map.nodes.map(n => {
    if (!Array.isArray(n.paragraphs) || isOpen(n.url)) return n;
    const ids = keep.get(n.id);
    return { ...n, paragraphs: n.paragraphs.filter(p => ids.has(p.id)), excerpt: true };
  });
  // The activity log can carry local details (paths, provider errors); the demo does not need it.
  return { ...map, nodes, log: [] };
}

function summary(m) {
  return {
    id: m.id, title: m.title, createdAt: m.createdAt, updatedAt: m.updatedAt, status: m.status,
    provider: m.provider, model: m.model, rootKind: m.nodes?.[0]?.kind || 'web',
    pages: m.nodes?.filter(n => n.status === 'done').length || 0,
    insights: m.nodes?.reduce((a, n) => a + (n.insights?.length || 0), 0) || 0,
  };
}

await rm(OUT, { recursive: true, force: true });
await mkdir(path.join(OUT, 'maps'), { recursive: true });

for (const f of ['app.css', 'app.js', 'graph.js', 'favicon.svg']) {
  await copyFile(path.join(ROOT, 'public', f), path.join(OUT, f));
}
const html = (await readFile(path.join(ROOT, 'public', 'index.html'), 'utf8'))
  .replaceAll('href="/', 'href="').replaceAll('src="/', 'src="')
  .replace('<body>', '<body class="demo">\n  <script>window.THREADLINE_DEMO = true</script>');
await writeFile(path.join(OUT, 'index.html'), html);
await writeFile(path.join(OUT, '.nojekyll'), '');

const index = [];
for (const id of FEATURED) {
  const map = forDemo(JSON.parse(await readFile(path.join(MAPS, id + '.json'), 'utf8')));
  await writeFile(path.join(OUT, 'maps', map.id + '.json'), JSON.stringify(map));
  await writeFile(path.join(OUT, 'maps', map.id + '.export.json'), JSON.stringify(toJSON(map), null, 2));
  await writeFile(path.join(OUT, 'maps', map.id + '.export.md'), toMarkdown(map));
  index.push(summary(map));
  const cut = map.nodes.filter(n => n.excerpt).length;
  console.log(`${map.title.slice(0, 60)}: ${index.at(-1).pages} sources, ${index.at(-1).insights} insights, ${cut} trimmed to quotes`);
}
await writeFile(path.join(OUT, 'maps', 'index.json'), JSON.stringify({ maps: index }));
console.log(`Wrote ${OUT}`);
