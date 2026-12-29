import { El, html, define, show } from '../lib/element.js';
// The panel beside the score. Three things you can do with a piece, always at the same place: change the notes, change the sounds, save it. It never changes tab by itself.
const TABS = [['change', 'Change'], ['sounds', 'Sounds'], ['save', 'Save']];
define('ms-side', class extends El {
  start() {
    const s = this.studio; if (!s.abc) { this.$('[data-tab=change]')?.remove(); this.prepend(document.createElement('nav')); } else this.prepend(document.createElement('nav'));
    if (!s.run.sounds?.length && !s.run.ramps?.length) show(this.$('[data-tab=sounds]'), html`<div class="pad stack"><h3 class="sub">${s.run.patch ? 'No sounds of its own' : 'No sounds of its own yet'}</h3><p class="soft">${s.run.patch ? 'This version plays only sampled instruments, and nothing in it moves by itself.' : 'You hear standard sounds now. The run makes the sounds of this piece after the notes. They come in here by themselves.'}</p></div>`);
    this.turn(this.tab); this.on('draft moves levels mix', () => this.nav());
  }
  get has() { return TABS.filter(([k]) => this.$(`:scope > [data-tab=${k}]`)); }
  // A dot shows that something in this tab is not kept yet
  nav() { const s = this.studio, open = { change: !!s.draft, sounds: !!s.moves?.size }; show(this.$('nav'), html`<div class="tabs" role="tablist" aria-label="What you do with the piece">${this.has.map(([k, w]) => html`<button role="tab" data-do="pick" data-k="${k}" data-key="s-${k}" aria-selected="${String(k === this.tab)}">${w}${open[k] ? html`<i title="Not kept yet"></i>` : ''}</button>`)}</div>`); }
  turn(k) { const l = this.has.map((x) => x[0]); this.tab = l.includes(k) ? k : l[0]; for (const x of l) this.$(`:scope > [data-tab=${x}]`).hidden = x !== this.tab; this.nav(); this.tell('tab', { tab: this.tab }); }
  pick(b) { this.turn(b.dataset.k); this.scrollTop = 0; this.$(`[data-key=s-${b.dataset.k}]`).focus(); }
});
