// Dependency-free article extraction: HTML -> title, paragraphs, ranked links.
import { decodeEntities, squash, truncate } from './text.mjs';

export const MAX_CHARS = 60000;
// PDFs and pasted text are read in parts, so they may be longer.
export const LONG_MAX_CHARS = 240000;
const MAX_PARAGRAPHS = 160;

export function normalizeURL(raw) {
  let s = String(raw || '').trim();
  if (!s) throw Error('Enter a link to explore.');
  if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = 'https://' + s;
  let u;
  try { u = new URL(s); } catch { throw Error('That does not look like a valid link.'); }
  if (!/^https?:$/.test(u.protocol)) throw Error('Only http and https links can be explored.');
  if (u.username || u.password) throw Error('Links with embedded credentials are not supported.');
  u.hash = '';
  for (const p of [...u.searchParams.keys()]) if (/^(utm_|fbclid$|gclid$|mc_cid$|mc_eid$|ref_src$)/i.test(p)) u.searchParams.delete(p);
  // Documentation sites (Google, Microsoft) add a display-language switch that
  // does not change the page: treat ?hl=en and the bare link as one source.
  if (/^[a-z]{2}([-_][a-z]{2,4})?$/i.test(u.searchParams.get('hl') || '')) u.searchParams.delete('hl');
  // Cookie-wall redirects (e.g. Nature) tack on ?error=cookies_not_supported&code=…
  if (u.searchParams.get('error') === 'cookies_not_supported') { u.searchParams.delete('error'); u.searchParams.delete('code'); }
  return u.href;
}

const DROP_BLOCKS = ['script', 'style', 'noscript', 'template', 'svg', 'math', 'iframe', 'canvas', 'select', 'button', 'form', 'nav', 'footer', 'aside', 'dialog', 'object', 'video', 'audio', 'picture'];
const BLOCK = new Set(['p', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'pre', 'td', 'th', 'dd', 'dt', 'figcaption', 'div', 'section', 'article', 'main', 'header', 'br', 'tr', 'ul', 'ol', 'table', 'caption', 'summary', 'details']);
const PARA_TAGS = new Set(['p', 'li', 'blockquote', 'pre', 'dd', 'figcaption', 'td']);
const SKIP_CLASS = /(^|[\s_-])(nav|navbar|menu|breadcrumb|footer|sidebar|share|sharing|social|cookie|consent|newsletter|subscribe|advert|ads|promo|related|comments?|reflist|references|mw-editsection|navbox|toc|infobox-below|hatnote|sr-only|visually-hidden)([\s_-]|$)/i;

function attr(tag, name) {
  const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
  return m ? decodeEntities(m[2] ?? m[3] ?? m[4] ?? '') : null;
}

function stripBlocks(html) {
  let s = html.replace(/<!--[\s\S]*?-->/g, ' ').replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, ' ');
  // Wikipedia (Parsoid) and some CMSs stash JSON with raw ">" in data-*
  // attributes; drop them so they can never leak into the text.
  s = s.replace(/\sdata-[\w-]+\s*=\s*("[^"]*"|'[^']*')/g, '');
  for (const t of DROP_BLOCKS) s = s.replace(new RegExp(`<${t}\\b[\\s\\S]*?<\\/${t}\\s*>`, 'gi'), ' ');
  return s;
}

// Remove elements whose class/id/role marks them as chrome (share bars, menus,
// reference lists, etc). Works on balanced same-name tags.
const REF_CLASS = /(reflist|references|footnotes|bibliography|citations|endnotes)/i;
function stripChrome(html, refs = []) {
  const open = /<(div|section|ul|ol|span|table|header|p)\b((?:[^>"']|"[^"]*"|'[^']*')*)>/gi;
  let out = '', last = 0, m;
  while ((m = open.exec(html))) {
    const attrs = m[2];
    const cls = (attr(' ' + attrs, 'class') || '') + ' ' + (attr(' ' + attrs, 'id') || '');
    const role = attr(' ' + attrs, 'role') || '';
    const hidden = /\shidden(\s|=|$)|aria-hidden\s*=\s*["']?true/i.test(attrs);
    if (!(SKIP_CLASS.test(cls) || /^(navigation|banner|contentinfo|complementary|search)$/i.test(role) || hidden)) continue;
    const name = m[1].toLowerCase();
    const re = new RegExp(`<(/?)${name}\\b(?:[^>"']|"[^"]*"|'[^']*')*>`, 'gi');
    re.lastIndex = m.index + m[0].length;
    let depth = 1, t;
    while (depth > 0 && (t = re.exec(html))) depth += t[1] ? -1 : (t[0].endsWith('/>') ? 0 : 1);
    const end = t ? re.lastIndex : html.length;
    if (REF_CLASS.test(cls)) refs.push(html.slice(m.index, end));
    out += html.slice(last, m.index) + ' ';
    last = end;
    open.lastIndex = end;
  }
  return out + html.slice(last);
}

function pickRoot(html) {
  const grab = tag => {
    const res = [];
    const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}\\s*>`, 'gi');
    let m; while ((m = re.exec(html))) res.push(m[1]);
    return res;
  };
  const textLen = s => (s.match(/<p\b[\s\S]*?<\/p>/gi) || []).join('').replace(/<[^>]+>/g, '').length;
  for (const tag of ['article', 'main']) {
    const found = grab(tag).sort((a, b) => textLen(b) - textLen(a));
    if (found.length && textLen(found[0]) > 400) return found[0];
  }
  const roleMain = html.match(/<[a-z]+\b[^>]*role\s*=\s*["']?main["']?[^>]*>([\s\S]*)/i);
  if (roleMain && textLen(roleMain[1]) > 400) return roleMain[1];
  const body = html.match(/<body\b[^>]*>([\s\S]*)<\/body>/i);
  return body ? body[1] : html;
}

function metaContent(html, key) {
  const re = new RegExp(`<meta\\b[^>]*(?:property|name)\\s*=\\s*["']${key}["'][^>]*>`, 'i');
  const tag = html.match(re);
  return tag ? attr(tag[0], 'content') : null;
}

const JUNK_EXT = /\.(png|jpe?g|gif|webp|svg|ico|css|js|mjs|zip|gz|tgz|rar|7z|exe|msi|dmg|mp3|mp4|mov|avi|webm|wav|woff2?|ttf|xml|rss|atom|json)$/i;
const JUNK_PATH = /\/(login|signin|sign-in|signup|sign-up|register|account|cart|checkout|privacy|terms|cookies?|subscribe|newsletter|donate|advertise|careers|jobs|contact|search|tag|tags|category|author|feed|share)(\/|$)/i;
const JUNK_HOST = /(^|\.)(facebook\.com|twitter\.com|x\.com|linkedin\.com|pinterest\.com|reddit\.com\/submit|instagram\.com|tiktok\.com|t\.me|whatsapp\.com|mailchimp\.com|doubleclick\.net|google\.com\/(?:intl|preferences))$/i;
const WIKI_JUNK = /\/wiki\/(Special|File|Help|Wikipedia|Portal|Talk|Template|Category|Template_talk|User|Main_Page)(:|$)/i;

export function acceptLink(href, pageURL) {
  let u;
  try { u = new URL(href, pageURL); } catch { return null; }
  if (!/^https?:$/.test(u.protocol)) return null;
  u.hash = '';
  const page = new URL(pageURL); page.hash = '';
  if (u.href === page.href) return null;
  if (JUNK_EXT.test(u.pathname) && !/\.pdf$/i.test(u.pathname)) return null;
  if (JUNK_PATH.test(u.pathname) || WIKI_JUNK.test(u.pathname)) return null;
  if (JUNK_HOST.test(u.hostname)) return null;
  if (/[?&](share|action=edit|oldid=|printable=)/i.test(u.search)) return null;
  if (u.pathname === '/' && !u.search && u.hostname === page.hostname) return null;
  try { return normalizeURL(u.href); } catch { return null; }
}

// Lower is better when a reference offers several links.
export function refRank(u) {
  const h = new URL(u).hostname.replace(/^www\./, '');
  const path = new URL(u).pathname;
  if (/ncbi\.nlm\.nih\.gov$/.test(h) && /\/pmc\//i.test(path)) return 0;       // PubMed Central full text
  if (/^arxiv\.org$/.test(h)) return 0;
  if (/^(doi\.org|dx\.doi\.org)$/.test(h)) return 3;
  if (/^(web\.archive\.org|archive\.org|archive\.(today|ph|is)|webcitation\.org)$/.test(h)) return 4;
  if (/(pubmed\.ncbi\.nlm\.nih\.gov|ui\.adsabs\.harvard\.edu|api\.semanticscholar\.org|jstor\.org\/stable|worldcat\.org|hdl\.handle\.net|zbmath|mathscinet|s2cid|search\.worldcat)/.test(h + path)) return 6;
  if (/^(books\.google\.|google\.com\/books)/.test(h)) return 7;
  if (/(isbn|issn|oclc)/i.test(path) && !/\.pdf$/i.test(path)) return 9;
  return 1;                                                                     // the original article
}

export function extractArticle(html, pageURL) {
  html = String(html);
  const base = attr(html.match(/<base\b[^>]*>/i)?.[0] || '', 'href');
  const baseURL = base ? (() => { try { return new URL(base, pageURL).href; } catch { return pageURL; } })() : pageURL;
  const rawTitle = metaContent(html, 'og:title') || html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '';
  const description = metaContent(html, 'og:description') || metaContent(html, 'description') || '';
  const siteName = metaContent(html, 'og:site_name') || '';
  const refs = [];
  let root = pickRoot(stripBlocks(html));
  root = stripChrome(root, refs);

  const paragraphs = [];
  const links = [];
  const seen = new Set();
  let buf = '', bufTag = null, chars = 0, truncated = false;
  let inA = null, aText = '', inPara = 0;
  const flush = () => {
    const text = squash(decodeEntities(buf)).normalize('NFKC');
    buf = '';
    const tag = bufTag; bufTag = null;
    if (!text || truncated) return;
    const heading = /^h[1-6]$/.test(tag || '');
    if (heading ? text.length < 3 || text.length > 200 : text.length < 45) return;
    if (!heading && !/[.!?:;"”)\]]/.test(text) && text.length < 90) return; // menu-ish fragments
    if (paragraphs.some(p => p.text === text)) return;
    if (chars + text.length > MAX_CHARS || paragraphs.length >= MAX_PARAGRAPHS) { truncated = true; return; }
    chars += text.length;
    paragraphs.push({ id: 'p' + (paragraphs.length + 1), text, heading });
  };

  const tokens = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)\b((?:[^>"']|"[^"]*"|'[^']*')*)>|([^<]+)|</g;
  let m;
  while ((m = tokens.exec(root))) {
    if (m[4] !== undefined || m[2] === undefined) {
      const t = m[4] ?? m[0];
      buf += t;
      if (inA) aText += t;
      continue;
    }
    const closing = m[1] === '/';
    const tag = m[2].toLowerCase();
    if (tag === 'a') {
      if (!closing) { inA = attr(' ' + m[3], 'href'); aText = ''; }
      else if (inA) {
        const url = acceptLink(inA, baseURL);
        const label = squash(decodeEntities(aText));
        if (url && !seen.has(url) && label.length >= 2 && !/^\[?\d+\]?$|^(edit|share|reply|more|next|previous|back|home|top|here|click here|read more|subscribe|sign in|log in)$/i.test(label)) {
          seen.add(url);
          links.push({ url, label: truncate(label, 120), inText: inPara > 0, order: links.length });
        }
        inA = null;
      }
      continue;
    }
    if (tag === 'sup' && !closing) {
      // Footnote/citation markers like [12], [a], [note 3], [citation needed].
      const end = root.indexOf('</sup>', tokens.lastIndex);
      if (end > 0 && end - tokens.lastIndex < 3000) {
        const raw = root.slice(tokens.lastIndex, end);
        const inner = decodeEntities(raw.replace(/<[^>]*>/g, '')).trim();
        if (/(^|\s)(reference|mw-ref|noprint|citation|footnote)/i.test(attr(' ' + m[3], 'class') || '') || /^\[[^\]]{1,30}\]$/.test(inner) || (/^\d{1,3}$/.test(inner) && /<a\b/i.test(raw))) {
          tokens.lastIndex = end + 6;
          continue;
        }
      }
    }
    if (PARA_TAGS.has(tag)) inPara = Math.max(0, inPara + (closing ? -1 : 1));
    if (BLOCK.has(tag)) {
      flush();
      if (!closing) bufTag = tag;
    } else if (tag === 'img' || tag === 'input') {
      buf += ' ';
    }
  }
  flush();

  // Citation lists are removed from the reading text but their outbound links
  // are often the best sources to follow. Each reference becomes ONE
  // candidate, labelled with the cited work's title, with its other links
  // (archive copies, DOI, PubMed...) kept as fallbacks.
  const pageHost = new URL(pageURL).hostname;
  for (const block of refs) {
    const items = block.match(/<li\b[\s\S]*?<\/li>/gi) || [block];
    for (const li of items) {
      const found = [];
      for (const a of li.matchAll(/<a\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/a>/gi)) {
        const href = attr(' ' + a[1], 'href');
        if (!href || href.startsWith('#')) continue;
        const url = acceptLink(href, baseURL);
        if (!url || new URL(url).hostname === pageHost) continue;
        if (!found.includes(url)) found.push(url);
      }
      if (!found.length) continue;
      const ordered = [...found].sort((x, y) => refRank(x) - refRank(y));
      const primary = ordered[0];
      if (seen.has(primary) || refRank(primary) >= 9) continue;
      seen.add(primary);
      const text = squash(decodeEntities(li.replace(/<[^>]+>/g, ' ')));
      const quoted = text.match(/["“]([^"”]{8,200})["”]/)?.[1];
      const label = truncate(quoted || text.replace(/\^|\s*Archived from the original.*$|\s*Retrieved .*$/i, ''), 140);
      if (label.length < 3) continue;
      links.push({ url: primary, label, inText: false, cited: true, alts: ordered.slice(1).filter(u => refRank(u) < 9).slice(0, 4), order: links.length });
    }
  }

  const title = squash(decodeEntities(rawTitle)).replace(/\s+[|–—-]\s+[^|–—-]{2,40}$/, '') || paragraphs.find(p => p.heading)?.text || new URL(pageURL).hostname;
  links.sort((a, b) => (b.inText - a.inText) || ((b.cited ? 1 : 0) - (a.cited ? 1 : 0)) || (a.order - b.order));
  return {
    kind: 'web',
    title: truncate(title, 200),
    description: truncate(squash(decodeEntities(description)), 400),
    siteName: squash(decodeEntities(siteName)),
    paragraphs,
    links: [...links.filter(l => l.inText).slice(0, 40), ...links.filter(l => l.cited).slice(0, 30), ...links.filter(l => !l.inText && !l.cited).slice(0, 10)]
      .map(({ url, label, inText, cited, alts }) => ({ url, label, inText, cited: !!cited, ...(alts?.length ? { alts } : {}) })),
    truncated
  };
}

// Plain text (pasted notes, .txt pages, transcripts) -> paragraphs.
export function textToArticle(text, title = 'Pasted text') {
  const clean = String(text).replace(/\r\n?/g, '\n').normalize('NFKC');
  let blocks = clean.split(/\n\s*\n/).map(squash).filter(Boolean);
  if (blocks.length < 3 && clean.length > 1500) {
    // One giant block: re-chunk into ~700 character paragraphs at sentence ends.
    blocks = [];
    let cur = '';
    for (const sentence of squash(clean).split(/(?<=[.!?])\s+/)) {
      if (cur.length + sentence.length > 700 && cur) { blocks.push(cur); cur = ''; }
      cur += (cur ? ' ' : '') + sentence;
    }
    if (cur) blocks.push(cur);
  }
  const paragraphs = [];
  let chars = 0, truncated = false;
  for (const b of blocks) {
    if (chars + b.length > LONG_MAX_CHARS) { truncated = true; break; }
    chars += b.length;
    paragraphs.push({ id: 'p' + (paragraphs.length + 1), text: b, heading: false });
  }
  const links = [];
  const seen = new Set();
  for (const m of clean.matchAll(/https?:\/\/[^\s<>"')\]]+/g)) {
    const url = (() => { try { return normalizeURL(m[0].replace(/[.,;:]+$/, '')); } catch { return null; } })();
    if (url && !seen.has(url)) { seen.add(url); links.push({ url, label: truncate(url.replace(/^https?:\/\/(www\.)?/, ''), 80), inText: true }); }
  }
  return { kind: 'text', title: truncate(squash(title) || 'Pasted text', 200), description: '', siteName: '', paragraphs, links: links.slice(0, 40), truncated };
}
