// The piece as rows of blocks: which parts are written, which one is being written now, and which ones you can still change.
import { versions } from './server.js';
import { planned, titleOf } from './progress.js';
import { readCut, readNotes } from './partial.js';
import { readBar } from './abc-notes.js';
import { hue } from './studio.js';
export const partName = (t) => (t || '').replace(/\s*\(bars?[^)]*\)/i, '').trim(); export const shortName = (t) => { const [a, ...b] = partName(t).split(/\s*[—–:]\s+/); return a.length < 5 && b.length ? `${a} ${b[0]}` : a; };
// What is said about a movement, without its own title in front
export const aboutText = (t) => { const s = (t || '').replace(/^\s*(['"“‘])[^"”]{2,70}?['"”’](?=[\s,:.—–-])[\s,:.—–-]*(?:is )?/, ''); return s && s[0].toUpperCase() + s.slice(1); };
export const firstLine = (t, n = 150) => { const s = (t || '').replace(/\*\*|__|^#+\s*/gm, '').trim(), l = s.match(/[^]*?[.!?](?=\s|$)\s*|[^]+$/g) || [s]; let m = l[0]; for (const x of l.slice(1)) { if ((m + x).length > n && m.length > 40) break; m += x; } m = m.trim(); return m.length > n ? `${m.slice(0, n).replace(/\s+\S*$/, '')} …` : m; };

export function pieceOf(s, live) {
  const call = live?.now, t = call?.task || {}, cut = ['movements', 'plan'].includes(t.kind) && call.write ? readCut(call.write) : null, half = cut?.final || cut, list = versions(s), moves = planned(s).length ? planned(s) : (t.kind === 'movements' && half?.movements || []).filter((m) => m?.character);
  const plans = [...s.segmentPlans || []]; if (t.kind === 'plan' && half && !plans.some((p) => p.movement === (t.movement || 1))) plans.push({ ...half, movement: t.movement || 1, half: true, voices: half.voices || [], segments: (half.segments || []).filter((x) => x?.name) });
  const count = Math.max(moves.length, s.willMove || 0, ...plans.map((p) => p.movement), ...list.map((v) => v.movement), 0), working = s.isLive;
  return Array.from({ length: count }, (_, i) => {
    const m = i + 1, plan = plans.find((p) => p.movement === m), own = list.filter((v) => v.movement === m && v.order < 3e6), file = (own.findLast((v) => v.order >= 0) || own.at(-1))?.file, final = own.some((v) => v.order >= 2e6), about = moves[i] || {}, here = t.movement === m || (!t.movement && count === 1);
    return { n: m, title: plan?.title || (planned(s).length ? titleOf(s, m) : about.character ? firstLine(about.character, 48) : `Movement ${m}`), about, plan, file, final, draft: own.some((v) => v.order >= 0), voices: plan?.voices || [], call: here && working ? call : null, planning: here && t.kind === 'plan',
      parts: (plan?.segments || []).map((x, k) => ({ n: k + 1, name: partName(x.name), short: shortName(x.name), bars: +x.bars || 1, brief: x.brief || '', tempo: x.tempo, half: plan.half, now: here && ['part', 'rewrite'].includes(t.kind) && t.part === k + 1 ? t.kind : null })) };
  });
}
// What of the notes is there, as [voice, x, width, key, loudness] with x from 0 to 1 over the part, and how far it is
export function writtenNow(call, part, voices) {
  const r = readNotes(call.write), notes = [], len = (f, d) => { const m = /(\d+)\s*\/\s*(\d+)/.exec(f || ''); return m ? m[1] / m[2] : d; }, bar = len(r.meter, 1) / len(r.unit, 1 / 8), all = Math.max(part.bars, ...r.voices.map((v) => v.bars.length));
  for (const v of r.voices) { const vi = Math.max(0, voices.findIndex((x) => String(x.id) === v.id)); let loud = .62; v.bars.forEach((b, i) => { let l; try { l = readBar(b, { key: r.key || 'C', loud }); } catch { return; } loud = l.loud; const full = Math.max(l.total, bar) || 1; for (const [at, d, k, x] of l) notes.push([vi, (i + at / full) / all, d / full / all, k, x]); }); }
  const last = r.voices.findLast((v) => !voices.length || voices.some((x) => String(x.id) === v.id)), n = Math.max(voices.length, r.voices.length) || 1; return { notes, voice: last && (last.name || voices.find((x) => String(x.id) === last.id)?.name || last.id), bar: last?.bars.length || 0, bars: all, part: last ? Math.min(1, (r.voices.length - 1 + Math.min(1, last.bars.length / all)) / n) : 0 };
}
export function sectionNotes(run, q) { const a = run.bars[q.from - 1], b = run.bars[q.to], out = []; run.voices.forEach((v, i) => { for (const [t, d, k, l] of v.events) if (t < b - 1e-3 && t >= a - 1e-3) out.push([i, (t - a) / (b - a), Math.min(d, b - t) / (b - a), k, l]); }); return out; }
// Draws the notes of a part, each voice in its own lane and colour. at: the moment that plays, 0 to 1
export function drawNotes(c, notes, n, { at = null, faint = false } = {}) {
  const w = c.clientWidth, h = c.clientHeight, d = devicePixelRatio || 1; if (!w || !h) return; if (c.width !== Math.round(w * d) || c.height !== Math.round(h * d)) { c.width = Math.round(w * d); c.height = Math.round(h * d); } const g = c.getContext('2d'); g.setTransform(d, 0, 0, d, 0, 0); g.clearRect(0, 0, w, h);
  const lane = h / Math.max(1, n), lo = [], hi = []; for (const [v, , , k] of notes) { lo[v] = Math.min(lo[v] ?? k, k); hi[v] = Math.max(hi[v] ?? k, k); } const thick = Math.max(1.2, Math.min(4, lane / 7));
  for (const [v, x, dx, k, l] of notes) { const span = Math.max(7, hi[v] - lo[v]), y = v * lane + 1 + (1 - (k - lo[v] + (span - (hi[v] - lo[v])) / 2) / span) * (lane - thick - 2); g.globalAlpha = (faint ? .35 : 1) * (.5 + .5 * (l ?? .6)); g.fillStyle = hue(v, n); g.fillRect(x * w, y, Math.max(1.2, dx * w - .6), thick); } g.globalAlpha = 1;
  if (at != null) { g.fillStyle = '#00e0f0'; g.fillRect(at * w - .75, 0, 1.5, h); }
}
