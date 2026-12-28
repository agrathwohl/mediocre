// Turns what the server knows about a run into: which movement is at which stage, and what is being done now.
import { versions } from './server.js';
const PATCH = ['patch_generated', 'rendered'], mins = (a, b) => a && b ? (Date.parse(b) - Date.parse(a)) / 60000 : undefined;
const name = (t) => t && (/["'“]([^"'”]{3,60})["'”]/.exec(t.slice(0, 90))?.[1] || t.split(/[.:;(,]/)[0]).trim().slice(0, 60);
export const planned = (s) => s.movementPlan?.movements || [];
export const titleOf = (s, i) => (s.segmentPlans || []).find((x) => x.movement === i)?.title || name(planned(s)[i - 1]?.character) || `Movement ${i}`;

export function progress(s, jobs = []) {
  const list = versions(s), plans = s.segmentPlans || [], steps = s.steps || [], runs = s.studioRuns || [], a = s.artifacts, count = Math.max(planned(s).length, ...plans.map((p) => p.movement), ...list.map((v) => v.movement), 0), live = s.isLive, gate = s.gateStatus?.pendingGate;
  const at = (step, m) => steps.findLast((x) => x.step === step && (x.movement || 1) === m)?.at, own = (l, m) => (l || []).filter((f) => count === 1 || new RegExp(`_mvt${m}-`).test(f.name || f.stem)), done = (m) => list.some((v) => v.movement === m && v.order >= 2e6 && v.order < 3e6), last = Array.from({ length: count }, (_, i) => i + 1).find((m) => !done(m)), broken = !live && s.run?.status !== 'complete' && s.run ? s.run.error || 'The run ended before this was finished' : null;
  const call = s.activeCall || s.calls?.at(-1);
  const movements = Array.from({ length: count }, (_, i) => {
    const m = i + 1, plan = plans.find((p) => p.movement === m), mine = list.filter((v) => v.movement === m), file = mine.findLast((v) => v.order >= 2e6 && v.order < 3e6)?.file, now = m === last && live, st = {}, before = at('movement_written', m - 1) || at('movement_plan', 1);
    st.plan = plan || mine.length ? { state: 'done', minutes: mins(before, at('segment_plan', m)) } : now ? { state: 'work' } : { state: 'wait' };
    const drafts = mine.filter((v) => v.order >= 0 && v.order < 1e6).length, parts = plan?.segments.length || 0, wrote = own(a.partials, m).at(-1)?.parts ?? (s.composerByMovement?.[m] || []).filter((c) => c.status !== 'streaming').length;
    st.write = file ? { state: 'done', minutes: mins(at('segment_plan', m), at('movement_written', m)), files: { 'Score (.abc)': [file], 'MIDI (.mid)': own(a.midi, m).slice(-1).map((f) => f.relPath) }, open: ['score', file] }
      : st.plan.state === 'done' && now ? { state: 'work', ...(drafts ? { doing: drafts > 1 ? `Review pass ${drafts}` : 'The first draft is written. It is being reviewed' } : parts ? { part: Math.min(parts, wrote + 1), of: parts } : {}), ...(mine.length && { open: ['score', mine.at(-1).file] }) }
      : m === last && broken && st.plan.state === 'done' ? { state: 'fail', why: broken } : { state: 'wait' };
    if (m === last && broken && st.plan.state === 'wait') st.plan = { state: 'fail', why: broken };
    const r = own(runs, m).at(-1), scd = own(a.scd, m).at(-1), wavs = own(a.audio, m).filter((f) => /\.wav$/.test(f.name)), sung = r && (r.counts.elevenLabsMusicSections || 0) + (r.counts.elevenLabsClips || 0), step = (x) => r?.stages.find((y) => y.stage === x)?.at, redo = jobs.findLast((j) => j.kind === 'sc3' && j.status === 'running' && j.label.includes(`mvt${m}-`));
    st.design = redo || r && !PATCH.includes(r.stage) && (live || Date.now() - Date.parse(r.updatedAt) < 18e5) ? { state: 'work', doing: r?.stage === 'sc3_planned' ? 'The sounds are chosen. The patch is being written' : 'It chooses and tests the sounds' } : scd ? { state: 'done', minutes: mins(r?.startedAt, step('patch_generated')), files: { 'Sound patch (.scd)': [scd.relPath], 'List of new sounds': [] }, open: ['sounds', scd.relPath] } : r ? { state: 'fail', why: 'The sound step ended before the patch was written' } : { state: 'wait' };
    st.sing = sung ? { state: 'done', note: `${sung} sung or spoken ${sung === 1 ? 'recording' : 'recordings'}, with no effects on them`, files: {} } : scd ? { state: 'skip', note: 'No sung or spoken recordings were made for this movement.' } : { state: 'wait' };
    st.record = wavs.length ? { state: 'done', minutes: mins(step('patch_generated'), step('rendered')), files: { 'Stereo mix (24-bit)': wavs.filter((f) => /stereo/.test(f.name)).map((f) => f.relPath), 'All voices in one file (24-bit)': wavs.filter((f) => /multitrack/.test(f.name)).map((f) => f.relPath) } } : { state: 'wait' };
    const made = jobs.find((j) => j.kind === 'plugin' && j.about?.manifest?.includes(`_mvt${m}-`)); st.plugins = made ? { state: { running: 'work', completed: 'done' }[made.status] || 'wait', files: {}, ...(scd && { open: ['sounds', scd.relPath] }) } : { state: 'wait', note: scd ? 'You start this yourself in the Sounds step.' : undefined, ...(scd && { open: ['sounds', scd.relPath] }) };
    return { title: titleOf(s, m), stages: st, abc: file, stem: file?.replace(/\.abc$/, '') };
  });
  // Before the plan is there, the steps come one after the other in this order
  const early = !s.genreResearch ? 'It reads up on the two styles' : !s.drumPrescription ? 'It chooses the drum kit' : !count || !planned(s).length && !plans.length ? 'It plans the movements' : null;
  return { movements, live, gate: !!gate, now: gate ? 'Waiting for your answer' : live ? early || (last && !plans.some((p) => p.movement === last) ? `It plans the parts of movement ${last}` : null) : null, since: s.run?.startedAt, call: live && call ? { what: call.displayLabel || call.label, says: call.headline, busy: call.status === 'streaming', chars: (call.thinkingChars || 0) + (call.textChars || 0) } : null, status: s.run?.status };
}
// In a few words, for the top of the page
export function nowText(p) { const STAGE = { plan: 'Planning', write: 'Writing', design: 'Designing the sounds', sing: 'Singing', record: 'Recording', plugins: 'Making plugins' }; for (const [i, m] of p.movements.entries()) for (const [id, x] of Object.entries(m.stages)) if (x.state === 'work') return `${STAGE[id]}${p.movements.length > 1 ? `, movement ${i + 1}` : ''}${x.of ? `: part ${x.part} of ${x.of}` : /pass \d+/.test(x.doing || '') ? `: ${x.doing.toLowerCase()}` : ''}`; return p.movements.length ? 'The run is working' : 'Planning the piece'; }
