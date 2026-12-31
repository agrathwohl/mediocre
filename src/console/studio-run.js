/**
 * MEDIOCRE Studio — one run as the interface reads it: score, notes with their times, voices, sections, review, sounds and their moves.
 * Reads the files next to the score. Changes none of them. If there are no compiled notes, or the score is newer, it compiles a copy with abc2midi.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { reviewOf } from './review.js';
import { movementStem } from './version-name.js';
import { buildSc3DataFromAbcViaFork, writeSc3DataFiles } from '../sc3/midi-to-sc3-data.js';

const round = (x, n = 3) => +Number(x).toFixed(n);
const json = (f) => (f && fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf-8')) : null);
const text = (f) => (f && fs.existsSync(f) ? fs.readFileSync(f, 'utf-8') : null);

export { movementStem };

/** The version this one was made from, if its file is still there */
export function versionBefore(abcAbs) {
  const heard = /^(.*)_acrev(\d+)\.abc$/.exec(abcAbs);   // changed after listening: from the change before it, or from the final score
  if (heard) return [+heard[2] > 1 && `${heard[1]}_acrev${heard[2] - 1}.abc`, `${heard[1]}.abc`].find((f) => f && fs.existsSync(f)) || null;
  const n = Number(/_iter(\d+)\.abc$/.exec(abcAbs)?.[1] || 0);
  const base = path.join(path.dirname(abcAbs), movementStem(path.basename(abcAbs, '.abc')));
  const file = n > 1 ? `${base}_iter${n - 1}.abc` : n === 1 ? `${base}.abc` : null;
  return file && fs.existsSync(file) ? file : null;
}

/** The last step joins the voices and drops the names of the parts. An older version of the same length still has them */
async function partsOf(meta, from, stem) {
  if (!from.abc || meta.segments.length > 1) return meta.segments;
  const dir = path.dirname(from.session || stem), base = movementStem(path.basename(from.session ? from.session.replace(/_session\.json$/, '') : stem));
  const round = (f) => Number(/_iter(\d+)\.abc$/.exec(f)?.[1] || 0), files = (fs.existsSync(dir) ? fs.readdirSync(dir) : []).filter((f) => f === `${base}.abc` || (f.startsWith(`${base}_iter`) && round(f))).sort((a, b) => round(b) - round(a)).map((f) => path.join(dir, f));
  for (const f of files) {
    if (path.resolve(f) === path.resolve(from.abc) || (text(f)?.match(/^% SEGMENT \d+/gm) || []).length < 2) continue;
    const old = await compiled(f.replace(/\.abc$/, ''), f).then((x) => x.meta, () => null);
    if (old?.segments.length > 1 && Math.abs(old.barTimes.length - meta.barTimes.length) < 2) return old.segments;
  }
  return meta.segments;
}

async function compiled(stem, abcAbs, asPatch) {
  const meta = `${stem}_sc3_meta.json`;
  const events = `${stem}_sc3_events.tsv`;
  const fresh = fs.existsSync(meta) && fs.existsSync(events) && (!abcAbs || asPatch || fs.statSync(meta).mtimeMs >= fs.statSync(abcAbs).mtimeMs);
  if (fresh) return { meta: json(meta), events: text(events) };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mediocre-studio-'));
  try {
    const copy = path.join(dir, 'piece.abc');
    fs.copyFileSync(abcAbs, copy);
    await writeSc3DataFiles(await buildSc3DataFromAbcViaFork(copy, { seed: 42 }), dir, 'piece');
    return { meta: json(path.join(dir, 'piece_sc3_meta.json')), events: text(path.join(dir, 'piece_sc3_events.tsv')) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * @param {Object} from
 * @param {string} [from.abc] - the score. Without it, `stem` must have its `_sc3_meta.json` and `_sc3_events.tsv`
 * @param {string} [from.stem] - path without ending, default: the score's own
 * @param {boolean} [from.asPatch] - take the notes that the patch plays, even when the score was changed after it was made
 * @param {string} [from.session] - default: `<movement>_session.json`
 * @param {string} [from.bespoke] - default: `<stem>_bespoke_manifest.json`
 */
export async function buildStudioRun(from) {
  const stem = from.stem || from.abc.replace(/\.abc$/, '');
  const { meta, events: rows } = await compiled(stem, from.abc, from.asPatch);
  for (let b = meta.barTimes.at(-1); meta.barTimes.length > 1 && meta.durationSec - b.t0 < Math.max(0.001, b.dur * 0.05 || 0); b = meta.barTimes.at(-1)) meta.barTimes.pop();   // an empty bar after the last bar line: a note can end a hair after that line
  const abc = text(from.abc);
  const session = json(from.session || path.join(path.dirname(stem), `${movementStem(path.basename(stem))}_session.json`));
  const bespoke = json(from.bespoke || `${stem}_bespoke_manifest.json`);
  const events = meta.voices.map(() => []);
  for (const row of rows.trim().split('\n')) {
    const [vi, t, dur, key, vel] = row.split('\t').map(Number);
    events[vi]?.push([round(t), round(dur), key, round(vel, 2)]);
  }
  const ids = abc ? [...new Set([...abc.matchAll(/^\[?V:\s*([^\s\]]+)/gm)].map((m) => m[1]))] : [];
  // the patch maker numbers a voice when the score gives its name without name="": [V:tuba Tuba / Contrabassoon clef=bass]
  const named = (id, name) => (/^Voice \d+$/.test(name) && abc && new Map([...abc.matchAll(/^\[?V:\s*([^\s\]]+)[ \t]+([^\]=\n]*?)[ \t]*(?:\w+=|\]|$)/gm)].reverse().map((m) => [m[1], m[2]])).get(id)) || name;
  const barAt = (t) => { let i = 0; while (i < meta.barTimes.length - 1 && meta.barTimes[i + 1].t0 <= t + 1e-3) i++; return i + 1; };
  const run = {
    title: meta.title, meter: meta.barTimes[0].meter, bpm: meta.barTimes[0].bpm, duration: round(meta.durationSec),
    bars: [...meta.barTimes.map((b) => round(b.t0)), round(meta.barTimes.at(-1).t1)],
    voices: meta.voices.map((v, i) => [v, i, ids.find((id) => id.toLowerCase() === String(v.abcV || v.id).toLowerCase()) || v.abcV || v.id]).map(([v, i, id]) => ({ id, name: named(id, v.name), program: v.program, drum: !!v.isDrum, sung: !!v.hasLyrics, clef: v.clef, events: events[i] })),
    sections: (await partsOf(meta, from, stem)).filter((s) => s.barStart <= meta.barTimes.length).map((s) => ({ name: s.title.replace(/^SEGMENT \d+:\s*/i, '').replace(/\s*\(bars[^)]*\)/i, ''), from: s.barStart, to: Math.min(s.barEnd, meta.barTimes.length) })),
    directions: (meta.performanceDirectives || []).filter((d) => d.t0 != null).map((d) => ({ voice: d.vi, bar: barAt(d.t0), text: d.text })),
  };
  if (abc) run.abc = abc;
  if (session) {
    run.abcBefore = session.originalAbc;
    run.passes = (session.iterations || []).map((it) => ({ agent: it.orchestrator?.agent, asked: it.orchestrator?.directive, why: it.orchestrator?.reasoning }));
    const qa = session.lastQaResult;
    if (qa || session.finalScores) run.review = reviewOf({ ...qa, verdict: session.finalVerdict, summary: session.finalSummary, scores: session.finalScores });
    run.warnings = session.lastAbc2midiWarnings || [];
  }
  if (bespoke) {
    const pick = (d) => ({ id: d.id || d.defName, defName: d.defName, description: d.description, tags: d.tags, quotes: d.scoreQuotes || [], a: d.paramADesc || d.macroADesc, b: d.paramBDesc || d.macroBDesc, proof: d.proof, bank: d.usesSampleBank || undefined });
    const voices = bespoke.customVoiceDefs || [];
    run.sounds = [
      ...voices.map((d) => ({ kind: 'sound', voices: [d.vi], ...pick(d) })),
      ...(bespoke.customFxChains || []).map((d) => ({ kind: 'effect', voices: d.targetVis || [], ...(d.sidechainVi != null && { listensTo: d.sidechainVi }), ...pick(d) })),
    ];
    const own = (r) => (r.targetKind === 'voiceMacro' ? voices.find((d) => d.vi === Number(r.vi ?? r.targetId))?.defName ?? r.targetId : r.targetId);   // an instrument's moves name its voice by number
    run.ramps = (bespoke.automationRamps || []).map((r, index) => ({ index, of: r.targetKind, target: own(r), param: r.param, from: r.barStart, to: r.barEnd, a: r.startVal, b: r.endVal, curve: r.curve, why: r.reason }));
  }
  return run;
}
