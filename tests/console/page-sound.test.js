import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import { EventEmitter } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { PageSounds, readOsc } from '../../src/console/page-sound.js';
import { encodeOscPacket } from '../../src/console/sc3-audition-session.js';

// Stands in for sclang: sets up a small patch, reads slowly, and counts how many answers wait for it at once
const FAKE = `#!/usr/bin/env node
const fs = require('fs'), s = require('dgram').createSocket('udp4');
const port = Number(/NetAddr\\("127.0.0.1", (\\d+)\\)/.exec(fs.readFileSync(process.argv[2], 'utf8'))[1]);
const pad = (t) => { const b = Buffer.from(t + '\\0'); return Buffer.concat([b, Buffer.alloc((4 - b.length % 4) % 4)]); };
const osc = (a, ...v) => Buffer.concat([pad(a), pad(',' + v.map((x) => typeof x === 'string' ? 's' : 'i').join('')), ...v.map((x) => { if (typeof x === 'string') return pad(x); const b = Buffer.alloc(4); b.writeInt32BE(x); return b; })]);
const send = (...m) => s.send(osc(...m), port, '127.0.0.1');
const numbered = (n, ...v) => { const b = osc('/x', ...v), h = Buffer.alloc(4); h.writeInt32BE(n); return Buffer.concat([h, b.subarray(4)]); };
const dir = process.env.FAKE_DIR, N = 300; let since = 0, most = 0, infos = 0;
s.on('message', (b) => {
  const a = b.toString('latin1', 0, b.indexOf(0)), last = b.length >= 4 ? b.readInt32BE(b.length - 4) : 0;
  if (a === '/patch/got') { setTimeout(() => { since = 0; send('/page/got'); }, 5); return; }
  most = Math.max(most, ++since);
  if (a === '/done' && b.includes('/b_allocRead') && ++infos === N) { send('/page/bus', 'vTrim:0', 27); send('/page/ready'); }
  if (a === '/patch/reload') send('/page/loaded', last);
  if (a === '/patch/scan') { send('/page/key', 0); send('/s_new', 'mcAcousticSus', 5, 0, 1000, 'buf', 0); send('/page/key', 1); send('/s_new', 'mcAcousticSus', 6, 0, 1000, 'buf', 1); send('/page/scanned', last); }
  if (a === '/patch/play') { send('/page/halt', 1); s.send(numbered(9, 'mcAcousticSus', 7, 0, 1000, 'buf', 0), port, '127.0.0.1'); }
  if (a === '/patch/trim') send('/c_set', 27, 2);
  fs.writeFileSync(dir + '/seen.json', JSON.stringify({ most, infos }));
});
s.bind(0, '127.0.0.1', () => { send('/status'); send('/d_recv', 'not a real one'); for (let i = 0; i < N; i++) { send('/b_allocRead', i, dir + (i ? '/gone' + i : '/here') + '.wav', 0, 0); } });
`;
const wav = () => { const n = 480, b = Buffer.alloc(44 + n * 2); b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(48000, 24); b.writeUInt32LE(96000, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40); return b; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

describe('SuperCollider in the page', () => {
  const was = process.env.PATH; let dir, sounds, scd;
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'page-sound-')); fs.mkdirSync(path.join(dir, 'bin')); fs.writeFileSync(path.join(dir, 'bin', 'sclang'), FAKE, { mode: 0o755 }); fs.writeFileSync(path.join(dir, 'bin', 'package.json'), '{}');
    process.env.PATH = `${path.join(dir, 'bin')}:${was}`; process.env.FAKE_DIR = dir; fs.writeFileSync(path.join(dir, 'here.wav'), wav());
    scd = path.join(dir, 'piece_mvt1-1_1.scd'); fs.writeFileSync(scd, 'Server.default.options.numOutputBusChannels = 6;\n~patch[\\voiceTrims] = [1, 0.5];\n');
    fs.writeFileSync(scd.replace('.scd', '_sc3_meta.json'), JSON.stringify({ voices: [{ id: 'A' }, { id: 'B' }] }));
    fs.writeFileSync(scd.replace('.scd', '_sc3_events.tsv'), '0\t0\t1\t60\t0.8\n1\t1\t1\t62\t0.8\n'); for (const k of ['cc', 'pb']) fs.writeFileSync(scd.replace('.scd', `_sc3_${k}.tsv`), '');
    sounds = new PageSounds();
  });
  afterAll(async () => { await sounds.end(); process.env.PATH = was; delete process.env.FAKE_DIR; fs.rmSync(dir, { recursive: true, force: true }); });

  test('reads a message', () => { expect(readOsc(encodeOscPacket('/c_set', [3, 'word']))).toEqual(['/c_set', 3, 'word']); });

  test('sclang never has more answers waiting than it can take, and the page hears which samples are missing', async () => {
    const got = await sounds.ready(scd); await wait(50); const seen = JSON.parse(fs.readFileSync(path.join(dir, 'seen.json')));
    expect(seen.infos).toBe(300); expect(seen.most).toBeLessThanOrEqual(48);
    expect(got).toMatchObject({ patch: 'piece_mvt1-1_1.scd', made: false, gone: { samples: 1, voices: [1] } }); expect(sounds.get(got.id).need(0, 0.5)).toEqual([0]);
  });

  test('knob values that arrive almost together get one time, so that thousands of them do not fill the page', async () => {
    const s = sounds.now, out = [], page = { write(b) { if (b.readUInt32LE(0) === 1) out.push([b.readDoubleLE(8), ...readOsc(b.subarray(16))]); } }; s.pages.add(page);
    const once = (m) => { const h = Buffer.alloc(20); h.write('#bundle', 0); h.writeUInt32BE(1, 12); h.writeInt32BE(m.length, 16); return Buffer.concat([h, m]); }, t = s.last + 1;
    for (let i = 0; i < 3000; i++) s.take(once(encodeOscPacket('/c_set', [i, 1])), t + i * 3e-6);
    s.take(encodeOscPacket('/s_new', ['mcAcousticSus', 8, 0, 1000, 'buf', 0]), t + 0.00901); s.take(encodeOscPacket('/c_set', [1, 2]), t + 0.00902); s.pages.delete(page);
    expect(out.map((x) => x[2]).slice(0, 3000)).toEqual(Array.from({ length: 3000 }, (_, i) => i));   // none is lost and the order stays
    const times = out.map((x) => x[0]); expect(new Set(times.slice(0, 3000)).size).toBeLessThan(10); expect(times.every((x, i) => i === 0 || x >= times[i - 1])).toBe(true);
    expect(times[3000]).toBeGreaterThan(times[2999]); expect(times[3001]).toBeGreaterThan(times[3000]);   // a note never moves to the other side of a value
  });

  test('a page first gets what is already there, then each command with a time', async () => {
    const s = sounds.now, out = [], res = Object.assign(new EventEmitter(), { writeHead() {}, end() {}, write(b) { const kind = b.readUInt32LE(0); out.push([kind, b.readDoubleLE(8), kind === 1 ? readOsc(b.subarray(16)) : JSON.parse(b.subarray(16))]); } });
    s.join(res); const names = out.map(([k, , m]) => (k === 1 ? m[0] : Object.keys(m)[0])); expect(names).toEqual(['hello', '/d_recv', 'set', 'now']); expect(out[0][2].hello).toMatchObject({ outs: 6, trims: [1, 0.5], bus: { 'vTrim:0': 27 } });
    out.length = 0; s.playFrom(0, 1); await wait(100); const at = Date.now() / 1000, note = out.find(([, , m]) => m[0] === '/s_new'); expect(out[0][2]).toEqual({ halt: 1 }); expect(note[2].slice(0, 3)).toEqual(['/s_new', 'mcAcousticSus', 7]); expect(Math.abs(note[1] - at)).toBeLessThan(1);
    fs.writeFileSync(scd, fs.readFileSync(scd, 'utf8').replace('[1, 0.5]', '[2, 0.5]')); out.length = 0; const again = await sounds.ready(scd); await wait(100);   // kept levels do not start the patch again
    expect(again.id).toBe(s.id); expect(out.some(([, , m]) => m[0] === '/c_set' && m[1] === 27)).toBe(true); res.emit('close');
  });
});
