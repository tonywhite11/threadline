// Outbound fetching for *sources* (web pages, PDFs, YouTube). Every hop is
// resolved and checked so a page can never steer the app at your router,
// localhost, or other private network addresses.
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';
import { isIP } from 'node:net';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36 Threadline/1.0';
const allowPrivate = () => process.env.THREADLINE_ALLOW_PRIVATE === '1';

export function isPublicIP(address) {
  const v = isIP(address);
  if (!v) return false;
  if (v === 6) {
    const a = address.toLowerCase();
    const mapped = a.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPublicIP(mapped[1]);
    if (a === '::' || a === '::1') return false;
    // Global unicast is 2000::/3, minus documentation and transition ranges.
    if (!/^[23][0-9a-f]{0,3}:/.test(a)) return false;
    return !/^2001:(0?db8|0{0,3}0?:|0{0,3}2:|0{0,3}10:|0{0,3}20:)|^2002:|^3fff:/.test(a);
  }
  const [a, b, c] = address.split('.').map(Number);
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)))) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  return true;
}

async function resolvePublic(hostname, signal) {
  const host = hostname.replace(/^\[|\]$/g, '');
  if (!allowPrivate() && (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal'))) {
    throw Error('Only public websites can be explored, not local network addresses.');
  }
  const lookup = dns.lookup(host, { all: true, verbatim: true });
  const addresses = await Promise.race([
    lookup,
    new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
  ]);
  if (!addresses.length) throw Error(`Could not find ${host}.`);
  if (!allowPrivate() && addresses.some(a => !isPublicIP(a.address))) throw Error('That address points to a private network, so it was not opened.');
  return addresses.find(a => a.family === 4) || addresses[0];
}

/**
 * Fetch a public URL with redirect checks, size limit and an overall deadline.
 * @returns {Promise<{url:string,status:number,type:string,body:Buffer}>}
 */
export async function safeFetch(raw, { signal, method = 'GET', headers = {}, body, accept, maxBytes = 12_000_000, timeoutMs = 30000, allowStatus = false } = {}) {
  const deadline = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
  try {
    return await hop(raw, combined, 0, { method, headers, body, accept, maxBytes, allowStatus });
  } catch (e) {
    if (deadline.aborted && !signal?.aborted) throw Error('The website took too long to respond.');
    throw e;
  }
}

async function hop(raw, signal, redirects, opts) {
  signal.throwIfAborted();
  if (redirects > 6) throw Error('The link redirected too many times.');
  const url = new URL(raw);
  if (!/^https?:$/.test(url.protocol)) throw Error('Only http and https links can be opened.');
  const chosen = await resolvePublic(url.hostname, signal);
  return new Promise((resolve, reject) => {
    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.request(url, {
      method: opts.method,
      signal,
      headers: {
        'User-Agent': UA,
        'Accept': opts.accept || 'text/html,application/xhtml+xml,text/plain;q=0.9,application/pdf;q=0.8,*/*;q=0.5',
        'Accept-Language': 'en-US,en;q=0.9',
        'Accept-Encoding': 'gzip, deflate, br',
        ...opts.headers
      },
      lookup: (_h, o, cb) => o.all ? cb(null, [chosen]) : cb(null, chosen.address, chosen.family)
    }, res => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode)) {
        res.resume();
        const loc = res.headers.location;
        if (!loc) return reject(Error('The website sent a redirect with no destination.'));
        let next;
        try { next = new URL(loc, url).href; } catch { return reject(Error('The website sent an invalid redirect.')); }
        const keep = res.statusCode === 307 || res.statusCode === 308;
        return hop(next, signal, redirects + 1, keep ? opts : { ...opts, method: 'GET', body: undefined }).then(resolve, reject);
      }
      if (!opts.allowStatus && (res.statusCode < 200 || res.statusCode >= 300)) {
        res.resume();
        const why = res.statusCode === 403 || res.statusCode === 429 ? ' The site may block automated readers.' : '';
        return reject(Error(`The website answered with HTTP ${res.statusCode}.${why}`));
      }
      let stream = res;
      const enc = (res.headers['content-encoding'] || '').toLowerCase();
      if (enc === 'gzip' || enc === 'x-gzip') stream = res.pipe(zlib.createGunzip());
      else if (enc === 'deflate') stream = res.pipe(zlib.createInflate());
      else if (enc === 'br') stream = res.pipe(zlib.createBrotliDecompress());
      const chunks = [];
      let size = 0;
      stream.on('data', c => {
        size += c.length;
        if (size > opts.maxBytes) { req.destroy(Error(`The page is larger than the ${Math.round(opts.maxBytes / 1e6)} MB reading limit.`)); return; }
        chunks.push(c);
      });
      stream.on('error', reject);
      stream.on('end', () => resolve({ url: url.href, status: res.statusCode, type: String(res.headers['content-type'] || ''), body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    if (opts.body) req.end(opts.body); else req.end();
  });
}

export function decodeBody(page) {
  const charset = page.type.match(/charset=["']?([\w-]+)/i)?.[1]
    || page.body.subarray(0, 2048).toString('latin1').match(/<meta[^>]+charset=["']?([\w-]+)/i)?.[1]
    || 'utf-8';
  try { return new TextDecoder(charset).decode(page.body); } catch { return page.body.toString('utf8'); }
}
