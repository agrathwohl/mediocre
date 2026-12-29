/**
 * MEDIOCRE Studio — changes how far a sound moves in some bars (one entry of `automationRamps`).
 * The number lives in two files: `<stem>_bespoke_manifest.json` and the `<stem>.scd` patch that plays it. Both change together, or neither does.
 * The line in the patch has the shape that `buildScTimeCueLines` in src/sc3/sc3-patch-generator.js writes. tests/console/ramp-edit.test.js compares the two.
 */
import fs from 'fs';
import path from 'path';
import { keepCopies, writeWhole, refuse } from './studio-files.js';

const num = (n, digits) => (Number.isFinite(Number(n)) ? Number(Number(n).toFixed(digits)).toString() : '0.0');
const quoted = (s) => String(s ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, ' ');
const BUS = { macroA: 'vMacroA', macroB: 'vMacroB', hpf: 'vHpf', lpf: 'vSecLpf', trim: 'vTrim', pan: 'vCcPan', fxSend: 'vCcRev', dynEq: 'vDynEq', detune: 'vDetune' };
function bus(r) {
  if (r.param === 'hardGate') throw refuse(422, 'ON_OFF', 'This one only opens and closes. It has no line to drag');
  if (r.targetKind === 'fx') return `e[\\ctrl][\\fxCustom][\\${r.targetId}][\\${r.param}]`;
  if (r.targetKind === 'global') return `e[\\ctrl][\\${r.param}]`;
  return `e[\\ctrl][\\${BUS[r.param]}][${Number(r.vi ?? r.targetId)}]`;
}
/** What the patch does for one ramp: a line over time, or one fixed value. Without the comment behind it. */
function action(r) {
  const t0 = Math.max(0, Number(r.t0 || 0));
  const dur = Number((Math.max(t0 + 0.05, Number(r.t1 || t0 + 0.5)) - t0).toFixed(4));
  const [a, b] = [Number(r.startVal), Number(r.endVal)];
  const moves = Math.abs(b - a) > 1e-4 && dur > 0.05;
  return {
    code: moves
      ? `Synth(\\mcCtrlRamp, [\\bus, ${bus(r)}.index, \\startVal, ${num(a, 4)}, \\endVal, ${num(b, 4)}, \\dur, ${num(dur, 4)}, \\curve, ${num(r.curve === 'exp' ? 2.5 : 0, 2)}], e[\\srcGrp]);`
      : `${bus(r)}.set(${num(a, 4)});`,
    word: moves ? `RAMP ${num(a, 3)}->${num(b, 3)}: ` : `SET ${num(a, 3)}: `,
    time: num(t0, 4),
  };
}

/** changes: [{ index, was: { startVal, endVal }, startVal, endVal }]. index is the place in `automationRamps`. */
export function putRamps(manifestText, patchText, changes) {
  if (!Array.isArray(changes) || !changes.length) throw refuse(400, 'NOTHING_TO_CHANGE', 'No ramp was given');
  const manifest = JSON.parse(manifestText);
  const lines = patchText.split('\n');
  for (const c of changes) {
    const r = manifest.automationRamps?.[c.index];
    if (!r) throw refuse(404, 'NO_SUCH_RAMP', 'This run has no such ramp');
    if (c.was && (Number(c.was.startVal) !== Number(r.startVal) || Number(c.was.endVal) !== Number(r.endVal))) throw refuse(409, 'CHANGED_ELSEWHERE', 'This ramp was changed by something else since you opened the run');
    const next = { ...r, startVal: Number(c.startVal), endVal: Number(c.endVal) };
    if (c.startVal == null || c.endVal == null || !Number.isFinite(next.startVal) || !Number.isFinite(next.endVal)) throw refuse(400, 'NOT_A_NUMBER', 'Both ends of a ramp need a number');
    const [old, now] = [action(r), action(next)];
    const why = quoted(r.reason || `${r.targetKind}:${r.targetId}.${r.param}`);
    const line = (x) => `[${x.time}, { |e| ${x.code} }], // ${x.word}${why}`;
    const at = lines.findIndex((l) => l.trim() === line(old));
    if (at < 0) throw refuse(409, 'NOT_IN_PATCH', 'The patch has no such line. It was changed by hand or made from another list, so nothing was changed');
    lines[at] = lines[at].replace(line(old), () => line(now));
    manifest.automationRamps[c.index] = next;
  }
  return { manifest: JSON.stringify(manifest, null, 2), patch: lines.join('\n') };
}

export function editRampsInRun(manifestAbs, changes) {
  const manifestText = fs.readFileSync(manifestAbs, 'utf-8');
  const patchAbs = manifestAbs.replace(/_bespoke_manifest\.json$/, '.scd');
  if (patchAbs === manifestAbs || !fs.existsSync(patchAbs)) throw refuse(404, 'NO_PATCH', 'The .scd patch is not next to this list of sounds, so the change could not be heard');
  const next = putRamps(manifestText, fs.readFileSync(patchAbs, 'utf-8'), changes);
  const kept = keepCopies(manifestAbs, patchAbs);
  writeWhole({ [manifestAbs]: next.manifest, [patchAbs]: next.patch });
  return { changed: changes.length, kept: kept.map((k) => path.relative(path.dirname(manifestAbs), k)) };
}
