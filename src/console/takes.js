/**
 * MEDIOCRE Studio — recordings ("takes") of a patch.
 *
 * `<stem>_sc3.sh` always writes to the same file names, so a second recording would replace the first.
 * The Studio gives every recording a folder of its own: `studio_takes/<stem>/<time>/`, with the WAV files, the log,
 * the patch as it was, and `take.json` (which bars, levels, loudness, where bar 1 starts in the file, voices that stayed silent).
 * A recording made in the terminal stays where it is. What the Studio finds out about it goes to `studio_takes/<stem>/first.json`.
 *
 * Channels of the multitrack file, as src/sc3/sc3-patch-generator.js wires them: 1-2 the mix, then one per voice, then 2 for the echo.
 */
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { createHash } from 'crypto';
import { Readable } from 'stream';
import { refuse } from './studio-files.js';

const json = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf-8')); } catch { return null; } };
export const fingerprint = (abs) => createHash('sha256').update(fs.readFileSync(abs)).digest('hex').slice(0, 16);
export const takesHome = (patchAbs) => path.join(path.dirname(patchAbs), 'studio_takes', path.basename(patchAbs, '.scd'));

/** Where the sound starts in a WAV file, also for files over 4 GB (RF64) and files that were cut off before their size was written. */
export function readWav(abs) {
  const fd = fs.openSync(abs, 'r');
  try {
    const { size } = fs.fstatSync(fd);
    const read = (at, n) => { const b = Buffer.alloc(n); return b.subarray(0, fs.readSync(fd, b, 0, n, at)); };
    const kind = read(0, 4).toString('latin1');
    if (kind !== 'RIFF' && kind !== 'RF64') throw refuse(422, 'NOT_WAV', 'This is not a WAV file');
    let long = 0;
    const out = { size };
    for (let at = 12; at + 8 <= size;) {
      const head = read(at, 8);
      const id = head.toString('latin1', 0, 4);
      let n = head.readUInt32LE(4);
      if (id === 'ds64') long = Number(read(at + 8, 16).readBigUInt64LE(8));
      if (id === 'fmt ') { const b = read(at + 8, 16); Object.assign(out, { channels: b.readUInt16LE(2), rate: b.readUInt32LE(4), bits: b.readUInt16LE(14) }); }
      if (id === 'data') {
        const rest = size - at - 8;
        if (n === 0xffffffff || n === 0) n = long || rest;
        const frame = out.channels * (out.bits / 8);
        return { ...out, start: at + 8, frame, frames: Math.floor(Math.min(n, rest) / frame) };
      }
      at += 8 + n + (n % 2);
    }
    throw refuse(422, 'EMPTY_WAV', 'This WAV file has no sound in it');
  } finally { fs.closeSync(fd); }
}

// ── What is in a recording ──

const HOP = 0.005;
/** Loudest value of every channel in steps of 5 ms. Reads the file in pieces, so its length does not matter. */
export function envelopes(abs) {
  const w = readWav(abs);
  if (w.bits !== 24) throw refuse(422, 'NOT_24_BIT', 'Only 24-bit WAV files can be read here');
  const step = Math.round(w.rate * HOP);
  const tracks = Array.from({ length: w.channels }, () => new Float32Array(Math.ceil(w.frames / step)));
  const fd = fs.openSync(abs, 'r');
  try {
    const block = Buffer.alloc(step * w.frame * 200);
    for (let done = 0; done < w.frames;) {
      const got = Math.floor(fs.readSync(fd, block, 0, Math.min(block.length, (w.frames - done) * w.frame), w.start + done * w.frame) / w.frame);
      if (!got) break;
      for (let f = 0, o = 0; f < got; f++) {
        const at = ((done + f) / step) | 0;
        for (let c = 0; c < w.channels; c++, o += 3) {
          const v = Math.abs(((block[o + 2] << 24) | (block[o + 1] << 16) | (block[o] << 8)) >> 8);
          if (v > tracks[c][at]) tracks[c][at] = v;
        }
      }
      done += got;
    }
  } finally { fs.closeSync(fd); }
  for (const t of tracks) for (let i = 0; i < t.length; i++) t[i] /= 8388608;
  return { ...w, tracks };
}

/**
 * Seconds from the start of the file to song time `from`. The recorder starts a little before the music, and how much differs every time.
 * Finds the shift at which most notes of all voices fall on a sudden rise in their own channel.
 */
export function findLead(tracks, notes, from = 0, most = 6) {
  const rise = tracks.map((t) => {
    const loud = t.reduce((a, b) => Math.max(a, b), 0);
    return loud < 1e-4 ? null : t.map((v, i) => (i ? Math.max(0, Math.log((v + loud * 0.01) / (t[i - 1] + loud * 0.01))) : 0));
  });
  let best = { score: 0, lead: null };
  for (let shift = 0; shift <= most / HOP; shift++) {
    let score = 0;
    for (const [voice, t] of notes) if (rise[voice]) { const i = Math.round((t - from) / HOP) + shift; score += Math.max(rise[voice][i] || 0, (rise[voice][i + 1] || 0) * 0.98); }
    if (score > best.score) best = { score, lead: shift * HOP };
  }
  return best.lead == null ? null : +best.lead.toFixed(3);
}

const notesOf = (stem) => {
  const f = `${stem}_sc3_events.tsv`;
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf-8').trim().split('\n').map((l) => l.split('\t').map(Number)) : [];
};

/** Measures one recording: where bar 1 is, the shape of the sound, and voices that have notes but made no sound. */
export function lookAt({ stem, stereo, multi, start = 0, end = null }) {
  const e = envelopes(multi || stereo);
  const n = multi ? e.channels - 4 : 0;
  const inside = notesOf(stem).filter(([, t]) => t >= start - 1e-3 && (end == null || t < end));
  const own = multi ? e.tracks.slice(2, 2 + n) : [];
  const lead = multi ? findLead(own, inside, start) : findLead([e.tracks[0]], inside.map(([, t]) => [0, t]), start);
  const slots = 240;
  const per = Math.max(1, Math.ceil(e.tracks[0].length / slots));
  const shape = Array.from({ length: Math.ceil(e.tracks[0].length / per) }, (_, i) => +Math.max(...e.tracks[0].subarray(i * per, (i + 1) * per), ...e.tracks[1].subarray(i * per, (i + 1) * per)).toFixed(3));
  const silent = own.map((t, i) => i).filter((i) => inside.some(([v]) => v === i) && own[i].every((v) => v < 3e-4));   // under -70 dB all the time
  return { seconds: +(e.frames / e.rate).toFixed(2), lead, shape, silent, ...(own.length && { peaks: own.map((t) => +t.reduce((a, b) => Math.max(a, b), 0).toFixed(4)) }) };
}

// ── The levels in a patch ──

const LIST = (name) => new RegExp(`^(~patch\\[\\\\${name}\\]\\s*= \\[)([^\\]]*)(\\];)`, 'm');
const numbers = (text, name) => LIST(name).exec(text)?.[2].split(',').map(Number) || null;
export function readLevels(text) {
  const bus = (name) => Number(new RegExp(`\\b${name}:\\s*Bus\\.control\\(s, 1\\)\\.set\\(([\\d.]+)\\)`).exec(text)?.[1] || 1);
  const trims = numbers(text, 'voiceTrims');
  return trims && { trims, pans: numbers(text, 'voicePans'), stem: bus('directGain'), master: bus('masterAmp') };
}

export const LOWEST = 0.02;   // the patch itself never lets a voice go lower or higher than this
export const HIGHEST = 3.5;
// Six digits. A number that is a hair away from one with four digits is that number, so an undo gives back the same text.
const tidy = (x) => { const four = +x.toFixed(4); return Math.abs(x - four) < 3e-6 ? four : +x.toFixed(6); };

/**
 * Writes new levels: changes [{ voice, was, trim }]. The patch also sets a voice's level at some moments ("bars 31: a bit lower").
 * Those move by the same amount, so the balance over time stays as it was.
 */
export function putLevels(patchText, manifestText, changes) {
  const now = numbers(patchText, 'voiceTrims');
  if (!now) throw refuse(409, 'NO_LEVELS', 'This patch has no list of levels, so nothing was changed');
  if (!Array.isArray(changes) || !changes.length) throw refuse(400, 'NOTHING_TO_CHANGE', 'No level was given');
  const manifest = manifestText ? JSON.parse(manifestText) : null;
  let text = patchText;
  let listed = false;
  for (const { voice, was, trim } of changes) {
    if (!(voice in now)) throw refuse(404, 'NO_SUCH_VOICE', 'This patch has no such voice');
    if (Math.abs(now[voice] - Number(was)) > 1e-9) throw refuse(409, 'CHANGED_ELSEWHERE', 'This level was changed by something else since you opened the patch');
    if (typeof trim !== 'number' || !(trim >= LOWEST && trim <= HIGHEST)) throw refuse(400, 'OUT_OF_RANGE', `A level must be between ${LOWEST} and ${HIGHEST}`);
    const next = tidy(trim);
    const by = next / now[voice];
    const place = `\\[\\\\ctrl\\]\\[\\\\vTrim\\]\\[${voice}\\]`;
    text = text
      .replace(new RegExp(`(e${place}\\.set\\()(-?[\\d.]+)(\\))`, 'g'), (_, a, x, b) => a + tidy(x * by) + b)
      .replace(new RegExp(`(\\\\bus, e${place}\\.index, \\\\startVal, )(-?[\\d.]+)(, \\\\endVal, )(-?[\\d.]+)`, 'g'), (_, a, x, b, y) => a + tidy(x * by) + b + tidy(y * by));
    for (const r of manifest?.automationRamps || []) {
      if (r.param !== 'trim' || Number(r.vi ?? r.targetId) !== voice) continue;
      for (const k of ['startVal', 'endVal', 'resetVal']) if (typeof r[k] === 'number') r[k] = tidy(r[k] * by);
      listed = true;
    }
    now[voice] = next;
  }
  return { patch: text.replace(LIST('voiceTrims'), (_, a, __, b) => a + now.join(', ') + b), manifest: listed ? JSON.stringify(manifest, null, 2) : null, trims: now };
}

// ── The list ──

/** Every recording of a patch, newest first. Paths are absolute. running: ids of recordings being made now. */
export function readTakes(patchAbs, running = []) {
  const stem = path.basename(patchAbs, '.scd');
  const home = takesHome(patchAbs);
  const now = fs.existsSync(patchAbs) ? fingerprint(patchAbs) : null;
  const abc = patchAbs.replace(/\.scd$/, '.abc'), score = fs.existsSync(abc) ? fingerprint(abc) : null;
  const wavs = (dir) => {
    const own = fs.readdirSync(dir).filter((f) => f.startsWith(`${stem}-`) && f.endsWith('.wav'));
    const pick = (re) => { const f = own.find((x) => re.test(x.slice(stem.length))); return f && path.join(dir, f); };
    return { stereo: pick(/^-stereo-24bit-[\d.]+kHz\.wav$/), multi: pick(/^-multitrack-\d+ch-24bit-[\d.]+kHz\.wav$/) };
  };
  const describe = (id, dir, info) => {
    const { stereo, multi } = wavs(dir);
    const sizes = (f) => (f ? fs.statSync(f).size : 0);
    let file = null;
    if (info?.state !== 'working') try { file = multi ? readWav(multi) : stereo ? readWav(stereo) : null; } catch { /* an unfinished file: the state says so */ }
    const patch = path.join(dir, `${stem}.scd`);
    return { ...info, id, folder: dir, stereo, multi, sizes: { stereo: sizes(stereo), multi: sizes(multi) }, file, patch: id !== 'first' && fs.existsSync(patch) ? patch : null, same: info?.made || info?.score ? (!info.made || info.made === now) && (!info.score || !score || info.score === score) : null };
  };
  const list = [];
  if (fs.existsSync(home)) {
    for (const d of fs.readdirSync(home, { withFileTypes: true })) {
      const info = d.isDirectory() && json(path.join(home, d.name, 'take.json'));
      if (!info) continue;
      if (info.state === 'working' && !running.includes(d.name)) Object.assign(info, { state: 'broken', unread: true });   // the Studio was closed in the middle
      list.push(describe(d.name, path.join(home, d.name), info));
    }
  }
  const first = wavs(path.dirname(patchAbs));
  if (first.stereo || first.multi) {
    const at = fs.statSync(first.multi || first.stereo).mtimeMs;
    const known = json(path.join(home, 'first.json'));
    const fresh = known && Math.abs(known.of - at) < 1;
    // Made in the terminal. When the patch is newer than the file, it is not what the patch plays now
    list.push({ ...describe('first', path.dirname(patchAbs), { state: 'done', start: 0, end: null, ...(fresh ? known : { unread: true }), at: new Date(at).toISOString() }), same: now ? fs.statSync(patchAbs).mtimeMs <= at : null });
  }
  return list.sort((a, b) => (a.at < b.at ? 1 : -1));
}

// ── One file per voice ──

export function wavHead({ channels, rate, frames }) {
  const b = Buffer.alloc(44);
  const long = frames * channels * 3, data = long > 0xffffffff - 36 ? 0 : long;   // too long for the number in a WAV file: 0 means until the end
  b.write('RIFF', 0, 'latin1'); b.writeUInt32LE(36 + data, 4); b.write('WAVEfmt ', 8, 'latin1'); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(channels, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * channels * 3, 28); b.writeUInt16LE(channels * 3, 32); b.writeUInt16LE(24, 34);
  b.write('data', 36, 'latin1'); b.writeUInt32LE(data, 40);
  return b;
}
export const cutSize = (w, channels) => 44 + w.frames * channels * 3;

/** Some channels of a WAV file as a WAV file of their own, sample for sample the same. first counts from 0. */
export async function* cutOut(abs, w, first, channels) {
  yield wavHead({ channels, rate: w.rate, frames: w.frames });
  const fh = await fs.promises.open(abs, 'r');
  try {
    const block = Buffer.alloc(w.frame * 32768);
    for (let done = 0; done < w.frames;) {
      const { bytesRead } = await fh.read(block, 0, Math.min(block.length, (w.frames - done) * w.frame), w.start + done * w.frame);
      const got = Math.floor(bytesRead / w.frame);
      if (!got) throw new Error('The recording ended too early');
      const out = Buffer.allocUnsafe(got * channels * 3);
      for (let f = 0, o = 0; f < got; f++) for (let k = 0, i = f * w.frame + first * 3; k < channels * 3; k++) out[o++] = block[i++];
      done += got;
      yield out;
    }
  } finally { await fh.close(); }
}

/** Files in one ZIP, not compressed. files: [{ name, size, parts: () => async iterable }] */
export function zipSize(files) { return files.reduce((n, f) => n + f.size + 2 * Buffer.byteLength(f.name) + 30 + 16 + 46, 22); }
export async function* zip(files) {
  const list = [];
  let at = 0;
  for (const f of files) {
    const name = Buffer.from(f.name);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(20, 4); head.writeUInt16LE(0x0808, 6); head.writeUInt16LE(0x21, 12); head.writeUInt16LE(name.length, 26);
    yield Buffer.concat([head, name]);
    let crc = 0;
    let n = 0;
    for await (const part of f.parts()) { crc = zlib.crc32(part, crc); n += part.length; yield part; }
    const tail = Buffer.alloc(16);
    tail.writeUInt32LE(0x08074b50, 0); tail.writeUInt32LE(crc, 4); tail.writeUInt32LE(n, 8); tail.writeUInt32LE(n, 12);
    yield tail;
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(20, 4); entry.writeUInt16LE(20, 6); entry.writeUInt16LE(0x0808, 8); entry.writeUInt16LE(0x21, 14);
    entry.writeUInt32LE(crc, 16); entry.writeUInt32LE(n, 20); entry.writeUInt32LE(n, 24); entry.writeUInt16LE(name.length, 28); entry.writeUInt32LE(at, 42);
    list.push(Buffer.concat([entry, name]));
    at += 30 + name.length + n + 16;
  }
  const index = Buffer.concat(list);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(index.length, 12); end.writeUInt32LE(at, 16);
  yield index;
  yield end;
}
export const streamOf = (parts) => Readable.from(parts, { objectMode: false });
