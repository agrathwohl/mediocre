import { El, html, I, define, markup, loadRun } from '../lib/element.js';
import { call, listen, fileUrl, versions } from '../lib/server.js';
import { versionOf, STOPS } from '../lib/answers.js';
import { Live } from '../lib/live.js';
import { pieceOf } from '../lib/piece.js';
import { progress, nowText } from '../lib/progress.js';
// News can come twice a second. Draws only what is new, so an open list does not close under your hand
const show = (node, view) => { const t = markup(view); if (node.drawn === t && node.after === node.innerHTML) return; node.innerHTML = t; node.drawn = t; node.after = node.innerHTML; };
const STEPS = [['plan', 'Piece'], ['score', 'Score']];
// Links and buttons of before: sounds and saving were pages of their own. Now they are a part of the panel beside the score
const ALONE = 4e6;
const TAB = { sounds: 'sounds', record: 'save', plugins: 'plugins', agents: 'agents' };
const FORKS = 'Two different ideas from one version. Hear both, keep one, or join them.';
// What the page can do, shown while there is nothing in it yet
const COMING = {
  score: ['The notes come here, part by part', [['Hear any bar', 'All voices, or one alone.'], ['Change any bar', 'Move notes, then hear old and new.'], ['Change the sounds', 'Every slow change is a line you can pull.'], ['Save it', 'WAV files: the mix, and one for each voice.']]],
  forks: ['Try two ideas at once', [['Say two ideas', 'Both start from the same version.'], ['Hear them side by side', 'Same place, one tap to switch.'], ['Keep one, or join them', 'Take each voice from the one you like.']]],
};
// Opens one score and keeps it live. When the run stops and waits, it goes to that version by itself, unless you are in the middle of something.
define('ms-open', class extends El {
  start() {
    this.head = this.$('header'); this.news = this.$('.news'); this.line = this.$('ms-live-line'); this.live = new Live(); this.main = this.$('main'); const q = new URLSearchParams(location.search); this.file = null; this.step = ['new', 'plan', 'forks'].includes(q.get('step')) ? q.get('step') : 'score'; this.tab = TAB[q.get('step')] || q.get('tab'); this.first = q.get('file'); this.picked = q.has('step') || !!this.first; this.follow = !this.first; this.top();
    this.stopListening = listen(q.get('run'), (what, data) => {
      if (what === 'live') { this.live.take(data); return this.breathe(); } if (what === 'wishes') { if (this.state) this.state.wishes = data; const n = this.$('ms-gate'); if (n?.gate && !n.busy && !n.done) { n.wishes = this.reviews; n.draw(); } this.tellNews(); return this.plan(); } if (what === 'pulse') { if (!this.live.now) this.live.beats.push([Date.now(), data.bytesDelta || 0]); return; }
      if (what === 'lost') this.lost = true; else if (what === 'found') this.lost = false; else if (what === 'state') { this.state = data; this.gates = data.gateStatus; this.jobs = data.jobs; } else if (what === 'gate') this.gates = data; else if (what === 'studio_event') { if (data.type === 'jobs') { this.jobs = data.jobs; this.agents(); this.work(); this.plan(); this.forks(); this.$('ms-brief')?.feed?.(this.jobs); } return; } else return;
      this.top(); if (this.state) { this.settle(); this.breathe(); } if (what === 'state') { this.newPatch(); this.learn(); }
    });
    this.addEventListener('go-to', (e) => this.jump(e.detail.step, e.detail.file, e.detail.bars, e.detail)); this.addEventListener('fix', (e) => this.fix(e.detail)); this.addEventListener('again', (e) => this.again(e.detail));
    this.addEventListener('halt', async (e) => { try { this.gates = await call('POST /api/gate/mode', { pauseAtNextBoundary: e.detail.on }); } catch (x) { this.trouble = x.message; } this.breathe(); this.tellNews(); this.trouble = null; }); this.addEventListener('answered', () => { this.follow = true; }); addEventListener('beforeunload', (e) => { if (this.studio?.unsaved || this.studio?.saver) e.preventDefault(); });
    this.addEventListener('check-again', () => this.takes()); this.addEventListener('tab', (e) => { this.tab = e.detail.tab; this.link(); if (this.tab === 'plugins') this.sounds(); if (this.tab === 'agents') this.agents(); });
    this.addEventListener('open-sound', (e) => { this.wantSound = e.detail.id; this.$('ms-bench')?.show(e.detail.id); if (e.detail.go) this.$('ms-side').turn('plugins'); });
    this.addEventListener('change', (e) => { if (e.target.id === 'o-ask') this.often(e.target.value); if (e.target.id === 'o-run') location.search = `?run=${encodeURIComponent(e.target.value)}`; if (e.target.id === 'o-file') this.go(e.target.value); });
  }
  get studio() { return this.$('ms-studio')?.studio; }
  // Every version of the score, and patches that have no score next to them
  get list() {
    const s = this.state; if (!s || ['plan', 'new'].includes(this.step)) return []; const l = versions(s, 'score'); if (this.step === 'forks') return l.filter((v) => this.node(v.file)); const stem = (f) => f.replace(/\.\w+$/, ''), has = new Set(l.map((v) => stem(v.file)));
    return [...l, ...versions(s, 'sounds').filter((v) => !has.has(stem(v.file))).map((v) => ({ ...v, order: ALONE, label: `${v.label}, sounds only` }))].sort((a, b) => a.movement - b.movement || a.order - b.order);
  }
  // The version to show when nobody asked for a special one: the newest that is no fork
  newest(l = this.list) { return l.findLast((v) => v.order >= 0 && v.order < 3e6) || l.findLast((v) => v.order < 3e6) || l.at(-1); }
  same(file) { const stem = (f) => f?.replace(/\.\w+$/, ''), l = this.list; return l.find((v) => v.file === file) || l.find((v) => stem(v.file) === stem(file)); }
  node(file) { return this.state.tree?.nodes.find((n) => n.files?.abc === file); } get gate() { return this.gates?.pendingGate; }
  // A question that needs no page of its own: go on, or stop. Before the notes are written you change the parts in the piece itself
  get quick() { const g = this.gate; return g && this.state?.wishes && ['blueprint', 'segment', 'sc3_mix'].includes(g.gateType) ? STOPS[g.gateType] : null; }
  // The run can make the patch long before it is finished. What plays with standard sounds, or with an older patch, changes over by itself
  newPatch() {
    const move = (f) => +(/_mvt(\d+)-/.exec(f)?.[1] || 1), now = {}, was = this.scds; for (const f of this.state.artifacts.scd || []) (now[move(f.name)] ??= []).push(`${f.relPath}:${f.mtimeMs}`); this.scds = Object.fromEntries(Object.entries(now).map(([m, l]) => [m, l.sort().join()])); if (!was) return;
    const pieces = Object.values(this.$('ms-piece')?.runs || {}).map((x) => x.studio).filter((s) => s?.playing);
    for (const s of [this.studio, ...pieces]) if (s && !s.saver && String(s.source).endsWith('.abc') && this.scds[move(s.source)] !== was[move(s.source)]) (s.patch ?? s.player).fresh?.();
  }
  // The steps of all agents. The state only says that something changed (`flow`), so this is asked for once each time
  async learn() {
    const s = this.state, key = `${s?.selectedRunId}:${s?.flow}`; if (!s?.flow || this.flowKey === key || this.learning) return; this.learning = true; const got = await call(`GET /api/flow?run=${encodeURIComponent(s.selectedRunId)}`).catch(() => null); this.learning = false;
    if (got) { this.flow = got; this.flowKey = key; this.agents(); this.plan(); this.work(); } if (this.state.flow !== s.flow) { clearTimeout(this.relearn); this.relearn = setTimeout(() => this.learn(), 1000); }
  }
  agents() { const n = this.$('ms-flow'), side = n?.closest('ms-side'); if (!n || !this.flow || side && this.tab !== 'agents') return; n.feed?.({ flow: this.flow, live: this.live, jobs: this.jobs, call, run: this.state.selectedRunId, ...(side && { only: +(/_mvt(\d+)-/.exec(this.file || '')?.[1] || 1), file: this.file }) }); }
  // What an agent found wrong goes to the run while it still works on that movement. When it is finished, the composer writes another version that mends it
  async fix({ text, file, movement, done }) {
    const l = versions(this.state), over = l.some((x) => x.movement === movement && x.order >= 2e6 && x.order < 3e6), node = this.node(this.same(file)?.file || file);
    try {
      if (this.state.wishes && this.state.isLive && !over) { await call('POST /api/wishes', { to: 'review', movement, text }); return done('Asked. The orchestrator gets it before its next round.'); }
      if (!node) return done('This version cannot be changed here.'); if (this.studio?.unsaved) return this.hold(); await call('POST /api/forks', { run: this.state.selectedRunId, parent: node.id, idea: text }); this.jump('forks', node.files.abc);
    } catch (e) { done(e.message); }
  }
  // What is being done at this second, on every page
  breathe() {
    const s = this.state; if (!s) return; this.agents(); const now = this.live.now; let old = null; if (!now && s.isLive) { const p = progress({ ...s, gateStatus: this.gates }, this.jobs, this.flow), at = [...(s.steps || []).map((x) => Date.parse(x.at)), ...['partials', 'iterations', 'abc'].flatMap((k) => (s.artifacts[k] || []).map((f) => f.mtimeMs || 0)), Date.parse(s.run?.startedAt) || 0]; old = { text: s.activeCall?.displayLabel || p.now || nowText(p), says: s.runHere && s.wishes ? 'Getting ready' : 'This run began with the older program, so its words come only when a step ends', since: Math.max(...at) }; }
    this.line.feed?.(this.live, s, { gate: !!this.gate || this.lost, big: this.step === 'plan', halt: s.runHere && this.gates ? !!this.gates.pauseAtNextBoundary : null, old, voices: (t) => { const m = pieceOf(s, this.live)[(t.movement || 1) - 1], p = m?.parts[t.part - 1]; return p && { bars: p.bars, voices: m.voices }; } }); this.$('ms-piece')?.heard?.();
  }
  // The path of the version the gate is about, as the server's lists write it
  get asked() { const p = versionOf(this.gate); return p && this.state && versions(this.state).find((v) => p === v.file || p.endsWith(`/${v.file}`))?.file || null; }
  settle() {
    this.often(); if (!this.picked && this.state) { this.picked = true; this.step = this.asked && !this.quick ? 'score' : this.state.runHere === false && !this.state.runs.length ? 'new' : !this.state.isLive && versions(this.state, 'score').some((v) => v.order >= 0) ? 'score' : 'plan'; this.top(); }
    if (this.step === 'new') { this.brief(); return this.tellNews(); }
    if (this.step === 'plan') { this.plan(); this.ask(); return this.tellNews(); }
    if (this.empty) { this.coming(); return this.tellNews(); } if (this.$('.coming')) this.main.replaceChildren();
    if (this.step === 'forks') { this.forks(); return this.tellNews(); }
    const g = this.gate; if (this.first) this.first = this.same(this.first)?.file || null;
    if (!this.file || this.follow && this.asked && this.asked !== this.file && !this.studio?.draft) { const next = this.first && this.list.some((v) => v.file === this.first) ? this.first : this.asked || (g ? null : this.newest()?.file); if (next) return this.open(next); }
    if (this.studio && this.file) this.wishing(this.studio, this.file); this.ask(); this.grown(); this.tellNews();
  }
  get empty() { return !this.list.length; }
  coming() {
    const [title, l] = COMING[this.step], s = this.state, say = s.wishes && s.isLive, sound = this.tab === 'sounds' && s.willSound; show(this.main, html`<section class="coming"><div><h2 class="title">${title}</h2><p class="soft">${{ score: 'The first notes are not written yet.', forks: s.runHere === undefined ? 'This needs a run that is started with the newer program.' : 'This opens when the first draft of a movement is finished.' }[this.step]}</p></div><ol>${l.map(([a, b], i) => html`<li><b class="num">${i + 1}</b><h3 class="sub">${a}</h3><p class="soft">${b}</p></li>`)}</ol>${say ? html`<div class="row"><button class="b main" data-do="steer" data-sound="${sound ? 1 : ''}" data-key="o-steer">${sound ? 'Say now how it should sound' : 'Change what comes next'}</button></div>` : ''}</section>`);
  }
  steer(b) { this.aimSound = !!b.dataset.sound; this.jump('plan'); if (this.aimSound) this.$('ms-piece')?.pick({ dataset: { sound: 1 } }); }
  // The score that is open grows while the run writes it. Each new part comes in by itself, and you keep your place, your marks and what you hear
  stamp(file) { const f = ['abc', 'partials', 'iterations', 'branches'].flatMap((k) => this.state.artifacts[k] || []).find((x) => x.relPath === file); return f ? `${f.size}:${f.mtimeMs || ''}` : null; }
  grown() {
    if (this.step !== 'score' || !this.file || !this.studio || this.loading) return; const l = this.list, me = l.find((v) => v.file === this.file), old = this.known; this.known = new Set(l.map((v) => v.file));
    const fresh = old && l.findLast((v) => !old.has(v.file) && v.order !== ALONE && v.file !== this.file && v.file !== this.asked); if (fresh) this.other = fresh.file;
    const next = (!me || me.order < 0) && l.findLast((v) => v.movement === (me?.movement ?? this.movement) && v.order >= 0 && v.order < 3e6); if (me) this.movement = me.movement;   // the parts become the first draft, in a file of its own
    if (next) return this.renew(next.file); if (this.stamp(this.file) && this.stamp(this.file) !== this.shown) this.renew(this.file);
  }
  async renew(file) {
    const s = this.studio, typing = this.main.contains(document.activeElement) && document.activeElement.matches('textarea, input:not([type=range], [type=checkbox], [type=radio])'), later = () => { clearTimeout(this.soon); this.soon = setTimeout(() => this.grown(), 1500); };
    if (s.unsaved || s.saving || s.saver || typing) return later(); this.loading = true; const stamp = this.stamp(file), src = `/api/studio/run?file=${encodeURIComponent(file)}&t=${Date.now()}`, run = await loadRun(src).catch(() => null); this.loading = false; if (!run) return later();   // it was read in the middle of being written
    if (this.studio !== s) return; if (s.unsaved || s.saving || s.saver) return later(); const bare = (t) => (t || '').replace(/\s+/g, ''); if (file === this.file && bare(run.abc) === bare(s.abc)) { this.shown = stamp; return; }   // your own change
    const was = { sel: s.sel, at: s.playing ? s.player.pos() : s.at, on: s.playing, to: s.player.b, whole: s.run.duration, bars: s.nBars, y: scrollY }, ids = s.run.voices.map((v) => v.id), move = (list) => [...list].map((i) => run.voices.findIndex((v) => v.id === ids[i])).filter((i) => i >= 0);
    const same = file === this.file;
    this.open(file, src); this.shown = stamp; const m = this.$('ms-studio'), n = await m.ready; if (m !== this.$('ms-studio')) return;
    n.solo = new Set(move(s.solo)); n.mute = new Set(move(s.mute)); n.gains = run.voices.map((v) => s.gains[ids.indexOf(v.id)] ?? 1); n.faint = s.faint; n.loop = s.loop && !was.sel.none; n.at = Math.min(was.at, n.run.duration); if (s.asks?.length) n.asks = s.asks; if (!was.sel.none) n.select(was.sel.from, was.sel.to, was.sel.voices && move(was.sel.voices)); n.mixed();
    if (was.on) n.loop ? n.playSelection() : n.play(n.at, was.to < was.whole - .1 ? was.to : n.run.duration); else n.dispatchEvent(new Event('tick')); requestAnimationFrame(() => scrollTo(0, was.y));
    const lost = same ? [...new Set(s.edits.flatMap((e) => e.places).filter(([v, b]) => bare(s.bar(v, b, s.model)?.rawAbc) !== bare(n.bar(run.voices.findIndex((x) => x.id === ids[v]), b)?.rawAbc)).map(([v, b]) => `${ids[v]} bar ${b}`))] : [];
    this.over = lost.length ? lost.join(', ') : null; if (n.nBars > was.bars) this.added = [was.bars + 1, n.nBars]; this.tellNews();
  }
  hearNew() { const [a, b] = this.added; this.added = null; this.studio.select(a, b, null); this.studio.playSelection(); this.tellNews(); } openOther() { const f = this.other; this.other = null; this.go(f); } fine() { this.added = this.other = this.over = null; this.tellNews(); }
  top() {
    const s = this.state, name = (t) => (t || '').replace(/_x_/g, ' × ').replace(/_/g, ' '), groups = [...new Set(this.list.map((v) => v.movement))];
    document.title = `${this.gate ? 'Waiting for you · ' : ''}${s?.run ? name(s.run.genre) : 'Mediocre Studio'}`;
    const can = s && s.runHere !== false && (s.isLive || (s.runHere === undefined && s.run?.status === 'in_progress')) && !this.lost, own = this.file?.endsWith('.abc') && this.step === 'score', two = this.step === 'forks', get = (f) => `/api/score/export?format=${f}&file=${encodeURIComponent(this.file)}`;
    const me = this.list.find((v) => v.file === this.file), score = ['score', 'forks'].includes(this.step) && groups.length, runs = s && s.runs.length > 1, versionsOf = groups.map((m) => { const l = this.list.filter((v) => v.movement === m); return html`<optgroup label="Movement ${m}${l[0].title ? `: ${l[0].title}` : ''}">${l.map((v) => html`<option value="${v.file}" ${v.file === this.file ? 'selected' : ''}>${groups.length > 1 ? `Movement ${m}: ` : ''}${v.label}</option>`)}</optgroup>`; });
    const song = this.step === 'score' && this.file && this.pieceTitle, title = this.step === 'new' ? 'New piece' : s?.run ? name(s.run.genre) : 'Mediocre Studio', walk = (k, w) => html`<button class="b bare" data-do="walk" data-s="${k}" data-key="o-${k}">${w}</button>`;
    show(this.head, html`<div class="name"><h1>${song || title}</h1>${song ? html`<p class="soft">${title}</p>` : ''}</div>
      <div class="row end">${!this.lost && this.gate && !this.quick ? html`<button class="b no" data-do="toGate" data-key="o-gate">Waiting for you</button>` : this.lost || !s || !s.isLive && ['failed', 'crashed', 'error'].includes(s.run?.status) ? html`<span class="tag ${this.lost ? 'bad' : ''}">${this.lost ? 'No contact with the server' : !s ? 'Connecting' : 'The run ended early'}</span>` : ''}
      ${this.step === 'new' && s?.runs.length || this.step === 'plan' ? walk('score', 'Open the score') : two ? walk('score', 'Back to the score') : s?.isLive ? walk('plan', 'See it being written') : ''}
      ${s ? html`<button class="b bare menu" popovertarget="o-menu" data-key="o-menu" aria-label="Menu"><i></i><i></i></button><div id="o-menu" popover>
        ${score ? html`<label for="o-file">Version</label><select id="o-file">${this.file ? '' : html`<option selected disabled>Choose a version</option>`}${versionsOf}</select>` : ''}
        ${runs ? html`<label for="o-run">Piece</label><select id="o-run">${s.runs.map((r) => html`<option value="${r.id}" ${r.id === s.selectedRunId ? 'selected' : ''}>${name(r.genre)}, ${r.startedAt ? new Date(r.startedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : r.relDir}</option>`)}</select>` : ''}
        ${can ? html`<label for="o-ask">Stop and ask me</label><select id="o-ask" data-key="o-ask">${[['autopilot', 'never'], ['copilot', 'at the big steps'], ['step', 'at every step']].map(([k, w]) => html`<option value="${k}" ${(this.sureNever ? 'autopilot' : this.gates?.autonomyMode) === k ? 'selected' : ''}>${w}</option>`)}</select>` : ''}
        ${own && this.node(this.file) ? walk('forks', 'Try another version') : ''}${this.step === 'score' ? walk('plan', 'How it was planned') : ''}${s.runHere === false && this.step !== 'new' ? walk('new', 'New piece') : ''}
        ${own ? html`<p class="get">Download <a href="${fileUrl(this.file)}">ABC</a> <a href="${get('mid')}">MIDI</a> <a href="${get('musicxml')}">MusicXML</a></p>` : ''}</div>` : ''}</div>`);
  }
  // What the run plans and does. It stays open while you read, also when the first notes arrive
  plan() {
    if (this.step !== 'plan' || !this.state) return; if (!this.$('ms-dossier')) { this.main.append(document.importNode(this.$('template[data-plan]').content, true)); const q = new URLSearchParams(location.search); q.set('step', 'plan'); q.delete('file'); history.replaceState(null, '', `?${q}`); }
    const s = { ...this.state, gateStatus: this.gates }; this.$('ms-piece').call = call; this.$('ms-piece').feed(s, this.live, this.gate); this.$('ms-run-line').follow(progress(s, this.jobs, this.flow)); this.agents(); this.$('ms-dossier').feed(s); this.$('.deep').hidden = !this.$('ms-dossier .tab:not(:disabled)');
  }
  jump(step, file, bars, { hear, voices } = {}) {
    if (this.studio?.unsaved) return this.hold(); if (step === 'score' || TAB[step]) { this.tab = TAB[step] || null; step = 'score'; } this.step = step; this.leave(); this.picked = true; const f = this.same(file) || this.newest(); this.follow = step === 'score' && f?.file === this.asked; if (step === 'forks') { this.from = f; this.top(); return this.settle(); }
    if (!f || step === 'plan') { this.top(); return this.settle(); } this.open(f.file); if (bars) this.$('ms-studio').ready.then((s) => { const v = (voices || []).map((id) => s.run.voices.findIndex((x) => x.id === id)).filter((i) => i >= 0); s.select(Math.min(bars[0], s.nBars), Math.min(bars[1], s.nBars), v.length ? v : null); if (hear) s.playSelection(); });
  }
  // Starts the sound step again. The files it replaces are copied first by the server
  async again({ abc }) { try { await call('POST /api/jobs/sc3', { abcRelPath: abc }); } catch (e) { show(this.news, html`<p>${e.message}</p>`); } }
  // The form for a new piece. Only in a Studio that is not itself the page of a run
  async brief() {
    if (this.$('ms-brief') || this.asking) return; this.asking = true; const base = await call('GET /api/brief').catch((e) => ({ trouble: e.message })); this.asking = false; if (this.step !== 'new' || this.$('ms-brief')) return; if (base.trouble) return show(this.news, html`<p>${base.trouble}</p>`);
    const page = document.importNode(this.$('template[data-new]').content, true), n = page.querySelector('ms-brief'), data = document.createElement('script'); data.type = 'application/json'; data.textContent = JSON.stringify({ abc2midi: base.abc2midi, out: base.out, settings: base.settings }); n.replaceChildren(data); n.call = call; n.jobs = this.jobs; this.main.replaceChildren(page); const q = new URLSearchParams(location.search); q.set('step', 'new'); q.delete('file'); history.replaceState(null, '', `?${q}`);
  }
  // Two ideas from the version that is chosen at the top. Opens again when a fork is done, joined or let go; other news only changes the words
  async forks() {
    if (this.step !== 'forks' || !this.state) return; const l = this.list, at = this.from = l.find((v) => v.file === (this.from?.file || this.first)) || l.findLast((v) => v.order < 3e6) || l.at(-1); if (!at) { this.main.replaceChildren(); return; }
    const me = this.node(at.file), jobs = (this.jobs || []).filter((j) => j.kind === 'fork'), kids = this.state.tree.nodes.filter((n) => n.isFork && n.parentId === me.id && n.files?.abc).slice(0, 2).map((n) => { const w = n.work, on = jobs.some((j) => j.about.node === n.id && (j.status === 'running' || w?.state === 'working')); return { id: n.id, file: n.files.abc, name: n.label, idea: n.directive === n.label || !w ? '' : n.directive, busy: on, failed: on || !w || w.state === 'done' ? null : w.state === 'working' ? 'The Studio was closed while it was being written.' : w.state === 'same' ? 'The composer changed nothing. If something went wrong, the terminal says what.' : `${w.why}.`.replace(/\.\.$/, '.') }; });
    const ok = kids.filter((k) => !k.busy && !k.failed), [file, before] = ok.length === 2 ? [ok[1].file, ok[0].file] : ok.length ? [ok[0].file, at.file] : [at.file, null], key = [me.id, file, before, this.stamp(file), before && this.stamp(before)].join(), words = JSON.stringify(kids);
    if (key === this.forkKey && this.$('ms-takes')) { if (words !== this.forkWords) { this.forkWords = words; this.$('ms-takes').feed?.(kids); } return; }
    const src = `/api/studio/run?file=${encodeURIComponent(file)}${before ? `&before=${encodeURIComponent(before)}` : ''}&t=${Date.now()}`, turn = this.forkTurn = {}, run = await loadRun(src).catch((e) => ({ trouble: e.message })); if (turn !== this.forkTurn || this.step !== 'forks') return; if (run.trouble) return show(this.news, html`<p>${run.trouble}</p>`);
    this.forkKey = key; this.forkWords = words; this.studio?.stop(); const y = scrollY, page = document.importNode(this.$('template[data-forks]').content, true), data = document.createElement('script'); data.type = 'application/json'; data.textContent = JSON.stringify({ run: this.state.selectedRunId, parent: me.id, from: at.label, kids, typed: this.$('#k-idea')?.value || '' }); page.querySelector('ms-takes').replaceChildren(data); this.main.replaceChildren(page); const m = this.$('ms-studio'); m.send = call; m.setAttribute('src', src); m.connectedCallback(); this.file = at.file; this.first = null; this.top(); requestAnimationFrame(() => scrollTo(0, y));
    const q = new URLSearchParams(location.search); q.set('file', at.file); q.set('step', 'forks'); history.replaceState(null, '', `?${q}`);
  }
  // How often the run stops and asks. It counts from this moment on, at any time of the run
  async often(mode) {
    const g = this.gates; if (!mode) { const n = this.$('ms-gate'); if (n && g && !n.busy && (n.mode !== g.autonomyMode || !!n.pause !== !!g.pauseAtNextBoundary) && n.begun && !n.contains(document.activeElement)) { n.mode = g.autonomyMode; n.pause = g.pauseAtNextBoundary; n.draw?.(); } return; }
    if (mode === 'autopilot' && this.gate && !this.sureNever) { this.sureNever = true; this.top(); return this.tellNews(); }
    this.sureNever = false; try { this.gates = await call('POST /api/gate/mode', { autonomyMode: mode, ...(mode === 'autopilot' && { pauseAtNextBoundary: false }) }); this.often(); } catch (e) { this.trouble = e.message; } this.top(); this.tellNews(); this.trouble = null;
  }
  goOn() { this.often('autopilot'); } stay() { this.sureNever = false; this.top(); this.tellNews(); }
  tellNews() {
    const s = this.state, g = this.gate; let say = '';
    if (this.sureNever) say = html`<p><b>Never ask</b> also says yes to the question that is open now. The run then goes on alone to the end.</p><button class="b main" data-do="goOn">Say yes and go on alone</button><button class="b" data-do="stay">Keep asking me</button>`;
    else if (this.trouble) say = html`<p>${this.trouble}</p>`;
    else if (this.held) say = html`<p>You have a change that is not kept yet. Keep it or drop it first.</p>`;
    else if (this.quick) { const q = this.quick, w = (s.wishes || []).filter((x) => !x.used).length; say = this.sureQuit ? html`<p>${q.quit[3]}</p><button class="b no" data-do="quickly" data-a="quit">${q.quit[0]}</button><button class="b" data-do="notQuit">Not yet</button>` : html`<p><b>${q.title(g.payload || {})}.</b> ${g.gateType === 'sc3_mix' ? '' : `Change any part that is not written yet, then go on.${w ? ` ${w} ${w === 1 ? 'wish is' : 'wishes are'} in.` : ''}`}</p><button class="b main" data-do="quickly" data-a="ok" data-key="o-ok">${g.gateType === 'blueprint' ? 'Write it' : q.ok[0]}</button>${q.quit ? html`<button class="b" data-do="quickly" data-a="quit">Stop here</button>` : ''}`; }
    else if (g && this.asked && this.asked !== this.file) say = html`<p><b>The run waits for you</b> at another version: ${versions(s).find((v) => v.file === this.asked)?.label}.</p><button class="b main" data-do="toGate">Go there</button>`;
    else if (g && (this.step === 'forks' || this.far === g.id)) say = html`<p><b>The run waits for you.</b></p><button class="b main" data-do="toGate">Go there</button>`;
    else if (this.over) say = html`<p><b>The run wrote over your change</b> in ${this.over}. Changes in a score that is still being written do not stay: make them when the movement is finished.</p><button class="b" data-do="fine">OK</button>`;
    else if (this.added && this.step === 'score') say = html`<p><b>New: ${this.added[0] === this.added[1] ? `bar ${this.added[0]}` : `bars ${this.added[0]} to ${this.added[1]}`}</b> just came in.</p><button class="b main" data-do="hearNew">Hear the new bars</button><button class="b" data-do="fine">OK</button>`;
    else if (this.other && this.step === 'score' && this.list.some((v) => v.file === this.other)) { const v = this.list.find((x) => x.file === this.other); say = html`<p><b>New version:</b> ${v.label}, movement ${v.movement}.</p><button class="b main" data-do="openOther">Open it</button><button class="b" data-do="fine">Not now</button>`; }
    show(this.news, say);
  }
  async quickly(b) { const a = b.dataset.a, q = this.quick; if (a === 'quit' && !this.sureQuit) { this.sureQuit = true; return this.tellNews(); } this.sureQuit = false; try { await call('POST /api/gate/resolve', { gateId: this.gate.id, resolution: q[a][1] }); this.gates = { ...this.gates, pendingGate: null }; } catch (e) { this.trouble = e.message; } this.top(); this.tellNews(); this.trouble = null; } notQuit() { this.sureQuit = false; this.tellNews(); }
  toGate() { this.far = null; const here = this.$('ms-gate'); if (here) { this.tellNews(); return here.scrollIntoView({ block: 'start', behavior: 'smooth' }); } if (this.studio?.unsaved) return this.hold(); this.follow = true; this.held = false; if (this.step !== 'score') { this.step = 'score'; this.leave(); } this.settle(); }
  leave() { this.forkKey = this.from = null; this.studio?.stop(); this.file = this.first = null; this.main.replaceChildren(); }
  // Goes to the other step at the same movement, and the same version when it has one
  walk(b) {
    const to = b.dataset.s; if (to === this.step) return; if (this.studio?.unsaved) return this.hold(); const was = this.list.find((v) => v.file === this.file), file = this.file;
    this.step = to; this.picked = true; this.leave(); if (to === 'plan' || to === 'new') { this.top(); return this.settle(); } const f = this.same(file) || this.newest(this.list.filter((v) => v.movement === was?.movement)) || this.newest(); this.follow = to === 'score' && f?.file === this.asked; if (to === 'forks') { this.from = f; this.top(); return this.settle(); } f ? this.open(f.file) : (this.top(), this.settle());
  }
  hold() { this.held = true; this.top(); this.tellNews(); this.studio.addEventListener('change', (e) => { if (/draft|moves|mix/.test(e.detail.what) && !this.studio?.unsaved && this.held) { this.held = false; this.tellNews(); } }); }
  go(file) { if (this.studio?.unsaved) return this.hold(); if (this.step === 'forks') { this.from = this.list.find((v) => v.file === file); return this.forks(); } this.follow = file === this.asked; this.open(file); }
  open(file, src = `/api/studio/run?file=${encodeURIComponent(file)}&t=${Date.now()}`) {
    this.studio?.stop(); this.shown = this.state && this.stamp(file); this.added = this.over = null; if (this.other === file) this.other = null; this.file = file; this.first = null; this.shelfNow = null; this.doneTakes = this.doneJobs = null; this.$$('ms-gate').forEach((x) => x.remove());
    const page = document.importNode(this.$('template[data-score]').content, true); page.querySelector('ms-side').tab = this.tab; this.main.replaceChildren(page); const m = this.$('ms-studio'); m.send = call; m.setAttribute('src', src); m.connectedCallback(); this.top(); this.ask(); this.tellNews(); this.link();
    m.ready.then((s) => { if (m !== this.$('ms-studio')) return; this.pieceTitle = s.run.title; this.top(); this.wishing(s, file); s.say('asks'); s.player.warm(); s.addEventListener('change', (e) => { if (e.detail.what === 'levels') this.takes(m); }); this.takes(m); });
  }
  // The address of the page opens the same thing again
  link() { const q = new URLSearchParams(location.search); if (this.step !== 'score' || !this.file) return; q.set('file', this.file); q.delete('step'); !this.tab ? q.delete('tab') : q.set('tab', this.tab); history.replaceState(null, '', `?${q}`); }
  // While the run works on this movement, words about some bars go straight to the composer
  wishing(s, file) { const v = versions(this.state).find((x) => x.file === file), over = !this.state.wishes || !this.state.isLive || this.gate || !v || versions(this.state).some((x) => x.movement === v.movement && x.order >= 2e6); s.noComposer = !this.state.isLive && !this.gate; const node = this.node(file); s.forkTo = node && !this.state.isLive && this.state.runHere !== undefined ? async (where, text) => { await call('POST /api/forks', { run: this.state.selectedRunId, parent: node.id, idea: `${where}: ${text}` }); if (!s.unsaved) this.jump('forks', file); } : null; s.wishTo = over ? null : (where, text) => call('POST /api/wishes', { to: 'review', movement: v.movement, text: `${where}: ${text}` }); }
  // The keys for the new sounds. Which of them can play here comes from the server, so they are put in when it has answered
  async sounds() {
    const m = this.$('ms-studio'), run = m?.studio?.run, at = this.$('ms-side [data-tab=plugins]'); if (!run?.manifest || !run.sounds?.length || !at || at.asked) return; at.asked = true;
    const shelf = this.shelfNow ??= await this.shelf(run).catch((e) => ({ trouble: e.message })); if (m !== this.$('ms-studio')) return; if (shelf.trouble) { this.shelfNow = null; at.asked = false; return show(this.news, html`<p>${shelf.trouble}</p>`); }
    const bench = document.importNode(this.$('template[data-bench]').content, true).querySelector('ms-bench');
    bench.replaceChildren(Object.assign(document.createElement('script'), { type: 'application/json', textContent: JSON.stringify({ ...shelf, open: this.wantSound || run.sounds[0].id }) })); at.replaceChildren(bench); setTimeout(() => this.work());
  }
  async shelf(run) { const list = await call(`GET /api/plugins?manifest=${encodeURIComponent(run.manifest)}`), by = (k) => Object.fromEntries(list.filter((x) => x[k]).map((x) => [x.defName, x[k]])); return { folders: by('web'), files: by('files'), silent: by('silent') }; }
  // The recordings of this piece, the levels in its patch, and the plugins that are built
  async takes(m = this.$('ms-studio')) {
    const s = m?.studio, rec = this.$('ms-recorder'), home = s?.run.patch || s?.run.file; if (!home || !rec) return; const got = await call(`GET /api/takes?patch=${encodeURIComponent(home)}`).catch((e) => ({ trouble: e.message })); if (m !== this.$('ms-studio') || !rec.isConnected || !rec.takes) return;
    if (got.trouble) return show(this.news, html`<p>${got.trouble}</p>`); if (got.levels) { if (s.levels && !s.turned.length) s.levels.trims = got.levels.trims; else s.levels ??= got.levels; s.say('levels-in'); } rec.stock(got); this.work();
    if (s.run.manifest) { this.shelfNow ??= await this.shelf(s.run).catch(() => null); if (rec.isConnected) rec.files(Object.values(this.shelfNow?.files || {}).flat()); }
  }
  // Shows the jobs of this piece, and brings in what a finished one has made
  async work() {
    const m = this.$('ms-studio'), run = m?.studio?.run, bench = this.$('ms-bench'), rec = this.$('ms-recorder'); if (!run || !this.jobs) return; const patch = run.patch || run.file?.replace(/\.abc$/, '.scd'), ended = (l) => l.filter((j) => j.status !== 'running').map((j) => j.id).join();
    if (rec?.takes) { const own = this.jobs.filter((j) => /^take/.test(j.kind) && j.about?.patch === patch), key = ended(own); rec.feed(own); if (key !== (this.doneTakes ?? key)) { this.doneTakes = key; this.takes(); } this.doneTakes = key; }
    if (bench?.list) { const own = this.jobs.filter((j) => j.about?.manifest === run.manifest || j.kind === 'plugin' && j.status === 'running'), key = ended(own); bench.feed(own); if (key !== this.doneJobs) { this.doneJobs = key; const s = await this.shelf(run).catch(() => null); if (s && bench.isConnected) { this.shelfNow = s; bench.stock(s); rec?.files?.(Object.values(s.files || {}).flat()); } } }
  }
  // What you asked for about this movement while it was written: it goes with your answer
  get reviews() { const m = +(/_mvt(\d+)-/.exec(this.asked || '')?.[1] || 1); return (this.state?.wishes || []).filter((w) => !w.used && w.to === 'review' && (w.movement ?? 1) === m); }
  // Puts the question next to the score it is about, or alone on the page when there is no score yet
  ask() {
    const g = this.quick ? null : this.gate, now = this.$('ms-gate'); if (now?.gate?.id === g?.id && g) return; if (!g) { if (now && !now.done && !now.busy) now.remove(); return; }
    if (this.asked ? this.asked !== this.file : this.file && STOPS[g.gateType]?.words) return now?.remove();
    now?.remove(); const n = document.importNode(this.$('template[data-gate]').content, true).querySelector('ms-gate'); n.replaceChildren(Object.assign(document.createElement('script'), { type: 'application/json', textContent: JSON.stringify({ ...g, live: true, mode: this.gates.autonomyMode, pause: this.gates.pauseAtNextBoundary }) }));
    n.sendTo = call; n.wishes = this.reviews; (this.asked ? this.$('.ask') : this.main).prepend(n);
    if (this.step === 'plan' && scrollY > 300) this.far = g.id;   // you are reading: the bar at the top says it
    else if (!this.studio?.draft && !this.studio?.playing) scrollTo({ top: 0 });   // the question is at the top of the page
  }
});
