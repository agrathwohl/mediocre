/** Did the notes do what the documents promised?   node promises.mjs work.json out-folder --claude-code|--agy
 *  --again measures the list that is already in out-folder, without a model call: use it after the music or the patch changed.
 *  The model reads the documents and lists the promises as claims. measure.py checks every claim in the notes and the patch; the model never sees the results. */
import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { generateText, Output } from 'ai';
import { z } from 'zod';
import { getAnthropic, getModel, setAntigravity, setClaudeCode } from '../../src/utils/llm-client.js';
import { quoteIsReal } from '../generate/product.js';

const [work, folder, flag] = process.argv.slice(2);
if (flag === '--claude-code') setClaudeCode();
else if (flag === '--agy') setAntigravity();
else if (flag !== '--again') { console.error('Give --claude-code, --agy or --again: the model is never called through a paid API.'); process.exit(1); }
fs.mkdirSync(folder, { recursive: true });
const here = path.dirname(fileURLToPath(import.meta.url));
const python = (...args) => { const { status } = spawnSync('python3', [path.join(here, 'measure.py'), ...args], { stdio: 'inherit' }); if (status !== 0) process.exit(1); };
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

/** The documents without the long copies of the score inside them. */
const prose = (text) => text.replace(/```[^\n]*\n[\s\S]*?```/g, (block) => (block.length > 4000 ? '(score)' : block));
const plan = (text) => JSON.parse(text).steps.filter((s) => s.plan).map((s) => JSON.stringify(s.plan)).join('\n');
const { title, texts } = readJson(work);
const documents = texts.map((f) => [path.basename(f), f.endsWith('.json') ? plan(fs.readFileSync(f, 'utf8')) : prose(fs.readFileSync(f, 'utf8'))]);
const factsFile = path.join(folder, 'facts.json'), promisesFile = path.join(folder, 'promises.json');
python('facts', work, factsFile);
const { movements: facts, faults } = readJson(factsFile);

const VALUES = ['notes_per_second', 'voices_playing', 'loudness', 'pitch', 'note_length'];
const claim = z.object({
  kind: z.enum(['rest', 'only', 'silence', 'enter', 'leave', 'trend', 'compare', 'note_absent', 'note_lands', 'drift', 'fills_gaps', 'repeats', 'slides', 'alternates', 'tempo', 'setting', 'link']),
  movement: z.number(), bars: z.array(z.number()), voices: z.array(z.string()).optional(), what: z.enum(VALUES).optional(), direction: z.enum(['up', 'down']).optional(), than_bars: z.array(z.number()).optional(),
  note: z.string().optional(), every: z.number().optional(), from_movement: z.number().optional(), from_bars: z.array(z.number()).optional(), from_voices: z.array(z.string()).optional(),
  from: z.number().optional(), to: z.number().optional(), setting: z.string().optional(), link: z.string().optional(),
});
const schema = z.object({ promises: z.array(z.object({ name: z.string(), promise: z.string(), quote: z.string(), claims: z.array(claim) })) });
const prompt = `Below are the documents of a finished piece of music, "${title}". They say what the piece should do. A program will check it in the notes. You list the promises.

HOW TO POINT AT A PLACE. Bars count from 1 through each movement; these are the real bars. A document can give other numbers: then trust the section names, and this table.
${facts.map((m) => `MOVEMENT ${m.movement}
voices: ${Object.entries(m.voices).map(([id, name]) => (id === name ? id : `${id} = ${name}`)).join('; ')}
sections: ${m.sections.map((s, i) => `${i + 1}. "${s.name}" bars ${s.bars[0]}-${s.bars[1]}, tempo ${s.tempo}`).join('; ')}${m.settings.length ? `
settings of the sound patch: ${m.settings.join(', ')}
links between sounds (one sound turns others down): ${m.links.join(', ') || 'none'}` : ''}`).join('\n\n')}

THE CLAIMS THE PROGRAM CAN CHECK. Every claim has kind, movement, bars [first, last].
- rest: these voices do not play. voices
- only: nobody else plays. voices
- silence: everybody is silent at least one beat somewhere in these bars
- enter: these voices come in one after another, in this order. voices (3 or more)
- leave: these voices stop one after another, in this order. voices (3 or more)
- trend: what goes up or down over these bars. what (${VALUES.join(', ')}), direction, voices or none for all
- compare: what is higher (up) or lower (down) here than at than_bars. what, direction, than_bars, voices, from_movement if than_bars is in another movement
- note_absent: this note, in any octave, is never played. note (like "Ab"), voices or none for all
- note_lands: at least half of the voices play this note. note, voices or none for all
- drift: two voices play the same pattern and slip apart step by step. voices (2)
- fills_gaps: these voices play where another place has rests. voices, from_movement, from_bars, from_voices
- repeats: these voices play the same as another place, moved in pitch or not. voices, from_movement, from_bars, from_voices
- slides: these voices move in small steps in one direction. voices, direction
- alternates: the harmony of these voices changes and changes back every so many bars. voices, every
- tempo: the tempo changes at the start of these bars. from, to
- setting: this setting of the patch moves up or down and is heard. setting, direction
- link: this link is active and is heard. link
One drum of a drum voice is written like "kit/kick", with kick, snare, rim, clap, hat, tom, cowbell or cymbal.

DOCUMENTS
${documents.map(([name, text]) => `=== ${name}\n${text}`).join('\n\n')}

Choose the 12 promises that matter most for the piece: the big ideas that several voices or several places make together, spread over all movements. Leave out what the program cannot check.
For every promise give:
- name: 2 to 7 plain words.
- promise: one short plain sentence a stranger can follow. No music jargon, no flowery words.
- quote: the line that promises it, copied character for character from one document.
- claims: 2 to 5 claims that together say exactly what was promised, at the place where it was promised. Do not weaken a promise to make it safe: a broken promise is worth finding. Do not claim more than the text says.`;

const ask = (text) => generateText({ model: getAnthropic()(getModel('opus')), output: Output.object({ schema }), prompt: text });
if (flag !== '--again') {
  const { output: first } = await ask(prompt);
  // A second reading finds claims that misread the documents. It comes before the measuring, so no claim can be bent until it passes.
  const { output } = await ask(`${prompt}

  ANOTHER READER WROTE THIS LIST
  ${JSON.stringify(first.promises)}

  Do not write a new list. Go through this one claim by claim and compare it with the documents. Correct every claim that names the wrong bars, voices, note, section or direction, that leaves out a voice the text names, or that says more than the text. Count bars inside a section from the section's first bar in the table. Take out a claim only if the text does not say it. Keep everything else as it is, and return the whole list.`);
  const real = output.promises.filter((p) => quoteIsReal(p.quote, documents.map(([, text]) => text)));
  for (const p of output.promises) if (!real.includes(p)) console.warn(`refused, not in the documents: "${p.quote}"`);
  fs.writeFileSync(path.join(folder, 'first-reading.json'), JSON.stringify(first.promises, null, 1));
  fs.writeFileSync(promisesFile, JSON.stringify(real, null, 1));
}
python('check', work, promisesFile);

const place = (c) => `movement ${c.movement} bars ${c.bars.join('-')}`;
const says = ({ kind, movement, bars, ...rest }) => `${kind.replace('_', ' ')}${Object.entries(rest).map(([k, v]) => ` ${k.replace('_', ' ')}: ${[v].flat().join(', ')}`).join(';')}`;
const WORDS = { holds: 'yes', common: 'yes, but so do most other places', fails: 'NO', moved: 'NOT THERE, but close by', cannot: 'could not check' };
const verdict = ({ checked }) => { const c = checked.filter((x) => x.result !== 'cannot'), good = c.filter((x) => x.result === 'holds' || x.result === 'common').length; return !c.length ? 'not checked' : good === c.length ? 'kept' : good ? 'partly kept' : 'broken'; };
const rows = readJson(promisesFile).map((p) => ({ ...p, verdict: verdict(p) }));
fs.writeFileSync(promisesFile, JSON.stringify(rows, null, 1));
fs.writeFileSync(path.join(folder, 'promises.md'), `# ${title}: what the documents promise, and what the notes do\n\n${faults.length ? `Wrong notes are likely:\n${faults.map((f) => `- ${f}`).join('\n')}\n\n` : ''}${rows.map((p, i) => `## ${i + 1}. ${p.name}: ${p.verdict}\n${p.promise}\n\n"${p.quote}"\n\n${p.checked.map((c) => `- ${WORDS[c.result]}: ${place(c.claim)}, ${says(c.claim)} (${c.measured})`).join('\n')}`).join('\n\n')}\n`);
const count = (v) => rows.filter((p) => p.verdict === v).length;
for (const f of faults) console.log(f);
console.log(`${rows.length} promises: ${count('kept')} kept, ${count('partly kept')} partly kept, ${count('broken')} broken, ${count('not checked')} not checked.`);
