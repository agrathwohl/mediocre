// SuperCollider in the page. This is scsynth itself, built for the browser (supersonic-scsynth). The server runs your patch in sclang
// and sends every command here, so what you hear is the patch: its synths, samples, effects and mix. Server half: src/console/page-sound.js.
import { call } from './server.js';
const NTP = 2208988800, LAG = .15;   // every command is played this many seconds after its own time, so none comes too late
let ctx; const up = '../scsynth/', home = () => import.meta.env.DEV ? new URL('/scsynth/', location.href).href : new URL(up, import.meta.url).href;   // next to the page's own files
export const audio = () => (ctx ??= new AudioContext({ latencyHint: 'playback' }));   // at the sample rate of your sound card. Everything else asks this for its rate
export const wake = () => { audio().resume(); return ctx; };
const text = (b, at = 0) => { let e = at; while (b[e]) e++; return String.fromCharCode(...b.subarray(at, e)); };

class Scsynth extends EventTarget {
  constructor() { super(); this.me = Math.random().toString(36).slice(2); this.level = {}; this.held = {}; this.base = {}; this.loaded = new Map(); this.lost = new Set(); this.busy = new Set(); this.moved = this.movedFlat = () => null; }
  // Starts the patch on the server with these notes, and this scsynth with everything the patch has set up
  async ready(file, abc, quick) { const got = await call('POST /api/sound/ready', { file, abc, quick, rate: audio().sampleRate }); if (got.none) return got; if (got.id !== this.id) { this.id = got.id; this.opened = this.open(got.id); this.opened.catch(() => { if (this.id === got.id) this.id = null; }); } await this.opened; return got; }
  async open(id) {
    const old = this.reader; this.reader = null; old?.cancel().catch(() => {}); await this.sonic?.shutdown().catch(() => {}); this.sonic = this.out = null; clearTimeout(this.due); Object.assign(this, { halted: 0, due: null, ending: null, level: {}, held: {}, base: {} }); this.loaded.clear(); this.lost.clear(); this.busy.clear();
    const [{ SuperSonic }, r] = await Promise.all([this.lib ??= import(/* @vite-ignore */ `${home()}supersonic.js`), fetch(`/api/sound/stream?id=${id}`)]); if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'The patch does not answer');
    this.osc = SuperSonic.osc; this.S = SuperSonic; this.reader = r.body.getReader(); const set = new Promise((ok, no) => { this.isSet = ok; this.notSet = no; }); this.read(id, this.reader); await set;
  }
  async read(id, reader) {
    let have = new Uint8Array(0), batch = []; const flush = () => { if (batch.length) this.play(batch); batch = []; };
    try {
      for (;;) {
        const { value, done } = await reader.read(); if (done) break; const b = new Uint8Array(have.length + value.length); b.set(have); b.set(value, have.length); const v = new DataView(b.buffer); let at = 0;
        while (at + 16 <= b.length) {
          const kind = v.getUint32(at, true), n = v.getUint32(at + 4, true), time = v.getFloat64(at + 8, true); if (at + 16 + n > b.length) break; const body = b.slice(at + 16, at + 16 + n); at += 16 + n;
          if (kind === 1) { if (batch.length && batch.time !== time) flush(); batch.time = time; batch.push(body); } else { flush(); await this.heed(JSON.parse(new TextDecoder().decode(body))); }
        }
        have = b.slice(at); flush();
      }
    } catch (e) { if (this.reader === reader) { console.error(e); this.notSet?.(e); } }
    if (this.reader === reader) { this.id = null; this.notSet?.(new Error('SuperCollider stopped')); this.dispatchEvent(new Event('gone')); }
  }
  // The server's clock against the sound card's. A message can only come late, so the lowest value of the last 20 seconds is the true one.
  // While music plays the change is too small to hear, unless the clocks jumped
  tick(off) {
    const l = this.ticks = [...(this.off == null ? [] : this.ticks).slice(-39), off], low = Math.min(...l), end = l.slice(-3); if (end.length === 3 && end.every((x) => x - low > .1)) return this.jump(end);   // the computer slept
    this.off = this.off == null || Math.abs(low - this.off) > .02 ? low : this.off + Math.max(-.0005, Math.min(.0005, low - this.off));
  }
  jump(l) { this.ticks = l; this.off = Math.min(...l); }
  async heed(m) {
    if (m.now) { if (this.sonic) this.tick(this.sonic.clock.now() - NTP - m.now); return; }
    if (m.hello) { this.patch = m.hello; return this.boot(m.hello); }
    if (m.set) return this.isSet();
    if (m.halt != null) { const t = ctx.currentTime, g = this.out.gain; g.cancelScheduledValues(t); g.setValueAtTime(g.value, t); g.linearRampToValueAtTime(0, t + .012); await new Promise((r) => setTimeout(r, 25)); await this.clear(); this.halted = m.halt; this.dispatchEvent(new Event('halt')); return; }   // nothing that was planned may still sound
    if (m.play != null && m.by && m.by !== this.me) { this.dispatchEvent(new Event('taken')); return; }   // another tab pressed Play
    if (m.play != null) { const when = this.at(m.at + LAG); this.from = { from: m.from, when }; this.out.gain.setValueAtTime(1, Math.max(ctx.currentTime, when - .005)); this.dispatchEvent(Object.assign(new Event('play'), { id: m.play, from: m.from, when })); }
  }
  // Drops everything that is planned. A sample that is just coming in must land first, or it would be dropped too
  async clear() { let done; this.clearing = new Promise((r) => { done = r; }); await Promise.race([Promise.allSettled([...this.busy]), new Promise((r) => setTimeout(r, 1000))]); try { await this.sonic?.purge(); } finally { this.clearing = null; done(); } }
  async into(n, bytes) { while (this.clearing) await this.clearing; const p = this.sonic.loadSample(n, bytes); this.busy.add(p); try { return await p; } finally { this.busy.delete(p); } }
  at(unix) { return ctx.currentTime + unix + this.off + NTP - this.sonic.clock.now(); }   // server time as time of the sound card
  async boot({ outs, size }) {
    audio(); const s = this.sonic = new this.S({ audioContext: ctx, autoConnect: false, mode: 'postMessage', workerBaseURL: `${home()}workers/`, coreBaseURL: `${home()}core/`, maxBufferMemory: 1536 * 2 ** 20, bufferPoolSize: Math.min(1400, Math.ceil(size * 1.4 / 2 ** 20) + 48) * 2 ** 20, bufferGrowIncrement: 128 * 2 ** 20, scsynthOptions: { numOutputBusChannels: outs, numInputBusChannels: 0, maxNodes: 8192, maxWireBufs: 512, numBuffers: 2048, numAudioBusChannels: 1024, numControlBusChannels: 4096, maxGraphDefs: 2048, realTimeMemorySize: 262144 } });
    s.on('in', (m) => { if (m[0] === '/fail') this.fail(m); }); s.on('error', (e) => console.error('scsynth', e)); this.off = null; await s.init();
    const split = ctx.createChannelSplitter(outs), both = ctx.createChannelMerger(2); s.node.connect(split); split.connect(both, 0, 0); split.connect(both, Math.min(1, outs - 1), 1); this.out = ctx.createGain(); both.connect(this.out).connect(ctx.destination); this.split = split;
    this.meters = Array.from({ length: Math.max(0, outs - 4) }, (_, i) => { const a = ctx.createAnalyser(); a.fftSize = 1024; split.connect(a, 2 + i); return { a, data: new Float32Array(1024), peak: 0 }; });
  }
  fail(m) { if (/ugen .* not installed/i.test(m[2]) && !/DiskOut/.test(m[2])) this.lost.add(String(m[2])); if (this.debug) console.warn(...m); }
  // One moment's commands. Those about samples and levels are looked at first, the rest goes to scsynth as it is
  play(batch) {
    if (!this.sonic) return; const out = [];
    for (let b of batch) {
      const a = text(b); if (a.startsWith('/b_')) { const [x, ...v] = this.osc.decode(b); this.sonic.send(x, ...v); continue; }
      if (a === '/c_set') { let [, ...v] = this.osc.decode(b); const line = v.length === 2 && this.flat(v[0], v[1], batch.time); if (line) { out.push(line); continue; } for (let i = 0; i < v.length; i += 2) { this.base[v[i]] = v[i + 1]; v[i + 1] = this.real(v[i]); } b = this.osc.encodeMessage(a, v); }
      else if (a === '/s_new') { const m = this.osc.decode(b), v = m.slice(1), arg = (k) => v.findIndex((x, i) => i >= 4 && i % 2 === 0 && x === k) + 1; if (v[0] === 'mcCtrlRamp') { b = this.ramp(v, arg); if (!b) continue; } else { const need = v.filter((x, i) => i >= 4 && i % 2 && typeof v[i - 1] === 'string' && /buf$/i.test(v[i - 1]) && this.patch.samples.some((s) => s.n === x) && this.loaded.get(x) !== true); if (need.length) { const time = batch.time; this.load(need).then(() => this.send([b], time)); continue; } } }
      out.push(b);
    }
    this.send(out, batch.time);
  }
  send(list, time) {
    if (!list.length || !this.sonic) return; if (!time) { for (const b of list) this.sonic.sendOSC(b); return; }
    const size = list.reduce((n, b) => n + 4 + b.length, 16), o = new Uint8Array(size), v = new DataView(o.buffer), t = Math.max(time + this.off + LAG, 0) + NTP; o.set([35, 98, 117, 110, 100, 108, 101, 0]); v.setUint32(8, Math.floor(t)); v.setUint32(12, Math.min(4294967295, Math.floor((t % 1) * 2 ** 32))); let at = 16; for (const b of list) { v.setInt32(at, b.length); o.set(b, at + 4); at += 4 + b.length; } this.sonic.sendOSC(o);
  }
  // A slow change of the patch. A knob that you hold wins over it, and a line that you moved takes the place of the old one
  ramp(v, arg) {
    const bus = v[arg('bus')]; if (this.held[bus] != null) return null; const a = arg('startVal'), b = arg('endVal'), name = this.names?.[bus], new_ = name && this.moved(name, v[a], v[b]); if (new_) [v[a], v[b]] = new_; const k = this.level[bus] ?? 1; v[a] *= k; v[b] *= k; this.base[bus] = v[b] / (k || 1); return this.osc.encodeMessage('/s_new', v);
  }
  // The patch sets a line that does not move only once. When you moved it, it becomes a real line
  flat(bus, value, time) { const name = this.names[bus], to = name && time && this.from && this.held[bus] == null && this.movedFlat(name, value, this.from.from + this.at(time + LAG) - this.from.when); if (!to) return null; const k = this.level[bus] ?? 1; this.base[bus] = to[1]; return this.osc.encodeMessage('/s_new', ['mcCtrlRamp', -1, 0, 0, 'bus', bus, 'startVal', to[0] * k, 'endVal', to[1] * k, 'dur', to[2], 'curve', 0]); }
  get names() { return this.patch.names ??= Object.fromEntries(Object.entries(this.patch.bus).map(([k, n]) => [n, k])); }
  real(bus) { return this.held[bus] ?? (this.base[bus] ?? 1) * (this.level[bus] ?? 1); }
  put(bus) { if (this.sonic) this.sonic.sendOSC(this.osc.encodeMessage('/c_set', [bus, this.real(bus)])); }
  // How loud a voice is against the level in the patch
  voice(i, level) { const bus = this.patch?.bus[`vTrim:${i}`]; if (bus == null || (this.level[bus] ?? 1) === level) return; this.level[bus] = level; this.base[bus] ??= this.patch.trims[i]; this.put(bus); const vol = this.patch.bus[`vCcVol:${i}`]; if (vol != null) { this.level[vol] = level ? 1 : 0; this.put(vol); } }   // a patch never goes below 2% of a level, so silence is made with the voice's volume
  // Levels that are now in the patch itself
  rebase(trims) { trims.forEach((t, i) => { const bus = this.patch?.bus[`vTrim:${i}`]; if (bus != null && this.patch.trims[i] !== t) { this.patch.trims[i] = t; this.base[bus] = t; } }); }
  // Holds one knob of the patch at a value, or gives it back to the patch (null)
  hold(name, value) { const bus = this.patch?.bus[name]; if (bus == null) return; if (value == null) { if (this.held[bus] == null) return; delete this.held[bus]; } else this.held[bus] = value; if (this.base[bus] != null || value != null) this.put(bus); }
  free() { for (const b of Object.keys(this.held)) { delete this.held[b]; if (this.base[b] != null) this.put(+b); } }
  // Its memory grows in steps, and two samples that come in the same moment can both find it full: try again, one at a time
  async fit(n, bytes) { try { return await this.into(n, bytes.slice(0)); } catch (e) { if (!/pool/i.test(e.message)) throw e; } const turn = (this.line || Promise.resolve()).then(() => this.into(n, bytes)); this.line = turn.catch(() => {}); return turn; }
  // Reads samples into scsynth. Tells how far it is in bytes
  async load(list, tell, many = 6) {
    const size = Object.fromEntries(this.patch.samples.map((s) => [s.n, s.size])), id = this.id, todo = [...new Set(list)].filter((n) => this.loaded.get(n) !== true && size[n]), all = todo.reduce((a, n) => a + size[n], 0); let done = 0; tell?.(0, all);
    const one = (n) => { const was = this.loaded.get(n); if (was) return was; const p = (async () => { const r = await fetch(`/api/sound/sample?id=${id}&n=${n}`); if (r.status === 409) return void this.loaded.delete(n); if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'A sample could not be read'); const bytes = await r.arrayBuffer(); if (this.id !== id) return; await this.fit(n, bytes); this.loaded.set(n, true); })(); this.loaded.set(n, p); p.catch(() => this.loaded.delete(n)); return p; };
    const next = async () => { for (let n; (n = todo.shift()) != null && this.id === id;) { try { await one(n); } catch (e) { console.error(e); this.trouble = e.message; } done += size[n]; tell?.(done, all); } }; await Promise.all(Array.from({ length: many }, next));
  }
  peak(i) { const m = this.meters?.[i]; if (!m) return 0; m.a.getFloatTimeDomainData(m.data); let p = 0; for (const v of m.data) p = Math.max(p, Math.abs(v)); const now = performance.now(), fell = m.peak * .5 ** ((now - (m.seen || 0)) / 90); m.seen = now; return m.peak = Math.max(p, fell); }
  letIn() { this.out?.gain.cancelScheduledValues(0); this.out?.gain.setValueAtTime(1, ctx.currentTime); }   // lets a single note through
  halt(fade = .06) { if (!this.sonic || !this.id || !this.out) return; const t = ctx.currentTime, g = this.out.gain; g.cancelScheduledValues(t); g.setValueAtTime(g.value, t); g.linearRampToValueAtTime(0, t + fade); clearTimeout(this.due); this.due = setTimeout(() => this.end(), fade * 1000); }
  end() { this.due = null; const id = this.id; this.ending = call('POST /api/sound/stop', { id }).then(({ halt }) => new Promise((ok) => { const late = setTimeout(ok, 500), see = () => { if (this.id !== id || this.halted >= halt) { clearTimeout(late); this.removeEventListener('halt', see); ok(); } }; this.addEventListener('halt', see); see(); })).catch(() => {}); return this.ending; }
  // A stop that is still on its way must not end what starts now
  async quiet() { if (this.due) { clearTimeout(this.due); this.end(); } await this.ending; }
}
export const scsynth = new Scsynth();
