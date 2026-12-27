/** Names the moves that find.py found and says what each one is for, in the score's own words.   node reason.mjs out-folder --claude-code|--agy
 *  Reads moves.json and writes moves.md. A quote that is not word for word in the score or the other texts is thrown away. */
import fs from 'fs';
import path from 'path';
import { generateText, Output } from 'ai';
import { z } from 'zod';
import { getAnthropic, getModel, setAntigravity, setClaudeCode } from '../../src/utils/llm-client.js';
import { quoteIsReal } from '../generate/product.js';

const [folder, flag] = process.argv.slice(2);
if (flag === '--claude-code') setClaudeCode();
else if (flag === '--agy') setAntigravity();
else { console.error('Give --claude-code or --agy: the model is never called through a paid API.'); process.exit(1); }

const work = JSON.parse(fs.readFileSync(path.join(folder, 'moves.json'), 'utf8'));
const texts = work.texts.map((f) => fs.readFileSync(f, 'utf8'));
const top = work.moves.slice(0, 12);
const clock = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
const place = (m) => `movement ${m.movement} (${work.movements[m.movement - 1]}), section ${m.sections.join(', ')}, ${clock(m.time[0])} to ${clock(m.time[1])}`;

const schema = z.object({ moves: z.array(z.object({ id: z.number(), name: z.string(), what: z.string(), quote: z.string() })) });
const prompt = `A program measured a finished piece of music and found the moments below, where several parts act together. The measurements are correct. You add the names and the reasons.

${top.map((m) => `MOMENT ${m.id}: ${place(m)}, "${m.where.join('", "')}"
Parts: ${m.cast.join(', ')}
Measured: ${m.facts.join('; ')}
Lines in the score there:
${m.lines.map(([mv, s, b, t]) => `${t}\n   (written at movement ${mv}, section ${s}, bar ${b})`).join('\n') || '- none'}`).join('\n\n')}

OTHER TEXTS ABOUT THE WORK
${work.texts.filter((f) => !f.endsWith('.abc')).map((f) => fs.readFileSync(f, 'utf8')).join('\n\n')}

For every moment give:
- id
- name: 2 to 6 plain words that say what happens.
- what: one short plain sentence a stranger can follow: which parts do what, and why the composer wanted it. Say only what the measurements and the texts say. No music jargon, no flowery words.
- quote: one line about this moment, copied character for character from the lines or texts above, without the place in brackets. If no line is about this moment, give an empty string.`;

const { output } = await generateText({ model: getAnthropic()(getModel('opus')), output: Output.object({ schema }), prompt });
let refused = 0;
const rows = top.map((m) => {
  const a = output.moves.find((x) => x.id === m.id) ?? { name: m.where[0], what: '', quote: '' };
  const real = a.quote && quoteIsReal(a.quote, texts);
  if (a.quote && !real) { refused++; console.warn(`refused, not in the texts: "${a.quote}"`); }
  return { ...m, ...a, quote: real ? a.quote : '' };
});
fs.writeFileSync(path.join(folder, 'moves.md'), `# ${work.title}: the moves

${rows.map((m) => `## ${m.id}. ${m.name}
${m.what}

- Where: ${place(m)}
- Who: ${m.cast.join(', ')}
- Measured: ${m.facts.join('; ')}
- Score says: ${m.quote ? `"${m.quote}"` : 'nothing found'}
- Plugin shape: ${work.shapes[m.shape]}
- Without it: ${m.change == null ? 'not rendered; checked in the notes' : `${m.change.toFixed(1)} dB different`}`).join('\n\n')}
`);
fs.writeFileSync(path.join(folder, 'named.json'), JSON.stringify(rows, null, 1));
console.log(`${rows.length} moves written, ${rows.filter((r) => r.quote).length} with a real quote, ${refused} quotes refused`);
