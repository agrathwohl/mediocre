/**
 * MEDIOCRE Studio — what the ending of a file name says about a version. Used by the server and by the browser.
 * Every version of a movement gets a number, so they can be put in the order they were made in:
 * parts (-1), first draft (0), after round N (N), drum pass (1e6), final (from 2e6), fork (3e6).
 */
export function versionName(file) {
  const n = file.replace(/\.(abc|scd)$/, '');
  let m;
  if (m = /_branch-(.+?)-?\d*$/.exec(n)) return { order: 3e6, label: `Fork: ${m[1].replace(/-/g, ' ')}` };
  if (/_partial$/.test(n)) return { order: -1, label: 'Parts written so far' };
  if (/_drums/.test(n)) return { order: 1e6, label: /_rejected$/.test(n) ? 'Drum pass, not used' : 'Drum pass' };
  if (m = /(?:\d_(\d+))?_acrev(\d+)$/.exec(n)) return { order: 2e6 + (+m[1] || 1) * 100 + +m[2], label: `Final, changed after listening${+m[2] > 1 ? ` (${m[2]})` : ''}` };
  if (m = /_iter(\d+)$/.exec(n)) return { order: +m[1], label: `After round ${m[1]}` };
  if (m = /\d_(\d+)$/.exec(n)) return { order: 2e6 + +m[1] * 100, label: +m[1] > 1 ? `Final, take ${m[1]}` : 'Final' };
  return { order: 0, label: 'First draft' };
}

export const movementOf = (name) => Number(/_mvt(\d+)-/.exec(name)?.[1] || 1);

/** The movement a file belongs to: `piece_mvt2-123_iter3`, `piece_mvt2-123_1` and `piece_mvt2-123_1_acrev2` are all `piece_mvt2-123`. */
export const movementStem = (stem) => stem.replace(/(?:_branch-.*|_iter\d+|(?:_\d+)?_acrev\d+|_\d+)$/, '');
