import fs from 'fs';
import os from 'os';
import path from 'path';
import { execa } from 'execa';
import { generateSc3ForFile } from '../../src/commands/generate-sc3.js';
import {
  importLegacyElevenLabsAssets,
  loadImportedElevenLabsAssets,
  measureWavMeanDb,
  parseLegacyDictManifestText,
  parseSc3AssetsManifestText,
} from '../../src/sc3/legacy-el-importer.js';
import {
  measureWavLoudness,
  formatAssetLoudnessTelemetryForPrompt,
} from '../../src/sc3/wav-loudness-calibration.js';
import { verifySc3RenderWavs } from '../../src/sc3/wav-verifier.js';

function writeTinyWav48k(filePath, durSec = 0.2, freq = 440) {
  const sr = 48000;
  const n = Math.floor(sr * durSec);
  const dataSize = n * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sr, 24);
  buf.writeUInt32LE(sr * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < n; i++) {
    const s = Math.round(Math.sin((2 * Math.PI * freq * i) / sr) * 0.4 * 32767);
    buf.writeInt16LE(s, 44 + i * 2);
  }
  fs.writeFileSync(filePath, buf);
}

const TINY_ABC = `X:1
T:NRT and Legacy Import Verification
M:4/4
L:1/8
Q:1/4=120
K:Am
[V:1 name="MC Lead Vocal" clef=treble]
%%MIDI program 52
A2 B2 c2 d2 | e4 c2 A2 |
w: rise up pon de floor now
[V:2 name="Sub Bass" clef=bass]
%%MIDI program 38
A,,4 E,,4 | A,,8 |
`;

describe('Default NRT (scsynth -N) mode & Non-Destructive Legacy ElevenLabs Importer', () => {
  let tmpRoot;

  beforeAll(async () => {
    tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'mediocre-nrt-import-'));
  });

  afterAll(async () => {
    await fs.promises.rm(tmpRoot, { recursive: true, force: true });
  });

  test('generateSc3ForFile defaults to --nrt unless --web, --play, --realtime, or --no-nrt is set', async () => {
    const abcPath = path.join(tmpRoot, 'mode_test.abc');
    fs.writeFileSync(abcPath, TINY_ABC, 'utf8');

    const nrtDir = path.join(tmpRoot, 'out_default_nrt');
    const resNrt = await generateSc3ForFile(abcPath, {
      output: nrtDir,
      deterministic: true,
      elevenLabsMode: 'off',
    });
    const shNrt = fs.readFileSync(resNrt.scriptPath, 'utf8');
    expect(shNrt).toContain('MODE="nrt"');
    expect(shNrt).toContain('scsynth -N');
    expect(shNrt).toContain('48000 "$NRT_HDR" float');
    expect(shNrt).toContain('[24-bit Guard]');
    expect(shNrt).toContain('-c:a pcm_s24le');
    expect((await execa('bash', ['-n', resNrt.scriptPath])).exitCode).toBe(0);

    const webDir = path.join(tmpRoot, 'out_web_rt');
    const resWeb = await generateSc3ForFile(abcPath, {
      output: webDir,
      deterministic: true,
      elevenLabsMode: 'off',
      web: true,
    });
    expect(fs.readFileSync(resWeb.scriptPath, 'utf8')).toContain('MODE="silent"');

    const rtDir = path.join(tmpRoot, 'out_explicit_rt');
    const resRt = await generateSc3ForFile(abcPath, {
      output: rtDir,
      deterministic: true,
      elevenLabsMode: 'off',
      realtime: true,
    });
    expect(fs.readFileSync(resRt.scriptPath, 'utf8')).toContain('MODE="silent"');

    const playDir = path.join(tmpRoot, 'out_play');
    const resPlay = await generateSc3ForFile(abcPath, {
      output: playDir,
      deterministic: true,
      elevenLabsMode: 'off',
      mode: 'play',
    });
    expect(fs.readFileSync(resPlay.scriptPath, 'utf8')).toContain('MODE="play"');
  });

  test('legacy converter enforces hard immutability: refuses overlapping dirs & refuses overwriting existing outputs', () => {
    const legacyDir = path.join(tmpRoot, 'legacy_src');
    fs.mkdirSync(legacyDir, { recursive: true });
    const wavA = path.join(legacyDir, 'mc_hook.wav');
    const wavB = path.join(legacyDir, 'sec_bbcut.wav');
    writeTinyWav48k(wavA, 0.25, 440);
    writeTinyWav48k(wavB, 0.35, 330);

    const legacyManifest = path.join(legacyDir, 'assets_manifest.scd');
    const manifestSrc = `(
~sc3Assets = (
\tvocalSections: [
\t\t(slug: "S06", vi: 0, muteMidi: true, t0: 0.2, dur: 0.35, mode: \\bbcut, rev: 0.3, gain: 0.9, amp: 1.0, path: "${wavB}")
\t],
\tvocalClips: [
\t\t(slug: "mc_hook", vi: 0, muteMidi: true, dur: 0.25, onsets: [0], path: "${wavA}", triggers: [(t0: 0.8, amp: 1.0, pan: 0.0, rate: 1.0, dspMode: \\megaphone, cutMode: \\full)])
\t],
\tfoleyBanks: (),
\tfoleyTriggers: []
);
)
`;
    fs.writeFileSync(legacyManifest, manifestSrc, 'utf8');
    const beforeFiles = fs.readdirSync(legacyDir).sort();
    const beforeBytes = fs.readFileSync(legacyManifest, 'utf8');

    // 1. Refuse targeting sourceDir or subdirectory of sourceDir
    expect(() =>
      importLegacyElevenLabsAssets({
        sourceManifestPath: legacyManifest,
        outDir: legacyDir,
        stem: 'demo_piece',
      })
    ).toThrow(/REFUSED/i);
    expect(() =>
      importLegacyElevenLabsAssets({
        sourceManifestPath: legacyManifest,
        outDir: path.join(legacyDir, 'nested'),
        stem: 'demo_piece',
      })
    ).toThrow(/REFUSED/i);

    // 2. Succeed cleanly into a brand-new separate directory
    const freshOut = path.join(tmpRoot, 'fresh_converted');
    const imported = importLegacyElevenLabsAssets({
      sourceManifestPath: legacyManifest,
      outDir: freshOut,
      stem: 'demo_piece',
    });
    expect(imported.wavCount).toBe(2);
    expect(imported.ownedVoiceIndices).toEqual([0]);
    expect(imported.counts.vocalSections).toBe(1);
    expect(imported.counts.vocalClips).toBe(1);

    // Verify source folder is 100% untouched
    expect(fs.readdirSync(legacyDir).sort()).toEqual(beforeFiles);
    expect(fs.readFileSync(legacyManifest, 'utf8')).toBe(beforeBytes);

    // Verify normalized manifest kept \bbcut on vocalSections and normalized megaphone -> \dry on vocalClips
    const newManifestText = fs.readFileSync(imported.manifestPath, 'utf8');
    expect(newManifestText).toContain('mode: \\bbcut');
    expect(newManifestText).toContain('dspMode: \\dry');
    expect(newManifestText).not.toContain('dspMode: \\megaphone');
    expect(parseSc3AssetsManifestText(newManifestText).wavPaths.every((p) => p.startsWith(freshOut))).toBe(true);

    // 3. Refuse second import into same outDir (NEVER overwrite!)
    expect(() =>
      importLegacyElevenLabsAssets({
        sourceManifestPath: legacyManifest,
        outDir: freshOut,
        stem: 'demo_piece',
      })
    ).toThrow(/REFUSED/i);

    // 4. Refuse import if a stereo WAV already exists in outDir
    const existingOut = path.join(tmpRoot, 'already_rendered');
    fs.mkdirSync(existingOut, { recursive: true });
    fs.writeFileSync(path.join(existingOut, 'demo_piece-stereo-32f-48kHz.wav'), 'dummy');
    expect(() =>
      importLegacyElevenLabsAssets({
        sourceManifestPath: legacyManifest,
        outDir: existingOut,
        stem: 'demo_piece',
      })
    ).toThrow(/REFUSED/i);

    // 5. Read-only loader hook loads cleanly
    const loaded = loadImportedElevenLabsAssets({ outDir: freshOut, stem: 'demo_piece' });
    expect(loaded).not.toBeNull();
    expect(loaded.enabled).toBe(true);
    expect(loaded.mode).toBe('import');
    expect(loaded.ownedVoiceIndices).toEqual([0]);
    expect(loaded.vocalSections.length).toBe(1);
    expect(loaded.vocalClips.length).toBe(1);
  });

  test('end-to-end NRT scsynth -N render with imported legacy ElevenLabs vocal clips & bbcut section succeeds cleanly', async () => {
    const legacyDir = path.join(tmpRoot, 'legacy_e2e_src');
    fs.mkdirSync(legacyDir, { recursive: true });
    const wavClip = path.join(legacyDir, 'mc_e2e.wav');
    const wavSec = path.join(legacyDir, 'sec_e2e.wav');
    writeTinyWav48k(wavClip, 0.3, 520);
    writeTinyWav48k(wavSec, 0.4, 380);
    const legacyManifest = path.join(legacyDir, 'assets_manifest.scd');
    fs.writeFileSync(
      legacyManifest,
      `(\n~sc3Assets = (\n\tvocalSections: [\n\t\t(slug: "S1", vi: 0, muteMidi: true, t0: 0.1, dur: 0.4, mode: \\bbcut, rev: 0.2, gain: 0.9, amp: 1.0, path: "${wavSec}")\n\t],\n\tvocalClips: [\n\t\t(slug: "mc1", vi: 0, muteMidi: true, dur: 0.3, onsets: [0], path: "${wavClip}", triggers: [(t0: 0.7, amp: 1.0, pan: 0.0, rate: 1.0, dspMode: \\dry, cutMode: \\full)])\n\t],\n\tfoleyBanks: (),\n\tfoleyTriggers: []\n);\n)\n`,
      'utf8'
    );

    const abcPath = path.join(tmpRoot, 'e2e_nrt_import.abc');
    fs.writeFileSync(abcPath, TINY_ABC, 'utf8');
    const outDir = path.join(tmpRoot, 'e2e_nrt_out');

    importLegacyElevenLabsAssets({
      sourceManifestPath: legacyManifest,
      outDir,
      stem: 'e2e_nrt_import',
    });

    const result = await generateSc3ForFile(abcPath, {
      output: outDir,
      deterministic: true,
      elevenLabsMode: 'import',
      render: true,
      start: 0,
      end: 3,
    });

    expect(result.elevenLabsAssets?.mode).toBe('import');
    expect(result.stereoWavPath).toBeTruthy();
    expect(result.stereoWavPath).toContain('-stereo-24bit-48kHz.wav');
    expect(fs.existsSync(result.stereoWavPath)).toBe(true);
    const v = verifySc3RenderWavs(result.stereoWavPath);
    expect(v.stereo.isFloat).toBe(false); // 24-bit PCM
    expect(v.stereo.bitDepth).toBe(24);
    expect(v.stereo.rmsDb).toBeGreaterThan(-45);
  }, 60000);

  test('legacy importer linearly True-Peak normalizes copies to -1.0 dBTP & emits 30s LUFS telemetry without modifying source WAVs', () => {
    const srcDir = path.join(tmpRoot, 'quiet_vox_src');
    fs.mkdirSync(srcDir, { recursive: true });
    const quietWav = path.join(srcDir, 'quiet_mc.wav');
    // Write a -22 dB quiet sine wave (amplitude 0.08 -> peak ~ -22 dBFS)
    const sr = 48000;
    const n = Math.floor(sr * 0.5);
    const buf = Buffer.alloc(44 + n * 2);
    buf.write('RIFF', 0);
    buf.writeUInt32LE(36 + n * 2, 4);
    buf.write('WAVE', 8);
    buf.write('fmt ', 12);
    buf.writeUInt32LE(16, 16);
    buf.writeUInt16LE(1, 20);
    buf.writeUInt16LE(1, 22);
    buf.writeUInt32LE(sr, 24);
    buf.writeUInt32LE(sr * 2, 28);
    buf.writeUInt16LE(2, 32);
    buf.writeUInt16LE(16, 34);
    buf.write('data', 36);
    buf.writeUInt32LE(n * 2, 40);
    for (let i = 0; i < n; i++) {
      buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / sr) * 0.08 * 32767), 44 + i * 2);
    }
    fs.writeFileSync(quietWav, buf);
    const beforeBytes = fs.readFileSync(quietWav);
    const beforeMeas = measureWavLoudness(quietWav);
    expect(beforeMeas.truePeakDbfs).toBeLessThan(-18);

    const mf = path.join(srcDir, 'assets_manifest.scd');
    fs.writeFileSync(
      mf,
      `(\n~sc3Assets = (\n\tvocalSections: [],\n\tvocalClips: [\n\t\t(slug: "mc", vi: 0, muteMidi: true, dur: 0.5, onsets: [0], path: "${quietWav}", triggers: [(t0: 5.0, amp: 1.0, pan: 0.0, rate: 1.0, dspMode: \\dry, cutMode: \\full), (t0: 42.0, amp: 0.8, pan: 0.0, rate: 1.0, dspMode: \\dry, cutMode: \\full)])\n\t],\n\tfoleyBanks: (),\n\tfoleyTriggers: []\n);\n)\n`,
      'utf8'
    );

    const outDir = path.join(tmpRoot, 'quiet_vox_out');
    const res = importLegacyElevenLabsAssets({
      sourceManifestPath: mf,
      outDir,
      stem: 'quiet_piece',
    });
    expect(res.gainStats.adjustedCount).toBe(1);
    expect(res.gainStats.maxAbsGainDb).toBeGreaterThan(15);
    const copiedWav = path.join(outDir, 'assets_el', 'quiet_piece', 'wavs', 'quiet_mc.wav');
    const afterMeas = measureWavLoudness(copiedWav);
    expect(afterMeas.truePeakDbfs).toBeGreaterThan(-1.5);
    expect(afterMeas.truePeakDbfs).toBeLessThan(-0.5);
    // 30-second windowed LUFS telemetry captures both 00:00–00:30 (t=5s) and 00:30–01:00 (t=42s)
    expect(res.loudnessProfile.byVoice[0].triggerCount).toBe(2);
    expect(res.loudnessProfile.windows30s.length).toBe(2);
    expect(res.loudnessProfile.windows30s[0].label).toBe('00:00–00:30');
    expect(res.loudnessProfile.windows30s[1].label).toBe('00:30–01:00');
    const promptTxt = formatAssetLoudnessTelemetryForPrompt(res.loudnessProfile, [{ vi: 0, name: 'MC Lead' }]);
    expect(promptTxt).toContain('-1.0 dBTP');
    expect(promptTxt).toContain('00:30–01:00');
    // Original source WAV is 100% byte-for-byte untouched
    expect(fs.readFileSync(quietWav).equals(beforeBytes)).toBe(true);
  });

  test('raw IdentityDictionary legacy manifests refuse implicit vi=0 or synthetic cue timestamps', () => {
    const dictText = `~veni[\\vc_veni] = "/tmp/fake.wav";`;
    // Must refuse when defaultVi is omitted (never silently mute vi=0)
    expect(() => parseLegacyDictManifestText(dictText, '')).toThrow(/REFUSED/i);
    // Must refuse when no real cue timestamps exist in legacyScdText
    expect(() => parseLegacyDictManifestText(dictText, '', 3)).toThrow(/REFUSED/i);
    // Must succeed cleanly when both explicit vi and real cue timestamps exist
    const ok = parseLegacyDictManifestText(dictText, '[42.5, \\vc_veni, 1.0]', 3);
    expect(ok.ownedVoiceIndices).toEqual([3]);
    expect(ok.vocalClips[0].vi).toBe(3);
    expect(ok.vocalClips[0].triggers[0].t0).toBe(42.5);
  });

  test('parseSc3AssetsManifestText extracts ownedVoiceIndices from vocalClips with nested triggers parens', () => {
    const scdText = `(\n~sc3Assets = (\n\tvocalSections: [],\n\tvocalClips: [\n\t\t(slug: "mc_1", vi: 5, muteMidi: true, dur: 2.0, onsets: [0], path: "/tmp/a.wav", triggers: [(t0: 1.0, amp: 1.0, pan: 0.0, rate: 1.0, dspMode: \\megaphone, cutMode: \\full), (t0: 5.0, amp: 1.0, pan: 0.0, rate: 1.0, dspMode: \\dry, cutMode: \\full)]),\n\t\t(slug: "gang_1", vi: 6, muteMidi: true, dur: 1.5, onsets: [0], path: "/tmp/b.wav", triggers: [(t0: 2.0, amp: 1.0, pan: 0.0, rate: 1.0, dspMode: \\dry, cutMode: \\full)])\n\t],\n\tfoleyBanks: (),\n\tfoleyTriggers: []\n);\n)\n`;
    const parsed = parseSc3AssetsManifestText(scdText);
    expect(parsed.ownedVoiceIndices).toEqual([5, 6]);
    expect(parsed.counts.vocalClips).toBe(2);
  });
});
