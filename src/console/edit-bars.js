/**
 * MEDIOCRE Studio — changes many bars of a score in one step. Either all of them change, or none.
 */
import fs from 'fs';
import path from 'path';
import { parseScoreModel } from './abc-service.js';
import { validateAbcNotation } from '../utils/validation.js';
import { keepCopies, writeWhole, refuse } from './studio-files.js';

/** edits: [{ voiceId, barNum, newBarAbc, was? }]. `was` is the bar as the browser knows it. */
export function putBars(abcText, edits) {
  if (!Array.isArray(edits) || !edits.length) throw refuse(400, 'NOTHING_TO_CHANGE', 'No bars were given');
  let text = String(abcText).replace(/\r\n/g, '\n');
  const model = parseScoreModel(text);
  const seen = new Set();
  const places = edits.map(({ voiceId, barNum, newBarAbc, was }) => {
    const name = `${voiceId}, bar ${barNum}`;
    const bar = model.voices.find((v) => String(v.id) === String(voiceId))?.bars[Number(barNum) - 1];
    if (!bar) throw refuse(404, 'NO_SUCH_BAR', `The score has no ${name}`);
    if (seen.has(name)) throw refuse(400, 'SAME_BAR_TWICE', `${name} is in the list twice`);
    seen.add(name);
    if (was != null && was.trim() !== bar.rawAbc.trim()) throw refuse(409, 'CHANGED_ELSEWHERE', `${name} was changed by something else since you opened the score`, { now: bar.rawAbc });
    const next = String(newBarAbc ?? '').trim();
    if (!next) throw refuse(400, 'EMPTY_BAR', `The new text for ${name} is empty`);
    return { bar, next };
  }).sort((x, y) => y.bar.startOffset - x.bar.startOffset);
  // The spaces around a bar stay as they were, so putting the old notes back gives the exact old file
  for (const { bar, next } of places) {
    const [, before, after] = /^(\s*)[^]*?(\s*)$/.exec(text.slice(bar.startOffset, bar.endOffset));
    text = text.slice(0, bar.startOffset) + before + next + after + text.slice(bar.endOffset);
  }

  const count = (m) => m.voices.map((v) => `${v.id}:${v.bars.length}`).join();
  if (count(parseScoreModel(text)) !== count(model)) throw refuse(422, 'BAR_COUNT', 'One of the new bars holds a bar line, so every bar after it would move');
  return text;
}

export async function editBarsInFile(abs, edits) {
  const before = fs.readFileSync(abs, 'utf-8');
  const after = putBars(before, edits);
  const [old, now] = await Promise.all([validateAbcNotation(before), validateAbcNotation(after)]);
  const issues = now.issues || [];
  if (issues.length > (old.issues || []).length) throw refuse(422, 'WILL_NOT_COMPILE', `The MIDI step would refuse this change: ${issues.find((x) => !(old.issues || []).includes(x)) || issues[0]}`, { issues });
  if (fs.readFileSync(abs, 'utf-8') !== before) throw refuse(409, 'CHANGED_ELSEWHERE', 'The score was changed by something else just now');
  const [kept] = keepCopies(abs);
  writeWhole({ [abs]: after });
  return { changed: edits.length, kept: path.relative(path.dirname(abs), kept), warnings: (now.warnings || []).length };
}
