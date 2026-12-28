import { El, html, I, define, show } from '../lib/element.js';
import { hue } from '../lib/studio.js';
// The whole movement on one screen. Drag across it to mark bars and voices; what you mark is what every other component works on.
const HEAD = 34;
define('ms-score-map', class extends El {
  start() {
    const s = this.studio, n = s.run.voices.length; this.view0 = [1, s.nBars]; this.h = Math.max(30, Math.min(44, 440 / n));
    show(this, html`<div class="pad apart"><div><h3 class="title">${s.run.title}</h3><p class="small soft">${n} voices, ${s.nBars} bars. Drag to mark a part of it.</p></div>
      <div class="row"><div class="join" role="group" aria-label="Zoom"><button class="b" data-do="whole" data-key="m-all">Whole</button><button class="b" data-do="near" data-key="m-near">Marked bars</button></div></div></div>
      <div class="map"><div class="names"></div><div class="field" tabindex="0" role="application" aria-label="Score map. Left and right move the mark, Shift with left and right makes it longer, up and down choose the voice, Enter plays it."><canvas></canvas><canvas class="top"></canvas></div></div><div class="pad under"></div>`);
    this.field = this.$('.field'); [this.c, this.t] = this.$$('canvas'); this.names(); this.under(); this.paint();
    this.on('select', () => { this.keepInView(); this.over(); this.under(); this.names(); }); this.on('mix', () => { this.names(); this.paint(); }); this.on('version draft edits versions', () => { this.paint(); this.under(); }); this.on('play', this.under); this.studio.addEventListener('tick', () => this.over());
    this.size = new ResizeObserver(() => this.paint()); this.size.observe(this.field); this.hand();
  }
  get w() { return this.field.clientWidth; }
  x(t) { const r = this.studio.run.bars, a = r[this.view0[0] - 1], b = r[this.view0[1]]; return (t - a) / (b - a) * this.w; }
  barUnder(px) { const r = this.studio.run.bars, a = r[this.view0[0] - 1], b = r[this.view0[1]]; return Math.max(this.view0[0], Math.min(this.view0[1], this.studio.barAt(a + px / this.w * (b - a)))); }
  canvas(c) { const d = devicePixelRatio || 1, w = this.w, h = HEAD + this.h * this.studio.run.voices.length; if (c.width !== Math.round(w * d) || c.height !== Math.round(h * d)) { c.width = w * d; c.height = h * d; c.style.height = h + 'px'; } const g = c.getContext('2d'); g.setTransform(d, 0, 0, d, 0, 0); g.clearRect(0, 0, w, h); return [g, w, h]; }
  paint() {
    if (!this.w) return; const s = this.studio, { voices, sections, bars } = s.run, [g, w, h] = this.canvas(this.c), notes = s.notes(), dense = (this.view0[1] - this.view0[0]) > 40;
    sections.forEach((q, i) => { const x0 = this.x(bars[q.from - 1]), x1 = this.x(bars[q.to]); if (x1 < 0 || x0 > w) return; g.fillStyle = i % 2 ? '#0c0e16' : '#12141f'; g.fillRect(x0, 0, x1 - x0, h); g.save(); g.beginPath(); g.rect(Math.max(0, x0), 0, Math.min(w, x1) - Math.max(0, x0) - 4, HEAD); g.clip(); g.fillStyle = '#c4cbe0'; g.font = '600 13px Inter, sans-serif'; const full = q.name.replace(/^[A-Z][\d-]*[A-Z]?:\s*/, ''), room = x1 - Math.max(0, x0) - 10; g.fillText(g.measureText(full).width <= room ? full : g.measureText(q.name.split(':')[0]).width <= room ? q.name.split(':')[0] : '', Math.max(0, x0) + 6, 21); g.restore(); });
    const step = [1, 2, 4, 8, 16].find((k) => w / (this.view0[1] - this.view0[0] + 1) * k > 34) || 32;
    g.strokeStyle = '#232739'; g.lineWidth = 1; g.beginPath(); for (let b = this.view0[0]; b <= this.view0[1]; b++) if (!dense || b % 4 === 1) { const x = Math.round(this.x(bars[b - 1])) + .5; g.moveTo(x, HEAD); g.lineTo(x, h); } g.stroke(); this.step = step;
    voices.forEach((v, i) => {
      const y = HEAD + i * this.h, quiet = !s.level(i) || s.solo.size && !s.solo.has(i); g.strokeStyle = '#1c2030'; g.beginPath(); g.moveTo(0, y + .5); g.lineTo(w, y + .5); g.stroke();
      const keys = (this.keys ??= [])[i] ??= range(s.versions.now[i]), pad = 5, room = this.h - pad * 2 - 2; g.fillStyle = quiet ? '#474d63' : hue(i, voices.length);
      for (const [t, d, k, l] of notes[i]) { const x = this.x(t), x1 = this.x(t + d); if (x1 < 0 || x > w) continue; g.globalAlpha = quiet ? .5 : .45 + .55 * l; g.fillRect(x, y + pad + (1 - (k - keys[0]) / (keys[1] - keys[0])) * room, Math.max(1.4, x1 - x - .6), 2.4); } g.globalAlpha = 1;
      const changed = s.draft ? s.draft.places : s.version !== 'now' ? s.sides?.[s.version]?.places || [] : s.edits.flatMap((e) => e.places); g.fillStyle = '#e8ff40'; for (const [vi, b] of changed) if (vi === i) { const x = this.x(bars[b - 1]), x1 = this.x(bars[b]); g.fillRect(x, y + this.h - 3, Math.max(2, x1 - x - 1), 2); }
    }); this.over();
  }
  over() {
    if (!this.w) return; const s = this.studio, [g, w, h] = this.canvas(this.t), x0 = this.x(s.start(s.sel.from)), x1 = this.x(s.end(s.sel.to));
    g.fillStyle = 'rgba(232,255,64,.13)'; g.strokeStyle = '#e8ff40'; g.lineWidth = 1.5; const list = s.marked; let a = 0; while (a < list.length) { let b = a; while (list[b + 1] === list[b] + 1) b++; const y = HEAD + list[a] * this.h, y1 = HEAD + (list[b] + 1) * this.h; g.fillRect(x0, y, x1 - x0, y1 - y); g.strokeRect(x0 + .5, y + .5, x1 - x0 - 1, y1 - y - 1); a = b + 1; }
    g.fillStyle = '#e8ff40'; g.beginPath(); g.moveTo(x0, HEAD); g.lineTo(x0 + 9, HEAD); g.lineTo(x0, HEAD - 9); g.moveTo(x1, HEAD); g.lineTo(x1 - 9, HEAD); g.lineTo(x1, HEAD - 9); g.fill();
    const x = this.x(s.at); if (x >= -1 && x <= w + 1) { g.fillStyle = '#00e0f0'; g.fillRect(x - .75, HEAD - 8, 1.5, h); g.beginPath(); g.moveTo(x - 6, HEAD - 14); g.lineTo(x + 6, HEAD - 14); g.lineTo(x, HEAD - 6); g.fill(); }
  }
  names() {
    const s = this.studio, n = s.run.voices.length; show(this.$('.names'), html`<div style="height:${HEAD}px"></div>${s.run.voices.map((v, i) => html`<div class="name ${s.marked.includes(i) && s.sel.voices ? 'on' : ''}" style="height:${this.h}px;--c:${hue(i, n)}">
      <button class="who" data-do="whole1" data-i="${i}" data-key="m-n${i}" title="${v.name}"><i class="lane-dot"></i>${v.id}</button><button class="s" data-do="solo" data-i="${i}" data-key="m-s${i}" aria-pressed="${String(s.solo.has(i))}" aria-label="Hear only ${v.name}" title="Hear only ${v.id}">S</button><button class="s m" data-do="mute" data-i="${i}" data-key="m-m${i}" aria-pressed="${String(s.mute.has(i))}" aria-label="Mute ${v.name}" title="Mute ${v.id}">M</button></div>`)}`);
  }
  under() {
    const s = this.studio, sec = s.section(s.sel.from), said = s.run.directions.filter((d) => d.bar >= s.sel.from && d.bar <= s.sel.to && s.marked.includes(d.voice));
    show(this.$('.under'), html`<div class="apart"><p><b>You marked ${s.words()}</b>${sec ? html` <span class="soft">in ${sec.name.replace(/^[A-Z][\d-]*[A-Z]?:\s*/, '')}</span>` : ''}</p><div class="row"><button class="b hear" data-do="play" data-key="m-play" aria-pressed="${String(!!s.playing)}">${s.playing ? I.stop : I.play} ${s.playing ? 'Stop' : 'Hear it'}</button>${s.sel.voices ? html`<button class="b" data-do="alone" data-key="m-alone">${I.play} Hear only ${s.sel.voices.length === 1 ? s.run.voices[s.sel.voices[0]].id : 'these'}</button>` : ''}</div></div>
    <div class="said small">${said.length ? html`<p class="soft">What the score asks for here</p><ul>${said.slice(0, 4).map((d) => html`<li><i class="lane-dot" style="--c:${hue(d.voice, s.run.voices.length)}"></i> <b>${s.run.voices[d.voice].id}, bar ${d.bar}:</b> ${d.text}</li>`)}</ul>${said.length > 4 ? html`<p class="soft">and ${said.length - 4} more. Mark fewer bars to read them all.</p>` : ''}` : html`<p class="soft">The score has no playing words for this part.</p>`}</div>`);
  }
  keepInView() { const { from, to } = this.studio.sel; if (from < this.view0[0] || to > this.view0[1]) this.zoom(this.view0[0] === 1 && this.view0[1] === this.studio.nBars ? null : [from, to]); }
  zoom(v) { this.view0 = v ? [Math.max(1, v[0] - 1), Math.min(this.studio.nBars, Math.max(v[1] + 1, v[0] + 3))] : [1, this.studio.nBars]; this.paint(); }
  hand() {
    const f = this.field, s = this.studio, at = (e) => { const r = f.getBoundingClientRect(), y = e.clientY - r.top - HEAD; return { bar: this.barUnder(e.clientX - r.left), voice: y < 0 ? null : Math.min(s.run.voices.length - 1, Math.floor(y / this.h)), t: e.clientX - r.left }; }; let first, last;
    const mark = (e) => { const p = at(e); let voices = null; if (first.voice != null && p.voice != null) { const a = Math.min(first.voice, p.voice), b = Math.max(first.voice, p.voice); voices = Array.from({ length: b - a + 1 }, (_, i) => a + i); } const key = [first.bar, p.bar, voices].join(); if (key !== last) { last = key; s.select(first.bar, p.bar, voices); } };
    f.addEventListener('pointerdown', (e) => { if (e.pointerType !== 'touch') { f.setPointerCapture(e.pointerId); first = at(e); last = ''; mark(e); } else this.tap = [e.clientX, e.clientY, at(e)]; });
    f.addEventListener('pointermove', (e) => { if (first) mark(e); }); const up = () => { first = null; }; f.addEventListener('pointercancel', up);
    f.addEventListener('pointerup', (e) => { up(); if (this.tap && Math.hypot(e.clientX - this.tap[0], e.clientY - this.tap[1]) < 12) { const p = this.tap[2], same = s.sel.voices?.length === 1 && s.sel.voices[0] === p.voice && p.bar > s.sel.to; same ? s.select(s.sel.from, p.bar, [p.voice]) : s.select(p.bar, p.bar, p.voice == null ? null : [p.voice]); } this.tap = null; });
    f.addEventListener('dblclick', () => s.playSelection());
    f.addEventListener('keydown', (e) => {
      const { from, to, voices } = s.sel, d = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0, v = e.key === 'ArrowUp' ? -1 : e.key === 'ArrowDown' ? 1 : 0;
      if (d) e.shiftKey ? s.select(from, Math.max(from, to + d)) : from + d >= 1 && to + d <= s.nBars && s.select(from + d, to + d); else if (v) { const i = voices ? voices[0] + v : v > 0 ? 0 : s.run.voices.length - 1; s.select(from, to, i < 0 || i >= s.run.voices.length ? null : [i]); }
      else if (e.key === 'Enter') s.playing ? s.stop() : s.playSelection(); else return; e.preventDefault();
    });
  }
  whole() { this.zoom(null); } near() { this.zoom([this.studio.sel.from, this.studio.sel.to]); }
  solo(b) { this.studio.setSolo(+b.dataset.i); } mute(b) { this.studio.setMute(+b.dataset.i); }
  whole1(b) { const i = +b.dataset.i, v = this.studio.sel.voices; this.studio.select(this.studio.sel.from, this.studio.sel.to, v?.length === 1 && v[0] === i ? null : [i]); }
  play() { this.studio.playing ? this.studio.stop() : this.studio.playSelection(); } alone() { const s = this.studio; s.hear(s.sel.from, s.sel.to, s.sel.voices); }
});
const range = (l) => { let a = 127, b = 0; for (const n of l) { a = Math.min(a, n[2]); b = Math.max(b, n[2]); } return b - a < 6 ? [a - 3, b + 3] : [a, b]; };
