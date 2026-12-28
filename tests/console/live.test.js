import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { liveCall, taskOf } from '../../src/utils/live.js';
import { readLine } from '../../src/utils/claude-code-provider.js';
import { Wishes } from '../../src/utils/wishes.js';
import { LiveFeed } from '../../src/console/live-feed.js';
import { GateBridge, WebGateController } from '../../src/control/web-gate-controller.js';

const user = (text) => ({ role: 'user', content: [{ type: 'text', text }] });
const part = (n, movement = 1) => ({ prompt: [{ role: 'system', content: 'You write music' }, user(`This is movement ${movement} of 3\n`), user(`## YOUR TASK: SEGMENT ${n} OF 9 — "The break"\n8 bars`)] });
const last = (prompt) => prompt.at(-1).content.map((p) => p.text).join('');

describe('what a call is for', () => {
  test('a part, a rewrite, a decision', () => {
    expect(taskOf(part(4))).toEqual({ kind: 'part', movement: 1, movements: 3, part: 4, parts: 9, name: 'The break', again: undefined });
    expect(taskOf({ prompt: [user('This is movement 2 of 3\n## YOUR TASK: REWRITE SEGMENT 3 OF 5 — "Calm" (now 8 bars)')] })).toMatchObject({ kind: 'rewrite', movement: 2, part: 3 });
    expect(taskOf({ prompt: [user('You are the orchestrator for a music composition')] }).kind).toBe('decide');
    expect(taskOf({ prompt: [user('Something new')] }).kind).toBe('other');
  });
});

describe('the words of a call', () => {
  let dir, was;
  beforeEach(() => { was = process.cwd(); dir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-')); process.chdir(dir); });
  afterEach(() => { process.chdir(was); fs.rmSync(dir, { recursive: true, force: true }); });

  test('come out while the call works, and a page that opens late gets all of them', async () => {
    const feed = new LiveFeed(dir);
    const call = liveCall(taskOf(part(2)));
    await call.run(async () => {
      expect(readLine(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'Hm. ' } } }))).toBeNull();
      readLine(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: '{"a":' } } }));
      readLine(JSON.stringify({ type: 'stream_event', parent_tool_use_id: 'x', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'not mine' } } }));
      await new Promise((r) => setTimeout(r, 250));
    });
    feed.read();
    expect(feed.open()).toEqual([expect.objectContaining({ think: 'Hm. ', write: '{"a":', task: expect.objectContaining({ part: 2 }) })]);
    call.end(true);
    expect(feed.read()).toEqual([expect.objectContaining({ k: 'end', ok: true })]);
    expect(feed.open()).toEqual([]);
    expect(readLine('{"type":"result","is_error":false}')).toMatchObject({ is_error: false });
    expect(readLine('not json')).toBeNull();
  });

  test('of another process are left out, and a half line waits', () => {
    fs.mkdirSync('logs');
    const feed = new LiveFeed(dir, { who: (pid) => (pid === process.pid ? '' : null) });
    const file = path.join('logs', 'live.jsonl');
    fs.writeFileSync(file, `{"c":"1-a-1","k":"begin","t":1,"task":{}}\n{"c":"${process.pid}-a-1","k":"begin",`);
    expect(feed.read()).toEqual([]);
    fs.appendFileSync(file, '"t":2,"task":{"kind":"part"}}\n');
    expect(feed.read()).toHaveLength(1);
  });
});

describe('wishes', () => {
  test('reach the part they are about, once and in its corrections, and no other part', () => {
    const w = new Wishes();
    const wish = w.add({ to: 'part', movement: 1, part: 4, text: ' Only the harp ' });
    expect(w.into(part(3).prompt, taskOf(part(3)))).toEqual(part(3).prompt);
    expect(wish.used).toBeNull();
    expect(last(w.into(part(4, 2).prompt, taskOf(part(4, 2))))).not.toMatch(/harp/);
    const given = w.into(part(4).prompt, taskOf(part(4)));
    expect(last(given)).toMatch(/FROM THE LISTENER[^]*- Only the harp\n$/);
    expect(wish.used).not.toBeNull();
    expect(last(w.into(part(4).prompt, taskOf(part(4))))).toMatch(/Only the harp/);
    expect(() => w.add({ to: 'part', movement: 1, part: 4, text: 'late' })).toThrow('already being written');
    expect(() => w.drop(wish.id)).toThrow('already has it');
  });

  test('of a review go to one decision only', () => {
    const w = new Wishes();
    w.add({ to: 'review', movement: 1, text: 'More air' });
    const ask = (n) => ({ prompt: [user(`You are the orchestrator for a music composition. This is movement 1 of 3. Turn ${n}`)] });
    expect(last(w.into(ask(1).prompt, taskOf(ask(1))))).toMatch(/More air/);
    expect(last(w.into(ask(1).prompt, taskOf(ask(1))))).toMatch(/More air/);   // the same call after a tool
    expect(last(w.into(ask(2).prompt, taskOf(ask(2))))).not.toMatch(/More air/);
  });

  test('can be taken back, are kept in a file, and bad ones are refused', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wish-')), 'w', 'a.json'), w = new Wishes(file);
    const { id } = w.add({ to: 'sound', text: 'Dry' });
    expect(JSON.parse(fs.readFileSync(file, 'utf-8'))).toHaveLength(1);
    w.drop(id);
    expect(w.list).toEqual([]);
    expect(() => w.add({ to: 'part', movement: 1, text: 'x' })).toThrow('which part');
    expect(() => w.add({ to: 'mars', text: 'x' })).toThrow();
    expect(() => w.add({ to: 'sound', text: ' ' })).toThrow();
  });

  test('about the score hold a run that asks nothing for one more pass', async () => {
    const w = new Wishes(), bridge = new GateBridge();
    bridge.setAutonomyMode('autopilot');
    const at = (m) => new WebGateController({ abcFilePath: `/x/A-score1_mvt${m}-1.abc`, bridge, wishes: w });
    expect(await at(1).onDone({})).toEqual({ action: 'approve' });
    w.add({ to: 'review', movement: 1, text: 'More air' });
    expect(await at(1).onDone({})).toEqual({ action: 'reject' });
    expect(await at(1).onMaxIterations({})).toEqual({ action: 'approve', extend: 1 });
    expect(await at(2).onDone({})).toEqual({ action: 'approve' });
  });
});
