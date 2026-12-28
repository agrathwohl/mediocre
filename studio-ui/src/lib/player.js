// Plays a run in the browser: any bars, any voices, any version of the notes, with no wait.
// These are sketch sounds, for judging notes and timing. A voice whose own plugin is loaded plays through that plugin instead (use()).
let ctx, room, playing = null;
export const audio = () => ctx;
export function wake() {
  if (!ctx) {
    ctx = new AudioContext({ latencyHint: 'interactive' });
    const n = ctx.sampleRate * 1.8, ir = ctx.createBuffer(2, n, ctx.sampleRate);
    for (let c = 0; c < 2; c++) { const d = ir.getChannelData(c); for (let i = 0; i < n; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / n) ** 3; }
    room = ctx.createConvolver(); room.buffer = ir; const g = ctx.createGain(); g.gain.value = .16; room.connect(g).connect(ctx.destination);
  }
  ctx.resume(); return ctx;
}
export function silenceOthers(who) { if (playing && playing !== who) playing.stop(); playing = who; }

const family = (v) => v.drum ? 'drum' : v.sung || (v.program >= 52 && v.program <= 54) ? 'voice' : v.program >= 32 && v.program <= 39 ? 'sub' : v.program >= 40 && v.program <= 51 ? 'string' : v.program <= 15 || v.program === 45 ? 'pluck' : 'metal';
let noise; const hiss = () => { if (!noise) { noise = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate); const d = noise.getChannelData(0); for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1; } const s = ctx.createBufferSource(); s.buffer = noise; s.loop = true; return s; };
const hz = (k) => 440 * 2 ** ((k - 69) / 12);

function tone(kind, out, t, dur, key, vel, live) {
  const g = ctx.createGain(), f = hz(key), stopAt = [], osc = (type, freq, to = g, amp = 1) => { const o = ctx.createOscillator(); o.type = type; o.frequency.value = freq; if (amp !== 1) { const a = ctx.createGain(); a.gain.value = amp; o.connect(a).connect(to); } else o.connect(to); o.start(t); stopAt.push(o); return o; };
  let end = t + dur, last = g; g.gain.value = 0;
  const shape = (peak, attack, release) => { g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(peak, t + attack); g.gain.setValueAtTime(peak, Math.max(t + attack, end - .02)); g.gain.linearRampToValueAtTime(0, (end = Math.max(end, t + attack) + release)); };
  const fall = (peak, len) => { g.gain.setValueAtTime(peak, t); g.gain.exponentialRampToValueAtTime(.0008, t + len); end = t + len; };
  const filter = (type, freq, q = .7) => { const b = ctx.createBiquadFilter(); b.type = type; b.frequency.value = freq; b.Q.value = q; last.connect(b); return last = b; };
  if (kind === 'string') { osc('sawtooth', f * 1.002); osc('sawtooth', f * .998); filter('lowpass', Math.min(9000, f * 3 + 1200 * vel)); shape(.11 * vel, Math.min(.05, dur / 3), .09); }
  else if (kind === 'voice') { const o = osc('sawtooth', f), l = osc('sine', 5.2, o.frequency, f * .006); void l; const a = ctx.createBiquadFilter(), b = ctx.createBiquadFilter(), m = ctx.createGain(); a.type = b.type = 'bandpass'; a.frequency.value = 720; b.frequency.value = 1250; a.Q.value = b.Q.value = 5; g.connect(a).connect(m); g.connect(b).connect(m); last = m; shape(.75 * vel, .03, .08); }
  else if (kind === 'sub') { const o = osc('sine', f * 2), p = osc('triangle', f, g, .5); o.frequency.exponentialRampToValueAtTime(f, t + .07); p.frequency.value = f; shape(.42 * vel, .004, .07); }
  else if (kind === 'pluck') { osc('sawtooth', f); osc('square', f * 2.003, g, .25); filter('lowpass', 3200 + 2600 * vel); fall(.16 * vel, Math.min(1.1, .25 + 60 / f)); }
  else if (kind === 'metal') { const o = osc('sine', f), m = osc('sine', f * 2.76, o.frequency, f * 2.2 * vel); void m; fall(.2 * vel, Math.max(.12, Math.min(.7, dur + .15))); }
  else {
    const k = Math.round(key), low = k <= 36, tom = [41, 43, 45, 47, 48, 50, 64, 65, 66].includes(k), metal = [42, 44, 46, 49, 51, 52, 53, 55, 57, 59].includes(k), click = [37, 56, 60, 61, 62, 63, 67, 68, 75, 76, 77].includes(k);
    if (low || tom) { const base = low ? 48 : 60 + (k - 41) * 9, o = osc('sine', base * 3); o.frequency.exponentialRampToValueAtTime(base, t + .05); fall((low ? .6 : .36) * vel, low ? .32 : .26); }
    else if (click) { osc('triangle', 500 + (k - 37) * 38); fall(.2 * vel, .05); }
    else { const n = hiss(); n.connect(g); n.start(t, Math.random() * .8); stopAt.push(n); filter(metal ? 'highpass' : 'bandpass', metal ? 7200 : 1900, .8); fall((metal ? .15 : .4) * vel, [46, 49, 57, 52].includes(k) ? .42 : metal ? .06 : .16); }
  }
  last.connect(out);
  for (const o of stopAt) o.stop(end + .02);
  const item = { g, end }; live.add(item); stopAt[0].onended = () => { live.delete(item); last.disconnect(); g.disconnect(); };
}

export class Player {
  constructor(studio) { this.s = studio; this.live = new Set(); this.own = new Map(); }
  build() {
    if (this.main) return; wake();
    this.main = ctx.createDynamicsCompressor(); this.main.threshold.value = -14; this.main.ratio.value = 5; this.main.connect(ctx.destination);
    this.strips = this.s.run.voices.map((v, i) => {
      const input = ctx.createGain(), pan = ctx.createStereoPanner(), fader = ctx.createGain(), meter = ctx.createAnalyser(), send = ctx.createGain(); meter.fftSize = 512;
      const n = this.s.run.voices.length; pan.pan.value = v.drum || family(v) === 'sub' || v.sung ? 0 : ((i * 0.618 * 2) % 2 - 1) * .55 * (n > 1); send.gain.value = family(v) === 'sub' ? 0 : .5;
      input.connect(fader).connect(pan); pan.connect(this.main); pan.connect(meter); pan.connect(send).connect(room);
      return { input, fader, pan, meter, data: new Float32Array(512), kind: family(v), peak: 0 };
    });
    this.mix();
  }
  // Puts a real plugin into the piece. An instrument plays the voice's notes; an effect works on the voice's sound, and may listen to another voice.
  use(plugin, voices, listensTo) {
    this.build(); const undo = [];
    if (voices.length > 1 && plugin.spec.kind !== 'synth') { for (const i of voices) { const x = this.strips[i]; x.pan.disconnect(this.main); x.pan.connect(plugin.node, 0, 0); undo.push(() => { x.pan.disconnect(plugin.node); x.pan.connect(this.main); }); } plugin.node.connect(this.main); undo.push(() => plugin.node.disconnect(this.main)); }   // one effect on many voices works on their sum
    else for (const i of voices) { const x = this.strips[i]; if (plugin.spec.kind === 'synth') { this.own.set(i, plugin); plugin.node.connect(x.input); undo.push(() => { this.own.delete(i); plugin.quiet(); plugin.node.disconnect(x.input); }); } else { x.input.disconnect(x.fader); x.input.connect(plugin.node, 0, 0); plugin.node.connect(x.fader); undo.push(() => { x.input.disconnect(plugin.node); plugin.node.disconnect(x.fader); x.input.connect(x.fader); }); } }
    if (listensTo != null) { const k = this.strips[listensTo]; (this.keys ??= new Set()).add(listensTo); k.input.connect(plugin.node, 0, 1); undo.push(() => { this.keys.delete(listensTo); k.input.disconnect(plugin.node); }); }
    return () => undo.forEach((f) => f());
  }
  mix() { if (!this.main) return; this.strips.forEach((x, i) => x.fader.gain.setTargetAtTime(this.s.level(i), ctx.currentTime, .012)); }
  level(i) { const x = this.strips?.[i]; if (!x || !this.on) return 0; x.meter.getFloatTimeDomainData(x.data); let p = 0; for (const v of x.data) p = Math.max(p, Math.abs(v)); const now = performance.now(), fell = x.peak * .5 ** ((now - (x.seen || 0)) / 90); x.seen = now; return x.peak = Math.max(p, fell); }
  // Plays song seconds a..b. With loop it starts again at the loop point.
  play(a, b, loop) {
    this.build(); silenceOthers(this); this.hush(); this.a = loop ? loop[0] : a; this.b = b; this.loop = loop; this.on = true;
    const t = ctx.currentTime + .06; this.marks = [[t, a]]; this.done = a; this.fresh = true; clearInterval(this.timer); this.timer = setInterval(() => this.fill(), 35); this.fill();
  }
  // One note, now: what you hear while you drag a note
  touch(i, key, vel = .7) { this.build(); const t = ctx.currentTime; tone(this.strips[i].kind, this.strips[i].input, t, .22, key, vel, this.live); }
  // Song time heard right now
  pos() { const now = ctx.currentTime; while (this.marks.length > 1 && this.marks[1][0] <= now) this.marks.shift(); const [t, p] = this.marks[0]; return Math.max(p, p + now - t); }
  fill() {
    if (this.stopAt && ctx.currentTime > this.stopAt) return this.stop();
    for (let guard = 0; guard < 8; guard++) {
      const [t, p] = this.marks.at(-1), want = p + ctx.currentTime + .16 - t, to = Math.min(want, this.b); if (to <= this.done || this.stopAt) return;
      this.send(this.done, to, t - p); this.done = to; this.fresh = false;
      if (to < this.b) return;
      if (this.loop) { this.marks.push([t + this.b - p, this.loop[0]]); this.done = this.loop[0]; this.b = this.loop[1]; this.fresh = true; } else this.stopAt = t + this.b - p + .1;
    }
  }
  send(from, to, shift) {
    this.s.notes().forEach((list, i) => {
      if (!this.s.level(i) && !this.keys?.has(i)) return; let lo = 0, hi = list.length; while (lo < hi) { const m = lo + hi >> 1; list[m][0] < from ? lo = m + 1 : hi = m; }
      const one = ([t, d, k, v], start) => { const len = Math.min(t + d, this.b) - start; if (len < .012) return; const own = this.own.get(i); own ? own.note(start + shift, k, v, len) : tone(this.strips[i].kind, this.strips[i].input, start + shift, len, k, v, this.live); };
      if (this.fresh) for (let j = lo - 1; j >= Math.max(0, lo - 24); j--) if (list[j][0] + list[j][1] > from + .05) one(list[j], from);      // a note that is already sounding when you press play
      for (; lo < list.length && list[lo][0] < to; lo++) one(list[lo], list[lo][0]);
    });
  }
  hush() { if (!ctx) return; const t = ctx.currentTime; for (const { g } of this.live) { g.gain.cancelScheduledValues(t); g.gain.setTargetAtTime(0, t, .008); } this.live.clear(); for (const o of this.own.values()) o.quiet(); this.stopAt = 0; }
  stop() { if (!this.on) return; this.on = false; clearInterval(this.timer); const at = this.pos(); this.hush(); this.s.stopped(at); }
}
