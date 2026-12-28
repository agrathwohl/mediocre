import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  adaptFxCodeForPlugin,
  buildBespokeFace,
  loadBespokeManifestEntries,
  prepareExportFromManifestEntry,
} from '../../plugins/build-from-manifest.mjs';

describe('MEDIOCRE bespoke manifest → native C++ plugin builder', () => {
  test('adaptFxCodeForPlugin rewrites ReplaceOut.ar(bus, ...) to Out.ar(0, ...) for JUCE Engine', () => {
    const src = 'SynthDef(\\mcFx_Test, { arg bus=0; var sig = In.ar(bus, 2); ReplaceOut.ar(bus, sig); }).add;';
    const out = adaptFxCodeForPlugin(src);
    expect(out).toContain('Out.ar(0, sig)');
    expect(out).not.toContain('ReplaceOut.ar(bus,');
  });

  test('buildBespokeFace emits valid Ghostty GLSL shaders, scenes, and ASCII emblems for synth & fx', () => {
    const face = buildBespokeFace({
      title: 'Foundry Crush Gate',
      fromWork: 'Ligeti × Arca',
      defName: 'mcFx_FoundryCrushGate',
      kind: 'fx',
      tags: ['bitcrush', 'lpf', 'gate'],
      quotes: ['BAR 16 ; 16-bit ; LPF 12kHz'],
    });
    expect(face.scenes).toHaveLength(2);
    expect(face.shaders.foundry_calm).toContain('void mainImage');
    expect(face.shaders.foundry_peak).toContain('void mainImage');
    expect(face.art).toHaveLength(2);
    expect(face.scenes[0].label).toContain('16-bit');
  });

  test('prepareExportFromManifestEntry compiles synthetic voice & FX via sclang + compile.py into isolated exportsDir', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc_plugin_test_'));
    try {
      const manifestPath = path.join(tmpDir, 'unit_bespoke_manifest.json');
      const manifestData = {
        stem: 'unit_test',
        title: 'Unit Test Suite',
        customVoiceDefs: [
          {
            defName: 'mcCustom_UnitPulse',
            description: 'Simple drifting pulse voice for plugin builder test',
            tags: ['pulse', 'drift'],
            macroADesc: 'Drift depth',
            macroBDesc: 'Pulse width',
            defaultMacroA: 0.4,
            defaultMacroB: 0.5,
            scdCode: `SynthDef(\\mcCustom_UnitPulse, {
              arg out=0, pbBus=0, modBus=0, cutBus=0, resBus=0, macroA=0, macroB=0, midinote=60, sustain=0.5, amp=0.5;
              var pb = In.kr(pbBus).clip(-24, 24);
              var mA = In.kr(macroA).clip(0, 1);
              var mB = In.kr(macroB).clip(0, 1);
              var cut = In.kr(cutBus).clip(0.05, 1);
              var res = In.kr(resBus).clip(0, 1);
              var drift = Line.kr(0, 1, sustain.max(0.05));
              var freq = (midinote + pb - (drift * mA * 0.5)).midicps.clip(20, 16000);
              var env = EnvGen.ar(Env.new([0, 1, 1, 0], [0.005, sustain.max(0.05), 0.04]), doneAction: 2);
              var sig = RLPF.ar(Pulse.ar(freq, mB.linlin(0, 1, 0.15, 0.85)), cut.linexp(0.05, 1, 200, 12000), res.linlin(0, 1, 0.9, 0.2));
              Out.ar(out, Pan2.ar(sig * env * amp, 0));
            }).add;`,
            proof: { ok: true, peakDb: -6.2 },
          },
        ],
        customFxDefs: [
          {
            defName: 'mcFx_UnitFilter',
            description: 'Simple resonant lowpass FX for plugin builder test',
            tags: ['filter'],
            scdCode: `SynthDef(\\mcFx_UnitFilter, {
              arg bus=0, sidechainBus=0, amtBus=0, paramABus=0, paramBBus=0;
              var dry = In.ar(bus, 2);
              var amt = In.kr(amtBus).clip(0, 1);
              var pA = In.kr(paramABus).clip(0, 1);
              var pB = In.kr(paramBBus).clip(0, 1);
              var wet = RLPF.ar(dry, pA.linexp(0, 1, 250, 14000), pB.linlin(0, 1, 1.0, 0.25));
              ReplaceOut.ar(bus, SelectX.ar(amt, [dry, wet]));
            }).add;`,
          },
        ],
        customFxChains: [
          {
            id: 'unit_flt',
            defName: 'mcFx_UnitFilter',
            paramADesc: 'Cutoff frequency',
            paramBDesc: 'Filter resonance',
            defaultParamA: 0.6,
            defaultParamB: 0.4,
            scoreQuotes: ['LPF sweeps down to 250 Hz'],
            proof: { ok: true, diffDb: 8.5 },
          },
        ],
      };
      fs.writeFileSync(manifestPath, JSON.stringify(manifestData, null, 2));

      const { manifest, entries } = loadBespokeManifestEntries(manifestPath);
      expect(entries).toHaveLength(2);

      const exportsDir = path.join(tmpDir, 'exports');
      const voicePrep = prepareExportFromManifestEntry({
        manifest,
        entry: entries[0].entry,
        kind: 'synth',
        exportsDir,
      });
      expect(voicePrep.slug).toBe('unit-pulse');
      expect(voicePrep.pluginJson.hold).toBe(8);
      expect(voicePrep.pluginJson.set.mcCustom_UnitPulse.macroA).toBe('macroA');
      expect(fs.existsSync(path.join(voicePrep.exportDir, 'build', 'mcCustom_UnitPulse.scsyndef'))).toBe(true);
      expect(fs.existsSync(path.join(voicePrep.exportDir, 'plugin.json'))).toBe(true);
      expect(fs.existsSync(path.join(voicePrep.exportDir, 'face.json'))).toBe(true);

      const fxPrep = prepareExportFromManifestEntry({
        manifest,
        entry: entries[1].entry,
        kind: 'fx',
        exportsDir,
      });
      expect(fxPrep.slug).toBe('unit-filter');
      expect(fxPrep.pluginJson.kind).toBe('fx');
      expect(fxPrep.pluginJson.set.mcFx_UnitFilter.bus).toBe(16);
      expect(fs.existsSync(path.join(fxPrep.exportDir, 'build', 'mcFx_UnitFilter.scsyndef'))).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 30000);
});
