import { El, html, I, define, markup, many } from '../lib/element.js';
import { prose } from '../lib/prose.js';
import { taskText } from '../lib/live.js';
// Every agent of a run, step by step: who works now, how the score moved, and only what is worth knowing. A step with nothing special is one quiet line.
// All that an agent wrote is loaded only when you press "Full log" on its step. The words come from src/console/agent-flow.js and insights.js.
const WHO = { orchestrator: 'Orchestrator', qa: 'QA', planner: 'Planner', composer: 'Composer', describer: 'Description', reader: 'Research', kit: 'Drum kit', mix: 'Mix', sounds: 'Sound designer', conductor: 'Conductor', singer: 'Singer', drummer: 'Drum specialist', critic: 'Audio critic', recorder: 'Recording' };
const WORKER = { composition: 'Composer', ornamentation: 'Ornaments', 'midi-expression': 'Expression' }, who = (a) => a.who === 'worker' ? WORKER[a.name] || 'Worker' : WHO[a.who] || a.who;
// Which step and which agent a model call belongs to: the call that is open now lights them up
const AT = { styles: ['styles'], drums: ['drums'], movements: ['movements'], plan: ['plan'], part: ['write', 'round:worker'], rewrite: ['write', 'round:worker'], describe: ['describe'], decide: ['round:orchestrator'], expression: ['round:worker'], ornament: ['round:worker'], review: ['round:qa', 'drumming:qa'], drumming: ['drumming:drummer'], sound: ['sound:mix'], synth: ['sound:sounds'], conduct: ['sound:conductor'], listen: ['listen:critic'], judge: ['listen:orchestrator'] };
const plain = (k) => k.replace(/([A-Z])/g, ' $1').replace(/_/g, ' ').toLowerCase().replace(/^./, (c) => c.toUpperCase()), sc = (x) => x == null ? '' : (+x).toFixed(1), bars = ([a, b]) => a === b ? `Bar ${a}` : `Bars ${a}–${b}`;
define('ms-flow', class extends El {
  start() { this.at = 0; if (this.waiting) this.feed(this.waiting); }
  // flow: GET /api/flow. live: lib/live.js. only: one movement, beside its score. file: the score that is open
  feed(o) { if (!this.begun) { this.waiting = { ...this.waiting, ...o }; return; } Object.assign(this, o); if (this.flow) this.draw(); }
  get move() { const l = this.flow.movements; return this.only ? l.find((m) => m.n === this.only) : l[this.at] || l[0]; }
  // The steps, with the call that is open now put in
  steps(m) {
    const l = [...(this.only || !this.flow.live && this.at ? [] : this.flow.start), ...(m?.steps || [])], c = this.live?.now, t = c && !c.job && c.task; if (!t || t.movement && m && t.movement !== m.n) return l;
    for (const a of AT[t.kind] || []) { const [kind, w] = a.split(':'), i = l.findLastIndex((s) => s.kind === kind && s.state === 'work'); if (i < 0) continue; const s = l[i], k = w ? s.agents.findIndex((x) => x.who === w) : 0; return l.with(i, { ...s, now2: taskText(t), agents: s.agents.map((x, n) => ({ ...x, state: n < k ? 'done' : n === k ? 'work' : 'wait' })) }); }
    return l;
  }
  view() {
    const f = this.flow, m = this.move, l = this.steps(m), worth = m?.worth || [], shown = this.more ? worth : worth.slice(0, 4);
    return html`<div class="wrap"><section class="know pad stack" ${worth.length || f.movements.length > 1 && !this.only ? '' : 'hidden'}>${f.movements.length > 1 && !this.only ? html`<div class="row" role="group" aria-label="Movement">${f.movements.map((x, i) => html`<button class="b" data-do="turn" data-i="${i}" data-key="f-m${i}" aria-pressed="${String(x === m)}">Movement ${x.n}${x.now != null ? html` <span class="num soft">${sc(x.now)}</span>` : ''}</button>`)}</div>` : ''}
      ${worth.length ? html`<h3 class="sub">Worth knowing</h3><ul class="notes">${shown.map((n) => this.line(n, m))}</ul>${worth.length > 4 ? html`<div><button class="b bare" data-do="all" data-key="f-all">${this.more ? 'Show fewer' : `Show ${worth.length - 4} more`}</button></div>` : ''}` : ''}</section>
      <section class="way"><h3 class="sub pad">What the agents do</h3><ol>${l.map((s) => this.step(s, m))}</ol></section></div>${this.said ? html`<p class="pad small" role="status">${this.said}</p>` : ''}`;
  }
  line(n, m) {
    const own = m?.voices.filter((v) => n.voices?.includes(v.id)).map((v) => v.id) || [];
    return html`<li class="${n.tone}"><p>${n.text}<small class="soft">${who(n)}${own.length && own.length < 4 ? `, about ${own.join(' and ')}` : ''}</small></p><div class="row">${(n.bars || []).slice(0, 2).map((b) => html`<button class="b hear" data-do="hear" data-a="${b[0]}" data-b="${b[1]}" data-f="${n.score || ''}" data-v="${own.join()}" data-key="f-${n.step || ''}h${b}${n.weight}">${I.play} ${bars(b)}</button>`)}${n.go ? html`<button class="b" data-do="go" data-to="${n.go}" data-f="${n.score || ''}" data-key="f-g${n.weight}">Try them</button>` : ''}${n.ask && n.side !== 'sound' ? html`<button class="b" data-do="fix" data-t="${n.ask}" data-f="${n.score || ''}" data-m="${m.n}" data-key="f-x${n.step || ''}${n.weight}">Fix this</button>` : ''}</div></li>`;
  }
  step(s, m) {
    const work = s.state === 'work', open = this.open === s.id, by = s.now != null && s.was != null ? +(s.now - s.was).toFixed(1) : 0, has = s.notes.length || s.log || s.score || s.again || s.kind === 'plugins' && s.list?.length || s.state === 'offer';
    const busy = this.jobs?.findLast((j) => j.status === 'running' && (s.kind === 'listen' && ['listen', 'improve'].includes(j.kind) && j.about?.score === s.again?.score || s.kind === 'plugins' && /^plugin/.test(j.kind) && j.about?.manifest === s.manifest)), st = busy ? 'work' : s.state, say = busy ? `${busy.kind === 'improve' ? 'It records, listens and changes it' : busy.kind === 'listen' ? 'It listens now' : 'Building'}` : work ? s.now2 || (s.part != null && s.parts ? `Part ${Math.min(s.part + 1, s.parts)} of ${s.parts}` : 'Working') : s.aim || (s.kind === 'plugins' && s.list?.length ? `${s.list.filter((x) => x.files.length).length} of ${s.list.length} are plugins` : '');
    return html`<li class="${st} ${open ? 'open' : ''}"><button class="step" data-do="unfold" data-id="${s.id}" data-key="f-s${s.id}" aria-expanded="${String(open)}" ${has ? '' : 'disabled'}><i></i><span class="what"><b>${s.title}</b>${say ? html`<small class="soft">${say}</small>` : ''}</span>${s.now != null ? html`<span class="mark num">${sc(s.now)}${by ? html`<small class="${by > 0 ? 'up' : 'down'}">${by > 0 ? '+' : '−'}${Math.abs(by)}</small>` : ''}</span>` : st === 'fail' ? html`<span class="tag bad">Failed</span>` : s.count ? html`<span class="mark num">${s.count}</span>` : ''}</button>
      ${work && s.agents.length > 1 ? html`<p class="who">${s.agents.filter((a) => a.state !== 'skip').map((a) => html`<span class="${a.state}">${who(a)}</span>`)}</p>` : ''}${open ? html`<div class="in stack">${s.notes.length ? html`<ul class="notes">${s.notes.map((n) => this.line({ ...n, step: `${s.id}o` }, m))}</ul>` : ''}${this.deed(s)}<div class="row">${s.score && s.score !== this.file ? html`<button class="b" data-do="go" data-to="score" data-f="${s.score}" data-key="f-o${s.id}">Open this version</button>` : ''}${s.log ? html`<button class="b bare" data-do="log" data-id="${s.id}" data-key="f-l${s.id}">Full log</button>` : ''}</div></div>` : ''}</li>`;
  }
  // What you can do yourself at a step
  deed(s) {
    const can = this.flow.can || {}, busy = this.jobs?.some((j) => j.status === 'running' && ['listen', 'improve'].includes(j.kind));
    if (s.kind === 'plugins' && s.list?.length) return html`<div class="row"><button class="b main" data-do="go" data-to="plugins" data-f="${s.score || s.patch || ''}" data-key="f-p${s.id}">Open the plugins</button></div>`;
    if (s.kind === 'sound' && s.state === 'done') return html`<div class="row"><button class="b hear" data-do="go" data-to="sounds" data-f="${s.score || s.patch || ''}" data-key="f-d${s.id}">Open the sounds</button></div>`;
    if (s.kind !== 'listen' || !s.again) return ''; if (!can.listen) return html`<p class="small soft">The audio critic needs the program agy. It is not on this computer.</p>`;
    return html`<div class="row"><button class="b ${s.state === 'offer' ? 'main' : ''}" data-do="hearIt" data-key="f-c1" ${busy || !s.again.recording ? 'disabled' : ''}>${s.state === 'offer' ? 'Listen and tell me' : 'Listen to the newest recording'}</button><button class="b" data-do="better" data-key="f-c2" ${busy || can.lacks?.length ? 'disabled' : ''}>Listen and improve it</button></div><p class="small soft">${!s.again.recording ? 'There is no recording of the whole movement yet. Record it under Save. ' : ''}${can.lacks?.length ? `To improve it by itself, this computer must be able to record. Missing: ${can.lacks.join(', ')}.` : 'Improving takes two rounds and uses your Claude plan.'}</p>`;
  }
  draw() { const t = markup(this.view()), box = this.box ??= this.insertBefore(document.createElement('div'), null); if (box.was === t) return; box.was = t; const k = document.activeElement?.dataset?.key; box.innerHTML = t; if (k && !document.activeElement?.dataset?.key) this.$(`[data-key="${CSS.escape(k)}"]`)?.focus({ preventScroll: true }); }
  turn(b) { this.at = +b.dataset.i; this.open = null; this.more = false; this.draw(); } all() { this.more = !this.more; this.draw(); } unfold(b) { this.open = this.open === b.dataset.id ? null : b.dataset.id; this.said = null; this.draw(); }
  hear(b) { const a = [+b.dataset.a, +b.dataset.b], s = this.studio; if (!s) return this.tell('go-to', { step: 'score', file: b.dataset.f || this.last, bars: a, hear: true, voices: b.dataset.v ? b.dataset.v.split(',') : null }); s.select(Math.min(a[0], s.nBars), Math.min(a[1], s.nBars), null); s.playSelection(); }
  get last() { const s = this.move?.steps.findLast((x) => x.score || x.patch); return s?.score || s?.patch; }
  go(b) { this.tell('go-to', { step: b.dataset.to, file: b.dataset.f || this.last }); }
  // Hands the agent's own full words on: to the run while it still works on this movement, or to a fork
  fix(b) { b.disabled = true; this.tell('fix', { text: b.dataset.t, file: b.dataset.f || this.last, movement: +b.dataset.m, done: (t) => { this.said = t; this.draw(); } }); }
  hearIt() { this.ask('POST /api/listen', (s) => s.again); } better() { this.ask('POST /api/listen/improve', (s) => ({ score: s.again.score, rounds: 2 })); }
  async ask(path, of) { const s = this.move.steps.find((x) => x.id === this.open); this.said = null; try { await this.call(path, of(s)); } catch (e) { this.said = e.message; } this.draw(); }
  // The full log of one step, in a window of its own
  async log(b) {
    const d = this.appendChild(document.createElement('dialog')); d.className = 'log'; d.innerHTML = markup(html`<div class="pad"><p role="status">Loading</p></div>`); d.addEventListener('close', () => { d.remove(); b.isConnected && b.focus(); }); d.addEventListener('click', (e) => { if (e.target === d || e.target.closest('[data-x]')) d.close(); }); d.showModal();
    let s; try { s = await this.call(`GET /api/flow?run=${encodeURIComponent(this.run || '')}&step=${encodeURIComponent(b.dataset.id)}`); } catch (e) { d.innerHTML = markup(html`<div class="pad stack"><p>${e.message}</p><button class="b" data-x>Close</button></div>`); return; }
    d.innerHTML = markup(html`<div class="apart pad head"><h3 class="title">${s.title}</h3><button class="b" data-x>Close</button></div>${s.agents.filter((a) => !['wait', 'skip'].includes(a.state)).map((a) => html`<section class="pad"><h4 class="sub">${who(a)}</h4>${full(a)}</section>`)}`); d.scrollTop = 0;
  }
});
// Everything one agent wrote
const block = (t, v) => v ? html`<div class="prose"><h4>${t}</h4>${prose(v, 'l').body}</div>` : '', list = (t, l, say) => l?.length ? html`<div class="prose"><h4>${t}</h4><ul>${l.map((x) => html`<li>${say(x)}</li>`)}</ul></div>` : '', at = (x) => x.time || (x.bars?.length ? x.bars.map(bars).join(', ') : x.where) || '';
const full = (a) => html`${a.scores && Object.keys(a.scores).length ? html`<ul class="scores">${Object.entries(a.scores).map(([k, v]) => html`<li><span>${plain(k)}</span><i style="--p:${v * 10}%"></i><b class="num">${v}</b></li>`)}</ul>` : ''}
  ${block('', a.summary || a.text)}${block('What it asked for', a.order)}${block('Why', a.why)}${block('What it hopes for', a.hope)}${list('Must stay', a.keep, (x) => x)}
  ${a.calls ? html`<p class="soft">${many(a.calls, 'call')}. ${a.added || a.removed ? `${many(a.added, 'setting')} put in, ${a.removed} taken out.` : ''} ${a.errors != null ? `${many(a.errors, 'error')} and ${many(a.warnings || 0, 'warning')} in the score after it.` : ''}</p>` : ''}${(a.said || []).map((t) => block('', t))}
  ${list('What is wrong', a.issues, (x) => html`<b>${x.severity || ''}</b> ${x.text} <span class="soft">${at(x)}</span>`)}${list('What is good', a.good, (x) => x.text ? html`${x.text} <span class="soft">${at(x)}</span>` : x)}${list('What it advises', a.todo, (x) => x.text)}
  ${list('What it heard, in order', a.log, (x) => html`<b class="num">${x.time || ''}</b> ${x.text} <i>${x.think || ''}</i>`)}
  ${a.voices?.length && a.who === 'mix' ? list('What each voice plays on', a.voices, (v) => html`<b>${v.name}</b> ${v.bank ? `samples: ${v.bank.replace(/_/g, ' ')}` : (v.type || '').replace(/_/g, ' ')}`) : ''}${Array.isArray(a.list) ? list('The new sounds', a.list, (x) => html`<b>${x.id}</b> for ${x.for.join(', ')}. ${x.text || ''} ${x.brief && x.brief !== x.text ? html`<i>${x.brief}</i>` : ''} ${x.quotes?.length ? html`<span class="soft">The score says: “${x.quotes.join('” “')}”</span>` : ''}`) : ''}
  ${a.notes?.length && a.who === 'conductor' ? list('What it did', a.notes, (x) => x) : ''}${list('Slow changes in the sound', a.ramps, (x) => html`<b>${bars(x.bars[0])}</b> ${x.text}`)}`;
