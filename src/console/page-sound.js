/**
 * MEDIOCRE Studio — SuperCollider in the page.
 *
 * The page runs scsynth itself (built for the browser: supersonic-scsynth). Your own patch runs here, in sclang, as it does for a recording.
 * sclang talks to this file as if it were a SuperCollider server, and this file passes every command on to the page. So the page plays the patch,
 * with its own synths, samples, effects and mix. No JACK and no supernova are needed.
 *
 *   sclang  --OSC over UDP-->  this file  --one long HTTP answer-->  scsynth in the page
 *
 * What a page needs to join late (synths, buffers, groups, effects) is kept, and sent first to every page that opens.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createHash } from 'crypto';
import { spawn } from 'child_process';
import { Worker } from 'worker_threads';
import { DEFAULT_STUDIO_MANIFEST } from '../sc3/voice-mapper.js';
import { buildSc3DataFromAbcViaFork, writeSc3DataFiles } from '../sc3/midi-to-sc3-data.js';
import { encodeOscPacket } from './sc3-audition-session.js';
import { refuse } from './studio-files.js';
import { movementStem } from './studio-run.js';
import { readLevels, readWav } from './takes.js';

const NTP = 2208988800;
const clock = () => (performance.timeOrigin + performance.now()) / 1000;   // every command gets a time of its own, so that commands sent together keep their order
// The line to sclang has a thread of its own, so that a busy Studio loses no command and the time of each one is right
const LINE = `const { parentPort: up } = require('worker_threads'), s = require('dgram').createSocket('udp4');
s.on('error', (e) => up.postMessage({ error: e.message }));
s.on('message', (b, from) => up.postMessage({ b, port: from.port, at: (performance.timeOrigin + performance.now()) / 1000 }));
s.bind(0, '127.0.0.1', () => { try { s.setRecvBufferSize(8388608); } catch {} up.postMessage({ open: s.address().port }); });
up.on('message', ({ b, port }) => s.send(b, port, '127.0.0.1'));`;
const ROOM = 48;   // answers that sclang gets before it must say that it has read them. Without this a big patch overflows sclang's own line
const LATENCY = 0.04;   // seconds that a patch puts before every note (s.makeBundle(0.04, ...))
const SEED = 42;
const hash = (text) => createHash('sha256').update(text).digest('hex').slice(0, 20);

// ── OSC ──

// sclang sends common commands as a number: this is the list in scsynth's own source, SC_Protocol
const BY_NUMBER = ',notify,status,quit,cmd,d_recv,d_load,d_loadDir,d_freeAll,s_new,n_trace,n_free,n_run,n_cmd,n_map,n_set,n_setn,n_fill,n_before,n_after,u_cmd,g_new,g_head,g_tail,g_freeAll,c_set,c_setn,c_fill,b_alloc,b_allocRead,b_read,b_write,b_free,b_close,b_zero,b_set,b_setn,b_fill,b_gen,dumpOSC,c_get,c_getn,b_get,b_getn,s_get,s_getn,n_query,b_query,n_mapn,s_noid,g_deepFree,clearSched,sync,d_free,b_allocReadChannel,b_readChannel,g_dumpTree,g_queryTree,error,s_newargs,n_mapa,n_mapan,n_order,p_new'.split(',');
const named = (b) => (b[0] !== 0 ? b : Buffer.concat([encodeOscPacket(`/${BY_NUMBER[b.readInt32BE(0)]}`).subarray(0, -4), b.subarray(4)]));

/** One message as [address, ...values]. Values: numbers, strings, Buffers. */
export function readOsc(buf) {
  let at = 0;
  const word = () => { const end = buf.indexOf(0, at); const s = buf.toString('utf8', at, end); at = end + 4 - (end % 4); return s; };
  const out = [word()];
  if (at >= buf.length) return out;
  const tags = word();
  for (const t of tags.slice(1)) {
    if (t === 'i') { out.push(buf.readInt32BE(at)); at += 4; }
    else if (t === 'f') { out.push(buf.readFloatBE(at)); at += 4; }
    else if (t === 'd') { out.push(buf.readDoubleBE(at)); at += 8; }
    else if (t === 's') out.push(word());
    else if (t === 'b') { const n = buf.readInt32BE(at); out.push(buf.subarray(at + 4, at + 4 + n)); at += 4 + n + ((4 - (n % 4)) % 4); }
    else if (t === '[' || t === ']') continue;
    else break;
  }
  return out;
}
const isBundle = (b) => b.length >= 16 && b.toString('latin1', 0, 7) === '#bundle';
const timeOf = (b) => { const s = b.readUInt32BE(8), f = b.readUInt32BE(12); return s === 0 ? 0 : s - NTP + f / 2 ** 32; };   // 0: at once
function* messagesIn(b) {
  if (!isBundle(b)) { yield b; return; }
  for (let at = 16; at + 4 <= b.length;) { const n = b.readInt32BE(at); yield* messagesIn(b.subarray(at + 4, at + 4 + n)); at += 4 + n; }
}
const blob = (address, bytes) => {
  const head = encodeOscPacket(address, []).subarray(0, -4);
  const size = Buffer.alloc(4); size.writeInt32BE(bytes.length);
  return Buffer.concat([head, Buffer.from(',b\0\0'), size, bytes, Buffer.alloc((4 - (bytes.length % 4)) % 4)]);
};

// ── what goes to the page: [kind, time (double), length, bytes]. kind 1: a command with its time, 2: a note to the page as JSON ──
const frame = (kind, time, bytes) => { const h = Buffer.alloc(16); h.writeUInt32LE(kind, 0); h.writeUInt32LE(bytes.length, 4); h.writeDoubleLE(time, 8); return Buffer.concat([h, bytes]); };

/** sclang code that runs a patch against the server at `port`. */
const runner = ({ scd, port, outs, name }) => `(
var addr = NetAddr("127.0.0.1", ${port}), heard = Main.elapsedTime;
// when the Studio is gone, this must not stay behind
OSCdef(\\pgGot, { addr.sendMsg('/page/got') }, '/patch/got');
OSCdef(\\pgAlive, { heard = Main.elapsedTime }, '/patch/alive');
SystemClock.sched(5, { if(Main.elapsedTime - heard > 30) { 0.exit }; 5 });
Server.default = Server.remote(\\${name}, addr);
Server.default.options.numOutputBusChannels  = ${outs};
Server.default.options.numWireBufs           = 512;
Server.default.options.maxNodes              = 8192;
Server.default.options.numAudioBusChannels   = 1024;
Server.default.options.numControlBusChannels = 4096;
Server.default.options.numBuffers            = 2048;
Routine({
	var tries = 0;
	while { Server.default.serverRunning.not and: { tries < 200 } } { 0.05.wait; tries = tries + 1 };
	Server.default.newAllocators;
	Server.default.sync;
	thisProcess.interpreter.executeFile(${JSON.stringify(scd)});
	tries = 0;
	while { (try { ~patch[\\graphArmed] == true } { false }).not and: { tries < 1200 } } { 0.05.wait; tries = tries + 1 };
	Server.default.sync;
	// a voice whose player broke (a new sound that left early) would stop the patch's own stop halfway
	~studioClear = { (~patch[\\voiceRoutines] ? []).do { |r| try { r.stop } }; ~patch[\\voiceRoutines] = List.new };
	OSCdef(\\pgPlay, { |m|
		var id = m[1], from = m[2].asFloat, to = m[3].asFloat, back = m[5].asFloat, held = m[6..].clump(4), again;
		addr.sendMsg('/page/halt', id);
		~studioTurn = id;
		again = {
			if(~studioTurn == id) {
				~studioClear.value; ~patch[\\play].value(from, to);
				// the clock of the patch starts a little later than this moment, and the notes with it. So this mark goes on that clock too
				{ |tell| if(~patch[\\clock].notNil) { ~patch[\\clock].sched(0, { tell.value; nil }) } { tell.value } }.value({ addr.sendBundle(${LATENCY}, ['/page/play', id, from]) });
				held.do { |h| SystemClock.sched(0, { ~patch[\\triggerEvent].value(h[0].asInteger, [from, h[1].asFloat, h[2].asFloat, h[3].asFloat, 0, 0, 1]); nil }) };   // notes that already sound where the music starts
				held = []; if(m[4] > 0) { var len = to - from; from = back; len } { nil };   // a loop: the clock calls this again at the end
			} { nil };
		};
		SystemClock.sched(0.2, again);   // the page first empties what was planned
	}, '/patch/play');
	OSCdef(\\pgStop, { |m| ~studioTurn = nil; addr.sendMsg('/page/halt', m[1]); ~studioClear.value; ~patch[\\stop].value }, '/patch/stop');
	OSCdef(\\pgTrim, { |m| ~patch[\\setVoiceParam].value(m[1].asInteger, \\trim, m[2].asFloat) }, '/patch/trim');
	OSCdef(\\pgLoad, { |m| ~patch[\\reloadEvents].value(m[1].asString, m[2].asString, m[3].asString); addr.sendMsg('/page/loaded', m[4]) }, '/patch/reload');
	OSCdef(\\pgNote, { |m| ~patch[\\ctrl][\\dynGain].set(1.0); if((~patch[\\elOwnedVoices] ? [])[m[1].asInteger] != true) { ~patch[\\triggerEvent].value(m[1].asInteger, [0, 0.35, m[2].asFloat, m[3].asFloat, 0, 0, 1]) } }, '/patch/note');
	// a new sound's code can leave early (^nil), which ends whatever it runs in, so the clock calls each note apart
	OSCdef(\\pgScan, { |m|
		var at = 0;
		File.readAllString(m[1].asString).split($\\n).do { |line, i|
			var f = line.split($\\t).collect(_.asFloat);
			if(f.size == 4 and: { (~patch[\\elOwnedVoices] ? [])[f[0].asInteger] != true }) {
				f[3].asInteger.do {
					at = at + 0.0002;
					SystemClock.sched(at, { addr.sendMsg('/page/key', i); ~patch[\\triggerEvent].value(f[0].asInteger, [0, 0.1, f[1], f[2], 0, 0, 1]); nil });
				};
			};
		};
		SystemClock.sched(at + 0.02, { addr.sendMsg('/page/scanned', m[2]); nil });
	}, '/patch/scan');
	// where the page finds each voice's level and the knobs of each new sound and effect
	[\\vTrim, \\vCcVol, \\vMacroA, \\vMacroB, \\vHpf, \\vSecLpf, \\vCcPan, \\vCcRev, \\vDynEq, \\vDetune].do { |k| (~patch[\\ctrl][k] ? []).do { |b, i| addr.sendMsg('/page/bus', k.asString ++ ":" ++ i, b.index) } };
	[\\fxAmt, \\fxDecay, \\glueAmt, \\mbSubDepth].do { |k| ~patch[\\ctrl][k] !? { |b| addr.sendMsg('/page/bus', k.asString, b.index) } };
	(~patch[\\ctrl][\\fxCustom] ? ()).keysValuesDo { |id, x| x.keysValuesDo { |k, b| addr.sendMsg('/page/bus', id.asString ++ ":" ++ k, b.index) } };
	addr.sendMsg('/page/ready');
}).play(AppClock);
)
`;

class PageSound {
  constructor(home, scd, { manifest, print, rate }) {
    this.home = home; this.scd = scd; this.rate = rate; this.pages = new Set(); this.kept = []; this.samples = new Map(); this.log = []; this.turn = 0; this.waiting = new Map(); this.uses = new Map(); this.keys = []; this.bus = {}; this.last = 0;
    const src = fs.readFileSync(scd, 'utf-8');
    this.print = print; this.id = `${print}-${Date.now().toString(36)}`;
    this.outs = Math.max(2, Number(/numOutputBusChannels\s*=\s*(\d+)/.exec(src)?.[1]) || 2);
    this.trims = readLevels(src)?.trims || [];
    const stem = scd.replace(/\.scd$/, '');
    const meta = fs.existsSync(`${stem}_sc3_meta.json`) ? JSON.parse(fs.readFileSync(`${stem}_sc3_meta.json`, 'utf-8')) : { voices: [] };
    this.voices = meta.voices.length;
    this.drums = new Set(meta.voices.flatMap((v, i) => (v.isDrum ? [i] : [])));
    const files = ['events', 'cc', 'pb'].map((k) => `${stem}_sc3_${k}.tsv`);
    this.own = files.every((f) => fs.existsSync(f)) ? files : null;
    this.env = { ...process.env, SC3_SAMPLE_MANIFEST: manifest, QT_QPA_PLATFORM: 'offscreen', XDG_CONFIG_HOME: path.join(home, 'config') };
  }

  async start() {
    this.queue = []; this.out = 0;
    this.udp = new Worker(LINE, { eval: true }); this.udp.unref();
    const port = await new Promise((ok, no) => {
      this.udp.once('error', no);
      this.udp.on('message', (m) => {
        if (m.open) return ok(m.open);
        if (m.error) return no(new Error(m.error));
        this.lang = m.port;
        try { this.take(Buffer.from(m.b.buffer, m.b.byteOffset, m.b.byteLength), m.at); } catch (e) { this.log.push(`studio: ${e.message}`); }
      });
    });
    this.alive = setInterval(() => this.lang && this.send('/patch/alive'), 5000); this.alive.unref();
    this.quit = () => this.proc?.kill('SIGKILL'); process.once('exit', this.quit);
    const name = `studio${process.pid}`;
    const file = path.join(this.home, 'run.scd');
    fs.mkdirSync(path.join(this.home, 'config', 'SuperCollider'), { recursive: true });
    const conf = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'SuperCollider', 'sclang_conf.yaml');
    if (fs.existsSync(conf)) fs.copyFileSync(conf, path.join(this.home, 'config', 'SuperCollider', 'sclang_conf.yaml'));
    fs.writeFileSync(file, runner({ scd: this.scd, port, outs: this.outs, name }));
    this.proc = spawn('sclang', [file], { env: this.env, stdio: ['pipe', 'pipe', 'pipe'] });
    const hear = (d) => { for (const l of String(d).split('\n')) if (l.trim()) this.log.push(l.trim()); if (this.log.length > 400) this.log.splice(0, 200); };
    this.proc.stdout.on('data', hear); this.proc.stderr.on('data', hear); this.proc.stdin.on('error', () => {});
    await new Promise((ok, no) => {
      this.onReady = ok;
      const late = setTimeout(() => no(refuse(504, 'NOT_READY', 'The patch did not start in 90 seconds')), 90_000);
      this.proc.once('error', (e) => { this.over = true; no(e.code === 'ENOENT' ? refuse(409, 'NO_SCLANG', 'SuperCollider (sclang) is not installed on the computer that runs the Studio') : e); });
      this.proc.once('close', () => { this.over = true; clearTimeout(late); no(refuse(500, 'PATCH_STOPPED', `SuperCollider stopped: ${this.log.filter((l) => /ERROR|error|Exception/.test(l)).at(-1) || this.log.at(-1) || 'it gave no reason'}`)); for (const r of this.pages) r.end(); });
      this.done = () => clearTimeout(late);
    });
    this.done();
    return this;
  }

  // sclang asks, and this answers what a server would. Everything that makes sound goes to the pages.
  reply(b) { this.queue.push(b); this.pump(); }
  pump() {
    while (this.queue.length && this.out < ROOM) { this.udp.postMessage({ b: this.queue.shift(), port: this.lang }); if (++this.out === ROOM) this.udp.postMessage({ b: encodeOscPacket('/patch/got', []), port: this.lang }); }
  }
  answer(address, ...args) { this.reply(encodeOscPacket(address, args)); }
  take(packet, at = clock()) {
    // At the start of a play the patch sets up to 3000 knob values, one by one. scsynth in the page can hold 2048 planned commands and drops the rest,
    // so values that arrive within one control step get one time: the page then sends them as one command
    const time = isBundle(packet) ? timeOf(packet) : 0, value = !time && messagesIn(packet).every((m) => named(m).toString('latin1', 0, 7) === '/c_set\0'), join = value && this.values && at - this.last < 64 / this.rate;
    const now = join ? this.last : this.last = Math.max(at, this.last + 1e-6), on = []; this.values = value;
    for (let msg of messagesIn(packet)) {
      msg = named(msg);
      const [a, ...v] = readOsc(msg);
      if (a === '/status') { this.reply(status(this.rate)); continue; }
      if (a === '/page/got') { this.out = 0; this.pump(); continue; }
      if (a === '/notify') { this.answer('/done', '/notify', 0, 1); continue; }
      if (a === '/sync') { this.answer('/synced', v[0]); continue; }
      if (a === '/version' || a === '/dumpOSC' || a === '/quit' || a === '/error' || a === '/clearSched' && !this.ready) continue;
      if (a === '/page/ready') { this.ready = true; this.onReady(); continue; }
      if (a === '/page/bus') { this.bus[v[0]] = v[1]; continue; }
      if (a === '/page/halt') { this.tell({ halt: v[0] }); continue; }
      if (a === '/page/loaded' || a === '/page/scanned') { this.scan = null; this.waiting.get(v[0])?.(); this.waiting.delete(v[0]); continue; }
      if (a === '/page/key') { this.scan = this.uses.get(this.keys[v[0]]); continue; }
      if (this.scan) { if (a === '/s_new') for (let i = 4; i < v.length; i += 2) if (/buf$/i.test(v[i])) this.scan.add(v[i + 1]); continue; }   // only looks which samples a note takes
      if (a === '/page/play') { this.tell({ play: v[0], from: v[1], at: time, by: this.by }); continue; }
      if (a === '/d_loadDir') continue;
      if (a === '/d_load') { try { msg = blob('/d_recv', fs.readFileSync(v[0])); } catch { continue; } this.answer('/done', '/d_load'); this.keep(msg); on.push(msg); continue; }
      if (a === '/d_recv') { this.answer('/done', '/d_recv'); this.keep(msg); on.push(msg); continue; }
      if (a === '/b_allocRead' || a === '/b_allocReadChannel') {
        const [n, file] = v; let w = null; try { w = readWav(file); } catch { /* the page says it when it cannot read it */ }
        this.samples.set(n, { file, frames: w?.frames || 0, channels: w?.channels || 1, rate: w?.rate || 48000, size: w?.size || 0 });
        this.tell({ sample: n }); this.answer('/done', a, n); if (w) this.info(n);
        if (Buffer.isBuffer(v.at(-1)) && v.at(-1).length) this.take(v.at(-1));   // what the patch wants to do once the sample is there
        continue;
      }
      if (a === '/b_query') { for (const n of v) this.info(n); continue; }
      if (a === '/b_free') { this.samples.delete(v[0]); this.answer('/done', a, v[0]); }
      if (!this.ready) this.keep(msg);
      on.push(msg);
    }
    const when = time || now;   // a command without a time is done on arrival, as a server does
    for (const m of on) for (const p of this.pages) p.write(frame(1, this.ready ? when : 0, m));
  }
  info(n) { const s = this.samples.get(n); if (s) { const b = encodeOscPacket('/b_info', [n, s.frames, s.channels, s.rate + 0.0001]); this.reply(b); } }
  keep(msg) { this.kept.push(Buffer.from(msg)); }
  tell(what, to = this.pages) { const b = frame(2, 0, Buffer.from(JSON.stringify(what))); for (const p of to) p.write(b); }

  /** A page joins: first everything that is already there, then what comes. */
  join(res) {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    res.socket?.setNoDelay(true);
    this.tell({ hello: { outs: this.outs, size: this.need(0, Infinity).reduce((n, k) => n + (this.samples.get(k)?.size || 0), 0), id: this.id, trims: this.trims, bus: this.bus, samples: [...this.samples].map(([n, s]) => ({ n, size: s.size })) } }, [res]);
    for (const m of this.kept) res.write(frame(1, 0, m));
    this.tell({ set: true }, [res]);
    this.pages.add(res);
    const beat = setInterval(() => this.tell({ now: clock() }, [res]), 500);
    this.tell({ now: clock() }, [res]);
    res.on('close', () => { clearInterval(beat); this.pages.delete(res); if (!this.pages.size && !this.over) { this.halt(); this.left?.(); } });
  }

  send(address, args = []) { this.reply(encodeOscPacket(address, args)); }

  /** Gives the patch the notes of this score. The same text is compiled only once. */
  async notes(abcText) {
    const key = abcText == null ? 'own' : hash(abcText);
    if (key === this.loaded) return;
    let files = this.own;
    if (key !== 'own') {
      const dir = path.join(this.home, key);
      files = ['events', 'cc', 'pb'].map((k) => path.join(dir, `piece_sc3_${k}.tsv`));
      if (!files.every((f) => fs.existsSync(f))) {
        fs.mkdirSync(dir, { recursive: true });
        const abc = path.join(dir, 'piece.abc'); fs.writeFileSync(abc, abcText);
        const data = await buildSc3DataFromAbcViaFork(abc, { seed: SEED, reuseExisting: false });
        if (this.voices && data.voices.length !== this.voices) throw refuse(409, 'OTHER_VOICES', 'This score has other voices than the patch');
        await writeSc3DataFiles(data, dir, 'piece');
      }
    }
    if (files) await this.ask('/patch/reload', files);
    const rows = files ? fs.readFileSync(files[0], 'utf-8').trim().split('\n').map((l) => l.split('\t').map(Number)) : [];
    this.events = rows.map(([vi, t, dur, k, v]) => ({ vi, k, v, t, end: t + dur, key: `${vi}\t${k}\t${v >= 0.7 ? 0.8 : 0.5}\t` }));
    this.events.sort((a, b) => a.t - b.t);
    const fresh = [...new Set(this.events.map((e) => e.key))].filter((k) => !this.uses.has(k));
    if (fresh.length) {   // a drum takes one of several samples each time, so ask often enough to see them all
      const list = path.join(this.home, 'scan.tsv'); this.keys = fresh; for (const k of fresh) this.uses.set(k, new Set());
      fs.writeFileSync(list, fresh.map((k) => k + (this.drums.has(Number(k.split('\t')[0])) ? 24 : 1)).join('\n'));
      await this.ask('/patch/scan', [list]);
    }
    this.loaded = key;
  }
  /** Plays seconds from..to of the piece. A loop goes on with back..to, again and again. */
  playFrom(from, to, loop, back = from, by = null) {
    this.by = by;   // the page that pressed Play: only that one sounds
    const id = ++this.turn, held = (this.events || []).filter((e) => e.t < from - 0.01 && e.end > from + 0.12 && !this.drums.has(e.vi)).flatMap((e) => [e.vi, Math.min(e.end, to) - from + 0.0001, e.k + 0.0001, e.v]);
    this.send('/patch/play', [id, from + 0.00001, to + 0.00001, loop ? 1 : 0, back + 0.00001, ...held]); return id;
  }
  // Levels that were kept in the file while the patch runs
  retrim(trims) { trims.forEach((t, i) => { if (t !== this.trims[i]) this.send('/patch/trim', [i, t]); }); this.trims = trims; }
  // Samples that the piece takes and this computer does not have: how many, and the voices they leave without a sound
  get gone() {
    const no = new Set([...this.samples].filter(([, s]) => !s.size).map(([n]) => n)), voices = new Set(), all = new Set();
    for (const [key, list] of this.uses) for (const n of list) if (no.has(n)) { all.add(n); voices.add(Number(key.split('\t')[0])); }
    return { samples: all.size, voices: [...voices].sort((a, b) => a - b), file: all.size ? this.samples.get([...all][0]).file : null };
  }
  halt() { const id = ++this.turn; this.send('/patch/stop', [id]); return id; }
  ask(address, args) {
    const id = ++this.turn;
    const there = new Promise((ok, no) => { const late = setTimeout(() => no(refuse(504, 'NOTES_LATE', 'SuperCollider did not take the new notes')), 30_000); this.waiting.set(id, () => { clearTimeout(late); ok(); }); });
    this.send(address, [...args, id]); return there;
  }
  /** The samples that the notes between two times take, in the order they are needed. Recorded voices always come first. */
  need(from, to) {
    const out = new Set([...this.samples].filter(([, s]) => s.file.includes(`${path.sep}assets_el${path.sep}`)).map(([n]) => n));
    for (const e of this.events || []) if (e.end > from && e.t < to) for (const n of this.uses.get(e.key) || []) out.add(n);
    return [...out];
  }

  async stop() {
    clearInterval(this.alive); process.off('exit', this.quit);
    if (this.over) return; this.over = true;
    for (const r of this.pages) r.end();
    this.proc?.kill('SIGTERM'); this.udp?.terminate();
  }
}

const float = (n) => { const b = Buffer.alloc(4); b.writeFloatBE(n); return b; };
const double = (n) => { const b = Buffer.alloc(8); b.writeDoubleBE(n); return b; };
const int = (n) => { const b = Buffer.alloc(4); b.writeInt32BE(n); return b; };
const status = (rate) => Buffer.concat([Buffer.from('/status.reply\0\0\0,iiiiiffdd\0\0'), int(1), int(0), int(0), int(2), int(0), float(1), float(1), double(rate), double(rate)]);

/** The one patch that plays in the pages. Another patch takes its place. */
export class PageSounds {
  constructor() { this.all = new Set(); this.root = null; this.line = Promise.resolve(); }
  dir(name) { this.root ??= fs.mkdtempSync(path.join(os.tmpdir(), 'mediocre-sound-')); const d = path.join(this.root, name); fs.mkdirSync(d, { recursive: true }); return d; }

  /** The patch that a score plays through: its own, or the newest one of the same movement (a version from the review has none of its own). */
  patchFor(file) {
    const own = file.replace(/\.abc$/, '.scd');
    if (fs.existsSync(own)) return own;
    const dir = path.dirname(file), base = movementStem(path.basename(file, '.abc'));
    return fs.readdirSync(dir).filter((f) => f.endsWith('.scd') && movementStem(f.slice(0, -4)) === base).map((f) => path.join(dir, f)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
  }
  /** A score with no patch gets one here, in a temporary folder: made by the same generator, with no model call and no ElevenLabs call. */
  async make(file, text) {
    const dir = this.dir(hash(`${file}\n${text}`));
    const stem = path.basename(file).replace(/\.\w+$/, '');
    const made = path.join(dir, `${stem}.scd`);
    if (fs.existsSync(made)) return made;
    const abc = path.join(dir, `${stem}.abc`); fs.writeFileSync(abc, text);
    const { generateSc3ForFile } = await import('../commands/generate-sc3.js');
    await generateSc3ForFile(abc, { output: dir, deterministic: true, useAgent: false, elevenLabsMode: 'off', reuseExistingMidi: false, seed: SEED });
    if (!fs.existsSync(made)) throw refuse(500, 'NO_PATCH', 'No SuperCollider patch could be made from this score');
    return made;
  }

  /**
   * Makes everything ready to play a score or a patch. One call at a time.
   * @param {string} file - .abc or .scd
   * @param {Object} o
   * @param {string} [o.abc] - the text to play, when it is not the text in the file (a change that is not kept yet)
   * @param {boolean} [o.quick] - only when a patch is there already: a page that opens gets it ready before anyone presses Play
   * @param {number} [o.rate] - the sample rate of the page's sound card, which the patch is told
   */
  ready(file, o = {}) { const turn = this.line.then(() => this.prepare(file, o)); this.line = turn.catch(() => {}); return turn; }
  async prepare(file, { abc, quick, rate }) {
    const asPatch = file.endsWith('.scd');
    const saved = asPatch ? null : fs.readFileSync(file, 'utf-8');
    const text = abc ?? saved;
    let scd = asPatch ? file : this.patchFor(file);
    if (!scd && quick) return { none: true };
    let made = !scd;
    scd ||= await this.make(file, text);
    let s = await this.open(scd, rate);
    const meta = scd.replace(/\.scd$/, '_sc3_meta.json');
    const same = asPatch ? abc == null : made || (text === saved && scd === file.replace(/\.abc$/, '.scd') && fs.existsSync(meta) && fs.statSync(meta).mtimeMs >= fs.statSync(file).mtimeMs);
    try { await s.notes(same ? null : text); } catch (e) {
      if (e.code !== 'OTHER_VOICES') throw e;   // the score has other voices than the patch, so the patch cannot play it
      made = true; s = await this.open(await this.make(file, text), rate); await s.notes(null);
    }
    return { id: s.id, patch: made ? null : path.basename(scd), made, gone: s.gone };
  }
  get(id) { if (!this.now || this.now.over || this.now.id !== id) throw refuse(409, 'OTHER_PATCH', 'Another patch is open now. Press Play again'); return this.now; }

  /** Starts a patch, or gives the one that already runs. */
  async open(scd, rate = 48000) {
    const src = fs.readFileSync(scd, 'utf-8'), print = hash(src.replace(/~patch\[\\voiceTrims\]\s*=.*/, '')), old = this.now;
    if (old && !old.over && old.scd === scd && old.print === print) { old.rate = rate; old.retrim(readLevels(src)?.trims || []); return old; }
    const s = new PageSound(this.dir(`run-${Date.now()}`), scd, { manifest: process.env.SC3_SAMPLE_MANIFEST || DEFAULT_STUDIO_MANIFEST, print, rate });
    s.left = () => { clearTimeout(this.idle); this.idle = setTimeout(() => { if (this.now === s && !s.pages.size) this.close(); }, 60_000); this.idle.unref(); };   // nobody listens any more
    this.all.add(s);
    try { await s.start(); } catch (e) { this.all.delete(s); await s.stop(); throw e; }
    this.now = s; s.left();
    if (old) setTimeout(() => this.close(old), 1500).unref();   // what plays goes on until the page has changed over
    return s;
  }
  async close(s = this.now) { if (!s) return; if (this.now === s) this.now = null; this.all.delete(s); await s.stop(); }
  async end() { clearTimeout(this.idle); await Promise.all([...this.all].map((s) => this.close(s))); if (this.root) fs.rmSync(this.root, { recursive: true, force: true }); this.root = null; }
}
