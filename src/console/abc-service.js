/**
 * MEDIOCRE Studio — Deterministic ABC ScoreModel, Safe abcjs Slicer,
 * Surgical Bar Editor, Visual Musical Diff, and MusicXML/MIDI Exporter.
 *
 * Uses a deterministic quote/comment-aware bar scanner (matching src/agents/workers/abc-edit-tools.js)
 * so custom abc2midi-llm directives (%%PNEUMA, %%ENSEMBLE, %%TRANSFORM, %%MIDI) never crash abcjs
 * while staying pinned to their exact (voiceId, barNum) coordinates.
 */

import fs from 'fs';
import path from 'path';
import { execa } from 'execa';
import { validateAbcNotation } from '../utils/validation.js';
import { getAbc2midiBinary } from '../utils/llm-client.js';

const STRIP_FOR_ABCJS_RE = /^\s*%%(?:MIDI|PNEUMA|ENSEMBLE|BREATH|GRAVITY|ARTICULATE|DYNAMICS|SPECTRAL|SPATIAL|TRANSFORM|SHADOW|GHOSTTRANCE|BEAT|GROOVE|MICROTONAL|RATIO|TUNING|SCALE)\b/i;

/**
 * Compute meter rest token (e.g. M:4/4 + L:1/16 -> z16).
 */
export function computeMeterRest(meter = '4/4', unitLength = '1/16') {
  try {
    const [mn, md] = String(meter).split('/').map(Number);
    const [ln, ld] = String(unitLength).split('/').map(Number);
    const units = Math.max(1, Math.round((mn / md) / (ln / ld)));
    return `z${units}`;
  } catch {
    return 'z16';
  }
}

/**
 * Scan a single ABC music line into bar chunks (preserving exact offsets within line).
 * Handles quoted strings, inline comments `%`, `!decorations!`, and `[M:...]` inline fields.
 */
function splitLineIntoBars(line) {
  const bars = [];
  let inQuotes = false;
  let curStart = 0;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"' && line[i - 1] !== '\\') { inQuotes = !inQuotes; continue; }
    if (inQuotes) continue;
    if (ch === '%') break; // trailing comment
    if (ch === '!') {
      const close = line.indexOf('!', i + 1);
      if (close !== -1) { i = close; continue; }
    }
    if (ch === '[' && i + 2 < line.length && /[A-Za-z]/.test(line[i + 1]) && line[i + 2] === ':') {
      const close = line.indexOf(']', i + 3);
      if (close !== -1) { i = close; continue; }
    }

    // Barline tokens: |, ||, |], :|, ::, |:, [|, |1, |2
    if (ch === '|' || (ch === ':' && line[i + 1] === '|')) {
      let end = i + 1;
      if (ch === ':' && line[i + 1] === '|') end = i + 2;
      while (end < line.length && (line[end] === '|' || line[end] === ']' || line[end] === ':' || /[0-9]/.test(line[end]))) {
        end++;
      }
      const rawContent = line.slice(curStart, i).trim();
      const barToken = line.slice(i, end);
      // Skip leading opening barlines like `|:` that have no music before them
      if (rawContent && /[A-Ga-gzZx]/.test(rawContent.replace(/\[[A-Za-z]:[^\]]*\]/g, '').replace(/![^!]*!/g, '').replace(/"[^"]*"/g, ''))) {
        bars.push({
          content: rawContent,
          barToken,
          startInLine: curStart,
          endInLine: end,
          contentStartInLine: curStart,
          contentEndInLine: i,
        });
      }
      curStart = end;
      i = end - 1;
    }
  }

  // Trailing music without final barline
  const tail = line.slice(curStart).replace(/%.*$/, '').trim();
  if (tail && /[A-Ga-gzZx]/.test(tail.replace(/\[[A-Za-z]:[^\]]*\]/g, '').replace(/![^!]*!/g, '').replace(/"[^"]*"/g, ''))) {
    bars.push({
      content: tail,
      barToken: '|',
      startInLine: curStart,
      endInLine: line.length,
      contentStartInLine: curStart,
      contentEndInLine: line.length,
    });
  }

  return bars;
}

/**
 * Parse a complete multi-voice ABC score into a deterministic bar-indexed ScoreModel.
 * @param {string} abcText
 */
export function parseScoreModel(abcText) {
  const text = String(abcText || '').replace(/\r\n/g, '\n');
  const lines = text.split('\n');

  const headers = {
    X: '1',
    T: 'Untitled',
    C: '',
    M: '4/4',
    L: '1/16',
    Q: '1/4=120',
    K: 'C',
    globalDirectives: [],
  };

  /** @type {Map<string, { id: string, name: string, clef: string, midiProgram: number|null, isPerc: boolean, bars: Array<any> }>} */
  const voiceMap = new Map();
  const voiceOrder = [];
  const segments = [];

  let currentVoiceId = null;
  let inBody = false;
  let pendingDirectives = [];
  let activeSeg = null;
  let charPos = 0;

  const ensureVoice = (id, name = null, clef = null) => {
    if (!voiceMap.has(id)) {
      const v = {
        id,
        name: name || `Voice ${id}`,
        clef: clef || (id.toLowerCase() === 'drums' ? 'perc' : 'treble'),
        midiProgram: null,
        isPerc: clef === 'perc' || id.toLowerCase() === 'drums',
        bars: [],
      };
      voiceMap.set(id, v);
      voiceOrder.push(id);
    } else {
      const v = voiceMap.get(id);
      if (name && v.name === `Voice ${id}`) v.name = name;
      if (clef) {
        v.clef = clef;
        if (clef === 'perc') v.isPerc = true;
      }
    }
    return voiceMap.get(id);
  };

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx];
    const trimmed = line.trim();
    const lineStart = charPos;
    charPos += line.length + 1;

    if (!trimmed) continue;

    // Segment header comment: `% SEGMENT 1: 1. Full Wall: Power On`
    const segM = trimmed.match(/^%\s*SEGMENT\s+(\d+)\s*:\s*(.+)$/i);
    if (segM) {
      const segNum = Number(segM[1]);
      const segName = segM[2].trim();
      const refVoice = voiceOrder.length ? voiceMap.get(voiceOrder[0]) : null;
      const startBar = (refVoice?.bars.length || 0) + 1;
      if (activeSeg && activeSeg.endBar === null) {
        activeSeg.endBar = Math.max(activeSeg.startBar, startBar - 1);
      }
      activeSeg = { seg: segNum, name: segName, startBar, endBar: null };
      segments.push(activeSeg);
      continue;
    }

    // Directives (`%%...`)
    if (trimmed.startsWith('%%')) {
      if (!inBody && currentVoiceId === null) {
        headers.globalDirectives.push(trimmed);
      } else {
        const progM = trimmed.match(/^%%MIDI\s+program\s+(?:\d+\s+)?(\d+)/i);
        if (progM && currentVoiceId) {
          ensureVoice(currentVoiceId).midiProgram = Number(progM[1]);
        }
        if (/^%%MIDI\s+channel\s+10\b/i.test(trimmed) && currentVoiceId) {
          ensureVoice(currentVoiceId).isPerc = true;
        }
        pendingDirectives.push({ lineIdx, text: trimmed, offset: lineStart });
      }
      continue;
    }

    if (trimmed.startsWith('%')) continue;

    // Voice declaration: `[V:1 name="..." clef=...]` or `V:1 ...`
    const voiceDecl = trimmed.match(/^\[?V:\s*([^\s\]]+)([^\]]*)\]?$/);
    if (voiceDecl) {
      inBody = true;
      const vid = voiceDecl[1];
      const attrs = voiceDecl[2] || '';
      const nameM = attrs.match(/name="([^"]+)"/i) || attrs.match(/snm="([^"]+)"/i);
      const clefM = attrs.match(/clef=([a-zA-Z0-9+-]+)/i);
      ensureVoice(vid, nameM?.[1] || null, clefM?.[1] || null);
      currentVoiceId = vid;
      pendingDirectives = [];
      continue;
    }

    // Header fields before body
    if (!inBody) {
      const hdrM = trimmed.match(/^([XTCMQLK]):\s*(.*)$/);
      if (hdrM) {
        headers[hdrM[1]] = hdrM[2].trim();
        if (hdrM[1] === 'K') inBody = true;
        continue;
      }
    }

    // Inline standalone header fields mid-body (Q:, M:, K:, w:)
    if (/^[XTCMQLKwW]:/.test(trimmed)) {
      if (trimmed.startsWith('Q:') || trimmed.startsWith('M:') || trimmed.startsWith('K:')) {
        pendingDirectives.push({ lineIdx, text: trimmed, offset: lineStart });
      }
      continue;
    }

    // Music line!
    if (!currentVoiceId) {
      currentVoiceId = '1';
      ensureVoice('1', 'Voice 1', 'treble');
    }
    const voice = voiceMap.get(currentVoiceId);
    const parsedBars = splitLineIntoBars(line);

    for (const b of parsedBars) {
      const barNum = voice.bars.length + 1;
      const dynamics = [...(b.content.match(/![a-zA-Z0-9_<>().+-]+!/g) || [])];
      const noteCount = (b.content.match(/[A-Ga-g]/g) || []).length;
      voice.bars.push({
        barNum,
        lineIdx,
        rawAbc: b.content,
        barToken: b.barToken,
        startOffset: lineStart + b.contentStartInLine,
        endOffset: lineStart + b.contentEndInLine,
        fullEndOffset: lineStart + b.endInLine,
        directives: pendingDirectives.map((d) => d.text),
        dynamics,
        noteCount,
        segment: activeSeg?.seg || 1,
      });
      pendingDirectives = [];
    }
  }

  const voices = voiceOrder.map((id) => voiceMap.get(id));
  const totalBars = voices.reduce((max, v) => Math.max(max, v.bars.length), 0);
  if (activeSeg && activeSeg.endBar === null) {
    activeSeg.endBar = totalBars;
  }

  return {
    headers,
    voices,
    segments,
    totalBars,
  };
}

/**
 * Sanitize a single bar's ABC content so abcjs never chokes on rare abc2midi quirks,
 * while preserving all real musical pitches, chords, tuplets, accidentals, and dynamics.
 */
function sanitizeBarForAbcjs(rawBar, isPerc = false) {
  let s = String(rawBar || '').trim();
  // Strip unknown extreme dynamics abcjs doesn't know (keep standard ppp..fff, accent, staccato, fermata, etc.)
  s = s.replace(/!pppp+!/g, '!ppp!').replace(/!ffff+!/g, '!fff!');
  // Remove inline %% if any snuck in
  s = s.replace(/%%[^\n]*/g, '').trim();
  if (!s) return 'z';
  return s;
}

/**
 * Produce a clean, crash-proof abcjs engraving string for a slice of voices & bars,
 * plus exact per-bar metadata and pinned %% directives.
 *
 * @param {string} abcText
 * @param {{ voices?: string[]|null, barStart?: number, barEnd?: number, barsPerLine?: number }} [opts]
 */
export function sliceScoreForEngraving(abcText, opts = {}) {
  const model = parseScoreModel(abcText);
  const totalBars = Math.max(1, model.totalBars);
  const barStart = Math.max(1, Math.min(totalBars, Number(opts.barStart || 1)));
  const barEnd = Math.max(barStart, Math.min(totalBars, Number(opts.barEnd || Math.min(totalBars, barStart + 15))));
  const barsPerLine = Math.max(1, Math.min(8, Number(opts.barsPerLine || 4)));

  const requestedVoices = Array.isArray(opts.voices) && opts.voices.length > 0
    ? new Set(opts.voices.map(String))
    : null;

  const selectedVoices = requestedVoices
    ? model.voices.filter((v) => requestedVoices.has(String(v.id)))
    : model.voices.slice(0, 4); // Default first 4 voices for crisp readability

  const lines = [
    `X:${model.headers.X || '1'}`,
    `T:${model.headers.T || 'Untitled'} (Bars ${barStart}–${barEnd})`,
    `M:${model.headers.M || '4/4'}`,
    `L:${model.headers.L || '1/16'}`,
    `Q:${model.headers.Q || '1/4=120'}`,
    `K:${model.headers.K || 'C'}`,
  ];

  // Clean voice declarations for abcjs
  for (const v of selectedVoices) {
    const safeClef = ['treble', 'bass', 'alto', 'tenor', 'perc'].includes(v.clef) ? v.clef : 'treble';
    const shortName = v.name.replace(/"/g, "'").slice(0, 28);
    lines.push(`V:${v.id} name="${shortName}" snm="${v.id}" clef=${safeClef}`);
  }

  const barDirectives = [];
  const barCells = {}; // `${voiceId}:${barNum}` -> { rawAbc, directives, dynamics, noteCount }
  const meterRest = computeMeterRest(model.headers.M, model.headers.L);

  // Emit bar-aligned chunks (4 bars per system so staves stay aligned across voices)
  for (let b0 = barStart; b0 <= barEnd; b0 += barsPerLine) {
    const b1 = Math.min(barEnd, b0 + barsPerLine - 1);
    for (const v of selectedVoices) {
      lines.push(`[V:${v.id}]`);
      const chunkParts = [];
      for (let bn = b0; bn <= b1; bn++) {
        const bar = v.bars[bn - 1];
        if (bar) {
          barCells[`${v.id}:${bn}`] = {
            voiceId: v.id,
            voiceName: v.name,
            barNum: bn,
            rawAbc: bar.rawAbc,
            barToken: bar.barToken,
            directives: bar.directives,
            dynamics: bar.dynamics,
            noteCount: bar.noteCount,
          };
          for (const d of bar.directives) {
            if (STRIP_FOR_ABCJS_RE.test(d) || d.startsWith('%%')) {
              barDirectives.push({ voiceId: v.id, voiceName: v.name, barNum: bn, directive: d });
            }
          }
          // Annotate first bar of each system with actual measure number
          const numTag = bn === b0 ? `"^m.${bn}"` : '';
          chunkParts.push(`${numTag}${sanitizeBarForAbcjs(bar.rawAbc, v.isPerc)} |`);
        } else {
          chunkParts.push(`${meterRest} |`);
        }
      }
      lines.push(chunkParts.join(' '));
    }
  }

  return {
    engravingAbc: lines.join('\n') + '\n',
    headers: model.headers,
    allVoices: model.voices.map((v) => ({
      id: v.id,
      name: v.name,
      clef: v.clef,
      midiProgram: v.midiProgram,
      isPerc: v.isPerc,
      barCount: v.bars.length,
    })),
    selectedVoiceIds: selectedVoices.map((v) => v.id),
    segments: model.segments,
    barStart,
    barEnd,
    totalBars: model.totalBars,
    barDirectives,
    barCells,
  };
}

/**
 * Surgically replace one bar's ABC content (and optionally prepend a %% directive) in the pristine source ABC.
 */
export function patchBarInAbc(abcText, { voiceId, barNum, newBarAbc, prependDirective = null }) {
  const model = parseScoreModel(abcText);
  const voice = model.voices.find((v) => String(v.id) === String(voiceId));
  if (!voice) throw new Error(`Voice "${voiceId}" not found in score`);
  const bar = voice.bars[Number(barNum) - 1];
  if (!bar) throw new Error(`Bar ${barNum} not found in voice "${voiceId}" (has ${voice.bars.length} bars)`);

  const normalized = String(abcText).replace(/\r\n/g, '\n');
  const cleanNew = String(newBarAbc ?? '').trim().replace(/\|+\s*$/, '').trim();
  if (!cleanNew) throw new Error('Replacement bar ABC cannot be empty');

  let replacement = cleanNew;
  if (prependDirective && prependDirective.trim()) {
    const dirLine = prependDirective.trim().startsWith('%%') ? prependDirective.trim() : `%%${prependDirective.trim()}`;
    replacement = `\n${dirLine}\n${cleanNew}`;
  }

  const updated = normalized.slice(0, bar.startOffset) + replacement + normalized.slice(bar.endOffset);
  return updated;
}

/**
 * Transpose a single ABC pitch token by `semitones` (deterministic, skips chords/rests safely).
 */
const PITCH_TO_SEMI = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const SEMI_TO_PITCH = ['C', '^C', 'D', '^D', 'E', 'F', '^F', 'G', '^G', 'A', '^A', 'B'];

function transposeAbcFragment(abc, semitones) {
  const delta = Number(semitones || 0);
  if (!delta) return abc;
  // Tokenize skipping !decorations!, "chords", [X:fields], and %comments
  return abc.replace(/(![^!]*!|"[^"]*"|\[[A-Za-z]:[^\]]*\])|(\^{1,2}|_{1,2}|=)?([A-Ga-g])([,']*)/g, (m, skip, acc, letter, oct) => {
    if (skip) return skip;
    const upper = letter.toUpperCase();
    let midi = (letter === upper ? 60 : 72) + PITCH_TO_SEMI[upper];
    if (acc === '^') midi += 1;
    else if (acc === '^^') midi += 2;
    else if (acc === '_') midi -= 1;
    else if (acc === '__') midi -= 2;
    for (const ch of (oct || '')) {
      if (ch === ',') midi -= 12;
      else if (ch === "'") midi += 12;
    }
    const nextMidi = Math.max(21, Math.min(108, midi + delta));
    const pc = ((nextMidi % 12) + 12) % 12;
    const octNum = Math.floor(nextMidi / 12) - 5; // 60 -> C4 -> octNum 0
    const base = SEMI_TO_PITCH[pc];
    const hasSharp = base.startsWith('^');
    const noteChar = hasSharp ? base[1] : base[0];
    const prefix = hasSharp ? '^' : '';
    if (octNum <= 0) {
      return prefix + noteChar + ','.repeat(-octNum);
    }
    return prefix + noteChar.toLowerCase() + "'".repeat(octNum - 1);
  });
}

/**
 * Apply a deterministic musical transform to a range of bars in a voice (zero LLM cost).
 * ops: 'transpose' | 'dynamic' | 'mute' | 'directive'
 */
export function transformBarsInAbc(abcText, { voiceId, barStart, barEnd, op, value }) {
  const model = parseScoreModel(abcText);
  const voice = model.voices.find((v) => String(v.id) === String(voiceId));
  if (!voice) throw new Error(`Voice "${voiceId}" not found`);

  const b0 = Math.max(1, Number(barStart || 1));
  const b1 = Math.min(voice.bars.length, Number(barEnd || b0));
  const restBar = computeMeterRest(model.headers.M, model.headers.L);

  // Apply edits from end to start so character offsets stay exact!
  let updated = String(abcText).replace(/\r\n/g, '\n');
  for (let bn = b1; bn >= b0; bn--) {
    const bar = voice.bars[bn - 1];
    if (!bar) continue;
    let nextContent = bar.rawAbc;

    if (op === 'transpose') {
      nextContent = transposeAbcFragment(bar.rawAbc, Number(value || 0));
    } else if (op === 'mute') {
      nextContent = restBar;
    } else if (op === 'dynamic') {
      const dyn = String(value || 'mf').replace(/^!|!$/g, '');
      const stripped = bar.rawAbc.replace(/^!(?:ppp|pp|p|mp|mf|f|ff|fff)!\s*/, '');
      nextContent = bn === b0 ? `!${dyn}!${stripped}` : stripped;
    } else if (op === 'directive' && bn === b0) {
      const dir = String(value || '').trim();
      if (dir) {
        const line = dir.startsWith('%%') ? dir : `%%${dir}`;
        nextContent = `\n${line}\n${bar.rawAbc}`;
      }
    }

    updated = updated.slice(0, bar.startOffset) + nextContent + updated.slice(bar.endOffset);
  }
  return updated;
}

/**
 * Patch a bar or run a transform on an ABC file, validate with abc2midi-llm, and persist if requested.
 */
export async function editAndValidateAbcFile(absFilePath, { mode, voiceId, barNum, barStart, barEnd, newBarAbc, prependDirective, op, value, write = true }) {
  const original = await fs.promises.readFile(absFilePath, 'utf-8');
  const updated = mode === 'transform'
    ? transformBarsInAbc(original, { voiceId, barStart: barStart ?? barNum, barEnd: barEnd ?? barNum, op, value })
    : patchBarInAbc(original, { voiceId, barNum, newBarAbc, prependDirective });

  const validation = await validateAbcNotation(updated);
  if (write) {
    await fs.promises.writeFile(absFilePath, updated, 'utf-8');
  }

  return {
    updatedAbc: updated,
    validation: {
      isValid: validation.isValid,
      issues: validation.issues || [],
      warnings: validation.warnings || [],
    },
  };
}

/**
 * Deterministic bar-by-bar musical diff between two ABC scores (e.g. iter1 vs iter4 or Trunk vs Fork).
 */
export function diffAbcScores(abcA, abcB) {
  const mA = parseScoreModel(abcA);
  const mB = parseScoreModel(abcB);

  const voiceIds = [...new Set([...mA.voices.map((v) => v.id), ...mB.voices.map((v) => v.id)])];
  const mapA = new Map(mA.voices.map((v) => [v.id, v]));
  const mapB = new Map(mB.voices.map((v) => [v.id, v]));

  const normNotes = (s) => String(s || '').replace(/![^!]*!/g, '').replace(/\s+/g, ' ').trim();
  const changedBars = {}; // `${voiceId}:${barNum}` -> { status, a, b }
  const summary = {
    totalCompared: 0,
    modified: 0,
    directiveOnly: 0,
    added: 0,
    removed: 0,
    dynamicsDelta: 0,
    notesDelta: 0,
    changedByVoice: {},
  };

  for (const vid of voiceIds) {
    const vA = mapA.get(vid);
    const vB = mapB.get(vid);
    const maxB = Math.max(vA?.bars.length || 0, vB?.bars.length || 0);
    let voiceChanges = 0;

    for (let bn = 1; bn <= maxB; bn++) {
      summary.totalCompared++;
      const bA = vA?.bars[bn - 1] || null;
      const bB = vB?.bars[bn - 1] || null;
      summary.dynamicsDelta += (bB?.dynamics.length || 0) - (bA?.dynamics.length || 0);
      summary.notesDelta += (bB?.noteCount || 0) - (bA?.noteCount || 0);

      if (!bA && bB) {
        summary.added++; voiceChanges++;
        changedBars[`${vid}:${bn}`] = { status: 'added', voiceId: vid, barNum: bn, a: null, b: bB.rawAbc };
      } else if (bA && !bB) {
        summary.removed++; voiceChanges++;
        changedBars[`${vid}:${bn}`] = { status: 'removed', voiceId: vid, barNum: bn, a: bA.rawAbc, b: null };
      } else if (bA && bB && (bA.rawAbc !== bB.rawAbc || bA.directives.join('\n') !== bB.directives.join('\n'))) {
        const status = normNotes(bA.rawAbc) === normNotes(bB.rawAbc) ? 'directive_only' : 'modified';
        if (status === 'directive_only') summary.directiveOnly++;
        else summary.modified++;
        voiceChanges++;
        changedBars[`${vid}:${bn}`] = {
          status,
          voiceId: vid,
          barNum: bn,
          a: bA.rawAbc,
          b: bB.rawAbc,
          directivesA: bA.directives,
          directivesB: bB.directives,
        };
      }
    }
    if (voiceChanges > 0) summary.changedByVoice[vid] = voiceChanges;
  }

  return {
    summary,
    changedBars,
    totalBarsA: mA.totalBars,
    totalBarsB: mB.totalBars,
  };
}

/**
 * Compile an ABC file to MIDI using the configured abc2midi-llm fork and return the binary Buffer.
 */
export async function compileAbcToMidiBuffer(absAbcPath) {
  const tmpMid = absAbcPath.replace(/\.abc$/i, `._export_${Date.now()}.mid`);
  try {
    await execa(getAbc2midiBinary(), [absAbcPath, '-o', tmpMid, '-quiet'], { timeout: 30000 });
    const buf = await fs.promises.readFile(tmpMid);
    return buf;
  } finally {
    await fs.promises.unlink(tmpMid).catch(() => {});
  }
}

/**
 * Export a parsed ScoreModel as valid MusicXML 3.1 (score-partwise) for MuseScore / Dorico / Sibelius.
 */
export function exportScoreToMusicXml(abcText) {
  const model = parseScoreModel(abcText);
  const xmlEsc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const [beats = 4, beatType = 4] = String(model.headers.M || '4/4').split('/').map(Number);
  const divisions = 4; // 16th-note resolution

  const parseTokens = (raw) => {
    const out = [];
    const re = /(\^{1,2}|_{1,2}|=)?([A-Ga-gzZ])([,']*)(\d+)?(?:\/(\d*))?/g;
    const cleaned = String(raw || '').replace(/![^!]*!|"[^"]*"|\[[A-Za-z]:[^\]]*\]/g, '');
    let m;
    while ((m = re.exec(cleaned)) !== null) {
      const [, acc, letter, oct, numStr, denStr] = m;
      let dur = numStr ? Number(numStr) : 1;
      if (denStr !== undefined) dur = Math.max(1, Math.round(dur / (denStr ? Number(denStr) : 2)));
      if (letter === 'z' || letter === 'Z') {
        out.push({ rest: true, dur });
      } else {
        const step = letter.toUpperCase();
        let octave = letter === step ? 4 : 5;
        for (const c of (oct || '')) octave += c === "'" ? 1 : -1;
        const alter = acc === '^' ? 1 : acc === '^^' ? 2 : acc === '_' ? -1 : acc === '__' ? -2 : 0;
        out.push({ rest: false, step, octave, alter, dur });
      }
    }
    return out;
  };

  const partsList = model.voices.map((v, i) => `    <score-part id="P${i + 1}"><part-name>${xmlEsc(v.name)}</part-name></score-part>`).join('\n');
  const partsBody = model.voices.map((v, i) => {
    const clefSign = v.clef === 'bass' ? 'F' : v.clef === 'alto' || v.clef === 'tenor' ? 'C' : v.clef === 'perc' ? 'percussion' : 'G';
    const clefLine = v.clef === 'bass' ? 4 : v.clef === 'alto' ? 3 : v.clef === 'tenor' ? 4 : 2;
    const measures = v.bars.map((bar, bIdx) => {
      const attrs = bIdx === 0
        ? `      <attributes><divisions>${divisions}</divisions><time><beats>${beats || 4}</beats><beat-type>${beatType || 4}</beat-type></time><clef><sign>${clefSign}</sign><line>${clefLine}</line></clef></attributes>\n`
        : '';
      const notes = parseTokens(bar.rawAbc).map((nt) => {
        if (nt.rest) return `      <note><rest/><duration>${nt.dur}</duration></note>`;
        return `      <note><pitch><step>${nt.step}</step>${nt.alter ? `<alter>${nt.alter}</alter>` : ''}<octave>${nt.octave}</octave></pitch><duration>${nt.dur}</duration></note>`;
      }).join('\n');
      return `    <measure number="${bIdx + 1}">\n${attrs}${notes}\n    </measure>`;
    }).join('\n');
    return `  <part id="P${i + 1}">\n${measures}\n  </part>`;
  }).join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 3.1 Partwise//EN" "http://www.musicxml.org/dtds/partwise.dtd">
<score-partwise version="3.1">
  <work><work-title>${xmlEsc(model.headers.T)}</work-title></work>
  <part-list>
${partsList}
  </part-list>
${partsBody}
</score-partwise>
`;
}
