/**
 * Deterministic Standard MIDI File (SMF) parser and ABC-to-MIDI verifier.
 * Compiles ABC notation with abc2midi and inspects the actual MIDI binary so
 * QA and Orchestrator agents receive ground-truth musical/technical telemetry
 * (compiled duration, multi-track alignment, stuck notes, velocity variance,
 * MIDI CCs, extreme octaves, and ignored notation) instead of guessing from text.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { execa } from 'execa';
import { getAbc2midiBinary } from './llm-client.js';

/**
 * Parse a raw Standard MIDI File (SMF) Buffer into musical & technical metrics.
 * Zero external dependencies.
 *
 * @param {Buffer|Uint8Array} data
 * @returns {Object} Parsed MIDI metrics or `{ error: string }`
 */
export function parseMidiBuffer(data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  if (buf.length < 14 || buf.toString('ascii', 0, 4) !== 'MThd') {
    return { error: 'Not a valid Standard MIDI File (missing MThd header)' };
  }

  const hdrLen = buf.readUInt32BE(4);
  const ntracks = buf.readUInt16BE(10);
  const division = buf.readUInt16BE(12);
  if (division & 0x8000) {
    return { error: 'SMPTE timecode division is not supported' };
  }
  const ppqn = division || 480;

  let pos = 8 + hdrLen;
  const tempos = [[0, 500000]]; // [tick, us_per_quarter]
  const notes = []; // [startTick, endTick, ch, pitch, vel, trk]
  const programs = new Set();
  const ccs = new Map();
  let pitchBends = 0;
  let stuckNotes = 0;
  let maxTick = 0;
  const trackNoteCounts = [];
  const trackTicks = [];

  const readVlq = (end) => {
    let val = 0;
    while (pos < end) {
      const b = buf[pos++];
      val = (val << 7) | (b & 0x7f);
      if ((b & 0x80) === 0) break;
    }
    return val;
  };

  for (let trk = 0; trk < ntracks; trk++) {
    if (pos + 8 > buf.length || buf.toString('ascii', pos, pos + 4) !== 'MTrk') break;
    const tlen = buf.readUInt32BE(pos + 4);
    pos += 8;
    const end = Math.min(pos + tlen, buf.length);

    let tick = 0;
    let running = 0;
    let tNotes = 0;
    const active = new Map(); // `${ch}:${pitch}` -> [startTick, vel]

    while (pos < end) {
      tick += readVlq(end);
      if (tick > maxTick) maxTick = tick;
      if (pos >= end) break;

      let status = buf[pos];
      if (status & 0x80) {
        pos++;
        if (status < 0xf0) running = status;
      } else {
        status = running;
      }

      if (status === 0xff) {
        if (pos >= end) break;
        const mtype = buf[pos++];
        const mlen = readVlq(end);
        if (mtype === 0x51 && mlen === 3 && pos + 3 <= end) {
          const us = (buf[pos] << 16) | (buf[pos + 1] << 8) | buf[pos + 2];
          if (us > 0) tempos.push([tick, us]);
        }
        pos = Math.min(pos + mlen, end);
      } else if (status === 0xf0 || status === 0xf7) {
        const slen = readVlq(end);
        pos = Math.min(pos + slen, end);
      } else {
        const ev = status & 0xf0;
        const ch = status & 0x0f;
        if (ev === 0xc0 || ev === 0xd0) {
          if (pos >= end) break;
          const d1 = buf[pos++];
          if (ev === 0xc0) programs.add(d1);
        } else if (ev === 0x80 || ev === 0x90 || ev === 0xa0 || ev === 0xb0 || ev === 0xe0) {
          if (pos + 1 >= end) break;
          const d1 = buf[pos++];
          const d2 = buf[pos++];
          if (ev === 0x90 && d2 > 0) {
            active.set(`${ch}:${d1}`, [tick, d2]);
            tNotes++;
          } else if (ev === 0x80 || (ev === 0x90 && d2 === 0)) {
            const key = `${ch}:${d1}`;
            const st = active.get(key);
            if (st) {
              active.delete(key);
              notes.push([st[0], tick, ch, d1, st[1], trk]);
            }
          } else if (ev === 0xb0) {
            ccs.set(d1, (ccs.get(d1) || 0) + 1);
          } else if (ev === 0xe0) {
            pitchBends++;
          }
        }
      }
    }

    stuckNotes += active.size;
    for (const [key, [stTick, vel]] of active.entries()) {
      const [ch, pitch] = key.split(':').map(Number);
      notes.push([stTick, tick, ch, pitch, vel, trk]);
    }
    trackNoteCounts.push(tNotes);
    trackTicks.push(tick);
    pos = end;
  }

  const activeTrackTicks = trackTicks.filter((_, idx) => idx > 0 && trackNoteCounts[idx] > 0);
  const emptyTracks = trackNoteCounts.slice(1).filter((c) => c === 0).length;
  const maxActiveTick = activeTrackTicks.length > 0 ? Math.max(...activeTrackTicks) : 0;
  const minActiveTick = activeTrackTicks.length > 0 ? Math.min(...activeTrackTicks) : 0;
  const trackAlignmentRatio = activeTrackTicks.length >= 2 && maxActiveTick > 0
    ? minActiveTick / maxActiveTick
    : 1;

  // Integrate tempo map up to the real musical track end tick (ignoring phantom
  // Track 0 End-of-Track padding that abc2midi emits after mid-score [Q:] changes).
  const effectiveMaxTick = activeTrackTicks.length > 0 ? maxActiveTick : maxTick;
  tempos.sort((a, b) => a[0] - b[0]);
  const dedupTempos = [];
  for (const [t, us] of tempos) {
    if (dedupTempos.length > 0 && dedupTempos[dedupTempos.length - 1][0] === t) {
      dedupTempos[dedupTempos.length - 1] = [t, us];
    } else {
      dedupTempos.push([t, us]);
    }
  }

  let durationSeconds = 0;
  let prevTick = 0;
  let prevUs = dedupTempos[0][1];
  for (let i = 1; i < dedupTempos.length; i++) {
    const [t, us] = dedupTempos[i];
    if (t > effectiveMaxTick) break;
    durationSeconds += ((t - prevTick) / ppqn) * (prevUs / 1e6);
    prevTick = t;
    prevUs = us;
  }
  durationSeconds += ((effectiveMaxTick - prevTick) / ppqn) * (prevUs / 1e6);

  const nonDrum = notes.filter((n) => n[2] !== 9);
  const drum = notes.filter((n) => n[2] === 9);
  const vels = notes.map((n) => n[4]);
  let velocityStdDev = 0;
  if (vels.length > 1) {
    const mean = vels.reduce((s, v) => s + v, 0) / vels.length;
    velocityStdDev = Math.sqrt(vels.reduce((s, v) => s + (v - mean) ** 2, 0) / vels.length);
  }

  const pitches = nonDrum.map((n) => n[3]);
  const outOfPianoRangeNotes = pitches.filter((p) => p < 21 || p > 108).length;
  const subAudibleNotes = pitches.filter((p) => p < 21).length;

  const uniqueDurations = new Set(
    notes.filter((n) => n[1] > n[0]).map((n) => Math.round(((n[1] - n[0]) * 8) / ppqn))
  ).size;

  const ccVolExpr = (ccs.get(7) || 0) + (ccs.get(11) || 0);
  const ccOtherExpressive = (ccs.get(1) || 0) + (ccs.get(10) || 0) + (ccs.get(64) || 0) + (ccs.get(74) || 0);

  return {
    durationSeconds: Math.round(durationSeconds * 10) / 10,
    noteCount: notes.length,
    trackCount: ntracks,
    activeTracks: activeTrackTicks.length,
    emptyTracks,
    channelsUsed: new Set(notes.map((n) => n[2])).size,
    uniquePrograms: programs.size,
    hasDrums: drum.length > 0,
    drumPitchCount: new Set(drum.map((n) => n[3])).size,
    trackAlignmentRatio: Math.round(trackAlignmentRatio * 1000) / 1000,
    stuckNotes,
    velocityMin: vels.length ? Math.min(...vels) : 0,
    velocityMax: vels.length ? Math.max(...vels) : 0,
    velocityStdDev: Math.round(velocityStdDev * 10) / 10,
    uniqueVelocities: new Set(vels).size,
    tempoChanges: Math.max(0, dedupTempos.length - 1),
    ccVolExpr,
    ccOtherExpressive,
    pitchBends,
    minPitch: pitches.length ? Math.min(...pitches) : null,
    maxPitch: pitches.length ? Math.max(...pitches) : null,
    outOfPianoRangeNotes,
    subAudibleNotes,
    uniqueDurations,
  };
}

/**
 * Compile ABC notation via abc2midi into a temporary MIDI file and analyze it.
 *
 * @param {string} abcNotation
 * @returns {Promise<Object>}
 */
export async function analyzeAbcMidi(abcNotation) {
  const token = `${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const tmpAbc = path.join(os.tmpdir(), `mediocre-verify-${token}.abc`);
  const tmpMid = path.join(os.tmpdir(), `mediocre-verify-${token}.mid`);

  try {
    await fs.promises.writeFile(tmpAbc, abcNotation, 'utf8');
    const result = await execa(getAbc2midiBinary(), [tmpAbc, '-o', tmpMid], {
      timeout: 30000,
      reject: false,
    });

    const crashed = result.signal === 'SIGSEGV' || result.signal === 'SIGABRT' || (result.exitCode !== null && result.exitCode > 128);
    const combined = `${result.stdout || ''}\n${result.stderr || ''}`;
    const ignoredDecorations = (combined.match(/instruction ![^!]+! ignored/g) || []).length;
    const textAnnotations = (abcNotation.match(/"\^[^"\n]+"/g) || []).length;

    if (crashed) {
      return { compiled: false, error: `abc2midi crashed (${result.signal || `exit ${result.exitCode}`})`, anomalies: ['COMPILER_CRASH'] };
    }
    if (result.timedOut) {
      return { compiled: false, error: 'abc2midi timed out after 30s', anomalies: ['COMPILER_TIMEOUT'] };
    }

    let midiBuf;
    try {
      midiBuf = await fs.promises.readFile(tmpMid);
    } catch {
      return { compiled: false, error: 'abc2midi produced no MIDI file', anomalies: ['NO_MIDI_OUTPUT'] };
    }

    const metrics = parseMidiBuffer(midiBuf);
    if (metrics.error) {
      return { compiled: false, error: metrics.error, anomalies: ['INVALID_MIDI'] };
    }

    const anomalies = [];
    if (metrics.noteCount === 0) anomalies.push('SILENT_MIDI (0 notes)');
    if (metrics.durationSeconds < 15) anomalies.push(`SHORT_STUB (${metrics.durationSeconds}s)`);
    if (metrics.durationSeconds > 1200) anomalies.push(`RUNAWAY_DURATION (${metrics.durationSeconds}s)`);
    if (metrics.activeTracks >= 2 && metrics.trackAlignmentRatio < 0.85) {
      anomalies.push(`VOICE_DESYNC (shortest active track is ${(metrics.trackAlignmentRatio * 100).toFixed(1)}% of longest)`);
    }
    if (metrics.stuckNotes > 0) anomalies.push(`STUCK_NOTES (${metrics.stuckNotes} unclosed note-on events)`);
    if (metrics.emptyTracks > 0) anomalies.push(`EMPTY_TRACKS (${metrics.emptyTracks} track(s) with 0 notes)`);
    if (metrics.noteCount >= 20 && metrics.velocityStdDev < 2) {
      anomalies.push(`FLAT_VELOCITY (stdDev=${metrics.velocityStdDev}, dynamic range too flat)`);
    }
    if (metrics.subAudibleNotes > 0) {
      anomalies.push(`SUB_AUDIBLE_OCTAVES (${metrics.subAudibleNotes} notes below MIDI 21 / A0; minPitch=${metrics.minPitch})`);
    }
    if (ignoredDecorations >= 10) {
      anomalies.push(`IGNORED_DECORATIONS (${ignoredDecorations} !...! markings ignored by abc2midi)`);
    }
    if (textAnnotations >= 30 && metrics.ccVolExpr === 0 && metrics.pitchBends === 0) {
      anomalies.push(`NOTATION_THEATER (${textAnnotations} "^..." text annotations with 0 MIDI CC/pitchbend realization)`);
    }

    return {
      compiled: true,
      ...metrics,
      textAnnotations,
      ignoredDecorations,
      anomalies,
    };
  } catch (err) {
    return { compiled: false, error: err.message, anomalies: ['VERIFY_EXCEPTION'] };
  } finally {
    await fs.promises.unlink(tmpAbc).catch(() => {});
    await fs.promises.unlink(tmpMid).catch(() => {});
  }
}

/**
 * Format a compact human/LLM-readable summary of compiled MIDI metrics.
 *
 * @param {Object|null} m - Result of analyzeAbcMidi()
 * @returns {string}
 */
export function formatMidiReport(m) {
  if (!m) return 'No MIDI analysis available.';
  if (!m.compiled) return `MIDI compilation failed: ${m.error}`;
  const mins = (m.durationSeconds / 60).toFixed(2);
  const lines = [
    `Compiled MIDI duration: ${m.durationSeconds}s (${mins} min) | Notes: ${m.noteCount} | Active tracks: ${m.activeTracks}/${Math.max(1, m.trackCount - 1)} (empty: ${m.emptyTracks})`,
    `Track length alignment (min/max): ${(m.trackAlignmentRatio * 100).toFixed(1)}% | Channels: ${m.channelsUsed} | Programs: ${m.uniquePrograms} | Drums: ${m.hasDrums ? `yes (${m.drumPitchCount} pitches)` : 'no'}`,
    `Velocity: ${m.velocityMin}-${m.velocityMax} (stdDev ${m.velocityStdDev}, ${m.uniqueVelocities} unique) | CC7/11: ${m.ccVolExpr} | Other CCs: ${m.ccOtherExpressive} | Pitch bends: ${m.pitchBends} | Tempo changes: ${m.tempoChanges}`,
    `Pitch range (non-drum): ${m.minPitch ?? 'N/A'}-${m.maxPitch ?? 'N/A'} (out of piano 21-108: ${m.outOfPianoRangeNotes}, sub-audible <21: ${m.subAudibleNotes}) | Text annotations ("^..."): ${m.textAnnotations} | Ignored !...! marks: ${m.ignoredDecorations}`,
  ];
  if (m.anomalies?.length > 0) {
    lines.push(`Anomalies detected: ${m.anomalies.join('; ')}`);
  } else {
    lines.push('Anomalies detected: none');
  }
  return lines.join('\n');
}

/**
 * Deterministically verify compiled MIDI metrics against a timeline cue's
 * wall-clock target duration and strict inter-track synchronization requirement.
 *
 * @param {Object|null} midiMetrics - Result of analyzeAbcMidi()
 * @param {Object} cueSpec
 * @param {number} cueSpec.targetDurationSec - Exact picture span duration (seconds)
 * @param {number} [cueSpec.toleranceSec=0.75] - Allowed |actual - target| drift (seconds)
 * @param {number} [cueSpec.minTrackAlignment=0.96] - Min trackAlignmentRatio (catches Pneuma drift)
 * @returns {{ passed: boolean, durationSeconds: number|null, targetDurationSec: number, durationDeltaSec: number|null, trackAlignmentRatio: number|null, issues: string[] }}
 */
export function verifyCueTiming(midiMetrics, cueSpec) {
  const targetDurationSec = Number(cueSpec?.targetDurationSec || 0);
  const toleranceSec = cueSpec?.toleranceSec ?? 0.75;
  const minTrackAlignment = cueSpec?.minTrackAlignment ?? 0.96;
  const issues = [];

  if (!midiMetrics || !midiMetrics.compiled) {
    issues.push(`MIDI failed to compile: ${midiMetrics?.error || 'unknown error'}`);
    return {
      passed: false,
      durationSeconds: null,
      targetDurationSec,
      durationDeltaSec: null,
      trackAlignmentRatio: null,
      issues,
    };
  }

  const durationSeconds = Number(midiMetrics.durationSeconds || 0);
  const durationDeltaSec = Number((durationSeconds - targetDurationSec).toFixed(3));
  const trackAlignmentRatio = Number(midiMetrics.trackAlignmentRatio ?? 1);

  if (midiMetrics.noteCount === 0) {
    issues.push('Compiled MIDI has 0 notes');
  }

  if (targetDurationSec > 0 && Math.abs(durationDeltaSec) > toleranceSec) {
    const dir = durationDeltaSec > 0 ? 'too long' : 'too short';
    issues.push(
      `Cue duration ${durationSeconds.toFixed(2)}s is ${Math.abs(durationDeltaSec).toFixed(2)}s ${dir} vs target ${targetDurationSec.toFixed(2)}s (±${toleranceSec}s allowed)`
    );
  }

  if (midiMetrics.activeTracks >= 2 && trackAlignmentRatio < minTrackAlignment) {
    issues.push(
      `Inter-track drift detected: trackAlignmentRatio=${(trackAlignmentRatio * 100).toFixed(1)}% (< ${(minTrackAlignment * 100).toFixed(0)}%). Remove cumulative %%ENSEMBLE voice >0 / %%PNEUMA humanize directives or mismatched bar counts.`
    );
  }

  return {
    passed: issues.length === 0,
    durationSeconds,
    targetDurationSec,
    durationDeltaSec,
    trackAlignmentRatio,
    issues,
  };
}
