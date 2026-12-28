import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import { commandOf } from '../../src/console/compose.js';
import { StudioJobRunner } from '../../src/console/job-runner.js';

const base = { abc2midi: '/x/abc2midi', out: 'output' };
const form = { provider: '--claude-code', classical: 'A + B', modern: 'C', movements: 3, passes: 2, wishes: [] };

describe('Studio: a new piece', () => {
  test('the command holds only what was filled in, word for word, and never singing by itself', () => {
    expect(commandOf(form, base, 4000)).toEqual(['--claude-code', '--abc2midi', '/x/abc2midi', 'generate', '-o', 'output', '-C', 'A + B', '-M', 'C',
      '--movements', '3', '--sequential', '--max-iterations', '2', '--interactive', '--web', '--web-port', '4000', '--sc3', '--no-sc3-elevenlabs']);
    const more = commandOf({ ...form, instructions: 'say "no"; rm $HOME', solo: true, record: true, sing: true }, base, 4000);
    expect(more[more.indexOf('--instructions') + 1]).toBe('say "no"; rm $HOME');   // one argument, no shell reads it
    expect(more).toEqual(expect.arrayContaining(['--solo', '--sc3-render', '--sc3-elevenlabs', 'auto']));
    expect(commandOf({ ...form, model: 'claude-x-1' }, base, 4000).slice(0, 4)).toEqual(['--claude-code', '--model', 'claude-x-1', '--abc2midi']);
    expect(() => commandOf({ ...form, model: '--help me' }, base, 4000)).toThrow('not the name of a model');
  });

  test.each([[{ provider: '--api-key' }], [{ provider: undefined }], [{ classical: ' ' }], [{ modern: '' }], [{ movements: 0 }], [{ movements: 1.5 }], [{ passes: 99 }], [{ style: ['a'] }]])('refuses %j', (wrong) => {
    expect(() => commandOf({ ...form, ...wrong }, base, 4000)).toThrow(expect.objectContaining({ code: 'BAD_FORM' }));
  });

  describe('the process', () => {
    let root;
    beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-piece-')); });
    afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

    test('goes on when the Studio is closed, and all it says is in its file', async () => {
      const jobs = new StudioJobRunner(root); const log = path.join(root, 'run.log');
      jobs._spawnJob({ kind: 'piece', label: 'x', about: {}, cmd: process.execPath, args: ['-e', 'console.log("one"); setTimeout(() => { console.log("two"); console.error("three"); }, 700)'], log });
      await new Promise((r) => setTimeout(r, 300));
      jobs.shutdownAll();
      await new Promise((r) => setTimeout(r, 1000));
      expect(fs.readFileSync(log, 'utf-8')).toBe('one\ntwo\nthree\n');
    });

    test('its last words reach the page, and how it ended', async () => {
      const jobs = new StudioJobRunner(root);
      const ended = new Promise((ok) => { jobs.onEvent = (e) => e.jobs[0]?.status === 'error' && ok(e.jobs[0]); });
      jobs._spawnJob({ kind: 'piece', label: 'x', about: {}, cmd: process.execPath, args: ['-e', 'console.error("Error: no key"); process.exit(3)'], log: path.join(root, 'run.log') });
      expect(await ended).toMatchObject({ exitCode: 3, recentLogs: ['Error: no key'] });
    });
  });
});
