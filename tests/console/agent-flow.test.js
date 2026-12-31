import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import { barsAt, briefFlow, buildAgentFlow, logOf, placesIn } from '../../src/console/agent-flow.js';
import { notable, short, worthKnowing } from '../../src/console/insights.js';
import { movementStem, versionName } from '../../src/console/version-name.js';
import { commandOf } from '../../src/console/compose.js';

// All data here is made up
const T = '1700000000000', S = `Made_x_Up-score1-${T}`;
const plan = { movement: 1, title: 'Test', voices: [{ id: 'Lead', name: 'Lead' }, { id: 'Bass', name: 'Bass' }], segments: [{ bars: 8 }, { bars: 8 }] };
const qa = (a, b, issues = {}) => ({ verdict: 'pass', scores: { rhythm: a, harmony: b }, avgScore: (a + b) / 2, issues, strengths: [], recommendations: [], summary: 'A very long text about the piece that nobody asked to see.' });
const round = (score, directive) => ({ orchestrator: { action: 'delegate', agent: 'composition', reasoning: 'A long reason.', directive, segments: [1] }, qa: score, abc2midiErrorCount: 0, abc2midiWarningCount: 0 });

describe('Studio: what the agents did', () => {
  let root; const put = (name, x) => fs.writeFileSync(path.join(root, name), typeof x === 'string' ? x : JSON.stringify(x));
  const flow = (state = {}, asked = {}, calls = []) => buildAgentFlow({ rootDir: root, run: { dir: root, filename: S }, state: { segmentPlans: [plan], isLive: false, ...state }, calls, asked });
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-flow-')); put(`${S}_process.json`, {}); });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });
  const finished = () => {
    for (const x of ['', '_iter1', '_iter2', '_1']) put(`${S}${x}.abc`, 'X:1\nK:C\n');
    put(`${S}_session.json`, { maxIterations: 2, exitReason: 'max', finalScores: { rhythm: 8, harmony: 7 }, sessionLog: [
      round(qa(6, 7), 'Make bars 1-8 louder.'), round(qa(8, 7, { rhythm: [{ severity: 'major', location: 'Bass, bars 9-12', description: 'The bass comes in too late. More words that explain it.' }], harmony: [{ severity: 'minor', description: 'Small thing.' }] }), 'Fix the bass in bars 9-12.')],
      drumSpecialistResult: { accepted: false, preScore: 7.5, postScore: 7 } });
  };

  test('every agent of a finished piece is there, in order, with the scores', () => {
    finished(); const m = flow().movements[0];
    expect(m.steps.map((s) => s.kind)).toEqual(['plan', 'write', 'describe', 'round', 'round', 'drumming', 'final']);
    expect(m.steps.filter((s) => s.kind === 'round').map((s) => [s.was, s.now, s.agents.map((a) => a.who)])).toEqual([[null, 6.5, ['orchestrator', 'worker', 'qa']], [6.5, 7.5, ['orchestrator', 'worker', 'qa']]]);
    expect(m.now).toBe(7.5);
  });

  test('the page gets only short lines worth knowing, and the full text only when one step is asked for', () => {
    finished(); const full = flow(), brief = briefFlow(full), m = brief.movements[0];
    expect(m.worth.map((n) => n.text)).toEqual(['The score went up from 6.5 to 7.5, mostly in rhythm', 'The bass comes in too late', 'The new drums were not used: the score would go from 7.5 to 7']);
    expect(m.worth[1]).toMatchObject({ bars: [[9, 12]], voices: ['Bass'], who: 'qa', tone: 'bad' });
    expect(JSON.stringify(brief)).not.toContain('nobody asked to see'); expect(JSON.stringify(brief)).not.toContain('A long reason');
    expect(JSON.stringify(logOf(full, `round-1-2`))).toContain('nobody asked to see');
    expect(m.steps.find((s) => s.kind === 'plan').notes).toEqual([]);
  });

  test('nothing of note gives no lines', () => {
    put(`${S}.abc`, 'X:1\n'); put(`${S}_1.abc`, 'X:1\n'); put(`${S}_session.json`, { sessionLog: [round(qa(8, 8), 'Bars 1-2: softer.')], finalScores: { rhythm: 8, harmony: 8 } });
    expect(briefFlow(flow()).movements[0].worth).toEqual([]);
  });

  test('the sounds made after round 1 stand between the rounds, and can be plugins at once', () => {
    finished(); fs.unlinkSync(path.join(root, `${S}_1.abc`)); fs.unlinkSync(path.join(root, `${S}_session.json`));
    put(`${S}_iter1.scd`, '// patch'); put(`${S}_iter1_bespoke_manifest.json`, { customVoiceDefs: [{ vi: 0, defName: 'mcCustom_bell_test', synthDefCode: 'SynthDef(\\mcCustom_bell_test, { |out| Out.ar(out, SinOsc.ar(440)) }).add;', scoreQuotes: ['a bell under water'] }], customFxChains: [] });
    const calls = [['orchestrator', { action: 'delegate', agent: 'composition', directive: 'Louder.' }], ['workers', null], ['qa_critic', qa(6, 7)], ['orchestrator', null]].map(([stage, x]) => ({ stage, movement: 1, status: 'done', time: new Date().toISOString(), _parsedObj: x }));
    const m = flow({ isLive: true }, { rounds: 2, sound: true, plugins: true }, calls).movements[0], first = m.steps.find((s) => s.first);
    expect(first.score || first.patch).toContain('_iter1'); expect(first.state).toBe('done');
    expect(m.steps.map((s) => s.kind).slice(3, 6)).toEqual(['round', 'sound', 'round']); expect(m.steps.filter((s) => s.kind === 'round').map((s) => s.state)).toEqual(['done', 'work']);
    expect(m.steps.at(-1).kind === 'plugins' || m.steps.some((s) => s.kind === 'plugins' && s.first && s.state === 'offer')).toBe(true);
  });

  test('the audio critic: what it heard, at which bars, and what was changed', () => {
    const critique = { verdict: 'good', scores: { mixClarity: 6, overallImpact: 8 }, sonicIssues: [{ severity: 'major', category: 'mix', timestamp: '00:02', description: 'The bass covers the lead.', fixTarget: 'sc3' }], highlights: [{ timestamp: '00:01', description: 'The bell opens up.' }], recommendations: [], chronologicalListeningLog: [], summary: 'x' };
    finished(); put(`${S}_1.scd`, '// patch'); put(`${S}_1_critic.json`, { avgScore: 7, meta: {}, critique });
    const m = briefFlow(flow()).movements[0], s = m.steps.find((x) => x.kind === 'listen');
    expect(s).toMatchObject({ state: 'done', now: 7 }); expect(m.worth.map((n) => n.text)).toEqual(expect.arrayContaining(['The bass covers the lead', 'Best moment: The bell opens up']));
  });
});

describe('Studio: small readers of the agents', () => {
  test('bars and parts in a text', () => {
    expect(placesIn('bars 1-23 and 49-75')).toEqual([[1, 23], [49, 75]]); expect(placesIn('segment 2', plan)).toEqual([[9, 16]]); expect(placesIn('nothing')).toEqual([]);
    const times = [0, 2, 4, 6].map((t0) => ({ t0 })); expect(barsAt('00:02–00:05', times)).toEqual([[2, 3]]); expect(barsAt('00:03', times, 1)).toEqual([[2, 2]]);
  });
  test('one short thought of a long text', () => {
    expect(short('**The kick is late.** It comes after the bass. And more.')).toBe('The kick is late'); expect(short('PRIORITY ONE\n\nMake it louder now.')).toBe('Make it louder now');
    expect(short(`One, ${'two '.repeat(80)}`).length).toBeLessThanOrEqual(121);
    expect(notable({ kind: 'round', agents: [{ who: 'qa', issues: [{ severity: 'critical', text: 'MIDI reports STUCKNOTES: 4 events' }] }] })[0].text).toBe('Some notes never stop');
    expect(notable({ kind: 'round', agents: [{ who: 'qa', issues: [{ severity: 'major', text: 'CC11 jumps at every bar' }] }] })[0].text).toBe('The loudness jumps at every bar');
    expect(worthKnowing([])).toEqual([]);
  });
  test('the names of the versions', () => {
    expect(['x-17_iter2.abc', 'x-17_1.abc', 'x-17_1_acrev1.abc'].map((f) => versionName(f).label)).toEqual(['After round 2', 'Final', 'Final, changed after listening']); expect(movementStem('x_1_acrev2')).toBe('x');
  });
  test('the critic is in the command only when it was chosen', () => {
    const form = { provider: '--claude-code', classical: 'A', modern: 'B', movements: 1, passes: 2, wishes: [] }, base = { abc2midi: 'a', out: 'o' };
    expect(commandOf(form, base, 1)).not.toContain('--audio-critic'); expect(commandOf({ ...form, listen: 2 }, base, 1)).toEqual(expect.arrayContaining(['--audio-critic', '--max-audio-revisions', '2'])); expect(() => commandOf({ ...form, listen: 99 }, base, 1)).toThrow();
  });
});
