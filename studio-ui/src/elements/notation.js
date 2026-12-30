import { El, html, define, show } from '../lib/element.js';
import { hue } from '../lib/studio.js';
import { sliceScoreForEngraving } from '../lib/score.js';
import { readBar, rewrite } from '../lib/abc-notes.js';
import abcjs from 'abcjs';
// The marked bars as sheet music, as a piano roll, or as ABC text. All three show the same score, and a change in one shows in the others.
const NAMES = ['C', 'C♯', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'], MAX = 8;
export const noteName = (k) => { const n = Math.floor(k + .001), q = k - n > .3; return NAMES[(n % 12 + 12) % 12] + (q ? '¼↑' : '') + (Math.floor(n / 12) - 1); };
define('ms-notation', class extends El {
  start() {
    this.as = this.getAttribute('as') || 'sheet'; this.pick = null;
    show(this, html`<div class="pad apart"><h3 class="sub what" aria-live="polite"></h3><div class="join" role="radiogroup" aria-label="Show as">${[['sheet', 'Sheet music'], ['roll', 'Piano roll'], ['text', 'ABC text']].map(([k, w]) => html`<button class="b" role="radio" data-do="turn" data-as="${k}" id="${this.id || 'n'}-${k}">${w}</button>`)}</div></div><div class="page"></div><p class="pad small soft tip"></p>`);
    this.page = this.$('.page'); this.on('select', () => { this.pick = null; this.go(); }); this.on('draft edits', () => this.busy ? 0 : this.go()); this.on('mix', () => this.as === 'roll' && this.roll());
    this.studio.addEventListener('tick', () => this.follow()); this.size = new ResizeObserver(() => { const w = this.page.clientWidth; if (w && w !== this.was) { this.was = w; this.go(); } }); this.size.observe(this.page);
  }
  turn(b) { this.as = b.dataset.as; this.go(); }
  get span() { const { from, to } = this.studio.sel; return [from, Math.min(to, from + MAX - 1)]; }
  go() {
    this.hidden = !!this.studio.sel.none || !this.studio.abc; if (this.hidden) return;
    const s = this.studio, [a, b] = this.span, cut = b < s.sel.to; for (const x of this.$$('[role=radio]')) { x.setAttribute('aria-checked', x.dataset.as === this.as); }
    this.$('.what').textContent = s.words()[0].toUpperCase() + s.words().slice(1) + (cut ? `. Showing bars ${a} to ${b}` : '');
    this.page.className = 'page ' + this.as; this[this.as](a, b);
    this.$('.tip').textContent = { sheet: 'Click a bar to mark only that one. Changed bars are yellow, and the bar you hear is blue.', roll: 'Drag a note up or down to change it. Hold Alt for quarter tones. Click a note, then use the arrow keys, or Delete to take it out.', text: 'Type in a bar. The sheet music, the piano roll and what you hear all follow.' }[this.as];
  }
  get score() { return this.studio.draft?.abc || this.studio.abc; }

  // sheet music, drawn by abcjs from the same slice the server makes
  sheet(a, b) {
    const s = this.studio, ids = s.marked.map((i) => s.model.voices[i].id), most = Math.max(1, Math.min(b - a + 1, Math.floor((this.page.clientWidth - 100) / 280))), key = [this.score.length, this.score === this.last?.[0], ids, a, b, most, this.page.clientWidth].join();
    if (key !== this.key || this.page.firstChild?.className !== 'staff') {
      let per = most; for (;; per--) { this.page.innerHTML = '<div class="staff"></div>'; this.engrave(ids, a, b, per); const svg = this.page.querySelector('svg'), box = svg.getBBox(), w = Math.ceil(box.x + box.width + 8), wide = w > this.page.clientWidth - 28; if (wide && per > 1) continue; svg.setAttribute('width', w); svg.style.maxWidth = 'none'; break; }
      this.key = key; this.last = [this.score]; this.per = per; this.page.firstChild.addEventListener('click', (e) => { const c = e.target.closest('[class*=abcjs-mm]')?.getAttribute('class').match(/abcjs-mm(\d+)/); if (c) s.select(a + +c[1], a + +c[1], s.sel.voices); });
    }
    this.lit(a);
  }
  engrave(ids, a, b, per) {
      const s = this.studio, { engravingAbc } = sliceScoreForEngraving(this.score, { voices: ids, barStart: a, barEnd: b, barsPerLine: per });
      const clean = engravingAbc.replace(/"\^m\.\d+"/g, '').replace(/^T:.*\n|^C:.*\n|^Q:.*\n/gm, '').replace(/\[I:[^\]]*\]/g, '').replace(/^V:\s*(\S+).*?\bname="([^"]*)" snm="[^"]*"/gm, (_, id, n) => { const v = s.run.voices.find((x) => x.id === id)?.label || n, name = this.page.clientWidth < 600 ? '' : `${v.length > 24 ? v.replace(/\s*[(,/].*$/, '') : v}\u00a0\u00a0`; return `V:${id} name="${name}" snm="${name}"`; });
      this.tune = abcjs.renderAbc(this.page.firstChild, clean, { add_classes: true, staffwidth: Math.max(230, this.page.clientWidth - 44), scale: this.page.clientWidth < 600 ? .8 : 1, foregroundColor: '#eef1ff', paddingleft: 0, paddingright: 0, paddingtop: 6, paddingbottom: 6, format: { annotationfont: 'Inter 12', gchordfont: 'Inter 12', voicefont: 'Inter 13', measurefont: 'Inter 12', wordsfont: 'Inter 13', vocalfont: 'Inter 13' } })[0];
  }
  lit(a) { const s = this.studio, places = s.draft?.places || s.edits.flatMap((e) => e.places), vs = s.marked; for (const n of this.page.querySelectorAll('.new')) n.classList.remove('new'); for (const [v, n] of places) { const row = vs.indexOf(v); if (row >= 0) for (const e of this.page.querySelectorAll(`.abcjs-mm${n - a}.abcjs-v${row}`)) e.classList.add('new'); } }
  follow() {
    const s = this.studio, [a, b] = this.span, bar = s.playing ? s.barAt(s.at) : 0;
    if (this.as === 'sheet') { if (bar === this.nowBar) return; this.nowBar = bar; for (const n of this.page.querySelectorAll('.now')) n.classList.remove('now'); if (bar >= a && bar <= b) for (const e of this.page.querySelectorAll(`.abcjs-mm${bar - a}`)) e.classList.add('now'); }
    else if (this.as === 'roll' && this.head) { const x = (s.at - s.start(a)) / (s.end(b) - s.start(a)); this.head.style.display = s.playing && x >= 0 && x <= 1 ? 'block' : 'none'; this.head.style.left = `${46 + x * (this.w - 46)}px`; }
    else if (this.as === 'text') for (const r of this.$$('.line')) r.classList.toggle('playing', +r.dataset.n === bar);
  }

  // piano roll
  roll(a = this.span[0], b = this.span[1]) {
    const s = this.studio, vs = s.marked, t0 = s.start(a), t1 = s.end(b); let lo = 127, hi = 0; this.notes = [];
    for (const v of vs) for (let n = a; n <= b; n++) { const raw = s.bar(v, n)?.rawAbc || '', list = readBar(raw, s.opts(v, n)), u = (s.end(n) - s.start(n)) / (list.total || 1); list.forEach((x, i) => { this.notes.push({ v, n, i, t: s.start(n) + x[0] * u, d: x[1] * u, k: x[2], l: x[3] }); lo = Math.min(lo, x[2]); hi = Math.max(hi, x[2]); }); }
    if (hi < lo) [lo, hi] = [57, 69]; if (!this.busy) [this.lo, this.hi] = [Math.floor(lo) - 2, Math.ceil(hi) + 2]; const rows = this.hi - this.lo + 1, h = this.rowH = rows > 40 ? 9 : rows > 26 ? 12 : 16, H = rows * h + 26;
    if (this.page.firstChild?.className !== 'keys') { this.page.innerHTML = '<div class="keys" tabindex="0" role="application" aria-label="Piano roll"><canvas></canvas><i class="head"></i></div>'; this.head = this.$('.head'); this.head.style.display = 'none'; this.hand(this.page.firstChild); }
    const c = this.$('canvas'), d = devicePixelRatio || 1, w = this.w = this.page.clientWidth, g = c.getContext('2d'); if (!w) return; c.width = w * d; c.height = H * d; c.style.height = H + 'px'; g.setTransform(d, 0, 0, d, 0, 0); g.clearRect(0, 0, w, H); this.X = (t) => 46 + (t - t0) / (t1 - t0) * (w - 46); this.Y = (k) => (this.hi - k) * h; const drum = vs.every((v) => s.run.voices[v].drum), labels = [];
    for (let k = this.lo; k <= this.hi; k++) { const y = this.Y(k), black = [1, 3, 6, 8, 10].includes(k % 12); g.fillStyle = black ? '#0b0d15' : '#131622'; g.fillRect(46, y, w, h); g.fillStyle = black ? '#20243a' : '#e3e7f7'; g.fillRect(0, y, black ? 26 : 40, h - 1); if (k % 12 === 0 && !drum || h > 14 && !black) { g.fillStyle = black ? '#fff' : '#252a40'; g.font = `600 ${Math.min(12, h - 1)}px Inter, sans-serif`; if (h < 14) { labels.push([noteName(k), y + h / 2]); } else g.fillText(drum ? String(k) : noteName(k), 6, y + h - 3.5); } if (k % 12 === 0) { g.fillStyle = '#363c58'; g.fillRect(46, y + h - 1, w, 1); } }
    for (const [w, y] of labels) { g.fillStyle = '#e3e7f7'; g.fillRect(0, y - 8, 40, 16); g.fillStyle = '#252a40'; g.font = '650 13px Inter, sans-serif'; g.fillText(w, 6, y + 5); }
    for (let n = a; n <= b; n++) { const x = this.X(s.start(n)); g.fillStyle = '#4b5170'; g.fillRect(x, 0, 1, H); g.fillStyle = '#c4cbe0'; g.font = '500 13px Inter, sans-serif'; g.fillText(`${n}`, x + 5, H - 8); }
    const isNew = new Set((s.draft?.places || []).map((p) => p.join(':')));
    for (const x of this.notes) { x.x = this.X(x.t); x.y = this.Y(x.k); x.w = Math.max(3, this.X(x.t + x.d) - x.x - 1); const on = this.same(x); g.globalAlpha = s.level(x.v) ? .55 + .45 * x.l : .25; g.fillStyle = hue(x.v, s.run.voices.length); g.fillRect(x.x, x.y + 1, x.w, h - 2); g.globalAlpha = 1; if (on || isNew.has(`${x.v}:${x.n}`)) { g.strokeStyle = '#e8ff40'; g.lineWidth = on ? 2.5 : 1; g.strokeRect(x.x - .5, x.y + .5, x.w + 1, h - 1); } if (on) { g.font = '600 13px Inter, sans-serif'; const label = s.run.voices[x.v].drum ? `drum ${x.k}` : noteName(x.k), tw = g.measureText(label).width + 10, lx = Math.min(w - tw, x.x), ly = x.y > 26 ? x.y - 24 : x.y + h + 4; g.fillStyle = '#e8ff40'; g.fillRect(lx, ly, tw, 20); g.fillStyle = '#12140a'; g.fillText(label, lx + 5, ly + 15); } }
  }
  same(x) { const p = this.pick; return p && p.v === x.v && p.n === x.n && p.i === x.i; }
  move(to) { const s = this.studio, p = this.pick; if (!p) return; const o = s.opts(p.v, p.n); s.change('Moved a note', (t) => rewrite(t, (k, i) => i === p.i ? to : k, o), { from: p.n, to: p.n, voices: [p.v] }); if (to != null) s.player.touch(p.v, to); else this.pick = null; this.roll(); }
  hand(f) {
    const s = this.studio, at = (e) => { const r = f.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; }; let grab;
    f.addEventListener('pointerdown', (e) => { const [x, y] = at(e), hit = this.notes.findLast((n) => x >= n.x - 4 && x <= n.x + n.w + 4 && y >= n.y - 3 && y <= n.y + this.rowH + 3); this.pick = hit ? { v: hit.v, n: hit.n, i: hit.i } : null; if (hit) { f.setPointerCapture(e.pointerId); grab = { y, k: hit.k, now: hit.k, drum: s.run.voices[hit.v].drum }; s.player.touch(hit.v, hit.k); } this.roll(); });
    f.addEventListener('pointermove', (e) => { const [x, y] = at(e); if (!grab) { f.style.cursor = this.notes.some((n) => x >= n.x - 4 && x <= n.x + n.w + 4 && y >= n.y - 3 && y <= n.y + this.rowH + 3) ? 'ns-resize' : ''; return; } if (grab.drum) return; const step = e.altKey ? .5 : 1, to = grab.k + Math.round((grab.y - y) / this.rowH / step) * step; if (to !== grab.now) { grab.now = to; this.busy = true; this.move(to); } });
    const up = () => { grab = null; this.busy = false; }; f.addEventListener('pointerup', up); f.addEventListener('pointercancel', up); f.addEventListener('touchmove', (e) => grab && e.preventDefault(), { passive: false });
    f.addEventListener('keydown', (e) => {
      const i = this.notes.findIndex((n) => this.same(n)), cur = this.notes[i], d = { ArrowUp: 1, ArrowDown: -1 }[e.key]; if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') { const list = [...this.notes].sort((p, q) => p.t - q.t || p.k - q.k), j = list.findIndex((n) => this.same(n)), n = list[Math.max(0, Math.min(list.length - 1, j + (e.key === 'ArrowRight' ? 1 : -1)))]; if (n) { this.pick = { v: n.v, n: n.n, i: n.i }; s.player.touch(n.v, n.k); this.roll(); } }
      else if (cur && d && !s.run.voices[cur.v].drum) this.move(cur.k + d * (e.shiftKey ? 12 : e.altKey ? .5 : 1)); else if (cur && (e.key === 'Delete' || e.key === 'Backspace')) this.move(null); else return; e.preventDefault();
    });
  }

  // ABC text, one bar a line
  text(a, b) {
    const s = this.studio, vs = s.marked, isNew = new Set((s.draft?.places || []).map((p) => p.join(':'))), focus = document.activeElement; if (this.page.contains(focus) && focus.dataset.v) { this.sums(); return; }
    show(this.page, html`<div class="lines">${vs.slice(0, 4).map((v) => html`<h4 class="small"><i class="lane-dot" style="--c:${hue(v, s.run.voices.length)}"></i> ${s.run.voices[v].label}</h4>${Array.from({ length: b - a + 1 }, (_, i) => a + i).map((n) => html`<div class="line ${isNew.has(`${v}:${n}`) ? 'new' : ''}" data-n="${n}" data-v="${v}"><label for="${this.id}-t${v}-${n}" class="num">${n}</label><textarea id="${this.id}-t${v}-${n}" data-v="${v}" data-n="${n}" rows="1" spellcheck="false">${s.bar(v, n)?.rawAbc.trim() ?? ''}</textarea><span class="sum small"></span></div>`)}`)}${vs.length > 4 ? html`<p class="soft small">Showing the first 4 voices. Mark one voice to see it alone.</p>` : ''}</div>`); this.sums();
    this.page.firstChild.oninput = (e) => { const v = +e.target.dataset.v, n = +e.target.dataset.n; if (!e.target.value.trim()) return; this.busy = true; s.change('Typed a change', () => e.target.value.trim(), { from: n, to: n, voices: [v] }); this.busy = false; this.sums(); };
  }
  sums() { const s = this.studio; for (const r of this.$$('.line')) { const v = +r.dataset.v, n = +r.dataset.n, was = readBar(s.model.voices[v].bars[n - 1]?.rawAbc || '').total, now = readBar(r.querySelector('textarea').value).total, off = now - was, w = r.querySelector('.sum'); r.classList.toggle('new', !!s.draft?.patches.has(`${v}:${n}`)); r.classList.toggle('off', Math.abs(off) > .001); w.textContent = Math.abs(off) > .001 ? `${+Math.abs(off).toFixed(2)} ${off > 0 ? 'too long' : 'too short'}` : ''; } }
  get wrong() { return this.$$('.line.off').length; }
});
