/**
 * Bespoke SuperCollider SynthDef Designer Agent (100% Core SC3 UGens).
 *
 * Authors custom SuperCollider SynthDefs on demand for any voice whose sonic
 * identity goes beyond the 15 base archetypes or studio_samples/CATALOG.json
 * (e.g., no-input mixer feedback, contact-miked bowed sheet steel, Partch Pyrex
 * carboys, Doppler helicopter rotors, spectral FFT freeze voices).
 *
 * Enforces core-UGen static linting + optional headless `sclang` syntax compile check
 * with 1 automatic repair pass before returning.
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
  defName: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{2,36}$/).describe('Valid SuperCollider SynthDef symbol name without leading backslash, e.g. mcBowedSheetSteel'),
  description: z.string().describe('Concise 1-2 sentence sound-design summary'),
  tags: z.array(z.string()).describe('3-6 searchable sound tags (e.g. metal, feedback, bowed, microtonal, noise)'),
  params: z.array(z.string()).describe('Extra musical control args supported beyond the standard bus contract'),
  scdCode: z.string().describe('Complete self-contained SuperCollider SynthDef(\\defName, { ... }).add; source using 100% core UGens'),
});

/**
 * Verify SuperCollider syntax via headless `sclang` (checks compile errors without booting audio server).
 */
export async function verifySynthDefWithSclang(scdCode) {
  const tmp = path.join(os.tmpdir(), `mc_sd_check_${process.pid}_${Date.now()}.scd`);
  const script = `(\ntry {\n${scdCode}\n"SYNTHDEF_COMPILE_OK".postln;\n} { |err| ("SYNTHDEF_COMPILE_ERR: " ++ err.errorString).postln; 1.exit; };\n0.exit;\n)\n`;
  try {
    await fs.promises.writeFile(tmp, script, 'utf-8');
    const res = await execa('sclang', [tmp], {
      timeout: 12000,
      reject: false,
      env: { ...process.env, XDG_CONFIG_HOME: '/tmp/sc_no_startup', QT_QPA_PLATFORM: 'offscreen' },
    });
    const out = `${res.stdout || ''}\n${res.stderr || ''}`;
    if (out.includes('SYNTHDEF_COMPILE_OK') && !/ERROR:/i.test(out)) {
      return { verified: true, skipped: false, output: out.slice(-400) };
    }
    const errLines = out.split('\n').filter((l) => /ERROR:|SYNTHDEF_COMPILE_ERR|Parse error/i.test(l));
    return { verified: false, skipped: false, error: errLines.slice(0, 6).join(' | ') || out.slice(-400) };
  } catch (err) {
    if (err.code === 'ENOENT') return { verified: true, skipped: true, output: 'sclang not on PATH (static lint only)' };
    return { verified: false, skipped: false, error: err.message };
  } finally {
    await fs.promises.unlink(tmp).catch(() => {});
  }
}

/**
 * Author, lint, and compile-verify a custom SuperCollider SynthDef for a specific voice/prompt.
 */
export async function designCustomSynthDef({ voiceName, voiceRole = '', prompt, genreContext = '' }) {
  const anthropic = getAnthropic();
  const model = anthropic(getModel('claude-opus-5-5'), { cacheControl: { type: 'ephemeral' } });

  const system = `You are an elite SuperCollider 3 DSP sound designer authoring bespoke real-time SynthDefs for Server.supernova.

NON-NEGOTIABLE GUARDRAILS:
1. 100% CORE SuperCollider UGens ONLY (SinOsc, Saw, Pulse, Blip, Formant, PinkNoise, WhiteNoise, Dust, Crackle, DynKlank, Klank, Ringz, Formlet, LPF, HPF, BPF, BRF, RLPF, RHPF, BPeakEQ, BHiShelf, CombC, AllpassC, DelayC, LocalIn, LocalOut, Compander, Amplitude, EnvGen, Env, Line, XLine, LFNoise1, LFNoise2, Pan2, Splay, Sanitize, LeakDC, Limiter). NEVER use sc3-plugins (no JPverb, Greyhole, MiRings, DWG*, etc.).
2. EXACT ARGUMENT CONTRACT (must accept all of these so the MEDIOCRE event dispatcher can drive it live):
   arg out = 0, pbBus = 0, modBus = 0, cutBus = 0, resBus = 0,
       midinote = 60, sustain = 0.5, amp = 0.5, isAcc = 0.0, isStac = 0.0;
   Read pitchbend via: var pb = In.kr(pbBus).clip(-24, 24); var freq = (midinote + pb).midicps.clip(18, 18000);
   Read CC1 mod via: var mod = In.kr(modBus).clip(0, 1);
   Read CC74 cutoff via: var cut = In.kr(cutBus).clip(0.05, 1.0);
3. MUST free itself cleanly with doneAction: 2 (using sustain-aware EnvGen) so no nodes leak.
4. MUST output stereo [2 channels] wrapped in Out.ar(out, Sanitize.ar(LeakDC.ar(sig * env * amp))).
5. End with .add; (never .play).`;

  const makeUserPrompt = (repairErr = null) => `Voice: "${voiceName}"
${voiceRole ? `Voice Role in Score: ${voiceRole}\n` : ''}${genreContext ? `Genre Context: ${genreContext}\n` : ''}
Sound Design Request:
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

    const lint = lintSynthDefSource(output.scdCode);
    if (!lint.ok) {
      lastError = `Static core-UGen lint failed: ${lint.issues.join('; ')}`;
      lastResult = output;
      continue;
    }

    const compile = await verifySynthDefWithSclang(output.scdCode);
    if (compile.verified) {
      return {
        ...output,
        verified: true,
        sclangChecked: !compile.skipped,
        attempts: attempt,
      };
    }

    lastError = compile.error || 'sclang compilation failed';
    lastResult = output;
  }

  return {
    ...lastResult,
    verified: false,
    error: lastError,
    attempts: 2,
  };
}
