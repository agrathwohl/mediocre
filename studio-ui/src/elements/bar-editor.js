import { deal } from '../lib/ideas.js';
import { El, html, I, many, define } from '../lib/element.js';
import { MARKS } from '../lib/abc-notes.js';
// Changes only what you marked. You hear the change against what you had before anything is kept, and every kept change is one step back.
const LOUD = ['ppp', 'pp', 'p', 'mp', 'mf', 'f', 'ff', 'fff'];
define('ms-bar-editor', class extends El {
  start() { this.draw(); this.on('select draft edits version play asks', () => this.draw()); }
  view() {
    const s = this.studio, d = s.draft, drumsOnly = s.marked.every((i) => s.run.voices[i].drum);
    if (s.sel.none) return html`<div class="pad stack"><h3 class="sub">Nothing is marked</h3><ul class="how"><li><b>Click</b> the score to play from there.</li><li><b>Drag</b> over it to mark bars. Then you can change their notes here${s.noComposer ? '' : ', or tell the composer what you want'}.</li><li><b>Click a name</b> to mark that voice for the whole piece.</li></ul>${this.trial()}${s.trouble && d ? html`<p role="alert"><span class="tag bad">Not saved</span> ${s.trouble}. Nothing in the file has changed.</p>` : ''}${this.kept()}${this.pins()}</div>`;
    return html`<div class="pad stack"><h3 class="sub">Change ${s.words()}</h3>
      <div class="tools"><div><p class="small soft">Pitch</p><div class="row"><div class="join">${[[-12, '−8ve', 'Down an octave'], [-1, '−½', 'Down a half step'], [-.5, '−¼', 'Down a quarter tone'], [.5, '+¼', 'Up a quarter tone'], [1, '+½', 'Up a half step'], [12, '+8ve', 'Up an octave']].map(([n, w, t]) => html`<button class="b" data-do="move" data-by="${n}" data-key="e-p${n}" aria-label="${t}" title="${t}" ${drumsOnly ? 'disabled' : ''}>${w}</button>`)}</div></div></div>
      <div><p class="small soft">Loudness, quiet to loud</p><div class="join loud">${LOUD.map((l, i) => html`<button class="b" data-do="loud" data-l="${l}" data-key="e-${l}" title="${l}" aria-label="Loudness ${l}"><i style="height:${5 + i * 2.6}px"></i></button>`)}</div></div>
      <div><p class="small soft">On every note</p><div class="join marks">${MARKS.map(([k, w, sign, why]) => html`<button class="b" data-do="sign" data-m="${k}" data-key="e-m${k}" title="${why}" aria-pressed="${String(s.has(k))}" ${drumsOnly && k === 'slide' ? 'disabled' : ''}><i aria-hidden="true">${sign}</i><span>${w}</span></button>`)}</div></div>
      <div><p class="small soft">Take out</p><button class="b" data-do="hush" data-key="e-hush">Silence</button></div></div>
      ${d ? this.trial()
      : html`<p class="small soft">You hear it first. Nothing is kept until you say so.</p>`}
      ${s.trouble ? html`<p role="alert"><span class="tag bad">Not saved</span> ${s.trouble}. Nothing in the file has changed.</p>` : ''}
      ${this.kept()}
      ${s.noComposer ? this.pins() : html`<div class="ask"><label for="ask-${this.id}">Or tell the composer what you want here</label><div class="row chips">${this.ideas().map((d, i) => html`<button class="b idea" data-do="idea" data-i="${i}" data-key="e-i${i}">${d.short}</button>`)}<button class="b bare" data-do="others" data-key="e-others">Other ideas</button></div><div class="row"><textarea class="grow" id="ask-${this.id}" rows="1" placeholder="More broken, and leave a hole before the drop">${this.typed || ''}</textarea><button class="b" data-do="ask" data-key="e-ask">${s.wishTo ? 'Send' : 'Save for the composer'}</button></div>
      ${this.pins()}</div>`}</div>`;
  }
  trial() {
    const s = this.studio, d = s.draft; if (!d) return ''; const touched = [...new Set(d.places.map((p) => p[0]))].map((v) => `${s.run.voices[v].label}, bar ${short(d.places.filter((p) => p[0] === v).map((p) => p[1]))}`);
    return html`<div class="trial" role="status"><p><b>${d.labels.join(', ')}.</b> ${many(d.places.length, 'bar')} would change: ${touched.join('; ')}. Nothing else moves.</p>${s.run.file ? html`<p class="small soft">Keep writes into <b>${s.run.file.split('/').pop()}</b>. The file as it is now is copied to studio_history first.</p>` : ''}
        <div class="apart"><div class="join" role="radiogroup" aria-label="Which version you hear"><button class="b hear" role="radio" data-do="was" data-key="e-was" aria-pressed="${String(s.version === 'now')}" aria-checked="${String(s.version === 'now')}">${I.play} Before</button><button class="b hear" role="radio" data-do="will" data-key="e-will" aria-pressed="${String(s.version === 'draft')}" aria-checked="${String(s.version === 'draft')}">${I.play} After</button></div>
        <div class="row"><button class="b" data-do="drop" data-key="e-drop" ${s.saving ? 'disabled' : ''}>Drop it</button><button class="b main" data-do="keep" data-key="e-keep" ${s.saving ? 'disabled' : ''}>${s.saving ? 'Saving' : 'Keep the change'}</button></div></div></div>`;
  }
  kept() { const s = this.studio; return s.edits.length ? html`<div class="kept"><p class="small soft">Kept changes</p><ol>${s.edits.map((e, i) => html`<li><span>${e.label}: ${[...new Set(e.places.map((p) => s.run.voices[p[0]].label))].join(', ')}, bar ${short(e.places.map((p) => p[1]))}</span>${i === s.edits.length - 1 ? html`<button class="b bare" data-do="back" data-key="e-undo">${I.undo} Undo</button>` : ''}</li>`)}</ol></div>` : ''; }
  pins() { const s = this.studio; return (s.asks || []).length ? html`<ul class="small pins">${s.asks.map((a, i) => html`<li>${a.sent ? html`<span class="tag ok">In the next pass</span> ` : ''}<button class="b bare" data-do="visit" data-i="${i}" data-key="e-v${i}">${I.play} ${a.where}</button> ${a.text}</li>`)}</ul>` : ''; }
  sign(b) { const m = MARKS.find((x) => x[0] === b.dataset.m); this.studio.mark(m[0], m[1]); this.try(); }
  move(b) { this.studio.transpose(+b.dataset.by); this.try(); } loud(b) { this.studio.loudness(b.dataset.l); this.try(); } hush() { this.studio.silence(); this.try(); }
  try() { const s = this.studio; if (s.draft) s.playSelection(); }
  was() { this.hear('now'); } will() { this.hear('draft'); } hear(v) { const s = this.studio; s.use(v); if (!s.playing) s.playSelection(); }
  keep() { this.studio.keep(); } drop() { this.studio.dropDraft(); } back() { this.studio.undo(); }
  // With a run that works here, your words go to the composer at once. Without one they wait for the next question
  ideas() { return deal('review', this.studio.run.voices.map((v) => ({ ...v, clef: v.drum ? 'perc' : v.clef })), this.turned || 0, 2).slice(0, 3); }
  others() { this.turned = (this.turned || 0) + 1; this.draw(); }
  idea(b) { const t = this.$('textarea'); t.value = this.ideas()[+b.dataset.i].long; t.focus(); }
  async ask() { const t = this.$('textarea'), s = this.studio; if (!t.value.trim()) return t.focus(); if (s.wishTo) { const words = t.value.trim(), where = s.words(), sel = { ...s.sel }; try { await s.wishTo(s.words(sel, 'id'), words); } catch (e) { s.trouble = e.message; return this.draw(); } s.trouble = null; (s.asks ??= []).push({ where, sel, text: words, sent: true }); this.typed = ''; this.$('textarea').value = ''; return s.say('asks'); } (s.asks ??= []).push({ where: s.words(), at: s.words(s.sel, 'id'), sel: { ...s.sel }, text: t.value.trim() }); this.typed = ''; t.value = ''; s.say('asks'); }
  visit(b) { const s = this.studio, { sel } = s.asks[+b.dataset.i]; s.select(sel.from, sel.to, sel.voices); s.playSelection(); }
  draw() { const t = this.$('textarea'); if (t) this.typed = t.value; super.draw(); }
});
// 3,4,5,9 -> 3–5, 9
export const short = (l) => { const a = [...new Set(l)].sort((x, y) => x - y), out = []; for (let i = 0; i < a.length; i++) { const f = a[i]; while (a[i + 1] === a[i] + 1) i++; out.push(f === a[i] ? f : `${f}–${a[i]}`); } return out.length > 4 ? `${out.slice(0, 3).join(', ')} and ${out.length - 3} more places` : out.join(', '); };
