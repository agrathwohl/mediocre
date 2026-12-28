/**
 * Segmented scores. One model response holds at most OUTPUT_TOKEN_LIMIT output tokens, thinking
 * included, so a long score is planned, written and rewritten one segment at a time.
 *
 * A segmented score is the header (X: … K:) followed by segments. Each segment starts with a
 * "% SEGMENT k: name" line and has one block per voice ([V:id] then its bars). abc2midi appends
 * each block to its voice, so ties, programs, drummaps and tempo carry across segments.
 */

import { indexBars } from '../workers/abc-edit-tools.js';

export const OUTPUT_TOKEN_LIMIT = 128000;
// Measured 2026-10-13, claude-opus-5-5 at effort medium: a whole movement in one response cost about
// 65 output tokens per voice-bar, mostly thinking (1464 voice-bars -> 99,026 tokens; 1740 -> 100,376).
// 400 voice-bars is about 26K tokens, so a rewrite can double a segment and stay far below the limit.
export const SEGMENT_VOICE_BARS = 400;
export const MAX_SEGMENT_GROWTH = 2;

const MARKER_LINE = /^% SEGMENT \d+:.*$/gm;

// A score without markers (written before segments existed) becomes one segment that starts at its first voice.
export function splitSegments(abc) {
  let text = abc.trim();
  if (!text.match(MARKER_LINE)) {
    const firstVoice = text.search(/^(\[V:|V:)/m);
    const afterKey = text.match(/^K:.*$/m);
    const at = firstVoice !== -1 ? firstVoice : afterKey ? afterKey.index + afterKey[0].length + 1 : 0;
    text = `${text.slice(0, at)}% SEGMENT 1: whole score\n${text.slice(at)}`;
  }
  const starts = [...text.matchAll(MARKER_LINE)].map((m) => m.index);
  return {
    header: text.slice(0, starts[0]).trimEnd(),
    segments: starts.map((s, i) => {
      const segText = text.slice(s, starts[i + 1] ?? text.length).trim();
      return { name: segText.match(/^% SEGMENT \d+: ?(.*)$/m)[1].trim(), text: segText };
    }),
  };
}

export function joinSegments(header, segments) {
  return [header, ...segments.map((s) => s.text)]
    .map((part) => String(part || '').trim())
    .filter(Boolean)
    .join('\n')
    .replace(/\r?\n[ \t]*\r?\n+/g, '\n');
}

// One user message as text blocks: a stable lead, the score one block per segment, then the request.
// A cache read can only land where an earlier request wrote a breakpoint, so markers go on the lead and on
// segment `cacheThrough`: the last block the next call in the loop sends unchanged. 1h TTL because one
// segment call can take longer than the default 5 minutes.
export function segmentedPrompt({ lead, scoreTitle, header, segments, cacheThrough, tail }) {
  const marker = { anthropic: { cacheControl: { type: 'ephemeral', ttl: '1h' } } };
  const block = (text, cached = false) => ({ type: 'text', text, ...(cached ? { providerOptions: marker } : {}) });
  const content = [
    block(lead, true),
    block(segments.length > 0 ? `${scoreTitle}\n${header}` : `${scoreTitle}\nNothing yet. You write the first segment.`),
    ...segments.map((s, i) => block(s.text, i + 1 === cacheThrough)),
    block(tail),
  ].filter((b) => b.text.trim());
  return [{ role: 'user', content }];
}

// Segment numbers to work on, in order. An empty list means every segment.
export function pickSegments(chosen, count) {
  if (!chosen?.length) return Array.from({ length: count }, (_, i) => i + 1);
  const missing = chosen.filter((n) => !(n >= 1 && n <= count));
  if (missing.length > 0) throw new Error(`Segment(s) ${missing.join(', ')} do not exist; the score has ${count}`);
  return [...new Set(chosen)].sort((a, b) => a - b);
}

// Notes and rests only: drops %-lines, field lines (w: Q: …), inline fields, decorations, strings, bar lines.
function musicOnly(bar) {
  return bar
    .split('\n').filter((l) => !/^\s*(%|[A-Za-z]:)/.test(l)).join('\n')
    .replace(/\[[A-Za-z]:[^\]]*\]/g, '')
    .replace(/![^!\n]*!/g, '')
    .replace(/"[^"\n]*"/g, '')
    .replace(/[|:\[\]\s]/g, '');
}

// Bars per voice in one segment. A multi-bar rest Zn counts as n bars.
// abcjs needs the header to parse, so the segment is parsed after it and only its own bars are counted.
export function barCounts(header, segmentText) {
  const text = `${header}\n${segmentText}`;
  const from = header.length + 1;
  const counts = new Map();
  for (const [id, voice] of indexBars(text)) {
    let n = 0;
    for (const b of voice.bars) {
      if (b.start < from) continue;
      const music = musicOnly(text.slice(b.start, b.end));
      if (!music) continue;
      const rest = music.match(/^Z(\d*)$/);
      n += rest ? Number(rest[1] || 1) : 1;
    }
    counts.set(id, n);
  }
  return counts;
}

// Seconds per bar from a meter ("4/4") and a Q: value ("1/4=96" or "96"). NaN when either does not parse.
export function secondsPerBar(meter, tempo) {
  const [mn, md] = String(meter).split('/').map(Number);
  const q = String(tempo).match(/(?:(\d+)\/(\d+)\s*=\s*)?(\d+(?:\.\d+)?)\s*$/);
  if (!q) return NaN;
  const beat = q[1] ? Number(q[1]) / Number(q[2]) : 1 / 4;
  return ((mn / md) / beat) * 60 / Number(q[3]);
}
