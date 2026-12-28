"""Finds the moves of a finished work and writes them as one page.   python3 find.py work.json out-folder

work.json: {"title", "stock": recording of any patch that uses the stock synths, "movements": [{"title", "record", "sections", "notes", "score", "patch"}], "texts": [other documents]}
record: OSC score for scsynth -N. sections: name, bpm, bars, beats. notes: voice, start, length, pitch, loudness (seconds). score: the .abc file. patch: the .scd file, only needed to print the command that builds a plugin. Paths may be relative to work.json.
It reads these files and writes only into out-folder: moves.json, and out-folder/plugins/<name>/plugin.json for every move that can be a plugin."""
import collections, concurrent.futures, json, os, re, sys
import notes, paths, spec
from moves import FX, Piece
from record import Record, shapes
from words import Score


def cast_words(piece, m):
    count = collections.Counter(re.sub(r'(Fast|Loop)$', '', u[0]) for u in m.cast); return [k if n == 1 else f'{k} x{n}' for k, n in count.most_common()]

def sound_facts(m):
    out = [f'{name}: {", ".join(sorted({u[0] for u in w}))} control {len(f)} others ({", ".join(sorted({u[0] for u in f}))})' for name, w, f in m.links]
    for i, (knob, ride) in enumerate(m.knobs, 1): out.append((f'knob {i}: ' if m.kind == 'path' else 'taken away and given back: ') + ', '.join(f'{n} {a:.3g} to {b:.3g}{" exponential" if c == "exponential" else ""}' for n, a, b, c, _ in knob))
    return out + [str(j) for j in m.jumps]

def sound(job):
    n, rec, secs, stock, title = job
    p = Piece(Record(rec), secs, stock); good, bad = p.find(); row = lambda m: dict(kind=m.kind, movement=n, sections=[i + 1 for i in m.sections], cast=cast_words(p, m), facts=sound_facts(m), score=float(m.score), shape=m.shape, change=m.change and float(m.change), nothing=m.nothing and float(m.nothing))
    return [row(m) for m in good], [row(m) for m in bad], [([good.index(m) for m in g], x) for g, x in spec.specs(p, good, title, n)]

def main(path, out):
    work = json.load(open(path)); at = lambda p: os.path.join(os.path.dirname(os.path.abspath(path)), p); os.makedirs(out, exist_ok=True)
    stock = {x for d in Record(at(work['stock'])).synths.values() for x in shapes(d)}
    mv = [notes.Movement(i, Score(at(m['score']), i), paths.sections(at(m['sections'])), notes.read_notes(at(m['notes']))) for i, m in enumerate(work['movements'], 1)]
    with concurrent.futures.ProcessPoolExecutor(min(4, os.cpu_count())) as pool: done = list(pool.map(sound, [(m.number, at(w['record']), m.secs, stock, work['title']) for m, w in zip(mv, work['movements'])]))
    moves = [x for good, _, _ in done for x in good]; dropped = [x for _, bad, _ in done for x in bad]; real, told = notes.answers(mv)
    for t in real + [t for m in mv for t in notes.turns(m)]:
        same = [x for x in moves if x['movement'] == t.movement and x['kind'] in ('link', 'jump') and len(x['sections']) <= 3 and t.sections[0] in x['sections']]
        if same: same[0]['facts'] += t.facts; same[0]['score'] = max(same[0]['score'], float(t.score)); continue
        moves.append(dict(kind=t.kind, movement=t.movement, sections=t.sections, cast=t.voices, facts=t.facts, score=float(t.score), shape=t.shape, change=None, lines=[[l.movement, l.section, l.bar, l.text] for l in t.lines]))
    moves = sorted((m for m in moves if m['score'] >= .5), key=lambda m: -m['score'])
    made = set()
    for i, m in enumerate(moves, 1):
        s = mv[m['movement'] - 1]; m['id'] = i; m['where'] = [s.secs[k - 1][0] for k in m['sections']]; m['time'] = [round(s.secs[m['sections'][0] - 1][1]), round(s.secs[m['sections'][-1] - 1][2])]
        if 'lines' not in m or not m['lines']: m['lines'] = sorted(([l.movement, l.section, l.bar, l.text] for l in s.score.lines if l.section in m['sections'][-3:]), key=lambda l: -len(l[3]))[:14]
    json.dump(dict(title=work['title'], movements=[m['title'] for m in work['movements']], texts=[at(t) for t in work.get('texts', [])] + [at(m['score']) for m in work['movements']], moves=moves, dropped=dropped, told=[t.facts for t in told], shapes=FX), open(os.path.join(out, 'moves.json'), 'w'), indent=1)
    for m in moves: print(f"{m['id']:2d} {m['score']:.2f} {m['kind']:6s} movement {m['movement']} section {m['sections']} {m['where'][0][:44]} | {len(m['cast'])} | {'; '.join(m['facts'])[:230]}{'' if m['change'] is None else ' | %.1f dB' % m['change']}")
    for m, w, (good, _, plugins) in zip(mv, work['movements'], done):
        for own, x in plugins:
            what = f"{', '.join(good[i]['kind'] + ' at section ' + str(good[i]['sections'][0]) for i in own)} of movement {m.number}"
            if isinstance(x, str): print(f'no plugin from {what}: {x}'); continue
            code = x['code'].lower(); folder = os.path.join(out, 'plugins', code); n = 2
            while os.path.exists(folder) and folder in made: folder = os.path.join(out, 'plugins', f'{code}-{n}'); n += 1
            made.add(folder); os.makedirs(folder, exist_ok=True); json.dump(x, open(os.path.join(folder, 'plugin.json'), 'w'), indent=1); units = ([x['voice']] if 'voice' in x else []) + x['fx']
            print(f"plugin from {what}:\n  node plugins/generate/index.js --scd {at(w['patch']) if 'patch' in w else '<patch.scd>'} --synth {units[0]}{' --fx ' + ','.join(units[1:]) if units[1:] else ''} -o {folder}")
    print(len(dropped), 'dropped because they change almost nothing;', len(told), 'only in the words')

if __name__ == '__main__': main(*sys.argv[1:3])
