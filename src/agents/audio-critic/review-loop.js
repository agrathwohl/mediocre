/**
 * Per-Movement Closed-Loop Audio Critic Orchestration
 *
 * Cadence & Ownership:
 *   - Runs ONCE per completed movement (NEVER inside the per-iteration ABC loop).
 *   - When `--sc3` is enabled: NEVER runs TiMidity/FluidSynth MIDI audition audio.
 *     Renders real SuperCollider 24-bit/48kHz stereo WAV first (auto-triggering a
 *     silent `--stereo-only` SC3 render if `--sc3-render` was not explicitly passed),
 *     and Audio Critic listens exclusively to that real SC3 WAV.
 *   - When `--sc3` is disabled: Audio Critic listens to one rendered audition WAV for
 *     the completed movement.
 *   - Audio Critic (`agy gemini-4-neon --effort high`) produces structured ear-grounded
 *     feedback, then hands control to the **Orchestrator** (main active provider).
 *   - The **Orchestrator** decides whether feedback is warranted:
 *       - `accept`             -> keep movement; Audio Critic does NOT run again.
 *       - `revise_sc3`         -> (SC3 mode only) send directive + preserveHighlights to
 *                                 SC3 Mix Architect (reusing cached ElevenLabs vocals),
 *                                 re-render real SC3 WAV, re-run Audio Critic to verify.
 *       - `revise_composition` -> send directive + preserveHighlights to Composition agent,
 *                                 validate ABC, re-render (full SC3 rebuild+render when
 *                                 `--sc3` on; audition WAV when off), re-run Audio Critic.
 *   - Repeats up to `maxAudioRevisions` (default: 2) rounds per movement.
 */

import fs from 'fs';
import path from 'path';
import {
  critiqueAudioWithAgent,
  formatAudioCriticMarkdown,
  averageAudioCriticScore,
} from './index.js';
import { orchestratorAudioReviewDecision } from '../orchestrator/index.js';
import { generateSc3ForFile } from '../../commands/generate-sc3.js';
import { modifyMusicWithAgent } from '../composition/index.js';
import { validateAbcNotation } from '../../utils/claude.js';
import { convertToMidi } from '../../commands/convert-midi.js';
import { loadCompositionContext } from '../../utils/orchestrator-context.js';

/**
 * Derive a clean revision ABC filename (`<base>_acrev1.abc`, `<base>_acrev2.abc`, ...)
 * without stacking suffixes (`_acrev1_acrev2.abc`).
 */
export function deriveRevisionAbcPath(abcPath, roundNum) {
  const dir = path.dirname(abcPath);
  const stem = path.basename(abcPath, '.abc').replace(/_acrev\d+$/i, '');
  return path.join(dir, `${stem}_acrev${roundNum}.abc`);
}

function directiveRequestsVocalRegen(directive = '') {
  return /\b(re-?record|re-?generate|re-?synth\w*|new\s+elevenlabs)\b.*\b(vocal|lyric|voice|elevenlabs)/i.test(
    String(directive || '')
  );
}

/**
 * If `assets_el/<prevStem>/assets_manifest.scd` exists, symlink `assets_el/<nextStem>` -> `prevStem`
 * so composition revisions preserve cached ElevenLabs vocal/foley stems at zero extra API cost.
 */
function preserveElevenLabsAssetsForNewStem(outDir, prevStem, nextStem) {
  if (!outDir || !prevStem || !nextStem || prevStem === nextStem) return false;
  const elRoot = path.join(outDir, 'assets_el');
  const prevDir = path.join(elRoot, prevStem);
  const prevManifest = path.join(prevDir, 'assets_manifest.scd');
  const nextDir = path.join(elRoot, nextStem);
  if (!fs.existsSync(prevManifest) || fs.existsSync(nextDir)) return false;
  try {
    fs.symlinkSync(prevStem, nextDir, 'dir');
    return true;
  } catch {
    return false;
  }
}

function saveCritiqueArtifacts(outDir, stem, critique, meta) {
  fs.mkdirSync(outDir, { recursive: true });
  const jsonPath = path.join(outDir, `${stem}_critic.json`);
  const mdPath = path.join(outDir, `${stem}_critic.md`);
  const payload = {
    schemaVersion: 1,
    avgScore: Number(averageAudioCriticScore(critique).toFixed(2)),
    meta,
    critique,
  };
  fs.writeFileSync(jsonPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  fs.writeFileSync(mdPath, formatAudioCriticMarkdown(critique, meta), 'utf8');
  return { jsonPath, mdPath };
}

/**
 * Snapshot key rendered SC3 artifacts for a pass so a regressed revision can NEVER
 * overwrite a higher-scoring pass on disk.
 */
function snapshotPassArtifacts(outDir, stem, roundNum, sc3Result) {
  const snapDir = path.join(outDir, '.critic_passes', `pass_${roundNum}`);
  try {
    fs.mkdirSync(snapDir, { recursive: true });
    const candidates = [
      sc3Result?.stereoWavPath,
      sc3Result?.scdPath,
      sc3Result?.bespokeManifestPath,
      path.join(outDir, `${stem}_critic.json`),
      path.join(outDir, `${stem}_critic.md`),
      path.join(outDir, `${stem}-sc3.log`),
    ].filter((p) => p && fs.existsSync(p));
    const copied = [];
    for (const src of candidates) {
      const dst = path.join(snapDir, path.basename(src));
      fs.copyFileSync(src, dst);
      copied.push({ src, dst });
    }
    return { snapDir, copied };
  } catch {
    return null;
  }
}

function restorePassSnapshot(snapshot) {
  if (!snapshot?.copied?.length) return false;
  let ok = true;
  for (const { src, dst } of snapshot.copied) {
    try {
      if (fs.existsSync(dst)) fs.copyFileSync(dst, src);
    } catch {
      ok = false;
    }
  }
  return ok;
}

/**
 * Compute the exact `generateSc3ForFile` options for an Audio-Critic-backed SC3 render:
 * - Always renders a real SC3 stereo WAV (`render: true`, `liveOnly: false`).
 * - If caller did NOT pass `--sc3-render`, forces fast silent stereo-only capture.
 * - On revision rounds, preserves existing `assets_el/<stem>/assets_manifest.scd` without
 *   re-calling ElevenLabs unless the directive explicitly asks to regenerate vocals.
 */
export function buildAudioCriticSc3Options({
  sc3Options = {},
  outDir,
  stem,
  revisionDirective = '',
  preserveHighlights = [],
  previousMixPlan = null,
  isRevision = false,
  reuseExistingMidi = true,
}) {
  const callerRequestedRender = Boolean(sc3Options.render);
  const opts = {
    ...sc3Options,
    output: outDir,
    render: true,
    liveOnly: false,
    mode: callerRequestedRender ? (sc3Options.mode === 'play' ? 'play' : 'silent') : 'silent',
    stereoOnly: callerRequestedRender ? Boolean(sc3Options.stereoOnly) : true,
    reuseExistingMidi,
    revisionDirective,
    preserveHighlights,
    ...(previousMixPlan ? { previousMixPlan } : {}),
  };

  if (isRevision) {
    const manifestPath = path.join(outDir, 'assets_el', stem, 'assets_manifest.scd');
    const importedMetaPath = path.join(outDir, 'assets_el', stem, 'imported_assets.json');
    if (fs.existsSync(importedMetaPath)) {
      opts.elevenLabsMode = 'import';
    } else if (fs.existsSync(manifestPath) && !directiveRequestsVocalRegen(revisionDirective)) {
      opts.elevenLabsMode = 'off';
    }
  }

  return opts;
}

/**
 * Run the per-movement Audio Critic + Orchestrator closed-loop review on a single movement ABC.
 */
export async function runPerMovementAudioCriticLoop(options = {}) {
  const {
    abcPath,
    sc3Enabled = false,
    sc3Options = {},
    genres = {},
    userInstructions = '',
    maxAudioRevisions = 2,
    drumPrescription = null,
    customSystemPrompt = null,
    objectMode = true,
    outputDir = null,
    _critiqueAudio = critiqueAudioWithAgent,
    _decide = orchestratorAudioReviewDecision,
    _generateSc3 = generateSc3ForFile,
    _modifyMusic = modifyMusicWithAgent,
    _validateAbc = validateAbcNotation,
    _convertMidi = convertToMidi,
  } = options;

  if (!abcPath) {
    throw new Error('runPerMovementAudioCriticLoop requires abcPath');
  }

  let currentAbcPath = path.resolve(abcPath);
  const originalAbcPath = currentAbcPath;
  const resolvedOutDir = path.resolve(outputDir || sc3Options.output || path.dirname(currentAbcPath));
  const maxRevs = Math.max(0, Number.isFinite(Number(maxAudioRevisions)) ? Math.floor(Number(maxAudioRevisions)) : 2);

  // Best-effort companion metadata enrichment for genres / drumPrescription
  let resolvedGenres = {
    classical: genres.classical || '',
    modern: genres.modern || '',
    hybrid: genres.hybrid || '',
  };
  let resolvedDrumPrescription = drumPrescription;
  if (!resolvedGenres.hybrid || !resolvedDrumPrescription) {
    try {
      const ctx = await loadCompositionContext(currentAbcPath);
      if (ctx?.metadata) {
        resolvedGenres = {
          classical: resolvedGenres.classical || ctx.metadata.classicalGenre || '',
          modern: resolvedGenres.modern || ctx.metadata.modernGenre || '',
          hybrid: resolvedGenres.hybrid || ctx.metadata.genre || '',
        };
        resolvedDrumPrescription = resolvedDrumPrescription || ctx.metadata.drumPrescription || null;
      }
    } catch {
      // Companion metadata is optional (e.g. standalone `mediocre sc3` on an external ABC)
    }
  }

  const label = path.basename(currentAbcPath);
  console.log(`\n🎧 Per-Movement Audio Critic Loop: ${label}`);
  console.log(`   Mode: ${sc3Enabled ? 'SuperCollider Real Stereo WAV (NO TiMidity/FluidSynth)' : 'MIDI/SoundFont Audition WAV (SC3 disabled)'}`);
  console.log(`   Max Orchestrator-approved revision rounds: ${maxRevs}`);

  let sc3Result = null;
  let currentCritique = null;
  let currentMeta = null;
  const history = [];
  let revisionRoundsPerformed = 0;

  // ── Round 0: Initial per-movement render + first Audio Critic listen ──
  const initialStem = path.basename(currentAbcPath, '.abc');
  if (sc3Enabled) {
    if (!sc3Options.render) {
      console.log(`   ⚡ Auto-enabling silent stereo SC3 render for ${initialStem} so Audio Critic hears real SuperCollider audio.`);
    }
    const r0Sc3Opts = buildAudioCriticSc3Options({
      sc3Options,
      outDir: resolvedOutDir,
      stem: initialStem,
      isRevision: false,
      reuseExistingMidi: sc3Options.reuseExistingMidi !== false,
    });
    sc3Result = await _generateSc3(currentAbcPath, r0Sc3Opts);
    if (!sc3Result?.stereoWavPath) {
      throw new Error(`SC3 render did not produce stereoWavPath for ${label} — refusing to fall back to TiMidity/FluidSynth while --sc3 is enabled.`);
    }
    try {
      const cRes = await _critiqueAudio({
        inputPath: sc3Result.stereoWavPath,
        abcPath: currentAbcPath,
        genre: resolvedGenres.hybrid,
        classicalGenre: resolvedGenres.classical,
        modernGenre: resolvedGenres.modern,
        userInstructions,
        forceMidiRender: false,
      });
      currentCritique = cRes.critique;
      currentMeta = cRes.meta;
    } catch (criticErr) {
      console.warn(`⚠️  Audio Critic unavailable for ${label} (${criticErr.message}) — keeping rendered SC3 audio and continuing without blocking.`);
      const historyPath = path.join(resolvedOutDir, `${initialStem}_audio_review_history.json`);
      fs.writeFileSync(
        historyPath,
        JSON.stringify(
          {
            schemaVersion: 1,
            originalAbcPath,
            finalAbcPath: currentAbcPath,
            sc3Enabled,
            maxAudioRevisions: maxRevs,
            revisionRoundsPerformed: 0,
            criticSkipped: true,
            criticError: criticErr.message,
            finalAvgScore: null,
            finalVerdict: null,
            history: [],
          },
          null,
          2
        ) + '\n',
        'utf8'
      );
      return {
        originalAbcPath,
        finalAbcPath: currentAbcPath,
        sc3Result,
        finalCritique: null,
        meta: null,
        history: [],
        historyPath,
        criticJsonPath: null,
        criticMdPath: null,
        revisionRoundsPerformed: 0,
        criticSkipped: true,
        criticError: criticErr.message,
      };
    }
  } else {
    try {
      const cRes = await _critiqueAudio({
        inputPath: currentAbcPath,
        abcPath: currentAbcPath,
        genre: resolvedGenres.hybrid,
        classicalGenre: resolvedGenres.classical,
        modernGenre: resolvedGenres.modern,
        userInstructions,
        forceMidiRender: true,
      });
      currentCritique = cRes.critique;
      currentMeta = cRes.meta;
    } catch (criticErr) {
      console.warn(`⚠️  Audio Critic unavailable for ${label} (${criticErr.message}) — continuing without blocking.`);
      const historyPath = path.join(resolvedOutDir, `${initialStem}_audio_review_history.json`);
      fs.writeFileSync(
        historyPath,
        JSON.stringify(
          {
            schemaVersion: 1,
            originalAbcPath,
            finalAbcPath: currentAbcPath,
            sc3Enabled,
            maxAudioRevisions: maxRevs,
            revisionRoundsPerformed: 0,
            criticSkipped: true,
            criticError: criticErr.message,
            finalAvgScore: null,
            finalVerdict: null,
            history: [],
          },
          null,
          2
        ) + '\n',
        'utf8'
      );
      return {
        originalAbcPath,
        finalAbcPath: currentAbcPath,
        sc3Result,
        finalCritique: null,
        meta: null,
        history: [],
        historyPath,
        criticJsonPath: null,
        criticMdPath: null,
        revisionRoundsPerformed: 0,
        criticSkipped: true,
        criticError: criticErr.message,
      };
    }
  }

  let savedReports = saveCritiqueArtifacts(resolvedOutDir, initialStem, currentCritique, currentMeta);

  // Track the highest-scoring pass so a regressed revision can NEVER overwrite a winner
  let bestPass = {
    round: 0,
    avgScore: Number(averageAudioCriticScore(currentCritique).toFixed(2)),
    abcPath: currentAbcPath,
    sc3Result,
    critique: currentCritique,
    meta: currentMeta,
    savedReports,
    snapshot: sc3Enabled ? snapshotPassArtifacts(resolvedOutDir, initialStem, 0, sc3Result) : null,
  };

  // ── Closed Loop: Orchestrator decides accept | revise_sc3 | revise_composition ──
  let acceptedEarly = false;
  for (let round = 0; round < maxRevs; round++) {
    const currentAvg = Number(averageAudioCriticScore(currentCritique).toFixed(2));
    const currentAbc = fs.readFileSync(currentAbcPath, 'utf8');
    let decision = await _decide({
      audioCriticResult: currentCritique,
      audioCriticMeta: currentMeta,
      currentAbc,
      genres: resolvedGenres,
      userInstructions,
      sc3Enabled,
      revisionRound: round,
      maxAudioRevisions: maxRevs,
      audioReviewHistory: history,
    });

    if (currentCritique?.verdict === 'pass' && decision?.action !== 'accept') {
      decision = {
        ...decision,
        action: 'accept',
        reasoning: `Audio Critic verdict=pass (${currentAvg.toFixed(1)}/10) — stopping immediately without risking regression.`,
      };
    }

    history.push({
      round,
      abcPath: currentAbcPath,
      audioPath: currentMeta?.audioPath || sc3Result?.stereoWavPath || null,
      avgScore: currentAvg,
      verdict: currentCritique?.verdict || null,
      critique: currentCritique,
      decision,
      at: new Date().toISOString(),
    });

    if (decision.action === 'accept') {
      console.log(`✅ Orchestrator accepted movement "${path.basename(currentAbcPath)}" (round ${round}, avg ${currentAvg.toFixed(1)}/10).`);
      acceptedEarly = true;
      break;
    }

    const priorCritique = currentCritique;

    if (decision.action === 'revise_sc3' && sc3Enabled) {
      const stem = path.basename(currentAbcPath, '.abc');
      console.log(`\n🎛️  Audio-Critic SC3 Revision ${round + 1}/${maxRevs} for ${stem}...`);
      try {
        const revSc3Opts = buildAudioCriticSc3Options({
          sc3Options,
          outDir: resolvedOutDir,
          stem,
          revisionDirective: decision.directive,
          preserveHighlights: decision.preserveHighlights || [],
          previousMixPlan: bestPass.sc3Result?.mixPlan || sc3Result?.mixPlan || null,
          isRevision: true,
          reuseExistingMidi: true,
        });
        const nextSc3 = await _generateSc3(currentAbcPath, revSc3Opts);
        if (!nextSc3?.stereoWavPath) {
          throw new Error(`SC3 revision render did not produce stereoWavPath for ${stem}`);
        }
        sc3Result = nextSc3;
        revisionRoundsPerformed++;

        console.log(`\n🎧 Re-running Audio Critic to verify SC3 revision ${round + 1}/${maxRevs}...`);
        const verifyRes = await _critiqueAudio({
          inputPath: sc3Result.stereoWavPath,
          abcPath: currentAbcPath,
          genre: resolvedGenres.hybrid,
          classicalGenre: resolvedGenres.classical,
          modernGenre: resolvedGenres.modern,
          userInstructions,
          priorCritique,
          appliedRevisionDirective: decision.directive,
          forceMidiRender: false,
        });
        currentCritique = verifyRes.critique;
        currentMeta = verifyRes.meta;
        savedReports = saveCritiqueArtifacts(resolvedOutDir, stem, currentCritique, currentMeta);
        const nextAvg = Number(averageAudioCriticScore(currentCritique).toFixed(2));
        if (nextAvg >= bestPass.avgScore) {
          bestPass = {
            round: round + 1,
            avgScore: nextAvg,
            abcPath: currentAbcPath,
            sc3Result,
            critique: currentCritique,
            meta: currentMeta,
            savedReports,
            snapshot: snapshotPassArtifacts(resolvedOutDir, stem, round + 1, sc3Result),
          };
        } else {
          console.warn(
            `   ⚠️ SC3 revision ${round + 1} regressed (${nextAvg.toFixed(2)} < best ${bestPass.avgScore.toFixed(2)} from pass ${bestPass.round}) — preserving pass ${bestPass.round} snapshot.`
          );
        }
      } catch (revErr) {
        console.warn(`⚠️  SC3 audio revision ${round + 1} failed (${revErr.message}) — keeping prior render.`);
        history[history.length - 1].revisionError = revErr.message;
        acceptedEarly = true;
        break;
      }
      continue;
    }

    if (decision.action === 'revise_composition') {
      const prevStem = path.basename(currentAbcPath, '.abc');
      const nextAbcPath = deriveRevisionAbcPath(currentAbcPath, round + 1);
      const nextStem = path.basename(nextAbcPath, '.abc');
      console.log(`\n🎼 Audio-Critic Composition Revision ${round + 1}/${maxRevs}: ${prevStem} → ${nextStem}...`);

      try {
        const preserveBlock = Array.isArray(decision.preserveHighlights) && decision.preserveHighlights.length > 0
          ? `\n\nWORKING MOMENTS TO PRESERVE (DO NOT BREAK THESE):\n${decision.preserveHighlights.map((h) => `- ${h}`).join('\n')}`
          : '';
        const fullDirective = `AUDIO-CRITIC ORCHESTRATOR REVISION:\n${decision.directive}${preserveBlock}`;

        let newAbc = await _modifyMusic({
          currentAbc,
          modificationDirective: fullDirective,
          segments: decision.segments || [],
          genre: resolvedGenres.hybrid,
          classicalGenre: resolvedGenres.classical,
          modernGenre: resolvedGenres.modern,
          drumPrescription: resolvedDrumPrescription,
          objectMode,
          userInstructions,
          customSystemPrompt,
        });

        if (!newAbc || !String(newAbc).trim()) {
          throw new Error('Composition agent returned empty ABC during audio-critic revision');
        }

        const validation = await _validateAbc(newAbc);
        if (validation?.fixedAbc && validation.fixedAbc.trim()) {
          newAbc = validation.fixedAbc;
        }
        if (validation?.issues?.length) {
          console.warn(`   ⚠️ ${validation.issues.length} abc2midi issue(s) after composition revision`);
        }

        fs.writeFileSync(nextAbcPath, newAbc, 'utf8');
        console.log(`   💾 Saved revised movement ABC: ${path.basename(nextAbcPath)}`);

        if (sc3Enabled) {
          preserveElevenLabsAssetsForNewStem(resolvedOutDir, prevStem, nextStem);
          const revSc3Opts = buildAudioCriticSc3Options({
            sc3Options,
            outDir: resolvedOutDir,
            stem: nextStem,
            revisionDirective: '',
            preserveHighlights: decision.preserveHighlights || [],
            isRevision: true,
            reuseExistingMidi: false,
          });
          const nextSc3 = await _generateSc3(nextAbcPath, revSc3Opts);
          if (!nextSc3?.stereoWavPath) {
            throw new Error(`SC3 rebuild after composition revision did not produce stereoWavPath for ${nextStem}`);
          }
          currentAbcPath = nextAbcPath;
          sc3Result = nextSc3;
          revisionRoundsPerformed++;

          console.log(`\n🎧 Re-running Audio Critic to verify Composition + SC3 revision ${round + 1}/${maxRevs}...`);
          const verifyRes = await _critiqueAudio({
            inputPath: sc3Result.stereoWavPath,
            abcPath: currentAbcPath,
            genre: resolvedGenres.hybrid,
            classicalGenre: resolvedGenres.classical,
            modernGenre: resolvedGenres.modern,
            userInstructions,
            priorCritique,
            appliedRevisionDirective: decision.directive,
            forceMidiRender: false,
          });
          currentCritique = verifyRes.critique;
          currentMeta = verifyRes.meta;
          savedReports = saveCritiqueArtifacts(resolvedOutDir, nextStem, currentCritique, currentMeta);
          const nextAvg = Number(averageAudioCriticScore(currentCritique).toFixed(2));
          if (nextAvg >= bestPass.avgScore) {
            bestPass = {
              round: round + 1,
              avgScore: nextAvg,
              abcPath: currentAbcPath,
              sc3Result,
              critique: currentCritique,
              meta: currentMeta,
              savedReports,
              snapshot: snapshotPassArtifacts(resolvedOutDir, nextStem, round + 1, sc3Result),
            };
          }
        } else {
          try {
            await _convertMidi({ input: nextAbcPath, output: resolvedOutDir });
          } catch (midiErr) {
            console.warn(`   ⚠️ abc2midi warning on ${path.basename(nextAbcPath)}: ${midiErr.message}`);
          }
          currentAbcPath = nextAbcPath;
          revisionRoundsPerformed++;

          console.log(`\n🎧 Re-running Audio Critic to verify Composition revision ${round + 1}/${maxRevs}...`);
          const verifyRes = await _critiqueAudio({
            inputPath: currentAbcPath,
            abcPath: currentAbcPath,
            genre: resolvedGenres.hybrid,
            classicalGenre: resolvedGenres.classical,
            modernGenre: resolvedGenres.modern,
            userInstructions,
            priorCritique,
            appliedRevisionDirective: decision.directive,
            forceMidiRender: true,
          });
          currentCritique = verifyRes.critique;
          currentMeta = verifyRes.meta;
          savedReports = saveCritiqueArtifacts(resolvedOutDir, nextStem, currentCritique, currentMeta);
        }
      } catch (compErr) {
        console.warn(`⚠️  Composition audio revision ${round + 1} failed (${compErr.message}) — keeping prior version.`);
        history[history.length - 1].revisionError = compErr.message;
        acceptedEarly = true;
        break;
      }
    }
  }

  // Record final verified state if we exited via maxAudioRevisions cap
  if (!acceptedEarly) {
    history.push({
      round: revisionRoundsPerformed,
      abcPath: currentAbcPath,
      audioPath: currentMeta?.audioPath || sc3Result?.stereoWavPath || null,
      avgScore: Number(averageAudioCriticScore(currentCritique).toFixed(2)),
      verdict: currentCritique?.verdict || null,
      critique: currentCritique,
      decision: {
        action: 'accept',
        reasoning: maxRevs === 0
          ? 'maxAudioRevisions=0 (audit-only listen; no revision rounds requested).'
          : `Reached maxAudioRevisions (${maxRevs}) after final verification listen.`,
        directive: '',
        preserveHighlights: [],
        segments: [],
        expectedAudibleFix: '',
      },
      at: new Date().toISOString(),
    });
  }

  // Restore highest-scoring pass if final pass regressed so winners are NEVER overwritten
  const finalAvgNow = Number(averageAudioCriticScore(currentCritique).toFixed(2));
  let restoredFromPass = null;
  if (sc3Enabled && bestPass && bestPass.avgScore > finalAvgNow && bestPass.snapshot) {
    if (restorePassSnapshot(bestPass.snapshot)) {
      console.log(
        `♻️  Restored higher-scoring pass ${bestPass.round} (${bestPass.avgScore.toFixed(2)}/10 > final ${finalAvgNow.toFixed(2)}/10) so regression did not overwrite the winner.`
      );
      currentAbcPath = bestPass.abcPath;
      sc3Result = bestPass.sc3Result;
      currentCritique = bestPass.critique;
      currentMeta = bestPass.meta;
      savedReports = bestPass.savedReports;
      restoredFromPass = bestPass.round;
    }
  }

  const finalStem = path.basename(currentAbcPath, '.abc');
  const historyPath = path.join(resolvedOutDir, `${finalStem}_audio_review_history.json`);
  fs.writeFileSync(
    historyPath,
    JSON.stringify(
      {
        schemaVersion: 1,
        originalAbcPath,
        finalAbcPath: currentAbcPath,
        sc3Enabled,
        maxAudioRevisions: maxRevs,
        revisionRoundsPerformed,
        restoredFromPass,
        finalAvgScore: Number(averageAudioCriticScore(currentCritique).toFixed(2)),
        finalVerdict: currentCritique?.verdict || null,
        history,
      },
      null,
      2
    ) + '\n',
    'utf8'
  );
  console.log(`📋 Saved audio review history: ${path.basename(historyPath)}`);

  return {
    originalAbcPath,
    finalAbcPath: currentAbcPath,
    sc3Result,
    finalCritique: currentCritique,
    meta: currentMeta,
    history,
    historyPath,
    criticJsonPath: savedReports.jsonPath,
    criticMdPath: savedReports.mdPath,
    revisionRoundsPerformed,
    restoredFromPass,
  };
}
