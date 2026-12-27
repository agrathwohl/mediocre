import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, test, expect } from '@jest/globals';
import {
  lintSynthDefSource,
  promoteSynthDef,
  loadSynthDefCatalog,
} from '../../src/sc3/synthdef-catalog.js';
import { encodeOscPacket } from '../../src/console/sc3-audition-session.js';

const GOOD_SYNTHDEF = `SynthDef(\\custom_bowed_glass, { |out=0, freq=440, amp=0.3, gate=1, dur=1, pan=0|
  var env = EnvGen.kr(Env.adsr(0.05, 0.2, 0.7, 0.4), gate, doneAction: 2);
  var sig = SinOsc.ar(freq) + (0.25 * SinOsc.ar(freq * 2.756));
  sig = Pan2.ar(sig * env * amp, pan);
  Out.ar(out, Sanitize.ar(LeakDC.ar(sig)));
}).add;`;

describe('synthdef-catalog & SC3 OSC encoder', () => {
  test('lintSynthDefSource accepts clean core-UGen SynthDef', () => {
    const res = lintSynthDefSource(GOOD_SYNTHDEF);
    expect(res.ok).toBe(true);
    expect(res.issues).toEqual([]);
  });

  test('lintSynthDefSource rejects banned sc3-plugins, missing Sanitize.ar, and missing doneAction:2', () => {
    const bad = `SynthDef(\\bad_def, { |out=0, freq=440|
      var sig = JPverb.ar(SinOsc.ar(freq));
      Out.ar(out, sig);
    }).add;`;
    const res = lintSynthDefSource(bad);
    expect(res.ok).toBe(false);
    expect(res.issues.some((i) => i.includes('JPverb'))).toBe(true);
    expect(res.issues.some((i) => i.includes('Sanitize.ar'))).toBe(true);
    expect(res.issues.some((i) => i.includes('doneAction'))).toBe(true);
  });

  test('promoteSynthDef persists CATALOG.json, defs/*.scd, and master_synthdef_manifest.scd', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mediocre-sd-'));
    try {
      const out = promoteSynthDef({
        name: 'custom_bowed_glass',
        scdCode: GOOD_SYNTHDEF,
        description: 'Crystalline bowed glass harmonic voice',
        tags: ['glass', 'bowed'],
        dir: tmpDir,
      });
      expect(fs.existsSync(out.defFile)).toBe(true);
      expect(fs.existsSync(out.manifestPath)).toBe(true);
      const manifest = fs.readFileSync(out.manifestPath, 'utf-8');
      expect(manifest).toContain('\\custom_bowed_glass');

      const reloaded = loadSynthDefCatalog(tmpDir);
      expect(reloaded.defs.custom_bowed_glass.description).toBe('Crystalline bowed glass harmonic voice');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('encodeOscPacket produces 4-byte-aligned OSC packet with type tags', () => {
    const pkt = encodeOscPacket('/patch/set-voice', [2, 'trim', 1.25]);
    expect(Buffer.isBuffer(pkt)).toBe(true);
    expect(pkt.length % 4).toBe(0);
    expect(pkt.toString('utf-8')).toContain('/patch/set-voice');
    expect(pkt.toString('utf-8')).toContain(',isf');
  });
});
