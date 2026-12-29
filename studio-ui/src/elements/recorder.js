import { El, html, I, clock, many, define, show } from '../lib/element.js';
import { fileUrl } from '../lib/studio.js';
import { Saver } from '../lib/save.js';
// Saves the piece as WAV files and keeps every recording. The page plays it and writes it at the same time, so nothing else must be installed.
const day = (t) => { const d = new Date(t), now = new Date(), time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); return d.toDateString() === now.toDateString() ? `today ${time}` : `${d.toLocaleDateString([], { day: 'numeric', month: 'short' })}, ${time}`; };
export const size = (n) => n > 9.5e8 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(n / 1e6))} MB`;
const bars = (b) => !b ? 'the whole piece' : b[0] === b[1] ? `bar ${b[0]}` : `bars ${b[0]} to ${b[1]}`, big = (t) => t.replace(/^the w/, 'W').replace(/^b/, 'B');
define('ms-recorder', class extends El {
  start() { this.takes = []; this.lacks = null; this.shelf = []; this.draw(); this.on('select mix draft', () => this.buttons()); this.on('tape play', () => this.list()); this.clock = setInterval(() => this.job && this.busy(), 500); }
  disconnectedCallback() { clearInterval(this.clock); }
  view() { return html`<div class="pad stack"><div><h3 class="sub">Save as WAV</h3><p class="small soft">It plays once while it is saved, so it takes as long as the music. You get the mix and one file for each voice.</p></div><div class="go stack"></div></div><div class="takes"></div><div class="more"></div>`; }
  draw() { super.draw(); this.buttons(); this.list(); this.more(); }
  // From the page: the recordings that are there, and what this computer lacks to record with the script
  stock({ takes, lacks }) { const had = this.takes.map((t) => t.id); this.takes = takes; this.lacks = lacks; const s = this.studio, fresh = takes.find((t) => t.file && !had.includes(t.id)), now = takes.find((t) => t.id === s.tape?.id); this.buttons(); if (fresh && this.waited === fresh.id) this.pick(fresh); else if (now && now.lead !== s.tape.lead) s.setTape(now); else { if (now) s.tape = now; this.list(); } this.more(); }
  // Plugins that are built: [{ name, path }]
  files(list) { this.shelf = list; this.more(); }
  feed(jobs) { const j = jobs.findLast((x) => x.kind === 'take'); if (j?.status === 'running') this.waited = j.about.take; const was = this.job; this.job = j?.status === 'running' ? j : null; if (was || this.job) { this.buttons(); this.more(); } }
  get saver() { return this.studio.saver; }
  buttons() {
    const s = this.studio, { from, to, none } = s.sel, part = !none && to - from + 1 < s.nBars, at = this.$('.go'); if (!at) return; if (this.job) return this.busy(true); if (this.saver && !this.saver.done) return this.work(true); const heard = s.run.voices.filter((_, i) => s.level(i)).length, n = s.run.voices.length;
    show(at, html`<div class="row"><button class="b main" data-do="save" data-key="rc-all" ${s.sendTo && heard ? '' : 'disabled'}>Save the whole piece, ${clock(s.run.duration)}</button>${part ? html`<button class="b" data-do="save" data-part="1" data-key="rc-part" ${s.sendTo && heard ? '' : 'disabled'}>Only ${from === to ? `bar ${from}` : `bars ${from}–${to}`}, ${clock(s.end(to) - s.start(from))}</button>` : ''}</div>
      ${heard < n ? html`<p class="small"><b>${heard ? `You hear ${heard} of ${n} voices` : 'All voices are muted'}.</b> The files hold what you hear. <button class="b bare" data-do="all" data-key="rc-hear">Hear everything</button></p>` : ''}${s.draft ? html`<p class="small">Your change that is not kept yet will be in the files.</p>` : ''}
      ${this.wrong ? html`<p role="alert"><span class="tag bad">Not saved</span> ${this.wrong}</p>` : ''}`);
  }
  // While the page saves
  work(whole) {
    const v = this.saver, { frames, all } = v.sound, sec = Math.floor(frames / 48000); if (whole || !this.$('.rec')) show(this.$('.go'), html`<div class="rec" role="status"><p><i class="dot"></i><b>Saving ${bars(this.what)}</b></p><div class="bar"><i></i></div><div class="apart"><span class="num small when"></span><button class="b no" data-do="stop" data-key="rc-halt">Stop here</button></div><p class="small soft">Leave this page open until it is done. If you press Stop or Play, it ends there and keeps what it has.</p></div>`);
    this.$('.rec .when').textContent = v.step || `${clock(sec)} of ${clock(all / 48000)}`; this.$('.rec .bar i').style.scale = `${all ? frames / all : 0} 1`;
  }
  async save(b) {
    const s = this.studio, { from, to } = s.sel, part = b.dataset.part; this.what = part ? [from, to] : null; this.wrong = null; const v = s.saver = new Saver(s); this.work(true);
    v.start({ from: part ? s.start(from) : 0, to: part ? s.end(to) : s.run.duration, bars: this.what, news: () => { if (!this.isConnected && !v.done) return; if (!v.done) return this.work(); this.wrong = v.trouble || null; s.saver = null; if (this.isConnected) this.buttons(); this.tell('check-again'); s.say('sound'); } });
  }
  stop() { this.saver?.stop(); } all() { this.studio.hearAll(); }
  // While the script on this computer records
  busy(whole) {
    const j = this.job, a = j.about, line = j.recentLogs.findLast((l) => / ACTIVE \(/.test(l)), m = /^\[(\S+) (\S+)\] ACTIVE \(\w+, (\d+)s\)/.exec(line || ''), len = m && +m[3], gone = m ? Math.min(len, Math.max(0, (Date.now() - new Date(`${m[1]}T${m[2]}`)) / 1000)) : 0;
    const text = this.stopping ? 'Stopping. What is recorded so far is kept' : !m ? 'Starting SuperCollider' : gone >= len ? 'Checking the recording' : `${clock(gone)} of ${clock(len)}`;
    if (whole || !this.$('.rec')) show(this.$('.go'), html`<div class="rec" role="status"><p><i class="dot"></i><b>The script records ${bars(a.bars)}</b></p><div class="bar"><i></i></div><div class="apart"><span class="num small when"></span><button class="b no" data-do="halt" data-key="rc-halt" ${this.stopping ? 'disabled' : ''}>Stop</button></div></div>`);
    this.$('.rec .when').textContent = text; this.$('.rec .bar i').style.scale = `${len ? gone / len : 0} 1`;
  }
  get home() { const r = this.studio.run; return r.patch || r.file; }
  list() {
    const s = this.studio, at = this.$('.takes'), now = s.tape; if (!at) return;
    show(at, this.takes.length ? html`<h3 class="sub pad">Saved recordings</h3><ul>${this.takes.map((t) => {
      const on = now?.id === t.id, bad = { failed: 'Failed', broken: 'Broken off', stopped: 'Stopped early', working: 'Being saved' }[t.state], q = `patch=${encodeURIComponent(this.home)}&take=${encodeURIComponent(t.id)}`, n = t.multi && t.file ? t.file.channels - 4 : 0;
      return html`<li class="${on ? 'on' : ''}"><div class="apart"><b>${big(bars(t.bars))}</b><span class="small soft">${t.id === 'first' ? 'from the terminal, ' : ''}${day(t.at)}</span></div>
        ${t.shape && t.file ? this.wave(t) : ''}
        <div class="row small">${bad ? html`<span class="tag ${t.state === 'working' ? '' : 'bad'}">${bad}</span>` : ''}${t.same === false ? html`<span class="tag" title="Notes or sounds were changed after this recording">Older version</span>` : ''}${t.lufs != null ? html`<span class="num soft">${t.lufs} LUFS, peak ${t.peak} dB</span>` : ''}</div>
        ${t.file && t.state !== 'working' ? html`<div class="row"><button class="b hear" data-do="${on && s.playing ? 'quiet' : 'choose'}" data-id="${t.id}" data-key="rc-${t.id}" aria-pressed="${String(on && !!s.playing)}">${on && s.playing ? I.stop : I.play} ${on && s.playing ? 'Stop' : 'Play'}</button>
          ${t.stereo ? html`<a class="b" href="${fileUrl(t.stereo)}" download title="Stereo WAV, 24-bit, ${size(t.sizes.stereo)}">${I.down} Mix</a>` : ''}${n > 0 ? html`<a class="b" href="/api/takes/voices?${q}" download title="${n} voices and the echo as WAV, 24-bit, in one ZIP, ${size(t.file.frames * 3 * (n + 2))}. All start together">${I.down} One file per voice</a><a class="b" href="${fileUrl(t.multi)}" download title="${t.file.channels} channels in one WAV, 24-bit, ${size(t.sizes.multi)}: the mix, ${n} voices, the echo">${I.down} All in one file</a>` : ''}</div>` : ''}${this.notes(t)}</li>`; })}</ul>` : '');
  }
  // Other files, and the second way to record
  more() {
    const s = this.studio, r = s.run, at = this.$('.more'), can = r.patch && this.lacks && !this.lacks.length && !this.job; if (!at) return;
    show(at, r.patch || this.shelf.length ? html`<div class="pad stack"><h3 class="sub">Other files</h3><div class="row">${r.patch ? html`<a class="b" href="${fileUrl(r.patch)}" download title="${r.patch.split('/').pop()}">${I.down} SuperCollider patch</a>` : ''}${this.shelf.length ? html`<button class="b" data-do="plugins" data-key="rc-plug" title="${this.shelf.map((f) => f.name).join(', ')}">${I.down} ${many(this.shelf.length, 'plugin file')}</button>` : ''}</div>
      ${can ? html`<details class="small"><summary>Record with the script of the patch</summary><p class="soft">SuperCollider on your computer plays the patch and records it through JACK.${r.behind ? ' The patch still has the notes from before your last change to the score.' : ''}</p><button class="b" data-do="rec" data-key="rc-jack">Record the whole piece this way</button></details>` : ''}</div>` : '');
  }
  plugins() { this.studio.take(this.shelf.map((f) => f.path)); }
  // The recording drawn at its place in the whole piece
  wave(t) { const W = 400, d = this.studio.run.duration, per = t.seconds / t.shape.length, x = (i) => ((t.start || 0) - (t.lead || 0) + i * per) / d * W, w = Math.max(.6, per / d * W * .72); return html`<svg class="wave" viewBox="0 0 ${W} 36" preserveAspectRatio="none" aria-hidden="true">${t.shape.map((v, i) => { const h = Math.max(.6, v * 34); return x(i) < 0 || x(i) > W ? '' : html`<rect x="${x(i).toFixed(1)}" y="${(18 - h / 2).toFixed(1)}" width="${w.toFixed(1)}" height="${h.toFixed(1)}"/>`; })}</svg>`; }
  notes(t) {
    const v = this.studio.run.voices, quiet = (t.silent || []).map((i) => v[i]?.label).filter(Boolean), say = [];
    if (t.why) say.push(html`${t.why}.`); if (quiet.length) say.push(html`<b>No sound from ${quiet.join(', ')}.</b> ${quiet.length === 1 ? 'It has' : 'They have'} notes here${t.noSamples ? ', but the samples were not found on this computer' : t.missing?.length ? `, but these samples are missing: ${t.missing.join(', ')}` : ''}.`);
    else if (t.missing?.length) say.push(html`These samples are missing: ${t.missing.join(', ')}.`); if (t.breaks) say.push(html`${many(t.breaks, 'possible break')} in the sound. Record it again to be safe.`);
    if (t.unread) say.push(html`Finding bar 1 in this file.`); return say.map((x) => html`<p class="small">${x}</p>`);
  }
  quiet() { this.studio.stop(); }
  choose(b) { const s = this.studio, t = this.takes.find((x) => x.id === b.dataset.id); this.pick(t); s.play(t.start || 0); }
  pick(t) { const s = this.studio; s.setTape(t); this.tell('take', { take: t }); }
  async rec(b) { const s = this.studio; this.wrong = null; this.stopping = false; b.disabled = true; if (!await s.save('POST /api/takes/record', { patch: s.run.patch, play: true })) { this.wrong = s.trouble; this.buttons(); } }
  halt() { this.stopping = true; this.busy(true); this.studio.save('POST /api/jobs/cancel', { jobId: this.job.id }); }
});
