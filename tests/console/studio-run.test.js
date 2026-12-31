import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import { buildStudioRun } from '../../src/console/studio-run.js';

describe('the bars of a run', () => {
  let dir;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mediocre-bars-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  // 4 bars of 2 s, and one more that the compiler adds after the last bar line. All of this is invented
  const bars = async (durationSec) => {
    const stem = path.join(dir, 'piece');
    const barTimes = [0, 1, 2, 3, 4].map((i) => ({ bar: i + 1, seg: 1, bpm: 120, meter: '4/4', t0: i * 2, t1: i * 2 + 2, dur: 2 }));
    fs.writeFileSync(`${stem}_sc3_meta.json`, JSON.stringify({ title: 'Piece', durationSec, barTimes, voices: [{ id: 'v1', name: 'One' }], segments: [{ title: 'All', barStart: 1, barEnd: 4 }] }));
    fs.writeFileSync(`${stem}_sc3_events.tsv`, `0\t6\t${durationSec - 6}\t60\t0.5\n`);
    return (await buildStudioRun({ stem })).bars.length - 1;
  };

  test('a last note that ends on the bar line, or a hair after it, adds no bar', async () => {
    expect(await bars(8)).toBe(4);
    expect(await bars(8.03)).toBe(4);
  });

  test('a note that is held into the next bar keeps that bar', async () => {
    expect(await bars(8.5)).toBe(5);
  });

  test('a score that lost the names of its parts takes them from the round before it', async () => {
    const piece = (name, segments) => {
      const stem = path.join(dir, name);
      fs.writeFileSync(`${stem}.abc`, segments.map((s, i) => `% SEGMENT ${i + 1}: ${s.title}\n`).join(''));
      fs.writeFileSync(`${stem}_sc3_meta.json`, JSON.stringify({ title: 'Piece', durationSec: 8, barTimes: [0, 1, 2, 3].map((i) => ({ bar: i + 1, seg: 1, bpm: 120, meter: '4/4', t0: i * 2, t1: i * 2 + 2, dur: 2 })), voices: [{ id: 'v1', name: 'One' }], segments }));
      fs.writeFileSync(`${stem}_sc3_events.tsv`, '0\t0\t8\t60\t0.5\n');
      return `${stem}.abc`;
    };
    piece('made-up-score1-123_iter1', [{ title: 'Calm', barStart: 1, barEnd: 2 }, { title: 'Storm', barStart: 3, barEnd: 4 }]);
    const last = piece('made-up-score1-123_1', [{ title: 'Calm', barStart: 1, barEnd: 4 }]);
    expect((await buildStudioRun({ abc: last })).sections).toEqual([{ name: 'Calm', from: 1, to: 2 }, { name: 'Storm', from: 3, to: 4 }]);
  });

  test('a voice keeps the name that the score gives it', async () => {
    const abc = path.join(dir, 'piece.abc');
    fs.writeFileSync(abc, 'X:1\nT:Piece\nM:4/4\nL:1/4\nK:C\n[V:low Tuba / Contrabassoon clef=bass]\nC,4 |\n[V:lead]\nc4 |\n[V:low]\nC,4 |\n');
    fs.writeFileSync(path.join(dir, 'piece_sc3_meta.json'), JSON.stringify({ title: 'Piece', durationSec: 2, barTimes: [{ meter: '4/4', bpm: 120, t0: 0, t1: 2, dur: 2 }], voices: [{ id: 'low', name: 'Voice 1' }, { id: 'lead', name: 'Voice 2' }], segments: [] }));
    fs.writeFileSync(path.join(dir, 'piece_sc3_events.tsv'), '0\t0\t2\t36\t0.5\n');
    expect((await buildStudioRun({ abc })).voices.map((v) => v.name)).toEqual(['Tuba / Contrabassoon', 'Voice 2']);
  });
});
