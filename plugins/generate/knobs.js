/** Reads a compiled SynthDef (.scsyndef) and drafts plugin.json from its control arguments and .clip(lo, hi) ranges. */
import { createHash } from 'crypto';

const CONTROL = /^(Control|TrigControl|LagControl)$/;
const SMOOTHERS = /^(Lag|Lag2|Lag3|LagUD|Lag2UD|Lag3UD|VarLag)$/;
const MIN = 12, MAX = 13; // BinaryOpUGen operator numbers
const KR = 1, AR = 2;
const PLAYED = /^(pb|mod|press)Bus$/;      // moved by the player: pitch bend, mod wheel, pressure
const SIDECHAIN = /(Sc|Act|Active)Bus$/;   // fed by other voices of the work; silent in a plugin

export function readSynthDef(buf) {
  if (buf.toString('latin1', 0, 4) !== 'SCgf' || buf.readInt32BE(4) !== 2) throw new Error('not a version 2 .scsyndef file');
  let at = 10;
  const i8 = () => buf.readInt8(at++);
  const i16 = () => { at += 2; return buf.readInt16BE(at - 2); };
  const i32 = () => { at += 4; return buf.readInt32BE(at - 4); };
  const f32 = () => { at += 4; return Number(buf.readFloatBE(at - 4).toPrecision(6)); };
  const str = () => { const n = buf.readUInt8(at++); at += n; return buf.toString('latin1', at - n, at); };
  const list = (n, read) => Array.from({ length: n }, read);

  const name = str();
  const constants = list(i32(), f32);
  const defaults = list(i32(), f32);
  const params = list(i32(), () => ({ name: str(), index: i32() })).map((p) => ({ ...p, value: defaults[p.index] }));
  const ugens = list(i32(), () => {
    const type = str(), rate = i8(), inputs = i32(), outputs = i32(), special = i16();
    return { type, rate, special, inputs: list(inputs, () => ({ ugen: i32(), index: i32() })), outputs: list(outputs, i8) };
  });
  return { name, constants, params, ugens };
}

export const isEffect = (def) => def.ugens.some((u) => u.type === 'In' && u.rate === AR);

/** Follow a control bus through its smoothing to the first .clip / .max / .min that limits it. */
function rangeOf(def, source) {
  const constant = (input) => (input?.ugen === -1 ? def.constants[input.index] : undefined);
  const range = {};
  const seen = [source];
  for (const from of seen) {
    def.ugens.forEach((u, i) => {
      if (u.inputs[0]?.ugen !== from) return;
      if (SMOOTHERS.test(u.type)) seen.push(i);
      else if (u.type === 'Clip') { range.min ??= constant(u.inputs[1]); range.max ??= constant(u.inputs[2]); }
      else if (u.type === 'BinaryOpUGen' && u.special === MAX) { range.min ??= constant(u.inputs[1]); seen.push(i); }
      else if (u.type === 'BinaryOpUGen' && u.special === MIN) { range.max ??= constant(u.inputs[1]); seen.push(i); }
    });
  }
  return range;
}

/** Every argument that names a control bus the sound reads, with its limits. */
export function controlBuses(def) {
  return def.ugens.flatMap((u, i) => {
    const control = def.ugens[u.inputs[0]?.ugen];
    if (u.type !== 'In' || u.rate !== KR || !CONTROL.test(control?.type)) return [];
    const param = def.params.find((p) => p.index === control.special + u.inputs[0].index);
    return param ? [{ arg: param.name, ...rangeOf(def, i) }] : [];
  });
}

/** Start values the patch gives its buses: \wallCutBus, p[\ctrl][\wallCut].index  +  wallCut: Bus.control(s, 1).set(400.0) */
export function patchValues(patch, synth) {
  const call = patch.split(`Synth(\\${synth}, [`)[1]?.split(/^\s*\]/m)[0] ?? '';
  const values = {};
  for (const [, arg, bus] of call.matchAll(/\\(\w+Bus),\s*p\[\\ctrl\]\[\\(\w+)\]/g)) {
    const set = patch.match(new RegExp(`\\b${bus}:\\s*Bus\\.control\\(s, 1\\)\\.set\\((-?[\\d.]+)`));
    if (set) values[arg] = Number(set[1]);
  }
  return values;
}

export const words = (camel) => {
  const text = camel.replace(/^m\d+(?=[A-Z])/, '').replace(/Bus$/, '').replace(/([a-z\d])([A-Z])/g, '$1 $2').toLowerCase();
  return text[0].toUpperCase() + text.slice(1);
};

export function draftKnob({ arg, min, max }, start) {
  const lo = min ?? 0, hi = max ?? Math.max(1, lo + 1);
  const knob = { id: arg.replace(/Bus$/, ''), name: words(arg), arg, min: lo, max: hi, def: Math.min(hi, Math.max(lo, start ?? (lo + hi) / 2)) };
  if (lo > 0 && hi / lo >= 20) { // wide ranges turn evenly by ratio: the middle of the knob is the geometric mean
    knob.skew = Number((Math.log(0.5) / Math.log((Math.sqrt(lo * hi) - lo) / (hi - lo))).toFixed(2));
  }
  return knob;
}

const RELEASE = { id: 'rel', name: 'Release', arg: 'relBus', min: 0.02, max: 6, def: 0.8, skew: 0.4, unit: 's' };

export function draftPlugin({ defs, patch = '', from }) {
  const voice = isEffect(defs[0]) ? null : defs[0];
  const buses = [...new Map(defs.flatMap((d) => controlBuses(d).map((b) => [b.arg, { ...b, synth: d.name }]))).values()].filter((b) => !PLAYED.test(b.arg));
  const param = (name) => voice?.params.find((p) => p.name === name)?.value;
  const wrap = Boolean(voice) && param('gate') === undefined;
  const knobs = buses.filter((b) => !SIDECHAIN.test(b.arg)).map((b) => draftKnob(b, patchValues(patch, b.synth)[b.arg]));
  return {
    code: `P${createHash('sha1').update(defs[0].name).digest('hex').slice(0, 3)}`,
    from,
    kind: voice ? 'synth' : 'fx',
    ...(voice && { voice: voice.name, wrap }),
    fx: defs.filter((d) => d !== voice).map((d) => d.name),
    ...(param('sustain') !== undefined && { hold: 300 }),
    tail: 3,
    ...(param('amp') !== undefined && { amp: param('amp') }),
    knobs: wrap ? [...knobs, RELEASE] : knobs,
    fixed: Object.fromEntries(buses.filter((b) => SIDECHAIN.test(b.arg)).map((b) => [b.arg, 0])),
    ...(param('buf') !== undefined && { samples: [] }),
  };
}

/** Fill only what an existing plugin.json lacks. Its sound settings stay, so buses it left out are not pinned either. */
export function fillPlugin(draft, existing) {
  if (!existing) return draft;
  const { fixed, ...rest } = draft;
  return { ...rest, ...(existing.knobs ? {} : { fixed }), ...existing };
}
