/**
 * SuperCollider Bespoke Architect & Score-Directive Realizer Agent (AI SDK v6).
 *
 * Replaces static stock-only realization:
 *   1. Inspects compiled `abc2midi-llm` MIDI voices, accurate per-segment BPMs,
 *      ALL extracted inline `"^..."` annotations AND `%` score comments (`allDirectives`),
 *      companion `.md` Section 6 Audio Processing notes, and the central 48 kHz studio WAV catalog.
 *   2. Designs bespoke per-piece Voice SynthDefs (pure synthesis OR hybrid studio-WAV + custom DSP)
 *      and bespoke persistent Insert FX / Sidechain chains directly realizing score directives.
 *   3. Verifies EVERY custom SynthDef through a 3-tier gauntlet:
 *      (a) core-UGen static lint → (b) headless `sclang` UGen-graph compile → (c) offline `scsynth -N`
 *      audible A/B proof (dB delta >= 0.5 dB for FX; finite non-silent audio for voices).
 *   4. Maps bar-locked score directives onto sample-smooth control-bus ramps (`automationRamps`).
 */

import { generateText, Output } from 'ai';
import { z } from 'zod';
import { getAnthropic, getModel } from '../../utils/llm-client.js';
import {
  buildDeterministicMixPlan,
  DEFAULT_STUDIO_MANIFEST,
  loadStudioCatalog,
} from '../../sc3/voice-mapper.js';
import { loadSynthDefCatalog } from '../../sc3/synthdef-catalog.js';
import { designCustomSynthDef, designCustomFxSynthDef } from './synthdef-designer.js';
import { proveCustomVoiceSynthDef, proveCustomFxSynthDef } from '../../sc3/directive-verifier.js';
import { conductScoreDirectivesWithAgent, mergeConductorIntoMixPlan } from './conductor.js';

const ARCHETYPES = [
  'acousticSus',
  'pluckedMallet',
  'anvil',
  'contrabassReed',
  'acid303',
  'buchlaFm',
  'pitchSnare',
  'tunedKick',
  'dubSiren',
  'rottingEcho',
  'growlBass',
  'subBass',
  'pad',
  'feedback',
  'drums',
];

const VOICE_OVERRIDE_SCHEMA = z.object({
  vi: z.number().int().min(0).describe('0-based voice index from the compiled MIDI voice inventory'),
  archetype: z.enum(ARCHETYPES).describe('Fallback SC3 core-UGen archetype (used unless overridden by a customVoiceSpec)'),
  bank: z.string().nullable().describe('Primary bank name verbatim from CATALOG.json (or null for pure synth archetypes)'),
  trim: z.number().min(0.25).max(2.2).describe('Channel strip gain trim'),
  pan: z.number().min(-0.88).max(0.88).describe('Stereo pan (-0.88 left .. +0.88 right; keep 0.0 for drums/sub)'),
  fxSend: z.number().min(0.0).max(1.1).describe('Global FX send amount (0.04 for sub, 0.25-0.85 for acoustic/dub)'),
  hpf: z.number().min(24).max(320).describe('Baseline surgical high-pass filter Hz'),
  dynEqFreq: z.number().min(1200).max(8000).optional().describe('Center frequency Hz for envelope-following Dynamic EQ'),
});

const CUE_SCHEMA = z.object({
  vi: z.number().int().min(-1).describe('Target 0-based voice index, or -1 for global hardGate'),
  barStart: z.number().int().min(1).describe('1-based global bar number where cue starts'),
  barEnd: z.number().int().min(1).describe('1-based global bar number where cue ends (inclusive)'),
  action: z.enum(['hpf', 'lpf', 'dynEq', 'trim', 'sirenSoften', 'hardGate']),
  value: z.number().describe('Target parameter value while cue is active'),
  reason: z.string().describe('Which score directive or Section 6 note this cue implements'),
});

const CUSTOM_VOICE_SPEC_SCHEMA = z.object({
  vi: z.number().int().min(0).describe('0-based voice index to replace with a bespoke compiled SynthDef'),
  defName: z
    .string()
    .regex(/^[a-zA-Z][a-zA-Z0-9_]{2,36}$/)
    .describe('Unique SC3 SynthDef name starting with mcCustom_, e.g. mcCustom_ChromeShredLead'),
  usesSampleBank: z
    .string()
    .nullable()
    .describe('Optional verbatim studio WAV bank from CATALOG.json to load into `buf` for hybrid sample+DSP morphing, or null for pure synthesis'),
  designBrief: z
    .string()
    .describe('Concrete core-UGen DSP architecture describing oscillators/samples, resonators, saturation, spatial/envelope behavior'),
  macroADesc: z.string().describe('What control bus macroA (0..1) continuously modulates'),
  macroBDesc: z.string().describe('What control bus macroB (0..1) continuously modulates'),
  defaultMacroA: z.number().min(0).max(1).describe('Initial default value for macroA'),
  defaultMacroB: z.number().min(0).max(1).describe('Initial default value for macroB'),
});

const CUSTOM_FX_CHAIN_SCHEMA = z.object({
  id: z
    .string()
    .regex(/^[a-zA-Z][a-zA-Z0-9_]{1,30}$/)
    .describe('Short identifier for automationRamps targeting, e.g. tape_sag or bitcrush_climax'),
  defName: z
    .string()
    .regex(/^[a-zA-Z][a-zA-Z0-9_]{2,36}$/)
    .describe('Unique SC3 FX SynthDef name starting with mcFx_, e.g. mcFx_TapeSagWobble'),
  targetVis: z
    .array(z.number().int().min(-1))
    .min(1)
    .max(16)
    .describe('Target 0-based voice indices to insert this FX on, or [-1] to process the master mainSumBus'),
  sidechainVi: z
    .number()
    .int()
    .min(-2)
    .nullable()
    .describe('Optional sidechain audio bus source: >=0 for a specific voice audio bus, -2 for kickScBus, or null if unused'),
  designBrief: z
    .string()
    .describe('Concrete core-UGen DSP spec (tape wow/sag, Latch bitcrush, wavefolder, CombC dub throw, ring-mod, PitchShift cloud, Compander sidechain duck, etc.)'),
  paramADesc: z.string().describe('What paramA (0..1) controls'),
  paramBDesc: z.string().describe('What paramB (0..1) controls'),
  defaultAmt: z.number().min(0).max(1).describe('Default dry/wet amount (0.0 if triggered only on specific scored bars)'),
  defaultParamA: z.number().min(0).max(1).describe('Default value for paramA'),
  defaultParamB: z.number().min(0).max(1).describe('Default value for paramB'),
  scoreQuotes: z.array(z.string()).max(4).describe('Verbatim score directive(s) or Section 6 quote(s) this FX chain realizes'),
});

const AUTOMATION_RAMP_SCHEMA = z.object({
  targetKind: z.enum(['fx', 'voiceMacro', 'strip', 'global']),
  targetId: z.string().describe('For fx: chain id; for voiceMacro/strip: 0-based voice index string e.g. "2"; for global: "global"'),
  param: z
    .string()
    .describe('For fx: amt|paramA|paramB; for voiceMacro: macroA|macroB; for strip: hpf|lpf|trim|pan|fxSend|dynEq|detune; for global: fxAmt|fxDecay|glueAmt|mbSubDepth|hardGate'),
  barStart: z.number().int().min(1).describe('1-based global bar start'),
  barEnd: z.number().int().min(1).describe('1-based global bar end (inclusive)'),
  startVal: z.number().describe('Value at barStart'),
  endVal: z.number().describe('Value at barEnd (if different from startVal, emits a smooth EnvGen.kr control ramp!)'),
  resetVal: z.number().nullable().describe('Optional value to restore right after barEnd (null to hold endVal)'),
  curve: z.enum(['lin', 'exp']).describe('Ramp curve shape'),
  reason: z.string().describe('Which score directive / bar instruction this ramp executes'),
});

const ELEVENLABS_VOCAL_PROMPT_SCHEMA = z.object({
  globalStyles: z
    .array(z.string())
    .min(2)
    .max(8)
    .describe('Exact vocal performance/timbre/delivery tags sent to ElevenLabs /v1/music derived directly from the score, voice name, lyrics, and style (e.g. harsh grindcore fry screaming, raw guttural shrieks, operatic soprano, etc. — never include copyrighted artist names)'),
  negativeGlobalStyles: z
    .array(z.string())
    .max(10)
    .describe('Vocal styles ElevenLabs /v1/music must AVOID for this piece (e.g. clean singing, melisma, soft ballad when the score demands screaming)'),
  sectionStyles: z
    .array(
      z.object({
        seg: z.number().int().min(1).describe('1-based segment index'),
        localStyles: z.array(z.string()).min(1).max(4).describe('Per-section ElevenLabs /v1/music vocal performance tags derived from this segment in the score'),
      })
    )
    .describe('Per-section vocal performance cues for ElevenLabs /v1/music'),
});

const SC3_MIX_PLAN_SCHEMA = z.object({
  fxStyle: z.enum(['dub_space', 'bayreuth_hall', 'chamber_room', 'industrial_void']),
  masterAmp: z.number().min(0.45).max(0.92),
  mbSubDepth: z.number().min(0.0).max(1.0).describe('LR4 100 Hz mono sub multiband compression depth'),
  kickDuck: z.number().min(0.0).max(0.8).describe('Kick-to-sub master ducking depth'),
  subDuck: z.number().min(0.0).max(0.9).describe('Kick-to-sub voice strip sidechain depth'),
  glueAmt: z.number().min(0.0).max(0.6).describe('Master bus glue compression depth (keep <=0.20 unless score calls for glue)'),
  fxAmt: z.number().min(0.15).max(1.0).describe('Global FX return level'),
  fxDecay: z.number().min(0.4).max(0.92).describe('Global FX reverb room/decay'),
  voices: z.array(VOICE_OVERRIDE_SCHEMA),
  customVoiceSpecs: z
    .array(CUSTOM_VOICE_SPEC_SCHEMA)
    .max(6)
    .describe('Bespoke core-UGen voice SynthDefs (pure synthesis or hybrid sample+DSP) for voices whose sonic identity goes beyond stock archetypes'),
  customFxChains: z
    .array(CUSTOM_FX_CHAIN_SCHEMA)
    .max(8)
    .describe('Bespoke persistent insert FX / cross-voice sidechain SynthDefs for any voice (including post-ElevenLabs vocal processing!) or master bus when the score or production calls for it'),
  automationRamps: z
    .array(AUTOMATION_RAMP_SCHEMA)
    .max(80)
    .describe('Bar-locked smooth control ramps and cues animating customFxChains, voice macros, strips, and global FX across the score'),
  cues: z.array(CUE_SCHEMA).describe('Legacy bar-locked basic EQ/gate cues (supplemented by automationRamps)'),
  elevenLabsVocalPrompt: ELEVENLABS_VOCAL_PROMPT_SCHEMA.nullable().describe('When lyrics/vocalSections are present, author the exact ElevenLabs /v1/music style prompt directly from the score and brief (null if no lyrics)'),
  vocalStrategy: z.string().describe('Brief note on vocal handling (ElevenLabs stems always played \\dry if lyrics present, else studio vocal samples or bespoke SC3 synth)'),
  mixNotes: z.string().describe('Concise summary of bespoke SynthDefs, FX chains, and realized score directives'),
});

/**
 * Smartly distill hundreds of raw score directives into a high-signal prompt digest
 * preserving sonic/FX/articulation/spatial/structural instructions with exact bar & voice coords.
 */
export function selectActionableDirectives(allDirectives = [], maxCount = 160) {
  if (!Array.isArray(allDirectives) || allDirectives.length === 0) return [];
  const sonicRe =
    /\b(lpf|hpf|filter|cutoff|sweep|distort|overdrive|saturat|crush|bitcrush|tape|wow|flutter|sag|wobble|ring[\s-]?mod|freq[\s-]?shift|granul|freeze|reverb|cavern|dry|wet|dub|delay|echo|feedback|sidechain|duck|compress|limit|gate|cut|rupture|silence|pan|orbit|azimuth|binaural|spatial|stereo|mono|gliss|slide|detune|pitch|formant|whisper|scream|shred|metallic|chrome|glass|bow|sul\s+pont|col\s+legno|con\s+sord|mute|harmonic|noise|glitch|stutter|reverse|morph|melt|sub|rumble|boom|swell|fade|cresc|dim|delete|restor|rug\s*pull|chime|bell)\b/i;

  const seen = new Set();
  const scored = [];
  for (const d of allDirectives) {
    const txt = String(d.text || '').trim();
    if (txt.length < 3) continue;
    const dedupKey = `${d.segIdx}|${d.approxBar}|${d.vi}|${txt.toLowerCase().slice(0, 64)}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    let prio = d.kind === 'quoted' ? 3 : 1;
    if (sonicRe.test(txt)) prio += 5;
    if (/\d+\s*(?:hz|khz|db|ms|%|bit|bpm|deg|°)/i.test(txt)) prio += 3;
    scored.push({ d, prio });
  }

  if (scored.length <= maxCount) {
    return scored.map((x) => x.d);
  }
  scored.sort((a, b) => b.prio - a.prio || a.d.approxBar - b.d.approxBar);
  return scored
    .slice(0, maxCount)
    .map((x) => x.d)
    .sort((a, b) => a.approxBar - b.approxBar || (a.lineNum || 0) - (b.lineNum || 0));
}

async function runPool(items, concurrency, worker) {
  const results = new Array(items.length);
  let nextIdx = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      results[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

function sanitizeSym(raw, prefix) {
  const clean = String(raw || '').replace(/^\\/, '').replace(/[^A-Za-z0-9_]/g, '');
  if (!clean) return `${prefix}${Math.random().toString(36).slice(2, 7)}`;
  return /^[a-zA-Z]/.test(clean) ? clean : `${prefix}${clean}`;
}

/**
 * Design a SuperCollider mix, bespoke Voice SynthDefs, bespoke FX/sidechain chains,
 * and bar-locked directive automation ramps using an LLM agent + 3-tier verification
 * (static core-UGen lint -> headless sclang compile -> offline scsynth -N audio proof).
 *
 * Gracefully falls back to `buildDeterministicMixPlan()` on any top-level model/network error.
 */
export async function designSc3MixWithAgent({
  parsedData,
  companionCtx,
  manifestPath = DEFAULT_STUDIO_MANIFEST,
  designBespoke = true,
  proveNrt = true,
  runConductor = true,
  revisionDirective = '',
  preserveHighlights = [],
}) {
  const baseline = buildDeterministicMixPlan(parsedData, companionCtx, manifestPath);
  const catalog = loadStudioCatalog(manifestPath);
  const validBanks = new Set(Object.keys(catalog?.banks || {}).filter((b) => b !== 'harmonium'));
  const synthCatalog = loadSynthDefCatalog();
  const reusableDefs = Object.keys(synthCatalog?.defs || {});

  try {
    const anthropic = getAnthropic();
    const model = anthropic(getModel('claude-opus-5-6'), { cacheControl: { type: 'ephemeral' } });

    const voiceSummary = parsedData.voices
      .map(
        (v) =>
          `vi=${v.vi} | id=${v.id} | abcV=${v.abcV} | name="${v.name}" | ch=${v.channel} | prog=${v.program ?? 'drum'} | notes=${v.events} | midi=${v.minMidi}..${v.maxMidi} (avg ${v.avgMidi}) | ccs=${v.ccs} | pbs=${v.pbs} | micro=${v.microtonalNotes || 0}${v.hasLyrics ? ' | LYRICS' : ''}`
      )
      .join('\n');

    const segSummary = (parsedData.segments || [])
      .slice(0, 32)
      .map((s) => `Seg ${s.seg}: bars ${s.barStart}-${s.barEnd} (${s.t0}s..${s.t1}s, ${s.bpm} BPM, ${s.meter}) — ${s.title}`)
      .join('\n');

    const actionable = selectActionableDirectives(parsedData.allDirectives || parsedData.performanceDirectives || [], 160);
    const directiveSummary = actionable.length > 0
      ? actionable
          .map(
            (d) =>
              `[Seg ${d.segIdx} b${d.approxBar} t=${d.t0}s ${d.vi >= 0 ? `vi=${d.vi} "${d.voiceName}"` : 'global'}] ${d.text}`
          )
          .join('\n')
      : '(No inline score annotations or comments found.)';

    const bankCatalogList = [...validBanks].sort().join(', ');
    const genreContext = `${companionCtx.genre} (${companionCtx.classicalGenre} × ${companionCtx.modernGenre})${companionCtx.style ? ` | Style: ${companionCtx.style}` : ''}`;

    const { output } = await generateText({
      model,
      output: Output.object({ schema: SC3_MIX_PLAN_SCHEMA }),
      system: `You are an elite SuperCollider 3 sound-design architect & mastering engineer building a bespoke 24-bit / 48 kHz real-time multi-channel SuperCollider patch (ZERO SoundFonts/SF2!).

CORE PHILOSOPHY — NEVER LAZILY FALL BACK TO STOCK SYNTHS WHEN THE SCORE DEMANDS BESPOKE SOUND DESIGN:
1. Map EVERY voice (0..${parsedData.numVoices - 1}) to a safe baseline archetype + verbatim studio WAV bank (never invent bank names, NEVER assign "harmonium" — use "free_reed" or "accordion").
2. BESPOKE VOICE SYNTHDEFS (\`customVoiceSpecs\`, up to 6 per movement):
   - Keep pure traditional acoustic instruments (orchestral strings, brass, choir, marimba, kit drums) on clean 48 kHz studio WAV banks UNLESS the score calls for an extended/hybrid transformation (e.g., cello melting into warped tape, contact-miked steel/I-beams, Partch glass carboys, hyperpop metallic chrome leads, glitching granular synths, stochastic noise/feedback masses, screaming formant shredders).
   - For ANY voice whose sonic identity transcends the 15 stock archetypes (or hybrid sample+DSP morphs), emit a \`customVoiceSpecs\` entry! Set \`usesSampleBank\` to a verbatim studio WAV bank if it should morph real recorded audio through custom DSP, or \`null\` for pure core-UGen synthesis.
   - ELEVENLABS API CALLS ARE ALWAYS DRY; SC3 HANDLES ALL POST-PRODUCTION FX:
     * NEVER override lyrical solo vocal voices (\`LYRICS\`) with a \`customVoiceSpecs\` SynthDef — ElevenLabs synthesizes the vocal stem.
     * In \`elevenLabsVocalPrompt\` (\`globalStyles\`, \`negativeGlobalStyles\`, \`sectionStyles\`), ALWAYS ask ElevenLabs for a raw, dry, unaccompanied studio vocal performance (never ask ElevenLabs to bake reverb, delay, or FX into the API audio!) while specifying the exact vocal performance/delivery the score requires (e.g., raw harsh screaming, guttural shrieks, intimate whisper, operatic soprano, etc.).
     * THEN, once SC3 receives that clean dry vocal stem back onto its voice bus, SC3 CAN AND SHOULD process it with \`customFxChains\` (overdrive/distortion, formant/chrome warping, dub delay throws, megaphone/bandpass, spatialization, sidechain, etc.) whenever the score or proper production calls for it!
3. BESPOKE INSERT FX & SIDECHAIN CHAINS (\`customFxChains\`, up to 8 per movement — ANY VOICE INCLUDING VOCALS, OR MASTER):
   - Read EVERY extracted inline score directive (\`% ...\` and \`"^..."\`) AND Section 6 Audio Processing note below!
   - Turn real sonic instructions from the score (tape sag/wow/flutter, bitcrush/sample-rate reduction, wavefolding/overdrive, dub delay throws, ring-modulation, spectral pitch-shift clouds, resonant filtering, cross-voice sidechain ducking where one voice ducks others via \`sidechainVi\`, stereo width/orbit sweeps) into concrete \`customFxChains\`!
   - When an FX chain only engages during specific bars/sections, set \`defaultAmt: 0.0\` and animate \`amt\`, \`paramA\`, \`paramB\` with bar-locked \`automationRamps\`.
   - Every FX chain MUST cite the real score directive(s) or Section 6 line(s) in \`scoreQuotes\`.
4. BAR-LOCKED SMOOTH AUTOMATION (\`automationRamps\`):
   - Schedule smooth ramps (\`startVal !== endVal\`) and exact bar hits for your \`customFxChains\`, \`customVoiceSpecs\` macros (\`macroA\`/\`macroB\`), strip controls (\`hpf\`, \`lpf\`, \`trim\`, \`pan\`, \`fxSend\`, \`dynEq\`), and global controls (\`fxAmt\`, \`fxDecay\`, \`glueAmt\`, \`mbSubDepth\`, \`hardGate\`).
5. MIX DISCIPLINE (NON-NEGOTIABLE — PREVENT SUB-BASS DROWNING VOCALS & DRUMS):
   - Keep drums & sub-bass panned dead center (\`pan=0.0\`) and sub-bass \`fxSend <= 0.06\`.
   - Sub-bass voices (\`isSub\`, 808, Reese, Marimba Eroica sub): keep \`trim <= 0.85\` (typically \`0.68-0.82\`) — NEVER assign \`trim >= 0.95\` to a sub-bass voice!
   - Lead vocals (ElevenLabs sung/spoken/MC/crowd voices) and main kit drums (kick/snare/clap): keep prominent foreground \`trim\` (\`1.15-1.35\`).
   - Sharp resonant bells, glass carboys, cloud-chamber bowls, and piercing sirens: keep \`trim <= 0.72\` so they never mask vocals or snare/clap transients.
   - When the score/Section 6 asks for BBCut2-style vocal chopping, stutter slicing, or glitching on a vocal voice, author a dedicated \`customFxChains\` rhythmic stutter/chopper insert on that vocal bus (and/or use mode \`\\bbcut\`)!
   - Do NOT invent un-scored master mud/compression; keep \`glueAmt <= 0.18\` unless the score/style calls for heavy bus glue.`,
      prompt: `Piece: "${parsedData.title}"
Genre: ${genreContext}
Duration: ${parsedData.durationSec}s | Bars: ${parsedData.totalBars} | Base BPM: ${parsedData.baseBpm} | Base Meter: ${parsedData.baseMeter}
Vocals detected: ${JSON.stringify(parsedData.vocals)}

Compiled abc2midi-llm Voices:
${voiceSummary}

Segments / Exact Bar & BPM Map:
${segSummary || 'Single continuous movement'}

Extracted Inline Score Directives & Comments (${(parsedData.allDirectives || []).length} total, showing ${actionable.length} highest-signal):
${directiveSummary}

Available Central Studio WAV Banks (verbatim names from CATALOG.json):
${bankCatalogList || '(catalog unavailable — keep baseline banks)'}
${reusableDefs.length ? `\nReusable Studio SynthDef Vault: ${reusableDefs.join(', ')}\n` : ''}
THIS Piece's Companion Section 6 Audio Processing Suggestions:
${companionCtx.section6Text || '(None provided — honor the inline score directives above and keep clean studio balance.)'}${revisionDirective ? `\n\n## ⚠️ ORCHESTRATOR AUDIO-CRITIC REVISION DIRECTIVE (MANDATORY — BASED ON REAL HEARD AUDIO)\nA prior SC3 render of this movement was listened to and reviewed by the Orchestrator. You MUST specifically address this revision directive in your voice trims/banks, bespoke SynthDefs, FX chains, and automation ramps:\n${revisionDirective}${Array.isArray(preserveHighlights) && preserveHighlights.length > 0 ? `\n\nWORKING MOMENTS TO PRESERVE (DO NOT BREAK THESE):\n${preserveHighlights.map((h) => `- ${h}`).join('\n')}` : ''}` : ''}`,
    });

    // Merge validated voice overrides onto baseline
    const mergedVoices = baseline.voices.map((bv) => {
      const ov = output.voices.find((x) => x.vi === bv.vi);
      if (!ov) return { ...bv };
      const safeBank =
        ov.bank && (validBanks.size === 0 || validBanks.has(ov.bank))
          ? ov.bank
          : bv.bank;
      const resolvedIsSub =
        ov.archetype === 'subBass' ||
        bv.isSub ||
        /\b(sub\b|sub808|808|reese|sub[\s_-]?bass)/i.test(`${bv.id} ${bv.name}`);
      const isVoc = bv.hasLyrics || /\b(vocal|vox|voice|voix|mc\b|singer|narrat|gang|choir|chorus|scream)/i.test(`${bv.id} ${bv.name}`);
      const isBell = /\b(bowl|bell|glass|carboy|chime|glock)/i.test(`${bv.id} ${bv.name}`);
      const safeTrim = resolvedIsSub
        ? Math.min(ov.trim, 0.85)
        : bv.archetype === 'drums'
          ? Math.max(ov.trim, 1.05)
          : isVoc
            ? Math.max(ov.trim, 1.15)
            : isBell
              ? Math.min(ov.trim, 0.78)
              : ov.trim;
      return {
        ...bv,
        archetype: bv.archetype === 'drums' ? 'drums' : ov.archetype,
        bank: bv.archetype === 'drums' ? bv.bank : safeBank,
        trim: Number(safeTrim.toFixed(3)),
        pan: resolvedIsSub || bv.archetype === 'drums' ? 0.0 : ov.pan,
        fxSend: resolvedIsSub ? Math.min(0.06, ov.fxSend) : ov.fxSend,
        hpf: ov.hpf,
        dynEqFreq: ov.dynEqFreq ?? bv.dynEqFreq,
        isSub: resolvedIsSub,
      };
    });

    // Author, sclang-compile, and offline scsynth -N prove bespoke Voice SynthDefs & FX Chains!
    const customVoiceDefs = [];
    const customFxDefs = [];
    const verifiedFxChains = [];
    const usedDefNames = new Set();

    if (designBespoke) {
      // 1. Bespoke Voice SynthDefs
      const validVoiceSpecs = (output.customVoiceSpecs || []).filter((sp) => {
        const v = mergedVoices[sp.vi];
        if (!v || v.archetype === 'drums') return false;
        // NEVER override lyrical voices that ElevenLabs (or studio choir) owns!
        if (v.hasLyrics && parsedData.vocals?.hasLyrics) {
          return false;
        }
        return true;
      });

      if (validVoiceSpecs.length > 0) {
        console.log(`  🔬 Authoring & NRT-proving ${validVoiceSpecs.length} bespoke voice SynthDef(s)...`);
        const voiceResults = await runPool(validVoiceSpecs, 3, async (sp) => {
          const v = mergedVoices[sp.vi];
          const safeBank =
            sp.usesSampleBank && (validBanks.size === 0 || validBanks.has(sp.usesSampleBank))
              ? sp.usesSampleBank
              : null;
          let defName = sanitizeSym(sp.defName, 'mcCustom_');
          if (usedDefNames.has(defName)) defName = `${defName}_v${sp.vi}`;
          usedDefNames.add(defName);

          let designed = await designCustomSynthDef({
            defName,
            voiceName: v.name,
            voiceRole: `vi=${v.vi} (abcV=${v.abcV}, MIDI ${v.minMidi}..${v.maxMidi})`,
            prompt: sp.designBrief,
            genreContext,
            usesSampleBank: safeBank,
            macroADesc: sp.macroADesc,
            macroBDesc: sp.macroBDesc,
          });

          if (!designed?.verified) {
            console.warn(`  ⚠️ [Bespoke Voice] ${defName} failed compile (${designed?.error || 'unknown'}) — keeping ${v.archetype}`);
            return null;
          }

          let proof = { ok: true, skipped: true };
          if (proveNrt) {
            proof = await proveCustomVoiceSynthDef({
              defName: designed.defName,
              scdCode: designed.scdCode,
              usesSampleBank: Boolean(safeBank),
            });
            if (!proof.ok) {
              // One targeted repair attempt using exact scsynth -N measurement feedback!
              const repaired = await designCustomSynthDef({
                defName,
                voiceName: v.name,
                voiceRole: `vi=${v.vi} (abcV=${v.abcV})`,
                prompt: `${sp.designBrief}\n\nOFFLINE AUDIO PROOF FAILED: ${proof.reason}. Fix gain staging/envelope/UGen wiring so a 0.9s note produces healthy finite stereo audio (-24 to -4 dBFS peak, 0 NaNs).`,
                genreContext,
                usesSampleBank: safeBank,
                macroADesc: sp.macroADesc,
                macroBDesc: sp.macroBDesc,
              });
              if (repaired?.verified) {
                const proof2 = await proveCustomVoiceSynthDef({
                  defName: repaired.defName,
                  scdCode: repaired.scdCode,
                  usesSampleBank: Boolean(safeBank),
                });
                if (proof2.ok) {
                  designed = repaired;
                  proof = proof2;
                } else {
                  console.warn(`  ⚠️ [Bespoke Voice] ${defName} failed NRT audio proof (${proof2.reason}) — keeping ${v.archetype}`);
                  return null;
                }
              } else {
                console.warn(`  ⚠️ [Bespoke Voice] ${defName} repair failed (${repaired?.error || proof.reason}) — keeping ${v.archetype}`);
                return null;
              }
            }
          }

          return { spec: sp, designed, safeBank, proof };
        });

        for (const r of voiceResults) {
          if (!r) continue;
          const { spec, designed, safeBank, proof } = r;
          const v = mergedVoices[spec.vi];
          v.customDef = designed.defName;
          v.customUsesBank = safeBank;
          v.defaultMacroA = spec.defaultMacroA;
          v.defaultMacroB = spec.defaultMacroB;
          if (safeBank && !v.bank) v.bank = safeBank;
          customVoiceDefs.push({
            vi: spec.vi,
            voiceName: v.name,
            defName: designed.defName,
            usesSampleBank: safeBank,
            description: designed.description,
            tags: designed.tags || [],
            macroADesc: spec.macroADesc,
            macroBDesc: spec.macroBDesc,
            defaultMacroA: spec.defaultMacroA,
            defaultMacroB: spec.defaultMacroB,
            scdCode: designed.scdCode,
            proof,
          });
          console.log(
            `     ✨ Voice vi=${spec.vi} (${v.name}) → \\${designed.defName}${safeBank ? ` [hybrid:${safeBank}]` : ''} (${proof.skipped ? 'sclang OK' : `NRT peak=${proof.peakDb} dBFS, rms=${proof.rmsDb} dBFS`})`
          );
        }
      }

      // 2. Bespoke Insert FX & Sidechain SynthDefs (any voice including dry ElevenLabs vocal stems, or master bus -1)
      const validFxSpecs = (output.customFxChains || []).filter((fx) => {
        const cleanTargets = (fx.targetVis || []).filter((t) => t === -1 || (t >= 0 && t < mergedVoices.length));
        return cleanTargets.length > 0;
      });

      if (validFxSpecs.length > 0) {
        console.log(`  🔬 Authoring & NRT-proving ${validFxSpecs.length} bespoke FX/sidechain SynthDef(s)...`);
        const fxResults = await runPool(validFxSpecs, 3, async (fx) => {
          const cleanTargets = [...new Set(fx.targetVis.filter((t) => t === -1 || (t >= 0 && t < mergedVoices.length)))];
          const sidechainVi =
            fx.sidechainVi === -2 || (typeof fx.sidechainVi === 'number' && fx.sidechainVi >= 0 && fx.sidechainVi < mergedVoices.length)
              ? fx.sidechainVi
              : null;
          let defName = sanitizeSym(fx.defName, 'mcFx_');
          if (usedDefNames.has(defName)) defName = `${defName}_${fx.id}`;
          usedDefNames.add(defName);

          const targetDesc = cleanTargets
            .map((t) => (t === -1 ? 'Master mainSumBus (full mix)' : `vi=${t} "${mergedVoices[t].name}"`))
            .join(', ');
          const sidechainDesc =
            sidechainVi === -2
              ? 'Kick drum sidechain trigger bus (kickScBus)'
              : sidechainVi !== null
                ? `Voice vi=${sidechainVi} "${mergedVoices[sidechainVi].name}" stereo audio bus`
                : '';

          let designed = await designCustomFxSynthDef({
            fxId: fx.id,
            defName,
            targetDesc,
            sidechainDesc,
            prompt: fx.designBrief,
            paramADesc: fx.paramADesc,
            paramBDesc: fx.paramBDesc,
            genreContext,
            scoreQuotes: fx.scoreQuotes || [],
          });

          if (!designed?.verified) {
            console.warn(`  ⚠️ [Bespoke FX] ${defName} failed compile (${designed?.error || 'unknown'}) — skipped`);
            return null;
          }

          let proof = { ok: true, skipped: true, diffDb: null };
          if (proveNrt) {
            // Test with active parameter settings (or 0.75 if default is 0)
            const testA = fx.defaultParamA > 0.15 ? fx.defaultParamA : 0.75;
            const testB = fx.defaultParamB > 0.15 ? fx.defaultParamB : 0.75;
            proof = await proveCustomFxSynthDef({
              defName: designed.defName,
              scdCode: designed.scdCode,
              testParamA: testA,
              testParamB: testB,
              minDiffDb: 0.5,
            });
            if (!proof.ok) {
              const repaired = await designCustomFxSynthDef({
                fxId: fx.id,
                defName,
                targetDesc,
                sidechainDesc,
                prompt: `${fx.designBrief}\n\nOFFLINE A/B AUDIO PROOF FAILED: ${proof.reason}. Make the wet path unmistakably audible when amtBus=1.0 (>= 2 dB spectral/dynamic transformation vs dry) with zero NaN/clipping.`,
                paramADesc: fx.paramADesc,
                paramBDesc: fx.paramBDesc,
                genreContext,
                scoreQuotes: fx.scoreQuotes || [],
              });
              if (repaired?.verified) {
                const proof2 = await proveCustomFxSynthDef({
                  defName: repaired.defName,
                  scdCode: repaired.scdCode,
                  testParamA: testA,
                  testParamB: testB,
                  minDiffDb: 0.5,
                });
                if (proof2.ok) {
                  designed = repaired;
                  proof = proof2;
                } else {
                  console.warn(`  ⚠️ [Bespoke FX] ${defName} failed NRT A/B proof (${proof2.reason}) — dropped`);
                  return null;
                }
              } else {
                console.warn(`  ⚠️ [Bespoke FX] ${defName} repair failed (${repaired?.error || proof.reason}) — dropped`);
                return null;
              }
            }
          }

          return {
            fx: {
              ...fx,
              id: sanitizeSym(fx.id, 'fx_'),
              defName: designed.defName,
              targetVis: cleanTargets,
              sidechainVi,
              description: designed.description,
              tags: designed.tags || [],
              proof,
            },
            designed,
          };
        });

        for (const r of fxResults) {
          if (!r) continue;
          verifiedFxChains.push(r.fx);
          customFxDefs.push({
            id: r.fx.id,
            defName: r.designed.defName,
            description: r.designed.description,
            tags: r.designed.tags || [],
            scdCode: r.designed.scdCode,
            proof: r.fx.proof,
          });
          console.log(
            `     🎛️  FX "${r.fx.id}" (\\${r.designed.defName}) → targets=[${r.fx.targetVis.join(',')}]${r.fx.sidechainVi !== null ? ` sc=${r.fx.sidechainVi}` : ''} (${r.fx.proof.skipped ? 'sclang OK' : `NRT Δ=${r.fx.proof.diffDb} dB`})`
          );
        }
      }
    }

    // Translate bar-locked cues & smooth automationRamps into exact wall-clock seconds via compiled MIDI barTimes
    const byBar = new Map((parsedData.barTimes || []).map((bt) => [bt.bar, bt]));
    const lastBar = parsedData.barTimes?.[parsedData.barTimes.length - 1] || { bar: 1, t0: 0, t1: parsedData.durationSec || 1 };
    const resolveBar = (b) => byBar.get(b) || (b <= 1 ? parsedData.barTimes?.[0] : lastBar);

    const agentCues = [];
    for (const c of output.cues || []) {
      if (c.vi >= parsedData.numVoices) continue;
      const startBt = resolveBar(c.barStart);
      const endBt = resolveBar(c.barEnd) || startBt;
      if (!startBt || !endBt) continue;
      const vObj = c.vi >= 0 ? mergedVoices[c.vi] : null;
      const resetValue =
        c.action === 'hpf'
          ? vObj?.hpf ?? 60
          : c.action === 'lpf'
            ? 18500
            : c.action === 'dynEq'
              ? 0.0
              : c.action === 'trim'
                ? vObj?.trim ?? 1.0
                : c.action === 'sirenSoften'
                  ? 0.0
                  : 1.0;
      agentCues.push({
        t0: Number(Math.max(0, startBt.t0 - 0.04).toFixed(3)),
        t1: Number((endBt.t1 + 0.02).toFixed(3)),
        vi: c.vi,
        action: c.action,
        value: c.value,
        resetValue,
        reason: c.reason,
      });
    }

    const validFxIdSet = new Set(verifiedFxChains.map((x) => x.id));
    const customVoiceViSet = new Set(customVoiceDefs.map((x) => x.vi));
    const automationRamps = [];
    for (const r of output.automationRamps || []) {
      const startBt = resolveBar(r.barStart);
      const endBt = resolveBar(r.barEnd) || startBt;
      if (!startBt || !endBt) continue;
      const t0 = Number(Math.max(0, startBt.t0 - 0.02).toFixed(3));
      const t1 = Number(Math.max(t0 + 0.05, endBt.t1).toFixed(3));

      if (r.targetKind === 'fx') {
        const cleanId = sanitizeSym(r.targetId, 'fx_');
        if (!validFxIdSet.has(cleanId)) continue;
        if (!['amt', 'paramA', 'paramB'].includes(r.param)) continue;
        automationRamps.push({ ...r, targetId: cleanId, t0, t1 });
      } else if (r.targetKind === 'voiceMacro') {
        const vi = parseInt(r.targetId, 10);
        if (!Number.isInteger(vi) || !customVoiceViSet.has(vi)) continue;
        if (!['macroA', 'macroB'].includes(r.param)) continue;
        automationRamps.push({ ...r, vi, targetId: String(vi), t0, t1 });
      } else if (r.targetKind === 'strip') {
        const vi = parseInt(r.targetId, 10);
        if (!Number.isInteger(vi) || vi < 0 || vi >= mergedVoices.length) continue;
        if (!['hpf', 'lpf', 'trim', 'pan', 'fxSend', 'dynEq', 'detune'].includes(r.param)) continue;
        automationRamps.push({ ...r, vi, targetId: String(vi), t0, t1 });
      } else if (r.targetKind === 'global') {
        if (!['fxAmt', 'fxDecay', 'glueAmt', 'mbSubDepth', 'hardGate'].includes(r.param)) continue;
        automationRamps.push({ ...r, targetId: 'global', t0, t1 });
      }
    }

    let finalTimeCues = agentCues.length > 0 ? agentCues : baseline.timeCues;
    let finalRamps = automationRamps;
    let conductorSummary = null;
    const switchedBanks = [];

    if (runConductor && (parsedData.allDirectives || []).length > 0) {
      try {
        const cond = await conductScoreDirectivesWithAgent({
          parsedData,
          companionCtx,
          voices: mergedVoices,
          customVoiceDefs,
          customFxChains: verifiedFxChains,
          validBanks,
        });
        const merged = mergeConductorIntoMixPlan({
          existingCues: finalTimeCues,
          existingRamps: finalRamps,
          conductorCues: cond.timeCues,
          conductorRamps: cond.automationRamps,
        });
        finalTimeCues = merged.timeCues;
        finalRamps = merged.automationRamps;
        switchedBanks.push(...(cond.switchedBanks || []));
        conductorSummary = {
          directivesRead: cond.directivesRead,
          cuesAdded: cond.timeCues.length,
          rampsAdded: cond.automationRamps.length,
          ignoredEditorialCount: cond.ignoredEditorialCount,
          switchedBanks: cond.switchedBanks,
          summaries: cond.summaries,
        };
        console.log(
          `     🎼 Conductor: realized ${cond.timeCues.length} cue(s) + ${cond.automationRamps.length} ramp(s) from ${cond.directivesRead} score directive(s) (ignored ${cond.ignoredEditorialCount} editorial label(s)${cond.switchedBanks.length ? `; switched banks: ${cond.switchedBanks.join(', ')}` : ''})`
        );
      } catch (condErr) {
        console.warn(`  ⚠️ [Conductor] Non-fatal error (${condErr.message}) — keeping Mix Architect plan.`);
      }
    }

    const bankSet = new Set();
    for (const v of mergedVoices) {
      if (v.bank) bankSet.add(v.bank);
      if (v.customUsesBank) bankSet.add(v.customUsesBank);
      for (const ab of v.altBanks || []) {
        if (ab) bankSet.add(ab);
      }
    }
    for (const sb of switchedBanks) {
      if (sb && sb !== 'harmonium') bankSet.add(sb);
    }
    const neededBanks = [...bankSet].filter((b) => validBanks.size === 0 || validBanks.has(b));

    return {
      source: 'agent',
      manifestPath,
      globalProfile: {
        ...baseline.globalProfile,
        fxStyle: output.fxStyle,
        masterAmp: output.masterAmp,
        mbSubDepth: output.mbSubDepth,
        kickDuck: output.kickDuck,
        subDuck: output.subDuck,
        glueAmt: output.glueAmt,
        fxAmt: output.fxAmt,
        fxDecay: output.fxDecay,
      },
      voices: mergedVoices,
      customVoiceDefs,
      customFxDefs,
      customFxChains: verifiedFxChains,
      automationRamps: finalRamps,
      timeCues: finalTimeCues,
      neededBanks,
      conductorSummary,
      elevenLabsVocalPrompt: output.elevenLabsVocalPrompt || null,
      vocalStrategy: output.vocalStrategy,
      section6Summary: output.mixNotes,
    };
  } catch (err) {
    console.warn(`  ⚠️ SC3 mix agent unavailable (${err.message}); using deterministic studio mix plan.`);
    return baseline;
  }
}
