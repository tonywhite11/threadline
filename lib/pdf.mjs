// PDF -> text. Uses an installed `pdftotext` when one exists (best quality),
// otherwise a built-in, dependency-free extractor that handles the common
// cases: Flate streams, object streams, ToUnicode CMaps, WinAnsi and
// /Differences encodings, TJ spacing and Form XObjects.
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { squash, truncate } from './text.mjs';
import { LONG_MAX_CHARS } from './extract.mjs';

// ---------- tokenizer / parser ----------
const WS = new Set([0, 9, 10, 12, 13, 32]);
const DELIM = new Set([40, 41, 60, 62, 91, 93, 123, 125, 47, 37]);

class Lexer {
  constructor(buf, pos = 0, end = buf.length) { this.b = buf; this.p = pos; this.end = end; }
  skip() {
    const b = this.b;
    while (this.p < this.end) {
      const c = b[this.p];
      if (WS.has(c)) this.p++;
      else if (c === 37) { while (this.p < this.end && b[this.p] !== 10 && b[this.p] !== 13) this.p++; }
      else break;
    }
  }
  next() {
    this.skip();
    const b = this.b;
    if (this.p >= this.end) return null;
    const c = b[this.p];
    if (c === 40) return { t: 's', v: this.literal() };
    if (c === 60) {
      if (b[this.p + 1] === 60) { this.p += 2; return { t: '<<' }; }
      return { t: 's', v: this.hex() };
    }
    if (c === 62 && b[this.p + 1] === 62) { this.p += 2; return { t: '>>' }; }
    if (c === 91) { this.p++; return { t: '[' }; }
    if (c === 93) { this.p++; return { t: ']' }; }
    if (c === 123 || c === 125 || c === 62 || c === 41) { this.p++; return { t: 'k', v: String.fromCharCode(c) }; }
    if (c === 47) {
      this.p++;
      let s = '';
      while (this.p < this.end && !WS.has(b[this.p]) && !DELIM.has(b[this.p])) {
        if (b[this.p] === 35 && /[0-9a-f]{2}/i.test(String.fromCharCode(b[this.p + 1], b[this.p + 2]))) {
          s += String.fromCharCode(parseInt(String.fromCharCode(b[this.p + 1], b[this.p + 2]), 16)); this.p += 3;
        } else s += String.fromCharCode(b[this.p++]);
      }
      return { t: 'n', v: s };
    }
    let s = '';
    while (this.p < this.end && !WS.has(b[this.p]) && !DELIM.has(b[this.p])) s += String.fromCharCode(b[this.p++]);
    if (!s) { this.p++; return this.next(); }
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(s)) return { t: 'num', v: parseFloat(s) };
    return { t: 'k', v: s };
  }
  literal() {
    const b = this.b; const out = [];
    let depth = 1; this.p++;
    while (this.p < this.end) {
      const c = b[this.p++];
      if (c === 92) {
        const d = b[this.p++];
        const map = { 110: 10, 114: 13, 116: 9, 98: 8, 102: 12, 40: 40, 41: 41, 92: 92 };
        if (d in map) out.push(map[d]);
        else if (d >= 48 && d <= 55) {
          let n = d - 48;
          for (let k = 0; k < 2 && b[this.p] >= 48 && b[this.p] <= 55; k++) n = n * 8 + (b[this.p++] - 48);
          out.push(n & 255);
        } else if (d === 13) { if (b[this.p] === 10) this.p++; }
        else if (d !== 10) out.push(d);
      } else if (c === 40) { depth++; out.push(c); }
      else if (c === 41) { if (--depth === 0) break; out.push(c); }
      else out.push(c);
    }
    return Buffer.from(out);
  }
  hex() {
    const b = this.b; this.p++;
    let s = '';
    while (this.p < this.end && b[this.p] !== 62) { const ch = String.fromCharCode(b[this.p++]); if (/[0-9a-f]/i.test(ch)) s += ch; }
    this.p++;
    if (s.length % 2) s += '0';
    return Buffer.from(s, 'hex');
  }
}

// Parse one value from a lexer. Dicts become {__dict:true, ...}, refs {ref:n}.
function parseValue(lx, tok = lx.next()) {
  if (!tok) return null;
  if (tok.t === '<<') {
    const d = { __dict: true };
    for (;;) {
      const k = lx.next();
      if (!k || k.t === '>>') break;
      if (k.t !== 'n') continue;
      d[k.v] = parseValue(lx);
    }
    return d;
  }
  if (tok.t === '[') {
    const a = [];
    for (;;) {
      const t = lx.next();
      if (!t || t.t === ']') break;
      a.push(parseValue(lx, t));
    }
    return a;
  }
  if (tok.t === 'num') {
    // Look ahead for "n g R".
    const save = lx.p;
    const t2 = lx.next();
    if (t2 && t2.t === 'num') {
      const t3 = lx.next();
      if (t3 && t3.t === 'k' && t3.v === 'R') return { ref: tok.v };
    }
    lx.p = save;
    return tok.v;
  }
  if (tok.t === 'n') return { name: tok.v };
  if (tok.t === 's') return tok.v;
  if (tok.t === 'k') return tok.v === 'true' ? true : tok.v === 'false' ? false : tok.v === 'null' ? null : { kw: tok.v };
  return null;
}

// ---------- document model ----------
function inflate(data) {
  for (const fn of [
    () => zlib.inflateSync(data),
    () => zlib.inflateSync(data, { finishFlush: zlib.constants.Z_SYNC_FLUSH }),
    () => zlib.inflateRawSync(data.subarray(2), { finishFlush: zlib.constants.Z_SYNC_FLUSH })
  ]) { try { const r = fn(); if (r.length) return r; } catch {} }
  return null;
}

function names(v) { return (Array.isArray(v) ? v : [v]).filter(Boolean).map(x => x.name).filter(Boolean); }

class Doc {
  constructor(buf) {
    this.buf = buf;
    this.objs = new Map();
    this.cache = new Map();
    const src = buf.toString('latin1');
    this.src = src;
    const re = /(\d+)\s+(\d+)\s+obj\b/g;
    let m;
    while ((m = re.exec(src))) {
      const num = +m[1];
      const start = m.index + m[0].length;
      const lx = new Lexer(buf, start);
      let value;
      try { value = parseValue(lx); } catch { continue; }
      let stream = null;
      const after = lx.p;
      const sm = /^\s*stream\r?\n/.exec(src.slice(after, after + 20));
      if (sm && value && value.__dict) {
        const dataStart = after + sm[0].length;
        let len = typeof value.Length === 'number' ? value.Length : -1;
        let dataEnd = len >= 0 && src.startsWith('endstream', dataStart + len + (src[dataStart + len] === '\r' ? 2 : src[dataStart + len] === '\n' ? 1 : 0)) ? dataStart + len : -1;
        if (dataEnd < 0) {
          dataEnd = src.indexOf('endstream', dataStart);
          if (dataEnd < 0) dataEnd = src.length;
          while (dataEnd > dataStart && (src[dataEnd - 1] === '\n' || src[dataEnd - 1] === '\r')) dataEnd--;
        }
        stream = buf.subarray(dataStart, dataEnd);
        re.lastIndex = dataEnd;
      } else re.lastIndex = after;
      this.objs.set(num, { value, stream });
    }
    // Objects compressed inside object streams (PDF 1.5+).
    for (const [, o] of [...this.objs]) {
      const d = o.value;
      if (!d || !d.__dict || d.Type?.name !== 'ObjStm' || !o.stream) continue;
      const data = this.decode(o);
      if (!data) continue;
      const first = this.get(d.First), n = this.get(d.N);
      const head = new Lexer(data, 0, first);
      const pairs = [];
      for (let i = 0; i < n; i++) {
        const a = head.next(), b = head.next();
        if (!a || !b) break;
        pairs.push([a.v, b.v]);
      }
      pairs.forEach(([num, off], i) => {
        if (this.objs.has(num) && !this.objs.get(num).fromStm) return;
        const end = i + 1 < pairs.length ? first + pairs[i + 1][1] : data.length;
        try { this.objs.set(num, { value: parseValue(new Lexer(data, first + off, end)), stream: null, fromStm: true }); } catch {}
      });
    }
  }
  get(v, depth = 0) {
    while (v && typeof v === 'object' && 'ref' in v && depth++ < 20) v = this.objs.get(v.ref)?.value;
    return v;
  }
  obj(v) { return v && typeof v === 'object' && 'ref' in v ? this.objs.get(v.ref) : null; }
  decode(o) {
    if (!o?.stream) return null;
    const d = o.value || {};
    const filters = names(this.get(d.Filter));
    let data = o.stream;
    for (const f of filters) {
      if (f === 'FlateDecode' || f === 'Fl') { data = inflate(data); if (!data) return null; }
      else if (f === 'ASCII85Decode' || f === 'A85') data = a85(data);
      else if (f === 'ASCIIHexDecode' || f === 'AHx') data = Buffer.from(data.toString('latin1').replace(/[^0-9a-f]/gi, ''), 'hex');
      else return null; // image and exotic filters carry no text
    }
    const parms = this.get(d.DecodeParms);
    if (parms && this.get(parms.Predictor) >= 10) data = unpredict(data, this.get(parms.Columns) || 1);
    return data;
  }
  pages() {
    const roots = [...this.src.matchAll(/\/Root\s+(\d+)\s+\d+\s+R/g)];
    const out = [];
    const walk = (node, inherited, depth) => {
      node = this.get(node);
      if (!node || depth > 40) return;
      const res = node.Resources ?? inherited;
      if (node.Type?.name === 'Page' || (!node.Kids && node.Contents)) out.push({ node, res });
      else for (const k of this.get(node.Kids) || []) walk(k, res, depth + 1);
    };
    for (let i = roots.length - 1; i >= 0 && !out.length; i--) {
      const cat = this.get({ ref: +roots[i][1] });
      if (cat?.Pages) walk(cat.Pages, null, 0);
    }
    if (!out.length) for (const [, o] of [...this.objs].sort((a, b) => a[0] - b[0])) if (o.value?.Type?.name === 'Page') out.push({ node: o.value, res: o.value.Resources });
    return out;
  }
}

function a85(data) {
  const s = data.toString('latin1').replace(/^<~/, '').replace(/~>[\s\S]*$/, '').replace(/\s+/g, '');
  const out = [];
  let group = [];
  for (const ch of s) {
    if (ch === 'z' && !group.length) { out.push(0, 0, 0, 0); continue; }
    const c = ch.charCodeAt(0) - 33;
    if (c < 0 || c > 84) continue;
    group.push(c);
    if (group.length === 5) {
      let n = 0; for (const g of group) n = n * 85 + g;
      out.push((n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255);
      group = [];
    }
  }
  if (group.length) {
    const k = group.length;
    while (group.length < 5) group.push(84);
    let n = 0; for (const g of group) n = n * 85 + g;
    out.push(...[(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].slice(0, k - 1));
  }
  return Buffer.from(out);
}

function unpredict(data, cols) {
  const rowLen = cols + 1, rows = Math.floor(data.length / rowLen);
  const out = Buffer.alloc(rows * cols);
  let prev = Buffer.alloc(cols);
  for (let r = 0; r < rows; r++) {
    const type = data[r * rowLen], row = data.subarray(r * rowLen + 1, r * rowLen + rowLen), cur = Buffer.alloc(cols);
    for (let i = 0; i < cols; i++) {
      const a = i ? cur[i - 1] : 0, b = prev[i], c = i ? prev[i - 1] : 0;
      const x = row[i];
      cur[i] = type === 1 ? x + a : type === 2 ? x + b : type === 3 ? x + ((a + b) >> 1) : type === 4 ? x + paeth(a, b, c) : x;
    }
    cur.copy(out, r * cols); prev = cur;
  }
  return out;
}
function paeth(a, b, c) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); return pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }

// ---------- fonts ----------
const WIN = { 128: '€', 130: '‚', 131: 'ƒ', 132: '„', 133: '…', 134: '†', 135: '‡', 136: 'ˆ', 137: '‰', 138: 'Š', 139: '‹', 140: 'Œ', 142: 'Ž', 145: '‘', 146: '’', 147: '“', 148: '”', 149: '•', 150: '–', 151: '—', 152: '˜', 153: '™', 154: 'š', 155: '›', 156: 'œ', 158: 'ž', 159: 'Ÿ' };
const GLYPH = { space: ' ', exclam: '!', quotedbl: '"', numbersign: '#', dollar: '$', percent: '%', ampersand: '&', quotesingle: "'", quoteright: '’', quoteleft: '‘', quotedblleft: '“', quotedblright: '”', quotedblbase: '„', quotesinglbase: '‚', parenleft: '(', parenright: ')', asterisk: '*', plus: '+', comma: ',', hyphen: '-', minus: '−', period: '.', slash: '/', zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9', colon: ':', semicolon: ';', less: '<', equal: '=', greater: '>', question: '?', at: '@', bracketleft: '[', backslash: '\\', bracketright: ']', asciicircum: '^', underscore: '_', grave: '`', braceleft: '{', bar: '|', braceright: '}', asciitilde: '~', endash: '–', emdash: '—', bullet: '•', ellipsis: '…', fi: 'fi', fl: 'fl', ff: 'ff', ffi: 'ffi', ffl: 'ffl', dagger: '†', daggerdbl: '‡', section: '§', paragraph: '¶', degree: '°', copyright: '©', registered: '®', trademark: '™', eacute: 'é', egrave: 'è', ecircumflex: 'ê', edieresis: 'ë', aacute: 'á', agrave: 'à', acircumflex: 'â', adieresis: 'ä', odieresis: 'ö', udieresis: 'ü', germandbls: 'ß', ccedilla: 'ç', ntilde: 'ñ', iacute: 'í', oacute: 'ó', uacute: 'ú', dotlessi: 'ı', periodcentered: '·', multiply: '×', divide: '÷', plusminus: '±', guillemotleft: '«', guillemotright: '»', circumflex: 'ˆ', tilde: '˜', dieresis: '¨', acute: '´', cedilla: '¸' };
function glyphToText(name) {
  if (name in GLYPH) return GLYPH[name];
  if (name.length === 1) return name;
  let m = name.match(/^uni([0-9A-F]{4,6})/i) || name.match(/^u([0-9A-F]{4,6})$/i);
  if (m) try { return String.fromCodePoint(parseInt(m[1], 16)); } catch {}
  m = name.match(/^([a-zA-Z])\.\w+$/); if (m) return m[1];
  return '';
}

function parseCMap(data) {
  const lx = new Lexer(data);
  const map = new Map(); const lens = new Set();
  const utf16 = b => { let s = ''; for (let i = 0; i + 1 < b.length; i += 2) s += String.fromCharCode((b[i] << 8) | b[i + 1]); if (b.length % 2) s += String.fromCharCode(b[b.length - 1]); return s; };
  const code = b => b.reduce((n, x) => n * 256 + x, 0);
  let mode = null; const stack = [];
  for (let t; (t = lx.next());) {
    if (t.t === 'k') {
      if (t.v === 'beginbfchar' || t.v === 'beginbfrange' || t.v === 'begincodespacerange') { mode = t.v; stack.length = 0; continue; }
      if (t.v.startsWith('end')) { mode = null; continue; }
    }
    if (!mode) continue;
    if (t.t === '[') { const arr = []; for (let u; (u = lx.next()) && u.t !== ']';) if (u.t === 's') arr.push(u.v); stack.push(arr); }
    else if (t.t === 's') stack.push(t.v);
    else if (t.t === 'n') stack.push(t.v);
    if (mode === 'begincodespacerange' && stack.length === 2) { lens.add(stack[0].length); stack.length = 0; }
    else if (mode === 'beginbfchar' && stack.length === 2) {
      const [src, dst] = stack; lens.add(src.length);
      map.set(src.length + ':' + code(src), typeof dst === 'string' ? glyphToText(dst) : utf16(dst));
      stack.length = 0;
    } else if (mode === 'beginbfrange' && stack.length === 3) {
      const [lo, hi, dst] = stack; lens.add(lo.length);
      const a = code(lo), z = Math.min(code(hi), a + 65535);
      for (let c = a; c <= z; c++) {
        if (Array.isArray(dst)) { if (dst[c - a]) map.set(lo.length + ':' + c, utf16(dst[c - a])); }
        else if (Buffer.isBuffer(dst)) {
          const d = Buffer.from(dst); const off = c - a;
          d[d.length - 1] += off & 255; if (off > 255 && d.length > 1) d[d.length - 2] += off >> 8;
          map.set(lo.length + ':' + c, utf16(d));
        }
      }
      stack.length = 0;
    }
  }
  return { map, lens: [...lens].sort((a, b) => b - a) };
}

// A font turns raw string bytes into [{text, w}] glyph runs, where w is the
// advance width in 1/1000 text-space units (used to place spaces correctly).
const PLAIN = { run: b => [...b].map(c => ({ text: String.fromCharCode(c), w: 500 })) };
function makeFont(doc, fontRef) {
  const f = doc.get(fontRef);
  if (!f) return PLAIN;
  const key = fontRef?.ref ?? f;
  if (doc.cache.has(key)) return doc.cache.get(key);
  const type0 = f.Subtype?.name === 'Type0';
  const tu = doc.obj(f.ToUnicode);
  const cmap = tu ? (() => { const d = doc.decode(tu); return d ? parseCMap(d) : null; })() : null;
  const enc = doc.get(f.Encoding);
  const diffs = new Map();
  const baseWin = enc?.name === 'WinAnsiEncoding' || enc?.BaseEncoding?.name === 'WinAnsiEncoding' || !enc;
  if (enc?.Differences) {
    let c = 0;
    for (const v of doc.get(enc.Differences) || []) { if (typeof v === 'number') c = v; else if (v?.name) { const g = glyphToText(v.name); if (g) diffs.set(c, g); c++; } }
  }
  // Widths: /Widths for simple fonts, /W + /DW on the descendant for Type0.
  const widths = new Map();
  let dw = 500;
  if (type0) {
    const desc = doc.get((doc.get(f.DescendantFonts) || [])[0]) || {};
    dw = typeof doc.get(desc.DW) === 'number' ? doc.get(desc.DW) : 1000;
    const W = doc.get(desc.W) || [];
    for (let i = 0; i < W.length;) {
      const a = doc.get(W[i]), b = doc.get(W[i + 1]);
      if (Array.isArray(b)) { b.forEach((w, k) => widths.set(a + k, doc.get(w))); i += 2; }
      else { const w = doc.get(W[i + 2]); for (let c = a; c <= b && c - a < 65536; c++) widths.set(c, w); i += 3; }
    }
  } else {
    const first = doc.get(f.FirstChar) || 0;
    const W = doc.get(f.Widths) || [];
    W.forEach((w, k) => widths.set(first + k, doc.get(w)));
    const fd = doc.get(f.FontDescriptor);
    dw = (fd && (doc.get(fd.MissingWidth) || doc.get(fd.AvgWidth))) || 500;
    // Type3 glyph widths are in glyph space; scale them to 1/1000 units.
    const fm = doc.get(f.FontMatrix);
    if (f.Subtype?.name === 'Type3' && Array.isArray(fm)) for (const [c, w] of widths) widths.set(c, w * fm[0] * 1000);
  }
  const width = c => { const w = widths.get(c); return typeof w === 'number' ? w : dw; };
  const codeLens = cmap?.lens.length ? cmap.lens : [type0 ? 2 : 1];
  const font = {
    run: b => {
      const out = [];
      for (let i = 0; i < b.length;) {
        let n = codeLens[codeLens.length - 1], c = 0, text;
        for (const len of codeLens) {
          if (i + len > b.length) continue;
          let cc = 0; for (let k = 0; k < len; k++) cc = cc * 256 + b[i + k];
          const v = cmap?.map.get(len + ':' + cc);
          if (v !== undefined || len === codeLens[codeLens.length - 1]) { n = len; c = cc; text = v; break; }
        }
        if (i + n > b.length) break;
        if (text === undefined) {
          if (type0) text = ''; // glyph id with no Unicode mapping
          else text = diffs.has(c) ? diffs.get(c) : baseWin && WIN[c] ? WIN[c] : String.fromCharCode(c);
        }
        out.push({ text, w: width(c) });
        i += n;
      }
      return out;
    }
  };
  doc.cache.set(key, font);
  return font;
}

// ---------- content streams ----------
function runContent(doc, data, resources, lines, depth = 0) {
  if (!data || depth > 4) return;
  const res = doc.get(resources) || {};
  const fonts = doc.get(res.Font) || {};
  const xobjs = doc.get(res.XObject) || {};
  const lx = new Lexer(data);
  const ops = [];
  let font = PLAIN;
  // Line-matrix origin (x,y) in page units plus the text matrix scale, so
  // Td offsets (text space) and Tm positions (page space) share one unit.
  // cx is the pen position after the last glyph drawn on this line.
  let x = 0, y = 0, cx = 0, sa = 1, sd = 1, lead = 0, tfs = 10, tc = 0, tw = 0, th = 1;
  const fsz = () => Math.max(1, Math.abs(tfs * sd));
  let line = null;
  const tol = () => Math.max(1, fsz() * 0.3);
  const emit = s => {
    if (!s) return;
    if (!line || Math.abs(line.y - y) > tol()) { line = { y, fs: fsz(), text: '', end: cx }; lines.push(line); }
    else if (cx - line.end > fsz() * 0.18 && !/\s$/.test(line.text) && !/^\s/.test(s)) line.text += ' ';
    line.text += s;
  };
  const draw = buf => {
    const glyphs = font.run(buf);
    let s = '';
    const startX = cx;
    for (const g of glyphs) {
      s += g.text;
      cx += ((g.w / 1000) * tfs + tc + (g.text === ' ' ? tw : 0)) * th * sa;
    }
    const endX = cx;
    cx = startX;
    emit(s);
    cx = endX;
    if (line) line.end = cx;
  };
  const moveTo = (nx, ny) => { x = nx; y = ny; cx = nx; };
  const nextLine = () => moveTo(x, y - (lead || tfs * 1.2) * sd);
  for (let t; (t = lx.next());) {
    if (t.t !== 'k') {
      if (t.t === '<<' || t.t === '[') { ops.push(parseValue(lx, t)); continue; }
      ops.push(t.t === 'n' ? { name: t.v } : t.v);
      continue;
    }
    const op = t.v;
    const n = i => ops[ops.length - i];
    switch (op) {
      case 'BT': x = 0; y = 0; cx = 0; sa = 1; sd = 1; break;
      case 'Tc': tc = n(1) || 0; break;
      case 'Tw': tw = n(1) || 0; break;
      case 'Tz': th = (n(1) ?? 100) / 100; break;
      case 'Tf': { const name = n(2)?.name; tfs = Math.abs(n(1)) || tfs; if (name) font = makeFont(doc, fonts[name]); break; }
      case 'TL': lead = n(1) || lead; break;
      case 'Td': moveTo(x + (n(2) || 0) * sa, y + (n(1) || 0) * sd); break;
      case 'TD': lead = -(n(1) || 0); moveTo(x + (n(2) || 0) * sa, y + (n(1) || 0) * sd); break;
      case 'Tm': { const a = ops.slice(-6); sa = Math.hypot(a[0] || 0, a[1] || 0) || 1; sd = Math.hypot(a[2] || 0, a[3] || 0) || 1; moveTo(a[4] || 0, a[5] || 0); break; }
      case 'T*': nextLine(); break;
      case 'Tj': if (Buffer.isBuffer(n(1))) draw(n(1)); break;
      case "'": nextLine(); if (Buffer.isBuffer(n(1))) draw(n(1)); break;
      case '"': tw = n(3) || 0; tc = n(2) || 0; nextLine(); if (Buffer.isBuffer(n(1))) draw(n(1)); break;
      case 'TJ': {
        const arr = n(1);
        if (Array.isArray(arr)) {
          for (const v of arr) {
            if (Buffer.isBuffer(v)) draw(v);
            else if (typeof v === 'number') cx -= (v / 1000) * tfs * th * sa;
          }
        }
        break;
      }
      case 'Do': {
        const name = ops[ops.length - 1]?.name;
        const xo = name && doc.obj(xobjs[name]);
        if (xo?.value?.Subtype?.name === 'Form') {
          runContent(doc, doc.decode(xo), xo.value.Resources || resources, lines, depth + 1);
          line = null;
        }
        break;
      }
      case 'BI': { // inline image: skip to EI
        const idx = data.indexOf('EI', lx.p);
        lx.p = idx < 0 ? data.length : idx + 2;
        break;
      }
    }
    ops.length = 0;
  }
}

export function builtinPdfText(buf) {
  const doc = new Doc(buf);
  const pages = [];
  for (const { node, res } of doc.pages().slice(0, 300)) {
    const contents = doc.get(node.Contents);
    const parts = Array.isArray(contents) ? contents : [node.Contents];
    const datas = parts.map(p => doc.decode(doc.obj(p))).filter(Boolean);
    if (!datas.length) { pages.push(''); continue; }
    const lines = [];
    runContent(doc, Buffer.concat(datas.flatMap(d => [d, Buffer.from('\n')])), res, lines);
    pages.push(layoutLines(lines));
  }
  return pages.join('\f');
}

// Lines in content order -> text with blank lines at paragraph gaps.
function layoutLines(lines) {
  const ls = lines.map(l => ({ ...l, text: l.text.replace(/\s+/g, ' ').trim() })).filter(l => l.text);
  if (!ls.length) return '';
  const gaps = [];
  for (let i = 1; i < ls.length; i++) { const g = ls[i - 1].y - ls[i].y; if (g > 0) gaps.push(g); }
  gaps.sort((a, b) => a - b);
  const typical = gaps.length ? gaps[Math.floor(gaps.length * 0.4)] : 12;
  let out = ls[0].text;
  for (let i = 1; i < ls.length; i++) {
    const g = ls[i - 1].y - ls[i].y;
    const para = g > typical * 1.45 || g < -typical * 2 || Math.abs(ls[i].fs - ls[i - 1].fs) > 1.5;
    out += (para ? '\n\n' : '\n') + ls[i].text;
  }
  return out;
}

// ---------- pdftotext ----------
let pdftotextPath;
export function findPdftotext() {
  if (pdftotextPath !== undefined) return pdftotextPath;
  const exe = process.platform === 'win32' ? 'pdftotext.exe' : 'pdftotext';
  const candidates = [process.env.THREADLINE_PDFTOTEXT, ...(process.env.PATH || '').split(path.delimiter).map(d => d && path.join(d, exe))];
  if (process.platform === 'win32') candidates.push('C:\\Program Files\\poppler\\Library\\bin\\pdftotext.exe', 'C:\\Program Files\\Git\\mingw64\\bin\\pdftotext.exe', 'C:\\Program Files\\Git\\usr\\bin\\pdftotext.exe');
  pdftotextPath = candidates.find(p => p && existsSync(p)) || null;
  return pdftotextPath;
}

async function runPdftotext(tool, buf, signal) {
  const file = path.join(os.tmpdir(), `threadline-${randomUUID()}.pdf`);
  await writeFile(file, buf);
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(tool, ['-enc', 'UTF-8', '-l', '300', file, '-'], { windowsHide: true, signal });
      let out = '';
      const timer = setTimeout(() => child.kill(), 30000);
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', c => { out += c; if (out.length > 3_000_000) child.kill(); });
      child.stderr.resume();
      child.on('error', reject);
      child.on('close', code => { clearTimeout(timer); code === 0 ? resolve(out) : reject(Error('pdftotext failed')); });
    });
  } finally { await rm(file, { force: true }); }
}

// ---------- text -> article ----------
export function pdfTextToParagraphs(text) {
  const blocks = [];
  for (const page of text.split('\f')) {
    for (const block of page.split(/\n\s*\n/)) {
      const lines = block.split('\n').map(l => l.trim()).filter(Boolean);
      if (!lines.length) continue;
      let s = '';
      for (const l of lines) {
        if (s.endsWith('-') && /^[a-z]/.test(l) && /[a-z]-$/.test(s)) s = s.slice(0, -1) + l;
        else s += (s ? ' ' : '') + l;
      }
      blocks.push(squash(s).normalize('NFKC'));
    }
  }
  // Drop running headers/footers and page numbers that repeat on many pages.
  const counts = new Map();
  for (const b of blocks) if (b.length < 90) counts.set(b, (counts.get(b) || 0) + 1);
  const paragraphs = [];
  let chars = 0, truncated = false;
  for (const b of blocks) {
    if (/^\d{1,4}$/.test(b) || (b.length < 90 && counts.get(b) > 2)) continue;
    if (b.length < 40 && !/^[A-Z0-9][^.]{2,80}$/.test(b)) continue;
    if (chars + b.length > LONG_MAX_CHARS) { truncated = true; break; }
    chars += b.length;
    paragraphs.push({ id: 'p' + (paragraphs.length + 1), text: b, heading: b.length < 80 && !/[.,;:]$/.test(b) && /^[A-Z0-9]/.test(b) });
  }
  return { paragraphs, truncated };
}

export async function pdfToArticle(buf, { url = '', name = '', signal } = {}) {
  if (buf.subarray(0, 1024).indexOf('%PDF') < 0) throw Error('That file is not a PDF.');
  let text = '';
  const tool = findPdftotext();
  if (tool) { try { text = await runPdftotext(tool, buf, signal); } catch {} }
  let engine = tool && text.trim().length > 200 ? 'pdftotext' : 'built-in';
  if (engine === 'built-in') {
    try { text = builtinPdfText(buf); } catch { text = ''; }
  }
  const { paragraphs, truncated } = pdfTextToParagraphs(text);
  const body = paragraphs.filter(p => !p.heading);
  if (body.length < 1) throw Error('No selectable text was found in this PDF. It may be a scanned image.');
  const links = [];
  const seen = new Set();
  for (const m of text.matchAll(/https?:\/\/[^\s<>"')\]]+/g)) {
    const u = m[0].replace(/[.,;:]+$/, '');
    if (!seen.has(u)) { seen.add(u); links.push({ url: u, label: truncate(u.replace(/^https?:\/\/(www\.)?/, ''), 80), inText: true }); }
  }
  // Also pick up link annotations (/URI) that are not printed on the page.
  for (const m of buf.toString('latin1').matchAll(/\/URI\s*\((https?:[^)]{4,400})\)/g)) {
    if (!seen.has(m[1])) { seen.add(m[1]); links.push({ url: m[1], label: truncate(m[1].replace(/^https?:\/\/(www\.)?/, ''), 80), inText: false }); }
  }
  const title = name.replace(/\.pdf$/i, '').replace(/[_]+/g, ' ').trim() || paragraphs.find(p => p.heading)?.text || paragraphs[0].text;
  return { kind: 'pdf', title: truncate(title, 200), description: '', siteName: '', paragraphs, links: links.slice(0, 50), truncated, engine, url };
}
