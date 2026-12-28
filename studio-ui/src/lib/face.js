// Draws a plugin's face.json on WebGL2 with the same inputs the native window uses: loudness, hits and how far the sound has changed.
const HEX = (h, d) => { const m = /^#?([0-9a-f]{6})$/i.exec(h || d), n = parseInt(m ? m[1] : 'ffffff', 16); return [(n >> 16) / 255, (n >> 8 & 255) / 255, (n & 255) / 255]; };
const VERT = '#version 300 es\nvoid main(){vec2 p=vec2(gl_VertexID==1?3.:-1.,gl_VertexID==2?3.:-1.);gl_Position=vec4(p,0.,1.);}';
const STD = ['1d1f21', 'cc6666', 'b5bd68', 'f0c674', '81a2be', 'b294bb', '8abeb7', 'c5c8c6', '666666', 'd54e53', 'b9ca4a', 'e7c547', '7aa6da', 'c397d8', '70c0b1', 'eaeaea'];
export class Face {
  constructor(canvas, face, read) {
    const gl = this.gl = canvas.getContext('webgl2', { antialias: false, alpha: false }); this.c = canvas; this.face = face; this.read = read; if (!gl) return;
    this.progs = {}; for (const [id, src] of Object.entries(face.shaders)) this.progs[id] = this.make(src);
    this.text = document.createElement('canvas'); this.tex = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, this.tex); for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v); gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    this.still = matchMedia('(prefers-reduced-motion: reduce)').matches; this.seen = new IntersectionObserver(([e]) => { this.on = e.isIntersecting; if (this.on) this.frame(); }); this.seen.observe(canvas);
  }
  make(src) {
    const gl = this.gl, p = gl.createProgram(), own = ['iRms', 'iOnset', 'iMorph'].filter((u) => !new RegExp(`uniform\\s+float[^;]*\\b${u}\\b`).test(src)).map((u) => `uniform float ${u};`).join('');
    const frag = `#version 300 es\nprecision highp float;precision highp int;uniform vec3 iResolution;uniform float iTime,iTimeDelta;uniform int iFrame;uniform sampler2D iChannel0;uniform vec3 iBackgroundColor,iForegroundColor,iCursorColor;uniform vec3 iPalette[16];${own}out vec4 _o;\n${src}\nvoid main(){vec4 c=vec4(0.,0.,0.,1.);mainImage(c,gl_FragCoord.xy);_o=vec4(c.rgb,1.);}`;
    for (const [t, s] of [[gl.VERTEX_SHADER, VERT], [gl.FRAGMENT_SHADER, frag]]) { const o = gl.createShader(t); gl.shaderSource(o, s); gl.compileShader(o); if (!gl.getShaderParameter(o, gl.COMPILE_STATUS)) console.warn(gl.getShaderInfoLog(o)); gl.attachShader(p, o); }
    gl.linkProgram(p); return gl.getProgramParameter(p, gl.LINK_STATUS) ? p : null;
  }
  frame() {
    if (!this.on || !this.c.isConnected) return; const gl = this.gl, t = performance.now() / 1000, [rms, onset, morph] = this.read(), w = this.c.clientWidth, h = this.c.clientHeight, W = Math.min(900, w * 1.25) | 0, H = W * h / w | 0;
    if (w) {
      if (this.c.width !== W || this.c.height !== H) { this.c.width = W; this.c.height = H; } this.m = (this.m ?? morph) + (morph - (this.m ?? morph)) * .12; const sc = this.face.scenes.reduce((a, b) => Math.abs(b.morph - this.m) < Math.abs(a.morph - this.m) ? b : a), p = this.progs[sc.background];
      this.letters(sc, W, H); gl.viewport(0, 0, W, H); gl.bindTexture(gl.TEXTURE_2D, this.tex); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, this.text);
      if (p) { gl.useProgram(p); const u = (n) => gl.getUniformLocation(p, n); gl.uniform3f(u('iResolution'), W, H, 1); gl.uniform1f(u('iTime'), this.still ? 2 : t % 3600); gl.uniform1i(u('iFrame'), this.n = (this.n | 0) + 1); gl.uniform1f(u('iTimeDelta'), .016); gl.uniform1i(u('iChannel0'), 0); gl.uniform1f(u('iRms'), rms); gl.uniform1f(u('iOnset'), onset); gl.uniform1f(u('iMorph'), this.m); gl.uniform3fv(u('iBackgroundColor'), HEX(sc.bg, '040408')); gl.uniform3fv(u('iForegroundColor'), HEX(sc.fg, 'c5c8c6')); gl.uniform3fv(u('iCursorColor'), HEX(sc.cursor || sc.fg, 'c5c8c6')); gl.uniform3fv(u('iPalette'), STD.flatMap((d, i) => HEX(sc.palette?.[i], d))); gl.drawArrays(gl.TRIANGLES, 0, 3); }
    }
    if (!this.still || !this.n || this.n < 3 || rms > .001) requestAnimationFrame(() => this.frame()); else setTimeout(() => this.frame(), 400);
  }
  letters(sc, W, H) {
    const c = this.text, g = c.getContext('2d'); if (c.width !== W || c.height !== H) { c.width = W; c.height = H; } g.fillStyle = sc.bg || '#040408'; g.fillRect(0, 0, W, H);
    const art = (this.face.art || []).filter((a) => !a.morph || this.m >= a.morph[0] - .02 && this.m <= a.morph[1] + .02), slot = W / Math.max(1, art.length); g.textBaseline = 'middle';
    art.forEach((a, i) => { const lines = Array.isArray(a.shape) ? a.shape : a.shape.split('\n'), cols = Math.max(...lines.map((l) => [...l].length)), size = Math.min(slot * .9 / cols / .6, H * .7 / lines.length / 1.15, 22); g.font = `600 ${size}px "JetBrains Mono", monospace`; g.fillStyle = a.color || sc.fg || '#c5c8c6'; const x = slot * i + (slot - cols * size * .6) / 2; lines.forEach((l, j) => g.fillText(l, x, H / 2 + (j - (lines.length - 1) / 2) * size * 1.15)); });
  }
}
