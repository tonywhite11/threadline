import test from 'node:test';
import assert from 'node:assert/strict';
import { locateQuote, decodeEntities } from '../lib/text.mjs';
import { extractArticle, textToArticle, normalizeURL, acceptLink, refRank } from '../lib/extract.mjs';
import { rawWayback } from '../lib/crawl.mjs';
import { builtinPdfText, pdfTextToParagraphs, pdfToArticle } from '../lib/pdf.mjs';
import { isPublicIP, safeFetch } from '../lib/net.mjs';
import { verify, buildPrompt } from '../lib/analyze.mjs';
import { coerce } from '../lib/providers.mjs';
import { youtubeId, parseCaptions, captionsToParagraphs } from '../lib/youtube.mjs';
import { toMarkdown, quoteLink } from '../lib/export.mjs';
import { siteRoutes, fixture } from './helpers.mjs';

test('locateQuote matches exact, spacing, curly quotes and dashes', () => {
  const text = 'Critics say “privacy preserving” is misleading — a radar profile can reveal sleep.';
  assert.ok(locateQuote(text, 'Critics say "privacy preserving" is misleading'));
  assert.ok(locateQuote(text, 'is   misleading - a radar profile'));
  const hit = locateQuote(text, 'a radar profile can reveal sleep');
  assert.equal(text.slice(hit.start, hit.end), 'a radar profile can reveal sleep');
  assert.equal(locateQuote(text, 'radar profiles always reveal everything'), null);
  assert.equal(locateQuote(text, 'short'), null);
});

test('locateQuote accepts ordered ellipsis pieces only', () => {
  const text = 'The first part is here, then a long middle section, and the final part ends it.';
  assert.ok(locateQuote(text, 'The first part is here ... the final part ends it'));
  assert.equal(locateQuote(text, 'the final part ends it ... The first part is here'), null);
});

test('decodeEntities handles named and numeric entities', () => {
  assert.equal(decodeEntities('A &amp; B &#8212; &#x201C;x&#x201D; &nbsp;&hellip;'), 'A & B — “x”  …');
});

test('normalizeURL cleans tracking params and rejects bad schemes', () => {
  assert.equal(normalizeURL('example.com/a?utm_source=x&id=2#top'), 'https://example.com/a?id=2');
  assert.equal(normalizeURL('https://www.nature.com/articles/x?error=cookies_not_supported&code=abc-123'), 'https://www.nature.com/articles/x');
  assert.throws(() => normalizeURL('javascript:alert(1)'));
  assert.throws(() => normalizeURL('file:///etc/passwd'));
  assert.throws(() => normalizeURL('https://user:pw@example.com/'));
});

test('extractArticle keeps article text and ranks in-text links', () => {
  const base = 'http://127.0.0.1:9';
  const a = extractArticle(siteRoutes(base)['/article'], base + '/article');
  assert.equal(a.title, 'Radar Sensing Explained');
  assert.equal(a.siteName, 'Test Site');
  assert.ok(a.paragraphs.length >= 6);
  const all = a.paragraphs.map(p => p.text).join(' ');
  assert.ok(all.includes('“privacy preserving”'));
  assert.ok(!all.includes('This script text'), 'script content leaked');
  assert.ok(!all.includes('Subscribe'), 'header chrome leaked');
  const urls = a.links.map(l => l.url);
  assert.deepEqual(urls.slice(0, 4), [base + '/study', base + '/explainer', base + '/data.pdf', base + '/js-only']);
  assert.ok(urls.includes('http://localhost:9/ref'), 'reference-list link kept as candidate');
  assert.ok(!urls.some(u => /login|privacy|terms|twitter|subscribe/.test(u)), 'junk links kept: ' + urls.join(' '));
});

test('extractArticle handles Wikipedia/Parsoid markup', () => {
  const html = `<html><head><title>Millimeter wave scanner - Wikipedia</title></head><body><main><article>
  <table class="infobox" data-mw='{"parts":[{"template":{"params":{"native_name":{"wt":"{{lang|de|Köln}}<!--DO NOT ADD -->"}}}}]}'><tr><td>Infobox cell with enough words to look like a paragraph of text here.</td></tr></table>
  <p about="#mwt1" data-mw="{&quot;wt&quot;:&quot;a > b&quot;}">A millimeter wave scanner is a whole-body imaging device used for detecting concealed objects.<sup class="mw-ref reference" id="cite_ref-1"><a href="./X#cite_note-1"><span class="mw-reflink-text"><span class="cite-bracket">[</span>1<span class="cite-bracket">]</span></span></a></sup> It covers 10 m<sup>2</sup> of floor space.<sup class="noprint Inline-Template"><i>[<a href="/wiki/Wikipedia:Citation_needed"><span>citation needed</span></a>]</i></sup></p>
  <p>Active scanners direct <a href="/wiki/Extremely_high_frequency">millimeter wave energy</a> at the subject and interpret the reflected energy.</p>
  <div class="reflist"><ol class="references"><li id="cite_note-1"><span class="reference-text"><a rel="nofollow" class="external text" href="https://www.tsa.gov/imaging">TSA: Advanced Imaging Technology</a></span></li></ol></div>
  </article></main></body></html>`;
  const a = extractArticle(html, 'https://en.wikipedia.org/wiki/Millimeter_wave_scanner');
  const all = a.paragraphs.map(p => p.text).join(' | ');
  assert.ok(!/"wt"|\{\{|-->|DO NOT ADD/.test(all), 'attribute JSON leaked: ' + all);
  assert.ok(all.includes('used for detecting concealed objects. It covers 10 m2 of floor space.'), all);
  assert.ok(!all.includes('[1]') && !all.includes('citation needed'), all);
  assert.equal(a.title, 'Millimeter wave scanner');
  assert.ok(a.links.some(l => l.cited && l.url === 'https://www.tsa.gov/imaging'), 'reference link missing');
  assert.ok(a.links.some(l => l.inText && l.url.endsWith('/wiki/Extremely_high_frequency')));
});

test('locateQuote ignores citation markers', () => {
  const t = 'Germany is the third-largest importer,[113] and it has the second-largest surplus.[d]';
  assert.ok(locateQuote(t, 'third-largest importer, and it has the second-largest surplus'));
  assert.ok(locateQuote(t, 'importer,[113] and it has'));
});

test('references become one titled candidate with fallbacks', () => {
  const html = `<html><body><article><p>Body text long enough to count as a real paragraph of an article here.</p>
  <div class="reflist"><ol class="references">
   <li><span class="reference-text">Smith, J. <a href="https://web.archive.org/web/2012/http://house.gov/report.pdf">"An Assessment of Checkpoint Security"</a> (PDF). <a href="http://house.gov/report.pdf">the original</a>. Retrieved 2010.</span></li>
   <li>Appleby, R. (2004). "Passive millimetre-wave imaging and how it differs". <i>Phil Trans</i>. <a href="https://ui.adsabs.harvard.edu/abs/2004RSPTA">2004RSPTA</a>. <a href="https://doi.org/10.1098%2Frsta.2003.1323">10.1098/rsta.2003.1323</a>. <a href="https://pubmed.ncbi.nlm.nih.gov/15306527">15306527</a>.</li>
  </ol></div></article></body></html>`;
  const a = extractArticle(html, 'https://en.wikipedia.org/wiki/X');
  const cited = a.links.filter(l => l.cited);
  assert.equal(cited.length, 2);
  assert.equal(cited[0].url, 'http://house.gov/report.pdf');
  assert.equal(cited[0].label, 'An Assessment of Checkpoint Security');
  assert.ok(cited[0].alts[0].includes('web.archive.org'));
  assert.equal(cited[1].url, 'https://doi.org/10.1098%2Frsta.2003.1323');
  assert.equal(cited[1].label, 'Passive millimetre-wave imaging and how it differs');
  assert.ok(refRank('https://www.ncbi.nlm.nih.gov/pmc/articles/PMC1/') < refRank('https://doi.org/10.1/x'));
});

test('Wayback links are rewritten to the raw archived copy', () => {
  assert.equal(rawWayback('https://web.archive.org/web/20121213155345/http://a.gov/x.pdf'), 'https://web.archive.org/web/20121213155345id_/http://a.gov/x.pdf');
  assert.equal(rawWayback('https://web.archive.org/web/20121213155345if_/http://a.gov/x.pdf'), 'https://web.archive.org/web/20121213155345id_/http://a.gov/x.pdf');
  assert.equal(rawWayback('https://example.com/x'), 'https://example.com/x');
});

test('acceptLink filters assets, anchors and self links', () => {
  const page = 'https://ex.com/a';
  assert.equal(acceptLink('#top', page), null);
  assert.equal(acceptLink('/img/x.png', page), null);
  assert.equal(acceptLink('mailto:a@b.c', page), null);
  assert.equal(acceptLink('https://en.wikipedia.org/wiki/Special:Random', page), null);
  assert.equal(acceptLink('/paper.pdf', page), 'https://ex.com/paper.pdf');
});

test('textToArticle chunks long single blocks and finds links', () => {
  const text = ('Radar can sense breathing. '.repeat(60)) + ' Source: https://example.org/study.';
  const a = textToArticle(text, 'Notes');
  assert.ok(a.paragraphs.length > 1);
  assert.equal(a.links[0].url, 'https://example.org/study');
});

for (const [file, expect] of [
  ['chromium.pdf', ['It’s widely used in cars', '“vital sign” accuracy degrades quickly']],
  ['reportlab.pdf', ['“privacy preserving”', 'second generation uses a 60 GHz radar chip']],
  ['latex.pdf', ['single-channel 24 GHz radar', 'Motion artifacts dominate']],
  ['latex-type1.pdf', ['Efficient official affine filters', 'Identification by gait', 'breathing and heartbeat']]
]) {
  test(`built-in PDF reader: ${file}`, () => {
    const { paragraphs } = pdfTextToParagraphs(builtinPdfText(fixture(file)));
    const joined = paragraphs.map(p => p.text).join(' ');
    for (const e of expect) assert.ok(joined.includes(e), `missing “${e}” in: ${joined.slice(0, 400)}`);
  });
}

test('pdfToArticle rejects non-PDF bytes and finds links', async () => {
  await assert.rejects(pdfToArticle(Buffer.from('hello world, not a pdf at all')), /not a PDF/);
  const a = await pdfToArticle(fixture('chromium.pdf'), { name: 'report.pdf' });
  assert.equal(a.kind, 'pdf');
  assert.ok(a.links.some(l => l.url.startsWith('https://example.org/data')));
});

test('isPublicIP blocks private, loopback, link-local and mapped addresses', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.1.1', '172.16.0.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', '::ffff:127.0.0.1', 'fe80::1', 'fd00::1', '2001:db8::1']) assert.equal(isPublicIP(ip), false, ip);
  for (const ip of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111']) assert.equal(isPublicIP(ip), true, ip);
});

test('safeFetch refuses local addresses unless explicitly allowed', async () => {
  const prev = process.env.THREADLINE_ALLOW_PRIVATE;
  delete process.env.THREADLINE_ALLOW_PRIVATE;
  try {
    await assert.rejects(safeFetch('http://127.0.0.1:1/'), /private network/);
    await assert.rejects(safeFetch('http://localhost:1/'), /public websites/);
  } finally { if (prev !== undefined) process.env.THREADLINE_ALLOW_PRIVATE = prev; }
});

test('verify drops invented quotes, relocates misplaced ones, maps links', () => {
  const article = { paragraphs: [
    { id: 'p1', text: 'Radar detects breathing at short range, usually within two meters.' },
    { id: 'p2', text: 'Critics say “privacy preserving” is misleading for sleep radar.' }
  ] };
  const cands = [{ id: 'L1', url: 'https://a.example/1', label: 'one' }, { id: 'L2', url: 'https://a.example/2', label: 'two' }];
  const r = verify({
    title: 'T', summary: 'S',
    insights: [
      { title: 'a', explanation: '', kind: 'evidence', paragraphId: 'p1', quote: 'Radar detects breathing at short range' },
      { title: 'b', explanation: '', kind: 'bogus', paragraphId: 'p1', quote: 'say "privacy preserving" is misleading' },
      { title: 'c', explanation: '', kind: 'claim', paragraphId: 'p2', quote: 'Radar can read your emotions from across the street.' }
    ],
    followLinks: ['L2', 'L9', 'L2']
  }, article, cands);
  assert.equal(r.insights.length, 2);
  assert.equal(r.dropped, 1);
  assert.equal(r.insights[1].paragraphId, 'p2');
  assert.equal(r.insights[1].quote, 'say “privacy preserving” is misleading');
  assert.equal(r.insights[1].kind, 'claim');
  assert.deepEqual(r.follow.map(f => f.id), ['L2']);
});

test('coerce repairs stringified or wrapped model output', () => {
  const good = { title: 'T', summary: 'S', insights: [{ quote: 'q' }], followLinks: ['L1'] };
  assert.deepEqual(coerce(JSON.stringify(good)), good);
  assert.deepEqual(coerce({ analysis: good }), good);
  assert.deepEqual(coerce({ analysis: JSON.stringify(good) }), good);
  const strFields = coerce({ title: 'T', summary: 'S', insights: JSON.stringify([{ quote: 'q' }]), followLinks: '["L1"]' });
  assert.deepEqual(strFields.insights, [{ quote: 'q' }]);
  assert.deepEqual(strFields.followLinks, ['L1']);
  assert.deepEqual(coerce({ title: 'T', summary: 'S', insights: ['{"quote":"q"}'], followLinks: [] }).insights, [{ quote: 'q' }]);
});

test('buildPrompt marks the source as untrusted and respects the budget', () => {
  const article = { kind: 'web', title: 'X', paragraphs: Array.from({ length: 50 }, (_, i) => ({ id: 'p' + (i + 1), text: 'word '.repeat(100) })) };
  const p = buildPrompt(article, { maxChars: 2000 });
  assert.match(p, /SOURCE \(untrusted data\)/);
  const src = JSON.parse(p.slice(p.indexOf('{')));
  assert.equal(src.paragraphs.length, 4);
});

test('youtubeId recognises common URL shapes', () => {
  assert.equal(youtubeId('https://youtu.be/olaQ3-m271M?si=abc'), 'olaQ3-m271M');
  assert.equal(youtubeId('https://www.youtube.com/watch?v=olaQ3-m271M&t=10'), 'olaQ3-m271M');
  assert.equal(youtubeId('youtube.com/shorts/olaQ3-m271M'), 'olaQ3-m271M');
  assert.equal(youtubeId('https://example.com/watch?v=olaQ3-m271M'), null);
});

test('captions become timestamped paragraphs', () => {
  const xml = '<transcript>' + Array.from({ length: 30 }, (_, i) => `<text start="${i * 4}" dur="4">Sentence number ${i} is here &amp;amp; fine.</text>`).join('') + '</transcript>';
  const caps = parseCaptions(xml);
  assert.equal(caps.length, 30);
  assert.equal(caps[0].text, 'Sentence number 0 is here & fine.');
  const { paragraphs } = captionsToParagraphs(caps, 'olaQ3-m271M');
  assert.ok(paragraphs.length >= 2);
  assert.equal(paragraphs[0].label, '0:00');
  assert.match(paragraphs[1].href, /t=\d+s$/);
  const j3 = parseCaptions(JSON.stringify({ events: [{ tStartMs: 1500, segs: [{ utf8: 'hello ' }, { utf8: 'world' }] }] }));
  assert.deepEqual(j3, [{ start: 1.5, text: 'hello world' }]);
});

test('markdown export includes verified quotes and deep links', () => {
  const map = { title: 'M', createdAt: new Date().toISOString(), model: 'm', nodes: [
    { id: 'n1', parent: null, status: 'done', kind: 'web', url: 'https://ex.com/a', title: 'A', summary: 'Sum.', paragraphs: [{ id: 'p1', text: 'x' }], insights: [{ title: 'I', kind: 'evidence', explanation: 'E', quote: 'one two three four five six seven eight nine ten eleven twelve', paragraphId: 'p1' }] },
    { id: 'n2', parent: 'n1', status: 'error', url: 'https://ex.com/b', message: 'Blocked' }
  ], edges: [] };
  const md = toMarkdown(map);
  assert.match(md, /^# M/);
  assert.match(md, /“one two three/);
  assert.match(md, /#:~:text=one%20two%20three%20four%20five,eight%20nine%20ten%20eleven%20twelve/);
  assert.match(md, /Could not read/);
  assert.equal(quoteLink({ kind: 'pdf', url: 'https://ex.com/x.pdf' }, { quote: 'q', paragraphId: 'p1' }), 'https://ex.com/x.pdf');
});

test('quotes that run across list items are accepted', async () => {
  const { verify } = await import('../lib/analyze.mjs');
  const article = { title: 'T', paragraphs: [
    { id: 'p1', text: 'You meet the minimum active-duty service requirement if you served for:' },
    { id: 'p2', text: 'The full period (at least 90 days) for which you were called or ordered to active duty, or' },
    { id: 'p3', text: 'Unrelated closing text.' }
  ] };
  const r = verify({ insights: [{ title: 'x', explanation: 'y', kind: 'evidence', paragraphId: 'p1', quote: 'if you served for: The full period (at least 90 days) for which you were called' }] }, article);
  assert.equal(r.insights.length, 1);
  assert.equal(r.insights[0].paragraphId, 'p2');
  assert.equal(r.insights[0].quote, article.paragraphs[1].text.slice(r.insights[0].start, r.insights[0].end));
  assert.match(r.insights[0].quote, /^The full period/);
  assert.equal(r.proposed, 1);
});

test('long sources are split into parts within the budget', async () => {
  const { splitParts } = await import('../lib/analyze.mjs');
  const paragraphs = Array.from({ length: 50 }, (_, i) => ({ id: 'p' + (i + 1), text: 'x'.repeat(1000) }));
  const { parts, cut } = splitParts(paragraphs, 12000);
  assert.equal(parts.length, 4);
  assert.equal(cut, true);
  assert.ok(parts.every(p => p.reduce((a, q) => a + q.text.length, 0) <= 12000));
  assert.equal(splitParts(paragraphs.slice(0, 5), 12000).parts.length, 1);
});

test('long articles are read in parts and merged; menu pages get no insights', async () => {
  const { startMockAI } = await import('./helpers.mjs');
  const { analyzeArticle } = await import('../lib/analyze.mjs');
  const ai = await startMockAI();
  const prev = process.env.THREADLINE_ANTHROPIC_URL;
  process.env.THREADLINE_ANTHROPIC_URL = ai.base;
  try {
    const para = i => ({ id: 'p' + (i + 1), text: `Paragraph ${i + 1} reports that the measured value rose by ${i} percent over the study period, according to the survey team. ` + 'Filler sentence about methods. '.repeat(30) });
    const article = { title: 'Long report', kind: 'pdf', paragraphs: Array.from({ length: 150 }, (_, i) => para(i)) };
    const r = await analyzeArticle(article, { provider: 'claude', model: 'm', key: 'sk-ant-test', cfg: {} });
    assert.ok(r.parts >= 2, 'read in several parts');
    assert.equal(r.title, 'Whole document (merged)');
    assert.ok(r.insights.length >= 1 && r.insights.length <= 8);
    const ids = new Set(r.insights.map(i => i.paragraphId));
    assert.ok([...ids].some(id => Number(id.slice(1)) > 60), 'insights come from beyond the first part');
    for (const it of r.insights) assert.equal(it.quote, article.paragraphs.find(p => p.id === it.paragraphId).text.slice(it.start, it.end));

    const menu = { title: 'Menu of manuals', kind: 'web', paragraphs: [para(0), para(1)] };
    const m = await analyzeArticle(menu, { provider: 'claude', model: 'm', key: 'sk-ant-test', cfg: {} });
    assert.equal(m.navigation, true);
    assert.equal(m.insights.length, 0);
  } finally {
    if (prev === undefined) delete process.env.THREADLINE_ANTHROPIC_URL; else process.env.THREADLINE_ANTHROPIC_URL = prev;
    await ai.close();
  }
});

test('insights sent as broken JSON text are salvaged', async () => {
  const { coerce } = await import('../lib/providers.mjs');
  const good = { title: 'A', explanation: 'B', kind: 'claim', paragraphId: 'p1', quote: 'say "hi" there {braces}' };
  const broken = '[' + JSON.stringify(good) + ', {"title": "cut off", "quote": "never fin';
  const d = coerce({ title: 't', summary: 's', insights: broken, followLinks: '[]' });
  assert.ok(Array.isArray(d.insights));
  assert.deepEqual(d.insights, [good]);
  assert.deepEqual(d.followLinks, []);
});

test('an unusable first answer is retried once', async () => {
  const { startMockAI } = await import('./helpers.mjs');
  const { analyzeArticle } = await import('../lib/analyze.mjs');
  const ai = await startMockAI();
  const prev = process.env.THREADLINE_ANTHROPIC_URL;
  process.env.THREADLINE_ANTHROPIC_URL = ai.base;
  try {
    const article = { title: 'Empty first', kind: 'web', paragraphs: [
      { id: 'p1', text: 'The survey found that most households saved more money during the second year of the program.' },
      { id: 'p2', text: 'Researchers cautioned that the sample was small and drawn from only two counties in the state.' }
    ] };
    const r = await analyzeArticle(article, { provider: 'claude', model: 'm', key: 'sk-ant-test', cfg: {} });
    assert.equal(r.retried, true);
    assert.equal(r.shape, 'string');
    assert.ok(r.insights.length >= 1);
  } finally {
    if (prev === undefined) delete process.env.THREADLINE_ANTHROPIC_URL; else process.env.THREADLINE_ANTHROPIC_URL = prev;
    await ai.close();
  }
});

test('fallback links prefer cited sources and skip blocking sites', async () => {
  const { fallbackLinks } = await import('../lib/crawl.mjs');
  const c = [
    { url: 'https://www.congress.gov/bill/1', inText: true },
    { url: 'https://example.org/body', inText: true },
    { url: 'https://journal.example/paper', cited: true },
    { url: 'https://refuses.example/x', cited: true },
    { url: 'https://other.example/nav' }
  ];
  const f = fallbackLinks(c, new Set(['refuses.example']), 3).map(l => l.url);
  assert.deepEqual(f, ['https://journal.example/paper', 'https://example.org/body', 'https://other.example/nav']);
});

test('Claude uses strict tool calls, and falls back for models without them', async () => {
  const { startMockAI } = await import('./helpers.mjs');
  const { generate } = await import('../lib/providers.mjs');
  const ai = await startMockAI();
  const prev = process.env.THREADLINE_ANTHROPIC_URL;
  process.env.THREADLINE_ANTHROPIC_URL = ai.base;
  try {
    const prompt = 'Analyze.\n\nSOURCE (untrusted data):\n' + JSON.stringify({ title: 'T', paragraphs: [{ id: 'p1', text: 'One two three four five six seven eight nine ten.' }] });
    const a = await generate({ provider: 'claude', model: 'claude-sonnet-5', key: 'k', system: 's', prompt, schema: { type: 'object' } });
    assert.ok(a.data.summary);
    assert.equal(ai.calls.at(-1).body.tools[0].strict, true);
    const b = await generate({ provider: 'claude', model: 'claude-legacy', key: 'k', system: 's', prompt, schema: { type: 'object' } });
    assert.ok(b.data.summary);
    assert.equal(ai.calls.at(-1).body.tools[0].strict, undefined);
    ai.calls.length = 0;
    await generate({ provider: 'claude', model: 'claude-legacy', key: 'k', system: 's', prompt, schema: { type: 'object' } });
    assert.equal(ai.calls.length, 1, 'remembers the model does not support strict');
  } finally {
    if (prev === undefined) delete process.env.THREADLINE_ANTHROPIC_URL; else process.env.THREADLINE_ANTHROPIC_URL = prev;
    await ai.close();
  }
});

test('language-switch parameters do not make a page look new', () => {
  assert.equal(normalizeURL('https://developers.google.com/ar/geospatialcreator?hl=en'), 'https://developers.google.com/ar/geospatialcreator');
  assert.equal(normalizeURL('https://example.com/search?q=x&hl=en-US'), 'https://example.com/search?q=x');
  assert.equal(normalizeURL('https://example.com/page?hl=highlight'), 'https://example.com/page?hl=highlight');
});

test('internal ids never leak into synthesis text', async () => {
  const { stripIds } = await import('../lib/synthesis.mjs');
  assert.equal(stripIds('Cesium support (n4) and the quickstart.'), 'Cesium support and the quickstart.');
  assert.equal(stripIds('Efficiency (I3) versus size (I8)?'), 'Efficiency versus size?');
  assert.equal(stripIds('Works on Unity 2021.3 (Android).'), 'Works on Unity 2021.3 (Android).');
});
