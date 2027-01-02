import fs from 'fs';
import os from 'os';
import path from 'path';
import { execa } from 'execa';
import { buildSc3DataFromAbcViaFork } from '../../src/sc3/midi-to-sc3-data.js';
import { lintSynthDefSource } from '../../src/sc3/synthdef-catalog.js';
import { verifySynthDefWithSclang } from '../../src/agents/sc3/synthdef-designer.js';
import { proveCustomVoiceSynthDef, proveCustomFxSynthDef } from '../../src/sc3/directive-verifier.js';
import { selectActionableDirectives } from '../../src/agents/sc3/index.js';
import { buildDeterministicMixPlan } from '../../src/sc3/voice-mapper.js';
import { generateSc3PatchSource } from '../../src/sc3/sc3-patch-generator.js';

const BESPOKE_METAL_VOICE = `SynthDef(\\mcCustom_TestMetal, {
	arg out = 0, pbBus = 0, modBus = 0, cutBus = 0, resBus = 0, macroA = 0, macroB = 0,
		midinote = 60, sustain = 0.5, amp = 0.5, isAcc = 0.0, isStac = 0.0;
	var pb = In.kr(pbBus).lag(0.015).clip(-24.0, 24.0);
	var mA = In.kr(macroA).lag(0.04).clip(0.0, 1.0);
	var mB = In.kr(macroB).lag(0.04).clip(0.0, 1.0);
	var freq = (midinote + pb).midicps.clip(20.0, 14000.0);
	var env = EnvGen.kr(Env.perc(0.004, sustain.clip(0.05, 4.0)), doneAction: 2);
	var exc = PinkNoise.ar(0.4) * EnvGen.kr(Env.perc(0.001, 0.025));
	var body = Ringz.ar(exc, freq * [1.0, 2.756, 5.404], [0.5, 0.35, 0.2]).sum * 0.28;
	var sig = Pan2.ar(body + (SinOsc.ar(freq) * (0.22 + (mA * 0.2))) + (Saw.ar(freq * 1.5) * mB * 0.08), 0.0);
	Out.ar(out, Sanitize.ar(LeakDC.ar(sig * env * amp)));
}).add;`;

const HYBRID_TAPE_VOICE = `SynthDef(\\mcCustom_HybridTape, {
	arg out = 0, pbBus = 0, modBus = 0, cutBus = 0, resBus = 0, macroA = 0, macroB = 0,
		buf = 0, root = 60, gain = 1.0, startOffsetSec = 0.0,
		midinote = 60, sustain = 0.6, amp = 0.6, isAcc = 0.0, isStac = 0.0;
	var pb = In.kr(pbBus).lag(0.015).clip(-24.0, 24.0);
	var mA = In.kr(macroA).lag(0.04).clip(0.0, 1.0);
	var wob = SinOsc.kr(4.2) * mA * 0.35;
	var rate = (midinote + pb + wob - root).midiratio.clip(0.25, 3.0);
	var sFr = (startOffsetSec.clip(0.0, 0.2) * BufSampleRate.kr(buf)).min(BufFrames.kr(buf) * 0.25);
	var env = EnvGen.kr(Env([0, 1, 0.85, 0], [0.01, (sustain - 0.01).max(0.04), 0.15]), doneAction: 2);
	var raw = PlayBuf.ar(2, buf, BufRateScale.kr(buf) * rate, startPos: sFr, loop: 0) * gain;
	var sat = (raw * (1.2 + (mA * 3.0))).tanh;
	Out.ar(out, Sanitize.ar(LeakDC.ar(sat * env * amp)));
}).add;`;

const BESPOKE_DRUM_KIT = `SynthDef(\\mcCustom_TestDubKit, {
	arg out = 0, kickScOut = 0, pbBus = 0, modBus = 0, cutBus = 0, resBus = 0, macroA = 0, macroB = 0,
		midinote = 36, sustain = 0.25, amp = 0.8, isAcc = 0.0, isStac = 0.0;
	var isKick = (midinote >= 34.5) * (midinote <= 36.5);
	var isSnare = ((midinote >= 37.5) * (midinote <= 40.5));
	var isHat = ((midinote >= 41.5) * (midinote <= 46.5));
	var isOther = (1.0 - (isKick + isSnare + isHat)).clip(0.0, 1.0);
	var mA = In.kr(macroA).lag(0.04).clip(0.0, 1.0);
	var env = EnvGen.kr(Env.perc(0.001, 0.26), doneAction: 2);
	var kFreq = EnvGen.kr(Env([145, 52, 42], [0.012, 0.14], -4));
	var kick = SinOsc.ar(kFreq) * EnvGen.kr(Env.perc(0.001, 0.22)) * 0.75;
	var snare = (SinOsc.ar(190) * EnvGen.kr(Env.perc(0.001, 0.08)) * 0.35) + (BPF.ar(WhiteNoise.ar(0.6), 2400 + (mA * 800), 0.5) * EnvGen.kr(Env.perc(0.001, 0.14)));
	var hat = HPF.ar(WhiteNoise.ar(0.35), 7200) * EnvGen.kr(Env.perc(0.0008, 0.055));
	var other = BPF.ar(WhiteNoise.ar(0.45), 1100, 0.3) * EnvGen.kr(Env.perc(0.001, 0.09));
	var sig = ((kick * isKick) + (snare * isSnare) + (hat * isHat) + (other * isOther)).dup;
	Out.ar(out, Sanitize.ar(LeakDC.ar(sig * env * amp)));
	Out.ar(kickScOut, Sanitize.ar(HPF.ar(kick * isKick, 34) * env * amp));
}).add;`;

const BESPOKE_CRUSH_FX = `SynthDef(\\mcFx_TestCrush, {
	arg bus = 0, sidechainBus = 0, amtBus = 0, paramABus = 0, paramBBus = 0;
	var dry = In.ar(bus, 2);
	var sc  = In.ar(sidechainBus, 2);
	var amt = In.kr(amtBus).lag(0.04).clip(0.0, 1.0);
	var pA  = In.kr(paramABus).lag(0.04).clip(0.0, 1.0);
	var pB  = In.kr(paramBBus).lag(0.04).clip(0.0, 1.0);
	var sr  = pA.linexp(0.0, 1.0, 14000.0, 1100.0);
	var cr  = Latch.ar(dry, Impulse.ar(sr));
	var wet = LPF.ar((cr * (1.6 + (pB * 4.5))).tanh, pB.linexp(0.0, 1.0, 9000.0, 850.0));
	var outSig = SelectX.ar(amt, [dry, wet]);
	ReplaceOut.ar(bus, Sanitize.ar(LeakDC.ar(Limiter.ar(outSig, 0.98, 0.005))));
}).add;`;

const BESPOKE_SIDECHAIN_FX = `SynthDef(\\mcFx_TestDuck, {
	arg bus = 0, sidechainBus = 0, amtBus = 0, paramABus = 0, paramBBus = 0;
	var dry = In.ar(bus, 2);
	var sc  = In.ar(sidechainBus, 2);
	var amt = In.kr(amtBus).lag(0.04).clip(0.0, 1.0);
	var pA  = In.kr(paramABus).lag(0.04).clip(0.0, 1.0);
	var scMono = Mix.ar(sc) * 0.7071;
	var wet = Compander.ar(dry, scMono, thresh: 0.04, slopeBelow: 1.0, slopeAbove: pA.linlin(0, 1, 0.4, 0.08), clampTime: 0.002, relaxTime: 0.14);
	var outSig = SelectX.ar(amt, [dry, wet]);
	ReplaceOut.ar(bus, Sanitize.ar(LeakDC.ar(Limiter.ar(outSig, 0.98, 0.005))));
}).add;`;

const NOOP_FAKE_FX = `SynthDef(\\mcFx_FakeNoop, {
	arg bus = 0, sidechainBus = 0, amtBus = 0, paramABus = 0, paramBBus = 0;
	var dry = In.ar(bus, 2);
	var amt = In.kr(amtBus).clip(0.0, 1.0);
	ReplaceOut.ar(bus, Sanitize.ar(LeakDC.ar(dry + (amt * 0.0))));
}).add;`;

const SILENT_VOICE = `SynthDef(\\mcCustom_SilentBug, {
	arg out = 0, pbBus = 0, modBus = 0, cutBus = 0, resBus = 0, macroA = 0, macroB = 0,
		midinote = 60, sustain = 0.5, amp = 0.5, isAcc = 0.0, isStac = 0.0;
	var env = EnvGen.kr(Env.perc(0.01, sustain), doneAction: 2);
	Out.ar(out, Sanitize.ar(LeakDC.ar(DC.ar(0.0).dup * env * amp)));
}).add;`;

describe('Bespoke SC3 SynthDefs, score directives, tempo boundary fix, and offline scsynth -N proof', () => {
  let tmpDir;

  beforeAll(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'mediocre-bespoke-test-'));
  });

  afterAll(async () => {
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  });

  test('extracts all % score comments + quoted annotations and fixes segment-boundary [Q:] tempo labeling', async () => {
    const abc = `X:1
T:Tempo & Score Directives Test
M:4/4
L:1/8
Q:1/4=112
K:Am
% SEGMENT 1: Opening
[V:1 name="Adapted Viola" clef=treble]
%%MIDI program 41
% TAPE SAG: let pitch sag 6% across bars 1-2
"^sul pont., dry" A4 B4 | c4 d4 |
% SEGMENT 2: Blast
[V:1]
[Q:1/4=176] "^BITCRUSH 8-bit" e4 f4 | g4 a4 |
% SEGMENT 1: Opening
[V:2 name="Hammer Sub" clef=bass]
%%MIDI program 38
A,,8 | A,,8 |
% SEGMENT 2: Blast
[V:2]
% SIDECHAIN: hammer ducks viola -10dB
E,,4 E,,4 | E,,8 |
`;
    const abcPath = path.join(tmpDir, 'directives_tempo.abc');
    await fs.promises.writeFile(abcPath, abc, 'utf-8');
    const data = await buildSc3DataFromAbcViaFork(abcPath);

    // Segment 1 MUST be 112 (not dummy 120) and Segment 2 MUST be 176 (not previous segment's 112!)
    expect(data.baseBpm).toBeCloseTo(112, 1);
    expect(data.segments.length).toBe(2);
    expect(data.segments[0].bpm).toBeCloseTo(112, 1);
    expect(data.segments[1].bpm).toBeCloseTo(176, 1);

    // Both quoted annotations AND % comments extracted with exact coordinates
    expect(data.performanceDirectives.length).toBe(2);
    expect(data.scoreComments.length).toBe(2);
    expect(data.allDirectives.length).toBe(4);
    expect(data.allDirectives.some((d) => /TAPE SAG/i.test(d.text) && d.vi === 0)).toBe(true);
    expect(data.allDirectives.some((d) => /SIDECHAIN/i.test(d.text) && d.vi === 1)).toBe(true);
    expect(selectActionableDirectives(data.allDirectives).length).toBe(4);
  });

  test('lintSynthDefSource validates both voice and persistent FX SynthDefs and blocks sc3-plugins', () => {
    expect(lintSynthDefSource(BESPOKE_METAL_VOICE, { kind: 'voice' }).ok).toBe(true);
    expect(lintSynthDefSource(BESPOKE_CRUSH_FX, { kind: 'fx' }).ok).toBe(true);
    expect(lintSynthDefSource(BESPOKE_SIDECHAIN_FX, { kind: 'fx' }).ok).toBe(true);

    const badPlugin = BESPOKE_CRUSH_FX.replace('Latch.ar', 'Decimator.ar');
    const badRes = lintSynthDefSource(badPlugin, { kind: 'fx' });
    expect(badRes.ok).toBe(false);
    expect(badRes.issues.some((i) => i.includes('Decimator'))).toBe(true);

    const noAmt = BESPOKE_CRUSH_FX.replaceAll('amtBus', 'wetLevel');
    expect(lintSynthDefSource(noAmt, { kind: 'fx' }).ok).toBe(false);
  });

  test('headless sclang UGen-graph compile verifier passes valid defs and rejects broken SC3 code', async () => {
    const okV = await verifySynthDefWithSclang(BESPOKE_METAL_VOICE);
    expect(okV.verified).toBe(true);
    const okF = await verifySynthDefWithSclang(BESPOKE_CRUSH_FX);
    expect(okF.verified).toBe(true);

    if (!okV.skipped) {
      const broken = `SynthDef(\\mcBroken, { arg out = 0; Out.ar(out, NonExistentUGen.ar(440)); }).add;`;
      const bad = await verifySynthDefWithSclang(broken);
      expect(bad.verified).toBe(false);
    }
  }, 30000);

  test('offline scsynth -N verifier proves real voices/FX and rejects silent voices & fake no-op FX', async () => {
    const vGood = await proveCustomVoiceSynthDef({ defName: 'mcCustom_TestMetal', scdCode: BESPOKE_METAL_VOICE });
    expect(vGood.ok).toBe(true);
    if (vGood.skipped) return; // Skip strict NRT assertions only on hosts without sclang/scsynth

    expect(vGood.nanCount).toBe(0);
    expect(vGood.peakDb).toBeGreaterThan(-36);

    const vHybrid = await proveCustomVoiceSynthDef({
      defName: 'mcCustom_HybridTape',
      scdCode: HYBRID_TAPE_VOICE,
      usesSampleBank: true,
    });
    expect(vHybrid.ok).toBe(true);
    expect(vHybrid.nanCount).toBe(0);

    const vMetalDrum = await proveCustomVoiceSynthDef({ defName: 'mcCustom_TestDubKit', scdCode: BESPOKE_DRUM_KIT, isDrum: true });
    expect(vMetalDrum.ok).toBe(true);
    expect(vMetalDrum.nanCount).toBe(0);

    const vSilent = await proveCustomVoiceSynthDef({ defName: 'mcCustom_SilentBug', scdCode: SILENT_VOICE });
    expect(vSilent.ok).toBe(false);
    expect(vSilent.reason).toMatch(/silent/i);

    const fxCrush = await proveCustomFxSynthDef({ defName: 'mcFx_TestCrush', scdCode: BESPOKE_CRUSH_FX });
    expect(fxCrush.ok).toBe(true);
    expect(fxCrush.diffDb).toBeGreaterThan(3.0);

    const fxDuck = await proveCustomFxSynthDef({ defName: 'mcFx_TestDuck', scdCode: BESPOKE_SIDECHAIN_FX });
    expect(fxDuck.ok).toBe(true);
    expect(fxDuck.diffDb).toBeGreaterThan(0.5);

    const fxFake = await proveCustomFxSynthDef({ defName: 'mcFx_FakeNoop', scdCode: NOOP_FAKE_FX });
    expect(fxFake.ok).toBe(false);
    expect(fxFake.diffDb).toBeLessThan(0.5);
  }, 45000);

  test('generated .scd with bespoke voice, hybrid sample+DSP, sidechain FX, master FX, and smooth ramps passes sclang syntax check', async () => {
    const abc = `X:1
T:Full Bespoke Patch Compile Check
M:4/4
L:1/8
Q:1/4=120
K:Am
[V:1 name="Glass Metal" clef=treble]
%%MIDI program 80
A4 c4 | e4 a4 |
[V:2 name="Tape Cello" clef=bass]
%%MIDI program 42
A,,8 | E,,8 |
`;
    const abcPath = path.join(tmpDir, 'full_bespoke.abc');
    await fs.promises.writeFile(abcPath, abc, 'utf-8');
    const data = await buildSc3DataFromAbcViaFork(abcPath);
    const ctx = { genre: 'Xenakis_x_Painkiller', classicalGenre: 'Xenakis', modernGenre: 'Painkiller', style: 'Destruction', section6Text: '' };
    const plan = buildDeterministicMixPlan(data, ctx);

    plan.voices[0].customDef = 'mcCustom_TestMetal';
    plan.voices[0].defaultMacroA = 0.2;
    plan.voices[0].defaultMacroB = 0.1;
    plan.voices[1].customDef = 'mcCustom_HybridTape';
    plan.voices[1].customUsesBank = 'cello_sus';
    plan.voices[1].defaultMacroA = 0.35;
    plan.customVoiceDefs = [
      { vi: 0, defName: 'mcCustom_TestMetal', usesSampleBank: null, description: 'Bespoke metal', scdCode: BESPOKE_METAL_VOICE },
      { vi: 1, defName: 'mcCustom_HybridTape', usesSampleBank: 'cello_sus', description: 'Hybrid tape cello', scdCode: HYBRID_TAPE_VOICE },
    ];
    plan.customFxDefs = [
      { id: 'crush_v0', defName: 'mcFx_TestCrush', description: 'Bitcrush insert', scdCode: BESPOKE_CRUSH_FX },
      { id: 'duck_master', defName: 'mcFx_TestDuck', description: 'Sidechain duck', scdCode: BESPOKE_SIDECHAIN_FX },
    ];
    plan.customFxChains = [
      { id: 'crush_v0', defName: 'mcFx_TestCrush', targetVis: [0], sidechainVi: null, defaultAmt: 0.0, defaultParamA: 0.5, defaultParamB: 0.5 },
      { id: 'duck_master', defName: 'mcFx_TestDuck', targetVis: [-1], sidechainVi: 1, defaultAmt: 0.0, defaultParamA: 0.8, defaultParamB: 0.5 },
    ];
    plan.automationRamps = [
      { targetKind: 'fx', targetId: 'crush_v0', param: 'amt', t0: 0.5, t1: 2.5, startVal: 0.0, endVal: 0.9, resetVal: 0.0, curve: 'lin', reason: 'Bitcrush surge' },
      { targetKind: 'voiceMacro', targetId: '0', vi: 0, param: 'macroA', t0: 1.0, t1: 3.0, startVal: 0.2, endVal: 0.95, resetVal: null, curve: 'exp', reason: 'Metallic swell' },
      { targetKind: 'strip', targetId: '1', vi: 1, param: 'pan', t0: 0.0, t1: 4.0, startVal: -0.7, endVal: 0.7, resetVal: 0.0, curve: 'lin', reason: 'Spatial orbit' },
    ];

    const scd = generateSc3PatchSource({
      stem: 'full_bespoke',
      parsedData: data,
      mixPlan: plan,
      companionCtx: ctx,
      dataFiles: { evPath: '/tmp/e.tsv', ccPath: '/tmp/c.tsv', pbPath: '/tmp/p.tsv', metaPath: '/tmp/m.json' },
    });

    expect(scd).toContain('SynthDef(\\mcCtrlRamp');
    expect(scd).toContain('SynthDef(\\mcCustom_TestMetal');
    expect(scd).toContain('SynthDef(\\mcCustom_HybridTape');
    expect(scd).toContain('SynthDef(\\mcFx_TestCrush');
    expect(scd).toContain('SynthDef(\\mcFx_TestDuck');
    expect(scd).toContain('p[\\customDefs][0] = \\mcCustom_TestMetal;');
    expect(scd).toContain('p[\\customUsesBank][1] = \\cello_sus;');
    expect(scd).toContain('p[\\customFxGrp]       = Group.after(p[\\srcGrp]);');
    expect(scd).toContain('p[\\masterCustomFxGrp] = Group.after(p[\\globalFxGrp]);');
    expect(scd).toContain('Synth(\\mcCtrlRamp, [\\bus, e[\\ctrl][\\fxCustom][\\crush_v0][\\amt].index');
    // Unused stock SynthDefs omitted; zero in-patch mastering in mcMaster; zero fake SinOsc drum layers in mcStudioDrum; zero vocal Compander squashing
    expect(scd).not.toContain('SynthDef(\\mcTB303');
    expect(scd).not.toContain('SynthDef(\\mcDubSiren');
    expect(scd).not.toContain('lowCmp');
    expect(scd).not.toContain('lowDk');
    expect(scd).not.toContain('kPch');
    expect(scd).not.toContain('snBd');
    expect(scd).not.toContain('\\rust_snare');
    expect(scd).not.toContain('\\perc_snare_orch');

    // Parse-compile the ENTIRE emitted .scd file in headless sclang!
    const scdPath = path.join(tmpDir, 'full_bespoke.scd');
    await fs.promises.writeFile(scdPath, scd, 'utf-8');
    const checkScript = path.join(tmpDir, 'syntax_check.scd');
    await fs.promises.writeFile(
      checkScript,
      `(\nvar fn = thisProcess.interpreter.compileFile("${scdPath}");\nif(fn.isNil) { "SCD_PARSE_ERR".postln; 1.exit; };\n"SCD_PARSE_OK".postln;\n0.exit;\n)\n`,
      'utf-8'
    );
    const res = await execa('sclang', [checkScript], {
      timeout: 15000,
      reject: false,
      env: { ...process.env, XDG_CONFIG_HOME: '/tmp/sc_no_startup', QT_QPA_PLATFORM: 'offscreen' },
    });
    const out = `${res.stdout || ''}\n${res.stderr || ''}`;
    expect(out).toContain('SCD_PARSE_OK');
    expect(out).not.toContain('SCD_PARSE_ERR');
  }, 30000);
});
