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
import { formatAssetLoudnessTelemetryForPrompt } from '../../sc3/wav-loudness-calibration.js';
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

const DRUM_BANK_OVERRIDE_SCHEMA = z.object({
  midi: z.number().int().min(27).max(87).describe('GM MIDI drum note number (e.g. 36=kick, 38=snare, 39=clap, 37=rim, 42=closed hat, 46=open hat)'),
  bank: z.string().describe('Verbatim studio WAV bank name from CATALOG.json (NEVER harmonium)'),
});

const VOICE_OVERRIDE_SCHEMA = z.object({
  vi: z.number().int().min(0).describe('0-based voice index from the compiled MIDI voice inventory'),
  archetype: z.enum(ARCHETYPES).describe('Fallback SC3 core-UGen archetype (used unless overridden by a customVoiceSpec)'),
  bank: z.string().nullable().describe('Primary bank name verbatim from CATALOG.json (or null for pure synth archetypes)'),
  drumBankMap: z.array(DRUM_BANK_OVERRIDE_SCHEMA).optional().describe('Optional per-GM-note studio WAV bank picks for a drum voice when using clean WAV playback instead of a bespoke drum SynthDef'),
  trim: z.number().min(0.0).max(3.0).describe('Channel strip gain trim'),
  pan: z.number().min(-1.0).max(1.0).describe('Stereo pan (-1.0 left .. +1.0 right)'),
  fxSend: z.number().min(0.0).max(1.2).describe('Global FX send amount (0.0 for dry / custom-FX-only)'),
  hpf: z.number().min(20).max(4000).describe('Baseline high-pass filter Hz'),
  dynEqFreq: z.number().min(800).max(10000).optional().describe('Center frequency Hz for envelope-following Dynamic EQ'),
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
  masterAmp: z.number().min(0.25).max(1.2).describe('Clean linear master headroom gain (external mastering is handled by Crestiable; aim for natural un-limited peaks around -6 to -3 dBFS)'),
  mbSubDepth: z.number().min(0.0).max(1.0).describe('Unused on linear master bus (set 0.0 — external mastering handled by Crestiable)'),
  kickDuck: z.number().min(0.0).max(0.8).describe('Unused on linear master bus (set 0.0 — use subDuck on sub voice strip or bespoke sidechain FX instead)'),
  subDuck: z.number().min(0.0).max(0.9).describe('Optional kick-to-sub voice strip sidechain depth'),
  glueAmt: z.number().min(0.0).max(0.6).describe('Unused on linear master bus (set 0.0 — external mastering handled by Crestiable)'),
  fxAmt: z.number().min(0.0).max(1.2).describe('Global FX return level (set 0.0 if handling all space via bespoke customFxChains)'),
  fxDecay: z.number().min(0.2).max(0.95).describe('Global FX reverb room/decay'),
  voices: z.array(VOICE_OVERRIDE_SCHEMA),
  customVoiceSpecs: z
    .array(CUSTOM_VOICE_SPEC_SCHEMA)
    .max(16)
    .describe('Bespoke core-UGen voice SynthDefs (pure synthesis or hybrid sample+DSP) for ANY non-ElevenLabs voice — INCLUDING DRUMS, sub-bass, synths, and hybrid acoustic instruments'),
  customFxChains: z
    .array(CUSTOM_FX_CHAIN_SCHEMA)
    .max(16)
    .describe('Bespoke persistent insert FX / cross-voice sidechain SynthDefs for any voice (including post-ElevenLabs vocal processing & drum buses!) or scored creative master FX (NEVER mastering limiters!)'),
  automationRamps: z
    .array(AUTOMATION_RAMP_SCHEMA)
    .max(160)
    .describe('Bar-locked smooth control ramps and cues animating customFxChains, voice macros, strips, and global FX across the score'),
  cues: z.array(CUE_SCHEMA).describe('Legacy bar-locked basic EQ/gate cues (supplemented by automationRamps)'),
  elevenLabsVocalPrompt: ELEVENLABS_VOCAL_PROMPT_SCHEMA.nullable().describe('When lyrics/vocalSections are present, author the exact ElevenLabs /v1/music style prompt directly from the score and brief (null if no lyrics)'),
  vocalStrategy: z.string().describe('Brief note on vocal handling (ElevenLabs stems always played \\dry if lyrics present, with SC3 customFxChains handling dub/reverb/FX)'),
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
  previousMixPlan = null,
  assetLoudnessProfile = null,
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
          `vi=${v.vi} | id=${v.id} | abcV=${v.abcV} | name="${v.name}" | ch=${v.channel} | prog=${v.program ?? 'drum'} | notes=${v.events} | midi=${v.minMidi}..${v.maxMidi} (avg ${v.avgMidi}) | ccs=${v.ccs} | pbs=${v.pbs} | micro=${v.microtonalNotes || 0}${v.hasLyrics ? ' | ELEVENLABS_VOCAL_STEM (LYRICS)' : ''}`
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

    const allBankList = [...validBanks].sort();
    const formatBankWithRange = (b) => {
      const info = catalog?.banks?.[b];
      if (info && Number.isFinite(info.min_midi) && Number.isFinite(info.max_midi) && info.max_midi > info.min_midi) {
        return `${b} [MIDI ${Math.round(info.min_midi)}..${Math.round(info.max_midi)}]`;
      }
      return b;
    };
    const bankCatalogList = allBankList.map(formatBankWithRange).join(', ');
    const drumPercBankList = allBankList
      .filter((b) => /(kick|snare|clap|rim|hh_|hat|tom|cymb|ride|crash|china|timbale|perc|taiko|gong|woodblock|clave|cowbell|shaker|vibraslap|tri_|anvil|brake|slit|slapstick)/i.test(b))
      .join(', ');
    const genreContext = `${companionCtx.genre} (${companionCtx.classicalGenre} × ${companionCtx.modernGenre})${companionCtx.style ? ` | Style: ${companionCtx.style}` : ''}`;
    const hasVocals = Boolean(parsedData.vocals?.hasLyrics || assetLoudnessProfile?.totalEventsMeasured > 0);
    const assetTelemetryBlock = hasVocals
      ? `\n\n${formatAssetLoudnessTelemetryForPrompt(assetLoudnessProfile, parsedData.voices)}\n`
      : '';

    const { output } = await generateText({
      model,
      output: Output.object({ schema: SC3_MIX_PLAN_SCHEMA }),
      system: `You are an elite SuperCollider 3 sound-design architect & mix engineer building a bespoke 24-bit / 48 kHz multi-channel SuperCollider patch (ZERO SoundFonts/SF2!).

YOU OWN THE CREATIVE SOUND DESIGN AND MIX FOR THIS PIECE — DO NOT RELY ON CANNED TEMPLATES:
1. Map EVERY voice (0..${parsedData.numVoices - 1}) to a baseline archetype + verbatim studio WAV bank (output ONLY the bare bank name before any \`[MIDI ...]\` tag; never invent bank names; NEVER assign "harmonium" — use "free_reed" or "accordion"), and freely set your own musical \`trim\`, \`pan\`, \`fxSend\`, and \`hpf\` values. Match pitched sample banks whose \`[MIDI min..max]\` range covers the voice's note range so acoustic/vocal samples are not pitch-shifted more than an octave into chipmunk or sluggish territory (e.g. use \`choir_female\` / \`choir_satb\` for soprano-range MIDI 64+ vocal lines rather than \`solo_vocal\` which tops out at MIDI 58!).
2. BESPOKE VOICE SYNTHDEFS (\`customVoiceSpecs\`, up to 16 per movement — ALL NON-ELEVENLABS VOICES UNLOCKED, INCLUDING DRUMS!):
   - You have COMPLETE creative freedom to author bespoke SynthDefs for drums, sub-bass, synths, percussion, and extended/hybrid acoustic instruments!
   - DRUM VOICES ARE FULLY UNLOCKED: Do NOT settle for a generic kit when the genre/score calls for a distinctive drum sound! You may EITHER:
     (a) emit a \`customVoiceSpecs\` entry on the drum voice to synthesize or hybrid-sculpt a bespoke piece-specific drum kit dispatched by GM \`midinote\` (35/36 kick, 38/40 snare, 39 clap, 37 rim, 42/44/46 hats, 41..50 toms, cymbals) with \`kickScOut\` sidechain output, OR
     (b) provide a custom \`drumBankMap\` on the drum voice mapping GM notes to your chosen verbatim 48 kHz studio WAV banks from \`CATALOG.json\` (note: avoid quiet/thin banks like \`rust_snare\`, \`perc_snare_orch\`, \`hh_cl_vcsl\`, \`perc_bdrum\` unless deliberately desired) and pair it with a bespoke drum-bus \`customFxChains\` processor!
   - Keep pure traditional acoustic instruments (orchestral strings, brass, choir, marimba, trumpet) on clean 48 kHz studio WAV banks when natural acoustic realism serves the piece, OR morph them via hybrid \`usesSampleBank\` + custom DSP / \`customFxChains\` whenever the score or production calls for transformation (e.g., Harmon-muted dub trumpet into tape delay, cello melting into warped tape, contact-miked metal, hyperpop chrome leads, glitching granular synths).
   - ELEVENLABS API CALLS ARE ALWAYS DRY; SC3 HANDLES ALL POST-PRODUCTION FX:
     * NEVER override lyrical vocal voices (\`LYRICS\`) with a \`customVoiceSpecs\` SynthDef — ElevenLabs synthesizes the vocal stem.
     * In \`elevenLabsVocalPrompt\` (\`globalStyles\`, \`negativeGlobalStyles\`, \`sectionStyles\`), ALWAYS ask ElevenLabs for a raw, dry, unaccompanied studio vocal performance (never ask ElevenLabs to bake reverb, delay, or FX into the API audio, and never include copyrighted artist names!) while specifying the EXACT vocal delivery, dialect, accent, and timbre the score/genre requires (e.g., South London Jamaican patois slang dub toasting/singing, raw harsh screaming, intimate dub-noir whisper, operatic soprano, etc.).
     * THEN, once SC3 receives that clean dry vocal stem back onto its voice bus, author \`customFxChains\` on the vocal bus (dub tape echo throws, spring reverb, filtering, overdrive, spatialization, BBCut2 chopping, etc.) whenever the score or genre calls for it!
3. BESPOKE INSERT FX & SIDECHAIN CHAINS (\`customFxChains\`, up to 16 per movement — ANY VOICE INCLUDING VOCALS & DRUMS):
   - Read EVERY extracted inline score directive (\`% ...\` and \`"^..."\`) AND Section 6 Audio Processing note below!
   - Turn real sonic instructions from the score and production style (dub tape echo throws, spring tanks, tape sag/wow/flutter, bitcrush, wavefolding/overdrive, ring-mod, spectral pitch-shift clouds, resonant filtering, cross-voice sidechain ducking via \`sidechainVi\`, stereo width/orbit sweeps) into concrete \`customFxChains\`!
   - When an FX chain only engages during specific bars/sections, set \`defaultAmt: 0.0\` and animate \`amt\`, \`paramA\`, \`paramB\` with bar-locked \`automationRamps\`.
   - Every FX chain MUST cite the real score directive(s), Section 6 line(s), or genre production rationale in \`scoreQuotes\`.
4. BAR-LOCKED SMOOTH AUTOMATION (\`automationRamps\`):
   - Schedule smooth ramps (\`startVal !== endVal\`) and exact bar hits for your \`customFxChains\`, \`customVoiceSpecs\` macros (\`macroA\`/\`macroB\`), strip controls (\`hpf\`, \`lpf\`, \`trim\`, \`pan\`, \`fxSend\`, \`dynEq\`, \`detune\`), and global controls (\`fxAmt\`, \`fxDecay\`, \`hardGate\`).
5. ZERO IN-PATCH MASTERING & BASIC MIX GUIDANCE (CRESTIABLE HANDLES MASTERING EXTERNALLY):
   - Audio is captured in 24-bit / 48 kHz WAV with healthy unclipped headroom and mastered/limited externally after capture by Crestiable.
   - NEVER design mastering limiters, brickwall peak guards, master-bus glue compressors, or multiband sub-governors on \`mainSumBus\` (\`targetVis: [-1]\`)! Reserve \`targetVis: [-1]\` strictly for explicitly scored creative effects (e.g., tape pull-up/stop, dub mute drop, resonant master filter sweep).
   - Set \`mbSubDepth: 0.0\`, \`kickDuck: 0.0\`, \`glueAmt: 0.0\` (the master bus is a pure linear summer).
   - Basic mix guidance: for electronic, dub, club, dancehall, grime, breakcore, or footwork-inspired pieces with drums, make the drums and vocals prominent and forward in the mix. Use \`subDuck\` (on sub-bass voice strips) or bespoke voice-bus sidechain FX when kick-to-sub ducking is desired — never duck the master bus!`,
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

Available Central Studio WAV Banks (use ONLY the bare bank name before \`[MIDI ...]\` in JSON):
${bankCatalogList || '(catalog unavailable — keep baseline banks)'}
${drumPercBankList ? `\nAvailable Drum & Percussion Studio WAV Banks (for drumBankMap or hybrid usesSampleBank — or synthesize your own bespoke drum kit SynthDef freely!):\n${drumPercBankList}\n` : ''}${reusableDefs.length ? `\nReusable Studio SynthDef Vault: ${reusableDefs.join(', ')}\n` : ''}
THIS Piece's Companion Section 6 Audio Processing Suggestions:
${companionCtx.section6Text || '(None provided — honor the inline score directives above and keep clean studio balance.)'}${assetTelemetryBlock}${previousMixPlan && revisionDirective ? `\n\n## PREVIOUS PASS MIX PLAN (KEEP UNTOUCHED VOICES & SYNTHDEFS BY REUSING THEIR EXACT defName — ONLY MODIFY WHAT THE REVISION DIRECTIVE TARGETS):\nVoices: ${(previousMixPlan.voices || []).map((v) => `vi=${v.vi}(${v.name}): bank=${v.bank} trim=${v.trim} pan=${v.pan} fxSend=${v.fxSend}${v.customDef ? ` customDef=${v.customDef}` : ''}`).join(' | ')}\nFX Chains: ${(previousMixPlan.customFxChains || []).map((f) => `${f.id}(defName=${f.defName} targets=[${(f.targetVis || []).join(',')}] amt=${f.defaultAmt})`).join(' | ') || '(none)'}` : ''}${revisionDirective ? `\n\n## REVISION DIRECTIVE:\n${revisionDirective}${Array.isArray(preserveHighlights) && preserveHighlights.length > 0 ? `\n\nWORKING MOMENTS TO PRESERVE:\n${preserveHighlights.map((h) => `- ${h}`).join('\n')}` : ''}` : ''}`,
    });

    // Merge LLM voice plan onto baseline WITHOUT overriding the LLM's mixing/panning/trim/drum decisions!
    const mergedVoices = baseline.voices.map((bv) => {
      const ov = output.voices.find((x) => x.vi === bv.vi);
      if (!ov) return { ...bv };
      const rawBank = typeof ov.bank === 'string' ? ov.bank.replace(/\s*\[MIDI[^\]]*\]\s*$/i, '').trim() : null;
      const safeBank =
        rawBank && rawBank !== 'harmonium' && (validBanks.size === 0 || validBanks.has(rawBank))
          ? rawBank
          : bv.bank;
      let drumBankMap = null;
      if (Array.isArray(ov.drumBankMap) && ov.drumBankMap.length > 0) {
        const cleanMap = {};
        for (const entry of ov.drumBankMap) {
          const bk = sanitizeSym(entry.bank, '');
          if (bk && bk !== 'harmonium' && (validBanks.size === 0 || validBanks.has(bk))) {
            cleanMap[Math.round(entry.midi)] = bk;
          }
        }
        if (Object.keys(cleanMap).length > 0) drumBankMap = cleanMap;
      }
      return {
        ...bv,
        archetype: ov.archetype || bv.archetype,
        bank: safeBank,
        drumBankMap,
        trim: ov.trim,
        pan: ov.pan,
        fxSend: ov.fxSend,
        hpf: ov.hpf,
        dynEqFreq: ov.dynEqFreq ?? bv.dynEqFreq,
        isSub: ov.archetype === 'subBass' || bv.isSub,
      };
    });

    // Author, sclang-compile, and offline scsynth -N prove bespoke Voice SynthDefs & FX Chains!
    // On revision passes, reuse verified SynthDefs verbatim when defName is kept unchanged (no destructive full re-rolls!).
    const prevVoiceDefByName = new Map(
      (previousMixPlan?.customVoiceDefs || []).filter((d) => d?.defName && d?.scdCode).map((d) => [d.defName, d])
    );
    const prevFxDefByName = new Map(
      (previousMixPlan?.customFxDefs || []).filter((d) => d?.defName && d?.scdCode).map((d) => [d.defName, d])
    );
    const customVoiceDefs = [];
    const customFxDefs = [];
    const verifiedFxChains = [];
    const usedDefNames = new Set();

    if (designBespoke) {
      // 1. Bespoke Voice SynthDefs — ALL non-ElevenLabs voices unlocked, INCLUDING DRUMS!
      const validVoiceSpecs = (output.customVoiceSpecs || []).filter((sp) => {
        const v = mergedVoices[sp.vi];
        if (!v) return false;
        // Don't replace lyrical vocal voices that ElevenLabs audio stems own (use customFxChains on those buses instead)
        const pv = parsedData.voices?.[sp.vi];
        if ((v.hasLyrics || pv?.hasLyrics) && parsedData.vocals?.hasLyrics) {
          return false;
        }
        return true;
      });

      if (validVoiceSpecs.length > 0) {
        console.log(`  🔬 Authoring & NRT-proving ${validVoiceSpecs.length} bespoke voice SynthDef(s)...`);
        const voiceResults = await runPool(validVoiceSpecs, 3, async (sp) => {
          const v = mergedVoices[sp.vi];
          const isDrumVoice = Boolean(v.archetype === 'drums' || parsedData.voices?.[sp.vi]?.isDrum);
          const safeBank =
            sp.usesSampleBank && sp.usesSampleBank !== 'harmonium' && (validBanks.size === 0 || validBanks.has(sp.usesSampleBank))
              ? sp.usesSampleBank
              : null;
          let defName = sanitizeSym(sp.defName, 'mcCustom_');
          if (usedDefNames.has(defName)) defName = `${defName}_v${sp.vi}`;
          usedDefNames.add(defName);

          // Reuse previously verified SynthDef verbatim if revision kept the same defName on the same voice
          const prevDef = prevVoiceDefByName.get(defName);
          if (prevDef && prevDef.vi === sp.vi && !/redesign|rebuild|replace/i.test(sp.designBrief || '')) {
            return {
              spec: sp,
              designed: {
                defName: prevDef.defName,
                scdCode: prevDef.scdCode,
                description: prevDef.description,
                tags: prevDef.tags || [],
                verified: true,
              },
              safeBank: prevDef.usesSampleBank ?? safeBank,
              proof: prevDef.proof || { ok: true, skipped: true },
            };
          }

          let designed = await designCustomSynthDef({
            defName,
            voiceName: v.name,
            voiceRole: `vi=${v.vi} (abcV=${v.abcV}, ${isDrumVoice ? 'DRUM KIT ch10, ' : ''}MIDI ${v.minMidi ?? parsedData.voices?.[sp.vi]?.minMidi ?? 36}..${v.maxMidi ?? parsedData.voices?.[sp.vi]?.maxMidi ?? 84})`,
            prompt: sp.designBrief,
            genreContext,
            usesSampleBank: safeBank,
            isDrum: isDrumVoice,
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
              isDrum: isDrumVoice,
            });
            if (!proof.ok) {
              // One targeted repair attempt using exact scsynth -N measurement feedback!
              const repaired = await designCustomSynthDef({
                defName,
                voiceName: v.name,
                voiceRole: `vi=${v.vi} (abcV=${v.abcV}${isDrumVoice ? ', DRUM KIT ch10' : ''})`,
                prompt: `${sp.designBrief}\n\nOFFLINE AUDIO PROOF FAILED: ${proof.reason}. Fix gain staging/envelope/UGen wiring so test note(s) produce healthy finite stereo audio (-24 to -4 dBFS peak, 0 NaNs).`,
                genreContext,
                usesSampleBank: safeBank,
                isDrum: isDrumVoice,
                macroADesc: sp.macroADesc,
                macroBDesc: sp.macroBDesc,
              });
              if (repaired?.verified) {
                const proof2 = await proveCustomVoiceSynthDef({
                  defName: repaired.defName,
                  scdCode: repaired.scdCode,
                  usesSampleBank: Boolean(safeBank),
                  isDrum: isDrumVoice,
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

      // 2. Bespoke Insert FX & Sidechain SynthDefs (any voice including dry ElevenLabs vocal stems & drums, or scored creative master FX — NEVER mastering limiters!)
      const masterLimiterRe = /(limiter|peak_?guard|verdict_?guard|governor|master_?comp|bus_?limit|bus_?comp|brickwall)/i;
      const validFxSpecs = (output.customFxChains || []).filter((fx) => {
        const cleanTargets = (fx.targetVis || []).filter((t) => t === -1 || (t >= 0 && t < mergedVoices.length));
        if (cleanTargets.length === 0) return false;
        if (cleanTargets.includes(-1) && masterLimiterRe.test(`${fx.id || ''} ${fx.defName || ''} ${fx.designBrief || ''}`)) {
          console.log(`  🛡️ Skipping master-bus mastering/limiter FX "${fx.defName || fx.id}" (external mastering handled by Crestiable).`);
          return false;
        }
        return true;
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

          const prevFxDef = prevFxDefByName.get(defName);
          if (prevFxDef && !/redesign|rebuild|replace/i.test(fx.designBrief || '')) {
            return {
              fx: {
                ...fx,
                id: sanitizeSym(fx.id, 'fx_'),
                defName: prevFxDef.defName,
                targetVis: cleanTargets,
                sidechainVi,
                description: prevFxDef.description,
                tags: prevFxDef.tags || [],
                proof: prevFxDef.proof || { ok: true, skipped: true, diffDb: null },
              },
              designed: {
                defName: prevFxDef.defName,
                scdCode: prevFxDef.scdCode,
                description: prevFxDef.description,
                tags: prevFxDef.tags || [],
                verified: true,
              },
            };
          }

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
          catalogBanks: catalog?.banks || {},
          assetLoudnessProfile,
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
      if (v.drumBankMap) {
        for (const db of Object.values(v.drumBankMap)) {
          if (db) bankSet.add(db);
        }
      }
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
