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
    expect(sh).toContain('node not found');
    expect(scd).toContain('zone_onsets.scd');
    expect(scd).toContain('p[\\sinkCtrlBus]');
    expect(scd).toContain('\\free_reed');
    expect(scd).toContain('startOffsetSec');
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
});
