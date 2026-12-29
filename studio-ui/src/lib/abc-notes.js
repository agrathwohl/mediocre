// Reads the notes of one bar, so an edited bar can be heard before it is sent to abc2midi.
// Handles key signatures, accidentals (quarter tones too), chords, ties inside the bar, tuplets, dotted pairs, dynamics and drum maps.
const LETTER = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }, LOUD = { pppp: .12, ppp: .2, pp: .3, p: .42, mp: .52, mf: .62, f: .74, ff: .86, fff: .95, ffff: 1 };
const SHARPS = 'FCGDAEB', MAJOR = { C: 0, G: 1, D: 2, A: 3, E: 4, B: 5, 'F#': 6, 'C#': 7, F: -1, Bb: -2, Eb: -3, Ab: -4, Db: -5, Gb: -6, Cb: -7 };
const MODE = { maj: 0, ion: 0, mix: -1, dor: -2, min: -3, m: -3, aeo: -3, phr: -4, loc: -5, lyd: 1 };

export function keyAccidentals(k = 'C') {
  const m = /^\s*([A-G][#b]?)\s*([a-zA-Z]*)/.exec(k); if (!m) return {};
  const n = (MAJOR[m[1]] ?? 0) + (MODE[m[2] === 'm' ? 'm' : m[2].slice(0, 3).toLowerCase()] ?? 0), acc = {};
  for (let i = 0; i < Math.abs(n); i++) acc[n > 0 ? SHARPS[i] : SHARPS[6 - i]] = Math.sign(n);
  return acc;
}
export function drumMap(abc) {
  const map = {};
  for (const [, note, num] of abc.matchAll(/^\s*%%MIDI\s+drummap\s+(\S+)\s+(\d+)/gm)) map[note] = +num;
  return map;
}
const fraction = (s) => { if (!s) return 1; const m = /^(\d*)(\/*)(\d*)$/.exec(s); return (+(m[1] || 1)) / (m[2] ? (m[3] ? +m[3] : 2 ** m[2].length) : 1); };

// Gives [[start, length, key, loudness]], start and length in L units, and .length = what the bar adds up to
export function readBar(abc, { key = 'C', loud = .62, drums = null } = {}) {
  const acc = { ...keyAccidentals(key) }, notes = []; let at = 0, tie = new Map(), tuplet = null, swing = 1;
  const NOTE = /(\^\^|\^\/|\^|__|_\/|_|=)?([A-Ga-g])([,']*)(\d*\/*\d*)(-?)/y, REST = /([zx])(\d*\/*\d*)/y;
  const put = (m, mult, at0 = 0) => {
    const [, sign = '', letter, octave, length, tied] = m, up = letter.toUpperCase(), name = up + octave + letter;
    let v = sign ? { '^^': 2, '^/': .5, '^': 1, '__': -2, '_/': -.5, '_': -1, '=': 0 }[sign] : acc[name] ?? acc[up] ?? 0;
    if (sign) acc[name] = v;
    let k = 60 + LETTER[up] + (letter === up ? 0 : 12) + v; for (const c of octave) k += c === ',' ? -12 : 12;
    if (drums) k = drums[sign + letter + octave] ?? k;
    const len = fraction(length) * mult, old = tie.get(k);
    const src = [at0 + m.index, at0 + m.index + sign.length + 1 + octave.length];
    if (old) { old[1] += len; old.src.push(src); tie.delete(k); if (tied) tie.set(k, old); }
    else { const n = [at, len, k, loud]; n.src = [src]; notes.push(n); if (tied) tie.set(k, n); }
    return len;
  };
  const step = (len) => { at += len; if (tuplet && --tuplet.left === 0) tuplet = null; };
  const scale = () => { const s = swing; swing = 1; return s * (tuplet?.by ?? 1); };
  for (let i = 0; i < abc.length;) {
    const c = abc[i];
    if (c === '"') { i = abc.indexOf('"', i + 1) + 1 || abc.length; continue; }
    if (c === '!') { const e = abc.indexOf('!', i + 1); if (e < 0) break; loud = LOUD[abc.slice(i + 1, e)] ?? loud; i = e + 1; continue; }
    if (c === '{') { i = abc.indexOf('}', i) + 1 || abc.length; continue; }
    if (c === '%') { i = abc.indexOf('\n', i) + 1 || abc.length; continue; }
    if (c === '[' && /[A-Za-z]:/.test(abc.slice(i + 1, i + 3))) { i = abc.indexOf(']', i) + 1 || abc.length; continue; }
    if (c === '(' && /\d/.test(abc[i + 1])) {
      const m = /^\((\d)(?::(\d*))?(?::(\d*))?/.exec(abc.slice(i)), p = +m[1], q = +m[2] || { 2: 3, 3: 2, 4: 3, 6: 2, 8: 3 }[p] || 2; tuplet = { by: q / p, left: +m[3] || p }; i += m[0].length; continue;
    }
    if (c === '[') {
      const end = abc.indexOf(']', i), tail = /^(\d*\/*\d*)(-?)/.exec(abc.slice(end + 1)); if (end < 0) break;
      const s = scale() * fraction(tail[1]); let first = null; const inside = abc.slice(i + 1, end);
      for (let j = 0; j < inside.length;) { NOTE.lastIndex = j; const m = NOTE.exec(inside); if (!m) { j++; continue; } if (tail[2]) m[5] = '-'; const l = put(m, s, i + 1); first ??= l; j = NOTE.lastIndex; }
      step(first ?? 0); i = end + 1 + tail[0].length; continue;
    }
    if (c === '>' || c === '<') {                                                       // dotted pair: this note and the one before trade time
      const n = /^[<>]+/.exec(abc.slice(i))[0].length, short = 2 ** -n, long = 2 - short, was = c === '>' ? long : short, last = notes.filter((x) => x[0] + x[1] > at - 1e-6);
      for (const x of last) { at += x[1] * (was - 1) / last.length; x[1] *= was; } swing = c === '>' ? short : long; i += n; continue;
    }
    NOTE.lastIndex = REST.lastIndex = i; let m = REST.exec(abc);
    if (m) { step(fraction(m[2]) * scale()); i = REST.lastIndex; continue; }
    m = NOTE.exec(abc); if (m) { step(put(m, scale())); i = NOTE.lastIndex; continue; }
    i++;
  }
  return Object.assign(notes, { total: at, loud });
}

// How a pitch is written: 61 is ^C going up and _D going down, 60.5 is ^/C
const NATURAL = [['C', 0], ['D', 2], ['E', 4], ['F', 5], ['G', 7], ['A', 9], ['B', 11]];
export function spell(k, up = true) {
  const signs = up ? [['=', 0], ['^/', .5], ['^', 1], ['_/', -.5], ['_', -1]] : [['=', 0], ['_/', -.5], ['_', -1], ['^/', .5], ['^', 1]];
  for (const [sign, by] of signs) for (const [l, n] of NATURAL) {
    const o = (k - by - n) / 12 - 5; if (Math.abs(o - Math.round(o)) > 1e-6) continue;
    const oct = Math.round(o); return sign + (oct > 0 ? l.toLowerCase() + "'".repeat(oct - 1) : l + ','.repeat(-oct));
  }
}
// Writes new pitches into a bar and leaves everything else in it as it was. to(key, i) gives the new pitch, or null to take the note out.
export function rewrite(abc, to, opts = {}) {
  const old = readBar(abc, opts), want = old.map((n, i) => to(n[2], i)); let text = abc;
  const write = (notes, which) => { for (const [i, [a, b]] of which.flatMap((i) => notes[i].src.map((x) => [i, x])).sort((x, y) => y[1][0] - x[1][0])) text = text.slice(0, a) + (want[i] == null ? '\u0000' : spell(want[i], want[i] >= old[i][2])) + text.slice(b); };
  write(old, want.flatMap((k, i) => k !== old[i][2] ? [i] : []));
  if (want.includes(null)) text = text.replace(/\[([^\]\u0000]*\u0000[^\]]*)\](\d*\/*\d*-?)/g, (_, inside, len) => { const left = inside.replace(/\u0000\d*\/*\d*-?/g, ''); return /[A-Ga-g]/.test(left) ? `[${left}]${len}` : 'z' + (inside.match(/\u0000(\d*\/*\d*)/)[1] || len.replace('-', '')); }).replace(/(?:!accent!|[.~])*\u0000(\d*\/*\d*)-?/g, 'z$1');
  const now = readBar(text, opts), kept = want.flatMap((k, i) => k == null ? [] : [i]); if (now.length !== kept.length) return text;
  for (const [i, [a, b]] of now.flatMap((n, j) => Math.abs(n[2] - want[kept[j]]) > 1e-6 ? n.src.map((x) => [kept[j], x]) : []).sort((x, y) => y[1][0] - x[1][0])) text = text.slice(0, a) + spell(want[i]) + text.slice(b);   // a sign written earlier in the bar must not change a later note
  return text;
}

// Marks on notes. Each can be written in more than one way
export const MARKS = [['accent', 'Accent', '>', 'Louder at the start of each note'], ['staccato', 'Staccato', '•', 'Each note short'], ['marcato', 'Marcato', '∧', 'Strong and a bit short'], ['tenuto', 'Tenuto', '–', 'Each note held to its full length'], ['slide', 'Slide', '↗', 'Each note slides up from a little below']];
const WAYS = { accent: ['!accent!', '!>!', '!emphasis!', 'L'], staccato: ['!staccato!', '.'], marcato: ['!marcato!', '!^!'], tenuto: ['!tenuto!'], slide: ['!slide!'] };
// on: true puts the mark on every note, false takes it off, null only tells: true when every note has it, false when one has not, undefined when there is no note.
// held: the first note goes on from the bar before, so it does not start here
export function mark(abc, name, on, opts, held) {
  const ways = WAYS[name], LEAD = /(?:!(?:[^!\s]+)!|[.~LHTuvM])*$/, starts = [...new Set(readBar(abc, opts).filter((n) => !(held && n[0] < 1e-6)).map((n) => { const a = n.src[0][0], open = abc.lastIndexOf('[', a), shut = abc.lastIndexOf(']', a); return open > shut && !/^\[[A-Za-z]:/.test(abc.slice(open)) ? open : a; }))].sort((x, y) => y - x);
  const own = (at) => { const lead = LEAD.exec(abc.slice(0, at))[0], list = lead.match(/![^!]+!|./g) || []; return { from: at - lead.length, list }; };
  if (on == null) return starts.length ? starts.every((at) => own(at).list.some((x) => ways.includes(x))) : undefined;
  let text = abc; for (const at of starts) { const { from, list } = own(at), rest = list.filter((x) => !ways.includes(x)); text = text.slice(0, from) + rest.join('') + (on ? ways[0] : '') + text.slice(at); } return text;
}
