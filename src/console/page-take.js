/**
 * MEDIOCRE Studio — a recording that the page makes itself. The page plays the piece with SuperCollider (page-sound.js) and sends every channel here while it plays.
 * It needs no JACK. The result is the same kind of folder as a recording of take-job.js: `studio_takes/<stem>/<time>/` with the mix, all channels in one file,
 * the patch and the score as they were, and `take.json`. So the list, the single voices and the ZIP work the same way (takes.js).
 *
 * Sound comes as 24-bit whole numbers, low byte first, one frame after the other: channels 1-2 the mix, then one per voice, then 2 for the echo.
 */
import fs from 'fs';
import path from 'path';
import { createHash } from 'crypto';
import { fingerprint, readLevels, takesHome, wavHead } from './takes.js';
import { refuse } from './studio-files.js';

const WAIT = 60_000;   // a page that says nothing for this long was closed
const hash = (t) => createHash('sha256').update(t).digest('hex').slice(0, 16);

export class PageTakes {
  /** @param {Function} measure - gets { patch, take } when a recording is complete */
  constructor(measure) { this.all = new Map(); this.measure = measure; }
  get running() { return [...this.all.keys()]; }

  /**
   * @param {Object} o
   * @param {string} o.patch - where the patch is, or would be: the names of the files come from it
   * @param {string} [o.score] - the .abc file
   * @param {string} [o.abc] - the text that is played, when it is not the text in the file
   * @param {string} [o.playing] - the patch that plays now
   * @param {number} o.rate - the sample rate that the page plays at: the one of its sound card
   */
  start({ patch, score, abc, playing, channels, rate, start = 0, end = null, bars = null, voices = [], gains = [] }) {
    if (this.all.size) throw refuse(409, 'BUSY', 'Another page is saving now. Start this one when it is done');
    if (!Number.isInteger(channels) || channels < 2 || channels > 64) throw refuse(400, 'BAD_CHANNELS', 'The number of channels is missing');
    if (!Number.isInteger(rate) || rate < 3000 || rate > 768000) throw refuse(400, 'BAD_RATE', 'The sample rate is missing');
    const stem = path.basename(patch, '.scd'), id = new Date().toISOString().replace(/[:.]/g, '-'), dir = path.join(takesHome(patch), id);
    fs.mkdirSync(path.dirname(dir), { recursive: true }); fs.mkdirSync(dir);
    const text = abc ?? (score && fs.readFileSync(score, 'utf-8')), src = playing && fs.existsSync(playing) ? fs.readFileSync(playing, 'utf-8') : null, levels = src && readLevels(src);
    if (src) fs.writeFileSync(path.join(dir, `${stem}.scd`), src);
    if (text) fs.writeFileSync(path.join(dir, `${stem}.abc`), text);
    if (levels) levels.trims = levels.trims.map((t, i) => +(t * (Number.isFinite(gains[i]) ? gains[i] : 1)).toFixed(6));
    const info = { state: 'working', by: 'page', at: new Date().toISOString(), start, end, ...(bars && { bars }), voices, lead: 0, ...(fs.existsSync(patch) && { made: fingerprint(patch) }), ...(text && { score: hash(text) }), ...(levels && { levels }) };
    const open = (name, n) => { const fd = fs.openSync(path.join(dir, name), 'wx'); fs.writeSync(fd, wavHead({ channels: n, rate, frames: 0 }), 0, 44, 0); return { fd, n }; };
    const t = { id, dir, patch, info, channels, rate, frames: 0, multi: channels > 4 ? open(`${stem}-multitrack-${channels}ch-24bit-${rate / 1000}kHz.wav`, channels) : null, stereo: open(`${stem}-stereo-24bit-${rate / 1000}kHz.wav`, 2) };
    this.write(t); this.all.set(id, t); this.watch(t); return id;
  }
  write(t) { const f = path.join(t.dir, 'take.json'); fs.writeFileSync(`${f}.tmp`, JSON.stringify(t.info, null, 1)); fs.renameSync(`${f}.tmp`, f); }
  /** The length in the file is right after every piece, so the files are whole even when the computer stops */
  head(t) { for (const w of [t.multi, t.stereo]) if (w) fs.writeSync(w.fd, wavHead({ channels: w.n, rate: t.rate, frames: t.frames }), 0, 44, 0); }
  watch(t) { clearTimeout(t.late); t.late = setTimeout(() => this.end(t.id, { state: 'stopped', why: 'The page was closed while it was saving' }), WAIT); t.late.unref(); }
  get(id) { const t = this.all.get(id); if (!t) throw refuse(404, 'NO_SUCH_TAKE', 'This recording is not open any more'); return t; }

  /** The next piece of sound. at: the frame it starts at, so a piece that got lost is noticed */
  add(id, at, bytes) {
    const t = this.get(id), frame = t.channels * 3, n = bytes.length / frame;
    if (!Number.isInteger(n) || at !== t.frames) throw refuse(409, 'GAP', 'A piece of the sound is missing');
    if (t.multi) fs.writeSync(t.multi.fd, bytes, 0, bytes.length, 44 + t.frames * frame);
    const mix = Buffer.allocUnsafe(n * 6); for (let f = 0; f < n; f++) bytes.copy(mix, f * 6, f * frame, f * frame + 6);
    fs.writeSync(t.stereo.fd, mix, 0, mix.length, 44 + t.frames * 6); t.frames += n; this.head(t); this.watch(t);
  }

  end(id, { state = 'done', why } = {}) {
    const t = this.get(id); clearTimeout(t.late); this.all.delete(id);
    for (const w of [t.multi, t.stereo]) if (w) fs.closeSync(w.fd);
    Object.assign(t.info, { state, ...(why && { why }), seconds: +(t.frames / t.rate).toFixed(2) }); this.write(t); if (t.frames) this.measure({ patch: t.patch, take: id }); return t.info;
  }
  /** The Studio closes: what is there is kept */
  close() { for (const id of this.running) this.end(id, { state: 'stopped', why: 'The Studio was closed while it was saving' }); }
}
