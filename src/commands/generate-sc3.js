/**
 * SuperCollider (.scd + .sh) Post-Generation Step & Standalone CLI Command.
 *
 * Runs as a separate final step after ABC composition and `abc2midi-llm` MIDI compilation:
 *   1. Compiles/reads the `.mid` via the configured `abc2midi-llm` fork binary (no custom ABC parser!)
 *   2. Extracts companion `.md` Section 6 Audio Processing Suggestions (strictly isolated per piece)
 *   3. Designs the studio mix plan (AI agent when USE_AGENTS=true & AGENT_SC3=true, else deterministic)
 *   4. Writes `_sc3_events.tsv`, `_sc3_cc.tsv`, `_sc3_pb.tsv`, `_sc3_meta.json`, `<stem>.scd`,
 *      and executable `<stem>_sc3.sh` (supporting both `--silent` and `--play` live playback)
 *   5. Optionally executes `<stem>_sc3.sh` immediately when `--render` / `--sc3-render` is passed
 */

import fs from 'fs';
import path from 'path';
import { execa } from 'execa';
import { isAgentEnabled, isAudioCriticEnabled } from '../utils/feature-flags.js';
import {
  critiqueAudioWithAgent,
  formatAudioCriticMarkdown,
  averageAudioCriticScore,
} from '../agents/audio-critic/index.js';
import {
  buildSc3DataFromAbcViaFork,
  findCompanionContext,
  writeSc3DataFiles,
} from '../sc3/midi-to-sc3-data.js';
import {
  buildDeterministicMixPlan,
  DEFAULT_STUDIO_MANIFEST,
} from '../sc3/voice-mapper.js';
import { generateSc3PatchSource } from '../sc3/sc3-patch-generator.js';
import { generateSc3RunnerScript } from '../sc3/sc3-script-generator.js';
import { designSc3MixWithAgent } from '../agents/sc3/index.js';
import {
  buildDeterministicAssetPlan,
  generateElevenLabsAssets,
  loadVoiceCastRegistry,
} from '../sc3/elevenlabs-assets.js';
import { verifySc3RenderWavs, formatVerificationSummary } from '../sc3/wav-verifier.js';

/**
 * Emit a machine-readable stage event for the MEDIOCRE Studio UI (`MEDIOCRE_STUDIO_EVENTS=1`)
 * and atomically persist `<stem>_studio_run.json` in `outDir`.
 */
async function updateStudioRunState(studioRunPath, state, stage, detail = {}) {
  state.stage = stage;
  state.updatedAt = new Date().toISOString();
  state.stages.push({ stage, at: state.updatedAt, ...detail });
  try {
    await fs.promises.writeFile(studioRunPath, JSON.stringify(state, null, 2), 'utf-8');
  } catch { /* non-fatal */ }
  if (process.env.MEDIOCRE_STUDIO_EVENTS === '1') {
    process.stdout.write(`[STUDIO_EVENT] ${JSON.stringify({ stem: state.stem, stage, at: state.updatedAt, ...detail })}\n`);
  }
}

/**
 * Generate the SuperCollider `.scd` patch and executable `.sh` capture/playback script
 * for a single ABC composition using the `abc2midi-llm` compiled MIDI as source of truth.
 *
 * @param {string} abcFilePath
 * @param {Object} [options]
 * @param {string} [options.output] - Output directory (defaults to ABC file's directory)
 * @param {string} [options.manifest] - Path to centralized master_studio_manifest.scd
 * @param {'silent' | 'play'} [options.mode='silent'] - Default mode embedded in the `.sh` script
 * @param {boolean} [options.useAgent] - Use SC3 LLM designer agent (defaults to isAgentEnabled('sc3'))
 * @param {boolean} [options.deterministic=false] - Force deterministic builder (skip LLM call)
 * @param {boolean} [options.reuseExistingMidi=true] - Reuse `.mid` if just compiled by `abc2midi-llm`
 * @param {number} [options.seed] - Optional `-seed` forwarded to `abc2midi-llm`
 * @param {boolean} [options.render=false] - Immediately run the generated `.sh` script to produce WAVs
 * @param {boolean} [options.stereoOnly=false] - Pass `--stereo-only` when `--render` is true
 * @param {boolean} [options.liveOnly=false] - Pass `--live-only` when `--render` is true
 * @param {string|number} [options.start] - Pass `--start` when `--render` is true
 * @param {string|number} [options.end] - Pass `--end` when `--render` is true
 */
export async function generateSc3ForFile(abcFilePath, options = {}) {
  const absAbc = path.resolve(abcFilePath);
  if (!fs.existsSync(absAbc)) {
    throw new Error(`ABC file not found: ${absAbc}`);
  }

  const outDir = path.resolve(options.output || path.dirname(absAbc));
  const stem = path.basename(absAbc, '.abc');
  const manifestPath = options.manifest || DEFAULT_STUDIO_MANIFEST;
  const defaultMode = options.mode === 'play' ? 'play' : 'silent';

  await fs.promises.mkdir(outDir, { recursive: true });
  const studioRunPath = path.join(outDir, `${stem}_studio_run.json`);
  const studioState = {
    schemaVersion: 1,
    stem,
    title: stem,
    abcPath: absAbc,
    outDir,
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    stage: 'starting',
    artifacts: {},
    counts: {},
    verification: null,
    stages: [],
  };
  await updateStudioRunState(studioRunPath, studioState, 'starting', { abcPath: absAbc });

  // 1. Compile / read exact MIDI output from the abc2midi-llm fork
  const targetMidiPath = path.join(outDir, `${stem}.mid`);
  const siblingMidiPath = absAbc.replace(/\.abc$/i, '.mid');
  const midiPath = fs.existsSync(siblingMidiPath) && outDir === path.dirname(absAbc)
    ? siblingMidiPath
    : targetMidiPath;

  const parsedData = await buildSc3DataFromAbcViaFork(absAbc, {
    midiPath,
    seed: options.seed,
    reuseExisting: options.reuseExistingMidi !== false,
  });

  studioState.title = parsedData.title || stem;
  studioState.artifacts.midiPath = parsedData.midiPath;
  studioState.counts.voices = parsedData.numVoices;
  studioState.counts.notes = parsedData.totalEvents;
  studioState.counts.durationSec = Number(parsedData.durationSec.toFixed(2));
  studioState.counts.directivesScanned = (parsedData.allDirectives || []).length;
  await updateStudioRunState(studioRunPath, studioState, 'midi_compiled', {
    usedFork: parsedData.usedFork,
    voices: parsedData.numVoices,
    notes: parsedData.totalEvents,
    durationSec: studioState.counts.durationSec,
  });

  if (!parsedData.usedFork) {
    console.warn(
      `  ⚠️ Using stock abc2midi ("${parsedData.compiledBy}"). For full %%PNEUMA/%%ENSEMBLE/%%TRANSFORM support, pass --abc2midi /path/to/abc2midi-llm/abc2midi or set MEDIOCRE_ABC2MIDI.`
    );
  }

  // 2. Locate companion .md / _description.json & extract THIS piece's Section 6 notes
  const companionCtx = await findCompanionContext(absAbc);

  // 3. Build SC3 studio mix plan (AI SC3 designer agent BY DEFAULT unless --deterministic is set; auto-falls back to deterministic on any LLM error)
  const shouldUseAgent = !options.deterministic && (options.useAgent ?? true);
  let mixPlan = shouldUseAgent
    ? await designSc3MixWithAgent({ parsedData, companionCtx, manifestPath })
    : buildDeterministicMixPlan(parsedData, companionCtx, manifestPath);

  // Optional Gate D (Web HITM Studio): allow user to adjust faders/banks/cues before emitting .scd
  if (options.gateController?.onSc3Mix) {
    const gate = await options.gateController.onSc3Mix({ parsedData, mixPlan, companionCtx });
    if (gate?.editedMixPlan) {
      mixPlan = gate.editedMixPlan;
    }
  }

  // 4. Write compiled event/CC/pitchbend TSVs + metadata JSON
  const dataFiles = await writeSc3DataFiles(parsedData, outDir, stem);
  studioState.artifacts.metaPath = dataFiles.metaPath;
  studioState.counts.customVoices = (mixPlan.customVoiceDefs || []).length;
  studioState.counts.customFx = (mixPlan.customFxChains || []).length;
  studioState.counts.automationRamps = (mixPlan.automationRamps || []).length;
  await updateStudioRunState(studioRunPath, studioState, 'sc3_planned', {
    customVoices: studioState.counts.customVoices,
    customFx: studioState.counts.customFx,
    automationRamps: studioState.counts.automationRamps,
    fxStyle: mixPlan.globalProfile?.fxStyle || null,
  });

  // 4.5 Unified 3-endpoint ElevenLabs Studio Assets (default: auto — runs whenever API key is present & lyrics/foley exist; non-fatal fallback ladder!)
  const elMode = String(options.elevenLabsMode ?? process.env.SC3_ELEVENLABS ?? 'auto').toLowerCase();
  let elevenLabsAssets = null;
  if (elMode !== 'off') {
    const registry = loadVoiceCastRegistry(options.voiceCastPath);
    const assetPlan =
      mixPlan.assetPlan ||
      buildDeterministicAssetPlan({
        parsedData,
        companionCtx,
        mode: elMode,
        registry,
        enableMobStacks: Boolean(options.enableMobStacks),
        sfxVariants: Number(options.sfxVariants || 1),
        agentVocalPrompt: mixPlan.elevenLabsVocalPrompt || null,
      });
    try {
      elevenLabsAssets = await generateElevenLabsAssets({
        outDir,
        stem,
        assetPlan,
        mode: elMode,
        voiceCastPath: options.voiceCastPath,
        concurrency: Number(options.elConcurrency || 3),
        strict: Boolean(options.elevenLabsStrict),
      });
      for (const w of elevenLabsAssets.warnings || []) {
        console.warn(`  ⚠️ [ElevenLabs] ${w}`);
      }
    } catch (elErr) {
      if (options.elevenLabsStrict) throw elErr;
      console.warn(`  ⚠️ [ElevenLabs] Non-fatal error (${elErr.message}) — falling back cleanly to local studio banks.`);
    }
  }

  // 5. Generate self-contained real-time `.scd` patch
  const scdPath = path.join(outDir, `${stem}.scd`);
  const scdSource = generateSc3PatchSource({
    stem,
    parsedData,
    mixPlan,
    companionCtx,
    dataFiles,
    elevenLabsAssets,
  });
  await fs.promises.writeFile(scdPath, scdSource, 'utf-8');

  // 5.5 Write `<stem>_bespoke_manifest.json` whenever bespoke SynthDefs / FX / automation ramps exist
  //     (directly consumable by the JUCE Plugin Foundry & user Plugin Vault!)
  let bespokeManifestPath = null;
  const customVoicesCount = (mixPlan.customVoiceDefs || []).length;
  const customFxCount = (mixPlan.customFxChains || []).length;
  const rampsCount = (mixPlan.automationRamps || []).length;
  if (customVoicesCount > 0 || customFxCount > 0 || rampsCount > 0) {
    bespokeManifestPath = path.join(outDir, `${stem}_bespoke_manifest.json`);
    await fs.promises.writeFile(
      bespokeManifestPath,
      JSON.stringify(
        {
          stem,
          title: parsedData.title,
          abcPath: absAbc,
          scdPath,
          generatedAt: new Date().toISOString(),
          directivesScanned: (parsedData.allDirectives || []).length,
          conductorSummary: mixPlan.conductorSummary || null,
          customVoiceDefs: mixPlan.customVoiceDefs || [],
          customFxChains: mixPlan.customFxChains || [],
          customFxDefs: mixPlan.customFxDefs || [],
          automationRamps: mixPlan.automationRamps || [],
        },
        null,
        2
      ),
      'utf-8'
    );
  }

  // 6. Generate executable `.sh` capture & live-playback script (--silent / --play)
  const scriptPath = path.join(outDir, `${stem}_sc3.sh`);
  const scriptSource = generateSc3RunnerScript({
    stem,
    scdPath,
    numChannels: parsedData.numChannels,
    numVoices: parsedData.numVoices,
    durationSec: parsedData.durationSec,
    defaultMode,
    manifestPath,
  });
  await fs.promises.writeFile(scriptPath, scriptSource, 'utf-8');
  await fs.promises.chmod(scriptPath, 0o755);

  studioState.artifacts.scdPath = scdPath;
  studioState.artifacts.scriptPath = scriptPath;
  studioState.artifacts.bespokeManifestPath = bespokeManifestPath;
  studioState.artifacts.elevenLabsManifestPath = elevenLabsAssets?.manifestPath || null;
  studioState.counts.elevenLabsMusicSections = elevenLabsAssets?.vocalSections?.length || 0;
  studioState.counts.elevenLabsClips = elevenLabsAssets?.vocalClips?.length || 0;
  await updateStudioRunState(studioRunPath, studioState, 'patch_generated', {
    scdPath,
    scriptPath,
    bespokeManifestPath,
    elevenLabsMusicSections: studioState.counts.elevenLabsMusicSections,
  });

  console.log(`  🎛️  ${stem}`);
  console.log(`     MIDI source: ${path.basename(parsedData.midiPath)} (${parsedData.usedFork ? 'abc2midi-llm fork' : 'abc2midi'}, ${parsedData.numVoices} voices, ${parsedData.totalEvents} notes, ${parsedData.durationSec.toFixed(1)}s)`);
  console.log(`     SC3 Patch:   ${scdPath} (${parsedData.numChannels} JACK2 outputs, ${mixPlan.neededBanks.length} studio WAV banks, ${mixPlan.timeCues.length} Sec6 cue(s), ${rampsCount} ramp(s))`);
  if (customVoicesCount > 0 || customFxCount > 0) {
    console.log(`     ✨ Bespoke:   ${customVoicesCount} custom voice SynthDef(s), ${customFxCount} NRT-proven FX/sidechain chain(s) → ${path.basename(bespokeManifestPath)}`);
  }
  console.log(`     SC3 Runner:  ${scriptPath} (default: --${defaultMode})`);
  if (elevenLabsAssets?.enabled) {
    const s = elevenLabsAssets.stats;
    console.log(
      `     🎤 ElevenLabs (${elMode}): ${elevenLabsAssets.vocalSections.length} music section(s), ${elevenLabsAssets.vocalClips.length} TTS/mob clip(s), ${Object.keys(elevenLabsAssets.foleyBanks || {}).length} foley bank(s) [cached: m=${s.musicCached} t=${s.ttsCached} s=${s.sfxCached}]`
    );
  } else if (parsedData.vocals?.hasLyrics) {
    console.log(`     🎤 Lyrics detected (${parsedData.vocals.lyricLineCount} line(s)) — using local studio vocal banks (pass ELEVEN_LABS_API_KEY + --sc3-elevenlabs auto for real vocals).`);
  }
  console.log(`     ▶ Silent WAV render:  "${scriptPath}" --silent`);
  console.log(`     🔊 Audible WAV render: "${scriptPath}" --play`);

  // 7. Optional immediate execution when --render / --sc3-render is explicitly requested
  let verification = null;
  let audioCritique = null;
  if (options.render) {
    const shArgs = [options.liveOnly ? '--live-only' : `--${defaultMode}`];
    if (options.stereoOnly) shArgs.push('--stereo-only');
    if (options.start !== undefined && options.start !== null) shArgs.push('--start', String(options.start));
    if (options.end !== undefined && options.end !== null) shArgs.push('--end', String(options.end));
    console.log(`\n🎬 Running SC3 capture script: ${path.basename(scriptPath)} ${shArgs.join(' ')}`);
    await execa(scriptPath, shArgs, { stdio: 'inherit' });

    if (!options.liveOnly) {
      const stWav = path.join(outDir, `${stem}-stereo-24bit-48kHz.wav`);
      const mtWav = options.stereoOnly ? null : path.join(outDir, `${stem}-multitrack-${parsedData.numChannels}ch-24bit-48kHz.wav`);
      if (fs.existsSync(stWav)) {
        verification = verifySc3RenderWavs(stWav, mtWav);
        console.log('\n' + formatVerificationSummary(verification));
        studioState.artifacts.stereoWavPath = stWav;
        studioState.artifacts.multitrackWavPath = mtWav && fs.existsSync(mtWav) ? mtWav : null;
        studioState.verification = verification;

        if (isAudioCriticEnabled(options.audioCritic)) {
          try {
            const acOut = await critiqueAudioWithAgent({
              inputPath: stWav,
              abcPath: absAbc,
              genre: companionCtx?.description?.genre || '',
              userInstructions: options.userInstructions || '',
            });
            audioCritique = acOut.critique;
            const criticJsonPath = path.join(outDir, `${stem}_critic.json`);
            const criticMdPath = path.join(outDir, `${stem}_critic.md`);
            await fs.promises.writeFile(
              criticJsonPath,
              JSON.stringify(
                {
                  schemaVersion: 1,
                  avgScore: Number(averageAudioCriticScore(acOut.critique).toFixed(2)),
                  meta: acOut.meta,
                  critique: acOut.critique,
                },
                null,
                2
              ) + '\n',
              'utf-8'
            );
            await fs.promises.writeFile(criticMdPath, formatAudioCriticMarkdown(acOut.critique, acOut.meta), 'utf-8');
            studioState.artifacts.criticJsonPath = criticJsonPath;
            studioState.artifacts.criticMdPath = criticMdPath;
            console.log(`💾 SC3 Audio Critic report saved: ${criticMdPath}`);
          } catch (acErr) {
            console.warn(`  ⚠️ [Audio Critic] Non-fatal error on ${path.basename(stWav)}: ${acErr.message}`);
          }
        }
      }
    }
    await updateStudioRunState(studioRunPath, studioState, 'rendered', {
      stereoWavPath: studioState.artifacts.stereoWavPath || null,
      multitrackWavPath: studioState.artifacts.multitrackWavPath || null,
      rmsDb: verification?.stereo?.rmsDb ?? null,
      peakDb: verification?.stereo?.peakDb ?? null,
      deadMinutes: verification?.stereo?.deadMinutes ?? null,
      criticVerdict: audioCritique?.verdict ?? null,
    });
  }

  return {
    abcPath: absAbc,
    midiPath: parsedData.midiPath,
    scdPath,
    bespokeManifestPath,
    studioRunPath,
    scriptPath,
    dataFiles,
    parsedData,
    mixPlan,
    elevenLabsAssets,
    verification,
    audioCritique,
  };
}

/**
 * Separate end-of-pipeline SC3 workflow runner invoked at the very end of
 * `generate`, `compose`, `modify`, `enhance`, `combine`, `mix-and-match`,
 * `more-like-this`, `score-timeline`, and `evolve` when `--sc3` (or `AGENT_SC3=true`) is enabled.
 *
 * @param {string[]} abcFiles
 * @param {Object} [options]
 */
export async function runSc3WorkflowForFiles(abcFiles, options = {}) {
  const validFiles = (abcFiles || []).filter((f) => typeof f === 'string' && f.endsWith('.abc') && fs.existsSync(f));
  if (validFiles.length === 0) return [];

  console.log(`\n⚡ SuperCollider Studio Step (${validFiles.length} piece(s), ZERO SF2, powered by abc2midi-llm MIDI)...`);
  const results = [];
  for (const abcFile of validFiles) {
    try {
      const res = await generateSc3ForFile(abcFile, options);
      results.push(res);
    } catch (err) {
      console.warn(`  ⚠️ SC3 patch generation failed for ${path.basename(abcFile)}: ${err.message}`);
    }
  }
  return results;
}
