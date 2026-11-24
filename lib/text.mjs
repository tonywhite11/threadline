// Shared text helpers: entity decoding, normalisation, and quote matching.

const NAMED = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', sbquo: '‚', bdquo: '„', hellip: '…',
  laquo: '«', raquo: '»', middot: '·', bull: '•', copy: '©', reg: '®', trade: '™',
  deg: '°', plusmn: '±', times: '×', divide: '÷', minus: '−', le: '≤', ge: '≥', ne: '≠',
  asymp: '≈', micro: 'µ', para: '¶', sect: '§', eacute: 'é', egrave: 'è', ecirc: 'ê',
  aacute: 'á', agrave: 'à', acirc: 'â', auml: 'ä', ouml: 'ö', uuml: 'ü', szlig: 'ß',
  ccedil: 'ç', ntilde: 'ñ', iacute: 'í', oacute: 'ó', uacute: 'ú', thinsp: ' ', ensp: ' ',
  emsp: ' ', zwj: '', zwnj: '', shy: '', euro: '€', pound: '£', yen: '¥', cent: '¢',
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', mu: 'μ', pi: 'π', sigma: 'σ', lambda: 'λ',
  rarr: '→', larr: '←', harr: '↔', prime: '′', Prime: '″', frac12: '½', frac14: '¼', frac34: '¾',
  sup2: '²', sup3: '³', iexcl: '¡', iquest: '¿'
};

export function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);?/gi, (m, e) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return m;
      try { return String.fromCodePoint(code); } catch { return m; }
    }
    const v = NAMED[e] ?? NAMED[e.toLowerCase()];
    return v === undefined ? m : v;
  });
}

export const squash = s => s.replace(/\s+/g, ' ').trim();

// Map "equivalent" characters to one canonical form so a model that
// straightens a curly quote or swaps a dash still matches the source.
function canon(ch) {
  if (/[‘’‚‛′`´]/.test(ch)) return "'";
  if (/[“”„‟″«»]/.test(ch)) return '"';
  if (/[‐‑‒–—―−]/.test(ch)) return '-';
  if (ch === '…') return '...';
  if (/\s/.test(ch)) return ' ';
  return ch.toLowerCase();
}

// Returns the normalised string plus a map from each normalised index back
// to the original string index, so a match can be highlighted exactly.
// Citation markers ([12], [a], [note 3], [citation needed]) are ignored when
// matching, so a quote copied with or without them still counts.
const MARKER = /\[(?:\d{1,3}(?:[,–-]\d{1,3})*|[a-z]{1,2}|note \d+|nb \d+|citation needed|clarification needed|when\?|who\?|according to whom\?)\]/gi;

export function normalizeWithMap(input) {
  const src = input.normalize('NFKC');
  const skip = new Uint8Array(src.length);
  for (const m of src.matchAll(MARKER)) skip.fill(1, m.index, m.index + m[0].length);
  let out = '';
  const map = [];
  let lastSpace = true;
  for (let i = 0; i < src.length; i++) {
    if (skip[i]) continue;
    const c = canon(src[i]);
    if (c === ' ') {
      if (lastSpace) continue;
      lastSpace = true;
    } else lastSpace = false;
    for (const part of c) { out += part; map.push(i); }
  }
  while (out.endsWith(' ')) { out = out.slice(0, -1); map.pop(); }
  return { text: out, map, src };
}

export function normalize(s) { return normalizeWithMap(s).text; }

// Find `quote` inside `text`. Returns {start,end} offsets into the NFKC form
// of `text` (identical to the original for ordinary text) or null.
export function locateQuote(text, quote) {
  const hay = normalizeWithMap(text);
  let needle = normalize(quote).replace(/^["'\s]+|["'\s]+$/g, '');
  if (needle.length < 8) return null;
  let idx = hay.text.indexOf(needle);
  if (idx >= 0) return span(hay, idx, needle.length);
  // Models sometimes elide the middle of a quote with "...". Accept it only
  // when every piece appears, in order, within the same paragraph.
  const parts = needle.split(/\s*\.\.\.\s*/).filter(p => p.length >= 6);
  if (parts.length > 1) {
    let from = 0, first = -1, lastEnd = -1;
    for (const p of parts) {
      const at = hay.text.indexOf(p, from);
      if (at < 0) return null;
      if (first < 0) first = at;
      lastEnd = at + p.length;
      from = lastEnd;
    }
    return span(hay, first, lastEnd - first);
  }
  return null;
}

function span(hay, idx, len) {
  const start = hay.map[idx];
  const end = hay.map[idx + len - 1] + 1;
  return { start, end, text: hay.src.slice(start, end) };
}

export function truncate(s, n) { return s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s; }
