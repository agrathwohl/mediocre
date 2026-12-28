import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach } from '@jest/globals';
import { startConsoleServer } from '../../src/console/server.js';
import { buildConsoleState } from '../../src/console/state-aggregator.js';
import { resolveSafeWorkspaceFile } from '../../src/console/safe-file.js';
import { StudioJobRunner } from '../../src/console/job-runner.js';
import { writeFork } from '../../src/console/fork-job.js';
import { createForkNode, dropFork, loadOrHydrateTree, synthesizeAbcFromTwoForks, synthesizeAndReplaceForks } from '../../src/console/branch-store.js';
import { putBars } from '../../src/console/edit-bars.js';
import { buildSc3DataFromAbcViaFork, writeSc3DataFiles } from '../../src/sc3/midi-to-sc3-data.js';
import { parseScoreModel } from '../../src/console/abc-service.js';

const ABC = `X:1
T:Test Walk
M:4/4
L:1/8
Q:1/4=120
K:C
% SEGMENT 1: Walk
[V:Vox name="Voice" clef=treble]
%%MIDI program 53
C2 D2  E2 F2 | G4 A4 |
w: we walk a-long the shore
% soft here
c8 | B8 |
w: home now
[V:Bass name="Bass" clef=bass]
%%MIDI program 33
C,4 G,4 | C,8 |
F,8 | C,8 |
`;

describe('Studio: changing bars', () => {
  test('putting the old notes back gives the exact old text, for every bar', () => {
    for (const v of parseScoreModel(ABC).voices) {
      for (const b of v.bars) {
        const at = { voiceId: v.id, barNum: b.barNum };
        const changed = putBars(ABC, [{ ...at, newBarAbc: 'z8' }]);
        expect(changed).not.toBe(ABC);
        expect(putBars(changed, [{ ...at, newBarAbc: b.rawAbc }])).toBe(ABC);
      }
    }
  });

  test('several bars change in one step and nothing else does', () => {
    const next = putBars(ABC, [{ voiceId: 'Vox', barNum: 1, newBarAbc: 'c8' }, { voiceId: 'Bass', barNum: 3, newBarAbc: 'A,8' }]);
    const changed = next.split('\n').filter((l, i) => l !== ABC.split('\n')[i]);
    expect(changed).toEqual(['c8 | G4 A4 |', 'A,8 | C,8 |']);
  });

  test.each([
    [[], 'NOTHING_TO_CHANGE'],
    [[{ voiceId: 'Vox', barNum: 99, newBarAbc: 'z8' }], 'NO_SUCH_BAR'],
    [[{ voiceId: 'Vox', barNum: 1, newBarAbc: '  ' }], 'EMPTY_BAR'],
    [[{ voiceId: 'Vox', barNum: 1, newBarAbc: 'z4 | z4' }], 'BAR_COUNT'],
    [[{ voiceId: 'Vox', barNum: 1, newBarAbc: 'z8', was: 'c8' }], 'CHANGED_ELSEWHERE'],
    [[{ voiceId: 'Vox', barNum: 1, newBarAbc: 'z8' }, { voiceId: 'Vox', barNum: 1, newBarAbc: 'c8' }], 'SAME_BAR_TWICE'],
  ])('refuses %j', (edits, code) => {
    expect(() => putBars(ABC, edits)).toThrow(expect.objectContaining({ code }));
  });
});

describe('Studio: joining two forks', () => {
  const B = ABC.replace('we walk a-long the shore', 'you run in-to the wind').replace('C,4 G,4', 'E,4 B,4');

  test('lyrics, comments and voice settings go with their voice', () => {
    const both = synthesizeAbcFromTwoForks(ABC, B, { Vox: 'B', Bass: 'A' });
    expect(both).toBe(ABC.replace('we walk a-long the shore', 'you run in-to the wind'));
    expect(synthesizeAbcFromTwoForks(ABC, B, { Vox: 'A', Bass: 'A' })).toBe(ABC);
  });
});

describe('Studio: jobs', () => {
  test('only one plugin build of a kind runs at a time', () => {
    const jobs = new StudioJobRunner(os.tmpdir());
    jobs.jobs.set('x', { kind: 'plugin', status: 'running', logs: [] });
    jobs._spawnJob = (j) => j.kind;
    expect(() => jobs.runPlugins({ manifest: 'm', defs: ['a'], native: true })).toThrow(expect.objectContaining({ code: 'BUSY', status: 409 }));
    expect(jobs.runPlugins({ manifest: 'm', defs: ['a'] })).toBe('plugin-web');
  });

  test('a sound job uses the CLI provider and never paid singing by itself', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-jobs-'));
    fs.writeFileSync(path.join(root, 'a.abc'), ABC);
    const jobs = new StudioJobRunner(root);
    const calls = [];
    jobs._spawnJob = (j) => calls.push(j.args);
    jobs.runSc3Generate({ abcRelPath: 'a.abc' });
    jobs.runSc3Generate({ abcRelPath: 'a.abc', paidSinging: 'yes' });
    jobs.runSc3Generate({ abcRelPath: 'a.abc', paidSinging: true });
    expect(calls[0]).toEqual(expect.arrayContaining(['--claude-code', '--no-elevenlabs']));
    expect(calls[1]).toContain('--no-elevenlabs');
    expect(calls[2]).not.toContain('--no-elevenlabs');
    fs.rmSync(root, { recursive: true });
  });
});

async function compileOnce(dir) {
  const abc = path.join(dir, 'tmp.abc');
  fs.writeFileSync(abc, ABC);
  await writeSc3DataFiles(await buildSc3DataFromAbcViaFork(abc, { seed: 42 }), dir, 'tmp');
  return { meta: fs.readFileSync(path.join(dir, 'tmp_sc3_meta.json'), 'utf-8'), events: fs.readFileSync(path.join(dir, 'tmp_sc3_events.tsv'), 'utf-8') };
}

describe('Studio: server calls', () => {
  let root, server, url;
  const score = () => path.join(root, 'out', 'walk.abc');
  const post = (p, body, headers = {}) => fetch(url + p, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-server-'));
    fs.mkdirSync(path.join(root, 'out'));
    fs.writeFileSync(path.join(root, '.env'), 'NOT_A_KEY=1');
    server = await startConsoleServer({ port: 0, rootDir: root, watchDir: 'out' });
    url = server.url;
  });
  beforeEach(() => fs.writeFileSync(score(), ABC));
  afterAll(async () => { await server.close(); fs.rmSync(root, { recursive: true }); });

  test('opens a score', async () => {
    const run = await (await fetch(`${url}/api/studio/run?file=out/walk.abc`)).json();
    expect(run).toMatchObject({ title: 'Test Walk', file: 'out/walk.abc' });
    expect(run.voices.map((v) => v.id)).toEqual(['Vox', 'Bass']);
  });

  test('saves changed bars and keeps a copy of the score before them', async () => {
    const r = await post('/api/score/edit-bars', { file: 'out/walk.abc', edits: [{ voiceId: 'Bass', barNum: 2, newBarAbc: 'E,8', was: 'C,8' }] });
    const { kept } = await r.json();
    expect(r.status).toBe(200);
    expect(fs.readFileSync(score(), 'utf-8')).toBe(ABC.replace('| C,8 |\nF', '| E,8 |\nF'));
    expect(fs.readFileSync(path.join(root, 'out', kept), 'utf-8')).toBe(ABC);
  });

  test('a refused change leaves the file alone', async () => {
    const r = await post('/api/score/edit-bars', { file: 'out/walk.abc', edits: [{ voiceId: 'Bass', barNum: 2, newBarAbc: 'E,8', was: 'G,8' }] });
    expect(r.status).toBe(409);
    expect(await r.json()).toMatchObject({ code: 'CHANGED_ELSEWHERE' });
    expect(fs.readFileSync(score(), 'utf-8')).toBe(ABC);
  });

  test('sends a file as a download, and never one with a dot in front or outside the folder', async () => {
    const r = await fetch(`${url}/api/file?download=1&path=out/walk.abc`);
    expect(r.headers.get('content-disposition')).toContain('walk.abc');
    expect(await r.text()).toBe(ABC);
    for (const p of ['.env', 'out/../.env', '../../etc/passwd']) {
      expect((await fetch(`${url}/api/file?download=1&path=${encodeURIComponent(p)}`)).status).toBe(404);
      expect((await fetch(`${url}/files/${encodeURIComponent(p)}`)).status).toBe(404);
    }
    expect(await (await fetch(`${url}/api/file?path=.env`)).text()).not.toContain('NOT_A_KEY');
  });

  test('opens a patch with the notes it plays, and says when the score is newer', async () => {
    const at = (f) => path.join(root, 'out', f);
    const { meta, events } = await compileOnce(root);
    fs.writeFileSync(at('song_1.scd'), '// patch');
    fs.writeFileSync(at('song_1_sc3_meta.json'), meta);
    fs.writeFileSync(at('song_1_sc3_events.tsv'), events);
    const open = async () => (await fetch(`${url}/api/studio/run?file=out/song_1.scd`)).json();
    let run = await open();   // no score next to it
    expect(run).toMatchObject({ title: 'Test Walk', patch: 'out/song_1.scd' });
    expect(run.file).toBeUndefined();
    fs.writeFileSync(at('song_1.abc'), ABC.replace('C,4 G,4', 'E,8'));
    fs.utimesSync(at('song_1.abc'), new Date(), new Date(Date.now() + 60000));
    run = await open();
    expect(run.behind).toBe(true);
    expect(run.voices[1].events[0][2]).toBe(48);   // still the old C, not the new E
    fs.writeFileSync(at('bare_1.scd'), '// patch');
    expect((await fetch(`${url}/api/studio/run?file=out/bare_1.scd`)).status).toBe(404);
  });

  test('refuses a change that another website asks for', async () => {
    const edits = [{ voiceId: 'Bass', barNum: 2, newBarAbc: 'E,8' }];
    expect((await post('/api/score/edit-bars', { file: 'out/walk.abc', edits }, { origin: 'http://example.com' })).status).toBe(403);
    expect(fs.readFileSync(score(), 'utf-8')).toBe(ABC);
  });
});

describe('Studio: is a run working?', () => {
  let root;
  const at = (ms) => new Date(Date.now() - ms).toISOString();
  const file = (name, data) => { const abs = path.join(root, 'out', name); fs.writeFileSync(abs, typeof data === 'string' ? data : JSON.stringify(data)); return abs; };
  const run = (more = {}) => ({ filename: 'a', classicalGenre: 'A', modernGenre: 'B', startedAt: at(1000), status: 'in_progress', steps: [{ step: 'generation_start', timestamp: at(1000) }], ...more });
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-live-')); fs.mkdirSync(path.join(root, 'out')); });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

  test('yes from the first second, when there is no trace yet', () => {
    file('a_process.json', run());
    expect(buildConsoleState(root).isLive).toBe(true);
  });

  test('no when an unfinished run has been silent for long, yes when it is in this process', () => {
    const f = file('a_process.json', run({ startedAt: at(5e6) }));
    fs.utimesSync(f, new Date(Date.now() - 4e6), new Date(Date.now() - 4e6));
    expect(buildConsoleState(root).isLive).toBe(false);
    expect(buildConsoleState(root, { runHere: true }).isLive).toBe(true);
  });

  test('yes while the sound step works, after the notes are complete', () => {
    file('a_process.json', run({ status: 'complete' }));
    expect(buildConsoleState(root).isLive).toBe(false);
    file('a_1_studio_run.json', { stem: 'a_1', stage: 'midi_compiled', updatedAt: at(1000), stages: [] });
    expect(buildConsoleState(root)).toMatchObject({ isLive: true, studioRuns: [{ stem: 'a_1', stage: 'midi_compiled' }] });
  });

  test('research of an earlier run in the same folder is not shown as this one\'s', () => {
    fs.mkdirSync(path.join(root, 'logs'));
    const trace = path.join(root, 'logs', 'trace.log');
    fs.writeFileSync(trace, '===== [m call 1] generate =====\n--- text ---\n## SECTION 1: Old\nold words\n===== [m call 1] finish: stop =====\n');
    fs.utimesSync(trace, new Date(Date.now() - 6e4), new Date(Date.now() - 6e4));
    file('a_process.json', run());
    expect(buildConsoleState(root).genreResearch).toBeNull();
    fs.appendFileSync(trace, '===== [m call 1] generate =====\n--- text ---\n## SECTION 1: New\nnew words\n===== [m call 1] finish: stop =====\n');
    expect(buildConsoleState(root).genreResearch.markdown).toContain('new words');
  });

  test('half a process file gives what it said before', () => {
    const f = file('a_process.json', run());
    expect(buildConsoleState(root).run.classicalGenre).toBe('A');
    fs.writeFileSync(f, '{"filename": "a", "cla');
    expect(buildConsoleState(root).run.classicalGenre).toBe('A');
  });

  test('counts the parts that are written so far', () => {
    file('a_process.json', run());
    file('a_partial.abc', 'X:1\n% SEGMENT 1: One\nC\n% SEGMENT 2: Two\nD\n');
    expect(buildConsoleState(root).artifacts.partials[0].parts).toBe(2);
  });

  test('a link that leads out of the workspace is refused, one that stays inside is not', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-out-'));
    fs.writeFileSync(path.join(outside, 'secret.abc'), 'X:1');
    file('in.abc', 'X:1');
    fs.symlinkSync(path.join(outside, 'secret.abc'), path.join(root, 'out', 'leads-out.abc'));
    fs.symlinkSync(path.join(root, 'out', 'in.abc'), path.join(root, 'out', 'stays-in.abc'));
    expect(resolveSafeWorkspaceFile(root, 'out/leads-out.abc')).toBeNull();
    expect(resolveSafeWorkspaceFile(root, 'out/stays-in.abc')).toBe(path.join(root, 'out', 'stays-in.abc'));
    fs.rmSync(outside, { recursive: true, force: true });
  });

  test('a top-level output symlink is discovered and served while blocking escapes outside its target', () => {
    const media = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-media-'));
    const secretDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-secret-'));
    fs.mkdirSync(path.join(media, 'piece1'));
    fs.writeFileSync(path.join(media, 'piece1', 'p_process.json'), JSON.stringify(run({ filename: 'p' })));
    fs.writeFileSync(path.join(media, 'piece1', 'p.abc'), 'X:1\n');
    fs.writeFileSync(path.join(secretDir, 'escape.abc'), 'X:1\n');
    fs.symlinkSync(path.join(secretDir, 'escape.abc'), path.join(media, 'escape.abc'));
    fs.symlinkSync(media, path.join(root, 'output'));
    expect(resolveSafeWorkspaceFile(root, 'output/piece1/p.abc')).toBe(path.join(root, 'output', 'piece1', 'p.abc'));
    expect(resolveSafeWorkspaceFile(root, 'output/escape.abc')).toBeNull();
    expect(buildConsoleState(root).runs.some((r) => r.id === 'output/piece1/p_process.json')).toBe(true);
    fs.rmSync(media, { recursive: true, force: true });
    fs.rmSync(secretDir, { recursive: true, force: true });
  });

  test('jobs run the program of this repository from any folder, and only on a score in the workspace', () => {
    const jobs = new StudioJobRunner(root);
    const seen = [];
    jobs._spawnJob = (j) => { seen.push(j); return j; };
    file('a.abc', 'X:1');
    jobs.runEnhanceBranch({ abcRelPath: 'out/a.abc' });
    jobs.runSc3Generate({ abcRelPath: 'out/a.abc' });
    for (const j of seen) { expect(path.isAbsolute(j.args[0]) && fs.existsSync(j.args[0])).toBe(true); expect(j.args).toContain('--claude-code'); }
    for (const abcRelPath of ['../a.abc', '/etc/passwd', 'out/none.abc', 'out']) for (const go of ['runEnhanceBranch', 'runSc3Generate']) expect(() => jobs[go]({ abcRelPath })).toThrow(expect.objectContaining({ code: 'NO_SCORE' }));
  });

  test('the sound step made again copies the files it writes over', () => {
    const jobs = new StudioJobRunner(root);
    jobs._spawnJob = (j) => j;
    file('a.abc', 'X:1');
    file('a.scd', '// mine');
    jobs.runSc3Generate({ abcRelPath: 'out/a.abc' });
    const kept = path.join(root, 'out', 'studio_history');
    expect(fs.readFileSync(path.join(kept, fs.readdirSync(kept)[0], 'a.scd'), 'utf-8')).toBe('// mine');
  });
});

describe('Studio: forks', () => {
  let root, out;
  const score = 'a-score1-1700000000000_1.abc';
  const put = (name, text) => { fs.mkdirSync(path.dirname(path.join(out, name)), { recursive: true }); fs.writeFileSync(path.join(out, name), text); return path.join(out, name); };
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-forks-')); out = path.join(root, 'out'); put(score, ABC); put('a-score1-1700000000000.abc', ABC); put('a-score1-1700000000000_partial.abc', ABC); });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });
  const stem = 'a-score1-1700000000000';

  test('start from the finished score, never from half a one, and a fork that is let go is kept as a copy', () => {
    const tree = loadOrHydrateTree(root, out, stem);
    expect(tree.nodes.find((n) => n.id === 'mvt1-final').files.abc).toBe(`out/${score}`);
    expect(JSON.stringify(tree)).not.toContain('_partial');
    const { node } = createForkNode(root, out, stem, { parentId: 'mvt1-final', label: 'No drums' });
    const { copies } = dropFork(root, out, stem, { nodeId: node.id });
    expect(fs.existsSync(path.join(root, node.files.abc))).toBe(false);
    expect(fs.readFileSync(path.join(root, copies[0]), 'utf-8')).toBe(ABC);
    expect(fs.readFileSync(path.join(out, score), 'utf-8')).toBe(ABC);
  });

  test('joining two forks keeps a copy of both', () => {
    for (const label of ['One', 'Two']) createForkNode(root, out, stem, { parentId: 'mvt1-final', label });
    expect(() => createForkNode(root, out, stem, { parentId: 'mvt1-final', label: 'Three' })).toThrow(expect.objectContaining({ code: 'MAX_FORKS_REACHED' }));
    synthesizeAndReplaceForks(root, out, stem, { parentId: 'mvt1-final', label: 'Joined' });
    const kept = path.join(out, 'studio_history');
    expect(fs.readdirSync(path.join(kept, fs.readdirSync(kept)[0]))).toHaveLength(2);
  });

  test.each([
    ['changes the fork only when the composer is done', async () => ABC.replace('c8', 'C8'), 'done', ABC.replace('c8', 'C8')],
    ['says so when the composer changed nothing', async () => ABC, 'same', ABC],
    ['leaves the copy as it was when the composer fails', async () => { throw new Error('no plan left'); }, 'failed', ABC],
  ])('%s', async (_, compose, state, text) => {
    const fork = put(`${stem}_1_branch-x-1.abc`, ABC); const work = path.join(out, 'studio_forks', 'x');
    const seen = {};
    await writeFork({ score: fork, from: path.join(out, score), idea: 'an idea', work, compose: (o) => { Object.assign(seen, o); return compose(); } }).catch(() => {});
    expect(seen.idea).toBe('an idea');
    expect(path.basename(seen.about)).toBe(`${stem}.abc`);
    expect(path.dirname(seen.abcFilePath)).toBe(work);
    expect(JSON.parse(fs.readFileSync(path.join(work, 'fork.json'), 'utf-8')).state).toBe(state);
    expect(fs.readFileSync(fork, 'utf-8')).toBe(text);
  });
});
