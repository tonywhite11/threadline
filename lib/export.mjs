// Export a saved map as Markdown (notes, scripts) or clean JSON.

const KIND_LABEL = { evidence: 'Evidence', claim: 'Claim', context: 'Context', caveat: 'Caveat' };

// Browser "text fragment" link that opens the page scrolled to the quote.
export function quoteLink(node, insight) {
  const para = node.paragraphs?.find(p => p.id === insight.paragraphId);
  if (para?.href) return para.href; // YouTube timestamp
  if (!node.url || node.kind === 'pdf') return node.url || null;
  const enc = s => encodeURIComponent(s).replace(/-/g, '%2D').replace(/,/g, '%2C');
  const words = insight.quote.split(/\s+/).filter(Boolean);
  const frag = words.length <= 10 ? enc(words.join(' ')) : `${enc(words.slice(0, 5).join(' '))},${enc(words.slice(-5).join(' '))}`;
  return `${node.url}#:~:text=${frag}`;
}

export function toMarkdown(map) {
  const done = map.nodes.filter(n => n.status === 'done');
  const lines = [];
  lines.push(`# ${map.title}`, '');
  lines.push(`*Explored ${new Date(map.createdAt).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' })} with ${map.model} · ${done.length} sources · ${done.reduce((a, n) => a + n.insights.length, 0)} verified insights*`, '');
  const root = map.nodes[0];
  if (root?.summary) lines.push('> ' + root.summary, '');
  const nodeOf = id => map.nodes.find(n => n.id === id);
  const VERDICT = { agree: 'Sources agree', disagree: 'Sources disagree', mixed: 'Mixed', single: 'One source' };
  const syn = map.synthesis;
  if (syn?.themes?.length) {
    lines.push('## Synthesis', '');
    if (syn.overview) lines.push(syn.overview, '');
    for (const t of syn.themes) {
      lines.push(`### ${t.title} — *${VERDICT[t.verdict] || t.verdict}*`, '');
      if (t.summary) lines.push(t.summary, '');
      if (t.tension) lines.push(`**Where they differ:** ${t.tension}`, '');
      for (const r of t.refs) {
        const n = nodeOf(r.node), it = n?.insights?.[r.i];
        if (it) lines.push(`- ${n.title}: **${it.title}** — “${it.quote}”`);
      }
      lines.push('');
    }
    if (syn.gaps?.length) { lines.push('**Open questions**', ''); for (const g of syn.gaps) lines.push(`- ${g}`); lines.push(''); }
  }
  if (map.qa?.length) {
    lines.push('## Questions & answers', '');
    for (const q of map.qa) {
      lines.push(`### ${q.question}`, '', q.answer, '');
      q.citations.forEach((c, k) => lines.push(`${k + 1}. ${c.title}: “${c.quote}”`));
      lines.push('');
    }
  }
  if (syn?.themes?.length || map.qa?.length) lines.push('## Sources', '');
  const children = id => map.nodes.filter(n => n.parent === id);
  const walk = (node, level) => {
    if (node.status === 'done') {
      const h = '#'.repeat(Math.min(6, level + 2));
      lines.push(`${h} ${node.title}`, '');
      const meta = [node.url ? `<${node.url}>` : null, node.siteName || null].filter(Boolean).join(' · ');
      if (meta) lines.push(meta, '');
      if (node.summary) lines.push(node.summary, '');
      for (const ins of node.insights) {
        const para = node.paragraphs?.find(p => p.id === ins.paragraphId);
        const where = para?.label ? ` (${para.label})` : '';
        lines.push(`- **${ins.title}** — *${KIND_LABEL[ins.kind] || ins.kind}*${where}`);
        if (ins.explanation) lines.push(`  ${ins.explanation}`);
        const link = quoteLink(node, ins);
        lines.push(`  > “${ins.quote}”${link ? ` [source](${link})` : ''}`);
      }
      lines.push('');
    } else if (node.status === 'error') {
      lines.push(`${'#'.repeat(Math.min(6, level + 2))} ⚠ Could not read: ${node.label || node.url}`, '', node.message || '', '');
    }
    for (const c of children(node.id)) walk(c, level + 1);
  };
  if (root) walk(root, 0);
  lines.push('---', 'Every quote above was checked against the source text by Threadline. A verified quote shows the source says it; it does not prove the claim is true.');
  return lines.join('\n');
}

export function toJSON(map) {
  return {
    title: map.title, createdAt: map.createdAt, provider: map.provider, model: map.model, usage: map.usage,
    sources: map.nodes.map(n => ({
      id: n.id, parent: n.parent, depth: n.depth, status: n.status, url: n.url, kind: n.kind,
      title: n.title, summary: n.summary, error: n.status === 'error' ? n.message : undefined,
      insights: (n.insights || []).map(i => ({ title: i.title, kind: i.kind, explanation: i.explanation, quote: i.quote, link: quoteLink(n, i) }))
    })),
    links: map.edges,
    synthesis: map.synthesis ? {
      overview: map.synthesis.overview, gaps: map.synthesis.gaps,
      themes: map.synthesis.themes.map(t => ({ title: t.title, verdict: t.verdict, summary: t.summary, tension: t.tension || undefined, insights: t.refs.map(r => ({ source: r.node, index: r.i })) }))
    } : undefined,
    questions: map.qa?.length ? map.qa.map(q => ({ question: q.question, answer: q.answer, citations: q.citations.map(c => ({ source: c.node, quote: c.quote })) })) : undefined
  };
}
