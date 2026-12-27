"""Reads what a score says in words, and where: every comment line and every text written over the notes, with its movement, section, bar and voice."""
import collections, re

Line = collections.namedtuple('Line', 'text movement section bar voice number')      # sections, bars and lines count from 1
PLACE = re.compile(r'(?:\bseg(?:ment|\.)?\s*(\d+)\s*,?\s*)?\b(?:bars?|bb?\.)\s*(\d+)(?!\d|\s*[-–]\s*\d)', re.I)

def bars(line):
    line = re.sub(r'"[^"]*"|![^!]*!|\[[A-Z]:[^\]]*\]', '', line)
    return sum(int(m[1] or 1) if (m := re.fullmatch(r'Z(\d*)', x.strip())) else 1 for x in re.split(r':?\|+[\]:]?', line) if x.strip(' \\'))

class Score:
    """Sections come from the score's own headings; where it has only one, from the point where the voices start over."""
    def __init__(self, path, movement):
        self.lines = []; self.voices = []; self.names = {}; self.sections = []; self.open = 0; seen = set(); voice = None; at = {}; text = open(path).read().split('\n')
        heads = sum(bool(re.match(r'%\s*SEGMENT\s+\d+', l)) for l in text)
        for n, l in enumerate(text, 1):
            head = re.match(r'%\s*SEGMENT\s+\d+\s*:?\s*(.*)', l); v = re.match(r'\[?V:\s*([^\s\]]+)(?:.*?name="([^"]*)")?', l)
            if head and heads > 1: self.sections.append([head[1], 0]); seen = set(); at = {}; continue
            if v:
                if heads <= 1 and (not self.sections or v[1] in seen): self.sections.append(['', 0]); seen = set(); at = {}
                voice = v[1]; seen.add(voice)
                if voice not in self.voices: self.voices.append(voice)
                if v[2]: self.names[voice] = v[2]
                l = l[l.index(']') + 1:] if l.startswith('[') and ']' in l else ''
                if not l.strip(): continue
            if not self.sections or voice is None or l.startswith('%%') or re.match(r'[A-Zw]:', l): continue
            put = lambda t, b: self.lines.append(Line(t.strip(), movement, len(self.sections), b, voice, n))
            if l.startswith('%'): put(l.lstrip('% '), at.get(voice, 0) + 1); continue
            for m in re.finditer(r'"[\^_<>@]([^"]*)"', l): put(m[1], at.get(voice, 0) + 1 + bars(l[:m.start()]) - (not l[:m.start()].rstrip().endswith('|') and bars(l[:m.start()]) > 0))
            k = bars(l); self.open += bool(k) and '|' not in l
            at[voice] = at.get(voice, 0) + k; self.sections[-1][1] = collections.Counter(at.values()).most_common(1)[0][0]

    def who(self, line):
        """the voice a line is about: one it names, or else the one it is written in"""
        named = [v for v, n in self.names.items() if n and n.lower() in line.text.lower()]
        return max(named, key=lambda v: len(self.names[v])) if named else line.voice

    def places(self, line):
        return [(int(s) if s else line.section, int(b)) for s, b in PLACE.findall(line.text)]

def references(scores):
    """pairs of lines that talk about the same bar of the same voice, one written at that bar and one written somewhere else"""
    home = collections.defaultdict(list); away = []
    for sc in scores:
        for l in sc.lines:
            for s, b in sc.places(l):
                if s > len(sc.sections) and all(s > len(o.sections) for o in scores): continue
                name = sc.names.get(sc.who(l), sc.who(l)); (home[(s, b, name)].append(l) if s == l.section and abs(b - l.bar) <= 1 else away.append(((s, b, name), l)))
    return [(h, l, key) for key, l in away for h in home[key] if (h.movement, h.section) != (l.movement, l.section)]
