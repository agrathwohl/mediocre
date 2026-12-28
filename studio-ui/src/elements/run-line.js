import { El, html, I, define } from '../lib/element.js';
// Where a long run is, what it has made so far, how long is left by its own past speed, and what a repeat would cost you.
// feed() takes the [STUDIO_EVENT] lines and stages of STUDIO_CONTRACT.md.
export const STAGES = [
  { id: 'plan', name: 'Plan', gives: ['Movement plan'], ask: 'What each movement does, the voices and the drum kit' },
  { id: 'write', name: 'Write the score', gives: ['Score (.abc)', 'MIDI (.mid)'], ask: 'The notes, part by part, then the review passes' },
  { id: 'design', name: 'Design the sounds', gives: ['Sound patch (.scd)', 'List of new sounds'], ask: 'A patch in SuperCollider made from what the score asks for' },
  { id: 'sing', name: 'Sing', gives: ['Dry voice stems'], ask: 'The sung and spoken lines, with no effects on them', skip: true },
  { id: 'record', name: 'Record', gives: ['Stereo mix (24-bit)', 'One file per voice (24-bit)'], ask: 'Plays the patch and writes the audio' },
  { id: 'plugins', name: 'Make plugins', gives: ['VST3 and CLAP plugins'], ask: 'Turns the new sounds into plugins you can play' },
];
const time = (m) => m < 1 ? 'under a minute' : m < 90 ? `${Math.round(m)} min` : `${Math.floor(m / 60)} h ${Math.round(m % 60)} min`;
define('ms-run-line', class extends El {
  start() { this.moves = this.props.movements; this.at = this.props.open || 0; this.draw(); }
  state(m, id) { return m.stages[id] || { state: 'wait' }; }
  feed({ movement, stage, ...rest }) { Object.assign((this.moves[movement].stages[stage] ??= {}), rest); this.draw(); }
  usual(id) { const t = this.moves.map((m) => m.stages[id]).filter((x) => x?.state === 'done' && x.minutes).map((x) => x.minutes); return t.length ? t.reduce((a, b) => a + b) / t.length : null; }
  view() {
    const busy = this.moves.map((m, i) => [m, i]).find(([m]) => Object.values(m.stages).some((x) => x.state === 'work')), m = this.moves[this.at], pick = STAGES.find((x) => x.id === this.stage) || STAGES.find((x) => this.state(m, x.id).state === 'work') || STAGES.findLast((x) => this.state(m, x.id).state === 'done') || STAGES[0], p = this.state(m, pick.id), after = STAGES.slice(STAGES.indexOf(pick) + 1).filter((x) => this.state(m, x.id).state === 'done');
    const now = busy && STAGES.find((x) => busy[0].stages[x.id]?.state === 'work'), n = busy && busy[0].stages[now.id], usual = now && this.usual(now.id), left = n && usual ? Math.max(1, usual - (n.minutes || 0)) : null;
    return html`<div class="pad" role="status"><h3 class="title">${now ? html`${now.name}, movement ${busy[1] + 1}${n.of ? `: part ${n.part} of ${n.of}` : ''}` : 'Nothing is running'}</h3>${now ? html`<p class="soft">${n.doing || now.ask}. ${left ? `About ${time(left)} left, if it goes like movement ${busy[1] === 0 ? 2 : 1} did.` : `${time(n.minutes || 0).replace(/^u/, 'U')} so far.`}</p>` : ''}</div>
      <div class="lines">${this.moves.map((x, i) => html`<div class="mv"><p class="small"><b>${i + 1}. ${x.title}</b></p><ol>${STAGES.map((q) => { const y = this.state(x, q.id); return html`<li><button class="st ${y.state} ${i === this.at && q === pick ? 'on' : ''}" data-do="open" data-m="${i}" data-s="${q.id}" data-key="r-${i}${q.id}" aria-label="${q.name}: ${{ done: 'done', work: 'working', wait: 'not started', old: 'out of date', fail: 'failed', skip: 'left out' }[y.state]}"><i style="--p:${y.state === 'work' && y.of ? (y.part - .5) / y.of * 100 : y.state === 'done' || y.state === 'old' ? 100 : y.state === 'work' ? 12 : 0}%"></i><span>${q.name}</span><small>${{ done: y.minutes ? time(y.minutes) : 'done', work: 'working', wait: 'later', old: 'out of date', fail: 'failed', skip: 'left out' }[y.state]}</small></button></li>`; })}</ol></div>`)}</div>
      <div class="pad stack"><div class="apart"><div><h4 class="sub">${pick.name}, movement ${this.at + 1}</h4><p class="small soft">${p.note || pick.ask}</p></div></div>
      ${p.state === 'fail' ? html`<p><span class="tag bad">Failed</span> ${p.why}</p>` : ''}
      ${p.state === 'done' || p.state === 'old' ? html`<ul class="gives">${pick.gives.map((g) => html`<li><span>${g}</span><button class="b" data-do="take" data-g="${g}" data-key="r-t${g}">${I.down} Take it</button></li>`)}</ul>` : ''}
      ${this.sure === pick.id ? html`<div class="trial" role="alert"><p><b>Doing this step again replaces its result.</b> ${after.length ? `${after.map((x) => x.name).join(', ')} ${after.length === 1 ? 'was' : 'were'} made from the old one, so ${after.length === 1 ? 'it is' : 'they are'} marked out of date. Nothing else is touched, and the score is not written again.` : 'Nothing after it is affected.'}${pick.id === 'sing' ? ' This sends the lyrics to ElevenLabs and uses your credits there.' : ''}${this.usual(pick.id) ? ` It took ${time(this.usual(pick.id))} last time.` : ''}</p><div class="row"><button class="b main" data-do="redo" data-key="r-yes">Do it again</button><button class="b" data-do="no" data-key="r-no">Leave it</button></div></div>`
      : html`<div class="row">${['done', 'old', 'fail'].includes(p.state) ? html`<button class="b" data-do="ask" data-s="${pick.id}" data-key="r-again">Do only this step again</button>` : ''}${p.state === 'work' ? html`<button class="b no" data-do="stop" data-key="r-stop">Stop after this part</button>` : ''}${p.state === 'wait' ? html`<p class="small soft">Starts when the step before it is done.</p>` : ''}</div>`}</div>`;
  }
  open(b) { this.at = +b.dataset.m; this.stage = b.dataset.s; this.sure = null; this.draw(); } ask(b) { this.sure = b.dataset.s; this.stage = b.dataset.s; this.draw(); } no() { this.sure = null; this.draw(); }
  redo() { const m = this.moves[this.at], i = STAGES.findIndex((x) => x.id === this.sure); STAGES.slice(i + 1).forEach((x) => { if (m.stages[x.id]?.state === 'done') m.stages[x.id].state = 'old'; }); m.stages[this.sure] = { state: 'work', minutes: 0 }; this.request({ design: 'POST /api/jobs/sc3', sing: 'POST /api/jobs/sc3', record: 'POST /api/jobs/capture' }[this.sure] || 'POST /api/jobs/enhance', this.sure === 'record' ? { scriptRelPath: m.script } : { abcRelPath: m.abc, ...(this.sure === 'sing' && { paidSinging: true }) }); this.sure = null; this.draw(); }
  stop() { this.request('POST /api/gate/mode', { pauseAtNextBoundary: true }); this.tellUser('It stops after this part. Everything so far is kept.'); }
  take(b) { this.request('GET /api/file', { what: b.dataset.g, movement: this.at + 1 }); b.textContent = 'Asked for it'; }
  request(path, body) { this.dispatchEvent(new CustomEvent('request', { bubbles: true, detail: { path, body } })); }
  tellUser(t) { const m = this.moves[this.at]; for (const x of Object.values(m.stages)) if (x.state === 'work') x.doing = t.replace(/\.$/, ''); this.draw(); }
});
