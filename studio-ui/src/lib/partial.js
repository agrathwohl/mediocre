// Reads an answer that is still being written. A cut JSON text is closed where it stops, so what is there can be shown at once.
export function readCut(text) {
  const t = text.trimStart(); if (!/^[{[]/.test(t)) return null; const open = []; let inside = false, skip = false, safe = 0, safeOpen = [];
  for (let i = 0; i < t.length; i++) {
    const c = t[i]; if (skip) { skip = false; continue; }
    if (inside) { if (c === '\\') skip = true; else if (c === '"') inside = false; continue; }
    if (c === '"') inside = true; else if (c === '{' || c === '[') { open.push(c === '{' ? '}' : ']'); safe = i + 1; safeOpen = [...open]; } else if (c === '}' || c === ']') { open.pop(); safe = i + 1; safeOpen = [...open]; } else if (c === ',') { safe = i; safeOpen = [...open]; }
  }
  const close = (s, o) => s + [...o].reverse().join('');
  if (inside) { const s = t.replace(/\\(u[0-9a-fA-F]{0,3})?$/, ''); try { return JSON.parse(close(`${s}"`, open)); } catch { /* it was a name, not a value */ } }
  else try { return JSON.parse(close(t, open)); } catch { /* it stops in the middle of a value */ }
  try { return JSON.parse(close(t.slice(0, safe), safeOpen)); } catch { return null; }
}
// The bars of each voice in an answer with notes: as an object, or as ABC text with [V:id] lines. Gives { meter, unit, key, voices: [{ id, bars }] }, the last bar can be half there
export function readNotes(text) {
  const o = readCut(text), a = o?.final ?? o; const cut = (s) => s.replace(/^\s*\|+:?/, '').split(/:?\|+[\]:]?/).map((b) => b.trim()).filter((b, i, l) => b || i < l.length - 1).filter(Boolean);
  if (a) return { meter: a.meter, unit: a.defaultNoteLength, key: a.key, voices: (a.voices || []).filter((v) => v?.id).map((v) => ({ id: String(v.id), name: v.name, bars: cut([v.notes].flat().filter(Boolean).join(' | ')) })) };
  const voices = [], by = {}; let at = null; const head = (k) => new RegExp(`^${k}:\\s*(.+)$`, 'm').exec(text)?.[1].trim();
  for (const line of text.split('\n')) { if (/^\s*(%|w:|[A-UW-Z]:)/.test(line)) continue; let rest = line; const v = /^\s*(?:\[V:\s*([^\s\]]+)([^\]]*)\]|V:\s*(\S+)(.*))/.exec(line); if (v) { const id = v[1] || v[3]; at = by[id] ??= (voices.push({ id, name: /name="([^"]*)"/.exec(v[2] || v[4] || '')?.[1], text: '' }), voices.at(-1)); rest = v[1] ? line.slice(v[0].length) : ''; } if (at) at.text += ` ${rest}`; }
  return { meter: head('M'), unit: head('L'), key: head('K'), voices: voices.map((v) => ({ id: v.id, name: v.name, bars: cut(v.text) })) };
}
// The words of an answer that people can read: the long texts in it, without names and brackets
export function readWords(text) {
  const o = readCut(text); if (!o) return /^\s*[{[]/.test(text) ? '' : text; const out = [], walk = (v) => { if (typeof v === 'string') { if (v.length > 24 && /\s/.test(v)) out.push(v); } else if (v && typeof v === 'object') Object.values(v).forEach(walk); }; walk(o); return out.join('\n\n');
}
