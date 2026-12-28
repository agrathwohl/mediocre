// Turns the files of one finished run into one run.json, the shape every component reads (see README, "The run").
// usage: node scripts/make-run.mjs OUT.json --abc piece.abc [--session piece_session.json] [--bespoke piece_bespoke_manifest.json]
//        node scripts/make-run.mjs OUT.json --stem dir/stem        reads <stem>_sc3_meta.json, _sc3_events.tsv and _bespoke_manifest.json
// With --abc the score is compiled by abc2midi (set MEDIOCRE_ABC2MIDI). No model is called. The input files are only read.
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { parseArgs } from 'node:util';
import { buildSc3DataFromAbcViaFork, writeSc3DataFiles } from '../../src/sc3/midi-to-sc3-data.js';

const { values: o, positionals: [out] } = parseArgs({ allowPositionals: true, options: { abc: { type: 'string' }, session: { type: 'string' }, bespoke: { type: 'string' }, stem: { type: 'string' } } });
if (!out || !(o.abc || o.stem)) { console.error('usage: make-run.mjs OUT.json --abc piece.abc | --stem dir/stem'); process.exit(1); }
const json = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const round = (x, n = 3) => +Number(x).toFixed(n);

let stem = o.stem;
if (!stem) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'make-run-'));
  fs.copyFileSync(o.abc, path.join(dir, 'piece.abc'));
  await writeSc3DataFiles(await buildSc3DataFromAbcViaFork(path.join(dir, 'piece.abc'), { seed: 42 }), dir, 'piece');
  stem = path.join(dir, 'piece');
}
const meta = json(stem + '_sc3_meta.json');
while (meta.barTimes.at(-1).t0 >= meta.durationSec - .001) meta.barTimes.pop();   // an empty bar after the last bar line
const bespokeFile = o.bespoke || stem + '_bespoke_manifest.json';
const bespoke = fs.existsSync(bespokeFile) ? json(bespokeFile) : null;
const abc = o.abc ? fs.readFileSync(o.abc, 'utf8') : null, session = o.session ? json(o.session) : null;

const events = meta.voices.map(() => []);
for (const row of fs.readFileSync(stem + '_sc3_events.tsv', 'utf8').trim().split('\n')) {
  const [vi, t, dur, key, vel] = row.split('\t').map(Number);
  events[vi].push([round(t), round(dur), key, round(vel, 2)]);
}
const abcIds = abc ? [...new Set([...abc.matchAll(/^\[?V:\s*([^\s\]]+)/gm)].map((m) => m[1]))] : [];
const run = {
  title: meta.title, meter: meta.barTimes[0].meter, bpm: meta.barTimes[0].bpm, duration: round(meta.durationSec),
  bars: [...meta.barTimes.map((b) => round(b.t0)), round(meta.barTimes.at(-1).t1)],
  voices: meta.voices.map((v, i) => ({ id: abcIds.find((id) => id.toLowerCase() === String(v.abcV || v.id).toLowerCase()) || v.abcV || v.id, name: v.name, program: v.program, drum: !!v.isDrum, sung: !!v.hasLyrics, clef: v.clef, events: events[i] })),
  sections: meta.segments.map((s) => ({ name: s.title.replace(/^SEGMENT \d+:\s*/i, '').replace(/\s*\(bars[^)]*\)/i, ''), from: s.barStart, to: Math.min(s.barEnd, meta.barTimes.length) })),
  directions: (meta.performanceDirectives || []).filter((d) => d.t0 != null).map((d) => ({ voice: d.vi, bar: barAt(d.t0), text: d.text })),
};
function barAt(t) { let i = 0; while (i < meta.barTimes.length - 1 && meta.barTimes[i + 1].t0 <= t + 1e-3) i++; return i + 1; }
if (abc) run.abc = abc;
if (session) {
  run.abcBefore = session.originalAbc;
  run.passes = session.iterations.map((it) => ({ agent: it.orchestrator?.agent, asked: it.orchestrator?.directive, why: it.orchestrator?.reasoning }));
  run.review = { verdict: session.finalVerdict, summary: session.finalSummary, scores: session.finalScores, issues: Object.entries(session.lastQaResult?.issues || {}).flatMap(([area, list]) => (list || []).map((x) => ({ area, ...x }))) };
  run.warnings = session.lastAbc2midiWarnings || [];
}
if (bespoke) {
  const pick = (d) => ({ id: d.id || d.defName, defName: d.defName, description: d.description, tags: d.tags, quotes: d.scoreQuotes || [], a: d.paramADesc || d.macroADesc, b: d.paramBDesc || d.macroBDesc, proof: d.proof });
  run.sounds = [
    ...(bespoke.customVoiceDefs || []).map((d) => ({ kind: 'sound', voices: [d.vi], ...pick(d) })),
    ...(bespoke.customFxChains || []).map((d) => ({ kind: 'effect', voices: d.targetVis || [], ...(d.sidechainVi != null && { listensTo: d.sidechainVi }), ...pick(d) })),
  ];
  run.ramps = (bespoke.automationRamps || []).map((r) => ({ target: r.targetId, param: r.param, from: r.barStart, to: r.barEnd, a: r.startVal, b: r.endVal, curve: r.curve, why: r.reason }));
}
fs.writeFileSync(out, JSON.stringify(run));
console.log(`${out}: ${run.voices.length} voices, ${run.bars.length - 1} bars, ${events.flat().length} notes, ${Math.round(fs.statSync(out).size / 1024)} KB`);
