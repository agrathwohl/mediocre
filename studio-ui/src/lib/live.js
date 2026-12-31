// What the model writes at this moment. take() gets the server's 'live' news: all that is open now, or only what is new.
export class Live extends EventTarget {
  calls = new Map(); usual = {}; skew = 0; beats = []; known = false;
  take({ now, open, events, usual }) {
    this.known = true; if (usual) this.usual = usual; this.skew = Date.now() - now; if (open) this.calls = new Map(open.map((c) => [c.c, c])); let fresh = 0;
    for (const e of events || []) { const c = this.calls.get(e.c); if (e.k === 'begin') this.calls.set(e.c, { c: e.c, t: e.t, task: e.task, job: e.job, think: '', write: '' }); else if (!c) continue; else if (e.k === 'end') { c.over = true; c.ok = e.ok; this.done = c; this.calls.delete(e.c); } else { c[e.k] += e.s; c.last = Date.now(); fresh += e.s.length || 1; } }
    if (fresh) this.beats.push([Date.now(), fresh]); this.beats = this.beats.filter(([t]) => Date.now() - t < 4000); this.dispatchEvent(new Event('words'));
  }
  // The call of the run itself. Several can be open in the sound step: the newest one that writes comes first
  get now() { const all = [...this.calls.values()], own = all.filter((c) => !c.job), l = own.length ? own : all; return l.findLast((c) => c.write) || l.at(-1) || null; }
  get many() { return [...this.calls.values()].filter((c) => !c.job).length; }
  age(c) { return Math.max(0, (Date.now() - this.skew - c.t) / 1000); }
  get speed() { const t = Date.now(); return this.beats.reduce((a, [at, n]) => a + (t - at < 1500 ? n : 0), 0) / 1.5; }
}
const of = (t) => t.movements > 1 ? `, movement ${t.movement}` : '';
export const taskText = (t) => ({
  styles: () => 'Studying the two styles', drums: () => 'Choosing the drums', movements: () => 'Planning the movements', plan: () => `Planning ${t.movement ? `movement ${t.movement}` : 'the parts'}`,
  part: () => `${t.again ? 'Fixing' : 'Writing'} “${t.name}”${of(t)}`, rewrite: () => `${t.again ? 'Fixing' : 'Rewriting'} “${t.name}”${of(t)}`, decide: () => `Choosing what to improve${of(t)}`, review: () => `Checking the result${of(t)}`,
  sound: () => 'Designing the sound', synth: () => 'Building a new sound', conduct: () => 'Turning the words in the score into moves', expression: () => `Shaping how it is played${of(t)}`, ornament: () => `Adding ornaments${of(t)}`, drumming: () => 'Working on the drums', describe: () => 'Saying how it should sound', listen: () => 'Listening to the recording', judge: () => 'Deciding what to change after listening', other: () => 'Working',
}[t.kind] || (() => 'Working'))();
