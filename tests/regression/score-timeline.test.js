import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import {
  quarterBeatsPerBar,
  solveBarGrid,
  mapTimeToBarBeat,
  detectTimelineFormat,
  mergeWordWindows,
  buildSpottingSheetFromFile,
  buildContinuousSegmentPlan,
  extractLastBarsAbc,
  formatSpottingSheetMarkdown,
  formatCuePromptConstraints,
} from '../../src/utils/timeline-schema.js';
import { analyzeAbcMidi, verifyCueTiming } from '../../src/utils/midi-verifier.js';
import { applyOrchestratorGates } from '../../src/agents/orchestrator/index.js';
import {
  assembleSegment,
  buildTacetSegment,
  buildDrumMapTable,
} from '../../src/agents/composition/index.js';
import { barCounts } from '../../src/agents/shared/segments.js';
import { filterCues, parseGenreSpec } from '../../src/commands/score-timeline.js';

describe('Timeline-driven scoring (timeline-schema, cue timing gate, score-timeline)', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mediocre-score-timeline-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('solveBarGrid & mapTimeToBarBeat', () => {
    test('solves exact bar counts and BPMs within tight tolerance across diverse durations and meters', () => {
      for (const dur of [8.2, 14.78, 17.703, 26.93, 48.5]) {
        const grid = solveBarGrid(dur, { meter: '4/4', preferredBpm: 96 });
        expect(grid.bars).toBeGreaterThanOrEqual(1);
        expect(grid.tempo).toMatch(/^1\/4=\d+$/);
        expect(Math.abs(grid.driftSec)).toBeLessThanOrEqual(0.35);
      }

      const waltz = solveBarGrid(18.0, { meter: '3/4', preferredBpm: 90 });
      expect(quarterBeatsPerBar('3/4')).toBe(3);
      expect(Math.abs(waltz.driftSec)).toBeLessThanOrEqual(0.25);

      const compound = solveBarGrid(20.0, { meter: '6/8', preferredBpm: 90 });
      expect(quarterBeatsPerBar('6/8')).toBe(3);
      expect(Math.abs(compound.driftSec)).toBeLessThanOrEqual(0.25);
    });

    test('maps second offsets into 1-based Bar and Beat coordinates', () => {
      // At 120 BPM in 4/4: 1 beat = 0.5s, 1 bar = 2.0s
      expect(mapTimeToBarBeat(0, '4/4', 120)).toEqual({ bar: 1, beat: 1 });
      expect(mapTimeToBarBeat(0.5, '4/4', 120)).toEqual({ bar: 1, beat: 2 });
      expect(mapTimeToBarBeat(2.0, '4/4', 120)).toEqual({ bar: 2, beat: 1 });
      expect(mapTimeToBarBeat(3.25, '4/4', 120)).toEqual({ bar: 2, beat: 3.5 });
      expect(mapTimeToBarBeat(99, '4/4', 120, 8)).toEqual({ bar: 8, beat: 4 });
    });
  });

  describe('mergeWordWindows', () => {
    test('merges adjacent words into continuous dialogue pockets and separates pauses', () => {
      const words = [
        { w: 'Boom,', s: 8.5, e: 8.9 },
        { w: 'chick.', s: 8.95, e: 9.3 },
        { w: 'Silence', s: 12.0, e: 12.5 },
        { w: 'breaks.', s: 12.6, e: 13.1 },
      ];
      const windows = mergeWordWindows(words, 0.75);
      expect(windows).toHaveLength(2);
      expect(windows[0]).toEqual({ startSec: 8.5, endSec: 9.3, text: 'Boom, chick.' });
      expect(windows[1]).toEqual({ startSec: 12.0, endSec: 13.1, text: 'Silence breaks.' });
    });
  });

  describe('Generic timeline.json ingestion', () => {
    test('extracts intro, pages, outro, hit-point bar/beat coordinates, speech pockets, and actors directly from timeline.json', () => {
      const tlPath = path.join(tmpDir, 'timeline.json');
      const tl = {
        fps: 30,
        duration: 72.0,
        intro: { fade_in: [0.0, 1.2], title_narr: 2.0, open: [4.5, 1.5], zoom: [6.0, 1.0] },
        pages: [
          {
            id: 1,
            live: 6.0,
            narr: 8.0,
            end: 24.0,
            words: [
              { w: 'Boom,', s: 8.0, e: 8.5 },
              { w: 'chick.', s: 8.6, e: 9.1 },
              { w: 'Then', s: 12.0, e: 12.4 },
              { w: 'quiet.', s: 12.5, e: 13.2 },
            ],
            acts: [{ who: 'lead', s: 8.0, e: 9.2, env: [0.1, 0.95, 0.4] }],
            cues: [
              { name: 'kick', t: 8.0 },
              { name: 'hat', t: 8.6 },
            ],
            turn: [24.0, 0.95],
          },
          {
            id: 2,
            live: 24.95,
            narr: 26.15,
            end: 45.0,
            words: [
              { w: 'Click', s: 29.0, e: 29.4 },
              { w: 'clack.', s: 31.0, e: 31.5 },
            ],
            acts: [{ who: 'speaker_a', s: 34.0, e: 36.5, env: [0.2, 0.8] }],
            cues: [{ name: 'click', t: 29.0 }],
            turn: [45.0, 0.95],
          },
        ],
        outro: { back_live: 45.95, bonus_turn: [50.0, 0.95], bonus_live: 50.95, bonus_song: 52.0, fade_out: [70.5, 1.5] },
        bonus: { song_end: 70.0, tutti: 60.0, applause: [69.5, 71.5], acts: [{ who: 'all', s: 52.0, e: 70.0, env: [0.5, 1.0] }] },
      };
      fs.writeFileSync(tlPath, JSON.stringify(tl));

      expect(detectTimelineFormat(tl)).toBe('timeline');

      const { sheet } = buildSpottingSheetFromFile(tlPath);
      expect(sheet.sourceFormat).toBe('timeline');
      expect(sheet.profile).toBe('underscore');
      expect(sheet.mode).toBe('continuous');
      expect(sheet.hasSpeech).toBe(true);
      // Intro + Page 1 + Page 2 + Outro (bonus excluded by default)
      expect(sheet.cues.map((c) => c.name)).toEqual(['Intro / Title', 'Scene 1', 'Scene 2', 'Outro / Closing']);

      const p1 = sheet.cues[1];
      expect(p1.startSec).toBe(6);
      expect(p1.endSec).toBe(24);
      expect(p1.hitPoints.map((h) => h.name)).toEqual(['kick', 'hat', 'page_turn']);
      expect(p1.hitPoints[0].bar).toBeGreaterThanOrEqual(1);
      expect(p1.speechWindows).toHaveLength(2);
      expect(p1.actors[0]).toMatchObject({ who: 'lead', peakEnergy: 0.95 });

      // Include bonus when requested
      const withBonus = buildSpottingSheetFromFile(tlPath, { includeBonus: true });
      expect(withBonus.sheet.cues.map((c) => c.name)).toContain('Bonus Finale');

      // Format prompt constraints & markdown cleanly
      const promptBlock = formatCuePromptConstraints(p1, sheet);
      expect(promptBlock).toContain('ANTI-DRIFT MANDATE');
      expect(promptBlock).toContain('UNDERSCORE DISCIPLINE');
      expect(promptBlock).toContain('kick');

      const md = formatSpottingSheetMarkdown(sheet);
      expect(md).toContain('# Spotting Sheet:');
      expect(md).toContain('Scene 1');

      // Round-trip edited spotting-sheet.json (with a manual tacet cue)
      const edited = { ...sheet, cues: sheet.cues.map((c, i) => (i === 2 ? { ...c, kind: 'tacet' } : c)) };
      const editedPath = path.join(tmpDir, 'spotting-sheet.json');
      fs.writeFileSync(editedPath, JSON.stringify(edited));
      const reloaded = buildSpottingSheetFromFile(editedPath);
      expect(reloaded.sourceFormat).toBe('spotting-sheet');
      expect(reloaded.sheet.cues[2].kind).toBe('tacet');
    });
  });

  describe('choreography.v1.1.json + Ghostty ingestion (visuals -> score)', () => {
    test('builds concert/continuous spotting sheet from Ghostty shader scenes and visual-impact actions', () => {
      const choreoPath = path.join(tmpDir, 'piece-choreography.v1.1.json');
      const ghosttyPath = path.join(tmpDir, 'piece-choreography.v1.1.ghostty.json');

      fs.writeFileSync(choreoPath, JSON.stringify({
        metadata: { title: 'Chopper Visual Study', duration: 60, bpm: 120, fps: 60 },
        templates: { objects: { h1: { shape: '▲' } } },
        timeline: [
          {
            label: 'Atomic Flash',
            trigger: { type: 'time', at: 2 },
            actions: [
              { type: 'spawn', objectId: 'flash', template: 'h1', position: { x: 640, y: 360 } },
              { type: 'transform', objectId: 'flash', effect: 'explode', duration: 1 },
            ],
          },
          {
            label: 'Zenith Burst',
            trigger: { type: 'time', at: 35 },
            actions: [
              { type: 'formation', objectIds: ['flash'], pattern: 'burst', radius: 300, duration: 2 },
              { type: 'move', objectId: 'flash', mode: 'teleport', to: { x: 200, y: 200 } },
            ],
          },
        ],
      }));

      fs.writeFileSync(ghosttyPath, JSON.stringify({
        shaders: { s1: 's1.glsl', s2: 's2.glsl' },
        timeline: [
          { at: 0, label: 'Tarmac Opening', backgroundShader: 's1' },
          { at: 30, label: 'Zenith Flight', backgroundShader: 's2' },
        ],
      }));

      const { sheet } = buildSpottingSheetFromFile(choreoPath);
      expect(sheet.sourceFormat).toBe('choreography-v1.1');
      expect(sheet.profile).toBe('concert');
      expect(sheet.mode).toBe('continuous');
      expect(sheet.hasSpeech).toBe(false);
      expect(sheet.cues).toHaveLength(2);
      expect(sheet.cues[0].name).toBe('Tarmac Opening');
      expect(sheet.cues[0].hitPoints.map((h) => h.name)).toContain('fx:explode');
      expect(sheet.cues[1].name).toBe('Zenith Flight');
      expect(sheet.cues[1].hitPoints.map((h) => h.name)).toEqual(expect.arrayContaining(['formation:burst', 'teleport']));
    });
  });

  describe('verifyCueTiming & orchestrator cue-timing gate', () => {
    test('passes synced MIDI within tolerance and blocks done on duration mismatch or inter-track drift', () => {
      const good = verifyCueTiming(
        { compiled: true, noteCount: 120, durationSeconds: 18.2, activeTracks: 5, trackAlignmentRatio: 0.995 },
        { targetDurationSec: 18.0, toleranceSec: 0.75 }
      );
      expect(good.passed).toBe(true);

      const drifted = verifyCueTiming(
        { compiled: true, noteCount: 120, durationSeconds: 18.1, activeTracks: 5, trackAlignmentRatio: 0.84 },
        { targetDurationSec: 18.0, toleranceSec: 0.75 }
      );
      expect(drifted.passed).toBe(false);
      expect(drifted.issues.join(' ')).toMatch(/Inter-track drift/);

      const wrongLen = verifyCueTiming(
        { compiled: true, noteCount: 120, durationSeconds: 24.5, activeTracks: 5, trackAlignmentRatio: 1.0 },
        { targetDurationSec: 18.0, toleranceSec: 0.75 }
      );
      expect(wrongLen.passed).toBe(false);
      expect(wrongLen.issues.join(' ')).toMatch(/too long/);

      const gated = applyOrchestratorGates(
        { action: 'done', reasoning: 'Looks fine' },
        { currentAbc: 'X:1\nT:Test\nM:4/4\nL:1/8\nQ:1/4=120\nK:C\n[V:1]\nC2 D2 E2 F2 |', cueTimingCheck: drifted }
      );
      expect(gated.action).toBe('invoke');
      expect(gated.agent).toBe('composition');
      expect(gated.directive).toMatch(/cue timing lock failure/i);
    });
  });

  describe('CLI & helper functions', () => {
    test('parseGenreSpec and filterCues work cleanly', () => {
      expect(parseGenreSpec({ genre: 'prokofiev_x_chamber_jazz' })).toEqual({
        classical: 'prokofiev',
        modern: 'chamber_jazz',
        hybrid: 'prokofiev_x_chamber_jazz',
      });
      const cues = [{ index: 1, id: 'cue_01' }, { index: 2, id: 'cue_02' }, { index: 3, id: 'cue_03' }];
      expect(filterCues(cues, '1,cue_03').map((c) => c.index)).toEqual([1, 3]);
    });

    test('CLI score-timeline --spotting-only generates spotting-sheet.json and spotting-sheet.md', () => {
      const tlPath = path.join(tmpDir, 'mini-timeline.json');
      const outDir = path.join(tmpDir, 'out');
      fs.writeFileSync(tlPath, JSON.stringify({
        fps: 30,
        duration: 20,
        pages: [{ id: 1, live: 0, narr: 1.5, end: 20, words: [{ w: 'Hello', s: 1.5, e: 2.0 }], acts: [], cues: [{ name: 'ding', t: 5.0 }] }],
      }));

      execFileSync('node', ['src/index.js', 'score-timeline', tlPath, '--spotting-only', '-o', outDir], {
        cwd: process.cwd(),
        encoding: 'utf8',
      });

      expect(fs.existsSync(path.join(outDir, 'spotting-sheet.json'))).toBe(true);
      expect(fs.existsSync(path.join(outDir, 'spotting-sheet.md'))).toBe(true);
      const saved = JSON.parse(fs.readFileSync(path.join(outDir, 'spotting-sheet.json'), 'utf8'));
      expect(saved.cues).toHaveLength(1);
      expect(saved.mode).toBe('continuous');
      expect(saved.cues[0].hitPoints[0].name).toBe('ding');
    });
  });

  describe('Continuous drift-compensated segmented scoring & multi-tempo MIDI verification', () => {
    test('buildContinuousSegmentPlan eliminates cumulative gap drift, marks tacet deterministically, and adds handoffs', () => {
      const sheet = {
        version: '1.0',
        title: 'Drift Lock Test',
        sourcePath: 'test.json',
        sourceFormat: 'timeline',
        profile: 'underscore',
        mode: 'continuous',
        fps: 30,
        totalDurationSec: 80.0,
        hasSpeech: true,
        musicalBrief: 'Test brief',
        cues: [
          {
            id: 'cue_01', index: 1, name: 'Opening', kind: 'music',
            startSec: 0, endSec: 24.25, targetDurSec: 24.25,
            meter: '4/4', tempo: '1/4=119', bpm: 119, bars: 12, actualDurSec: 24.2, driftSec: -0.05,
            key: 'C', mood: 'warm', energy: 0.5, speechRatio: 0.5, sceneIds: ['0'],
            textSummary: 'Opening', brief: 'Opening', hitPoints: [{ timeSec: 8.5, offsetSec: 8.5, bar: 5, beat: 1, name: 'kick', kind: 'cue' }],
            speechWindows: [], actors: [], segments: [],
          },
          {
            // 0.95s gap after cue_01 (24.25 -> 25.20)
            id: 'cue_02', index: 2, name: 'Quiet Silence', kind: 'tacet',
            startSec: 25.2, endSec: 43.0, targetDurSec: 17.8,
            meter: '4/4', tempo: '1/4=60', bpm: 60, bars: 0, actualDurSec: 0, driftSec: 0,
            key: 'C', mood: 'silence / tacet', energy: 0, speechRatio: 0.5, sceneIds: ['1'],
            textSummary: 'Very quiet', brief: 'Complete silence', hitPoints: [], speechWindows: [], actors: [], segments: [],
          },
          {
            // 0.95s gap after cue_02 (43.0 -> 43.95)
            id: 'cue_03', index: 3, name: 'Waltz Bloom', kind: 'music',
            startSec: 43.95, endSec: 80.0, targetDurSec: 36.05,
            meter: '3/4', tempo: '1/4=120', bpm: 120, bars: 24, actualDurSec: 36.0, driftSec: -0.05,
            key: 'F', mood: 'luminous', energy: 0.7, speechRatio: 0.3, sceneIds: ['2'],
            textSummary: 'Bloom', brief: 'Bloom', hitPoints: [], speechWindows: [], actors: [], segments: [],
          },
        ],
      };
      const ensemble = {
        title: 'Drift Lock Test',
        key: 'C',
        styleNotes: 'Chamber jazz',
        voices: [
          { id: 'pno', name: 'Piano', clef: 'treble', midiProgram: 0, role: 'harmony' },
          { id: 'bass', name: 'Bass', clef: 'bass', midiProgram: 32, role: 'bass' },
        ],
      };

      const { segmentPlan, totalTargetSec, totalCompiledSec, segmentTimings } = buildContinuousSegmentPlan(sheet, ensemble);
      expect(totalTargetSec).toBe(80);
      expect(Math.abs(totalCompiledSec - totalTargetSec)).toBeLessThanOrEqual(0.25);
      // Tacet segment is deterministic
      const tacetSeg = segmentPlan.segments.find((s) => s.cueId === 'cue_02');
      expect(tacetSeg.isTacet).toBe(true);
      expect(tacetSeg.bars).toBeGreaterThanOrEqual(1);
      // Incoming & outgoing handoffs present
      expect(segmentPlan.segments[0].brief).toContain('OUTGOING TRANSITION');
      expect(segmentPlan.segments[0].brief).toContain('SILENCE / TACET');
      const bloomSeg = segmentPlan.segments.find((s) => s.cueId === 'cue_03');
      expect(bloomSeg.brief).toContain('INCOMING TRANSITION');
      expect(bloomSeg.meter).toBe('3/4');
      expect(bloomSeg.key).toBe('F');
      // Cumulative boundary drift stays tiny
      for (const st of segmentTimings) {
        expect(Math.abs(st.driftSec)).toBeLessThanOrEqual(0.35);
      }
    });

    test('assembleSegment + buildTacetSegment + analyzeAbcMidi keep exact duration across mixed M:/K:/Q: segments', async () => {
      const voices = [
        { id: 'pno', name: 'Piano', clef: 'treble', midiProgram: 0 },
        { id: 'bass', name: 'Bass', clef: 'bass', midiProgram: 32 },
      ];
      const seg1 = assembleSegment(
        {
          referenceNumber: 1, title: 'Multi-Meter Lock', meter: '4/4', defaultNoteLength: '1/8', tempo: '1/4=120', key: 'C',
          voices: [
            { ...voices[0], notes: ['C2 E2 G2 c2', 'C2 E2 G2 c2', 'C2 E2 G2 c2', 'C2 E2 G2 c2'] },
            { ...voices[1], notes: ['C,4 G,4', 'C,4 G,4', 'C,4 G,4', 'C,4 G,4'] },
          ],
        },
        { segNum: 1, segName: 'Opening (8s)', withHeader: true }
      );
      const seg2 = assembleSegment(
        {
          referenceNumber: 1, title: 'Multi-Meter Lock', meter: '2/4', defaultNoteLength: '1/8', tempo: '1/4=90', key: 'F',
          voices: [
            { ...voices[0], notes: ['F2 A2', 'B2 c2', 'F2 A2', 'B2 c2', 'F2 A2', 'B2 c2'] },
            { ...voices[1], notes: ['F,4', 'B,,4', 'F,4', 'B,,4', 'F,4', 'B,,4'] },
          ],
        },
        {
          segNum: 2, segName: 'Grumbo 2/4 (8s)', withHeader: false,
          segmentChanges: { meter: '2/4', unitNoteLength: '1/8', key: 'F', tempo: '1/4=90', meterChanged: true, keyChanged: true, tempoChanged: true },
        }
      );
      const seg3 = buildTacetSegment({
        segNum: 3, segName: 'Silence (8s)', voices, bars: 4,
        meter: '4/4', unitNoteLength: '1/8', key: 'C', tempo: '1/4=120',
        prevMeter: '2/4', prevKey: 'F', prevTempo: '1/4=90',
      });
      const seg4 = assembleSegment(
        {
          referenceNumber: 1, title: 'Multi-Meter Lock', meter: '3/4', defaultNoteLength: '1/8', tempo: '1/4=90', key: 'Ab',
          voices: [
            { ...voices[0], notes: ['A2 c2 e2', 'A2 c2 e2', 'A2 c2 e2', 'A2 c2 e2'] },
            { ...voices[1], notes: ['A,6', 'E,6', 'A,6', 'E,6'] },
          ],
        },
        {
          segNum: 4, segName: 'Waltz Ab (8s)', withHeader: false,
          segmentChanges: { meter: '3/4', unitNoteLength: '1/8', key: 'Ab', tempo: '1/4=90', meterChanged: true, keyChanged: true, tempoChanged: true },
        }
      );

      const header = seg1.slice(0, seg1.indexOf('% SEGMENT 1:')).trimEnd();
      expect([...barCounts(header, seg2).values()]).toEqual([6, 6]);
      expect([...barCounts(header, seg3).values()]).toEqual([4, 4]);
      expect([...barCounts(header, seg4).values()]).toEqual([4, 4]);

      const fullAbc = [seg1, seg2, seg3, seg4].join('\n');
      const metrics = await analyzeAbcMidi(fullAbc);
      expect(metrics.compiled).toBe(true);
      // Must be ~32.0s (NOT 61.4s from phantom Track 0 padding!)
      expect(Math.abs(metrics.durationSeconds - 32.0)).toBeLessThanOrEqual(0.25);
      expect(metrics.trackAlignmentRatio).toBeGreaterThanOrEqual(0.99);
    });

    test('buildDrumMapTable prioritizes foundation (kick/snare) first and never drops them via falsy 0', () => {
      const kit = [
        { gm: 69, name: 'Cabasa', role: 'color' },
        { gm: 70, name: 'Maracas', role: 'color' },
        { gm: 76, name: 'Hi Wood Block', role: 'color' },
        { gm: 77, name: 'Low Wood Block', role: 'color' },
        { gm: 80, name: 'Mute Triangle', role: 'color' },
        { gm: 81, name: 'Open Triangle', role: 'color' },
        { gm: 42, name: 'Closed Hi-Hat', role: 'timekeeping' },
        { gm: 44, name: 'Pedal Hi-Hat', role: 'timekeeping' },
        { gm: 51, name: 'Ride 1', role: 'timekeeping' },
        { gm: 59, name: 'Ride 2', role: 'timekeeping' },
        { gm: 37, name: 'Side Stick', role: 'timekeeping' },
        { gm: 53, name: 'Ride Bell', role: 'accent' },
        { gm: 41, name: 'Low Floor Tom', role: 'accent' },
        { gm: 45, name: 'Low Tom', role: 'accent' },
        { gm: 35, name: 'Acoustic Bass Drum', role: 'foundation' },
        { gm: 38, name: 'Acoustic Snare', role: 'foundation' },
      ];
      const table = buildDrumMapTable(kit);
      expect(table).toHaveLength(14);
      expect(table[0].gm).toBe(35);
      expect(table[1].gm).toBe(38);
      expect(table[0].abcNote).toBe('C');
      expect(table[1].abcNote).toBe('D');

      // Segment 1 assembly must emit ALL prescribed drumMapTable entries even if the
      // model only listed a subset in midiExtensions, preventing later segments from
      // hitting unmapped GM channel 10 pitches (whistles/guiros).
      const seg1WithDrums = assembleSegment(
        {
          referenceNumber: 1, title: 'Drum Header Lock', meter: '4/4', defaultNoteLength: '1/8', tempo: '1/4=120', key: 'C',
          midiExtensions: [{ type: 'drummap', note: 'C', midiPitch: 35 }],
          voices: [
            { id: 'pno', name: 'Piano', clef: 'treble', midiProgram: 0, notes: ['C8'] },
            { id: 'drums', name: 'Kit', clef: 'perc', notes: ['C2 D2 B2 F2'] },
          ],
        },
        { segNum: 1, segName: 'Seg 1', withHeader: true, drumMapTable: table }
      );
      expect(seg1WithDrums).toContain('%%MIDI drummap C 35');
      expect(seg1WithDrums).toContain('%%MIDI drummap D 38');
      expect(seg1WithDrums).toContain(`%%MIDI drummap ${table[6].abcNote} ${table[6].gm}`);
      expect((seg1WithDrums.match(/^%%MIDI drummap /gm) || []).length).toBe(14);
    });

    test('extractLastBarsAbc extracts trailing bars cleanly per voice', () => {
      const abc = `X:1\nT:T\nM:4/4\nL:1/8\nK:C\n[V:pno name="Piano"]\n%%MIDI program 0\nC8 | D8 | E8 | F8 | G8 |\n[V:bass]\nC,8 | D,8 | E,8 | F,8 | G,8 |\n`;
      const tail = extractLastBarsAbc(abc, 2);
      expect(tail).toContain('[V:pno] F8 | G8 |');
      expect(tail).toContain('[V:bass] F,8 | G,8 |');
    });
  });
});
