/**
 * MEDIOCRE Studio — Localhost Interactive HITM HTTP + SSE Server
 *
 * Zero external server dependencies (pure Node.js `http` + SSE).
 * Serves:
 *   - Studio Web UI (`studio-ui/dist/`, built from `studio-ui/`)
 *   - Local vendor assets: `abcjs-basic-min.js` & `crestiable.wasm`
 *   - Phase 1: ABC ScoreModel, safe abcjs window slicer, bar editor, transforms, musical diff, MIDI/MusicXML export
 *   - Phase 2: Crestiable WASM master save & deep multi-stem adjoint job runner
 *   - Phase 3: Live HITM GateBridge control, Max-2 Fork DAG + Synthesize-and-Destroy, child job runner
 *   - Phase 4: Warm SC3 audition session, live OSC mixer params, bespoke SynthDef designer & centralized catalog
 */

import crypto from 'crypto';
import http from 'http';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { buildConsoleState, callsOfRun, getCallDetail, discoverRuns } from './state-aggregator.js';
import { buildAgentFlow } from './agent-flow.js';
import { PLUGINS_AT_END } from './compose.js';
import {
  parseScoreModel,
  sliceScoreForEngraving,
  editAndValidateAbcFile,
  diffAbcScores,
  compileAbcToMidiBuffer,
  exportScoreToMusicXml,
} from './abc-service.js';
import {
  getCrestiableCapabilities,
  getCrestiableWasmPath,
  saveMasteredOutput,
  CrestiableDeepRunner,
} from './crestiable-service.js';
import {
  loadOrHydrateTree,
  createForkNode,
  synthesizeAndReplaceForks,
} from './branch-store.js';
import { StudioJobRunner } from './job-runner.js';
import { studioRoutes, sendFile } from './studio-routes.js';
import { PageTakes } from './page-take.js';
import { PageSounds } from './page-sound.js';
import { resolveSafeWorkspaceFile } from './safe-file.js';
import { Sc3AuditionSession } from './sc3-audition-session.js';
import { LiveFeed } from './live-feed.js';
import { wishes } from '../utils/wishes.js';
import { features } from '../utils/feature-flags.js';
import { sharedGateBridge } from '../control/web-gate-controller.js';
import { loadStudioCatalog, DEFAULT_STUDIO_MANIFEST } from '../sc3/voice-mapper.js';
import { loadSynthDefCatalog, promoteSynthDef, getDefaultSynthDefDir } from '../sc3/synthdef-catalog.js';
import { designCustomSynthDef } from '../agents/sc3/synthdef-designer.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.resolve(__dirname, '..', '..', 'studio-ui', 'dist');   // made by `npm run build` in studio-ui/

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.flac': 'audio/flac',
  '.mid': 'audio/midi',
  '.musicxml': 'application/vnd.recordare.musicxml+xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

function readBodyBuffer(req, maxBytes = 250 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error('Request body exceeds limit'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJsonBody(req) {
  const buf = await readBodyBuffer(req, 10 * 1024 * 1024);
  if (!buf.length) return {};
  return JSON.parse(buf.toString('utf-8'));
}

function sendJson(res, status, obj) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(obj));
}

function computeWorkspaceSignature(rootDir, watchDir) {
  const parts = [];
  const check = (p) => {
    try {
      const st = fs.statSync(p);
      parts.push(`${path.basename(p)}:${st.size}:${Math.floor(st.mtimeMs)}`);
    } catch { /* missing */ }
  };

  check(path.join(rootDir, 'logs', 'trace.log'));
  check(path.join(rootDir, 'logs', 'model-calls.jsonl'));

  const scanDir = (dir) => {
    try {
      for (const f of fs.readdirSync(dir)) {
        if (/\.(json|abc|mid|md|scd|sh|tsv|wav|mp3)$/i.test(f)) check(path.join(dir, f));
      }
    } catch { /* ignore */ }
  };

  if (watchDir) scanDir(path.resolve(rootDir, watchDir));
  try {
    for (const ent of fs.readdirSync(rootDir, { withFileTypes: true })) {
      if (ent.name.startsWith('.')) continue;
      if (['node_modules', 'dist', 'src', 'tests', 'docs', 'scripts', 'prompts', 'examples', 'data', 'logs'].includes(ent.name)) continue;
      const full = path.join(rootDir, ent.name);
      const isDir = ent.isDirectory() || (ent.isSymbolicLink() && (() => { try { return fs.statSync(full).isDirectory(); } catch { return false; } })());
      if (!isDir) continue;
      scanDir(full);
      if (ent.name === 'output') {
        try {
          for (const sub of fs.readdirSync(full, { withFileTypes: true })) {
            if (sub.name.startsWith('.')) continue;
            const subFull = path.join(full, sub.name);
            if (sub.isDirectory() || (sub.isSymbolicLink() && (() => { try { return fs.statSync(subFull).isDirectory(); } catch { return false; } })())) scanDir(subFull);
          }
        } catch { /* ignore */ }
      }
    }
  } catch { /* ignore */ }
  scanDir(path.join(rootDir, 'failures'));
  return parts.join('|');
}

/**
 * Start the MEDIOCRE HITM Studio localhost web server.
 */
export function startConsoleServer(options = {}) {
  const port = Number(options.port ?? 3333);
  const host = options.host || '127.0.0.1';
  const rootDir = path.resolve(options.rootDir || process.cwd());
  const watchDir = options.watchDir || null;
  const pollMs = Math.max(250, Number(options.pollMs || 500));
  const gateBridge = options.gateBridge || sharedGateBridge;
  let runHere = options.runHere === true;   // the run is in this same process (--web), so it works until close() is called

  const clients = new Set();
  const sendSse = (res, eventName, payload) => {
    try { res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`); } catch { /* closed */ }
  };
  const broadcast = (eventName, payload) => {
    for (const c of clients) sendSse(c.res, eventName, payload);
  };

  const crestiableDeep = new CrestiableDeepRunner();
  const jobRunner = new StudioJobRunner(rootDir, (ev) => broadcast('studio_event', ev));
  const auditionSession = new Sc3AuditionSession((ev) => broadcast('studio_event', ev));
  const sounds = new PageSounds();
  const pageTakes = new PageTakes(({ patch, take }) => jobRunner.runLook({ patch, patchRel: path.relative(rootDir, patch).split(path.sep).join('/'), take, page: true }));

  // Forward GateBridge events immediately over SSE
  const onGateChange = () => broadcast('gate', gateBridge.getStatus());
  gateBridge.on('gate_opened', onGateChange);
  gateBridge.on('gate_resolved', onGateChange);
  gateBridge.on('gate_cleared', onGateChange);
  gateBridge.on('mode', onGateChange);

  // The words of the model as they come. The run in this process and the jobs of this Studio; without a run here, all that work in this folder
  const jobOf = (pid) => [...jobRunner.jobs.values()].find((j) => j.child?.pid === pid)?.id;
  const feed = new LiveFeed(rootDir, { fresh: runHere, who: (pid) => jobOf(pid) ?? (!runHere || pid === process.pid ? '' : null) });
  const tellLive = () => { const events = feed.read(); if (events.length) broadcast('live', { now: Date.now(), events, ...(events.some((e) => e.k === 'end') && { usual: feed.usual() }) }); };
  const liveTimer = setInterval(() => { if (clients.size) tellLive(); }, 200);
  const tellWishes = () => broadcast('wishes', wishes.list);
  wishes.on('change', tellWishes);

  // What the command of the run in this process asks for. A run that is only looked at says it with its files
  const word = (f) => process.argv[process.argv.indexOf(f) + 1], said = (f) => process.argv.includes(f);
  const askedNow = () => (runHere ? {
    rounds: said('--sequential') || features.agentMode?.sequential ? Number(said('--max-iterations') && word('--max-iterations')) || 10 : 0, movements: Number(said('--movements') && word('--movements')) || 1,
    sound: said('--sc3') || features.sc3Output.enabled, record: said('--sc3-render'), plugins: process.env[PLUGINS_AT_END] === '1',
    listen: said('--no-audio-critic') || !(said('--audio-critic') || features.agentMode?.audioCritic) ? 0 : Number(said('--max-audio-revisions') && word('--max-audio-revisions')) || 2,
  } : {});
  const flowStamp = (run, s) => {
    const seen = [s.isLive, s.calls.length, s.activeCall?.call];
    const look = (dir, re) => { try { for (const f of fs.readdirSync(dir)) if (!re || re.test(f)) { const st = fs.statSync(path.join(dir, f)); if (st.isFile()) seen.push(f, st.size, Math.round(st.mtimeMs)); } } catch { /* not made yet */ } };
    look(run.dir);
    const shelves = path.join(run.dir, 'studio_plugins');
    if (fs.existsSync(shelves)) for (const d of fs.readdirSync(shelves)) { look(path.join(shelves, d), /\.json$/); look(path.join(shelves, d, 'web'), /\.json$/); }
    return crypto.createHash('sha1').update(seen.join('|')).digest('hex').slice(0, 12);
  };

  const enrichState = (baseState) => {
    let tree = null, sel = null;
    if (baseState.selectedRunId) {
      const runs = discoverRuns(rootDir, watchDir);
      sel = runs.find((r) => r.id === baseState.selectedRunId);
      if (sel) {
        tree = loadOrHydrateTree(rootDir, sel.dir, sel.filename, baseState);
      }
    }
    return {
      ...baseState,
      gateStatus: gateBridge.getStatus(),
      wishes: runHere ? wishes.list : null,   // null: no wishes can be made here
      willMove: runHere ? Number(process.argv[process.argv.indexOf('--movements') + 1]) || 1 : null,   // how many movements were asked for, before there is a plan
      flow: sel ? flowStamp(sel, baseState) : null,   // when this is another one, GET /api/flow has something new
      willSound: runHere && (process.argv.includes('--sc3') || features.sc3Output.enabled),
      tree,
      jobs: jobRunner.list(),
      auditionStatus: auditionSession.status(),
      crestiable: {
        ...getCrestiableCapabilities(),
        deepJob: crestiableDeep.status(),
      },
    };
  };

  const resolveRunContext = (runId) => {
    const runs = discoverRuns(rootDir, watchDir);
    const sel = (runId && runs.find((r) => r.id === runId)) || runs[0] || null;
    if (!sel) throw new Error('No active run directory found');
    const baseState = buildConsoleState(rootDir, { watchDir, runId: sel.id, runHere });
    return { sel, baseState };
  };

  // Changes with every file, and once a minute without any: 'working' can also end in silence
  const signature = () => `${computeWorkspaceSignature(rootDir, watchDir)}|${Math.floor(Date.now() / 60_000)}|${jobRunner.list().filter((j) => j.status !== 'running').length}`;   // the end of a fork and new plugins are written in folders that are not watched
  let prevTraceSize = 0;
  let prevTickAt = Date.now();
  try { prevTraceSize = fs.statSync(path.join(rootDir, 'logs', 'trace.log')).size; } catch { prevTraceSize = 0; }

  const timer = setInterval(() => {
    if (clients.size === 0) return;
    const now = Date.now();
    const dtSec = Math.max(0.1, (now - prevTickAt) / 1000);
    prevTickAt = now;

    const tracePath = path.join(rootDir, 'logs', 'trace.log');
    let curTraceSize = 0;
    try { curTraceSize = fs.statSync(tracePath).size; } catch { curTraceSize = 0; }
    const bytesDelta = Math.max(0, curTraceSize - prevTraceSize);
    const charsPerSec = Math.round(bytesDelta / dtSec);

    let traceChunk = '';
    if (bytesDelta > 0 && curTraceSize > prevTraceSize) {
      try {
        const fd = fs.openSync(tracePath, 'r');
        const readLen = Math.min(bytesDelta, 16384);
        const buf = Buffer.alloc(readLen);
        fs.readSync(fd, buf, 0, readLen, curTraceSize - readLen);
        fs.closeSync(fd);
        traceChunk = buf.toString('utf-8');
      } catch { traceChunk = ''; }
    }
    prevTraceSize = curTraceSize;

    const sig = signature();
    const stateCache = new Map();

    for (const client of clients) {
      if (traceChunk || charsPerSec > 0) {
        sendSse(client.res, 'pulse', { charsPerSec, bytesDelta, traceSize: curTraceSize, chunk: traceChunk, time: new Date().toISOString() });
      }
      if (sig !== client.lastSig) {
        client.lastSig = sig;
        const key = client.runId || '__default__';
        if (!stateCache.has(key)) {
          stateCache.set(key, enrichState(buildConsoleState(rootDir, { watchDir, runId: client.runId, runHere })));
        }
        sendSse(client.res, 'state', stateCache.get(key));
      } else {
        sendSse(client.res, 'heartbeat', { charsPerSec, time: new Date().toISOString() });
      }
    }
  }, pollMs);

  const server = http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url || '/', `http://${host}:${port}`);
      const pathname = reqUrl.pathname;
      const method = req.method || 'GET';

      // Only the Studio's own page may change files or start jobs, not another site open in the same browser
      if (method !== 'GET' && req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) {
        sendJson(res, 403, { error: 'This call must come from the Studio page itself' }); return;
      }

      const mimeOf = (f) => MIME_TYPES[path.extname(f).toLowerCase()] || 'application/octet-stream';
      if (await studioRoutes({ req, res, url: reqUrl, rootDir, find: resolveSafeWorkspaceFile, body: () => readJsonBody(req), raw: () => readBodyBuffer(req, 64 * 1024 * 1024), pageTakes, asked: askedNow(), reply: (status, obj) => sendJson(res, status, obj), mimeOf, jobs: jobRunner, runOf: resolveRunContext, watchDir, runHere, sounds })) return;

      // ── Vendor Local Bundles (Zero CDN!) ──
      if (pathname === '/vendor/abcjs-basic-min.js') {
        const abcjsPath = path.join(rootDir, 'node_modules', 'abcjs', 'dist', 'abcjs-basic-min.js');
        if (!fs.existsSync(abcjsPath)) {
          res.writeHead(404); res.end('abcjs bundle not found'); return;
        }
        res.writeHead(200, { 'Content-Type': MIME_TYPES['.js'], 'Cache-Control': 'public, max-age=3600' });
        fs.createReadStream(abcjsPath).pipe(res);
        return;
      }

      if (pathname === '/vendor/crestiable.wasm') {
        const wasmPath = getCrestiableWasmPath();
        if (!wasmPath) {
          res.writeHead(404); res.end('crestiable.wasm not found (set CRESTIABLE_DIR)'); return;
        }
        res.writeHead(200, { 'Content-Type': 'application/wasm', 'Cache-Control': 'no-cache' });
        fs.createReadStream(wasmPath).pipe(res);
        return;
      }

      // ── SSE Stream ──
      if (pathname === '/api/events') {
        const runId = reqUrl.searchParams.get('run') || null;
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        res.write(': connected\n\n');
        const sig = signature();
        const client = { res, runId, lastSig: sig };
        tellLive();   // the others get what is new, and this one all of it
        clients.add(client);
        sendSse(res, 'state', enrichState(buildConsoleState(rootDir, { watchDir, runId, runHere })));
        sendSse(res, 'live', { now: Date.now(), open: feed.open(), usual: feed.usual() });
        req.on('close', () => clients.delete(client));
        return;
      }

      // ── Full State & Call Detail ──
      if (pathname === '/api/state') {
        const runId = reqUrl.searchParams.get('run') || null;
        sendJson(res, 200, enrichState(buildConsoleState(rootDir, { watchDir, runId, runHere })));
        return;
      }

      if (pathname === '/api/call') {
        const detail = getCallDetail(rootDir, reqUrl.searchParams.get('id'));
        if (!detail) { sendJson(res, 404, { error: 'Call not found' }); return; }
        sendJson(res, 200, detail);
        return;
      }

      // ═══════════════════════════════════════════════════════════════
      //  PHASE 1: ENGRAVED ABC SCORE WORKBENCH API
      // ═══════════════════════════════════════════════════════════════
      if (pathname === '/api/score/model') {
        const abs = resolveSafeWorkspaceFile(rootDir, reqUrl.searchParams.get('file') || '');
        if (!abs) { sendJson(res, 404, { error: 'ABC file not found' }); return; }
        const model = parseScoreModel(fs.readFileSync(abs, 'utf-8'));
        sendJson(res, 200, {
          headers: model.headers,
          totalBars: model.totalBars,
          segments: model.segments,
          voices: model.voices.map((v) => ({
            id: v.id, name: v.name, clef: v.clef, midiProgram: v.midiProgram, isPerc: v.isPerc, barCount: v.bars.length,
          })),
        });
        return;
      }

      if (pathname === '/api/score/slice') {
        const abs = resolveSafeWorkspaceFile(rootDir, reqUrl.searchParams.get('file') || '');
        if (!abs) { sendJson(res, 404, { error: 'ABC file not found' }); return; }
        const voicesParam = reqUrl.searchParams.get('voices');
        const voices = voicesParam ? voicesParam.split(',').map((s) => s.trim()).filter(Boolean) : null;
        const barStart = Number(reqUrl.searchParams.get('barStart') || 1);
        const barEnd = Number(reqUrl.searchParams.get('barEnd') || (barStart + 15));
        const barsPerLine = Number(reqUrl.searchParams.get('barsPerLine') || 4);
        const slice = sliceScoreForEngraving(fs.readFileSync(abs, 'utf-8'), { voices, barStart, barEnd, barsPerLine });
        sendJson(res, 200, slice);
        return;
      }

      if (pathname === '/api/score/edit-bar' && method === 'POST') {
        const body = await readJsonBody(req);
        const abs = resolveSafeWorkspaceFile(rootDir, body.file);
        if (!abs) { sendJson(res, 404, { error: 'ABC file not found' }); return; }
        const result = await editAndValidateAbcFile(abs, {
          mode: 'patch',
          voiceId: body.voiceId,
          barNum: Number(body.barNum),
          newBarAbc: body.newBarAbc,
          prependDirective: body.prependDirective || null,
          write: body.write !== false,
        });
        const slice = sliceScoreForEngraving(result.updatedAbc, {
          voices: body.viewVoices || [body.voiceId],
          barStart: body.viewBarStart || Math.max(1, Number(body.barNum) - 3),
          barEnd: body.viewBarEnd || Number(body.barNum) + 12,
        });
        sendJson(res, 200, { ok: true, validation: result.validation, slice });
        return;
      }

      if (pathname === '/api/score/transform' && method === 'POST') {
        const body = await readJsonBody(req);
        const abs = resolveSafeWorkspaceFile(rootDir, body.file);
        if (!abs) { sendJson(res, 404, { error: 'ABC file not found' }); return; }
        const result = await editAndValidateAbcFile(abs, {
          mode: 'transform',
          voiceId: body.voiceId,
          barStart: Number(body.barStart || body.barNum),
          barEnd: Number(body.barEnd || body.barNum),
          op: body.op,
          value: body.value,
          write: body.write !== false,
        });
        const slice = sliceScoreForEngraving(result.updatedAbc, {
          voices: body.viewVoices || [body.voiceId],
          barStart: body.viewBarStart || Number(body.barStart || body.barNum),
          barEnd: body.viewBarEnd || Number(body.barEnd || body.barNum) + 12,
        });
        sendJson(res, 200, { ok: true, validation: result.validation, slice });
        return;
      }

      if (pathname === '/api/score/diff') {
        const absA = resolveSafeWorkspaceFile(rootDir, reqUrl.searchParams.get('a') || '');
        const absB = resolveSafeWorkspaceFile(rootDir, reqUrl.searchParams.get('b') || '');
        if (!absA || !absB) { sendJson(res, 404, { error: 'Both ABC files a and b must exist' }); return; }
        const abcA = fs.readFileSync(absA, 'utf-8');
        const abcB = fs.readFileSync(absB, 'utf-8');
        const diff = diffAbcScores(abcA, abcB);
        const voicesParam = reqUrl.searchParams.get('voices');
        const voices = voicesParam ? voicesParam.split(',').filter(Boolean) : null;
        const barStart = Number(reqUrl.searchParams.get('barStart') || 1);
        const barEnd = Number(reqUrl.searchParams.get('barEnd') || barStart + 15);
        sendJson(res, 200, {
          ...diff,
          sliceA: sliceScoreForEngraving(abcA, { voices, barStart, barEnd }),
          sliceB: sliceScoreForEngraving(abcB, { voices, barStart, barEnd }),
        });
        return;
      }

      if (pathname === '/api/score/export') {
        const abs = resolveSafeWorkspaceFile(rootDir, reqUrl.searchParams.get('file') || '');
        const fmt = (reqUrl.searchParams.get('format') || 'musicxml').toLowerCase();
        if (!abs) { sendJson(res, 404, { error: 'ABC file not found' }); return; }
        const stem = path.basename(abs, '.abc');
        if (fmt === 'mid' || fmt === 'midi') {
          const buf = await compileAbcToMidiBuffer(abs);
          res.writeHead(200, {
            'Content-Type': MIME_TYPES['.mid'],
            'Content-Disposition': `attachment; filename="${stem}.mid"`,
          });
          res.end(buf);
          return;
        }
        const xml = exportScoreToMusicXml(fs.readFileSync(abs, 'utf-8'));
        res.writeHead(200, {
          'Content-Type': MIME_TYPES['.musicxml'],
          'Content-Disposition': `attachment; filename="${stem}.musicxml"`,
        });
        res.end(xml);
        return;
      }

      // ═══════════════════════════════════════════════════════════════
      //  PHASE 2: CRESTIABLE MASTERING API
      // ═══════════════════════════════════════════════════════════════
      if (pathname === '/api/master/status') {
        sendJson(res, 200, { ...getCrestiableCapabilities(), deepJob: crestiableDeep.status() });
        return;
      }

      if (pathname === '/api/master/save' && method === 'POST') {
        const wavBuffer = await readBodyBuffer(req);
        const runRelDir = reqUrl.searchParams.get('runDir') || '';
        const stem = reqUrl.searchParams.get('stem') || 'master';
        const targetLufs = Number(reqUrl.searchParams.get('targetLufs') || -14);
        const peakCeiling = Number(reqUrl.searchParams.get('peakCeiling') || -1);
        const bitDepth = Number(reqUrl.searchParams.get('bitDepth') || 24);
        let metrics = {};
        try { metrics = JSON.parse(reqUrl.searchParams.get('metrics') || '{}'); } catch { /* ignore */ }
        const saved = await saveMasteredOutput({ rootDir, runRelDir, stem, targetLufs, peakCeiling, bitDepth, wavBuffer, metrics });
        sendJson(res, 200, { ok: true, ...saved });
        return;
      }

      if (pathname === '/api/master/deep' && method === 'POST') {
        const body = await readJsonBody(req);
        const status = crestiableDeep.start({
          rootDir,
          runRelDir: body.runDir,
          stem: body.stem || 'master',
          stemFiles: body.stemFiles || [],
          targetLufs: body.targetLufs ?? -14.0,
          peakCeiling: body.peakCeiling ?? -1.0,
          mode: body.mode || 'peak-shaper',
          objective: body.objective || 'clean-nmr',
          paramBlockS: body.paramBlockS ?? 10,
          iterations: body.iterations ?? 200,
          device: body.device || 'cuda',
          onUpdate: (ev) => broadcast('studio_event', ev),
        });
        sendJson(res, 200, { ok: true, status });
        return;
      }

      if (pathname === '/api/master/cancel' && method === 'POST') {
        sendJson(res, 200, { ok: crestiableDeep.cancel() });
        return;
      }

      // ═══════════════════════════════════════════════════════════════
      //  PHASE 3: LIVE HITM GATES, MAX-2 FORK DAG & JOBS API
      // ═══════════════════════════════════════════════════════════════
      if (pathname === '/api/gate/mode' && method === 'POST') {
        const body = await readJsonBody(req);
        if (body.autonomyMode) gateBridge.setAutonomyMode(body.autonomyMode);
        if (body.pauseAtNextBoundary !== undefined) gateBridge.setPauseAtNextBoundary(body.pauseAtNextBoundary);
        sendJson(res, 200, gateBridge.getStatus());
        return;
      }

      if (pathname === '/api/gate/resolve' && method === 'POST') {
        const body = await readJsonBody(req);
        const resolved = gateBridge.resolveGate(body.gateId, body.resolution || { action: 'approve' });
        if (!resolved) { sendJson(res, 404, { error: 'Pending gate not found or already resolved' }); return; }
        sendJson(res, 200, { ok: true, gateStatus: gateBridge.getStatus() });
        return;
      }

      if (pathname === '/api/tree') {
        const { sel, baseState } = resolveRunContext(reqUrl.searchParams.get('run'));
        const tree = loadOrHydrateTree(rootDir, sel.dir, sel.filename, baseState);
        sendJson(res, 200, tree);
        return;
      }

      if (pathname === '/api/tree/fork' && method === 'POST') {
        const body = await readJsonBody(req);
        const { sel, baseState } = resolveRunContext(body.runId);
        if (body.sourceAbcRel && !resolveSafeWorkspaceFile(rootDir, body.sourceAbcRel)) { sendJson(res, 404, { error: 'The score was not found in this folder', code: 'NO_FILE' }); return; }
        try {
          const result = createForkNode(rootDir, sel.dir, sel.filename, {
            parentId: body.parentId,
            label: body.label,
            directive: body.directive,
            sourceAbcRel: body.sourceAbcRel || null,
            editedAbc: body.editedAbc ?? null,
            runState: baseState,
          });
          sendJson(res, 200, { ok: true, ...result });
        } catch (err) {
          if (err.code === 'MAX_FORKS_REACHED') {
            sendJson(res, 409, { error: err.message, code: 'MAX_FORKS_REACHED', existingForks: err.existingForks });
            return;
          }
          throw err;
        }
        return;
      }

      if (pathname === '/api/tree/synthesize' && method === 'POST') {
        const body = await readJsonBody(req);
        const { sel, baseState } = resolveRunContext(body.runId);
        const result = synthesizeAndReplaceForks(rootDir, sel.dir, sel.filename, {
          parentId: body.parentId,
          label: body.label,
          directive: body.directive,
          voiceAssignments: body.voiceAssignments || {},
          customMergedAbc: body.customMergedAbc || null,
          runState: baseState,
        });
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (pathname === '/api/jobs/enhance' && method === 'POST') {
        const body = await readJsonBody(req);
        sendJson(res, 200, { ok: true, job: jobRunner.runEnhanceBranch(body) });
        return;
      }

      if (pathname === '/api/jobs/sc3' && method === 'POST') {
        const body = await readJsonBody(req);
        sendJson(res, 200, { ok: true, job: jobRunner.runSc3Generate(body) });
        return;
      }

      if (pathname === '/api/jobs/capture' && method === 'POST') {
        const body = await readJsonBody(req);
        sendJson(res, 200, { ok: true, job: jobRunner.runSc3CaptureScript(body) });
        return;
      }

      if (pathname === '/api/jobs/cancel' && method === 'POST') {
        const body = await readJsonBody(req);
        sendJson(res, 200, { ok: jobRunner.cancel(body.jobId) });
        return;
      }

      // ═══════════════════════════════════════════════════════════════
      //  PHASE 4: WARM SC3 RIG & UNBOUNDED SYNTHDEF FOUNDRY API
      // ═══════════════════════════════════════════════════════════════
      if (pathname === '/api/sc3/catalog') {
        const samples = loadStudioCatalog(DEFAULT_STUDIO_MANIFEST);
        const synthDefs = loadSynthDefCatalog(getDefaultSynthDefDir());
        sendJson(res, 200, {
          sampleManifest: DEFAULT_STUDIO_MANIFEST,
          sampleBanks: Object.keys(samples?.banks || {}).sort(),
          synthDefDir: synthDefs.dir,
          synthDefs: Object.values(synthDefs.defs || {}),
        });
        return;
      }

      if (pathname === '/api/sc3/audition' && method === 'POST') {
        const body = await readJsonBody(req);
        const absScd = resolveSafeWorkspaceFile(rootDir, body.scdRelPath);
        if (!absScd) { sendJson(res, 404, { error: 'SC3 .scd patch not found' }); return; }
        const absAbc = body.abcRelPath ? resolveSafeWorkspaceFile(rootDir, body.abcRelPath) : null;
        const out = await auditionSession.auditionAbcWindow({
          scdPath: absScd,
          abcPath: absAbc,
          startSec: body.startSec ?? 0,
          endSec: body.endSec ?? -1,
          recompile: body.recompile !== false,
        });
        sendJson(res, 200, { ok: true, ...out });
        return;
      }

      if (pathname === '/api/sc3/stop' && method === 'POST') {
        sendJson(res, 200, { ok: await auditionSession.stop() });
        return;
      }

      if (pathname === '/api/sc3/param' && method === 'POST') {
        const body = await readJsonBody(req);
        const ok = await auditionSession.setVoiceParam(body.vi, body.param, body.value);
        sendJson(res, 200, { ok });
        return;
      }

      if (pathname === '/api/sc3/design-synthdef' && method === 'POST') {
        const body = await readJsonBody(req);
        const designed = await designCustomSynthDef({
          voiceName: body.voiceName || `Voice ${body.vi ?? 0}`,
          voiceRole: body.voiceRole || '',
          prompt: body.prompt || 'Bespoke expressive acoustic-electronic hybrid voice',
          genreContext: body.genreContext || '',
        });

        // Write piece-local SynthDef file and hot-swap if audition server is warm
        let localRelPath = null;
        let hotSwapped = false;
        if (designed?.scdCode && body.runDir) {
          const runAbs = path.resolve(rootDir, body.runDir);
          const customDir = path.join(runAbs, 'custom_synthdefs');
          fs.mkdirSync(customDir, { recursive: true });
          const localAbs = path.join(customDir, `${designed.defName}.scd`);
          fs.writeFileSync(localAbs, designed.scdCode.trim() + '\n', 'utf-8');
          localRelPath = path.relative(rootDir, localAbs).split(path.sep).join('/');
          if (designed.verified && body.vi !== undefined && auditionSession.status().ready) {
            hotSwapped = await auditionSession.hotSwapSynthDef(body.vi, designed.defName, localAbs);
          }
        }
        sendJson(res, 200, { ok: true, designed, localRelPath, hotSwapped });
        return;
      }

      if (pathname === '/api/sc3/promote-synthdef' && method === 'POST') {
        const body = await readJsonBody(req);
        const resPromote = promoteSynthDef({
          name: body.defName,
          scdCode: body.scdCode,
          description: body.description || '',
          tags: body.tags || [],
          params: body.params || [],
          prompt: body.prompt || '',
        });
        sendJson(res, 200, { ok: true, entry: resPromote.entry, manifestPath: resPromote.manifestPath });
        return;
      }

      // ── Safe Workspace File Inspector ──
      if (pathname === '/api/file') {
        const relPath = reqUrl.searchParams.get('path') || '';
        const abs = resolveSafeWorkspaceFile(rootDir, relPath);
        if (!abs) { sendJson(res, 404, { error: 'File not found or outside workspace' }); return; }
        const st = fs.statSync(abs);
        const maxBytes = 400_000;
        let content;
        let truncated = false;
        if (st.size > maxBytes) {
          const fd = fs.openSync(abs, 'r');
          const buf = Buffer.alloc(maxBytes);
          fs.readSync(fd, buf, 0, maxBytes, 0);
          fs.closeSync(fd);
          content = buf.toString('utf-8');
          truncated = true;
        } else {
          content = fs.readFileSync(abs, 'utf-8');
        }
        sendJson(res, 200, { path: relPath, size: st.size, truncated, content });
        return;
      }

      // ── Compiled SC3 Events TSV for Piano-Roll Canvas ──
      if (pathname === '/api/events-tsv') {
        const abs = resolveSafeWorkspaceFile(rootDir, reqUrl.searchParams.get('path') || '');
        if (!abs || !abs.endsWith('.tsv')) { sendJson(res, 404, { error: 'TSV not found' }); return; }
        const lines = fs.readFileSync(abs, 'utf-8').split('\n').filter(Boolean);
        const stride = Math.max(1, Math.ceil(lines.length / 6000));
        const events = [];
        for (let i = 0; i < lines.length; i += stride) {
          const cols = lines[i].split('\t');
          if (cols.length < 5) continue;
          events.push({ vi: Number(cols[0]), t0: Number(cols[1]), dur: Number(cols[2]), midi: Number(cols[3]), vel: Number(cols[4]) });
        }
        sendJson(res, 200, { totalLines: lines.length, stride, events });
        return;
      }

      // ── Range-Capable Audio Streamer (24-bit / 32-bit WAV / MP3) ──
      if (pathname === '/api/audio') {
        const abs = resolveSafeWorkspaceFile(rootDir, reqUrl.searchParams.get('path') || '');
        if (!abs || !/\.(wav|mp3|flac)$/i.test(abs)) { res.writeHead(404); res.end('Audio not found'); return; }
        const stat = fs.statSync(abs);
        const mime = MIME_TYPES[path.extname(abs).toLowerCase()] || 'application/octet-stream';
        const range = req.headers.range;
        if (range) {
          const [sStr, eStr] = range.replace(/bytes=/, '').split('-');
          const start = parseInt(sStr, 10);
          const end = eStr ? parseInt(eStr, 10) : stat.size - 1;
          res.writeHead(206, {
            'Content-Range': `bytes ${start}-${end}/${stat.size}`,
            'Accept-Ranges': 'bytes',
            'Content-Length': end - start + 1,
            'Content-Type': mime,
          });
          fs.createReadStream(abs, { start, end }).pipe(res);
        } else {
          res.writeHead(200, { 'Content-Length': stat.size, 'Content-Type': mime, 'Accept-Ranges': 'bytes' });
          fs.createReadStream(abs).pipe(res);
        }
        return;
      }

      // ── Static Frontend Assets ──
      if (!fs.existsSync(path.join(PUBLIC_DIR, 'studio', 'index.html'))) {
        res.writeHead(503, { 'Content-Type': MIME_TYPES['.txt'] });
        res.end('The Studio page is not built yet. Run this once:\n\n  cd studio-ui && npm install && npm run build\n\nThen load this page again.\n');
        return;
      }
      if (pathname === '/' || pathname === '/studio') { res.writeHead(302, { Location: `/studio/${reqUrl.search}` }); res.end(); return; }
      let assetPath = path.resolve(PUBLIC_DIR, `.${decodeURIComponent(pathname)}`);
      if (pathname.endsWith('/')) assetPath = path.join(assetPath, 'index.html');
      if (!assetPath.startsWith(PUBLIC_DIR + path.sep) || !fs.existsSync(assetPath) || !fs.statSync(assetPath).isFile()) {
        res.writeHead(404); res.end('Not found'); return;
      }
      sendFile(res, assetPath, { mime: mimeOf(assetPath) });
    } catch (err) {
      if (res.headersSent) { res.destroy(); return; }
      sendJson(res, err?.status || 500, { error: err?.message || 'Internal server error', ...(err?.code && { code: err.code }), ...err?.more });
    }
  });

  // The last step of a run that was asked to make plugins: every new sound of the finished movements, one movement after the other
  const pluginsNow = async () => {
    const state = buildConsoleState(rootDir, { watchDir, runHere }), run = discoverRuns(rootDir, watchDir).find((r) => r.id === state.selectedRunId);
    if (!run) return;
    const flow = buildAgentFlow({ rootDir, run, state, calls: callsOfRun(rootDir, state), asked: askedNow() });
    for (const x of flow.movements.flatMap((m) => m.steps.filter((s) => s.kind === 'plugins' && s.manifest && !s.first))) {
      for (const native of [false, true]) {
        const defs = x.list.filter((d) => (native ? !d.files.length : !d.keys)).map((d) => d.def);
        if (!defs.length) continue;
        const { id } = jobRunner.runPlugins({ manifest: path.join(rootDir, x.manifest), manifestRel: x.manifest, defs, native });
        while (jobRunner.jobs.get(id).status === 'running') await new Promise((r) => setTimeout(r, 300));
      }
    }
  };

  const cleanup = async () => {
    clearInterval(timer);
    clearInterval(liveTimer);
    wishes.off('change', tellWishes);
    gateBridge.off('gate_opened', onGateChange);
    gateBridge.off('gate_resolved', onGateChange);
    gateBridge.off('gate_cleared', onGateChange);
    gateBridge.off('mode', onGateChange);
    gateBridge.cancelAll('quit');
    crestiableDeep.cancel();
    jobRunner.shutdownAll();
    await auditionSession.shutdown();
    pageTakes.close();
    await sounds.end();
    for (const c of clients) { try { c.res.end(); } catch { /* ignore */ } }
    clients.clear();
  };

  server.on('close', () => { clearInterval(timer); clearInterval(liveTimer); });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const boundPort = server.address()?.port ?? port;
      resolve({
        server,
        url: `http://${host}:${boundPort}`,
        close: async () => {
          if (runHere && askedNow().plugins) await pluginsNow().catch((e) => console.error(`The plugins were not made: ${e.message}`));
          if (runHere) {   // the piece has ended, but someone may still be looking at it: stay until they close the page
            runHere = false;
            for (const c of clients) c.lastSig = '';   // tell them now
            const stay = options.stayMs ?? 8000;   // long enough to load the page again
            if (clients.size) console.log(`\n✦ The Studio stays open at http://${host}:${boundPort} until you close its page, or press Ctrl+C here\n`);
            for (let seen = clients.size ? Date.now() : 0; Date.now() - seen < stay; await new Promise((r) => setTimeout(r, 200))) if (clients.size) seen = Date.now();
          }
          await cleanup();
          await new Promise((r) => server.close(() => r()));
        },
      });
    });
  });
}
