import { El, html, define } from '../lib/element.js';
// Demo only: shows the call each action would make to src/console/server.js
define('ms-wire', class extends El {
  start() { this.log = []; this.draw(); const add = (d) => { this.log.unshift(d); this.log.length = Math.min(this.log.length, 6); this.draw(); }; this.studio?.addEventListener('request', (e) => add(e.detail)); (this.studio ? this : this.parentElement).addEventListener('request', (e) => add(e.detail)); }
  draw() { const open = this.querySelector('details')?.open; super.draw(); this.querySelector('details').open = open; }
  view() { return html`<details class="small"><summary>What your buttons would send to the server${this.log.length ? `: ${this.log[0].path}` : ''}</summary>${this.log.length ? html`<pre>${this.log.map((l) => `${l.path}  ${JSON.stringify(l.body)}`).join('\n')}</pre>` : html`<p class="soft">Nothing sent yet. This page is not connected to a server.</p>`}</details>`; }
});
