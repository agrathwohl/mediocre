/**
 * Regression tests for all bugs identified in the codebase & output audit.
 */

import fs from 'fs';
import path from 'path';
import { assembleAbcNotation, assembleSegment, formatVoiceNotes } from '../../src/agents/composition/index.js';
import { indexBars, createAbcEditSession, musicSkeleton } from '../../src/agents/workers/abc-edit-tools.js';
import { stripDrumContent, spliceDrumVoice } from '../../src/agents/workers/drum-specialist.js';
import { applyOrchestratorGates, buildOrchestratorContext } from '../../src/agents/orchestrator/index.js';
import { buildSessionData, buildResumeOptions } from '../../src/control/session-persistence.js';
import { analyzeAbcMidi, parseMidiBuffer, formatMidiReport } from '../../src/utils/midi-verifier.js';
import { validateAbcNotation, cleanAbcNotation } from '../../src/utils/validation.js';
import { cleanupAbc } from '../../src/utils/abc-cleanup.js';
import { countMeasures, extractMidiPrograms } from '../../src/utils/abc-parser.js';
import { extractSections, estimateDuration } from '../../src/utils/section-extractor.js';
import { repairJSONEscapes } from '../../src/utils/json-repair.js';
import { extractInstruments } from '../../src/commands/generate-abc.js';
import { barCounts } from '../../src/agents/shared/segments.js';

describe('Audit Bug Fixes — Regression Suite', () => {
  describe('1. Object-mode ABC assembly & barlines', () => {
    test('formatVoiceNotes appends barlines to measure arrays without breaking directives or existing bars', () => {
      const formatted = formatVoiceNotes([
        '%%MIDI control 11 80',
        'C2 D2 E2 F2',
        'G2 A2 B2 c2 |',
        'c4 G4 :|',
        '% comment line',
        'Q:1/4=140',
      ]);
      expect(formatted).toBe([
        '%%MIDI control 11 80',
        'C2 D2 E2 F2 |',
        'G2 A2 B2 c2 |',
        'c4 G4 :|',
        '% comment line',
        'Q:1/4=140',
      ].join('\n'));
    });

    test('assembleAbcNotation emits barlines, quoted voice names, perc channel 10 guard, and compiles cleanly', async () => {
      const abc = assembleAbcNotation({
        referenceNumber: 1,
        title: 'Barline Integrity Test',
        composer: 'Audit Suite',
        meter: '4/4',
        defaultNoteLength: '1/8',
        tempo: '1/4=120',
        key: 'Cm',
        midiExtensions: [
          { type: 'drummap', note: 'C', midiPitch: 36 },
          { type: 'drummap', note: 'D', midiPitch: 38 },
        ],
        voices: [
          {
            id: 'db',
            name: 'Solo Contrabass (dry)',
            clef: 'bass',
            midiProgram: 43,
            notes: ['C,2 G,,2 C,2 D,2', 'E,2 D,2 C,4'],
          },
          {
            id: 'drums',
            name: 'Kit',
            clef: 'perc',
            midiProgram: 0, // must NOT be emitted for perc
            notes: ['C2 D2 C2 D2', 'C2 D2 C2 D2'],
          },
        ],
      });

      expect(abc).toContain('[V:db name="Solo Contrabass (dry)" clef=bass]');
      expect(abc).toContain('[V:drums name="Kit" clef=perc]');
      expect(abc).toContain('C,2 G,,2 C,2 D,2 |');
      expect(abc).toContain('%%MIDI channel 10');
      expect(abc).not.toContain('[V:drums name="Kit" clef=perc]\n%%MIDI channel 10\n%%MIDI program');

      const val = await validateAbcNotation(abc);
      expect(val.isValid).toBe(true);
      const midi = await analyzeAbcMidi(abc);
      expect(midi.compiled).toBe(true);
      expect(midi.hasDrums).toBe(true);
      expect(midi.trackAlignmentRatio).toBe(1);
    });

    test('assembleSegment (seg > 1) emits barlines and applies perc safety guard', () => {
      const seg2 = assembleSegment(
        {
          meter: '4/4',
          defaultNoteLength: '1/8',
          voices: [
            { id: '1', midiProgram: 40, notes: ['C4 G4', 'A4 G4'] },
            { id: 'drums', clef: 'perc', midiProgram: 12, notes: ['C4 D4', 'C4 D4'] },
          ],
        },
        { segNum: 2, segName: 'Development', withHeader: false, hasHeaderDrumMap: false }
      );

      expect(seg2).toContain('% SEGMENT 2: Development');
      expect(seg2).toContain('C4 G4 |');
      expect(seg2).toContain('A4 G4 |');
      // Unmapped perc voice in segment 2 is safely converted to rests with barlines
      expect(seg2).toContain('z8 |\nz8 |');
      expect(seg2).not.toContain('%%MIDI program 12');
    });
  });

  describe('2. Deterministic abc-edit-tools (no abcjs crashes)', () => {
    const multiVoiceAbc = `X:1
T:Multi-Voice Edit Test
M:4/4
L:1/8
Q:1/4=120
K:C
V:1 name="Violin" clef=treble
V:2 name="Cello" clef=bass
% SEGMENT 1: Opening
[V:1]
%%MIDI program 40
C2 D2 E2 F2 | G2 A2 B2 c2 |
c2 B2 A2 G2 | F2 E2 D2 C2 |
[V:2]
%%MIDI program 42
C,4 G,4 | C,4 G,4 |
F,4 G,4 | C,8 |
`;

    test('indexBars handles multi-voice scores, %%MIDI insertions, and repeats without crashing', () => {
      const idx = indexBars(multiVoiceAbc);
      expect(idx.get('1').name).toBe('Violin');
      expect(idx.get('1').bars).toHaveLength(4);
      expect(idx.get('2').bars).toHaveLength(4);
    });

    test('ramp() is atomic, inserts linear CC ramps, updates stats accurately, and preserves musicSkeleton', async () => {
      const session = createAbcEditSession(multiVoiceAbc, 'test');

      const badRamp = await session.tools.ramp.execute({
        voice: '1', from_bar: 1, to_bar: 99, controller: 11, start: 40, end: 110,
      });
      expect(badRamp.error).toBeDefined();
      expect(session.stats.insertedLines).toBe(0);
      expect(session.getText()).toBe(multiVoiceAbc);

      const okRamp = await session.tools.ramp.execute({
        voice: '1', from_bar: 1, to_bar: 4, controller: 11, start: 40, end: 100,
      });
      expect(okRamp).toEqual({ ok: true, linesInserted: 4 });
      expect(session.stats.insertedLines).toBe(4);
      expect(session.getText()).toContain('%%MIDI control 11 40');
      expect(session.getText()).toContain('%%MIDI control 11 100');

      const dynRes = await session.tools.set_dynamic.execute({ voice: '2', bar: 2, mark: 'ff' });
      expect(dynRes.ok).toBe(true);
      expect(session.stats.dynamicsSet).toBe(1);

      const finalText = session.finish();
      expect(musicSkeleton(finalText)).toBe(musicSkeleton(multiVoiceAbc));
    });

    test('indexes real Bruckner x Ornette Coleman score (which previously crashed abcjs) and allows multi-voice ramps', async () => {
      const brucknerPath = path.resolve('test-bruckner-coleman/Bruckner_x_Ornette_Coleman-score1-1794380300821.abc');
      if (!fs.existsSync(brucknerPath)) return;
      const bruckner = fs.readFileSync(brucknerPath, 'utf8');
      const session = createAbcEditSession(bruckner, 'bruckner-test');
      for (const v of ['1', '2', '3', '4', '5', '6', '7', '8']) {
        const r = await session.tools.ramp.execute({
          voice: v, from_bar: 1, to_bar: 8, controller: 11, start: 50, end: 110,
        });
        expect(r.ok).toBe(true);
      }
      expect(() => session.finish()).not.toThrow();
    });
  });

  describe('3. Drum specialist bar counting & segment-preserving splice', () => {
    const segmentedNoBarlineAbc = `X:1
T:Segmented Piece
M:4/4
L:1/8
Q:1/4=120
K:Cm
% SEGMENT 1: Intro
[V:1 name="Strings" clef=treble]
%%MIDI program 48
C4 G4
D4 A4
% SEGMENT 2: Climax
[V:1]
E4 B4
F4 c4
G4 d4
`;

    test('stripDrumContent counts bars accurately across segments even on barless legacy files', () => {
      const res = stripDrumContent(segmentedNoBarlineAbc);
      expect(res.barCount).toBe(5);
      expect(res.segmentBarCounts).toEqual([2, 3]);
    });

    test('spliceDrumVoice inserts per-segment drum blocks with barlines and bar-targeted beatDirectives', async () => {
      const { strippedAbc, barCount, segmentBarCounts, meter, defaultNoteLength } = stripDrumContent(segmentedNoBarlineAbc);
      const spliced = spliceDrumVoice(
        strippedAbc,
        {
          drumMapEntries: [{ note: 'C', midiPitch: 36 }, { note: 'D', midiPitch: 38 }],
          beatDirectives: [
            { bar: 1, directive: 'beat 90 75 60 4' },
            { bar: 3, directive: 'beat 115 95 80 4' },
          ],
          notes: ['C2 D2 C2 D2', 'C2 D2 C2 D2', 'C2 D2 C2 D2', 'C2 D2 C2 D2', 'C2 D2 C2 D2'],
        },
        {
          allowedDrumNumbers: new Set([36, 38, 42]),
          barCount,
          segmentBarCounts,
          meter,
          defaultNoteLength,
        }
      );

      expect(spliced).toContain('[V:drums name="Drums" clef=perc]');
      expect(spliced).toContain('%%MIDI beat 90 75 60 4\nC2 D2 C2 D2 |');
      expect(spliced).toContain('% SEGMENT 2: Climax');
      expect(spliced).toContain('[V:drums]\n%%MIDI beat 115 95 80 4\nC2 D2 C2 D2 |');
    });
  });

  describe('4. Deterministic MIDI verifier', () => {
    test('detects voice desync and sub-audible octaves from compiled MIDI', async () => {
      const desyncedAbc = `X:1
T:Desync & Sub-Audible Test
M:4/4
L:1/8
Q:1/4=120
K:C
[V:1 name="Lead" clef=treble]
%%MIDI program 40
C2 D2 E2 F2 | G2 A2 B2 c2 | c2 B2 A2 G2 | F2 E2 D2 C2 |
[V:2 name="Sub" clef=bass]
%%MIDI program 43
D,,,,4 D,,,,4 |
`;
      const report = await analyzeAbcMidi(desyncedAbc);
      expect(report.compiled).toBe(true);
      expect(report.trackAlignmentRatio).toBeLessThan(0.5);
      expect(report.subAudibleNotes).toBeGreaterThan(0);
      expect(report.anomalies.some((a) => a.startsWith('VOICE_DESYNC'))).toBe(true);
      expect(report.anomalies.some((a) => a.startsWith('SUB_AUDIBLE_OCTAVES'))).toBe(true);
      expect(formatMidiReport(report)).toContain('Compiled MIDI duration');
    });

    test('parseMidiBuffer rejects non-MIDI buffers cleanly', () => {
      expect(parseMidiBuffer(Buffer.from('not a midi')).error).toBeDefined();
    });
  });

  describe('5. Orchestrator gates, context forwarding, and session persistence', () => {
    test('applyOrchestratorGates blocks action="done" when abc2midiErrors or high-priority duration recs exist', () => {
      const abc = `X:1\nT:T\nM:4/4\nL:1/8\nK:C\n% SEGMENT 1: A\n[V:1]\nC8 |\n`;
      const errOverridden = applyOrchestratorGates(
        { action: 'done', agent: 'composition', directive: 'done' },
        { currentAbc: abc, abc2midiErrors: ['Error in line-char 7-0 : Bad pitch'], qaFeedback: [] }
      );
      expect(errOverridden.action).toBe('invoke');
      expect(errOverridden.agent).toBe('composition');

      const durOverridden = applyOrchestratorGates(
        { action: 'done', agent: 'ornamentation', directive: 'done' },
        {
          currentAbc: abc,
          abc2midiErrors: [],
          qaFeedback: [{ priority: 'high', category: 'duration', action: 'Expand piece to 3 minutes' }],
        }
      );
      expect(durOverridden.action).toBe('invoke');
      expect(durOverridden.agent).toBe('composition');
      expect(durOverridden.directive).toContain('Expand piece');
    });

    test('buildOrchestratorContext forwards all QA sub-scores, verdict, issues, and MIDI telemetry', () => {
      const ctx = buildOrchestratorContext({
        musicalContext: { metadata: { style: 'weird' }, analysis: 'Detailed analysis' },
        workHistory: [],
        qaResult: {
          verdict: 'needs_revision',
          scores: { technical: 8, musical: 6, techniqueFidelity: 3, fusionStrategy: 4 },
          issues: { technical: [], musical: [{ severity: 'major', description: 'Weak counterpoint' }], fusion: [] },
          recommendations: [{ priority: 'high', category: 'fusion', action: 'Strengthen modern half' }],
          summary: 'Needs work',
        },
        midiMetrics: {
          compiled: true, durationSeconds: 185, noteCount: 1200, trackCount: 5, activeTracks: 4, emptyTracks: 0,
          channelsUsed: 4, uniquePrograms: 4, hasDrums: true, drumPitchCount: 6, trackAlignmentRatio: 0.99,
          stuckNotes: 0, velocityMin: 40, velocityMax: 110, velocityStdDev: 20, uniqueVelocities: 15,
          tempoChanges: 2, ccVolExpr: 30, ccOtherExpressive: 10, pitchBends: 0, minPitch: 36, maxPitch: 84,
          outOfPianoRangeNotes: 0, subAudibleNotes: 0, textAnnotations: 5, ignoredDecorations: 0, anomalies: [],
        },
      });
      expect(ctx.qaFeedbackSummary).toContain('VERDICT: NEEDS_REVISION');
      expect(ctx.qaFeedbackSummary).toContain('techniqueFidelity: 3/10');
      expect(ctx.qaFeedbackSummary).toContain('fusionStrategy: 4/10');
      expect(ctx.qaFeedbackSummary).toContain('Weak counterpoint');
      expect(ctx.midiMetricsSummary).toContain('185s');
    });

    test('session-persistence preserves drumPrescription, drumSpecialistResult, currentIteration, and additive maxIterations', () => {
      const drumPrescription = { drumKit: [{ gm: 36, name: 'Kick', role: 'foundation' }], patternGuidance: 'breakcore' };
      const drumSpecialistResult = { accepted: true, preScore: 7.0, postScore: 7.8 };
      const data = buildSessionData({
        abcFilePath: '/tmp/piece.abc',
        currentAbc: 'X:1\n',
        originalAbc: 'X:1\n',
        genres: { classical: 'Bach', modern: 'Autechre', hybrid: 'Bach_x_Autechre' },
        musicalContext: null,
        selectedSoundfonts: ['GeneralUser GS v1.471.sf2'],
        drumPrescription,
        drumSpecialistResult,
        iteration: 3,
        maxIterations: 5,
        workHistory: [],
        sessionLog: [],
        lastQaResult: null,
        lastAbc2midiWarnings: [],
        lastAbc2midiErrors: [],
        humanDirectives: [],
        exitReason: 'quit',
        writtenPaths: [],
      });

      expect(data.drumPrescription).toEqual(drumPrescription);
      expect(data.drumSpecialistResult).toEqual(drumSpecialistResult);

      const resumeOpts = buildResumeOptions(data, { maxIterations: 4 });
      expect(resumeOpts.drumPrescription).toEqual(drumPrescription);
      expect(resumeOpts.maxIterations).toBe(4); // additive, not double-counted
      expect(resumeOpts.resumeState.currentIteration).toBe(3);
    });
  });

  describe('6. Parsers, cleaners, GM 0-based indexing, and JSON repair', () => {
    test('extractInstruments uses 0-based GM indexing (0 = Acoustic Grand Piano, 40 = Violin)', () => {
      const abc = `X:1\nT:GM\nM:4/4\nK:C\n[V:1]\n%%MIDI program 0\nC8 |\n[V:2]\n%%MIDI program 40\nG8 |\n`;
      const instruments = extractInstruments(abc);
      expect(instruments).toContain('Acoustic Grand Piano');
      expect(instruments).toContain('Violin');
      expect(extractMidiPrograms(abc).map(p => p.name)).toEqual(['Acoustic Grand Piano', 'Violin']);
    });

    test('cleanupAbc does not mangle inline fields, quoted words, or mixed-duration chords', () => {
      const raw = `X:1\nT:Cleanup\nM:4/4\nL:1/8\nK:C\n[V:1]\n[I:MIDI program 40] "coda" [C4E4G4] [CE4G4] |`;
      const { cleaned } = cleanupAbc(raw);
      expect(cleaned).toContain('[I:MIDI program 40]');
      expect(cleaned).toContain('"coda"');
      expect(cleaned).toContain('[CEG]4');
      expect(cleaned).toContain('[CE4G4]');
    });

    test('countMeasures and section-extractor handle multi-voice segmented scores with Z rests and tempo changes', () => {
      const abc = `X:1
T:Multi-Voice Sections
M:4/4
L:1/8
Q:1/4=120
K:C
% SECTION I: Opening
[V:1 name="Violin" clef=treble]
C8 | D8 | E8 | F8 |
[V:2 name="Cello" clef=bass]
Z4 |
% SECTION II: Faster
[V:1]
[Q:1/4=240]
G8 | A8 | B8 | c8 |
[V:2]
C,8 | D,8 | E,8 | F,8 |
`;
      expect(countMeasures(abc)).toBe(8);
      const sections = extractSections(abc);
      expect(sections).toHaveLength(2);
      expect(sections[0].measureStart).toBe(0);
      expect(sections[0].startTime).toBe(0);
      // 4 bars of 4/4 at 120 BPM = 8.0 seconds (NOT 16s from summing 2 voices!)
      expect(sections[1].measureStart).toBe(4);
      expect(sections[1].startTime).toBeCloseTo(8.0, 2);
      // Total duration: 4 bars at 120 BPM (8s) + 4 bars at 240 BPM (4s) = 12s
      expect(estimateDuration(abc)).toBeCloseTo(12.0, 2);
    });

    test('repairJSONEscapes escapes invalid \\u sequences while keeping valid \\uXXXX and \\\\', () => {
      const bad = '{"art": "\\uXYZ \\u0041 \\\\n \\d"}';
      const repaired = repairJSONEscapes(bad);
      const parsed = JSON.parse(repaired);
      expect(parsed.art).toBe('\\uXYZ A \\n \\d');
    });

    test('barCounts matches voice bars cleanly across barlined and multi-bar rest segments', () => {
      const hdr = 'X:1\nT:T\nM:4/4\nL:1/8\nK:C';
      const seg = '% SEGMENT 1: A\n[V:1 name="Lead"]\nC8 |\nD8 |\nE8 |\n[V:2 name="Bass"]\nZ3 |';
      const counts = barCounts(hdr, seg);
      expect(counts.get('1')).toBe(3);
      expect(counts.get('2')).toBe(3);
    });
  });
});
