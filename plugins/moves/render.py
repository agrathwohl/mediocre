"""Renders parts of a recording again, changed: to see when a link is active, and to hear a passage with and without something."""
import os, struct, subprocess, sys, tempfile
import numpy as np
from record import bundles, _message, CODES

SILENT = 4095          # a control bus nothing writes to
RATE = 48000

def _pad(b): return b + b'\0' * (4 - len(b) % 4)
def message(name, *v):
    tags = ',' + ''.join('s' if isinstance(x, str) else 'b' if isinstance(x, bytes) else 'f' if isinstance(x, float) else 'i' for x in v); out = _pad(name.encode()) + _pad(tags.encode())
    for x in v: out += _pad(x.encode()) if isinstance(x, str) else struct.pack('>i', len(x)) + x + b'\0' * (-len(x) % 4) if isinstance(x, bytes) else struct.pack('>f' if isinstance(x, float) else '>i', x)
    return out

def monitor():
    """a SynthDef that sends one control bus to one output channel"""
    w = lambda s: bytes([len(s)]) + s.encode(); block = lambda cl, rate, ins, outs: w(cl) + struct.pack('>biih', rate, len(ins), len(outs), 0) + b''.join(struct.pack('>ii', *i) for i in ins) + bytes(outs)
    d = w('movesMonitor') + struct.pack('>i', 0) + struct.pack('>iff', 2, 0, 0) + struct.pack('>i', 2) + w('bus') + struct.pack('>i', 0) + w('out') + struct.pack('>i', 1)
    d += struct.pack('>i', 4) + block('Control', 0, [], [0, 0]) + block('In', 1, [(0, 0)], [1]) + block('K2A', 2, [(1, 0)], [2]) + block('Out', 2, [(0, 1), (2, 0)], []) + struct.pack('>h', 0)
    return b'SCgf' + struct.pack('>ih', 2, 1) + d

def seed():
    """a SynthDef that starts the server's random numbers at a fixed place. Without it hiss and wobble differ from render to render, and nothing can be compared"""
    w = lambda s: bytes([len(s)]) + s.encode(); d = w('movesSeed') + struct.pack('>iff', 2, 1.0, 1234.0) + struct.pack('>iii', 0, 0, 1)
    return b'SCgf' + struct.pack('>ih', 2, 1) + d + w('RandSeed') + struct.pack('>biih', 1, 2, 1, 0) + struct.pack('>iiii', -1, 0, -1, 1) + bytes([1]) + struct.pack('>h', 0)

def write(path, items, end):
    with open(path, 'wb') as f:
        for t, ms in [(0.0, [message('/d_recv', seed())]), (0.0, [message('/s_new', 'movesSeed', 900999, 0, 0)])] + items + [(end, [message('/c_set', SILENT, 0.0)])]:
            b = b'#bundle\0' + struct.pack('>II', int(t), int((t % 1) * 2**32)) + b''.join(struct.pack('>i', len(m)) + m for m in ms); f.write(struct.pack('>i', len(b)) + b)

def play(items, end, channels):
    d = tempfile.mkdtemp(prefix='moves'); osc, wav = d + '/a.osc', d + '/a.wav'; write(osc, items, end)
    log = open(d + '/log', 'w'); subprocess.run(['scsynth', '-N', osc, '_', wav, str(RATE), 'W64', 'float', '-a', '512', '-i', '2', '-o', str(channels), '-c', '4096', '-b', '2048', '-n', '8192', '-z', '64', '-m', '1048576', '-w', '512'], stdout=log, stderr=log, check=True)
    log.close(); wrong = {l.strip() for l in open(d + '/log') if 'FAILURE' in l or 'ERROR' in l}
    if wrong: print(f'scsynth: {len(wrong)} kinds of error, first: {sorted(wrong)[0]}', file=sys.stderr)
    b = open(wav, 'rb').read(); i = b.index(b'data\xf3\xac\xd3\x11') + 24; x = np.frombuffer(b[i:len(b) - (len(b) - i) % (4 * channels)], '<f4').reshape(-1, channels).copy()
    for f in (osc, wav, d + '/log'): os.remove(f)
    os.rmdir(d); return x

def activity(rec, buses, step=.05):
    """what each linking control bus really carries over the whole movement, from the synths that write it alone"""
    who = set().union(*(rec.writers[('kr', b)] for b in buses)); items = []; quiet = {}
    for t, ms in bundles(rec.path):
        keep = []
        for m in ms:
            name, v = _message(m)
            if name != '/s_new' or v[0] in who: keep.append(m)
        if keep: items.append((t, keep))
    items.append((items[0][0], [message('/d_recv', monitor())] + [message('/s_new', 'movesMonitor', 900000 + i, 1, 0, 'bus', b, 'out', i) for i, b in enumerate(buses)]))
    items.sort(key=lambda x: x[0]); x = play(items, rec.length, len(buses)); n = int(step * RATE)
    return {b: x[:len(x) // n * n, i].reshape(-1, n).max(1) for i, b in enumerate(buses)}

def passage(rec, a, b, lead=20.0, cut=(), hold=None):
    """the OSC of a to b seconds, after `lead` seconds to settle. cut: links to disconnect. hold: control bus -> fixed value"""
    hold = hold or {}; start = max(0, a - lead); first = []; items = []; state = {}
    def change(m):
        name, v = _message(m)
        if name == '/s_new':
            d = rec.synths[v[0]]; ends = {}
            for c, use in d.uses.items():
                if ('reads', 'kr') in use: ends[c] = 1
            back = {i: k for k, i in d.params.items()}; args = rec._args(v[0], v[4:]); extra = []
            for c in ends:
                if int(args[c]) in cut: extra += [back[c], float(SILENT)]
            return message('/s_new', *v, *extra) if extra else m
        if name == '/c_set' and any(int(k) in hold for k in v[::2]):
            v = [float(hold[int(v[i - 1])]) if i % 2 and int(v[i - 1]) in hold else x for i, x in enumerate(v)]; return message('/c_set', *[int(x) if i % 2 == 0 else float(x) for i, x in enumerate(v)])
        return m
    for t, ms in bundles(rec.path):
        if t > b: break
        for m in ms:
            name, v = _message(m)
            if t == 0: first.append(change(m))
            elif t < start:
                if name == '/c_set':
                    for i in range(0, len(v) - 1, 2): state[int(v[i])] = float(v[i + 1])
            else: items.append((t - start, [change(m)]))
    state.update({k: v for k, v in hold.items()})
    return [(0.0, [m]) for m in first] + ([(0.0, [message('/c_set', *[y for kv in sorted(state.items()) for y in kv])])] if state else []) + items, b - start, a - start

def bands(x, first):
    """level in dB, per half second and third of an octave, of the stereo mix after `first` seconds"""
    y = x[int(first * RATE):, :2].sum(1); n = RATE // 2; y = y[:len(y) // n * n].reshape(-1, n) * np.hanning(n); p = np.abs(np.fft.rfft(y)) ** 2 / n ** 2
    f = np.fft.rfftfreq(n, 1 / RATE); e = 25 * 2 ** (np.arange(29) / 3)
    return 10 * np.log10(np.stack([p[:, (f >= lo) & (f < hi)].sum(1) for lo, hi in zip(e, e[1:])], 1) + 1e-12)

def difference(a, b):
    """average change in dB over the bands that can be heard in either version (within 50 dB of the loudest)"""
    n = min(len(a), len(b)); a, b = a[:n], b[:n]; loud = np.maximum(a, b) > max(a.max(), b.max()) - 50
    return float(np.abs(np.maximum(a, a.max() - 60) - np.maximum(b, a.max() - 60))[loud].mean()) if loud.any() else 0.0

def compare(rec, a, b, lead=20.0, **change):
    """(dB between the passage with and without the change, dB between two renders with no change). Some filters make their own random hiss that no seed reaches, so the second number is what counts as nothing"""
    def hear(**k): items, end, first = passage(rec, a, b, lead, **k); return bands(play(items, end, 16), first)
    whole = hear(); return difference(whole, hear(**change)), difference(whole, hear())

def real(change, nothing, floor=.5): return change >= max(floor, 2 * nothing)
