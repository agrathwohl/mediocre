// Turns the files of one finished run into one run.json, the shape every component reads (see README, "The run").
// usage: node scripts/make-run.mjs OUT.json --abc piece.abc [--session piece_session.json] [--bespoke piece_bespoke_manifest.json]
//        node scripts/make-run.mjs OUT.json --stem dir/stem        reads <stem>_sc3_meta.json, _sc3_events.tsv and _bespoke_manifest.json
// With --abc the score is compiled by abc2midi (set MEDIOCRE_ABC2MIDI). No model is called. The input files are only read.
import fs from 'node:fs'; import { parseArgs } from 'node:util';
import { buildStudioRun } from '../../src/console/studio-run.js';

const { values: from, positionals: [out] } = parseArgs({ allowPositionals: true, options: { abc: { type: 'string' }, session: { type: 'string' }, bespoke: { type: 'string' }, stem: { type: 'string' } } });
if (!out || !(from.abc || from.stem)) { console.error('usage: make-run.mjs OUT.json --abc piece.abc | --stem dir/stem'); process.exit(1); }
const run = await buildStudioRun(from);
fs.writeFileSync(out, JSON.stringify(run));
console.log(`${out}: ${run.voices.length} voices, ${run.bars.length - 1} bars, ${run.voices.flatMap((v) => v.events).length} notes, ${Math.round(fs.statSync(out).size / 1024)} KB`);
