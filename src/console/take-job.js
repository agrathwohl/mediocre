#!/usr/bin/env node
/**
 * MEDIOCRE Studio — makes one recording with the run's own `<stem>_sc3.sh`, in a new folder, then measures it.
 *
 *   node src/console/take-job.js record PATCH.scd --id NAME [--start SEC --end SEC] [--from BAR --to BAR] [--play] [--stereo-only]
 *   node src/console/take-job.js look PATCH.scd [--id NAME]   measures a recording that was made in the terminal, or one that was broken off; does not change it
 *   node src/console/take-job.js page PATCH.scd --id NAME      measures a recording that the page made. The patch itself need not be there
 *
 * SIGINT stops the recording. What was recorded until then is kept.
 */
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { fingerprint, lookAt, readLevels, readTakes, takesHome } from './takes.js';

for (const out of [process.stdout, process.stderr]) out.on('error', () => {});   // the Studio was closed: go on, so that the recording ends well
const [, , what, given, ...rest] = process.argv;
const has = (flag) => rest.includes(flag);
const value = (flag) => (has(flag) ? rest[rest.indexOf(flag) + 1] : null);
const patch = path.resolve(given || '');
if (!['record', 'look', 'page'].includes(what) || !patch.endsWith('.scd') || (what !== 'page' && !fs.existsSync(patch))) { console.error('ABORT: give record or look, and a .scd patch'); process.exit(2); }
const stem = path.basename(patch, '.scd');
const home = takesHome(patch);
const save = (file, data) => { fs.writeFileSync(`${file}.tmp`, JSON.stringify(data, null, 1)); fs.renameSync(`${file}.tmp`, file); };

/** The samples that SuperCollider did not find, by its own log */
function samplesGone(log) {
  const missing = [...new Set([...log.matchAll(/Missing central studio bank: (\S+)/g)].map((m) => m[1]))];
  return { missing, ...(/Studio sample manifest not found/.test(log) && { noSamples: true }) };
}

/** Runs a program, shows all it says, and gives it back too */
function run(cmd, args, onChild = () => {}) {
  return new Promise((ok) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    onChild(child);
    let said = '';
    child.stdout.on('data', (d) => { said += d; process.stdout.write(d); });
    child.stderr.on('data', (d) => { said += d; process.stderr.write(d); });
    child.on('error', (e) => { console.error(`ABORT: ${cmd} did not start: ${e.message}`); ok({ code: 1, said: `ABORT: ${cmd} did not start: ${e.message}` }); });
    child.on('close', (code) => ok({ code, said }));
  });
}

if (what === 'look' || what === 'page') {
  const id = value('--id') || 'first';
  const t = readTakes(patch).find((x) => x.id === id);
  if (!t) { console.error('ABORT: there is no such recording of this patch'); process.exit(1); }
  const of = fs.statSync(t.multi || t.stereo).mtimeMs;
  const own = id === 'first' ? { of } : what === 'page' ? JSON.parse(fs.readFileSync(path.join(home, id, 'take.json'), 'utf-8')) : { ...JSON.parse(fs.readFileSync(path.join(home, id, 'take.json'), 'utf-8')), state: 'stopped', why: 'The Studio was closed during this recording' };
  const info = { ...own, ...lookAt({ stem: path.join(path.dirname(patch), stem), stereo: t.stereo, multi: t.multi, start: own.start || 0, end: own.end ?? null }) };
  if (what === 'page') info.lead = 0;   // the page starts the file exactly at the first bar
  const log = path.join(home, id, `${stem}-sc3.log`);
  if (id !== 'first' && fs.existsSync(log)) Object.assign(info, samplesGone(fs.readFileSync(log, 'utf-8')));
  if (t.stereo) {
    const { said } = await run('ffmpeg', ['-hide_banner', '-nostats', '-i', t.stereo, '-filter_complex', 'ebur128=peak=true', '-f', 'null', '-']);   // the same measure as in the script
    const lufs = [...said.matchAll(/\bI:\s*(-?[\d.]+) LUFS/g)].at(-1);
    const peak = [...said.matchAll(/Peak:\s*(-?[\d.]+) dBFS/g)].at(-1);
    if (lufs) info.lufs = Number(lufs[1]);
    if (peak) info.peak = Number(peak[1]);
  }
  fs.mkdirSync(home, { recursive: true });
  save(id === 'first' ? path.join(home, 'first.json') : path.join(home, id, 'take.json'), info);
  console.log('Measured.');
} else {
  const id = value('--id');
  if (!/^[\w-]+$/.test(id || '')) { console.error('ABORT: --id NAME is missing'); process.exit(2); }
  const dir = path.join(home, id);
  if (fs.existsSync(dir)) { console.error(`ABORT: ${dir} is there already`); process.exit(2); }   // never into a folder that holds a recording
  fs.mkdirSync(dir, { recursive: true });
  const [start, end] = [Number(value('--start') || 0), value('--end') == null ? null : Number(value('--end'))];
  const card = path.join(dir, 'take.json');
  const info = { state: 'working', at: new Date().toISOString(), start, end, ...(value('--from') && { bars: [Number(value('--from')), Number(value('--to'))] }), made: fingerprint(patch), levels: readLevels(fs.readFileSync(patch, 'utf-8')) };
  fs.copyFileSync(patch, path.join(dir, `${stem}.scd`));
  save(card, info);

  let stopped = false;
  let child;
  const stop = () => { if (stopped) return; stopped = true; child?.kill('SIGINT'); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  const script = path.join(path.dirname(patch), `${stem}_sc3.sh`);
  const { code, said } = await run('bash', [script, has('--play') ? '--play' : '--silent', '--out-dir', dir, ...(has('--stereo-only') ? ['--stereo-only'] : []), ...(start || end != null ? ['--start', String(start), '--end', String(end ?? -1)] : [])], (c) => { child = c; if (stopped) c.kill('SIGINT'); });

  const log = path.join(dir, `${stem}-sc3.log`);
  const heard = fs.existsSync(log) ? fs.readFileSync(log, 'utf-8') : '';
  const pick = (re) => { const m = re.exec(said); return m ? Number(m[1]) : undefined; };
  info.lufs = pick(/LUFS=(-?[\d.]+)/);
  info.peak = pick(/TP=(-?[\d.]+)/);
  info.breaks = pick(/xruns=(\d+)/);
  Object.assign(info, samplesGone(heard));
  const t = readTakes(patch).find((x) => x.id === id);
  try {
    if (!t?.stereo && !t?.multi) throw new Error(/ABORT: (.+)/.exec(said)?.[1] || /BOOT FAIL/.test(said) && 'SuperCollider did not start' || 'No WAV file was written');
    Object.assign(info, lookAt({ stem: path.join(path.dirname(patch), stem), stereo: t.stereo, multi: t.multi, start, end }));
    info.state = stopped ? 'stopped' : code === 0 ? 'done' : 'failed';
    if (info.state === 'failed') info.why = /ABORT: (.+)/.exec(said)?.[1] || 'The recording script ended with an error';
  } catch (e) { info.state = stopped ? 'stopped' : 'failed'; info.why = e.message; }
  save(card, info);
  console.log(info.state === 'done' ? `Recorded: ${dir}` : `Not complete: ${info.why || 'stopped'}`);
  process.exit(info.state === 'failed' ? 1 : 0);
}
