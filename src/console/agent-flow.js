/**
 * MEDIOCRE Studio — what every agent of a run decided, did and thought, step by step, in the order it happened.
 *
 * Read from the files next to the score (STUDIO_CONTRACT.md). `_session.json` is only written when all rounds of a movement are over,
 * so while they run the same facts come from ./logs/trace.log. Changes nothing.
 *
 * A step: { id, kind, title, state: done | work | wait | fail | skip, agents: [{ who, state, ... }] }. The kinds of a movement:
 *   plan, write, describe, round (one for each improve round), sound (first after round 1 with --web, then for the final score), drums, record, listen, plugins
 */
import fs from 'fs';
import path from 'path';
import { reviewOf } from './review.js';
import { readShelf } from './plugin-shelf.js';
import { readTakes } from './takes.js';
import { aimOf, notable, worthKnowing } from './insights.js';
import { movementOf, movementStem, versionName } from './version-name.js';

const json = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf-8')); } catch { return null; } };
const mean = (o) => { const l = Object.values(o || {}).map(Number).filter(Number.isFinite); return l.length ? +(l.reduce((a, b) => a + b, 0) / l.length).toFixed(2) : null; };
const words = (d) => String(d || '').trim();

/** "bars 1-23 and 49-75 (segments 1 and 2)" → [[1, 23], [49, 75]]. Without bars, the bars of the parts it names */
export function placesIn(text, plan) {
  const spans = (word) => [...String(text || '').matchAll(new RegExp(`\\b${word}s?\\.?\\s+(\\d+(?:\\s*(?:-|–|—|to|,|and|&|;)+\\s*\\d+)*)`, 'gi'))]
    .flatMap((m) => m[1].split(/\s*(?:,|;|&|\band\b)\s*/)).map((s) => s.match(/\d+/g)?.map(Number)).filter(Boolean).map(([a, b = a]) => (b < a ? [a, a] : [a, b]));
  const bars = spans('bar');
  if (bars.length || !plan) return bars.slice(0, 6);
  const at = []; let bar = 1;
  for (const s of plan.segments || []) { at.push([bar, bar + (+s.bars || 1) - 1]); bar += +s.bars || 1; }
  return spans('(?:seg(?:ment)?|part)').flatMap(([a, b]) => (at[a - 1] && at[b - 1] ? [[at[a - 1][0], at[b - 1][1]]] : [])).slice(0, 6);
}

/** "01:10" or "01:10–01:32" in a recording → bars. lead: where bar 1 is in it */
export function barsAt(stamp, barTimes, lead = 0) {
  const t = [...String(stamp || '').matchAll(/(\d+):(\d\d)(?::(\d\d))?/g)].map((m) => (m[3] ? +m[1] * 3600 + +m[2] * 60 + +m[3] : +m[1] * 60 + +m[2]) - lead);
  if (!t.length || !barTimes?.length) return [];
  const bar = (x) => { let i = 0; while (i < barTimes.length - 1 && barTimes[i + 1].t0 <= x + 1e-3) i++; return i + 1; };
  return [[bar(t[0]), Math.max(bar(t[0]), bar(t[1] ?? t[0]))]];
}

const HARD = { critical: 0, major: 1, high: 1, moderate: 2, medium: 2, minor: 3, low: 3 };
const byWeight = (key) => (a, b) => (HARD[a[key]] ?? 2) - (HARD[b[key]] ?? 2);

function review(qa, plan) {
  if (!qa) return null;
  const r = reviewOf(qa), voices = (plan?.voices || []).map((v) => String(v.id));
  const who = (t) => voices.filter((id) => new RegExp(`(?<![\\w-])${id.replace(/[^\w]/g, '\\$&')}(?![\\w-])`).test(t || ''));
  const place = (t) => ({ bars: placesIn(t, plan), voices: who(t) });
  return {
    verdict: r.verdict, summary: r.summary, scores: r.scores, avg: qa.avgScore != null ? +Number(qa.avgScore).toFixed(2) : mean(r.scores),
    issues: r.issues.map((x) => { const at = place(x.location); return { area: x.area, severity: x.severity, text: x.description, where: x.location || null, ...(at.bars.length ? at : place(x.description)) }; }).sort(byWeight('severity')),
    good: (qa.strengths || []).map((t) => (typeof t === 'string' ? t : t?.description || '')).filter(Boolean),
    todo: (qa.recommendations || []).map((x) => (typeof x === 'string' ? { text: x } : { text: x.action || '', priority: x.priority, area: x.category, gain: x.expectedImprovement })).map((x) => ({ ...x, ...place(x.text) })).sort(byWeight('priority')),
  };
}

const decided = (d) => d && ({ action: d.action, to: d.agent || null, why: words(d.reasoning), order: words(d.directive), parts: d.segments || [], hope: words(d.expectedImprovement) });

/** What the worker of a round did, from its calls: the settings it put in and took out, and what it said when a part was ready */
function worked(calls) {
  if (!calls?.length) return null;
  const tools = calls.flatMap((c) => c.toolCalls || []), n = (name) => tools.filter((t) => t.startsWith(name)).length;
  return {
    calls: calls.length, added: n('insert_directive'), removed: n('remove_directive'), checked: n('validate'),
    said: calls.filter((c) => !c._parsedObj && c._fullText && !/^\s*[{[]/.test(c._fullText) && !/^(X:|\[?V:|%)/m.test(c._fullText)).map((c) => c._fullText.replace(/^--- tool result \[[\s\S]*?(?=^--- tool result \[|^[A-Z*#])/gm, '').trim()).filter(Boolean),
    bars: calls.reduce((a, c) => a + (c._parsedObj?.voices?.[0]?.notes?.length || 0), 0),
  };
}

/** The rounds as the trace tells them, for one movement */
function fromTrace(calls) {
  const rounds = [], drums = { work: [], qa: [] }; let now = null, over = false, ended = null;
  for (const c of calls) {
    if (c.stage === 'orchestrator') {
      over = false;
      if (c._parsedObj?.action === 'done') { ended = decided(c._parsedObj); now = null; continue; }
      if (!c._parsedObj) { now = { open: true, work: [] }; rounds.push(now); continue; }
      now = { decision: decided(c._parsedObj), work: [], qa: null }; rounds.push(now);
    } else if (c.stage === 'worker_drums') { over = true; drums.work.push(c); }
    else if (c.stage === 'workers') (over || !now || now.qa ? drums.work : now.work).push(c);
    else if (c.stage === 'qa_critic') { if (!over && now && !now.qa) { now.qa = c._parsedObj; now.judging = !c._parsedObj; } else drums.qa.push(c._parsedObj); }
  }
  return { rounds, drums, ended };
}

/** Everything the sound step of one score did: mix, new sounds with their proof, the moves the score asks for, singing, patch */
function soundStep({ dir, rel, calls, live, plan }, stem, first) {
  const at = path.join(dir, stem), run = json(`${at}_studio_run.json`), has = (end) => fs.existsSync(at + end), stage = run?.stage;
  if (!run && !has('.scd')) return null;
  const made = has('.scd') && (!run || ['patch_generated', 'rendered'].includes(stage)), step = (s) => run?.stages?.find((x) => x.stage === s)?.at;
  const from = Date.parse(run?.startedAt), to = Date.parse(step('sc3_planned')) || Infinity, own = run ? calls.filter((c) => Date.parse(c.time) >= from && Date.parse(c.time) <= to + 1000) : [];
  const mix = own.findLast((c) => c.stage === 'sc3_mix_agent' && c._parsedObj)?._parsedObj, meta = json(`${at}_sc3_meta.json`), old = json(`${at}_bespoke_manifest.json`);
  const manifest = old && (!run || made || Date.parse(old.generatedAt) >= from) ? old : null, name = (vi) => (vi < 0 ? 'The whole mix' : meta?.voices?.[vi]?.name || plan?.voices?.[vi]?.name || `Voice ${vi + 1}`);
  const brief = (d) => mix?.customVoiceSpecs?.find((x) => x.vi === d.vi)?.designBrief;
  const sounds = manifest ? [
    ...(manifest.customVoiceDefs || []).map((d) => ({ kind: 'sound', def: d.defName, id: d.defName, for: [d.voiceName || name(d.vi)], text: d.description, brief: d.designBrief || brief(d), quotes: d.scoreQuotes || [], proof: d.proof || null, bank: d.usesSampleBank || null })),
    ...(manifest.customFxChains || []).map((d) => ({ kind: 'effect', def: d.defName, id: d.id || d.defName, for: (d.targetVis || []).map(name), key: d.sidechainVi != null ? name(d.sidechainVi) : null, text: d.description, brief: d.designBrief, quotes: d.scoreQuotes || [], proof: d.proof || null })),
  ] : own.filter((c) => c.stage === 'sound_designer' && c._parsedObj).map((c) => ({ kind: /fx/i.test(c._parsedObj.defName) ? 'effect' : 'sound', def: c._parsedObj.defName, id: c._parsedObj.defName, for: [], text: c._parsedObj.description, quotes: [], proof: null }));
  const con = manifest?.conductorSummary, live3 = own.filter((c) => c.stage === 'conductor' && c._parsedObj).map((c) => c._parsedObj), sung = (run?.counts?.elevenLabsMusicSections || 0) + (run?.counts?.elevenLabsClips || 0);
  const wanted = (mix?.customVoiceSpecs?.length || 0) + (mix?.customFxChains?.length || 0), busy = !made && live, on = (done, now) => (done ? 'done' : busy && now ? 'work' : busy ? 'wait' : 'fail');
  const planned = !!step('sc3_planned') || made;
  return {
    id: `sound-${stem}`, kind: 'sound', first: !!first, stem, title: first ? 'First sounds, made after round 1' : 'Make the sounds', state: made ? 'done' : busy ? 'work' : 'fail',
    startedAt: run?.startedAt || null, at: step('patch_generated') || null, patch: has('.scd') ? rel(`${at}.scd`) : null, score: has('.abc') ? rel(`${at}.abc`) : null, manifest: old ? rel(`${at}_bespoke_manifest.json`) : null,
    agents: [
      { who: 'mix', state: on(mix || planned, true), text: words(mix?.mixNotes), singing: words(mix?.vocalStrategy), room: mix?.fxStyle || run?.stages?.find((x) => x.stage === 'sc3_planned')?.fxStyle || null, voices: (mix?.voices || []).map((v) => ({ name: name(v.vi), bank: v.bank || null, type: v.archetype || null })) },
      { who: 'sounds', state: planned && !sounds.length ? 'skip' : on(planned, !!mix), list: sounds, wanted },
      { who: 'conductor', state: con || live3.length ? on(planned, true) : planned ? 'skip' : on(false, !!mix && sounds.length >= wanted), read: con?.directivesRead ?? null, skipped: con?.ignoredEditorialCount ?? null, moves: manifest?.automationRamps?.length ?? live3.reduce((a, x) => a + (x.ramps?.length || 0), 0), cues: con?.cuesAdded ?? live3.reduce((a, x) => a + (x.cues?.length || 0), 0), notes: con?.summaries || live3.map((x) => x.summary).filter(Boolean),
        ramps: (manifest?.automationRamps || []).filter((r) => r.reason).map((r) => ({ bars: [[r.barStart, r.barEnd]], text: r.reason, param: r.param })) },
      { who: 'singer', state: sung ? 'done' : planned ? 'skip' : 'wait', count: sung },
    ],
  };
}

const SIDE = { sc3: 'sound', composition: 'notes' };
/** One listening: what the audio critic heard, and what the orchestrator did with it */
function heard({ dir, rel, leadOf }, { critique, meta, decision, stem, at, error }, n) {
  const times = json(path.join(dir, `${stem}_sc3_meta.json`))?.barTimes, lead = leadOf(stem, meta?.audioPath), place = (t) => ({ time: t || null, bars: barsAt(t, times, lead) });
  const q = critique || {}, m = meta?.dspMetrics || {}, file = (end) => (fs.existsSync(path.join(dir, stem + end)) ? rel(path.join(dir, stem + end)) : null), d = decision;
  return {
    id: `listen-${stem}-${n}`, kind: 'listen', n, stem, at, title: n > 1 ? `Listen again (${n})` : 'Listen to the recording', state: error ? 'fail' : 'done', score: file('.abc'), report: file('_critic.md'),
    agents: [
      { who: 'critic', state: 'done', verdict: q.verdict, summary: words(q.summary), scores: q.scores || {}, avg: mean(q.scores), measured: { seconds: m.durationSec ?? null, loudness: m.integratedLufs ?? null, range: m.loudnessRangeLu ?? null, peak: m.truePeakDbfs ?? null, silences: m.silenceGapsOver3s?.length ?? m.silenceGapsOver3s ?? null },
        issues: (q.sonicIssues || []).map((x) => ({ area: x.category, severity: x.severity, text: x.description, fix: SIDE[x.fixTarget] || x.fixTarget || null, voices: [], ...place(x.timestamp) })).sort(byWeight('severity')),
        good: (q.highlights || []).map((x) => ({ text: x.description, ...place(x.timestamp) })),
        todo: (q.recommendations || []).map((x) => ({ text: x.action, priority: x.priority, side: SIDE[x.target] || x.target || null, gain: x.expectedAudibleImprovement, bars: placesIn(x.action), voices: [] })).sort(byWeight('priority')),
        log: (q.chronologicalListeningLog || []).map((x) => ({ part: x.section, text: x.whatIsHeard, think: x.assessment, ...place(x.timestamp) })) },
      ...(d ? [{ who: 'orchestrator', state: error ? 'fail' : 'done', action: d.action, why: words(d.reasoning), order: words(d.directive), parts: d.segments || [], hope: words(d.expectedAudibleFix), keep: d.preserveHighlights || [], error: error || null }] : []),
    ],
  };
}

function listening(ctx, base) {
  const { dir, files, calls, live } = ctx, out = [], own = (end) => files.filter((f) => f.endsWith(end) && movementStem(f.slice(0, -end.length)) === base);
  const past = own('_audio_review_history.json').map((f) => json(path.join(dir, f))).filter(Boolean), stemOf = (p) => path.basename(String(p || ''), '.abc');
  let last = 0;
  for (const h of past) {
    if (h.criticSkipped) out.push({ id: `listen-${base}-none`, kind: 'listen', n: 1, title: 'Listen to the recording', state: 'fail', why: h.criticError, agents: [] });
    for (const x of h.history || []) {
      const s = stemOf(x.abcPath), now = json(path.join(dir, `${s}_critic.json`)), at = Date.parse(x.at) || 0;
      out.push(heard(ctx, { critique: x.critique, decision: x.decision, stem: s, at: x.at, error: x.revisionError, meta: JSON.stringify(now?.critique) === JSON.stringify(x.critique) ? now.meta : null }, out.length + 1)); last = Math.max(last, at);
    }
  }
  const judged = calls.filter((c) => c.stage === 'audio_decision' && c._parsedObj);
  for (const f of own('_critic.json')) {   // a listening that no history tells of yet: of now, or one that you asked for
    const c = json(path.join(dir, f)), at = Date.parse(c?.meta?.at) || fs.statSync(path.join(dir, f)).mtimeMs; if (!c?.critique || at <= last) continue;
    const d = live && judged.find((x) => Date.parse(x.time) >= at);
    out.push(heard(ctx, { critique: c.critique, meta: c.meta, stem: f.slice(0, -'_critic.json'.length), at: new Date(at).toISOString(), decision: d?._parsedObj }, out.length + 1));
  }
  return out;
}

/**
 * @param {Object} o
 * @param {string} o.rootDir
 * @param {Object} o.run - one entry of discoverRuns()
 * @param {Object} o.state - of buildConsoleState(), for the same run
 * @param {Array} o.calls - the calls of parseTraceLogFull() that belong to this run, each with its `time`
 * @param {Object} [o.asked] - what the command of the run in this process asks for: { rounds, sound, record, listen, plugins }
 */
export function buildAgentFlow({ rootDir, run, state, calls, asked = {} }) {
  const dir = run.dir, rel = (abs) => path.relative(rootDir, abs).split(path.sep).join('/'), stamp = run.filename?.match(/-(\d{10,})$/)?.[1], all = fs.readdirSync(dir).sort();
  const alone = all.filter((f) => f.endsWith('_process.json')).length < 2, files = all.filter((f) => !stamp || alone || f.includes(stamp)), live = !!state.isLive;
  // Where bar 1 is in a recording. One of a few bars begins later in the piece
  const leadOf = (stem, wav) => { const id = /studio_takes[\\/][^\\/]+[\\/]([^\\/]+)[\\/]/.exec(wav || '')?.[1], f = json(path.join(dir, 'studio_takes', stem, ...(id ? [id, 'take.json'] : ['first.json']))); return (f?.lead > 0 ? f.lead : 0) - (id && f?.start || 0); };
  const plans = state.segmentPlans || [], moves = state.movementPlan?.movements || [], secs = (l) => Math.round(l.reduce((a, c) => a + (c.seconds || 0), 0)) || null, of = (stage, m) => calls.filter((c) => c.stage === stage && (!m || c.movement === m));
  const scores = files.filter((f) => f.endsWith('.abc')).map((f) => ({ f, m: movementOf(f), ...versionName(f) }));
  const count = Math.max(moves.length, asked.movements || 0, 1, ...plans.map((p) => p.movement), ...scores.map((x) => x.m)), fin = (m) => scores.filter((x) => x.m === m && x.order >= 2e6 && x.order < 3e6).sort((a, b) => a.order - b.order);
  const writing = Array.from({ length: count }, (_, i) => i + 1).find((m) => !fin(m).length);   // the movement the composer is at
  const early = (id, who, title, has, stage, before = true) => ({ id, kind: id, title, state: has ? 'done' : live && before ? 'work' : live ? 'wait' : 'skip', seconds: secs(of(stage)), agents: [{ who, state: has ? 'done' : live && before ? 'work' : 'wait', text: has || '' }] });
  const kit = state.drumPrescription, read = state.genreResearch?.markdown, some = plans.length > 0;
  const start = [
    early('styles', 'reader', 'Study the two styles', read && `${read.length.toLocaleString('en')} characters about ${state.run?.classicalGenre || 'the first style'} and ${state.run?.modernGenre || 'the second style'}.`, 'genre_research'),
    early('drums', 'kit', 'Choose the drums', kit && (kit.noDrums ? 'No drums in this piece.' : `${kit.drumKit?.length || 0} drum sounds. ${words(kit.reasoning)}`), 'drum_arranger', !!read),
    ...(count > 1 || moves.length ? [early('movements', 'planner', 'Plan the movements', moves.length && `${moves.length} ${moves.length === 1 ? 'movement' : 'movements'}. ${words(state.movementPlan.overallArc)}`, 'movement_planner', !!kit)] : []),
  ].map((s) => (some && s.state === 'work' ? { ...s, state: 'skip', agents: [] } : s));   // a run without this step goes on past it

  const movements = Array.from({ length: count }, (_, i) => {
    const m = i + 1, plan = plans.find((p) => p.movement === m), mine = scores.filter((x) => x.m === m && x.order < 3e6), final = fin(m).at(-1), here = live && writing === m, own = calls.filter((c) => c.movement === m), ctx = { dir, rel, files, calls, live, plan, leadOf };
    const base = movementStem((mine[0]?.f || files.find((f) => movementOf(f) === m && /(?:_session\.json|\.scd)$/.test(f))?.replace(/(?:_session\.json|\.scd)$/, '.abc') || '').replace(/\.abc$/, '').replace(/_(?:partial|drums(?:_rejected)?|session)$/, '')), first = mine.find((x) => x.order === 0), partial = mine.find((x) => x.order === -1), at = (end) => { const f = path.join(dir, base + end); return base && fs.existsSync(f) ? f : null; };
    const session = at('_session.json') && json(at('_session.json')), steps = [], add = (x) => { if (x) steps.push(x); }, file = (order) => { const v = mine.find((x) => x.order === order); return v ? rel(path.join(dir, v.f)) : null; };
    const st = (done, now, wait = 'wait') => (done ? 'done' : here && now ? 'work' : live ? wait : m === writing && !scores.some((x) => x.m > m) ? 'fail' : 'skip');

    const parts = plan?.segments?.length || 0, wrote = first || final ? parts : partial ? (fs.readFileSync(path.join(dir, partial.f), 'utf-8').match(/^% SEGMENT \d+:/gm) || []).length : 0;
    if (plan || mine.length || live) add({ id: `plan-${m}`, kind: 'plan', title: 'Plan the parts', state: st(plan || mine.length, some || kit), seconds: secs(own.filter((c) => c.stage === 'segment_planner')), agents: [{ who: 'planner', state: st(plan || mine.length, some || kit), text: plan ? `${plan.voices.length} voices, ${parts} parts, ${plan.segments.reduce((a, x) => a + (+x.bars || 0), 0)} bars.` : '' }] });
    if (plan || mine.length || live) add({ id: `write-${m}`, kind: 'write', title: 'Write the notes', state: st(first || final, plan), seconds: secs(own.filter((c) => c.stage === 'composer')), score: file(0) || file(-1), part: wrote, parts, agents: [{ who: 'composer', state: st(first || final, plan), text: parts ? first || final ? `All ${parts} parts are written.` : `${wrote} of ${parts} parts are written.` : '' }] });
    const about = state.descriptions?.find((d) => d.movement === m), told = words(about?.section6);
    if (about || first || live && !final) add({ id: `describe-${m}`, kind: 'describe', title: 'Say how it should sound', state: st(about, first), seconds: secs(own.filter((c) => c.stage === 'description')), agents: [{ who: 'describer', state: st(about, first), text: told }] });

    // The improve rounds. After the first one a run with --web already makes the sounds, so that you hear the real thing during the next ones
    const seen = fromTrace(own), log = session?.sessionLog || [], n = Math.max(log.length, seen.rounds.length), max = session?.maxIterations || asked.rounds || n, open = !session && here;
    for (let r = 0; r < n; r++) {
      const s = log[r], t = seen.rounds[r], d = s ? decided(s.orchestrator) : t.decision, qa = review(s?.qa || t?.qa, plan), work = worked(t?.work), was = r ? mean(log[r - 1]?.qa?.scores || seen.rounds[r - 1]?.qa?.scores) : null, saved = file(r + 1), last = r === n - 1;
      const state = qa ? 'done' : open && last ? 'work' : 'fail', on = (done, now) => (done ? 'done' : state === 'work' ? (now ? 'work' : 'wait') : 'fail');
      add({ id: `round-${m}-${r + 1}`, kind: 'round', n: r + 1, of: Math.max(max, n), title: `Improve, round ${r + 1}`, state, score: saved, before: r ? file(r) : file(0), was, now: qa?.avg ?? null, agents: [
        { who: 'orchestrator', state: on(d, true), ...d },
        { who: 'worker', name: d?.to || null, state: on(qa || saved, d), ...work, errors: s?.abc2midiErrorCount ?? null, warnings: s?.abc2midiWarningCount ?? null, sample: s?.abc2midiErrorSample || [] },
        { who: 'qa', state: on(qa, saved), ...qa, was },
      ] });
      const early = r === 0 && base && soundStep(ctx, `${base}_iter1`, true);
      if (early) add(early);
      else if (r === 0 && open && asked.sound) add({ id: `first-${m}`, kind: 'sound', first: true, title: 'First sounds, made after round 1', state: qa ? 'work' : 'wait', agents: [] });
    }
    if (open && first && !n) add({ id: `round-${m}-1`, kind: 'round', n: 1, of: max || 1, title: 'Improve, round 1', state: about ? 'work' : 'wait', agents: [{ who: 'orchestrator', state: about ? 'work' : 'wait' }, { who: 'worker', state: 'wait' }, { who: 'qa', state: 'wait' }] });
    else if (open && !first && asked.rounds) add({ id: `round-${m}-1`, kind: 'round', n: 1, of: asked.rounds, title: asked.rounds > 1 ? `Improve, up to ${asked.rounds} rounds` : 'Improve, one round', state: 'wait', agents: [] });
    const end = seen.ended || (session?.exitReason === 'done' ? { action: 'done' } : null);
    if (end) add({ id: `enough-${m}`, kind: 'enough', title: 'Good enough', state: 'done', agents: [{ who: 'orchestrator', state: 'done', ...end }] });

    const dr = session?.drumSpecialistResult, dw = seen.drums;
    if (dr || dw.work.length || dw.qa.length) add({ id: `drums-${m}`, kind: 'drumming', title: 'Rework the drums', state: dr ? dr.error ? 'fail' : 'done' : final ? 'done' : here ? 'work' : 'fail', why: dr?.error || null, agents: [
      { who: 'drummer', state: dr || dw.qa.filter(Boolean).length ? 'done' : 'work', ...worked(dw.work) },
      { who: 'qa', state: dr ? 'done' : dw.qa.some(Boolean) ? 'done' : 'wait', was: dr?.preScore != null ? +dr.preScore.toFixed(2) : null, avg: dr?.postScore != null ? +dr.postScore.toFixed(2) : mean(dw.qa.findLast(Boolean)?.scores), kept: dr ? !!dr.accepted : null, ...(dr?.accepted ? { ...review(session.lastQaResult, plan), was: dr.preScore != null ? +dr.preScore.toFixed(2) : null } : {}) },
    ], score: dr?.accepted ? null : file(1e6) });
    else if (session?.finalVerdict && !n) add({ id: `qa-${m}`, kind: 'round', n: 1, of: 1, title: 'Check the score', state: 'done', now: mean(session.finalScores), agents: [{ who: 'qa', state: 'done', ...review({ ...session.lastQaResult, verdict: session.finalVerdict, scores: session.finalScores, summary: session.finalSummary }, plan) }] });
    if (final) add({ id: `final-${m}`, kind: 'final', title: 'The final score', state: 'done', score: rel(path.join(dir, final.f)), agents: [] });

    // Sound, recording and listening of each final version, one after the other
    const heardAll = base ? listening(ctx, base) : [], used = new Set();
    const alone = files.filter((f) => f.endsWith('.scd') && movementOf(f) === m && versionName(f).order >= 2e6 && !files.includes(f.replace(/\.scd$/, '.abc')));   // a patch whose score is not in this folder
    for (const v of [...fin(m), ...alone.map((f) => ({ f }))]) {
      const stem = v.f.slice(0, -4), s = soundStep(ctx, stem); add(s);
      const wav = files.filter((f) => f.startsWith(`${stem}-`) && /-stereo-.*\.wav$/.test(f)), check = json(path.join(dir, `${stem}_studio_run.json`))?.verification?.stereo;
      if (wav.length) add({ id: `record-${stem}`, kind: 'record', title: 'Record it', state: 'done', files: files.filter((f) => f.startsWith(`${stem}-`) && f.endsWith('.wav')).map((f) => rel(path.join(dir, f))), patch: s?.patch, agents: [{ who: 'recorder', state: 'done', peak: check?.peakDb ?? null, rms: check?.rmsDb ?? null, dead: check?.deadMinutes?.length ?? check?.deadMinutes ?? null }] });
      else if (s?.state === 'done' && live && (asked.record || asked.listen)) add({ id: `record-${stem}`, kind: 'record', title: 'Record it', state: 'work', agents: [] });
      for (const h of heardAll) if (h.stem === stem) { used.add(h); add(h); }
    }
    for (const h of heardAll) if (!used.has(h)) add(h);
    // What you can start yourself now: the newest whole recording of the newest sounds
    const last = steps.findLast((x) => x.kind === 'sound' && !x.first && x.state === 'done');
    if (last?.score && !(live && asked.listen)) {
      let take = null; try { take = readTakes(path.join(rootDir, last.patch)).find((t) => t.state === 'done' && t.stereo && !t.bars); } catch { /* being written */ }
      const heardOf = (x) => x.kind === 'listen' && x.stem === last.stem, i = steps.findLastIndex(heardOf);
      const can = { score: last.score, recording: take ? rel(take.stereo) : null };
      if (i >= 0) steps[i].again = can; else add({ id: `listen-${m}`, kind: 'listen', title: 'Let the audio critic listen', state: 'offer', again: can, agents: [] });
    }
    if (live && (asked.sound || state.willSound) && !steps.some((x) => x.kind === 'sound' && !x.first)) { add({ id: `sound-${m}`, kind: 'sound', title: 'Make the sounds', state: final && !writing ? 'work' : 'wait', agents: [] }); if (asked.record || asked.listen) add({ id: `record-${m}`, kind: 'record', title: 'Record it', state: 'wait', agents: [] }); }
    if (live && asked.listen && !heardAll.length) add({ id: `listen-${m}`, kind: 'listen', title: asked.listen > 1 ? `Listen and improve, up to ${asked.listen} times` : 'Listen and improve', state: steps.some((x) => x.kind === 'record' && x.state === 'done') ? 'work' : 'wait', agents: [] });

    // The new sounds as plugins: of the newest patch that has any
    const list = steps.findLast((x) => x.kind === 'sound' && x.manifest);
    if (list) {
      let shelf = []; try { shelf = readShelf(path.join(rootDir, list.manifest)); } catch { /* the list is being written */ }
      const text = Object.fromEntries((list.agents.find((a) => a.who === 'sounds')?.list || []).map((x) => [x.def, x]));
      if (shelf.length) add({ id: `plugins-${m}`, kind: 'plugins', title: 'Turn the sounds into plugins', state: shelf.every((x) => x.files.length) ? 'done' : 'offer', manifest: list.manifest, score: list.score, patch: list.patch, first: list.first, asked: !!asked.plugins, agents: [],
        list: shelf.map((x) => ({ def: x.defName, id: text[x.defName]?.id || x.defName, kind: x.kind === 'fx' || text[x.defName]?.kind === 'effect' ? 'effect' : 'sound', text: text[x.defName]?.text || '', for: text[x.defName]?.for || [], proved: text[x.defName]?.proof?.ok ?? null, keys: !!x.web, files: x.files.map((f) => ({ name: path.basename(f), path: rel(f), size: fs.statSync(f).size })) })) });
    } else if (live && asked.plugins) add({ id: `plugins-${m}`, kind: 'plugins', title: 'Turn the sounds into plugins', state: 'wait', agents: [], list: [] });
    return { n: m, title: plan?.title || moves[i]?.title || null, bars: plan ? plan.segments.reduce((a, x) => a + (+x.bars || 0), 0) : null, now: mean(session?.finalScores) ?? steps.findLast((x) => x.kind === 'round' && x.now != null)?.now ?? null, voices: (plan?.voices || []).map((v) => ({ id: String(v.id), name: v.name || v.id })), steps };
  });
  return { live, start: start.filter((s) => s.state !== 'skip' || live), movements };
}

/**
 * The same flow for the page: which step is where, and only what is worth knowing. All that the agents wrote stays out;
 * logOf() gives it for one step, when somebody asks for it.
 */
export function briefFlow(flow) {
  const light = (step, notes) => {
    const { agents, list, ...rest } = step, sounds = agents.find((a) => a.who === 'sounds')?.list;
    return { ...rest, agents: agents.map((a) => ({ who: a.who, name: a.name, state: a.state })), notes, aim: aimOf(step), count: sounds?.length ?? undefined, ...(list && { list: list.map(({ text, ...x }) => x) }), log: !['wait', 'skip'].includes(step.state) && agents.some((a) => Object.keys(a).some((k) => !['who', 'name', 'state', 'count'].includes(k) && (a[k]?.length || a[k] > 0))) };
  };
  return {
    ...flow, start: flow.start.map((s) => light(s, [])),
    movements: flow.movements.map((m) => {
      const past = {}, steps = m.steps.map((s) => {
        const kind = s.kind, own = s.agents.find((a) => a.who === (kind === 'listen' ? 'critic' : 'qa')), notes = notable(s, past[kind]);
        if (own?.scores && Object.keys(own.scores).length) past[kind] = { avg: own.avg, scores: own.scores };
        return { ...light(s, notes), ...(kind === 'listen' && own ? { now: own.avg } : {}) };
      });
      return { ...m, steps, worth: worthKnowing(steps) };
    }),
  };
}

export const logOf = (flow, id) => [...flow.start, ...flow.movements.flatMap((m) => m.steps)].find((s) => s.id === id) || null;
