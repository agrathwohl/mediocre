/**
 * Bespoke SuperCollider SynthDef Designer Agent (100% Core SC3 UGens).
 *
 * Authors custom SuperCollider SynthDefs on demand for:
 *   1. Voice instruments (pure synthesis OR hybrid studio-WAV-sample + custom DSP graphs)
 *      driven by MIDI notes, microtonal pitchbend, CCs, and bar-locked macroA/macroB buses.
 *   2. Persistent insert FX / sidechain / bus-processor SynthDefs (`kind: 'fx'`) realizing
 *      arbitrary score directives (tape sag/wobble, bitcrush/SR-crush, wavefolder, dub throws,
 *      spectral pitch clouds, cross-voice sidechain ducking/ring-mod, resonant morphing).
 *
 * Enforces core-UGen static linting + headless `sclang` syntax compile verification
 * with automatic repair before returning.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { execa } from 'execa';
import { generateText, Output } from 'ai';
import { z } from 'zod';
import { getAnthropic, getModel } from '../../utils/llm-client.js';
import { lintSynthDefSource } from '../../sc3/synthdef-catalog.js';

const SYNTHDEF_SCHEMA = z.object({
  defName: z
    .string()
    .regex(/^[a-zA-Z][a-zA-Z0-9_]{2,40}$/)
    .describe('Valid SuperCollider SynthDef symbol name without leading backslash, e.g. mcCustom_GlassCarboy'),
  description: z.string().describe('Concise 1-2 sentence sound-design summary'),
  tags: z.array(z.string()).describe('3-6 searchable sound tags (e.g. metal, feedback, tape, bitcrush, sidechain)'),
  params: z.array(z.string()).describe('Extra musical control args supported beyond the standard bus contract'),
  scdCode: z.string().describe('Complete self-contained SuperCollider SynthDef(\\defName, { ... }).add; source using 100% core UGens'),
});

/**
 * Normalize a SynthDef symbol name and ensure the emitted scdCode declares that exact symbol.
 */
function enforceDefName(scdCode, expectedName) {
  if (!expectedName) return scdCode;
  const cleanName = String(expectedName).replace(/^\\/, '').replace(/[^A-Za-z0-9_]/g, '');
  if (!cleanName) return scdCode;
  return String(scdCode || '').replace(/SynthDef\s*\(\s*\\[A-Za-z0-9_]+/, `SynthDef(\\${cleanName}`);
}

/**
 * Verify SuperCollider syntax AND UGen graph build via headless `sclang`
 * (executes `SynthDef(...).asBytes` so UGen arg errors, undefined vars, and rate mismatches fail cleanly
 * without needing a booted JACK/audio server!).
 */
export async function verifySynthDefWithSclang(scdCode) {
  const tmp = path.join(os.tmpdir(), `mc_sd_check_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.scd`);
  // Replace trailing `.add` with `.asBytes` check so sclang actually builds the UGen graph!
  const graphCheckCode = String(scdCode || '').replace(/\}\s*\)\s*\.add\s*;?\s*$/, '}).asBytes;');
  const script = `(
try {
var bytes = {
${graphCheckCode}
}.value;
if(bytes.isNil or: { bytes.size < 16 }) {
  "SYNTHDEF_COMPILE_ERR: asBytes returned nil/empty".postln;
  1.exit;
};
"SYNTHDEF_COMPILE_OK".postln;
} { |err|
  ("SYNTHDEF_COMPILE_ERR: " ++ err.errorString).postln;
  1.exit;
};
0.exit;
)
`;
  try {
    await fs.promises.writeFile(tmp, script, 'utf-8');
    const res = await execa('sclang', [tmp], {
      input: '',
      timeout: 14000,
      reject: false,
      env: { ...process.env, XDG_CONFIG_HOME: '/tmp/sc_no_startup', QT_QPA_PLATFORM: 'offscreen' },
    });
    const out = `${res.stdout || ''}\n${res.stderr || ''}`;
    if (out.includes('SYNTHDEF_COMPILE_OK') && !/ERROR:|SYNTHDEF_COMPILE_ERR/i.test(out)) {
      return { verified: true, skipped: false, output: out.slice(-400) };
    }
    const errLines = out.split('\n').filter((l) => /ERROR:|SYNTHDEF_COMPILE_ERR|Parse error|not understood/i.test(l));
    return { verified: false, skipped: false, error: errLines.slice(0, 8).join(' | ') || out.slice(-400) };
  } catch (err) {
    if (err.code === 'ENOENT') return { verified: true, skipped: true, output: 'sclang not on PATH (static lint only)' };
    return { verified: false, skipped: false, error: err.message };
  } finally {
    await fs.promises.unlink(tmp).catch(() => {});
  }
}

const CORE_UGEN_GUARDRAILS = `100% CORE SuperCollider 3 UGens ONLY:
SinOsc, Saw, Pulse, VarSaw, LFTri, LFSaw, LFPulse, Blip, Formant, PinkNoise, WhiteNoise, BrownNoise, Crackle, Dust, Dust2, Impulse,
PlayBuf, BufRd, Phasor, BufRateScale, BufFrames, BufSampleRate,
DynKlank, Klank, Ringz, Formlet, Resonz, LPF, HPF, BPF, BRF, RLPF, RHPF, BPeakEQ, BLowShelf, BHiShelf, BHiPass4, BLowPass4, MidEQ, MoogFF,
CombC, CombL, AllpassC, AllpassL, DelayC, DelayL, FreeVerb, FreeVerb2, PitchShift, FreqShift, Latch, MantissaMask,
LocalIn, LocalOut, Compander, Amplitude, PeakFollower, EnvGen, Env, Line, XLine, LFNoise0, LFNoise1, LFNoise2,
Pan2, Balance2, Splay, Mix, Select, SelectX, DC, K2A, A2K, Clip, Fold, Wrap, Sanitize, LeakDC, Limiter.
NEVER use sc3-plugins (NO JPverb, Greyhole, MiRings, MiClouds, DWG*, Decimator, SmoothDecimator, AnalogTape, DFM1, MoogVCF, etc.).
IMPORTANT SC3 SYNTAX RULES:
- Never call .clip(...) on an integer literal/arg if it might be a UGen — use Clip.kr / Clip.ar or .clip(0.0, 1.0) on floats/UGens.
- Always declare ALL var statements at the very top of the SynthDef function block (SC3 forbids var declarations after executable statements!).
- For bitcrush/sample-rate reduction using core UGens: use Latch.ar(sig, Impulse.ar(srHz)) and (sig * steps).round / steps.
- For wavefolding/saturation using core UGens: use (sig * drive).tanh or (sig * drive).fold2(1.0) or sin(sig * drive).
- Always guarantee finite, bounded stereo [L, R] output wrapped in Sanitize.ar(LeakDC.ar(...)).
- End with .add; (never .play).`;

/**
 * Author, lint, and `sclang` UGen-graph-verify a bespoke SuperCollider Voice SynthDef
 * (pure synthesis OR hybrid studio-sample + custom DSP).
 */
export async function designCustomSynthDef({
  voiceName,
  voiceRole = '',
  prompt,
  genreContext = '',
  defName = null,
  usesSampleBank = null,
  isDrum = false,
  macroADesc = '',
  macroBDesc = '',
}) {
  const anthropic = getAnthropic();
  const model = anthropic(getModel('claude-opus-5-6'), { cacheControl: { type: 'ephemeral' } });

  const sampleContract = isDrum
    ? usesSampleBank
      ? `BESPOKE HYBRID DRUM KIT CONTRACT (this drum voice receives MIDI drum note numbers 35..81 AND loads studio WAV bank "${usesSampleBank}" into \`buf\`):
   arg out = 0, kickScOut = 0, pbBus = 0, modBus = 0, cutBus = 0, resBus = 0, macroA = 0, macroB = 0,
       buf = 0, root = 60, gain = 1.0, startOffsetSec = 0.0,
       midinote = 36, sustain = 0.25, amp = 0.8, isAcc = 0.0, isStac = 0.0;
   - Use UGen-safe boolean masks on \`midinote\` (NEVER SC3 \`if\` on UGens!) to sculpt/synthesize distinct kit pieces for kick (35..36), snare (38, 40), clap (39), rim (37), hats (42, 44, 46), toms (41..50), cymbals (49..59), and a crisp percussive fallback for any other note.
   - Read the studio sample via PlayBuf.ar(2, buf, BufRateScale.kr(buf) * rate, startPos: sFr, loop: 0) * gain and layer/process it with your piece-specific kit DSP!
   - Also write kick/low-drum energy to sidechain bus: Out.ar(kickScOut, Sanitize.ar(HPF.ar(Mix.ar(kickPart) * 0.5, 34) * env * amp * isKick));`
      : `BESPOKE SYNTHESIZED DRUM KIT CONTRACT (this drum voice receives MIDI drum note numbers 35..81):
   arg out = 0, kickScOut = 0, pbBus = 0, modBus = 0, cutBus = 0, resBus = 0, macroA = 0, macroB = 0,
       midinote = 36, sustain = 0.25, amp = 0.8, isAcc = 0.0, isStac = 0.0;
   - Use UGen-safe boolean masks on \`midinote\` (NEVER SC3 \`if\` on UGens! e.g. \`var isKick = (midinote >= 34.5) * (midinote <= 36.5);\`) to build a complete, distinctive, piece-specific drum kit across kick (35..36), snare (38, 40), clap (39), rim (37), closed/pedal/open hats (42, 44, 46), toms (41, 43, 45, 47, 48, 50), cymbals (49..59), and a musical percussive fallback for any other note.
   - Also send kick energy to the sidechain bus: Out.ar(kickScOut, Sanitize.ar(HPF.ar(Mix.ar(kickPart) * 0.5, 34) * env * amp * isKick));`
    : usesSampleBank
      ? `HYBRID SAMPLE + DSP CONTRACT (this voice loads a real 48 kHz studio WAV from bank "${usesSampleBank}" into \`buf\`):
   arg out = 0, pbBus = 0, modBus = 0, cutBus = 0, resBus = 0, macroA = 0, macroB = 0,
       buf = 0, root = 60, gain = 1.0, startOffsetSec = 0.0,
       midinote = 60, sustain = 0.5, amp = 0.5, isAcc = 0.0, isStac = 0.0;
   - Read the stereo sample via PlayBuf.ar(2, buf, BufRateScale.kr(buf) * rate, startPos: sFr, loop: 0) * gain
     (or Phasor + BufRd loop for long sustains), where rate = (midinote + pb - root).midiratio.clip(0.25, 3.0)
     and sFr = (startOffsetSec.clip(0.0, 0.25) * BufSampleRate.kr(buf)).min(BufFrames.kr(buf) * 0.25).
   - Process/morph that live studio sample through your bespoke DSP graph controlled by mod/cut/res/macroA/macroB!`
      : `PURE SYNTHESIS CONTRACT:
   arg out = 0, pbBus = 0, modBus = 0, cutBus = 0, resBus = 0, macroA = 0, macroB = 0,
       midinote = 60, sustain = 0.5, amp = 0.5, isAcc = 0.0, isStac = 0.0;`;

  const system = `You are an elite SuperCollider 3 DSP sound designer authoring bespoke real-time voice SynthDefs for Server.supernova.

NON-NEGOTIABLE GUARDRAILS:
1. ${CORE_UGEN_GUARDRAILS}
2. EXACT ARGUMENT CONTRACT (must accept ALL of these args so MEDIOCRE's live event dispatcher can drive it):
${sampleContract}
   - Read pitchbend via: var pb = In.kr(pbBus).lag(0.015).clip(-36.0, 36.0); var freq = (midinote + pb).midicps.clip(18.0, 18000.0);
   - Read CC1 mod via: var mod = In.kr(modBus).lag(0.04).clip(0.0, 1.0);
   - Read CC74 cutoff via: var cut = In.kr(cutBus).lag(0.04).clip(0.05, 1.0);
   - Read CC71 resonance via: var res = In.kr(resBus).lag(0.04).clip(0.0, 1.0);
   - Read score-directive macro buses via: var mA = In.kr(macroA).lag(0.04).clip(0.0, 1.0); var mB = In.kr(macroB).lag(0.04).clip(0.0, 1.0);
3. MUST free itself cleanly with doneAction: 2 (using sustain-aware EnvGen) so zero nodes leak.
4. MUST output stereo [2 channels] wrapped in Out.ar(out, Sanitize.ar(LeakDC.ar(sig * env * amp))).
5. Make the timbre genuinely distinctive, musical, and well-calibrated to studio-sample headroom (target ~ -22 to -16 dBFS RMS and peaks around -12 to -6 dBFS at amp=0.5, with natural dynamics and intact transients — external mastering is handled by Crestiable). NEVER build a -10 dBFS brick wall that drowns out vocals or acoustic stems, and whenever macroA/macroB drives saturation, fuzz, or distortion, compensate output gain and keep upper-mid harmonics (>2.5 kHz) musically filtered so opening drive adds weight/grit without exploding into a harsh buzzsaw! NEVER emit a boring bare sine wave unless explicitly asked for a pure sine.`;

  const makeUserPrompt = (repairErr = null) => `${defName ? `Required SynthDef Name: ${defName}\n` : ''}Voice: "${voiceName}"
${voiceRole ? `Voice Role in Score: ${voiceRole}\n` : ''}${genreContext ? `Genre Context: ${genreContext}\n` : ''}${usesSampleBank ? `Source Studio Sample Bank: ${usesSampleBank}\n` : ''}${macroADesc ? `macroA (0..1) controls: ${macroADesc}\n` : ''}${macroBDesc ? `macroB (0..1) controls: ${macroBDesc}\n` : ''}Sound Design Request:
${prompt}
${repairErr ? `\nPREVIOUS ATTEMPT FAILED VERIFICATION — FIX THIS ERROR:\n${repairErr}\n` : ''}`;

  let lastResult = null;
  let lastError = null;

  for (let attempt = 1; attempt <= 2; attempt++) {
    const { output } = await generateText({
      model,
      output: Output.object({ schema: SYNTHDEF_SCHEMA }),
      system,
      prompt: makeUserPrompt(lastError),
    });

    const finalDefName = defName ? String(defName).replace(/^\\/, '').replace(/[^A-Za-z0-9_]/g, '') : output.defName;
    const scdCode = enforceDefName(output.scdCode, finalDefName);
    const candidate = { ...output, defName: finalDefName, scdCode, usesSampleBank: usesSampleBank || null };

    const lint = lintSynthDefSource(scdCode, { kind: 'voice' });
    if (!lint.ok) {
      lastError = `Static core-UGen lint failed: ${lint.issues.join('; ')}`;
      lastResult = candidate;
      continue;
    }

    const compile = await verifySynthDefWithSclang(scdCode);
    if (compile.verified) {
      return {
        ...candidate,
        verified: true,
        sclangChecked: !compile.skipped,
        attempts: attempt,
      };
    }

    lastError = compile.error || 'sclang compilation failed';
    lastResult = candidate;
  }

  return {
    ...lastResult,
    verified: false,
    error: lastError,
    attempts: 2,
  };
}

/**
 * Author, lint, and `sclang` UGen-graph-verify a bespoke persistent Insert FX / Sidechain SynthDef
 * (`kind: 'fx'`) that processes a 2-channel voice bus or master sum bus in place via `ReplaceOut.ar`.
 */
export async function designCustomFxSynthDef({
  fxId,
  defName,
  targetDesc = '',
  sidechainDesc = '',
  prompt,
  paramADesc = '',
  paramBDesc = '',
  genreContext = '',
  scoreQuotes = [],
}) {
  const anthropic = getAnthropic();
  const model = anthropic(getModel('claude-opus-5-6'), { cacheControl: { type: 'ephemeral' } });

  const system = `You are an elite SuperCollider 3 audio DSP engineer authoring a bespoke persistent Insert FX / Sidechain SynthDef for Server.supernova.

NON-NEGOTIABLE GUARDRAILS:
1. ${CORE_UGEN_GUARDRAILS}
2. EXACT ARGUMENT & BUS CONTRACT (MUST accept ALL 5 args verbatim):
   arg bus = 0, sidechainBus = 0, amtBus = 0, paramABus = 0, paramBBus = 0;
   var dry = In.ar(bus, 2);
   var sc  = In.ar(sidechainBus, 2);
   var amt = In.kr(amtBus).lag(0.04).clip(0.0, 1.0);
   var pA  = In.kr(paramABus).lag(0.04).clip(0.0, 1.0);
   var pB  = In.kr(paramBBus).lag(0.04).clip(0.0, 1.0);
3. TRANSPARENT BYPASS, AUDIBLE IMPACT & ZERO MASTERING LIMITERS:
   - When amt == 0.0, output MUST equal \`dry\` cleanly via SelectX.ar(amt, [dry, wet]) (or dry * (1 - amt) + wet * amt).
   - When amt == 1.0, the effect MUST produce a clearly audible, musically unmistakable transformation (>= 2 dB spectral/dynamic difference!) faithful to the score's directives.
   - NEVER author mastering limiters, brickwall peak guards, or master-bus glue compressors — external mastering is handled by Crestiable after capture.
   - Keep feedback loops strictly stabilized (feedback <= 0.88, wrapped in .tanh and LeakDC.ar) so they NEVER explode or NaN.
4. DO NOT use doneAction: 2 — this is a persistent insert FX Synth that lives on the voice/master bus for the entire movement.
5. MUST end with:
   var outSig = SelectX.ar(amt, [dry, wet]);
   ReplaceOut.ar(bus, Sanitize.ar(LeakDC.ar(outSig)));
   }).add;`;

  const makeUserPrompt = (repairErr = null) => `Required SynthDef Name: ${defName}
FX Chain ID: "${fxId}"
Target Audio Bus: ${targetDesc || 'Voice stereo audio bus'}
${sidechainDesc ? `Sidechain Audio Bus (\`sc\`): ${sidechainDesc}\n` : 'Sidechain Audio Bus (`sc`): optional/silent unless used\n'}${genreContext ? `Genre Context: ${genreContext}\n` : ''}${paramADesc ? `paramA (0..1) controls: ${paramADesc}\n` : ''}${paramBDesc ? `paramB (0..1) controls: ${paramBDesc}\n` : ''}${scoreQuotes.length ? `Exact Score Directives Realized:\n${scoreQuotes.map((q) => `- "${q}"`).join('\n')}\n` : ''}DSP Design Brief:
${prompt}
${repairErr ? `\nPREVIOUS ATTEMPT FAILED VERIFICATION — FIX THIS ERROR:\n${repairErr}\n` : ''}`;

  let lastResult = null;
  let lastError = null;
  const cleanDefName = String(defName || `mcFx_${fxId}`).replace(/^\\/, '').replace(/[^A-Za-z0-9_]/g, '');

  for (let attempt = 1; attempt <= 2; attempt++) {
    const { output } = await generateText({
      model,
      output: Output.object({ schema: SYNTHDEF_SCHEMA }),
      system,
      prompt: makeUserPrompt(lastError),
    });

    const scdCode = enforceDefName(output.scdCode, cleanDefName);
    const candidate = { ...output, defName: cleanDefName, scdCode, kind: 'fx' };

    const lint = lintSynthDefSource(scdCode, { kind: 'fx' });
    if (!lint.ok) {
      lastError = `Static core-UGen FX lint failed: ${lint.issues.join('; ')}`;
      lastResult = candidate;
      continue;
    }

    const compile = await verifySynthDefWithSclang(scdCode);
    if (compile.verified) {
      return {
        ...candidate,
        verified: true,
        sclangChecked: !compile.skipped,
        attempts: attempt,
      };
    }

    lastError = compile.error || 'sclang compilation failed';
    lastResult = candidate;
  }

  return {
    ...lastResult,
    verified: false,
    error: lastError,
    attempts: 2,
  };
}
