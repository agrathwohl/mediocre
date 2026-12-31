// Tries every idea on every 8 bars of every voice, and checks that the rhythm stays and the pitches are the ones the idea asks for. usage: node scripts/check-ideas.mjs run.json
import fs from 'node:fs'; globalThis.document ??= {}; const { Studio, IDEAS } = await import('../src/lib/studio.js'); const run = JSON.parse(fs.readFileSync(process.argv[2])); let n = 0, bad = 0, same = 0;
const s = new Studio(run), say = (...x) => { if (bad++ < 6) console.log(...x); };
run.voices.forEach((v, i) => { for (let a = 1; a <= s.nBars; a += 8) for (const [k] of IDEAS) {
  s.dropDraft(); const b = Math.min(s.nBars, a + 7), was = []; for (let q = a; q <= b; q++) was.push(s.notesOf(i, q, s.model)); s.select(a, b, [i]); const d = s.idea(k); n++; if (!d) { same++; continue; }
  if (d.places.some(([x, q]) => x !== i || q < a || q > b)) say(k, v.id, a, 'changed another place'); const now = []; for (let q = a; q <= b; q++) now.push(s.notesOf(i, q, d.model));
  now.forEach((l, q) => { const old = was[q], at = (x) => x.map((e) => e[0].toFixed(3)); if (k === 'thin' ? at(l).some((t) => !at(old).includes(t)) : l.length !== old.length || at(l).join() !== at(old).join()) say(k, v.id, a + q, 'other rhythm', old.length, l.length, '\n', s.bar(i, a + q, s.model).rawAbc, '\n', s.bar(i, a + q, d.model).rawAbc); });
  if (k === 'flip') { const p = was.flat().map((e) => e[2]), sum = Math.min(...p) + Math.max(...p), q = now.flat().map((e) => e[2]); if (p.some((x, j) => Math.abs(sum - x - q[j]) > 1e-6)) say(k, v.id, a, 'wrong pitch'); }
  if (k === 'thin' && now.flat().length >= was.flat().length) say(k, v.id, a, 'took nothing out');
} }); console.log(`${n} ideas, ${same} had nothing to change, ${bad} faults`); if (bad) process.exit(1);
