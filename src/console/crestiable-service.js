/**
 * MEDIOCRE Studio — Crestiable Mastering Integration Service
 *
 * Bridges MEDIOCRE's 24-bit/48 kHz SC3 outputs with Crestiable:
 *   1. Client-side WebAssembly mastering (serves `crestiable.wasm` from CRESTIABLE_DIR, zero upload)
 *   2. Persisting mastered 32-bit float / 24-bit PCM WAVs + verified 32x true-peak/LUFS metrics into the run directory
 *   3. Optional deep multi-stem / `--peak-shaper` Rust+PyTorch reverse-mode adjoint optimization via `crestiable.optimize`
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';

export function getCrestiableDir() {
  const env = process.env.CRESTIABLE_DIR;
  if (env) return path.resolve(env.startsWith('~/') ? path.join(os.homedir(), env.slice(2)) : env);
  return path.join(os.homedir(), 'code', 'crestiable-master');
}

export function getCrestiableWasmPath() {
  const dir = getCrestiableDir();
  const candidates = [
    path.join(dir, 'site', 'master', 'crestiable.wasm'),
    path.join(dir, 'crestiable.wasm'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

export function getCrestiableCapabilities() {
  const dir = getCrestiableDir();
  const wasmPath = getCrestiableWasmPath();
  const hasOptimize = fs.existsSync(path.join(dir, 'pyproject.toml')) && fs.existsSync(path.join(dir, 'crestiable', 'optimize.py'));
  return {
    crestiableDir: dir,
    wasmAvailable: Boolean(wasmPath),
    wasmPath,
    wasmSizeBytes: wasmPath ? fs.statSync(wasmPath).size : 0,
    deepOptimizeAvailable: hasOptimize,
  };
}

/**
 * Save a browser-mastered WAV buffer + metrics JSON into the run directory.
 */
export async function saveMasteredOutput({ rootDir, runRelDir, stem, targetLufs, peakCeiling, bitDepth = 24, wavBuffer, metrics = {} }) {
  const runAbs = path.resolve(rootDir, runRelDir);
  const relCheck = path.relative(rootDir, runAbs);
  if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
    throw new Error('Target directory is outside workspace');
  }
  await fs.promises.mkdir(runAbs, { recursive: true });

  const safeStem = String(stem || 'master').replace(/[^a-zA-Z0-9._-]+/g, '_');
  const lufsTag = String(targetLufs ?? -14).replace(/[^0-9.-]/g, '').replace('-', 'm');
  const bitTag = Number(bitDepth) === 32 ? '32f' : '24bit';
  const wavName = `${safeStem}-crestiable-${lufsTag}lufs-${bitTag}.wav`;
  const wavAbs = path.join(runAbs, wavName);
  const metricsName = `${safeStem}-crestiable-${lufsTag}lufs-metrics.json`;
  const metricsAbs = path.join(runAbs, metricsName);

  await fs.promises.writeFile(wavAbs, wavBuffer);
  await fs.promises.writeFile(metricsAbs, JSON.stringify({
    engine: 'crestiable.wasm',
    savedAt: new Date().toISOString(),
    sourceStem: stem,
    targetLufs: Number(targetLufs),
    peakCeiling: Number(peakCeiling),
    bitDepth: Number(bitDepth),
    wavFile: wavName,
    ...metrics,
  }, null, 2));

  return {
    wavRelPath: path.relative(rootDir, wavAbs).split(path.sep).join('/'),
    metricsRelPath: path.relative(rootDir, metricsAbs).split(path.sep).join('/'),
    wavName,
    sizeBytes: wavBuffer.length,
  };
}

/**
 * Manage an optional deep GPU/CLI `crestiable.optimize` job (multi-stem or --peak-shaper).
 */
export class CrestiableDeepRunner {
  constructor() {
    this.active = null;
  }

  status() {
    if (!this.active) return { running: false };
    return {
      running: true,
      id: this.active.id,
      startedAt: this.active.startedAt,
      mode: this.active.mode,
      targetLufs: this.active.targetLufs,
      peakCeiling: this.active.peakCeiling,
      recentLog: this.active.logs.slice(-30),
    };
  }

  start({ rootDir, runRelDir, stem, stemFiles, targetLufs = -14.0, peakCeiling = -1.0, mode = 'peak-shaper', objective = 'clean-nmr', paramBlockS = 10, iterations = 200, device = 'cuda', onUpdate }) {
    if (this.active) throw new Error('A Crestiable deep mastering job is already running');
    const cDir = getCrestiableDir();
    if (!fs.existsSync(path.join(cDir, 'pyproject.toml'))) {
      throw new Error(`Crestiable repo not found at ${cDir} (set CRESTIABLE_DIR)`);
    }

    const absStems = (stemFiles || []).map((rel) => {
      const abs = path.resolve(rootDir, rel);
      if (!fs.existsSync(abs)) throw new Error(`Stem file not found: ${rel}`);
      return abs;
    });
    if (absStems.length === 0) throw new Error('At least one input WAV is required');

    const runAbs = path.resolve(rootDir, runRelDir);
    const outSub = path.join(runAbs, `crestiable-deep-${stem}-${Date.now()}`);
    fs.mkdirSync(outSub, { recursive: true });
    const outWav = path.join(outSub, `${stem}-crestiable-deep.wav`);

    const args = [
      'run', 'python', '-m', 'crestiable.optimize',
      '--stems', ...absStems,
      `--target-lufs=${targetLufs}`,
      `--peak-ceiling=${peakCeiling}`,
      '--param-block-s', String(paramBlockS),
      '--iterations', String(iterations),
      '--device', String(device),
      '--run-dir', outSub,
      '--export', outWav,
    ];
    if (mode === 'peak-shaper') {
      args.push('--peak-shaper');
    } else {
      args.push('--objective', objective, '--disable-slow', '--mask-pct', '0');
    }

    const child = spawn('uv', args, { cwd: cDir, env: process.env });
    const job = {
      id: `crest-${Date.now()}`,
      child,
      startedAt: new Date().toISOString(),
      mode,
      targetLufs,
      peakCeiling,
      outDir: outSub,
      outWav,
      logs: [],
    };
    this.active = job;

    const pushLog = (chunk) => {
      const lines = String(chunk).split('\n').map((l) => l.trim()).filter(Boolean);
      for (const l of lines) {
        job.logs.push(l);
        if (job.logs.length > 200) job.logs.shift();
      }
      onUpdate?.({ type: 'crestiable_progress', status: this.status() });
    };

    child.stdout.on('data', pushLog);
    child.stderr.on('data', pushLog);
    child.on('close', (code) => {
      const doneInfo = {
        type: 'crestiable_done',
        exitCode: code,
        outWavRel: fs.existsSync(outWav) ? path.relative(rootDir, outWav).split(path.sep).join('/') : null,
        deltaWavRel: fs.existsSync(path.join(outSub, 'out_delta.wav'))
          ? path.relative(rootDir, path.join(outSub, 'out_delta.wav')).split(path.sep).join('/')
          : null,
        metricsRel: fs.existsSync(path.join(outSub, 'results.json'))
          ? path.relative(rootDir, path.join(outSub, 'results.json')).split(path.sep).join('/')
          : null,
      };
      this.active = null;
      onUpdate?.(doneInfo);
    });

    return this.status();
  }

  cancel() {
    if (!this.active) return false;
    try { this.active.child.kill('SIGINT'); } catch { /* ignore */ }
    return true;
  }
}
