// Saves what you hear as WAV files, while it plays. SuperCollider in the page gives every voice a channel of its own; all of them go to the Studio's computer as they come (src/console/page-take.js).
// The file starts exactly at the first bar you chose, so the voices line up in any other program. The last seconds let the sound die away.
import { scsynth, audio } from './scsynth.js';
import { call } from './server.js';
const TAIL = 4, FADE = 1, PIECE = .5;   // seconds
const TAP = `registerProcessor('ms-tap', class extends AudioWorkletProcessor {
  constructor({ processorOptions: { n } }) { super(); this.n = n; this.new(); this.port.onmessage = () => { this.over = true; }; }
  new() { this.b = new Float32Array(this.n * 4096); this.f = 0; this.from = null; }
  process([x]) { if (this.over) return false; this.from ??= currentFrame; for (let i = 0; i < 128; i++) for (let c = 0; c < this.n; c++) this.b[(this.f + i) * this.n + c] = x[c]?.[i] ?? 0; this.f += 128; if (this.f === 4096) { this.port.postMessage([this.from, this.b], [this.b.buffer]); this.new(); } return true; }
});`;
let module;

export class Saver {
  constructor(studio) { this.s = studio; }
  get sound() { return { sec: (this.frames || 0) / this.rate, all: (this.all || 0) / this.rate }; }   // in seconds
  // from and to in seconds of the piece. bars is only for the list. news(): something changed
  async start({ from, to, bars, news }) {
    const s = this.s, p = s.patch ?? s.player, ctx = audio(), rate = this.rate = ctx.sampleRate; this.piece = Math.round(PIECE * rate); this.news = news; this.p = p; this.on = true; this.rest = []; this.line = Promise.resolve(); this.frames = this.sent = 0; if (s.tape) s.setTape(null); if (s.playing) s.stop();
    try {
      ctx.resume(); this.step = 'Starting SuperCollider'; news(); await p.prepare(); await (module ??= ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([TAP], { type: 'text/javascript' })))); if (!this.on) return;
      const n = this.n = scsynth.patch.outs; this.all = Math.round((to - from + TAIL) * rate);
      const { id } = await call('POST /api/takes/page', { patch: s.run.patch || s.run.file || s.source, abc: s.text, sound: scsynth.id, channels: n, rate, start: from, end: to, bars, voices: s.run.voices.map((v) => v.label), gains: s.run.voices.map((_, i) => s.gains[i]) }); this.id = id; this.closed = () => navigator.sendBeacon('/api/takes/page/end', JSON.stringify({ id, stopped: true })); addEventListener('pagehide', this.closed); if (!this.on) return this.finish(true);
      const tap = this.tap = new AudioWorkletNode(ctx, 'ms-tap', { channelCount: n, channelCountMode: 'explicit', channelInterpretation: 'discrete', processorOptions: { n } }), mute = this.mute = ctx.createGain(); mute.gain.value = 0; this.node = scsynth.sonic.node; this.node.connect(tap); tap.connect(mute).connect(ctx.destination); tap.port.onmessage = ({ data: [at, b] }) => this.take(at, b);
      this.first = null; this.heard = (e) => { if (this.first == null && e.id === p.id) { this.first = Math.round(e.when * rate); this.step = null; this.news(); } else if (this.first == null) this.early = e; }; scsynth.addEventListener('play', this.heard);
      this.waits = true; p.ringOut = true; s.play(from, to, null); this.waits = false;
      this.other = (e) => { if (e.detail.what === 'play' && !this.waits) { if (s.playing || s.at < to - .1) this.finish(true); } }; s.addEventListener('change', this.other);
    } catch (e) { this.trouble = e.message; this.finish(true); }
  }
  // Sound comes in blocks. What came before the first bar is dropped
  take(at, b) {
    if (!this.on) return; const n = this.n; if (this.first == null && this.early && this.early.id === this.p.id) this.heard(this.early); this.rest.push([at, b]);
    if (this.first == null) { while (this.rest.length > 40) this.rest.shift(); return; }
    while (this.rest.length && this.on) { const [f, x] = this.rest.shift(), skip = Math.max(0, this.first - f), len = x.length / n - skip; if (len > 0) this.put(x.subarray(skip * n), Math.min(len, this.all - this.frames)); }
  }
  put(x, len) {
    const n = this.n, fade = FADE * this.rate;
    for (let f = 0, i = 0; f < len; f++) {
      this.out ??= { b: new Uint8Array(this.piece * n * 3), f: 0 };
      const left = this.all - this.frames, g = left < fade ? left / fade : 1; let o = this.out.f * n * 3; for (let c = 0; c < n; c++, i++, o += 3) { const v = Math.max(-8388608, Math.min(8388607, Math.round(x[i] * g * 8388607))); this.out.b[o] = v; this.out.b[o + 1] = v >> 8; this.out.b[o + 2] = v >> 16; }
      this.frames++; if (++this.out.f === this.piece) this.send();
    }
    const sec = Math.floor(this.frames / this.piece); if (sec !== this.said) { this.said = sec; this.news(); } if (this.frames >= this.all) this.finish(false);
  }
  send() { const { b, f } = this.out || {}; this.out = null; if (!f) return; const at = this.sent, body = b.subarray(0, f * this.n * 3); this.sent += f; this.line = this.line.then(async () => { if (this.trouble) return; const r = await fetch(`/api/takes/page/add?id=${this.id}&at=${at}`, { method: 'POST', body }); if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'The sound could not be written'); }).catch((e) => { if (!this.trouble) { this.trouble = e.message; this.finish(true); } }); }
  // stopped: before the end. What is there is kept
  async finish(stopped) {
    if (this.over) return; this.over = true; this.on = false; const { s, p } = this; p.ringOut = false; if (this.other) s.removeEventListener('change', this.other); if (this.heard) scsynth.removeEventListener('play', this.heard); this.tap?.port.postMessage(0); try { this.node?.disconnect(this.tap); } catch {} this.mute?.disconnect(); if (stopped && s.playing && !s.tape && this.id) s.stop();
    this.send(); this.step = 'Writing the files'; this.news(); await this.line; if (this.closed) removeEventListener('pagehide', this.closed); if (this.id) await call('POST /api/takes/page/end', { id: this.id, stopped }).catch((e) => { this.trouble ??= e.message; }); this.step = null; this.done = true; this.news();
  }
  stop() { this.finish(true); }
}
