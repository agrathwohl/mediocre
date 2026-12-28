"""Reads an offline recording of a patch (an OSC score for scsynth -N): the synths it starts, how they are wired, and every control it moves."""
import collections, struct

Node = collections.namedtuple('Node', 'time synth id args')
CODES = {4: '/n_order', 5: '/d_recv', 9: '/s_new', 11: '/n_free', 12: '/n_run', 14: '/n_map', 15: '/n_set', 21: '/g_new', 24: '/g_freeAll', 25: '/c_set', 63: '/p_new'}

def _text(b, i):
    e = b.index(b'\0', i)
    return b[i:e].decode('latin1'), (e + 4) & ~3

def _message(m):
    if m[0] == 0: name, i = CODES.get(m[3], str(m[3])), 4
    else: name, i = _text(m, 0)
    tags, i = _text(m, i); values = []
    for t in tags[1:]:
        if t in 'if': values.append(struct.unpack('>' + t, m[i:i + 4])[0]); i += 4
        elif t == 'd': values.append(struct.unpack('>d', m[i:i + 8])[0]); i += 8
        elif t == 's': v, i = _text(m, i); values.append(v)
        elif t == 'b': n = struct.unpack('>i', m[i:i + 4])[0]; values.append(m[i + 4:i + 4 + n]); i += 4 + ((n + 3) & ~3)
    return name, values

def bundles(path):
    """(seconds, [raw messages]) in file order"""
    b = open(path, 'rb').read(); i = 0
    while i < len(b):
        n = struct.unpack('>i', b[i:i + 4])[0]; p = b[i + 4:i + 4 + n]; i += 4 + n
        hi, lo = struct.unpack('>II', p[8:16]); j = 16; out = []
        while j < n: k = struct.unpack('>i', p[j:j + 4])[0]; out.append(p[j + 4:j + 4 + k]); j += 4 + k
        yield hi + lo / 2**32, out

class Synth:
    """One compiled SynthDef: controls, blocks, and what each control is used for."""
    def __init__(self, b, i):
        def num(f, n):
            nonlocal i
            v = struct.unpack('>' + f, b[i:i + n]); i += n
            return v[0] if len(v) == 1 else v
        def word():
            nonlocal i
            n = b[i]; i += 1 + n
            return b[i - n:i].decode('latin1')
        self.name = word(); self.const = [num('f', 4) for _ in range(num('i', 4))]
        self.defaults = [num('f', 4) for _ in range(num('i', 4))]; self.params = {}
        for _ in range(num('i', 4)): w = word(); self.params[w] = num('i', 4)
        self.blocks = []
        for _ in range(num('i', 4)):
            cl = word(); rate, ni, no, special = num('biih', 11)
            ins = [num('ii', 8) for _ in range(ni)]; outs = [num('b', 1) for _ in range(no)]
            self.blocks.append((cl, rate, special, ins, len(outs)))
        for _ in range(num('h', 2)): word(); num('%df' % len(self.defaults), 4 * len(self.defaults))
        self.end = i
        self.uses = self._uses()
    def _control(self, src):
        """the control that feeds this input, seen through smoothing and arithmetic with constants"""
        u, o = src
        while u >= 0:
            cl, _, special, ins, _ = self.blocks[u]
            if cl in ('Control', 'TrigControl', 'LagControl', 'AudioControl'): return special + o
            live = [x for x in ins if x[0] >= 0]
            if cl not in ('BinaryOpUGen', 'UnaryOpUGen', 'MulAdd', 'Lag', 'Clip') or len(live) != 1: return None
            u, o = live[0]
        return None
    def _uses(self):
        """control index -> set of (reads|writes, kr|ar): the buses it points at"""
        uses = collections.defaultdict(set)
        for cl, rate, _, ins, _ in self.blocks:
            if cl in ('In', 'InFeedback', 'ReplaceOut', 'Out', 'XOut', 'OffsetOut'):
                c = self._control(ins[0])
                if c is not None: uses[c].add(('reads' if cl.startswith('In') else 'writes', 'ar' if rate == 2 else 'kr'))
        return dict(uses)

class Record:
    def __init__(self, path):
        self.path = path; self.synths = {}; self.nodes = []; self.sets = collections.defaultdict(list); self.length = 0
        for t, messages in bundles(path):
            self.length = max(self.length, t)
            for m in messages:
                name, v = _message(m)
                if name == '/d_recv':
                    n = struct.unpack('>h', v[0][8:10])[0]; i = 10
                    for _ in range(n): d = Synth(v[0], i); self.synths[d.name] = d; i = d.end
                elif name == '/s_new': self.nodes.append(Node(t, v[0], v[1], self._args(v[0], v[4:])))
                elif name == '/c_set':
                    for k in range(0, len(v) - 1, 2): self.sets[int(v[k])].append((t, float(v[k + 1])))
        self.wire()
    def _args(self, name, v):
        d = self.synths[name]; a = list(d.defaults)
        for k in range(0, len(v) - 1, 2):
            i = d.params.get(v[k]) if isinstance(v[k], str) else int(v[k])
            if i is not None and i < len(a) and isinstance(v[k + 1], (int, float)): a[i] = v[k + 1]
        return a
    def wire(self):
        """bus -> the synths that write and read it. Buses are ('kr'|'ar', number)."""
        self.writers = collections.defaultdict(collections.Counter); self.readers = collections.defaultdict(collections.Counter)
        names = collections.defaultdict(collections.Counter)
        for n in self.nodes:
            d = self.synths[n.synth]; label = {i: k for k, i in d.params.items()}
            for c, use in d.uses.items():
                for way, rate in use:
                    bus = (rate, int(n.args[c])); (self.writers if way == 'writes' else self.readers)[bus][n.synth] += 1
                    if way == 'reads': names[bus][label.get(c, '?')] += 1
        self.names = {b: c.most_common(1)[0][0] for b, c in names.items()}

def shapes(d, depth=1):
    """one hash per block for the graph around it, blind to numbers: two synths built the same way share them"""
    h = [(cl, rate, special if 'OpUGen' in cl else 0) for cl, rate, special, _, _ in d.blocks]
    for _ in range(depth): h = [hash((h[i], tuple(h[u] if u >= 0 else 'number' for u, _ in b[3]))) for i, b in enumerate(d.blocks)]
    return [x for x, b in zip(h, d.blocks) if b[0] not in ('Control', 'LagControl', 'TrigControl')]

def newness(d, stock):
    """share of a synth's blocks that no stock synth has: 0 = stock, 1 = nothing like it"""
    s = shapes(d); return sum(x not in stock for x in s) / max(1, len(s))
