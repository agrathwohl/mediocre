import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, test, expect, beforeAll, afterAll, beforeEach } from '@jest/globals';
import { startConsoleServer } from '../../src/console/server.js';
import { StudioJobRunner } from '../../src/console/job-runner.js';
import { synthesizeAbcFromTwoForks } from '../../src/console/branch-store.js';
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
