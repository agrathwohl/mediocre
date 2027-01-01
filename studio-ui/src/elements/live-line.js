import { El, html, define, show, clock } from '../lib/element.js';
import { taskText } from '../lib/live.js';
import { readWords } from '../lib/partial.js';
import { writtenNow } from '../lib/piece.js';
// One line that says what is being done at this second, and moves only when words really arrive. feed() can come five times a second.
const about = (s) => s < 50 ? 'under a minute' : `${Math.round(s / 60)} min`, tail = (t, n = 170) => { const s = t.replace(/[#*_`]+/g, '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(-n).replace(/^\S*\s/, '… ') : s; };
define('ms-live-line', class extends El {
  start() {
    show(this, html`<div class="line"><canvas aria-hidden="true"></canvas><div class="what"><p><b role="status"></b> <span class="num time"></span></p><p class="says small soft"></p></div><button class="b" data-do="halt" hidden>Stop at the next step</button><i class="done"></i></div><div class="big" hidden></div>`);
    this.c = this.$('canvas'); this.beat = []; this.hidden = true; this.clock = setInterval(() => this.tick(), 1000); this.still = matchMedia('(prefers-reduced-motion: reduce)'); if (this.waiting) this.feed(...this.waiting);
  }
  disconnectedCallback() { clearInterval(this.clock); cancelAnimationFrame(this.frame); this.begun = false; }
  // live: lib/live.js. state: the server's. big: show the whole text of what is not notes
  feed(live, state, { gate = false, big = false, voices = null, old = null, halt = null } = {}) {
    if (!this.c) { this.waiting = [live, state, { gate, big, voices, old, halt }]; return; } const stop = this.$('button'); stop.hidden = halt == null; stop.setAttribute('aria-pressed', String(!!halt)); this.set('button', halt ? 'Stops at the next step' : 'Stop at the next step'); this.live = live; this.big = big; const call = live.now, on = !gate && (!!call || !!old || state?.isLive); this.hidden = !on; if (!on) return; this.call = call; this.old = old;
    const t = call?.task, notes = t && ['part', 'rewrite'].includes(t.kind); let what = call ? `${/^job-fork/.test(call.job) ? 'Fork: ' : ''}${taskText(t)}` : old?.text || 'Working', says = '', far = null;
    if (call) {
      if (notes && call.write) { const parts = voices?.(t); const n = writtenNow(call, { bars: parts?.bars || 1 }, parts?.voices || []); says = n.voice ? `${n.voice}: bar ${Math.min(n.bar || 1, n.bars)} of ${n.bars}` : 'The first notes'; far = n.part; }
      else says = tail(call.write ? readWords(call.write) : call.think) || (call.write ? 'Writing the answer' : 'Thinking');
    } else says = old ? old.says : 'Getting ready';
    const usual = call && live.usual[t.kind]; if (far == null && usual) far = Math.min(.95, live.age(call) / usual);
    this.set('b', what); this.set('.says', says); this.$('.done').style.setProperty('--p', far == null ? 0 : far); this.tick();
    const box = this.$('.big'), text = big && call && !notes && !['movements', 'plan'].includes(t.kind) ? call.write ? readWords(call.write) : call.think : ''; box.hidden = !text; if (text && box.said !== text.length + call.c) { box.said = text.length + call.c; box.textContent = text.replace(/[#*_`]+/g, '').slice(-2400); box.scrollTop = box.scrollHeight; }
    this.frame ??= requestAnimationFrame(() => this.wave());
  }
  halt(b) { this.tell('halt', { on: b.getAttribute('aria-pressed') !== 'true' }); }
  set(q, t) { const n = this.$(q); if (n.textContent !== t) n.textContent = t; }
  tick() { if (this.hidden || !this.live) return; const c = this.call, u = c && this.live.usual[c.task.kind], s = c ? this.live.age(c) : this.old?.since ? (Date.now() - this.old.since) / 1000 : null; this.set('.time', s == null ? '' : `${clock(s)}${u ? `, usually ${about(u)}` : ''}`); }
  // Each arriving batch of words is one bar in the picture. While it only thinks, a slow swell shows that it is there
  wave() {
    this.frame = null; if (this.hidden || !this.isConnected) return; const c = this.c, w = c.clientWidth, h = c.clientHeight, d = devicePixelRatio || 1, now = performance.now(); if (c.width !== w * d) { c.width = w * d; c.height = h * d; } if (!this.last || now - this.last > 70) {
      this.last = now; const v = Math.min(1, Math.sqrt(this.live.speed / 260)); this.beat.push(v); if (this.beat.length > 40) this.beat.shift(); const g = c.getContext('2d'); g.setTransform(d, 0, 0, d, 0, 0); g.clearRect(0, 0, w, h); const n = 22, gap = w / n; g.fillStyle = '#00e0f0';
      for (let i = 0; i < n; i++) { const b = this.beat.at(i - n) ?? 0, soft = this.still.matches ? .12 : .1 + .08 * Math.sin(now / 500 + i * .45), y = Math.max(soft, b * (.55 + .45 * Math.abs(Math.sin(i * 12.9 + Math.floor(now / 140) * .7)))); g.globalAlpha = .35 + .65 * i / n; g.fillRect(i * gap, h / 2 * (1 - y), Math.max(1.5, gap - 2.5), h * y); }
    } this.frame = requestAnimationFrame(() => this.wave());
  }
});
