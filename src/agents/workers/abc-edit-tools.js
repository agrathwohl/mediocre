/**
 * ABC edit tools: the model edits a score by voice and bar number instead of re-writing it.
 * A deterministic ABC bar scanner locates every bar boundary (no external abcjs dependency,
 * which crashed on multi-voice %%MIDI insertions); edits only insert %% lines or change
 * decorations (!...!), so notes and rhythms cannot change. finish() verifies that invariant.
 */

import { tool } from 'ai';
import { z } from 'zod';
import { validateAbcNotation } from '../../utils/validation.js';
import { trace } from '../shared/utils.js';

// Only dynamics recognized by abc2midi (pppp and ffff trigger ignored-instruction warnings).
const DYNAMICS = ['ppp', 'pp', 'p', 'mp', 'mf', 'f', 'ff', 'fff'];

// Voice sections in text order. A voice can have many sections ([V:1] ... [V:2] ... [V:1] ...).
// Ignores % comment lines so commented examples never register as voices.
function voiceSections(text) {
  const sections = [];
  let pos = 0;
  while (pos <= text.length) {
    const nl = text.indexOf('\n', pos);
    const lineEnd = nl === -1 ? text.length : nl;
    const line = text.slice(pos, lineEnd);
    const trimmed = line.trimStart();

    if (!trimmed.startsWith('%')) {
      const bareVoice = line.match(/^[ \t]*V:\s*([^\s%]+).*$/);
      if (bareVoice) {
        sections.push({
          id: bareVoice[1],
          header: line,
          start: pos,
          contentStart: lineEnd,
        });
      } else {
        // Inline [V:id ...] markers (may appear at line start or mid-line, ignore inside quotes/comments)
        let inQuotes = false;
        for (let i = 0; i < line.length; i++) {
          const ch = line[i];
          if (ch === '"' && line[i - 1] !== '\\') {
            inQuotes = !inQuotes;
            continue;
          }
          if (inQuotes) continue;
          if (ch === '%') break;
          if (ch === '[' && line[i + 1] === 'V' && line[i + 2] === ':') {
            const close = line.indexOf(']', i + 3);
            if (close !== -1) {
              const header = line.slice(i, close + 1);
              const idMatch = header.match(/^\[V:\s*([^\s\]]+)/);
              if (idMatch) {
                sections.push({
                  id: idMatch[1],
                  header,
                  start: pos + i,
                  contentStart: pos + close + 1,
                });
              }
              i = close;
            }
          }
        }
      }
    }

    if (nl === -1) break;
    pos = nl + 1;
  }
  sections.forEach((s, i) => { s.end = i + 1 < sections.length ? sections[i + 1].start : text.length; });
  return sections;
}

// True when a stretch of ABC contains a note or rest (ignores %-lines, standalone field lines,
// inline fields, decorations, and quoted annotations).
function hasMusic(segment) {
  const stripped = segment
    .split('\n')
    .filter((l) => {
      const t = l.trimStart();
      return !t.startsWith('%') && !/^[A-Za-z]:/.test(t);
    })
    .join('\n')
    .replace(/\[[A-Za-z]:[^\]]*\]/g, '')
    .replace(/![^!\n]*!/g, '')
    .replace(/"[^"\n]*"/g, '');
  return /[A-Ga-gzZx]/.test(stripped);
}

// Scan a voice section deterministically for ABC barline end offsets (in text coordinates).
function findBarEndsInSection(text, contentStart, sectionEnd) {
  const barEnds = [];
  let pos = contentStart;

  while (pos < sectionEnd) {
    const nl = text.indexOf('\n', pos);
    const lineEnd = nl === -1 || nl > sectionEnd ? sectionEnd : nl;
    const line = text.slice(pos, lineEnd);
    const trimmed = line.trimStart();

    if (trimmed.length > 0 && !trimmed.startsWith('%') && !/^[A-Za-z]:/.test(trimmed)) {
      let inQuotes = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"' && line[i - 1] !== '\\') {
          inQuotes = !inQuotes;
          continue;
        }
        if (inQuotes) continue;
        if (ch === '%') break; // inline comment to end of line
        if (ch === '!') {
          const close = line.indexOf('!', i + 1);
          if (close !== -1) { i = close; continue; }
        }
        if (ch === '[') {
          // Inline field like [M:7/4], [Q:1/4=120], [K:Dm], [L:1/16]
          if (i + 2 < line.length && /[A-Za-z]/.test(line[i + 1]) && line[i + 2] === ':') {
            const close = line.indexOf(']', i + 3);
            if (close !== -1) { i = close; continue; }
          }
          // Opening thick-thin barline [| or repeat start [|:
          if (line[i + 1] === '|') {
            let j = i + 2;
            while (j < line.length && (line[j] === '|' || line[j] === ':' || line[j] === ']')) j++;
            while (j < line.length && /[0-9,\-]/.test(line[j]) && line[j - 1] !== ']') j++;
            barEnds.push(pos + j);
            i = j - 1;
            continue;
          }
          continue;
        }
        if (ch === ':' && (line[i + 1] === '|' || line[i + 1] === ':')) {
          let j = i + 2;
          while (j < line.length && (line[j] === '|' || line[j] === ':' || line[j] === ']')) j++;
          while (j < line.length && /[0-9]/.test(line[j])) j++;
          barEnds.push(pos + j);
          i = j - 1;
          continue;
        }
        if (ch === '|') {
          let j = i + 1;
          while (j < line.length && (line[j] === '|' || line[j] === ':' || line[j] === ']')) j++;
          // Keep immediate volta ending numbers (e.g. |1, |2) attached to the barline token
          while (j < line.length && /[0-9]/.test(line[j]) && line[j - 1] !== ']') j++;
          barEnds.push(pos + j);
          i = j - 1;
        }
      }
    }

    if (nl === -1 || nl >= sectionEnd) break;
    pos = nl + 1;
  }

  return barEnds;
}

// Map of voice id -> list of bars {start, end} (character positions in text). Bars are numbered from 1.
export function indexBars(text) {
  const voices = new Map();
  for (const section of voiceSections(text)) {
    if (!voices.has(section.id)) {
      const name = (section.header.match(/name="([^"]+)"/) || [])[1] || '';
      voices.set(section.id, { id: section.id, name, bars: [] });
    }
    const v = voices.get(section.id);
    if (!v.name) v.name = (section.header.match(/name="([^"]+)"/) || [])[1] || '';

    const ends = findBarEndsInSection(text, section.contentStart, section.end);
    if (ends.length === 0) {
      // Legacy barless fallback: each line containing music is one bar
      let lineStart = section.contentStart;
      for (const line of text.slice(section.contentStart, section.end).split('\n')) {
        const lineEnd = lineStart + line.length;
        if (hasMusic(line)) v.bars.push({ start: lineStart, end: lineEnd });
        lineStart = lineEnd + 1;
      }
      continue;
    }
    let s = section.contentStart;
    for (const end of ends) {
      if (hasMusic(text.slice(s, end))) v.bars.push({ start: s, end });
      s = end;
    }
    if (hasMusic(text.slice(s, section.end))) v.bars.push({ start: s, end: section.end });
  }
  return voices;
}

// Notes and rhythms only: drops %-lines, decorations and all whitespace.
export function musicSkeleton(text) {
  return text
    .split('\n').filter((l) => !l.trimStart().startsWith('%')).join('\n')
    .replace(/"[^"\n]*"/g, '')
    .replace(/![^!\n]*!/g, '')
    .replace(/\s+/g, '');
}

export function createAbcEditSession(originalAbc, logLabel = 'abc-edit') {
  let text = originalAbc;
  let index = indexBars(text);
  const stats = { insertedLines: 0, dynamicsSet: 0, decorationsReplaced: 0, validations: 0 };

  const commitText = (nextText) => {
    const nextIndex = indexBars(nextText);
    text = nextText;
    index = nextIndex;
  };
  const log = (name, input, output) => {
    trace(`\n--- tool result [${logLabel}] ${name} ${JSON.stringify(input)} ->\n${typeof output === 'string' ? output : JSON.stringify(output, null, 2)}\n`);
    return output;
  };

  const getBar = (voice, bar) => {
    const v = index.get(String(voice));
    if (!v) throw new Error(`No voice "${voice}". Voices: ${[...index.keys()].join(', ')}`);
    if (bar < 1) throw new Error('bar numbers start at 1');
    const b = v.bars[bar - 1];
    if (!b) throw new Error(`Voice ${voice} has ${v.bars.length} bars; bar ${bar} does not exist`);
    return b;
  };

  // Position of the first musical character of a bar (after whitespace, %-lines, standalone field lines, and inline fields).
  const barContentStart = (b) => {
    let p = b.start;
    for (;;) {
      while (p < b.end && /\s/.test(text[p])) p++;
      const atLineStart = p === 0 || text[p - 1] === '\n';
      if (atLineStart && (text[p] === '%' || /^[A-Za-z]:/.test(text.slice(p, b.end)))) {
        const nl = text.indexOf('\n', p);
        p = nl === -1 ? b.end : nl + 1;
        continue;
      }
      const field = text.slice(p, b.end).match(/^\[[A-Za-z]:[^\]]*\]/);
      if (!field) return p;
      p += field[0].length;
    }
  };

  const spliceLineBefore = (currentText, b, line) => {
    let p = b.start;
    while (p < b.end && /\s/.test(currentText[p])) p++;
    let q = p;
    while (q > 0 && /[ \t]/.test(currentText[q - 1])) q--;
    if (q === 0 || currentText[q - 1] === '\n') p = q; // only spaces before the bar on its line: insert at the line start, never leave a whitespace-only line
    const atLineStart = p === 0 || currentText[p - 1] === '\n';
    return currentText.slice(0, p) + (atLineStart ? '' : '\n') + line + '\n' + currentText.slice(p);
  };

  const insertLineBefore = (voice, bar, line) => {
    const b = getBar(voice, bar);
    const nextText = spliceLineBefore(text, b, line);
    commitText(nextText);
    stats.insertedLines++;
  };

  const safe = (name, fn) => async (input) => {
    try {
      return log(name, input, await fn(input));
    } catch (error) {
      return log(name, input, { error: error.message });
    }
  };

  const voiceArg = z.string().describe('Voice id as written after V: in the score, e.g. "1" or "drums"');
  const barArg = z.number().int().describe('Bar number in that voice, counting from 1. Only bars that contain notes or rests are counted.');

  const tools = {
    show_bars: tool({
      strict: true,
      description: 'Show the exact text of bars in one voice, to check you have the right place before editing. Max 32 bars per call.',
      inputSchema: z.object({ voice: voiceArg, from: barArg, to: barArg }),
      execute: safe('show_bars', async ({ voice, from, to }) => {
        if (to < from) throw new Error('to must be >= from');
        const last = Math.min(to, from + 31);
        const lines = [];
        for (let n = from; n <= last; n++) {
          const b = getBar(voice, n);
          lines.push(`V${voice} bar ${n}: ${text.slice(b.start, b.end).trim()}`);
        }
        return lines.join('\n');
      }),
    }),
    insert_directive: tool({
      strict: true,
      description: 'Insert one %% directive line (e.g. "%%MIDI control 11 90", "%%MIDI beat 110 95 70 4", "%%PNEUMA humanize 10") immediately before a bar of a voice. It applies to that voice from that bar on.',
      inputSchema: z.object({ voice: voiceArg, bar: barArg, line: z.string().describe('The full directive line, starting with %%') }),
      execute: safe('insert_directive', async ({ voice, bar, line }) => {
        if (!line.startsWith('%%') || line.includes('\n')) throw new Error('line must start with %% and be a single line');
        insertLineBefore(voice, bar, line.trim());
        return { ok: true };
      }),
    }),
    ramp: tool({
      strict: true,
      description: 'Write a MIDI controller ramp: inserts "%%MIDI control <controller> <value>" before every bar from from_bar to to_bar, moving linearly from start to end. Use for crescendo/expression/filter/pan curves (CC7 volume, CC11 expression, CC74 brightness, CC10 pan, CC1 modulation, CC91 reverb).',
      inputSchema: z.object({
        voice: voiceArg,
        from_bar: barArg,
        to_bar: barArg,
        controller: z.number().int().describe('MIDI controller number 0-127'),
        start: z.number().int().describe('Value 0-127 at from_bar'),
        end: z.number().int().describe('Value 0-127 at to_bar'),
      }),
      execute: safe('ramp', async ({ voice, from_bar, to_bar, controller, start, end }) => {
        if (to_bar < from_bar) throw new Error('to_bar must be >= from_bar');
        for (const [k, v] of Object.entries({ controller, start, end })) if (v < 0 || v > 127) throw new Error(`${k} must be 0-127`);
        getBar(voice, from_bar);
        getBar(voice, to_bar);
        const steps = to_bar - from_bar;
        // Apply all insertions atomically from last bar backwards so offsets stay valid and partial failures cannot occur
        let draft = text;
        for (let n = to_bar; n >= from_bar; n--) {
          const b = getBar(voice, n);
          const value = steps === 0 ? start : Math.round(start + ((end - start) * (n - from_bar)) / steps);
          draft = spliceLineBefore(draft, b, `%%MIDI control ${controller} ${value}`);
        }
        commitText(draft);
        stats.insertedLines += steps + 1;
        return { ok: true, linesInserted: steps + 1 };
      }),
    }),
    set_dynamic: tool({
      strict: true,
      description: 'Set the dynamic mark at the start of a bar (replaces an existing leading dynamic or adds one). Marks: ppp pp p mp mf f ff fff.',
      inputSchema: z.object({ voice: voiceArg, bar: barArg, mark: z.enum(DYNAMICS) }),
      execute: safe('set_dynamic', async ({ voice, bar, mark }) => {
        const b = getBar(voice, bar);
        const p = barContentStart(b);
        const existing = text.slice(p, b.end).match(/^!(pppp|ppp|pp|p|mp|mf|f|ff|fff|ffff)!/);
        const nextText = text.slice(0, p) + `!${mark}!` + text.slice(p + (existing ? existing[0].length : 0));
        commitText(nextText);
        stats.dynamicsSet++;
        return { ok: true, replaced: existing ? existing[0] : null };
      }),
    }),
    replace_decoration: tool({
      strict: true,
      description: 'Inside one bar, replace a decoration such as "!f!" with another such as "!fff!" (or with "" to remove it). Use for accents and dynamics on individual notes inside a bar.',
      inputSchema: z.object({
        voice: voiceArg,
        bar: barArg,
        from: z.string().describe('Existing decoration, e.g. "!f!"'),
        to: z.string().describe('New decoration, e.g. "!fff!", or "" to remove'),
        all: z.boolean().describe('true: replace every occurrence in the bar; false: first only'),
      }),
      execute: safe('replace_decoration', async ({ voice, bar, from, to, all }) => {
        if (!/^![^!\s]+!$/.test(from)) throw new Error('from must be one decoration like "!f!"');
        if (!/^(![^!\s]+!)?$/.test(to)) throw new Error('to must be one decoration like "!fff!" or ""');
        const b = getBar(voice, bar);
        const segment = text.slice(b.start, b.end);
        const count = segment.split(from).length - 1;
        if (count === 0) throw new Error(`"${from}" not found in voice ${voice} bar ${bar}: ${segment.trim()}`);
        const updated = all ? segment.split(from).join(to) : segment.replace(from, to);
        const nextText = text.slice(0, b.start) + updated + text.slice(b.end);
        commitText(nextText);
        stats.decorationsReplaced += all ? count : 1;
        return { ok: true, replaced: all ? count : 1 };
      }),
    }),
    remove_directive: tool({
      strict: true,
      description: 'Remove one %% directive line from inside a bar of a voice (exact text match). Use it to undo a directive you inserted, e.g. after validate reports it.',
      inputSchema: z.object({ voice: voiceArg, bar: barArg, line: z.string().describe('The exact directive line to remove, starting with %%') }),
      execute: safe('remove_directive', async ({ voice, bar, line }) => {
        if (!line.startsWith('%%')) throw new Error('line must start with %%');
        const b = getBar(voice, bar);
        const segment = text.slice(b.start, b.end);
        const lines = segment.split('\n');
        const i = lines.findIndex((l) => l.trim() === line.trim());
        if (i === -1) throw new Error(`"${line}" not found in voice ${voice} bar ${bar}`);
        lines.splice(i, 1);
        const nextText = text.slice(0, b.start) + lines.join('\n') + text.slice(b.end);
        commitText(nextText);
        stats.removedLines = (stats.removedLines || 0) + 1;
        return { ok: true };
      }),
    }),
    validate: tool({
      strict: true,
      description: 'Run abc2midi on the current edited score and return errors and warnings. Call this after your edits.',
      inputSchema: z.object({}),
      execute: safe('validate', async () => {
        stats.validations++;
        const v = await validateAbcNotation(text);
        return { valid: v.isValid, errors: v.issues.slice(0, 20), warningCount: v.warnings.length, warnings: v.warnings.slice(0, 20) };
      }),
    }),
  };

  return {
    tools,
    stats,
    getText: () => text,
    voiceSummary: () => [...index.values()].map((v) => `V:${v.id}${v.name ? ` "${v.name}"` : ''}: ${v.bars.length} bars`).join('\n'),
    // Throws if notes or rhythms changed. Returns the edited score.
    finish: () => {
      if (/\n[ \t]*\n/.test(text.trim()) && !/\n[ \t]*\n/.test(originalAbc.trim())) {
        throw new Error('Edited score contains a blank line, which would end the tune; edits rejected');
      }
      if (musicSkeleton(text) !== musicSkeleton(originalAbc)) {
        throw new Error('Edited score changed notes or rhythms; edits rejected');
      }
      return text;
    },
  };
}
