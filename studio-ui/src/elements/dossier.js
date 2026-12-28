import { El, html, I, define, show, many } from '../lib/element.js';
import { prose } from '../lib/prose.js';
import { titleOf, planned } from '../lib/progress.js';
// All that the run writes besides the notes: what it read about the two styles, the drum kit, the arc, the parts, its text about the score, the sound plan.
// feed(state) can come twice a second. A tab is drawn again only when its own content has changed, so you never lose your place while you read.
const minutes = (t) => { const m = /(\d+):(\d\d)/.exec(t || '') || /([\d.]+)\s*(?:min|m\b)/i.exec(t || ''); return m ? +m[1] + (m[2] ? m[2] / 60 : 0) : 0; };
const TABS = [
  { id: 'research', name: 'The two styles', of: (s) => s.genreResearch?.markdown?.trim() },
  { id: 'drums', name: 'Drum kit', of: (s) => s.drumPrescription },
  { id: 'arc', name: 'Movements', of: (s) => s.movementPlan },
  { id: 'parts', name: 'Parts', of: (s) => s.segmentPlans?.length ? s.segmentPlans : null },
  { id: 'music', name: 'About the score', of: (s) => { const own = (s.descriptions || []).filter((x) => x.analysis).map((x) => ({ name: x.movement, text: x.analysis })), l = own.length ? own : (s.section6Docs || []).map((x) => ({ name: x.movement, text: x.section6 })); return l.length ? l : null; }, late: true },
  { id: 'mix', name: 'Sound plan', of: (s) => s.sc3MixPlans?.length ? s.sc3MixPlans : null, late: true },
  { id: 'calls', name: 'Steps so far', of: (s) => s.calls?.length ? s.calls.map((c) => ({ call: c.call, what: c.displayLabel || c.label, says: c.headline, more: c.excerpt, seconds: c.seconds, status: c.status, errors: c.errors })) : null, late: true },
];
define('ms-dossier', class extends El {
  start() {
    this.has = {}; this.key = {}; this.pick = {}; this.new = new Set(); show(this, html`<div class="tabs" role="tablist" aria-label="What the run has written"></div><div class="leaf" role="tabpanel"></div>`);
    this.addEventListener('keydown', (e) => { if (e.target.role !== 'tab' || !/Arrow(Left|Right)/.test(e.key)) return; const l = this.$$('[role=tab]:not(:disabled)'), n = l[(l.indexOf(e.target) + (e.key === 'ArrowRight' ? 1 : -1) + l.length) % l.length]; n.click(); this.$(`[data-t=${n.dataset.t}]`).focus(); });
    if (this.waiting) this.feed(this.waiting);
  }
  feed(s) {
    if (!this.has) { this.waiting = s; return; } const same = this.s?.selectedRunId === s.selectedRunId; this.s = s; let fresh = null;
    for (const t of TABS) { const v = t.of(s) || (same ? this.has[t.id] : null), key = v ? JSON.stringify(v) : ''; if (key === (this.key[t.id] || '')) continue; if (v && !this.has[t.id] && !t.late) fresh = t.id; if (v && this.fed && t.id !== this.tab) this.new.add(t.id); this.key[t.id] = key; this.has[t.id] = v; if (t.id === this.tab) this.leaf(); }
    if (fresh && !this.chosen) { this.tab = this.fed ? fresh : TABS.find((t) => this.has[t.id]).id; this.new.delete(this.tab); this.leaf(); } this.fed = true; this.row();
  }
  // Tabs that have something, and the one that is being written now
  row() {
    const s = this.s, next = s.isLive && TABS.slice(0, 4).find((t) => !this.has[t.id] && (t.id !== 'arc' || !this.has.parts)), l = TABS.filter((t) => this.has[t.id] || t === next), key = l.map((t) => t.id + !!this.has[t.id] + this.new.has(t.id)).join() + this.tab; if (key === this.rowKey) return; this.rowKey = key; const had = document.activeElement?.dataset?.t;
    show(this.$('.tabs'), html`${l.map((t) => html`<button class="tab" role="tab" data-do="turn" data-t="${t.id}" aria-selected="${String(t.id === this.tab)}" tabindex="${t.id === this.tab ? 0 : -1}" ${this.has[t.id] ? '' : 'disabled'}>${t.name}${this.has[t.id] ? this.new.has(t.id) ? html`<span class="tag you">New</span>` : '' : html`<span class="tag">Being written</span>`}</button>`)}`); if (had) this.$(`[data-t=${had}]`)?.focus({ preventScroll: true });
    if (!this.tab) show(this.$('.leaf'), html`<div class="pad wait"><p><b>It is reading up on ${s.run?.classicalGenre || 'the first style'} and ${s.run?.modernGenre || 'the second style'}.</b></p><p class="soft">What it finds opens here as soon as it is written. Then come the drum kit, the movements and the parts. You can read all of it while the piece is composed.</p></div>`);
  }
  turn(b) { this.chosen = true; this.tab = b.dataset.t; this.new.delete(this.tab); this.rowKey = null; this.row(); this.leaf(); }
  leaf() { const at = this.$('.leaf'), top = at.querySelector('.text')?.scrollTop; show(at, this[`see_${this.tab}`](this.has[this.tab])); if (top) at.querySelector('.text').scrollTop = top; }
  long(text, id) { const { body, heads } = prose(text, id), deep = Math.min(...heads.map((h) => h.deep)), l = heads.filter((h) => h.deep <= deep + 1); return html`<div class="read">${l.length > 2 ? html`<nav aria-label="On this page"><ul>${l.map((h) => html`<li class="${h.deep > deep ? 'in' : ''}"><button data-do="jump" data-to="${h.id}">${h.text}</button></li>`)}</ul></nav>` : ''}<div class="prose">${body}</div></div>`; }
  jump(b) { const h = this.$(`#${CSS.escape(b.dataset.to)}`); h.scrollIntoView({ block: 'start', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' }); h.focus({ preventScroll: true }); }
  see_research(t) { return this.long(t, 'd-r'); }
  see_drums(d) {
    const kit = d.drumKit || [], groups = {}; for (const x of kit) { const [g, ...rest] = (x.role || '').split(/\s*[—–:.]\s+|\s-\s/); (groups[(g || 'other').trim().slice(0, 40).toLowerCase()] ??= []).push({ ...x, why: rest.length ? x.role.slice(g.length).replace(/^\s*[—–:.-]\s*/, '') : '' }); }
    return html`<div class="pad stack kit"><p class="lead">${many(kit.length, 'sound')} in the kit.</p>${Object.entries(groups).map(([g, l]) => html`<section><h4 class="sub">${g[0].toUpperCase() + g.slice(1)}</h4><ul>${l.map((x) => html`<li><span class="num">${x.gm}</span><div><b>${x.name}</b>${x.why ? html`<p>${x.why}</p>` : ''}</div></li>`)}</ul></section>`)}</div>
      ${d.patternGuidance || d.reasoning ? html`<div class="pad prose line">${d.patternGuidance ? html`<h3>How they should play</h3>${prose(d.patternGuidance, 'd-g').body}` : ''}${d.reasoning ? html`<h3>Why these</h3>${prose(d.reasoning, 'd-w').body}` : ''}</div>` : ''}`;
  }
  see_arc(p) {
    const l = p.movements || [], long = l.map((m) => minutes(m.durationTarget)), sum = long.reduce((a, b) => a + b, 0), row = (k, v) => v ? html`<div><dt>${k}</dt><dd>${prose(v, 'x').body}</dd></div>` : '';
    return html`<div class="pad prose"><h3>The whole arc</h3>${prose(p.overallArc, 'd-a').body}</div>${sum && l.length > 1 ? html`<div class="pad"><div class="bars" aria-hidden="true">${l.map((m, i) => html`<span style="flex:${long[i] || sum / l.length}"><b>${i + 1}</b> ${(m.durationTarget || '').replace(/\s*\(.*/, '')}</span>`)}</div></div>` : ''}
      ${l.map((m, i) => html`<section class="pad mv"><h3 class="title"><span class="num soft">${m.number || i + 1}</span> ${titleOf(this.s, m.number || i + 1)}</h3><div class="prose">${prose(m.character, 'x').body}</div><dl>${row('Length', m.durationTarget)}${row('Tempo', m.tempo)}${row('Key', m.key)}${row('Form', m.form)}</dl></section>`)}
      ${p.sharedThemes ? html`<div class="pad prose line"><h3>Themes that come back</h3>${prose(p.sharedThemes, 'd-t').body}</div>` : ''}`;
  }
  see_parts(l) {
    const m = l.find((x) => x.movement === this.pick.m) || l.at(-1), n = Math.min(this.pick.s ?? 0, m.segments.length - 1), g = m.segments[n], total = m.segments.reduce((a, x) => a + (+x.bars || 1), 0); let bar = 1; const from = m.segments.slice(0, n).reduce((a, x) => a + (+x.bars || 0), 1), clean = (t) => (t || '').replace(/\s*\(bars[^)]*\)/i, '');
    return html`<div class="pad stack">${l.length > 1 || planned(this.s).length > 1 ? html`<div class="row">${l.map((x) => html`<button class="b" data-do="move" data-m="${x.movement}" data-key="ds-m${x.movement}" aria-pressed="${String(x === m)}">Movement ${x.movement}</button>`)}</div>` : ''}<div><h3 class="title">${m.title}</h3><p class="soft">${[m.meter, m.key && `key ${m.key}`, many(total, 'bar'), many(m.voices.length, 'voice')].filter(Boolean).join(', ')}</p></div>
      <div class="strip" role="group" aria-label="Parts">${m.segments.map((x, i) => { const s = bar; bar += +x.bars || 0; return html`<button data-do="part" data-n="${i}" data-key="ds-s${i}" style="flex:${+x.bars || 1}" aria-pressed="${String(i === n)}" aria-label="${clean(x.name)}, from bar ${s}"><b>${(clean(x.name).split(/\s*[—–:]\s*/)[0] || i + 1).slice(0, 12)}</b><small>${s}</small></button>`; })}</div>
      <section aria-live="polite"><h4 class="sub">${clean(g.name)}</h4><p class="small soft">Bars ${from} to ${from + (+g.bars || 1) - 1}${g.tempo ? `, tempo ${String(g.tempo).replace('1/4=', '')}` : ''}</p><div class="prose">${prose(g.brief, 'x').body}</div></section></div>
      <div class="pad line"><h4 class="sub">Who plays</h4><ul class="who">${m.voices.map((v) => html`<li><b>${v.name || v.id}</b><p>${v.role}</p></li>`)}</ul></div>`;
  }
  move(b) { this.pick = { m: +b.dataset.m, s: 0 }; this.again(b); } part(b) { this.pick.s = +b.dataset.n; this.pick.m ??= this.has.parts.at(-1).movement; this.again(b); }
  again(b) { const k = b.dataset.key; this.leaf(); this.$(`[data-key="${k}"]`)?.focus({ preventScroll: true }); }
  see_music(l) { const i = Math.min(this.pick.d ?? 0, l.length - 1); return html`${l.length > 1 ? html`<div class="pad row">${l.map((x, n) => html`<button class="b" data-do="doc" data-n="${n}" data-key="ds-d${n}" aria-pressed="${String(n === i)}">Movement ${x.name}</button>`)}</div>` : ''}${this.long(l[i].text, 'd-m')}`; }
  doc(b) { this.pick.d = +b.dataset.n; this.again(b); }
  see_mix(l) {
    const who = (p, vi) => vi < 0 ? 'The whole mix' : this.s.sc3Pieces?.find((x) => x.movement === p.movement)?.meta?.voices?.[vi]?.name || `Voice ${vi + 1}`, ROOM = { dub_space: 'a dub room with long echoes', bayreuth_hall: 'a large opera hall', chamber_room: 'a small room', industrial_void: 'a huge empty factory' };
    return html`${l.map((p) => html`<section class="pad stack mv"><h3 class="title">${l.length > 1 ? `Movement ${p.movement}` : 'How it will sound'}</h3>${ROOM[p.fxStyle] ? html`<p>It sounds as if played in ${ROOM[p.fxStyle]}.</p>` : ''}
      ${(p.customVoiceSpecs || []).length ? html`<h4 class="sub">New sounds made for this piece</h4><ul class="who">${p.customVoiceSpecs.map((d) => html`<li><b>${who(p, d.vi)}</b><p>${d.designBrief}</p></li>`)}</ul>` : ''}
      <h4 class="sub">What each voice plays on</h4><ul class="who">${(p.voices || []).map((v) => html`<li><b>${who(p, v.vi)}</b><p>${v.bank ? `Samples: ${v.bank.replace(/_/g, ' ')}` : `Made by the computer: ${String(v.archetype || '').replace(/_/g, ' ')}`}</p></li>`)}</ul></section>`)}`;
  }
  see_calls(l) { return html`<ol class="calls">${l.toReversed().map((c) => html`<li><div class="apart"><b>${c.what}</b><span class="num small soft">${c.status === 'streaming' ? 'working' : c.seconds ? `${Math.round(c.seconds)} s` : ''}</span></div><p>${c.says}</p>${c.more && c.more !== c.says ? html`<p class="small soft">${c.more}</p>` : ''}${c.status === 'error' || c.errors?.length ? html`<p><span class="tag bad">Error</span> ${c.errors?.[0]?.message || c.errors?.[0] || ''}</p>` : ''}</li>`)}</ol>`; }
});
