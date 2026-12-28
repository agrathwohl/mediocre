// Shows the text a model writes (headings, lists, bold, code, tables) as a page. Everything goes through html``, so nothing in the text can become markup.
import { html } from './element.js';
const words = (t) => { const out = [], re = /\*\*(.+?)\*\*|`([^`]+)`|(?<![\w*])\*([^*\s][^*]*?)\*(?!\w)|(?<!\w)_([^_\s][^_]*?)_(?!\w)/g; let at = 0, m; while (m = re.exec(t)) { out.push(t.slice(at, m.index)); out.push(m[1] ? html`<b>${words(m[1])}</b>` : m[2] ? html`<code>${m[2]}</code>` : html`<i>${m[3] || m[4]}</i>`); at = re.lastIndex; } out.push(t.slice(at)); return out; };
export function prose(text, id = 'p') {
  const lines = String(text || '').replace(/\r/g, '').split('\n'), out = [], heads = []; let i = 0;
  const item = /^(\s*)(?:[-*•]|(\d+)[.)])\s+(.*)$/, list = (deep) => { const items = [], first = item.exec(lines[i]), num = !!first[2]; while (i < lines.length) { const m = item.exec(lines[i]); if (!m || m[1].length < deep) break; if (m[1].length > deep) { items.at(-1).push(list(m[1].length)); continue; } i++; let t = m[3]; while (i < lines.length && lines[i].trim() && !item.test(lines[i]) && /^\s+/.test(lines[i])) t += ' ' + lines[i++].trim(); items.push([words(t)]); } return num ? html`<ol start="${first[2]}">${items.map((x) => html`<li>${x}</li>`)}</ol>` : html`<ul>${items.map((x) => html`<li>${x}</li>`)}</ul>`; };
  while (i < lines.length) {
    const l = lines[i]; let m;
    if (!l.trim()) { i++; continue; }
    if (m = /^(#{1,6})\s+(.*?)\s*#*$/.exec(l)) { const n = heads.length, plain = m[2].replace(/[*_`]/g, ''); heads.push({ id: `${id}-${n}`, text: plain, deep: m[1].length }); out.push(m[1].length < 3 ? html`<h3 id="${id}-${n}" tabindex="-1">${words(m[2])}</h3>` : html`<h4 id="${id}-${n}" tabindex="-1">${words(m[2])}</h4>`); i++; continue; }
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(l)) { i++; continue; }
    if (/^\s*```/.test(l)) { const code = []; i++; while (i < lines.length && !/^\s*```/.test(lines[i])) code.push(lines[i++]); i++; out.push(html`<pre>${code.join('\n')}</pre>`); continue; }
    if (/^\s*\|.*\|\s*$/.test(l)) { const rows = []; while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) rows.push(lines[i++].trim().slice(1, -1).split('|').map((c) => c.trim())); const body = rows.filter((r) => !r.every((c) => /^:?-+:?$/.test(c))); out.push(html`<div class="wide"><table>${body.map((r, n) => html`<tr>${r.map((c) => n ? html`<td>${words(c)}</td>` : html`<th>${words(c)}</th>`)}</tr>`)}</table></div>`); continue; }
    if (item.test(l)) { out.push(list(item.exec(l)[1].length)); continue; }
    if (/^>\s?/.test(l)) { const q = []; while (i < lines.length && /^>\s?/.test(lines[i])) q.push(lines[i++].replace(/^>\s?/, '')); out.push(html`<blockquote>${words(q.join(' '))}</blockquote>`); continue; }
    const p = [l.trim()]; i++; while (i < lines.length && lines[i].trim() && !/^(#{1,6}\s|>|\s*```|\s*\|)/.test(lines[i]) && !item.test(lines[i])) p.push(lines[i++].trim()); out.push(html`<p>${words(p.join(' '))}</p>`);
  }
  return { body: out, heads };
}
