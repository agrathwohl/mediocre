// The small base every component shares. html`...` escapes every value put into it, so text from a run can never become markup.
import { Studio } from './studio.js';
const RAW = Symbol('raw'), ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const put = (v) => v == null || v === false || v === true ? '' : Array.isArray(v) ? v.map(put).join('') : v[RAW] ?? String(v).replace(/[&<>"']/g, (c) => ESC[c]);
export const html = (s, ...v) => ({ [RAW]: s.reduce((a, x, i) => a + put(v[i - 1]) + x) });
export const icon = (d) => ({ [RAW]: `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="${d}"/></svg>` });
export const I = { play: icon('M3 1.5v13L14 8z'), stop: icon('M3 3h10v10H3z'), loop: icon('M11 1l4 3.5L11 8V5.5H4.5a2 2 0 0 0-2 2V9H.5V7.5a4 4 0 0 1 4-4H11zM5 15l-4-3.5L5 8v2.5h6.5a2 2 0 0 0 2-2V7h2v1.5a4 4 0 0 1-4 4H5z'), fork: icon('M7 15V9L2.6 4.6V7H1V1h6v1.6H4L8 6.7l4-4.1H9V1h6v6h-1.6V4.6L9 9v6z'), undo: icon('M6 1L1 5.5 6 10V7h4a2.5 2.5 0 0 1 0 5H4v2h6a4.5 4.5 0 0 0 0-9H6z'), down: icon('M7 1h2v7h3.5L8 12.5 3.5 8H7zM2 13.5h12V15H2z') };
export const clock = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
export const many = (n, one, more = one + 's') => `${n} ${n === 1 ? one : more}`;

const runs = new Map();
export const loadRun = (src) => { if (!runs.has(src)) runs.set(src, fetch(src).then(async (r) => { if (!r.ok) throw Object.assign(new Error(`${src}: ${r.status}`), { said: (await r.json().catch(() => ({}))).error }); return r.json(); })); return runs.get(src); };

// <ms-studio src="run.json"> holds one run. Every component inside it shares the same marks, sound and changes.
class MsStudio extends HTMLElement {
  ready = new Promise((ok) => { this.ok = ok; });
  async connectedCallback() {
    if (this.studio || !this.getAttribute('src')) return;
    try { this.studio = new Studio(await loadRun(this.getAttribute('src')), { send: this.send, source: new URLSearchParams(this.getAttribute('src').split('?')[1]).get('file') }); const [, a, b, v] = /^(\d+)-(\d+)(?::(.+))?$/.exec(this.getAttribute('mark') || '') || []; if (a) this.studio.select(+a, +b, v ? v.split(',').map((id) => this.studio.run.voices.findIndex((x) => x.id === id)).filter((i) => i >= 0) : null); this.ok(this.studio); }
    catch (e) { this.innerHTML = put(html`<p class="tag bad" role="alert">This score could not be opened. ${e.said || 'Reload the page to try again.'}</p>`); console.error(e); }
  }
}
customElements.define('ms-studio', MsStudio);

export class El extends HTMLElement {
  async connectedCallback() {
    if (this.begun) return; this.begun = true; const home = this.closest('ms-studio'); if (home) this.studio = await home.ready; const data = this.querySelector(':scope > script[type="application/json"]');
    if (data) this.props = JSON.parse(data.textContent); this.start?.();
    this.addEventListener('click', (e) => { const b = e.target.closest('[data-do]'); let owner = b; while (owner && !(owner instanceof El)) owner = owner.parentElement; if (owner === this && !b.disabled) this[b.dataset.do]?.(b, e); });   // a component inside another one keeps its own buttons
  }
  on(what, fn) { for (const w of what.split(' ')) this.studio.addEventListener('change', (e) => { if (e.detail.what === w) fn.call(this, e.detail); }); }
  // Draws again and puts the keyboard focus and the text cursor back where they were
  draw(into = this) {
    const a = document.activeElement, id = into.contains(a) ? a.id || a.dataset.key : null, at = id && a.selectionStart; into.innerHTML = put(this.view());
    if (id) { const n = into.querySelector(`#${CSS.escape(id)}, [data-key="${CSS.escape(id)}"]`); n?.focus({ preventScroll: true }); if (n && at != null) try { n.setSelectionRange(at, at); } catch {} }
  }
  $(q) { return this.querySelector(q); } $$(q) { return [...this.querySelectorAll(q)]; }
  tell(name, detail) { this.dispatchEvent(new CustomEvent(name, { bubbles: true, detail })); }
}
export const show = (node, view) => { node.innerHTML = put(view); };
export const markup = put;
export const define = (tag, C) => customElements.get(tag) || customElements.define(tag, C);
