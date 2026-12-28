/** MEDIOCRE Studio — the one rule for every path that comes from the browser: a file inside the workspace, never a hidden one. */
import fs from 'fs';
import path from 'path';

function within(root, abs) {
  const rel = path.relative(root, abs);
  return !rel.startsWith('..') && !path.isAbsolute(rel) && !rel.split(path.sep).some((part) => part.startsWith('.'));   // .env and .git hold keys
}

/** The absolute path, or null. A link is followed first, so a link that leads out of the workspace is refused too. */
export function resolveSafeWorkspaceFile(rootDir, relPath) {
  if (!relPath || typeof relPath !== 'string') return null;
  const resolved = path.resolve(rootDir, relPath);
  if (!within(rootDir, resolved)) return null;
  try {
    const real = fs.realpathSync(resolved);
    return within(fs.realpathSync(rootDir), real) && fs.statSync(real).isFile() ? resolved : null;
  } catch { return null; }
}
