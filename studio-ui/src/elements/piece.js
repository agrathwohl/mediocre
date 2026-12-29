import { El, html, I, define, show, markup, loadRun, many } from '../lib/element.js';
import { Studio } from '../lib/studio.js';
import { call } from '../lib/server.js';
import { pieceOf, writtenNow, sectionNotes, drawNotes, firstLine, aboutText } from '../lib/piece.js';
import { deal } from '../lib/ideas.js';
// The whole piece as blocks. A written part can be heard, the one that is being written fills while you look, and one that is not written yet can still be changed.
// There is always something to do while the run works: when nothing is chosen, it offers the next part that still waits.
const CHANGE = { part: 'What should happen here?', movement: 'What should this movement be?', sound: 'How should it sound?', review: 'What should be different here?' };
define('ms-piece', class extends El {
  start() {
    this.turn = {}; this.text = {}; this.runs = {}; this.kept = {}; show(this, html`<div class="rows"></div><section class="you" aria-label="What you can do now"></section>`); if (this.waiting) this.feed(...this.waiting);
    this.addEventListener('input', (e) => { if (e.target.id === 'p-own') { this.text[this.key] = e.target.value; this.$('[data-do=send]').disabled = !e.target.value.trim(); } }); this.addEventListener('keydown', (e) => { if (e.target.id === 'p-own' && e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); this.send(); } });
    this.size = new ResizeObserver(() => this.paint()); this.size.observe(this);
  }
  disconnectedCallback() { this.sound?.stop(); }
  feed(state, live, gate) {
    if (!this.turn) { this.waiting = [state, live, gate]; return; } this.s = state; this.live = live; this.gate = gate; this.moves = pieceOf(state, live); this.drift(); this.load(); this.rows(); this.panel(); this.words();
  }
  // New words only: the notes that grow and the blocks of a plan that comes in
  words() { const c = this.live?.now; if (c && ['part', 'rewrite'].includes(c.task.kind) && c.write) this.kept[`${c.task.movement || 1}/${c.task.part}`] = c; if (!this.soon) this.soon = requestAnimationFrame(() => { this.soon = null; this.paint(); }); }
  heard() { this.moves = pieceOf(this.s, this.live); this.rows(); this.drift(); this.panel(); this.words(); }

  // What is chosen: { m, p } a part, { m } a movement, { sound: true }
  get key() { const x = this.sel || {}; return x.sound ? 'sound' : x.p ? `${x.m}/${x.p}` : `${x.m}`; }
  get move() { return this.moves[(this.sel?.m || 1) - 1]; } get part() { return this.sel?.p ? this.move?.parts[this.sel.p - 1] : null; }
  sections(m) { return this.runs[m.n]?.run.sections || []; }
  stateFor(m, p) { return p.now ? 'now' : m.draft || this.sections(m)[p.n - 1] || this.count(m) >= p.n ? 'done' : 'wait'; }
  count(m) { return m.draft || m.final ? 1e3 : (this.s.artifacts.partials || []).filter((f) => new RegExp(`_mvt${m.n}-`).test(f.name) || this.moves.length === 1).at(-1)?.parts || 0; }
  stateOf() { const x = this.sel; if (!x) return null; if (x.sound) return 'sound'; const m = this.move; if (!m) return 'gone'; if (!x.p) return m.parts.length ? 'planned' : m.planning ? 'now' : 'wait'; const p = this.part; return p ? this.stateFor(m, p) : 'gone'; }
  // Goes on by itself to what can be changed now, but never while you are at it
  drift() { const live = !!this.s.isLive, over = this.wasLive && !live; this.wasLive = live; if (over && !this.$('.you :focus')) this.sel = null; if (!this.sel) return this.next(); if (!this.auto || this.text[this.key] || this.$('.you:hover, .you :focus')) return; const st = this.stateOf(), part = this.moves.some((m) => m.parts.some((p) => !p.half && this.stateFor(m, p) === 'wait')); if (st !== 'wait' && st !== 'sound' || !this.sel.p && part) this.next(); }
  // The first thing that can still be changed: not the very next part, because it starts any moment
  next() {
    const free = this.moves.flatMap((m) => m.parts.length ? m.parts.filter((p) => !p.half && this.stateFor(m, p) === 'wait').map((p) => ({ m: m.n, p: p.n })) : m.planning || m.draft || m.file ? [] : [{ m: m.n }]);
    this.auto = true; this.sel = this.s.wishes && (free[free[0]?.p && free[1]?.m === free[0].m ? 1 : 0] || (this.canSound ? { sound: true } : null)) || (() => { const m = this.s.isLive ? this.moves.findLast((x) => x.parts.length || x.file) : this.moves.find((x) => x.file) || this.moves.find((x) => x.parts.length); return m ? { m: m.n, p: m.parts.length && this.s.isLive ? 1 : undefined } : { m: 1 }; })();
  }
  get canSound() { return !!this.s.wishes && this.s.willSound && this.s.isLive; }
  wishesAt(sel = this.sel) { return (this.s.wishes || []).filter((w) => sel.sound ? w.to === 'sound' : (w.movement ?? 1) === sel.m && (sel.p ? w.to === 'part' && w.part === sel.p || w.to === 'review' && w.part === sel.p : w.to === 'movement' || w.to === 'review' && !w.part)); }

  // The latest notes of each movement, in a player of its own
  load() {
    for (const m of this.moves) { if (!m.file) continue; const f = ['abc', 'partials', 'iterations', 'branches'].flatMap((k) => this.s.artifacts[k] || []).find((x) => x.relPath === m.file), stamp = `${m.file}:${f?.size}:${f?.mtimeMs}`, was = this.runs[m.n]; if (was?.stamp === stamp || was?.loading === stamp) continue;
      const slot = this.runs[m.n] ??= { run: { sections: [] } }; slot.loading = stamp; loadRun(`/api/studio/run?file=${encodeURIComponent(m.file)}&t=${encodeURIComponent(stamp)}`).then((run) => { if (slot.loading !== stamp) return; slot.stamp = stamp; slot.loading = null; slot.run = run; slot.notes = []; if (!slot.studio?.playing) slot.studio = null; this.rows(); this.panel(); this.paint(); }, () => { slot.loading = null; }); }
  }
  studioOf(m) { const x = this.runs[m.n]; if (!x?.stamp) return null; if (!x.studio) { x.studio = new Studio(x.run, { send: call, source: m.file }); x.studio.addEventListener('tick', () => this.words()); x.studio.addEventListener('change', (e) => { if (e.detail.what === 'play') { this.rows(); this.panel(); } }); } return x.studio; }

  rows() {
    const one = (m) => {
      const st = m.final ? 'finished' : m.draft ? 'being reviewed' : m.planning ? 'being planned' : m.parts.length && !m.parts[0].half ? m.file || this.s.isLive ? `${Math.min(this.count(m), m.parts.length)} of ${m.parts.length} parts written` : 'its score is not in this folder' : this.s.isLive ? 'not planned yet' : 'not made', x = this.sel, on = (p) => x && !x.sound && x.m === m.n && x.p === p, pl = this.runs[m.n]?.studio?.playing;
      return html`<section class="mv"><div class="apart"><button class="head" data-do="pick" data-m="${m.n}" data-key="p-m${m.n}" aria-pressed="${String(on(undefined))}"><b>${this.moves.length > 1 ? `${m.n}. ` : ''}${m.title}</b> <span class="small soft">${st}</span>${this.mark(this.wishesAt({ m: m.n }))}</button>
        ${m.file ? html`<button class="b hear" data-do="hearAll" data-m="${m.n}" data-key="p-h${m.n}" aria-pressed="${String(!!pl)}">${pl ? I.stop : I.play} ${pl ? 'Stop' : m.draft ? 'Hear it' : 'Hear what is there'}</button>` : ''}</div>
        ${m.parts.length ? html`<div class="blocks">${m.parts.map((p) => { const st = this.stateFor(m, p); return html`<button class="block ${st} ${p.half ? 'half' : ''}" style="flex:${p.bars} 1 0" data-do="pick" data-m="${m.n}" data-p="${p.n}" data-key="p-${m.n}.${p.n}" aria-pressed="${String(on(p.n))}" aria-label="Part ${p.n}, ${p.name}: ${{ done: 'written', now: 'being written now', wait: 'not written yet' }[st]}"><canvas></canvas>${st === 'wait' ? html`<small aria-hidden="true">${firstLine(p.brief, 110)}</small>` : ''}<span>${p.short}</span>${this.mark(this.wishesAt({ m: m.n, p: p.n }))}</button>`; })}</div>`
        : html`<button class="blank ${m.planning ? 'now' : ''}" data-do="pick" data-m="${m.n}" tabindex="-1">${m.about.character ? this.facts(m) : m.planning ? 'The parts appear here' : 'You can say what this movement should be'}</button>`}</section>`;
    };
    this.style.setProperty('--n', this.moves.length); this.put(this.$('.rows'), html`${this.moves.map(one)}${this.canSound || (this.s.wishes || []).some((w) => w.to === 'sound') ? html`<section class="mv"><button class="blank sound" data-do="pick" data-sound="1" data-key="p-sound" aria-pressed="${String(!!this.sel?.sound)}"><b>The sound</b> <span class="small soft">chosen after the notes</span>${this.mark(this.wishesAt({ sound: true }))}</button></section>` : ''}`); this.bar();
  }
  // One play bar for the page: of the movement that plays, or else of the one you look at
  bar() {
    const at = this.closest('.plan')?.querySelector('.bar'); if (!at) return; const m = this.moves.find((x) => this.runs[x.n]?.studio?.playing) || (this.move?.file ? this.move : this.moves.find((x) => x.file)), s = m && this.studioOf(m); if (s === at.studio) return; at.studio = s; at.replaceChildren(); if (s) at.append(Object.assign(document.createElement('ms-transport'), { studio: s }));
  }
  facts(m) { const a = m.about, own = a.character.startsWith(m.title.replace(/ …$/, '')); return own ? [a.durationTarget, a.form, a.key, a.tempo].filter(Boolean).map((t) => firstLine(String(t).split(/\s*[(—;]/)[0], 60)).join(', ') || 'Not planned yet' : firstLine(aboutText(a.character), 130); }
  mark(l) { return l.length ? html`<em class="wish ${l.every((w) => w.used) ? 'has' : ''}" title="${l.every((w) => w.used) ? 'The composer has your wish' : 'Your wish waits here'}">${l.length > 1 ? l.length : ''}</em>` : ''; }
  // Only what changed is drawn again, so a button does not move away under your finger
  put(node, view) { const t = markup(view); if (node.was === t) return; node.was = t; const a = document.activeElement, id = node.contains(a) ? a.id || a.dataset.key : null, at = id && a.selectionStart; show(node, view); if (id) { const n = node.querySelector(`#${CSS.escape(id)}, [data-key="${CSS.escape(id)}"]`); n?.focus({ preventScroll: true }); if (n && at != null) try { n.setSelectionRange(at, at); } catch {} } this.words(); }

  // What you can do with the chosen thing. to: which kind of wish fits its state
  get aim() { const st = this.stateOf(), m = this.move; if (!this.s.wishes || !this.s.isLive) return null; if (st === 'sound') return this.canSound ? 'sound' : null; if (!m) return null; if (this.sel.p) return st === 'wait' ? 'part' : m.final ? null : 'review'; return m.parts.length || m.planning ? m.final ? null : 'review' : 'movement'; }
  panel() {
    const box = this.$('.you'), x = this.sel, m = this.move, p = this.part, st = this.stateOf(), to = this.aim; if (!x || !m && !x.sound) return this.put(box, html``);
    const voices = m?.voices.length ? m.voices : this.moves.find((q) => q.voices.length)?.voices || [], seed = (x.m || 0) * 7 + (x.p || 0) * 3, ideas = to ? deal(to, voices, this.turn[this.key] || 0, seed) : [], own = this.wishesAt(), pl = m && this.runs[m.n]?.studio?.playing, wait = this.s.isLive && !this.gate;
    const tag = { done: 'Written', now: x.p ? 'Being written now' : 'Being planned now', wait: x.p ? 'Not written yet' : 'Not planned yet' }[st], say = x.sound ? 'The sound is designed when the notes are finished. Say now what you want to hear.' : p ? st === 'wait' || st === 'now' ? firstLine(p.brief, 190) : '' : (m.about.character || '').startsWith(m.title.replace(/ …$/, '')) ? '' : firstLine(aboutText(m.about.character), 190), more = p && st !== 'done' && p.brief && firstLine(p.brief, 190) !== p.brief.trim();
    this.put(box, html`<div class="pad stack"><div>${this.auto && wait && to && to !== 'review' ? html`<p class="small turn">While you wait</p>` : tag ? html`<p class="small soft">${tag}</p>` : ''}<h3 class="title">${x.sound ? 'The sound' : p ? p.name : m.title}</h3>${p ? html`<p class="small soft">${[this.moves.length > 1 && `Movement ${m.n}`, `part ${p.n} of ${m.parts.length}`, many(p.bars, 'bar')].filter(Boolean).join(', ').replace(/^p/, 'P')}</p>` : ''}</div>
      ${p && st !== 'wait' ? html`<canvas class="view" aria-hidden="true"></canvas>` : ''}
      ${say ? html`<p>${this.whole === this.key ? p.brief : say}${more && this.whole !== this.key ? html` <button class="link" data-do="readAll" data-key="p-more">more</button>` : ''}</p>` : ''}
      ${p && st === 'done' && this.sections(m)[p.n - 1] ? html`<div class="row"><button class="b hear" data-do="hear" data-key="p-hear" aria-pressed="${String(!!pl)}">${pl ? I.stop : I.play} ${pl ? 'Stop' : 'Hear it'}</button><button class="b" data-do="open" data-key="p-open">Open in the score</button></div>` : ''}
      ${!p && !x.sound && m.draft ? html`<div class="row"><button class="b" data-do="open" data-key="p-open">Open the score</button>${m.final ? html`<button class="b" data-do="fork" data-key="p-fork">${I.fork} Try another version</button>` : ''}</div>` : ''}
      ${p && m.final ? html`<div class="row"><button class="b" data-do="fork" data-key="p-fork">${I.fork} Try another version</button></div>` : ''}
      ${to ? html`<div class="stack ideas"><h4 class="sub">${st === 'now' && x.p ? 'It is too late to steer this one. Ask for a change after it:' : CHANGE[to]}</h4><div class="row">${ideas.map((d, i) => html`<button class="b idea" data-do="idea" data-i="${i}" data-key="p-i${i}" title="${d.long}">${d.short}</button>`)}<button class="b bare" data-do="others" data-key="p-others" aria-label="Show other ideas">Other ideas</button></div>
        <div class="own"><textarea id="p-own" rows="1" aria-label="Your own words" placeholder="Or say it in your own words">${this.text[this.key] || ''}</textarea><button class="b main" data-do="send" data-key="p-send" ${(this.text[this.key] || '').trim() ? '' : 'disabled'}>Send</button></div></div>` : ''}
      ${this.trouble ? html`<p role="alert"><span class="tag bad">Not sent</span> ${this.trouble}</p>` : ''}
      ${own.length ? html`<ul class="wishes">${own.map((w) => html`<li><em class="wish ${w.used ? 'has' : ''}"></em><p>${w.said || w.text}<br><span class="small soft">${w.used ? 'The composer has it' : { part: 'Goes to the composer when this part starts', movement: 'Goes to the composer when this movement is planned', review: 'Goes into the next review pass', sound: 'Goes in when the sound is designed' }[w.to]}</span></p>${w.used ? '' : html`<button class="b bare" data-do="drop" data-id="${w.id}" data-key="p-d${w.id}">Take back</button>`}</li>`)}</ul>` : ''}
      ${this.also()}</div>`);
  }
  // Up to three other things that make sense at this moment
  also() {
    const l = [], x = this.sel, live = this.s.isLive; if (!live) { const a = this.s.artifacts, m = x.m, own = (a.scd || []).filter((f) => this.moves.length === 1 || new RegExp(`_mvt${m}-`).test(f.name)).at(-1); return own ? html`<div class="also"><p class="small soft">Next</p><div class="row"><button class="b" data-do="go" data-s="sounds" data-f="${own.relPath}" data-key="p-gs">Change its sounds</button><button class="b" data-do="go" data-s="record" data-f="${own.relPath}" data-key="p-gr">Save it as WAV</button></div></div>` : ''; } const play = this.moves.find((m) => m.file && (x.m !== m.n || !x.p)), later = this.s.wishes && this.moves.find((m) => !m.parts.length && !m.planning && !m.file && m.n !== x.m), wait = this.s.wishes && this.moves.flatMap((m) => m.parts.filter((p) => !p.half && this.stateFor(m, p) === 'wait').map((p) => ({ m, p }))).find(({ m, p }) => m.n !== x.m || p.n > (x.p || 0));
    if (wait) l.push(['pick', `Change “${wait.p.short}”`, `data-m="${wait.m.n}" data-p="${wait.p.n}"`]); if (play && !this.runs[play.n]?.studio?.playing) l.push(['hearAll', `Hear ${play.draft ? play.title : 'what is there'}`, `data-m="${play.n}"`]); if (later) l.push(['pick', `Change movement ${later.n}`, `data-m="${later.n}"`]); if (this.canSound && !x.sound) l.push(['pick', 'Choose the sound', 'data-sound="1"']);
    return l.length ? html`<div class="also"><p class="small soft">Or</p><div class="row">${l.slice(0, 3).map(([act, w, d]) => { const [, m, p, s] = /(?:data-m="(\d+)")?\s?(?:data-p="(\d+)")?(?:data-sound="(1)")?/.exec(d); return html`<button class="b" data-do="${act}" data-m="${m || ''}" data-p="${p || ''}" data-sound="${s || ''}" data-key="p-a${w}">${w}</button>`; })}</div></div>` : '';
  }
  paint() {
    const live = this.live?.now; for (const b of this.$$('.block')) { const m = this.moves[b.dataset.m - 1], p = m?.parts[b.dataset.p - 1]; if (p) this.fill(b.querySelector('canvas'), m, p, live); } const v = this.$('.you .view'); if (v && this.part) this.fill(v, this.move, this.part, live);
  }
  fill(c, m, p, live) {
    const slot = this.runs[m.n], q = slot?.run.sections[p.n - 1], voices = m.voices, now = p.now && live?.write && live.task.part === p.n ? live : null, kept = now || !q && this.kept[`${m.n}/${p.n}`]; let notes = [], n = voices.length, at = null;
    if (kept) { const w = writtenNow(kept, p, voices); notes = w.notes; n = Math.max(n, 1); } else if (q) { notes = slot.notes[p.n] ??= sectionNotes(slot.run, q); n = slot.run.voices.length; const s = slot.studio; if (s?.playing) { const a = slot.run.bars[q.from - 1], b = slot.run.bars[q.to]; if (s.at >= a && s.at < b) at = (s.at - a) / (b - a); } }
    const key = `${notes.length}:${at}:${c.clientWidth}:${c.clientHeight}:${p.now}:${kept?.c}`; if (c.key === key) return; c.key = key; drawNotes(c, notes, n, { at, faint: p.now === 'rewrite' && !now });
  }

  pick(b) { this.sel = b.dataset.sound ? { sound: true } : { m: +b.dataset.m, p: +b.dataset.p || undefined }; this.auto = false; this.trouble = null; this.rows(); this.panel(); if (innerWidth < 1000) this.$('.you').scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }
  others() { this.turn[this.key] = (this.turn[this.key] || 0) + 1; this.panel(); } readAll() { this.whole = this.key; this.panel(); }
  idea(b) { const x = this.sel, m = this.move, voices = m?.voices.length ? m.voices : this.moves.find((q) => q.voices.length)?.voices || []; this.wish(deal(this.aim, voices, this.turn[this.key] || 0, (x.m || 0) * 7 + (x.p || 0) * 3)[+b.dataset.i].long).then((ok) => ok && this.others()); }
  async send() { const t = (this.text[this.key] || '').trim(); if (!t) return; const key = this.key; if (await this.wish(t)) { delete this.text[key]; const n = this.$('#p-own'); if (n && this.key === key) n.value = ''; this.$('.you').was = null; this.panel(); } }
  async wish(text) { const x = this.sel, p = this.part, to = this.aim; this.trouble = null; try { await this.call('POST /api/wishes', { to, movement: x.sound ? null : x.m, part: x.p || null, text: to === 'review' && p ? `In segment ${p.n}, “${p.name}”: ${text}` : text }); return true; } catch (e) { this.trouble = e.message; this.panel(); return false; } }
  async drop(b) { this.trouble = null; try { await this.call('POST /api/wishes/drop', { id: b.dataset.id }); } catch (e) { this.trouble = e.message; this.panel(); } }
  go(b) { this.stopAll(); this.tell('go-to', { step: b.dataset.s, file: b.dataset.f }); }
  stopAll() { let on = false; for (const x of Object.values(this.runs)) if (x.studio?.playing) { x.studio.stop(); on = true; } return on; }
  hear() { if (this.stopAll()) return; const s = this.studioOf(this.move), q = this.sections(this.move)[this.sel.p - 1]; if (s && q) s.play(s.start(q.from), s.end(q.to)); }
  hearAll(b) { if (this.stopAll()) return; this.studioOf(this.moves[b.dataset.m - 1])?.play(0); }
  open() { const m = this.move, q = this.part && this.sections(m)[this.part.n - 1]; this.stopAll(); this.tell('go-to', { step: 'score', file: m.file, bars: q && [q.from, q.to] }); } fork() { this.stopAll(); this.tell('go-to', { step: 'forks', file: this.move.file }); }
});
