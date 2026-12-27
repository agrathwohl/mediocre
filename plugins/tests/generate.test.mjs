import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { controlBuses, draftPlugin, fillPlugin, readSynthDef } from '../generate/knobs.js';
import { scoreLines, scoreVoice, synthSource } from '../generate/score.js';
import { quoteIsReal } from '../generate/product.js';
import { buildFace, faceErrors, movementParts } from '../generate/face.js';

const root = path.resolve(import.meta.dirname, '../..');
const synth = (folder, name) => readSynthDef(fs.readFileSync(path.join(root, 'plugins/exports', folder, 'build', `${name}.scsyndef`)));

function movement(file) {
  const local = path.join(root, file);
  if (fs.existsSync(local)) return JSON.parse(fs.readFileSync(local, 'utf8'));
  return JSON.parse(execFileSync('git', ['-C', root, 'show', `origin/sc3-workflow:${file}`], { maxBuffer: 1 << 26, encoding: 'utf8' }));
}
const mvt3 = movement('docs/mahler-stott/assets/mvt3.json');

const PATCH = `
~patch[\\voiceIds] = [ "hn", "sop" ];
p[\\ctrl] = (
	sopSagCents:  Bus.control(s, 1).set(-30.0),
	cassetteHiss: Bus.control(s, 1).set(0.12)
);
	// V:2 — GHOST SOPRANO
	SynthDef(\\m3RealGhostSop, {
		Out.ar(0, asymSat.value(In.ar(0))); // a ) in a comment
	}).add;
Synth(\\m3RealGhostSop, [
	\\sagBus, p[\\ctrl][\\sopSagCents].index,
	\\hissBus, p[\\ctrl][\\cassetteHiss].index
]);
`;

test('knobs come from the control buses and their .clip ranges', () => {
  const plugin = draftPlugin({ defs: [synth('worn-cassette', 'm3RealGhostSop')], patch: PATCH, from: 'x' });
  assert.equal(plugin.kind, 'synth');
  assert.equal(plugin.wrap, true);
  assert.deepEqual(plugin.knobs.map((k) => [k.id, k.min, k.max, k.def]), [['sag', -60, 0, -30], ['hiss', 0, 1, 0.12], ['rel', 0.02, 6, 0.8]]);
});

test('sidechain buses are pinned, not knobs', () => {
  const plugin = draftPlugin({ defs: [synth('sixty-four-sines', 'm3SurroundSubChorus')], from: 'x' });
  assert.deepEqual(plugin.fixed, { kickScBus: 0, hammerActBus: 0 });
  assert.deepEqual(plugin.knobs.map((k) => [k.id, k.min, k.max]), [['detune', 4, 28], ['gain', 0, 1.5], ['rel', 0.02, 6]]);
});

test('a .max after smoothing gives the lower limit', () => {
  const time = controlBuses(synth('cello-to-tape', 'celloToTape')).find((b) => b.arg === 'timeBus');
  assert.equal(time.min, 0.2);
});

test('an existing plugin.json keeps its settings', () => {
  const existing = { knobs: [{ id: 'sag', def: -5 }], amp: 1, fx: '' };
  const filled = fillPlugin({ kind: 'synth', knobs: [], amp: 0.4, fixed: { aBus: 0 }, fx: [] }, existing);
  assert.deepEqual(filled, { kind: 'synth', ...existing });
});

test('source and score lines of one voice', () => {
  assert.match(synthSource(PATCH, 'm3RealGhostSop'), /^\/\/ V:2 — GHOST SOPRANO\nSynthDef\([\s\S]*a \) in a comment\n\t\}\)$/);
  assert.equal(scoreVoice(PATCH, 'm3RealGhostSop'), 'sop');
  const abc = '% SEGMENT 1: A\n[V:hn Horns]\n"^bells up"C8\n[V:sop Ghost]\n%%MIDI program 52\nz8\n"^gone"z8\ne2 d2';
  assert.equal(scoreLines(abc, 'sop'), '% SEGMENT 1: A\n[V:sop Ghost]\n"^gone"z8\ne2 d2');
  assert.equal(scoreLines(abc, null), '% SEGMENT 1: A\nhn: "^bells up"\nsop: "^gone"');
});

test('a quote must be in the source text', () => {
  const sources = ['"^sub and hiss alone - cutoff 400 Hz"', 'Granted in force,\ndenied to the ear.'];
  assert.ok(quoteIsReal('Granted in force, denied to the ear', sources));
  assert.ok(!quoteIsReal('Granted by force, denied to the ear', sources));
  assert.ok(!quoteIsReal('', sources));
});

const choice = {
  scenes: [{ event: 't1', morph: 0 }, { event: 't17', morph: 1 }],
  art: ['a1', 'a2', 'a3'].map((id) => ({ id, motion: 'sink', from: 0, to: 1 })),
};

test('ids the movement does not have are refused', () => {
  const parts = movementParts(mvt3);
  assert.deepEqual(faceErrors(choice, parts), []);
  const wrong = { scenes: [choice.scenes[0], { event: 't999', morph: 1 }], art: [...choice.art, { id: 'zz', motion: 'sink', from: 0, to: 1 }] };
  assert.deepEqual(faceErrors(wrong, parts), ['unknown timeline ids: t999', 'unknown art ids: zz']);
});

test('shaders and shapes are copied byte for byte', () => {
  const face = JSON.parse(JSON.stringify(buildFace(choice, mvt3, 'x')));
  assert.ok(Object.keys(face.shaders).length >= 2);
  for (const [id, glsl] of Object.entries(face.shaders)) assert.ok(Buffer.from(glsl).equals(Buffer.from(mvt3.ghostty.shaders[id])));
  const originals = Object.values(mvt3.choreography.templates.objects);
  face.art.forEach((a, i) => assert.ok(Buffer.from(a.shape.join('\n')).equals(Buffer.from(originals[i].shape.join('\n')))));
});

test('a shape gets a colour that is seen on its backgrounds', () => {
  const black = structuredClone(mvt3);
  for (const e of black.choreography.timeline) for (const a of e.actions) if (a.color) a.color = '#050505';
  const dark = { ...choice, scenes: [{ event: 't8', morph: 0 }, { event: 't9', morph: 1 }] }; // the two black windows of the cut
  for (const { color } of buildFace(dark, black, 'x').art) assert.notEqual(color, '#050505');
});
