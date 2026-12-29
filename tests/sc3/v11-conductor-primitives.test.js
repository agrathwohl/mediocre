import fs from 'fs';
import os from 'os';
import path from 'path';
import { execa } from 'execa';
import { buildSc3DataFromAbcViaFork } from '../../src/sc3/midi-to-sc3-data.js';
import { buildDeterministicMixPlan } from '../../src/sc3/voice-mapper.js';
import { generateSc3PatchSource } from '../../src/sc3/sc3-patch-generator.js';
import {
  chunkScoreDirectives,
  validateAndCompileConductorOutput,
  mergeConductorIntoMixPlan,
} from '../../src/agents/sc3/conductor.js';

const SIMPLE_CUSTOM_VOICE = `SynthDef(\\mcCustom_V11Test, {
	arg out = 0, pbBus = 0, modBus = 0, cutBus = 0, resBus = 0, macroA = 0, macroB = 0,
		midinote = 60, sustain = 0.4, amp = 0.5, isAcc = 0.0, isStac = 0.0;
	var pb = In.kr(pbBus).lag(0.015).clip(-36.0, 36.0);
	var freq = (midinote + pb).midicps.clip(18.0, 18000.0);
	var env = EnvGen.kr(Env.perc(0.005, sustain.clip(0.04, 4.0)), doneAction: 2);
	var sig = Pan2.ar(Saw.ar(freq) * 0.25, 0.0);
	Out.ar(out, Sanitize.ar(LeakDC.ar(sig * env * amp)));
}).add;`;

describe('sc3-v1.1 Engine Primitives, ^nil Fix, and LLM-Native Conductor Compiler', () => {
  let tmpDir;

  beforeAll(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'mediocre-v11-test-'));
  });

  afterAll(async () => {
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  });

  test('chunkScoreDirectives deduplicates identically located directives and chunks without dropping any', () => {
    const dirs = [];
    for (let i = 1; i <= 310; i++) {
      dirs.push({ approxBar: i, vi: 0, text: `-30c sag bar ${i}`, lineNum: i });
    }
    // Exact duplicate on bar 5, vi 0
    dirs.push({ approxBar: 5, vi: 0, text: '-30c SAG BAR 5', lineNum: 999 });

    const chunks = chunkScoreDirectives(dirs, 140);
    expect(chunks.length).toBe(3);
    const total = chunks.reduce((acc, c) => acc + c.directives.length, 0);
    expect(total).toBe(310);
    expect(chunks[0].barMin).toBe(1);
    expect(chunks[2].barMax).toBe(310);
  });

  test('validateAndCompileConductorOutput validates banks/voices/bounds, blocks harmonium, and merges cleanly', () => {
    const parsedData = {
      durationSec: 16.0,
      barTimes: [
        { bar: 1, t0: 0.0, t1: 2.0 },
        { bar: 2, t0: 2.0, t1: 4.0 },
        { bar: 3, t0: 4.0, t1: 6.0 },
        { bar: 4, t0: 6.0, t1: 8.0 },
      ],
    };
    const voices = [
      { vi: 0, id: 'horn', name: 'Horn', archetype: 'acousticSus', bank: 'fhorn_sus', trim: 1.0, hpf: 60, isSub: false },
      { vi: 1, id: 'sub', name: 'Sub Bass', archetype: 'subBass', bank: null, trim: 1.0, hpf: 28, isSub: true },
      { vi: 2, id: 'drums', name: 'Drums', archetype: 'drums', bank: null, trim: 1.0, hpf: 30, isSub: false },
    ];
    const validBanks = new Set(['fhorn_sus', 'fhorn_mute', 'cello_sus', 'cello_pizz']);

    const res = validateAndCompileConductorOutput({
      rawCues: [
        { vi: 0, barStart: 2, barEnd: 3, action: 'detune', value: -0.3, bank: null, holdUntilChanged: false, reason: '-30c sag' },
        { vi: 0, barStart: 2, barEnd: 2, action: 'bankSwitch', value: null, bank: 'fhorn_mute', holdUntilChanged: false, reason: 'stopped' },
        { vi: 0, barStart: 3, barEnd: 3, action: 'bankSwitch', value: null, bank: 'harmonium', holdUntilChanged: false, reason: 'blocked harmonium' },
        { vi: 1, barStart: 2, barEnd: 2, action: 'bankSwitch', value: null, bank: 'cello_pizz', holdUntilChanged: false, reason: 'subBass cannot bankSwitch' },
        { vi: 0, barStart: 3, barEnd: 3, action: 'gateScale', value: 0.25, bank: null, holdUntilChanged: false, reason: 'choked' },
        { vi: 2, barStart: 4, barEnd: 4, action: 'trim', value: 0.0, bank: null, holdUntilChanged: false, reason: 'no kick' },
        { vi: 0, barStart: 4, barEnd: 4, action: 'fxSend', value: 0.0, bank: null, holdUntilChanged: false, reason: 'no reverb' },
        { vi: -1, barStart: 4, barEnd: 4, action: 'hardGate', value: 0.0, bank: null, holdUntilChanged: false, reason: 'CUT DEAD' },
      ],
      rawRamps: [
        { targetKind: 'strip', targetId: '0', param: 'detune', barStart: 1, barEnd: 3, startVal: 0.0, endVal: -0.3, resetVal: 0.0, curve: 'lin', reason: 'tape sag drift' },
        { targetKind: 'strip', targetId: '1', param: 'pan', barStart: 1, barEnd: 2, startVal: -0.5, endVal: 0.5, resetVal: 0.0, curve: 'lin', reason: 'rejected sub pan' },
      ],
      parsedData,
      voices,
      customFxChains: [],
      customVoiceDefs: [],
      validBanks,
    });

    expect(res.switchedBanks).toEqual(['fhorn_mute']);
    expect(res.timeCues.some((c) => c.action === 'detune' && c.value === -0.3)).toBe(true);
    expect(res.timeCues.some((c) => c.action === 'bankSwitch' && c.bank === 'fhorn_mute')).toBe(true);
    expect(res.timeCues.some((c) => c.bank === 'harmonium')).toBe(false);
    expect(res.timeCues.some((c) => c.vi === 1 && c.action === 'bankSwitch')).toBe(false);
    expect(res.timeCues.some((c) => c.action === 'gateScale' && c.value === 0.25)).toBe(true);
    expect(res.timeCues.some((c) => c.action === 'trim' && c.value === 0)).toBe(true);
    expect(res.timeCues.some((c) => c.action === 'fxSend' && c.value === 0)).toBe(true);
    expect(res.timeCues.some((c) => c.action === 'hardGate' && c.vi === -1)).toBe(true);
    // Strip detune ramp accepted; sub-bass pan ramp rejected
    expect(res.automationRamps.length).toBe(1);
    expect(res.automationRamps[0].param).toBe('detune');

    const merged = mergeConductorIntoMixPlan({
      existingCues: [{ t0: 1.975, t1: 6.015, vi: 0, action: 'detune', value: -0.25, reason: 'existing' }],
      existingRamps: [],
      conductorCues: res.timeCues,
      conductorRamps: res.automationRamps,
    });
    // Deduped overlapping detune at bar 2 while retaining all other cues
    expect(merged.timeCues.filter((c) => c.action === 'detune').length).toBe(1);
    expect(merged.timeCues.length).toBe(res.timeCues.length);
  });

  test('emitted .scd has ZERO ^nil returns, includes mcPbSum/vDetune/gateScale/bankSwitch/±36 clip, preloads switched banks, and compiles in sclang', async () => {
    const abc = `X:1
T:SC3 v1.1 Primitives Test
M:4/4
L:1/8
Q:1/4=120
K:C
%%GLISS range 24
%%GROOVE swing 0.62
[V:1 name="French Horn" clef=treble]
%%MIDI program 60
"^stopped" !gliss! C4 c4 | "^-30c sag, choked" G4 E4 |
[V:2 name="Tape Synth" clef=treble]
%%MIDI program 80
C2 D2 E2 F2 | G2 A2 B2 c2 |
`;
    const abcPath = path.join(tmpDir, 'v11_primitives.abc');
    await fs.promises.writeFile(abcPath, abc, 'utf-8');
    const data = await buildSc3DataFromAbcViaFork(abcPath);
    expect(data.forkDirectives).toEqual(expect.arrayContaining(['GLISS', 'GROOVE']));

    const ctx = { genre: 'Mahler_x_Andy_Stott', classicalGenre: 'Mahler', modernGenre: 'Andy Stott', style: 'Tape', section6Text: '' };
    const plan = buildDeterministicMixPlan(data, ctx);
    plan.voices[1].customDef = 'mcCustom_V11Test';
    plan.customVoiceDefs = [
      { vi: 1, defName: 'mcCustom_V11Test', usesSampleBank: null, description: 'Test synth', scdCode: SIMPLE_CUSTOM_VOICE },
    ];
    plan.timeCues = [
      { t0: 0.0, t1: 2.0, vi: 0, action: 'bankSwitch', bank: 'fhorn_mute', reason: 'stopped' },
      { t0: 2.0, t1: 4.0, vi: 0, action: 'detune', value: -0.3, resetValue: 0.0, reason: '-30c sag' },
      { t0: 2.0, t1: 4.0, vi: 0, action: 'gateScale', value: 0.28, resetValue: 1.0, reason: 'choked' },
      { t0: 2.0, t1: 4.0, vi: 0, action: 'fxSend', value: 0.0, resetValue: 0.45, reason: 'no reverb' },
    ];
    plan.automationRamps = [
      { targetKind: 'strip', targetId: '1', vi: 1, param: 'detune', t0: 0.0, t1: 4.0, startVal: 0.0, endVal: -0.5, resetVal: 0.0, curve: 'lin', reason: 'tape sag' },
    ];

    const scd = generateSc3PatchSource({
      stem: 'v11_primitives',
      parsedData: data,
      mixPlan: plan,
      companionCtx: ctx,
      dataFiles: { evPath: '/tmp/e.tsv', ccPath: '/tmp/c.tsv', pbPath: '/tmp/p.tsv', metaPath: '/tmp/m.json' },
    });

    // Zero ^nil non-local returns anywhere!
    expect(scd).not.toMatch(/\^nil\b/);
    // New v1.1 engine primitives present
    expect(scd).toContain('SynthDef(\\mcPbSum');
    expect(scd).toContain('vPbRaw:');
    expect(scd).toContain('vDetune:');
    expect(scd).toContain('~patch[\\initBanks]');
    expect(scd).toContain('~patch[\\activeBank]');
    expect(scd).toContain('~patch[\\curGateScale]');
    expect(scd).toContain('e[\\activeBank][0] = \\fhorn_mute;');
    expect(scd).toContain('e[\\ctrl][\\vDetune][0].set(-0.3);');
    expect(scd).toContain('e[\\curGateScale][0] = 0.28;');
    expect(scd).toContain('e[\\ctrl][\\vCcRev][0].set(0);');
    expect(scd).toContain('Synth(\\mcCtrlRamp, [\\bus, e[\\ctrl][\\vDetune][1].index');
    // Switched bank auto-preloaded into neededBanks!
    expect(scd).toMatch(/var neededBanks = \[.*\\fhorn_mute.*\];/);
    // Widened ±36 semitone pbBus clip & zero old ±12 clip!
    expect(scd).toContain('.clip(-36.0, 36.0);');
    expect(scd).not.toContain('.clip(-12.0, 12.0);');
    // Widened mcVoiceStrip bounds (true 0.0 trim, 180 Hz dark LPF, 4500 Hz HPF, true 0.0 fxSend)
    expect(scd).toContain('In.kr(trimBus).lag(0.05).clip(0.0, 3.5);');
    expect(scd).toContain('In.kr(secLpfBus).lag(0.08).clip(180.0, 18500.0);');
    expect(scd).toContain('In.kr(hpfBus).lag(0.06).clip(20.0, 4500.0);');

    // Full headless sclang syntax compile of emitted .scd!
    const scdPath = path.join(tmpDir, 'v11_primitives.scd');
    await fs.promises.writeFile(scdPath, scd, 'utf-8');
    const checkPath = path.join(tmpDir, 'check_v11.scd');
    await fs.promises.writeFile(
      checkPath,
      `(\nvar fn = thisProcess.interpreter.compileFile("${scdPath}");\nif(fn.isNil) { "V11_COMPILE_ERR".postln; 1.exit; };\n"V11_COMPILE_OK".postln;\n0.exit;\n)\n`,
      'utf-8'
    );
    const res = await execa('sclang', [checkPath], {
      input: '',
      timeout: 15000,
      reject: false,
      env: { ...process.env, XDG_CONFIG_HOME: '/tmp/sc_no_startup', QT_QPA_PLATFORM: 'offscreen' },
    });
    const out = `${res.stdout || ''}\n${res.stderr || ''}`;
    expect(out).toContain('V11_COMPILE_OK');
    expect(out).not.toContain('V11_COMPILE_ERR');
  }, 30000);

  test('chunk-wraps 450+ Conductor timeCues so sclang never hits the 256-slot Selector table limit', async () => {
    const abc = `X:1
T:Selector Table Stress Test
M:4/4
L:1/8
Q:1/4=120
K:C
[V:1 name="French Horn" clef=treble]
%%MIDI program 60
C4 D4 | E4 F4 |
`;
    const abcPath = path.join(tmpDir, 'stress_450.abc');
    await fs.promises.writeFile(abcPath, abc, 'utf-8');
    const data = await buildSc3DataFromAbcViaFork(abcPath);
    const ctx = { genre: 'Mahler_x_Andy_Stott', classicalGenre: 'Mahler', modernGenre: 'Andy Stott', style: 'Tape', section6Text: '' };
    const plan = buildDeterministicMixPlan(data, ctx);
    plan.timeCues = Array.from({ length: 240 }, (_, i) => ({
      t0: Number((i * 0.5).toFixed(3)),
      t1: Number((i * 0.5 + 0.4).toFixed(3)),
      vi: 0,
      action: 'detune',
      value: -0.3,
      resetValue: 0.0,
      reason: `sag ${i}`,
    }));

    const scd = generateSc3PatchSource({
      stem: 'stress_450',
      parsedData: data,
      mixPlan: plan,
      companionCtx: ctx,
      dataFiles: { evPath: '/tmp/e.tsv', ccPath: '/tmp/c.tsv', pbPath: '/tmp/p.tsv', metaPath: '/tmp/m.json' },
    });

    // 240 ON + 240 OFF = 480 closures chunked into { tc.addAll([...]) }.value blocks
    expect(scd).toContain('var tc = List.new;');
    expect(scd).toContain('tc.addAll([');
    const scdPath = path.join(tmpDir, 'stress_450.scd');
    await fs.promises.writeFile(scdPath, scd, 'utf-8');
    const checkPath = path.join(tmpDir, 'check_stress_450.scd');
    await fs.promises.writeFile(
      checkPath,
      `(\nvar fn = thisProcess.interpreter.compileFile("${scdPath}");\nif(fn.isNil) { "STRESS_COMPILE_ERR".postln; 1.exit; };\n"STRESS_COMPILE_OK".postln;\n0.exit;\n)\n`,
      'utf-8'
    );
    const res = await execa('sclang', [checkPath], {
      input: '',
      timeout: 15000,
      reject: false,
      env: { ...process.env, XDG_CONFIG_HOME: '/tmp/sc_no_startup', QT_QPA_PLATFORM: 'offscreen' },
    });
    const out = `${res.stdout || ''}\n${res.stderr || ''}`;
    expect(out).toContain('STRESS_COMPILE_OK');
    expect(out).not.toContain('Selector table too big');
  }, 30000);
});
