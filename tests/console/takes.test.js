import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import { cutOut, cutSize, putLevels, readLevels, readTakes, readWav, takesHome, zip, zipSize } from '../../src/console/takes.js';
import { StudioJobRunner } from '../../src/console/job-runner.js';
import { startConsoleServer } from '../../src/console/server.js';

// All of this is invented: 2 voices, so the file has the mix, 2 voices and the echo of all = 6 channels
const PATCH = `~patch[\\voiceTrims] = [1.0, 0.8];
~patch[\\voicePans] = [0.0, -0.3];
directGain: Bus.control(s, 1).set(0.92), masterAmp: Bus.control(s, 1).set(0.78)
e[\\ctrl][\\vTrim][1].set(0.4);
e[\\ctrl][\\vTrim][0].set(0.5);
`;
const FRAMES = 1000;
const sample = (f, c) => ((f * 7919 + c * 104729) % 16777216) - 8388608;
function wav({ channels = 6, frames = FRAMES, cut = false } = {}) {
  const b = Buffer.alloc(44 + frames * channels * 3);
  b.write('RIFF', 0, 'latin1'); b.writeUInt32LE(cut ? 0 : b.length - 8, 4); b.write('WAVEfmt ', 8, 'latin1'); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(channels, 22); b.writeUInt32LE(48000, 24); b.writeUInt32LE(48000 * channels * 3, 28); b.writeUInt16LE(channels * 3, 32); b.writeUInt16LE(24, 34);
  b.write('data', 36, 'latin1'); b.writeUInt32LE(cut ? 0 : b.length - 44, 40);
  for (let f = 0, o = 44; f < frames; f++) for (let c = 0; c < channels; c++, o += 3) b.writeIntLE(sample(f, c), o, 3);
  return b;
}
const all = async (parts) => { const list = []; for await (const p of parts) list.push(p); return Buffer.concat(list); };
const refused = (code) => expect.objectContaining({ code });

let root, out, scd;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-takes-')); out = path.join(root, 'out'); fs.mkdirSync(out); scd = path.join(out, 'a_1.scd'); fs.writeFileSync(scd, PATCH); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });
function take(id, info, file = wav()) {
  const dir = path.join(takesHome(scd), id); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'take.json'), JSON.stringify({ at: '2026-01-01T00:00:00Z', state: 'done', ...info }));
  fs.writeFileSync(path.join(dir, 'a_1-multitrack-6ch-24bit-48kHz.wav'), file);
  return dir;
}

describe('Studio: levels in the patch', () => {
  test('are read, and a change scales the cues of that voice only', () => {
    expect(readLevels(PATCH)).toEqual({ trims: [1, 0.8], pans: [0, -0.3], stem: 0.92, master: 0.78 });
    const { patch } = putLevels(PATCH, null, [{ voice: 1, was: 0.8, trim: 0.4 }]);
    expect(patch).toBe(PATCH.replace('[1.0, 0.8]', '[1, 0.4]').replace('[1].set(0.4)', '[1].set(0.2)'));
    expect(readLevels(putLevels(patch, null, [{ voice: 1, was: 0.4, trim: 0.8 }]).patch).trims).toEqual([1, 0.8]);
  });
  test.each([
    [[], 'NOTHING_TO_CHANGE'],
    [[{ voice: 7, was: 1, trim: 1 }], 'NO_SUCH_VOICE'],
    [[{ voice: 0, was: 0.9, trim: 1 }], 'CHANGED_ELSEWHERE'],
    [[{ voice: 0, was: 1, trim: 99 }], 'OUT_OF_RANGE'],
    [[{ voice: 0, was: 1, trim: '1); 0.exit; (' }], 'OUT_OF_RANGE'],
  ])('refuses %j', (changes, code) => { expect(() => putLevels(PATCH, null, changes)).toThrow(refused(code)); });
});

describe('Studio: recordings', () => {
  test('one voice as a file of its own is the same, sample for sample', async () => {
    const f = path.join(root, 'x.wav'); fs.writeFileSync(f, wav());
    const w = readWav(f); expect(w).toMatchObject({ channels: 6, rate: 48000, bits: 24, frames: FRAMES });
    const one = await all(cutOut(f, w, 3, 1));
    expect(one.length).toBe(cutSize(w, 1));
    for (let i = 0; i < FRAMES; i++) expect(one.readIntLE(44 + i * 3, 3)).toBe(sample(i, 3));
  });

  test('a file that was cut off before its size was written can still be read', () => {
    const f = path.join(root, 'x.wav'); fs.writeFileSync(f, wav({ cut: true }));
    expect(readWav(f).frames).toBe(FRAMES);
  });

  test('all voices in one ZIP come out whole', async () => {
    const f = path.join(root, 'x.wav'); fs.writeFileSync(f, wav()); const w = readWav(f);
    const parts = () => [2, 3].map((c) => ({ name: `v${c}.wav`, size: cutSize(w, 1), parts: () => cutOut(f, w, c, 1) }));
    const packed = await all(zip(parts())); expect(packed.length).toBe(zipSize(parts()));
    fs.writeFileSync(path.join(root, 'v.zip'), packed);
    execFileSync('python3', ['-I', '-m', 'zipfile', '-t', path.join(root, 'v.zip')]);
    execFileSync('python3', ['-I', '-m', 'zipfile', '-e', path.join(root, 'v.zip'), path.join(root, 'open')]);
    expect(fs.readFileSync(path.join(root, 'open', 'v3.wav')).equals(await all(cutOut(f, w, 3, 1)))).toBe(true);
  });

  test('the list says which were made with the patch as it is now, and which were broken off', () => {
    take('2026-a', { state: 'working' });
    expect(readTakes(scd, ['2026-a'])[0].state).toBe('working');
    expect(readTakes(scd)[0]).toMatchObject({ state: 'broken', unread: true });
    fs.writeFileSync(path.join(out, 'a_1-stereo-24bit-48kHz.wav'), wav({ channels: 2 }));   // made in the terminal
    expect(readTakes(scd).map((t) => t.id).sort()).toEqual(['2026-a', 'first']);
  });

  test('every recording gets a folder of its own, and only one runs at a time', () => {
    const jobs = new StudioJobRunner(root); const seen = [];
    jobs._spawnJob = (j) => { seen.push(j); jobs.jobs.set(String(seen.length), { id: String(seen.length), kind: j.kind, status: 'running', about: j.about }); return j; };
    expect(() => jobs.runTake({ patch: scd })).toThrow(refused('NO_SCRIPT'));
    fs.writeFileSync(path.join(out, 'a_1_sc3.sh'), '#!/bin/sh\n');
    jobs.runSc3CaptureScript({ scriptRelPath: 'out/a_1_sc3.sh', startSec: 2, endSec: 4 });
    expect(seen[0].args).toEqual(expect.arrayContaining(['record', scd, '--start', '2', '--end', '4']));
    expect(() => jobs.runTake({ patch: scd })).toThrow(refused('BUSY'));
    for (const scriptRelPath of ['../a_1_sc3.sh', '/etc/passwd', 'out/none_sc3.sh', undefined]) expect(() => jobs.runSc3CaptureScript({ scriptRelPath })).toThrow(refused('NO_PATCH'));
  });

  test('the server lists recordings, gives one voice, and refuses what is not there', async () => {
    take('2026-b', { start: 0, end: 1, made: 'other' });
    const srv = await startConsoleServer({ rootDir: root, port: 0 });
    try {
      const at = `http://127.0.0.1:${srv.server.address().port}/api/takes`; const q = 'patch=out/a_1.scd';
      const list = await (await fetch(`${at}?${q}`)).json();
      expect(list).toMatchObject({ lacks: ['script'], levels: { trims: [1, 0.8] }, takes: [{ id: '2026-b', same: false, file: { channels: 6 } }] });
      expect(list.takes[0].multi.startsWith('out/')).toBe(true);
      const voice = Buffer.from(await (await fetch(`${at}/voice?${q}&take=2026-b&voice=1`)).arrayBuffer());
      expect(voice.readIntLE(44 + 30, 3)).toBe(sample(10, 3));
      expect((await fetch(`${at}/voice?${q}&take=2026-b&voice=9`)).status).toBe(404);
      expect((await fetch(`${at}?patch=../../etc/passwd`)).status).toBe(404);
    } finally { await srv.close?.(); srv.server.close(); }
  });

  test('the Studio of a run that ended stays for as long as a page is open', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stay-')), srv = await startConsoleServer({ rootDir: root, port: 0, runHere: true, stayMs: 300 });
    const page = new AbortController(), res = await fetch(`${srv.url}/api/events`, { signal: page.signal }), words = res.body.getReader();
    await words.read();
    let gone = false;
    const end = srv.close().then(() => { gone = true; });
    await new Promise((r) => setTimeout(r, 900));
    expect(gone).toBe(false);
    expect((await (await fetch(`${srv.url}/api/state`)).json()).wishes).toBeNull();   // the run is over, so no more wishes
    page.abort();
    await words.read().catch(() => {});
    await end;
    expect(gone).toBe(true);
  });
});
