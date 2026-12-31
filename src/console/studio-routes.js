/**
 * MEDIOCRE Studio — the calls that the parts in studio-ui/ make.
 *
 *   GET  /api/studio/run?file=ABC            one score with its notes, review, sounds and moves
 *   GET  /api/studio/run?file=SCD            the same from the patch: the notes it plays, with or without the score next to it
 *   POST /api/score/edit-bars                { file, edits: [{ voiceId, barNum, newBarAbc, was }] }        all or none
 *   POST /api/sc3/ramps                      { manifest, changes: [{ index, was, startVal, endVal }] }     manifest and patch together
 *   GET  /api/plugins?manifest=FILE          the new sounds, what plays in the browser, finished files
 *   GET  /api/flow?run=ID                    the steps of a run and what is worth knowing; &step=ID: the full log of one (agent-flow.js)
 *   POST /api/listen                         { score, recording }                                          job: the audio critic hears it
 *   POST /api/listen/improve                 { score, rounds }                                             job: record, listen, change, listen again
 *   POST /api/plugins/wasm                   { manifest, defs }                                            job: playable in the browser
 *   POST /api/plugins/build                  { manifest, defs, install }                                   job: VST3 and CLAP
 *   GET  /api/takes?patch=SCD                the recordings of a patch, its levels, and what this computer lacks for recording
 *   POST /api/takes/record                   { patch, start, end, bars, play }                             job: one new recording
 *   GET  /api/takes/voice?patch=&take=&voice=N   one voice of a recording as a WAV file (voice=echo: the echo of all)
 *   GET  /api/takes/voices?patch=&take=      all voices as WAV files in one ZIP
 *   POST /api/takes/page                     { patch | score, sound, channels, rate, start, end, bars, voices, gains, abc }  a recording that the page makes itself
 *   POST /api/takes/page/add?id=&at=         sound: 24-bit, all channels                                  page-take.js
 *   POST /api/takes/page/end                 { id, stopped }
 *   POST /api/sc3/levels                     { patch, changes: [{ voice, was, trim }] }                    the patch, and its list when that names levels
 *   POST /api/sound/ready                    { file, abc, quick, rate }                                    starts the patch in SuperCollider for the page, with these notes
 *   POST /api/sound/need                     { id, from, to }                                              the samples that part takes
 *   GET  /api/sound/stream?id=               every command of the patch, for scsynth in the page (see page-sound.js)
 *   GET  /api/sound/sample?id=&n=            one sample that the patch loaded
 *   POST /api/sound/play | stop | note       { id, from, to, loop, back, by } | { id } | { id, voice, key, vel }
 *   POST /api/wishes                         { to: part | movement | review | sound, movement, part, text }  for the run in this process
 *   POST /api/wishes/drop                    { id }                                                         while the composer does not have it
 *   GET  /api/file?path=FILE&download=1      the file itself
 *   GET  /files/PATH                         the file itself, shown in place (plugins and their samples)
 *
 * A refused change answers { error, code } with a status of its own and has changed nothing.
 */
import fs from 'fs';
import path from 'path';
import { buildStudioRun, movementStem, versionBefore } from './studio-run.js';
import { briefBase, commandOf, freePort, logFile } from './compose.js';
import { createForkNode, dropFork, forkFolder, loadOrHydrateTree } from './branch-store.js';
import { editBarsInFile } from './edit-bars.js';
import { editRampsInRun } from './ramp-edit.js';
import { readShelf } from './plugin-shelf.js';
import { keepCopies, writeWhole, refuse } from './studio-files.js';
import { cutOut, cutSize, putLevels, readLevels, readTakes, streamOf, zip, zipSize } from './takes.js';
import { canListen, lacks } from './can-record.js';
import { briefFlow, buildAgentFlow, logOf } from './agent-flow.js';
import { callsOfRun } from './state-aggregator.js';
import { wishes } from '../utils/wishes.js';

export function sendFile(res, abs, { mime, download = false }) {
  const name = path.basename(abs);
  res.writeHead(200, {
    'Content-Type': mime,
    'Content-Length': fs.statSync(abs).size,
    'Cache-Control': 'no-cache',
    ...(download && { 'Content-Disposition': headName(name) }),
  });
  fs.createReadStream(abs).on('error', () => res.destroy()).pipe(res);
}

const headName = (name) => `attachment; filename="${name.replace(/[^\x20-\x7e]|["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`;
const idsOf = (stem) => (fs.existsSync(`${stem}_sc3_meta.json`) ? JSON.parse(fs.readFileSync(`${stem}_sc3_meta.json`, 'utf-8')).voices.map((v) => String(v.abcV || v.id).replace(/[^\w-]+/g, '_')) : []);

/** Answers one request. Gives false when the path is not one of these. */
export async function studioRoutes({ req, res, url, rootDir, find, body, reply, mimeOf, jobs, runOf, watchDir, runHere, sounds, raw, pageTakes, asked }) {
  const at = `${req.method} ${url.pathname}`;
  const rel = (abs) => path.relative(rootDir, abs).split(path.sep).join('/');
  const web = (abs) => '/files/' + rel(abs).split('/').map(encodeURIComponent).join('/');
  const file = (given, ending, what) => {
    const abs = find(rootDir, given);
    if (!abs || !abs.endsWith(ending)) throw refuse(404, 'NO_FILE', `${what} was not found in this folder`);
    return abs;
  };
  const patchOf = (given) => file(given, '.scd', 'The patch');
  // Recordings belong to a patch, or to a score that has no patch of its own yet: then the name is the one its patch would have
  const homeOf = (given) => (String(given).endsWith('.abc') ? file(given, '.abc', 'The score').replace(/\.abc$/, '.scd') : patchOf(given));
  const list = (given) => file(given, '_bespoke_manifest.json', 'The list of new sounds');

  if (url.pathname.startsWith('/api/sound/')) {
    if (at === 'GET /api/sound/stream') { sounds.get(url.searchParams.get('id')).join(res); return true; }
    if (at === 'GET /api/sound/sample') {
      const s = sounds.get(url.searchParams.get('id')).samples.get(Number(url.searchParams.get('n')));
      if (!s || !fs.existsSync(s.file)) throw refuse(404, 'NO_SAMPLE', `This sample is not on this computer: ${s ? path.basename(s.file) : url.searchParams.get('n')}`);
      sendFile(res, s.file, { mime: 'audio/wav' }); return true;
    }
    if (req.method !== 'POST') return false;
    const o = await body();
    if (at === 'POST /api/sound/ready') { reply(200, await sounds.ready(file(String(o.file || ''), String(o.file).endsWith('.scd') ? '.scd' : '.abc', 'The score'), { abc: typeof o.abc === 'string' ? o.abc : undefined, quick: !!o.quick, rate: Number(o.rate) || undefined })); return true; }
    const s = sounds.get(o.id), n = (x) => { if (!Number.isFinite(Number(x))) throw refuse(400, 'BAD_NUMBER', 'A number is missing'); return Number(x); };
    if (at === 'POST /api/sound/need') reply(200, { need: s.need(n(o.from), n(o.to)) });
    else if (at === 'POST /api/sound/play') reply(200, { play: s.playFrom(n(o.from), n(o.to), !!o.loop, n(o.back ?? o.from), o.by ? String(o.by) : null) });
    else if (at === 'POST /api/sound/stop') reply(200, { halt: s.halt() });
    else if (at === 'POST /api/sound/note') { s.send('/patch/note', [n(o.voice), n(o.key) + 0.0001, Math.min(1, Math.max(0.05, n(o.vel)))]); reply(200, { ok: true }); }
    else return false;
    return true;
  }

  if (at === 'GET /api/studio/run') {
    const given = url.searchParams.get('file') || '';
    const asPatch = given.endsWith('.scd');
    const at0 = asPatch ? file(given, '.scd', 'The patch') : file(given, '.abc', 'The score');
    const stem = at0.replace(/\.(abc|scd)$/, '');
    const abs = `${stem}.abc`;
    const hasScore = fs.existsSync(abs);
    if (!hasScore && !fs.existsSync(`${stem}_sc3_meta.json`)) throw refuse(404, 'NO_NOTES', 'The notes of this patch are not next to it (the _sc3_meta.json and _sc3_events.tsv files)');
    const run = await buildStudioRun({ stem, abc: hasScore ? abs : undefined, asPatch });
    const other = url.searchParams.get('before');   // the version to compare with, when it is not the one before this
    const before = other ? file(other, '.abc', 'The other version') : versionBefore(abs);
    if (before) run.abcBefore = fs.readFileSync(before, 'utf-8');
    const own = (ending) => (fs.existsSync(stem + ending) ? rel(stem + ending) : undefined);
    // A version with no patch of its own plays through the newest patch of its movement, so it has the sounds of that one too
    const lent = hasScore && !own('.scd') ? sounds.patchFor(abs) : null, lentStem = lent?.replace(/\.scd$/, '');
    if (lent && fs.existsSync(`${lentStem}_bespoke_manifest.json`)) {
      const from = await buildStudioRun({ stem: lentStem, asPatch: true }).catch(() => null);
      if (from?.voices.length === run.voices.length) Object.assign(run, { sounds: from.sounds, ramps: from.ramps, manifest: rel(`${lentStem}_bespoke_manifest.json`), lent: rel(lent) });
    }
    // Notes older than the score: the patch still plays what the score was before
    const behind = hasScore && own('.scd') && own('_sc3_meta.json') && fs.statSync(`${stem}_sc3_meta.json`).mtimeMs < fs.statSync(abs).mtimeMs;
    reply(200, { ...run, file: own('.abc'), patch: own('.scd'), manifest: own('_bespoke_manifest.json') || run.manifest, behind: behind || undefined });
  } else if (at === 'POST /api/score/edit-bars') {
    const b = await body();
    reply(200, { ok: true, ...(await editBarsInFile(file(b.file, '.abc', 'The score'), b.edits)) });
  } else if (at === 'POST /api/sc3/ramps') {
    const b = await body();
    reply(200, { ok: true, ...editRampsInRun(list(b.manifest), b.changes) });
  } else if (at === 'GET /api/flow') {
    // Which step is where, and what is worth knowing. With `step`: all that the agents wrote in that one step
    const { sel, baseState } = runOf(url.searchParams.get('run')), id = url.searchParams.get('step');
    const flow = buildAgentFlow({ rootDir, run: sel, state: baseState, calls: callsOfRun(rootDir, baseState), asked });
    const log = id && logOf(flow, id);
    if (id && !log) throw refuse(404, 'NO_STEP', 'This step is not in the run any more');
    reply(200, log || { ...briefFlow(flow), can: { listen: await canListen(), lacks: await lacks() } });
  } else if (at === 'POST /api/listen' || at === 'POST /api/listen/improve') {
    const b = await body(), abc = file(b.score, '.abc', 'The score'), again = at.endsWith('improve');
    if (!(await canListen())) throw refuse(409, 'NO_AGY', 'The audio critic needs the program agy. It is not on this computer');
    if (again) {
      const missing = await lacks(), rounds = Number(b.rounds ?? 2);
      if (missing.length) throw refuse(409, 'NOT_READY', `It records before it listens, and this computer cannot record yet. Missing: ${missing.join(', ')}`);
      if (!Number.isInteger(rounds) || rounds < 1 || rounds > 10) throw refuse(400, 'BAD_FORM', 'Choose from 1 to 10 rounds');
      reply(200, { ok: true, job: jobs.runImprove({ abc, score: b.score, rounds }) });
    } else reply(200, { ok: true, job: jobs.runListen({ wav: file(b.recording, '.wav', 'The recording'), abc, score: b.score }) });
  } else if (at === 'GET /api/plugins') {
    reply(200, readShelf(list(url.searchParams.get('manifest'))).map((x) => ({ ...x, web: x.web && web(x.web), files: x.files.map((f) => ({ name: path.basename(f), path: rel(f), size: fs.statSync(f).size })) })));
  } else if (at === 'POST /api/plugins/wasm' || at === 'POST /api/plugins/build') {
    const b = await body();
    const manifest = list(b.manifest);
    const known = new Set(readShelf(manifest).map((x) => x.defName));
    if (!Array.isArray(b.defs) || !b.defs.length || b.defs.some((d) => !known.has(d))) throw refuse(400, 'NO_SUCH_SOUND', 'Name at least one sound of this run');
    reply(200, { ok: true, job: jobs.runPlugins({ manifest, manifestRel: rel(manifest), defs: b.defs, native: at.endsWith('build'), install: b.install === true }) });
  } else if (at === 'GET /api/takes') {
    const abs = homeOf(url.searchParams.get('patch'));
    const running = jobs.list().filter((j) => j.kind === 'take' && j.status === 'running').map((j) => j.about.take);
    const takes = readTakes(abs, [...running, ...pageTakes.running]);
    for (const t of takes) if (t.unread && t.file && fs.existsSync(abs) && !jobs.list().some((j) => j.kind === 'take-look' && j.status === 'error' && j.about.take === t.id && j.about.patch === rel(abs))) jobs.runLook({ patch: abs, patchRel: rel(abs), take: t.id });
    const script = fs.existsSync(abs.replace(/\.scd$/, '_sc3.sh'));
    reply(200, {
      levels: fs.existsSync(abs) ? readLevels(fs.readFileSync(abs, 'utf-8')) : null, lacks: script ? await lacks() : ['script'],
      takes: takes.map((t) => ({ ...t, folder: rel(t.folder), stereo: t.stereo && rel(t.stereo), multi: t.multi && rel(t.multi), patch: t.patch && rel(t.patch) })),
    });
  } else if (at === 'POST /api/takes/record') {
    const b = await body();
    const abs = patchOf(b.patch);
    const time = (x) => (x == null ? null : Number.isFinite(x) && x >= 0 ? x : NaN);
    const [start, end] = [time(b.start), time(b.end)];
    if (Number.isNaN(start) || Number.isNaN(end) || (end != null && end <= (start ?? 0))) throw refuse(400, 'BAD_TIMES', 'The end must come after the start');
    const missing = await lacks();
    if (missing.length) throw refuse(409, 'NOT_READY', `This computer cannot record yet. Missing: ${missing.join(', ')}`);
    const bars = Array.isArray(b.bars) && b.bars.length === 2 && b.bars.every(Number.isInteger) ? b.bars : null;
    reply(200, { ok: true, job: jobs.runTake({ patch: abs, patchRel: rel(abs), start, end, bars, play: b.play === true }) });
  } else if (at === 'POST /api/takes/page') {
    const b = await body(), abs = homeOf(b.patch), score = abs.replace(/\.scd$/, '.abc');
    const time = (x) => { if (!Number.isFinite(x) || x < 0) throw refuse(400, 'BAD_TIMES', 'The start or the end is missing'); return x; };
    reply(200, { ok: true, id: pageTakes.start({ patch: abs, score: fs.existsSync(score) ? score : null, abc: typeof b.abc === 'string' ? b.abc : undefined, playing: sounds.get(b.sound).scd, channels: b.channels, rate: b.rate, start: time(b.start), end: time(b.end), bars: Array.isArray(b.bars) && b.bars.length === 2 && b.bars.every(Number.isInteger) ? b.bars : null, voices: (Array.isArray(b.voices) ? b.voices : []).map(String), gains: Array.isArray(b.gains) ? b.gains : [] }) });
  } else if (at === 'POST /api/takes/page/add') {
    pageTakes.add(url.searchParams.get('id'), Number(url.searchParams.get('at')), await raw()); reply(200, { ok: true });
  } else if (at === 'POST /api/takes/page/end') {
    const b = await body(); reply(200, { ok: true, take: pageTakes.end(b.id, b.stopped ? { state: 'stopped' } : {}) });
  } else if (at === 'GET /api/takes/voice' || at === 'GET /api/takes/voices') {
    const abs = homeOf(url.searchParams.get('patch'));
    const take = readTakes(abs).find((t) => t.id === url.searchParams.get('take'));
    if (!take?.multi || !take.file) throw refuse(404, 'NO_VOICES', 'This recording has no file with the single voices');
    const w = take.file;
    const n = w.channels - 4;
    const ids = take.voices?.length ? take.voices.map((v) => v.replace(/[^\w-]+/g, '_').replace(/^_|_$/g, '')) : idsOf(abs.replace(/\.scd$/, ''));
    const short = path.basename(abs, '.scd');
    const parts = Array.from({ length: n + 1 }, (_, i) => ({ name: i === n ? 'echo-of-all.wav' : `${String(i + 1).padStart(2, '0')}-${ids[i] || `voice-${i + 1}`}.wav`, first: 2 + i, wide: i === n ? 2 : 1 }))
      .map((p) => ({ ...p, size: cutSize(w, p.wide), parts: () => cutOut(take.multi, w, p.first, p.wide) }));
    const all = at.endsWith('voices');
    const which = url.searchParams.get('voice');
    const one = all ? null : parts[which === 'echo' ? n : /^\d+$/.test(which || '') && Number(which) < n ? Number(which) : -1];
    if (!all && !one) throw refuse(404, 'NO_SUCH_VOICE', 'This recording has no such voice');
    if (all && zipSize(parts) > 0xffffffff) throw refuse(413, 'TOO_BIG', 'Together the voices are over 4 GB. Take them one by one, or take the file with all channels');
    res.writeHead(200, { 'Content-Type': all ? 'application/zip' : 'audio/wav', 'Content-Length': all ? zipSize(parts) : one.size, 'Cache-Control': 'no-cache', 'Content-Disposition': headName(all ? `${short}-voices.zip` : `${short}-${one.name}`) });
    const out = streamOf(all ? zip(parts) : one.parts());
    out.on('error', () => res.destroy()).pipe(res);
    res.on('close', () => out.destroy());
  } else if (at === 'POST /api/sc3/levels') {
    const b = await body();
    const abs = patchOf(b.patch);
    const listAbs = abs.replace(/\.scd$/, '_bespoke_manifest.json');
    const next = putLevels(fs.readFileSync(abs, 'utf-8'), fs.existsSync(listAbs) ? fs.readFileSync(listAbs, 'utf-8') : null, b.changes);
    keepCopies(abs, ...(next.manifest ? [listAbs] : []));
    writeWhole({ [abs]: next.patch, ...(next.manifest && { [listAbs]: next.manifest }) });
    reply(200, { ok: true, trims: next.trims });
  } else if (at === 'POST /api/wishes') {
    if (!runHere) throw refuse(409, 'NO_RUN', 'No piece is being made here now');
    reply(200, { ok: true, wish: wishes.add(await body()) });
  } else if (at === 'POST /api/wishes/drop') {
    wishes.drop((await body()).id);
    reply(200, { ok: true });
  } else if (at === 'GET /api/brief') {
    reply(200, briefBase(watchDir));
  } else if (at === 'POST /api/jobs/piece') {
    const b = await body();
    const port = await freePort();
    const args = commandOf(b, briefBase(watchDir), port);
    reply(200, { ok: true, job: jobs.runPiece({ args, port, label: `${b.classical.trim()} × ${b.modern.trim()}`, log: logFile(rootDir), plugins: b.plugins === true }) });
  } else if (at === 'POST /api/forks') {
    // A fork: a copy of one version, that the composer then changes to fit an idea. Without an idea it is a copy for you to change
    const b = await body();
    const { sel, baseState } = runOf(b.run);
    const idea = String(b.idea || '').trim();
    const from = loadOrHydrateTree(rootDir, sel.dir, sel.filename, baseState).nodes.find((n) => n.id === b.parent)?.files?.abc;
    const start = from && file(from, '.abc', 'The version to start from');
    if (!start) throw refuse(404, 'NO_START', 'The version to start from is not there any more');
    if (idea && !fs.readdirSync(sel.dir).some((f) => f.endsWith('_description.json') && f.startsWith(movementStem(path.basename(start, '.abc')).replace(/-\d+$/, '')))) throw refuse(409, 'NOT_READY', 'The composer cannot change this movement yet. It needs the text about the score, which is written when the movement is finished. You can make a copy and change it yourself');
    let made;
    try { made = createForkNode(rootDir, sel.dir, sel.filename, { parentId: b.parent, label: idea ? idea.split(/\s+/).slice(0, 6).join(' ').slice(0, 40) : 'My own changes', directive: idea || 'A copy to change by hand', runState: baseState }); } catch (e) { throw e.code === 'MAX_FORKS_REACHED' ? refuse(409, e.code, 'There are two forks here already. Join them or let one go first') : e; }
    const { node } = made;
    const job = idea ? jobs.runFork({ node, score: file(node.files.abc, '.abc', 'The fork'), from: start, idea, work: forkFolder(sel.dir, node.id) }) : null;
    reply(200, { ok: true, node, job });
  } else if (at === 'POST /api/forks/drop') {
    const b = await body();
    const { sel, baseState } = runOf(b.run);
    const job = jobs.list().find((j) => j.kind === 'fork' && j.about.node === b.node && j.status === 'running');
    if (job) jobs.cancel(job.id);
    reply(200, { ok: true, copies: dropFork(rootDir, sel.dir, sel.filename, { nodeId: b.node, runState: baseState }).copies });
  } else if (at === 'GET /api/file' && url.searchParams.get('download')) {
    const abs = file(url.searchParams.get('path'), '', 'The file');
    sendFile(res, abs, { mime: mimeOf(abs), download: true });
  } else if (at.startsWith('GET /files/')) {
    const abs = file(decodeURIComponent(url.pathname.slice('/files/'.length)), '', 'The file');
    sendFile(res, abs, { mime: mimeOf(abs) });
  } else return false;
  return true;
}
