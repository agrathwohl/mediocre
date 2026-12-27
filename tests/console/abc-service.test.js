import { describe, test, expect } from '@jest/globals';
import {
  parseScoreModel,
  sliceScoreForEngraving,
  patchBarInAbc,
  transformBarsInAbc,
  diffAbcScores,
  exportScoreToMusicXml,
  computeMeterRest,
} from '../../src/console/abc-service.js';

const SAMPLE_ABC = `X:1
T:Test Fusion Piece
C:MEDIOCRE
M:4/4
L:1/16
Q:1/4=120
K:C
% SEGMENT 1: Opening Statement
[V:1 name="Solo Violin" clef=treble]
%%MIDI program 40
%%PNEUMA humanize 0.15
!mf!C4 D4 E4 F4 | G4 A4 B4 c4 |
!f![CEG]8 [DFA]8 | c16 |]
[V:2 name="Cello Bass" clef=bass]
%%MIDI program 42
!mp!C,8 G,8 | C,8 G,8 |
!f!F,8 G,8 | C,16 |]
`;

describe('abc-service ScoreModel & Engraving Slicer', () => {
  test('computeMeterRest calculates meter rest duration', () => {
    expect(computeMeterRest('4/4', '1/16')).toBe('z16');
    expect(computeMeterRest('3/4', '1/8')).toBe('z6');
  });

  test('parseScoreModel indexes voices, bars, segments, and directives', () => {
    const model = parseScoreModel(SAMPLE_ABC);
    expect(model.headers.T).toBe('Test Fusion Piece');
    expect(model.voices).toHaveLength(2);
    expect(model.totalBars).toBe(4);
    expect(model.segments).toHaveLength(1);
    expect(model.segments[0].name).toBe('Opening Statement');
    expect(model.voices[0].midiProgram).toBe(40);
    expect(model.voices[0].bars[0].directives).toContain('%%PNEUMA humanize 0.15');
    expect(model.voices[0].bars[2].rawAbc).toContain('[CEG]8');
  });

  test('sliceScoreForEngraving strips %% directives from abcjs output while pinning them', () => {
    const slice = sliceScoreForEngraving(SAMPLE_ABC, { voices: ['1', '2'], barStart: 1, barEnd: 4 });
    expect(slice.engravingAbc).not.toContain('%%PNEUMA');
    expect(slice.engravingAbc).not.toContain('%%MIDI');
    expect(slice.barDirectives.some((d) => d.directive === '%%PNEUMA humanize 0.15')).toBe(true);
    expect(slice.barCells['1:1'].rawAbc).toBe('!mf!C4 D4 E4 F4');
    expect(slice.barCells['2:4'].rawAbc).toBe('C,16');
  });

  test('patchBarInAbc updates a single bar in place without disturbing neighbors', () => {
    const updated = patchBarInAbc(SAMPLE_ABC, {
      voiceId: '1',
      barNum: 2,
      newBarAbc: '!ff!c4 B4 A4 G4',
      prependDirective: '%%PNEUMA accent 0.9',
    });
    const m = parseScoreModel(updated);
    expect(m.voices[0].bars[0].rawAbc).toBe('!mf!C4 D4 E4 F4');
    expect(m.voices[0].bars[1].rawAbc).toBe('!ff!c4 B4 A4 G4');
    expect(m.voices[0].bars[1].directives).toContain('%%PNEUMA accent 0.9');
    expect(m.voices[1].bars[1].rawAbc).toBe('C,8 G,8');
  });

  test('transformBarsInAbc supports transpose, dynamic, mute, and directive', () => {
    const upOctave = transformBarsInAbc(SAMPLE_ABC, { voiceId: '1', barStart: 1, barEnd: 1, op: 'transpose', value: 12 });
    expect(parseScoreModel(upOctave).voices[0].bars[0].rawAbc).toBe('!mf!c4 d4 e4 f4');

    const muted = transformBarsInAbc(SAMPLE_ABC, { voiceId: '2', barStart: 2, barEnd: 2, op: 'mute' });
    expect(parseScoreModel(muted).voices[1].bars[1].rawAbc).toBe('z16');

    const dyn = transformBarsInAbc(SAMPLE_ABC, { voiceId: '1', barStart: 1, barEnd: 1, op: 'dynamic', value: 'pp' });
    expect(parseScoreModel(dyn).voices[0].bars[0].rawAbc).toBe('!pp!C4 D4 E4 F4');
  });

  test('diffAbcScores distinguishes note changes from directive/dynamic-only edits', () => {
    const dynOnly = transformBarsInAbc(SAMPLE_ABC, { voiceId: '1', barStart: 1, barEnd: 1, op: 'dynamic', value: 'fff' });
    const diff1 = diffAbcScores(SAMPLE_ABC, dynOnly);
    expect(diff1.summary.directiveOnly).toBe(1);
    expect(diff1.summary.modified).toBe(0);
    expect(diff1.changedBars['1:1'].status).toBe('directive_only');

    const noteEdit = patchBarInAbc(SAMPLE_ABC, { voiceId: '2', barNum: 4, newBarAbc: 'G,8 C,8' });
    const diff2 = diffAbcScores(SAMPLE_ABC, noteEdit);
    expect(diff2.summary.modified).toBe(1);
    expect(diff2.summary.notesDelta).toBe(1);
    expect(diff2.changedBars['2:4'].status).toBe('modified');
  });

  test('exportScoreToMusicXml produces valid score-partwise MusicXML 3.1', () => {
    const xml = exportScoreToMusicXml(SAMPLE_ABC);
    expect(xml).toContain('<score-partwise version="3.1">');
    expect(xml).toContain('<work-title>Test Fusion Piece</work-title>');
    expect(xml).toContain('<part-name>Solo Violin</part-name>');
    expect(xml).toContain('<part-name>Cello Bass</part-name>');
    expect(xml).toContain('<measure number="4">');
  });
});
