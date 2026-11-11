import fs from 'fs/promises';
import path from 'path';
import chalk from 'chalk';
import { generateText, Output } from 'ai';
import { z } from 'zod';
import { getAnthropic, getModel } from '../utils/llm-client.js';

const HEX = /^#[0-9a-fA-F]{6}$/;

const shaderSchema = z.object({
  id: z.string(),
  description: z.string(),
  glsl: z.string(),
});

const ghosttySchema = z.object({
  backgrounds: z.array(shaderSchema),
  texts: z.array(shaderSchema),
  timeline: z.array(z.object({
    at: z.number(),
    backgroundShader: z.string(),
    textShader: z.string().nullable(),
    label: z.string(),
    background: z.string().nullable(),
    foreground: z.string().nullable(),
    cursor: z.string().nullable(),
    palette: z.array(z.object({ index: z.number(), color: z.string() })),
  })),
});

function onsetDensity(onsets, duration, binSeconds = 4) {
  const bins = new Array(Math.ceil(duration / binSeconds)).fill(0);
  for (const t of onsets) if (t < duration) bins[Math.floor(t / binSeconds)]++;
  return bins.map((n, i) => `${i * binSeconds}s:${n}`).join(' ');
}

async function abcSections(abcPath) {
  if (!abcPath) return '';
  const abc = await fs.readFile(abcPath, 'utf8');
  return abc.split('\n').filter((l) => /^% SEGMENT|^Q:|^\[Q:/.test(l)).join('\n');
}

function buildPrompt({ metadata, description, sections }) {
  return `You design a custom shader show for the Ghostty terminal that plays together with a piece of music. An ASCII art choreography will be made afterwards to play on top of your shaders, so give the shaders a clear, readable character per section.

PIECE
Title: ${metadata.title}
Duration: ${metadata.duration} seconds
Tempo: ${metadata.tempo} BPM, key ${metadata.key}
Description: ${String(description).slice(0, 3000)}

SECTIONS AND TEMPO CHANGES FROM THE SCORE (in order):
${sections || '(not available)'}

ONSET COUNT PER 4 SECONDS (the energy of the music over time):
${onsetDensity(metadata.onsets || [], metadata.duration)}

GHOSTTY SHADER FORMAT
Each shader is Shadertoy-compatible GLSL. Write only the mainImage function and any helper functions:
  void mainImage(out vec4 fragColor, in vec2 fragCoord)
Do NOT write #version, uniform declarations, or main(); Ghostty adds them. The available uniforms are:
  sampler2D iChannel0 (the input screen, read with texture(iChannel0, uv)), vec3 iResolution, float iTime (seconds since the first frame),
  float iTimeDelta, int iFrame, vec4 iCurrentCursor, vec4 iPreviousCursor, vec4 iCurrentCursorColor, float iTimeCursorChange,
  vec3 iPalette[256], vec3 iBackgroundColor, vec3 iForegroundColor, vec3 iCursorColor.
Keep each shader cheap: few texture samples and loops of at most 16 iterations.

TWO KINDS OF SHADER, RUN IN A CHAIN
At every moment Ghostty runs up to two shaders, one after the other. Each shader receives the output of the one before it in iChannel0.
1. TEXT shader (runs first). iChannel0 holds the plain terminal: pixels equal to iBackgroundColor are empty background, every other pixel is text or ASCII art. A text shader changes how the text looks: warp, wave, jitter, glow, chromatic split, blur, shimmer, scatter. Keep the text legible. Where there is no text it must output the input pixel unchanged.
2. BACKGROUND shader (runs second). iChannel0 holds the text shader's output. It draws the background and must keep every pixel that differs from iBackgroundColor. Use this mask:
   vec4 term = texture(iChannel0, uv); float m = clamp(length(term.rgb - iBackgroundColor) * 2.0, 0.0, 1.0); fragColor = vec4(mix(effect, term.rgb, m), 1.0);
A moment may use a background shader alone (textShader null) or both.

HOW IT PLAYS
Playback follows your timeline. At each event time Ghostty switches to the named shaders and applies the colors you give. The colors reach the shaders as iBackgroundColor, iForegroundColor, iCursorColor and iPalette[0..15], so you can use them as parameters that your timeline drives. iTime is not tied to the music, so create the sync by switching shaders and colors at musical moments.

TASK
1. Write 3 to 5 background shaders with clearly different looks, each fitting a different part or mood of the piece.
2. Write 2 to 4 text shaders with clearly different ways of treating the text.
3. Write a timeline of 8 to 30 events. The first event is at 0. Times rise in order and stay below ${metadata.duration}. Place changes at real musical moments: section changes, drops, builds, climaxes, breakdowns. Look at the sections and the density curve. Keep at least 2 seconds between events.
4. For each event give backgroundShader (an id from your backgrounds), textShader (an id from your texts, or null), and a short label. Colors are #RRGGBB or null (null keeps the user's own color). The palette array holds optional {index 0-15, color} entries, or is empty.
Use each shader id lowercase with letters, digits and dashes only. Every id is unique across both kinds.`;
}

function validate(result, duration) {
  const all = [...result.backgrounds, ...result.texts];
  const ids = new Set(all.map((s) => s.id));
  if (ids.size !== all.length || [...ids].some((id) => !/^[a-z0-9-]+$/.test(id))) throw new Error('shader ids must be unique lowercase letters, digits and dashes');
  for (const s of all) {
    if (!/void\s+mainImage\s*\(/.test(s.glsl)) throw new Error(`shader ${s.id} has no mainImage function`);
    if (/#version|^\s*uniform\s/m.test(s.glsl)) throw new Error(`shader ${s.id} declares #version or a uniform; Ghostty adds those`);
  }
  const backgrounds = new Set(result.backgrounds.map((s) => s.id));
  const texts = new Set(result.texts.map((s) => s.id));
  if (result.timeline[0]?.at !== 0) throw new Error('first timeline event must be at 0');
  result.timeline.forEach((e, i) => {
    if (!backgrounds.has(e.backgroundShader)) throw new Error(`timeline event ${i} uses unknown background shader ${e.backgroundShader}`);
    if (e.textShader !== null && !texts.has(e.textShader)) throw new Error(`timeline event ${i} uses unknown text shader ${e.textShader}`);
    if (!(e.at >= 0 && e.at <= duration) || (i > 0 && e.at <= result.timeline[i - 1].at)) throw new Error(`timeline event ${i} has a bad time ${e.at}`);
    const colors = [e.background, e.foreground, e.cursor, ...e.palette.map((p) => p.color)].filter((c) => c !== null);
    if (colors.some((c) => !HEX.test(c)) || e.palette.some((p) => !Number.isInteger(p.index) || p.index < 0 || p.index > 15)) throw new Error(`timeline event ${i} has a bad color or palette index`);
  });
}

/**
 * Ask the model for Ghostty background and text shaders and a music-synced timeline, then write them next to the choreography:
 * <choreography>.ghostty.json and <choreography>.ghostty/<id>.glsl
 */
export async function generateGhosttyShader({ metadata, description, abcPath, outputPath }) {
  console.log(chalk.cyan('\n👻 Generating Ghostty shaders and synchronized config timeline...\n'));

  const modelId = getModel('claude-opus-5-5');
  const { output } = await generateText({
    model: getAnthropic()(modelId),
    output: Output.object({ schema: ghosttySchema }),
    prompt: buildPrompt({ metadata, description, sections: await abcSections(abcPath) }),
  });
  validate(output, metadata.duration);

  const base = outputPath.replace(/\.json$/, '');
  const shaderDir = `${base}.ghostty`;
  await fs.mkdir(shaderDir, { recursive: true });
  const shaders = {};
  for (const s of [...output.backgrounds, ...output.texts]) {
    shaders[s.id] = path.join(path.basename(shaderDir), `${s.id}.glsl`);
    await fs.writeFile(path.join(shaderDir, `${s.id}.glsl`), s.glsl.trim() + '\n');
  }
  const planPath = `${base}.ghostty.json`;
  await fs.writeFile(planPath, JSON.stringify({ version: 2, duration: metadata.duration, shaders, timeline: output.timeline }, null, 2));

  console.log(chalk.green(`✅ Ghostty plan saved: ${planPath}`));
  console.log(chalk.gray(`   ${output.backgrounds.length} background + ${output.texts.length} text shaders, ${output.timeline.length} timed config changes in ${shaderDir}\n`));
  return { planPath, summary: ghosttySummary(output) };
}

function ghosttySummary({ backgrounds, texts, timeline }) {
  const list = (shaders) => shaders.map((s) => `- ${s.id}: ${s.description}`).join('\n');
  const changes = timeline.map((e) => {
    const colors = [e.background && `background ${e.background}`, e.foreground && `foreground ${e.foreground}`, e.cursor && `cursor ${e.cursor}`].filter(Boolean).join(', ');
    return `${e.at}s background=${e.backgroundShader} text=${e.textShader ?? 'none'}: ${e.label}${colors ? ` (${colors})` : ''}`;
  }).join('\n');
  return `GHOSTTY WINDOW SHADERS
Full-window shaders run in the terminal. A background shader is the entire background: the ASCII canvas draws no background of its own. A text shader may also change how all the text looks. The shaders are already designed and their timeline is fixed. Plan the objects to read well on them: match their moods and moments, and choose object colors that suit their palette.
Background shaders:
${list(backgrounds)}
Text shaders:
${list(texts)}
Timeline (time, shaders: moment):
${changes}`;
}
