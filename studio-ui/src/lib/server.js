// Talks to src/console/server.js. path is 'POST /api/...'. A refused call throws with the server's own words, so nothing fails without a sign.
export async function call(path, body) {
  const [method, url] = path.split(' '); let r;
  try { r = await fetch(url, method === 'GET' ? {} : { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); } catch { throw new Error('The Studio server does not answer. Is it still running in the terminal?'); }
  const data = await r.json().catch(() => ({})); if (!r.ok) throw Object.assign(new Error(data.error || `The server answered ${r.status}`), { code: data.code, data }); return data;
}
// The server's live news: 'state' when a file changes, 'gate' when a run stops or goes on, 'studio_event' for jobs, 'live' for the words of the model as they come
export function listen(run, on) {
  const es = new EventSource(`/api/events${run ? `?run=${encodeURIComponent(run)}` : ''}`);
  for (const what of ['state', 'gate', 'studio_event', 'live', 'wishes', 'pulse']) es.addEventListener(what, (e) => on(what, JSON.parse(e.data)));
  es.onerror = () => on('lost'); es.onopen = () => on('found'); return () => es.close();
}
export { fileUrl } from './studio.js';

// Every score of a run with a name a person understands, by movement, oldest first. steps 'sounds' and 'record' give the patches in the same way.
export function versions(state, step = 'score') {
  const a = state.artifacts, move = (f) => +(/_mvt(\d+)-/.exec(f.name)?.[1] || 1), titles = Object.fromEntries((state.movementPlan?.movements || []).map((m) => [m.number, m.character]));
  const short = (t) => t && (/"([^"]+)"/.exec(t)?.[1] || t.split(/[.:;(,]/)[0]).trim().slice(0, 60);
  const kind = (f) => { const n = f.name.replace(/\.(abc|scd)$/, ''); let m; if (m = /_branch-(.+?)-?\d*$/.exec(n)) return [3e6, `Fork: ${m[1].replace(/-/g, ' ')}`]; if (/_partial$/.test(n)) return [-1, 'Parts written so far']; if (/_drums/.test(n)) return [1e6, /_rejected$/.test(n) ? 'Drum pass, not used' : 'Drum pass']; if (m = /_iter(\d+)$/.exec(n)) return [+m[1], `After pass ${m[1]}`]; if (m = /\d_(\d+)$/.exec(n)) return [2e6 + +m[1], +m[1] > 1 ? `Final, take ${m[1]}` : 'Final']; return [0, 'First draft']; };
  const seen = new Set(), all = (step !== 'score' ? ['scd'] : ['abc', 'iterations', 'branches', 'partials']).flatMap((k) => a[k] || []).filter((f) => f.name.endsWith(step !== 'score' ? '.scd' : '.abc') && !seen.has(f.relPath) && seen.add(f.relPath)).map((f) => { const [order, label] = kind(f), m = move(f); return { file: f.relPath, movement: m, title: short(titles[m]), order, label }; });
  return all.sort((x, y) => x.movement - y.movement || x.order - y.order);
}
