/**
 * MEDIOCRE Studio — Interactive Background Job Runner
 *
 * Spawns and tracks child CLI tasks triggered from the Web Studio:
 *   - Fork enhancement (`node src/index.js enhance <branch.abc> ...`)
 *   - Regenerate SC3 patch (`node src/index.js sc3 <file.abc> ...`)
 *   - Make plugins from the new sounds (`plugin-shelf.js web | native <manifest> ...`)
 *   - Record 24-bit/48 kHz WAVs (`take-job.js record <patch>`, which runs `<stem>_sc3.sh`)
 * Clean SIGINT teardown guarantees zero orphan processes.
 */

import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { getAbc2midiBinary } from '../utils/llm-client.js';
import { PLUGINS_AT_END, SETTINGS } from './compose.js';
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

  // log: a file for all it says. Such a job is on its own: it goes on when the Studio is closed
  _spawnJob({ kind, label, about, cmd, args, log = null, cwd = this.rootDir, env = { ...process.env, ...SETTINGS, MEDIOCRE_ABC2MIDI: getAbc2midiBinary() } }) {
    const id = `job-${kind}-${Date.now()}-${this.jobs.size}`;
    const fd = log && fs.openSync(log, 'a');
    const child = spawn(cmd, args, { cwd, env, ...(log && { detached: true, stdio: ['ignore', fd, fd] }) });
    if (log) { fs.closeSync(fd); child.unref(); }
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
    let read = () => {};
    if (log) {
      let at = 0;
      read = () => { const { size } = fs.statSync(log); if (size <= at) return; const b = Buffer.alloc(Math.min(size - at, 1 << 20)); const f = fs.openSync(log, 'r'); at += fs.readSync(f, b, 0, b.length, at); fs.closeSync(f); process.stdout.write(b); push(b); };
      job.reader = setInterval(() => { try { read(); } catch { /* the next look finds it */ } }, 500);
      job.reader.unref();
    } else {
      child.stdout.on('data', (d) => { process.stdout.write(d); push(d); });
      child.stderr.on('data', (d) => { process.stderr.write(d); push(d); });
    }
    child.on(log ? 'exit' : 'close', (code) => {
      if (log) { clearInterval(job.reader); try { read(); } catch { /* the file is there to read */ } }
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

  /** A whole new piece, with the command that the page shows */
  runPiece({ args, port, label, log, plugins = false }) {
    return this._spawnJob({ kind: 'piece', env: { ...process.env, ...SETTINGS, MEDIOCRE_ABC2MIDI: getAbc2midiBinary(), [PLUGINS_AT_END]: plugins ? '1' : '' }, about: { port, log: path.relative(this.rootDir, log).split(path.sep).join('/') }, label, cmd: process.execPath, args: [CLI, ...args], log });
  }

  /** Has the composer change a fork, a copy of `from`, to fit one idea */
  runFork({ node, score, from, idea, work, provider = '--claude-code' }) {
    return this._spawnJob({
      kind: 'fork',
      about: { node: node.id, parent: node.parentId },
      label: `Fork · ${node.label}`,
      cmd: process.execPath,
      args: [fileURLToPath(new URL('./fork-job.js', import.meta.url)), provider, score, '--from', from, '--idea', idea, '--work', work],
    });
  }

  /** The script beside a patch, as `/api/jobs/capture` names it. It records into a folder of its own, so an earlier recording is never replaced. */
  runSc3CaptureScript({ scriptRelPath, mode = 'silent', stereoOnly = false, startSec = null, endSec = null }) {
    const patch = resolveSafeWorkspaceFile(this.rootDir, String(scriptRelPath || '').replace(/_sc3\.sh$/, '.scd'));
    if (!patch?.endsWith('.scd') || !fs.existsSync(patch)) throw refuse(404, 'NO_PATCH', 'The patch of this script was not found');
    return this.runTake({ patch, play: mode === 'play', stereoOnly, start: startSec, end: endSec });
  }

  /** Makes one recording. start and end are song seconds; bars is only kept for the list. */
  runTake({ patch, patchRel = path.relative(this.rootDir, patch).split(path.sep).join('/'), play = false, stereoOnly = false, start = null, end = null, bars = null }) {
    if (!fs.existsSync(patch.replace(/\.scd$/, '_sc3.sh'))) throw refuse(404, 'NO_SCRIPT', 'The recording script (_sc3.sh) is not next to this patch');
    // Recording runs in real time. Two at once would make both of them break up
    if ([...this.jobs.values()].some((j) => j.kind === 'take' && j.status === 'running')) throw refuse(409, 'BUSY', 'Another recording is running. Start this one when it is done');
    const id = new Date().toISOString().replace(/[:.]/g, '-');
    return this._spawnJob({
      kind: 'take',
      about: { patch: patchRel, take: id, start: start ?? 0, end, bars, play },
      label: `Recording · ${path.basename(patch)}`,
      cmd: process.execPath,
      args: [fileURLToPath(new URL('./take-job.js', import.meta.url)), 'record', patch, '--id', id,
        ...(start != null ? ['--start', String(start)] : []), ...(end != null ? ['--end', String(end)] : []),
        ...(bars ? ['--from', String(bars[0]), '--to', String(bars[1])] : []), ...(play ? ['--play'] : []), ...(stereoOnly ? ['--stereo-only'] : [])],
    });
  }

  /** Measures a recording that was made in the terminal (`first`) or was broken off */
  runLook({ patch, patchRel, take = 'first', page = false }) {
    const same = [...this.jobs.values()].find((j) => j.kind === 'take-look' && j.about.patch === patchRel && j.about.take === take && j.status === 'running');
    if (same) return this.list().find((j) => j.id === same.id);
    return this._spawnJob({ kind: 'take-look', about: { patch: patchRel, take }, label: `Measuring · ${path.basename(patch)}`, cmd: process.execPath, args: [fileURLToPath(new URL('./take-job.js', import.meta.url)), page ? 'page' : 'look', patch, '--id', take] });
  }

  // Listening takes long and uses your plan, so one at a time. It writes over what it said the last time, so that is copied first
  _listen(kind, abc, about, args) {
    if ([...this.jobs.values()].some((j) => ['listen', 'improve'].includes(j.kind) && j.status === 'running')) throw refuse(409, 'BUSY', 'The audio critic is listening to something else. Start this when it is done');
    const stem = abc.replace(/\.abc$/, ''), ends = ['_critic.json', '_critic.md', ...(kind === 'improve' ? ['.scd', '_sc3.sh', '_bespoke_manifest.json', '_sc3_meta.json', '_sc3_events.tsv', '_sc3_cc.tsv', '_sc3_pb.tsv', '_studio_run.json', '_audio_review_history.json'] : [])];
    const old = ends.map((e) => stem + e).filter((f) => fs.existsSync(f));
    if (old.length) keepCopies(...old);
    return this._spawnJob({ kind, about, label: `${kind === 'listen' ? 'Listening' : 'Listen and improve'} · ${path.basename(abc)}`, cmd: process.execPath, args: [CLI, ...args] });
  }

  /** The audio critic hears one recording and says what it finds. It changes nothing */
  runListen({ wav, abc, score }) {
    return this._listen('listen', abc, { score }, ['--agy', 'critic', wav, '--abc', abc, '-o', path.dirname(abc)]);
  }

  /** Records, listens, changes the sounds or the notes, and listens again. ElevenLabs stays off: it costs credits */
  runImprove({ abc, score, rounds = 2, provider = '--claude-code' }) {
    return this._listen('improve', abc, { score, rounds }, [provider, 'sc3', abc, '--audio-critic', '--max-audio-revisions', String(rounds), '--no-elevenlabs']);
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
      if (j.reader) clearInterval(j.reader);
      if (j.status === 'running' && j.kind !== 'piece') {
        try { j.child.kill('SIGINT'); } catch { /* ignore */ }
      }
    }
  }
}
