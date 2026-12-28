/** One model call that names the plugin from its score and picks its face. */
import chalk from 'chalk';
import { generateText, Output } from 'ai';
import { z } from 'zod';
import { getAnthropic, getModel } from '../../src/utils/llm-client.js';
import { MOTIONS, faceErrors, movementParts } from './face.js';

const productSchema = z.object({
  name: z.string(),
  tagline: z.string(),
  quote: z.string(),
  why: z.string(),
  runnersUp: z.array(z.object({ name: z.string(), line: z.string() })),
  morphKnob: z.string(),
  scenes: z.array(z.object({ event: z.string(), morph: z.number() })),
  art: z.array(z.object({ id: z.string(), motion: z.enum(MOTIONS), from: z.number(), to: z.number() })),
});

export function buildPrompt({ source, kind, knobs, score, bible, movement, taken = [] }) {
  const { events, shapes } = movementParts(movement);
  return `A sound from a finished piece of music is being made into an audio plugin that musicians will load in their DAW. ${kind === 'fx' ? 'It is an effect: audio goes in, changed audio comes out.' : 'It is an instrument played from a keyboard.'} Give the plugin its product name, and choose its window from the piece's own pictures.

THE SOUND (SuperCollider source; the comments are the composer's)
${source}

ITS KNOBS
${knobs.map((k) => `- ${k.id}: ${k.name}, ${k.min} to ${k.max}${k.unit ? ` ${k.unit}` : ''}`).join('\n')}

THE SCORE WHERE THIS SOUND PLAYS (ABC notation; the text in quotes is written over the notes)
${score}

THE BIBLE OF THE WORK
${bible}

THE MOVEMENT'S PICTURES OVER TIME (id, seconds, background shader, text shader: what happens)
${events.map((e) => `- ${e.id} ${e.at}s ${e.backgroundShader} / ${e.textShader ?? 'none'}: ${e.label} (${e.background})`).join('\n')}

THE MOVEMENT'S ASCII SHAPES
${shapes.map((s) => `${s.id}: ${s.description}\n${s.shape.join('\n')}`).join('\n\n')}

TASK 1: THE NAME
First work out what a player hears when they use this plugin. Then look through the score and the bible for the one exact moment, marking or fact that is coolest about this sound and also says what it does. Make the name from that.
- 1 to 3 words that a musician would remember, say out loud and buy.
- It comes from this score. If it could be printed on any other plugin of the same type, it is wrong: no "Tape Dream", no "Sub Synth", no mood words joined to a gear word.
- No names of composers or artists. Not the name of a plugin, synth, pedal or audio company that already exists.${taken.length ? ` Also taken, by our own plugins: ${taken.join(', ')}.` : ''}
- tagline: one plain line that says what the plugin does to a sound. Mention only what its knobs or the source really change.
- quote: the words from the score or the bible that the name comes from, copied character for character from the text above.
- why: one or two plain sentences that tell a musician what happens at that moment and why the sound does the same. Contains the quote, unchanged.
- runnersUp: exactly 5 other names under the same rules, each from a different moment, with one line that says where it comes from.

TASK 2: THE WINDOW
The window changes along the plugin's morph: 0 is the sound's first state, 1 is its last. Between two scenes the colours blend and the shaders cross-fade.
- morphKnob: the id of the knob that changes the sound most.
- scenes: 2 to 5 picture ids from the list, each with a morph position. The first is at 0, the last at 1, and they rise. Choose states that show what the sound does as it changes.
- art: 3 to 8 different shape ids that fit this sound, each with a motion and the part of the morph (from, to) where it is visible. Something must be visible at every point from 0 to 1.
  Motions: still; breathe (swells with loudness); strike (lands on every note or hit); sink (goes down as the morph rises); drift; sag.
Return ids exactly as listed.`;
}

const squeeze = (text) => text.replace(/\s+/g, ' ').trim();

export const quoteIsReal = (quote, sources) => squeeze(quote).length >= 8 && sources.some((s) => squeeze(s).includes(squeeze(quote)));

/** Words of the score's C: line, which the name must not use. */
const composerWords = (abc) => (abc.match(/^C:(.*)$/m)?.[1].replace(/\(.*?\)/g, '').match(/\p{L}{3,}/gu) ?? []).map((w) => w.toLowerCase());

export function productErrors(product, { abc, bible, knobs, movement, taken = [] }) {
  const errors = [];
  const composers = composerWords(abc);
  if (!quoteIsReal(product.quote, [abc, bible])) errors.push(`this quote is not in the score or the bible: "${product.quote}"`);
  if (!squeeze(product.why).includes(squeeze(product.quote))) errors.push('why does not contain the quote unchanged');
  for (const { name } of [product, ...product.runnersUp]) {
    if (!name.trim() || name.trim().split(/\s+/).length > 3) errors.push(`"${name}" is not 1 to 3 words`);
    if (taken.some((t) => t.toLowerCase() === name.trim().toLowerCase())) errors.push(`"${name}" is already the name of another of our plugins`);
    if (composers.some((c) => name.toLowerCase().includes(c))) errors.push(`"${name}" uses a composer's name`);
  }
  if (product.runnersUp.length !== 5) errors.push('give exactly 5 runners-up');
  if (!knobs.some((k) => k.id === product.morphKnob)) errors.push(`unknown knob id: ${product.morphKnob}`);
  return [...errors, ...faceErrors(product, movementParts(movement))];
}

/** Ask once; if the answer breaks a rule, ask one more time with the mistakes listed. */
export async function askForProduct(input) {
  const prompt = buildPrompt(input);
  let correction = '';
  for (let attempt = 1; attempt <= 2; attempt++) {
    console.log(chalk.cyan(`\nNaming the plugin from its score and choosing its face (try ${attempt})...\n`));
    const { output } = await generateText({
      model: getAnthropic()(getModel('opus')),
      output: Output.object({ schema: productSchema }),
      prompt: prompt + correction,
    });
    const errors = productErrors(output, input);
    if (!errors.length) return output;
    console.warn(chalk.yellow(`Answer refused:\n- ${errors.join('\n- ')}`));
    correction = `\n\nYOUR LAST ANSWER WAS REFUSED\n${JSON.stringify(output)}\nMistakes:\n- ${errors.join('\n- ')}\nCorrect these and keep the rest.`;
  }
  throw new Error('the model broke the rules twice; nothing was written');
}
