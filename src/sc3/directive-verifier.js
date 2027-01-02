/**
 * Offline SuperCollider NRT (`scsynth -N`) Audible Proof Verifier for Bespoke SynthDefs & FX Chains.
 *
 * Inspired by the A/B ablation method in `plugins/moves/render.py`, implemented in pure Node.js
 * with zero Python or JACK2 dependency:
 *   1. Compiles each bespoke SynthDef into a real `.scsyndef` via headless `sclang`.
 *   2. Renders a short 48 kHz 32-bit-float WAV offline via `scsynth -N`:
 *      - Voice SynthDefs: verifies finite audio (0 NaN/Inf), non-silent RMS, no blowup.
 *      - FX / Sidechain SynthDefs: renders Render A (`amt=0.0` bypass) vs Render B (`amt=1.0` active)
 *        with a broadband harmonic + transient signal and sidechain pulse, and measures the
 *        perceptual multi-band spectral + RMS difference in dB (`diffDb >= 0.5 dB` required!).
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { execa } from 'execa';

const SAMPLE_RATE = 48000;

function pad4(buf) {
  const rem = buf.length % 4;
  return rem === 0 ? buf : Buffer.concat([buf, Buffer.alloc(4 - rem)]);
}

function oscStr(s) {
  return pad4(Buffer.concat([Buffer.from(String(s), 'utf8'), Buffer.from([0])]));
}

function oscMessage(address, args = []) {
  let tags = ',';
  const parts = [];
  for (const a of args) {
    if (typeof a === 'string') {
      tags += 's';
      parts.push(oscStr(a));
    } else if (Buffer.isBuffer(a)) {
      tags += 'b';
      const len = Buffer.alloc(4);
      len.writeInt32BE(a.length, 0);
      parts.push(len, pad4(a));
    } else if (typeof a === 'object' && a !== null && a.type === 'f') {
      tags += 'f';
      const b = Buffer.alloc(4);
      b.writeFloatBE(Number(a.v) || 0, 0);
      parts.push(b);
    } else if (typeof a === 'object' && a !== null && a.type === 'i') {
      tags += 'i';
      const b = Buffer.alloc(4);
      b.writeInt32BE(Math.trunc(Number(a.v) || 0), 0);
      parts.push(b);
    } else if (Number.isInteger(a)) {
      tags += 'i';
      const b = Buffer.alloc(4);
      b.writeInt32BE(a, 0);
      parts.push(b);
    } else {
      tags += 'f';
      const b = Buffer.alloc(4);
      b.writeFloatBE(Number(a) || 0, 0);
      parts.push(b);
    }
  }
  return Buffer.concat([oscStr(address), oscStr(tags), ...parts]);
}

function writeOscScore(oscPath, bundles) {
  const sorted = [...bundles].sort((a, b) => a.time - b.time);
  const chunks = [];
  for (const b of sorted) {
    const t = Math.max(0, Number(b.time) || 0);
    const sec = Math.floor(t);
    const frac = Math.floor((t - sec) * 4294967296) >>> 0;
    const hdr = Buffer.alloc(16);
    hdr.write('#bundle\0', 0, 'ascii');
    hdr.writeUInt32BE(sec, 8);
    hdr.writeUInt32BE(frac, 12);
    const msgBufs = [];
    for (const m of b.messages) {
      const len = Buffer.alloc(4);
      len.writeInt32BE(m.length, 0);
      msgBufs.push(len, m);
    }
    const packet = Buffer.concat([hdr, ...msgBufs]);
    const pLen = Buffer.alloc(4);
    pLen.writeInt32BE(packet.length, 0);
    chunks.push(pLen, packet);
  }
  fs.writeFileSync(oscPath, Buffer.concat(chunks));
}

/**
 * Write a tiny 1.0s stereo 48 kHz 32-bit-float harmonic test WAV (C4 saw+harmonics)
 * for proving hybrid sample+DSP voice SynthDefs offline.
 */
function writeTestSampleWav(wavPath) {
  const frames = SAMPLE_RATE;
  const numCh = 2;
  const dataSize = frames * numCh * 4;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(3, 20); // IEEE float
  buf.writeUInt16LE(numCh, 22);
  buf.writeUInt32LE(SAMPLE_RATE, 24);
  buf.writeUInt32LE(SAMPLE_RATE * numCh * 4, 28);
  buf.writeUInt16LE(numCh * 4, 32);
  buf.writeUInt16LE(32, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);
  const f0 = 261.6256;
  let off = 44;
  for (let i = 0; i < frames; i++) {
    const t = i / SAMPLE_RATE;
    const env = Math.min(1, t / 0.01) * Math.exp(-t * 1.4);
    const s =
      env *
      0.32 *
      (Math.sin(2 * Math.PI * f0 * t) +
        0.5 * Math.sin(2 * Math.PI * f0 * 2 * t) +
        0.3 * Math.sin(2 * Math.PI * f0 * 3 * t) +
        0.18 * Math.sin(2 * Math.PI * f0 * 5 * t));
    buf.writeFloatLE(s, off);
    buf.writeFloatLE(s * 0.96, off + 4);
    off += 8;
  }
  fs.writeFileSync(wavPath, buf);
}

/**
 * Parse a 32-bit float RIFF/WAVE file into interleaved Float32Array + channel count.
 */
function readFloatWav(wavPath) {
  const buf = fs.readFileSync(wavPath);
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF') {
    throw new Error('Invalid WAV header from scsynth -N');
  }
  let pos = 12;
  let numCh = 2;
  let dataStart = -1;
  let dataSize = 0;
  while (pos + 8 <= buf.length) {
    const id = buf.toString('ascii', pos, pos + 4);
    const sz = buf.readUInt32LE(pos + 4);
    if (id === 'fmt ' && pos + 16 <= buf.length) {
      numCh = buf.readUInt16LE(pos + 10);
    } else if (id === 'data') {
      dataStart = pos + 8;
      dataSize = Math.min(sz, buf.length - dataStart);
      break;
    }
    pos += 8 + sz + (sz % 2);
  }
  if (dataStart < 0 || dataSize < 8) {
    throw new Error('Missing data chunk in scsynth -N WAV');
  }
  const count = Math.floor(dataSize / 4);
  const out = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    out[i] = buf.readFloatLE(dataStart + i * 4);
  }
  return { samples: out, numCh };
}

/**
 * Pure-JS iterative radix-2 FFT magnitude spectrum (for perceptual band comparison).
 */
function fftMagSq(frame) {
  const n = frame.length;
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const w = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (n - 1)));
    re[i] = frame[i] * w;
  }
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wlenRe = Math.cos(ang);
    const wlenIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let wRe = 1;
      let wIm = 0;
      const half = len >> 1;
      for (let j = 0; j < half; j++) {
        const uRe = re[i + j];
        const uIm = im[i + j];
        const vRe = re[i + j + half] * wRe - im[i + j + half] * wIm;
        const vIm = re[i + j + half] * wIm + im[i + j + half] * wRe;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + half] = uRe - vRe;
        im[i + j + half] = uIm - vIm;
        const nwRe = wRe * wlenRe - wIm * wlenIm;
        wIm = wRe * wlenIm + wIm * wlenRe;
        wRe = nwRe;
      }
    }
  }
  const halfN = n >> 1;
  const p = new Float64Array(halfN);
  const inv = 1 / (n * n);
  for (let k = 0; k < halfN; k++) {
    p[k] = (re[k] * re[k] + im[k] * im[k]) * inv;
  }
  return p;
}

function analyzeSignal(samples, numCh) {
  let nanCount = 0;
  let peak = 0;
  let sumSq = 0;
  const frames = Math.floor(samples.length / numCh);
  const mono = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    let m = 0;
    for (let c = 0; c < numCh; c++) {
      const v = samples[i * numCh + c];
      if (!Number.isFinite(v)) {
        nanCount++;
        continue;
      }
      const av = Math.abs(v);
      if (av > peak) peak = av;
      m += v;
    }
    m /= numCh;
    mono[i] = m;
    sumSq += m * m;
  }
  const rms = Math.sqrt(sumSq / Math.max(1, frames));
  const peakDb = peak > 1e-12 ? 20 * Math.log10(peak) : -120;
  const rmsDb = rms > 1e-12 ? 20 * Math.log10(rms) : -120;
  return { mono, nanCount, peak, peakDb: Number(peakDb.toFixed(2)), rmsDb: Number(rmsDb.toFixed(2)) };
}

/**
 * Compute mean multi-band perceptual spectral delta (dB) between dry and wet mono signals
 * across 2048-sample windows and 16 logarithmic bands (40 Hz .. 16 kHz).
 */
function measureSpectralDiffDb(monoA, monoB) {
  const n = Math.min(monoA.length, monoB.length);
  const win = 2048;
  const hop = 2048;
  const numBands = 16;
  const edges = [];
  for (let b = 0; b <= numBands; b++) {
    edges.push(40 * Math.pow(400, b / numBands)); // 40 Hz .. 16000 Hz
  }
  const binHz = SAMPLE_RATE / win;
  const bandsA = [];
  const bandsB = [];
  let maxDb = -120;

  for (let off = 0; off + win <= n; off += hop) {
    const pA = fftMagSq(monoA.subarray(off, off + win));
    const pB = fftMagSq(monoB.subarray(off, off + win));
    const rowA = new Float64Array(numBands);
    const rowB = new Float64Array(numBands);
    for (let b = 0; b < numBands; b++) {
      const k0 = Math.max(1, Math.floor(edges[b] / binHz));
      const k1 = Math.min(pA.length, Math.max(k0 + 1, Math.ceil(edges[b + 1] / binHz)));
      let sA = 1e-12;
      let sB = 1e-12;
      for (let k = k0; k < k1; k++) {
        sA += pA[k];
        sB += pB[k];
      }
      const dA = 10 * Math.log10(sA);
      const dB = 10 * Math.log10(sB);
      rowA[b] = dA;
      rowB[b] = dB;
      if (dA > maxDb) maxDb = dA;
      if (dB > maxDb) maxDb = dB;
    }
    bandsA.push(rowA);
    bandsB.push(rowB);
  }

  let diffSum = 0;
  let activeCount = 0;
  const floorDb = maxDb - 50;
  const clampDb = maxDb - 60;
  for (let i = 0; i < bandsA.length; i++) {
    for (let b = 0; b < numBands; b++) {
      const a = bandsA[i][b];
      const d = bandsB[i][b];
      if (Math.max(a, d) > floorDb) {
        diffSum += Math.abs(Math.max(a, clampDb) - Math.max(d, clampDb));
        activeCount++;
      }
    }
  }
  const spectralDiff = activeCount > 0 ? diffSum / activeCount : 0;

  // Also check time-domain waveform difference ratio (catches pure phase/delay/stereo/ring-mod shifts!)
  let errSq = 0;
  let refSq = 1e-12;
  for (let i = 0; i < n; i++) {
    const d = monoB[i] - monoA[i];
    errSq += d * d;
    refSq += monoA[i] * monoA[i];
  }
  const waveRatio = Math.sqrt(errSq / refSq);
  const waveDeltaEquivDb = waveRatio > 0.08 ? Math.min(24, 20 * Math.log10(1 + waveRatio)) : 0;

  return Number(Math.max(spectralDiff, waveDeltaEquivDb).toFixed(2));
}

/**
 * Compile one or more SC3 SynthDef source snippets into `.scsyndef` files inside `outDir`
 * via headless `sclang` (no JACK/audio server required).
 */
async function compileSynthDefsToFiles(defSpecs, outDir) {
  const scriptPath = path.join(outDir, 'compile_defs.scd');
  const dirEsc = outDir.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const lines = [
    '(',
    'try {',
    ...defSpecs.map((src) => {
      const patched = String(src || '').replace(/\}\s*\)\s*\.add\s*;?\s*$/, `}).writeDefFile("${dirEsc}");`);
      return patched;
    }),
    '"DEFS_WRITTEN_OK".postln;',
    '} { |err| ("DEFS_WRITE_ERR: " ++ err.errorString).postln; 1.exit; };',
    '0.exit;',
    ')',
  ];
  await fs.promises.writeFile(scriptPath, lines.join('\n'), 'utf-8');
  const res = await execa('sclang', [scriptPath], {
    input: '',
    timeout: 15000,
    reject: false,
    env: { ...process.env, XDG_CONFIG_HOME: '/tmp/sc_no_startup', QT_QPA_PLATFORM: 'offscreen' },
  });
  const out = `${res.stdout || ''}\n${res.stderr || ''}`;
  if (!out.includes('DEFS_WRITTEN_OK') || /DEFS_WRITE_ERR|ERROR:/i.test(out)) {
    throw new Error(`sclang writeDefFile failed: ${out.slice(-400)}`);
  }
}

async function runScsynthNrt(oscPath, wavPath, defsDir, channels = 2) {
  const res = await execa(
    'scsynth',
    [
      '-N', oscPath, '_', wavPath,
      String(SAMPLE_RATE), 'WAV', 'float',
      '-i', '2', '-o', String(channels),
      '-a', '128', '-c', '256', '-b', '64', '-n', '512', '-z', '64',
      '-m', '65536', '-w', '256',
    ],
    {
      timeout: 15000,
      reject: false,
      env: { ...process.env, SC_SYNTHDEF_PATH: defsDir },
    }
  );
  if (res.exitCode !== 0 || !fs.existsSync(wavPath)) {
    throw new Error(`scsynth -N failed (exit=${res.exitCode} sig=${res.signal || 'none'}): ${(res.stderr || res.stdout || '').slice(-300)}`);
  }
}

/**
 * Offline NRT audio proof for a bespoke Voice SynthDef:
 * confirms real non-silent, finite, bounded stereo output over a 1.5s test note.
 */
export async function proveCustomVoiceSynthDef({ defName, scdCode, usesSampleBank = false, isDrum = false }) {
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'mc-prove-voice-'));
  try {
    await compileSynthDefsToFiles([scdCode], tmpDir);
    const defFile = path.join(tmpDir, `${defName}.scsyndef`);
    if (!fs.existsSync(defFile)) {
      return { ok: false, skipped: false, reason: `Missing compiled ${defName}.scsyndef` };
    }
    const defBytes = await fs.promises.readFile(defFile);

    const oscPath = path.join(tmpDir, 'voice.osc');
    const wavPath = path.join(tmpDir, 'voice.wav');
    const sampleWav = path.join(tmpDir, 'test_sample.wav');

    const initMsgs = [
      oscMessage('/d_recv', [defBytes]),
      oscMessage('/g_new', [1, 0, 0]),
      // pbBus=1 (0), modBus=2 (0.25), cutBus=3 (0.7), resBus=4 (0.35), macroA=5 (0.5), macroB=6 (0.5)
      oscMessage('/c_set', [1, { type: 'f', v: 0.0 }, 2, { type: 'f', v: 0.25 }, 3, { type: 'f', v: 0.7 }, 4, { type: 'f', v: 0.35 }, 5, { type: 'f', v: 0.5 }, 6, { type: 'f', v: 0.5 }]),
    ];
    if (usesSampleBank) {
      writeTestSampleWav(sampleWav);
      initMsgs.push(oscMessage('/b_allocRead', [0, sampleWav, 0, 0]));
    }

    const makeNoteArgs = (nodeId, midiNote, sustainSec) => {
      const a = [
        defName, nodeId, 0, 1,
        'out', 0, 'kickScOut', 20, 'pbBus', 1, 'modBus', 2, 'cutBus', 3, 'resBus', 4, 'macroA', 5, 'macroB', 6,
        'midinote', { type: 'f', v: midiNote }, 'sustain', { type: 'f', v: sustainSec }, 'amp', { type: 'f', v: 0.7 },
        'isAcc', { type: 'f', v: 1.0 }, 'isStac', { type: 'f', v: 0.0 },
      ];
      if (usesSampleBank) {
        a.push('buf', 0, 'root', { type: 'f', v: midiNote }, 'gain', { type: 'f', v: 1.0 }, 'startOffsetSec', { type: 'f', v: 0.0 });
      }
      return a;
    };

    const bundles = [{ time: 0.0, messages: initMsgs }];
    if (isDrum) {
      // Test kick (36), snare (38), and hat (42) so GM-dispatched bespoke drum SynthDefs prove cleanly
      bundles.push(
        { time: 0.05, messages: [oscMessage('/s_new', makeNoteArgs(1000, 36.0, 0.35))] },
        { time: 0.45, messages: [oscMessage('/c_set', [5, { type: 'f', v: 0.85 }, 6, { type: 'f', v: 0.75 }]), oscMessage('/s_new', makeNoteArgs(1001, 38.0, 0.3))] },
        { time: 0.85, messages: [oscMessage('/s_new', makeNoteArgs(1002, 42.0, 0.2))] },
        { time: 1.45, messages: [oscMessage('/c_set', [0, { type: 'f', v: 0.0 }])] }
      );
    } else {
      bundles.push(
        { time: 0.05, messages: [oscMessage('/s_new', makeNoteArgs(1000, 60.0, 0.9))] },
        { time: 0.45, messages: [oscMessage('/c_set', [5, { type: 'f', v: 0.9 }, 6, { type: 'f', v: 0.8 }])] },
        { time: 1.45, messages: [oscMessage('/c_set', [0, { type: 'f', v: 0.0 }])] }
      );
    }
    writeOscScore(oscPath, bundles);

    await runScsynthNrt(oscPath, wavPath, tmpDir, 2);
    const { samples, numCh } = readFloatWav(wavPath);
    const stats = analyzeSignal(samples, numCh);

    if (stats.nanCount > 0) {
      return { ok: false, skipped: false, ...stats, reason: `Detected ${stats.nanCount} NaN/Inf samples` };
    }
    if (stats.peak > 4.0) {
      return { ok: false, skipped: false, ...stats, reason: `Audio blowup (peak=${stats.peakDb} dBFS)` };
    }
    if (stats.rmsDb < -56.0 || stats.peakDb < -44.0) {
      return { ok: false, skipped: false, ...stats, reason: `Silent/near-silent output (rms=${stats.rmsDb} dBFS, peak=${stats.peakDb} dBFS)` };
    }
    return { ok: true, skipped: false, peakDb: stats.peakDb, rmsDb: stats.rmsDb, nanCount: 0, reason: 'Verified audible & finite in scsynth -N' };
  } catch (err) {
    if (err.code === 'ENOENT') {
      return { ok: true, skipped: true, reason: 'sclang/scsynth not on PATH (NRT proof skipped)' };
    }
    return { ok: false, skipped: false, reason: err.message };
  } finally {
    await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

const TEST_HARNESS_DEFS = [
  `SynthDef(\\mcProveSrc, {
    arg out = 16, scOut = 18;
    var env, pulse, chord, st, scSig;
    RandSeed.ir(1, 12345);
    env = EnvGen.kr(Env([0, 1, 0.75, 0.85, 0], [0.02, 0.6, 0.8, 0.25]), doneAction: 2);
    pulse = Decay2.ar(Impulse.ar(4.0), 0.002, 0.09);
    chord = (Saw.ar([146.83, 220.0, 329.63]) * 0.16).sum + (SinOsc.ar(73.42) * 0.22) + (PinkNoise.ar(0.08) * pulse);
    st = [chord, DelayC.ar(chord, 0.02, 0.007)] * env;
    scSig = (SinOsc.ar(55.0) * pulse * 0.9).dup;
    Out.ar(out, Sanitize.ar(LeakDC.ar(st)));
    Out.ar(scOut, Sanitize.ar(LeakDC.ar(scSig)));
  }).add;`,
  `SynthDef(\\mcProveOut, {
    arg inBus = 16, out = 0;
    Out.ar(out, Sanitize.ar(In.ar(inBus, 2)));
  }).add;`,
];

/**
 * Offline NRT A/B ablation proof for a bespoke Insert FX / Sidechain SynthDef:
 * renders Render A (`amtBus=0.0`) vs Render B (`amtBus=1.0`, `paramABus=testParamA`, `paramBBus=testParamB`)
 * and verifies finite bounded output AND measurable audible transformation (`diffDb >= minDiffDb`).
 */
export async function proveCustomFxSynthDef({
  defName,
  scdCode,
  testParamA = 0.75,
  testParamB = 0.75,
  minDiffDb = 0.5,
}) {
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'mc-prove-fx-'));
  try {
    await compileSynthDefsToFiles([...TEST_HARNESS_DEFS, scdCode], tmpDir);
    const fxFile = path.join(tmpDir, `${defName}.scsyndef`);
    if (!fs.existsSync(fxFile)) {
      return { ok: false, skipped: false, reason: `Missing compiled ${defName}.scsyndef` };
    }
    const [srcBytes, outBytes, fxBytes] = await Promise.all([
      fs.promises.readFile(path.join(tmpDir, 'mcProveSrc.scsyndef')),
      fs.promises.readFile(path.join(tmpDir, 'mcProveOut.scsyndef')),
      fs.promises.readFile(fxFile),
    ]);

    const renderMode = async (tag, amtVal) => {
      const oscPath = path.join(tmpDir, `${tag}.osc`);
      const wavPath = path.join(tmpDir, `${tag}.wav`);
      writeOscScore(oscPath, [
        {
          time: 0.0,
          messages: [
            oscMessage('/d_recv', [srcBytes]),
            oscMessage('/d_recv', [fxBytes]),
            oscMessage('/d_recv', [outBytes]),
            oscMessage('/g_new', [1, 0, 0]),
            oscMessage('/g_new', [2, 3, 1]),
            oscMessage('/g_new', [3, 3, 2]),
            // amtBus=10, paramABus=11, paramBBus=12
            oscMessage('/c_set', [
              10, { type: 'f', v: amtVal },
              11, { type: 'f', v: testParamA },
              12, { type: 'f', v: testParamB },
            ]),
            oscMessage('/s_new', [defName, 2000, 0, 2, 'bus', 16, 'sidechainBus', 18, 'amtBus', 10, 'paramABus', 11, 'paramBBus', 12]),
            oscMessage('/s_new', ['mcProveOut', 3000, 0, 3, 'inBus', 16, 'out', 0]),
          ],
        },
        {
          time: 0.04,
          messages: [oscMessage('/s_new', ['mcProveSrc', 1000, 0, 1, 'out', 16, 'scOut', 18])],
        },
        {
          time: 0.85,
          messages: [
            oscMessage('/c_set', [
              11, { type: 'f', v: Math.min(1, Math.max(0, 1.0 - testParamA * 0.5)) },
              12, { type: 'f', v: Math.min(1, Math.max(0, 1.0 - testParamB * 0.4)) },
            ]),
          ],
        },
        { time: 1.84, messages: [oscMessage('/g_freeAll', [0])] },
        { time: 1.85, messages: [oscMessage('/c_set', [0, { type: 'f', v: 0.0 }])] },
      ]);
      await runScsynthNrt(oscPath, wavPath, tmpDir, 2);
      const { samples, numCh } = readFloatWav(wavPath);
      return analyzeSignal(samples, numCh);
    };

    const dry = await renderMode('dry', 0.0);
    const wet = await renderMode('wet', 1.0);

    if (wet.nanCount > 0) {
      return { ok: false, skipped: false, nanCount: wet.nanCount, reason: `Detected ${wet.nanCount} NaN/Inf samples when active` };
    }
    if (wet.peak > 4.0) {
      return { ok: false, skipped: false, peakWetDb: wet.peakDb, reason: `FX blowup (peak=${wet.peakDb} dBFS)` };
    }
    const diffDb = measureSpectralDiffDb(dry.mono, wet.mono);
    if (diffDb < minDiffDb) {
      return {
        ok: false,
        skipped: false,
        diffDb,
        rmsDryDb: dry.rmsDb,
        rmsWetDb: wet.rmsDb,
        peakWetDb: wet.peakDb,
        nanCount: 0,
        reason: `Inaudible FX delta (${diffDb} dB < ${minDiffDb} dB threshold)`,
      };
    }
    return {
      ok: true,
      skipped: false,
      diffDb,
      rmsDryDb: dry.rmsDb,
      rmsWetDb: wet.rmsDb,
      peakWetDb: wet.peakDb,
      nanCount: 0,
      reason: `Verified audible (${diffDb} dB A/B delta in scsynth -N)`,
    };
  } catch (err) {
    if (err.code === 'ENOENT') {
      return { ok: true, skipped: true, diffDb: null, reason: 'sclang/scsynth not on PATH (NRT proof skipped)' };
    }
    return { ok: false, skipped: false, diffDb: 0, reason: err.message };
  } finally {
    await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}
