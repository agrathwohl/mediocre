// Plays a real recording in the browser. Every voice of the multitrack file is a track of its own in Web Audio, all on one clock.
// The file can be over 500 MB, so it is read one second at a time while it plays. Same methods as Player, so the map, the mixer and the play bar work on it as they are.
import { silenceOthers } from './player.js';
const PIECE = 1, AHEAD = 2.5;
let ctx;
export class Tape {
  // take: as GET /api/takes gives it. now: the levels in the patch at this moment
  constructor(studio, take, now) { this.s = studio; this.take = take; this.now = now; this.live = new Set(); this.turn = 0; this.lead = take.lead || 0; this.from = take.start || 0; this.to = this.from + take.file.frames / take.file.rate - this.lead; this.path = take.multi || take.stereo; this.voices = take.multi ? take.file.channels - 4 : 0; }
  build() {
    if (!ctx || ctx.sampleRate !== this.take.file.rate) { ctx?.close(); ctx = new AudioContext({ latencyHint: 'interactive', sampleRate: this.take.file.rate }); }
    ctx.resume(); if (this.out) return;
    this.out = ctx.createGain(); this.out.connect(ctx.destination); this.cap = ctx.createDynamicsCompressor(); Object.assign(this.cap.threshold, { value: -1 }); this.cap.knee.value = 0; this.cap.ratio.value = 20; this.cap.attack.value = .002; this.cap.connect(this.out);   // only catches peaks when you turn voices up
    const wide = (to) => { const g = ctx.createGain(); g.connect(to); return g; }; this.whole = wide(this.out); this.echo = wide(this.cap);
    const own = this.take.levels || this.now, cut = own ? own.master / own.stem : 1;
    this.strips = Array.from({ length: this.voices }, (_, i) => {   // a stem is both sides of the voice added together, times 0.7071 and the stem level: undo that, then put it back in its place
      const fader = ctx.createGain(), sides = ctx.createChannelMerger(2), meter = ctx.createAnalyser(), a = ((own?.pans[i] || 0) + 1) * Math.PI / 4, l = Math.cos(a), r = Math.sin(a); meter.fftSize = 1024;
      for (const [n, side] of [[0, l], [1, r]]) { const g = ctx.createGain(); g.gain.value = side / (l + r) / Math.SQRT1_2 * cut; fader.connect(g).connect(sides, 0, n); } sides.connect(this.cap); fader.connect(meter); return { fader, meter, data: new Float32Array(1024), peak: 0 };
    });
    this.echoLevel = cut; this.mix(true);
  }
  // As recorded, you hear the finished mix itself. With a solo, a mute or a moved fader, you hear the voices.
  get single() { const s = this.s; return this.voices > 0 && (s.solo.size > 0 || s.mute.size > 0 || !!s.live); }
  gain(i) { const s = this.s, on = s.solo.size ? (s.solo.has(i) ? 1 : s.faint ? .13 : 0) : s.mute.has(i) ? 0 : 1; return on * (s.live ? s.gains[i] * (this.take.levels && this.now ? this.now.trims[i] / this.take.levels.trims[i] : 1) : 1); }
  mix(first) {
    if (!this.out) return; const t = ctx.currentTime, set = (p, v) => first ? p.setValueAtTime(v, t) : p.setTargetAtTime(v, t, .012), one = this.single;
    set(this.whole.gain, one ? 0 : 1); this.strips.forEach((x, i) => set(x.fader.gain, one ? this.gain(i) : 0)); set(this.echo.gain, one && (!this.s.solo.size || this.s.faint) ? this.echoLevel * (this.s.solo.size ? .13 : 1) : 0);
  }
  // Loudest point of a voice right now, also while you hear the finished mix
  level(i) { const x = this.strips?.[i]; if (!x || !this.on) return 0; const now = ctx.currentTime, k = this.marksAt?.[i]; let p = 0; if (this.single) { x.meter.getFloatTimeDomainData(x.data); for (const v of x.data) p = Math.max(p, Math.abs(v)); } else if (k) { while (k.length > 1 && k[1][0] <= now) k.shift(); if (k[0]?.[0] <= now) p = k[0][1]; } const t = performance.now(), fell = x.peak * .5 ** ((t - (x.seen || 0)) / 90); x.seen = t; return x.peak = Math.max(p, fell); }
  play(a, b, loop) {
    this.build(); silenceOthers(this); this.hush(); if (loop) a = loop[0];
    if (b <= this.from + .01 || a >= this.to - .01) { a = this.from; b = this.to; loop = null; } this.a = Math.max(a, this.from); this.b = Math.min(b, this.to); this.loop = loop && [Math.max(loop[0], this.from), Math.min(loop[1], this.to)];
    this.on = true; this.marks = [[Infinity, this.a]]; this.marksAt = this.strips.map(() => []); const turn = ++this.turn; this.out.gain.cancelScheduledValues(0); this.out.gain.setValueAtTime(1, ctx.currentTime); this.run(turn).catch((e) => { if (turn === this.turn) { this.trouble = e.message; this.stop(); } });
  }
  async run(turn) {
    const { rate } = this.take.file, frame = (t) => Math.round((t - this.from + this.lead) * rate); let at = frame(this.a), end = frame(this.b), next = null, first = true;
    while (turn === this.turn) {
      const n = Math.min(end - at, Math.round((first ? .4 : PIECE) * rate)), piece = await this.read(at, n); if (turn !== this.turn) return;
      if (next == null || next < ctx.currentTime + .01) { next = ctx.currentTime + .05; this.marks.push([next, (at / rate) - this.lead + this.from]); if (first) this.marks.shift(); }   // the start, or the disk was too slow: go on a little later, all voices together
      this.put(piece, next); next += piece.n / rate; at += piece.n; first = false;
      if (at >= end || !piece.n) { if (!this.loop) { this.timer = setTimeout(() => turn === this.turn && this.stop(), (next - ctx.currentTime + .05) * 1000); return; } at = frame(this.loop[0]); end = frame(this.loop[1]); this.marks.push([next, this.loop[0]]); }
      while (turn === this.turn && next - ctx.currentTime > AHEAD) await new Promise((r) => setTimeout(r, 120));
    }
  }
  async read(at, n) {
    const { start, frame, channels, frames } = this.take.file; n = Math.max(0, Math.min(n, frames - at)); if (!n) return { n: 0, tracks: [] }; const from = start + at * frame;
    const r = await fetch(`/api/audio?path=${encodeURIComponent(this.path)}`, { headers: { range: `bytes=${from}-${from + n * frame - 1}` } }); if (!r.ok) throw new Error('The recording could not be read. Is it still in its folder?');
    const b = new Uint8Array(await r.arrayBuffer()), tracks = Array.from({ length: channels }, () => new Float32Array(n)); n = Math.floor(b.length / frame);
    for (let f = 0, o = 0; f < n; f++) for (let c = 0; c < channels; c++, o += 3) tracks[c][f] = ((b[o] << 8 | b[o + 1] << 16 | b[o + 2] << 24) >> 8) / 8388608;
    return { n, tracks };
  }
  put({ n, tracks }, when) {
    if (!n) return; const start = (list, to) => { const buf = ctx.createBuffer(list.length, n, this.take.file.rate); list.forEach((t, c) => buf.copyToChannel(t, c)); const s = ctx.createBufferSource(); s.buffer = buf; s.connect(to); s.start(when); this.live.add(s); s.onended = () => { this.live.delete(s); s.disconnect(); }; };
    start(tracks.slice(0, 2), this.whole); if (!this.voices) return; for (let i = 0; i < this.voices; i++) start([tracks[2 + i]], this.strips[i].fader); start(tracks.slice(-2), this.echo);
    const step = 2048, { rate } = this.take.file; for (let i = 0; i < this.voices; i++) for (let f = 0; f < n; f += step) { let p = 0; for (let k = f; k < Math.min(n, f + step); k += 3) p = Math.max(p, Math.abs(tracks[2 + i][k])); this.marksAt[i].push([when + f / rate, p]); }
  }
  pos() { if (!this.marks) return this.s.at; const now = ctx.currentTime; while (this.marks.length > 1 && this.marks[1][0] <= now) this.marks.shift(); const [t, p] = this.marks[0]; return Math.max(p, p + (t === Infinity ? 0 : now - t)); }
  hush() { this.turn++; clearTimeout(this.timer); if (!this.out) return; const t = ctx.currentTime; this.out.gain.setTargetAtTime(0, t, .006); for (const s of this.live) try { s.stop(t + .03); } catch {} this.live.clear(); }
  stop() { if (!this.on) return; this.on = false; const at = Math.min(this.pos(), this.b); this.hush(); this.s.stopped(at); }
  touch() {}
}
