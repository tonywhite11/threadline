// Radial constellation graph, dependency-free SVG with pan/zoom and tweened layout.
const NS = 'http://www.w3.org/2000/svg';
const DEPTH_COLORS = [['#8b6bff', '#ff4fd8'], ['#22d3ee', '#7c5cff'], ['#ff4fd8', '#ffb547'], ['#3ee6a8', '#22d3ee']];
export const KIND_COLORS = { evidence: '#3ee6a8', claim: '#ffb547', context: '#5ab8ff', caveat: '#ff5d7a' };
const ICONS = {
  web: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Zm0 0c2.5 2.6 3.8 5.6 3.8 9s-1.3 6.4-3.8 9m0-18C9.5 5.6 8.2 8.6 8.2 12s1.3 6.4 3.8 9M3.5 9h17M3.5 15h17',
  youtube: 'M9.5 8.2v7.6l6.3-3.8-6.3-3.8Z',
  pdf: 'M7 3h7l4 4v14H7V3Zm7 0v4h4M9.5 12h6M9.5 15.5h6M9.5 9h3',
  text: 'M5 6h14M5 10h14M5 14h10M5 18h7'
};
const s = (tag, attrs = {}, parent) => {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (parent) parent.appendChild(e);
  return e;
};
const clip = (t, n) => (t && t.length > n ? t.slice(0, n - 1).trimEnd() + '…' : t || '');

export function createGraph(svg, { onSelect, onInsight, onBackground, tipHost }) {
  const defs = s('defs', {}, svg);
  DEPTH_COLORS.forEach(([a, b], i) => {
    const g = s('radialGradient', { id: 'core' + i, cx: '35%', cy: '30%', r: '80%' }, defs);
    s('stop', { offset: '0', 'stop-color': a }, g);
    s('stop', { offset: '1', 'stop-color': b }, g);
  });
  const glow = s('radialGradient', { id: 'glow' }, defs);
  s('stop', { offset: '0', 'stop-color': 'rgba(160,130,255,.45)' }, glow);
  s('stop', { offset: '1', 'stop-color': 'rgba(160,130,255,0)' }, glow);

  const vp = s('g', {}, svg);
  const edgeLayer = s('g', {}, vp);
  const nodeLayer = s('g', {}, vp);
  const tip = document.createElement('div');
  tip.className = 'tip'; tip.hidden = true; tipHost.appendChild(tip);

  let view = { x: 0, y: 0, k: 1 };
  let userMoved = false;
  const pos = new Map();     // id -> {x,y} current (tweened)
  const target = new Map();  // id -> {x,y}
  const els = new Map();     // id -> {g, core, ring, halo, sats, label, icon}
  const edgeEls = new Map(); // key -> path
  let model = { nodes: [], edges: [] };
  let selection = { node: null, insight: null };
  let raf = 0;

  const applyView = () => vp.setAttribute('transform', `translate(${view.x},${view.y}) scale(${view.k})`);
  const size = () => { const r = svg.getBoundingClientRect(); return { w: r.width || 800, h: r.height || 600 }; };

  // ---------- layout ----------
  function layout(nodes) {
    const kids = new Map();
    for (const n of nodes) if (n.parent) (kids.get(n.parent) || kids.set(n.parent, []).get(n.parent)).push(n);
    const leaves = new Map();
    const count = n => { const c = kids.get(n.id) || []; const v = c.length ? c.reduce((a, k) => a + count(k), 0) : 1; leaves.set(n.id, v); return v; };
    const roots = nodes.filter(n => !n.parent);
    roots.forEach(count);
    const perDepth = new Map();
    for (const n of nodes) perDepth.set(n.depth, (perDepth.get(n.depth) || 0) + 1);
    const ring = d => {
      if (d === 0) return 0;
      const n = perDepth.get(d) || 1;
      const base = d === 1 ? 250 : 250 + (d - 1) * 230;
      return Math.max(base, (n * 64) / (2 * Math.PI) + (d - 1) * 60);
    };
    const place = (n, a0, a1) => {
      const c = kids.get(n.id) || [];
      const total = leaves.get(n.id) || 1;
      let a = a0;
      for (const k of c) {
        const span = (a1 - a0) * (leaves.get(k.id) / total);
        const mid = a + span / 2;
        const r = ring(k.depth);
        target.set(k.id, { x: Math.cos(mid) * r, y: Math.sin(mid) * r });
        place(k, a, a + span);
        a += span;
      }
    };
    roots.forEach((r, i) => {
      target.set(r.id, { x: i * 900, y: 0 });
      // Small maps fan out to the right (fits a wide screen); larger maps
      // use the full circle.
      const leafCount = leaves.get(r.id) || 1;
      const span = Math.min(Math.PI * 2, Math.max(Math.PI * 0.55, leafCount * 0.62));
      const start = span >= Math.PI * 2 ? -Math.PI / 2 : -span / 2;
      place(r, start, start + span);
    });
  }

  // ---------- tween ----------
  function animate() {
    cancelAnimationFrame(raf);
    const t0 = performance.now();
    const from = new Map([...target.keys()].map(id => [id, { ...(pos.get(id) || initialPos(id)) }]));
    const step = now => {
      const t = Math.min(1, (now - t0) / 650);
      const e = 1 - Math.pow(1 - t, 3);
      for (const [id, to] of target) {
        const f = from.get(id) || to;
        pos.set(id, { x: f.x + (to.x - f.x) * e, y: f.y + (to.y - f.y) * e });
      }
      paintPositions();
      if (t < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
  }
  function initialPos(id) {
    const n = model.nodes.find(x => x.id === id);
    const p = n?.parent && (pos.get(n.parent) || target.get(n.parent));
    return p ? { ...p } : { ...(target.get(id) || { x: 0, y: 0 }) };
  }
  const radius = n => (n.parent ? 17 : 26) + Math.min(10, (n.insights?.length || 0) * 1.6);
  function curve(a, b) {
    const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
    const dx = b.x - a.x, dy = b.y - a.y;
    return `M${a.x},${a.y} Q${mx - dy * 0.12},${my + dx * 0.12} ${b.x},${b.y}`;
  }
  function paintPositions() {
    for (const [id, e] of els) {
      const p = pos.get(id);
      if (p) e.g.setAttribute('transform', `translate(${p.x},${p.y})`);
    }
    for (const [key, path] of edgeEls) {
      const [a, b] = key.split('>');
      const pa = pos.get(a), pb = pos.get(b);
      if (pa && pb) path.setAttribute('d', curve(pa, pb));
    }
  }

  // ---------- render ----------
  function nodeEl(n) {
    let e = els.get(n.id);
    if (e) return e;
    const g = s('g', { class: 'node', tabindex: '0', role: 'button' }, nodeLayer);
    const halo = s('circle', { class: 'halo' }, g);
    const core = s('circle', { class: 'core' }, g);
    const ring = s('circle', { class: 'ring' }, g);
    const icon = s('g', { class: 'icon' }, g);
    const iconPath = s('path', { fill: 'none', stroke: 'currentColor', 'stroke-width': '1.7', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }, icon);
    const sats = s('g', {}, g);
    const label = s('text', { class: 'label' }, g);
    g.addEventListener('click', ev => { ev.stopPropagation(); hideTip(); if (ev.target.classList.contains('sat')) return; onSelect(n.id); });
    g.addEventListener('keydown', ev => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); onSelect(n.id); } });
    g.addEventListener('pointerenter', () => showTip(n.id));
    g.addEventListener('pointerleave', hideTip);
    e = { g, halo, core, ring, icon, iconPath, sats, label };
    els.set(n.id, e);
    return e;
  }

  function paintNode(n) {
    const e = nodeEl(n);
    const r = radius(n);
    const sel = selection.node === n.id;
    e.g.setAttribute('class', `node ${n.status}${sel ? ' selected' : ''}${focus && !focus.has(n.id) ? ' dim' : ''}${focus?.has(n.id) ? ' focus' : ''}`);
    e.g.setAttribute('aria-label', n.title || n.label || n.url || 'Source');
    e.halo.setAttribute('r', r + 22);
    e.core.setAttribute('r', r);
    e.core.setAttribute('fill', `url(#core${Math.min(3, n.depth)})`);
    e.ring.setAttribute('r', r + 5);
    const ic = ICONS[n.kind] || ICONS.web;
    e.iconPath.setAttribute('d', ic);
    const sc = (n.parent ? 0.78 : 1.05);
    e.icon.setAttribute('transform', `translate(${-12 * sc},${-12 * sc}) scale(${sc})`);
    if (n.kind === 'youtube') e.iconPath.setAttribute('fill', 'currentColor'); else e.iconPath.setAttribute('fill', 'none');
    const text = clip(n.title || n.label || (n.url || '').replace(/^https?:\/\/(www\.)?/, ''), n.parent ? 30 : 44);
    e.label.textContent = text;
    e.label.setAttribute('y', r + 20);
    e.label.setAttribute('class', 'label' + (n.parent ? '' : ' root'));
    // satellites = insights, coloured by kind, on an orbit around the node
    e.sats.replaceChildren();
    const ins = n.insights || [];
    ins.forEach((it, i) => {
      const a = -Math.PI / 2 + (i - (ins.length - 1) / 2) * 0.42;
      const or = r + 11;
      const c = s('circle', { class: 'sat' + (sel && selection.insight === i ? ' active' : ''), r: 4.5, cx: Math.cos(a) * or, cy: Math.sin(a) * or, fill: KIND_COLORS[it.kind] || KIND_COLORS.claim }, e.sats);
      c.addEventListener('click', ev => { ev.stopPropagation(); hideTip(); onInsight(n.id, i); });
      c.addEventListener('pointerenter', ev => { ev.stopPropagation(); showTip(n.id, i); });
    });
  }

  function edgeKey(e) { return e.from + '>' + e.to; }
  function paintEdges() {
    const live = new Set();
    for (const ed of model.edges) {
      const key = edgeKey(ed);
      live.add(key);
      let p = edgeEls.get(key);
      if (!p) { p = s('path', {}, edgeLayer); edgeEls.set(key, p); }
      const child = model.nodes.find(n => n.id === ed.to);
      const busy = !ed.cross && child && (child.status === 'reading' || child.status === 'analyzing');
      const hot = selection.node && (ed.from === selection.node || ed.to === selection.node);
      const faded = focus && !(focus.has(ed.from) && focus.has(ed.to));
      p.setAttribute('class', 'edge' + (ed.cross ? ' cross' : '') + (ed.added ? ' added' : '') + (busy ? ' live' : '') + (hot ? ' hot' : '') + (faded ? ' dim' : ''));
    }
    for (const [k, p] of edgeEls) if (!live.has(k)) { p.remove(); edgeEls.delete(k); }
  }

  let focus = null; // Set of node ids to emphasise (others dim), or null
  function setFocus(ids) { focus = ids && ids.size ? ids : null; model.nodes.forEach(paintNode); paintEdges(); }
  let lastShape = '';
  function update(next, sel = selection, { force = false } = {}) {
    const shape = next.nodes.length + ':' + next.edges.length + ':' + (next.id || '');
    const structural = force || shape !== lastShape;
    lastShape = shape;
    model = next; selection = sel;
    const ids = new Set(model.nodes.map(n => n.id));
    for (const [id, e] of els) if (!ids.has(id)) { e.g.remove(); els.delete(id); pos.delete(id); target.delete(id); }
    model.nodes.forEach(paintNode);
    paintEdges();
    if (structural) {
      layout(model.nodes);
      animate();
      if (!userMoved) setTimeout(() => fit(true), 60);
    } else paintPositions();
  }

  function setSelection(sel) {
    selection = sel;
    model.nodes.forEach(paintNode);
    paintEdges();
    paintPositions();
  }

  // ---------- tooltip ----------
  function showTip(id, i) {
    const n = model.nodes.find(x => x.id === id);
    if (!n) return;
    tip.replaceChildren();
    const b = document.createElement('b');
    const sp = document.createElement('span');
    if (i !== undefined && n.insights?.[i]) {
      b.textContent = n.insights[i].title;
      sp.textContent = n.insights[i].kind;
    } else {
      b.textContent = n.title || n.label || n.url || 'Source';
      sp.textContent = n.status === 'done' && n.navigation ? 'Menu page' : n.status === 'done' ? `${n.insights.length} insight${n.insights.length === 1 ? '' : 's'}` : n.status === 'error' ? 'Could not read' : n.status === 'queued' ? 'Waiting' : n.status === 'stopped' ? 'Stopped' : 'Working…';
    }
    tip.append(b, sp);
    tip.hidden = false;
    const p = pos.get(id) || { x: 0, y: 0 };
    const hostR = tipHost.getBoundingClientRect(), svgR = svg.getBoundingClientRect();
    const x = svgR.left - hostR.left + view.x + p.x * view.k;
    const y = svgR.top - hostR.top + view.y + p.y * view.k;
    tip.style.left = Math.min(hostR.width - 310, Math.max(8, x + 24)) + 'px';
    tip.style.top = Math.max(8, y - 20) + 'px';
  }
  function hideTip() { tip.hidden = true; }

  // ---------- view ----------
  function bounds() {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const [id, p] of target) {
      const n = model.nodes.find(q => q.id === id);
      const r = n ? radius(n) + 30 : 40;
      x0 = Math.min(x0, p.x - r - 70); x1 = Math.max(x1, p.x + r + 70);
      y0 = Math.min(y0, p.y - r); y1 = Math.max(y1, p.y + r + 30);
    }
    return x0 === Infinity ? null : { x0, y0, x1, y1 };
  }
  function tweenView(to, ms = 450) {
    const from = { ...view }, t0 = performance.now();
    const step = now => {
      const t = Math.min(1, (now - t0) / ms), e = 1 - Math.pow(1 - t, 3);
      view = { x: from.x + (to.x - from.x) * e, y: from.y + (to.y - from.y) * e, k: from.k + (to.k - from.k) * e };
      applyView();
      if (t < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }
  function fit(auto = false) {
    const b = bounds();
    if (!b) return;
    const { w, h } = size();
    const padTop = 70, pad = 30;
    const k = Math.min(1.35, Math.max(0.2, Math.min((w - pad * 2) / (b.x1 - b.x0), (h - padTop - pad) / (b.y1 - b.y0))));
    const to = { k, x: w / 2 - ((b.x0 + b.x1) / 2) * k, y: padTop + (h - padTop - pad) / 2 - ((b.y0 + b.y1) / 2) * k };
    if (!auto) userMoved = false;
    tweenView(to);
  }
  function zoomBy(f, cx, cy) {
    const { w, h } = size();
    cx ??= w / 2; cy ??= h / 2;
    const k = Math.min(3, Math.max(0.15, view.k * f));
    view = { k, x: cx - (cx - view.x) * (k / view.k), y: cy - (cy - view.y) * (k / view.k) };
    userMoved = true;
    applyView();
  }
  function centerOn(id) {
    const p = target.get(id);
    if (!p) return;
    const { w, h } = size();
    const k = Math.max(view.k, 0.8);
    tweenView({ k, x: w / 2 - p.x * k, y: h / 2 - p.y * k });
    userMoved = true;
  }

  svg.addEventListener('wheel', ev => {
    ev.preventDefault();
    const r = svg.getBoundingClientRect();
    zoomBy(Math.exp(-ev.deltaY * 0.0015), ev.clientX - r.left, ev.clientY - r.top);
  }, { passive: false });
  let drag = null;
  svg.addEventListener('pointerdown', ev => {
    if (ev.target.closest('.node')) return;
    drag = { x: ev.clientX, y: ev.clientY, vx: view.x, vy: view.y, moved: false };
    svg.setPointerCapture(ev.pointerId);
    svg.classList.add('panning');
  });
  svg.addEventListener('pointermove', ev => {
    if (!drag) return;
    const dx = ev.clientX - drag.x, dy = ev.clientY - drag.y;
    if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
    view.x = drag.vx + dx; view.y = drag.vy + dy;
    userMoved = true;
    applyView();
  });
  const endDrag = () => {
    if (drag && !drag.moved) onBackground();
    drag = null; svg.classList.remove('panning');
  };
  svg.addEventListener('pointerup', endDrag);
  svg.addEventListener('pointercancel', () => { drag = null; svg.classList.remove('panning'); });
  new ResizeObserver(() => { if (!userMoved) fit(true); }).observe(svg);
  applyView();

  return {
    update, setSelection, setFocus, fit: () => fit(false), zoomIn: () => zoomBy(1.25), zoomOut: () => zoomBy(0.8), centerOn,
    reset() { userMoved = false; },
    clear() { els.forEach(e => e.g.remove()); edgeEls.forEach(p => p.remove()); els.clear(); edgeEls.clear(); pos.clear(); target.clear(); model = { nodes: [], edges: [] }; lastShape = ''; userMoved = false; }
  };
}
