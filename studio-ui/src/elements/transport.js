import { El, html, I, clock, define, show } from '../lib/element.js';
// Play bar. Space plays or stops anywhere on the page, L turns the loop on.
define('ms-transport', class extends El {
  start() {
    this.innerHTML = ''; this.append(Object.assign(document.createElement('div'), { className: 'pad' })); this.box = this.firstChild; this.line();
    this.on('play select mix version draft tape sound', this.line); this.studio.addEventListener('tick', () => this.time());
    addEventListener('keydown', (e) => {
      if (e.target.closest('input,textarea,select,button,[role=slider],[role=grid]') && e.key !== 'l' || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) || !this.isConnected || e.metaKey || e.ctrlKey || document.querySelector('ms-studio[data-front]') && !this.closest('[data-front]')) return;
      if (e.key === ' ') { e.preventDefault(); this.studio.toggle(); } else if (e.key === 'l') this.loop();
    });
  }
  line() {
    const s = this.studio, solo = [...s.solo].map((i) => s.run.voices[i].id), marks = s.sel;
    show(this.box, html`<div class="apart"><div class="row">
      <button class="b hear" data-do="go" aria-pressed="${String(!!s.playing)}" data-key="t-go" aria-label="${s.playing ? 'Stop' : 'Play'}">${s.playing ? I.stop : I.play} ${s.playing ? 'Stop' : 'Play'}</button>
      <button class="b" data-do="part" data-key="t-part">Play ${marks.from === marks.to ? `bar ${marks.from}` : `bars ${marks.from}–${marks.to}`}</button>
      <button class="b" data-do="loop" aria-pressed="${String(s.loop)}" data-key="t-loop">${I.loop} Loop</button></div>
      <div class="num where" role="status" aria-live="off"></div>
      <div class="row small">${solo.length ? html`<span class="tag you">You hear ${s.faint ? 'mostly' : 'only'} ${solo.length > 3 ? `${solo.length} voices` : solo.join(' + ')}</span>
        <button class="b" data-do="faint" aria-pressed="${String(s.faint)}" data-key="t-faint">Keep the rest faint</button><button class="b" data-do="all" data-key="t-all">Hear everything</button>` : s.mute.size ? html`<span class="tag">${s.mute.size} muted</span><button class="b" data-do="all" data-key="t-all">Hear everything</button>` : html`<span class="soft">${s.tape ? `${s.live ? 'Recording, with your levels' : 'Recording, as it is'}${s.tape.bars ? `: bars ${s.tape.bars[0]} to ${s.tape.bars[1]}` : ''}` : this.source()}</span>`}</div></div>${this.lacks()}${s.player.trouble ? html`<p role="alert"><span class="tag bad">No sound</span> ${s.player.trouble}</p>` : ''}`); this.time();
  }
  lacks() { return this.studio.tape ? '' : (this.studio.player.lack || []).map(([w, why]) => html`<p class="small"><span class="tag bad">${w}</span> ${why}</p>`); }
  // Where the sound comes from, or what it waits for
  source() { const p = this.studio.player, g = p.patch; return p.step ? `${p.step}…` : !g ? 'Played by SuperCollider' : g.made ? 'Played by SuperCollider with standard sounds: this score has no patch yet' : `Played by SuperCollider: ${g.patch}`; }
  time() { const s = this.studio, w = this.$('.where'); if (!w) return; const b = s.barAt(s.at); w.textContent = `bar ${b} · ${clock(s.at)} / ${clock(s.run.duration)}`; }
  go() { this.studio.toggle(); } part() { this.studio.playSelection(); } loop() { this.studio.setLoop(!this.studio.loop); } faint() { this.studio.setFaint(!this.studio.faint); } all() { this.studio.hearAll(); }
});
