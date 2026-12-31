/**
 * Audio Critic Agent — Native Multimodal Audio Listener powered exclusively by `agy`
 * (`gemini-4-neon`, `--effort high`).
 *
 * Completely independent of global LLM provider flags (`--claude-code`, `--model`, `--api-key`,
 * `--llama-server`): ALWAYS runs `agy --model gemini-4-neon --effort high` with `read_file`
 * unlocked strictly for the staged audio chunk(s), and programmatically verifies via `stream-json`
 * telemetry that every audio chunk was actually ingested by the model before accepting output.
 *
 * Designed to layer ON TOP OF symbolic QA (`src/agents/qa/index.js`):
 *   - Symbolic QA catches ABC syntax, abc2midi telemetry, bar alignment, GM drums, and notation theater.
 *   - Audio Critic actually LISTENS to the rendered sound (real SC3 stereo WAV when available, or
 *     fast audition audio inside the orchestration loop) and reports timestamped mix, timbre,
 *     dynamic contour, pacing, vocal fit, dead-air, and score-vs-audio discrepancies.
 */

import path from 'path';
import {
  AUDIO_CRITIC_MODEL,
  AUDIO_CRITIC_EFFORT,
  runAgyWithAudio,
} from '../../utils/antigravity-provider.js';
import {
  prepareAudioCriticInput,
  formatMmSs,
} from '../../utils/audio-critic-prep.js';

export const AUDIO_CRITIC_JSON_SCHEMA = {
  type: 'object',
  properties: {
    verdict: {
      type: 'string',
      enum: ['pass', 'needs_revision', 'fail'],
      description: 'Overall perceptual listening verdict based on actual heard audio',
    },
    scores: {
      type: 'object',
      properties: {
        overallImpact: { type: 'number', minimum: 0, maximum: 10 },
        mixClarity: { type: 'number', minimum: 0, maximum: 10 },
        timbralAuthenticity: { type: 'number', minimum: 0, maximum: 10 },
        dynamicContour: { type: 'number', minimum: 0, maximum: 10 },
        pacingAndForm: { type: 'number', minimum: 0, maximum: 10 },
        vocalAndEnsembleFit: { type: 'number', minimum: 0, maximum: 10 },
        scoreToAudioFidelity: { type: 'number', minimum: 0, maximum: 10 },
      },
      required: [
        'overallImpact',
        'mixClarity',
        'timbralAuthenticity',
        'dynamicContour',
        'pacingAndForm',
        'vocalAndEnsembleFit',
        'scoreToAudioFidelity',
      ],
      additionalProperties: false,
    },
    chronologicalListeningLog: {
      type: 'array',
      description: 'Chronological timestamped listening notes spanning the full track from 00:00 to the end',
      items: {
        type: 'object',
        properties: {
          timestamp: { type: 'string', description: 'MM:SS or MM:SS–MM:SS wall-clock timestamp in the full track' },
          section: { type: 'string', description: 'Short label for this musical passage' },
          whatIsHeard: { type: 'string', description: 'Concrete description of actual heard instruments, voices, textures, and dynamics' },
          assessment: { type: 'string', description: 'What works or fails perceptually in this window' },
        },
        required: ['timestamp', 'section', 'whatIsHeard', 'assessment'],
        additionalProperties: false,
      },
    },
    sonicIssues: {
      type: 'array',
      description: 'Concrete, timestamped sonic/mix/timbral/structural defects heard in the audio',
      items: {
        type: 'object',
        properties: {
          severity: { type: 'string', enum: ['critical', 'major', 'minor'] },
          category: {
            type: 'string',
            enum: ['mix', 'timbre', 'dynamics', 'pacing', 'vocals', 'dead_air', 'balance', 'composition', 'sc3_dsp'],
          },
          timestamp: { type: 'string', description: 'Exact MM:SS or MM:SS–MM:SS window where heard' },
          description: { type: 'string', description: 'Specific description of what actually sounds wrong' },
          fixTarget: {
            type: 'string',
            enum: ['composition', 'midi-expression', 'ornamentation', 'sc3-mix', 'sc3-synthdef', 'sc3-conductor', 'vocals'],
            description: 'Which pipeline layer is best suited to fix this issue',
          },
        },
        required: ['severity', 'category', 'timestamp', 'description', 'fixTarget'],
        additionalProperties: false,
      },
    },
    highlights: {
      type: 'array',
      description: 'Specific timestamped moments that genuinely work and MUST be preserved during revisions',
      items: {
        type: 'object',
        properties: {
          timestamp: { type: 'string' },
          description: { type: 'string' },
        },
        required: ['timestamp', 'description'],
        additionalProperties: false,
      },
    },
    recommendations: {
      type: 'array',
      description: 'Prioritized, actionable ear-grounded fixes for either the composer/orchestrator or the SC3 mix/DSP layer',
      items: {
        type: 'object',
        properties: {
          priority: { type: 'string', enum: ['high', 'medium', 'low'] },
          target: {
            type: 'string',
            enum: ['composition', 'midi-expression', 'ornamentation', 'sc3-mix', 'sc3-synthdef', 'sc3-conductor', 'vocals'],
          },
          action: { type: 'string', description: 'Exact concrete change to make' },
          expectedAudibleImprovement: { type: 'string', description: 'How this will audibly improve the recording' },
        },
        required: ['priority', 'target', 'action', 'expectedAudibleImprovement'],
        additionalProperties: false,
      },
    },
    summary: {
      type: 'string',
      description: 'Blunt, incisive overall producer/mastering-engineer critique grounded purely in what was heard',
    },
  },
  required: [
    'verdict',
    'scores',
    'chronologicalListeningLog',
    'sonicIssues',
    'highlights',
    'recommendations',
    'summary',
  ],
  additionalProperties: false,
};

export function buildAudioCriticSystemPrompt({ isAuditionRender = false } = {}) {
  const renderCaveat = isAuditionRender
    ? `
AUDITION-RENDER CALIBRATION (IMPORTANT):
You are listening to a fast MIDI/SoundFont audition render (TiMidity/FluidSynth) of an in-progress ABC score — NOT a final SuperCollider studio master.
- Take the piece's aesthetic choices as a given and focus your criticism on arrangement, voicing, and timing problems that undermine the piece's own intent: voicing mud, register collisions, weak transitions, unintended dead/empty stretches, dynamic flatlining, structural pacing, and unconvincing endings.
- Do NOT penalize raw SoundFont timbre polish as if it were a final studio master, EXCEPT where instrumentation choices or register/density make the musical texture actively muddy or unintelligible.
- Prefer fixTarget values of "composition", "midi-expression", or "ornamentation" so the orchestrator can directly act on them.`
    : `
FULL STUDIO RENDER AUDIT:
You are listening to a real rendered audio recording (typically a SuperCollider bespoke studio mix or mastered track).
CORE PRINCIPLE — TAKE THE MUSIC'S AESTHETIC AS A GIVEN:
- Accept the composition's aesthetic, stylistic, harmonic, timbral, and dynamic choices completely as a given — whether quiet, consonant, minimalist, lush, pop, classical, dissonant, dense, or abrasive.
- Your sole job is to audit how well the AUDIO REALIZATION supports and fulfills THAT music:
  1. Mix & frequency integrity: do the foreground, accompaniment, and low-end foundation support each other as intended, or does unintentional masking/collapse undermine what the music is trying to do?
  2. Timbre & voice realization: do the instruments, synths, vocals, and effects sound convincing and cohesive for their roles, or thin, plasticky, glitchy, or disconnected?
  3. Technical & structural fidelity: flag real realization defects — unintended dead air or untrimmed silent tails, verbatim duplicated/retriggered stems, missing/killed voices, resynthesis stutters, clipping/aliasing accidents, or passages where the audio fails to deliver what the score/brief calls for.
  4. Recommendations must make THIS piece's own aesthetic land with maximum authority — never steer it toward a different aesthetic.
- Distinguish clearly between composition-level flaws (fixTarget: "composition" / "midi-expression") and SC3 mix/DSP/Conductor flaws (fixTarget: "sc3-mix" / "sc3-synthdef" / "sc3-conductor" / "vocals").`;

  return `You are the MEDIOCRE Audio Critic — an unsparing, deeply musical native-audio listener powered by Gemini 4 Neon (high effort).

MANDATORY LISTENING PROTOCOL:
1. You MUST call the \`read_file\` tool on EVERY audio chunk file path listed in the user message, in chronological order, BEFORE producing your critique.
2. Listen closely to the ACTUAL SOUND in every chunk. Every timestamp, timbral description, vocal observation, mix critique, and highlight MUST come from what you genuinely hear — never invent sounds from the text metadata or score notes.
3. Cross-check what you ACTUALLY HEAR against any supplied score/brief/DSP context: if the score promises a climax, vocal line, solo, or coda that is buried, garbled, or missing in the audio, flag that exact discrepancy with its wall-clock timestamp!
4. Remember chunk wall-clock offsets: if Chunk 2 covers 04:00–08:00, an event 1m15s into Chunk 2 occurs at wall-clock timestamp 05:15 in the full piece. Always report FULL-TRACK wall-clock MM:SS timestamps.
5. Be brutally honest, specific, and useful. No sycophantic filler, no generic "great fusion of classical and modern" fluff. Praise specific moments that genuinely work (so revisions protect them), and call out every real defect or mismatch holding the piece back.
${renderCaveat}

SCORING CALIBRATION (0–10, measuring how completely the audio serves and realizes the piece's own intent):
- 9–10: Audio fully realizes and elevates the piece's intent — cohesive, authoritative, release-worthy.
- 7–8: Strong realization with clear, actionable fixes that would make it land harder.
- 5–6: Mixed — clear intent present, but noticeable mix, timbral, pacing, or realization flaws hold it back.
- 0–4: Broken realization — severe unintentional masking, missing/killed voices, duplicated stems, or dead/silent sections.

After listening to ALL staged audio chunks via \`read_file\`, call \`finish\` with the complete JSON critique matching the required schema.`;
}

export function buildAudioCriticUserPrompt({
  prepared,
  genre = '',
  classicalGenre = '',
  modernGenre = '',
  userInstructions = '',
  qaResult = null,
  priorCritique = null,
  appliedRevisionDirective = '',
}) {
  const { dspMetrics, chunks, companions, abcSummary, sourceKind, audioPath } = prepared;
  const parts = [];

  parts.push(`# AUDIO CRITIQUE ASSIGNMENT`);
  parts.push(`- **Audio file:** \`${path.basename(audioPath)}\` (${sourceKind})`);
  parts.push(`- **Full duration:** ${dspMetrics.durationFormatted} (${dspMetrics.durationSec}s)`);
  if (genre || classicalGenre || modernGenre) {
    parts.push(`- **Genre / Fusion:** ${genre || [classicalGenre, modernGenre].filter(Boolean).join(' × ')}`);
  } else if (companions.description?.genre) {
    parts.push(`- **Genre / Fusion:** ${companions.description.genre}`);
  }
  if (abcSummary?.title) parts.push(`- **Score Title:** ${abcSummary.title}`);
  if (abcSummary?.composer) parts.push(`- **Composer Header:** ${abcSummary.composer}`);

  parts.push(`\n## MANDATORY AUDIO CHUNKS TO LISTEN TO (CALL \`read_file\` ON EVERY PATH IN ORDER)`);
  for (const c of chunks) {
    parts.push(
      `- **Chunk ${c.index}/${chunks.length} (${c.label} of full track, ${(c.bytes / 1024 / 1024).toFixed(2)} MB):** \`${c.path}\``
    );
  }

  parts.push(`\n## DETERMINISTIC DSP REFERENCE (SECONDARY — VERIFY BY EAR)`);
  parts.push(`- Sample rate / channels: ${dspMetrics.sampleRate ?? '?'} Hz / ${dspMetrics.channels ?? '?'} ch (${dspMetrics.codec ?? '?'})`);
  parts.push(`- Mean volume: ${dspMetrics.meanDb ?? '?'} dB | Max sample peak: ${dspMetrics.maxDb ?? '?'} dB`);
  if (dspMetrics.integratedLufs !== null) {
    parts.push(`- EBU R128 Integrated: ${dspMetrics.integratedLufs} LUFS | LRA: ${dspMetrics.loudnessRangeLu ?? '?'} LU | True Peak: ${dspMetrics.truePeakDbfs ?? '?'} dBFS`);
  }
  if (dspMetrics.silenceGapsOver3s.length > 0) {
    parts.push(`- Silence gaps >= 3s (<-50 dB): ${dspMetrics.silenceGapsOver3s.map(g => `${g.window} (${g.durationSec}s)`).join(', ')}`);
  } else {
    parts.push(`- Silence gaps >= 3s (<-50 dB): none`);
  }

  if (companions.sc3LogSummary) {
    const sl = companions.sc3LogSummary;
    parts.push(`\n## SC3 CAPTURE LOG TELEMETRY`);
    parts.push(`- PLAYBACK COMPLETE: ${sl.playbackComplete} | SC3 ERROR lines: ${sl.errorCount} | Warnings: ${sl.warningCount}`);
    if (sl.errorSample.length > 0) {
      parts.push(`- Sample errors:\n${sl.errorSample.map(e => `  - ${e}`).join('\n')}`);
    }
  }

  if (abcSummary) {
    parts.push(`\n## COMPANION SCORE CONTEXT (CHECK WHETHER AUDIO DELIVERS THIS)`);
    parts.push(`- Meter: ${abcSummary.meter || '?'} | Tempo: ${abcSummary.tempo || '?'} | Key: ${abcSummary.key || '?'}`);
    if (abcSummary.voices.length > 0) {
      parts.push(`- Scored voices (${abcSummary.voices.length}):\n${abcSummary.voices.map(v => `  - V:${v.id} ${v.spec}`).join('\n')}`);
    }
    if (abcSummary.sectionComments.length > 0) {
      parts.push(`- Scored sections:\n${abcSummary.sectionComments.slice(0, 20).map(s => `  - ${s}`).join('\n')}`);
    }
    if (abcSummary.lyricLineCount > 0) {
      parts.push(`- Scored lyrics (${abcSummary.lyricLineCount} lines, sample):\n${abcSummary.lyricSample.slice(0, 12).map(l => `  - ${l}`).join('\n')}`);
    }
    if (abcSummary.inlineDirectives.length > 0) {
      parts.push(`- Score directives sample: ${abcSummary.inlineDirectives.slice(0, 20).join(' | ')}`);
    }
  }

  if (companions.bespokeSummary) {
    const b = companions.bespokeSummary;
    parts.push(`\n## BESPOKE SC3 DESIGN SUMMARY`);
    if (b.customVoices.length > 0) {
      parts.push(`- Custom Voice SynthDefs (${b.customVoices.length}): ${b.customVoices.map(v => `${v.name} (${v.voice || ''})`).join(', ')}`);
    }
    if (b.customFx.length > 0) {
      parts.push(`- Custom FX Chains (${b.customFx.length}): ${b.customFx.map(f => f.name).join(', ')}`);
    }
    parts.push(`- Automation ramps: ${b.automationRampCount}`);
  }

  if (userInstructions) {
    parts.push(`\n## USER BRIEF / CREATIVE REQUIREMENTS (JUDGE WHETHER THE AUDIO FULFILLS THESE)\n${userInstructions}`);
  }

  if (qaResult) {
    parts.push(`\n## LAYER-1 SYMBOLIC QA SUMMARY (FOR CROSS-REFERENCE — ADD WHAT ONLY EARS CAN HEAR)`);
    parts.push(`- Symbolic QA verdict: ${qaResult.verdict} | Summary: ${qaResult.summary || ''}`);
  }

  if (appliedRevisionDirective || priorCritique) {
    parts.push(`\n## POST-REVISION VERIFICATION CONTEXT (CHECK WHETHER THE FIX LANDED!)`);
    if (appliedRevisionDirective) {
      parts.push(`- Orchestrator directive applied before this re-render:\n  ${appliedRevisionDirective}`);
    }
    if (priorCritique) {
      parts.push(`- Prior Audio Critic summary (before this revision): ${priorCritique.summary || ''}`);
      if (priorCritique.highlights?.length) {
        parts.push(
          `- Previously working highlights (verify they were NOT broken):\n${priorCritique.highlights.slice(0, 6).map(h => `  - [${h.timestamp}] ${h.description}`).join('\n')}`
        );
      }
    }
    parts.push(`- Specifically check by ear whether the targeted problems are resolved and whether previously working passages remain intact.`);
  }

  parts.push(`\nNow call \`read_file\` on each audio chunk listed above in order, listen carefully, and call \`finish\` with your complete structured critique.`);
  return parts.join('\n');
}

export function averageAudioCriticScore(critique) {
  const vals = Object.values(critique?.scores || {}).filter(v => typeof v === 'number' && Number.isFinite(v));
  if (vals.length === 0) return 0;
  return vals.reduce((s, v) => s + v, 0) / vals.length;
}

/**
 * Format Audio Critic output cleanly for injection into the multi-agent Orchestrator prompt
 * (layered directly alongside Layer-1 symbolic QA feedback).
 */
export function formatAudioCriticForOrchestrator(critique) {
  if (!critique) return 'No Audio Critic feedback yet.';
  const avg = averageAudioCriticScore(critique);
  const s = critique.scores || {};
  const lines = [
    `AUDIO CRITIC VERDICT (agy ${AUDIO_CRITIC_MODEL} ${AUDIO_CRITIC_EFFORT}): ${String(critique.verdict || '').toUpperCase()} (avg ${avg.toFixed(1)}/10)`,
    `Scores: Impact=${s.overallImpact}/10 | Mix=${s.mixClarity}/10 | Timbre=${s.timbralAuthenticity}/10 | Dynamics=${s.dynamicContour}/10 | Pacing=${s.pacingAndForm}/10 | Vocal/Lead=${s.vocalAndEnsembleFit}/10 | Fidelity=${s.scoreToAudioFidelity}/10`,
    `Summary: ${critique.summary}`,
  ];
  if (critique.highlights?.length) {
    lines.push(
      `PRESERVE THESE WORKING MOMENTS:\n${critique.highlights.slice(0, 6).map(h => `- [${h.timestamp}] ${h.description}`).join('\n')}`
    );
  }
  const critIssues = (critique.sonicIssues || []).filter(i => i.severity === 'critical' || i.severity === 'major');
  if (critIssues.length > 0) {
    lines.push(
      `MAJOR/CRITICAL HEARD ISSUES (${critIssues.length}):\n${critIssues.slice(0, 10).map(i => `- [${i.severity.toUpperCase()}][${i.timestamp}][${i.category} -> ${i.fixTarget}] ${i.description}`).join('\n')}`
    );
  }
  const highRecs = (critique.recommendations || []).filter(r => r.priority === 'high' || r.priority === 'medium');
  if (highRecs.length > 0) {
    lines.push(
      `EAR-GROUNDED RECOMMENDATIONS:\n${highRecs.slice(0, 8).map(r => `- [${r.priority.toUpperCase()}][${r.target}] ${r.action} (expected: ${r.expectedAudibleImprovement})`).join('\n')}`
    );
  }
  return lines.join('\n\n');
}

/**
 * Render a readable Markdown report (`<stem>_critic.md`).
 */
export function formatAudioCriticMarkdown(critique, meta = {}) {
  const avg = averageAudioCriticScore(critique);
  const s = critique.scores || {};
  const lines = [
    `# Audio Critic Report — ${meta.title || meta.baseStem || 'Composition'}`,
    '',
    `- **Model:** \`agy\` \`${meta.modelId || AUDIO_CRITIC_MODEL}\` (\`--effort ${meta.effort || AUDIO_CRITIC_EFFORT}\`)`,
    `- **Audio Source:** \`${meta.audioPath || ''}\` (${meta.sourceKind || 'audio'})`,
    `- **Duration:** ${meta.dspMetrics?.durationFormatted || formatMmSs(meta.dspMetrics?.durationSec || 0)} (${meta.dspMetrics?.durationSec ?? '?'}s)`,
    `- **DSP Ground Truth:** Integrated ${meta.dspMetrics?.integratedLufs ?? '?'} LUFS | LRA ${meta.dspMetrics?.loudnessRangeLu ?? '?'} LU | True Peak ${meta.dspMetrics?.truePeakDbfs ?? '?'} dBFS | Mean ${meta.dspMetrics?.meanDb ?? '?'} dB`,
    `- **Verified Audio Modality:** ${meta.verifiedChunksRead ?? '?'} / ${meta.totalChunks ?? '?'} audio chunk(s) read via \`read_file\``,
    `- **Verdict:** **${String(critique.verdict || '').toUpperCase()}** (${avg.toFixed(1)}/10 avg)`,
    '',
    `## Summary`,
    '',
    critique.summary || '',
    '',
    `## Perceptual Scores`,
    '',
    `| Dimension | Score |`,
    `|---|---|`,
    `| Overall Impact | ${s.overallImpact}/10 |`,
    `| Mix Clarity | ${s.mixClarity}/10 |`,
    `| Timbral Authenticity | ${s.timbralAuthenticity}/10 |`,
    `| Dynamic Contour | ${s.dynamicContour}/10 |`,
    `| Pacing & Form | ${s.pacingAndForm}/10 |`,
    `| Vocal & Ensemble Fit | ${s.vocalAndEnsembleFit}/10 |`,
    `| Score-to-Audio Fidelity | ${s.scoreToAudioFidelity}/10 |`,
    '',
    `## Chronological Listening Log`,
    '',
    ...(critique.chronologicalListeningLog || []).map(
      e => `- **${e.timestamp} — ${e.section}:** ${e.whatIsHeard} *(${e.assessment})*`
    ),
    '',
    `## Highlights (Preserve)`,
    '',
    ...(critique.highlights || []).map(h => `- **${h.timestamp}:** ${h.description}`),
    '',
    `## Sonic Issues Heard`,
    '',
    ...(critique.sonicIssues || []).map(
      i => `- **[${i.severity.toUpperCase()}] ${i.timestamp} (${i.category} → \`${i.fixTarget}\`):** ${i.description}`
    ),
    '',
    `## Prioritized Recommendations`,
    '',
    ...(critique.recommendations || []).map(
      (r, idx) => `${idx + 1}. **[${r.priority.toUpperCase()} · \`${r.target}\`]** ${r.action}\n   - *Expected audible improvement:* ${r.expectedAudibleImprovement}`
    ),
    '',
  ];
  return lines.join('\n');
}

export function printAudioCriticReport(critique, meta = {}) {
  const avg = averageAudioCriticScore(critique);
  const s = critique.scores || {};
  console.log(`\n🎧 Audio Critic Verdict (agy ${meta.modelId || AUDIO_CRITIC_MODEL} --effort ${meta.effort || AUDIO_CRITIC_EFFORT}): ${String(critique.verdict || '').toUpperCase()} (${avg.toFixed(1)}/10 avg)`);
  console.log(`   Verified audio chunks read: ${meta.verifiedChunksRead ?? '?'}/${meta.totalChunks ?? '?'} via native read_file`);
  console.log(`   Impact: ${s.overallImpact}/10 | Mix: ${s.mixClarity}/10 | Timbre: ${s.timbralAuthenticity}/10 | Dynamics: ${s.dynamicContour}/10`);
  console.log(`   Pacing: ${s.pacingAndForm}/10 | Vocal/Ensemble: ${s.vocalAndEnsembleFit}/10 | Fidelity: ${s.scoreToAudioFidelity}/10`);

  if (critique.highlights?.length) {
    console.log(`\n✨ Highlights (${critique.highlights.length}):`);
    critique.highlights.slice(0, 6).forEach(h => {
      console.log(`   [${h.timestamp}] ${h.description}`);
    });
  }

  if (critique.sonicIssues?.length) {
    console.log(`\n⚠️  Sonic Issues Heard (${critique.sonicIssues.length}):`);
    critique.sonicIssues.forEach(i => {
      console.log(`   [${i.severity.toUpperCase()}][${i.timestamp}][${i.category} → ${i.fixTarget}] ${i.description}`);
    });
  }

  if (critique.recommendations?.length) {
    console.log(`\n🎛️  Ear-Grounded Recommendations:`);
    const rank = { high: 0, medium: 1, low: 2 };
    [...critique.recommendations]
      .sort((a, b) => (rank[a.priority] ?? 3) - (rank[b.priority] ?? 3))
      .forEach((r, idx) => {
        console.log(`   ${idx + 1}. [${r.priority.toUpperCase()}][${r.target}] ${r.action}`);
      });
  }

  console.log(`\n💬 ${critique.summary}\n`);
}

/**
 * Run the Audio Critic Agent on an audio file, `.abc` score, or `.mid` file.
 * ALWAYS invokes `agy --model gemini-4-neon --effort high` with native audio `read_file`
 * unlocked and verified — completely ignoring any global provider flag (`--claude-code`, etc.).
 */
export async function critiqueAudioWithAgent(options = {}) {
  const {
    inputPath,
    abcPath = null,
    genre = '',
    classicalGenre = '',
    modernGenre = '',
    userInstructions = '',
    qaResult = null,
    priorCritique = null,
    appliedRevisionDirective = '',
    chunkSec = 240,
    forceMidiRender = false,
    abortSignal,
    quiet = false,
    _runAgyWithAudio = runAgyWithAudio,
    _prepareInput = prepareAudioCriticInput,
  } = options;

  if (!inputPath) {
    throw new Error('critiqueAudioWithAgent requires inputPath (audio file, .abc, or .mid)');
  }

  if (!quiet) {
    console.log(`\n🎧 Audio Critic (agy ${AUDIO_CRITIC_MODEL} --effort ${AUDIO_CRITIC_EFFORT}): preparing audio for ${path.basename(inputPath)}...`);
  }

  const prepared = await _prepareInput(inputPath, {
    abcPath,
    chunkSec,
    forceMidiRender,
  });

  try {
    const isAuditionRender = prepared.sourceKind === 'timidity-audition' || prepared.sourceKind === 'fluidsynth-audition';
    if (!quiet) {
      console.log(
        `   Source: ${path.basename(prepared.audioPath)} (${prepared.sourceKind}, ${prepared.dspMetrics.durationFormatted}, ${prepared.dspMetrics.integratedLufs ?? '?'} LUFS)`
      );
      console.log(
        `   Staged ${prepared.chunks.length} MP3 chunk(s) for agy native audio read_file: ${prepared.chunks.map(c => c.label).join(', ')}`
      );
    }

    const system = buildAudioCriticSystemPrompt({ isAuditionRender });
    const user = buildAudioCriticUserPrompt({
      prepared,
      genre,
      classicalGenre,
      modernGenre,
      userInstructions,
      qaResult,
      priorCritique,
      appliedRevisionDirective,
    });

    const agyRes = await _runAgyWithAudio({
      system,
      user,
      schema: AUDIO_CRITIC_JSON_SCHEMA,
      audioPaths: prepared.chunks.map(c => c.path),
      modelId: AUDIO_CRITIC_MODEL,
      effort: AUDIO_CRITIC_EFFORT,
      abortSignal,
      verifyAudioRead: true,
    });

    const critique = agyRes.structuredOutput;
    if (!critique || typeof critique !== 'object') {
      throw new Error('agy audio critic returned empty structured output');
    }

    const meta = {
      modelId: AUDIO_CRITIC_MODEL,
      effort: AUDIO_CRITIC_EFFORT,
      inputPath: prepared.inputPath,
      audioPath: prepared.audioPath,
      sourceKind: prepared.sourceKind,
      baseStem: prepared.companions.baseStem,
      title: prepared.abcSummary?.title || prepared.companions.baseStem,
      abcPath: prepared.companions.abcPath,
      dspMetrics: prepared.dspMetrics,
      totalChunks: prepared.chunks.length,
      verifiedChunksRead: agyRes.readPaths.length,
      durationSeconds: agyRes.durationSeconds,
      usage: agyRes.usage,
      at: new Date().toISOString(),
    };

    if (!quiet) {
      printAudioCriticReport(critique, meta);
    }

    return { critique, meta };
  } finally {
    prepared.cleanup();
  }
}
