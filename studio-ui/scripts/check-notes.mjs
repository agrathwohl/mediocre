// Reads every bar of a run with abc-notes.js and compares it with the notes abc2midi made. usage: node scripts/check-notes.mjs run.json
import fs from 'node:fs'; import { parseScoreModel } from '../src/lib/score.js'; import { drumMap, readBar } from '../src/lib/abc-notes.js';
const run = JSON.parse(fs.readFileSync(process.argv[2])), m = parseScoreModel(run.abc), drums = drumMap(run.abc); let same = 0, all = 0, timed = 0; const bad = [];
run.voices.forEach((v, i) => m.voices[i].bars.forEach((bar, k) => {
  const a = run.bars[k], b = run.bars[k + 1], got = readBar(bar.rawAbc, { key: m.headers.K, drums: v.drum ? drums : null }), u = (b - a) / got.total;
  const want = v.events.filter((e) => e[0] >= a - .02 && e[0] < b - .02), mine = got.map((n) => [a + n[0] * u, n[2]]);
  const key = (l) => l.map((x) => Math.round(x * 2) / 2).sort((x, y) => x - y).join(); all++;
  if (key(want.map((e) => e[2])) === key(mine.map((e) => e[1]))) { same++; const w = want.map((e) => e[0]).sort((x, y) => x - y), g = mine.map((e) => e[0]).sort((x, y) => x - y); if (w.every((t, j) => Math.abs(t - g[j]) < .03)) timed++; }
  else bad.push(`${v.id} ${k + 1}: ${bar.rawAbc.slice(0, 110)}\n   abc2midi ${key(want.map((e) => e[2]))}\n   here     ${key(mine.map((e) => e[1]))}`);
}));
console.log(`${all} bars: ${same} have the same notes, ${timed} of those also start at the same time`); console.log(bad.slice(0, +process.argv[3] || 0).join('\n'));
