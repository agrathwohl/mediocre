import { El, html, define, show } from '../lib/element.js';
// The panel beside the score. It is closed until you ask for it: the exact tools for the notes, the sounds, the plugins, saving, and what the agents did. ms-doors, in the play bar, are the words that open it.
const TABS = [['change', 'Notes'], ['sounds', 'Sounds'], ['plugins', 'Plugins'], ['save', 'Save'], ['agents', 'Agents']];
define('ms-side', class extends El {
  start() {
    const s = this.studio; if (!s.abc) this.$('[data-tab=change]')?.remove(); this.prepend(document.createElement('nav'));
    if (!s.run.sounds?.length && !s.run.ramps?.length) show(this.$('[data-tab=sounds]'), html`<div class="pad stack"><h3 class="sub">${s.run.patch ? 'No sounds of its own' : 'No sounds of its own yet'}</h3><p class="soft">${s.run.patch ? 'This version plays only sampled instruments, and nothing in it moves by itself.' : 'You hear standard sounds now. The run makes the sounds of this piece after the notes. They come in here by themselves.'}</p></div>`);
    if (!s.run.sounds?.length) show(this.$('[data-tab=plugins]'), html`<div class="pad stack"><h3 class="sub">No new sounds yet</h3><p class="soft">Every new sound of a piece becomes a plugin here: play it with keys, then take the VST3 and CLAP. The first ones come after the first improve round.</p></div>`);
    else if (s.run.lent) this.$('[data-tab=sounds]').prepend(Object.assign(document.createElement('p'), { className: 'pad small soft', textContent: 'These are the newest sounds of this movement. New ones are made when the notes are finished.' }));
    this.turn(this.tab); this.on('door', ({ to }) => { this.turn(to === this.tab ? null : to); this.scrollTop = 0; if (this.tab) this.$('nav button')?.focus({ preventScroll: true }); });
  }
  get has() { return TABS.filter(([k]) => this.$(`:scope > [data-tab=${k}]`)); }
  nav() { show(this.$('nav'), html`<h2 class="title">${TABS.find(([k]) => k === this.tab)?.[1] || ''}</h2><button class="b bare x" data-do="shut" data-key="s-shut" aria-label="Close">×</button>`); }
  turn(k) { const l = this.has.map((x) => x[0]); this.tab = l.includes(k) ? k : null; this.hidden = !this.tab; for (const x of l) this.$(`:scope > [data-tab=${x}]`).hidden = x !== this.tab; this.nav(); this.studio.door = this.tab; this.studio.say('doors'); this.tell('tab', { tab: this.tab }); }
  shut() { const k = this.tab; this.turn(null); this.closest('ms-studio').querySelector(`[data-key=d-${k}]`)?.focus(); }
});
// A dot shows that something behind this word is not kept yet
define('ms-doors', class extends El {
  start() { this.draw(); this.on('doors draft moves levels mix', () => this.draw()); }
  view() { const s = this.studio, open = { sounds: !!s.moves?.size }; return html`${TABS.filter(([k]) => k !== 'change' || s.abc).map(([k, w]) => html`<button class="b bare" data-do="go" data-k="${k}" data-key="d-${k}" aria-expanded="${String(s.door === k)}">${w}${open[k] ? html`<i title="Not kept yet"></i>` : ''}</button>`)}`; }
  go(b) { this.studio.say('door', { to: b.dataset.k }); }
});
