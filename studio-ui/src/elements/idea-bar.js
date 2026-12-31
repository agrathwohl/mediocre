import { El, html, I, define } from '../lib/element.js';
import { IDEAS } from '../lib/studio.js';
// The one line under the music. It asks for one thing at a time: point at the music, try something on it, then keep it or let it go. What you try plays at once.
define('ms-idea-bar', class extends El {
  start() {
    if (!this.studio.abc) { this.hidden = true; return; } this.draw(); this.on('select draft edits version play asks zoomed', () => this.draw());
    this.addEventListener('keydown', (e) => { if (e.target.matches('input') && e.key === 'Enter') { e.preventDefault(); this.send(); } }); this.addEventListener('input', (e) => { if (e.target.matches('input')) { this.typed = e.target.value; this.$('[data-do=send]').hidden = !this.typed.trim(); } });
  }
  view() {
    const s = this.studio, d = s.draft, wrong = s.trouble ? html`<p role="alert"><span class="tag bad">Not saved</span> ${s.trouble}</p>` : '', lucky = html`<button class="b main" data-do="surprise" data-key="i-s">${d ? 'Another surprise' : 'Surprise me'}</button>`;
    if (d) return html`<div class="try"><p><b>${d.labels.join(', ')}</b> <span class="soft">${s.words()}</span></p><div class="join" role="radiogroup" aria-label="What you hear">${[['now', 'Before'], ['draft', 'After']].map(([k, w]) => html`<button class="b hear" role="radio" data-do="hear" data-v="${k}" data-key="i-${k}" aria-pressed="${String(s.version === k)}" aria-checked="${String(s.version === k)}">${w}</button>`)}</div>
      <button class="b bare" data-do="surprise" data-key="i-s">Surprise me again</button><span class="gap"></span>${wrong}<button class="b bare" data-do="drop" data-key="i-drop" ${s.saving ? 'disabled' : ''}>Drop it</button><button class="b main" data-do="keep" data-key="i-keep" ${s.saving ? 'disabled' : ''}>${s.saving ? 'Saving' : 'Keep it'}</button></div>`;
    if (s.sel.none) return html`<div class="rest">${wrong}<p>${s.edits.length ? html`Kept. <button class="b bare" data-do="undo" data-key="i-undo">${I.undo} Undo</button>` : 'Drag over the music to change it'}</p>${lucky}</div>`;
    const drums = s.marked.every((i) => s.run.voices[i].drum), to = s.wishTo || s.forkTo || !s.noComposer, on = s.playing && s.single;
    return html`<div class="try"><p class="what"><b>${s.words()}</b><button class="b bare x" data-do="clear" data-key="i-clear" aria-label="Let go of the mark">×</button></p><button class="b bare" data-do="part" data-key="i-part">${on ? I.stop : I.play} ${on ? 'Stop' : 'Hear it'}</button><button class="b bare loop" data-do="loop" data-key="i-loop" aria-pressed="${String(s.loop)}" aria-label="Repeat what is marked" title="Repeat what is marked">${I.loop}</button><button class="b bare" data-do="zoom" data-key="i-zoom">${s.near ? 'Zoom out' : 'Zoom in'}</button>
      ${lucky}${IDEAS.filter((x) => ['flip', 'back', 'thin'].includes(x[0]) && (x[3] || !drums)).map(([k, w]) => html`<button class="b bare" data-do="idea" data-k="${k}" data-key="i-${k}">${w}</button>`)}<span class="gap"></span>${wrong}${this.nothing ? html`<p class="soft">There is nothing to change here</p>` : ''}
      ${to ? html`<div class="say"><input id="i-say" aria-label="Tell the composer what should happen here" placeholder="Or say what should happen here" value="${this.typed || ''}"><button class="b" data-do="send" data-key="i-send" ${(this.typed || '').trim() ? '' : 'hidden'}>${s.wishTo || !s.forkTo ? 'Send' : 'Write it'}</button></div>` : ''}${this.said ? html`<p class="soft" role="status">${this.said}</p>` : ''}</div>`;
  }
  try(d) { this.nothing = !d; this.said = ''; if (d) this.studio.playSelection(); else this.draw(); }
  surprise() { this.try(this.studio.surprise()); } idea(b) { this.try(this.studio.idea(b.dataset.k)); }
  hear(b) { const s = this.studio; s.use(b.dataset.v); if (!s.playing) s.playSelection(); } keep() { this.studio.keep(); } drop() { this.studio.dropDraft(); } undo() { this.studio.undo(); }
  part() { const s = this.studio; s.playing && s.single ? s.stop() : s.playSelection(); } zoom() { this.studio.say('zoom'); } loop() { this.studio.setLoop(!this.studio.loop); } clear() { this.nothing = false; this.studio.unmark(); }
  // While a run works, your words go into its next pass. After it, they start a new version from this one
  async send() {
    const s = this.studio, text = (this.typed || '').trim(), where = s.words(), at = s.words(s.sel, 'id'), sel = { ...s.sel }; if (!text) return;
    try { if (s.wishTo) await s.wishTo(at, text); else if (s.forkTo) await s.forkTo(at, text); } catch (e) { s.trouble = e.message; return this.draw(); }
    s.trouble = null; (s.asks ??= []).push({ where, at, sel, text, sent: !!s.wishTo }); this.typed = ''; this.said = 'The composer gets it next'; this.draw(); s.say('asks');
  }
});
