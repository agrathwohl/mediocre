// Plays a score through its own SuperCollider patch, in the page (scsynth.js). Any bars, any voices, any version of the notes.
import { scsynth, audio, wake } from './scsynth.js';
import { call } from './server.js';
export { wake, audio };
const mb = (n) => `${Math.max(1, Math.round(n / 1e6))}`;
let playing = null; export function silenceOthers(who) { if (playing && playing !== who) playing.stop(); playing = who; }
const STRIP = { hpf: 'vHpf', lpf: 'vSecLpf', trim: 'vTrim', pan: 'vCcPan', fxSend: 'vCcRev', dynEq: 'vDynEq', detune: 'vDetune' };   // the same names as in src/console/ramp-edit.js
const PART = { paramA: 'paramA', paramB: 'paramB', macroA: 'vMacroA', macroB: 'vMacroB', amt: 'amt' };

export class Player {
  constructor(studio) { this.s = studio; this.turn = 0; scsynth.addEventListener('play', (e) => { if (this.on && e.id === this.id) { if (this.marks[0][0] === Infinity) this.marks = []; this.marks.push([e.when, e.from]); this.tell(null); } }); scsynth.addEventListener('taken', () => { if (this.on && this.id > 0) this.stop(false, true); }); scsynth.addEventListener('gone', () => { if (this.on) { this.trouble = 'SuperCollider stopped. Press Play to start it again.'; this.stop(); } }); }
  get engine() { return scsynth; }
  tell(step) { if (step === this.step) return; this.step = step; this.s.say('sound'); }
  // What this player plays: the file, and its text when that is not what the file holds now
  get score() { const s = this.s; return [s.source, s.text]; }
  async prepare(quick) { if (!this.s.sendTo) throw new Error('The sound comes from SuperCollider on your computer. Start the Studio there to hear it.'); const got = await scsynth.ready(...this.score, quick); if (!got.none) this.patch = got; return got; }
  // Gets the patch ready before anyone presses Play. Nothing to say when that does not work: Play says it
  warm() { this.warmed = (async () => { const got = await this.prepare(true); if (got.none) return; const { need } = await this.ask('need', { from: 0, to: 1e6 }); this.s.say('sound'); await scsynth.load(need); })().catch(() => {}); }
  ask(what, body) { return call(`POST /api/sound/${what}`, { id: scsynth.id, ...body }); }
  play(a, b, loop) {
    wake(); silenceOthers(this); this.s.sendTo && scsynth.halt(.02); const turn = ++this.turn; this.id = null; this.a = loop ? loop[0] : a; this.b = loop ? loop[1] : b; this.first = a; this.loop = loop; this.on = true; this.trouble = null; this.marks = [[Infinity, a]];
    this.start(turn).catch((e) => { if (turn !== this.turn) return; console.error(e); this.trouble = e.message; this.stop(); });
  }
  // Other notes, while the music goes on: the old ones play until the new ones are ready
  swap() { if (!this.on || !this.id) return; const turn = ++this.turn; this.start(turn, true).catch((e) => { if (turn !== this.turn) return; console.error(e); this.trouble = e.message; this.stop(); }); }
  // The run has made a patch for this score: hear that one from here on. When it does not start, the old one goes on
  fresh() { if (!this.on) return this.warm(); if (!(this.id > 0)) return void setTimeout(() => this.fresh(), 1500); const turn = ++this.turn; this.start(turn, true).catch((e) => { console.error(e); if (turn === this.turn) this.tell(null); }); }
  async start(turn, swap) {
    const slow = setTimeout(() => turn === this.turn && this.tell('Starting SuperCollider'), 250), mine = () => turn === this.turn && this.on;
    try { await this.prepare(); } finally { clearTimeout(slow); } if (!mine()) return;
    const start = swap ? this.pos() : this.first, { need } = await this.ask('need', { from: start, to: Math.min(this.b, start + 20) });   // the rest comes in while this plays, in the order of the music
    await scsynth.load(need, (done, all) => mine() && all && this.tell(done < all ? `Loading samples, ${mb(done)} of ${mb(all)} MB` : null)); if (!mine()) return;
    scsynth.moved = (name, x, y) => this.moved(name, x, y); scsynth.movedFlat = (name, x, t) => { const q = this.moved(name, x, x, t); return q && [q[0], q[1], q[2]]; }; this.mix(); if (scsynth.sonic) await Promise.race([scsynth.sonic.clock.settled(), new Promise((r) => setTimeout(r, 600))]); if (!mine()) return; if (!swap) { await scsynth.quiet(); if (!mine()) return; }
    this.id = -1; const from = swap ? Math.min(this.pos() + .2, this.b - .05) : this.first, wait = this.hear(turn), { play } = await this.ask('play', { from, to: this.b, loop: !!this.loop, back: this.a, by: scsynth.me }); wait(play); clearInterval(this.timer); this.timer = setInterval(() => { if (this.on && !this.loop && this.pos() >= this.b - .005) this.stop(true); }, 30);
    this.ask('need', { from: this.a, to: this.b }).then((r) => mine() && scsynth.load(r.need, null, 2)).then(() => mine() && this.ask('need', { from: 0, to: 1e6 })).then((r) => r && mine() && scsynth.load(r.need, null, 2)).catch(() => {});   // the rest of the piece, while this plays
  }
  // The mark that the music has started can come before the answer to the call
  hear(turn) { const early = [], on = (e) => early.push(e); scsynth.addEventListener('play', on); return (id) => { scsynth.removeEventListener('play', on); if (turn !== this.turn) return; this.id = id; for (const e of early) if (e.id === id) { { if (this.marks[0][0] === Infinity) this.marks = []; this.marks.push([e.when, e.from]); } this.tell(null); } }; }
  // A line that was moved in the sounds step and is not kept yet: [new start, new end]
  moved(name, x, y, at) {
    const near = (p, q) => Math.abs(p - q) < .0006; for (const [r, to] of this.s.moves || []) { const own = r.of === 'voiceMacro' ? this.s.run.sounds.find((q) => q.id === r.target || q.defName === r.target)?.voices[0] : r.target; if (name === (r.of === 'strip' ? `${STRIP[r.param]}:${r.target}` : r.of === 'global' ? r.param : r.of === 'voiceMacro' ? `${PART[r.param]}:${own}` : `${r.target}:${PART[r.param]}`) && near(x, r.a) && near(y, r.b) && (at == null || Math.abs(this.s.start(r.from) - at) < .4)) return [to.a, to.b, this.s.end(r.to) - this.s.start(r.from)]; } return null;
  }
  mix() { if (playing === this || !playing) this.s.run.voices.forEach((_, i) => scsynth.voice(i, this.s.level(i))); }
  rebase(trims) { scsynth.rebase(trims); }
  // What is not as it should be: samples this computer does not have, parts of SuperCollider that the page does not have
  get lack() { const v = this.s.run.voices, g = this.patch?.gone, n = g?.voices.length, lost = [...scsynth.lost].map((t) => /'?(\w+)'? not installed/i.exec(t)?.[1]).filter(Boolean); return [n && [`Samples missing for ${n > 3 ? `${n} voices` : g.voices.map((i) => v[i]?.id).join(', ')}`, `${g.samples} samples of this piece are not on this computer, for example ${g.file}`], lost.length && [`Not in the page: ${lost.join(', ')}`, 'The page has no such part of SuperCollider, so the sounds that use it are silent here. They are in a recording.']].filter(Boolean); }
  level(i) { return this.on && this.id ? scsynth.peak(i) : 0; }
  // One note, now: what you hear while you drag a note
  touch(i, key, vel = .7) { if (!this.s.sendTo) return; wake(); this.last = [i, key, vel]; if (this.touching) return; this.touching = (async () => { while (this.last) { await this.prepare(); const [voice, k, v] = this.last || []; this.last = null; if (voice == null) break; if (!this.on) { await scsynth.quiet(); if (!this.on) scsynth.letIn(); } await this.ask('note', { voice, key: k, vel: v }); } })().catch((e) => { this.trouble = e.message; this.s.say('sound'); }).finally(() => { this.touching = null; }); }
  // Song time heard right now
  pos() { const now = audio().currentTime - (audio().outputLatency || 0); while (this.marks.length > 1 && this.marks[1][0] <= now) this.marks.shift(); const [t, p] = this.marks[0]; return t === Infinity ? p : Math.min(this.b, Math.max(p, p + now - t)); }
  stop(end, taken) { if (!this.on) return; const at = this.pos(); this.on = false; this.turn++; clearInterval(this.timer); this.step = null; if (this.s.sendTo && !taken) end && (this.ringOut || this.b >= this.s.run.duration - .1) ? this.ring() : scsynth.halt(); this.s.stopped(at); if (this.trouble) this.s.say('sound'); }
  ring() { const turn = this.turn; setTimeout(() => { if (turn === this.turn && playing === this) scsynth.halt(1); }, 3000); }   // the last chord may fade out
}
