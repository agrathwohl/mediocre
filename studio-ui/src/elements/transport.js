import { El, html, I, clock, define, show } from '../lib/element.js';
// Play bar: play, where you are, and what makes the sound. Drag the line to go somewhere else. Space plays or stops anywhere on the page, L repeats what you marked.
define('ms-transport', class extends El {
  start() {
    this.innerHTML = ''; this.append(Object.assign(document.createElement('div'), { className: 'pad' })); this.box = this.firstChild; this.line();
    this.on('play select mix version draft tape sound', this.line); this.studio.addEventListener('tick', () => this.time());
    this.addEventListener('input', (e) => { if (!e.target.matches('.seek')) return; this.drags = true; e.target.style.setProperty('--at', `${e.target.value / 10}%`); }); this.addEventListener('change', (e) => { if (!e.target.matches('.seek')) return; this.drags = false; this.studio.seek(e.target.value / 1000 * this.studio.run.duration); });
    addEventListener('keydown', (e) => {
      if (e.target.closest('input,textarea,select,button,[role=slider],[role=grid]') && e.key !== 'l' || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) || !this.isConnected || e.metaKey || e.ctrlKey || document.querySelector('ms-studio[data-front]') && !this.closest('[data-front]')) return;
      if (e.key === ' ') { e.preventDefault(); this.studio.toggle(); } else if (e.key === 'l') this.loop();
    });
  }
  line() {
    const s = this.studio, solo = [...s.solo].map((i) => s.run.voices[i].label), marks = s.sel;
    show(this.box, html`<input class="seek" type="range" min="0" max="1000" value="0" aria-label="Place in the piece" data-key="t-seek"><div class="apart"><div class="row">
      <button class="b hear" data-do="go" aria-pressed="${String(!!s.playing)}" data-key="t-go" aria-label="${s.playing ? 'Stop' : 'Play'}">${s.playing ? I.stop : I.play} ${s.playing ? 'Stop' : 'Play'}</button>
      ${marks.none ? '' : html`<button class="b" data-do="part" data-key="t-part">Play ${marks.from === marks.to ? `bar ${marks.from}` : `bars ${marks.from}–${marks.to}`}</button>
      <button class="b" data-do="loop" aria-pressed="${String(s.loop)}" data-key="t-loop">${I.loop} Loop</button>`}</div>
      <div class="place"><b class="part"></b><div class="num where" role="status" aria-live="off"></div></div>
      <div class="row small">${solo.length ? html`<span class="tag you">You hear ${s.faint ? 'mostly' : 'only'} ${solo.length > 3 ? `${solo.length} voices` : solo.join(' + ')}</span>
        <button class="b" data-do="faint" aria-pressed="${String(s.faint)}" data-key="t-faint">Keep the rest faint</button><button class="b" data-do="all" data-key="t-all">Hear everything</button>` : s.mute.size ? html`<span class="tag">${s.mute.size} muted</span><button class="b" data-do="all" data-key="t-all">Hear everything</button>` : s.tape ? html`<span class="tag you">You hear a recording${s.tape.bars ? ` of bars ${s.tape.bars[0]} to ${s.tape.bars[1]}` : ''}</span><button class="b" data-do="live" data-key="t-live">Back to the piece itself</button>` : this.source()}</div></div>${this.lacks()}${s.player.trouble ? html`<p role="alert"><span class="tag bad">No sound</span> ${s.player.trouble}</p>` : ''}`); this.time();
  }
  lacks() { return this.studio.tape ? '' : (this.studio.player.lack || []).map(([w, why]) => html`<p class="small lack" title="${why}"><span class="tag bad">${w}</span> ${why}</p>`); }
  // Where the sound comes from, or what it waits for
  source() { const p = this.studio.player, g = p.patch; return p.step ? html`<span class="soft">${p.step}…</span>` : g?.made ? html`<span class="soft" title="The run makes the piece's own sounds after the notes">Standard sounds: this version has no sounds of its own yet</span>` : g ? html`<span class="soft" title="${g.patch}">SuperCollider, with the sounds of this piece</span>` : html`<span class="soft">SuperCollider</span>`; }
  time() { const s = this.studio, w = this.$('.where'); if (!w) return; const b = s.barAt(s.at); w.textContent = `bar ${b} of ${s.nBars} · ${clock(s.at)} / ${clock(s.run.duration)}`; const part = s.section(b)?.name || '', p = this.$('.part'); if (p.textContent !== part) p.textContent = part; const k = this.$('.seek'); if (!this.drags) k.value = s.at / s.run.duration * 1000; k.style.setProperty('--at', `${k.value / 10}%`); }
  live() { this.studio.setTape(null); } go() { this.studio.toggle(); } part() { this.studio.playSelection(); } loop() { if (!this.studio.sel.none) this.studio.setLoop(!this.studio.loop); } faint() { this.studio.setFaint(!this.studio.faint); } all() { this.studio.hearAll(); }
});
