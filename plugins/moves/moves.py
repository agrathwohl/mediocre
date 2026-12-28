"""Finds moves: who plays together, how they are wired, what changes, when. Read-only: it never writes to a score or a patch."""
import collections
import numpy as np
import paths, render
from record import shapes, newness

FX = {1: 'instrument with one ageing knob', 2: 'effect set off by another sound or a MIDI note', 3: 'effect that records a phrase and changes it'}
Move = collections.namedtuple('Move', 'kind cast links knobs jumps sections new share score shape test change nothing', defaults=[None])

def unit(rec, n):
    """notes of one voice are one member of the cast; a channel strip or an effect is one each"""
    d = rec.synths[n.synth]; return n.synth, tuple(int(n.args[c]) for c in sorted(d.uses) if any(r == 'ar' for _, r in d.uses[c]))

MATH = {0: np.add, 1: np.subtract, 2: np.multiply, 8: np.less, 9: np.greater, 10: np.less_equal, 11: np.greater_equal, 12: np.minimum, 13: np.maximum}

def _trace(d, args, param):
    """follows every block of one instance. Yields (output block, does this control reach it, is it always silent). None = unknown while it plays"""
    moving = set(d.uses); known = []; wet = []
    for cl, _, special, ins, _ in d.blocks:
        v = [(d.const[o] if u < 0 else args[d.blocks[u][2] + o] if d.blocks[u][0].endswith('Control') and d.blocks[u][2] + o not in moving else known[u]) for u, o in ins]
        w = [u >= 0 and wet[u] for u, _ in ins]; k = None; t = any(w)
        if cl == 'BinaryOpUGen':
            if None not in v and special in MATH: k = float(MATH[special](*v))
            elif special == 2 and 0 in v: k = 0.0
        elif cl in ('Clip', 'Lag', 'DC', 'K2A', 'Sanitize'): k = v[0]
        elif cl in ('LeakDC', 'Limiter', 'HPF', 'LPF', 'RLPF', 'BPF') and v[0] == 0: k = 0.0
        elif cl == 'Select' and v[0] is not None: i = 1 + int(v[0]); k = v[i]; t = w[i]
        elif cl == 'Select' and all(x == 0 for x in v[1:]): k = 0.0
        elif cl in ('In', 'InFeedback'): t = d._control(ins[0]) == d.params[param]
        elif cl in ('Out', 'ReplaceOut', 'XOut', 'OffsetOut'): yield d._control(ins[0]), any(w[1:]), all(x == 0 for x in v[1:])
        known.append(k); wet.append(t and k is None)

def flows(d, args, param):
    """does this control bus reach the synth's output, given how this one instance is set? A zero weight or a closed switch stops it"""
    return any(wet for _, wet, _ in _trace(d, args, param))

def silent(d, args): return {c for c, _, quiet in _trace(d, args, next(iter(d.params))) if quiet}

class Piece:
    def __init__(self, rec, secs, stock):
        self.rec = rec; self.secs = secs; self.new = {k: newness(d, stock) for k, d in rec.synths.items()}
        self.grid, self.tracks = paths.tracks(rec, secs); self.jumps = paths.jumps(self.grid, self.tracks, secs)
        self.groups, self.keep = paths.groups(self.grid, self.tracks, secs, self.jumps)
        self.reads = collections.defaultdict(set); self.writes = collections.defaultdict(set); self.weights = collections.defaultdict(dict)
        self.when = collections.defaultdict(lambda: np.zeros(len(secs), int)); starts = np.array([s[1] for s in secs])
        for n in rec.nodes:
            d = rec.synths[n.synth]; u = unit(rec, n); names = {i: k for k, i in d.params.items()}
            self.when[u][max(0, np.searchsorted(starts, n.time + .05, side='right') - 1)] += 1
            for c, use in d.uses.items():
                b = int(n.args[c])
                if ('reads', 'kr') in use: self.reads[b].add(u); self.weights[b][u] = (n, names.get(c))
                if ('writes', 'kr') in use: self.writes[b].add(u)
        self.once = {u for u in self.when if self.when[u].sum() == 1}
        self.links = [b for b in self.writes if b in self.reads]
        self.live = render.activity(rec, self.links) if self.links else {}

        self.alone = {}                                       # link -> dB it changes when only this link is cut
        self.direct = {int(n.args[c]) for n in rec.nodes for d in [rec.synths[n.synth]] for c, use in d.uses.items() for k in [next(k for k, i in d.params.items() if i == c)] if ('writes', 'ar') in use and k in ('directOut', 'fxOut')}

    def followers(self, bus):
        """who really follows a link: a reader where it reaches the output"""
        return {u for u, (n, p) in self.weights[bus].items() if flows(self.rec.synths[n.synth], n.args, p)}

    def share(self, bus):
        """per section, the share of time a link is doing something"""
        x = self.live[bus]; return np.array([(x[int(a * 20):int(b * 20)] > .1).mean() if int(b * 20) > int(a * 20) else 0 for _, a, b, _ in self.secs])

    def _cast(self, units): return sorted(units, key=lambda u: -self.new[u[0]])
    def _score(self, cast, rare, joins): 
        new = float(np.mean(sorted((self.new[u[0]] for u in cast), reverse=True)[:4])); return new, new * rare * np.log2(1 + joins)

    def from_links(self):
        """links that switch on in the same sections are one move"""
        found = []
        for b in self.links:
            s = self.share(b); on = frozenset(np.flatnonzero(s > .02))
            if on: found.append((on, b))
        for on in {o for o, _ in found}:
            buses = [b for o, b in found if o == on]; writers = set().union(*(self.writes[b] for b in buses)); followers = set().union(*(self.followers(b) for b in buses))
            players = {u for u in writers if any(self.when[u][i] for i in on)}; cast = players | followers
            secs = self.secs; time = sum(secs[i][2] - secs[i][1] for i in on) / secs[-1][2]
            gate = [t.name for t in self.tracks if t.kind == 'control'] and [self.rec.names[('kr', b)] for b, ev in self.rec.sets.items() if b not in self.links and self.reads[b] & players and _only(ev, secs, on)]
            links = [(self.rec.names[('kr', b)], sorted(players & self.writes[b]), sorted(self.followers(b))) for b in buses]
            new, score = self._score(cast, 1 - time, len(cast)); i = max(on, key=lambda i: max(self.share(b)[i] for b in buses)); t = secs[i][1] + 1
            if len(on) > 0 and buses: x = self.live[buses[0]]; seg = x[int(secs[i][1] * 20):int(secs[i][2] * 20)]; t = secs[i][1] + max(0, int(np.argmax(seg > .5 * seg.max())) / 20 - 2)
            yield Move('link', self._cast(cast), links, [], gate, [int(i) for i in sorted(on)], new, time, score, 2, (t, min(t + 20, secs[i][2]), {'cut': buses}), None)

    def from_paths(self):
        """knob groups read by the same effect or strip are one move; notes that travel with a knob belong to it"""
        glob = [[(t, r) for t, r in g if t.kind == 'control' and t.voice is None and t.bus not in self.links] for g in self.groups]
        ride = [[(t, r) for t, r in g if t.kind != 'control' or t.voice is not None] for g in self.groups]
        pool = [i for i, g in enumerate(glob) if len(g) >= 2]; members = {i: set().union(*(self.followers(t.bus) for t, _ in glob[i])) for i in pool}
        while pool:
            box = [pool.pop(0)]; seen = set(members[box[0]]) & self.once
            for j in list(pool):
                if members[j] & seen: box.append(j); pool.remove(j); seen |= members[j] & self.once
            cast = set().union(*(members[i] for i in box)); knobs = []
            for i in box: knobs.append(([_curve(self, t, r) for t, r in glob[i]], [(t.name, t.voice, r) for t, r in ride[i]]))
            far = [abs(np.corrcoef(self.grid[self.keep], t.y[self.keep])[0, 1]) for i in box for t, _ in glob[i]]; drift = float(np.mean(far))
            new, score = self._score(cast, drift, sum(len(glob[i]) for i in box) + len(cast & self.once))
            hold = {t.bus: float(t.raw[self.keep][:30].mean()) for i in box for t, _ in glob[i]}
            dist = sum(np.abs(t.y - np.median(t.y[self.keep][:30])) / np.ptp(t.y) for i in box for t, _ in glob[i]); at = [dist[(self.grid >= a) & (self.grid < b)].mean() if k not in self.jumps else 0 for k, (_, a, b, _) in enumerate(self.secs)]
            k = int(np.argmax(at)); t = self.secs[k][1] + min(8, (self.secs[k][2] - self.secs[k][1]) / 3)
            yield Move('path', self._cast(cast), [], knobs, [self.secs[i][0] for i in self.jumps], [k], new, drift, score, 1, (t, min(t + 20, self.secs[k][2]), {'hold': hold}), None)

    def from_jumps(self):
        """sections where the whole sound is taken away and given back"""
        if not self.jumps: return
        ctl = {t.bus: t for v in self.jumps.values() for t in v}; cast = {u for b in ctl for u in self.followers(b) if u in self.once or self.new[u[0]] > .4}; on = sorted(self.jumps); time = sum(self.secs[i][2] - self.secs[i][1] for i in on) / self.secs[-1][2]
        i = on[0]; a, b = self.secs[i][1:3]; before = (self.grid >= self.secs[i - 1][1]) & (self.grid < self.secs[i - 1][2]); new, score = self._score(cast, 1 - time, len(ctl))
        yield Move('jump', self._cast(cast), [], [([_curve(self, t, 1.0) for t in ctl.values()], [])], [self.secs[k][0] for k in on], on, new, time, score, 3, (a + 1, min(b, a + 21), {'hold': {k: float(np.median(t.raw[before])) for k, t in ctl.items()}}), None)

    def find(self, floor=.5):
        """all moves, best first. Each is played with and without itself; one that changes less than `floor` dB is dropped"""
        out = []
        for m in [*self.from_links(), *self.from_paths(), *self.from_jumps(), *self.from_notes()]:
            if m.test is None: out.append(m); continue
            a, b, change = m.test; got, none = render.compare(self.rec, a, b, **change); out.append(m._replace(change=got, nothing=none))
            if m.kind == 'link' and len(m.links) > 1: self.alone.update({l[0]: render.compare(self.rec, a, b, cut=[k])[0] for l, k in zip(m.links, change['cut'])})
        return sorted((m for m in out if m.change is None or render.real(m.change, m.nothing, floor)), key=lambda m: -m.score), [m for m in out if m.change is not None and not render.real(m.change, m.nothing, floor)]

    def from_notes(self):
        """moves made by the notes alone: everybody stops, voices slide apart, one passage fills only the holes of another"""
        secs = self.secs; rec = self.rec; vs = {}
        for n in rec.nodes:
            d = rec.synths[n.synth]
            if any(u == ('reads', 'ar') for use in d.uses.values() for u in use) or 'sustain' not in d.params: continue
            u = unit(rec, n); vs.setdefault(u[1][0], []).append((n.time, n.time + n.args[d.params['sustain']], u, n))
        if len(vs) < 3: return
        step = .05; on = {v: np.zeros(int(secs[-1][2] / step) + 2, bool) for v in vs}
        for v, ns in vs.items():
            for a, b, _, _ in ns: on[v][int(a / step + .5):max(int(b / step), int(a / step) + 1)] = True
        stack = np.stack(list(on.values())); many = stack.sum(0); cuts = []; w = int(.4 / step); most = max(3, .5 * np.percentile(many, 90)); i = 4
        while i < len(many) - w:
            if many[i - 4] >= most and many[i + 1:i + w].max() == 0: cuts.append(i * step); i += w
            else: i += 1
        sec = lambda t: max(0, int(np.searchsorted([s[1] for s in secs], t + .01, side='right')) - 1)
        if cuts:
            on_ = sorted({sec(t) for t in cuts}); cast = {u for ns in vs.values() for a, b, u, _ in ns if any(a < t + .2 and b > t - .6 for t in cuts)}
            new, score = self._score(cast, 1 - len(on_) / len(secs), len({u[1] for u in cast})); yield Move('cut', self._cast(cast), [], [], ['%d times all voices stop together' % len(cuts)], on_, new, len(on_) / len(secs), score, 3, None, None)
        bend = {v: next((b for p in ('pbBus', 'bendBus') for a, _, u, n in ns[:1] if p in rec.synths[n.synth].params for b in [int(n.args[rec.synths[n.synth].params[p]])]), None) for v, ns in vs.items()}
        rate = {}
        for k, (name, a, b, _) in enumerate(secs):
            for v, bus in bend.items():
                ev = [e for e in rec.sets.get(bus, []) if a - .05 <= e[0] < b and e[0] > 0]; heard = [e for e in ev if on[v][min(len(on[v]) - 1, int(e[0] / step))]]
                if len(heard) >= 4 and heard[-1][0] - heard[0][0] > .2 and np.ptp([e[1] for e in heard]) > .1: rate.setdefault(k, {})[v] = np.polyfit([e[0] - a for e in heard], [e[1] for e in heard], 1)[0]
        rate = {k: r for k, r in rate.items() if len(r) >= 3 and np.ptp(list(r.values())) > .2 * max(map(abs, r.values()))}
        if rate:
            voices = set().union(*rate.values()); cast = {u for v in voices for _, _, u, _ in vs[v]}; new, score = self._score(cast, 1 - len(rate) / len(secs), len(voices)); k = max(rate, key=lambda k: len(rate[k]))
            a, b = secs[k][1:3]; yield Move('slide', self._cast(cast), [], [], ['%d voices slide at different speeds' % len(voices)], sorted(rate), new, len(rate) / len(secs), score, 1, (a + (b - a) / 3, min(b, a + (b - a) / 3 + 20), {'hold': {bend[v]: 0.0 for v in voices}}), None)
        def slots(k): 
            a, b, bpm = secs[k][1:]; g = np.arange(a, b, 15 / bpm); return (stack[:, np.clip((g / step + 1).astype(int), 0, stack.shape[1] - 1)].any(0))
        S = [slots(k) for k in range(len(secs))]
        for j in range(1, len(secs)):
            for i in range(j):
                n = min(len(S[i]), len(S[j]))
                if n < 32 or not .1 < S[i][:n].mean() < .9 or not .1 < S[j][:n].mean() < .9: continue
                r = np.corrcoef(S[i][:n], S[j][:n])[0, 1]
                if r < -.6:
                    cast = {u for ns in vs.values() for a, b, u, _ in ns if secs[i][1] <= a < secs[i][2] or secs[j][1] <= a < secs[j][2]}; new, score = self._score(cast, 1 - 2 / len(secs), len({u[1] for u in cast}))
                    yield Move('negative', self._cast(cast), [], [], ['section %d plays in the holes of section %d (%.2f)' % (j + 1, i + 1, r)], [i, j], new, 2 / len(secs), score, 3, None, None)

def _only(events, secs, on):
    """a control that is up in these sections and down in all others"""
    v = [np.median([e[1] for e in events if e[0] <= (a + b) / 2][-1:] or [0]) for _, a, b, _ in secs]
    inside = [v[i] for i in on]; outside = [x for i, x in enumerate(v) if i not in on]
    return bool(outside) and np.ptp(outside) < 1e-6 and min(abs(x - outside[0]) for x in inside) > 1e-6

def _curve(p, t, r):
    raw = t.raw[p.keep]; near = np.corrcoef(p.grid[p.keep], t.y[p.keep])[0, 1]; a, b = (raw.max(), raw.min()) if near < 0 else (raw.min(), raw.max())
    return t.name, float(a), float(b), 'exponential' if t.log else 'straight', r
