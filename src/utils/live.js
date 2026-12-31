/**
 * What the model writes, while it writes it. Every model call is announced with what it is for, and its words are put in
 * ./logs/live.jsonl a few times a second, so the Studio can show them as they come. trace.log keeps the whole answer as before.
 *
 * One line is one event: { c: call, k: 'begin', task } | { c, k: 'think' | 'write', s: text } | { c, k: 'end', ok, why }
 */
import { AsyncLocalStorage } from 'async_hooks';
import fs from 'fs';
import path from 'path';

const current = new AsyncLocalStorage();
const START = Date.now().toString(36);
let count = 0;

const textOf = (m) => (typeof m.content === 'string' ? m.content : (m.content || []).filter((p) => p.type === 'text').map((p) => p.text).join('\n'));

/** What a model call is for, read from its prompt. The prompts belong to the frozen engine (STUDIO_CONTRACT.md) */
export function taskOf(params) {
  const system = (params.prompt || []).filter((m) => m.role === 'system').map(textOf).join('\n');
  const user = (params.prompt || []).filter((m) => m.role === 'user').map(textOf).join('\n');
  const keys = Object.keys(params.responseFormat?.schema?.properties || {});
  const has = (...k) => k.every((x) => keys.includes(x));
  const m = /This is movement (\d+) of (\d+)/.exec(user) || /This is movement (\d+) of (\d+)/.exec(system);
  const at = m ? { movement: +m[1], movements: +m[2] } : {};
  const part = /^## YOUR TASK: (REWRITE )?SEGMENT (\d+) OF (\d+) — "([^\n]*)"/m.exec(user);
  if (part) return { kind: part[1] ? 'rewrite' : 'part', ...at, part: +part[2], parts: +part[3], name: part[4], again: /^## YOUR OUTPUT FOR THIS SEGMENT HAD PROBLEMS/m.test(user) || undefined };
  if (user.startsWith('You are a musicologist')) return { kind: 'styles' };
  if (has('drumKit')) return { kind: 'drums' };
  if (has('overallArc', 'movements')) return { kind: 'movements' };
  if (has('voices', 'segments', 'unitNoteLength')) return { kind: 'plan', ...at };
  if (user.startsWith('You are the orchestrator')) return { kind: 'decide', ...at };
  if (has('verdict', 'scores')) return { kind: 'review', ...at };
  if (has('mixNotes', 'customFxChains')) return { kind: 'sound', title: /^Piece: "([^"\n]*)"/m.exec(user)?.[1] };
  if (/bespoke (real-time voice SynthDefs|persistent Insert FX)/.test(system)) return { kind: 'synth' };
  if (/studio CONDUCTOR/.test(system)) return { kind: 'conduct' };
  if (user.startsWith('You are the Master Orchestrator reviewing')) return { kind: 'judge' };
  if (system.startsWith('You are a music analyst')) return { kind: 'describe' };
  if (/^You are an expert in baroque and classical ornamentation/.test(system)) return { kind: 'ornament', ...at };
  if (/MIDI expression/.test(system)) return { kind: 'expression', ...at };
  if (/drum programmer/.test(system)) return { kind: 'drumming', ...at };
  return { kind: 'other', ...at };
}

function put(lines) {
  try {
    const dir = path.join(process.cwd(), 'logs');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'live.jsonl'), lines.map((l) => JSON.stringify(l) + '\n').join(''));
  } catch { /* showing the words is never a reason to stop a run */ }
}

/** Runs one model call and announces it. work is called inside, so that a provider can use say() */
export function liveCall(task) {
  const c = `${process.pid}-${START}-${++count}`;
  let held = [], timer = null;
  const flush = () => { clearTimeout(timer); timer = null; if (held.length) put(held); held = []; };
  put([{ c, k: 'begin', t: Date.now(), task }]);
  const call = {
    say(k, s) {
      const last = held.at(-1);
      if (last?.k === k) last.s += s; else held.push({ c, k, s });
      timer ??= setTimeout(flush, 150);
    },
    end(ok, why) { flush(); put([{ c, k: 'end', t: Date.now(), ok, why }]); },
    run: (work) => current.run(call, work),
  };
  return call;
}

/** For a provider: words of the call that is running now. k: 'think' or 'write' */
export const say = (k, s = '') => current.getStore()?.say(k, s);
