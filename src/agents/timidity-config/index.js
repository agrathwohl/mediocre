/**
 * TiMidity Config Agent - AI SDK v6
 * Two-phase soundfont arranger: phase 1 searches the catalog for real candidate
 * soundfonts; phase 2 selects and orders from those candidates with a single
 * structured call. Config file generation (non-LLM) is in soundfont-tools.js.
 */

import { generateText, Output, stepCountIs } from 'ai';
import { z } from 'zod';
import { searchSoundfontCatalogTool, extractInstrumentsTool } from '../shared/tools.js';
import { createStepLogger } from '../shared/utils.js';
import {
  BANNED_SOUNDFONTS,
  soundfontExists,
  describeSoundfontCandidates,
  resolveStackByProgram,
  isFluidSynthCatalogMode,
} from '../../utils/soundfont-tools.js';
import { saveCustomTimidityConfig } from '../../utils/claude.js';
import { getAnthropic, getModel } from '../../utils/llm-client.js';
import { extractInstruments, extractMidiPrograms } from '../../utils/abc-parser.js';

const SELECTION_SCHEMA = z.object({
  soundfonts: z.array(z.string()).describe('Soundfont filenames in FluidSynth/TiMidity load order (LAST entry has HIGHEST priority)'),
  layeringStrategy: z.string().describe('Brief explanation of which bank wins each key instrument and why'),
  instrumentsCovered: z.array(z.string()).describe('Instruments/programs covered by this selection'),
});

/**
 * Select and arrange soundfonts for FluidSynth/TiMidity, then generate the config file.
 * @param {Object} options
 * @param {string} options.abcNotation
 * @param {string} options.genre
 * @param {string} options.classicalGenre
 * @param {string} options.modernGenre
 * @param {string} [options.style]
 * @param {string} [options.musicalBrief]
 * @param {string} [options.timelineContext]
 * @param {string} options.outputDir
 * @param {string} options.baseFilename
 * @returns {Promise<{configPath: string, soundfonts: string[], layeringStrategy: string, instrumentsCovered: string[]}>}
 */
export async function arrangeSoundfontsAndGenerateConfig(options) {
  const {
    abcNotation,
    genre = 'Classical_x_Contemporary',
    classicalGenre = 'Classical',
    modernGenre = 'Contemporary',
    style = '',
    musicalBrief = '',
    timelineContext = '',
    outputDir,
    baseFilename,
  } = options;

  const anthropic = getAnthropic();
  const model = anthropic(getModel('claude-opus-5-5'), { cacheControl: { type: 'ephemeral' } });
  const engineLabel = isFluidSynthCatalogMode() ? 'FluidSynth (full catalog including >200 MB flagship banks)' : 'TiMidity';

  // Extract instruments & MIDI programs from the FULL score before truncating the excerpt,
  // so voices declared after char 2000 are never hidden from soundfont selection.
  const fullInstruments = extractInstruments(abcNotation);
  const fullPrograms = extractMidiPrograms(abcNotation);
  const targetProgNums = fullPrograms.map(p => p.program);
  const programSummary = fullPrograms.length > 0
    ? fullPrograms.map(p => `${p.program}: ${p.name}`).join(', ')
    : (fullInstruments.join(', ') || 'None explicitly declared');
  const abcExcerpt = `${abcNotation.substring(0, 2000)}${abcNotation.length > 2000 ? '\n[... truncated ...]' : ''}`;
  const briefSnippet = musicalBrief ? `\nMusical Brief / Context:\n${musicalBrief.slice(0, 1800)}\n` : '';
  const timelineSnippet = timelineContext ? `\nTimeline Context:\n${timelineContext.slice(0, 1200)}\n` : '';

  const gather = await generateText({
    model,
    tools: { extract_instruments: extractInstrumentsTool, search_soundfont_catalog: searchSoundfontCatalogTool },
    toolChoice: 'auto',
    stopWhen: stepCountIs(10),
    onStepFinish: createStepLogger('timidity-config:search'),
    system: `You research soundfonts for ${engineLabel} playback of a ${classicalGenre} × ${modernGenre}${style ? ` (${style})` : ''} composition. Review the full-score MIDI programs and musical brief provided, then call search_soundfont_catalog for: high-fidelity GM/orchestral/acoustic soundfonts appropriate to the piece's instrumentation and aesthetic, dedicated drums/percussion banks, and any specific instruments or stylistic colors genuinely called for by the score. Summarize your top recommendations and explain which primary bank should anchor the main ensemble vs which sparse specialty banks should layer over specific instruments.`,
    prompt: `Genre: ${genre}${style ? ` | Style: ${style}` : ''}\nFull-score MIDI programs (all voices): ${programSummary}\nInstruments: ${fullInstruments.join(', ') || 'Default'}${briefSnippet}${timelineSnippet}\nABC excerpt:\n\`\`\`\n${abcExcerpt}\n\`\`\``,
  });

  const candidates = new Set();
  for (const step of gather.steps ?? []) {
    for (const tr of step.toolResults ?? []) {
      const res = tr.output ?? tr.result;
      for (const r of res?.results ?? []) {
        if (soundfontExists(r.filename) && !BANNED_SOUNDFONTS.includes(r.filename)) candidates.add(r.filename);
      }
    }
  }
  const candidateList = [...candidates];

  if (candidateList.length === 0) {
    const fallback = soundfontExists('GeneralUser GS v1.471.sf2') ? ['GeneralUser GS v1.471.sf2'] : [];
    console.warn('⚠️ No catalog candidates surfaced — writing GM-only fallback config.');
    const configPath = await saveCustomTimidityConfig({ soundfonts: fallback, outputDir, baseFilename, title: baseFilename, genre });
    return { configPath, soundfonts: fallback, layeringStrategy: 'fallback (no candidates)', instrumentsCovered: [] };
  }

  // Enrich every candidate with real size, FULL-GM vs SPARSE coverage, and actual preset names
  // for this score's MIDI programs so Phase 2 never orders soundfonts blindly.
  const candidateMetas = await describeSoundfontCandidates(candidateList, targetProgNums);
  const formattedCandidates = candidateMetas.map(m => {
    const scope = m.isFullGM
      ? `FULL-GM (${m.bank0Count}/128 bank-0 progs${m.hasDrums ? ', +drums' : ''})`
      : `SPARSE (${m.bank0Count} bank-0 progs${m.hasDrums ? ', +drums' : ''})`;
    const sampleP = Object.entries(m.targetPresets)
      .slice(0, 6)
      .map(([p, nm]) => `P${p}="${nm}"`)
      .join(', ');
    const note = [m.metaName, m.comment].filter(Boolean).join(' — ');
    return `- ${m.filename} | ${m.sizeMB}MB | ${scope}${sampleP ? ` | presets: ${sampleP}` : ''}${note ? ` | ${note}` : ''}`;
  }).join('\n');

  const researchNotes = (gather.text || '').trim().slice(0, 2500);

  const { output } = await generateText({
    model,
    output: Output.object({ schema: SELECTION_SCHEMA }),
    system: `You arrange soundfonts for ${engineLabel} playback.

CRITICAL OVERRIDE PHYSICS (BOTH FluidSynth AND TiMidity++):
- Later entries in the list have HIGHER priority and COMPLETELY OVERWRITE earlier entries for every bank/program they define.
- A FULL-GM bank (90–128 bank-0 programs) placed LAST overwrites EVERY melodic instrument from EVERY bank listed above it!
- Therefore:
  1. Put fallback / secondary GM banks FIRST (lower priority).
  2. Put your BEST, primary full-GM bank LAST among all FULL-GM banks — inspect the actual preset names (e.g. P0="FM-Piano1" vs acoustic grand, P56="FM-Trumpet" vs orchestral trumpet) and file sizes so you intentionally choose the exact sonic world the composition calls for.
  3. Put ONLY genuinely SPARSE specialty banks AFTER your primary full-GM bank, and CHECK their listed presets — if a drum bank defines P0="..." (bank-0 program 0), placing it AFTER your primary GM bank will HIJACK Acoustic Grand Piano (Program 0) with drums! Only place a specialty bank after the primary GM bank if every bank-0 preset it defines is an instrument you WANT overridden.
  4. Select 4 to 15 purposeful soundfonts — do NOT dump 20 unrelated full-GM banks on top of each other, and NEVER accidentally place a lo-fi/FM/toy full-GM bank after your primary acoustic bank unless you explicitly intend the ENTIRE piece to sound lo-fi/FM/toy.
- Output ONLY filenames that appear verbatim in the candidate list.`,
    prompt: `Genre: ${genre} (${classicalGenre} × ${modernGenre})${style ? ` | Style: ${style}` : ''}
Full-score MIDI programs: ${programSummary}${briefSnippet}${researchNotes ? `\nPhase-1 Research Summary:\n${researchNotes}\n` : ''}
CANDIDATE SOUNDFONTS (verbatim filename | size | FULL-GM vs SPARSE | actual preset names for this score's programs):
${formattedCandidates}`,
  });

  const invented = output.soundfonts.filter(sf => !candidates.has(sf));
  if (invented.length > 0) {
    console.warn(`⚠️ Dropped ${invented.length} soundfont(s) not in the candidate list: ${invented.join(', ')}`);
  }
  let safeSoundfonts = output.soundfonts.filter(sf => candidates.has(sf));
  if (safeSoundfonts.length === 0) safeSoundfonts = candidateList.slice(0, 12);

  const configPath = await saveCustomTimidityConfig({
    soundfonts: safeSoundfonts,
    outputDir,
    baseFilename,
    title: baseFilename,
    genre,
  });

  const resolved = await resolveStackByProgram(safeSoundfonts, targetProgNums);
  const summaryLines = Object.entries(resolved.melodic)
    .map(([p, info]) => `P${p}→${info.soundfont}("${info.presetName}")`)
    .join(', ');
  console.log(`   🎯 Resolved FluidSynth/TiMidity voice winners: ${summaryLines || 'n/a'}${resolved.drums ? ` | Drums→${resolved.drums}` : ''}`);

  return {
    configPath,
    soundfonts: safeSoundfonts,
    layeringStrategy: output.layeringStrategy,
    instrumentsCovered: output.instrumentsCovered,
  };
}
