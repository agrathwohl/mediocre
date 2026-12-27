/**
 * SuperCollider Mix & Section 6 Designer Agent (AI SDK v6).
 *
 * Replaces TiMidity/SoundFont lookup when using the SC3 realization pipeline:
 * inspects the compiled `abc2midi-llm` MIDI voice stats, central 48 kHz / 24-bit studio WAV
 * catalog (`CATALOG.json`), vocal/lyric presence, and the piece's own companion `.md`
 * Section 6 Audio Processing Suggestions to produce a strictly Zod-validated SC3 Mix & Cue Plan.
 */

import { generateText, Output } from 'ai';
import { z } from 'zod';
import { getAnthropic, getModel } from '../../utils/llm-client.js';
import {
  buildDeterministicMixPlan,
  DEFAULT_STUDIO_MANIFEST,
  loadStudioCatalog,
} from '../../sc3/voice-mapper.js';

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
  archetype: z.enum(ARCHETYPES).describe('SC3 core-UGen SynthDef archetype for this voice'),
  bank: z.string().nullable().describe('Primary bank name verbatim from CATALOG.json (or null for pure synth archetypes)'),
  trim: z.number().min(0.25).max(2.2).describe('Channel strip gain trim'),
  pan: z.number().min(-0.7).max(0.7).describe('Stereo pan (-0.7 left .. +0.7 right; keep 0.0 for drums/sub)'),
  fxSend: z.number().min(0.0).max(1.1).describe('Global FX send amount (0.04 for sub, 0.35-0.80 for acoustic/dub)'),
  hpf: z.number().min(24).max(320).describe('Baseline surgical high-pass filter Hz'),
  dynEqFreq: z.number().min(1200).max(8000).optional().describe('Center frequency Hz for envelope-following Dynamic EQ'),
});

const CUE_SCHEMA = z.object({
  vi: z.number().int().min(-1).describe('Target 0-based voice index, or -1 for global hardGate'),
  barStart: z.number().int().min(1).describe('1-based global bar number where cue starts'),
  barEnd: z.number().int().min(1).describe('1-based global bar number where cue ends (inclusive)'),
  action: z.enum(['hpf', 'lpf', 'dynEq', 'trim', 'sirenSoften', 'hardGate']),
  value: z.number().describe('Target parameter value while cue is active'),
  reason: z.string().describe('Which Section 6 Audio Processing Suggestion bullet this cue implements'),
});

const SC3_MIX_PLAN_SCHEMA = z.object({
  fxStyle: z.enum(['dub_space', 'bayreuth_hall', 'chamber_room', 'industrial_void']),
  masterAmp: z.number().min(0.45).max(0.92),
  mbSubDepth: z.number().min(0.0).max(1.0).describe('LR4 100 Hz mono sub multiband compression depth'),
  kickDuck: z.number().min(0.0).max(0.8).describe('Kick-to-sub master ducking depth'),
  subDuck: z.number().min(0.0).max(0.9).describe('Kick-to-sub voice strip sidechain depth'),
  glueAmt: z.number().min(0.0).max(0.6).describe('Master bus glue compression depth (keep <=0.20 unless Section 6 calls for glue)'),
  fxAmt: z.number().min(0.15).max(1.0).describe('Global FX return level'),
  fxDecay: z.number().min(0.4).max(0.92).describe('Global FX reverb room/decay'),
  voices: z.array(VOICE_OVERRIDE_SCHEMA),
  cues: z.array(CUE_SCHEMA).describe('Bar-locked Section 6 processing cues strictly from THIS piece markdown (empty if none)'),
  vocalStrategy: z.string().describe('Brief note on vocal handling (ElevenLabs stems if lyrics present, else free studio vocal samples or SC3 synth)'),
  mixNotes: z.string().describe('Concise explanation of the voice mapping and Section 6 realization'),
});

/**
 * Design a SuperCollider mix & Section 6 processing plan using an LLM agent,
 * validating every sample bank against `CATALOG.json` and every cue bar against the compiled MIDI bar map.
 * Gracefully falls back to `buildDeterministicMixPlan()` on any model/network error.
 *
 * @param {Object} options
 * @param {any} options.parsedData - Output of `buildSc3DataFromAbcViaFork`
 * @param {any} options.companionCtx - Output of `findCompanionContext`
 * @param {string} [options.manifestPath]
 */
export async function designSc3MixWithAgent({
  parsedData,
  companionCtx,
  manifestPath = DEFAULT_STUDIO_MANIFEST,
}) {
  const baseline = buildDeterministicMixPlan(parsedData, companionCtx, manifestPath);
  const catalog = loadStudioCatalog(manifestPath);
  const validBanks = new Set(Object.keys(catalog?.banks || {}).filter((b) => b !== 'harmonium'));

  try {
    const anthropic = getAnthropic();
    const model = anthropic(getModel('claude-opus-5-5'), { cacheControl: { type: 'ephemeral' } });

    const voiceSummary = parsedData.voices
      .map(
        (v) =>
          `vi=${v.vi} | id=${v.id} | abcV=${v.abcV} | name="${v.name}" | ch=${v.channel} | prog=${v.program ?? 'drum'} | notes=${v.events} | midi=${v.minMidi}..${v.maxMidi} (avg ${v.avgMidi}) | ccs=${v.ccs} | pbs=${v.pbs}${v.hasLyrics ? ' | LYRICS' : ''}`
      )
      .join('\n');

    const segSummary = (parsedData.segments || [])
      .slice(0, 30)
      .map((s) => `Seg ${s.seg}: bars ${s.barStart}-${s.barEnd} (${s.t0}s..${s.t1}s, ${s.bpm} BPM, ${s.meter}) — ${s.title}`)
      .join('\n');

    const bankCatalogList = [...validBanks].sort().join(', ');

    const { output } = await generateText({
      model,
      output: Output.object({ schema: SC3_MIX_PLAN_SCHEMA }),
      system: `You are a mastering and SuperCollider sound-design engineer preparing a 24-bit / 48 kHz real-time multi-channel SuperCollider patch (ZERO SoundFonts/SF2!).

RULES:
1. Map EVERY voice (0..${parsedData.numVoices - 1}) to the best SC3 archetype and (for sample-backed acoustic/percussion voices) a verbatim bank name from the provided studio WAV catalog. Never invent bank names, and NEVER assign "harmonium" (it maps to saxello WAVs; always use "free_reed" or "accordion").
2. Strictly honor THIS piece's Section 6 Audio Processing Suggestions (never invent bus compression, saturation, or distortion chains that Section 6 does not ask for; keep glueAmt=0.0 unless Section 6 requests bus glue). Map every concrete bar/segment processing note in Section 6 to exact bar-locked cues (hpf, lpf, dynEq, trim, sirenSoften, hardGate).
3. Keep drums & sub-bass panned dead center (pan=0.0) and sub-bass fxSend <= 0.06 so low end stays clean pure-fundamental mono under the LR4 100 Hz crossover.
4. For vocals: if the score has scored lyrics, note ElevenLabs a cappella stem generation when needed, otherwise assign free centralized studio vocal/choir WAV banks (choir_satb, choir_female, choir_male, solo_vocal, vocal_sus, burial_vox) or core SC3 synthesis.`,
      prompt: `Piece: "${parsedData.title}"
Genre: ${companionCtx.genre} (${companionCtx.classicalGenre} × ${companionCtx.modernGenre})${companionCtx.style ? ` | Style: ${companionCtx.style}` : ''}
Duration: ${parsedData.durationSec}s | Bars: ${parsedData.totalBars} | Base BPM: ${parsedData.baseBpm} | Base Meter: ${parsedData.baseMeter}
Vocals detected: ${JSON.stringify(parsedData.vocals)}

Compiled abc2midi-llm Voices:
${voiceSummary}

Segments / Bar Map:
${segSummary || 'Single continuous movement'}

Available Central Studio WAV Banks (verbatim names from CATALOG.json):
${bankCatalogList || '(catalog unavailable — keep baseline banks)'}

THIS Piece's Companion Section 6 Audio Processing Suggestions:
${companionCtx.section6Text || '(None provided — use clean, transparent studio balance without inventing extra compression or FX.)'}`,
    });

    // Merge validated agent overrides onto baseline so every voice & bank is 100% safe
    const mergedVoices = baseline.voices.map((bv) => {
      const ov = output.voices.find((x) => x.vi === bv.vi);
      if (!ov) return bv;
      const safeBank =
        ov.bank && (validBanks.size === 0 || validBanks.has(ov.bank))
          ? ov.bank
          : bv.bank;
      return {
        ...bv,
        archetype: bv.archetype === 'drums' ? 'drums' : ov.archetype,
        bank: bv.archetype === 'drums' ? bv.bank : safeBank,
        trim: ov.trim,
        pan: bv.isSub || bv.archetype === 'drums' ? 0.0 : ov.pan,
        fxSend: bv.isSub ? Math.min(0.08, ov.fxSend) : ov.fxSend,
        hpf: ov.hpf,
        dynEqFreq: ov.dynEqFreq ?? bv.dynEqFreq,
        isSub: ov.archetype === 'subBass' || bv.isSub,
      };
    });

    // Translate agent bar-locked cues into exact wall-clock seconds via compiled MIDI barTimes
    const byBar = new Map((parsedData.barTimes || []).map((bt) => [bt.bar, bt]));
    const agentCues = [];
    for (const c of output.cues || []) {
      if (c.vi >= parsedData.numVoices) continue;
      const startBt = byBar.get(c.barStart);
      const endBt = byBar.get(c.barEnd) || startBt;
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

    const bankSet = new Set();
    for (const v of mergedVoices) {
      if (v.bank) bankSet.add(v.bank);
      for (const ab of v.altBanks || []) {
        if (ab) bankSet.add(ab);
      }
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
      timeCues: agentCues.length > 0 ? agentCues : baseline.timeCues,
      neededBanks,
      vocalStrategy: output.vocalStrategy,
      section6Summary: output.mixNotes,
    };
  } catch (err) {
    console.warn(`  ⚠️ SC3 mix agent unavailable (${err.message}); using deterministic studio mix plan.`);
    return baseline;
  }
}
