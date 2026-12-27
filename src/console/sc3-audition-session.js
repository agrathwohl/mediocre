/**
 * Warm Hot-Reloadable SuperCollider Audition Session Manager.
 *
 * Boots a single isolated `supernova` + `sclang` session per run with loaded 24-bit WAV banks
 * wired to JACK2 (`default:<clientName>` -> `system:playback_1..2`), then drives instant (<300ms)
 * live auditioning, event TSV hot-reloads, live mixer parameter tweaks, and live custom SynthDef
 * hot-swapping over pure Node.js UDP OSC (zero Python subprocess!).
 */

import dgram from 'dgram';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn, execFileSync } from 'child_process';
import { buildSc3DataFromAbcViaFork, writeSc3DataFiles } from '../sc3/midi-to-sc3-data.js';
import { DEFAULT_STUDIO_MANIFEST } from '../sc3/voice-mapper.js';

/**
 * Encode an OSC 1.0 UDP packet (supports int32, float32, and string args).
 */
export function encodeOscPacket(address, args = []) {
  const pad4 = (buf) => {
    const rem = buf.length % 4;
    return rem === 0 ? buf : Buffer.concat([buf, Buffer.alloc(4 - rem)]);
  };
  const addrBuf = pad4(Buffer.from(`${address}\0`, 'utf8'));
  let tags = ',';
  const payloads = [];
  for (const a of args) {
    if (typeof a === 'number') {
      if (Number.isInteger(a) && Math.abs(a) < 2147483647) {
        tags += 'i';
        const b = Buffer.alloc(4);
        b.writeInt32BE(a, 0);
        payloads.push(b);
      } else {
        tags += 'f';
        const b = Buffer.alloc(4);
        b.writeFloatBE(a, 0);
        payloads.push(b);
      }
    } else {
      tags += 's';
      payloads.push(pad4(Buffer.from(`${String(a)}\0`, 'utf8')));
    }
  }
  const tagBuf = pad4(Buffer.from(`${tags}\0`, 'utf8'));
  return Buffer.concat([addrBuf, tagBuf, ...payloads]);
}

function sendOscUdp(port, address, args = []) {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4');
    const pkt = encodeOscPacket(address, args);
    sock.send(pkt, 0, pkt.length, port, '127.0.0.1', (err) => {
      sock.close();
      if (err) reject(err);
      else resolve();
    });
  });
}

function findFreeUdpPort(start = 57610) {
  return new Promise((resolve, reject) => {
    let port = start;
    const tryNext = () => {
      if (port > start + 200) return reject(new Error('No free UDP port for SC3 audition'));
      const s = dgram.createSocket('udp4');
      s.once('error', () => { s.close(); port++; tryNext(); });
      s.bind(port, '127.0.0.1', () => {
        s.close(() => resolve(port));
      });
    };
    tryNext();
  });
}

/**
 * Strip spurious auto-connected ports for `clientName` and connect ONLY stereo master output_1..2 -> system:playback_1..2.
 */
function wireJackAuditionOutputs(clientName) {
  try {
    const lsp = execFileSync('jack_lsp', ['-c'], { encoding: 'utf-8', timeout: 3000 });
    let cur = '';
    for (const rawLine of lsp.split('\n')) {
      if (!rawLine.startsWith(' ') && !rawLine.startsWith('\t')) {
        cur = rawLine.trim();
      } else if (cur.startsWith(`${clientName}:output_`)) {
        const dst = rawLine.trim();
        if (dst.startsWith('system:playback_')) {
          try { execFileSync('jack_disconnect', [cur, dst], { stdio: 'ignore', timeout: 2000 }); } catch { /* ignore */ }
        }
      }
    }
    try { execFileSync('jack_connect', [`${clientName}:output_1`, 'system:playback_1'], { stdio: 'ignore', timeout: 2000 }); } catch { /* ignore */ }
    try { execFileSync('jack_connect', [`${clientName}:output_2`, 'system:playback_2'], { stdio: 'ignore', timeout: 2000 }); } catch { /* ignore */ }
    return true;
  } catch {
    return false;
  }
}

export class Sc3AuditionSession {
  constructor(onEvent = () => {}) {
    this.onEvent = onEvent;
    this.active = null; // { scdPath, langPort, serverPort, proc, ready, clientName, logs }
  }

  status() {
    if (!this.active) return { warm: false, ready: false, recentLog: [] };
    return {
      warm: true,
      ready: this.active.ready,
      booting: !this.active.ready,
      scdPath: this.active.scdPath,
      langPort: this.active.langPort,
      serverPort: this.active.serverPort,
      clientName: this.active.clientName,
      recentLog: this.active.logs.slice(-20),
    };
  }

  _emitStatus() {
    this.onEvent({ type: 'audition_status', status: this.status() });
  }

  /**
   * Ensure a warm `sclang` + `supernova` session is running for `scdPath`.
   */
  async ensureWarm(scdPath) {
    const absScd = path.resolve(scdPath);
    if (this.active && this.active.scdPath === absScd && this.active.ready) {
      return this.active;
    }
    if (this.active) {
      await this.shutdown();
    }

    // Ensure clean /tmp/sc_no_startup config mirroring user's sclang_conf.yaml
    const scCfgDir = '/tmp/sc_no_startup/SuperCollider';
    fs.mkdirSync(scCfgDir, { recursive: true });
    const userConf = path.join(os.homedir(), '.config', 'SuperCollider', 'sclang_conf.yaml');
    if (fs.existsSync(userConf)) {
      try { fs.copyFileSync(userConf, path.join(scCfgDir, 'sclang_conf.yaml')); } catch { /* ignore */ }
    }

    // Read channel count from patch if declared, else default 24
    let numCh = 24;
    try {
      const src = fs.readFileSync(absScd, 'utf-8');
      const m = src.match(/numOutputBusChannels\s*=\s*(\d+)/) || src.match(/(\d+)\s+JACK2\s+outputs/i);
      if (m) numCh = Math.max(20, Number(m[1]));
    } catch { /* default */ }

    const serverPort = await findFreeUdpPort(57610);
    const langPort = await findFreeUdpPort(serverPort + 20);
    const clientName = `mc_aud_${process.pid}_${Date.now() % 10000}`;
    const runnerPath = path.join(os.tmpdir(), `${clientName}_runner.scd`);

    // Exact _sc3.sh Supernova boot contract: Server.default + "default:<clientName>" + this.executeFile + wait graphArmed!
    const runnerSrc = `(
Server.supernova;
Server.default = Server(\\${clientName}, NetAddr("127.0.0.1", ${serverPort}));
Server.default.options.device                = "default:${clientName}";
Server.default.options.numOutputBusChannels  = ${numCh};
Server.default.options.memSize               = 2.pow(19).asInteger;
Server.default.options.numWireBufs           = 512;
Server.default.options.maxNodes              = 8192;
Server.default.options.numAudioBusChannels   = 256;
Server.default.options.numControlBusChannels = 4096;
Server.default.options.numBuffers            = 2048;
Server.default.options.blockSize             = 128;
Server.default.options.threads               = 8;

this.executeFile("${absScd.replace(/\\/g, '\\\\')}");

Routine({
\tvar tries = 0, armed = false;
\twhile { armed.not and: { tries < 240 } } {
\t\tarmed = try { ~patch.notNil and: { ~patch[\\graphArmed] == true } } { false };
\t\tif(armed.not) { 0.25.wait; tries = tries + 1; };
\t};
\tif(armed.not) { ">>> [SC3-AUDITION] ERROR: Boot timeout waiting for ~patch[\\\\graphArmed]!".postln; 1.exit; };

\tOSCdef(\\audPlay, { |msg|
\t\tvar s0 = if(msg.size > 1) { msg[1].asFloat } { 0.0 };
\t\tvar s1 = if(msg.size > 2) { msg[2].asFloat } { -1.0 };
\t\t(">>> [SC3-AUDITION] PLAY " ++ s0 ++ " .. " ++ s1).postln;
\t\t~patch[\\play].value(s0, s1);
\t}, '/patch/play');

\tOSCdef(\\audStop, { ~patch[\\stop].value }, '/patch/stop');
\tOSCdef(\\audPanic, { if(~patch[\\panic].notNil) { ~patch[\\panic].value } { ~patch[\\stop].value } }, '/patch/panic');

\tOSCdef(\\audReload, { |msg|
\t\tif(~patch[\\reloadEvents].notNil) {
\t\t\t~patch[\\reloadEvents].value(msg[1].asString, msg[2].asString, msg[3].asString);
\t\t};
\t}, '/patch/reload');

\tOSCdef(\\audSetVoice, { |msg|
\t\tif(~patch[\\setVoiceParam].notNil) {
\t\t\t~patch[\\setVoiceParam].value(msg[1].asInteger, msg[2].asSymbol, msg[3].asFloat);
\t\t};
\t}, '/patch/set-voice');

\tOSCdef(\\audLoadDef, { |msg|
\t\tif(~patch[\\loadCustomSynthDef].notNil) {
\t\t\t~patch[\\loadCustomSynthDef].value(msg[1].asInteger, msg[2].asSymbol, msg[3].asString);
\t\t};
\t}, '/patch/load-synthdef');

\tOSCdef(\\audQuit, {
\t\tRoutine({ try { ~patch[\\free].value }; 0.25.wait; Server.default.quit; 0.6.wait; 0.exit; }).play(AppClock);
\t}, '/patch/quit');

\t(">>> [SC3-AUDITION] READY langPort=" ++ NetAddr.langPort ++ " client=${clientName}").postln;
}).play(AppClock);
)
`;
    await fs.promises.writeFile(runnerPath, runnerSrc, 'utf-8');

    const manifest = process.env.SC3_SAMPLE_MANIFEST || DEFAULT_STUDIO_MANIFEST;
    const proc = spawn('sclang', ['-u', String(langPort), runnerPath], {
      env: {
        ...process.env,
        SC3_SAMPLE_MANIFEST: manifest,
        SC_JACK_DEFAULT_OUTPUTS: '',
        SC_JACK_DEFAULT_INPUTS: '',
        XDG_CONFIG_HOME: '/tmp/sc_no_startup',
        QT_QPA_PLATFORM: 'offscreen',
      },
    });

    const sess = { scdPath: absScd, langPort, serverPort, clientName, runnerPath, proc, ready: false, logs: ['Booting Supernova + loading 24-bit studio WAV banks…'] };
    this.active = sess;
    this._emitStatus();

    return new Promise((resolve, reject) => {
      let settled = false;
      const timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error(`Timed out booting warm SC3 audition server (60s). Last log: ${sess.logs.slice(-3).join(' | ')}`));
      }, 60000);

      const onData = (chunk) => {
        for (const ln of String(chunk).split('\n')) {
          const t = ln.trim();
          if (!t) continue;
          sess.logs.push(t);
          if (sess.logs.length > 80) sess.logs.shift();
          if (t.includes('[SC3-AUDITION] READY') && !settled) {
            const wired = wireJackAuditionOutputs(clientName);
            sess.logs.push(wired ? `JACK2 wired: ${clientName}:output_1..2 -> system:playback_1..2` : 'Warning: jack_connect failed');
            sess.ready = true;
            settled = true;
            clearTimeout(timeout);
            this._emitStatus();
            resolve(sess);
          } else if (t.includes('ERROR: could not start audio backend') && !settled) {
            settled = true;
            clearTimeout(timeout);
            this._emitStatus();
            reject(new Error(t));
          }
        }
        this._emitStatus();
      };
      proc.stdout.on('data', onData);
      proc.stderr.on('data', onData);
      proc.on('close', (code) => {
        clearTimeout(timeout);
        if (!settled) {
          settled = true;
          reject(new Error(`sclang exited before ready (code ${code}): ${sess.logs.slice(-3).join(' | ')}`));
        }
        if (this.active === sess) this.active = null;
        this._emitStatus();
      });
    });
  }

  /**
   * Recompile ABC -> TSVs via abc2midi-llm, hot-reload into warm supernova, and play window [t0, t1].
   */
  async auditionAbcWindow({ scdPath, abcPath, startSec = 0, endSec = -1, recompile = true }) {
    const sess = await this.ensureWarm(scdPath);
    // Re-verify JACK stereo monitor connection in case JACK reset
    wireJackAuditionOutputs(sess.clientName);

    if (recompile && abcPath && fs.existsSync(abcPath)) {
      const tmpDir = path.join(os.tmpdir(), 'mediocre-audition-tsv');
      const stem = path.basename(abcPath, '.abc');
      const parsed = await buildSc3DataFromAbcViaFork(abcPath, {
        midiPath: path.join(tmpDir, `${stem}.mid`),
        reuseExisting: false,
      });
      const files = await writeSc3DataFiles(parsed, tmpDir, stem);
      await sendOscUdp(sess.langPort, '/patch/reload', [files.evPath, files.ccPath, files.pbPath]);
    }
    await sendOscUdp(sess.langPort, '/patch/play', [Number(startSec || 0), Number(endSec ?? -1)]);
    return { playing: true, startSec, endSec, langPort: sess.langPort, clientName: sess.clientName };
  }

  async stop() {
    if (!this.active?.ready) return false;
    await sendOscUdp(this.active.langPort, '/patch/stop', []);
    return true;
  }

  async setVoiceParam(vi, param, value) {
    if (!this.active?.ready) return false;
    await sendOscUdp(this.active.langPort, '/patch/set-voice', [Number(vi), String(param), Number(value)]);
    return true;
  }

  async hotSwapSynthDef(vi, defName, scdFilePath) {
    if (!this.active?.ready) return false;
    await sendOscUdp(this.active.langPort, '/patch/load-synthdef', [Number(vi), String(defName), path.resolve(scdFilePath)]);
    return true;
  }

  async shutdown() {
    if (!this.active) return;
    const sess = this.active;
    this.active = null;
    try { await sendOscUdp(sess.langPort, '/patch/quit', []); } catch { /* ignore */ }
    setTimeout(() => { try { sess.proc.kill('SIGTERM'); } catch { /* ignore */ } }, 1200);
    await fs.promises.unlink(sess.runnerPath).catch(() => {});
    this._emitStatus();
  }
}
