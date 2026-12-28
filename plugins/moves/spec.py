"""Turns moves that live in the patch into plugin.json files for the compiler: the synths, how they are joined, and the knobs that were measured.

One plugin holds all moves of a movement that share effects. Nothing is invented: every setting comes from the recording."""
import math, re
from moves import silent, unit

IN, OUT, JOIN, NOWHERE = 16, 0, 24, 46
NOTE = {'midinote', 'freq', 'amp', 'vel', 'sustain', 'gate', 'root', 'gain', 'pan', 'trim'}
WHEELS = {'pbBus', 'modBus', 'pressBus'}
word = lambda n: (lambda t: t[:1].upper() + t[1:])(re.sub(r'([a-z\d])([A-Z])', r'\1 \2', re.sub(r'Bus$', '', n)).lower())
short = lambda x: float('%.4g' % x)

def ports(d, way, rate): return {c for c, use in d.uses.items() if (way, rate) in use}
def is_effect(d): return bool(ports(d, 'reads', 'ar') and ports(d, 'writes', 'ar'))
def chain(p, cast):
    """one instance of every effect in the cast, each after the ones that feed it; the master is left to the DAW"""
    names = {u[0] for u in cast}; same = {}
    for n in p.rec.nodes:
        d = p.rec.synths[n.synth]
        if n.synth in names and unit(p.rec, n) in p.once and is_effect(d) and not any(int(n.args[c]) == 0 for c in ports(d, 'writes', 'ar')): same.setdefault(n.synth, []).append(n)
    takes = {int(ns[0].args[c]) for ns in same.values() for c in ports(p.rec.synths[ns[0].synth], 'reads', 'ar')}      # of many equal channels, the one that feeds the others
    shut = lambda n: sum(int(n.args[c]) in takes for c in silent(p.rec.synths[n.synth], n.args)); first = {k: min(ns, key=shut) for k, ns in same.items()}
    feeds = lambda a, b: a is not b and {int(a.args[c]) for c in ports(p.rec.synths[a.synth], 'writes', 'ar')} & {int(b.args[c]) for c in ports(p.rec.synths[b.synth], 'reads', 'ar')}
    todo = list(first.values()); out = []
    while todo: n = next((n for n in todo if not any(feeds(m, n) for m in todo)), todo[0]); out.append(n); todo.remove(n)
    return out

def value(p, bus, t): return next((v for s, v in reversed(p.rec.sets.get(bus, [])) if s <= t), 0.0)

PLAIN = {'Rev rt60': ('Reverb time', 's'), 'Rev mix': ('Reverb', '')}
def label(arg, hi):
    """name and unit that a person can read"""
    n, unit = PLAIN.get(word(arg), (word(arg), '')); return {'name': n, 'unit': unit or ('Hz' if hi > 1000 else '')}

def usual(p, bus, a, b):
    """the value a setting has for most of the time between a and b"""
    ev = [(a, value(p, bus, a))] + [(t, v) for t, v in p.rec.sets.get(bus, []) if a < t < b] + [(b, 0.0)]; hold = {}
    for (t, v), (u, _) in zip(ev, ev[1:]): hold[v] = hold.get(v, 0) + u - t
    half = sum(hold.values()) / 2; k = 0.0
    for v in sorted(hold):
        k += hold[v]
        if k >= half: return v

def plugin(p, group, work, movement):
    """group: [Move]. Returns plugin.json as a dict, or the reason why these moves are not a plugin"""
    fx = chain(p, sorted({u for m in group for u in m.cast}, key=lambda u: -p.new[u[0]])); links = [m for m in group if m.kind == 'link']; voice = None
    if links:                                                                             # the sound that pushes: the writer of the link that does the most
        m = max(links, key=lambda m: m.score); t = p.secs[m.sections[0]]; waits = lambda u: sum(('reads', 'kr') in use and next(k for k, i in p.rec.synths[u[0]].params.items() if i == c) not in WHEELS for c, use in p.rec.synths[u[0]].uses.items())
        _, name, writers = min(((min(map(waits, w)), -p.alone.get(n, 0)), n, [u for u in w if waits(u) == min(map(waits, w))]) for n, w, _ in m.links)     # one that needs no other sound to start it
        hits = [n for n in p.rec.nodes if n.synth in {u[0] for u in writers} and t[1] <= n.time < t[2]]; voice = hits[len(hits) // 2] if hits else None
    if not fx: return 'no effect in it: only synths that play notes'
    nodes = fx + ([voice] if voice else []); when = max((m.test[0] for m in group), default=0); own = {}; wire = {}; k = max(group, key=lambda m: m.score).sections[0]; stretch = p.secs[k][1:3]
    made = {int(n.args[c]) for n in fx for c in ports(p.rec.synths[n.synth], 'writes', 'ar')}; read = {int(n.args[c]) for n in fx for c in ports(p.rec.synths[n.synth], 'reads', 'ar')}
    names = {}                                                                            # control bus -> one name used by all synths
    for n in nodes:
        d = p.rec.synths[n.synth]; mine = own.setdefault(n.synth, {}); label = {i: k for k, i in d.params.items()}
        for i, k in label.items():
            v = n.args[i]
            if i in d.uses:
                b = int(v)
                if ('reads', 'ar') in d.uses[i]: mine[k] = wire.setdefault(b, JOIN + 2 * len(wire)) if b in made else IN
                elif ('writes', 'ar') in d.uses[i]: mine[k] = wire.setdefault(b, JOIN + 2 * len(wire)) if b in read else (OUT if b not in p.direct else NOWHERE)
                elif k not in WHEELS:
                    if b not in names: names[b] = k if k.endswith('Bus') and k not in names.values() else p.rec.names.get(('kr', b), k)
                    if names[b] != k: mine[k] = names[b]
            elif k not in NOTE and not k.startswith(('buf', 'gain', 'root')) and not k.endswith(('Bus', 'Out')) and v != d.defaults[i]: mine[k] = short(v)
    knobs = []; used = set()
    def knob(controls, start=.5):
        args = [{'arg': names[b], 'from': short(a), 'to': short(z), **({'exp': True} if c == 'exponential' else {})} for b, a, z, c in controls if b in names and b not in used]
        if not args: return
        used.update(b for b, *_ in controls); lead = max(args, key=lambda a: 1 + math.log10(max(a['to'], a['from']) / min(a['to'], a['from'])) if a.get('exp') and min(a['to'], a['from']) > 0 else abs(a['to'] - a['from']) / max(abs(a['to']), abs(a['from']), 1e-9)); i = re.sub(r'Bus$', '', lead['arg'])
        k = {'id': i, **label(lead['arg'], max(args[0]['from'], args[0]['to']) if len(args) == 1 else 0)}
        knobs.append({**k, 'min': 0, 'max': 1, 'def': start, 'args': args} if len(args) > 1 else {**k, 'arg': args[0]['arg'], 'min': min(args[0]['from'], args[0]['to']), 'max': max(args[0]['from'], args[0]['to']), 'def': short(args[0]['from'] + (args[0]['to'] - args[0]['from']) * start)})
        q = knobs[-1]; lo, hi = q['min'], q['max']
        if len(args) == 1 and lo > 0 and hi / lo > 8: mid = math.sqrt(lo * hi); q['skew'] = short(math.log(.5) / math.log((mid - lo) / (hi - lo))); q['def'] = short(mid) if start == .5 else q['def']     # the ear hears ratios: the middle of the knob is the middle to the ear
    number = {v[0]: k[1] for k, v in ((k, (n,)) for k, n in p.rec.names.items() if k[0] == 'kr')}
    for m in group:
        if m.kind == 'path':
            for g, _ in m.knobs: knob([(number[n], a, z, c) for n, a, z, c, _ in g])
    for m in group:                                                                       # what only a jump moves: one knob that takes it away
        if m.kind == 'jump': knob([(b, value(p, b, m.test[0] - 3), value(p, b, m.test[0]), 'straight') for n, *_ in m.knobs[0][0] for b in [number[n]]], start=0)
    linked = {b for m in links for n, *_ in m.links for b in [number[n]]}
    for b, k in names.items():                                                            # any other setting that moves in the piece has its own knob
        v = [x for _, x in p.rec.sets.get(b, [])]
        if b not in used and b not in linked and b not in p.links and len({short(x) for x in v}) >= 3 and p.rec.names.get(('kr', b), '').startswith(('cc', 'dyn', 'direct')) is False: knob([(b, min(v), max(v), 'straight')])
    main = max(fx, key=lambda n: p.new[n.synth]).synth; out = {'code': 'M%d%s' % (movement, ''.join(w[0] for w in re.findall('[A-Z][a-z]+', main))[:2].ljust(2, 'x')), 'from': f'{work}, movement {movement}', 'kind': 'fx'}
    if voice: out.update(voice=voice.synth, wrap=False, strike='every', voices=6, hold=short(voice.args[p.rec.synths[voice.synth].params['sustain']]) if 'sustain' in p.rec.synths[voice.synth].params else 4); knobs.insert(0, {'id': 'every', 'name': 'Every', 'min': 0, 'max': 8, 'def': 2, 'step': 1, 'unit': 'bars'})
    fixed = {k: short(value(p, b, when) if len(p.reads[b]) > 1 else usual(p, b, *stretch)) for b, k in names.items() if b not in used and b not in linked and b not in p.links}
    out.update(fx=[n.synth for n in fx], tail=12, knobs=knobs[:12], fixed=fixed, set={k: v for k, v in own.items() if v}, name=word(re.sub(r'^m\d', '', main)), tagline='', why='')
    if not knobs: return 'nothing in it to turn: its settings stand still in the piece'
    out['morph'] = {'knob': next((k['id'] for k in knobs if 'args' in k), knobs[-1]['id'])}
    return out

def specs(p, moves, work, movement):
    """moves that share effects belong to one plugin. Returns [(moves, plugin.json or reason)]"""
    pool = [m for m in moves if m.kind in ('link', 'path', 'jump')]; done = []
    while pool:
        group = [pool.pop(0)]; mine = {n.synth for n in chain(p, group[0].cast)}
        for m in list(pool):
            if (m.kind == 'link') == (group[0].kind == 'link') and mine & {n.synth for n in chain(p, m.cast)}: group.append(m); pool.remove(m); mine |= {n.synth for n in chain(p, m.cast)}
        done.append((group, plugin(p, group, work, movement)))
    return done
