import { El, html, I, define, show } from '../lib/element.js';
import { hue } from '../lib/studio.js';
// The whole movement on one screen, with a name, S, M and a level for each voice. Click to play from there. Drag to mark bars and voices; what you mark is what every other component works on.
const FONT = '600 11.5px Inter, sans-serif', DRAG = 6;   // a click may move this many pixels
const db = (g) => g < .004 ? 'off' : `${20 * Math.log10(g) > 0 ? '+' : ''}${(20 * Math.log10(g)).toFixed(1)} dB`;
define('ms-score-map', class extends El {
  start() {
    const s = this.studio, n = s.run.voices.length; this.view0 = [1, s.nBars]; this.stage = this.closest('.stage'); this.fill();
    show(this, html`<div class="map"><div class="names"></div><div class="field" tabindex="0" role="application" aria-label="Score of ${s.run.title}: ${n} voices, ${s.nBars} bars. Enter plays from the line. Left and right mark a bar, Shift with left and right marks more, up and down choose the voice, Escape takes the mark away."><canvas></canvas><canvas class="top"></canvas></div></div><div class="pad under"></div><div class="levels"></div>`);
    this.field = this.$('.field'); [this.c, this.t] = this.$$('canvas'); this.fit(); this.names(); this.under(); this.levels(); this.paint();
    this.on('select', () => { this.keepInView(); this.over(); this.under(); this.names(); }); this.on('mix', () => { if (this.moving) this.faders(); else this.names(); this.paint(); this.levels(); }); this.on('levels levels-in draft tape', () => this.levels()); this.on('version draft edits versions', () => { this.paint(); this.under(); }); this.on('play', this.under); this.on('zoom', () => this.view0[0] === 1 && this.view0[1] === s.nBars ? this.near() : this.whole()); this.studio.addEventListener('tick', () => { this.over(); this.meters(); });
    this.addEventListener('input', (e) => { if (e.target.type === 'range') { this.moving = true; s.setGain(+e.target.dataset.i, (e.target.value / 100) ** 2 * 1.6); this.moving = false; } }); this.addEventListener('dblclick', (e) => { if (e.target.type === 'range') s.setGain(+e.target.dataset.i, 1); });
    this.size = new ResizeObserver(() => { if (this.fill()) this.names(); this.paint(); }); this.size.observe(this.field); if (this.stage) this.size.observe(this.stage); this.hand();
  }
  // On the Studio page the music takes all the height there is. Alone, each voice has a fixed height. True when it changed
  fill() { const n = this.studio.run.voices.length, was = this.h; this.h = this.stage ? Math.max(24, Math.min(120, Math.floor((this.stage.clientHeight - (this.head || 30)) / n))) : Math.max(34, Math.min(44, 430 / n)); return this.h !== was; }
  get w() { return this.field.clientWidth; }
  x(t) { const r = this.studio.run.bars, a = r[this.view0[0] - 1], b = r[this.view0[1]]; return (t - a) / (b - a) * this.w; }
  barUnder(px) { const r = this.studio.run.bars, a = r[this.view0[0] - 1], b = r[this.view0[1]]; return Math.max(this.view0[0], Math.min(this.view0[1], this.studio.barAt(a + px / this.w * (b - a)))); }
  canvas(c) { const d = devicePixelRatio || 1, w = this.w, h = this.head + this.h * this.studio.run.voices.length; if (c.width !== Math.round(w * d) || c.height !== Math.round(h * d)) { c.width = w * d; c.height = h * d; c.style.height = h + 'px'; } const g = c.getContext('2d'); g.setTransform(d, 0, 0, d, 0, 0); g.clearRect(0, 0, w, h); return [g, w, h]; }
  // The names of the parts, each in its own width, and the height that they need above the voices. True when that height changed
  fit() {
    const { sections, bars } = this.studio.run, g = this.c.getContext('2d'), was = this.head; g.font = FONT; this.heads = sections.map((q) => { const x0 = this.x(bars[q.from - 1]), x1 = this.x(bars[q.to]); return x1 < 0 || x0 > this.w ? [] : lines(g, q.name, Math.min(this.w, x1) - Math.max(0, x0) - 6, this.stage ? 1 : MOST); });
    this.wide = this.view0[0] === 1 && this.view0[1] === this.studio.nBars; this.head = this.stage ? this.wide ? 30 : 44 : 20 + ROW * Math.max(3, ...this.heads.map((l) => l.length)); return this.head !== was;
  }
  paint() {
    if (!this.w) return; if (this.fit()) { this.fill(); this.names(); } const s = this.studio, { voices, sections, bars } = s.run, [g, w, h] = this.canvas(this.c), notes = s.notes(), dense = (this.view0[1] - this.view0[0]) > 40;
    sections.forEach((q, i) => { const x0 = this.x(bars[q.from - 1]), x1 = this.x(bars[q.to]); if (x1 < 0 || x0 > w) return; if (this.stage) { g.fillStyle = '#1b1f2e'; if (i) g.fillRect(Math.round(x0), 0, 1, h); g.fillStyle = '#8d96b3'; } else { g.fillStyle = i % 2 ? '#0c0e16' : '#12141f'; g.fillRect(x0, 0, x1 - x0, h); g.fillStyle = '#c4cbe0'; } g.font = FONT; const a = Math.max(0, x0) + 4; this.heads[i].forEach((l, k) => g.fillText(l, a, 13 + k * ROW)); });
    const step = [1, 2, 4, 8, 16].find((k) => w / (this.view0[1] - this.view0[0] + 1) * k > 34) || 32; g.fillStyle = '#8d96b3'; g.font = '500 11px Inter, sans-serif'; if (!this.stage || !this.wide) for (let b = this.view0[0]; b <= this.view0[1]; b++) if (b === 1 || b % step === 0) { const x = this.x(bars[b - 1]); if (x + 3 + g.measureText(b).width < w && !(b === step && step > 1 && x < 18)) g.fillText(b, x + 3, this.head - 6); }
    g.strokeStyle = this.stage ? '#141722' : '#232739'; g.lineWidth = 1; g.beginPath(); if (!this.stage || !this.wide) for (let b = this.view0[0]; b <= this.view0[1]; b++) if (!dense || b % 4 === 1) { const x = Math.round(this.x(bars[b - 1])) + .5; g.moveTo(x, this.head); g.lineTo(x, h); } g.stroke(); this.step = step;
    voices.forEach((v, i) => {
      const y = this.head + i * this.h, quiet = !s.level(i) || s.solo.size && !s.solo.has(i); if (!this.stage) { g.strokeStyle = '#1c2030'; g.beginPath(); g.moveTo(0, y + .5); g.lineTo(w, y + .5); g.stroke(); }
      const keys = (this.keys ??= [])[i] ??= range(s.versions.now[i]), pad = this.stage ? this.h * .14 : 5, thick = this.stage ? Math.max(2.4, this.h / 17) : 2.4, room = this.h - pad * 2 - thick; g.fillStyle = quiet ? '#474d63' : hue(i, voices.length);
      for (const [t, d, k, l] of notes[i]) { const x = this.x(t), x1 = this.x(t + d); if (x1 < 0 || x > w) continue; g.globalAlpha = quiet ? .5 : .45 + .55 * l; g.fillRect(x, y + pad + (1 - (k - keys[0]) / (keys[1] - keys[0])) * room, Math.max(1.4, x1 - x - .6), thick); } g.globalAlpha = 1;
      const changed = s.draft ? s.draft.places : s.version !== 'now' ? s.sides?.[s.version]?.places || [] : s.edits.flatMap((e) => e.places); g.fillStyle = '#e8ff40'; for (const [vi, b] of changed) if (vi === i) { const x = this.x(bars[b - 1]), x1 = this.x(bars[b]); g.fillRect(x, y + this.h - 3, Math.max(2, x1 - x - 1), 2); }
    }); this.over();
  }
  over() {
    if (!this.w) return; const s = this.studio, [g, w, h] = this.canvas(this.t), x0 = this.x(s.start(s.sel.from)), x1 = this.x(s.end(s.sel.to));
    if (s.playing && this.stage) this.glow(g, w);
    if (!s.sel.none) {
    g.fillStyle = 'rgba(232,255,64,.13)'; g.strokeStyle = '#e8ff40'; g.lineWidth = 1.5; const list = s.marked; let a = 0; while (a < list.length) { let b = a; while (list[b + 1] === list[b] + 1) b++; const y = this.head + list[a] * this.h, y1 = this.head + (list[b] + 1) * this.h; g.fillRect(x0, y, x1 - x0, y1 - y); g.strokeRect(x0 + .5, y + .5, x1 - x0 - 1, y1 - y - 1); a = b + 1; }
    g.fillStyle = '#e8ff40'; g.beginPath(); g.moveTo(x0, this.head); g.lineTo(x0 + 9, this.head); g.lineTo(x0, this.head - 9); g.moveTo(x1, this.head); g.lineTo(x1 - 9, this.head); g.lineTo(x1, this.head - 9); g.fill();
    }
    const x = this.x(s.at); if (x >= -1 && x <= w + 1) { g.fillStyle = '#00e0f0'; g.fillRect(x - .75, this.head - 8, 1.5, h); g.beginPath(); g.moveTo(x - 6, this.head - 14); g.lineTo(x + 6, this.head - 14); g.lineTo(x, this.head - 6); g.fill(); }
  }
  // The notes that sound now light up. A drum lights for its hit only, and a very long note only near the line
  glow(g, w) {
    const s = this.studio, now = s.at, l = s.notes(), n = l.length; g.save(); g.shadowBlur = 14;
    l.forEach((own, i) => { if (!s.level(i)) return; const keys = this.keys?.[i]; if (!keys) return; const drums = s.run.voices[i].drum, y = this.head + i * this.h, pad = this.h * .14, thick = Math.max(2.4, this.h / 17), room = this.h - pad * 2 - thick; g.shadowColor = hue(i, n); g.fillStyle = '#fff';
      for (const [t0, d0, k] of own) { if (t0 > now) break; let t = t0, d = drums ? Math.min(d0, .25) : d0; if (t + Math.max(d, .16) < now) continue; if (d > 6) { const e = Math.min(t + d, now + 1.5); t = Math.max(t, now - 1.5); d = e - t; } const x = this.x(t); if (x > w) continue; g.fillRect(x - 1, y + pad + (1 - (k - keys[0]) / (keys[1] - keys[0])) * room - 1, Math.max(3, this.x(t + d) - x), thick + 2); } }); g.restore();
  }
  names() {
    const s = this.studio, n = s.run.voices.length, a = document.activeElement, key = this.$('.names').contains(a) && a.dataset.key; show(this.$('.names'), html`<div class="top" style="height:${this.head}px">${this.stage ? '' : html`<b title="${s.run.title}">${s.run.title}</b><span class="small soft">${n} voices, ${s.nBars} bars</span>`}</div>${s.run.voices.map((v, i) => html`<div class="name ${s.marked.includes(i) && s.sel.voices ? 'on' : ''} ${s.level(i) ? '' : 'quiet'}" style="height:${this.h}px;--c:${hue(i, n)}">
      <button class="who" data-do="whole1" data-i="${i}" data-key="m-n${i}" title="${v.name}. Click to mark this voice"><i class="lane-dot"><b></b></i><span>${v.label}</span></button><div class="tools"><button class="s" data-do="solo" data-i="${i}" data-key="m-s${i}" aria-pressed="${String(s.solo.has(i))}" aria-label="Hear only ${v.label}" title="Hear only this voice">${this.stage ? 'Solo' : 'S'}</button><button class="s m" data-do="mute" data-i="${i}" data-key="m-m${i}" aria-pressed="${String(s.mute.has(i))}" aria-label="Mute ${v.label}" title="Mute this voice">${this.stage ? 'Mute' : 'M'}</button><label class="vol" title="Level: ${db(s.gains[i])}. Double-click for 0"><input type="range" min="0" max="100" value="${Math.sqrt(s.gains[i] / 1.6) * 100}" data-i="${i}" data-key="m-l${i}" aria-label="Level of ${v.label}"></label></div></div>`)}`); if (key) this.$(`[data-key="${key}"]`)?.focus({ preventScroll: true }); this.$$('.top b, .who span').forEach((x) => { x.classList.remove('long'); if (x.scrollHeight > x.clientHeight + 1) x.classList.add('long'); });
  }
  faders() { const s = this.studio; this.$$('.name').forEach((x, i) => { x.classList.toggle('quiet', !s.level(i)); const l = x.querySelector('.vol'); l.title = `Level: ${db(s.gains[i])}. Double-click for 0`; }); }
  meters() { const s = this.studio; this.$$('.lane-dot b').forEach((b, i) => { const p = s.playing ? s.player.level(i) : 0; b.style.scale = `1 ${Math.max(0, Math.min(1, (20 * Math.log10(p + 1e-5) + 54) / 54))}`; }); }
  under() {
    const s = this.studio; this.$('.under').hidden = !!s.sel.none || !!this.stage; if (s.sel.none || this.stage) return show(this.$('.under'), ''); const sec = s.section(s.sel.from), said = s.run.directions.filter((d) => d.bar >= s.sel.from && d.bar <= s.sel.to && s.marked.includes(d.voice)), full = this.view0[0] === 1 && this.view0[1] === s.nBars;
    show(this.$('.under'), html`<div class="apart"><p><b>Marked: ${s.words()}</b>${sec ? html` <span class="soft">in ${sec.name}</span>` : ''}</p><div class="row">${s.sel.voices ? html`<button class="b" data-do="alone" data-key="m-alone">${I.play} Hear only ${s.sel.voices.length === 1 ? 'this voice' : 'these voices'}</button>` : ''}<button class="b" data-do="${full ? 'near' : 'whole'}" data-key="m-zoom">${full ? 'Zoom in' : 'Show the whole piece'}</button><button class="b" data-do="clear" data-key="m-clear" title="Escape does the same">Unmark</button></div></div>
    ${said.length ? html`<div class="said small"><p class="soft">What the score asks for here</p><ul>${said.slice(0, 4).map((d) => html`<li><i class="lane-dot" style="--c:${hue(d.voice, s.run.voices.length)}"></i> <b>${s.run.voices[d.voice].label}, bar ${d.bar}:</b> ${d.text}</li>`)}</ul>${said.length > 4 ? html`<p class="soft">and ${said.length - 4} more. Mark fewer bars to read them all.</p>` : ''}</div>` : ''}`);
  }
  // Moved levels are a trial: you hear them at once, and the patch changes only on Keep
  levels() {
    const s = this.studio, t = s.turned, dB = (c) => { const d = 20 * Math.log10(c.trim / c.was); return `${s.run.voices[c.voice].label} ${d > 0 ? '+' : '−'}${Math.abs(d).toFixed(1)} dB`; };
    show(this.$('.levels'), html`${t.length ? html`<div class="pad"><div class="trial" role="status"><p><b>New levels: ${t.map(dB).join(', ')}.</b> You hear them now. They are not in the patch yet. Keep writes them there, after a copy.</p><div class="row"><button class="b" data-do="putBack" data-key="m-back" ${s.saving ? 'disabled' : ''}>Drop them</button><button class="b main" data-do="keepLevels" data-key="m-keep" ${s.saving ? 'disabled' : ''}>Keep these levels</button></div></div></div>` : ''}
      ${s.trouble && t.length ? html`<p class="pad" role="alert"><span class="tag bad">Not saved</span> ${s.trouble}. Nothing in the file has changed.</p>` : ''}${s.keptLevels?.length && !t.length ? html`<div class="pad row"><span class="small">The new levels are in the patch.</span><button class="b bare" data-do="undoLevels" data-key="m-undo">${I.undo} Undo</button></div>` : ''}`);
  }
  putBack() { this.studio.putBack(); } keepLevels() { this.studio.keepLevels(); } undoLevels() { this.studio.undoLevels(); }
  keepInView() { const { from, to, none } = this.studio.sel; if (none) return this.zoom(null); if (from < this.view0[0] || to > this.view0[1]) this.zoom(this.view0[0] === 1 && this.view0[1] === this.studio.nBars ? null : [from, to]); }
  zoom(v) { this.view0 = v ? [Math.max(1, v[0] - 1), Math.min(this.studio.nBars, Math.max(v[1] + 1, v[0] + 3))] : [1, this.studio.nBars]; this.studio.near = !!v; this.studio.say('zoomed'); this.paint(); this.under(); }
  hand() {
    const f = this.field, s = this.studio, at = (e) => { const r = f.getBoundingClientRect(), y = e.clientY - r.top - this.head; return { bar: this.barUnder(e.clientX - r.left), voice: y < 0 ? null : Math.min(s.run.voices.length - 1, Math.floor(y / this.h)), t: e.clientX - r.left }; }; let first, last;
    const mark = (e) => { const p = at(e); let voices = null; if (first.voice != null && p.voice != null) { const a = Math.min(first.voice, p.voice), b = Math.max(first.voice, p.voice); voices = Array.from({ length: b - a + 1 }, (_, i) => a + i); } const key = [first.bar, p.bar, voices].join(); if (key !== last) { last = key; s.select(first.bar, p.bar, voices); } };
    f.addEventListener('pointerdown', (e) => { if (e.button) return; first = { ...at(e), x: e.clientX, y: e.clientY }; last = ''; f.setPointerCapture(e.pointerId); });
    f.addEventListener('pointermove', (e) => { if (first) { if (last || Math.hypot(e.clientX - first.x, e.clientY - first.y) > DRAG) mark(e); return; } const p = at(e), q = s.section(p.bar); f.title = `${q ? `${q.name}, ` : ''}bar ${p.bar}. Click to play from here, drag to mark`; }); f.addEventListener('pointercancel', () => { first = null; });
    f.addEventListener('pointerup', () => { const click = first && !last; const p = first; first = null; if (click) s.play(this.time(p.t)); });
    f.addEventListener('keydown', (e) => {
      const { from, to, voices, none } = s.sel, d = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0, v = e.key === 'ArrowUp' ? -1 : e.key === 'ArrowDown' ? 1 : 0;
      if (none && (d || v)) s.select(s.barAt(s.at), s.barAt(s.at), v ? [v > 0 ? 0 : s.run.voices.length - 1] : null);
      else if (d) e.shiftKey ? s.select(from, Math.max(from, to + d)) : from + d >= 1 && to + d <= s.nBars && s.select(from + d, to + d); else if (v) { const i = voices ? voices[0] + v : v > 0 ? 0 : s.run.voices.length - 1; s.select(from, to, i < 0 || i >= s.run.voices.length ? null : [i]); }
      else if (e.key === 'Enter') s.playing ? s.stop() : none ? s.play() : s.playSelection(); else if (e.key === 'Escape') s.unmark(); else return; e.preventDefault();
    });
  }
  time(px) { const r = this.studio.run.bars, a = r[this.view0[0] - 1], b = r[this.view0[1]]; return Math.max(0, Math.min(this.studio.run.duration, a + px / this.w * (b - a))); }
  clear() { this.studio.unmark(); } whole() { this.zoom(null); } near() { this.zoom([this.studio.sel.from, this.studio.sel.to]); }
  solo(b) { this.studio.setSolo(+b.dataset.i); } mute(b) { this.studio.setMute(+b.dataset.i); }
  whole1(b) { const i = +b.dataset.i, v = this.studio.sel.voices; this.studio.select(this.studio.sel.from, this.studio.sel.to, v?.length === 1 && v[0] === i ? null : [i]); if (this.studio.sel.voices == null && this.studio.sel.from === 1 && this.studio.sel.to === this.studio.nBars) this.studio.unmark(); }
  play() { this.studio.playing ? this.studio.stop() : this.studio.playSelection(); } alone() { const s = this.studio; s.hear(s.sel.from, s.sel.to, s.sel.voices); }
});
const range = (l) => { let a = 127, b = 0; for (const n of l) { a = Math.min(a, n[2]); b = Math.max(b, n[2]); } return b - a < 6 ? [a - 3, b + 3] : [a, b]; };
// The whole name in at most `MOST` lines of this width. When it does not fit, its short name (A1, D-E), so no name is cut in the middle: the play bar always has the whole name
const ROW = 13, MOST = 5;
function lines(g, text, room, most) {
  const wide = (x) => g.measureText(x).width, out = []; if (room < 7) return out;
  for (const w of text.match(/[^\s-]+-?|-/g) || []) { const l = out.at(-1), gap = l?.endsWith('-') ? '' : ' '; if (l != null && wide(l + gap + w) <= room) out[out.length - 1] = l + gap + w; else out.push(w); }
  if (out.length <= most && out.every((x) => wide(x) <= room)) return out;
  const short = /^([A-Z](?:-[A-Z])?\d*|\d{1,2})(?=[\s:.]|$)/.exec(text)?.[1]; if (short) return wide(short) <= room + 3 ? [short] : [...short].every((x) => wide(x) <= room) ? [...short] : [];
  let x = out[0]; while (x && wide(`${x}…`) > room) x = x.slice(0, -1); return x ? [`${x}…`] : [];
}
