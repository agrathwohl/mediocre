import { El, html, I, define, show } from '../lib/element.js';
import { call, listen, fileUrl, versions } from '../lib/server.js';
import { versionOf, STOPS } from '../lib/answers.js';
// Opens one score, or the sounds of one patch, and keeps it live. When the run stops and waits, it goes to that version by itself, unless you are in the middle of something.
define('ms-open', class extends El {
  start() {
    this.head = this.$('header'); this.news = this.$('.news'); this.main = this.$('main'); const q = new URLSearchParams(location.search); this.file = null; this.step = q.get('step') === 'sounds' ? 'sounds' : 'score'; this.first = q.get('file'); this.follow = !this.first; this.top();
    this.stopListening = listen(q.get('run'), (what, data) => {
      if (what === 'lost') this.lost = true; else if (what === 'found') this.lost = false; else if (what === 'state') { this.state = data; this.gates = data.gateStatus; this.jobs = data.jobs; } else if (what === 'gate') this.gates = data; else if (what === 'studio_event') { if (data.type === 'jobs') { this.jobs = data.jobs; this.work(); } return; } else return;
      this.top(); if (this.state) this.settle();
    });
    this.addEventListener('answered', () => { this.follow = true; }); addEventListener('beforeunload', (e) => { if (this.studio?.unsaved) e.preventDefault(); });
    this.addEventListener('open-sound', (e) => this.$('ms-bench')?.show(e.detail.id));
    this.addEventListener('change', (e) => { if (e.target.id === 'o-run') location.search = `?run=${encodeURIComponent(e.target.value)}`; if (e.target.id === 'o-file') this.go(e.target.value); });
  }
  get studio() { return this.$('ms-studio')?.studio; } get list() { return this.state ? versions(this.state, this.step) : []; } get gate() { return this.gates?.pendingGate; }
  // The path of the version the gate is about, as the server's lists write it
  get asked() { const p = versionOf(this.gate); return p && this.state && versions(this.state).find((v) => p === v.file || p.endsWith(`/${v.file}`))?.file || null; }
  settle() {
    if (this.step === 'sounds') { if (!this.file) { const l = this.list, f = l.find((v) => v.file === this.first) || l.at(-1); if (f) return this.open(f.file); } return this.tellNews(); }
    const g = this.gate, last = this.list.filter((v) => v.order >= 0 && v.order < 3e6).at(-1);
    if (!this.file || this.follow && this.asked && this.asked !== this.file && !this.studio?.draft) { const next = this.first && this.list.some((v) => v.file === this.first) ? this.first : this.asked || (g ? null : last?.file); if (next) return this.open(next); }
    this.ask(); this.tellNews();
  }
  top() {
    const s = this.state, name = (t) => (t || '').replace(/_x_/g, ' × ').replace(/_/g, ' '), groups = [...new Set(this.list.map((v) => v.movement))];
    document.title = `${this.gate ? 'Waiting for you · ' : ''}${s?.run ? name(s.run.genre) : 'Mediocre Studio'}`;
    show(this.head, html`<h1>${s?.run ? name(s.run.genre) : 'Mediocre Studio'}</h1>
      ${s ? html`<div class="join" role="radiogroup" aria-label="Step">${[['score', 'Score'], ['sounds', 'Sounds']].map(([k, w]) => html`<button class="b" role="radio" data-do="walk" data-s="${k}" data-key="o-${k}" aria-checked="${String(this.step === k)}" ${k === 'sounds' && !s.artifacts.scd.length ? 'disabled title="The run has not made a sound patch yet"' : ''}>${w}</button>`)}</div>` : ''}
      ${s && s.runs.length > 1 ? html`<label class="sr" for="o-run">Run</label><select id="o-run">${s.runs.map((r) => html`<option value="${r.id}" ${r.id === s.selectedRunId ? 'selected' : ''}>${name(r.genre)}, ${r.startedAt ? new Date(r.startedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : r.relDir}</option>`)}</select>` : ''}
      ${groups.length ? html`<label class="sr" for="o-file">Version</label><select id="o-file">${this.file ? '' : html`<option selected disabled>Choose a version</option>`}${groups.map((m) => { const own = this.list.filter((v) => v.movement === m); return html`<optgroup label="Movement ${m}${own[0].title ? `: ${own[0].title}` : ''}">${own.map((v) => html`<option value="${v.file}" ${v.file === this.file ? 'selected' : ''}>${groups.length > 1 ? `${m}. ` : ''}${v.label}</option>`)}</optgroup>`; })}</select>` : ''}
      ${!this.lost && this.gate ? html`<button class="b no" data-do="toGate" data-key="o-gate">Waiting for you</button>` : ''}<span class="tag ${this.lost ? 'bad' : ''}" ${!this.lost && this.gate ? 'hidden' : ''}>${this.lost ? 'No contact with the server' : !s ? 'Connecting' : s.isLive ? 'The run is working' : 'Nothing is running'}</span>
      ${this.file && this.step === 'sounds' ? html`<div class="row take"><span class="small soft">Take the patch</span><a class="b" href="${fileUrl(this.file)}">${I.down} SuperCollider</a></div>` : this.file ? html`<div class="row take"><span class="small soft">Take the score</span><a class="b" href="${fileUrl(this.file)}">${I.down} ABC</a><a class="b" href="/api/score/export?format=mid&file=${encodeURIComponent(this.file)}">${I.down} MIDI</a><a class="b" href="/api/score/export?format=musicxml&file=${encodeURIComponent(this.file)}">${I.down} MusicXML</a></div>` : ''}`);
  }
  tellNews() {
    const s = this.state, g = this.gate; let say = '';
    if (this.held) say = html`<p>You have a change that is not kept yet. Keep it or drop it first.</p>`;
    else if (g && this.asked && this.asked !== this.file) say = html`<p><b>The run waits for you</b> at another version: ${versions(s).find((v) => v.file === this.asked)?.label}.</p><button class="b main" data-do="toGate">Go there</button>`;
    else if (g && this.step === 'sounds') say = html`<p><b>The run waits for you.</b></p><button class="b main" data-do="toGate">Go there</button>`;
    else if (this.step === 'sounds' && this.studio?.run.behind) say = html`<p>The score was changed after this patch was made. The patch still plays the old notes until the sound step is done again.</p>`;
    else if (s && this.step === 'sounds' && !this.list.length) say = html`<p>This run has no sound patch yet. It is made after the score is finished.</p>`;
    else if (s && !this.list.length && !g) say = html`<p>There is no score in this folder yet. When a run writes one, it opens here.</p>`;
    show(this.news, say);
  }
  toGate() { const here = this.$('ms-gate'); if (here) return here.scrollIntoView({ block: 'start', behavior: 'smooth' }); if (this.studio?.unsaved) return this.hold(); this.follow = true; this.held = false; if (this.step === 'sounds') { this.step = 'score'; this.leave(); } this.settle(); }
  leave() { this.studio?.stop(); this.file = this.first = null; this.main.replaceChildren(); }
  // Goes to the other step at the same movement, and the same version when it has one
  walk(b) {
    const to = b.dataset.s; if (to === this.step) return; if (this.studio?.unsaved) return this.hold(); const was = this.list.find((v) => v.file === this.file), stem = this.file?.replace(/\.\w+$/, '');
    this.step = to; this.leave(); const l = this.list, f = l.find((v) => v.file.replace(/\.\w+$/, '') === stem) || l.findLast((v) => v.movement === was?.movement && v.order >= 0) || l.at(-1); this.follow = to === 'score' && f?.file === this.asked; f ? this.open(f.file) : (this.top(), this.settle());
  }
  hold() { this.held = true; this.top(); this.tellNews(); this.studio.addEventListener('change', (e) => { if (/draft|moves/.test(e.detail.what) && !this.studio?.unsaved && this.held) { this.held = false; this.tellNews(); } }); }
  go(file) { if (this.studio?.unsaved) return this.hold(); this.follow = file === this.asked; this.open(file); }
  open(file) {
    this.studio?.stop(); this.file = file; this.first = null; this.$$('ms-gate').forEach((x) => x.remove()); const page = document.importNode(this.$(`template[data-${this.step}]`).content, true), sounds = this.step === 'sounds'; if (sounds) page.querySelector('.desk').remove(); this.main.replaceChildren(page);
    const m = this.$('ms-studio'); m.send = call; m.setAttribute('src', `/api/studio/run?file=${encodeURIComponent(file)}&t=${Date.now()}`); m.connectedCallback(); this.top(); if (sounds) m.ready.then(() => this.sounds(m)); else this.ask(); this.tellNews();
    const q = new URLSearchParams(location.search); q.set('file', file); this.step === 'sounds' ? q.set('step', 'sounds') : q.delete('step'); history.replaceState(null, '', `?${q}`);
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
  async work() {
    const m = this.$('ms-studio'), run = m?.studio?.run, bench = this.$('ms-bench'); if (!bench?.list || !this.jobs) return; const own = this.jobs.filter((j) => j.about?.manifest === run.manifest || j.kind === 'plugin' && j.status === 'running'), key = own.filter((j) => j.status !== 'running').map((j) => j.id).join();
    bench.feed(own); if (key !== this.doneJobs) { this.doneJobs = key; const s = await this.shelf(run).catch(() => null); if (s && bench.isConnected) bench.stock(s); }
  }
  // Puts the question next to the score it is about, or alone on the page when there is no score yet
  ask() {
    const g = this.gate, now = this.$('ms-gate'); if (now?.gate?.id === g?.id && g) return; if (!g) { if (now && !now.done && !now.busy) now.remove(); return; }
    if (this.asked ? this.asked !== this.file : this.file && STOPS[g.gateType]?.words) return now?.remove();
    now?.remove(); const n = document.importNode(this.$('template[data-gate]').content, true).querySelector('ms-gate'); n.replaceChildren(Object.assign(document.createElement('script'), { type: 'application/json', textContent: JSON.stringify({ ...g, live: true, mode: this.gates.autonomyMode, pause: this.gates.pauseAtNextBoundary }) }));
    n.sendTo = call; (this.asked ? this.$('.ask') : this.main).prepend(n);
    if (!this.studio?.draft && !this.studio?.playing) scrollTo({ top: 0 });   // the question is at the top of the page
  }
});
