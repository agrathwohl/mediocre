"""Measures claims about a piece in its notes and its patch. A claim is a small dict; every kind has one fixed test, and nobody's opinion is asked.

Each claim is also tried at other places of the piece. If it holds at most of those too, it is true but says nothing about this moment."""
import random, re
import warnings
import numpy as np
import notes, render
from moves import flows
from record import Record

PITCH = {n: i for i, ns in enumerate(('C B#', 'C# Db', 'D', 'D# Eb', 'E Fb', 'F E#', 'F# Gb', 'G', 'G# Ab', 'A', 'A# Bb', 'B Cb')) for n in ns.split()}
DRUM = {'kick': (35, 36), 'snare': (38, 40), 'rim': (37,), 'clap': (39,), 'hat': (42, 44, 46), 'tom': (41, 43, 45, 47, 48, 50), 'cowbell': (56,), 'cymbal': (49, 51, 52, 53, 55, 57, 59)}
OFTEN = .4            # a claim that holds at more than this share of other places proves nothing about its own
HEARD = .5            # dB: least change in sound for a link or setting to count

STEP = lambda c: 1.05 if c['what'] == 'loudness' else 1.25     # how much more counts as more

warnings.filterwarnings("ignore", "Mean of empty slice|All-NaN")
class Cannot(Exception): pass

class Work:
    def __init__(self, movements, records=None):
        self.m = {m.number: m for m in movements}; self.records = records or {}; self.cache = {}; self.start = {}
        for m in movements:                                   # start time of every bar, counted through the movement
            t = []
            for (_, a, b, _), (_, n) in zip(m.secs, m.score.sections): t += [a + (b - a) * i / max(1, n) for i in range(max(1, n))]
            self.start[m.number] = t + [m.secs[-1][2]]
    def bars(self, mv): return len(self.start[mv]) - 1
    def span(self, c, key='bars'):
        mv = int(c['movement'] if key == 'bars' else c.get('from_movement') or c['movement'])
        if mv not in self.m: raise Cannot(f'no movement {mv}')
        a, b = sorted(map(int, c[key])); n = self.bars(mv)
        if a < 1 or a > n: raise Cannot(f'movement {mv} has {n} bars')
        return mv, a, min(b, n)
    def time(self, mv, a, b): return self.start[mv][a - 1], self.start[mv][b]
    def index(self, mv, name):
        s = self.m[mv].score; low = str(name).partition('/')[0].strip().lower(); names = [(v.lower(), s.names.get(v, '').lower()) for v in s.voices]
        i = next((i for i, n in enumerate(names) if low in n), None)
        if i is None: i = next((i for i, n in enumerate(names) if low and low in n[1]), None)
        if i is None: raise Cannot(f'no voice "{name}" in movement {mv}')
        return i
    def voice(self, mv, name):
        """notes of a voice, given as its id, its name, or voice/drum"""
        part = str(name).partition('/')[2]; s = self.m[mv].score; i = self.index(mv, name)
        ns = self.m[mv].notes.get(i, [])
        if self.is_drum(mv, name): ns = [(n[0], min(n[1], .1), *n[2:]) for n in ns]
        if part:
            keys = next((k for d, k in DRUM.items() if d in part.lower()), None)
            if keys is None: raise Cannot(f'unknown drum "{part}"')
            ns = [n for n in ns if round(n[2]) in keys]
        return ns
    def is_drum(self, mv, name): v = self.m[mv].score.voices[self.index(mv, name)]; return notes.drum(v) or notes.drum(self.m[mv].score.names.get(v, ''))
    def voices(self, mv, names):
        if not names or names == ['all']: names = self.m[mv].score.voices
        return {str(n): self.voice(mv, n) for n in names}
    def pitched(self, mv, names): return {k: v for k, v in self.voices(mv, names).items() if not notes.drum(k) and not notes.drum(self.m[mv].score.names.get(k, ''))}

def inside(ns, t0, t1): return [n for n in ns if t0 - .03 <= n[0] < t1 - .03]
def sounding(ns, t0, t1, step=.02):
    x = np.zeros(max(1, int((t1 - t0) / step)), bool)
    for t, d, *_ in ns:
        if t < t1 - .03 and t + d > t0 + .03: x[max(0, int((t - t0) / step)):max(0, int((min(t + d, t1) - t0) / step)) + (t >= t0 - .03)] = True
    return x
def series(w, mv, a, b, vs, what):
    """one number per bar"""
    out = []
    for i in range(a, b + 1):
        t0, t1 = w.time(mv, i, i); xs = {k: inside(v, t0, t1) for k, v in vs.items()}; al = [n for x in xs.values() for n in x]
        out.append({'notes_per_second': len(al) / (t1 - t0), 'voices_playing': sum(bool(x) for x in xs.values()), 'loudness': np.mean([n[3] for n in al]) if al else 0.0, 'pitch': np.median([n[2] for n in al]) if al else np.nan, 'note_length': np.median([n[1] for n in al]) if al else np.nan}[what])
    return np.array(out, float)
def slots(w, mv, ns, a, b, n=16):
    x = np.zeros((b - a + 1) * n)
    for i in range(a, b + 1):
        t0, t1 = w.time(mv, i, i)
        for m in inside(ns, t0, t1): x[(i - a) * n + min(n - 1, max(0, int((m[0] - t0) / (t1 - t0) * n + .3)))] = 1
    return x
def pcs(w, mv, vs, i):
    t0, t1 = w.time(mv, i, i); v = np.zeros(12)
    for ns in vs.values():
        for n in inside(ns, t0, t1): v[round(n[2]) % 12] += 1
    return v

# every test returns (does it hold, what was measured)
def rest(w, c):
    mv, a, b = w.span(c); t = w.time(mv, a, b); x = {k: sounding(v, *t).mean() for k, v in w.voices(mv, c.get('voices')).items()}; k = max(x, key=x.get)
    return x[k] < .05, 'all of them silent' if x[k] < .05 else f'{k} sounds {x[k]:.0%} of the time'
def only(w, c):
    mv, a, b = w.span(c); t = w.time(mv, a, b); mine = {k: len(inside(v, *t)) for k, v in w.voices(mv, c['voices']).items()}; every = {k: len(inside(v, *t)) for k, v in w.voices(mv, None).items()}
    named = {w.m[mv].score.voices[w.index(mv, k)] for k in c['voices']}; other = {k: n for k, n in every.items() if k not in named}; al = sum(every.values())
    share = sum(other.values()) / max(1, al); return bool(al) and min(mine.values()) > 0 and share < .03, f'{share:.0%} of the notes come from other voices' + (f' (most: {max(other, key=other.get)})' if share >= .03 else '')
def silence(w, c):
    mv, a, b = w.span(c); t = w.time(mv, a, b); x = np.any([sounding(v, *t) for v in w.voices(mv, None).values()], 0); run = best = 0
    for y in x: run = 0 if y else run + 1; best = max(best, run)
    beat = (w.time(mv, a, a)[1] - w.time(mv, a, a)[0]) / 4; return best * .02 >= max(.25, beat), f'longest silence of everybody: {best * .02:.1f} s'
def _order(w, c, last):
    mv, a, b = w.span(c); t = w.time(mv, a, b); at = []
    for k, v in w.voices(mv, c['voices']).items():
        x = inside(v, *t)
        if not x: return False, f'{k} does not play there'
        at.append((k, next(i for i in range(a, b + 1) if w.time(mv, i, i)[1] - .03 > (x[-1] if last else x[0])[0])))
    bar = [i for _, i in at]; n = len(bar); good = [bar[j] >= bar[i] for i in range(n) for j in range(i + 1, n)]; steps = len(set(bar)); gone = not last or min(bar) < b
    return n >= 3 and steps >= 3 and np.mean(good) >= .8 and gone, ', '.join(f'{k} bar {i}' for k, i in at)
def enter(w, c): return _order(w, c, False)
def leave(w, c): return _order(w, c, True)
def trend(w, c):
    mv, a, b = w.span(c); y = series(w, mv, a, b, w.pitched(mv, c.get('voices')) if c['what'] == 'pitch' else w.voices(mv, c.get('voices')), c['what']); ok = ~np.isnan(y); x = np.arange(len(y))[ok]; y = y[ok]
    if len(y) < 4 or np.ptp(y) == 0: return False, 'no change'
    r = np.corrcoef(np.argsort(np.argsort(x)), np.argsort(np.argsort(y)))[0, 1]; k = max(1, len(y) // 4); p, q = y[:k].mean(), y[-k:].mean(); up = c['direction'] == 'up'
    size = abs(q - p) >= 3 if c['what'] == 'pitch' else max(p, q) >= STEP(c) * max(1e-6, min(p, q)); return (r >= .4 if up else r <= -.4) and bool(size) and (q > p) == up, f'{p:.2g} to {q:.2g}, follows the direction {abs(r):.0%}' if (r > 0) == up else f'{p:.2g} to {q:.2g}, the other way'
def compare(w, c):
    mv, a, b = w.span(c); m2, a2, b2 = w.span(c, 'than_bars') if not c.get('from_movement') else w.span({**c, 'movement': c['from_movement']}, 'than_bars')
    get = lambda m, i, j: np.nanmean(series(w, m, i, j, w.pitched(m, c.get('voices')) if c['what'] == 'pitch' else w.voices(m, c.get('voices')), c['what'])); p, q = get(m2, a2, b2), get(mv, a, b); up = c['direction'] == 'up'
    if np.isnan(p) or np.isnan(q): return False, 'nothing plays in one of the two places'
    return (q - p >= 3 if up else p - q >= 3) if c['what'] == 'pitch' else (q >= STEP(c) * p if up else p >= STEP(c) * q), f'{p:.2g} there, {q:.2g} here'
def _pc(c):
    n = str(c['note']).strip().replace('♭', 'b').replace('♯', '#').replace('-flat', 'b').replace('-sharp', '#'); n = n[:1].upper() + n[1:]
    if n not in PITCH: raise Cannot(f'unknown note "{c["note"]}"')
    return PITCH[n]
def _is(n, c): return abs((n[2] - _pc(c) + 6) % 12 - 6) <= .2      # a quarter tone away is another note
def note_absent(w, c):
    mv, a, b = w.span(c); t = w.time(mv, a, b); ns = [n for v in w.pitched(mv, c.get('voices')).values() for n in inside(v, *t)]; k = sum(_is(n, c) for n in ns)
    return len(ns) >= 12 and k <= .003 * len(ns), f'{k} of {len(ns)} notes'
def note_lands(w, c):
    mv, a, b = w.span(c); t = w.time(mv, a, b); vs = w.pitched(mv, c.get('voices')); hit = [k for k, v in vs.items() if any(_is(n, c) for n in inside(v, *t))]
    return len(hit) >= max(min(2, len(vs)), len(vs) / 2), f'{len(hit)} of {len(vs)} voices play it' + (f': {", ".join(hit)}' if hit else '')
def drift(w, c):
    """the same pattern in two voices, one of them slipping: the distance between them keeps moving in one direction"""
    mv, a, b = w.span(c); x, y = [w.voice(mv, k) for k in c['voices'][:2]]; best = (0, 'they hardly play together there', 0)
    def whole(x, y):
        lag = []; fit = []; H = 64
        for i in range(a, b, 2):
            p, q = slots(w, mv, x, i, i + 1, 32), slots(w, mv, y, i, i + 1, 32)
            if min(p.sum(), q.sum()) < 2 or max(p.mean(), q.mean()) > .9: continue
            r = [np.corrcoef(np.roll(p, s), q)[0, 1] for s in range(H)]; k = int(np.argmax(r)); lag.append(k); fit.append(r[k])
        if len(lag) < 3: return False, 'they hardly play together there', 0
        step = [((q - p + H // 2) % H) - H // 2 for p, q in zip(lag, lag[1:])]; move = [s for s in step if s]; same = max(np.mean(np.array(move) > 0), np.mean(np.array(move) < 0)) if move else 0
        return len(set(lag)) >= 3 and same >= .7 and np.mean(fit) >= .5, f'{len(set(lag))} different distances, {same:.0%} of the steps in one direction, patterns alike {np.mean(fit):.0%}', np.mean(fit) * same
    tries = [whole(x, y)]
    if all('/' not in k and w.is_drum(mv, k) for k in c['voices'][:2]): tries += [whole(w.voice(mv, c['voices'][0] + '/' + d), w.voice(mv, c['voices'][1] + '/' + d)) for d in DRUM]      # two drum kits: one drum is enough
    return max(tries, key=lambda t: (t[0], t[2]))[:2]
def _pair(w, c, f):
    mv, a, b = w.span(c); m2, a2, b2 = w.span(c, 'from_bars'); n = min(b - a, b2 - a2) + 1; get = lambda m, i, names: {(int((n[0] - t[0]) / (t[1] - t[0]) * 16 + .3), round(n[2]) % 12) for t in [w.time(m, i, i)] for v in w.voices(m, names).values() for n in inside(v, *t)}
    X = [get(m2, a2 + i, c.get('from_voices') or c.get('voices')) for i in range(n)]; Y = [get(mv, a + i, c.get('voices')) for i in range(n)]; ok = [i for i in range(n) if X[i] and Y[i]]
    if not any(Y): return 0.0, 0.0, 0
    if not any(X): raise Cannot('nothing plays at the place it is compared with')
    if not ok: return 0.0, 0.0, 0
    hit = np.mean([f(X[i], Y[i]) for i in ok]); luck = np.mean([f(X[i], Y[j]) for i in ok for j in ok if i != j]) if len(ok) > 1 else 0.0; return hit, luck, len(ok)
def fills_gaps(w, c):
    h, l, n = _pair(w, c, lambda x, y: np.mean([t not in {u for u, _ in x} for t, _ in y])); return n >= 2 and h >= .8 and h - l >= .15, 'they never play in the same bars' if not n else f'{h:.0%} of the notes fall in the gaps, {l:.0%} by chance, {n} bars'
def repeats(w, c):
    best = max((_pair(w, c, lambda x, y, s=s: len({(t, (p + s) % 12) for t, p in x} & y) / max(len(x), len(y))) + (s,) for s in range(12)), key=lambda r: r[0]); h, l, n, s = best
    return h >= .5, 'nothing plays there' if not n else f'{h:.0%} the same' + (f' when moved {s} semitones' if s else '') + f', {n} bars'
def slides(w, c):
    mv, a, b = w.span(c); t = w.time(mv, a, b); up = c.get('direction') == 'up'; share = {}
    for k, v in w.pitched(mv, c.get('voices')).items():
        d = np.diff([n[2] for n in inside(v, *t)]); share[k] = float(np.mean((d > .01) & (d < 1.01) if up else (d < -.01) & (d > -1.01))) if len(d) >= 4 else 0.0
    if not share: return False, 'no pitched voice'
    return np.mean([s >= .4 for s in share.values()]) >= .6, ', '.join(f'{k} {s:.0%}' for k, s in share.items()) + ' small steps that way'
def alternates(w, c):
    mv, a, b = w.span(c); n = int(c['every']); vs = w.pitched(mv, c.get('voices')); v = [pcs(w, mv, vs, i) for i in range(a, b + 1)]; cos = lambda p, q: p @ q / (np.linalg.norm(p) * np.linalg.norm(q)) if p.any() and q.any() else np.nan
    if b - a + 1 < 3 * n: raise Cannot('too few bars')
    near = np.nanmean([cos(v[i], v[i + n]) for i in range(len(v) - n)] or [np.nan]); far = np.nanmean([cos(v[i], v[i + 2 * n]) for i in range(len(v) - 2 * n)] or [np.nan]); return bool(far >= .6 and far - near >= .2), f'{far:.0%} alike after {2 * n} bars, {near:.0%} after {n}'
def tempo(w, c):
    mv, a, _ = w.span(c); m = w.m[mv]; t = w.time(mv, a, a)[0]; k = max(i for i, s in enumerate(m.secs) if s[1] <= t + .05); q = m.secs[k][3]; p = m.secs[k - 1][3] if k else None; near = lambda x, y: x is None or y is not None and abs(float(x) - y) <= .04 * y
    return near(c.get('to'), q) and near(c.get('from'), p) and p != q, f'{p and round(p)} to {round(q)}'
def _sound(w, mv):
    if mv not in w.records: raise Cannot('no recording of this movement')
    if mv not in w.cache: w.cache[mv] = Record(w.records[mv])
    return w.cache[mv]
def _bus(r, name, links):
    b = [k[1] for k, n in r.names.items() if k[0] == 'kr' and n.lower() == str(name).lower() and (k in r.writers) == links]
    if not b: raise Cannot(f'the patch has no {"link" if links else "setting"} "{name}"')
    return b
def _heard(r, t, at=None, **k):
    """with and without, over 12 seconds from where it does most"""
    a = max(t[0], min(at if at is not None else t[0], t[1] - 6)); return render.compare(r, a, min(t[1], a + 12), lead=10, **k)
def _dB(d, none): return f'without it the sound differs by {d:.1f} dB' + (f' (two equal renders: {none:.1f} dB)' if none >= .05 else '')
def setting(w, c, hear=True):
    mv, a, b = w.span(c); r = _sound(w, mv); t = w.time(mv, a, b); good = []; say = 'does not move'
    for bus in _bus(r, c['setting'], False):
        ev = r.sets.get(bus, []); at = lambda x: next((v for s, v in reversed(ev) if s <= x), 0.0); p, q = at(t[0] - .1 if a > 1 else .1), at((t[0] + t[1]) / 2 if b - a < 40 else t[1] - .5); hi = max((v for _, v in ev), default=0) - min((v for _, v in ev), default=0)
        if hi > 0 and abs(q - p) >= .15 * hi: good.append((bus, p, q))
    good = [g for g in good if (g[2] > g[1]) == (c.get('direction', 'up') == 'up')]
    if not good: return False, say
    if not hear: return True, ''
    ev = [(abs(v - good[0][1]), s) for s, v in r.sets.get(good[0][0], []) if t[0] <= s < t[1] - 3]; far = max(ev, default=(0, (t[0] + t[1]) / 2)); d = _heard(r, t, at=far[1], hold={g[0]: g[1] for g in good}); return render.real(*d, HEARD), f'{good[0][1]:.3g} to {good[0][2]:.3g}; {_dB(*d)}'
def link(w, c, hear=True):
    mv, a, b = w.span(c); r = _sound(w, mv); t = w.time(mv, a, b); buses = _bus(r, c['link'], True); key = ('live', mv)
    if key not in w.cache: al = [k[1] for k in r.writers if k[0] == 'kr' and k in r.readers]; w.cache[key] = render.activity(r, al)
    on = max(float((w.cache[key][k][int(t[0] * 20):int(t[1] * 20)] > .1).mean()) for k in buses if k in w.cache[key])
    if on <= .02: return False, 'never active there'
    if not hear: return True, ''
    x = w.cache[key][buses[0]][int(t[0] * 20):int(t[1] * 20)]; at = t[0] + int((x > .5 * x.max()).argmax()) / 20 - 1; d = _heard(r, t, at=at, cut=buses); also = ''
    if not render.real(*d, HEARD):                # another link can push the same sounds at the same moment and hide it
        more = [k for k in w.cache[key] if k not in buses and r.readers[('kr', k)].keys() & r.readers[('kr', buses[0])].keys() and (w.cache[key][k][int(at * 20):int(at * 20) + 240] > .1).any()]
        if more: d = _heard(r, t, at=at, cut=buses + more); also = f', together with {", ".join(r.names[("kr", k)] for k in more)}'
    return render.real(*d, HEARD), f'active {on:.0%} of the time{also}; {_dB(*d)}'

TESTS = {f.__name__: f for f in (rest, only, silence, enter, leave, trend, compare, note_absent, note_lands, drift, fills_gaps, repeats, slides, alternates, tempo, setting, link)}

def elsewhere(w, c, n=24, seed=1):
    """the same claim about other places of the same length, and for a note about the other eleven notes"""
    rnd = random.Random(seed); mv, a, b = w.span(c); size = b - a + 1; out = []; total = w.bars(mv)
    if 'note' in c: out += [{**c, 'note': k} for k in ('C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B') if PITCH[k] != _pc(c)]
    if size <= .5 * total:
        free = [i for i in range(1, total - size + 2) if i + size - 1 < a or i > b]; out += [{**c, 'bars': [i, i + size - 1]} for i in rnd.sample(free, min(n, len(free)))]
    elif 'note' not in c: out += [{**c, 'movement': k, 'bars': [1, w.bars(k)]} for k in w.m if k != mv]
    return out

def check(w, c):
    """'holds', 'common' (true, but also at most other places), 'fails' or 'cannot', with the numbers"""
    try:
        f = TESTS[c['kind']]; ok, say = f(w, c)
        if not ok: return 'fails', say, None
        other = []
        for x in elsewhere(w, c):
            try: other.append(bool(f(w, x, hear=False)[0] if f in (setting, link) else f(w, x)[0]))
            except Cannot: pass
        often = float(np.mean(other)) if other else None
        return ('common' if often is not None and often > OFTEN else 'holds'), say, often
    except Cannot as e: return 'cannot', str(e), None
    except (KeyError, ValueError, TypeError) as e: return 'cannot', f'the claim is not complete: {e!r}', None

def faults(w):
    """a line of music without a bar line: a sharp or flat in it stays on for all bars that follow, so notes sound that nobody wrote"""
    return [f'movement {n}: {m.score.open} lines of music have no bar line, so a sharp or flat in them runs on into the next bars' for n, m in w.m.items() if m.score.open > 5]

def nearby(w, c, reach=8):
    """where a claim that fails at its own bars does hold, up to `reach` bars away"""
    if c['kind'] in ('setting', 'link') or 'bars' not in c: return None
    a, b = sorted(map(int, c['bars']))
    if b - a > 40: return None
    for k in sorted(range(-reach, reach + 1), key=abs):
        if k == 0 or a + k < 1 or b + k > w.bars(int(c['movement'])): continue
        x = {**c, 'bars': [a + k, b + k]}; said = check(w, x)
        if said[0] == 'holds': return x['bars'], said[1]
    return None

def facts(w):
    """what a reader needs to point at the right place: voices, sections with their bars, and the patch's settings and links. No results"""
    out = []
    for n, m in w.m.items():
        bar = 1; rows = []
        for (name, a, b, bpm), (_, k) in zip(m.secs, m.score.sections): rows.append(dict(name=name, bars=[bar, bar + k - 1], seconds=[round(a), round(b)], tempo=round(bpm))); bar += k
        r = _sound(w, n) if n in w.records else None; controls = {name for (rate, b), name in r.names.items() if rate == 'kr'} if r else set()
        links = {r.names[k] for k in r.writers if k[0] == 'kr' and k in r.readers} if r else set(); moved = {r.names[('kr', b)] for b, ev in r.sets.items() if ('kr', b) in r.names and len({v for _, v in ev}) > 1} if r else set()
        out.append(dict(movement=n, voices={v: m.score.names.get(v, v) for v in m.score.voices}, sections=rows, settings=sorted(x for x in moved - links if not re.match(r'(cc|pb|mod|press|dyn|direct)', x)), links=sorted(links)))
    return out

def load(path):
    import json, os, paths; from words import Score
    d = json.load(open(path)); at = lambda p: os.path.join(os.path.dirname(os.path.abspath(path)), p); mv = d['movements']
    return Work([notes.Movement(i, Score(at(m['score']), i), paths.sections(at(m['sections'])), notes.read_notes(at(m['notes']))) for i, m in enumerate(mv, 1)], {i: at(m['record']) for i, m in enumerate(mv, 1)})

def _one(job):
    path, claims = job; w = _one.work = getattr(_one, 'work', None) or load(path); out = []
    for c in claims:
        r, say, often = check(w, c); near = nearby(w, c) if r == 'fails' else None; out.append(dict(claim=c, result='moved' if near else r, measured=say if not near else f'{say}; it does hold at bars {near[0][0]}-{near[0][1]}: {near[1]}', often=often))
    return out

if __name__ == '__main__':          # python3 measure.py facts work.json facts.json   |   python3 measure.py check work.json promises.json
    import concurrent.futures, json, os, sys
    what, path, file = sys.argv[1:4]
    if what == 'facts': w = load(path); json.dump(dict(movements=facts(w), faults=faults(w)), open(file, 'w'), indent=1)
    else:
        p = json.load(open(file))
        with concurrent.futures.ProcessPoolExecutor(min(4, os.cpu_count())) as pool: done = list(pool.map(_one, [(path, x['claims']) for x in p]))
        for x, d in zip(p, done): x['checked'] = d
        json.dump(p, open(file, 'w'), indent=1)
