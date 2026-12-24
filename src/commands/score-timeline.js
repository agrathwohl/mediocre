/**
 * Score-Timeline Command
 *
 * Inverse of choreography generation: consumes a visual/narrative/choreography
 * timeline JSON directly (`timeline.json`, `choreography.v1.1.json`, or an
 * edited `spotting-sheet.json`) and composes time-locked music that hits its
 * exact cue boundaries, hit points, dialogue pockets, and tacet windows.
 *
 * @module commands/score-timeline
 */

import fs from 'fs';
import path from 'path';
import { execa } from 'execa';
import { generateText, Output } from 'ai';
import { z } from 'zod';
import { getAnthropic, getModel, getAbc2midiBinary } from '../utils/llm-client.js';
import {
  buildSpottingSheetFromFile,
  buildContinuousSegmentPlan,
  extractLastBarsAbc,
  compileCueFromScenes,
  formatSpottingSheetMarkdown,
  formatCuePromptConstraints,
  SpottingSheetSchema,
  SPOTTING_SHEET_VERSION,
} from '../utils/timeline-schema.js';
import { generateMusicWithAgent } from '../agents/composition/index.js';
import { orchestratePostProcessing } from '../agents/orchestrator/index.js';
import { selectDrumKit } from '../agents/drum-arranger/index.js';
import { arrangeSoundfontsAndGenerateConfig } from '../agents/timidity-config/index.js';
import { analyzeAbcMidi, verifyCueTiming } from '../utils/midi-verifier.js';
import { cleanAbcNotation } from '../utils/validation.js';

const AiSpottingPlanSchema = z.object({
  musicalBrief: z.string().describe('Overarching musical concept, motivic arc, and sonic unity across the entire timeline'),
  cues: z.array(z.object({
    id: z.string().describe('Short filesystem-safe cue id like cue_01_intro or cue_04_tacet'),
    name: z.string().describe('Human-readable cue title'),
    kind: z.enum(['music', 'tacet']).describe('Use tacet for intentional silence / quiet dramatic drops'),
    startSceneIndex: z.number().int().min(0).describe('0-based index of first scene included in this cue'),
    endSceneIndex: z.number().int().min(0).describe('0-based inclusive index of last scene included in this cue'),
    key: z.string().describe('ABC key signature e.g. C, Am, F, Bb, Dm'),
    meter: z.string().describe('Meter e.g. 4/4, 3/4, 6/8'),
    preferredBpm: z.number().min(50).max(190).describe('Target quarter-note BPM suited to the scene energy'),
    mood: z.string().describe('Mood / orchestration direction'),
    energy: z.number().min(0).max(1).describe('Musical energy 0..1'),
    fadeInSec: z.number().min(0).max(3).describe('Cue fade-in duration in seconds'),
    fadeOutSec: z.number().min(0).max(4).describe('Cue fade-out duration in seconds'),
    brief: z.string().describe('Specific musical direction referencing characters, motifs, dialogue pockets, and hit points'),
  })).min(1),
});

const EnsemblePlanSchema = z.object({
  title: z.string(),
  key: z.string().describe('Home key signature e.g. C, Am, D'),
  styleNotes: z.string().describe('Shared orchestrational palette and motivic unification strategy across all cues'),
  voices: z.array(z.object({
    id: z.string().describe('Short ABC voice id, e.g. fl, cl, pno, vln, bass, drums'),
    name: z.string().describe('Instrument display name'),
    clef: z.enum(['treble', 'bass', 'alto', 'perc']).describe('ABC clef'),
    midiProgram: z.number().int().min(0).max(127).describe('0-based General MIDI program number (ignored for perc)'),
    role: z.string().describe('Role in the ensemble (melody, counter-melody, harmony, pulse, bass, color)'),
  })).min(2).max(12),
});

/**
 * Use an LLM spotter to group normalized timeline scenes into dramatic musical
 * cues and intentional tacet spans, while locking exact start/end timestamps,
 * bar counts, and BPMs deterministically in code.
 */
export async function runAiSpotting({ rawScenes, baseSheet, genre, style, musicalBrief }) {
  const anthropic = getAnthropic();
  const sceneSummary = rawScenes.map((s, idx) => {
    const musActs = (s.actors || []).filter((a) => a.musical).map((a) => `${a.sound || a.who}(${a.startSec.toFixed(1)}-${a.endSec.toFixed(1)}s)`).join(', ');
    const otherActors = [...new Set((s.actors || []).filter((a) => !a.musical).map((a) => a.who))].join(', ') || 'none';
    const hits = (s.hitPoints || []).map((h) => `${h.name}${h.musical ? '[MUS]' : ''}@${h.timeSec.toFixed(1)}s`).join(', ') || 'none';
    const dur = (s.endSec - s.startSec).toFixed(1);
    return `[${idx}] "${s.name}" (${s.startSec.toFixed(2)}s → ${s.endSec.toFixed(2)}s, ${dur}s) | actors: ${otherActors}${musActs ? ` | FOREGROUND_MUSIC: ${musActs}` : ''} | hits: ${hits}\n    text: ${(s.text || '').slice(0, 260)}`;
  }).join('\n');

  const prompt = `You are a film/video music spotter creating a cue sheet from a timeline schema.
Analyze the chronological scenes below and group them into a cohesive dramatic cue sheet for a "${genre}" score (style: "${style}", profile: "${baseSheet.profile}").
${musicalBrief ? `\n## USER MUSICAL BRIEF\n${musicalBrief}\n` : ''}
RULES:
1. Cover EVERY scene index from 0 to ${rawScenes.length - 1} in contiguous, non-overlapping ascending ranges (each cue covers startSceneIndex..endSceneIndex; next cue starts at prev.endSceneIndex + 1).
2. Group adjacent scenes when they share a musical arc or mood (typically 1–3 scenes per cue; avoid 150s+ mega-cues so every character/chapter gets distinct orchestration).
3. Mark a scene as kind="tacet" whenever the scene text/drama explicitly calls for dead silence, quiet after a loud climax, or un-scored pause.
4. Choose tempos, keys, meters, moods, and briefs that respond directly to each scene's narrative, active characters/actors, dialogue density, and hit points.
5. Keep cue ids short, lowercase, and filesystem-safe (e.g. cue_01_intro, cue_02_discovery).

## TIMELINE SCENES (${rawScenes.length} total, ${baseSheet.totalDurationSec.toFixed(2)}s)
${sceneSummary}`;

  const { output } = await generateText({
    model: anthropic(getModel('claude-opus-5-5')),
    output: Output.object({ schema: AiSpottingPlanSchema }),
    messages: [{ role: 'user', content: prompt }],
  });

  // Reconcile scene ranges safely to guarantee monotonic, valid bounds in code
  const cueSpecs = [];
  for (const c of output.cues) {
    const sIdx = Math.max(0, Math.min(rawScenes.length - 1, c.startSceneIndex));
    const eIdx = Math.max(sIdx, Math.min(rawScenes.length - 1, c.endSceneIndex));
    const startSec = rawScenes[sIdx].startSec;
    const endSec = rawScenes[eIdx].endSec;
    cueSpecs.push({
      id: c.id.replace(/[^a-zA-Z0-9_-]/g, '_'),
      name: c.name,
      kind: c.kind,
      startSec,
      endSec,
      key: c.key,
      meter: c.meter,
      preferredBpm: c.preferredBpm,
      mood: c.mood,
      energy: c.energy,
      fadeInSec: c.fadeInSec,
      fadeOutSec: c.fadeOutSec,
      brief: c.brief,
    });
  }

  const cues = cueSpecs.map((spec, i) => compileCueFromScenes(spec, rawScenes, i + 1));
  return SpottingSheetSchema.parse({
    ...baseSheet,
    version: SPOTTING_SHEET_VERSION,
    musicalBrief: [musicalBrief, output.musicalBrief].filter(Boolean).join('\n\n'),
    cues,
  });
}

/**
 * Plan a single cohesive ensemble roster shared across all cues in a timeline score.
 */
export async function planScoreEnsemble({ sheet, genre, classicalGenre, modernGenre, style, instruments }) {
  const anthropic = getAnthropic();
  const isUnderscore = sheet.profile === 'underscore';
  const voiceTarget = isUnderscore ? '5 to 9 expressive chamber/character voices' : '6 to 10 voices';

  const cueOverview = sheet.cues.map((c) =>
    `  ${c.index}. [${c.kind}] ${c.name} (${c.targetDurSec.toFixed(1)}s, ${c.bars}b @ ${c.tempo}, K:${c.key}, speech:${Math.round(c.speechRatio * 100)}%) — ${c.mood}`
  ).join('\n');

  const prompt = `Design ONE unified instrumental ensemble for a timeline-locked "${genre}" score (${classicalGenre} × ${modernGenre}, style: "${style}", profile: "${sheet.profile}").
${instruments ? `Required instruments: ${instruments}\n` : ''}${sheet.musicalBrief ? `Musical Brief:\n${sheet.musicalBrief}\n` : ''}
Choose ${voiceTarget} with standard 0-based General MIDI program numbers.
${isUnderscore ? 'Because this is an UNDERSCORE score under narration/picture, favor transparent timbres (celesta/music box/piano/vibes, woodwinds, chamber strings, upright bass, light percussion) that leave vocal midrange clear.' : 'Choose a bold ensemble suited to visual choreography hit points and full dynamic contrast.'}
Ensure every voice id is short alphanumeric (e.g. cel, cl, vln, vlc, pno, bass, drums).

## CUES TO UNIFY
${cueOverview}`;

  const { output } = await generateText({
    model: anthropic(getModel('claude-opus-5-5')),
    output: Output.object({ schema: EnsemblePlanSchema }),
    messages: [{ role: 'user', content: prompt }],
  });

  return output;
}

/**
 * Parse a genre flag into `{ classical, modern, hybrid }`.
 */
export function parseGenreSpec({ genre, classical, modern }) {
  if (classical || modern) {
    const c = (classical || 'chamber classical').trim();
    const m = (modern || 'cinematic jazz').trim();
    return { classical: c, modern: m, hybrid: `${c}_x_${m}` };
  }
  const raw = (genre || 'chamber_classical_x_cinematic_jazz').trim();
  const parts = raw.split(/_x_|\s+x\s+|\s*×\s*/i);
  if (parts.length >= 2) {
    return { classical: parts[0].trim(), modern: parts.slice(1).join(' ').trim(), hybrid: raw };
  }
  return { classical: raw, modern: raw, hybrid: raw };
}

/**
 * Render a MIDI file to 48 kHz WAV via either a specific `.sf2` soundfont or `./fluidsynth-hq.sh`.
 */
async function renderCueWav(midiPath, wavPath, soundfontPath = null) {
  if (soundfontPath) {
    await execa('fluidsynth', [
      '-ni', '-q',
      '-o', 'synth.sample-rate=48000',
      '-o', 'synth.polyphony=512',
      '-o', 'synth.gain=0.8',
      '-o', 'synth.reverb.active=0',
      '-o', 'synth.chorus.active=0',
      '-F', wavPath,
      soundfontPath,
      midiPath,
    ]);
  } else {
    const script = path.resolve(process.cwd(), 'fluidsynth-hq.sh');
    await execa('bash', [script, midiPath, wavPath]);
  }
}

/**
 * Parse optional `--cues` filter (comma-separated 1-based indices or cue IDs).
 */
export function filterCues(cues, cuesOpt) {
  if (!cuesOpt) return cues;
  const wanted = new Set(String(cuesOpt).split(',').map((s) => s.trim()).filter(Boolean));
  return cues.filter((c) => wanted.has(String(c.index)) || wanted.has(c.id));
}

/**
 * Execute the `score-timeline` pipeline.
 */
export async function scoreTimeline(options) {
  const {
    source,
    genre,
    classical,
    modern,
    style = 'cinematic',
    instruments = '',
    profile,
    mode,
    output = './output/scored-timeline',
    spottingOnly = false,
    aiSpot = false,
    includeBonus = false,
    defaultBpm,
    cues: cuesFilter = null,
    briefFile = null,
    instructions = '',
    maxIterations = 1,
    objectMode = true,
    midi = true,
    renderWav = false,
    soundfont = null,
    title = null,
    resume = false,
  } = options;

  if (!source) throw new Error('A timeline JSON file path is required');
  if (!fs.existsSync(source)) throw new Error(`Timeline file not found: ${source}`);

  const outDir = path.resolve(output);
  await fs.promises.mkdir(outDir, { recursive: true });

  let briefText = instructions || '';
  if (briefFile) {
    const fileText = await fs.promises.readFile(briefFile, 'utf8');
    briefText = [fileText.trim(), briefText.trim()].filter(Boolean).join('\n\n');
  }

  const genres = parseGenreSpec({ genre, classical, modern });

  console.log(`\n🎬 Mediocre Timeline Scoring`);
  console.log(`   Source:  ${path.resolve(source)}`);
  console.log(`   Genre:   ${genres.hybrid} (style: ${style})`);
  console.log(`   Output:  ${outDir}`);

  let { sheet, rawScenes, sourceFormat } = buildSpottingSheetFromFile(source, {
    profile,
    mode,
    title,
    musicalBrief: briefText,
    includeBonus,
    defaultBpm: defaultBpm ? Number(defaultBpm) : undefined,
  });

  if (aiSpot && sourceFormat !== 'spotting-sheet' && rawScenes.length > 0) {
    console.log(`\n🧠 Running AI dramatic spotting across ${rawScenes.length} scenes...`);
    sheet = await runAiSpotting({
      rawScenes,
      baseSheet: sheet,
      genre: genres.hybrid,
      style,
      musicalBrief: briefText,
    });
  }

  const spottingJsonPath = path.join(outDir, 'spotting-sheet.json');
  const spottingMdPath = path.join(outDir, 'spotting-sheet.md');
  await fs.promises.writeFile(spottingJsonPath, JSON.stringify(sheet, null, 2));
  await fs.promises.writeFile(spottingMdPath, formatSpottingSheetMarkdown(sheet));

  const musicCuesCount = sheet.cues.filter((c) => c.kind === 'music').length;
  const tacetCuesCount = sheet.cues.filter((c) => c.kind === 'tacet').length;
  console.log(`\n📋 Spotting sheet saved:`);
  console.log(`   JSON: ${spottingJsonPath}`);
  console.log(`   MD:   ${spottingMdPath}`);
  console.log(`   Format: ${sheet.sourceFormat} | Profile: ${sheet.profile} | Mode: ${sheet.mode}`);
  console.log(`   Duration: ${sheet.totalDurationSec.toFixed(2)}s | Cues: ${musicCuesCount} music + ${tacetCuesCount} tacet`);
  for (const c of sheet.cues) {
    const tag = c.kind === 'tacet' ? 'TACET' : `${c.bars}b ${c.meter} @ ${c.tempo}, K:${c.key}`;
    console.log(`     ${String(c.index).padStart(2, ' ')}. [${c.id}] ${c.name} (${c.startSec.toFixed(2)}s → ${c.endSec.toFixed(2)}s, ${c.targetDurSec.toFixed(2)}s) — ${tag}`);
  }

  if (spottingOnly) {
    return { spottingJsonPath, spottingMdPath, sheet, manifestPath: null, results: [] };
  }

  // Load or plan shared ensemble roster (+ drum kit when ensemble includes a perc voice)
  const ensemblePath = path.join(outDir, 'ensemble-plan.json');
  let ensemble;
  let drumPrescription = null;
  if (fs.existsSync(ensemblePath) && (cuesFilter || resume || sourceFormat === 'spotting-sheet')) {
    ensemble = JSON.parse(await fs.promises.readFile(ensemblePath, 'utf8'));
    drumPrescription = ensemble.drumPrescription || null;
    console.log(`\n🎻 Reusing existing ensemble plan from ${ensemblePath}`);
  } else {
    console.log(`\n🎻 Planning unified ensemble across ${musicCuesCount} musical cue(s)...`);
    ensemble = await planScoreEnsemble({
      sheet,
      genre: genres.hybrid,
      classicalGenre: genres.classical,
      modernGenre: genres.modern,
      style,
      instruments,
    });
    if (ensemble.voices.some((v) => v.clef === 'perc')) {
      console.log(`\n🥁 Ensemble includes percussion voice — selecting drummap kit...`);
      drumPrescription = await selectDrumKit({
        classicalGenre: genres.classical,
        modernGenre: genres.modern,
        userInstructions: [sheet.musicalBrief, ensemble.styleNotes].filter(Boolean).join('\n\n'),
      });
      if (!drumPrescription) {
        // Fallback minimal brushed/acoustic kit so perc voice has valid drummap entries and never silences to rests
        drumPrescription = {
          drumKit: [
            { gm: 36, name: 'Bass Drum 1', role: 'foundation' },
            { gm: 38, name: 'Acoustic Snare', role: 'foundation' },
            { gm: 42, name: 'Closed Hi-Hat', role: 'timekeeping' },
            { gm: 51, name: 'Ride Cymbal 1', role: 'timekeeping' },
            { gm: 37, name: 'Side Stick', role: 'accent' },
            { gm: 80, name: 'Mute Triangle', role: 'color' },
          ],
          patternGuidance: 'Use restrained acoustic brushes, gentle ride/hi-hat pulse, and subtle rhythmic accents that stay well below spoken narration.',
          reasoning: 'Fallback acoustic underscore percussion kit to guarantee valid %%MIDI drummap bindings.',
        };
      }
      ensemble.drumPrescription = drumPrescription;
    }
    await fs.promises.writeFile(ensemblePath, JSON.stringify(ensemble, null, 2));
    console.log(`   Voices (${ensemble.voices.length}): ${ensemble.voices.map((v) => `${v.id}=${v.name}(GM ${v.midiProgram})`).join(', ')}`);
  }

  const manifestPath = path.join(outDir, 'cues_manifest.json');
  let priorManifestCues = [];
  if (cuesFilter && fs.existsSync(manifestPath)) {
    try {
      const prior = JSON.parse(await fs.promises.readFile(manifestPath, 'utf8'));
      if (Array.isArray(prior.cues)) priorManifestCues = prior.cues;
    } catch { /* start fresh */ }
  }
  const manifest = {
    version: SPOTTING_SHEET_VERSION,
    title: sheet.title,
    sourcePath: sheet.sourcePath,
    sourceFormat: sheet.sourceFormat,
    profile: sheet.profile,
    mode: sheet.mode,
    genre: genres.hybrid,
    style,
    totalDurationSec: sheet.totalDurationSec,
    ensemble,
    cues: priorManifestCues,
  };
  const upsertManifestCue = (entry) => {
    const idx = manifest.cues.findIndex((c) => c.id === entry.id);
    if (idx >= 0) manifest.cues[idx] = entry;
    else manifest.cues.push(entry);
    manifest.cues.sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  };

  if (sheet.mode === 'continuous') {
    // Default mode: compose ONE continuous multi-segment score via segmentedPrompt so
    // every scene literally sees all prior scenes' ABC notation, followed by ONE
    // orchestrator/QA pass over the complete work.
    const {
      segmentPlan,
      totalTargetSec,
      totalCompiledSec,
      segmentTimings,
    } = buildContinuousSegmentPlan(sheet, ensemble);

    const slug = (sheet.title || 'timeline_score').replace(/[^a-zA-Z0-9_-]+/g, '_');
    const abcPath = path.join(outDir, `${slug}.abc`);
    const partialPath = path.join(outDir, `${slug}_partial.abc`);
    const planPath = path.join(outDir, `${slug}_segment_plan.json`);
    await fs.promises.writeFile(planPath, JSON.stringify({ totalTargetSec, totalCompiledSec, segmentTimings, segmentPlan }, null, 2));

    console.log(`\n🎼 Continuous Segmented Score Plan (${segmentPlan.segments.length} segments, target ${totalTargetSec.toFixed(2)}s, grid ${totalCompiledSec.toFixed(2)}s, drift ${(totalCompiledSec - totalTargetSec).toFixed(2)}s):`);
    for (const st of segmentTimings) {
      const tag = st.kind === 'tacet' ? `TACET ${st.bars}b` : `${st.bars}b ${st.meter} K:${st.key} @ ${st.tempo}`;
      console.log(`   Seg ${String(st.segmentIndex).padStart(2, ' ')}: ${st.name} (${st.startSec.toFixed(2)}s → ${st.endSec.toFixed(2)}s) — ${tag}`);
    }

    // Compact authoritative timeline/offset manifest handed to EVERY downstream agent
    // (timidity-config, orchestrator, QA, modifySegment) so no agent ever guesses timestamps.
    const timelineManifest = [
      `## AUTHORITATIVE COMPILED TIMELINE & SEGMENT OFFSETS (${totalTargetSec.toFixed(2)}s total, ${segmentTimings.length} segments)`,
      ...segmentPlan.segments.map((seg, idx) => {
        const st = segmentTimings[idx];
        const header = `Seg ${idx + 1} [${seg.cueId}] "${seg.name}" | ${seg.startSec.toFixed(2)}s → ${seg.endSec.toFixed(2)}s (target end ${seg.targetEndSec.toFixed(2)}s) | ${seg.bars}b ${seg.meter} K:${seg.key} Q:${seg.tempo}${seg.isTacet ? ' | TACET (DETERMINISTIC SILENCE — DO NOT ADD NOTES)' : ''}`;
        if (seg.isTacet) return `- ${header}`;
        const keyLines = (seg.brief || '')
          .split('\n')
          .filter((l) => /HIT POINTS|DIALOGUE|FOREGROUND|SCENE TEXT|SCORING BRIEF/i.test(l))
          .slice(0, 4)
          .map((l) => `    ${l.trim()}`);
        return [`- ${header}`, ...keyLines].join('\n');
      }),
    ].join('\n');

    const segmentBriefs = segmentPlan.segments.map((seg, idx) => ({
      segmentIndex: idx + 1,
      cueId: seg.cueId,
      name: seg.name,
      startSec: seg.startSec,
      endSec: seg.endSec,
      bars: seg.bars,
      meter: seg.meter,
      key: seg.key,
      tempo: seg.tempo,
      isTacet: Boolean(seg.isTacet),
      brief: seg.brief || '',
    }));

    const hardReqs = [
      sheet.musicalBrief,
      ensemble.styleNotes,
      `CONTINUOUS TIMELINE SCORE: Total target duration is ${totalTargetSec.toFixed(2)}s across ${segmentPlan.segments.length} connected segments. Continue voice-leading, motifs, and dynamics naturally from the end of each preceding segment. Respect EVERY segment's exact bar count, meter, key, and tempo. Keep TACET segments completely silent (rests only). NEVER use %%ENSEMBLE voice >0 or %%PNEUMA humanize/drift/rubato.`,
    ].filter(Boolean).join('\n\n');

    let resumeAbc = null;
    if (resume && fs.existsSync(partialPath)) {
      resumeAbc = await fs.promises.readFile(partialPath, 'utf8');
      console.log(`\n⏩ Resuming continuous composition from ${partialPath}`);
    }

    let abc = await generateMusicWithAgent({
      genre: genres.hybrid,
      classicalGenre: genres.classical,
      modernGenre: genres.modern,
      style,
      instruments: ensemble.voices.map((v) => v.name).join(', '),
      userInstructions: hardReqs,
      drumPrescription,
      segmentPlan,
      objectMode,
      resumeAbc,
      onSegmentComplete: async (partialAbc) => {
        await fs.promises.writeFile(partialPath, partialAbc);
      },
    });

    abc = cleanAbcNotation(abc);
    await fs.promises.writeFile(abcPath, abc);

    // Generate companion .timidity.cfg (selected soundfonts fed into orchestrator + auto-discovered by fluidsynth-hq.sh)
    let selectedSoundfonts = null;
    let timidityConfigPath = null;
    try {
      console.log(`\n🎛️ Generating TiMidity config for ${slug}...`);
      const cfgResult = await arrangeSoundfontsAndGenerateConfig({
        abcNotation: abc,
        genre: genres.hybrid,
        classicalGenre: genres.classical,
        modernGenre: genres.modern,
        style,
        musicalBrief: sheet.musicalBrief || '',
        timelineContext: timelineManifest,
        outputDir: outDir,
        baseFilename: slug,
      });
      selectedSoundfonts = cfgResult.soundfonts;
      timidityConfigPath = cfgResult.configPath;
      console.log(`   ✅ TiMidity config saved: ${path.basename(cfgResult.configPath)} (${cfgResult.soundfonts.length} soundfonts)`);
    } catch (cfgErr) {
      console.warn(`   ⚠️ TiMidity config generation failed (continuing without): ${cfgErr.message}`);
    }

    const toleranceSec = Math.max(1.5, totalTargetSec * 0.015);
    if (maxIterations > 0) {
      const enhanced = await orchestratePostProcessing({
        abcFilePath: abcPath,
        musicalContext: { analysis: hardReqs, metadata: { style, genre: genres.hybrid } },
        genres,
        maxIterations,
        selectedSoundfonts,
        drumPrescription,
        objectMode,
        userInstructions: hardReqs,
        cueContext: {
          cueId: slug,
          cueName: sheet.title,
          targetDurationSec: totalTargetSec,
          toleranceSec,
          profile: sheet.profile,
          timelineManifest,
          segmentBriefs,
        },
      });
      if (enhanced?.enhancedAbc) {
        abc = cleanAbcNotation(enhanced.enhancedAbc);
        await fs.promises.writeFile(abcPath, abc);
      }
    }

    const midiMetrics = await analyzeAbcMidi(abc);
    const timing = verifyCueTiming(midiMetrics, {
      targetDurationSec: totalTargetSec,
      toleranceSec,
    });

    let midiPath = null;
    let wavPath = null;
    if (midi) {
      midiPath = abcPath.replace(/\.abc$/, '.mid');
      await execa(getAbc2midiBinary(), [abcPath, '-o', midiPath]);
      if (renderWav) {
        console.log(`\n🔊 Rendering optional WAV via ${soundfont || 'fluidsynth-hq.sh'}...`);
        wavPath = abcPath.replace(/\.abc$/, '.wav');
        await renderCueWav(midiPath, wavPath, soundfont);
      }
    }

    manifest.cues = [{
      id: slug,
      index: 1,
      name: sheet.title,
      kind: 'music',
      startSec: sheet.cues[0]?.startSec ?? 0,
      endSec: sheet.cues[sheet.cues.length - 1]?.endSec ?? totalTargetSec,
      targetDurSec: totalTargetSec,
      compiledDurSec: timing.durationSeconds,
      driftSec: timing.durationDeltaSec,
      trackAlignmentRatio: timing.trackAlignmentRatio,
      timingPassed: timing.passed,
      timingIssues: timing.issues,
      abcPath,
      midiPath,
      timidityConfigPath,
      wavPath,
      segments: segmentTimings,
    }];
    await fs.promises.writeFile(manifestPath, JSON.stringify(manifest, null, 2));
    console.log(`\n✅ Continuous timeline score complete → ${abcPath} (compiled ${timing.durationSeconds}s vs target ${totalTargetSec}s, delta ${timing.durationDeltaSec}s, align ${timing.trackAlignmentRatio != null ? (timing.trackAlignmentRatio * 100).toFixed(1) + '%' : '?'}, passed=${timing.passed})`);
    return { spottingJsonPath, spottingMdPath, manifestPath, sheet, manifest };
  }

  // Explicit --mode per-cue (with real prior-ABC + upcoming-cue continuity handoffs,
  // and WAV rendering deferred strictly to a final opt-in phase after all ABCs finish)
  const targetCues = filterCues(sheet.cues, cuesFilter);
  const pendingWavJobs = [];
  let prevComposedAbc = '';
  let prevCueMeta = null;

  for (let idx = 0; idx < targetCues.length; idx++) {
    const cue = targetCues[idx];
    const nextCue = idx < targetCues.length - 1 ? targetCues[idx + 1] : null;

    if (cue.kind === 'tacet') {
      console.log(`\n🤫 Cue ${cue.index}/${sheet.cues.length}: ${cue.name} (${cue.startSec.toFixed(2)}s → ${cue.endSec.toFixed(2)}s) — TACET (skipped)`);
      prevCueMeta = cue;
      upsertManifestCue({
        id: cue.id,
        index: cue.index,
        name: cue.name,
        kind: 'tacet',
        startSec: cue.startSec,
        endSec: cue.endSec,
        targetDurSec: cue.targetDurSec,
      });
      await fs.promises.writeFile(manifestPath, JSON.stringify(manifest, null, 2));
      continue;
    }

    console.log(`\n🎼 Cue ${cue.index}/${sheet.cues.length}: ${cue.name} [${cue.id}] (${cue.startSec.toFixed(2)}s → ${cue.endSec.toFixed(2)}s, ${cue.targetDurSec.toFixed(2)}s, ${cue.bars}b @ ${cue.tempo})`);

    try {
      const cueConstraints = formatCuePromptConstraints(cue, sheet);
      const continuityLines = [];
      if (prevCueMeta) {
        if (prevCueMeta.kind === 'tacet') {
          continuityLines.push(`## INCOMING CONTINUITY\nThis cue enters directly out of SILENCE / TACET ("${prevCueMeta.name}").`);
        } else if (prevComposedAbc) {
          const tailAbc = extractLastBarsAbc(prevComposedAbc, 4);
          continuityLines.push(
            `## INCOMING CONTINUITY (Actual final bars of preceding cue "${prevCueMeta.name}", K:${prevCueMeta.key}, M:${prevCueMeta.meter}, Q:${prevCueMeta.tempo})\nConnect voice-leading, register, and motivic recall smoothly from these exact bars:\n\`\`\`abc\n${tailAbc}\n\`\`\``
          );
        }
      }
      if (nextCue) {
        continuityLines.push(
          nextCue.kind === 'tacet'
            ? `## OUTGOING CONTINUITY\nThe next scene ("${nextCue.name}") is complete SILENCE / TACET — shape the final bar cleanly into stillness.`
            : `## OUTGOING CONTINUITY\nNext cue is "${nextCue.name}" (K:${nextCue.key}, M:${nextCue.meter}, Q:${nextCue.tempo}, mood: ${nextCue.mood}) — set up a clean musical handoff on the final bar.`
        );
      }

      const hardReqs = [sheet.musicalBrief, ensemble.styleNotes, cueConstraints, ...continuityLines].filter(Boolean).join('\n\n');

      const segmentPlan = {
        title: `${sheet.title} — ${cue.name}`,
        meter: cue.meter,
        unitNoteLength: '1/8',
        key: cue.key || ensemble.key || 'C',
        voices: ensemble.voices,
        segments: cue.segments.map((s) => ({
          name: s.name,
          bars: s.bars,
          meter: s.meter || cue.meter,
          key: cue.key || ensemble.key || 'C',
          tempo: s.tempo,
          brief: s.brief,
        })),
      };

      let abc = await generateMusicWithAgent({
        genre: genres.hybrid,
        classicalGenre: genres.classical,
        modernGenre: genres.modern,
        style,
        instruments: ensemble.voices.map((v) => v.name).join(', '),
        userInstructions: hardReqs,
        drumPrescription,
        segmentPlan,
        objectMode,
      });

      const abcPath = path.join(outDir, `${cue.id}.abc`);
      abc = cleanAbcNotation(abc);
      await fs.promises.writeFile(abcPath, abc);

      const toleranceSec = Math.max(0.5, Math.min(1.2, cue.targetDurSec * 0.04));

      if (maxIterations > 0) {
        const enhanced = await orchestratePostProcessing({
          abcFilePath: abcPath,
          musicalContext: { analysis: hardReqs, metadata: { style, genre: genres.hybrid } },
          genres,
          maxIterations,
          drumPrescription,
          objectMode,
          userInstructions: hardReqs,
          cueContext: {
            cueId: cue.id,
            cueName: cue.name,
            targetDurationSec: cue.targetDurSec,
            toleranceSec,
            profile: sheet.profile,
          },
        });
        if (enhanced?.enhancedAbc) {
          abc = cleanAbcNotation(enhanced.enhancedAbc);
          await fs.promises.writeFile(abcPath, abc);
        }
      }

      const midiMetrics = await analyzeAbcMidi(abc);
      const timing = verifyCueTiming(midiMetrics, {
        targetDurationSec: cue.targetDurSec,
        toleranceSec,
      });

      let midiPath = null;
      let wavPath = null;
      if (midi) {
        midiPath = path.join(outDir, `${cue.id}.mid`);
        await execa(getAbc2midiBinary(), [abcPath, '-o', midiPath]);
        if (renderWav) {
          wavPath = path.join(outDir, `${cue.id}.wav`);
          pendingWavJobs.push({ id: cue.id, midiPath, wavPath });
        }
      }

      console.log(
        `   ${timing.passed ? '✅' : '⚠️'} ${cue.id}: compiled ${timing.durationSeconds ?? '?'}s vs target ${cue.targetDurSec.toFixed(2)}s (delta ${timing.durationDeltaSec ?? '?'}s, align ${timing.trackAlignmentRatio != null ? (timing.trackAlignmentRatio * 100).toFixed(1) + '%' : '?'})`
      );

      prevComposedAbc = abc;
      prevCueMeta = cue;

      upsertManifestCue({
        id: cue.id,
        index: cue.index,
        name: cue.name,
        kind: 'music',
        startSec: cue.startSec,
        endSec: cue.endSec,
        targetDurSec: cue.targetDurSec,
        fadeInSec: cue.fadeInSec,
        fadeOutSec: cue.fadeOutSec,
        gain: cue.gain,
        compiledDurSec: timing.durationSeconds,
        driftSec: timing.durationDeltaSec,
        trackAlignmentRatio: timing.trackAlignmentRatio,
        timingPassed: timing.passed,
        timingIssues: timing.issues,
        abcPath,
        midiPath,
        wavPath,
      });
    } catch (cueErr) {
      console.error(`   ❌ Cue ${cue.id} failed: ${cueErr.message}`);
      upsertManifestCue({
        id: cue.id,
        index: cue.index,
        name: cue.name,
        kind: 'music',
        startSec: cue.startSec,
        endSec: cue.endSec,
        targetDurSec: cue.targetDurSec,
        timingPassed: false,
        error: cueErr.message,
      });
    }
    await fs.promises.writeFile(manifestPath, JSON.stringify(manifest, null, 2));
  }

  // Deferred opt-in WAV rendering (never stalls ABC composition between cues)
  if (renderWav && pendingWavJobs.length > 0) {
    console.log(`\n🔊 Rendering ${pendingWavJobs.length} optional WAV(s) after ABC/MIDI completion...`);
    for (const job of pendingWavJobs) {
      await renderCueWav(job.midiPath, job.wavPath, soundfont);
      console.log(`   ✅ ${path.basename(job.wavPath)}`);
    }
  }

  console.log(`\n✅ Timeline scoring complete! Manifest: ${manifestPath}`);
  return { spottingJsonPath, spottingMdPath, manifestPath, sheet, manifest };
}

export default scoreTimeline;
