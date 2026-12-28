/**
 * MEDIOCRE Studio — one run as the interface reads it: score, notes with their times, voices, sections, review, sounds and their moves.
 * Reads the files next to the score. Changes none of them. If there are no compiled notes, or the score is newer, it compiles a copy with abc2midi.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { reviewOf } from './review.js';
import { buildSc3DataFromAbcViaFork, writeSc3DataFiles } from '../sc3/midi-to-sc3-data.js';

const round = (x, n = 3) => +Number(x).toFixed(n);
const json = (f) => (f && fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf-8')) : null);
const text = (f) => (f && fs.existsSync(f) ? fs.readFileSync(f, 'utf-8') : null);

/** The movement a file belongs to: `piece_mvt2-123_iter3`, `piece_mvt2-123_1` and `piece_mvt2-123_branch-x-9` are all `piece_mvt2-123`. */
export const movementStem = (stem) => stem.replace(/(?:_branch-.*|_iter\d+|_\d+)$/, '');

/** The version this one was made from, if its file is still there */
export function versionBefore(abcAbs) {
  const n = Number(/_iter(\d+)\.abc$/.exec(abcAbs)?.[1] || 0);
  const base = path.join(path.dirname(abcAbs), movementStem(path.basename(abcAbs, '.abc')));
  const file = n > 1 ? `${base}_iter${n - 1}.abc` : n === 1 ? `${base}.abc` : null;
  return file && fs.existsSync(file) ? file : null;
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
  while (meta.barTimes.length > 1 && meta.barTimes.at(-1).t0 >= meta.durationSec - 0.001) meta.barTimes.pop();   // an empty bar after the last bar line
  const abc = text(from.abc);
  const session = json(from.session || path.join(path.dirname(stem), `${movementStem(path.basename(stem))}_session.json`));
  const bespoke = json(from.bespoke || `${stem}_bespoke_manifest.json`);
  const events = meta.voices.map(() => []);
  for (const row of rows.trim().split('\n')) {
    const [vi, t, dur, key, vel] = row.split('\t').map(Number);
    events[vi]?.push([round(t), round(dur), key, round(vel, 2)]);
  }
  const ids = abc ? [...new Set([...abc.matchAll(/^\[?V:\s*([^\s\]]+)/gm)].map((m) => m[1]))] : [];
  const barAt = (t) => { let i = 0; while (i < meta.barTimes.length - 1 && meta.barTimes[i + 1].t0 <= t + 1e-3) i++; return i + 1; };
  const run = {
    title: meta.title, meter: meta.barTimes[0].meter, bpm: meta.barTimes[0].bpm, duration: round(meta.durationSec),
    bars: [...meta.barTimes.map((b) => round(b.t0)), round(meta.barTimes.at(-1).t1)],
    voices: meta.voices.map((v, i) => ({ id: ids.find((id) => id.toLowerCase() === String(v.abcV || v.id).toLowerCase()) || v.abcV || v.id, name: v.name, program: v.program, drum: !!v.isDrum, sung: !!v.hasLyrics, clef: v.clef, events: events[i] })),
    sections: meta.segments.map((s) => ({ name: s.title.replace(/^SEGMENT \d+:\s*/i, '').replace(/\s*\(bars[^)]*\)/i, ''), from: s.barStart, to: Math.min(s.barEnd, meta.barTimes.length) })),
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
