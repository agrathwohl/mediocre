"""Takes the knobs that nobody can hear out of a plugin folder, and sets its output level.   python3 live_knobs.py folder

It builds the plugin's sound engine, turns every knob from one end to the other and measures the difference. A knob below LEAST becomes a fixed setting at its present value.
An effect with its knobs at their start values comes out as loud as it went in. The knob that changes the sound most moves the window. Run it before generate/index.js, so that the name and the text speak only of knobs that work."""
import json, os, subprocess, sys, tempfile
LEAST = .05           # dB, averaged over 12 seconds and 6 bands; a knob that does nothing measures 0.00

def main(folder):
    top = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'); at = lambda *p: os.path.join(top, *p); path = os.path.join(folder, 'plugin.json')
    with tempfile.TemporaryDirectory() as tmp:
        subprocess.run(['python3', at('compiler/bind.py'), folder, tmp], check=True)
        subprocess.run(['g++', '-std=c++20', '-O2', '-w', '-I' + tmp, '-I' + at('compiler'), '-I' + at('engine'), '-I' + at('tests'), at('tests/knobs_test.cpp'), '-o', tmp + '/test'], check=True)
        heard = {k: float(v) for k, v in map(str.split, subprocess.run([tmp + '/test', folder], check=True, stdout=subprocess.PIPE, text=True).stdout.splitlines())}
    d = json.load(open(path)); keep = []
    for k in d['knobs']:
        print(f"{k['name']}: {heard[k['id']]:.2f} dB" + ('' if heard[k['id']] >= LEAST else ', taken out'))
        if heard[k['id']] >= LEAST: keep.append(k); continue
        u = (k['def'] - k['min']) / (k['max'] - k['min'])
        for a in k.get('args', [k] if 'arg' in k else []): d.setdefault('fixed', {})[a['arg']] = k['def'] if a is k else float('%.4g' % (a['from'] * (a['to'] / a['from']) ** u if a.get('exp') else a['from'] + (a['to'] - a['from']) * u))
    d['knobs'] = keep
    if '=' in heard and not d.get('voice'): d['level'] = float('%.3g' % (d.get('level', 1) * 10 ** (-heard['='] / 20))); print(f"level: it came out {heard['=']:+.1f} dB louder than it went in, now the same")
    if keep: d['morph'] = {**d.get('morph', {}), 'knob': max((k for k in keep if 'step' not in k), key=lambda k: heard[k['id']], default=keep[0])['id']}
    json.dump(d, open(path, 'w'), indent=1)

if __name__ == '__main__': main(sys.argv[1])
