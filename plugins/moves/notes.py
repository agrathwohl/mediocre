"""Moves made by the notes themselves: many things change at once, or one place answers another one that the score names."""
import collections, re
import numpy as np
from words import references

TOGETHER = 3          # how many kinds of change must happen at one section line to call it a move
PAIRS = 3             # how many bars must be named before two places count as linked
ABOVE_CHANCE = .15    # how far the notes must beat chance before the program believes the words

Movement = collections.namedtuple('Movement', 'number score secs notes')            # notes: voice number -> [(start, length, pitch, loudness)]
NoteMove = collections.namedtuple('NoteMove', 'kind movement sections voices facts strength share score shape lines')

def read_notes(path):
    out = collections.defaultdict(list)
    for l in open(path): f = l.split('\t'); out[int(f[0])].append(tuple(map(float, f[1:5])))
    return {v: sorted(n) for v, n in out.items()}

def title(m, v): i = m.score.voices[v] if v < len(m.score.voices) else str(v); return m.score.names.get(i, i)
def drum(name): return bool(re.search(r'\b(drums?|kit|perc)', name, re.I))

def _section(m, k):
    _, a, b, bpm = m.secs[k]; r = {'bpm': bpm, 'count': {}, 'slide': {}, 'pitch': {}, 'loud': [], 'low': 0.0}; low = np.zeros(int((b - a) * 20) + 1, bool)
    for v, ns in m.notes.items():
        x = [n for n in ns if a - .02 <= n[0] < b - .02]; r['count'][v] = len(x); r['loud'] += [n[3] for n in x]
        if drum(title(m, v)) or not x: continue
        for t, d, p, _ in x:
            if p < 48: low[int((t - a) * 20):int((min(b, t + max(d, .05)) - a) * 20) + 1] = True
        r['pitch'][v] = float(np.median([n[2] for n in x]))
        if len(x) >= 6: d = np.diff([n[2] for n in x]); r['slide'][v] = (float(np.mean((d < -.01) & (d > -1.01))), float(np.mean((d > .01) & (d < 1.01))))
    r['low'] = float(low.mean()); r['rate'] = sum(r['count'].values()) / (b - a); return r

def _change(m, p, q):
    """what changes from one section to the next: kind -> (words, voices)"""
    out = {}; n = max(3, .25 * len(m.notes)); name = lambda vs: [title(m, v) for v in sorted(vs)]
    if abs(np.log2(q['bpm'] / p['bpm'])) >= .25: out['tempo'] = ('tempo %d to %d' % (round(p['bpm']), round(q['bpm'])), [])
    stop = [v for v in m.notes if p['count'].get(v, 0) >= 8 and q['count'].get(v, 0) <= 1]; start = [v for v in m.notes if q['count'].get(v, 0) >= 8 and p['count'].get(v, 0) <= 1]
    if len(stop) >= n: out['stop'] = ('%d voices stop' % len(stop), name(stop))
    if len(start) >= n: out['start'] = ('%d voices come in' % len(start), name(start))
    if p['low'] > .3 and q['low'] < .1: out['floor'] = ('the bass goes away', name([v for v, x in p['pitch'].items() if x < 48]))
    if q['low'] > .3 and p['low'] < .1: out['floor'] = ('the bass comes in', name([v for v, x in q['pitch'].items() if x < 48]))
    if min(p['rate'], q['rate']) > 0 and abs(np.log2(q['rate'] / p['rate'])) >= 1: out['density'] = ('%.1f to %.1f notes a second' % (p['rate'], q['rate']), [])
    for i, way in enumerate(('down', 'up')):
        s = [v for v, x in q['slide'].items() if x[i] - p['slide'].get(v, (0, 0))[i] >= .4]
        if len(s) >= n: out['slide'] = ('%d voices start to slide %s in small steps' % (len(s), way), name(s))
    both = [v for v in q['pitch'] if v in p['pitch']]; far = [v for v in both if abs(q['pitch'][v] - p['pitch'][v]) >= 7]
    if both and len(far) >= max(3, len(both) / 2) and len({q['pitch'][v] > p['pitch'][v] for v in far}) == 1: out['register'] = ('%d voices move at least 7 semitones %s' % (len(far), 'up' if q['pitch'][far[0]] > p['pitch'][far[0]] else 'down'), name(far))
    if p['loud'] and q['loud'] and max(p['loud']) > 0 and abs(np.mean(q['loud']) - np.mean(p['loud'])) >= .2 * max(max(p['loud']), max(q['loud'])): out['loudness'] = ('much %s' % ('louder' if np.mean(q['loud']) > np.mean(p['loud']) else 'softer'), [])
    return out

KINDS = 8
def turns(m):
    """section lines where at least three kinds of change happen at once"""
    s = [_section(m, k) for k in range(len(m.secs))]; c = [None] + [_change(m, s[k - 1], s[k]) for k in range(1, len(s))]
    for k in range(1, len(s)):
        n = len(c[k])
        if n < TOGETHER: continue
        rare = 1 - sum(len(x) >= n for x in c[1:]) / (len(s) - 1) + 1 / (len(s) - 1); voices = sorted({v for _, vs in c[k].values() for v in vs}); strength = n / KINDS
        yield NoteMove('turn', m.number, [k + 1], voices, [w for w, _ in c[k].values()], strength, 1 / len(s), strength * rare * np.log2(1 + len(voices)), 1 if 'slide' in c[k] else 3, [l for l in m.score.lines if l.section == k + 1][:12])

def _bar(m, voice, s, b, slots=16):
    a, z = m.secs[s - 1][1:3]; size = (z - a) / m.score.sections[s - 1][1]; t = a + (b - 1) * size
    return {(int((n[0] - t) / size * slots + .3), round(n[2])) for n in m.notes.get(m.score.voices.index(voice), []) if t - .02 <= n[0] < t + size - .02}

def answers(work):
    """places that the score links by naming bars, kept only when the notes agree: the second fills the first one's gaps, or repeats it"""
    by = {m.number: m for m in work}; box = collections.defaultdict(list); told = []
    for h, l, key in references([m.score for m in work]): box[(h.movement, l.movement, l.section)].append((h, l, key))
    for (a, b, sec), pairs in sorted(box.items()):
        bars = []
        for h, l, (s, n, _) in pairs:
            x, y = _bar(by[a], by[a].score.who(h), s, n), _bar(by[b], l.voice, sec, l.bar)
            if x and y: bars.append((x, y))
        if len(pairs) < PAIRS or len(bars) < PAIRS: continue
        gap = lambda x, y: np.mean([t not in {u for u, _ in x} for t, _ in y]); same = lambda x, y: len(x & y) / len(y)
        got = {}
        for what, f in (('fills the gaps of', gap), ('repeats', same)):
            hit = np.mean([f(x, y) for x, y in bars]); luck = np.mean([f(x, y) for i, (x, _) in enumerate(bars) for j, (_, y) in enumerate(bars) if i != j]); got[what] = (hit, luck)
        what = max(got, key=lambda w: got[w][0] - got[w][1]); hit, luck = got[what]; voices = sorted({k[2] for _, _, k in pairs} | {by[b].score.names.get(l.voice, l.voice) for _, l, _ in pairs}); src = sorted({k[0] for _, _, k in pairs})
        fact = 'movement %d section %d %s movement %d section %s: %d%% of its notes, %d%% by chance, over %d bars' % (b, sec, what, a, ' and '.join(map(str, src)), round(100 * hit), round(100 * luck), len(bars))
        total = sum(len(m.secs) for m in work); strength = min(1, (hit - luck) / max(1e-6, 1 - luck)); share = (1 + len(src)) / total
        move = NoteMove('answer', b, [sec], voices, [fact], strength, share, strength * (1 - share) * np.log2(1 + len(voices) + 1 + len(src)), 3, [x for h, l, _ in pairs[:6] for x in (h, l)])
        (told if hit - luck < ABOVE_CHANCE else box.setdefault('real', [])).append(move)
    return box.get('real', []), told
