/**
 * MEDIOCRE Studio — the calls that the parts in studio-ui/ make.
 *
 *   GET  /api/studio/run?file=ABC            one score with its notes, review, sounds and moves
 *   GET  /api/studio/run?file=SCD            the same from the patch: the notes it plays, with or without the score next to it
 *   POST /api/score/edit-bars                { file, edits: [{ voiceId, barNum, newBarAbc, was }] }        all or none
 *   POST /api/sc3/ramps                      { manifest, changes: [{ index, was, startVal, endVal }] }     manifest and patch together
 *   GET  /api/plugins?manifest=FILE          the new sounds, what plays in the browser, finished files
 *   POST /api/plugins/wasm                   { manifest, defs }                                            job: playable in the browser
 *   POST /api/plugins/build                  { manifest, defs, install }                                   job: VST3 and CLAP
 *   GET  /api/file?path=FILE&download=1      the file itself
 *   GET  /files/PATH                         the file itself, shown in place (plugins and their samples)
 *
 * A refused change answers { error, code } with a status of its own and has changed nothing.
 */
import fs from 'fs';
import path from 'path';
import { buildStudioRun, versionBefore } from './studio-run.js';
import { editBarsInFile } from './edit-bars.js';
import { editRampsInRun } from './ramp-edit.js';
import { readShelf } from './plugin-shelf.js';
import { refuse } from './studio-files.js';

export function sendFile(res, abs, { mime, download = false }) {
  const name = path.basename(abs);
  res.writeHead(200, {
    'Content-Type': mime,
    'Content-Length': fs.statSync(abs).size,
    'Cache-Control': 'no-cache',
    ...(download && { 'Content-Disposition': `attachment; filename="${name.replace(/[^\x20-\x7e]|["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}` }),
  });
  fs.createReadStream(abs).on('error', () => res.destroy()).pipe(res);
}

/** Answers one request. Gives false when the path is not one of these. */
export async function studioRoutes({ req, res, url, rootDir, find, body, reply, mimeOf, jobs }) {
  const at = `${req.method} ${url.pathname}`;
  const rel = (abs) => path.relative(rootDir, abs).split(path.sep).join('/');
  const web = (abs) => '/files/' + rel(abs).split('/').map(encodeURIComponent).join('/');
  const file = (given, ending, what) => {
    const abs = find(rootDir, given);
    if (!abs || !abs.endsWith(ending)) throw refuse(404, 'NO_FILE', `${what} was not found in this folder`);
    return abs;
  };
  const list = (given) => file(given, '_bespoke_manifest.json', 'The list of new sounds');

  if (at === 'GET /api/studio/run') {
    const given = url.searchParams.get('file') || '';
    const asPatch = given.endsWith('.scd');
    const at0 = asPatch ? file(given, '.scd', 'The patch') : file(given, '.abc', 'The score');
    const stem = at0.replace(/\.(abc|scd)$/, '');
    const abs = `${stem}.abc`;
    const hasScore = fs.existsSync(abs);
    if (!hasScore && !fs.existsSync(`${stem}_sc3_meta.json`)) throw refuse(404, 'NO_NOTES', 'The notes of this patch are not next to it (the _sc3_meta.json and _sc3_events.tsv files)');
    const run = await buildStudioRun({ stem, abc: hasScore ? abs : undefined, asPatch });
    const before = versionBefore(abs);
    if (before) run.abcBefore = fs.readFileSync(before, 'utf-8');
    const own = (ending) => (fs.existsSync(stem + ending) ? rel(stem + ending) : undefined);
    // Notes older than the score: the patch still plays what the score was before
    const behind = hasScore && own('.scd') && own('_sc3_meta.json') && fs.statSync(`${stem}_sc3_meta.json`).mtimeMs < fs.statSync(abs).mtimeMs;
    reply(200, { ...run, file: own('.abc'), patch: own('.scd'), manifest: own('_bespoke_manifest.json'), behind: behind || undefined });
  } else if (at === 'POST /api/score/edit-bars') {
    const b = await body();
    reply(200, { ok: true, ...(await editBarsInFile(file(b.file, '.abc', 'The score'), b.edits)) });
  } else if (at === 'POST /api/sc3/ramps') {
    const b = await body();
    reply(200, { ok: true, ...editRampsInRun(list(b.manifest), b.changes) });
  } else if (at === 'GET /api/plugins') {
    reply(200, readShelf(list(url.searchParams.get('manifest'))).map((x) => ({ ...x, web: x.web && web(x.web), files: x.files.map((f) => ({ name: path.basename(f), path: rel(f), size: fs.statSync(f).size })) })));
  } else if (at === 'POST /api/plugins/wasm' || at === 'POST /api/plugins/build') {
    const b = await body();
    const manifest = list(b.manifest);
    const known = new Set(readShelf(manifest).map((x) => x.defName));
    if (!Array.isArray(b.defs) || !b.defs.length || b.defs.some((d) => !known.has(d))) throw refuse(400, 'NO_SUCH_SOUND', 'Name at least one sound of this run');
    reply(200, { ok: true, job: jobs.runPlugins({ manifest, manifestRel: rel(manifest), defs: b.defs, native: at.endsWith('build'), install: b.install === true }) });
  } else if (at === 'GET /api/file' && url.searchParams.get('download')) {
    const abs = file(url.searchParams.get('path'), '', 'The file');
    sendFile(res, abs, { mime: mimeOf(abs), download: true });
  } else if (at.startsWith('GET /files/')) {
    const abs = file(decodeURIComponent(url.pathname.slice('/files/'.length)), '', 'The file');
    sendFile(res, abs, { mime: mimeOf(abs) });
  } else return false;
  return true;
}
