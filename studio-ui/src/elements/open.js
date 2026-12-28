import { El, html, I, define, markup, loadRun } from '../lib/element.js';
import { call, listen, fileUrl, versions } from '../lib/server.js';
import { size } from './recorder.js';
import { versionOf, STOPS } from '../lib/answers.js';
import { progress, nowText } from '../lib/progress.js';
// News can come twice a second. Draws only what is new, so an open list does not close under your hand
const show = (node, view) => { const t = markup(view); if (node.drawn === t && node.after === node.innerHTML) return; node.innerHTML = t; node.drawn = t; node.after = node.innerHTML; };
// Opens one score, or the sounds of one patch, and keeps it live. When the run stops and waits, it goes to that version by itself, unless you are in the middle of something.
define('ms-open', class extends El {
  start() {
    this.head = this.$('header'); this.news = this.$('.news'); this.main = this.$('main'); const q = new URLSearchParams(location.search); this.file = null; this.step = ['new', 'plan', 'forks', 'sounds', 'record'].includes(q.get('step')) ? q.get('step') : 'score'; this.first = q.get('file'); this.picked = q.has('step') || !!this.first; this.follow = !this.first; this.top();
    this.stopListening = listen(q.get('run'), (what, data) => {
      if (what === 'lost') this.lost = true; else if (what === 'found') this.lost = false; else if (what === 'state') { this.state = data; this.gates = data.gateStatus; this.jobs = data.jobs; } else if (what === 'gate') this.gates = data; else if (what === 'studio_event') { if (data.type === 'jobs') { this.jobs = data.jobs; this.work(); this.plan(); this.forks(); this.$('ms-brief')?.feed?.(this.jobs); } return; } else return;
      this.top(); if (this.state) this.settle();
    });
    this.addEventListener('go-to', (e) => this.jump(e.detail.step, e.detail.file)); this.addEventListener('again', (e) => this.again(e.detail));
    this.addEventListener('answered', () => { this.follow = true; }); addEventListener('beforeunload', (e) => { if (this.studio?.unsaved) e.preventDefault(); });
    this.addEventListener('take', () => this.files()); this.addEventListener('check-again', () => this.takes());
    this.addEventListener('open-sound', (e) => this.$('ms-bench')?.show(e.detail.id));
    this.addEventListener('change', (e) => { if (e.target.id === 'o-ask') this.often(e.target.value); if (e.target.id === 'o-run') location.search = `?run=${encodeURIComponent(e.target.value)}`; if (e.target.id === 'o-file') this.go(e.target.value); });
  }
  get patches() { return ['sounds', 'record'].includes(this.step); }
  get studio() { return this.$('ms-studio')?.studio; } get list() { const s = this.state; if (!s || ['plan', 'new'].includes(this.step)) return []; const l = versions(s, this.step === 'forks' ? 'score' : this.step); return this.step === 'forks' ? l.filter((v) => this.node(v.file)) : l; }
  node(file) { return this.state.tree?.nodes.find((n) => n.files?.abc === file); } get gate() { return this.gates?.pendingGate; }
  // The path of the version the gate is about, as the server's lists write it
  get asked() { const p = versionOf(this.gate); return p && this.state && versions(this.state).find((v) => p === v.file || p.endsWith(`/${v.file}`))?.file || null; }
  settle() {
    this.often(); if (!this.picked && this.state) { this.picked = true; this.step = this.list.length || this.asked ? 'score' : this.state.runHere === false && !this.state.runs.length ? 'new' : 'plan'; this.top(); }
    if (this.step === 'new') { this.brief(); return this.tellNews(); }
    if (this.step === 'plan') { this.plan(); this.ask(); return this.tellNews(); }
    if (this.step === 'forks') { this.forks(); return this.tellNews(); }
    if (this.patches) { if (!this.file) { const l = this.list, f = l.find((v) => v.file === this.first) || l.at(-1); if (f) return this.open(f.file); } return this.tellNews(); }
    const g = this.gate, last = this.list.filter((v) => v.order >= 0 && v.order < 3e6).at(-1);
    if (!this.file || this.follow && this.asked && this.asked !== this.file && !this.studio?.draft) { const next = this.first && this.list.some((v) => v.file === this.first) ? this.first : this.asked || (g ? null : (last || this.list.at(-1))?.file); if (next) return this.open(next); }
    this.ask(); this.grown(); this.tellNews();
  }
  // The score that is open grows while the run writes it. Each new part comes in by itself, and you keep your place, your marks and what you hear
  stamp(file) { const f = ['abc', 'partials', 'iterations', 'branches'].flatMap((k) => this.state.artifacts[k] || []).find((x) => x.relPath === file); return f ? `${f.size}:${f.mtimeMs || ''}` : null; }
  grown() {
    if (this.step !== 'score' || !this.file || !this.studio || this.loading) return; const l = this.list, me = l.find((v) => v.file === this.file), old = this.known; this.known = new Set(l.map((v) => v.file));
    const fresh = old && l.findLast((v) => !old.has(v.file) && v.file !== this.file && v.file !== this.asked); if (fresh) this.other = fresh.file;
    const next = (!me || me.order < 0) && l.findLast((v) => v.movement === (me?.movement ?? this.movement) && v.order >= 0); if (me) this.movement = me.movement;   // the parts become the first draft, in a file of its own
    if (next) return this.renew(next.file); if (this.stamp(this.file) && this.stamp(this.file) !== this.shown) this.renew(this.file);
  }
  async renew(file) {
    const s = this.studio, typing = this.main.contains(document.activeElement) && document.activeElement.matches('textarea, input:not([type=range], [type=checkbox], [type=radio])'), later = () => { clearTimeout(this.soon); this.soon = setTimeout(() => this.grown(), 1500); };
    if (s.unsaved || s.saving || typing) return later(); this.loading = true; const stamp = this.stamp(file), src = `/api/studio/run?file=${encodeURIComponent(file)}&t=${Date.now()}`, run = await loadRun(src).catch(() => null); this.loading = false; if (!run) return later();   // it was read in the middle of being written
    if (this.studio !== s) return; if (s.unsaved || s.saving) return later(); const bare = (t) => (t || '').replace(/\s+/g, ''); if (file === this.file && bare(run.abc) === bare(s.abc)) { this.shown = stamp; return; }   // your own change
    const was = { sel: s.sel, at: s.playing ? s.player.pos() : s.at, on: s.playing, to: s.player.b, whole: s.run.duration, bars: s.nBars, y: scrollY }, ids = s.run.voices.map((v) => v.id), move = (list) => [...list].map((i) => run.voices.findIndex((v) => v.id === ids[i])).filter((i) => i >= 0);
    const same = file === this.file;
    this.open(file, src); this.shown = stamp; const m = this.$('ms-studio'), n = await m.ready; if (m !== this.$('ms-studio')) return;
    n.solo = new Set(move(s.solo)); n.mute = new Set(move(s.mute)); n.gains = run.voices.map((v) => s.gains[ids.indexOf(v.id)] ?? 1); n.faint = s.faint; n.loop = s.loop; n.at = Math.min(was.at, n.run.duration); if (s.asks?.length) n.asks = s.asks; n.select(was.sel.from, was.sel.to, was.sel.voices && move(was.sel.voices)); n.mixed();
    if (was.on) n.loop ? n.playSelection() : n.play(n.at, was.to < was.whole - .1 ? was.to : n.run.duration); else n.dispatchEvent(new Event('tick')); requestAnimationFrame(() => scrollTo(0, was.y));
    const lost = same ? [...new Set(s.edits.flatMap((e) => e.places).filter(([v, b]) => bare(s.bar(v, b, s.model)?.rawAbc) !== bare(n.bar(run.voices.findIndex((x) => x.id === ids[v]), b)?.rawAbc)).map(([v, b]) => `${ids[v]} bar ${b}`))] : [];
    this.over = lost.length ? lost.join(', ') : null; if (n.nBars > was.bars) this.added = [was.bars + 1, n.nBars]; this.tellNews();
  }
  hearNew() { const [a, b] = this.added; this.added = null; this.studio.select(a, b, null); this.studio.playSelection(); this.tellNews(); } openOther() { const f = this.other; this.other = null; this.go(f); } fine() { this.added = this.other = this.over = null; this.tellNews(); }
  top() {
    const s = this.state, name = (t) => (t || '').replace(/_x_/g, ' × ').replace(/_/g, ' '), groups = [...new Set(this.list.map((v) => v.movement))];
    document.title = `${this.gate ? 'Waiting for you · ' : ''}${s?.run ? name(s.run.genre) : 'Mediocre Studio'}`;
    show(this.head, html`<h1>${this.step === 'new' ? 'New piece' : s?.run ? name(s.run.genre) : 'Mediocre Studio'}</h1>
      ${s?.runHere === false ? html`<button class="b" data-do="walk" data-s="new" data-key="o-new" aria-pressed="${String(this.step === 'new')}">New piece</button>` : ''}
      ${s ? html`<div class="join" role="radiogroup" aria-label="Step">${[['plan', 'Plan'], ['score', 'Score'], ['forks', 'Forks'], ['sounds', 'Sounds'], ['record', 'Record and mix']].map(([k, w]) => html`<button class="b" role="radio" data-do="walk" data-s="${k}" data-key="o-${k}" aria-checked="${String(this.step === k)}" ${k === 'plan' ? '' : k === 'forks' ? s.runHere === undefined ? 'disabled title="Forks need the newer Studio server. It starts with your next run"' : !versions(s).some((v) => this.node(v.file)) ? 'disabled title="A fork starts from a finished draft"' : '' : k === 'score' ? !versions(s).length ? 'disabled title="No notes are written yet"' : '' : !s.artifacts.scd.length ? 'disabled title="The run has not made a sound patch yet"' : ''}>${w}</button>`)}</div>` : ''}
      ${s && s.runs.length > 1 ? html`<label class="sr" for="o-run">Run</label><select id="o-run">${s.runs.map((r) => html`<option value="${r.id}" ${r.id === s.selectedRunId ? 'selected' : ''}>${name(r.genre)}, ${r.startedAt ? new Date(r.startedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : r.relDir}</option>`)}</select>` : ''}
      ${groups.length ? html`<label class="sr" for="o-file">Version</label><select id="o-file">${this.file ? '' : html`<option selected disabled>Choose a version</option>`}${groups.map((m) => { const own = this.list.filter((v) => v.movement === m); return html`<optgroup label="Movement ${m}${own[0].title ? `: ${own[0].title}` : ''}">${own.map((v) => html`<option value="${v.file}" ${v.file === this.file ? 'selected' : ''}>${groups.length > 1 ? `${m}. ` : ''}${v.label}</option>`)}</optgroup>`; })}</select>` : ''}
      ${s && s.runHere !== false && (s.isLive || (s.runHere === undefined && s.run?.status === 'in_progress')) && !this.lost ? html`<label class="ask-me" for="o-ask">Ask me <select id="o-ask" data-key="o-ask">${[['autopilot', 'never'], ['copilot', 'at the big steps'], ['step', 'at every step']].map(([k, w]) => html`<option value="${k}" ${(this.sureNever ? 'autopilot' : this.gates?.autonomyMode) === k ? 'selected' : ''}>${w}</option>`)}</select></label>` : ''}
      ${!this.lost && this.gate ? html`<button class="b no" data-do="toGate" data-key="o-gate">Waiting for you</button>` : ''}<span class="tag ${this.lost ? 'bad' : ''}" ${!this.lost && this.gate ? 'hidden' : ''}>${this.lost ? 'No contact with the server' : !s ? 'Connecting' : s.isLive ? nowText(progress({ ...s, gateStatus: this.gates }, this.jobs)) : ['failed', 'crashed', 'error'].includes(s.run?.status) ? 'The run ended early' : 'Nothing is running'}</span>
      ${this.file && ['record', 'forks', 'new'].includes(this.step) ? '' : this.file && this.step === 'sounds' ? html`<div class="row take"><span class="small soft">Take the patch</span><a class="b" href="${fileUrl(this.file)}">${I.down} SuperCollider</a></div>` : this.file ? html`<div class="row take"><span class="small soft">Take the score</span><a class="b" href="${fileUrl(this.file)}">${I.down} ABC</a><a class="b" href="/api/score/export?format=mid&file=${encodeURIComponent(this.file)}">${I.down} MIDI</a><a class="b" href="/api/score/export?format=musicxml&file=${encodeURIComponent(this.file)}">${I.down} MusicXML</a></div>` : ''}`);
  }
  // What the run plans and does. It stays open while you read, also when the first notes arrive
  plan() {
    if (this.step !== 'plan' || !this.state) return; if (!this.$('ms-dossier')) { this.main.append(document.importNode(this.$('template[data-plan]').content, true)); const q = new URLSearchParams(location.search); q.set('step', 'plan'); q.delete('file'); history.replaceState(null, '', `?${q}`); }
    const s = { ...this.state, gateStatus: this.gates }; this.$('ms-run-line').follow(progress(s, this.jobs)); this.$('ms-dossier').feed(s);
  }
  jump(step, file) { if (this.studio?.unsaved) return this.hold(); this.step = step; this.leave(); this.picked = true; this.follow = step === 'score' && file === this.asked; const f = this.list.find((v) => v.file === file) || this.list.at(-1); f ? this.open(f.file) : (this.top(), this.settle()); }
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
    this.forkKey = key; this.forkWords = words; this.studio?.stop(); const y = scrollY, page = document.importNode(this.$('template[data-forks]').content, true), data = document.createElement('script'); data.type = 'application/json'; data.textContent = JSON.stringify({ run: this.state.selectedRunId, parent: me.id, from: at.label, kids }); page.querySelector('ms-takes').replaceChildren(data); this.main.replaceChildren(page); const m = this.$('ms-studio'); m.send = call; m.setAttribute('src', src); m.connectedCallback(); this.file = at.file; this.first = null; this.top(); requestAnimationFrame(() => scrollTo(0, y));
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
    else if (g && this.asked && this.asked !== this.file) say = html`<p><b>The run waits for you</b> at another version: ${versions(s).find((v) => v.file === this.asked)?.label}.</p><button class="b main" data-do="toGate">Go there</button>`;
    else if (g && (this.patches || this.step === 'forks' || this.far === g.id)) say = html`<p><b>The run waits for you.</b></p><button class="b main" data-do="toGate">Go there</button>`;
    else if (this.patches && this.studio?.run.behind) say = html`<p>The score was changed after this patch was made. The patch still plays the old notes until the sound step is done again.</p>`;
    else if (s && this.patches && !this.list.length) say = html`<p>This run has no sound patch yet. It is made after the score is finished.</p>`;
    else if (s && this.step === 'plan' && versions(s).length && s.isLive && !this.seen) say = html`<p><b>The first notes are written.</b> You can go on reading, or hear them.</p><button class="b main" data-do="hear">Open the score</button>`;
    else if (this.over) say = html`<p><b>The run wrote over your change</b> in ${this.over}. Changes in a score that is still being written do not stay: make them when the movement is finished.</p><button class="b" data-do="fine">OK</button>`;
    else if (this.added && this.step === 'score') say = html`<p><b>New: ${this.added[0] === this.added[1] ? `bar ${this.added[0]}` : `bars ${this.added[0]} to ${this.added[1]}`}</b> just came in.</p><button class="b main" data-do="hearNew">Hear the new bars</button><button class="b" data-do="fine">OK</button>`;
    else if (this.other && this.step === 'score' && this.list.some((v) => v.file === this.other)) { const v = this.list.find((x) => x.file === this.other); say = html`<p><b>New version:</b> ${v.label}, movement ${v.movement}.</p><button class="b main" data-do="openOther">Open it</button><button class="b" data-do="fine">Not now</button>`; }
    show(this.news, say);
  }
  hear() { this.seen = true; this.jump('score'); }
  toGate() { this.far = null; const here = this.$('ms-gate'); if (here) { this.tellNews(); return here.scrollIntoView({ block: 'start', behavior: 'smooth' }); } if (this.studio?.unsaved) return this.hold(); this.follow = true; this.held = false; if (this.step !== 'score') { this.step = 'score'; this.leave(); } this.settle(); }
  leave() { this.forkKey = this.from = null; this.studio?.stop(); this.file = this.first = null; this.main.replaceChildren(); }
  // Goes to the other step at the same movement, and the same version when it has one
  walk(b) {
    const to = b.dataset.s; if (to === this.step) return; if (this.studio?.unsaved) return this.hold(); const was = this.list.find((v) => v.file === this.file), stem = this.file?.replace(/\.\w+$/, '');
    this.step = to; this.picked = true; this.leave(); if (to === 'plan' || to === 'new') { this.top(); return this.settle(); } const l = this.list, f = l.find((v) => v.file.replace(/\.\w+$/, '') === stem) || l.findLast((v) => v.movement === was?.movement && v.order >= 0) || l.at(-1); this.follow = to === 'score' && f?.file === this.asked; if (to === 'forks') { this.from = f; this.top(); return this.settle(); } f ? this.open(f.file) : (this.top(), this.settle());
  }
  hold() { this.held = true; this.top(); this.tellNews(); this.studio.addEventListener('change', (e) => { if (/draft|moves|mix/.test(e.detail.what) && !this.studio?.unsaved && this.held) { this.held = false; this.tellNews(); } }); }
  go(file) { if (this.studio?.unsaved) return this.hold(); if (this.step === 'forks') { this.from = this.list.find((v) => v.file === file); return this.forks(); } this.follow = file === this.asked; this.open(file); }
  open(file, src = `/api/studio/run?file=${encodeURIComponent(file)}&t=${Date.now()}`) {
    this.studio?.stop(); this.shown = this.state && this.stamp(file); this.added = this.over = null; if (this.other === file) this.other = null; this.file = file; this.first = null; this.shelfNow = null; this.doneTakes = null; this.$$('ms-gate').forEach((x) => x.remove()); const page = document.importNode(this.$(`template[data-${this.step}]`).content, true), sounds = this.step === 'sounds'; if (sounds) page.querySelector('.desk').remove(); this.main.replaceChildren(page);
    const m = this.$('ms-studio'); m.send = call; m.setAttribute('src', src); m.connectedCallback(); this.top(); if (sounds) m.ready.then(() => this.sounds(m)); else if (this.patches) m.ready.then(() => { m.studio.addEventListener('change', (e) => { if (e.detail.what === 'levels') this.takes(m); }); this.takes(m); }); else this.ask(); this.tellNews();
    const q = new URLSearchParams(location.search); q.set('file', file); this.patches ? q.set('step', this.step) : q.delete('step'); history.replaceState(null, '', `?${q}`);
  }
  // The sounds of a patch: which of them can play here already comes from the server, so the parts are put in when it has answered
  async sounds(m) {
    const { run } = m.studio; this.tellNews(); if (!run.manifest || !run.sounds?.length) return m.insertAdjacentHTML('afterbegin', '<div class="none"><h2 class="title">No new sounds in this patch</h2><p>It plays only sampled instruments, so there is nothing to make a plugin from.</p></div>');
    const shelf = await this.shelf(run).catch((e) => ({ trouble: e.message })); if (m !== this.$('ms-studio')) return;
    if (shelf.trouble) { this.news.textContent = shelf.trouble; return; }
    const desk = document.importNode(this.$('template[data-sounds]').content, true).querySelector('.desk'); desk.querySelector('ms-bench').replaceChildren(Object.assign(document.createElement('script'), { type: 'application/json', textContent: JSON.stringify({ ...shelf, open: run.sounds[0].id }) })); m.prepend(desk); setTimeout(() => this.work());
  }
  async shelf(run) { const list = await call(`GET /api/plugins?manifest=${encodeURIComponent(run.manifest)}`), by = (k) => Object.fromEntries(list.filter((x) => x[k]).map((x) => [x.defName, x[k]])); return { folders: by('web'), files: by('files'), silent: by('silent') }; }
  // Shows the plugin jobs of this patch, and brings in what a finished one has made
  // The recordings of a patch, and what can be taken away now
  async takes(m = this.$('ms-studio')) {
    this.tellNews(); const s = m.studio, rec = this.$('ms-recorder'); if (!s.run.patch) return; await Promise.resolve();
    const got = await call(`GET /api/takes?patch=${encodeURIComponent(s.run.patch)}`).catch((e) => ({ trouble: e.message })); if (m !== this.$('ms-studio') || !rec.isConnected) return; if (got.trouble) { show(this.news, html`<p>${this.state.runHere === undefined ? 'Recording needs the newer Studio server. It starts with your next run, or with the console command.' : got.trouble}</p>`); return; }
    if (s.levels && !s.turned.length) s.levels.trims = got.levels?.trims; else s.levels ??= got.levels; this.shelfNow ??= s.run.manifest ? await this.shelf(s.run).catch(() => null) : null; rec.stock(got); this.work(); this.files();
  }
  files() {
    const s = this.studio, t = s?.tape, desk = this.$('ms-desk'), r = s?.run; if (!desk?.want) return; const q = t && `patch=${encodeURIComponent(r.patch)}&take=${encodeURIComponent(t.id)}`, n = t?.multi ? t.file.channels - 4 : 0, w = t?.file, part = t?.bars ? `Bars ${t.bars[0]} to ${t.bars[1]}` : 'Whole piece', none = t ? 'This recording does not have it' : 'Ready when you have recorded';
    const plugins = Object.values(this.shelfNow?.files || {}).flat();
    desk.stock([
      { id: 'mix', name: 'Finished mix', ready: !!t?.stereo, note: t && `${part}. Stereo WAV, 24-bit, ${size(t.sizes.stereo)}`, when: none, paths: [t?.stereo] },
      { id: 'voices', name: 'One file per voice', ready: !!n, note: n && `${n} voices and the echo as WAV, 24-bit, in one ZIP, ${size(w.frames * 3 * (n + 2))}. All start together${t.lead ? `, ${t.lead.toFixed(2)} s before the music` : ''}`, when: none, paths: [`/api/takes/voices?${q}`] },
      { id: 'multi', name: 'All channels in one file', ready: !!n, note: n && `${w.channels} channels: the mix, ${n} voices, the echo. WAV, 24-bit, ${size(t.sizes.multi)}`, when: none, paths: [t?.multi] },
      { id: 'patch', name: 'Sound patch', ready: !!r.patch, note: 'SuperCollider, as it is now', paths: [r.patch] },
      ...(t?.patch && t.same === false ? [{ id: 'old', name: 'Sound patch of this recording', ready: true, note: 'SuperCollider, as it was when you recorded', paths: [t.patch] }] : []),
      { id: 'score', name: 'Score', ready: !!r.file, note: 'ABC', when: 'The score is not next to this patch', paths: [r.file] },
      { id: 'midi', name: 'MIDI', ready: !!r.file, note: 'Notes of the score', when: 'The score is not next to this patch', paths: [`/api/score/export?format=mid&file=${encodeURIComponent(r.file)}`] },
      { id: 'plugins', name: 'Plugins', ready: plugins.length > 0, note: `${plugins.length} files, VST3 and CLAP`, when: 'Build them in the Sounds step', paths: plugins.map((f) => f.path) },
    ]);
  }
  async work() {
    const m = this.$('ms-studio'), run = m?.studio?.run, bench = this.$('ms-bench'), rec = this.$('ms-recorder'); if (rec?.takes && this.jobs) { const own = this.jobs.filter((j) => /^take/.test(j.kind) && j.about?.patch === run.patch), key = own.filter((j) => j.status !== 'running').map((j) => j.id).join(); rec.feed(own); if (key !== this.doneTakes) { this.doneTakes = key; this.takes(); } return; }
    if (!bench?.list || !this.jobs) return; const own = this.jobs.filter((j) => j.about?.manifest === run.manifest || j.kind === 'plugin' && j.status === 'running'), key = own.filter((j) => j.status !== 'running').map((j) => j.id).join();
    bench.feed(own); if (key !== this.doneJobs) { this.doneJobs = key; const s = await this.shelf(run).catch(() => null); if (s && bench.isConnected) bench.stock(s); }
  }
  // Puts the question next to the score it is about, or alone on the page when there is no score yet
  ask() {
    const g = this.gate, now = this.$('ms-gate'); if (now?.gate?.id === g?.id && g) return; if (!g) { if (now && !now.done && !now.busy) now.remove(); return; }
    if (this.asked ? this.asked !== this.file : this.file && STOPS[g.gateType]?.words) return now?.remove();
    now?.remove(); const n = document.importNode(this.$('template[data-gate]').content, true).querySelector('ms-gate'); n.replaceChildren(Object.assign(document.createElement('script'), { type: 'application/json', textContent: JSON.stringify({ ...g, live: true, mode: this.gates.autonomyMode, pause: this.gates.pauseAtNextBoundary }) }));
    n.sendTo = call; (this.asked ? this.$('.ask') : this.main).prepend(n);
    if (this.step === 'plan' && scrollY > 300) this.far = g.id;   // you are reading: the bar at the top says it
    else if (!this.studio?.draft && !this.studio?.playing) scrollTo({ top: 0 });   // the question is at the top of the page
  }
});
