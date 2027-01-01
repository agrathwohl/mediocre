// What every component on the page agrees on: the run, what you have marked, who you hear, what is playing, and every change you made.
// A component changes nothing by itself. It calls a method here, and everything that shows the same thing follows.
import { parseScoreModel, diffAbcScores } from './score.js';
import { drumMap, mark, readBar, rewrite } from './abc-notes.js';
import { Player } from './player.js';
import { Tape } from './tape.js';

export const fileUrl = (path) => `/api/file?download=1&path=${encodeURIComponent(path)}`;
export class Studio extends EventTarget {
  constructor(run, { send, source } = {}) {
    super(); this.run = run; this.sendTo = send; this.source = source || run.file || run.patch; this.player = new Player(this);
    this.nBars = run.bars.length - 1; this.sel = this.nothing; label(run.voices);
    this.solo = new Set(); this.mute = new Set(); this.gains = run.voices.map(() => 1); this.faint = false; this.loop = false; this.at = 0;
    this.versions = { now: run.voices.map((v) => v.events) }; this.version = 'now'; this.abc = run.abc || null; this.edits = []; this.draft = null;
    if (this.abc) { this.model = parseScoreModel(this.abc); this.drums = drumMap(this.abc); }
  }
  say(what, detail) { this.dispatchEvent(new CustomEvent('change', { detail: { what, ...detail } })); }
  // Every action that a server must hear about goes through here: method, path and body are the ones in src/console/server.js.
  // With a server it waits for the answer and throws when the server refuses. Without one (the library page) it goes on at once.
  send(path, body) { this.dispatchEvent(new CustomEvent('request', { detail: { path, body } })); return this.sendTo?.(path, body); }
  // Downloads finished files. paths come from the server; without one the library page only shows the call
  take(paths) { for (const [i, p] of paths.entries()) { const href = p.startsWith('/api/') ? p : fileUrl(p); this.dispatchEvent(new CustomEvent('request', { detail: { path: `GET ${href}` } })); if (this.sendTo) setTimeout(() => Object.assign(document.createElement('a'), { href, download: '' }).click(), i * 400); } }
  // Sends a change and gives the server's answer when it is saved. When it is not, trouble holds the reason, and nothing here has changed.
  async save(path, body) {
    this.trouble = null; const wait = this.send(path, body); if (!wait) return true;
    this.saving = true; this.say('draft'); try { return await wait || true; } catch (e) { this.trouble = e.message; return false; } finally { this.saving = false; this.say('draft'); }
  }

  // time and bars
  barAt(t) { const b = this.run.bars; let lo = 0, hi = b.length - 2; while (lo < hi) { const m = lo + hi + 1 >> 1; b[m] <= t + 1e-4 ? lo = m : hi = m - 1; } return lo + 1; }
  start(bar) { return this.run.bars[bar - 1]; }
  end(bar) { return this.run.bars[bar]; }
  section(bar) { return this.run.sections.find((s) => bar >= s.from && bar <= s.to); }

  // marking. With nothing marked, sel is the whole piece and none is true: Play plays it all, and nothing can be changed by one click.
  get nothing() { return { from: 1, to: this.nBars, voices: null, none: true }; }
  unmark() { if (this.sel.none) return; this.sel = this.nothing; if (this.loop) this.setLoop(false); this.say('select'); }
  select(from, to = from, voices = this.sel.voices) {
    if (from > to) [from, to] = [to, from]; const cap = (b) => Math.max(1, Math.min(this.nBars, Math.round(b)));
    const all = !voices || voices.length === 0 || voices.length === this.run.voices.length;
    this.sel = { from: cap(from), to: cap(to), voices: all ? null : [...voices].sort((a, b) => a - b) }; this.say('select');
    if (this.playing && this.loop) this.playSelection();
  }
  get marked() { return this.sel.voices ?? this.run.voices.map((_, i) => i); }
  // How a person says it. For the composer the names are the ones in the score: words(sel, 'id')
  words(sel = this.sel, name = 'label') {
    if (sel.none) return 'the whole piece'; const v = sel.voices, bars = sel.from === sel.to ? `bar ${sel.from}` : `bars ${sel.from} to ${sel.to}`, names = (v || []).map((i) => this.run.voices[i][name]);
    return `${!v ? 'all voices' : names.length > 3 && name === 'label' ? `${names.length} voices` : names.join(' + ')}, ${bars}`;
  }

  // who you hear
  level(i) { const own = this.gains[i]; if (this.solo.size) return this.solo.has(i) ? own : this.faint ? own * .13 : 0; return this.mute.has(i) ? 0 : own; }
  setSolo(i, on = !this.solo.has(i), only = false) { if (only) this.solo.clear(); on ? this.solo.add(i) : this.solo.delete(i); this.mixed(); }
  soloOnly(list) { this.solo = new Set(list); this.mixed(); }
  setMute(i, on = !this.mute.has(i)) { on ? this.mute.add(i) : this.mute.delete(i); this.mixed(); }
  setGain(i, g) { this.gains[i] = g; if (this.tape) this.live = true; this.mixed(); }
  setFaint(on) { this.faint = on; this.mixed(); }
  hearAll() { this.solo.clear(); this.mute.clear(); this.mixed(); }
  mixed() { this.player.mix(); this.say('mix'); }

  // playing
  notes() { return this.versions[this.version]; }
  // The score that you hear, as text. Nothing when it is what the file holds
  get text() {
    if (this.version === 'draft') return this.draft?.abc; const side = this.sides?.[this.version]; if (side) return side.abc; if (this.version !== 'joined') return undefined;
    const a = this.sides.a, bars = (a?.places || []).filter(([v]) => this.versions.joined[v] === this.versions.a[v]).map(([v, n]) => [this.model.voices[v].bars[n - 1], a.model.voices[v].bars[n - 1]?.rawAbc]).filter((x) => x[0] && x[1] != null).sort((x, y) => y[0].startOffset - x[0].startOffset);
    return bars.reduce((abc, [bar, text]) => abc.slice(0, bar.startOffset) + text + abc.slice(bar.endOffset), this.abc);
  }
  use(version) { if (!this.versions[version] || version === this.version) return; this.version = version; this.say('version'); if (this.playing) this.player.swap?.(); }
  play(from = this.at, to = this.run.duration, loop = null) { this.playing = true; this.player.play(from, to, loop); this.say('play'); const tick = () => { if (!this.playing) return; this.at = this.player.pos(); this.dispatchEvent(new Event('tick')); requestAnimationFrame(tick); }; requestAnimationFrame(tick); }
  playSelection(sel = this.sel) { const a = this.start(sel.from), b = this.end(sel.to); this.at = a; this.play(a, b, this.loop ? [a, b] : null); this.single = true; }
  // Hears a place without moving what you marked, with only its own voices in front
  hear(from, to, voices) { this.at = this.start(from); if (voices) this.soloOnly(voices); this.play(this.start(from), this.end(to)); }
  toggle() { if (this.playing) this.stop(); else this.play(this.at >= this.run.duration - .1 ? 0 : this.at); }
  stop() { this.player.stop(); }
  stopped(at) { this.playing = false; this.at = Math.min(at, this.run.duration); this.say('play'); this.dispatchEvent(new Event('tick')); }
  seek(t) { this.at = Math.max(0, Math.min(this.run.duration, t)); if (this.playing) this.play(this.at); this.dispatchEvent(new Event('tick')); }
  setLoop(on) { this.loop = on; this.say('play'); if (this.playing) on ? this.playSelection() : this.play(this.at); }

  // changing bars. A draft can be heard against what you have. Nothing is changed until keep(), and each kept change is one step to undo.
  bar(voice, n, model = this.draft?.model || this.model) { return model?.voices[voice]?.bars[n - 1]; }
  opts(voice, n, model = this.draft?.model || this.model) {
    let loud = .62; for (let k = n - 1; k > Math.max(0, n - 24); k--) { const d = this.bar(voice, k, model)?.dynamics.map((x) => x.replace(/!/g, '')).filter((x) => /^(p+|mp|mf|f+)$/.test(x)).at(-1); if (d) { loud = readBar(`!${d}!`).loud; break; } }
    return { key: model.headers.K, loud, drums: this.run.voices[voice].drum ? this.drums : null };
  }
  notesOf(voice, n, model) {
    const a = this.start(n), notes = readBar(this.bar(voice, n, model)?.rawAbc ?? '', this.opts(voice, n, model)), unit = (this.end(n) - a) / (notes.total || 1);
    return notes.map(([t, d, k, l]) => [a + t * unit, d * unit * .97, k, l]);
  }
  rebuild(model, base, places) {
    const events = [...base];
    for (const [voice, n] of places) { const a = this.start(n) - .02, b = this.end(n) - .02; events[voice] = [...events[voice].filter((e) => e[0] < a || e[0] >= b), ...this.notesOf(voice, n, model)].sort((x, y) => x[0] - y[0]); }
    return events;
  }
  // fn(text of the bar, voice, bar) gives the new text. Changes pile up in the draft until you keep them or drop them.
  change(label, fn, { from, to, voices }) {
    const patches = new Map(this.draft?.patches); let labels = this.draft?.labels || [];
    for (const v of voices) for (let n = from; n <= to; n++) { const was = this.bar(v, n)?.rawAbc; if (was == null) continue; const next = fn(was, v, n); if (next !== was) patches.set(`${v}:${n}`, { v, n, text: next }); }
    for (const [k, p] of patches) if (p.text === this.model.voices[p.v].bars[p.n - 1].rawAbc) patches.delete(k);
    if (!patches.size) return this.dropDraft();
    const list = [...patches.values()].sort((a, b) => this.model.voices[b.v].bars[b.n - 1].startOffset - this.model.voices[a.v].bars[a.n - 1].startOffset); let abc = this.abc;
    for (const p of list) { const bar = this.model.voices[p.v].bars[p.n - 1]; abc = abc.slice(0, bar.startOffset) + p.text + abc.slice(bar.endOffset); }
    const model = parseScoreModel(abc), places = list.map((p) => [p.v, p.n]).reverse(); if (labels.at(-1) !== label) labels = [...labels, label];
    this.draft = { patches, labels, abc, model, places }; this.versions.draft = this.rebuild(model, this.versions.now, places); this.version = 'draft'; this.say('draft'); return this.draft;
  }
  transpose(by, where = this.where) { return this.change(`${by > 0 ? 'Up' : 'Down'} ${Math.abs(by) === 12 ? 'an octave' : Math.abs(by) === .5 ? 'a quarter tone' : Math.abs(by) === 1 ? 'a half step' : `${Math.abs(by)} half steps`}`, (t, v, n) => this.run.voices[v].drum ? t : rewrite(t, (k) => k + by, this.opts(v, n)), where); }
  silence(where = this.where) { return this.change('Silence', (t, v, n) => { const { total } = readBar(t, this.opts(v, n)); return `z${+total.toFixed(4)}`; }, where); }
  // Sets how loud the marked bars are. The bar after them gets its old loudness back, so the change stops where the mark stops.
  loudness(mark, where = this.where) {
    const names = ['ppp', 'pp', 'p', 'mp', 'mf', 'f', 'ff', 'fff'], near = (l) => names.reduce((a, b) => Math.abs(readBar(`!${b}!`).loud - l) < Math.abs(readBar(`!${a}!`).loud - l) ? b : a), LEAD = /^((?:"[^"]*"|\[[A-Za-z]:[^\]]*\]|\s)*)!(?:p+|mp|mf|f+)!/;
    const before = new Map(where.voices.map((v) => [v, where.to < this.nBars ? near(this.opts(v, where.to + 1).loud) : null]));
    return this.change(`Loudness ${mark}`, (t, v, n) => n > where.to ? (LEAD.test(t) || !before.get(v) ? t : `!${before.get(v)}!${t}`) : (n === where.from ? `!${mark}!` : '') + t.replace(/!(?:p+|mp|mf|f+)!/g, ''), { ...where, to: Math.min(this.nBars, where.to + 1) });
  }
  // Puts a mark on every note, or takes it off when every note has it
  has(name, where = this.where) { let any = false; for (const v of where.voices) for (let n = where.from; n <= where.to; n++) { const t = this.bar(v, n)?.rawAbc; if (!t) continue; const state = mark(t, name, null, this.opts(v, n)); if (state === false) return false; any ||= state === true; } return any; }
  mark(name, word, where = this.where) { const on = !this.has(name, where); return this.change(`${on ? word : `No ${word.toLowerCase()}`}`, (t, v, n) => mark(t, name, on, this.opts(v, n), /-\s*$/.test((this.bar(v, n - 1)?.rawAbc || '').replace(/[|\]:]+\s*$/, ''))), where); }
  // Ideas to try on what is marked. The rhythm stays; "thin" takes out every second beat. A note that is held into the next bar counts once
  idea(name, where = this.where) {
    const [, word, make, drums] = IDEAS.find((x) => x[0] === name), plan = new Map(), voices = where.voices.filter((v) => drums || !this.run.voices[v].drum);
    for (const v of voices) {
      const slots = [], own = []; let held = new Map();
      for (let n = where.from; n <= where.to; n++) { const t = this.bar(v, n)?.rawAbc ?? '', next = new Map(); own.push([n, readBar(t, this.opts(v, n)).map((x) => { let i = x[0] < 1e-6 ? held.get(x[2]) : null; if (i == null) i = slots.push([n * 1e4 + x[0], x[2]]) - 1; if (/^(?:[\d/]*-|[^\[\]]*\][\d/]*-)/.test(t.slice(x.src.at(-1)[1]))) next.set(x[2], i); return i; })]); held = next; }
      const at = slots.map((x) => x[0]), now = slots.length ? make(slots.map((x) => x[1]), at) : [], used = new Set(); now.forEach((k, i) => { if (k == null) return; while (used.has(`${at[i]}:${k}`)) k += 12; used.add(`${at[i]}:${k}`); now[i] = k; });   // two notes of one chord never become the same note
      for (const [n, l] of own) plan.set(`${v}:${n}`, l.map((i) => now[i]));
    }
    const d = this.change(word, (t, v, n) => rewrite(t, (k, i) => plan.get(`${v}:${n}`)[i], this.opts(v, n)), { ...where, voices }); if (d) this.lastIdea = name; return d;
  }
  // Marks a place that has notes when nothing is marked, and tries one idea there. Never the same idea twice in a row
  surprise() {
    this.dropDraft(); if (this.sel.none) { const long = Math.min(8, this.nBars), full = [];
      this.run.voices.forEach((x, v) => { if (!x.drum) for (let a = 1; a + long - 1 <= this.nBars; a += 4) { const n = this.versions.now[v].filter((e) => e[0] >= this.start(a) - .01 && e[0] < this.end(a + long - 1)).length; if (n > 11) full.push([a, v]); } }); if (!full.length) return null; const [a, v] = full[Math.floor(Math.random() * full.length)]; this.select(a, a + long - 1, [v]); }
    const l = IDEAS.filter((x) => x[0] !== this.lastIdea).sort(() => Math.random() - .5); for (const [k] of l) if (this.idea(k)) return this.draft; return null;
  }
  get where() { return this.sel.none ? { from: 1, to: 0, voices: [] } : { from: this.sel.from, to: this.sel.to, voices: this.marked }; }
  dropDraft() { if (!this.draft) return; this.draft = null; delete this.versions.draft; this.version = 'now'; this.say('draft'); }
  async keep() {
    const d = this.draft; if (!d || this.saving) return; const put = (model, voice, n) => model.voices[voice].bars[n - 1].rawAbc;
    if (!await this.save('POST /api/score/edit-bars', { file: this.run.file, edits: d.places.map(([v, n]) => ({ voiceId: this.model.voices[v].id, barNum: n, newBarAbc: put(d.model, v, n), was: put(this.model, v, n) })) }) || this.draft !== d) return;
    this.edits.push({ label: d.labels.join(', '), places: d.places, abc: this.abc, model: this.model, events: this.versions.now });
    this.abc = d.abc; this.model = d.model; this.versions.now = this.versions.draft; this.draft = null; delete this.versions.draft; this.version = 'now';
    this.say('draft'); this.say('edits');
  }
  async undo() {
    const e = this.edits.at(-1); if (!e || this.saving) return; this.dropDraft(); const put = (model, [v, n]) => model.voices[v].bars[n - 1].rawAbc;
    if (!await this.save('POST /api/score/edit-bars', { file: this.run.file, edits: e.places.map((p) => ({ voiceId: e.model.voices[p[0]].id, barNum: p[1], newBarAbc: put(e.model, p), was: put(this.model, p) })) })) return;
    this.edits.pop();
    this.abc = e.abc; this.model = e.model; this.versions.now = e.events; this.say('draft'); this.say('edits');
  }

  // Bars you changed by hand and have not sent yet, as they are now: { id, bar, text }
  get byHand() { const places = new Map(this.edits.slice(this.sent || 0).flatMap((e) => e.places).map((p) => [p.join(), p])); return [...places.values()].sort((a, b) => a[1] - b[1] || a[0] - b[0]).map(([v, n]) => ({ id: this.model.voices[v].id, bar: n, text: this.model.voices[v].bars[n - 1].rawAbc })); }

  // The composer has your changed bars and pinned notes, so the next question starts without them
  markSent() { this.sent = this.edits.length; this.asks = []; this.say('asks'); }

  // A trial that is not kept yet: bars, or how far a sound moves
  get unsaved() { return !!this.draft || !!this.moves?.size || this.turned.length > 0; }

  // A recording takes the place of the patch itself. now: the levels in the patch. It goes on playing at the same place in the music.
  setTape(take, now = this.levels) {
    const on = this.playing, at = this.player.on ? this.player.pos() : this.at; if (on) this.stop(); this.levels = now; this.patch ??= this.player; this.tape = take; this.player = take ? new Tape(this, take, now) : this.patch; this.say('tape'); this.say('mix'); if (on) this.play(at);
  }
  // Hear the recording as it is, or with the levels that are on the faders
  setLive(on) { this.live = on; this.mixed(); }

  // Faders you moved in the record step: [{ voice, was, trim }], as the patch counts levels. The patch itself stays between .02 and 3.5.
  get turned() { return this.levels ? this.gains.map((g, voice) => ({ voice, was: this.levels.trims[voice], trim: +Math.max(.02, Math.min(3.5, this.levels.trims[voice] * g)).toFixed(4) })).filter((c) => c.trim !== c.was) : []; }
  putBack() { this.gains = this.gains.map(() => 1); this.mixed(); }
  async keepLevels(changes = this.turned, undo = false) {
    if (!changes.length || this.saving) return; const got = await this.save('POST /api/sc3/levels', { patch: this.run.patch, changes }); if (!got) return this.say('mix');
    if (got.trims) this.levels.trims = got.trims; else for (const c of changes) this.levels.trims[c.voice] = c.trim; const kept = (this.keptLevels ??= []); undo ? kept.pop() : kept.push(changes.map((c) => ({ voice: c.voice, was: c.trim, trim: c.was }))); this.live = !!this.tape; (this.patch ?? this.player).rebase?.(this.levels.trims); this.putBack(); this.say('levels'); if (this.playing) this.player.swap?.();
  }
  undoLevels() { const last = this.keptLevels?.at(-1); if (last) return this.keepLevels(last, true); }

  // versions side by side
  addVersion(name, abc) {
    const diff = diffAbcScores(this.abc, abc), places = Object.values(diff.changedBars).filter((c) => c.status === 'modified' || c.status === 'directive_only').map((c) => [this.model.voices.findIndex((v) => v.id === c.voiceId), c.barNum]);
    const model = parseScoreModel(abc); this.versions[name] = this.rebuild(model, this.versions.now, places); (this.sides ??= {})[name] = { abc, model, diff, places }; this.say('versions'); return this.sides[name];
  }
}
const near = (l) => { const s = [...l].sort((a, b) => a - b); return s[0] + s.at(-1); }, keep = (k) => { while (k < 24) k += 12; while (k > 105) k -= 12; return k; };
const shuffle = (l) => { const s = [...l]; for (let i = s.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [s[i], s[j]] = [s[j], s[i]]; } return s; };
// Puts whole chords in another order. The place keeps its number of notes
const chords = (l, at, order) => { const places = [...new Set(at)].map((t) => at.flatMap((x, i) => x === t ? [i] : []).sort((a, b) => l[a] - l[b])), now = order(places.map((p) => p.map((i) => l[i]))), out = []; places.forEach((p, n) => p.forEach((i, j) => { const c = now[n]; out[i] = c[j % c.length] + 12 * Math.floor(j / c.length); })); return out; };
// name, word on the button, new pitches from the old ones, and whether it works on drums. null takes the note out
export const IDEAS = [
  ['flip', 'Upside down', (l) => { const sum = near(l); return l.map((k) => sum - k); }], ['back', 'Backwards', (l, at) => chords(l, at, (c) => c.reverse())], ['mix', 'Shuffle', (l, at) => chords(l, at, shuffle)],
  ['thin', 'Thin out', (l, at) => { const beats = [...new Set(at)]; return l.map((k, i) => beats.indexOf(at[i]) % 2 ? null : k); }, true],
  ['leap', 'Leap', (l) => l.map((k) => keep(k + [-12, 0, 12][Math.floor(Math.random() * 3)]))], ['wide', 'Stretch', (l) => { const mid = Math.round(near(l) / 2); return l.map((k) => keep(mid + (k - mid) * 2)); }],
];
export const hue = (i, n) => `oklch(.8 .13 ${Math.round((i * 360 / Math.max(n, 6) + 25) % 360)})`;
// The name a person reads. What stands in brackets is left out, unless two voices would then have the same name. When they are still the same, they get a number
function label(voices) { const plain = voices.map((v) => (!v.name || /^Voice \d+$/.test(v.name) ? v.id : v.name.replace(/\s*\([^)]*\)/g, '').trim() || v.name)); voices.forEach((v, i) => { v.label = plain.indexOf(plain[i]) === plain.lastIndexOf(plain[i]) ? plain[i] : v.name; }); const now = voices.map((v) => v.label); voices.forEach((v, i) => { if (now.indexOf(now[i]) !== now.lastIndexOf(now[i])) v.label = `${now[i]} ${now.slice(0, i + 1).filter((x) => x === now[i]).length}`; }); }
