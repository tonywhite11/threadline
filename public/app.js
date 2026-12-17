// Threadline UI. Plain browser APIs; all source text is inserted with
// textContent, never as HTML.
import { createGraph, KIND_COLORS } from './graph.js';

const $ = s => document.querySelector(s);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
const safeHref = u => { try { const x = new URL(u); return /^https?:$/.test(x.protocol) ? x.href : null; } catch { return null; } };
const KIND_LABEL = { evidence: 'Evidence', claim: 'Claim', context: 'Context', caveat: 'Caveat' };
const SOURCE_LABEL = { web: 'Web page', youtube: 'YouTube', pdf: 'PDF', text: 'Text' };

const state = {
  settings: null,
  kind: 'url',           // composer tab
  pdf: null,             // {name, data}
  text: { title: '', body: '' },
  linkMode: 'smart',
  map: null,             // {id,title,nodes,edges,usage,status}
  selected: null,        // node id
  insight: null,         // insight index in selected node
  running: false,
  aborter: null,
  maps: [],
  logs: [],
  panel: null,           // 'synthesis' | 'ask' when a map-level panel is open
  back: null,            // panel to return to from a cited source
  hl: null,              // {node, paragraphId, start, end}: quote cited in an answer
  aiBusy: null,          // 'synthesize' | 'ask' while a request runs
  replay: null           // replay timer state
};

const graph = createGraph($('#graph'), {
  tipHost: $('#stage'),
  onSelect: id => select(id, null),
  onInsight: (id, i) => select(id, i),
  onBackground: () => { if (state.selected) select(null); }
});

// ---------- API ----------
// The web demo (scripts/build-demo.mjs) has no server: saved maps are static
// JSON next to the page, and anything that needs the AI or the disk is refused.
const DEMO = !!window.THREADLINE_DEMO;
// Hosted online (server says so): private per-visitor session, no Ollama, no custom endpoints.
let HOSTED = false;
const PROVIDER_IDS = () => (HOSTED ? ['claude', 'openai'] : ['claude', 'openai', 'ollama']);
const DEMO_MSG = 'This is a read-only demo. Run Threadline on your own computer to map new sources.';
const DEMO_SETTINGS = {
  provider: 'claude', models: { claude: 'claude-sonnet-5', openai: '', ollama: '' },
  providers: { claude: { label: 'Claude' }, openai: { label: 'OpenAI' }, ollama: { label: 'Ollama (local)' } },
  keys: { claude: { set: true }, openai: { set: false } },
  depth: 1, perPage: 3, maxPages: 31, linkMode: 'smart', openaiBaseUrl: '', ollamaHost: '', ollamaContext: 0
};
async function demoApi(path, opts) {
  if ((opts.method || 'GET').toUpperCase() === 'GET') {
    if (path === '/api/settings') return DEMO_SETTINGS;
    if (path === '/api/health') return { version: 'demo', pdftotext: false };
    const m = path === '/api/maps' ? ['index'] : path.match(/^\/api\/maps\/([\w-]+)$/)?.slice(1);
    if (m) {
      const res = await fetch(`maps/${m[0]}.json`);
      if (!res.ok) throw Error('Map not found.');
      return res.json();
    }
  }
  throw Error(DEMO_MSG);
}
async function api(path, opts = {}) {
  if (DEMO) return demoApi(path, opts);
  const res = await fetch(path, { ...opts, headers: { 'content-type': 'application/json', ...(opts.headers || {}) } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(Error(data.error || `Request failed (${res.status})`), { data });
  return data;
}

// ---------- toast ----------
let toastTimer;
function toast(msg, kind = '') {
  const t = $('#toast');
  t.textContent = msg; t.className = 'toast ' + kind; t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, kind === 'error' ? 6500 : 3200);
}

// ---------- settings / provider ----------
function providerLabel(s = state.settings) {
  if (!s) return '…';
  const p = s.provider, model = s.models[p] || (p === 'ollama' ? 'choose a model' : '');
  return `${s.providers[p].label.replace(' (local)', '')} · ${model}`;
}
function providerReady(s = state.settings, p = s?.provider) {
  if (!s) return false;
  if (p === 'ollama') return !!s.models.ollama;
  if (p === 'openai' && !/api\.openai\.com/.test(s.openaiBaseUrl)) return !!s.models.openai;
  return s.keys[p]?.set && !!s.models[p];
}
function renderProvider() {
  const s = state.settings;
  $('#providerLabel').textContent = providerLabel();
  const dot = $('#providerBtn .pdot');
  dot.className = 'pdot ' + (providerReady() ? s.provider : 'warn');
  $('#providerBtn').title = providerReady() ? 'AI provider' : 'Finish setup in Settings';
  $('#depth').value = String(s.depth);
  $('#perPage').value = String(s.perPage);
  state.linkMode = s.linkMode;
  renderLinkMode();
}
async function loadSettings() {
  state.settings = await api('/api/settings');
  renderProvider();
}
function renderLinkMode() {
  const b = $('#linkMode');
  b.classList.toggle('on', state.linkMode === 'smart');
  $('#linkModeLabel').textContent = state.linkMode === 'smart' ? 'Smart links' : 'Fast links';
}
$('#linkMode').addEventListener('click', () => { state.linkMode = state.linkMode === 'smart' ? 'fast' : 'smart'; renderLinkMode(); });

// provider quick menu
$('#providerBtn').addEventListener('click', ev => {
  ev.stopPropagation();
  const m = $('#providerMenu');
  if (!m.hidden) { m.hidden = true; return; }
  m.replaceChildren();
  for (const p of PROVIDER_IDS()) {
    const s = state.settings;
    const b = el('button');
    const d = el('span', 'pdot ' + (providerReady(s, p) ? p : 'warn'));
    const t = el('span');
    t.append(el('span', '', s.providers[p].label));
    t.append(el('small', '', providerReady(s, p) ? (s.models[p] || '') : p === 'ollama' ? 'Choose a local model in Settings' : 'Add an API key in Settings'));
    b.append(d, t);
    if (s.provider === p) b.append(el('span', 'check', '✓'));
    b.addEventListener('click', async () => {
      m.hidden = true;
      if (!providerReady(s, p)) { openSettings(p); return; }
      state.settings = await api('/api/settings', { method: 'PUT', body: JSON.stringify({ provider: p }) });
      renderProvider();
      toast(`Using ${providerLabel()}`);
    });
    m.append(b);
  }
  m.append(el('hr'));
  const set = el('button', '', 'Settings…');
  set.addEventListener('click', () => { m.hidden = true; openSettings(); });
  m.append(set);
  m.hidden = false;
});
document.addEventListener('click', () => { $('#providerMenu').hidden = true; });

// ---------- settings modal ----------
let draft = null, drafTab = 'claude';
const modelCache = {};
const PDESC = { claude: 'Anthropic API', openai: 'OpenAI or compatible', ollama: 'Runs on this PC · free' };
function openSettings(tab) {
  const s = state.settings;
  draft = { provider: s.provider, models: { ...s.models }, keys: {}, openaiBaseUrl: s.openaiBaseUrl, ollamaHost: s.ollamaHost, ollamaContext: s.ollamaContext, removeKeys: {} };
  drafTab = tab || s.provider;
  if (HOSTED && drafTab === 'ollama') drafTab = 'claude';
  $('#sDepth').value = String(s.depth);
  $('#sPerPage').value = String(s.perPage);
  $('#sMaxPages').value = String(s.maxPages);
  $('#sLinkMode').value = s.linkMode;
  api('/api/health').then(h => {
    $('#pdfHint').textContent = `Threadline v${h.version} · ` + (h.pdftotext ? 'PDF reader: Poppler pdftotext found — best quality.' : 'PDF reader: built-in. For complex PDFs, installing Poppler (pdftotext) improves results.');
  }).catch(() => {});
  renderPTabs();
  $('#settingsModal').hidden = false;
}
function renderPTabs() {
  const s = state.settings;
  const tabs = $('#ptabs');
  tabs.replaceChildren();
  for (const p of PROVIDER_IDS()) {
    const b = el('button', 'ptab' + (drafTab === p ? ' sel' : ''));
    b.type = 'button';
    const head = el('b');
    head.append(el('span', 'pdot ' + p), el('span', '', s.providers[p].label.replace(' (local)', '')));
    if (draft.provider === p) head.append(el('span', 'def', 'Default'));
    b.append(head, el('small', '', PDESC[p]));
    b.addEventListener('click', () => { drafTab = p; renderPTabs(); });
    tabs.append(b);
  }
  renderPPanel();
}
function renderPPanel() {
  const s = state.settings, p = drafTab;
  const panel = $('#ppanel');
  panel.replaceChildren();
  if (p !== 'ollama') {
    const lab = el('label', '', p === 'claude' ? 'Claude API key' : 'OpenAI API key');
    const inp = el('input'); inp.type = 'password'; inp.autocomplete = 'off'; inp.spellcheck = false;
    inp.placeholder = s.keys[p].set && !draft.removeKeys[p] ? `Saved (${s.keys[p].hint}) — paste to replace` : p === 'claude' ? 'sk-ant-…' : 'sk-…';
    inp.value = draft.keys[p] || '';
    inp.addEventListener('input', () => { draft.keys[p] = inp.value.trim(); });
    lab.append(inp);
    panel.append(lab);
    const line = el('div', 'keyline');
    if (s.keys[p].set && !draft.removeKeys[p]) {
      line.append(el('span', 'ok', '● Key saved'), el('span', '', HOSTED ? 'for this session only, never written to disk' : s.keys[p].source === 'environment' ? `from ${s.providers[p].env}` : 'stored locally in data/settings.json'));
      if (s.keys[p].source === 'settings') {
        const rm = el('button', '', 'Remove');
        rm.type = 'button';
        rm.addEventListener('click', () => { draft.removeKeys[p] = true; renderPPanel(); });
        line.append(rm);
      }
    } else line.append(el('span', '', p === 'claude' ? 'Get a key at console.anthropic.com' : 'Get a key at platform.openai.com'));
    panel.append(line);
    if (HOSTED) panel.append(el('div', 'hint', 'Your key is used only for your own maps in this browser session. It is never saved to disk, never shown to anyone, and is deleted when the session ends.'));
  }
  if (p === 'openai' && !HOSTED) {
    const lab = el('label', '', 'Base URL (change for OpenRouter, LM Studio or other compatible servers)');
    const inp = el('input'); inp.value = draft.openaiBaseUrl; inp.spellcheck = false;
    inp.addEventListener('input', () => { draft.openaiBaseUrl = inp.value; });
    lab.append(inp); panel.append(lab);
  }
  if (p === 'ollama') {
    const row = el('div', 'grid2');
    const l1 = el('label', '', 'Ollama address'); const i1 = el('input'); i1.value = draft.ollamaHost; i1.addEventListener('input', () => { draft.ollamaHost = i1.value; }); l1.append(i1);
    const l2 = el('label', '', 'Context size (tokens)'); const i2 = el('select');
    for (const n of [8192, 16384, 32768, 65536, 131072]) { const o = el('option', '', n.toLocaleString()); o.value = n; i2.append(o); }
    i2.value = String(draft.ollamaContext); i2.addEventListener('change', () => { draft.ollamaContext = +i2.value; }); l2.append(i2);
    row.append(l1, l2); panel.append(row);
    panel.append(el('div', 'hint', 'Bigger context reads more of long pages but needs more memory. Local runs analyze one page at a time.'));
  }
  // model picker: a real dropdown once models are listed, plus a custom id box
  const lab = el('label', '', 'Model');
  const row = el('div', 'row');
  const pick = el('select');
  const custom = el('input');
  custom.value = draft.models[p] || '';
  custom.placeholder = p === 'ollama' ? 'e.g. qwen3:14b' : `Model id, e.g. ${s.providers[p].defaultModel}`;
  custom.spellcheck = false;
  custom.addEventListener('input', () => { draft.models[p] = custom.value.trim(); });
  const load = el('button', 'ghost', p === 'ollama' ? 'Find local models' : 'Test & list models');
  load.type = 'button';
  const out = el('div', 'test-out');
  const GROUPS = { recommended: 'Recommended', other: 'Other current models', legacy: 'Older models', snapshot: 'Dated snapshots & previews' };
  let showOld = false;
  const oldToggle = el('label', 'check small');
  const oldCb = el('input'); oldCb.type = 'checkbox';
  oldToggle.append(oldCb, el('span', '', 'Show older models and dated snapshots'));
  oldToggle.hidden = true;
  const fillPick = models => {
    const cur = draft.models[p] || '';
    const visible = models.filter(m => showOld || m.group === 'recommended' || m.group === 'other' || !m.group || m.id === cur);
    const hiddenCount = models.length - visible.length;
    oldToggle.hidden = !models.some(m => m.group === 'legacy' || m.group === 'snapshot');
    oldToggle.lastChild.textContent = showOld ? 'Show older models and dated snapshots' : `Show older models and dated snapshots (${hiddenCount})`;
    const ids = models.map(m => m.id);
    const nodes = [];
    for (const g of Object.keys(GROUPS)) {
      const items = visible.filter(m => (m.group || 'other') === g);
      if (!items.length) continue;
      const og = el('optgroup'); og.label = GROUPS[g];
      for (const m of items) { const o = el('option', '', m.label === m.id ? m.id : `${m.label}  (${m.id})`); o.value = m.id; og.append(o); }
      nodes.push(og);
    }
    if (cur && !ids.includes(cur)) { const o = el('option', '', `${cur} (not in your account's list)`); o.value = cur; nodes.unshift(o); }
    const other = el('option', '', 'Other — type a model id…'); other.value = '__custom';
    pick.replaceChildren(...nodes, other);
    const first = visible[0]?.id;
    pick.value = cur || first || '__custom';
    if (!cur && first) { draft.models[p] = first; custom.value = first; }
    pick.hidden = false;
    custom.hidden = pick.value !== '__custom';
  };
  oldCb.addEventListener('change', () => { showOld = oldCb.checked; if (modelCache[p]) fillPick(modelCache[p]); });
  pick.addEventListener('change', () => {
    if (pick.value === '__custom') { custom.hidden = false; custom.focus(); return; }
    draft.models[p] = pick.value; custom.value = pick.value; custom.hidden = true;
  });
  const listModels = async (save) => {
    load.disabled = true; out.className = 'test-out'; out.textContent = 'Checking…';
    try {
      if (save) await persistDraft(false); // save key/URL first so the server can use it
      const r = await api('/api/models', { method: 'POST', body: JSON.stringify({ provider: p }) });
      modelCache[p] = r.models;
      fillPick(r.models);
      out.className = 'test-out ok';
      const current = r.models.filter(m => m.group !== 'legacy' && m.group !== 'snapshot').length;
      out.textContent = r.models.length ? `Connected · ${current} current model${current === 1 ? '' : 's'} for analysis.` : 'Connected, but no models were found.';
    } catch (e) { out.className = 'test-out bad'; out.textContent = e.message; }
    finally { load.disabled = false; }
  };
  load.addEventListener('click', () => listModels(true));
  if (modelCache[p]) fillPick(modelCache[p]);
  else {
    pick.hidden = true;
    // List models automatically when this provider is already set up.
    if (p === 'ollama' || s.keys[p]?.set) listModels(false);
  }
  row.append(pick, custom, load);
  lab.append(row);
  panel.append(lab, oldToggle, out);
  const def = el('label', 'check');
  const cb = el('input'); cb.type = 'checkbox'; cb.checked = draft.provider === p;
  cb.addEventListener('change', () => { if (cb.checked) { draft.provider = p; renderPTabs(); } });
  def.append(cb, el('span', '', 'Use as default provider'));
  panel.append(def);
}
async function persistDraft(close = true) {
  const patch = {
    provider: draft.provider, models: draft.models, openaiBaseUrl: draft.openaiBaseUrl, ollamaHost: draft.ollamaHost, ollamaContext: draft.ollamaContext,
    keys: {}
  };
  for (const p of ['claude', 'openai']) {
    if (draft.keys[p]) patch.keys[p] = draft.keys[p];
    else if (draft.removeKeys[p]) patch.keys[p] = null;
  }
  if (close) Object.assign(patch, { depth: +$('#sDepth').value, perPage: +$('#sPerPage').value, maxPages: +$('#sMaxPages').value, linkMode: $('#sLinkMode').value });
  for (const p of Object.keys(patch.keys)) delete modelCache[p];
  state.settings = await api('/api/settings', { method: 'PUT', body: JSON.stringify(patch) });
  draft.keys = {}; draft.removeKeys = {};
  renderProvider();
}
$('#saveSettings').addEventListener('click', async () => {
  try { await persistDraft(true); $('#settingsModal').hidden = true; toast('Settings saved'); }
  catch (e) { toast(e.message, 'error'); }
});
$('#settingsBtn').addEventListener('click', () => openSettings());
for (const m of document.querySelectorAll('.modal')) {
  m.addEventListener('click', ev => { if (ev.target === m || ev.target.closest('[data-close]')) m.hidden = true; });
}
document.addEventListener('keydown', ev => {
  if (ev.key === 'Escape') {
    const open = [...document.querySelectorAll('.modal')].find(m => !m.hidden);
    if (open) open.hidden = true;
    else if (!$('#providerMenu').hidden) $('#providerMenu').hidden = true;
    else if (state.selected) select(null);
  }
});

// ---------- composer ----------
function setKind(kind) {
  state.kind = kind;
  for (const b of document.querySelectorAll('.tabs button')) b.setAttribute('aria-selected', String(b.dataset.kind === kind));
  const input = $('#urlInput');
  input.hidden = !(kind === 'url' || kind === 'youtube');
  $('#pdfPick').hidden = kind !== 'pdf';
  $('#textOpen').hidden = kind !== 'text';
  input.placeholder = kind === 'youtube' ? 'Paste a YouTube video link' : 'Paste an article, paper, or any page URL';
  if (kind === 'pdf' && !state.pdf) $('#pdfFile').click();
  if (kind === 'text' && !state.text.body) openText();
  if (!input.hidden) input.focus();
}
for (const b of document.querySelectorAll('.tabs button')) b.addEventListener('click', () => setKind(b.dataset.kind));
$('#pdfPick').addEventListener('click', () => $('#pdfFile').click());
$('#pdfFile').addEventListener('change', () => { const f = $('#pdfFile').files[0]; if (f) takePdf(f); });
async function takePdf(file) {
  if (!/\.pdf$/i.test(file.name) && file.type !== 'application/pdf') return toast('Please choose a PDF file.', 'error');
  if (file.size > 28e6) return toast('PDFs up to 28 MB are supported.', 'error');
  const buf = new Uint8Array(await file.arrayBuffer());
  let bin = '';
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  state.pdf = { name: file.name, data: btoa(bin) };
  const pick = $('#pdfPick');
  pick.textContent = `${file.name} · ${(file.size / 1e6).toFixed(1)} MB`;
  pick.classList.add('has');
  if (state.kind !== 'pdf') setKind('pdf');
}
function openText() {
  $('#textTitle').value = state.text.title;
  $('#textBody').value = state.text.body;
  $('#textModal').hidden = false;
  setTimeout(() => $('#textBody').focus(), 30);
}
$('#textOpen').addEventListener('click', openText);
$('#textGo').addEventListener('click', () => {
  state.text = { title: $('#textTitle').value.trim(), body: $('#textBody').value };
  if (state.text.body.trim().length < 200) return toast('Paste at least a few paragraphs (200+ characters).', 'error');
  $('#textModal').hidden = true;
  const btn = $('#textOpen');
  btn.textContent = `${state.text.title || 'Pasted text'} · ${state.text.body.length.toLocaleString()} chars`;
  btn.classList.add('has');
  start();
});
$('#urlInput').addEventListener('input', () => {
  const v = $('#urlInput').value;
  if (/youtu\.?be/i.test(v) && state.kind === 'url') { state.kind = 'youtube'; for (const b of document.querySelectorAll('.tabs button')) b.setAttribute('aria-selected', String(b.dataset.kind === 'youtube')); }
});
for (const b of document.querySelectorAll('#examples button')) {
  b.addEventListener('click', () => { setKind(b.dataset.kind || 'url'); $('#urlInput').value = b.dataset.url; $('#urlInput').focus(); });
}
$('#composer').addEventListener('submit', ev => { ev.preventDefault(); start(); });
$('#stop').addEventListener('click', stop);

// drag & drop PDFs anywhere
let dragDepth = 0;
window.addEventListener('dragenter', ev => { if ([...ev.dataTransfer.types].includes('Files')) { dragDepth++; $('#drop').hidden = false; } });
window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('#drop').hidden = true; } });
window.addEventListener('dragover', ev => ev.preventDefault());
window.addEventListener('drop', ev => {
  ev.preventDefault(); dragDepth = 0; $('#drop').hidden = true;
  const f = ev.dataTransfer.files[0];
  if (f) takePdf(f);
});

// ---------- run ----------
function setRunning(on) {
  state.running = on;
  $('#go').hidden = on; $('#stop').hidden = !on;
  for (const x of document.querySelectorAll('.composer input, .composer select, .tabs button, #linkMode, .pick')) x.disabled = on;
  $('#newMap').disabled = on;
  renderMapButtons();
}

async function start() {
  if (state.running) return;
  const s = state.settings;
  if (!providerReady()) { openSettings(); toast(s.provider === 'ollama' ? 'Pick a local Ollama model first.' : `Add your ${s.providers[s.provider].label} API key first.`, 'error'); return; }
  const body = { depth: +$('#depth').value, perPage: +$('#perPage').value, linkMode: state.linkMode };
  if (state.kind === 'pdf') {
    if (!state.pdf) return $('#pdfFile').click();
    Object.assign(body, { type: 'pdf', name: state.pdf.name, data: state.pdf.data });
  } else if (state.kind === 'text') {
    if (!state.text.body) return openText();
    Object.assign(body, { type: 'text', text: state.text.body, title: state.text.title });
  } else {
    const url = $('#urlInput').value.trim();
    if (!url) { $('#urlInput').focus(); return toast('Paste a link to explore.', 'error'); }
    Object.assign(body, { type: 'url', url });
  }
  if (state.replay) stopReplay();
  state.map = { id: null, title: 'New map', nodes: [], edges: [], usage: { input: 0, output: 0 }, status: 'running' };
  state.selected = null; state.insight = null; state.logs = [];
  state.panel = null; state.back = null; state.hl = null; graph.setFocus(null);
  graph.clear();
  renderLog();
  showStage();
  setRunning(true);
  setStatus('Starting…', true);
  state.aborter = new AbortController();
  try {
    const res = await fetch('/api/explore', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: state.aborter.signal });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      if (data.needsSettings) openSettings();
      throw Error(data.error || `Could not start (${res.status})`);
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (line.trim()) handle(JSON.parse(line));
      }
    }
  } catch (e) {
    if (e.name !== 'AbortError') {
      toast(e.message, 'error');
      if (!state.map.nodes.length) { state.map = null; showStage(); }
    }
  } finally {
    setRunning(false);
    state.aborter = null;
    if (state.map && !state.map.nodes.length) { state.map = null; showStage(); }
    if (state.map) {
      if (state.map.status === 'running') state.map.status = 'stopped';
      for (const n of state.map.nodes) if (['queued', 'reading', 'analyzing'].includes(n.status)) n.status = 'stopped';
      paint();
    }
    finishStatus();
    refreshLibrary();
  }
}
async function stop() {
  setStatus('Stopping…', true);
  try { await fetch('/api/stop', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }); } catch {}
  setTimeout(() => state.aborter?.abort(), 1500);
}

let paintQueued = false;
function paint() {
  if (paintQueued) return;
  paintQueued = true;
  requestAnimationFrame(() => {
    paintQueued = false;
    if (!state.map) return;
    graph.update(state.map, { node: state.selected, insight: state.insight });
    $('#mapTitle').value = state.map.title;
    renderProgress();
    $('#reader').hidden = !state.selected && !state.panel;
    if (state.selected || state.panel) renderReader(true);
  });
}

function handle(ev) {
  const m = state.map;
  switch (ev.type) {
    case 'map':
      if (ev.id) m.id = ev.id;
      if (ev.title) m.title = ev.title;
      if (ev.model) { m.model = ev.model; m.provider = ev.provider; }
      break;
    case 'node': {
      const { type, ...fields } = ev;
      let n = m.nodes.find(x => x.id === ev.id);
      if (!n) { n = { insights: [], ...fields }; m.nodes.push(n); if (m.nodes.length === 1 || (fields.added && state.adding && !state.adding.shown)) { if (state.adding) state.adding.shown = true; state.selected = n.id; state.panel = null; } }
      else Object.assign(n, fields);
      if (fields.status === 'reading') setStatus(`Reading ${n.label || hostOf(n.url) || 'source'}…`, true);
      if (fields.status === 'analyzing') setStatus(`Analyzing “${clip(n.title, 60)}”…`, true);
      break;
    }
    case 'drop':
      m.nodes = m.nodes.filter(x => x.id !== ev.id);
      m.edges = m.edges.filter(e => e.from !== ev.id && e.to !== ev.id);
      if (state.selected === ev.id) state.selected = ev.into;
      break;
    case 'edge': m.edges.push({ from: ev.from, to: ev.to, cross: !!ev.cross, added: !!ev.added }); break;
    case 'usage': m.usage = { input: ev.input, output: ev.output }; break;
    case 'log': state.logs.push(ev); renderLog(); break;
    case 'fatal': toast(ev.error, 'error'); state.logs.push({ message: ev.error, level: 'error', at: new Date().toISOString() }); renderLog(); break;
    case 'done': m.status = ev.status; m.stats = ev; if (ev.nothingAdded) toast('That source is already on this map.', 'error'); break;
  }
  paint();
}

// ---------- status / progress ----------
function setStatus(text, busy) {
  const s = $('#statusText');
  s.replaceChildren();
  if (busy) s.append(el('span', 'spinner'));
  s.append(el('span', '', text));
}
function renderProgress() {
  const m = state.map;
  if (!m) { $('#bar').style.width = '0'; $('#stats').textContent = ''; return; }
  const total = m.nodes.length;
  const settled = m.nodes.filter(n => ['done', 'error', 'stopped'].includes(n.status)).length;
  const done = m.nodes.filter(n => n.status === 'done').length;
  const insights = m.nodes.reduce((a, n) => a + (n.insights?.length || 0), 0);
  $('#bar').style.width = total ? `${(settled / total) * 100}%` : '0';
  const tok = (m.usage?.input || 0) + (m.usage?.output || 0);
  $('#stats').textContent = `${done}/${total} sources · ${insights} verified insights${tok ? ` · ${fmtTokens(m.usage.input)} in / ${fmtTokens(m.usage.output)} out tokens` : ''}`;
}
function finishStatus() {
  const m = state.map;
  if (!m) { setStatus('Ready'); return; }
  const failed = m.nodes.filter(n => n.status === 'error').length;
  const msg = m.status === 'stopped' ? 'Stopped — finished results are saved' : m.status === 'complete' ? `Done${failed ? ` · ${failed} source${failed > 1 ? 's' : ''} could not be read` : ''} · saved to Library` : 'Ready';
  setStatus(msg);
  renderProgress();
}
const fmtTokens = n => (n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(n || 0));
const clip = (t, n) => (t && t.length > n ? t.slice(0, n - 1) + '…' : t || '');
const hostOf = u => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };

function renderLog() {
  const ol = $('#log');
  ol.replaceChildren(...state.logs.slice(-200).map(l => {
    const li = el('li', l.level || '');
    const t = el('time', '', new Date(l.at || Date.now()).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }));
    li.append(t, document.createTextNode(l.message));
    if (l.nodeId) { li.style.cursor = 'pointer'; li.addEventListener('click', () => select(l.nodeId)); }
    return li;
  }));
  ol.scrollTop = ol.scrollHeight;
  $('#logToggle').textContent = `Activity${state.logs.some(l => l.level === 'error' || l.level === 'warn') ? ' •' : ''}`;
}
$('#logToggle').addEventListener('click', () => { $('#log').hidden = !$('#log').hidden; });

// ---------- stage ----------
function showStage() {
  const has = !!state.map;
  $('#hero').hidden = has;
  $('#stageHead').hidden = !has;
  $('#legend').hidden = !has;
  $('#zoom').hidden = !has;
  $('#reader').hidden = !has || (!state.selected && !state.panel);
  if (!has) { graph.clear(); renderProgress(); }
  updateExportLinks();
}
function updateExportLinks() {
  renderMapButtons();
  const id = state.map?.id;
  for (const [sel, ext] of [['#exportMd', 'md'], ['#exportJson', 'json']]) {
    const a = $(sel);
    if (id && !state.running) { a.href = DEMO ? `maps/${id}.export.${ext}` : `/api/maps/${id}/export.${ext}`; a.removeAttribute('aria-disabled'); a.style.opacity = ''; }
    else { a.removeAttribute('href'); a.setAttribute('aria-disabled', 'true'); a.style.opacity = '.45'; }
  }
}
$('#zoomIn').addEventListener('click', () => graph.zoomIn());
$('#zoomOut').addEventListener('click', () => graph.zoomOut());
$('#zoomFit').addEventListener('click', () => graph.fit());
$('#mapTitle').addEventListener('change', async () => {
  const title = $('#mapTitle').value.trim();
  if (!state.map?.id || !title || state.running) return;
  state.map.title = title;
  try { await api(`/api/maps/${state.map.id}`, { method: 'PATCH', body: JSON.stringify({ title }) }); refreshLibrary(); } catch (e) { toast(e.message, 'error'); }
});
$('#mapTitle').addEventListener('keydown', ev => { if (ev.key === 'Enter') ev.target.blur(); });

// ---------- selection & reader ----------
function select(id, insight = null, { keepBack = false, keepHl = false } = {}) {
  if (state.replay) stopReplay();
  state.selected = id; state.insight = insight;
  if (id) state.panel = null;
  if (!keepBack) state.back = null;
  if (!keepHl) state.hl = null;
  if (!id && !keepBack) graph.setFocus(null);
  graph.setSelection({ node: id, insight });
  $('#reader').hidden = !id && !state.panel;
  if (id || state.panel) renderReader(false);
  if (id && insight !== null) requestAnimationFrame(() => jumpToQuote(insight));
  if (id && state.hl) requestAnimationFrame(jumpToCited);
}
$('#readerClose').addEventListener('click', () => { state.panel = null; select(null); });

let lastReaderKey = '';
function renderReader(fromUpdate) {
  if (!state.selected && state.panel) { if (!fromUpdate) renderPanel(); return; }
  const n = state.map?.nodes.find(x => x.id === state.selected);
  if (!n) return;
  // During streaming, only re-render when this node actually changed.
  const key = [n.id, JSON.stringify(state.hl), state.back, n.status, n.navigation, n.parts, n.insights?.length, n.paragraphs?.length, n.title, state.insight, childrenOf(n.id).map(c => c.status).join()].join('|');
  if (fromUpdate && key === lastReaderKey) return;
  lastReaderKey = key;
  const body = $('#readerBody');
  const scroll = fromUpdate ? body.scrollTop : 0;
  body.replaceChildren();

  // breadcrumbs
  const crumbs = $('#crumbs');
  crumbs.replaceChildren();
  if (state.back) {
    const b = el('button', 'back', state.back === 'synthesis' ? '‹ Synthesis' : '‹ Answers');
    b.addEventListener('click', () => openPanel(state.back));
    crumbs.append(b, el('span', 'sep', '·'));
  }
  const chain = [];
  for (let c = n; c; c = state.map.nodes.find(x => x.id === c.parent)) chain.unshift(c);
  chain.forEach((c, i) => {
    if (i) crumbs.append(el('span', 'sep', '›'));
    const b = el('button', '', clip(c.title || c.label || hostOf(c.url), 40));
    b.addEventListener('click', () => { select(c.id); graph.centerOn(c.id); });
    crumbs.append(b);
  });

  const badge = el('div', 'badge');
  badge.append(el('span', '', `${SOURCE_LABEL[n.kind] || 'Source'}${n.siteName ? ' · ' + n.siteName : n.url ? ' · ' + hostOf(n.url) : ''}`));
  body.append(badge);
  const h2 = el('h2', 'r-title', n.title || n.label || n.url || 'Source');
  if (n.added) h2.append(el('span', 'r-added', 'Added by you'));
  body.append(h2);
  const href = safeHref(n.url);
  if (href) {
    const a = el('a', 'r-link', clip(href.replace(/^https?:\/\//, ''), 90) + ' ↗');
    a.href = href; a.target = '_blank'; a.rel = 'noopener noreferrer';
    body.append(a);
  }

  if (n.status === 'queued' || n.status === 'reading' || n.status === 'analyzing') {
    const st = el('div', 'r-state');
    st.append(el('span', 'spinner'), el('span', '', n.status === 'queued' ? 'Waiting in line…' : n.status === 'reading' ? 'Opening the source…' : 'Reading and finding key insights…'));
    body.append(st);
  }
  if (n.status === 'error') { const st = el('div', 'r-state error', n.message || 'This source could not be read.'); body.append(st); }
  if (n.status === 'stopped' && !n.insights?.length) body.append(el('div', 'r-state', 'Stopped before this source was analyzed.'));
  if (n.summary) body.append(el('p', 'r-summary', n.summary));
  if (n.status === 'done' && n.navigation) body.append(el('div', 'r-state', 'This is a menu or link page with no content of its own, so there is nothing to quote. Its links may still lead somewhere useful.'));
  if (n.status === 'done' && n.parts > 1) body.append(el('div', 'r-note', `Long source: read in ${n.parts} parts; the strongest insights from the whole source are shown.`));

  if (n.insights?.length) {
    body.append(el('div', 'sec', `Insights · ${n.insights.length}`));
    n.insights.forEach((it, i) => {
      const card = el('div', 'insight' + (state.insight === i ? ' active' : ''));
      card.setAttribute('role', 'button'); card.tabIndex = 0;
      card.style.setProperty('--k', KIND_COLORS[it.kind] || KIND_COLORS.claim);
      card.append(el('span', 'kind', KIND_LABEL[it.kind] || it.kind), el('h4', '', it.title));
      if (it.explanation) card.append(el('p', '', it.explanation));
      card.append(el('blockquote', '', `“${it.quote}”`));
      const acts = el('div', 'acts');
      acts.append(el('span', 'verified', '✓ Quote verified in source'));
      const link = quoteHref(n, it);
      if (link) { const a = el('a', '', n.kind === 'youtube' ? 'Watch at this moment ↗' : 'Open at quote ↗'); a.href = link; a.target = '_blank'; a.rel = 'noopener noreferrer'; a.addEventListener('click', e => e.stopPropagation()); acts.append(a); }
      card.append(acts);
      const go = () => { state.insight = i; graph.setSelection({ node: n.id, insight: i }); for (const c of body.querySelectorAll('.insight')) c.classList.toggle('active', c === card); jumpToQuote(i); };
      card.addEventListener('click', go);
      card.addEventListener('keydown', e => { if (e.key === 'Enter') go(); });
      body.append(card);
    });
  }

  const kids = childrenOf(n.id);
  if (kids.length) {
    body.append(el('div', 'sec', `Threads followed · ${kids.length}`));
    const ul = el('ul', 'children');
    for (const c of kids) {
      const li = el('li'); const b = el('button');
      b.append(el('span', 'sdot ' + c.status), el('span', 't', c.title || c.label || c.url));
      if (c.insights?.length) b.append(el('span', 'note', String(c.insights.length)));
      b.addEventListener('click', () => { select(c.id); graph.centerOn(c.id); });
      li.append(b); ul.append(li);
    }
    body.append(ul);
  }

  if (n.paragraphs?.length) {
    body.append(el('div', 'sec', n.kind === 'youtube' ? 'Transcript' : 'Source text'));
    const src = el('div', 'source');
    const marks = new Map();
    (n.insights || []).forEach((it, i) => { if (!marks.has(it.paragraphId)) marks.set(it.paragraphId, []); marks.get(it.paragraphId).push({ ...it, i }); });
    if (state.hl?.node === n.id) { const h = state.hl; if (!marks.has(h.paragraphId)) marks.set(h.paragraphId, []); marks.get(h.paragraphId).push({ ...h, i: -1, cited: true, title: 'Cited in an answer' }); }
    const LIMIT = 60;
    const lastMarked = Math.max(-1, ...n.paragraphs.map((p, idx) => (marks.has(p.id) ? idx : -1)));
    const showAll = n.paragraphs.length <= LIMIT + 10;
    const upto = showAll ? n.paragraphs.length : Math.max(LIMIT, lastMarked + 3);
    n.paragraphs.slice(0, upto).forEach(p => src.append(paragraphEl(p, marks.get(p.id))));
    body.append(src);
    if (upto < n.paragraphs.length) {
      const more = el('button', 'more', `Show ${n.paragraphs.length - upto} more paragraphs`);
      more.addEventListener('click', () => { n.paragraphs.slice(upto).forEach(p => src.append(paragraphEl(p, marks.get(p.id)))); more.remove(); });
      body.append(more);
    }
    if (n.truncated) body.append(el('p', 'note', 'This source is long; only the first part was analyzed.'));
    if (n.excerpt) body.append(el('p', 'note', 'Demo: only the quoted passages of this source are included. Open the original for the full text.'));
  }
  if (fromUpdate) body.scrollTop = scroll;
}
function childrenOf(id) { return state.map?.nodes.filter(x => x.parent === id) || []; }

function paragraphEl(p, marks) {
  const para = el('p', p.heading ? 'h' : '');
  para.id = 'para-' + p.id;
  if (p.href && p.label) {
    const ts = el('a', 'ts', p.label); const h = safeHref(p.href);
    if (h) { ts.href = h; ts.target = '_blank'; ts.rel = 'noopener noreferrer'; }
    para.append(ts);
  }
  if (!marks?.length) { para.append(document.createTextNode(p.text)); return para; }
  const cited = marks.find(m => m.cited);
  const sorted = marks.filter(m => m.cited || !cited || m.end <= cited.start || m.start >= cited.end).sort((a, b) => a.start - b.start);
  let at = 0;
  for (const m of sorted) {
    if (m.start < at) continue; // overlapping quotes: keep the first
    para.append(document.createTextNode(p.text.slice(at, m.start)));
    const mk = el('mark', m.cited ? 'cited' : state.insight === m.i ? 'on' : '', p.text.slice(m.start, m.end));
    mk.dataset.i = m.i;
    if (m.cited) { para.append(mk); at = m.end; continue; }
    mk.style.setProperty('--k', KIND_COLORS[m.kind] || KIND_COLORS.claim);
    mk.title = m.title;
    mk.addEventListener('click', () => select(state.selected, m.i));
    para.append(mk);
    at = m.end;
  }
  para.append(document.createTextNode(p.text.slice(at)));
  return para;
}
function jumpToQuote(i) {
  const body = $('#readerBody');
  for (const mk of body.querySelectorAll('mark')) mk.classList.toggle('on', +mk.dataset.i === i);
  const mk = body.querySelector(`mark[data-i="${i}"]`);
  if (!mk) return;
  const para = mk.closest('p');
  para.classList.add('flash');
  setTimeout(() => para.classList.remove('flash'), 1400);
  mk.scrollIntoView({ block: 'center', behavior: 'smooth' });
}
function jumpToCited() {
  const mk = $('#readerBody mark.cited');
  if (!mk) return;
  const para = mk.closest('p');
  para.classList.add('flash');
  setTimeout(() => para.classList.remove('flash'), 1400);
  mk.scrollIntoView({ block: 'center', behavior: 'smooth' });
}
function quoteHref(n, it) {
  const para = n.paragraphs?.find(p => p.id === it.paragraphId);
  if (para?.href) return safeHref(para.href);
  const base = safeHref(n.url);
  if (!base || n.kind === 'pdf') return base;
  const enc = s => encodeURIComponent(s).replace(/-/g, '%2D').replace(/,/g, '%2C');
  const w = it.quote.split(/\s+/).filter(Boolean);
  const frag = w.length <= 10 ? enc(w.join(' ')) : `${enc(w.slice(0, 5).join(' '))},${enc(w.slice(-5).join(' '))}`;
  return `${base}#:~:text=${frag}`;
}

// ---------- map panels: synthesis & ask ----------
const VERDICT = {
  agree: ['Sources agree', 'var(--evidence)'],
  disagree: ['Sources disagree', 'var(--caveat)'],
  mixed: ['Mixed', 'var(--claim)'],
  single: ['One source', 'var(--muted)']
};
const nodeById = id => state.map?.nodes.find(n => n.id === id);
const doneCount = () => state.map?.nodes.filter(n => n.status === 'done').length || 0;
const insightTotal = () => state.map?.nodes.reduce((a, n) => a + (n.insights?.length || 0), 0) || 0;

function openPanel(panel) {
  if (!state.map?.id) return;
  if (state.replay) stopReplay();
  state.panel = panel; state.selected = null; state.insight = null; state.hl = null; state.back = null;
  graph.setSelection({ node: null, insight: null });
  graph.setFocus(null);
  $('#reader').hidden = false;
  renderPanel();
  renderMapButtons();
}
function renderMapButtons() {
  const ok = !!state.map?.id && !state.running;
  for (const [sel, panel] of [['#synthBtn', 'synthesis'], ['#askBtn', 'ask']]) {
    const b = $(sel);
    b.disabled = !ok;
    b.classList.toggle('on', state.panel === panel && !state.selected);
  }
  $('#replayBtn').disabled = !ok || (state.map?.nodes.length || 0) < 2;
  $('#addBtn').disabled = !ok || !state.map?.nodes.some(n => !n.parent && n.status !== 'queued');
  $('#replayBtn span').textContent = state.replay ? 'Stop replay' : 'Replay';
}
$('#synthBtn').addEventListener('click', () => openPanel('synthesis'));
$('#askBtn').addEventListener('click', () => { openPanel('ask'); requestAnimationFrame(() => $('#askInput')?.focus()); });

function renderPanel() {
  const body = $('#readerBody');
  body.replaceChildren();
  body.scrollTop = 0;
  const crumbs = $('#crumbs');
  crumbs.replaceChildren(el('span', 'panel-name', state.panel === 'synthesis' ? 'Synthesis' : 'Ask this map'));
  if (state.panel === 'synthesis') renderSynthesis(body); else renderAsk(body);
}

function refChip(ref) {
  const n = nodeById(ref.node), it = n?.insights?.[ref.i];
  if (!it) return null;
  const b = el('button', 'ref');
  b.style.setProperty('--k', KIND_COLORS[it.kind] || KIND_COLORS.claim);
  b.append(el('i'), el('span', 'rs', clip(n.title || n.label || hostOf(n.url), 34)), el('span', 'rt', clip(it.title, 70)));
  b.title = `“${it.quote}”`;
  b.addEventListener('click', () => { const back = state.panel; select(ref.node, ref.i); state.back = back; renderReader(false); graph.centerOn(ref.node); });
  return b;
}

function renderSynthesis(body) {
  const syn = state.map.synthesis;
  const busy = state.aiBusy === 'synthesize';
  const head = el('div', 'p-head');
  head.append(el('h2', 'r-title', 'What the sources say together'));
  body.append(head);
  const enough = insightTotal() >= 2;
  if (!syn && !busy) {
    body.append(el('p', 'r-summary', 'Threadline compares the verified insights from every source on this map: where they agree, where they conflict, and what they leave open. Every theme links back to the insights it rests on.'));
    if (!enough) body.append(el('div', 'r-state', 'This map needs at least two verified insights first.'));
  }
  if (busy) {
    const st = el('div', 'r-state'); st.append(el('span', 'spinner'), el('span', '', `Comparing ${insightTotal()} insights across ${doneCount()} sources…`)); body.append(st);
  }
  const go = el('button', 'primary p-go', syn ? 'Regenerate' : 'Synthesize this map');
  go.disabled = busy || !enough || state.running;
  go.addEventListener('click', runSynthesis);
  if (!syn) body.append(go);
  if (!syn) return;

  const meta = el('p', 'p-meta', `${syn.provider === 'ollama' ? 'Ollama' : syn.provider === 'openai' ? 'OpenAI' : 'Claude'} · ${syn.model} · ${new Date(syn.createdAt).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })} · from ${syn.insightCount} insights`);
  const stale = insightTotal() !== syn.insightCount;
  body.append(meta);
  if (stale) body.append(el('div', 'r-note', 'The map has changed since this synthesis was made.'));
  if (syn.overview) body.append(el('p', 'r-summary', syn.overview));

  const counts = { agree: 0, disagree: 0, mixed: 0, single: 0 };
  syn.themes.forEach(t => counts[t.verdict]++);
  const tally = el('div', 'tally');
  for (const v of ['agree', 'mixed', 'disagree', 'single']) if (counts[v]) { const x = el('span', 'vpill', `${counts[v]} · ${VERDICT[v][0]}`); x.style.setProperty('--v', VERDICT[v][1]); tally.append(x); }
  body.append(tally);

  body.append(el('div', 'sec', `Themes · ${syn.themes.length}`));
  for (const t of syn.themes) {
    const card = el('div', 'theme');
    card.style.setProperty('--v', VERDICT[t.verdict][1]);
    const top = el('div', 'th-top');
    top.append(el('span', 'vpill', VERDICT[t.verdict][0]), el('span', 'th-src', `${t.sources} source${t.sources === 1 ? '' : 's'}`));
    card.append(top, el('h4', '', t.title));
    if (t.summary) card.append(el('p', '', t.summary));
    if (t.tension) { const tn = el('p', 'tension'); tn.append(el('b', '', 'Where they differ: '), document.createTextNode(t.tension)); card.append(tn); }
    const refs = el('div', 'refs');
    for (const r of t.refs) { const c = refChip(r); if (c) refs.append(c); }
    card.append(refs);
    const ids = new Set(t.refs.map(r => r.node));
    card.addEventListener('pointerenter', () => graph.setFocus(ids));
    card.addEventListener('pointerleave', () => graph.setFocus(null));
    body.append(card);
  }
  if (syn.gaps?.length) {
    body.append(el('div', 'sec', 'Open questions'));
    const ul = el('ul', 'gaps');
    for (const g of syn.gaps) {
      const li = el('li'); const b = el('button', '', g);
      b.title = 'Ask this map';
      b.addEventListener('click', () => { openPanel('ask'); requestAnimationFrame(() => { const i = $('#askInput'); if (i) { i.value = g; i.focus(); } }); });
      li.append(b); ul.append(li);
    }
    body.append(ul);
    body.append(el('p', 'note', 'Open questions are what the sources leave unanswered. Click one to ask the map, or explore a new source that covers it.'));
  }
  body.append(go);
}

async function runSynthesis() {
  if (state.aiBusy || !state.map?.id) return;
  state.aiBusy = 'synthesize'; renderPanel();
  try {
    const r = await api(`/api/maps/${state.map.id}/synthesize`, { method: 'POST', body: '{}' });
    state.map.synthesis = r.result; state.map.usage = r.usage;
    renderProgress();
  } catch (e) {
    if (e.data?.needsSettings) openSettings();
    toast(e.message, 'error');
  } finally {
    state.aiBusy = null;
    if (state.panel === 'synthesis' && !state.selected) renderPanel();
  }
}

function renderAsk(body) {
  const busy = state.aiBusy === 'ask';
  body.append(el('h2', 'r-title', 'Ask this map'));
  body.append(el('p', 'p-meta', 'Answers use only the sources on this map. Every citation is checked word for word against the source.'));
  const form = el('form', 'askform');
  const ta = el('textarea'); ta.id = 'askInput'; ta.rows = 2; ta.maxLength = 500; ta.placeholder = 'e.g. What does a buyer pay at closing?';
  ta.value = state.askDraft || '';
  ta.addEventListener('input', () => { state.askDraft = ta.value; });
  ta.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); form.requestSubmit(); } });
  const b = el('button', 'primary', busy ? 'Thinking…' : 'Ask'); b.type = 'submit'; b.disabled = busy || state.running;
  form.append(ta, b);
  form.addEventListener('submit', e => { e.preventDefault(); runAsk(ta.value); });
  body.append(form);
  if (busy) { const st = el('div', 'r-state'); st.append(el('span', 'spinner'), el('span', '', 'Searching the sources and checking citations…')); body.append(st); }

  const qa = Array.isArray(state.map.qa) ? state.map.qa : [];
  if (!qa.length && !busy) {
    const sy = state.map.synthesis?.gaps || [];
    const ideas = sy.length ? sy.slice(0, 3) : ['What are the main points these sources make?', 'Where do the sources disagree?'];
    body.append(el('div', 'sec', 'Try asking'));
    const ul = el('ul', 'gaps');
    for (const q of ideas) { const li = el('li'); const x = el('button', '', q); x.addEventListener('click', () => runAsk(q)); li.append(x); ul.append(li); }
    body.append(ul);
    return;
  }
  for (const entry of [...qa].reverse()) body.append(answerEl(entry));
  if (qa.length) {
    const clr = el('button', 'more', 'Clear questions');
    clr.addEventListener('click', async () => {
      try { await api(`/api/maps/${state.map.id}/qa`, { method: 'DELETE' }); state.map.qa = []; renderPanel(); } catch (e) { toast(e.message, 'error'); }
    });
    body.append(clr);
  }
}

function answerEl(entry) {
  const box = el('div', 'answer');
  box.append(el('div', 'q', entry.question));
  const cite = k => { const c = entry.citations[k - 1]; if (!c) return; select(c.node, null, { keepHl: true }); state.hl = { node: c.node, paragraphId: c.paragraphId, start: c.start, end: c.end }; state.back = 'ask'; renderReader(false); graph.centerOn(c.node); requestAnimationFrame(jumpToCited); };
  for (const para of String(entry.answer || '').split(/\n{2,}/)) {
    if (!para.trim()) continue;
    const p = el('p', 'a');
    for (const part of para.split(/(\[\d{1,2}\])/)) {
      const m = part.match(/^\[(\d{1,2})\]$/);
      if (m) { const s = el('button', 'cite', m[1]); s.title = 'Show the source quote'; s.addEventListener('click', () => cite(+m[1])); p.append(s); }
      else p.append(document.createTextNode(part));
    }
    box.append(p);
  }
  if (!entry.answered) box.append(el('div', 'r-note', 'The sources on this map do not fully answer this. Exploring another source may help.'));
  if (entry.unverified) box.append(el('div', 'r-note', `${entry.unverified} citation${entry.unverified > 1 ? 's were' : ' was'} removed: the quote was not found in the source.`));
  if (entry.citations.length) {
    const ol = el('ol', 'cites');
    entry.citations.forEach((c, k) => {
      const li = el('li'); const b = el('button');
      b.append(el('span', 'cn', String(k + 1)), el('span', 'cs', clip(c.title || 'Source', 60)), el('span', 'cq', `“${clip(c.quote, 220)}”`));
      b.addEventListener('click', () => cite(k + 1));
      li.append(b); ol.append(li);
    });
    box.append(ol);
  }
  return box;
}

async function runAsk(question) {
  const q = String(question || '').trim();
  if (!q) { $('#askInput')?.focus(); return; }
  if (state.aiBusy || !state.map?.id) return;
  state.aiBusy = 'ask'; state.askDraft = q; renderPanel();
  try {
    const r = await api(`/api/maps/${state.map.id}/ask`, { method: 'POST', body: JSON.stringify({ question: q }) });
    state.map.qa = [...(state.map.qa || []), r.result].slice(-30); state.map.usage = r.usage;
    state.askDraft = '';
    renderProgress();
  } catch (e) {
    if (e.data?.needsSettings) openSettings();
    toast(e.message, 'error');
  } finally {
    state.aiBusy = null;
    if (state.panel === 'ask' && !state.selected) renderPanel();
  }
}

// ---------- add a source to this map ----------
const addState = { kind: 'url', pdf: null };
function setAddKind(kind) {
  addState.kind = kind;
  for (const b of document.querySelectorAll('.atabs button')) b.setAttribute('aria-selected', String(b.dataset.add === kind));
  $('#addUrl').hidden = kind !== 'url';
  $('#addPdfPick').hidden = kind !== 'pdf';
  $('#addTextBox').hidden = kind !== 'text';
  if (kind === 'url') $('#addUrl').focus();
  if (kind === 'text') $('#addText').focus();
  if (kind === 'pdf' && !addState.pdf) $('#addPdfFile').click();
}
for (const b of document.querySelectorAll('.atabs button')) b.addEventListener('click', () => setAddKind(b.dataset.add));
$('#addBtn').addEventListener('click', () => {
  if (!state.map?.id || state.running) return;
  if (state.replay) stopReplay();
  $('#addModal').hidden = false;
  setAddKind(addState.kind);
});
$('#addPdfPick').addEventListener('click', () => $('#addPdfFile').click());
$('#addPdfFile').addEventListener('change', async () => {
  const f = $('#addPdfFile').files[0];
  if (!f) return;
  if (!/\.pdf$/i.test(f.name) && f.type !== 'application/pdf') return toast('Please choose a PDF file.', 'error');
  if (f.size > 28e6) return toast('PDFs up to 28 MB are supported.', 'error');
  const buf = new Uint8Array(await f.arrayBuffer());
  let bin = '';
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  addState.pdf = { name: f.name, data: btoa(bin) };
  const pick = $('#addPdfPick');
  pick.textContent = `${f.name} · ${(f.size / 1e6).toFixed(1)} MB`;
  pick.classList.add('has');
});
$('#addUrl').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); $('#addGo').click(); } });
$('#addGo').addEventListener('click', () => {
  const body = { mapId: state.map?.id, follow: +$('#addFollow').value, perPage: +$('#perPage').value, linkMode: state.linkMode };
  if (addState.kind === 'url') {
    const url = $('#addUrl').value.trim();
    if (!url) { $('#addUrl').focus(); return toast('Paste a link to add.', 'error'); }
    Object.assign(body, { type: 'url', url });
  } else if (addState.kind === 'pdf') {
    if (!addState.pdf) return $('#addPdfFile').click();
    Object.assign(body, { type: 'pdf', name: addState.pdf.name, data: addState.pdf.data });
  } else {
    const text = $('#addText').value;
    if (text.trim().length < 200) return toast('Paste at least a few paragraphs (200+ characters).', 'error');
    Object.assign(body, { type: 'text', text, title: $('#addTextTitle').value.trim() });
  }
  $('#addModal').hidden = true;
  addSource(body);
});

async function addSource(body) {
  if (state.running || !state.map?.id) return;
  if (!providerReady()) { openSettings(); return toast('Finish setting up your AI provider first.', 'error'); }
  state.adding = { shown: false };
  state.map.status = 'running';
  setRunning(true);
  setStatus('Adding a source…', true);
  state.aborter = new AbortController();
  let ok = false;
  try {
    const res = await fetch('/api/explore', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: state.aborter.signal });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      if (data.needsSettings) openSettings();
      throw Error(data.error || `Could not add the source (${res.status})`);
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (line.trim()) handle(JSON.parse(line));
      }
    }
    ok = true;
  } catch (e) {
    if (e.name !== 'AbortError') toast(e.message, 'error');
  } finally {
    setRunning(false);
    state.aborter = null;
    state.adding = null;
    if (state.map.status === 'running') state.map.status = 'stopped';
    for (const n of state.map.nodes) if (['queued', 'reading', 'analyzing'].includes(n.status)) n.status = 'stopped';
    paint();
    finishStatus();
    refreshLibrary();
    if (ok) {
      // Reset the form for next time.
      $('#addUrl').value = ''; $('#addText').value = ''; $('#addTextTitle').value = '';
      addState.pdf = null; const pick = $('#addPdfPick'); pick.textContent = 'Choose a PDF…'; pick.classList.remove('has');
      if (state.map.synthesis) toast('Source added. Click Synthesis → Regenerate to compare it with the rest.');
    }
  }
}

// ---------- replay ----------
$('#replayBtn').addEventListener('click', () => (state.replay ? stopReplay() : startReplay()));
function startReplay() {
  const full = state.map;
  if (!full?.nodes.length || state.running) return;
  state.panel = null; select(null);
  $('#reader').hidden = true;
  const steps = [];
  full.nodes.forEach(n => { steps.push({ id: n.id, phase: 'appear' }); if (n.status === 'done' || n.insights?.length) steps.push({ id: n.id, phase: 'done' }); });
  const shown = new Map(); // id -> node snapshot
  let k = 0;
  graph.clear(); graph.reset();
  const tick = () => {
    if (k >= steps.length) { stopReplay(true); return; }
    const st = steps[k++];
    const n = full.nodes.find(x => x.id === st.id);
    shown.set(n.id, st.phase === 'appear' ? { ...n, status: n.parent ? 'reading' : 'analyzing', insights: [] } : n);
    const nodes = full.nodes.filter(x => shown.has(x.id)).map(x => shown.get(x.id));
    const ids = new Set(nodes.map(x => x.id));
    graph.update({ ...full, nodes, edges: full.edges.filter(e => ids.has(e.from) && ids.has(e.to)) }, { node: n.id, insight: null });
    const doneN = [...shown.values()].filter(x => x.status === 'done').length;
    setStatus(`Replay · ${doneN}/${full.nodes.length} · ${st.phase === 'appear' ? 'Reading' : 'Found ' + (n.insights?.length || 0) + ' insights in'} “${clip(n.title || n.label || hostOf(n.url), 50)}”`, true);
    $('#bar').style.width = `${(k / steps.length) * 100}%`;
    $('#stats').textContent = '';
    state.replay.timer = setTimeout(tick, st.phase === 'appear' ? 520 : 780);
  };
  state.replay = { timer: null };
  renderMapButtons();
  tick();
}
function stopReplay(finished = false) {
  if (!state.replay) return;
  clearTimeout(state.replay.timer);
  state.replay = null;
  if (state.map) graph.update(state.map, { node: state.selected, insight: state.insight }, { force: true });
  finishStatus();
  renderMapButtons();
  if (finished) toast('Replay finished.');
}

// ---------- library ----------
async function refreshLibrary() {
  try { state.maps = (await api('/api/maps')).maps; } catch { state.maps = []; }
  renderLibrary();
  updateExportLinks();
}
function renderLibrary() {
  const ul = $('#maps');
  ul.replaceChildren();
  $('#libEmpty').hidden = state.maps.length > 0;
  for (const m of state.maps) {
    const li = el('li');
    const b = el('button', 'item' + (state.map?.id === m.id ? ' active' : ''));
    b.append(el('span', 't', m.title || 'Untitled'));
    const when = new Date(m.updatedAt || m.createdAt);
    b.append(el('span', 'm', `${when.toLocaleDateString([], { month: 'short', day: 'numeric' })} · ${m.pages} source${m.pages === 1 ? '' : 's'} · ${m.insights} insights${m.status === 'stopped' ? ' · stopped' : ''}`));
    b.addEventListener('click', () => openMap(m.id));
    const del = el('button', 'del', '×');
    del.title = 'Delete map'; del.setAttribute('aria-label', 'Delete map');
    del.addEventListener('click', ev => {
      ev.stopPropagation();
      if (li.querySelector('.confirm')) return;
      const c = el('div', 'confirm');
      const yes = el('button', 'yes', 'Delete'); const no = el('button', '', 'Keep');
      c.append(el('span', '', 'Delete this map?'), yes, no);
      no.addEventListener('click', e => { e.stopPropagation(); c.remove(); });
      yes.addEventListener('click', async e => {
        e.stopPropagation();
        await api(`/api/maps/${m.id}`, { method: 'DELETE' }).catch(err => toast(err.message, 'error'));
        if (state.map?.id === m.id) newMap();
        refreshLibrary();
      });
      li.append(c);
    });
    li.append(b, del);
    ul.append(li);
  }
}
async function openMap(id) {
  if (state.running) return toast('Stop the current exploration first.', 'error');
  try {
    const m = await api(`/api/maps/${id}`);
    if (state.replay) stopReplay();
    state.panel = null; state.back = null; state.hl = null; state.askDraft = ''; graph.setFocus(null);
    state.map = m; state.selected = m.nodes[0]?.id || null; state.insight = null; state.logs = Array.isArray(m.log) ? m.log.slice() : [];
    graph.clear(); graph.reset();
    showStage();
    graph.update(state.map, { node: state.selected, insight: null }, { force: true });
    $('#mapTitle').value = m.title;
    renderReader(false);
    renderLog();
    renderLibrary();
    finishStatus();
    if (innerWidth <= 960) $('#layout').classList.add('lib-collapsed');
  } catch (e) { toast(e.message, 'error'); }
}
function newMap() {
  if (state.running) return;
  if (state.replay) stopReplay();
  state.map = null; state.selected = null; state.insight = null; state.panel = null; state.back = null; state.hl = null;
  graph.setFocus(null);
  showStage(); renderLibrary(); setStatus('Ready');
  $('#urlInput').value = '';
  setKind('url');
}
$('#newMap').addEventListener('click', newMap);
$('#brand').addEventListener('click', newMap);
$('#libToggle').addEventListener('click', () => $('#layout').classList.add('lib-collapsed'));
$('#libOpen').addEventListener('click', () => $('#layout').classList.toggle('lib-collapsed'));

// ---------- boot ----------
(async function boot() {
  if (innerWidth <= 960) $('#layout').classList.add('lib-collapsed');
  if (DEMO) {
    const note = el('div', 'demo-note');
    note.append(el('span', '', 'Read-only demo: real maps made with Threadline. '));
    const a = el('a', '', 'Run it yourself →');
    a.href = 'https://github.com/tonywhite11/threadline#start';
    a.target = '_blank'; a.rel = 'noopener';
    note.append(a);
    $('#composer').after(note); // the composer stays in the DOM, hidden by CSS, so code that reads it still works
  }
  if (!DEMO) {
    try { HOSTED = !!(await api('/api/health')).hosted; } catch {}
  }
  if (HOSTED) {
    document.body.classList.add('hosted');
    const note = el('div', 'session-note');
    note.append(el('span', '', '🔒 Private session: only you can see these maps. They and your API key are deleted when you end the session or after 2 hours idle. Export anything you want to keep. '));
    const end = el('a', '', 'End session');
    end.href = '#'; end.addEventListener('click', async ev => {
      ev.preventDefault();
      if (!confirm('End this session? Your maps and API key on this site will be deleted. Export any map you want to keep first.')) return;
      try { await api('/api/session', { method: 'DELETE' }); } catch {}
      sessionStorage.clear(); location.reload();
    });
    note.append(end);
    $('.topbar').append(note);
  }
  try {
    await loadSettings();
    if (!DEMO && !providerReady()) setStatus(HOSTED ? 'Welcome — explore the example map, or open Settings and add your own Claude or OpenAI key to map a new source.' : 'Welcome — open Settings to add an API key or pick an Ollama model.');
  } catch (e) { toast('Could not reach the Threadline server: ' + e.message, 'error'); }
  if (DEMO) {
    await refreshLibrary();
    if (state.maps[0]) await openMap(state.maps[0].id);
    return;
  }
  if (HOSTED && !sessionStorage.getItem('tl_seen')) {
    sessionStorage.setItem('tl_seen', '1');
    await refreshLibrary();
    if (state.maps[0]) { await openMap(state.maps[0].id); return; }
  }
  refreshLibrary();
  showStage();
  $('#urlInput').focus();
})();
