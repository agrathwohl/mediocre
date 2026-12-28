import { El, html, I, many, define } from '../lib/element.js';
import { STOPS } from '../lib/answers.js';
import { reviewOf } from '../../../src/console/review.js';
// The moment the run stops and waits for you. Every point the review makes can be heard, and you choose which ones get worked on.
// The buttons are different at each kind of stop, because the engine does something different there (lib/answers.js).
const plain = (k) => k.replace(/([A-Z])/g, ' $1').replace(/_/g, ' ').toLowerCase().replace(/^./, (c) => c.toUpperCase());
// "Bars 67-81, Vox and Drums" -> a place you can hear
export function place(text, studio) { const m = !/^\s*not locali[sz]ed/i.test(text || '') && /\bbars?\s+(\d+)(?:\s*(?:-|–|to)\s*(\d+))?/i.exec(text || ''); if (!m || +m[1] > studio.nBars) return null; const v = studio.run.voices.flatMap((x, i) => new RegExp(`\\b${x.id.replace(/\W/g, '\\$&')}\\b`).test(text) ? [i] : []); return { from: +m[1], to: Math.min(studio.nBars, +(m[2] || m[1])), voices: v.length ? v : null }; }
define('ms-gate', class extends El {
  start() {
    this.picked = new Set(); this.gate = this.props || {}; this.p = this.gate.payload || {}; this.stop = STOPS[this.gate.gateType] || STOPS.done; this.mode = this.gate.mode || 'copilot'; this.pause = !!this.gate.pause;
    this.plan = this.p.segmentPlan && this.gate.gateType === 'blueprint' ? structuredClone(this.p.segmentPlan) : null; this.review = reviewOf(this.p.qaResult || this.p.lastQaResult) || this.studio?.run.review; this.draw(); if (this.studio) this.on('asks edits', () => this.draw());
    this.addEventListener('change', (e) => { if (e.target.dataset.i) { const i = +e.target.dataset.i; e.target.checked ? this.picked.add(i) : this.picked.delete(i); this.draw(); } });
    this.addEventListener('input', (e) => { const t = e.target; if (t.id === 'g-own') { const had = !!this.extra; this.extra = t.value.trim(); if (had !== !!this.extra) { const v = t.value; this.draw(); this.$('#g-own').value = v; this.$('#g-own').setSelectionRange(v.length, v.length); } } if (t.dataset.brief) { const had = this.replanned; this.plan.segments[t.dataset.brief].brief = t.value; if (had !== this.replanned) this.draw(); } });
  }
  get issues() { const rank = { major: 0, critical: 0, minor: 1 }; return this.sorted ??= [...this.review?.issues || []].sort((a, b) => (rank[a.severity] ?? 1) - (rank[b.severity] ?? 1)); }
  get replanned() { return this.plan ? this.plan.segments.filter((x, i) => x.brief !== this.p.segmentPlan.segments[i].brief).length : 0; }
  get message() {
    if (!this.stop.words) return ''; const s = this.studio, own = (s?.asks || []).map((a) => `${a.where}: ${a.text}`), hand = s?.byHand || [], fix = [...this.picked].map((i) => { const x = this.issues[i]; return `${x.description}${x.location ? ` (${x.location})` : ''}`; });
    const bars = hand.length ? `I changed ${many(hand.length, 'bar')} by hand. Put ${hand.length > 1 ? 'them' : 'it'} in exactly as written here:\n${hand.map((h) => `   Voice ${h.id}, bar ${h.bar}: ${h.text}`).join('\n')}` : '', all = [this.extra, bars, ...own, ...fix].filter(Boolean); this.count = own.length + fix.length + !!this.extra + hand.length;
    return all.length ? all.map((t, i) => `${i + 1}. ${t}`).join('\n') + '\nLeave everything else as it is.' : '';
  }
  view() {
    const s = this.studio, r = this.review, stop = this.stop, msg = this.message, n = msg ? this.count : 0, low = Object.entries(r?.scores || {}).sort((a, b) => a[1] - b[1]), all = this.more ? this.issues : this.issues.slice(0, 4), notes = grouped(s?.run.warnings || []), d = this.gate.gateType === 'decision' && this.p.decision, hand = s?.byHand.length || 0;
    if (this.done) return html`<div class="pad stack" role="status"><h3 class="title">${this.done}</h3>${this.gate.live ? '' : html`<div><button class="b" data-do="again" data-key="g-again">Show the decision again</button></div>`}</div>`;
    const btn = (k, kind, label) => html`<button class="b ${kind}" data-do="answer" data-a="${k}" data-key="g-${k}" ${this.busy ? 'disabled' : ''}>${label || stop[k][0]}</button>`;
    return html`<div class="pad stack"><div class="apart"><div><p class="tag bad">Waiting for you</p><h3 class="title" style="margin-top:8px">${this.gate.live ? stop.title(this.p) : this.gate.title || stop.title(this.p)}</h3></div>${s ? html`<button class="b hear" data-do="whole" data-key="g-play">${I.play} Hear it from the start</button>` : ''}</div>
      ${d && d.action !== 'done' ? html`<p><b>${plain(d.agent || 'composer')}:</b> ${d.directive}</p>${d.reasoning ? html`<details class="small"><summary>Why</summary><p>${d.reasoning}</p></details>` : ''}` : ''}
      ${r?.summary ? html`<p>${r.summary}</p>` : ''}
      ${low.length ? html`<details class="small"><summary>The review's scores, lowest is ${plain(low[0][0]).toLowerCase()} at ${low[0][1]}</summary><ul class="scores">${low.map(([k, v]) => html`<li><span>${plain(k)}</span><i style="--p:${v * 10}%"></i><b class="num">${v}</b></li>`)}</ul></details>` : ''}</div>
      ${this.plan ? html`<div class="pad stack plan"><p class="small soft">Change any part before a note is written. The composer writes from exactly this text.</p><ol>${this.plan.segments.map((x, i) => html`<li><label for="g-b${i}"><b>${x.name || `Part ${i + 1}`}</b> <span class="small soft">${[x.bars && many(x.bars, 'bar'), x.tempo].filter(Boolean).join(', ')}</span></label><textarea id="g-b${i}" data-brief="${i}" rows="3">${x.brief}</textarea></li>`)}</ol><details class="small"><summary>${many(this.plan.voices.length, 'voice')}</summary><ul>${this.plan.voices.map((v) => html`<li><b>${v.name || v.id}.</b> ${v.role}</li>`)}</ul></details></div>` : ''}
      ${this.issues.length ? html`<div class="points"><h4 class="pad sub">What the review found.${stop.words ? ' Tick what you want worked on.' : ''}</h4><ul>${all.map((x) => { const i = this.issues.indexOf(x), p = s && place(x.location, s); return html`<li>${stop.words ? html`<input type="checkbox" id="g-i${i}" data-i="${i}" ${this.picked.has(i) ? 'checked' : ''}>` : html`<i></i>`}<label for="g-i${i}"><b>${!x.severity || x.severity === 'minor' ? '' : 'Big one. '}</b>${x.description}</label>${p ? html`<button class="b" data-do="hear" data-i="${i}" data-key="g-h${i}">${I.play} ${p.from === p.to ? `Bar ${p.from}` : `Bars ${p.from}–${p.to}`}</button>` : html`<span class="small soft where">No exact place given</span>`}</li>`; })}</ul>
      ${this.issues.length > 4 ? html`<div class="pad"><button class="b bare" data-do="all" data-key="g-all">${this.more ? 'Show fewer' : `Show the other ${this.issues.length - 4}`}</button></div>` : ''}</div>` : ''}
      <div class="pad stack">${stop.words ? html`<div><label for="g-own">Anything else you want changed, in your own words</label><textarea id="g-own" rows="2" placeholder="Pin notes to bars in the bar editor, or write here about the whole piece">${this.extra || ''}</textarea></div>` : ''}
      ${(s?.asks || []).length && stop.words ? html`<p class="small"><span class="tag you">${many(s.asks.length, 'pinned note')}</span> ${s.asks.map((a) => a.where).join('; ')}</p>` : ''}
      ${hand && stop.words ? html`<p class="small"><span class="tag you">${many(hand, 'bar')} changed by hand</span> The run holds its own copy of the score, so it only gets your bars if you send them.</p>` : ''}
      ${msg ? html`<details class="small"><summary>Read exactly what the composer gets</summary><pre class="msg">${msg}</pre></details>` : ''}
      ${this.trouble ? html`<p role="alert"><span class="tag bad">Not sent</span> ${this.trouble}</p>` : ''}
      ${this.sure ? html`<div class="trial" role="alert"><p>${stop[this.sure][3]}</p><div class="row">${btn(this.sure, 'no')}<button class="b" data-do="wait" data-key="g-wait">Not yet</button></div></div>`
      : html`<div class="row">${n ? html`${btn('go', 'main', stop.go(many(n, 'change'))[0])}${btn('ok', '', hand ? `${stop.ok[0]}, without your bars` : null)}${stop.more?.[3] ? btn('more', '') : ''}` : html`${btn('ok', 'main', this.replanned ? `Write it with your ${many(this.replanned, 'change')}` : null)}${stop.more ? btn('more', '') : ''}`}${stop.quit ? btn('quit', 'no') : ''}</div>`}</div>
      <div class="pad often"><p class="small soft">How often should it stop and ask you?</p><div class="row"><div class="join" role="radiogroup" aria-label="How often it stops">${[['autopilot', 'Never'], ['copilot', 'At the big steps'], ['step', 'At every step']].map(([k, w]) => html`<button class="b" role="radio" data-do="often" data-m="${k}" data-key="g-${k}" aria-checked="${String(this.mode === k)}">${w}</button>`)}</div><button class="b" data-do="next" aria-pressed="${String(!!this.pause)}" data-key="g-next">Stop at the very next step</button></div>${this.calm ? html`<p class="small"><b>Never</b> also accepts this version now, as it is. <button class="b" data-do="never" data-key="g-never">Accept it and never stop</button></p>` : ''}</div>
      ${notes.length ? html`<details class="pad small often"><summary>${many(s.run.warnings.length, 'notice')} from the MIDI step, in ${many(notes.length, 'kind')}</summary><ul>${notes.map(([t, c]) => html`<li><b class="num">${c}×</b> ${t}</li>`)}</ul></details>` : ''}`;
  }
  draw() { const open = this.$$('details').map((d) => d.open); super.draw(); this.$$('details').forEach((d, i) => { d.open = open[i]; }); }
  post(path, body) { if (this.studio) return this.studio.send(path, body); this.dispatchEvent(new CustomEvent('request', { bubbles: true, detail: { path, body } })); return this.sendTo?.(path, body); }
  async tryTo(path, body) { this.trouble = null; this.busy = true; this.draw(); try { await this.post(path, body); return true; } catch (e) { this.trouble = e.message; return false; } finally { this.busy = false; this.draw(); } }
  async answer(b) {
    const k = b.dataset.a, a = k === 'go' ? this.stop.go('') : this.stop[k]; if (a[3] && this.sure !== k) { this.sure = k; this.draw(); return this.$('[data-do=wait]').focus(); }
    const resolution = { ...a[1], ...(k === 'go' && { directive: this.message }), ...(k === 'ok' && this.replanned && { editedSegmentPlan: this.plan }) };
    if (await this.tryTo('POST /api/gate/resolve', { gateId: this.gate.id, resolution })) { this.done = a[2]; this.studio?.stop(); if (k === 'go' && this.gate.live) this.studio?.markSent(); this.draw(); this.tell('answered', { id: this.gate.id }); }
  }
  again() { this.done = this.sure = null; this.draw(); } wait() { this.sure = null; this.draw(); }
  all() { this.more = !this.more; this.draw(); } whole() { this.studio.hearAll(); this.studio.play(0); }
  hear(b) { const s = this.studio, p = place(this.issues[+b.dataset.i].location, s); s.select(p.from, p.to, p.voices); s.playSelection(); }
  async often(b) { const m = b.dataset.m; if (m === 'autopilot' && this.mode !== m) { this.calm = true; return this.draw(); } this.calm = false; if (await this.tryTo('POST /api/gate/mode', { autonomyMode: m })) this.mode = m; this.draw(); }
  async never() { if (await this.tryTo('POST /api/gate/mode', { autonomyMode: 'autopilot' })) { this.mode = 'autopilot'; this.done = 'Accepted. The run goes on and does not stop again.'; this.draw(); this.tell('answered', { id: this.gate.id }); } }
  async next() { if (await this.tryTo('POST /api/gate/mode', { pauseAtNextBoundary: !this.pause })) this.pause = !this.pause; this.draw(); }
});
const grouped = (list) => { const m = new Map(); for (const w of list) { const k = String(w.message || w).replace(/^.*?(?:Warning|Error)[^:]*:\s*/i, '').replace(/\b(?:in )?line(?:-char)? [\d-]+:?\s*/gi, '').replace(/\d+/g, '#').slice(0, 120); m.set(k, (m.get(k) || 0) + 1); } return [...m].sort((a, b) => b[1] - a[1]).slice(0, 6); };
