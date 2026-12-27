/** Finds, in the work's own files, what is written about one sound: its source with comments, and its lines in the score. */

/** Text from `start` to the bracket that closes the first `open`. Skips strings and // comments. */
function block(text, start, open, close) {
  let depth = 0;
  for (let i = text.indexOf(open, start); i < text.length; i++) {
    if (text[i] === '"') { for (i++; text[i] !== '"' && i < text.length; i++) if (text[i] === '\\') i++; }
    else if (text.startsWith('//', i)) i = text.indexOf('\n', i);
    else if (text[i] === open) depth++;
    else if (text[i] === close && --depth === 0) return text.slice(start, i + 1);
    if (i < 0) break;
  }
  throw new Error(`no closing ${close}`);
}

/** Comment lines directly above a position. */
function commentAbove(patch, at) {
  const lines = patch.slice(0, patch.lastIndexOf('\n', at) + 1).split('\n').slice(0, -1);
  let first = lines.length;
  while (first > 0 && /^\s*\/\//.test(lines[first - 1])) first--;
  return lines.slice(first).map((l) => l.trim()).join('\n');
}

/** The SynthDef unchanged, with the comment above it (or the comment that opens the file) and the helper functions it calls. */
export function synthSource(patch, name) {
  const at = patch.search(new RegExp(`SynthDef\\(\\\\${name}\\b`));
  if (at < 0) throw new Error(`SynthDef ${name} is not in the patch`);
  const body = block(patch, at, '(', ')');
  const helpers = [...patch.matchAll(/^\t?var (\w+) = \{ \|/gm)]
    .filter(([, helper]) => new RegExp(`\\b${helper}\\.`).test(body))
    .map((m) => block(patch, m.index, '{', '}').trim());
  const opening = patch.match(/^\(?\s*((?:\/\/.*\n)+)/)?.[1].trim() ?? '';
  return [commentAbove(patch, at) || opening, ...helpers, body].join('\n');
}

/** The patch marks its SynthDefs "// V:9 — ..." and lists the score's voice ids in that order. */
export function scoreVoice(patch, name) {
  const at = patch.search(new RegExp(`SynthDef\\(\\\\${name}\\b`));
  const number = commentAbove(patch, at).match(/V:(\d+)/)?.[1];
  const ids = patch.match(/voiceIds\]\s*=\s*\[([^\]]*)\]/)?.[1].match(/\w+/g);
  return (number && ids?.[number - 1]) || null;
}

const isRest = (line) => /^[zZxX\d\s|:/]*$/.test(line);
const markings = (line) => (line.match(/"[\^_<>@][^"]*"/g) ?? []).join(' ');

/** Section titles plus, for one voice, every line where it plays; with no voice, the written markings of all voices. */
export function scoreLines(abc, voice) {
  const out = [];
  let current = null;
  for (const line of abc.split('\n')) {
    const change = line.match(/^\[?V:\s*(\w+)([^\]]*)/);
    if (change) current = change[1];
    if (/^% SEGMENT|^[TQ]:/.test(line)) out.push(line);
    else if (voice && current === voice) { if (change?.[2].trim() || !(change || line.startsWith('%') || isRest(line))) out.push(line); }
    else if (!voice && markings(line)) out.push(`${current}: ${markings(line)}`);
  }
  return out.join('\n');
}
