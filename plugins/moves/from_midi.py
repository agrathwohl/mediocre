"""Makes the two small tables that find.py and measure.py read, from a score and its MIDI file.   python3 from_midi.py score.abc file.mid out

Writes out_segs.tsv (section, tempo, bars, beats) and out_notes.tsv (voice, start, length, pitch, loudness; seconds)."""
import struct, sys
from words import Score

def read(path):
    """tempo changes, meter changes, and the notes of every track that has notes, all in beats"""
    d = open(path, 'rb').read(); count, div = struct.unpack('>HH', d[10:14]); p = 14; tempo = []; meter = []; tracks = []
    for _ in range(count):
        q = p + 8; p = end = q + struct.unpack('>I', d[p + 4:p + 8])[0]; t = run = 0; on = {}; notes = []
        def number():
            nonlocal q
            v = 0
            while True:
                b = d[q]; q += 1; v = v << 7 | b & 127
                if b < 128: return v
        while q < end:
            t += number(); s = d[q]
            if s & 128: q += 1; run = s if s < 0xf0 else run
            else: s = run
            if s == 255:
                kind = d[q]; q += 1; n = number(); x = d[q:q + n]; q += n
                if kind == 0x51: tempo.append((t / div, 60e6 / int.from_bytes(x, 'big')))
                if kind == 0x58: meter.append((t / div, x[0] * 4 / 2 ** x[1]))
            elif s in (0xf0, 0xf7): n = number(); q += n
            else:
                key = d[q]; q += 1; loud = 0
                if s >> 4 not in (12, 13): loud = d[q]; q += 1
                if s >> 4 == 9 and loud: on.setdefault(key, []).append((t, loud))
                elif s >> 4 in (8, 9) and on.get(key): a, v = on[key].pop(0); notes.append((a / div, max(.01, (t - a) / div), key, v / 127))
        notes += [(a / div, .1, k, v / 127) for k, xs in on.items() for a, v in xs]      # drums often have no end
        tracks.append(sorted(notes))
    return sorted(tempo), sorted(meter), tracks

def main(score, midi, out):
    s = Score(score, 1); tempo, meter, tracks = read(midi); at = lambda xs, b, other: next((v for t, v in reversed(xs) if t <= b + .02), other)
    voices = tracks[1:] if len(tracks) > len(s.voices) else tracks; rows = []; start = beat = 0.0; begin = []
    for name, bars in s.sections:
        first = beat; bpm = at(tempo, beat, 120.0)
        for _ in range(bars): beat += at(meter, beat, 4.0)
        begin.append((first, start, bpm)); rows.append((name, bpm, bars, beat - first)); start += (beat - first) * 60 / bpm
    def seconds(b): f, t, bpm = next((x for x in reversed(begin) if x[0] <= b + .02), begin[0]); return t + (b - f) * 60 / bpm
    with open(out + '_segs.tsv', 'w') as f: f.writelines(f'{n}\t{q:.3f}\t{k}\t{b:g}\n' for n, q, k, b in rows)
    with open(out + '_notes.tsv', 'w') as f: f.writelines(f'{v}\t{max(0, seconds(a)):.4f}\t{seconds(a + l) - seconds(a):.4f}\t{k}\t{u:.4f}\n' for v, ns in enumerate(voices) for a, l, k, u in ns)
    print(f'{len(rows)} sections, {sum(r[2] for r in rows)} bars, {start:.0f} s, {sum(map(len, voices))} notes in {len(voices)} voices')

if __name__ == '__main__': main(*sys.argv[1:4])
