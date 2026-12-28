/**
 * MEDIOCRE Studio — safe changes to the files of a run.
 * Before the Studio changes a file it puts a copy in `studio_history/` next to it, so nothing a run made is ever lost.
 */
import fs from 'fs';
import path from 'path';

/** Copies files as they are now into `studio_history/<time>/`. Returns the copies. */
export function keepCopies(...files) {
  const kept = [];
  for (const abs of files) {
    const home = path.join(path.dirname(abs), 'studio_history');
    const time = new Date().toISOString().replace(/[:.]/g, '-');
    let dir = path.join(home, time);
    for (let n = 2; fs.existsSync(path.join(dir, path.basename(abs))); n++) dir = path.join(home, `${time}-${n}`);
    fs.mkdirSync(dir, { recursive: true });
    const copy = path.join(dir, path.basename(abs));
    fs.copyFileSync(abs, copy);
    kept.push(copy);
  }
  return kept;
}

/** Writes all files or none: every text is on disk before the first old file is replaced. */
export function writeWhole(texts) {
  const list = Object.entries(texts).map(([abs, text]) => ({ abs, text, tmp: `${abs}.${process.pid}.tmp` }));
  try {
    for (const f of list) fs.writeFileSync(f.tmp, f.text, 'utf-8');
    for (const f of list) fs.renameSync(f.tmp, f.abs);
  } finally {
    for (const f of list) fs.rmSync(f.tmp, { force: true });
  }
}

/** An error that the browser can show: `status` is the HTTP status, `code` says which case it is. */
export function refuse(status, code, message, more = {}) {
  return Object.assign(new Error(message), { status, code, more });
}
