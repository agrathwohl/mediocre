/**
 * Orchestrator Agent - AI SDK v6
 * Master coordinator for post-processing workflow
 *
 * Responsibilities:
 * - Receives QA feedback and synthesizes with musical context
 * - Maintains full work history across iterations
 * - Decides which agent to invoke next (composition, ornamentation, midi-expression)
 * - Determines when composition meets quality standards
 */

import { streamText, generateText, Output, stepCountIs } from 'ai';
import { z } from 'zod';
import { modifyMusicWithAgent } from '../composition/index.js';
import { readAbcFileTool } from '../shared/tools.js';
import { ADVENTUROUSNESS_MANDATE } from '../shared/adventurousness-directive.js';
import { reviewCompositionWithAgent } from '../qa/index.js';
import {
  formatAudioCriticForOrchestrator,
  averageAudioCriticScore,
} from '../audio-critic/index.js';
import { addOrnamentation } from '../workers/ornamentation.js';
import { addMidiExpression } from '../workers/midi-expression.js';
import { writeFailure } from '../shared/utils.js';
import { enhanceDrums } from '../workers/drum-specialist.js';
import { validateAbcNotation } from '../../utils/claude.js';
import { analyzeAbcMidi, formatMidiReport, verifyCueTiming } from '../../utils/midi-verifier.js';
import fs from 'fs/promises';
import path from 'path';
import { buildSessionData } from '../../control/session-persistence.js';
import { getAnthropic, getModel, supportsContextManagement } from '../../utils/llm-client.js';
import { OUTPUT_TOKEN_LIMIT, SEGMENT_VOICE_BARS, MAX_SEGMENT_GROWTH, splitSegments, barCounts, secondsPerBar } from '../shared/segments.js';

const segmentPlanSchema = z.object({
  title: z.string(),
  meter: z.string().describe('M: value for the piece, e.g. "4/4"'),
  unitNoteLength: z.string().describe('L: value, e.g. "1/16"'),
  key: z.string().describe('K: value, e.g. "C" or "Ebm"'),
  voices: z.array(z.object({
    id: z.string().describe('Voice id written after V:, e.g. "1" or "drums"'),
    name: z.string(),
    clef: z.enum(['treble', 'bass', 'alto', 'tenor', 'perc']),
    role: z.string().describe('What this voice does across the piece'),
  })),
  segments: z.array(z.object({
    name: z.string(),
    bars: z.number().int().describe('Number of bars, the same in every voice'),
    tempo: z.string().describe('Tempo at the start of the segment as a Q: value, e.g. "1/4=96"'),
    brief: z.string().describe('What happens in this segment: material, which voices play, dynamics, and how it joins the segments before and after it'),
  })),
});

/**
 * Plan a composition as segments that each fit in one model response.
 * The composition agent then writes the segments in order, each call continuing from the music before it.
 */
export async function planSegments(options) {
  const anthropic = getAnthropic();
  const { genre, classicalGenre, modernGenre, style = 'standard', genreResearch = null, drumPrescription = null, userInstructions = '', instruments = '', solo = false } = options;

  const prompt = `You plan a ${genre} composition (${classicalGenre} × ${modernGenre}, style: ${style}). The composition agent writes it from your plan, one segment per call.
${ADVENTUROUSNESS_MANDATE}
${userInstructions ? `## ⚠️ HARD REQUIREMENTS — NON-NEGOTIABLE\n${userInstructions}\n` : ''}${genreResearch ? `## GENRE RESEARCH\n${genreResearch}\n` : ''}${drumPrescription ? `## DRUM KIT\nThe piece has one percussion voice (clef perc) for this kit: ${drumPrescription.drumKit.map((d) => d.name).join(', ')}.\n` : '## DRUMS\nNo drum kit voice (no clef perc). Pitched percussion goes on melodic voices.\n'}${instruments ? `## REQUIRED INSTRUMENTS\n${instruments}\n` : ''}${solo ? 'Include a dedicated solo section for the lead instrument.\n' : ''}
## LIMITS — WHY YOU PLAN IN SEGMENTS
- One model response holds at most ${OUTPUT_TOKEN_LIMIT} output tokens, thinking included. A long score does not fit in one response.
- The composition agent writes one segment per call, in your order. Each call gets your whole plan and all the music written before it, so the music continues across segment boundaries.
- Each segment: bars × number of voices ≤ ${SEGMENT_VOICE_BARS}. For example, 8 voices → at most ${Math.floor(SEGMENT_VOICE_BARS / 8)} bars, 12 voices → at most ${Math.floor(SEGMENT_VOICE_BARS / 12)} bars.
- Plan as many segments as the target length needs. Seconds in a segment = bars × beats per bar × 60 / BPM. The segments must add up to the target length.
- A long section can span several segments; the brief of each part says where it is inside the section.

## YOUR TASK
Decide the title, meter, unit note length, key, the voice roster (every voice plays in every segment, with rests where it is silent), and the segments in performance order.`;

  const { output: plan } = await generateText({
    model: anthropic(getModel('claude-opus-5-5')),
    output: Output.object({ schema: segmentPlanSchema }),
    prompt,
  });

  if (!plan?.voices?.length || !plan?.segments?.length || plan.segments.some((s) => !(s.bars >= 1))) {
    throw new Error(`Segment planner returned an unusable plan: ${JSON.stringify(plan)}`);
  }

  const maxBars = Math.max(1, Math.floor(SEGMENT_VOICE_BARS / plan.voices.length));
  plan.segments = plan.segments.flatMap((s) => {
    const parts = Math.ceil(s.bars / maxBars);
    if (parts === 1) return [s];
    console.warn(`⚠️ Segment "${s.name}" has ${s.bars} bars × ${plan.voices.length} voices, over the ${SEGMENT_VOICE_BARS} voice-bar limit: split into ${parts} parts`);
    return Array.from({ length: parts }, (_, i) => ({
      ...s,
      name: `${s.name} (part ${i + 1}/${parts})`,
      bars: Math.floor(s.bars / parts) + (i < s.bars % parts ? 1 : 0),
      brief: `${s.brief}\nThis is part ${i + 1} of ${parts} of this section.`,
    }));
  });

  let totalSeconds = 0;
  console.log(`\n🗺️ Segment plan: "${plan.title}" — ${plan.voices.length} voices, ${plan.segments.length} segments, M:${plan.meter} L:${plan.unitNoteLength} K:${plan.key}`);
  console.log(`   Voices: ${plan.voices.map((v) => `${v.id} ${v.name}`).join(' | ')}`);
  plan.segments.forEach((s, i) => {
    const seconds = s.bars * secondsPerBar(plan.meter, s.tempo);
    totalSeconds += seconds;
    console.log(`   ${i + 1}. ${s.name} — ${s.bars} bars at ${s.tempo} (${Number.isNaN(seconds) ? 'unknown length' : `${seconds.toFixed(0)}s`})`);
  });
  console.log(`   Planned length: ${Number.isNaN(totalSeconds) ? 'unknown (a tempo did not parse)' : `${(totalSeconds / 60).toFixed(1)} min`}`);
  return plan;
}

/**
 * Orchestrator decision schema
 */
const orchestratorDecisionSchema = z.object({
  action: z.enum(['done', 'invoke']).describe('Whether to continue processing or finish'),

  reasoning: z.string().describe('Why this decision was made, synthesizing QA feedback, musical context, and work history'),

  agent: z.enum(['composition', 'ornamentation', 'midi-expression'])
    .describe('Which agent to invoke next. Always provide even when action is "done".'),

  directive: z.string()
    .describe('Specific instructions for the agent. Always provide even when action is "done".'),

  segments: z.array(z.number().int())
    .describe('Segment numbers the agent works on, in order. Empty array = every segment.'),

  expectedImprovement: z.string()
    .describe('What improvement this should achieve. Always provide even when action is "done".'),
});

/**
 * Orchestrator Agent
 * Makes strategic decisions about post-processing based on full context
 */
export async function orchestratorAgent(options) {
  const anthropic = getAnthropic();
  const {
    currentAbc,
    originalAbc,
    musicalContext,
    genres,
    workHistory = [],
    qaFeedback = null,
    qaResult = null,
    midiMetrics = null,
    audioCriticResult = null,
    iteration = 0,
    maxIterations = 10,
    selectedSoundfonts = null,
    userComplaint = null,
    priorSession = null,
    abc2midiWarnings = [],  // Timing warnings from last iteration's validation
    abc2midiErrors = [],    // Hard errors from last iteration's validation
    userInstructions = '',
    cueContext = null,
  } = options;

  // Check if we've hit max iterations
  if (iteration >= maxIterations) {
    return {
      action: 'done',
      reasoning: `Reached maximum iterations (${maxIterations}). Accepting current state.`,
    };
  }

  // Build context for orchestrator
  const context = buildOrchestratorContext({
    musicalContext,
    workHistory,
    qaFeedback: qaFeedback ?? qaResult?.recommendations ?? null,
    qaResult,
    audioCriticResult,
    midiMetrics,
    iteration,
  });

  // Orchestrator analyzes and decides
  const complaintBlock = userComplaint ? `
## ⚠️ USER COMPLAINT — ABSOLUTE TOP PRIORITY
The user has reviewed the prior session and has this complaint:

"${userComplaint}"

You MUST address this complaint above ALL other considerations. Every decision you make must directly serve resolving this specific grievance. Do NOT declare action "done" until the complaint has been verifiably resolved. If the complaint identifies something the previous session failed to do, make sure this session actually does it.

${priorSession ? `## PRIOR SESSION SUMMARY (what already failed)
Genre: ${priorSession.genre?.hybrid}
Total prior iterations: ${priorSession.totalIterations}
Prior final verdict: ${priorSession.finalVerdict} | ${priorSession.finalSummary || ''}

Prior iteration history:
${priorSession.iterations.map(iter =>
  `  Iter ${iter.iteration}: [${iter.orchestrator.agent}] "${iter.orchestrator.directive?.substring(0, 120)}" → QA: ${iter.qa.verdict} (${iter.qa.avgScore?.toFixed(1)}/10) — ${iter.qa.summary?.substring(0, 100)}`
).join('\n')}
` : ''}` : '';

  const instructionsBlock = userInstructions
    ? `\n## ⚠️ HARD REQUIREMENTS — ABSOLUTE NON-NEGOTIABLE\nThese user requirements MUST be preserved in every iteration. Any directive you issue MUST explicitly remind the composition agent to maintain these requirements:\n${userInstructions}\nBefore declaring "done", verify the composition fully complies with every requirement above.\n`
    : '';

  const cueContextBlock = cueContext
    ? `\n## ⏱️ TIMELINE CUE TIMING LOCK (${cueContext.cueName || cueContext.cueId || 'cue'})\n- Target compiled MIDI duration: **${Number(cueContext.targetDurationSec).toFixed(2)}s ± ${Number(cueContext.toleranceSec ?? 1.0).toFixed(2)}s** (profile: ${cueContext.profile || 'underscore'}).\n- Do NOT expand this cue toward concert length (120s+); exact picture timing overrides concert-length guidelines.\n- NEVER instruct midi-expression or composition to add %%ENSEMBLE voice >0 or %%PNEUMA humanize/drift/rubato — inter-track alignment must stay >= 96%.\n- NEVER ask composition to add music to segments marked TACET.\n${cueContext.timelineManifest ? `\n${cueContext.timelineManifest}\n` : ''}`
    : '';

  const prompt = `You are the orchestrator for a music composition post-processing pipeline.
${complaintBlock}${instructionsBlock}${cueContextBlock}${ADVENTUROUSNESS_MANDATE}
## YOUR ROLE
You synthesize QA feedback, musical history context, and work history to decide what to do next.
You can invoke:
1. **composition** agent - to regenerate or modify musical content
2. **ornamentation** agent - to add baroque/classical ornaments (trills, mordents, grace notes)
3. **midi-expression** agent - to add velocity curves, crescendos, expression markers

## MUSICAL CONTEXT
${context.musicalContextSummary}

## GENRE
- Classical: ${genres.classical}
- Modern: ${genres.modern}
- Hybrid: ${genres.hybrid}

${segmentLimitsSection(currentAbc)}

## WORK HISTORY (${workHistory.length} iterations so far)
${context.workHistorySummary}

## ABC2MIDI VALIDATION (last iteration)
${abc2midiErrors.length > 0
  ? `🚨 HARD ERRORS: ${abc2midiErrors.length} abc2midi error(s) detected — these are syntax/structural problems that cause abc2midi to bail early, producing truncated or silent MIDI output. The composition agent already attempted self-correction but could not fully resolve them. You MUST invoke the composition agent to fix these before anything else.
Sample errors:
${abc2midiErrors.slice(0, 15).join('\n')}`
  : '✅ No abc2midi errors'}

${abc2midiWarnings.length > 0
  ? `⚠️ ${abc2midiWarnings.length} timing warning(s) detected — bars contain note values that don't sum to the correct meter duration. This causes increasingly broken MIDI output and eventual segfaults.
${abc2midiWarnings.length > 20 ? `HIGH PRIORITY: ${abc2midiWarnings.length} warnings is critically high. Direct the composition agent to fix all timing errors before any other work.` : ''}
Sample warnings:
${abc2midiWarnings.slice(0, 15).join('\n')}`
  : '✅ No abc2midi warnings'}

## COMPILED MIDI TELEMETRY
${context.midiMetricsSummary}

## LATEST QA FEEDBACK
${context.qaFeedbackSummary}${context.audioCriticSummary ? `\n\n## LATEST AUDIO CRITIC FEEDBACK (ACTUAL LISTENING VIA AGY NEON HIGH)\n${context.audioCriticSummary}` : ''}

## LOADED SOUNDFONTS (${selectedSoundfonts ? selectedSoundfonts.length : 0} total)
${selectedSoundfonts && selectedSoundfonts.length > 0
  ? `These soundfonts are loaded in TiMidity (later = higher priority override):\n${selectedSoundfonts.map((sf, i) => `${i + 1}. ${sf}`).join('\n')}\n\nWhen directing the midi-expression agent, reference specific programs that exist in these soundfonts.`
  : 'No custom soundfonts selected (using default TiMidity config).'}

## CURRENT ITERATION: ${iteration + 1}/${maxIterations}
${iteration >= maxIterations - 1 ? `
⚠️ FINAL ITERATION WARNING: This is iteration ${iteration + 1} of ${maxIterations}. After this iteration, the process ends regardless of quality. If ANY issues remain (timing warnings, silent sections, incomplete elements, quality scores below 8/10), you MUST invoke the appropriate agent to fix them NOW. Do not accept "good enough" — this is your last chance to improve the composition.
` : ''}

## HARD RULE: COMPOSITION COMPLETENESS GATE
If the QA feedback contains ANY high-priority recommendations with category "duration", you MUST:
- Set action: "invoke"
- Set agent: "composition"
- Use the expansion directive from the duration recommendation
You MAY NOT invoke ornamentation or midi-expression while high-priority duration issues remain unresolved. This gate takes absolute precedence over all other considerations.

## TECHNIQUE FIDELITY GATE
If the QA feedback scores techniqueFidelity below 5 OR fusionStrategy below 5, prioritize invoking the composition agent to address musicological deficiencies BEFORE spending iterations on ornamentation or midi-expression polish. A piece that fails to authentically represent its genres should not receive surface polish — fix the foundation first.

## YOUR TASK
Analyze the current state and decide:
- If composition meets quality standards → action: "done"
- If improvements needed → action: "invoke", specify which agent and exact directive

${iteration === 0 ? `
## FIRST ITERATION GUIDANCE
The foundation composition already exists and has been saved to disk — it is described in MUSICAL CONTEXT above. Do NOT instruct the composition agent to create or compose a new piece from scratch. Your job is to ENHANCE the existing composition. Unless there are unresolved abc2midi errors, start with ornamentation or MIDI expression improvements appropriate to the genre.
` : ''}

Consider:
1. QA feedback priority (high priority issues first) — duration gates everything else
2. What's already been tried (work history)
3. Genre appropriateness (don't add baroque ornaments to punk)
4. Progressive improvement (one aspect at a time)
5. **Iteration budget**: At iteration ${iteration + 1}/${maxIterations}, be strategic about remaining opportunities to improve

${iteration >= maxIterations - 1 ? `
**FINAL ITERATION STRATEGY**: With ${maxIterations - iteration} iteration(s) remaining, prioritize fixing critical/major issues over minor polish. Any issue you skip NOW will persist in the final output.
` : ''}`;

  try {
    const stream = streamText({
      model: anthropic(getModel('claude-opus-5-5')),
      output: Output.object({ schema: orchestratorDecisionSchema }),
      messages: [
        {
          role: 'user',
          content: prompt,
        },
      ],
      providerOptions: {
        anthropic: {
          cacheControl: { type: 'ephemeral' },
          ...(supportsContextManagement() && {
            contextManagement: {
              edits: [
                {
                  type: 'compact_20260112',
                  trigger: { type: 'input_tokens', value: 50000 },
                  instructions: 'Summarize iteration history preserving: agent decisions, QA scores, directive outcomes, error patterns, abc2midi validation results',
                },
                {
                  type: 'clear_tool_uses_20250919',
                  trigger: { type: 'input_tokens', value: 30000 },
                  keep: { type: 'tool_uses', value: 3 },
                  clearAtLeast: { type: 'input_tokens', value: 5000 },
                },
              ],
            },
          }),
        },
      },
    });

    // Stream decision fields to terminal in real time
    let decision = {};
    const prev = { action: false, agent: false, reasoning: '', directive: '', expected: '' };
    process.stdout.write(`\n\u{1F3BC} Orchestrator Decision (Iteration ${iteration + 1}):\n`);

    for await (const partial of stream.partialOutputStream) {
      decision = partial;

      if (partial.action && !prev.action) {
        process.stdout.write(`   Action: ${partial.action}\n`);
        prev.action = true;
      }

      if (partial.agent && !prev.agent) {
        process.stdout.write(`   Agent: ${partial.agent}\n`);
        prev.agent = true;
      }

      if (partial.reasoning && partial.reasoning.length > prev.reasoning.length) {
        if (!prev.reasoning) process.stdout.write('   Reasoning: ');
        process.stdout.write(partial.reasoning.slice(prev.reasoning.length));
        prev.reasoning = partial.reasoning;
      }

      if (partial.directive && partial.directive.length > prev.directive.length) {
        if (!prev.directive) process.stdout.write('\n   Directive: ');
        process.stdout.write(partial.directive.slice(prev.directive.length));
        prev.directive = partial.directive;
      }

      if (partial.expectedImprovement && partial.expectedImprovement.length > prev.expected.length) {
        if (!prev.expected) process.stdout.write('\n   Expected: ');
        process.stdout.write(partial.expectedImprovement.slice(prev.expected.length));
        prev.expected = partial.expectedImprovement;
      }
    }
    process.stdout.write(`\n   Segments: ${decision.segments?.length ? decision.segments.join(', ') : 'all'}\n`);

    // Validate decision
    if (decision.action === 'invoke' && (!decision.agent || !decision.directive)) {
      throw new Error('Orchestrator returned "invoke" without agent or directive');
    }

    return applyOrchestratorGates(decision, {
      currentAbc,
      abc2midiErrors,
      qaFeedback: qaFeedback ?? qaResult?.recommendations ?? null,
      cueTimingCheck: cueContext ? verifyCueTiming(midiMetrics, cueContext) : null,
    });

  } catch (error) {
    console.error('Orchestrator agent error:', error.message);
    throw error;
  }
}

/**
 * Programmatic safety gates applied to orchestrator decisions so neither
 * hard abc2midi errors nor high-priority duration issues can be bypassed
 * (including when the LLM attempts to declare action: "done").
 */
export function applyOrchestratorGates(decision, { currentAbc, abc2midiErrors = [], qaFeedback = null, cueTimingCheck = null }) {
  const result = { ...decision };

  // Programmatic error gate — if abc2midi hard errors persist, force composition agent
  // even if the LLM tried to declare action: "done" or invoke another worker.
  if (abc2midiErrors.length > 0 && (result.action !== 'invoke' || result.agent !== 'composition')) {
    console.log(`🚨 abc2midi error gate override: forcing composition agent (was: ${result.action}/${result.agent || 'none'})`);
    result.action = 'invoke';
    result.agent = 'composition';
    result.directive = `Fix ${abc2midiErrors.length} abc2midi hard error(s) that are causing corrupted/truncated MIDI output. Errors: ${abc2midiErrors.slice(0, 10).join('; ')}`;
    result.segments = segmentsForErrors(currentAbc, abc2midiErrors);
    result.expectedImprovement = 'Eliminate abc2midi errors so MIDI output is valid and complete';
  }

  // Programmatic timeline cue-timing gate — enforce exact picture duration & zero inter-track drift
  if (cueTimingCheck && !cueTimingCheck.passed && (result.action !== 'invoke' || result.agent !== 'composition')) {
    console.log(`⏱️  Cue timing gate override: forcing composition agent (${cueTimingCheck.issues.join('; ')})`);
    result.action = 'invoke';
    result.agent = 'composition';
    result.directive = `Fix cue timing lock failure: ${cueTimingCheck.issues.join('. ')}. Keep exact planned bar counts and tempo (Q:) and remove any %%ENSEMBLE voice >0 or %%PNEUMA timing-drift directives.`;
    result.segments = [];
    result.expectedImprovement = `Lock compiled MIDI duration to ${cueTimingCheck.targetDurationSec}s with >= 96% inter-track alignment`;
  }

  // Programmatic composition completeness gate — if QA has outstanding high-priority
  // duration issues, force composition agent even if the LLM tried to declare "done".
  const highPriorityDurationIssues = (Array.isArray(qaFeedback) ? qaFeedback : []).filter(
    r => r.priority === 'high' && r.category === 'duration'
  );
  if (highPriorityDurationIssues.length > 0 &&
      (result.action !== 'invoke' || result.agent !== 'composition')) {
    const expansionDirective = highPriorityDurationIssues.map(r => r.action).join('. ');
    console.log(`⚠️  Duration gate override: forcing composition agent (was: ${result.action}/${result.agent || 'none'})`);
    result.action = 'invoke';
    result.agent = 'composition';
    result.directive = expansionDirective;
    result.segments = [];
    result.expectedImprovement = 'Expand composition to meet duration requirements before post-processing';
  }

  return result;
}

/**
 * Orchestrator Agent for Enhance mode
 * Uses generateText + read_abc_file tool so the orchestrator can read the
 * existing composition from disk before deciding what to improve.
 */
export async function orchestratorAgentEnhance(options) {
  const {
    currentAbc,
    originalAbc,
    abcFilePath,
    musicalContext,
    genres,
    workHistory = [],
    qaFeedback = null,
    qaResult = null,
    audioCriticResult = null,
    midiMetrics = null,
    iteration = 0,
    maxIterations = 10,
    selectedSoundfonts = null,
    userComplaint = null,
    priorSession = null,
    abc2midiWarnings = [],
    abc2midiErrors = [],
    userInstructions = '',
    cueContext = null,
  } = options;

  if (iteration >= maxIterations) {
    return {
      action: 'done',
      reasoning: `Reached maximum iterations (${maxIterations}). Accepting current state.`,
      agent: 'composition',
      directive: 'N/A',
      expectedImprovement: 'N/A',
    };
  }

  const anthropic = getAnthropic();
  const context = buildOrchestratorContext({
    musicalContext,
    workHistory,
    qaFeedback: qaFeedback ?? qaResult?.recommendations ?? null,
    qaResult,
    audioCriticResult,
    midiMetrics,
    iteration,
  });

  const complaintBlock = userComplaint ? `
## ⚠️ USER COMPLAINT — ABSOLUTE TOP PRIORITY
The user has reviewed the prior session and has this complaint:

"${userComplaint}"

You MUST address this complaint above ALL other considerations.
${priorSession ? `## PRIOR SESSION SUMMARY
Genre: ${priorSession.genre?.hybrid}
Total prior iterations: ${priorSession.totalIterations}
Prior final verdict: ${priorSession.finalVerdict} | ${priorSession.finalSummary || ''}
` : ''}` : '';

  const enhanceInstructionsBlock = userInstructions
    ? `\n## ⚠️ HARD REQUIREMENTS — ABSOLUTE NON-NEGOTIABLE\nThese user requirements MUST be preserved in every iteration. Any directive you issue MUST explicitly remind the composition agent to maintain these requirements:\n${userInstructions}\nBefore declaring "done", verify the composition fully complies with every requirement above.\n`
    : '';

  const filePath = iteration === 0
    ? abcFilePath
    : abcFilePath.replace(/\.abc$/i, `_iter${iteration}.abc`);

  const prompt = `You are the orchestrator for a music composition post-processing pipeline.
${complaintBlock}${enhanceInstructionsBlock}${ADVENTUROUSNESS_MANDATE}
## YOUR ROLE
You synthesize QA feedback, musical history context, and work history to decide what to do next.
You can invoke:
1. **composition** agent - to regenerate or modify musical content
2. **ornamentation** agent - to add baroque/classical ornaments (trills, mordents, grace notes)
3. **midi-expression** agent - to add velocity curves, crescendos, expression markers

## MUSICAL CONTEXT
${context.musicalContextSummary}

## GENRE
- Classical: ${genres.classical}
- Modern: ${genres.modern}
- Hybrid: ${genres.hybrid}

${segmentLimitsSection(currentAbc)}

## WORK HISTORY (${workHistory.length} iterations so far)
${context.workHistorySummary}

## ABC2MIDI VALIDATION (last iteration)
${abc2midiErrors.length > 0
  ? `🚨 HARD ERRORS: ${abc2midiErrors.length} abc2midi error(s) detected.
Sample errors:
${abc2midiErrors.slice(0, 15).join('\n')}`
  : '✅ No abc2midi errors'}

${abc2midiWarnings.length > 0
  ? `⚠️ ${abc2midiWarnings.length} timing warning(s) detected.
Sample warnings:
${abc2midiWarnings.slice(0, 15).join('\n')}`
  : '✅ No abc2midi warnings'}

## COMPILED MIDI TELEMETRY
${context.midiMetricsSummary}

## LATEST QA FEEDBACK
${context.qaFeedbackSummary}${context.audioCriticSummary ? `\n\n## LATEST AUDIO CRITIC FEEDBACK (ACTUAL LISTENING VIA AGY NEON HIGH)\n${context.audioCriticSummary}` : ''}

## LOADED SOUNDFONTS (${selectedSoundfonts ? selectedSoundfonts.length : 0} total)
${selectedSoundfonts && selectedSoundfonts.length > 0
  ? `Loaded in TiMidity:\n${selectedSoundfonts.map((sf, i) => `${i + 1}. ${sf}`).join('\n')}`
  : 'No custom soundfonts selected.'}

## CURRENT ITERATION: ${iteration + 1}/${maxIterations}

## YOUR TASK
A composition ALREADY EXISTS on disk. Use the read_abc_file tool with filePath "${filePath}" to read it BEFORE making any decision.

Analyze the existing composition and decide:
- If composition meets quality standards → action: "done"
- If improvements needed → action: "invoke", specify which agent and exact directive
Do NOT ask the composition agent to write from scratch. Direct it to MODIFY the existing piece.

${iteration === 0 ? `
## FIRST ITERATION GUIDANCE
This is the first iteration. Read the composition with read_abc_file first, then decide what aspect most needs improvement.
` : ''}
`;

  try {
    const result = await generateText({
      model: anthropic(getModel('claude-opus-5-5')),
      tools: { read_abc_file: readAbcFileTool },
      output: Output.object({ schema: orchestratorDecisionSchema }),
      stopWhen: stepCountIs(7),
      messages: [{ role: 'user', content: prompt }],
      providerOptions: {
        anthropic: {
          cacheControl: { type: 'ephemeral' },
        },
      },
    });

    process.stdout.write(`\n\u{1F3BC} Orchestrator Decision (Iteration ${iteration + 1}):\n`);
    let decision;
    try {
      decision = result.output;
    } catch (outputErr) {
      console.error(`   Failed to extract structured output. Raw text: ${(result.text || '(empty)').slice(0, 500)}`);
      console.error(`   Steps: ${result.steps?.length || 0}`);
      throw outputErr;
    }
    if (!decision || !decision.action) {
      throw new Error(`Orchestrator returned empty decision. Raw text: ${(result.text || '').slice(0, 300)}`);
    }
    process.stdout.write(`   Action: ${decision.action}\n`);
    if (decision.agent) process.stdout.write(`   Agent: ${decision.agent}\n`);
    if (decision.reasoning) process.stdout.write(`   Reasoning: ${decision.reasoning}\n`);
    if (decision.directive) process.stdout.write(`   Directive: ${decision.directive}\n`);
    if (decision.expectedImprovement) process.stdout.write(`   Expected: ${decision.expectedImprovement}\n`);
    process.stdout.write(`   Segments: ${decision.segments?.length ? decision.segments.join(', ') : 'all'}\n`);

    if (decision.action === 'invoke' && (!decision.agent || !decision.directive)) {
      throw new Error('Orchestrator returned "invoke" without agent or directive');
    }

    return applyOrchestratorGates(decision, {
      currentAbc,
      abc2midiErrors,
      qaFeedback: qaFeedback ?? qaResult?.recommendations ?? null,
      cueTimingCheck: cueContext ? verifyCueTiming(midiMetrics, cueContext) : null,
    });

  } catch (error) {
    console.error('Orchestrator agent error (enhance):', error.message);
    throw error;
  }
}

// Line numbers match abc2midi's "line-char L-C" because the score on disk is the joined segments.
function segmentTable(abc) {
  const { header, segments } = splitSegments(abc);
  let line = header ? header.split('\n').length + 1 : 1;
  return segments.map((s, i) => {
    const counts = [...barCounts(header, s.text).values()];
    const firstLine = line;
    line += s.text.split('\n').length;
    return { num: i + 1, name: s.name, firstLine, lastLine: line - 1, bars: Math.max(0, ...counts), voices: counts.length };
  });
}

function segmentLimitsSection(abc) {
  const rows = segmentTable(abc);
  const growCap = (r) => Math.max(r.bars, Math.floor((SEGMENT_VOICE_BARS * MAX_SEGMENT_GROWTH) / Math.max(1, r.voices)));
  return `## SEGMENTS AND LIMITS
One model response holds at most ${OUTPUT_TOKEN_LIMIT} output tokens, thinking included, so no agent rewrites the whole score in one response.
- The composition and ornamentation agents rewrite one segment per call, in order. The midi-expression agent edits one segment per round. Every call sees the whole current score.
- Put the segment numbers the agent works on in "segments" ([] = every segment). Choose only the segments your directive needs; every segment costs one call.
- A rewritten segment can grow only up to the "max bars" below. To lengthen the piece, lengthen several segments.
${rows.map((r) => `${r.num}. ${r.name} — lines ${r.firstLine}-${r.lastLine}, ${r.bars} bars × ${r.voices} voices, max ${growCap(r)} bars`).join('\n')}`;
}

function segmentsForErrors(abc, errors) {
  const rows = segmentTable(abc);
  const nums = new Set();
  for (const e of errors) {
    const m = e.match(/line-char (\d+)-/);
    if (!m) return [];
    const row = rows.findLast((r) => r.firstLine <= Number(m[1])) || rows[0];
    nums.add(row.num);
  }
  return [...nums].sort((a, b) => a - b);
}

/**
 * Build context summary for orchestrator prompt.
 * Includes full QA sub-scores, verdict, issues, recommendations, and compiled MIDI telemetry
 * so orchestrator gates (e.g. techniqueFidelity / fusionStrategy) have real data.
 */
export function buildOrchestratorContext(options) {
  const {
    musicalContext,
    workHistory,
    qaFeedback,
    qaResult = null,
    audioCriticResult = null,
    midiMetrics = null,
  } = options;

  // Musical context summary
  const musicalContextSummary = musicalContext?.analysis
    ? `Style: ${musicalContext.metadata?.style || 'unspecified'}\n` + musicalContext.analysis.substring(0, 1500) + '...'
    : 'No musical context available';

  // Work history summary
  let workHistorySummary = 'No previous work';
  if (workHistory.length > 0) {
    workHistorySummary = workHistory.map((work, i) =>
      `${i + 1}. ${work.agent} (score: ${work.qaScore.toFixed(1)}/10, verdict: ${work.qaVerdict || '?'}): ${work.directive}`
    ).join('\n');
  }

  // QA feedback summary (scores + verdict + issues + recommendations)
  const recs = Array.isArray(qaFeedback) ? qaFeedback : (qaResult?.recommendations || null);
  let qaFeedbackSummary = 'No QA feedback yet (first iteration)';
  if (qaResult || recs) {
    const parts = [];
    if (qaResult) {
      const scores = qaResult.scores || {};
      const scorePairs = Object.entries(scores).map(([k, v]) => `${k}: ${v}/10`);
      parts.push(`VERDICT: ${String(qaResult.verdict || 'unknown').toUpperCase()}`);
      if (scorePairs.length > 0) parts.push(`SCORES: ${scorePairs.join(' | ')}`);
      if (qaResult.summary) parts.push(`SUMMARY: ${qaResult.summary}`);
      const issues = qaResult.issues || {};
      const criticalOrMajor = [
        ...(issues.technical || []).map(i => `[technical/${i.severity}] ${i.description}`),
        ...(issues.musical || []).map(i => `[musical/${i.severity}] ${i.description}`),
        ...(issues.fusion || []).map(i => `[fusion/${i.severity}] ${i.description}`),
      ].filter(s => s.includes('/critical]') || s.includes('/major]'));
      if (criticalOrMajor.length > 0) {
        parts.push(`CRITICAL/MAJOR ISSUES:\n${criticalOrMajor.slice(0, 10).map(s => `- ${s}`).join('\n')}`);
      }
    }
    if (recs) {
      const highPriority = recs.filter(r => r.priority === 'high');
      const mediumPriority = recs.filter(r => r.priority === 'medium');
      parts.push(
        `HIGH PRIORITY (${highPriority.length}):\n${highPriority.map(r => `- [${r.category}] ${r.action}`).join('\n') || 'None'}`,
        `MEDIUM PRIORITY (${mediumPriority.length}):\n${mediumPriority.map(r => `- [${r.category}] ${r.action}`).join('\n') || 'None'}`
      );
    }
    qaFeedbackSummary = parts.join('\n\n');
  }

  const midiMetricsSummary = formatMidiReport(midiMetrics);
  const audioCriticSummary = audioCriticResult
    ? formatAudioCriticForOrchestrator(audioCriticResult)
    : null;

  return {
    musicalContextSummary,
    workHistorySummary,
    qaFeedbackSummary,
    audioCriticSummary,
    midiMetricsSummary,
  };
}

/**
 * Main orchestration loop
 * Coordinates orchestrator → agent → QA → orchestrator cycle
 */
export async function orchestratePostProcessing(options) {
  const {
    abcFilePath,
    musicalContext,
    genres,
    maxIterations: configMaxIterations = 10,
    selectedSoundfonts = null,
    drumPrescription = null,
    customSystemPrompt = null,
    userComplaint: initialUserComplaint = null,
    priorSession = null,
    gateController = null,
    resumeState = null,
    enhance = false,
    objectMode = true,
    userInstructions = '',
    cueContext = null,
    onIterationComplete = null,
  } = options;

  let maxIterations = configMaxIterations;
  let userComplaint = initialUserComplaint;
  let exitReason = 'max_iterations';
  const originalAbc = await fs.readFile(abcFilePath, 'utf-8');
  const baseNoExt = abcFilePath.replace(/\.abc$/, '');
  // Initialize state from resumeState if resuming a previous session
  let currentAbc = resumeState?.currentAbc ?? originalAbc;
  let workHistory = resumeState?.workHistory ?? [];
  let sessionLog = resumeState?.sessionLog ?? [];
  let lastQaResult = resumeState?.lastQaResult ?? null;
  let lastAbc2midiWarnings = resumeState?.lastAbc2midiWarnings ?? [];
  let lastAbc2midiErrors = resumeState?.lastAbc2midiErrors ?? [];
  let lastMidiMetrics = null;
  let iteration = resumeState?.currentIteration ?? resumeState?.iteration ?? 0;
  const writtenPaths = resumeState?.writtenPaths ? [...resumeState.writtenPaths] : [];
  let stopped = false;
  // When resuming, maxIterations is ADDITIVE from current iteration
  if (resumeState) {
    maxIterations = iteration + configMaxIterations;
  }

  // Seed iteration 0 with foundation validation & MIDI telemetry so the orchestrator
  // never runs blind on a foundation that already has abc2midi errors or desync.
  if (!resumeState) {
    const [initVal, initMidi] = await Promise.all([
      validateAbcNotation(currentAbc),
      analyzeAbcMidi(currentAbc),
    ]);
    lastAbc2midiWarnings = initVal.warnings || [];
    lastAbc2midiErrors = initVal.issues || [];
    lastMidiMetrics = initMidi;
  } else {
    lastMidiMetrics = await analyzeAbcMidi(currentAbc);
  }

  console.log('\n🎼 Starting Orchestrated Post-Processing');
  console.log(`   Genre: ${genres.hybrid}`);
  console.log(`   Max Iterations: ${maxIterations}`);
  if (gateController) console.log('   Mode: Interactive (human-in-the-loop)');
  console.log('');

  // ── SIGINT interrupt handler ──
  // Ctrl+C during orchestration: finish current LLM call, then stop cleanly.
  // Best-so-far ABC is saved to ../mediocre/output/interrupts/___<name>.abc
  const sigintHandler = () => {
    if (!stopped) {
      stopped = true;
      exitReason = 'interrupted';
      console.log('\n\n⚡ Interrupted — finishing current step then stopping...');
      console.log('   Best iteration so far will be saved to interrupts/');
    }
  };
  process.once('SIGINT', sigintHandler);

  while (!stopped) {
    while (iteration < maxIterations && !stopped) {
      const agentFn = enhance ? orchestratorAgentEnhance : orchestratorAgent;
      const decision = await agentFn({
        currentAbc,
        originalAbc,
        abcFilePath,
        musicalContext,
        genres,
        workHistory,
        qaFeedback: lastQaResult?.recommendations || null,
        qaResult: lastQaResult,
        midiMetrics: lastMidiMetrics,
        iteration,
        maxIterations,
        selectedSoundfonts,
        userComplaint,
        priorSession,
        abc2midiWarnings: lastAbc2midiWarnings,
        abc2midiErrors: lastAbc2midiErrors,
        userInstructions,
        cueContext,
      });

      // Clear userComplaint after it's been consumed by the orchestrator
      userComplaint = null;

      // ── GATE 1: Orchestrator made a decision ──
      if (gateController) {
        const gate = await gateController.onDecision(decision, {
          iteration, maxIterations, workHistory, currentAbc, lastQaResult,
        });
        if (gate.action === 'quit') { stopped = true; exitReason = 'quit'; break; }
        if (gate.action === 'direct') {
          const scopeHint = [
            gate.targetAgent ? `Preferred agent: ${gate.targetAgent}.` : '',
            Array.isArray(gate.segments) && gate.segments.length ? `Target segments: ${gate.segments.join(', ')}.` : '',
          ].filter(Boolean).join(' ');
          userComplaint = scopeHint ? `${scopeHint} ${gate.directive}` : gate.directive;
          continue;
        }
        if (gate.extend) maxIterations += gate.extend;
      }

      // ── GATE 2: Orchestrator says "done" ──
      if (decision.action === 'done') {
        if (gateController) {
          const gate = await gateController.onDone(currentAbc, lastQaResult, iteration);
          if (gate.action === 'reject') {
            userComplaint = 'Not satisfied yet, keep improving';
            continue;
          }
          if (gate.action === 'direct') {
            userComplaint = gate.directive;
            continue;
          }
        }
        console.log('\n✅ Orchestrator satisfied with composition');
        exitReason = 'done';
        stopped = true;
        break;
      }

      // Invoke the agent orchestrator selected
      let newAbc;
      try {
        if (!decision.agent) {
          throw new Error(`Orchestrator decision has action 'invoke' but missing 'agent' field`);
        }

        if (decision.agent === 'composition') {
          newAbc = await modifyMusicWithAgent({
            currentAbc,
            modificationDirective: decision.directive,
            segments: decision.segments,
            qaFeedback: lastQaResult,
            genre: genres.hybrid,
            classicalGenre: genres.classical,
            modernGenre: genres.modern,
            drumPrescription,
            objectMode,
            userInstructions,
            customSystemPrompt,
            lockBars: Boolean(cueContext),
            segmentBriefs: cueContext?.segmentBriefs || null,
          });
        } else if (decision.agent === 'ornamentation') {
          newAbc = await addOrnamentation({
            abc: currentAbc,
            directive: decision.directive,
            segments: decision.segments,
            customSystemPrompt,
          });
        } else if (decision.agent === 'midi-expression') {
          newAbc = await addMidiExpression({
            abc: currentAbc,
            directive: decision.directive,
            segments: decision.segments,
            customSystemPrompt,
          });
        } else {
          throw new Error(`Unknown agent type: ${decision.agent}. Valid agents: composition, ornamentation, midi-expression`);
        }

        if (!newAbc || !newAbc.trim()) {
          throw new Error(`${decision.agent} agent returned an empty ABC in iteration ${iteration + 1}`);
        }
      } catch (agentError) {
        console.error(`\n❌ ${decision.agent} agent failed in iteration ${iteration + 1}: ${agentError.message}`);
        console.error('   Stopping and keeping the last good iteration.');
        writeFailure(`orchestrator-${decision.agent}`, {
          iteration: iteration + 1,
          directive: decision.directive,
          error: agentError.message,
          stack: agentError.stack,
          finishReason: agentError.finishReason,
          usage: agentError.usage,
          text: agentError.text,
        });
        exitReason = 'error';
        stopped = true;
        break;
      }

      // Write this iteration to disk immediately as an intermediate checkpoint
      const iterPath = `${baseNoExt}_iter${iteration + 1}.abc`;
      await fs.writeFile(iterPath, newAbc);
      writtenPaths.push(iterPath);
      console.log(`💾 Iteration written: ${path.basename(iterPath)}`);

      // Run abc2midi validation & MIDI telemetry to capture ground truth for next orchestrator decision
      const [iterValidation, iterMidiMetrics] = await Promise.all([
        validateAbcNotation(newAbc),
        analyzeAbcMidi(newAbc),
      ]);
      lastAbc2midiWarnings = iterValidation.warnings || [];
      lastAbc2midiErrors = iterValidation.issues || [];
      lastMidiMetrics = iterMidiMetrics;
      if (lastAbc2midiErrors.length > 0) {
        console.warn(`   🚨 ${lastAbc2midiErrors.length} abc2midi error(s) persist — feeding to orchestrator`);
      }
      if (lastAbc2midiWarnings.length > 0) {
        console.warn(`   ⚠️ ${lastAbc2midiWarnings.length} abc2midi timing warning(s) — feeding to orchestrator`);
      }

      // QA evaluates the result
      console.log('\n🔍 Running QA evaluation...');

      const qaResult = await reviewCompositionWithAgent({
        abcFilePath: iterPath,
        genre: genres.hybrid,
        classicalGenre: genres.classical,
        modernGenre: genres.modern,
        drumPrescription,
        userInstructions,
        customSystemPrompt,
        cueContext,
      });

      // Calculate average score
      const scoreValues = Object.values(qaResult.scores);
      const avgScore = scoreValues.reduce((sum, s) => sum + s, 0) / scoreValues.length;

      // Optional hook before Gate 3 (e.g. build bespoke SC3 patch right after iteration 1 in --web mode)
      if (typeof onIterationComplete === 'function') {
        await onIterationComplete({
          iteration: iteration + 1,
          iterPath,
          abc: newAbc,
          qaResult,
          decision,
        });
      }

      // ── GATE 3: Agent produced output, QA scored it ──
      if (gateController) {
        const gate = await gateController.onAgentOutput(newAbc, qaResult, iteration, {
          decision, workHistory, maxIterations,
        });
        if (gate.action === 'quit') { stopped = true; break; }
        if (gate.action === 'reject') continue;
        if (gate.action === 'direct') userComplaint = gate.directive;
        if (gate.extend) maxIterations += gate.extend;
      }

      // Update state for next iteration
      currentAbc = newAbc;
      lastQaResult = qaResult;

      const iterRecord = {
        iteration: iteration + 1,
        orchestrator: {
          action: decision.action,
          agent: decision.agent,
          directive: decision.directive,
          segments: decision.segments,
          expectedImprovement: decision.expectedImprovement,
          reasoning: decision.reasoning,
        },
        abc2midiErrorCount: lastAbc2midiErrors.length,
        abc2midiErrorSample: lastAbc2midiErrors.slice(0, 10),
        abc2midiWarningCount: lastAbc2midiWarnings.length,
        abc2midiWarningSample: lastAbc2midiWarnings.slice(0, 10),
        qa: {
          verdict: qaResult.verdict,
          avgScore,
          scores: qaResult.scores,
          issues: qaResult.issues,
          strengths: qaResult.strengths,
          recommendations: qaResult.recommendations,
          summary: qaResult.summary,
        },
      };

      workHistory.push({
        iteration: iteration + 1,
        agent: decision.agent,
        directive: decision.directive,
        expectedImprovement: decision.expectedImprovement,
        qaScore: avgScore,
        qaVerdict: qaResult.verdict,
        qaFeedback: qaResult.recommendations,
      });
      sessionLog.push(iterRecord);

      iteration++;

      // QA feedback goes back to orchestrator in next iteration
      console.log(`\n📊 Iteration ${iteration} complete - QA score: ${avgScore.toFixed(1)}/10`);
    }

    // ── GATE 4: Max iterations reached ──
    if (!stopped && iteration >= maxIterations && gateController) {
      const gate = await gateController.onMaxIterations(currentAbc, lastQaResult, iteration);
      if (gate.extend && gate.extend > 0) {
        maxIterations += gate.extend;
        if (gate.action === 'direct') userComplaint = gate.directive;
        continue;
      }
    }
    break;
  }

  // Remove SIGINT handler now that the loop is done (no-op if already fired)
  process.removeListener('SIGINT', sigintHandler);

  // ── Interrupted: save best-so-far to interrupts dir ──
  if (exitReason === 'interrupted') {
    try {
      const interruptsDir = path.join(path.dirname(abcFilePath), 'interrupts');
      await fs.mkdir(interruptsDir, { recursive: true });
      const baseName = path.basename(abcFilePath, '.abc');
      const interruptPath = path.join(interruptsDir, `___${baseName}.abc`);
      await fs.writeFile(interruptPath, currentAbc);
      console.log(`\n💾 Interrupted — best iteration saved to:`);
      console.log(`   ${interruptPath}`);
    } catch (saveErr) {
      console.error('⚠️  Could not save interrupted output:', saveErr.message);
    }
  }

  // ── POST-LOOP: Drum Specialist Pass ──
  // Skip automatic drum-specialist overhaul on underscore timeline cues where sparse
  // dialogue-aware brushes/percussion are intentionally restrained under narration.
  let drumSpecialistResult = null;
  if (drumPrescription && cueContext?.profile !== 'underscore' && (exitReason === 'done' || exitReason === 'max_iterations')) {
    try {
      console.log('\n🥁 Running drum specialist pass...');

      const preDrumAbc = currentAbc;

      let baselineQaResult = lastQaResult;
      if (!baselineQaResult) {
        console.log('   Running baseline QA for comparison...');
        const baselinePath = iteration > 0 ? `${baseNoExt}_iter${iteration}.abc` : abcFilePath;
        baselineQaResult = await reviewCompositionWithAgent({
          abcFilePath: baselinePath,
          genre: genres.hybrid,
          classicalGenre: genres.classical,
          modernGenre: genres.modern,
          drumPrescription,
          userInstructions,
          customSystemPrompt,
          cueContext,
        });
      }

      const drumAbc = await enhanceDrums({
        abc: currentAbc,
        drumPrescription,
        genres,
        customSystemPrompt,
      });

      const drumIterPath = `${baseNoExt}_drums.abc`;
      await fs.writeFile(drumIterPath, drumAbc);

      console.log('\n🔍 Running QA on drum-enhanced version...');
      const drumQaResult = await reviewCompositionWithAgent({
        abcFilePath: drumIterPath,
        genre: genres.hybrid,
        classicalGenre: genres.classical,
        modernGenre: genres.modern,
        drumPrescription,
        userInstructions,
        customSystemPrompt,
        cueContext,
      });

      const baselineScores = Object.values(baselineQaResult.scores);
      const drumScores = Object.values(drumQaResult.scores);
      const baselineAvg = baselineScores.reduce((sum, s) => sum + s, 0) / baselineScores.length;
      const drumAvg = drumScores.reduce((sum, s) => sum + s, 0) / drumScores.length;

      if (drumAvg >= baselineAvg) {
        console.log(`\n✅ Drum specialist accepted (${baselineAvg.toFixed(1)} → ${drumAvg.toFixed(1)})`);
        currentAbc = drumAbc;
        lastQaResult = drumQaResult;
        drumSpecialistResult = { accepted: true, preScore: baselineAvg, postScore: drumAvg };
      } else {
        console.log(`\n❌ Drum specialist rejected (${baselineAvg.toFixed(1)} → ${drumAvg.toFixed(1)})`);
        const rejectedPath = `${baseNoExt}_drums_rejected.abc`;
        await fs.writeFile(rejectedPath, drumAbc);
        writtenPaths.push(rejectedPath);
        console.log(`   Rejected version saved: ${path.basename(rejectedPath)}`);
        drumSpecialistResult = { accepted: false, preScore: baselineAvg, postScore: drumAvg, rejectedPath };
      }

      await fs.unlink(drumIterPath).catch(() => {});
    } catch (drumErr) {
      console.error('⚠️  Drum specialist pass failed, keeping pre-drum version:', drumErr.message);
      drumSpecialistResult = { accepted: false, error: drumErr.message };
    }
  }

  const humanDirectives = gateController ? gateController.getDirectives() : [];
  if (gateController) gateController.close();
  const sessionLogPath = `${baseNoExt}_session.json`;
  const sessionState = {
    abcFilePath,
    currentAbc,
    originalAbc,
    genres,
    musicalContext,
    selectedSoundfonts,
    drumPrescription,
    iteration,
    maxIterations,
    workHistory,
    sessionLog,
    lastQaResult,
    lastAbc2midiWarnings,
    lastAbc2midiErrors,
    humanDirectives,
    exitReason,
    writtenPaths,
    drumSpecialistResult,
  };
  const sessionData = buildSessionData(sessionState);
  await fs.writeFile(sessionLogPath, JSON.stringify(sessionData, null, 2));
  console.log(`\n📋 Session log: ${path.basename(sessionLogPath)}`);
  if (exitReason === 'quit') {
    console.log('   (Session is resumable — use `mediocre resume` to continue)');
  }

  // Return final result
  return {
    enhancedAbc: currentAbc,
    exitReason,
    originalAbc,
    workHistory,
    finalQaResult: lastQaResult,
    iterations: iteration,
    writtenPaths,
    sessionLogPath,
    drumSpecialistResult,
  };
}

/**
 * Schema for Orchestrator's post-movement Audio Critic review decision.
 * The Audio Critic (agy gemini-4-neon high) is an advisor with ears;
 * the Orchestrator owns the decision on whether feedback is warranted and who fixes it.
 */
export const audioReviewDecisionSchema = z.object({
  action: z
    .enum(['accept', 'revise_sc3', 'revise_composition'])
    .describe('Accept the movement as-is, or route a concrete revision directive to SC3 or Composition'),
  reasoning: z
    .string()
    .describe('Why this decision was made — weighing heard defects against the piece\'s own intent and remaining revision budget'),
  directive: z
    .string()
    .describe('Specific, actionable directive for the target agent (empty string when action is "accept")'),
  preserveHighlights: z
    .array(z.string())
    .describe('Timestamped working moments from the Audio Critic report that MUST be preserved intact during revision'),
  segments: z
    .array(z.number().int())
    .describe('Optional 1-based segment numbers for revise_composition ([] = whole score or not applicable)'),
  expectedAudibleFix: z
    .string()
    .describe('What concrete audible improvement should be heard in the verification listen'),
});

/**
 * Programmatic safety gates on Orchestrator audio-review decisions.
 */
export function applyAudioReviewGates(decision, { sc3Enabled = false, revisionRound = 0, maxAudioRevisions = 2 } = {}) {
  const result = {
    action: decision?.action || 'accept',
    reasoning: decision?.reasoning || '',
    directive: decision?.directive || '',
    preserveHighlights: Array.isArray(decision?.preserveHighlights) ? decision.preserveHighlights : [],
    segments: Array.isArray(decision?.segments) ? decision.segments : [],
    expectedAudibleFix: decision?.expectedAudibleFix || '',
  };

  if (revisionRound >= maxAudioRevisions && result.action !== 'accept') {
    result.action = 'accept';
    result.reasoning = `${result.reasoning ? `${result.reasoning} ` : ''}(Reached maxAudioRevisions=${maxAudioRevisions}; accepting current render.)`.trim();
    result.directive = '';
    return result;
  }

  if (!sc3Enabled && result.action === 'revise_sc3') {
    result.action = 'accept';
    result.reasoning = `${result.reasoning ? `${result.reasoning} ` : ''}(SC3 is disabled, so revise_sc3 is unavailable; accepting current movement.)`.trim();
    result.directive = '';
    return result;
  }

  if (result.action !== 'accept' && !String(result.directive || '').trim()) {
    result.action = 'accept';
    result.reasoning = `${result.reasoning ? `${result.reasoning} ` : ''}(Empty revision directive; accepting current movement.)`.trim();
    return result;
  }

  return result;
}

/**
 * Orchestrator-owned per-movement decision after the Audio Critic listens to a completed movement.
 *
 * Uses the active Orchestrator provider (e.g. Claude Opus via --claude-code or Anthropic API),
 * NEVER the Audio Critic itself. Decides whether the heard feedback warrants a revision:
 *   - `accept`             → keep the movement; Audio Critic does not run again
 *   - `revise_sc3`         → (SC3 mode only) send concrete mix/SynthDef/FX/Conductor directive to SC3 designer, re-render, re-critique
 *   - `revise_composition` → send concrete score directive to Composition agent, validate, re-render, re-critique
 */
export async function orchestratorAudioReviewDecision(options) {
  const {
    audioCriticResult,
    audioCriticMeta = null,
    currentAbc = '',
    genres = {},
    userInstructions = '',
    sc3Enabled = false,
    revisionRound = 0,
    maxAudioRevisions = 2,
    audioReviewHistory = [],
    _generateDecision = null,
  } = options;

  if (revisionRound >= maxAudioRevisions) {
    return applyAudioReviewGates(
      {
        action: 'accept',
        reasoning: `Reached maximum audio revision rounds (${maxAudioRevisions}). Accepting current movement.`,
        directive: '',
        preserveHighlights: [],
        segments: [],
        expectedAudibleFix: '',
      },
      { sc3Enabled, revisionRound, maxAudioRevisions }
    );
  }

  const avgScore = averageAudioCriticScore(audioCriticResult);
  const criticSummary = formatAudioCriticForOrchestrator(audioCriticResult);
  const dsp = audioCriticMeta?.dspMetrics;
  const dspLine = dsp
    ? `Duration ${dsp.durationFormatted} (${dsp.durationSec}s) | Integrated ${dsp.integratedLufs ?? '?'} LUFS | LRA ${dsp.loudnessRangeLu ?? '?'} LU | True Peak ${dsp.truePeakDbfs ?? '?'} dBFS | Silence gaps >=3s: ${dsp.silenceGapsOver3s?.length ? dsp.silenceGapsOver3s.map((g) => `${g.window} (${g.durationSec}s)`).join(', ') : 'none'}`
    : 'No DSP metrics available';

  const historyBlock = audioReviewHistory.length > 0
    ? `\n## PRIOR AUDIO REVIEW ROUNDS (${audioReviewHistory.length})\n${audioReviewHistory
        .map(
          (h) =>
            `- Round ${h.round}: Critic=${h.critique?.verdict} (${Number(h.avgScore || 0).toFixed(1)}/10) → Orchestrator=${h.decision?.action}${h.decision?.directive ? ` ("${h.decision.directive.slice(0, 140)}")` : ''}`
        )
        .join('\n')}\n`
    : '';

  const availableActions = sc3Enabled
    ? `- **"accept"**: Movement's audio already realizes the composition effectively, or remaining critic points are minor nitpicks / subjective preference not worth another render cycle.
- **"revise_sc3"**: Real heard defects belong to the SuperCollider mix/DSP layer — balance, frequency masking, low-end collapse, harsh resonances, thin/plasticky SynthDefs, vocal level/processing, FX/reverb/delay throws, dead/untrimmed tails, or Conductor automation cues. Preserves the ABC score and cached ElevenLabs vocal stems; fastest targeted fix.
- **"revise_composition"**: Real heard defects require rewriting the ABC notation itself — pacing/form collapse, missing climax or structural contrast, overcrowded notation causing unfixable congestion, bad register/voicing choices, or harmonic/melodic/rhythmic problems. Triggers score edit + full SC3 rebuild & re-render.`
    : `- **"accept"**: Movement's audition audio shows the composition works well, or remaining critic points are minor nitpicks / SoundFont-timbre artifacts rather than real compositional flaws.
- **"revise_composition"**: Real heard compositional defects (voicing mud, register collisions, weak transitions, dead stretches, pacing/form issues, dynamic flatlining, weak ending) warrant revising the ABC score and re-auditioning.
- NOTE: SuperCollider is NOT enabled on this run, so "revise_sc3" is NOT available — choose ONLY "accept" or "revise_composition".`;

  const prompt = `You are the Master Orchestrator reviewing a per-movement Audio Critic report for a completed movement.

## OWNERSHIP RULE (CRITICAL)
The Audio Critic (\`agy gemini-4-neon --effort high\`) actually listened to the rendered audio and gave you an ear-grounded report, but **YOU — the Orchestrator — decide whether its feedback is warranted**.
- Do NOT rubber-stamp every complaint. Weigh severity, concrete audible evidence, and whether the defect genuinely undermines this piece's own aesthetic intent.
- If the recording already hits hard and only minor nitpicks remain, choose \`action: "accept"\`.
- If a genuine, concrete audible defect IS holding the movement back (e.g. buried foreground, frequency masking/sub collapse, duplicated/glitched vocal stem, unintended dead air, weak/thin SynthDef, broken pacing), route ONE clear, surgical revision directive to the right agent.
- Always list the Audio Critic's working moments in \`preserveHighlights\` so revisions do NOT break what already lands.

## PIECE CONTEXT
- Hybrid Genre: ${genres.hybrid || [genres.classical, genres.modern].filter(Boolean).join(' × ') || 'unspecified'}
- Classical: ${genres.classical || 'unspecified'} | Modern: ${genres.modern || 'unspecified'}
- Audio Source: ${audioCriticMeta?.sourceKind || (sc3Enabled ? 'sc3-render' : 'audition-render')}
- DSP Telemetry: ${dspLine}
- Audio Revision Budget: Round ${revisionRound + 1} of ${maxAudioRevisions} max revision(s) remaining
${userInstructions ? `\n## USER CREATIVE BRIEF / HARD REQUIREMENTS\n${userInstructions}\n` : ''}${historyBlock}
## AUDIO CRITIC REPORT (avg ${avgScore.toFixed(1)}/10)
${criticSummary}
${currentAbc ? `\n${segmentLimitsSection(currentAbc)}\n` : ''}
## AVAILABLE ACTIONS
${availableActions}

Decide now: \`accept\`, ${sc3Enabled ? '`revise_sc3`, or ' : ''}\`revise_composition\`.`;

  let rawDecision;
  if (_generateDecision) {
    rawDecision = await _generateDecision({ prompt, schema: audioReviewDecisionSchema });
  } else {
    const anthropic = getAnthropic();
    const { output } = await generateText({
      model: anthropic(getModel('claude-opus-5-5')),
      output: Output.object({ schema: audioReviewDecisionSchema }),
      prompt,
      providerOptions: {
        anthropic: {
          cacheControl: { type: 'ephemeral' },
        },
      },
    });
    rawDecision = output;
  }

  const finalDecision = applyAudioReviewGates(rawDecision, {
    sc3Enabled,
    revisionRound,
    maxAudioRevisions,
  });

  console.log(`\n🎼 Orchestrator Audio Review Decision (Round ${revisionRound + 1}/${maxAudioRevisions}):`);
  console.log(`   Action: ${finalDecision.action}`);
  if (finalDecision.reasoning) console.log(`   Reasoning: ${finalDecision.reasoning}`);
  if (finalDecision.action !== 'accept' && finalDecision.directive) {
    console.log(`   Directive: ${finalDecision.directive}`);
  }
  if (finalDecision.action !== 'accept' && finalDecision.expectedAudibleFix) {
    console.log(`   Expected audible fix: ${finalDecision.expectedAudibleFix}`);
  }

  return finalDecision;
}
