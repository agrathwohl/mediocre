/**
 * MEDIOCRE Studio — reads ./logs/live.jsonl (written by src/utils/live.js) while it grows, and knows which model calls are open.
 * A page that opens in the middle of a call gets all of its words so far, then only the new ones.
 */
import fs from 'fs';
import path from 'path';

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const pidOf = (c) => Number(c.split('-')[0]);

export class LiveFeed {
  /**
   * who(pid): '' for the run, an id for a job of this Studio, null for a process that is not ours
   * fresh: only what comes after this moment
   */
  constructor(rootDir, { who = () => '', fresh = false } = {}) {
    this.file = path.join(rootDir, 'logs', 'live.jsonl');
    this.who = who;
    this.calls = new Map();
    this.took = {};
    const size = this.size();
    this.learn(size);
    this.at = fresh ? size : Math.max(0, size - (4 << 20));
    this.read();
  }

  size() { try { return fs.statSync(this.file).size; } catch { return 0; } }

  /** How long the calls of earlier runs took, by what they were for */
  learn(size) {
    if (!size) return;
    const fd = fs.openSync(this.file, 'r');
    const buf = Buffer.alloc(Math.min(size, 24 << 20));
    try { fs.readSync(fd, buf, 0, buf.length, size - buf.length); } finally { fs.closeSync(fd); }
    const open = new Map();
    for (const line of buf.toString('utf-8').split('\n')) {
      if (!/"k":"(begin|end)"/.test(line)) continue;
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      if (e.k === 'begin') open.set(e.c, e);
      else if (open.has(e.c) && e.ok) this.time(open.get(e.c), e.t);
    }
  }

  time(begin, end) { (this.took[begin.task.kind] ??= []).push((end - begin.t) / 1000); }

  /** The middle of the last twenty, in seconds */
  usual() { return Object.fromEntries(Object.entries(this.took).map(([k, l]) => { const s = l.slice(-20).sort((a, b) => a - b); return [k, Math.round(s[s.length >> 1])]; })); }

  /** The new events since the last look */
  read() {
    const size = this.size();
    if (size < this.at) this.at = 0;
    if (size === this.at) return [];
    const fd = fs.openSync(this.file, 'r');
    const buf = Buffer.alloc(size - this.at);
    let n;
    try { n = fs.readSync(fd, buf, 0, buf.length, this.at); } finally { fs.closeSync(fd); }
    const end = buf.subarray(0, n).lastIndexOf(10) + 1;   // a line that is still being written waits for the next look
    this.at += end;
    const events = [];
    for (const line of buf.toString('utf-8', 0, end).split('\n')) {
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      const job = this.who(pidOf(e.c));
      if (job === null) continue;
      const call = this.calls.get(e.c);
      if (e.k === 'begin') { e.job = job; this.calls.set(e.c, { c: e.c, t: e.t, task: e.task, job, think: '', write: '' }); }
      else if (!call) continue;
      else if (e.k === 'end') { if (e.ok) this.time(call, e.t); this.calls.delete(e.c); }
      else call[e.k] += e.s;
      events.push(e);
    }
    return events;
  }

  /** The calls that are open now. A call whose process is gone is not open */
  open() {
    for (const c of this.calls.keys()) if (!alive(pidOf(c))) this.calls.delete(c);
    return [...this.calls.values()];
  }
}
