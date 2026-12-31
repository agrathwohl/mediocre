/**
 * MEDIOCRE Studio — picks out of all that the agents wrote the few things worth knowing, each in one short line.
 * No model is asked: a line is here only when a number moved, something is wrong, or something can be heard. A quiet step gives nothing.
 *
 * A line: { tone: good | bad | info, who, text, bars, voices, weight, ask }   ask: the agent's own full words, to hand on when you want it fixed
 */
const SAID = { technical: 'correct notation', musical: 'musical quality', fusion: 'the mix of the two styles', technique_fidelity: 'true technique', modern_presence: 'the modern style', score_to_audio_fidelity: 'keeping to the score', timbral_authenticity: 'the character of the sounds', vocal_and_ensemble_fit: 'how the voices fit together' };
const plain = (k) => SAID[k.replace(/([A-Z])/g, '_$1').toLowerCase()] || k.replace(/([A-Z])/g, ' $1').replace(/_/g, ' ').toLowerCase().trim();
const num = (x) => String(+Number(x).toFixed(1));
const HEAVY = /^(critical|major|high)$/i;

/** The first thought of a long text, without its markup, cut at a natural place */
export function short(text, most = 120) {
  const t = String(text || '').replace(/```[\s\S]*?```/g, ' ').split(/\n\s*\n/).map((p) => p.trim()).find((p) => p && !/^(#|[A-Z\s]{8,}$|\|)/.test(p)) || '';
  const flat = t.replace(/[*_`#]+/g, '').replace(/^\s*(?:[-•]|\d+[.)])\s+/, '').replace(/\s+/g, ' ').trim();
  const one = /^.{12,}?[.!?](?=\s+["“(]?[A-Z\d]|$)/.exec(flat)?.[0] || flat;
  if (one.length <= most) return one.replace(/[.;:]$/, '');
  const cut = one.slice(0, most), at = Math.max(cut.lastIndexOf('; '), cut.lastIndexOf(': '), cut.lastIndexOf(' — '), cut.lastIndexOf(', '), cut.lastIndexOf(' ('));
  return at > most * 0.45 ? cut.slice(0, at) : `${cut.slice(0, cut.lastIndexOf(' ')).replace(/[,;:]$/, '')}…`;
}

/** Codes of the checking tools in plain words */
const CODES = [[/STUCK_?NOTES?|unclosed note-?on/i, 'Some notes never stop'], [/OVERLAP(?:PING)?_?NOTES?/, 'Some notes of one voice run into each other'], [/BAR_?LENGTH|BARLEN/, 'Some bars have the wrong length']];
const CC = [[/\bCC ?11\b/g, 'the loudness'], [/\bCC ?7\b/g, 'the volume'], [/\bCC ?10\b/g, 'the left-right place'], [/\bCC ?91\b/g, 'the echo']];
const said = (t) => { const s = short(t); return CODES.find(([k]) => k.test(s))?.[1] || CC.reduce((x, [k, w]) => x.replace(k, w), s).replace(/^./, (c) => c.toUpperCase()); };
const heavy = (who, issues) => (issues || []).filter((x) => HEAVY.test(x.severity || '')).slice(0, 3).map((x, i) => ({ tone: 'bad', who, text: said(x.text), bars: x.bars, voices: x.voices || [], weight: 70 - i, ask: x.text, side: x.fix || 'notes' }));

/** How a score moved, only when it moved enough to hear or care */
function moved(who, a, was) {
  const out = [];
  if (a.avg == null) return out;
  const by = a.was != null ? a.avg - a.was : 0, each = Object.entries(a.scores || {}).filter(([k]) => was?.[k] != null).map(([k, v]) => [k, v - was[k], v]).sort((x, y) => y[1] - x[1]);
  if (Math.abs(by) >= 0.15) {
    const most = by > 0 ? each[0] : each.at(-1), told = most && Math.abs(most[1]) >= 0.5 && Math.sign(most[1]) === Math.sign(by);
    out.push({ tone: by > 0 ? 'good' : 'bad', who, text: `The score went ${by > 0 ? 'up' : 'down'} from ${num(a.was)} to ${num(a.avg)}${told ? `, mostly in ${plain(most[0])}` : ''}`, weight: 60 + Math.min(20, Math.abs(by) * 10) });
  }
  const fell = each.at(-1);
  if (by > -0.15 && fell && fell[1] <= -0.7) out.push({ tone: 'bad', who, text: `${plain(fell[0]).replace(/^./, (c) => c.toUpperCase())} got worse: ${num(fell[2] - fell[1])} to ${num(fell[2])}`, weight: 58 });
  if (a.was == null) { const [k, v] = Object.entries(a.scores || {}).sort((x, y) => x[1] - y[1])[0] || []; if (v != null && v <= 7 && a.avg - v >= 0.8) out.push({ tone: 'bad', who, text: `Weakest point: ${plain(k)}, ${num(v)} of 10`, weight: 50 }); }
  return out;
}

const OF = {
  round(s, before) {
    const by = (w) => s.agents.find((a) => a.who === w) || {}, qa = by('qa'), work = by('worker'), out = [...moved('qa', qa, before?.scores), ...heavy('qa', qa.issues)];
    if (work.errors) out.push({ tone: 'bad', who: 'worker', text: `The score has ${work.errors} ${work.errors === 1 ? 'error' : 'errors'}: ${short(String(work.sample?.[0]?.message || work.sample?.[0] || ''), 80)}`.replace(/: $/, ''), weight: 80 });
    if (/fail/i.test(qa.verdict || '')) out.push({ tone: 'bad', who: 'qa', text: 'It did not pass the check', weight: 78 });
    return out;
  },
  drumming(s) {
    const qa = s.agents.find((a) => a.who === 'qa') || {};
    if (s.why) return [{ tone: 'bad', who: 'drummer', text: `The drum pass broke: ${short(s.why, 90)}`, weight: 55 }];
    if (qa.kept === false) return [{ tone: 'info', who: 'drummer', text: `The new drums were not used: the score would go from ${num(qa.was)} to ${num(qa.avg)}`, weight: 45 }];
    return qa.kept && qa.avg - qa.was >= 0.1 ? [{ tone: 'good', who: 'drummer', text: `The new drums lift the score from ${num(qa.was)} to ${num(qa.avg)}`, weight: 55 }] : [];
  },
  sound(s) {
    const by = (w) => s.agents.find((a) => a.who === w) || {}, list = by('sounds').list || [], out = [];
    if (s.state === 'fail') return [{ tone: 'bad', who: 'sounds', text: 'The sounds were not finished', weight: 85 }];
    for (const x of list.filter((d) => d.proof && d.proof.ok === false).slice(0, 2)) out.push({ tone: 'bad', who: 'sounds', text: `${x.id.replace(/_/g, ' ')} failed its sound test${x.proof.reason ? `: ${short(x.proof.reason, 70)}` : ''}`, weight: 75 });
    const n = list.filter((x) => x.kind === 'sound').length, f = list.length - n, many = (c, w) => `${c} new ${w}${c === 1 ? '' : 's'}`;
    if (s.state === 'done' && list.length) out.push({ tone: 'good', who: 'sounds', text: `${[n && many(n, 'instrument'), f && many(f, 'effect')].filter(Boolean).join(' and ')} made for this movement`, weight: 57, go: 'plugins' });
    const said = list.flatMap((x) => (x.quotes || []).map((q) => [x, String(q).replace(/^["“]|["”]$/g, '').trim()])).filter(([, q]) => q.length <= 80 && !/\d/.test(q) && q.split(/\s+/).length > 2).sort((a, b) => a[1].length - b[1].length)[0];
    if (said) out.push({ tone: 'info', who: 'sounds', text: `“${said[1]}” in the score became the ${said[0].kind === 'sound' ? 'instrument' : 'effect'} ${said[0].id.replace(/_/g, ' ')}`, weight: 40, go: 'plugins' });
    return out;
  },
  record(s) {
    const a = s.agents[0] || {}, out = [];
    if (a.dead > 0) out.push({ tone: 'bad', who: 'recorder', text: `${a.dead} ${a.dead === 1 ? 'minute' : 'minutes'} of the recording ${a.dead === 1 ? 'is' : 'are'} silent`, weight: 90 });
    if (a.peak != null && a.peak >= -0.05) out.push({ tone: 'bad', who: 'recorder', text: 'The recording is too loud and clips', weight: 72 });
    return out;
  },
  listen(s, before) {
    if (s.state === 'fail' && !s.agents.length) return [{ tone: 'bad', who: 'critic', text: `It could not listen: ${short(s.why || 'no reason was given', 90)}`, weight: 75 }];
    const by = (w) => s.agents.find((a) => a.who === w) || {}, a = by('critic'), d = by('orchestrator'), out = [...moved('critic', { ...a, was: before?.avg }, before?.scores), ...heavy('critic', a.issues).map((x) => ({ ...x, weight: x.weight + 8 }))];
    if (a.good?.[0]) out.push({ tone: 'good', who: 'critic', text: `Best moment: ${short(a.good[0].text, 100)}`, bars: a.good[0].bars, weight: 52 });
    if (d.error) out.push({ tone: 'bad', who: 'orchestrator', text: `The change after listening broke: ${short(d.error, 80)}`, weight: 74 });
    return out;
  },
};

/** The lines of one step. before: the scores of the step of the same kind before it */
export function notable(step, before = null) {
  return (OF[step.kind]?.(step, before) || []).map((x) => ({ bars: [], voices: [], ...x, score: step.score || step.patch || null }));
}

/** What a step set out to do, in a few words, for the list of steps */
export function aimOf(step) {
  const by = (w) => step.agents.find((a) => a.who === w) || {}, d = by('orchestrator');
  if (step.kind === 'round') return d.order ? short(d.order, 100) : null;
  if (step.kind === 'listen') return d.action ? d.action === 'accept' ? 'Accepted as it is' : `${d.action === 'revise_sc3' ? 'Changes the sounds' : 'Changes the notes'}: ${short(d.order, 90)}` : null;
  return null;
}

/** The few lines for a whole movement: only of the newest check, sounds and listening, because older faults may be mended */
export function worthKnowing(steps) {
  const last = (kinds) => steps.findLast((s) => kinds.includes(s.kind) && s.notes?.length && s.state !== 'work'), l = [last(['round']), last(['drumming']), last(['sound']), last(['record']), last(['listen'])].filter(Boolean);
  return l.flatMap((s) => s.notes.map((n) => ({ ...n, step: s.id }))).sort((a, b) => b.weight - a.weight);
}
