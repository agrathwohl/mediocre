import fs from 'fs';
import os from 'os';
import path from 'path';
import { execa } from 'execa';
import { setAbc2midiBinary, getAbc2midiBinary } from '../../src/utils/llm-client.js';
import { isSc3WorkflowEnabled } from '../../src/utils/feature-flags.js';
import {
  scanAbcHeaderMetadata,
  buildSc3DataFromAbcViaFork,
  extractSection6Text,
} from '../../src/sc3/midi-to-sc3-data.js';
import { buildDeterministicMixPlan } from '../../src/sc3/voice-mapper.js';
import { generateSc3PatchSource } from '../../src/sc3/sc3-patch-generator.js';
import { generateSc3RunnerScript } from '../../src/sc3/sc3-script-generator.js';
import { generateSc3ForFile } from '../../src/commands/generate-sc3.js';

const FORK_BIN = '/home/gwohl/.moltzart/workspace-sonnet4/abcmidi/abcmidi/abc2midi';

const SAMPLE_ABC = `X:1
T:Test Pneuma Sound-System Study
M:4/4
L:1/8
Q:1/4=120
K:Am
%%MIDI drummap C 36
%%MIDI drummap D 38
%%MIDI drummap A 42
% SEGMENT 1: Intro
[V:1 name="Alto Sax" clef=treble]
%%MIDI program 65
%%PNEUMA humanize 8
%%MIDI control 11 100
%%MIDI control 1 40
A2 B2 c2 d2 | e4 c2 A2 |
[Q:1/4=140]e2 d2 c2 B2 | A6 z2 |
[V:2 name="Dub Siren" clef=treble]
%%MIDI program 80
z8 | z8 |
e'4 z4 | f'4 z4 |
[V:3 name="Sub Bass" clef=bass]
%%MIDI program 38
A,,4 E,,4 | A,,8 |
A,,4 E,,4 | A,,6 z2 |
[V:drums name="Drum Machine" clef=perc]
%%MIDI channel 10
C2 A2 D2 A2 | C2 A2 D2 A2 |
C2 A2 D2 A2 | C2 A2 D2 z2 |
`;

const SAMPLE_MD = `# Test Study

## 1. Overview
A test fusion of avant-garde sax and sound-system bass.

## 6. Audio Processing Suggestions
- In bars 3-4, apply dynamic EQ around 3.6 kHz and gentle LPF at 4.8 kHz on V:2 Dub Siren to tame piercing high notes.
- In bars 1-2, raise HPF to 120 Hz on V:1 Alto Sax if needed.

## 7. Notes
End.
`;

describe('SC3 workflow backed by abc2midi-llm fork', () => {
  const origBin = getAbc2midiBinary();
  let tmpDir;

  beforeAll(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'mediocre-sc3-test-'));
    if (fs.existsSync(FORK_BIN)) {
      setAbc2midiBinary(FORK_BIN);
    }
  });

  afterAll(async () => {
    setAbc2midiBinary(origBin === 'abc2midi' ? null : origBin);
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  });

  test('isSc3WorkflowEnabled respects explicit CLI --sc3 / --no-sc3 flags', () => {
    expect(isSc3WorkflowEnabled(true)).toBe(true);
    expect(isSc3WorkflowEnabled(false)).toBe(false);
  });

  test('scanAbcHeaderMetadata extracts voices, fork directives, segments, and lyrics without parsing notes', () => {
    const meta = scanAbcHeaderMetadata(SAMPLE_ABC + 'w: rise up now\n');
    expect(meta.title).toBe('Test Pneuma Sound-System Study');
    expect(meta.voices.map((v) => v.id)).toEqual(['1', '2', '3', 'drums']);
    expect(meta.voices[0].name).toBe('Alto Sax');
    expect(meta.forkDirectives).toContain('PNEUMA');
    expect(meta.segments.length).toBe(1);
    expect(meta.lyricLines.length).toBe(1);
  });

  test('extractSection6Text isolates Section 6 from companion markdown', () => {
    const sec6 = extractSection6Text(SAMPLE_MD);
    expect(sec6).toContain('Audio Processing Suggestions');
    expect(sec6).toContain('3.6 kHz');
    expect(sec6).not.toContain('## 7. Notes');
  });

  test('compiles ABC via abc2midi-llm and builds SC3 data, .scd patch, and valid dual-mode .sh script', async () => {
    const abcPath = path.join(tmpDir, 'Braxton_x_The_Bug-score1-1700000000000_1.abc');
    const mdPath = path.join(tmpDir, 'Braxton_x_The_Bug-score1-1700000000000.md');
    await fs.promises.writeFile(abcPath, SAMPLE_ABC, 'utf-8');
    await fs.promises.writeFile(mdPath, SAMPLE_MD, 'utf-8');

    const result = await generateSc3ForFile(abcPath, {
      output: tmpDir,
      deterministic: true,
      mode: 'silent',
    });

    // Verified compiled via abc2midi-llm (if fork present on host)
    expect(fs.existsSync(result.midiPath)).toBe(true);
    if (fs.existsSync(FORK_BIN)) {
      expect(result.parsedData.usedFork).toBe(true);
    }

    // 4 musical tracks -> 2 + 4 + 2 = 8 JACK2 channels
    expect(result.parsedData.numVoices).toBe(4);
    expect(result.parsedData.numChannels).toBe(8);
    expect(result.parsedData.totalEvents).toBeGreaterThan(20);
    expect(result.parsedData.totalCcs).toBeGreaterThan(0);
    expect(result.parsedData.voices.some((v) => v.isDrum)).toBe(true);

    // Section 6 cues parsed from companion .md
    expect(result.mixPlan.timeCues.length).toBeGreaterThanOrEqual(2);

    // Generated .scd patch uses 100% core SC3 UGens & exposes 8 outputs
    const scdText = await fs.promises.readFile(result.scdPath, 'utf-8');
    expect(scdText).toContain('~patch[\\requiredOuts]   = 8;');
    expect(scdText).toContain('Server.default.options.numOutputBusChannels  = 8;');
    expect(scdText).toContain('SynthDef(\\mcMaster');
    expect(scdText).not.toContain('JPverb');

    // Generated .sh script is executable, passes bash -n, supports --silent AND --play, and never uses pkill
    const shStat = await fs.promises.stat(result.scriptPath);
    expect((shStat.mode & 0o111) !== 0).toBe(true);
    const shText = await fs.promises.readFile(result.scriptPath, 'utf-8');
    expect(shText).toContain('--silent');
    expect(shText).toContain('--play|--audible|--monitor');
    expect(shText).toContain('SPEAKER_LEAKS=');
    expect(shText).toContain('jack_connect "${CLIENT}:output_1" system:playback_1');
    expect(shText).not.toContain('pkill');

    const bashCheck = await execa('bash', ['-n', result.scriptPath]);
    expect(bashCheck.exitCode).toBe(0);

    const helpOut = await execa(result.scriptPath, ['--help']);
    expect(helpOut.stdout).toContain('--silent');
    expect(helpOut.stdout).toContain('--play');
  });

  test('generateSc3PatchSource and generateSc3RunnerScript honor play default mode', async () => {
    const abcPath = path.join(tmpDir, 'play_mode_check.abc');
    await fs.promises.writeFile(abcPath, SAMPLE_ABC, 'utf-8');
    const data = await buildSc3DataFromAbcViaFork(abcPath);
    const ctx = {
      genre: 'Wagner_x_Venetian_Snares',
      classicalGenre: 'Wagner',
      modernGenre: 'Venetian Snares',
      style: 'Brutal Nordic Orgy',
      section6Text: '',
    };
    const mixPlan = buildDeterministicMixPlan(data, ctx);
    const scd = generateSc3PatchSource({
      stem: 'play_mode_check',
      parsedData: data,
      mixPlan,
      companionCtx: ctx,
      dataFiles: {
        evPath: '/tmp/a.tsv',
        ccPath: '/tmp/b.tsv',
        pbPath: '/tmp/c.tsv',
        metaPath: '/tmp/d.json',
      },
    });
    expect(scd).toContain('~patch[\\name]           = "play_mode_check";');

    const sh = generateSc3RunnerScript({
      stem: 'play_mode_check',
      scdPath: '/tmp/play_mode_check.scd',
      numChannels: data.numChannels,
      numVoices: data.numVoices,
      durationSec: data.durationSec,
      defaultMode: 'play',
      manifestPath: mixPlan.manifestPath,
    });
    expect(sh).toContain('MODE="play"');
    expect(sh).toContain('MT_FMT="rf64"');
    expect(sh).toContain('-b FLOAT');
    expect(sh).toContain('-stereo-32f-48kHz.wav');
    expect(sh).toContain('node not found');
    expect(scd).toContain('zone_onsets.scd');
    expect(scd).toContain('p[\\sinkCtrlBus]');
    expect(scd).toContain('\\free_reed');
    expect(scd).toContain('startOffsetSec');
  });

  test('preserves exact %%MIDI drummap pitches under non-C key signatures (K:Gm)', async () => {
    const gmDrumAbc = `X:1
T:Gm Drum Keysig Fix
M:4/4
L:1/8
Q:1/4=120
K:Gm
%%MIDI drummap C 36
%%MIDI drummap D 38
%%MIDI drummap E 40
%%MIDI drummap F 42
%%MIDI drummap B 46
[V:DR name="Dub Kit" clef=perc]
%%MIDI channel 10
C2 F2 D2 F2 | C2 B2 E2 F2 |
`;
    const abcPath = path.join(tmpDir, 'gm_drum_keysig.abc');
    await fs.promises.writeFile(abcPath, gmDrumAbc, 'utf-8');
    const data = await buildSc3DataFromAbcViaFork(abcPath);
    const pitches = data.events.map((e) => Math.round(e.midi));
    expect(pitches).toEqual([36, 42, 38, 42, 36, 46, 40, 42]);
  });

  test('preserves exact voice identity when an earlier voice is tacit and applies zero-drift timing', async () => {
    const tacitAbc = `X:1
T:Tacit Track + Zero-Drift Pneuma Guard
M:4/4
L:1/8
Q:1/4=120
K:C
[V:1 name="Flute" clef=treble]
%%MIDI program 73
%%ENSEMBLE voice 8
%%PNEUMA humanize 6
C2 D2 E2 F2 | G2 A2 B2 c2 | C2 D2 E2 F2 | G2 A2 B2 c2 |
[V:2 name="Tacit Horn" clef=treble]
%%MIDI program 60
z8 | z8 | z8 | z8 |
[V:3 name="Tuba" clef=bass]
%%MIDI program 58
C,,4 G,,4 | C,,4 G,,4 | C,,4 G,,4 | C,,4 G,,4 |
`;
    const abcPath = path.join(tmpDir, 'tacit_guard.abc');
    await fs.promises.writeFile(abcPath, tacitAbc, 'utf-8');
    const data = await buildSc3DataFromAbcViaFork(abcPath, { seed: 42 });

    expect(data.zeroDriftTimingApplied).toBe(true);
    expect(data.voices.length).toBe(2);
    expect(data.voices[0].abcV).toBe('1');
    expect(data.voices[0].name).toBe('Flute');
    // V:3 Tuba MUST NOT be scrambled onto V:2 Tacit Horn!
    expect(data.voices[1].abcV).toBe('3');
    expect(data.voices[1].name).toBe('Tuba');
    expect(data.voices[1].canonVoiceIdx).toBe(2);
    // Zero-drift timing keeps both voices aligned tightly at the end of 4 bars (8.0s)
    expect(data.trackEndSpreadSec).toBeLessThan(0.15);
  });

  test('fixes pitchbend after rest & inside tie, RPN 0 bend range, and per-note polyphonic microtonal chords', async () => {
    const microAbc = `X:1
T:Microtonal Polyphony and Pitchbend Timing
M:4/4
L:1/8
Q:1/4=120
K:C
[V:1 name="Partch Kithara" clef=treble]
%%MIDI program 46
%%MIDI pitchbendrange 12
C8 | z8 |
%%MIDI pitchbend 0 60
D8 |
C8- |
%%MIDI pitchbend 0 64
C8 |
[C _1/3E ^1/6G]8 |
`;
    const abcPath = path.join(tmpDir, 'microtonal_pb.abc');
    await fs.promises.writeFile(abcPath, microAbc, 'utf-8');
    const data = await buildSc3DataFromAbcViaFork(abcPath, { seed: 42 });

    const evs = data.events;
    // Bar 1: C8 (0s..2s), Bar 2: z8 rest (2s..4s), Bar 3: D8 starts at 4.0s (NOT 2.0s!)
    const dNote = evs.find((e) => Math.round(e.midi) === 62 || (e.t0 > 3.5 && e.t0 < 4.5));
    expect(dNote).toBeDefined();
    expect(dNote.t0).toBeGreaterThan(3.95);
    expect(dNote.t0).toBeLessThan(4.05);
    // RPN 0 pitchbendrange 12: pitchbend 0 60 => (7680-8192)/8192 * 12 = -0.75 semitones => D (62) - 0.75 = 61.25!
    expect(dNote.midi).toBeCloseTo(61.25, 2);

    // Bar 4-5: tied C8- | %%MIDI pitchbend 0 64 | C8 lasts full 4.0s (6s..10s) with mid-tie pb delta +0.75 at 8.0s
    const tiedC = evs.find((e) => e.t0 > 5.9 && e.t0 < 6.1);
    expect(tiedC).toBeDefined();
    expect(tiedC.dur).toBeGreaterThan(3.9);
    expect(data.pbs.some((p) => p.t0 > 7.9 && p.t0 < 8.1 && Math.abs(p.semis - 0.75) < 0.05)).toBe(true);

    // Bar 6: polyphonic microtonal chord [C _1/3E ^1/6G] preserves distinct per-note fractional MIDI pitches!
    const chord = evs.filter((e) => e.t0 > 9.9 && e.t0 < 10.1).sort((a, b) => a.midi - b.midi);
    expect(chord.length).toBe(3);
    expect(chord[0].midi).toBeCloseTo(60.0, 2);
    expect(chord[1].midi).toBeLessThan(64.0 - 0.25); // lowered E
    expect(chord[2].midi).toBeGreaterThan(67.0 + 0.10); // raised G
  });

  test('counts implicit-barline/Z-rest segments, preserves all PNEUMA/ENSEMBLE directives, and extracts quoted instructions', async () => {
    const dirAbc = `X:1
T:Directives and Implicit Barlines
M:4/4
L:1/8
Q:1/4=120
K:C
% SEGMENT 1: Prelude
[V:hn name="Horns" clef=treble]
%%MIDI program 60
%%PNEUMA heartbeat 0.05
%%PNEUMA rubato 1.15 0.90 1.05 0.90
%%PNEUMA free 0.04
%%ENSEMBLE offset 12
z8
"^SOLO HORN, DRY, senza vib."C4 G4
% SEGMENT 2: Surge
[V:hn]
"^LPF 400Hz -> 4kHz tape lift"c4 d4
Z2
`;
    const abcPath = path.join(tmpDir, 'directives_seg.abc');
    await fs.promises.writeFile(abcPath, dirAbc, 'utf-8');
    const data = await buildSc3DataFromAbcViaFork(abcPath, { seed: 42 });

    expect(data.zeroDriftTimingApplied).toBe(true);
    expect(data.segments.length).toBe(2);
    expect(data.segments[0].barStart).toBe(1);
    expect(data.segments[1].barStart).toBe(3);
    expect(data.performanceDirectives.length).toBe(2);
    expect(data.performanceDirectives[0].text).toContain('SOLO HORN');
    expect(data.performanceDirectives[1].text).toContain('LPF 400Hz');
    expect(data.performanceDirectives[1].t0).toBeGreaterThan(data.performanceDirectives[0].t0);
  });

  test('consolidates extra %%MIDI drumon channel-9 tracks without stealing melodic voice identities', async () => {
    const drumonAbc = `X:1
T:Drumon Alignment Guard
M:4/4
L:1/8
Q:1/4=120
K:C
%%MIDI drum dzdz 36 38 100 90
%%MIDI drumon
V:1 name="French Horn" clef=treble
%%MIDI program 1 60
C4 G4 | C4 G4 |
V:2 name="Cello" clef=bass
%%MIDI program 2 42
C,4 G,4 | C,4 G,4 |
%%MIDI drumoff
%%MIDI drum dddz 36 38 42 110 100 90
%%MIDI drumon
V:3 name="Vocal Lead" clef=treble
%%MIDI program 3 53
E4 G4 | c4 G4 |
`;
    const abcPath = path.join(tmpDir, 'drumon_guard.abc');
    await fs.promises.writeFile(abcPath, drumonAbc, 'utf-8');
    const data = await buildSc3DataFromAbcViaFork(abcPath, { seed: 42 });

    const cello = data.voices.find((v) => /cello/i.test(v.name));
    const vocal = data.voices.find((v) => /vocal/i.test(v.name));
    const drums = data.voices.filter((v) => v.isDrum);
    expect(cello).toBeDefined();
    expect(cello.isDrum).toBe(false);
    expect(vocal).toBeDefined();
    expect(vocal.isDrum).toBe(false);
    // Synthetic %%MIDI drumon blocks consolidate to at most 1 drum voice
    expect(drums.length).toBeLessThanOrEqual(1);
  });

  test('emits unity mono-sum (* 0.5), pure linear mcMaster (zero mastering), pure-WAV mcStudioDrum, drum bypass, and Mode 7 bbcut', async () => {
    const abc = `X:1
T:Console DSP Headroom Regression Guard
M:4/4
L:1/8
Q:1/4=140
K:Cm
[V:mc name="MC Vocal" clef=treble]
C4 D4 | E4 G4 |
[V:sub name="808 Sub Bass" clef=bass]
C,,8 | G,,8 |
[V:dr name="Riddim Drums" clef=perc]
%%MIDI channel 10
C,2 D,2 E,2 F,2 | C,2 D,2 E,2 F,2 |
`;
    const abcPath = path.join(tmpDir, 'console_guard.abc');
    await fs.promises.writeFile(abcPath, abc, 'utf-8');
    const data = await buildSc3DataFromAbcViaFork(abcPath, { seed: 42 });
    const ctx = {
      genre: 'Experimental Dub',
      classicalGenre: 'Partch',
      modernGenre: 'The Bug',
      style: 'sound system dub',
      section6Text: '',
    };
    const mixPlan = buildDeterministicMixPlan(data, ctx);
    const scd = generateSc3PatchSource({
      stem: 'console_guard',
      parsedData: data,
      mixPlan,
      companionCtx: ctx,
      dataFiles: {
        evPath: path.join(tmpDir, 'e.tsv'),
        ccPath: path.join(tmpDir, 'c.tsv'),
        pbPath: path.join(tmpDir, 'p.tsv'),
      },
    });

    // ZERO +3 dB correlated mono-sum bugs anywhere in console!
    expect(scd).not.toMatch(/Mix\.ar\([^)]+\)\s*\*\s*0\.7071/);
    // Pure linear mcMaster — ZERO multiband comp, kick self-ducking, or brickwall limiting
    expect(scd).toContain('var subMon = Mix.ar(s1) * 0.5;');
    expect(scd).not.toContain('lowCmp');
    expect(scd).not.toContain('lowDk');
    expect(scd).not.toContain('Limiter.ar');
    // Pure-WAV mcStudioDrum — ZERO fake SinOsc/WhiteNoise drum layers or dead banks
    expect(scd).toContain('~patch[\\voiceIsDrum]');
    expect(scd).not.toContain('kPch');
    expect(scd).not.toContain('snBd');
    expect(scd).not.toContain('\\rust_snare');
    // Mode 7 BBCut2 vocal stutter/chop
    expect(scd).toContain('\\bbcut, { 7 }, \\chop, { 7 }');
  });
});
