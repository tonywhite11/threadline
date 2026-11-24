// YouTube videos -> timestamped transcript paragraphs, with no API key.
// Captions come from YouTube's own caption tracks (manual or auto-generated).
import { safeFetch, decodeBody } from './net.mjs';
import { decodeEntities, squash, truncate } from './text.mjs';
import { LONG_MAX_CHARS as MAX_CHARS, normalizeURL } from './extract.mjs';

export function youtubeId(raw) {
  let u;
  try { u = new URL(/^[a-z]+:/i.test(raw) ? raw : 'https://' + raw); } catch { return null; }
  const host = u.hostname.replace(/^(www|m|music)\./, '');
  if (host === 'youtu.be') return valid(u.pathname.slice(1).split('/')[0]);
  if (host !== 'youtube.com' && host !== 'youtube-nocookie.com') return null;
  if (u.pathname === '/watch') return valid(u.searchParams.get('v'));
  const m = u.pathname.match(/^\/(shorts|embed|live|v)\/([\w-]{11})/);
  return m ? valid(m[2]) : null;
}
const valid = id => (id && /^[\w-]{11}$/.test(id) ? id : null);

export const fmtTime = s => {
  s = Math.floor(s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(sec).padStart(2, '0');
};

function pickTrack(tracks) {
  if (!tracks?.length) return null;
  const score = t => {
    const lang = (t.languageCode || '').toLowerCase();
    let s = 0;
    if (lang === 'en' || lang.startsWith('en-')) s += 10;
    if (t.kind !== 'asr') s += 5; // prefer human captions
    return s;
  };
  return [...tracks].sort((a, b) => score(b) - score(a))[0];
}

// Parse either json3 or the XML timedtext formats into [{start, text}].
export function parseCaptions(body) {
  const out = [];
  const trimmed = body.trim();
  if (trimmed.startsWith('{')) {
    const j = JSON.parse(trimmed);
    for (const ev of j.events || []) {
      if (!ev.segs) continue;
      const text = ev.segs.map(s => s.utf8 || '').join('');
      if (text.trim()) out.push({ start: (ev.tStartMs || 0) / 1000, text });
    }
    return out;
  }
  for (const m of trimmed.matchAll(/<(?:text|p)\b([^>]*)>([\s\S]*?)<\/(?:text|p)>/g)) {
    const a = m[1];
    const start = a.match(/\bstart="([\d.]+)"/) ? parseFloat(a.match(/\bstart="([\d.]+)"/)[1]) : a.match(/\bt="(\d+)"/) ? parseInt(a.match(/\bt="(\d+)"/)[1], 10) / 1000 : 0;
    const text = decodeEntities(decodeEntities(m[2].replace(/<[^>]+>/g, '')));
    if (text.trim()) out.push({ start, text });
  }
  return out;
}

// Group caption lines into ~45 second paragraphs, breaking at sentence ends.
export function captionsToParagraphs(caps, videoId) {
  const paragraphs = [];
  let cur = null, chars = 0, truncated = false;
  const push = () => {
    if (!cur) return;
    const text = squash(cur.text.replace(/\[(music|applause|laughter)\]/gi, ' ')).normalize('NFKC');
    if (text.length > 20) {
      if (chars + text.length > MAX_CHARS) truncated = true;
      else {
        chars += text.length;
        paragraphs.push({ id: 'p' + (paragraphs.length + 1), text, heading: false, t: Math.floor(cur.start), label: fmtTime(cur.start), href: `https://www.youtube.com/watch?v=${videoId}&t=${Math.floor(cur.start)}s` });
      }
    }
    cur = null;
  };
  for (const c of caps) {
    if (truncated) break;
    if (!cur) cur = { start: c.start, text: '' };
    cur.text += ' ' + c.text.replace(/\n/g, ' ');
    const span = c.start - cur.start;
    if ((span > 45 && /[.!?]["')\]]?\s*$/.test(c.text.trim())) || span > 75) push();
  }
  push();
  return { paragraphs, truncated };
}

async function playerViaInnertube(videoId, signal) {
  // The Android client returns caption URLs that do not need a proof token.
  const body = JSON.stringify({
    context: { client: { clientName: 'ANDROID', clientVersion: '20.10.38', androidSdkVersion: 30, hl: 'en', gl: 'US' } },
    videoId, contentCheckOk: true, racyCheckOk: true
  });
  const res = await safeFetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
    signal, method: 'POST', body, accept: 'application/json',
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'com.google.android.youtube/20.10.38 (Linux; U; Android 11) gzip', 'X-YouTube-Client-Name': '3', 'X-YouTube-Client-Version': '20.10.38' }
  });
  return JSON.parse(res.body.toString('utf8'));
}

async function playerViaWatchPage(videoId, signal) {
  const page = await safeFetch(`https://www.youtube.com/watch?v=${videoId}&hl=en`, { signal, headers: { Cookie: 'CONSENT=YES+1' } });
  const html = decodeBody(page);
  const m = html.match(/ytInitialPlayerResponse\s*=\s*(\{[\s\S]+?\})\s*;\s*(?:var\s|<\/script>)/);
  if (!m) throw Error('Could not read the video page.');
  return JSON.parse(m[1]);
}

export async function youtubeToArticle(raw, { signal } = {}) {
  const videoId = youtubeId(raw);
  if (!videoId) throw Error('That is not a YouTube video link.');
  let player = null, caps = [];
  const errors = [];
  for (const get of [playerViaInnertube, playerViaWatchPage]) {
    try {
      player = await get(videoId, signal);
      const tracks = player?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
      const track = pickTrack(tracks);
      if (!track?.baseUrl) { errors.push('no captions listed'); continue; }
      const url = new URL(track.baseUrl, 'https://www.youtube.com');
      url.searchParams.delete('fmt');
      const xml = await safeFetch(url.href, { signal, accept: '*/*' });
      caps = parseCaptions(xml.body.toString('utf8'));
      if (caps.length) break;
      url.searchParams.set('fmt', 'json3');
      const js = await safeFetch(url.href, { signal, accept: '*/*' });
      caps = parseCaptions(js.body.toString('utf8'));
      if (caps.length) break;
      errors.push('empty caption track');
    } catch (e) {
      if (signal?.aborted) throw e;
      errors.push(e.message);
    }
  }
  const details = player?.videoDetails || {};
  if (!caps.length) {
    const status = player?.playabilityStatus?.status;
    if (status && status !== 'OK') throw Error(`YouTube reports this video as ${status.toLowerCase().replace(/_/g, ' ')}.`);
    throw Error('No transcript is available for this video. Paste the transcript into the Text tab instead.');
  }
  const { paragraphs, truncated } = captionsToParagraphs(caps, videoId);
  const desc = String(details.shortDescription || '');
  const links = [];
  const seen = new Set();
  for (const m of desc.matchAll(/https?:\/\/[^\s<>"')\]]+/g)) {
    let url;
    try { url = normalizeURL(m[0].replace(/[.,;:]+$/, '')); } catch { continue; }
    if (seen.has(url) || /patreon\.com|instagram\.com|twitter\.com|x\.com\/|tiktok\.com|discord\.(gg|com)|facebook\.com|amzn\.to|bit\.ly\/.*(merch|shop)/i.test(url)) continue;
    seen.add(url);
    // Use the text before the link on its line as a readable label.
    const lineStart = desc.lastIndexOf('\n', m.index) + 1;
    const before = squash(desc.slice(lineStart, m.index).replace(/[:\-–—|•]+\s*$/, ''));
    links.push({ url, label: truncate(before || url.replace(/^https?:\/\/(www\.)?/, ''), 100), inText: true });
  }
  return {
    kind: 'youtube',
    videoId,
    title: truncate(squash(details.title || 'YouTube video'), 200),
    description: truncate(squash(desc), 400),
    siteName: details.author ? `YouTube · ${details.author}` : 'YouTube',
    paragraphs,
    links: links.slice(0, 40),
    truncated,
    url: `https://www.youtube.com/watch?v=${videoId}`
  };
}
