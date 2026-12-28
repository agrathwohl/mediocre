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
import { keepCopies, refuse } from './studio-files.js';
import { resolveSafeWorkspaceFile } from './safe-file.js';

const CLI = fileURLToPath(new URL('../index.js', import.meta.url));   // the Studio can run in any folder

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
      about: j.about,
      status: j.status,
      startedAt: j.startedAt,
      endedAt: j.endedAt || null,
      exitCode: j.exitCode ?? null,
      recentLogs: j.logs.slice(-25),
    }));
  }

  _spawnJob({ kind, label, about, cmd, args, cwd = this.rootDir, env = { ...process.env, MEDIOCRE_ABC2MIDI: getAbc2midiBinary() } }) {
    const id = `job-${kind}-${Date.now()}-${this.jobs.size}`;
    const child = spawn(cmd, args, { cwd, env });
    const job = {
      id,
      kind,
      label,
      about,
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

    // The browser shows the last lines. The terminal shows all of them, so no error is hidden
    child.stdout.on('data', (d) => { process.stdout.write(d); push(d); });
    child.stderr.on('data', (d) => { process.stderr.write(d); push(d); });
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

  /** A score named by the browser, as an absolute path */
  _score(relPath) {
    const abs = resolveSafeWorkspaceFile(this.rootDir, relPath);
    if (!abs || !abs.endsWith('.abc')) throw refuse(404, 'NO_SCORE', `The score was not found: ${relPath}`);
    return abs;
  }

  runEnhanceBranch({ abcRelPath, maxIterations = 3, providerFlag = '--claude-code' }) {
    const abs = this._score(abcRelPath);
    const args = [CLI];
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
    const abs = this._score(abcRelPath);
    const args = [CLI, ...(providerFlag ? [providerFlag] : []), 'sc3', abs, '--mode', mode, ...(paidSinging === true ? ['--elevenlabs', 'auto'] : ['--no-elevenlabs'])];   // the sc3 command would use a paid ElevenLabs key by itself
    // The sound step writes over its earlier files, and you may have changed those here
    const made = ['.scd', '_sc3.sh', '_bespoke_manifest.json', '_sc3_meta.json', '_sc3_events.tsv', '_sc3_cc.tsv', '_sc3_pb.tsv', '_studio_run.json'].map((end) => abs.replace(/\.abc$/, end)).filter((f) => fs.existsSync(f));
    if (made.length) keepCopies(...made);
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

  runPlugins({ manifest, manifestRel, defs, native = false, install = false }) {
    const kind = native ? 'plugin' : 'plugin-web';
    // Builds share one folder, so two at once would write into each other
    if ([...this.jobs.values()].some((j) => j.kind === kind && j.status === 'running')) throw refuse(409, 'BUSY', 'Another plugin is being built. Start this one when it is done');
    return this._spawnJob({
      kind,
      about: { manifest: manifestRel, defs },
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
