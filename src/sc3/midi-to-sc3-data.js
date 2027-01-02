/**
 * abc2midi-llm Fork Compiler + Standard MIDI File (SMF) Extractor for SuperCollider.
 *
 * Uses the configured `abc2midi-llm` fork binary (`--abc2midi` / `MEDIOCRE_ABC2MIDI`) as the
 * single source of truth for compiling ABC notation to MIDI — preserving all `%%PNEUMA`,
 * `%%ENSEMBLE`, `%%BREATH`, `%%GRAVITY`, `%%ARTICULATE`, `%%DYNAMICS`, `%%SPECTRAL`,
 * `%%SPATIAL`, `%%TRANSFORM`, `%%SHADOW`, `%%GHOSTTRANCE`, and `%%MIDI` directives.
 *
 * Reads the compiled `.mid` binary directly into drift-free wall-clock event, CC, and pitchbend
 * TSV streams + JSON metadata for SuperCollider, cross-referencing ABC voice headers solely for
 * human-readable voice labels, vocal/lyric detection, and companion `.md` Section 6 extraction.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { execa } from 'execa';
import { getAbc2midiBinary } from '../utils/llm-client.js';

/**
 * Deterministic seeded PRNG (Mulberry32) for zero-drift per-onset micro-humanization.
 * @param {number} seed
 */
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Strip cumulative-delta-time-drifting `%%PNEUMA` and `%%ENSEMBLE` directives from ABC text before
 * calling `abc2midi-llm` (keeping `%%DYNAMICS`, `%%SPECTRAL`, `%%SPATIAL`, `%%MIDI`, etc. intact!)
 * while capturing each voice's scored timing intent for zero-cumulative-drift post-application.
 *
 * @param {string} abcText
 * @returns {{ sanitizedAbc: string, hasTimingDirectives: boolean, timingByVoiceId: Map<string, { offsetTicks: number, jitterTicks: number, driftAmt: number }> }}
 */
export function stripAndExtractTimingDirectives(abcText) {
  const lines = abcText.replace(/\r\n/g, '\n').split('\n');
  const timingByVoiceId = new Map();
  let curVid = '__global__';
  let hasTimingDirectives = false;
  const outLines = [];

  const getSpec = (vid) => {
    if (!timingByVoiceId.has(vid)) {
      timingByVoiceId.set(vid, {
        offsetTicks: 0,
        jitterTicks: 0,
        driftAmt: 0,
        heartbeatAmt: 0,
        rubatoWeights: null,
        freeAmt: 0,
      });
    }
    return timingByVoiceId.get(vid);
  };

  for (const rawLine of lines) {
    const s = rawLine.trim();
    const bvm = s.match(/^\[V:([^\s\]]+)/);
    if (bvm) {
      curVid = bvm[1];
      outLines.push(rawLine);
      continue;
    }
    const vm = s.match(/^V:([^\s]+)/i);
    if (vm) {
      curVid = vm[1];
      outLines.push(rawLine);
      continue;
    }

    const mEnsVoice = s.match(/^%%ENSEMBLE\s+(?:voice|offset)\s+(-?[0-9.]+)/i);
    if (mEnsVoice) {
      hasTimingDirectives = true;
      getSpec(curVid).offsetTicks = parseFloat(mEnsVoice[1]);
      continue;
    }
    const mEnsJit = s.match(/^%%ENSEMBLE\s+jitter\s+([0-9.]+)/i);
    if (mEnsJit) {
      hasTimingDirectives = true;
      getSpec(curVid).jitterTicks = parseFloat(mEnsJit[1]);
      continue;
    }
    const mPnHum = s.match(/^%%PNEUMA\s+humanize\s+([0-9.]+)/i);
    if (mPnHum) {
      hasTimingDirectives = true;
      getSpec(curVid).jitterTicks = parseFloat(mPnHum[1]);
      continue;
    }
    const mPnDrift = s.match(/^%%PNEUMA\s+drift\s+([0-9.]+)/i);
    if (mPnDrift) {
      hasTimingDirectives = true;
      getSpec(curVid).driftAmt = parseFloat(mPnDrift[1]);
      continue;
    }
    const mPnHeartbeat = s.match(/^%%PNEUMA\s+heartbeat\s+([0-9.]+)/i);
    if (mPnHeartbeat) {
      hasTimingDirectives = true;
      getSpec(curVid).heartbeatAmt = parseFloat(mPnHeartbeat[1]);
      continue;
    }
    const mPnRubato = s.match(/^%%PNEUMA\s+rubato\s+(.+)$/i);
    if (mPnRubato) {
      hasTimingDirectives = true;
      const weights = mPnRubato[1]
        .trim()
        .split(/\s+/)
        .map((w) => parseFloat(w))
        .filter((w) => Number.isFinite(w) && w > 0);
      if (weights.length >= 2) getSpec(curVid).rubatoWeights = weights;
      continue;
    }
    if (/^%%PNEUMA\s+free\b/i.test(s)) {
      hasTimingDirectives = true;
      const mFreeAmt = s.match(/^%%PNEUMA\s+free\s+([0-9.]+)/i);
      getSpec(curVid).freeAmt = mFreeAmt ? parseFloat(mFreeAmt[1]) : 0.06;
      continue;
    }
    if (/^%%(PNEUMA|ENSEMBLE)\b/i.test(s)) {
      hasTimingDirectives = true;
      continue;
    }
    outLines.push(rawLine);
  }

  return {
    sanitizedAbc: outLines.join('\n'),
    hasTimingDirectives,
    timingByVoiceId,
  };
}

/**
 * Fix `abc2midi` key-signature `%%MIDI drummap` misses: when an ABC tune uses a non-C key
 * signature (e.g. `K:Gm`, `K:Dm`, `K:Bb`, `K:Dmix`, `K:Flyd`), `abc2midi` applies key-signature
 * accidentals to percussion voices BEFORE looking up `%%MIDI drummap`, silently shifting kicks,
 * snares, and hats onto wrong GM percussion pitches. Injecting `K:C` inside percussion/channel-10
 * voices in the temporary compile-only ABC copy preserves exact `%%MIDI drummap` hits without
 * modifying the original `.abc` score.
 *
 * @param {string} abcText
 * @returns {{ text: string, modified: boolean }}
 */
export function normalizePercVoiceKeySigForAbc2Midi(abcText) {
  const src = String(abcText || '');
  if (!/^\s*%%MIDI\s+drummap\b/im.test(src)) {
    return { text: src, modified: false };
  }
  const lines = src.replace(/\r\n/g, '\n').split('\n');
  // Detect which voices are percussion / channel 10
  const percVoices = new Set();
  let scanVid = null;
  let hasNonNeutralKey = false;
  for (const raw of lines) {
    const s = raw.trim();
    const km = s.match(/^K:\s*([^\s%]+)/i);
    if (km && !/^(C|Cmaj|Am|Amin|none)$/i.test(km[1])) {
      hasNonNeutralKey = true;
    }
    const bvm = s.match(/^\[V:([^\s\]]+)(.*)\]/);
    const vm = !bvm ? s.match(/^V:([^\s]+)(.*)/i) : null;
    if (bvm || vm) {
      scanVid = (bvm || vm)[1];
      const rest = (bvm || vm)[2] || '';
      if (/clef\s*=\s*perc/i.test(rest)) percVoices.add(scanVid);
    } else if (scanVid && /^\s*%%MIDI\s+channel\s+10\b/i.test(s)) {
      percVoices.add(scanVid);
    }
  }
  if (!hasNonNeutralKey || percVoices.size === 0) {
    return { text: src, modified: false };
  }

  const out = [];
  let passedHeaderKey = false;
  let modified = false;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const s = raw.trim();
    if (/^K:/i.test(s)) passedHeaderKey = true;
    out.push(raw);
    if (!passedHeaderKey) continue;
    const bvm = s.match(/^\[V:([^\s\]]+)[^\]]*\]\s*$/);
    const vm = !bvm ? s.match(/^V:([^\s]+)/i) : null;
    const vid = bvm ? bvm[1] : vm ? vm[1] : null;
    if (vid && percVoices.has(vid)) {
      const nextTrim = (lines[i + 1] || '').trim();
      if (!/^K:\s*C\b/i.test(nextTrim)) {
        out.push('K:C');
        modified = true;
      }
    }
  }
  return { text: out.join('\n'), modified };
}

/**
 * Apply scored `%%PNEUMA` / `%%ENSEMBLE` micro-timing onto compiled SC3 events with ZERO cumulative drift:
 *   - `%%ENSEMBLE voice N` / `%%ENSEMBLE offset N`: constant per-voice pocket offset `(N / 480) * (60 / bpm)` seconds
 *   - `%%PNEUMA humanize N` / `%%ENSEMBLE jitter N`: seeded zero-mean chord-bucketed micro-jitter
 *   - `%%PNEUMA drift X`: bounded zero-mean organic breathing LFO (`±min(0.025, X * 2.5)` seconds)
 *   - `%%PNEUMA heartbeat X`: 8-beat sinusoidal breathing modulation (zero cumulative drift)
 *   - `%%PNEUMA rubato w1 w2 ...`: within-bar agogic push/pull keeping barlines locked
 *   - `%%PNEUMA free [amt]`: bounded seeded phrasing rubato without multi-voice desync
 *
 * @param {any} data
 * @param {Map<string, any>} timingByVoiceId
 * @param {number} [seed=42]
 */
export function applyZeroDriftMicroTiming(data, timingByVoiceId, seed = 42) {
  if (!timingByVoiceId || timingByVoiceId.size === 0 || !data?.events?.length) return;
  const globalSpec = timingByVoiceId.get('__global__') || {
    offsetTicks: 0,
    jitterTicks: 0,
    driftAmt: 0,
    heartbeatAmt: 0,
    rubatoWeights: null,
    freeAmt: 0,
  };
  const bpm = Number(data.baseBpm) > 0 ? Number(data.baseBpm) : 120.0;
  const beatSec = 60.0 / bpm;
  const secPerTick = beatSec / 480.0;
  const maxDur = Math.max(0.1, Number(data.durationSec) || 0);
  const barTimes = data.barTimes || [];

  const specByVi = new Map();
  const rngByVi = new Map();
  const bucketCacheByVi = new Map();

  for (const v of data.voices || []) {
    const sp = timingByVoiceId.get(v.abcV) || timingByVoiceId.get(v.id) || globalSpec;
    if (sp.offsetTicks || sp.jitterTicks || sp.driftAmt || sp.heartbeatAmt || sp.rubatoWeights?.length || sp.freeAmt) {
      specByVi.set(v.vi, sp);
      rngByVi.set(v.vi, mulberry32((Number(seed) || 42) * 1009 + v.vi * 37));
      bucketCacheByVi.set(v.vi, new Map());
    }
  }
  if (specByVi.size === 0) return;

  // Binary search bar for rubato within-bar displacement
  const findBar = (t) => {
    if (barTimes.length === 0) return null;
    let lo = 0;
    let hi = barTimes.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (barTimes[mid].t0 <= t) lo = mid;
      else hi = mid - 1;
    }
    return barTimes[lo];
  };

  for (const ev of data.events) {
    const sp = specByVi.get(ev.vi);
    if (!sp) continue;
    let dtSec = (sp.offsetTicks || 0) * secPerTick;
    if (sp.jitterTicks > 0 || sp.freeAmt > 0) {
      const bucket = Math.round(ev.t0 * 200); // 5ms chord bucket -> simultaneous notes move together
      const cache = bucketCacheByVi.get(ev.vi);
      let j = cache.get(bucket);
      if (j === undefined) {
        const randSym = rngByVi.get(ev.vi)() * 2.0 - 1.0;
        j = randSym * (sp.jitterTicks || 0) * secPerTick;
        if (sp.freeAmt > 0) {
          j += randSym * Math.min(0.08, sp.freeAmt * beatSec * 0.5);
        }
        cache.set(bucket, j);
      }
      dtSec += j;
    }
    if (sp.driftAmt > 0) {
      dtSec += Math.sin(ev.t0 * 0.35 + ev.vi) * Math.min(0.025, sp.driftAmt * 2.5);
    }
    if (sp.heartbeatAmt > 0) {
      // 8-quarter-note sinusoidal breathing cycle (bounded, zero cumulative drift)
      const phase = (2.0 * Math.PI * ev.t0) / (8.0 * beatSec);
      dtSec += Math.sin(phase) * Math.min(0.04, sp.heartbeatAmt * beatSec * 0.5);
    }
    if (sp.rubatoWeights && sp.rubatoWeights.length >= 2) {
      const bar = findBar(ev.t0);
      if (bar && bar.dur > 0.05) {
        const frac = Math.max(0, Math.min(0.9999, (ev.t0 - bar.t0) / bar.dur));
        const ws = sp.rubatoWeights;
        const sumW = ws.reduce((a, b) => a + b, 0) || 1;
        const pos = frac * ws.length;
        const idx = Math.floor(pos);
        const rem = pos - idx;
        let cum = 0;
        for (let k = 0; k < idx; k++) cum += ws[k];
        cum += rem * ws[idx];
        const warpedFrac = cum / sumW;
        dtSec += (warpedFrac - frac) * bar.dur;
      }
    }
    ev.t0 = Math.max(0.0, Math.min(maxDur, ev.t0 + dtSec));
  }
  data.events.sort((a, b) => a.vi - b.vi || a.t0 - b.t0 || a.midi - b.midi);
}

/**
 * Sanitize an arbitrary identifier into a valid SuperCollider symbol (lowercase alnum + underscore).
 * @param {string} rawId
 * @param {number} idx
 * @returns {string}
 */
export function sanitizeScSymbol(rawId, idx) {
  const cleaned = String(rawId || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!cleaned) return `v${idx + 1}`;
  if (/^[0-9]/.test(cleaned)) return `v_${cleaned}`;
  return cleaned;
}

/**
 * Check whether the configured `abc2midi` binary supports `abc2midi-llm` fork flags (`-seed` / `-fragmap`).
 * @param {string} [binPath]
 * @returns {Promise<{ binary: string, available: boolean, isFork: boolean, versionLine: string }>}
 */
export async function inspectAbc2midiBinary(binPath = getAbc2midiBinary()) {
  try {
    const res = await execa(binPath, ['-h'], { reject: false, timeout: 5000 });
    const text = `${res.stdout || ''}\n${res.stderr || ''}`;
    const firstLine = text.split('\n').map((l) => l.trim()).find(Boolean) || '';
    const isFork = /-seed\b/i.test(text) || /-fragmap\b/i.test(text);
    return { binary: binPath, available: true, isFork, versionLine: firstLine };
  } catch {
    return { binary: binPath, available: false, isFork: false, versionLine: '' };
  }
}

/**
 * Compile an ABC file to MIDI using the configured `abc2midi-llm` fork binary.
 * Reuses an existing up-to-date `.mid` if `reuseExisting` is true and newer than the `.abc`.
 *
 * @param {string} abcFilePath
 * @param {Object} [options]
 * @param {string} [options.midiPath] - Target MIDI output path (defaults to `<abc>.mid`)
 * @param {number} [options.seed] - Optional `-seed N` for reproducible `abc2midi-llm` Pneuma rendering
 * @param {boolean} [options.reuseExisting=false] - Reuse an existing `.mid` if present and up to date
 * @returns {Promise<{ midiPath: string, compiledBy: string, isFork: boolean, warnings: string[] }>}
 */
export async function compileAbcWithFork(abcFilePath, options = {}) {
  const abc2midiBin = getAbc2midiBinary();
  const midiPath = options.midiPath || abcFilePath.replace(/\.abc$/i, '.mid');
  const info = await inspectAbc2midiBinary(abc2midiBin);

  if (!info.available) {
    throw new Error(
      `abc2midi binary not found: "${abc2midiBin}". ` +
      `Build the abc2midi-llm fork (https://github.com/agrathwohl/abc2midi-llm) and pass ` +
      `--abc2midi /path/to/abc2midi-llm/abc2midi or set MEDIOCRE_ABC2MIDI.`
    );
  }

  if (options.reuseExisting && fs.existsSync(midiPath)) {
    const [abcStat, midStat] = await Promise.all([
      fs.promises.stat(abcFilePath),
      fs.promises.stat(midiPath),
    ]);
    if (midStat.size > 64 && midStat.mtimeMs >= abcStat.mtimeMs) {
      return { midiPath, compiledBy: abc2midiBin, isFork: info.isFork, warnings: [] };
    }
  }

  await fs.promises.mkdir(path.dirname(midiPath), { recursive: true });

  const args = [abcFilePath, '-o', midiPath, '-quiet'];
  if (info.isFork && options.seed !== undefined && options.seed !== null) {
    args.push('-seed', String(options.seed));
  }

  const res = await execa(abc2midiBin, args, { timeout: 60000, reject: false });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  const warnings = combined
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /warning|error/i.test(l));

  if (!fs.existsSync(midiPath)) {
    throw new Error(
      `${abc2midiBin} failed to produce MIDI for ${path.basename(abcFilePath)}: ${warnings.slice(0, 5).join(' | ') || combined.trim()}`
    );
  }

  const stat = await fs.promises.stat(midiPath);
  if (stat.size < 20) {
    throw new Error(`${abc2midiBin} produced an empty MIDI file (${stat.size} bytes) for ${path.basename(abcFilePath)}`);
  }

  return { midiPath, compiledBy: abc2midiBin, isFork: info.isFork, warnings };
}

/**
 * Lightweight header-only metadata scan of an ABC file (NO note parsing!).
 * Extracts title, declared voice IDs/names/clefs (in declaration order), segment headings,
 * and lyric lines (`w:` / `W:`) so compiled MIDI tracks get human-readable labels and vocal metadata.
 *
 * @param {string} abcText
 */
export function scanAbcHeaderMetadata(abcText) {
  let rawText = String(abcText || '');
  if (!rawText.includes('\n') && rawText.trim().endsWith('.abc') && fs.existsSync(rawText.trim())) {
    rawText = fs.readFileSync(rawText.trim(), 'utf8');
  }
  const lines = rawText.replace(/\r\n/g, '\n').split('\n');
  let title = '';
  const voices = [];
  const voiceById = new Map();
  const segments = [];
  const lyricLines = [];
  const performanceDirectives = [];
  const scoreComments = [];
  const forkDirectives = new Set();

  const registerVoice = (rawSpec) => {
    const s = rawSpec.trim();
    const idM = s.match(/^([^\s\]]+)/);
    if (!idM) return;
    const id = idM[1];
    const rest = s.slice(idM[0].length);
    const nameM = rest.match(/\b(?:name|nm)=["']([^"']+)["']/i) || rest.match(/\b(?:name|nm)=([^\s\]]+)/i);
    const snameM = rest.match(/\b(?:sname|snm)=["']([^"']+)["']/i);
    const clefM = rest.match(/\bclef=([^\s\]]+)/i);
    const name = nameM ? nameM[1] : snameM ? snameM[1] : '';
    const clef = clefM ? clefM[1].toLowerCase() : '';
    const isPerc = /perc|drum/i.test(clef) || /^(drums?|perc|kit|percussion)$/i.test(id);

    if (!voiceById.has(id)) {
      const entry = { id, name: name || id, clef, isPerc, hasLyrics: false };
      voiceById.set(id, entry);
      voices.push(entry);
    } else {
      const entry = voiceById.get(id);
      if (name && (!entry.name || entry.name === entry.id)) entry.name = name;
      if (clef && !entry.clef) entry.clef = clef;
      if (isPerc) entry.isPerc = true;
    }
    return voiceById.get(id);
  };

  // Count bars in a single ABC music line: supports explicit `|` barlines, multi-bar rests `Z8`,
  // and implicit one-bar-per-line notation (e.g. Mahler x Stott Mvt 1/3) where each line omits `|`.
  const countMusicLineBars = (musicLine) => {
    const stripped = musicLine
      .replace(/%.*$/, '')
      .replace(/"[^"]*"/g, '')
      .replace(/![^!]*!/g, '')
      .replace(/\[[A-Za-z]:[^\]]*\]/g, '')
      .trim();
    if (!stripped) return 0;

    // Explicit barlines (ignore a leading opening barline like `|:`)
    const norm = stripped
      .replace(/:\|:/g, '|')
      .replace(/\|\|/g, '|')
      .replace(/\|\]/g, '|')
      .replace(/\[\|/g, '|')
      .replace(/:\|/g, '|')
      .replace(/\|:/g, '|')
      .replace(/^\|+/, '');
    const pipeCount = (norm.match(/\|/g) || []).length;

    // Multi-bar rests `Z` or `Z16` (note uppercase Z only — lowercase z is beat rest)
    let multiRestBars = 0;
    let multiRestCount = 0;
    for (const m of stripped.matchAll(/\bZ(\d*)\b/g)) {
      multiRestBars += m[1] ? Math.max(1, parseInt(m[1], 10)) : 1;
      multiRestCount += 1;
    }

    if (multiRestBars > 0) {
      // If a line mixes `Z4 | C4 |`, subtract the 1 barline per Z already counted
      return multiRestBars + Math.max(0, pipeCount - multiRestCount);
    }
    if (pipeCount > 0) return pipeCount;

    // Implicit 1-bar-per-line notation (has notes/rests `[A-Ga-gzx]` but no `|`)
    if (/[A-Ga-gzx]/.test(stripped)) return 1;
    return 0;
  };

  // Extract non-chord quoted score performance instructions (e.g. `"^con sord."`, `"LPF 400Hz"`, `"tape lift"`)
  const chordSymbolRe = /^[A-G][#b]?(?:m|min|maj|dim|aug|sus|add)?[0-9]*(?:\/[A-G][#b]?)?$/;
  const extractQuotedDirectives = (line, voiceId, segIdx, approxBar, lineNum = 0) => {
    const noComment = line.replace(/%.*$/, '');
    for (const m of noComment.matchAll(/"([^"]+)"/g)) {
      const raw = m[1].trim();
      if (!raw) continue;
      const isExplicitAnno = /^[\^_<>@]/.test(raw);
      const cleaned = raw.replace(/^[\^_<>@]+/, '').trim();
      if (!cleaned) continue;
      if (!isExplicitAnno && chordSymbolRe.test(cleaned)) continue;
      const prefix = noComment.slice(0, m.index);
      const prefixBars = countMusicLineBars(prefix);
      const endsPipe = /\|\s*$/.test(prefix);
      const barOffset = prefixBars > 0 ? (endsPipe ? prefixBars : Math.max(0, prefixBars - 1)) : 0;
      performanceDirectives.push({
        kind: 'quoted',
        voiceId,
        segIdx,
        approxBar: approxBar + barOffset,
        text: cleaned,
        lineNum,
      });
    }
    // Also capture trailing inline `% ...` comment on a music line if meaningful
    const cm = line.match(/%(?!%)(.+)$/);
    if (cm) {
      const cText = cm[1].trim();
      if (cText.length >= 3 && !/^[-=_*~#\s]+$/.test(cText)) {
        scoreComments.push({
          kind: 'comment',
          voiceId,
          segIdx,
          approxBar,
          text: cText,
          lineNum,
        });
      }
    }
  };

  let curVoiceEntry = null;
  let segBarCounter = 0;
  let curSegIdx = 0;
  const barByVoice = new Map();

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const lineNum = lineIdx + 1;
    const rawLine = lines[lineIdx];
    const s = rawLine.trim();
    if (!s) continue;

    if (!title && s.startsWith('T:')) {
      title = s.slice(2).trim();
      continue;
    }
    if (s.startsWith('% SEGMENT') || /^%\s*(?:SECTION|PART|MOVEMENT|ACT)\s+\d+/i.test(s)) {
      const segNumM = s.match(/\d+/);
      const segNum = segNumM ? parseInt(segNumM[0], 10) : curSegIdx + 1;
      const existing = segments.find((sg) => sg.segIdx === segNum);
      if (existing) {
        curSegIdx = segNum;
      } else {
        curSegIdx = segNum;
        segments.push({ title: s.replace(/^%+\s*/, '').trim(), approxBarStart: segBarCounter + 1, segIdx: curSegIdx });
      }
      continue;
    }
    const forkM = s.match(/^%%(PNEUMA|ENSEMBLE|BREATH|GRAVITY|ARTICULATE|DYNAMICS|SPECTRAL|SPATIAL|GLISS|GROOVE|METER|TRANSFORM|SHADOW|GHOSTTRANCE)\b/i);
    if (forkM) {
      forkDirectives.add(forkM[1].toUpperCase());
      continue;
    }
    if (s.startsWith('%%')) {
      continue;
    }
    if (s.startsWith('%')) {
      const cText = s.replace(/^%+\s*/, '').trim();
      if (cText.length >= 3 && !/^[-=_*~#\s]+$/.test(cText)) {
        const vBar = curVoiceEntry ? (barByVoice.get(curVoiceEntry.id) || segBarCounter) + 1 : segBarCounter + 1;
        scoreComments.push({
          kind: 'comment',
          voiceId: curVoiceEntry?.id || null,
          segIdx: curSegIdx || 1,
          approxBar: vBar,
          text: cText,
          lineNum,
        });
      }
      continue;
    }
    const bvm = s.match(/^\[V:([^\]]+)\](.*)$/);
    if (bvm) {
      curVoiceEntry = registerVoice(bvm[1]);
      const trailing = bvm[2].trim();
      if (trailing && curVoiceEntry) {
        const vBar = (barByVoice.get(curVoiceEntry.id) || 0) + 1;
        extractQuotedDirectives(trailing, curVoiceEntry.id, curSegIdx || 1, vBar, lineNum);
        const bc = countMusicLineBars(trailing);
        if (bc > 0) {
          barByVoice.set(curVoiceEntry.id, (barByVoice.get(curVoiceEntry.id) || 0) + bc);
          if (voices.length > 0 && curVoiceEntry.id === voices[0].id) segBarCounter += bc;
        }
      }
      continue;
    }
    if (/^V:/i.test(s)) {
      curVoiceEntry = registerVoice(s.slice(2));
      continue;
    }
    if (/^[wW]:/.test(s)) {
      const text = s.slice(2).trim();
      if (text) {
        lyricLines.push({ voiceId: curVoiceEntry?.id || null, segIdx: curSegIdx || 1, approxBar: segBarCounter + 1, text });
        if (curVoiceEntry) curVoiceEntry.hasLyrics = true;
      }
      continue;
    }
    if (curVoiceEntry && !s.startsWith('%') && !/^[A-Za-z]:/.test(s)) {
      const vBar = (barByVoice.get(curVoiceEntry.id) || 0) + 1;
      extractQuotedDirectives(s, curVoiceEntry.id, curSegIdx || 1, vBar, lineNum);
      const barCount = countMusicLineBars(s);
      if (barCount > 0) {
        barByVoice.set(curVoiceEntry.id, (barByVoice.get(curVoiceEntry.id) || 0) + barCount);
        if (voices.length > 0 && curVoiceEntry.id === voices[0].id) {
          segBarCounter += barCount;
        }
      }
    }
  }

  return {
    title,
    voices,
    segments,
    lyricLines,
    performanceDirectives,
    scoreComments,
    forkDirectives: [...forkDirectives],
  };
}

/**
 * Parse a compiled Standard MIDI File (SMF) Buffer (produced by `abc2midi-llm`) into exact
 * wall-clock timed note events, CC streams, pitchbend streams, bar timeline, lyric meta-events,
 * and per-voice statistics.
 *
 * @param {Buffer|Uint8Array} data
 * @param {ReturnType<typeof scanAbcHeaderMetadata>} [abcMeta]
 * @param {string} [sourceName]
 */
export function parseCompiledMidiToSc3Data(data, abcMeta = null, sourceName = 'composition.abc') {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  if (buf.length < 14 || buf.toString('ascii', 0, 4) !== 'MThd') {
    throw new Error('Compiled MIDI is invalid (missing MThd header)');
  }

  const hdrLen = buf.readUInt32BE(4);
  const ntracks = buf.readUInt16BE(10);
  const division = buf.readUInt16BE(12);
  if (division & 0x8000) {
    throw new Error('SMPTE timecode MIDI division is not supported');
  }
  const ppqn = division || 480;

  let pos = 8 + hdrLen;
  const tempos = [[0, 500000]]; // [tick, us_per_quarter]
  const timeSigs = []; // [tick, num, den]
  const rawTracks = [];
  let midiTitle = '';
  // Seed per-channel RPN 0 Pitch Bend Sensitivity from Track 0 (default ±2.0 semitones)
  const track0BendRange = new Float64Array(16).fill(2.0);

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
    let trackName = '';
    const notes = []; // { startTick, endTick, ch, pitch, vel, onsetPbSemis }
    const ccs = []; // { tick, ch, cnum, val01 }
    const pbs = []; // { tick, ch, semis }
    const lyrics = []; // { tick, text }
    const programs = new Map(); // ch -> first program
    const channelHits = new Map(); // ch -> count
    /** @type {Map<string, Array<{ startTick: number, vel: number, onsetPbSemis: number }>>} */
    const active = new Map();
    // Per-channel RPN 0 Pitch Bend Sensitivity & active pitch-bend state (Job 8 exact microtonal pitch)
    const rpnMsb = new Int16Array(16).fill(127);
    const rpnLsb = new Int16Array(16).fill(127);
    const bendRangeSemis = Float64Array.from(track0BendRange);
    const bendRangeCents = new Float64Array(16).fill(0.0);
    const curPbSemis = new Float64Array(16).fill(0.0);

    while (pos < end) {
      tick += readVlq(end);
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
        } else if (mtype === 0x58 && mlen >= 2 && pos + 2 <= end) {
          const num = buf[pos];
          const den = Math.pow(2, buf[pos + 1]);
          if (num > 0 && den > 0) timeSigs.push([tick, num, den]);
        } else if (mtype === 0x03 && mlen > 0 && pos + mlen <= end) {
          const txt = buf.toString('utf8', pos, pos + mlen).trim();
          if (trk === 0 && !midiTitle) midiTitle = txt;
          if (!trackName) trackName = txt;
        } else if (mtype === 0x05 && mlen > 0 && pos + mlen <= end) {
          const txt = buf.toString('utf8', pos, pos + mlen).trim();
          if (txt) lyrics.push({ tick, text: txt });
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
          if (ev === 0xc0 && !programs.has(ch)) programs.set(ch, d1);
        } else if (ev === 0x80 || ev === 0x90 || ev === 0xa0 || ev === 0xb0 || ev === 0xe0) {
          if (pos + 1 >= end) break;
          const d1 = buf[pos++];
          const d2 = buf[pos++];
          if (ev === 0x90 && d2 > 0) {
            const key = `${ch}:${d1}`;
            if (!active.has(key)) active.set(key, []);
            const onsetPb = ch === 9 ? 0.0 : curPbSemis[ch];
            active.get(key).push({ startTick: tick, vel: d2, onsetPbSemis: onsetPb });
            channelHits.set(ch, (channelHits.get(ch) || 0) + 1);
          } else if (ev === 0x80 || (ev === 0x90 && d2 === 0)) {
            const key = `${ch}:${d1}`;
            const q = active.get(key);
            if (q && q.length > 0) {
              const st = q.shift();
              notes.push({
                startTick: st.startTick,
                endTick: Math.max(tick, st.startTick + 1),
                ch,
                pitch: d1,
                vel: st.vel,
                onsetPbSemis: st.onsetPbSemis,
              });
              if (q.length === 0) active.delete(key);
            }
          } else if (ev === 0xb0) {
            // Track RPN 0 (Pitch Bend Sensitivity: CC 101=0, CC 100=0, CC 6=semis, CC 38=cents)
            // Note: older abc2midi omitted CC 100=0 after CC 101=0, so default rpnLsb to 0 when CC 101=0 arrives
            if (d1 === 101) {
              rpnMsb[ch] = d2;
              if (d2 === 0 && rpnLsb[ch] === 127) rpnLsb[ch] = 0;
            } else if (d1 === 100) {
              rpnLsb[ch] = d2;
            } else if (rpnMsb[ch] === 0 && rpnLsb[ch] === 0) {
              if (d1 === 6) {
                bendRangeSemis[ch] = d2;
                if (trk === 0) track0BendRange[ch] = d2 + bendRangeCents[ch] / 100.0;
              } else if (d1 === 38) {
                bendRangeCents[ch] = d2;
                if (trk === 0) track0BendRange[ch] = bendRangeSemis[ch] + d2 / 100.0;
              }
            }
            ccs.push({ tick, ch, cnum: d1, val01: d2 / 127.0 });
          } else if (ev === 0xe0) {
            // Standard SMF 14-bit pitch bend scaled by exact per-channel RPN 0 bend sensitivity
            const val14 = (d2 << 7) | d1;
            const rangeSemis = Math.max(0.01, bendRangeSemis[ch] + bendRangeCents[ch] / 100.0);
            const semis = ((val14 - 8192) / 8192) * rangeSemis;
            curPbSemis[ch] = semis;
            pbs.push({ tick, ch, semis });
          }
        }
      }
    }

    // Close any unclosed notes at track end
    for (const [key, queue] of active.entries()) {
      const [ch, pitch] = key.split(':').map(Number);
      for (const st of queue) {
        notes.push({
          startTick: st.startTick,
          endTick: Math.max(tick, st.startTick + ppqn / 4),
          ch,
          pitch,
          vel: st.vel,
          onsetPbSemis: st.onsetPbSemis || 0.0,
        });
      }
    }

    rawTracks.push({
      trk,
      trackName,
      notes,
      ccs,
      pbs,
      lyrics,
      programs,
      channelHits,
      endTick: tick,
    });
    pos = end;
  }

  // Deduplicate & sort tempo map
  tempos.sort((a, b) => a[0] - b[0]);
  const dedupTempos = [];
  for (const [t, us] of tempos) {
    if (dedupTempos.length > 0 && dedupTempos[dedupTempos.length - 1][0] === t) {
      dedupTempos[dedupTempos.length - 1] = [t, us];
    } else {
      dedupTempos.push([t, us]);
    }
  }

  // Precompute cumulative seconds at each tempo breakpoint for O(log T) tick -> seconds conversion
  const tempoCumSec = [0.0];
  for (let i = 1; i < dedupTempos.length; i++) {
    const dtTicks = dedupTempos[i][0] - dedupTempos[i - 1][0];
    const prevUs = dedupTempos[i - 1][1];
    tempoCumSec.push(tempoCumSec[i - 1] + (dtTicks / ppqn) * (prevUs / 1e6));
  }

  const tickToSec = (targetTick) => {
    let lo = 0;
    let hi = dedupTempos.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (dedupTempos[mid][0] <= targetTick) lo = mid;
      else hi = mid - 1;
    }
    const [baseT, us] = dedupTempos[lo];
    return tempoCumSec[lo] + ((targetTick - baseT) / ppqn) * (us / 1e6);
  };

  // Identify playable musical tracks:
  // In Format 1 MIDI from abc2midi, track 0 is usually the tempo/meta conductor track (0 notes),
  // and tracks 1..N are one track per ABC voice. If Format 0 or track 0 holds notes, include it!
  let musicTracks = rawTracks.filter((t, idx) => idx > 0 && (t.notes.length > 0 || t.ccs.length > 0 || t.pbs.length > 0));
  if (musicTracks.length === 0) {
    musicTracks = rawTracks.filter((t) => t.notes.length > 0);
  }

  // Re-attach any channel-specific CCs that abc2midi placed in Track 0 onto the matching voice track
  const track0 = rawTracks[0];
  if (track0 && musicTracks.length > 0 && track0.notes.length === 0) {
    const chToTrack = new Map();
    for (const mt of musicTracks) {
      let bestCh = null;
      let bestCnt = -1;
      for (const [ch, cnt] of mt.channelHits.entries()) {
        if (cnt > bestCnt) {
          bestCnt = cnt;
          bestCh = ch;
        }
      }
      if (bestCh !== null && !chToTrack.has(bestCh)) chToTrack.set(bestCh, mt);
    }
    for (const cc of track0.ccs) {
      const target = chToTrack.get(cc.ch);
      if (target) target.ccs.push(cc);
    }
    for (const pb of track0.pbs) {
      const target = chToTrack.get(pb.ch);
      if (target) target.pbs.push(pb);
    }
  }

  // Compute true musical end tick across active note tracks
  let maxMusicTick = 0;
  for (const mt of musicTracks) {
    for (const n of mt.notes) {
      if (n.endTick > maxMusicTick) maxMusicTick = n.endTick;
    }
  }
  const durationSec = Number(tickToSec(maxMusicTick).toFixed(4));

  // Build exact bar timeline from MIDI time-signature & tempo meta-events (1-indexed bars)
  if (timeSigs.length === 0) timeSigs.push([0, 4, 4]);
  timeSigs.sort((a, b) => a[0] - b[0]);
  const barTimes = [];
  let curTick = 0;
  let tsIdx = 0;
  let barNum = 0;
  while (curTick < maxMusicTick + 1 && barNum < 10000) {
    while (tsIdx + 1 < timeSigs.length && timeSigs[tsIdx + 1][0] <= curTick) tsIdx++;
    const [, num, den] = timeSigs[tsIdx];
    const barTicks = Math.max(1, Math.round(ppqn * 4 * (num / den)));
    const nextTick = curTick + barTicks;
    const t0 = tickToSec(curTick);
    const t1 = tickToSec(nextTick);
    // Sample active tempo inside the first half of the bar so inline `[Q:]` changes emitted
    // 1..N ticks after the barline (e.g. abc2midi after `% SEGMENT`) tag THIS bar rather than the next!
    const sampleTick = curTick + Math.max(1, Math.floor(barTicks * 0.5));
    const bpmAtBar = Number((60e6 / (dedupTempos.findLast?.((x) => x[0] <= sampleTick)?.[1] ?? dedupTempos[0][1])).toFixed(3));
    barNum += 1;
    barTimes.push({
      bar: barNum,
      seg: 1,
      segBar: barNum,
      bpm: bpmAtBar,
      meter: `${num}/${den}`,
      t0: Number(t0.toFixed(4)),
      t1: Number(t1.toFixed(4)),
      dur: Number((t1 - t0).toFixed(4)),
    });
    curTick = nextTick;
  }

  // Assign segment numbers onto barTimes if ABC header had `% SEGMENT` headings
  const segMeta = [];
  if (abcMeta && abcMeta.segments.length > 0 && barTimes.length > 0) {
    for (let si = 0; si < abcMeta.segments.length; si++) {
      const cur = abcMeta.segments[si];
      const next = abcMeta.segments[si + 1];
      const bStart = Math.max(1, Math.min(barTimes.length, cur.approxBarStart));
      const bEnd = next
        ? Math.max(bStart, Math.min(barTimes.length, next.approxBarStart - 1))
        : barTimes.length;
      for (let b = bStart; b <= bEnd; b++) {
        barTimes[b - 1].seg = si + 1;
        barTimes[b - 1].segBar = b - bStart + 1;
      }
      segMeta.push({
        seg: si + 1,
        title: cur.title,
        barStart: bStart,
        barEnd: bEnd,
        bars: bEnd - bStart + 1,
        t0: barTimes[bStart - 1].t0,
        t1: barTimes[bEnd - 1].t1,
        bpm: barTimes[bStart - 1].bpm,
        meter: barTimes[bStart - 1].meter,
      });
    }
  } else if (barTimes.length > 0) {
    segMeta.push({
      seg: 1,
      title: 'Full Piece',
      barStart: 1,
      barEnd: barTimes.length,
      bars: barTimes.length,
      t0: barTimes[0].t0,
      t1: barTimes[barTimes.length - 1].t1,
      bpm: barTimes[0].bpm,
      meter: barTimes[0].meter,
    });
  }

  // Consolidate extra synthetic `%%MIDI drumon` channel-9 tracks when abc2midi emits more
  // channel-9 drum tracks than declared percussion/drum voices in the ABC header. Without this,
  // duplicate `%%MIDI drumon` blocks create extra tracks that steal melodic voice identities.
  const getPrimaryCh = (mt) => {
    let bestCh = 0;
    let bestCnt = -1;
    for (const [ch, cnt] of mt.channelHits.entries()) {
      if (cnt > bestCnt) {
        bestCnt = cnt;
        bestCh = ch;
      }
    }
    return bestCh;
  };
  if (abcMeta?.voices?.length) {
    const ch9Tracks = musicTracks.filter((mt) => getPrimaryCh(mt) === 9);
    if (ch9Tracks.length > 1 && musicTracks.length > abcMeta.voices.length) {
      const primaryDrum = {
        ...ch9Tracks[0],
        notes: ch9Tracks.flatMap((t) => t.notes),
        ccs: ch9Tracks.flatMap((t) => t.ccs),
        pbs: ch9Tracks.flatMap((t) => t.pbs),
        lyrics: ch9Tracks.flatMap((t) => t.lyrics),
        channelHits: new Map([[9, ch9Tracks.reduce((a, t) => a + (t.channelHits.get(9) || 0), 0)]]),
      };
      const mergedSet = new Set(ch9Tracks.slice(1));
      musicTracks = musicTracks
        .filter((mt) => !mergedSet.has(mt))
        .map((mt) => (mt === ch9Tracks[0] ? primaryDrum : mt));
    }
  }

  // Convert each musical MIDI track into a voice with exact wall-clock events, CCs, pitchbends
  const allEvents = [];
  const allCcs = [];
  const allPbs = [];
  const voiceStats = [];
  const usedSyms = new Set();
  /** @type {Array<[number, number]>} */
  const globalNoteIntervals = [];

  // Pre-split ABC declared voices when `!hasExactTrackAlignment` so a channel-9 drum track NEVER
  // steals a melodic voice identity (like Cello, Strings, or Vocals).
  const abcAllVoices = abcMeta?.voices || [];
  const ch9TrackCount = musicTracks.filter((mt) => getPrimaryCh(mt) === 9).length;
  const nonDrumTrackCount = musicTracks.length - ch9TrackCount;
  const abcDrumPool = abcAllVoices.filter((v) => v.isPerc);
  const reservedDrumSet = new Set(
    nonDrumTrackCount <= abcAllVoices.length - abcDrumPool.length
      ? abcDrumPool
      : abcDrumPool.slice(0, Math.max(0, abcAllVoices.length - nonDrumTrackCount))
  );
  const abcNonDrumVoices = abcAllVoices.filter((v) => !reservedDrumSet.has(v));
  const abcDrumVoices = abcAllVoices.filter((v) => reservedDrumSet.has(v));
  let nonDrumCursor = 0;
  let drumCursor = 0;

  musicTracks.forEach((mt, vi) => {
    // Primary MIDI channel for this track
    const primaryCh = getPrimaryCh(mt);
    const isDrum = primaryCh === 9;
    const program = isDrum ? null : (mt.programs.get(primaryCh) ?? [...mt.programs.values()][0] ?? null);

    // Match against ABC declared voice headers using RAW SMF track index (mt.trk - 1) when track count
    // matches 1 + declared voices so tacit/empty tracks NEVER scramble downstream voice identities!
    const hasExactTrackAlignment = Boolean(
      abcMeta?.voices?.length && rawTracks.length === 1 + abcMeta.voices.length && mt.trk > 0
    );
    const canonVoiceIdx = hasExactTrackAlignment ? mt.trk - 1 : vi;
    let abcVoice = null;
    if (hasExactTrackAlignment) {
      abcVoice = abcMeta.voices[mt.trk - 1] || null;
    } else if (abcMeta?.voices?.length) {
      if (isDrum) {
        abcVoice = abcDrumVoices[drumCursor++] || null;
      } else {
        abcVoice = abcNonDrumVoices[nonDrumCursor++] || null;
      }
    }
    const abcV = abcVoice?.id || (isDrum ? 'drums' : String(canonVoiceIdx + 1));
    const displayName =
      abcVoice?.name && abcVoice.name !== abcVoice.id
        ? abcVoice.name
        : mt.trackName && mt.trackName !== midiTitle
          ? mt.trackName
          : isDrum
            ? 'Drums'
            : `Voice ${vi + 1}`;

    let symBase = /^[0-9]+$/.test(abcV) && displayName
      ? sanitizeScSymbol(displayName.split(/[(\/,]/)[0].trim().slice(0, 18), vi)
      : sanitizeScSymbol(abcV, vi);
    if (isDrum && /^v_\d+$/.test(symBase)) symBase = 'drums';
    let sym = symBase;
    let suffix = 2;
    while (usedSyms.has(sym)) sym = `${symBase}_${suffix++}`;
    usedSyms.add(sym);

    // Sort notes by startTick, group simultaneous chord hits (within 10 ticks) to compute chord size csz
    const sortedNotes = [...mt.notes].sort((a, b) => a.startTick - b.startTick || a.pitch - b.pitch);
    const chordCounts = new Map();
    for (const n of sortedNotes) {
      const bucket = Math.round(n.startTick / 10);
      chordCounts.set(bucket, (chordCounts.get(bucket) || 0) + 1);
    }

    const vEvents = [];
    let microtonalNoteCount = 0;
    for (const n of sortedNotes) {
      const t0 = tickToSec(n.startTick);
      const t1 = tickToSec(n.endTick);
      const dur = Math.max(0.025, t1 - t0);
      const vel01 = Math.max(0.08, Math.min(1.0, n.vel / 127.0));
      const csz = Math.max(1, chordCounts.get(Math.round(n.startTick / 10)) || 1);
      const isStac = dur < 0.11 ? 1 : 0;
      const isAcc = n.vel >= 112 ? 2 : n.vel >= 98 ? 1 : 0;
      const onsetPb = isDrum ? 0.0 : (n.onsetPbSemis || 0.0);
      if (Math.abs(onsetPb) > 0.0005) microtonalNoteCount += 1;
      const exactMidi = Number((n.pitch + onsetPb).toFixed(4));

      vEvents.push({
        vi,
        t0,
        dur,
        midi: exactMidi,
        vel: vel01,
        stac: isStac,
        acc: isAcc,
        csz,
      });
      globalNoteIntervals.push([t0, t1]);
    }

    const vCcs = mt.ccs
      .map((c) => ({ vi, t0: tickToSec(c.tick), cnum: c.cnum, val: c.val01 }))
      .sort((a, b) => a.t0 - b.t0 || a.cnum - b.cnum);

    // Emit ONLY mid-note pitch-bend deltas onto the shared voice pbBus (for glides, vibrato, and
    // bends inside tied/sustained notes), relative to the sustaining note's onsetPbSemis, and reset
    // pbBus to 0.0 at note end. Onset microtonal tunings are already baked per-note into `ev.midi`
    // so polyphonic chords with independent ratios never clobber one another or double-bend!
    const vPbs = [];
    if (!isDrum && mt.pbs.length > 0 && sortedNotes.length > 0) {
      const notesByCh = new Map();
      for (const n of sortedNotes) {
        if (!notesByCh.has(n.ch)) notesByCh.set(n.ch, []);
        notesByCh.get(n.ch).push(n);
      }
      const sortedPbs = [...mt.pbs].sort((a, b) => a.tick - b.tick);
      const pendingResets = new Set();
      for (const p of sortedPbs) {
        const chNotes = notesByCh.get(p.ch);
        if (!chNotes || chNotes.length === 0) continue;
        // Find a sustaining note on this channel strictly enclosing p.tick (startTick < p.tick < endTick)
        let sust = null;
        for (let k = chNotes.length - 1; k >= 0; k--) {
          const n = chNotes[k];
          if (n.startTick < p.tick && p.tick < n.endTick) {
            sust = n;
            break;
          }
          if (n.startTick < p.tick && n.endTick <= p.tick) break;
        }
        if (sust) {
          const relSemis = Number((p.semis - (sust.onsetPbSemis || 0.0)).toFixed(4));
          vPbs.push({ vi, t0: tickToSec(p.tick), semis: relSemis });
          pendingResets.add(sust.endTick);
        }
      }
      for (const endTick of pendingResets) {
        vPbs.push({ vi, t0: tickToSec(endTick), semis: 0.0 });
      }
      vPbs.sort((a, b) => a.t0 - b.t0);
    }

    allEvents.push(...vEvents);
    allCcs.push(...vCcs);
    allPbs.push(...vPbs);

    const midis = vEvents.map((e) => e.midi);
    const avgMidi = midis.length > 0 ? midis.reduce((a, b) => a + b, 0) / midis.length : 60;
    const drumNotes = isDrum ? [...new Set(midis.map((m) => Math.round(m)))].sort((a, b) => a - b) : [];

    const maxEndSec = vEvents.length > 0 ? Number(Math.max(...vEvents.map((e) => e.t0 + e.dur)).toFixed(4)) : 0;

    voiceStats.push({
      vi,
      smfTrack: mt.trk,
      canonVoiceIdx,
      id: sym,
      abcV,
      name: displayName,
      clef: abcVoice?.clef || (isDrum ? 'perc' : ''),
      program,
      channel: primaryCh + 1, // 1-indexed GM channel
      isDrum,
      hasLyrics: Boolean(abcVoice?.hasLyrics || mt.lyrics.length > 0),
      lyricCount: mt.lyrics.length,
      events: vEvents.length,
      ccs: vCcs.length,
      pbs: vPbs.length,
      rawPbCount: mt.pbs.length,
      microtonalNotes: microtonalNoteCount,
      minMidi: midis.length > 0 ? Math.min(...midis) : 0,
      maxMidi: midis.length > 0 ? Math.max(...midis) : 0,
      avgMidi: Number(avgMidi.toFixed(1)),
      maxEndSec,
      stac: vEvents.reduce((acc, e) => acc + e.stac, 0),
      drumNotes,
    });
  });

  // Detect full-ensemble silence gaps >= 0.40s directly from compiled MIDI note intervals
  const hardGates = [];
  if (globalNoteIntervals.length > 0) {
    globalNoteIntervals.sort((a, b) => a[0] - b[0]);
    const merged = [[globalNoteIntervals[0][0], globalNoteIntervals[0][1]]];
    for (let i = 1; i < globalNoteIntervals.length; i++) {
      const [s0, s1] = globalNoteIntervals[i];
      if (s0 <= merged[merged.length - 1][1] + 0.01) {
        merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], s1);
      } else {
        merged.push([s0, s1]);
      }
    }
    for (let i = 0; i < merged.length - 1; i++) {
      const gapStart = merged[i][1];
      const gapEnd = merged[i + 1][0];
      if (gapEnd - gapStart >= 0.4) {
        const barMatch = barTimes.find((bt) => bt.t0 <= gapStart && bt.t1 >= gapStart);
        hardGates.push({
          bar: barMatch?.bar ?? 1,
          seg: barMatch?.seg ?? 1,
          t0: Number(gapStart.toFixed(4)),
          t1: Number(gapEnd.toFixed(4)),
          dur: Number((gapEnd - gapStart).toFixed(4)),
        });
      }
    }
  }

  // Detect whether this piece contains lyrical/spoken vocals (for ElevenLabs vs studio samples guidance)
  const vocalVoices = voiceStats.filter(
    (v) => v.hasLyrics || /\b(vocal|vox|singer|mc\b|rap|patois|toast|choir|chorus|soprano|alto\s*voice|tenor\s*voice|spoken|narrat)/i.test(`${v.id} ${v.name}`)
  );
  const hasLyrics = Boolean((abcMeta?.lyricLines?.length || 0) > 0 || voiceStats.some((v) => v.lyricCount > 0));

  // Build clean per-segment vocalSections[] and bar-locked vocalPhraseEvents[] for unified ElevenLabs routing
  const cleanAbcLyricBar = (raw) =>
    String(raw || '')
      .replace(/[~_]+/g, ' ')
      .replace(/\s*-\s*/g, '')
      .replace(/\*/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

  const vocalSections = [];
  const vocalPhraseEvents = [];
  if (hasLyrics) {
    const lyricalVoices = voiceStats.filter((v) => v.hasLyrics);
    const primaryVox = lyricalVoices[0] || vocalVoices[0] || voiceStats[0];
    const primaryVi = primaryVox ? primaryVox.vi : 0;

    // Group raw w: lines by (segIdx, voiceId) so multi-character casts (e.g. Shaman / Survivor / Clerk) stay cleanly separated!
    const bySegVoice = new Map();
    for (const ll of abcMeta?.lyricLines || []) {
      const sKey = ll.segIdx || 1;
      const vKey = ll.voiceId || primaryVox?.abcV || '1';
      const mapKey = `${sKey}::${vKey}`;
      if (!bySegVoice.has(mapKey)) bySegVoice.set(mapKey, { segIdx: sKey, voiceId: vKey, lines: [] });
      bySegVoice.get(mapKey).lines.push(ll);
    }

    const effectiveSegs =
      segMeta.length > 0
        ? segMeta.filter((s) => !/section\s*6|audio\s*processing/i.test(s.title || ''))
        : [{ seg: 1, title: 'Main', barStart: 1, barEnd: Math.max(1, barTimes.length), t0: 0, t1: durationSec, bpm: Number((60e6 / dedupTempos[0][1]).toFixed(1)), meter: `${timeSigs[0][1]}/${timeSigs[0][2]}` }];

    for (const seg of effectiveSegs) {
      const segGroups = [...bySegVoice.values()].filter(
        (g) => g.segIdx === seg.seg || (effectiveSegs.length === 1 && g.segIdx >= 1)
      );
      if (segGroups.length === 0) continue;

      for (const grp of segGroups) {
        const vMatch = voiceStats.find((v) => v.abcV === grp.voiceId || v.id === grp.voiceId) || primaryVox;
        const vi = vMatch ? vMatch.vi : primaryVi;

        // Find exact active note span of THIS specific vocal voice inside [seg.t0, seg.t1]
        const segEvs = allEvents.filter((e) => e.vi === vi && e.t0 >= seg.t0 - 0.05 && e.t0 < seg.t1 - 0.05);
        const activeT0 = segEvs.length > 0 ? segEvs[0].t0 : seg.t0;
        const activeT1 = segEvs.length > 0 ? Math.max(...segEvs.map((e) => e.t0 + e.dur)) : seg.t1;
        const clampedT1 = Math.min(durationSec, Math.max(activeT0 + 1.0, activeT1));

        // Reconstruct singable lines and bar-locked phrase events for THIS voice
        const barTexts = [];
        for (const ll of grp.lines) {
          const parts = ll.text.split('|');
          for (const pt of parts) {
            const cleaned = cleanAbcLyricBar(pt);
            if (cleaned) barTexts.push(cleaned);
          }
        }
        if (barTexts.length === 0) continue;

        const lines = [];
        for (let i = 0; i < barTexts.length; i += 2) {
          lines.push(barTexts.slice(i, i + 2).join(', '));
        }

        vocalSections.push({
          seg: seg.seg,
          vi,
          voiceId: vMatch?.id || grp.voiceId,
          voiceName: vMatch?.name || 'Vocals',
          title: seg.title || `Segment ${seg.seg}`,
          barStart: seg.barStart,
          barEnd: seg.barEnd,
          t0: seg.t0,
          t1: seg.t1,
          activeT0: Number(activeT0.toFixed(4)),
          activeT1: Number(clampedT1.toFixed(4)),
          durSec: Number((clampedT1 - activeT0).toFixed(4)),
          bpm: seg.bpm || Number((60e6 / dedupTempos[0][1]).toFixed(1)),
          meter: seg.meter || `${timeSigs[0][1]}/${timeSigs[0][2]}`,
          lines,
        });

        const stepSec = (clampedT1 - activeT0) / Math.max(barTexts.length, 1);
        barTexts.forEach((txt, idx) => {
          const letters = txt.replace(/[^A-Za-z]/g, '');
          const isAllCaps = letters.length >= 3 && letters === letters.toUpperCase();
          vocalPhraseEvents.push({
            seg: seg.seg,
            bar: seg.barStart + idx,
            t0: Number((activeT0 + idx * stepSec).toFixed(4)),
            durSec: Number(Math.max(0.6, stepSec).toFixed(3)),
            vi,
            voiceName: vMatch?.name || 'Vocals',
            text: txt,
            isAllCaps,
            isSpokenHint: /\b(mc|narrat|spoken|hobo|kiosk|radio|pa|mob|crowd|whisper|clerk|survivor|shaman|official|judge|witness)\b/i.test(vMatch?.name || ''),
          });
        });
      }
    }
  }

  const numVoices = voiceStats.length;
  const numChannels = 2 + numVoices + 2; // SC 0..1 master stereo, 2..(N+1) discrete stems, (N+2)..(N+3) global FX return

  const activeEnds = voiceStats.filter((v) => v.events > 0 && v.maxEndSec > 0).map((v) => v.maxEndSec);
  const trackEndSpreadSec =
    activeEnds.length > 1 ? Number((Math.max(...activeEnds) - Math.min(...activeEnds)).toFixed(4)) : 0;

  return {
    title: abcMeta?.title || midiTitle || path.basename(sourceName, '.abc'),
    abcSource: path.basename(sourceName),
    ppqn,
    baseMeter: `${timeSigs[0][1]}/${timeSigs[0][2]}`,
    baseBpm: barTimes[0]?.bpm ?? Number((60e6 / dedupTempos[0][1]).toFixed(3)),
    tempoChanges: Math.max(0, dedupTempos.length - 1),
    forkDirectives: abcMeta?.forkDirectives || [],
    totalBars: barTimes.length,
    durationSec,
    trackEndSpreadSec,
    captureSec: Math.ceil(durationSec + 10.0),
    numVoices,
    numChannels,
    totalEvents: allEvents.length,
    totalCcs: allCcs.length,
    totalPbs: allPbs.length,
    vocals: {
      hasVocalVoices: vocalVoices.length > 0,
      hasLyrics,
      lyricLineCount: abcMeta?.lyricLines?.length || 0,
      vocalVoiceIds: vocalVoices.map((v) => v.id),
      vocalSections,
      vocalPhraseEvents,
      recommendedEngine: hasLyrics
        ? 'elevenlabs_or_studio_samples'
        : vocalVoices.length > 0
          ? 'studio_samples_or_sc3_synthesis'
          : 'none',
    },
    foleyHints: [],
    performanceDirectives: (abcMeta?.performanceDirectives || []).map((pd) => {
      const bar = barTimes[Math.max(0, Math.min(barTimes.length - 1, (pd.approxBar || 1) - 1))];
      const vMatch = pd.voiceId ? voiceStats.find((v) => v.abcV === pd.voiceId || v.id === pd.voiceId) : null;
      return {
        ...pd,
        vi: vMatch ? vMatch.vi : -1,
        segBar: bar ? bar.segBar : 1,
        t0: bar ? bar.t0 : 0,
        t1: bar ? bar.t1 : 0,
      };
    }),
    scoreComments: (abcMeta?.scoreComments || []).map((sc) => {
      const bar = barTimes[Math.max(0, Math.min(barTimes.length - 1, (sc.approxBar || 1) - 1))];
      const vMatch = sc.voiceId ? voiceStats.find((v) => v.abcV === sc.voiceId || v.id === sc.voiceId) : null;
      return {
        ...sc,
        vi: vMatch ? vMatch.vi : -1,
        segBar: bar ? bar.segBar : 1,
        t0: bar ? bar.t0 : 0,
        t1: bar ? bar.t1 : 0,
      };
    }),
    allDirectives: [...(abcMeta?.performanceDirectives || []), ...(abcMeta?.scoreComments || [])]
      .map((d) => {
        const bar = barTimes[Math.max(0, Math.min(barTimes.length - 1, (d.approxBar || 1) - 1))];
        const vMatch = d.voiceId ? voiceStats.find((v) => v.abcV === d.voiceId || v.id === d.voiceId) : null;
        return {
          ...d,
          vi: vMatch ? vMatch.vi : -1,
          voiceName: vMatch ? vMatch.name : d.voiceId || 'global',
          segBar: bar ? bar.segBar : 1,
          t0: bar ? bar.t0 : 0,
          t1: bar ? bar.t1 : 0,
        };
      })
      .sort((a, b) => a.approxBar - b.approxBar || (a.lineNum || 0) - (b.lineNum || 0)),
    voices: voiceStats,
    segments: segMeta,
    hardGates,
    barTimes,
    events: allEvents,
    ccs: allCcs,
    pbs: allPbs,
  };
}

/**
 * End-to-end helper: compile an `.abc` file with `abc2midi-llm` and parse its compiled `.mid`
 * into complete SC3 data.
 *
 * @param {string} abcFilePath
 * @param {Object} [options]
 * @param {string} [options.midiPath]
 * @param {number} [options.seed]
 * @param {boolean} [options.reuseExisting=false]
 */
export async function buildSc3DataFromAbcViaFork(abcFilePath, options = {}) {
  const abcText = await fs.promises.readFile(abcFilePath, 'utf-8');
  const abcMeta = scanAbcHeaderMetadata(abcText);
  const useZeroDrift = options.zeroDriftTiming !== false;
  const extracted = useZeroDrift ? stripAndExtractTimingDirectives(abcText) : null;
  const baseForCompile = extracted?.hasTimingDirectives ? extracted.sanitizedAbc : abcText;
  const percKeyNorm = normalizePercVoiceKeySigForAbc2Midi(baseForCompile);

  let compileTarget = abcFilePath;
  let tmpAbcPath = null;
  let compileOpts = options;
  if (extracted?.hasTimingDirectives || percKeyNorm.modified) {
    tmpAbcPath = path.join(os.tmpdir(), `mediocre_sc3_nodrift_${process.pid}_${Date.now()}.abc`);
    await fs.promises.writeFile(tmpAbcPath, percKeyNorm.text, 'utf-8');
    compileTarget = tmpAbcPath;
    compileOpts = {
      ...options,
      midiPath: options.midiPath || abcFilePath.replace(/\.abc$/i, '.mid'),
      reuseExisting: false,
    };
  }

  let compiled;
  try {
    compiled = await compileAbcWithFork(compileTarget, compileOpts);
  } finally {
    if (tmpAbcPath) {
      await fs.promises.unlink(tmpAbcPath).catch(() => {});
    }
  }

  const midiBuf = await fs.promises.readFile(compiled.midiPath);
  const data = parseCompiledMidiToSc3Data(midiBuf, abcMeta, abcFilePath);
  if (extracted?.hasTimingDirectives) {
    applyZeroDriftMicroTiming(data, extracted.timingByVoiceId, options.seed ?? 42);
  }
  return {
    ...data,
    midiPath: compiled.midiPath,
    compiledBy: compiled.compiledBy,
    usedFork: compiled.isFork,
    zeroDriftTimingApplied: Boolean(extracted?.hasTimingDirectives),
    compilerWarnings: compiled.warnings,
  };
}

/**
 * Locate companion .md and _description.json files for an ABC file (stripping _1/_2/-enhanced/-modified-final).
 * Never throws if missing.
 * @param {string} abcFilePath
 */
export async function findCompanionContext(abcFilePath) {
  const dir = path.dirname(abcFilePath);
  const rawBase = path.basename(abcFilePath, '.abc');
  const candidates = new Set([rawBase]);

  const noVer = rawBase.replace(/_[0-9]+$/, '');
  candidates.add(noVer);
  candidates.add(noVer.replace(/-enhanced$/, ''));
  candidates.add(noVer.replace(/-modified-final-(\d+)$/, '-modified-$1'));

  let mdPath = null;
  let jsonPath = null;

  for (const base of candidates) {
    if (!mdPath) {
      const p = path.join(dir, `${base}.md`);
      if (fs.existsSync(p)) mdPath = p;
    }
    if (!jsonPath) {
      const p = path.join(dir, `${base}_description.json`);
      if (fs.existsSync(p)) jsonPath = p;
    }
  }

  let mdContent = '';
  let metadata = {};

  if (jsonPath) {
    try {
      metadata = JSON.parse(await fs.promises.readFile(jsonPath, 'utf-8'));
    } catch {
      metadata = {};
    }
  }
  if (mdPath) {
    try {
      mdContent = await fs.promises.readFile(mdPath, 'utf-8');
    } catch {
      mdContent = '';
    }
  }

  const section6Text = extractSection6Text(mdContent || metadata.analysis || '');

  let genre = metadata.genre || '';
  let classicalGenre = metadata.classicalGenre || '';
  let modernGenre = metadata.modernGenre || '';
  if (!genre && /_x_/i.test(rawBase)) {
    genre = rawBase.split('-score')[0].split('-modified')[0];
  }
  if (genre && (!classicalGenre || !modernGenre) && genre.includes('_x_')) {
    const parts = genre.split('_x_');
    classicalGenre = classicalGenre || parts[0].replace(/_/g, ' ');
    modernGenre = modernGenre || parts[1].replace(/_/g, ' ');
  }

  return {
    mdPath,
    jsonPath,
    metadata,
    genre: genre || 'Hybrid_Composition',
    classicalGenre: classicalGenre || 'Classical',
    modernGenre: modernGenre || 'Contemporary',
    style: metadata.style || '',
    section6Text,
  };
}

/**
 * Extract Section 6 (Audio Processing / Mixing / Production Suggestions) from companion Markdown or analysis text.
 * Scoped strictly to THIS piece's own document.
 * @param {string} text
 * @returns {string}
 */
export function extractSection6Text(text) {
  if (!text) return '';
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let startIdx = -1;
  let headingLevel = 0;

  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i].trim();
    const hm = ln.match(/^(#{1,6})\s*(.*)$/);
    if (hm) {
      const heading = hm[2];
      if (
        /^(?:6\.|section\s*6\b)/i.test(heading) ||
        /\b(?:audio\s+processing|mixing\s+suggestions?|production\s+(?:notes|suggestions)|mix\s+(?:notes|instructions))\b/i.test(heading)
      ) {
        startIdx = i;
        headingLevel = hm[1].length;
        break;
      }
    } else if (/^\*{2}(?:6\.|section\s*6|audio\s+processing)/i.test(ln)) {
      startIdx = i;
      headingLevel = 2;
      break;
    }
  }

  if (startIdx === -1) return '';

  const collected = [lines[startIdx]];
  for (let i = startIdx + 1; i < lines.length; i++) {
    const ln = lines[i];
    const hm = ln.trim().match(/^(#{1,6})\s+/);
    if (hm && hm[1].length <= headingLevel) break;
    if (/^\*{2}(?:7\.|section\s*7)\b/i.test(ln.trim())) break;
    collected.push(ln);
  }
  return collected.join('\n').trim();
}

/**
 * Write compiled SC3 event TSV, CC TSV, PB TSV, and meta JSON to disk.
 * @param {any} data
 * @param {string} outDir
 * @param {string} stem
 */
export async function writeSc3DataFiles(data, outDir, stem) {
  await fs.promises.mkdir(outDir, { recursive: true });
  const evPath = path.join(outDir, `${stem}_sc3_events.tsv`);
  const ccPath = path.join(outDir, `${stem}_sc3_cc.tsv`);
  const pbPath = path.join(outDir, `${stem}_sc3_pb.tsv`);
  const metaPath = path.join(outDir, `${stem}_sc3_meta.json`);

  const evLines = data.events.map(
    (e) =>
      `${e.vi}\t${e.t0.toFixed(5)}\t${e.dur.toFixed(5)}\t${e.midi.toFixed(4)}\t${e.vel.toFixed(4)}\t${e.stac}\t${e.acc}\t${e.csz}`
  );
  await fs.promises.writeFile(evPath, evLines.join('\n') + (evLines.length ? '\n' : ''), 'utf-8');

  const ccLines = data.ccs.map(
    (c) => `${c.vi}\t${c.t0.toFixed(5)}\t${c.cnum}\t${c.val.toFixed(5)}`
  );
  await fs.promises.writeFile(ccPath, ccLines.join('\n') + (ccLines.length ? '\n' : ''), 'utf-8');

  const pbLines = data.pbs.map(
    (p) => `${p.vi}\t${p.t0.toFixed(5)}\t${p.semis.toFixed(4)}`
  );
  await fs.promises.writeFile(pbPath, pbLines.join('\n') + (pbLines.length ? '\n' : ''), 'utf-8');

  const { events: _ev, ccs: _cc, pbs: _pb, ...metaOnly } = data;
  await fs.promises.writeFile(metaPath, JSON.stringify(metaOnly, null, 2), 'utf-8');

  return { evPath, ccPath, pbPath, metaPath };
}
