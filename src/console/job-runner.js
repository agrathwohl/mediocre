/**
 * MEDIOCRE Studio — Interactive Background Job Runner
 *
 * Spawns and tracks child CLI tasks triggered from the Web Studio:
 *   - Fork enhancement (`node src/index.js enhance <branch.abc> ...`)
 *   - Regenerate SC3 patch (`node src/index.js sc3 <file.abc> ...`)
 *   - Make plugins from the new sounds (`plugin-shelf.js web | native <manifest> ...`)
 *   - Record 24-bit/48 kHz WAVs (`<stem>_sc3.sh --silent | --play`)
 * Clean SIGINT teardown guarantees zero orphan processes.
 */

import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { getAbc2midiBinary } from '../utils/llm-client.js';

export class StudioJobRunner {
  constructor(rootDir, onEvent = () => {}) {
    this.rootDir = rootDir;
    this.onEvent = onEvent;
    /** @type {Map<string, any>} */
    this.jobs = new Map();
  }

  list() {
    return [...this.jobs.values()].map((j) => ({
      id: j.id,
      kind: j.kind,
      label: j.label,
      status: j.status,
      startedAt: j.startedAt,
      endedAt: j.endedAt || null,
      exitCode: j.exitCode ?? null,
      recentLogs: j.logs.slice(-25),
    }));
  }

  _spawnJob({ kind, label, cmd, args, cwd = this.rootDir, env = { ...process.env, MEDIOCRE_ABC2MIDI: getAbc2midiBinary() } }) {
    const id = `job-${kind}-${Date.now()}-${this.jobs.size}`;
    const child = spawn(cmd, args, { cwd, env });
    const job = {
      id,
      kind,
      label,
      status: 'running',
      startedAt: new Date().toISOString(),
      endedAt: null,
      exitCode: null,
      child,
      logs: [],
    };
    this.jobs.set(id, job);

    const push = (chunk) => {
      for (const line of String(chunk).split('\n')) {
        const t = line.trim();
        if (!t) continue;
        job.logs.push(t);
        if (job.logs.length > 200) job.logs.shift();
      }
      this.onEvent({ type: 'jobs', jobs: this.list() });
    };

    child.stdout.on('data', push);
    child.stderr.on('data', push);
    child.on('close', (code) => {
      job.status = code === 0 ? 'completed' : 'error';
      job.exitCode = code;
      job.endedAt = new Date().toISOString();
      this.onEvent({ type: 'jobs', jobs: this.list() });
    });
    child.on('error', (err) => {
      job.status = 'error';
      job.logs.push(`Spawn error: ${err.message}`);
      job.endedAt = new Date().toISOString();
      this.onEvent({ type: 'jobs', jobs: this.list() });
    });

    this.onEvent({ type: 'jobs', jobs: this.list() });
    return this.list().find((x) => x.id === id);
  }

  runEnhanceBranch({ abcRelPath, maxIterations = 3, providerFlag = '--claude-code' }) {
    const abs = path.resolve(this.rootDir, abcRelPath);
    if (!fs.existsSync(abs)) throw new Error(`ABC file not found: ${abcRelPath}`);
    const args = ['src/index.js'];
    if (providerFlag) args.push(providerFlag);
    args.push('enhance', abs, '--max-iterations', String(maxIterations));
    return this._spawnJob({
      kind: 'enhance',
      label: `Enhance ${path.basename(abcRelPath)}`,
      cmd: process.execPath,
      args,
    });
  }

  runSc3Generate({ abcRelPath, deterministic = false, render = false, mode = 'silent', providerFlag = '--claude-code', paidSinging = false }) {
    const abs = path.resolve(this.rootDir, abcRelPath);
    if (!fs.existsSync(abs)) throw new Error(`ABC file not found: ${abcRelPath}`);
    const args = ['src/index.js', ...(providerFlag ? [providerFlag] : []), 'sc3', abs, '--mode', mode, ...(paidSinging === true ? ['--elevenlabs', 'auto'] : ['--no-elevenlabs'])];   // the sc3 command would use a paid ElevenLabs key by itself
    if (deterministic) args.push('--deterministic');
    if (render) args.push('--render');
    return this._spawnJob({
      kind: 'sc3',
      label: `SC3 ${render ? 'Build & Capture' : 'Patch'} · ${path.basename(abcRelPath)}`,
      cmd: process.execPath,
      args,
    });
  }

  runSc3CaptureScript({ scriptRelPath, mode = 'silent', stereoOnly = false, startSec = null, endSec = null }) {
    const abs = path.resolve(this.rootDir, scriptRelPath);
    if (!fs.existsSync(abs)) throw new Error(`Capture script not found: ${scriptRelPath}`);
    const args = [abs, mode === 'play' ? '--play' : '--silent'];
    if (stereoOnly) args.push('--stereo-only');
    if (startSec !== null && startSec !== undefined) args.push('--start', String(startSec));
    if (endSec !== null && endSec !== undefined) args.push('--end', String(endSec));
    return this._spawnJob({
      kind: 'capture',
      label: `Capture 24-bit WAV (${mode}) · ${path.basename(scriptRelPath)}`,
      cmd: 'bash',
      args,
    });
  }

  runPlugins({ manifest, defs, native = false, install = false }) {
    return this._spawnJob({
      kind: native ? 'plugin' : 'plugin-web',
      label: `${native ? 'VST3 and CLAP' : 'Browser version'} · ${defs.join(', ')}`,
      cmd: process.execPath,
      args: [fileURLToPath(new URL('./plugin-shelf.js', import.meta.url)), native ? 'native' : 'web', manifest, ...defs.flatMap((d) => ['--def', d]), ...(install ? ['--install'] : [])],
    });
  }

  cancel(jobId) {
    const j = this.jobs.get(jobId);
    if (!j || j.status !== 'running') return false;
    try { j.child.kill('SIGINT'); } catch { /* ignore */ }
    return true;
  }

  shutdownAll() {
    for (const j of this.jobs.values()) {
      if (j.status === 'running') {
        try { j.child.kill('SIGINT'); } catch { /* ignore */ }
      }
    }
  }
}
