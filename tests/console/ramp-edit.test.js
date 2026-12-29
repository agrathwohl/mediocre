import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, test, expect, beforeAll } from '@jest/globals';
import { buildSc3DataFromAbcViaFork } from '../../src/sc3/midi-to-sc3-data.js';
import { buildDeterministicMixPlan } from '../../src/sc3/voice-mapper.js';
import { generateSc3PatchSource } from '../../src/sc3/sc3-patch-generator.js';
import { putRamps } from '../../src/console/ramp-edit.js';
import { keepCopies } from '../../src/console/studio-files.js';

const ABC = `X:1
T:Test Ramps
M:4/4
L:1/8
Q:1/4=120
K:C
[V:1 name="Lead" clef=treble]
%%MIDI program 0
C2 D2 E2 F2 | G4 A4 |
[V:2 name="Bass" clef=bass]
%%MIDI program 42
C,8 | G,8 |
`;
const RAMPS = [
  { targetKind: 'fx', targetId: 'crush', param: 'amt', t0: 0.5, t1: 2.5, startVal: 0, endVal: 0.9, resetVal: 0, curve: 'lin', reason: 'It breaks "slowly"' },
  { targetKind: 'fx', targetId: 'crush', param: 'paramA', t0: 1, t1: 1.02, startVal: 0.4, endVal: 0.7, resetVal: null, curve: 'lin', reason: 'Short' },
  { targetKind: 'voiceMacro', targetId: '0', vi: 0, param: 'macroA', t0: 1, t1: 3, startVal: 0.2, endVal: 0.95, resetVal: null, curve: 'exp', reason: 'Swell' },
  { targetKind: 'strip', targetId: '1', vi: 1, param: 'pan', t0: 0, t1: 4, startVal: -0.7, endVal: 0.7, resetVal: 0, curve: 'lin', reason: 'Across' },
  { targetKind: 'strip', targetId: '1', vi: 1, param: 'pan', t0: 4, t1: 5, startVal: 0.3, endVal: 0.3, resetVal: null, curve: 'lin' },
  { targetKind: 'strip', targetId: '0', vi: 0, param: 'detune', t0: 2, t1: 3.5, startVal: 0, endVal: -1.5, resetVal: 0, curve: 'lin', reason: 'Tape sag' },
];
const list = (ramps) => JSON.stringify({ automationRamps: ramps }, null, 2);
let patch;

beforeAll(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ramp-edit-'));
  fs.writeFileSync(path.join(dir, 'a.abc'), ABC);
  const parsedData = await buildSc3DataFromAbcViaFork(path.join(dir, 'a.abc'));
  const companionCtx = { genre: 'A_x_B', classicalGenre: 'A', modernGenre: 'B', style: '', section6Text: '' };
  patch = (automationRamps) => {
    const mixPlan = buildDeterministicMixPlan(parsedData, companionCtx);
    mixPlan.customFxDefs = [{ id: 'crush', defName: 'mcFx_Crush', description: '', scdCode: 'SynthDef(\\mcFx_Crush, { arg out = 0; Out.ar(out, Silent.ar(2)); })' }];
    mixPlan.customFxChains = [{ id: 'crush', defName: 'mcFx_Crush', targetVis: [0], sidechainVi: null, defaultAmt: 0, defaultParamA: 0.5, defaultParamB: 0.5 }];
    return generateSc3PatchSource({ stem: 'a', parsedData, companionCtx, dataFiles: { evPath: 'e', ccPath: 'c', pbPath: 'p', metaPath: 'm' }, mixPlan: { ...mixPlan, automationRamps } });
  };
  fs.rmSync(dir, { recursive: true });
});

describe('Studio: changing how far a sound moves', () => {
  test('the changed patch is exactly what the patch writer makes from the changed list', () => {
    for (const [index, r] of RAMPS.entries()) {
      for (const [startVal, endVal] of [[0.1, 0.6], [0.5, 0.5], [0.25, 0]]) {
        const next = RAMPS.map((x, i) => (i === index ? { ...x, startVal, endVal } : x));
        const got = putRamps(list(RAMPS), patch(RAMPS), [{ index, was: { startVal: r.startVal, endVal: r.endVal }, startVal, endVal }]);
        expect(got.patch).toBe(patch(next));
        expect(got.manifest).toBe(list(next));
      }
    }
  });

  test('refuses when the file moved on, or the patch has no such line', () => {
    expect(() => putRamps(list(RAMPS), patch(RAMPS), [{ index: 0, was: { startVal: 0.3, endVal: 0.9 }, startVal: 0, endVal: 1 }])).toThrow(expect.objectContaining({ code: 'CHANGED_ELSEWHERE' }));
    expect(() => putRamps(list(RAMPS), 'nothing', [{ index: 0, startVal: 0, endVal: 1 }])).toThrow(expect.objectContaining({ code: 'NOT_IN_PATCH' }));
    expect(() => putRamps(list(RAMPS), patch(RAMPS), [{ index: 9, startVal: 0, endVal: 1 }])).toThrow(expect.objectContaining({ code: 'NO_SUCH_RAMP' }));
  });
});

describe('Studio: copies before a change', () => {
  test('files changed together are copied into one folder, and a second change gets its own', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'copies-'));
    const files = ['a.scd', 'a.json'].map((f) => path.join(dir, f));
    for (const f of files) fs.writeFileSync(f, 'old');
    const homes = [keepCopies(...files), keepCopies(...files)].map((kept) => [...new Set(kept.map((f) => path.dirname(f)))]);
    expect(homes.map((h) => h.length)).toEqual([1, 1]);
    expect(homes[0][0]).not.toBe(homes[1][0]);
    expect(fs.readdirSync(homes[0][0]).sort()).toEqual(['a.json', 'a.scd']);
  });
});
