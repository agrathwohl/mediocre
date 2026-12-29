import { El, html, I, clock, many, define, show } from '../lib/element.js';
// Records the patch and keeps every recording. Pick one to hear it; pick another while it plays and you stay at the same place in the music.
const day = (t) => { const d = new Date(t), now = new Date(), time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); return d.toDateString() === now.toDateString() ? `today ${time}` : `${d.toLocaleDateString([], { day: 'numeric', month: 'short' })}, ${time}`; };
export const size = (n) => n > 9.5e8 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(n / 1e6))} MB`;
const NEEDS = { JACK: 'JACK is not running. The recording script needs it: start it, then check again.', script: 'The recording script (_sc3.sh) is not next to this patch. The sound step writes it.' };
define('ms-recorder', class extends El {
  start() { this.takes = []; this.lacks = []; this.draw(); this.on('select', () => this.buttons()); this.on('tape', () => this.list()); this.addEventListener('change', (e) => { if (e.target.id === 'rec-loud') this.aloud = e.target.checked; }); this.clock = setInterval(() => this.job && this.busy(), 500); }
  disconnectedCallback() { clearInterval(this.clock); }
  view() { return html`<div class="pad stack"><div><h3 class="title">Record</h3><p class="small soft">SuperCollider plays the patch on this computer and writes 24-bit files. It takes as long as the music.</p></div><div class="go stack"></div></div><div class="takes"></div>`; }
  draw() { super.draw(); this.buttons(); this.list(); }
  // From the page: what the server knows about this patch
  stock({ takes, lacks }) { const had = this.takes.map((t) => t.id); this.takes = takes; this.lacks = lacks; this.buttons(); const s = this.studio, fresh = takes.find((t) => t.file && !had.includes(t.id)), now = takes.find((t) => t.id === s.tape?.id); if (fresh && this.waited === fresh.id) this.pick(fresh); else if (now && now.lead !== s.tape.lead) s.setTape(now); else { if (now) s.tape = now; this.list(); } }
  feed(jobs) { const j = jobs.findLast((x) => x.kind === 'take'); if (j?.status === 'running') this.waited = j.about.take; this.job = j?.status === 'running' ? j : null; this.buttons(); }
  buttons() {
    const s = this.studio, { from, to } = s.sel, part = to - from + 1 < s.nBars, at = this.$('.go'); if (!at) return; if (this.job) return this.busy(true);
    show(at, html`${this.lacks.length ? html`<div class="trial" role="alert"><p><b>This computer cannot record yet.</b> ${this.lacks.map((x) => NEEDS[x]).filter(Boolean).join(' ') || `These programs are missing: ${this.lacks.join(', ')}.`}</p><div class="row"><button class="b" data-do="again" data-key="rc-again">Check again</button></div></div>` : ''}
      <div class="row"><button class="b main" data-do="rec" data-key="rc-all" ${this.lacks.length ? 'disabled' : ''}>Record all, ${clock(s.run.duration)}</button>${part ? html`<button class="b" data-do="rec" data-part="1" data-key="rc-part" ${this.lacks.length ? 'disabled' : ''}>Only ${from === to ? `bar ${from}` : `bars ${from}–${to}`}, ${clock(s.end(to) - s.start(from))}</button>` : ''}</div>
      <div class="row"><input type="checkbox" id="rec-loud" ${this.aloud ? 'checked' : ''}><label for="rec-loud">Also play it on the speakers</label></div>
      ${this.wrong ? html`<p role="alert"><span class="tag bad">Not started</span> ${this.wrong}</p>` : ''}`);
  }
  busy(whole) {
    const j = this.job, a = j.about, line = j.recentLogs.findLast((l) => / ACTIVE \(/.test(l)), m = /^\[(\S+) (\S+)\] ACTIVE \(\w+, (\d+)s\)/.exec(line || ''), len = m && +m[3], gone = m ? Math.min(len, Math.max(0, (Date.now() - new Date(`${m[1]}T${m[2]}`)) / 1000)) : 0, what = a.bars ? `bars ${a.bars[0]} to ${a.bars[1]}` : 'the whole piece';
    const text = this.stopping ? 'Stopping. What is recorded so far is kept' : !m ? 'Starting SuperCollider' : gone >= len ? 'Checking the recording' : `${clock(gone)} of ${clock(len)}`;
    if (whole || !this.$('.rec')) show(this.$('.go'), html`<div class="rec" role="status"><p><i class="dot"></i><b>Recording ${what}</b></p><div class="bar"><i></i></div><div class="apart"><span class="num small when"></span><button class="b no" data-do="halt" data-key="rc-halt" ${this.stopping ? 'disabled' : ''}>Stop</button></div></div>`);
    this.$('.rec .when').textContent = text; this.$('.rec .bar i').style.scale = `${len ? gone / len : 0} 1`;
  }
  list() {
    const s = this.studio, at = this.$('.takes'), now = s.tape; if (!at) return;
    show(at, html`<ul><li class="${now ? '' : 'on'}"><button class="t" data-do="now" data-key="rc-now" aria-pressed="${String(!now)}"><span class="apart"><b>The patch, live</b><span class="small soft">as it is now</span></span><span class="small soft">SuperCollider plays it in this page. No recording is needed.</span></button></li>${this.takes.map((t) => { const on = now?.id === t.id, bad = { failed: 'Failed', broken: 'Broken off', stopped: 'Stopped early', working: 'Recording' }[t.state]; return html`<li class="${on ? 'on' : ''}"><button class="t" data-do="choose" data-id="${t.id}" data-key="rc-${t.id}" aria-pressed="${String(on)}" ${t.file ? '' : 'disabled'}>
      <span class="apart"><b>${t.bars ? (t.bars[0] === t.bars[1] ? `Bar ${t.bars[0]}` : `Bars ${t.bars[0]} to ${t.bars[1]}`) : 'Whole piece'}</b><span class="small soft">${t.id === 'first' ? 'from the terminal, ' : ''}${day(t.at)}</span></span>
      ${t.shape && t.file ? this.wave(t) : ''}<span class="row small">${bad ? html`<span class="tag ${t.state === 'working' ? '' : 'bad'}">${bad}</span>` : ''}${t.same === false ? html`<span class="tag">Older patch</span>` : ''}${t.lufs != null ? html`<span class="num soft">${t.lufs} LUFS, peak ${t.peak} dB</span>` : ''}</span></button>${on || t.why ? this.notes(t) : ''}</li>`; })}</ul>`);
  }
  // The recording drawn at its place in the whole piece
  wave(t) { const W = 400, d = this.studio.run.duration, per = t.seconds / t.shape.length, x = (i) => ((t.start || 0) - (t.lead || 0) + i * per) / d * W, w = Math.max(.6, per / d * W * .72); return html`<svg class="wave" viewBox="0 0 ${W} 36" preserveAspectRatio="none" aria-hidden="true">${t.shape.map((v, i) => { const h = Math.max(.6, v * 34); return x(i) < 0 || x(i) > W ? '' : html`<rect x="${x(i).toFixed(1)}" y="${(18 - h / 2).toFixed(1)}" width="${w.toFixed(1)}" height="${h.toFixed(1)}"/>`; })}</svg>`; }
  notes(t) {
    const v = this.studio.run.voices, quiet = (t.silent || []).map((i) => v[i]?.id).filter(Boolean), say = [];
    if (t.why) say.push(html`${t.why}.`); if (quiet.length) say.push(html`<b>No sound from ${quiet.join(', ')}.</b> ${quiet.length === 1 ? 'It has' : 'They have'} notes here${t.noSamples ? ', but the samples were not found on this computer' : t.missing?.length ? `, but these samples are missing: ${t.missing.join(', ')}` : ''}.`);
    else if (t.missing?.length) say.push(html`These samples are missing: ${t.missing.join(', ')}.`); if (t.breaks) say.push(html`${many(t.breaks, 'possible break')} in the sound. Record it again to be safe.`);
    if (t.same === false) say.push(html`The patch was changed after this recording.`); if (t.unread) say.push(html`Finding bar 1 in this file.`); return say.length ? html`<div class="pad small stack">${say.map((x) => html`<p>${x}</p>`)}</div>` : '';
  }
  now() { if (this.studio.tape) this.studio.setTape(null); this.tell('take', { take: null }); }
  choose(b) { this.pick(this.takes.find((t) => t.id === b.dataset.id)); }
  pick(t) { const s = this.studio; if (t.bars && s.tape?.id !== t.id) s.select(t.bars[0], t.bars[1], null); s.setTape(t); this.tell('take', { take: t }); }
  async rec(b) { const s = this.studio, { from, to } = s.sel, part = b.dataset.part; this.wrong = null; this.stopping = false; b.disabled = true; if (!await s.save('POST /api/takes/record', { patch: s.run.patch, play: !!this.aloud, ...(part && { start: s.start(from), end: s.end(to), bars: [from, to] }) })) { this.wrong = s.trouble; this.buttons(); } }
  halt() { this.stopping = true; this.busy(true); this.studio.save('POST /api/jobs/cancel', { jobId: this.job.id }); }
  again() { this.tell('check-again'); }
});
