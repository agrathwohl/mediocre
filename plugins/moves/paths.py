"""Finds settings and note habits that travel together over a movement (|r| > 0.75), and sections where they all jump and come back."""
import collections
import numpy as np

STEP = 1.0            # seconds between samples of the time grid
TOGETHER = 0.75       # correlation needed to join two tracks
Track = collections.namedtuple('Track', 'kind name bus voice y raw log')       # y is what gets correlated, raw is in the setting's own unit

def sections(path):
    """name, start and end in seconds, from lines of: name, beats per minute, bars, beats"""
    out = []; t = 0
    for line in open(path):
        f = line.rstrip('\n').split('\t')
        if len(f) >= 4: d = float(f[3]) / float(f[1]) * 60; out.append((f[0], t, t + d, float(f[1]))); t += d
    return out

def _steps(events, grid):
    t = np.array([a for a, _ in events]); v = np.array([b for _, b in events])
    return v[np.clip(np.searchsorted(t, grid + 1e-6, side='right') - 1, 0, len(v) - 1)]

def _scale(raw):
    log = raw.min() > 0 and raw.max() / raw.min() >= 8
    return (np.log2(raw) if log else raw), log

def voices(rec):
    """audio bus -> the notes played into it: (time, pitch, loudness), for synths that make sound themselves"""
    out = collections.defaultdict(list)
    for n in rec.nodes:
        d = rec.synths[n.synth]
        if any(u == ('reads', 'ar') for use in d.uses.values() for u in use): continue
        p = {k: n.args[i] for k, i in d.params.items()}
        pitch = p['midinote'] if 'midinote' in p else 69 + 12 * np.log2(p['freq'] / 440) if p.get('freq', 0) > 0 else None
        for c, use in d.uses.items():
            if ('writes', 'ar') in use: out[int(n.args[c])].append((n.time, pitch, p.get('amp', .5), n.synth))
    return {b: v for b, v in out.items() if len(v) >= 8}

def strips(rec):
    """control bus -> voice bus, for channel strips: a synth started once per voice that reads the voice's audio"""
    own = collections.defaultdict(set)
    for n in rec.nodes:
        uses = rec.synths[n.synth].uses
        sound = [int(n.args[c]) for c, u in uses.items() if ('reads', 'ar') in u]
        for c, u in uses.items():
            if ('reads', 'kr') in u and len(sound) == 1: own[int(n.args[c])].add(sound[0])
    return {b: next(iter(v)) for b, v in own.items() if len(v) == 1}

def tracks(rec, secs):
    end = secs[-1][2]; grid = np.arange(0, end, STEP); out = []; strip = strips(rec); vs = voices(rec)
    for bus, ev in sorted(rec.sets.items()):
        if ('kr', bus) not in rec.readers: continue
        raw = _steps(ev, grid)
        if len(np.unique(raw)) < 2: continue
        y, log = _scale(raw); out.append(Track('control', rec.names[('kr', bus)], bus, strip.get(bus) if strip.get(bus) in vs else None, y, raw, log))
    for bus, notes in vs.items():
        t = np.array([n[0] for n in notes]); half = 15.0
        for what, col in (('pitch', 1), ('loudness', 2), ('notes a second', None)):
            if col == 1 and any(n[1] is None for n in notes): continue
            v = None if col is None else np.array([n[col] for n in notes], float); raw = np.zeros(len(grid)); last = None
            for i, g in enumerate(grid):
                a, b = np.searchsorted(t, (g - half, g + half))
                if v is None: raw[i] = (b - a) / (2 * half)
                elif b > a: last = raw[i] = np.median(v[a:b])
                else: raw[i] = np.nan if last is None else last
            if np.isnan(raw).any(): raw[np.isnan(raw)] = raw[~np.isnan(raw)][0]
            if np.ptp(raw) > (2 if col == 1 else .05): out.append(Track('notes', what, None, bus, raw, raw, False))
    tempo = np.zeros(len(grid))
    for _, a, b, bpm in secs: tempo[(grid >= a) & (grid < b)] = bpm
    if np.ptp(tempo) > 0: out.append(Track('score', 'tempo', None, None, tempo, tempo, False))
    return grid, out

def jumps(grid, trs, secs):
    """sections where most controls leave their path and return: index -> the controls that jump"""
    out = {}; ctl = [t for t in trs if t.kind == 'control' and t.voice is None]
    mid = [np.array([np.median(t.y[(grid >= a) & (grid < b)]) for _, a, b, _ in secs]) for t in ctl]
    for s in range(1, len(secs) - 1):
        gone = [t for t, m in zip(ctl, mid) if min(abs(m[s] - m[s - 1]), abs(m[s] - m[s + 1])) > .4 * np.ptp(m) and (m[s] - m[s - 1]) * (m[s] - m[s + 1]) > 0]
        if len(gone) >= 4 and len(gone) >= .4 * len(ctl): out[s] = gone
    return out

def groups(grid, trs, secs, skip):
    """complete-linkage groups: every pair in a group correlates above TOGETHER, outside the jump sections"""
    keep = np.ones(len(grid), bool)
    for s in skip: keep &= ~((grid >= secs[s][1]) & (grid < secs[s][2]))
    live = [t for t in trs if len(np.unique(t.y[keep])) >= 4]          # on/off switches are not a path
    r = np.corrcoef([t.y[keep] for t in live]); g = [[i] for i in range(len(live))]
    while True:
        best = max(((min(abs(r[a, b]) for a in p for b in q), i, j) for i, p in enumerate(g) for j, q in enumerate(g) if i < j), default=(0,))
        if best[0] < TOGETHER: break
        g[best[1]] += g.pop(best[2])
    out = []
    for m in g:
        if len(m) < 2: continue
        lead = max(m, key=lambda i: sum(abs(r[i, j]) for j in m))
        out.append([(live[i], float(r[lead, i]) if i != lead else 1.0) for i in sorted(m, key=lambda i: -abs(r[lead, i]))])
    return sorted(out, key=lambda x: -len(x)), keep
