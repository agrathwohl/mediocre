import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import { PageTakes } from '../../src/console/page-take.js';
import { cutOut, readTakes, readWav } from '../../src/console/takes.js';
import { startConsoleServer } from '../../src/console/server.js';

// All of this is invented: 2 voices, so the page sends the mix, 2 voices and the echo of all = 6 channels
const PATCH = `~patch[\\voiceTrims] = [1.0, 0.8];
~patch[\\voicePans] = [0.0, -0.3];
directGain: Bus.control(s, 1).set(0.92), masterAmp: Bus.control(s, 1).set(0.78)
e[\\ctrl][\\vTrim][1].set(0.4);
e[\\ctrl][\\vTrim][0].set(0.5);
`;
const sample = (f, c) => ((f * 7919 + c * 104729) % 16777216) - 8388608;
const sound = (from, n) => { const b = Buffer.alloc(n * 18); for (let f = 0, o = 0; f < n; f++) for (let c = 0; c < 6; c++, o += 3) b.writeIntLE(sample(from + f, c), o, 3); return b; };
const all = async (parts) => { const list = []; for await (const p of parts) list.push(p); return Buffer.concat(list); };
const refused = (code) => expect.objectContaining({ code });

let root, scd, abc, measured, takes;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'page-take-')); fs.mkdirSync(path.join(root, 'out')); scd = path.join(root, 'out/a_1.scd'); abc = path.join(root, 'out/a_1.abc'); fs.writeFileSync(abc, 'X:1\nK:C\nCDEF|\n'); measured = []; takes = new PageTakes((x) => measured.push(x)); });
afterEach(() => { takes.close(); fs.rmSync(root, { recursive: true, force: true }); });
const begin = (o = {}) => takes.start({ patch: scd, score: abc, playing: scd, channels: 6, rate: 48000, start: 2, end: 4, bars: [3, 4], voices: ['Solo Cello', 'Drums'], gains: [1, 0.5], ...o });

describe('Studio: a recording that the page makes', () => {
  test('holds every sample that was sent, as a mix and as single voices', async () => {
    fs.writeFileSync(scd, PATCH); const id = begin();
    takes.add(id, 0, sound(0, 700)); takes.add(id, 700, sound(700, 500)); takes.end(id);
    const [t] = readTakes(scd);
    expect(t).toMatchObject({ id, state: 'done', by: 'page', bars: [3, 4], start: 2, lead: 0, same: true, file: { channels: 6, frames: 1200 }, levels: { trims: [1, 0.4] } });
    expect((await all(cutOut(t.multi, readWav(t.multi), 3, 1))).subarray(44)).toEqual(Buffer.concat(Array.from({ length: 1200 }, (_, f) => { const b = Buffer.alloc(3); b.writeIntLE(sample(f, 3), 0, 3); return b; })));
    expect(readWav(t.stereo)).toMatchObject({ channels: 2, frames: 1200 }); expect(fs.readFileSync(t.stereo).readIntLE(44 + 900 * 6 + 3, 3)).toBe(sample(900, 1));
    expect(fs.readFileSync(path.join(t.folder, 'a_1.abc'), 'utf-8')).toBe(fs.readFileSync(abc, 'utf-8')); expect(measured).toEqual([{ patch: scd, take: id }]);
  });

  test('is a whole file at any moment, also when the Studio breaks off', () => {
    const id = begin(); takes.add(id, 0, sound(0, 300)); const [t] = readTakes(scd, [id]); expect(t.state).toBe('working');
    const file = path.join(t.folder, 'a_1-multitrack-6ch-24bit-48kHz.wav'); expect(readWav(file)).toMatchObject({ channels: 6, frames: 300 }); expect(fs.readFileSync(file).readUInt32LE(40)).toBe(300 * 18);
  });

  test.each([[44100, '44.1kHz'], [48000, '48kHz'], [96000, '96kHz']])('has the sample rate of the sound card: %i', (rate, name) => {
    const id = begin({ rate }); takes.add(id, 0, sound(0, rate / 2)); expect(takes.end(id).seconds).toBe(0.5); const [t] = readTakes(scd);
    expect(readWav(t.multi)).toMatchObject({ rate, channels: 6, frames: rate / 2 }); expect(readWav(t.stereo)).toMatchObject({ rate, channels: 2 });
    expect([path.basename(t.multi), path.basename(t.stereo)]).toEqual([`a_1-multitrack-6ch-24bit-${name}.wav`, `a_1-stereo-24bit-${name}.wav`]);
  });

  test('refuses a recording without a sample rate', () => { for (const rate of [undefined, 0, 44100.5, '48000']) expect(() => begin({ rate })).toThrow(refused('BAD_RATE')); });

  test('notices a lost piece, and saves one thing at a time', () => {
    const id = begin(); takes.add(id, 0, sound(0, 10));
    expect(() => takes.add(id, 20, sound(20, 10))).toThrow(refused('GAP')); expect(() => takes.add(id, 10, Buffer.alloc(17))).toThrow(refused('GAP')); expect(() => begin()).toThrow(refused('BUSY'));
    takes.end(id, { state: 'stopped' }); expect(() => takes.add(id, 10, sound(10, 10))).toThrow(refused('NO_SUCH_TAKE')); expect(readTakes(scd)[0].state).toBe('stopped');
  });

  test('works without a patch, and says when the score was changed after it', () => {
    const id = begin(); takes.add(id, 0, sound(0, 10)); takes.end(id); expect(readTakes(scd)[0].same).toBe(true);
    fs.writeFileSync(abc, 'X:1\nK:C\nCDEG|\n'); expect(readTakes(scd)[0].same).toBe(false);
  });

  test('is listed for a score that has no patch, with the names of the voices in the ZIP', async () => {
    const id = begin(); takes.add(id, 0, sound(0, 10)); takes.end(id); const srv = await startConsoleServer({ rootDir: root, port: 0 });
    try {
      const at = `http://127.0.0.1:${srv.server.address().port}/api/takes`, q = 'patch=out/a_1.abc'; const list = await (await fetch(`${at}?${q}`)).json();
      expect(list).toMatchObject({ levels: null, takes: [{ id, file: { frames: 10 } }] });
      expect((await fetch(`${at}/voice?${q}&take=${id}&voice=0`)).headers.get('content-disposition')).toContain('01-Solo_Cello.wav');
      expect((await fetch(`${at}/page`, { method: 'POST', body: JSON.stringify({ patch: 'out/a_1.abc', sound: 'none', channels: 6, start: 0, end: 1 }) })).ok).toBe(false);
      expect((await fetch(`${at}/page/add?id=none&at=0`, { method: 'POST', body: sound(0, 1) })).status).toBe(404);
    } finally { await srv.close?.(); srv.server.close(); }
  });
});
