// Browser process.stdout shim so unmodified Mediocre playback engine modules run natively
window.process = window.process || {
  stdout: { columns: 156, rows: 44 },
  env: {},
};

const DEFAULT_GHOSTTY_PALETTE = [
  '#1d1f21', '#cc6666', '#b5bd68', '#f0c674',
  '#81a2be', '#b294bb', '#8abeb7', '#c5c8c6',
  '#666666', '#d54e53', '#b9ca4a', '#e7c547',
  '#7aa6da', '#c397d8', '#70c0b1', '#eaeaea',
];

const FONT_FAMILY =
  '"JetBrains Mono", "Iosevka", "Fira Code", "Cascadia Mono", "DejaVu Sans Mono", ui-monospace, monospace';

const ATLAS_COLS = 32;
const ATLAS_ROWS = 16;
const ATLAS_CAPACITY = ATLAS_COLS * ATLAS_ROWS;

function hexToRgb01(hex) {
  if (!hex || typeof hex !== 'string') return [0, 0, 0];
  const h = hex.replace('#', '').trim();
  if (h.length === 3) {
    return [
      parseInt(h[0] + h[0], 16) / 255,
      parseInt(h[1] + h[1], 16) / 255,
      parseInt(h[2] + h[2], 16) / 255,
    ];
  }
  const n = parseInt(h.slice(0, 6), 16);
  if (Number.isNaN(n)) return [0, 0, 0];
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

function hexToRgbInt(hex) {
  if (!hex || typeof hex !== 'string') return 0xc5c8c6;
  const h = hex.replace('#', '').trim();
  if (h.length === 3) {
    const r = parseInt(h[0] + h[0], 16);
    const g = parseInt(h[1] + h[1], 16);
    const b = parseInt(h[2] + h[2], 16);
    return (r << 16) | (g << 8) | b;
  }
  const n = parseInt(h.slice(0, 6), 16);
  return Number.isNaN(n) ? 0xc5c8c6 : n;
}

// Fast ANSI -> packed 24-bit integer RGB cache (zero regex/string allocs on steady-state frames)
const ANSI_RGB_CACHE = new Map();
const ANSI_BASIC_16_INT = {
  30: 0x1d1f21, 31: 0xcc6666, 32: 0xb5bd68, 33: 0xf0c674,
  34: 0x81a2be, 35: 0xb294bb, 36: 0x8abeb7, 37: 0xc5c8c6,
  90: 0x666666, 91: 0xff5555, 92: 0x50fa7b, 93: 0xf1fa8c,
  94: 0x8be9fd, 95: 0xff79c6, 96: 0x8be9fd, 97: 0xffffff,
};

function ansiToRgbInt(ansi, fallbackInt) {
  if (!ansi) return fallbackInt;
  let cached = ANSI_RGB_CACHE.get(ansi);
  if (cached !== undefined) return cached >= 0 ? cached : fallbackInt;

  // Fast parse \x1b[38;2;R;G;Bm (avoid regex overhead on first-seen 24-bit codes too)
  const idx = ansi.indexOf('38;2;');
  if (idx !== -1) {
    let p = idx + 5;
    let r = 0, g = 0, b = 0;
    while (p < ansi.length) {
      const c = ansi.charCodeAt(p++);
      if (c === 59) break; // ';'
      if (c >= 48 && c <= 57) r = r * 10 + (c - 48);
    }
    while (p < ansi.length) {
      const c = ansi.charCodeAt(p++);
      if (c === 59) break;
      if (c >= 48 && c <= 57) g = g * 10 + (c - 48);
    }
    while (p < ansi.length) {
      const c = ansi.charCodeAt(p++);
      if (c === 109 || c === 59) break; // 'm' or ';'
      if (c >= 48 && c <= 57) b = b * 10 + (c - 48);
    }
    cached = ((r & 255) << 16) | ((g & 255) << 8) | (b & 255);
    ANSI_RGB_CACHE.set(ansi, cached);
    return cached;
  }

  const m16 = ansi.match(/\x1b\[(?:1;)?(3[0-7]|9[0-7])m/);
  if (m16 && ANSI_BASIC_16_INT[m16[1]] !== undefined) {
    cached = ANSI_BASIC_16_INT[m16[1]];
    ANSI_RGB_CACHE.set(ansi, cached);
    return cached;
  }

  ANSI_RGB_CACHE.set(ansi, -1);
  return fallbackInt;
}

/**
 * GPU Glyph Atlas — bakes each unique ASCII/Unicode glyph ONCE into a WebGL2 texture.
 * Zero Canvas2D fillText loops and zero full-screen texture readbacks per frame.
 */
class GlyphAtlas {
  constructor(gl, prebakeChars = [], initialCellW = 16, initialCellH = 30) {
    this.gl = gl;
    this.prebakeChars = prebakeChars;
    this.texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    this.map = new Map();
    this.nextSlot = 0;
    this.glyphW = 0;
    this.glyphH = 0;
    this.fontSize = 24;

    this.miniCanvas = document.createElement('canvas');
    this.miniCtx = this.miniCanvas.getContext('2d', { alpha: true });
    this.rebuild(initialCellW, initialCellH);
  }

  rebuild(cellW, cellH, force = false) {
    const gl = this.gl;
    // Render crisp high-res glyphs matched to current viewport cell size
    const gw = Math.max(12, Math.min(28, Math.round(cellW)));
    const gh = Math.max(22, Math.min(52, Math.round(cellH)));
    if (!force && this.map.size > 0 && Math.abs(gw - this.glyphW) <= 1 && Math.abs(gh - this.glyphH) <= 2) {
      return;
    }

    const existingChars = new Set(this.prebakeChars);
    for (const ch of this.map.keys()) existingChars.add(ch);
    // Always include printable ASCII + standard box/block/effect glyphs
    for (let code = 33; code <= 126; code++) existingChars.add(String.fromCharCode(code));
    for (const ch of '░▒▓█▀▄▌▐─│┌┐└┘├┤┬┴┼═║╔╗╚╝╠╣╦╩╬╱╲▲▶▼◀△▷▽◁◆◇○◎●★☆✦✧✶·•≈∴∙°') {
      existingChars.add(ch);
    }

    this.glyphW = gw;
    this.glyphH = gh;
    this.fontSize = Math.max(10, Math.round(gh * 0.86));
    this.map.clear();
    this.nextSlot = 0;

    this.miniCanvas.width = gw;
    this.miniCanvas.height = gh;

    const atlasCanvas = document.createElement('canvas');
    atlasCanvas.width = ATLAS_COLS * gw;
    atlasCanvas.height = ATLAS_ROWS * gh;
    const ctx = atlasCanvas.getContext('2d', { alpha: true });
    ctx.clearRect(0, 0, atlasCanvas.width, atlasCanvas.height);
    ctx.fillStyle = '#ffffff';
    ctx.font = `600 ${this.fontSize}px ${FONT_FAMILY}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    for (const ch of existingChars) {
      if (!ch || ch === ' ' || ch === '\n' || ch === '\r') continue;
      if (this.nextSlot >= ATLAS_CAPACITY) break;
      const slot = this.nextSlot++;
      this.map.set(ch, slot);
      const sc = slot & (ATLAS_COLS - 1);
      const sr = slot >> 5;
      this._drawGlyph(ctx, ch, sc * gw, sr * gh, gw, gh);
    }

    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, atlasCanvas);
  }

  _drawGlyph(ctx, ch, sx, sy, gw, gh) {
    // Seamless full-bleed block elements with zero font-metric hairline gaps
    if (ch === '█') {
      ctx.fillRect(sx, sy, gw, gh);
      return;
    }
    if (ch === '▀') {
      ctx.fillRect(sx, sy, gw, Math.ceil(gh * 0.5));
      return;
    }
    if (ch === '▄') {
      const h = Math.ceil(gh * 0.5);
      ctx.fillRect(sx, sy + gh - h, gw, h);
      return;
    }
    if (ch === '▌') {
      ctx.fillRect(sx, sy, Math.ceil(gw * 0.5), gh);
      return;
    }
    if (ch === '▐') {
      const w = Math.ceil(gw * 0.5);
      ctx.fillRect(sx + gw - w, sy, w, gh);
      return;
    }
    ctx.fillText(ch, sx + gw * 0.5, sy + gh * 0.52);
  }

  getSlot(ch) {
    let slot = this.map.get(ch);
    if (slot !== undefined) return slot;

    if (this.nextSlot >= ATLAS_CAPACITY) {
      return this.map.get('#') ?? 0;
    }
    slot = this.nextSlot++;
    this.map.set(ch, slot);

    const gw = this.glyphW;
    const gh = this.glyphH;
    const ctx = this.miniCtx;
    ctx.clearRect(0, 0, gw, gh);
    ctx.fillStyle = '#ffffff';
    ctx.font = `600 ${this.fontSize}px ${FONT_FAMILY}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    this._drawGlyph(ctx, ch, 0, 0, gw, gh);

    const sc = slot & (ATLAS_COLS - 1);
    const sr = slot >> 5;
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, sc * gw, sr * gh, gl.RGBA, gl.UNSIGNED_BYTE, this.miniCanvas);
    return slot;
  }
}

/**
 * Pure cell-buffer RenderManager for Mediocre's unmodified ObjectRenderer.
 * Zero 2D Canvas drawing — only updates tiny Uint8Array cell buffers (~28 KB/frame).
 */
class GridRenderManager {
  constructor(ColorSystem, ObjectRenderer, PatternRenderer, choreographySettings = null) {
    this.colorSystem = new ColorSystem();
    this.objectRenderer = new ObjectRenderer(this.colorSystem);
    this.patternRenderer = new PatternRenderer();
    this.choreographySettings = choreographySettings;

    this.backgroundManager = {
      currentMode: 'solid',
      reset() {},
      updateBackground() {},
      commitTransition() {},
      render() { return { ansi: '', pattern: null, patternColor: null }; },
    };

    this.cols = 156;
    this.rows = 44;
    this.width = this.cols;
    this.height = this.rows;
    this.stageW = 1280;
    this.stageH = 720;
    this.cellW = 10;
    this.cellH = 20;
    this.buffer = [];
    this.colorBuffer = [];
    this.cellColorData = new Uint8Array(0);
    this.cellGlyphData = new Uint8Array(0);
    this.gridVersion = 0;

    this.resize(window.innerWidth, window.innerHeight);
  }

  resize(viewportW, viewportH) {
    // Cap crisp display canvas at 1920px wide (max 1.5x DPR) — crisp on 4K without blowing VRAM/fillrate
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    let pxW = Math.max(640, Math.round(viewportW * dpr));
    let pxH = Math.max(360, Math.round(viewportH * dpr));
    if (pxW > 1920) {
      const s = 1920 / pxW;
      pxW = 1920;
      pxH = Math.max(360, Math.round(pxH * s));
    }

    const targetCols = Math.max(108, Math.min(184, Math.round(viewportW / 9.2)));
    const rawCellW = pxW / targetCols;
    const rawCellH = rawCellW / 0.52;
    const targetRows = Math.max(34, Math.min(58, Math.floor(pxH / rawCellH)));

    this.stageW = pxW;
    this.stageH = pxH;
    this.cols = targetCols;
    this.rows = targetRows;
    this.width = targetCols;
    this.height = targetRows;
    this.cellW = pxW / targetCols;
    this.cellH = pxH / targetRows;

    window.process.stdout.columns = this.cols;
    window.process.stdout.rows = this.rows;

    this.buffer = Array.from({ length: this.rows }, () => Array(this.cols).fill(' '));
    this.colorBuffer = Array.from({ length: this.rows }, () => Array(this.cols).fill(''));
    this.cellColorData = new Uint8Array(this.cols * this.rows * 4);
    this.cellGlyphData = new Uint8Array(this.cols * this.rows * 4);
    this.gridVersion++;
  }

  clearBuffers() {
    for (let y = 0; y < this.rows; y++) {
      this.buffer[y].fill(' ');
      this.colorBuffer[y].fill('');
    }
  }

  clear() {
    this.clearBuffers();
  }

  /**
   * Runs unmodified ObjectRenderer into buffer/colorBuffer, then packs directly into
   * GPU-ready Uint8Arrays using the GlyphAtlas (zero Canvas2D calls, zero allocations).
   */
  updateGrid(objects, amplitude, elapsed, fgHex, atlas) {
    this.clearBuffers();

    if (objects && objects.length > 0) {
      this.objectRenderer.renderObjects(
        objects,
        this.buffer,
        this.colorBuffer,
        amplitude,
        elapsed,
        this.cols,
        this.rows
      );
    }

    const fallbackInt = hexToRgbInt(fgHex);
    const colorOut = this.cellColorData;
    const glyphOut = this.cellGlyphData;
    const rows = this.rows;
    const cols = this.cols;
    let occupied = 0;

    for (let y = 0; y < rows; y++) {
      const row = this.buffer[y];
      const crow = this.colorBuffer[y];
      let off = y * cols * 4;
      for (let x = 0; x < cols; x++, off += 4) {
        const ch = row[x];
        if (ch === ' ') {
          colorOut[off + 3] = 0;
          continue;
        }
        occupied++;
        const rgb = ansiToRgbInt(crow[x], fallbackInt);
        colorOut[off] = (rgb >> 16) & 255;
        colorOut[off + 1] = (rgb >> 8) & 255;
        colorOut[off + 2] = rgb & 255;
        colorOut[off + 3] = 255;

        const slot = atlas.getSlot(ch);
        glyphOut[off] = slot & (ATLAS_COLS - 1);
        glyphOut[off + 1] = slot >> 5;
      }
    }
    return occupied;
  }
}

/**
 * Pure WebGL2 Ghostty Compositor:
 * - Pass 0: GPU Glyph-Atlas terminal rasterizer (zero Canvas2D per frame)
 * - Pass 1: Verbatim Ghostty textShader at full crisp resolution
 * - Pass 2: Verbatim Ghostty backgroundShader with split-resolution fast path
 *   (renders soft FBM nebula/furnace/plasma at scalable bgScale while keeping ASCII 100% razor-sharp)
 */
class GhosttyWebGLCompositor {
  constructor(displayCanvas, shaderSources, prebakeChars, initialCellW, initialCellH) {
    this.canvas = displayCanvas;
    const gl = displayCanvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false,
      powerPreference: 'high-performance',
    });
    if (!gl) {
      throw new Error('WebGL2 is required for Ghostty GLSL shaders');
    }
    this.gl = gl;
    this.programs = new Map();
    this.shaderSupportsSplitBg = new Map();
    this.compileErrors = [];
    this.frameCount = 0;

    // Detect GPU renderer (for OSD + smart default quality on software renderers)
    this.rendererInfo = 'WebGL2';
    this.isSoftwareRenderer = false;
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    if (dbg) {
      const r = gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || '';
      this.rendererInfo = r;
      this.isSoftwareRenderer = /swiftshader|llvmpipe|software|basic render|mesa offscreen/i.test(r);
    }

    this.atlas = new GlyphAtlas(gl, prebakeChars, initialCellW, initialCellH);

    // Fullscreen triangle VAO (3 vertices cover [-1, 1])
    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);

    this.vsSource = `#version 300 es
precision highp float;
void main() {
  vec2 pos = vec2((gl_VertexID == 1) ? 3.0 : -1.0, (gl_VertexID == 2) ? 3.0 : -1.0);
  gl_Position = vec4(pos, 0.0, 1.0);
}`;

    // Pass 0: Pure GPU Terminal Grid Rasterizer
    this.termProg = this._compileRawProgram('__terminal__', `#version 300 es
precision highp float;
uniform vec2 uResolution;
uniform ivec2 uGridSize;
uniform vec2 uAtlasGrid;
uniform vec2 uHalfTexel;
uniform vec3 uBackgroundColor;
uniform sampler2D uCellColor;
uniform sampler2D uCellGlyph;
uniform sampler2D uAtlas;
out vec4 _outCol;
void main() {
  vec2 uv = gl_FragCoord.xy / uResolution;
  vec2 gridPos = vec2(uv.x, 1.0 - uv.y) * vec2(uGridSize);
  ivec2 cell = clamp(ivec2(floor(gridPos)), ivec2(0), uGridSize - ivec2(1));
  vec4 colA = texelFetch(uCellColor, cell, 0);
  if (colA.a < 0.5) {
    _outCol = vec4(uBackgroundColor, 1.0);
    return;
  }
  vec2 localUv = clamp(fract(gridPos), uHalfTexel, 1.0 - uHalfTexel);
  vec4 gRaw = texelFetch(uCellGlyph, cell, 0);
  vec2 slot = floor(gRaw.rg * 255.0 + 0.5);
  vec2 atlasUv = (slot + localUv) / uAtlasGrid;
  float glyphAlpha = texture(uAtlas, atlasUv).a;
  _outCol = vec4(mix(uBackgroundColor, colA.rgb, glyphAlpha), 1.0);
}`);

    // Final split-res composite shader (identical mask math to Ghostty background shaders)
    this.compositeProg = this._compileRawProgram('__composite__', `#version 300 es
precision highp float;
uniform vec2 uResolution;
uniform vec3 uBackgroundColor;
uniform sampler2D uBgTex;
uniform sampler2D uTermTex;
out vec4 _outCol;
void main() {
  vec2 uv = gl_FragCoord.xy / uResolution;
  vec3 bg = texture(uBgTex, uv).rgb;
  vec3 term = texture(uTermTex, uv).rgb;
  float m = clamp(length(term - uBackgroundColor) * 2.0, 0.0, 1.0);
  _outCol = vec4(mix(bg, term, m), 1.0);
}`);

    for (const [id, src] of Object.entries(shaderSources || {})) {
      const prog = this._compileGhosttyProgram(id, src);
      if (prog) {
        this.programs.set(id, prog);
        // Background shaders that composite via standard Ghostty `mix(effect, term.rgb, m)`
        // can run verbatim at scalable resolution while text stays 100% razor-sharp!
        const isStdBg = /fragColor\s*=\s*vec4\(\s*mix\(\s*effect\s*,\s*term\.rgb\s*,\s*m\s*\)\s*,\s*1\.0\s*\)/.test(src);
        this.shaderSupportsSplitBg.set(id, isStdBg);
      }
    }

    // Cell data textures (NEAREST, tiny ~28 KB each)
    this.cellColorTex = this._createTexture(gl.NEAREST);
    this.cellGlyphTex = this._createTexture(gl.NEAREST);
    this.gridCols = 0;
    this.gridRows = 0;

    // 1x1 solid background texture for split-res background shader pass
    this.dummyBgTex = this._createTexture(gl.NEAREST);
    this.dummyBgPixel = new Uint8Array(4);
    gl.bindTexture(gl.TEXTURE_2D, this.dummyBgTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, this.dummyBgPixel);

    // Offscreen FBOs
    this.termTex = this._createTexture(gl.LINEAR);
    this.termFbo = gl.createFramebuffer();
    this.pingTex = this._createTexture(gl.LINEAR);
    this.pingFbo = gl.createFramebuffer();
    this.bgTex = this._createTexture(gl.LINEAR);
    this.bgFbo = gl.createFramebuffer();

    this.fboW = 0;
    this.fboH = 0;
    this.bgW = 0;
    this.bgH = 0;
    this.paletteFlat = new Float32Array(16 * 3);
  }

  _createTexture(filter) {
    const gl = this.gl;
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return tex;
  }

  _compileShader(type, src, label) {
    const gl = this.gl;
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(sh) || 'unknown compile error';
      console.error(`[WebGL2] Shader compile failed (${label}):`, log);
      this.compileErrors.push({ id: label, error: log });
      gl.deleteShader(sh);
      return null;
    }
    return sh;
  }

  _link(id, fsSource) {
    const gl = this.gl;
    const vs = this._compileShader(gl.VERTEX_SHADER, this.vsSource, `${id}:vs`);
    const fs = this._compileShader(gl.FRAGMENT_SHADER, fsSource, `${id}:fs`);
    if (!vs || !fs) return null;

    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);

    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      const log = gl.getProgramInfoLog(prog) || 'unknown link error';
      console.error(`[WebGL2] Program link failed (${id}):`, log);
      this.compileErrors.push({ id, error: log });
      gl.deleteProgram(prog);
      return null;
    }
    return prog;
  }

  _compileRawProgram(id, fsSource) {
    const gl = this.gl;
    const prog = this._link(id, fsSource);
    if (!prog) return null;
    return {
      id,
      prog,
      uResolution: gl.getUniformLocation(prog, 'uResolution'),
      uGridSize: gl.getUniformLocation(prog, 'uGridSize'),
      uAtlasGrid: gl.getUniformLocation(prog, 'uAtlasGrid'),
      uHalfTexel: gl.getUniformLocation(prog, 'uHalfTexel'),
      uBackgroundColor: gl.getUniformLocation(prog, 'uBackgroundColor'),
      uCellColor: gl.getUniformLocation(prog, 'uCellColor'),
      uCellGlyph: gl.getUniformLocation(prog, 'uCellGlyph'),
      uAtlas: gl.getUniformLocation(prog, 'uAtlas'),
      uBgTex: gl.getUniformLocation(prog, 'uBgTex'),
      uTermTex: gl.getUniformLocation(prog, 'uTermTex'),
    };
  }

  _compileGhosttyProgram(id, ghosttyBody) {
    const gl = this.gl;
    const fsSource = `#version 300 es
precision highp float;
uniform vec3 iResolution;
uniform float iTime;
uniform float iTimeDelta;
uniform int iFrame;
uniform sampler2D iChannel0;
uniform vec3 iBackgroundColor;
uniform vec3 iForegroundColor;
uniform vec3 iPalette[16];
out vec4 _mediocreFragColor;
${ghosttyBody}
void main() {
  vec4 outCol = vec4(0.0, 0.0, 0.0, 1.0);
  mainImage(outCol, gl_FragCoord.xy);
  _mediocreFragColor = vec4(outCol.rgb, 1.0);
}`;

    const prog = this._link(id, fsSource);
    if (!prog) return null;

    return {
      id,
      prog,
      uResolution: gl.getUniformLocation(prog, 'iResolution'),
      uTime: gl.getUniformLocation(prog, 'iTime'),
      uTimeDelta: gl.getUniformLocation(prog, 'iTimeDelta'),
      uFrame: gl.getUniformLocation(prog, 'iFrame'),
      uChannel0: gl.getUniformLocation(prog, 'iChannel0'),
      uBg: gl.getUniformLocation(prog, 'iBackgroundColor'),
      uFg: gl.getUniformLocation(prog, 'iForegroundColor'),
      uPalette: gl.getUniformLocation(prog, 'iPalette[0]'),
    };
  }

  _ensureTargets(w, h, bgScale, cols, rows, cellW, cellH) {
    const gl = this.gl;
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }

    if (this.fboW !== w || this.fboH !== h) {
      this.fboW = w;
      this.fboH = h;
      this._allocFbo(this.termTex, this.termFbo, w, h);
      this._allocFbo(this.pingTex, this.pingFbo, w, h);
    }

    const wantBgW = Math.max(256, Math.round(w * bgScale));
    const wantBgH = Math.max(144, Math.round(h * bgScale));
    if (this.bgW !== wantBgW || this.bgH !== wantBgH) {
      this.bgW = wantBgW;
      this.bgH = wantBgH;
      this._allocFbo(this.bgTex, this.bgFbo, wantBgW, wantBgH);
    }

    if (this.gridCols !== cols || this.gridRows !== rows) {
      this.gridCols = cols;
      this.gridRows = rows;
      gl.bindTexture(gl.TEXTURE_2D, this.cellColorTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, cols, rows, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.bindTexture(gl.TEXTURE_2D, this.cellGlyphTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, cols, rows, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    }

    this.atlas.rebuild(cellW, cellH);
  }

  _allocFbo(tex, fbo, w, h) {
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  _drawTerminalPass(targetFbo, w, h, cols, rows, bgRgb) {
    const gl = this.gl;
    const p = this.termProg;
    gl.bindFramebuffer(gl.FRAMEBUFFER, targetFbo);
    gl.viewport(0, 0, w, h);
    gl.useProgram(p.prog);
    gl.bindVertexArray(this.vao);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.cellColorTex);
    gl.uniform1i(p.uCellColor, 0);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.cellGlyphTex);
    gl.uniform1i(p.uCellGlyph, 1);

    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, this.atlas.texture);
    gl.uniform1i(p.uAtlas, 2);

    gl.uniform2f(p.uResolution, w, h);
    gl.uniform2i(p.uGridSize, cols, rows);
    gl.uniform2f(p.uAtlasGrid, ATLAS_COLS, ATLAS_ROWS);
    gl.uniform2f(p.uHalfTexel, 0.5 / this.atlas.glyphW, 0.5 / this.atlas.glyphH);
    gl.uniform3f(p.uBackgroundColor, bgRgb[0], bgRgb[1], bgRgb[2]);

    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  _drawGhosttyPass(p, inputTex, targetFbo, w, h, timeSec, dtSec, bgRgb, fgRgb) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, targetFbo);
    gl.viewport(0, 0, w, h);
    gl.useProgram(p.prog);
    gl.bindVertexArray(this.vao);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, inputTex);
    if (p.uChannel0 !== null) gl.uniform1i(p.uChannel0, 0);
    if (p.uResolution !== null) gl.uniform3f(p.uResolution, w, h, 1.0);
    if (p.uTime !== null) gl.uniform1f(p.uTime, timeSec);
    if (p.uTimeDelta !== null) gl.uniform1f(p.uTimeDelta, dtSec);
    if (p.uFrame !== null) gl.uniform1i(p.uFrame, this.frameCount);
    if (p.uBg !== null) gl.uniform3f(p.uBg, bgRgb[0], bgRgb[1], bgRgb[2]);
    if (p.uFg !== null) gl.uniform3f(p.uFg, fgRgb[0], fgRgb[1], fgRgb[2]);
    if (p.uPalette !== null) gl.uniform3fv(p.uPalette, this.paletteFlat);

    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  _drawCompositePass(bgTex, termTex, w, h, bgRgb) {
    const gl = this.gl;
    const p = this.compositeProg;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, w, h);
    gl.useProgram(p.prog);
    gl.bindVertexArray(this.vao);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, bgTex);
    gl.uniform1i(p.uBgTex, 0);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, termTex);
    gl.uniform1i(p.uTermTex, 1);

    gl.uniform2f(p.uResolution, w, h);
    gl.uniform3f(p.uBackgroundColor, bgRgb[0], bgRgb[1], bgRgb[2]);

    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  render(gridManager, ghosttyState, timeSec, dtSec, shadersEnabled = true, bgScale = 0.5) {
    const gl = this.gl;
    const w = gridManager.stageW;
    const h = gridManager.stageH;
    const cols = gridManager.cols;
    const rows = gridManager.rows;

    this._ensureTargets(w, h, bgScale, cols, rows, gridManager.cellW, gridManager.cellH);
    this.frameCount++;

    // Upload tiny ~28 KB cell grids directly to GPU (ZERO Canvas2D readback, ZERO FLIP_Y!)
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.bindTexture(gl.TEXTURE_2D, this.cellColorTex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, cols, rows, gl.RGBA, gl.UNSIGNED_BYTE, gridManager.cellColorData);

    gl.bindTexture(gl.TEXTURE_2D, this.cellGlyphTex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, cols, rows, gl.RGBA, gl.UNSIGNED_BYTE, gridManager.cellGlyphData);

    const pal = ghosttyState.palette;
    for (let i = 0; i < 16; i++) {
      const rgb = pal[i];
      this.paletteFlat[i * 3] = rgb[0];
      this.paletteFlat[i * 3 + 1] = rgb[1];
      this.paletteFlat[i * 3 + 2] = rgb[2];
    }

    const bgRgb = ghosttyState.bgRgb;
    const fgRgb = ghosttyState.fgRgb;

    const tx = shadersEnabled && ghosttyState.textShader ? this.programs.get(ghosttyState.textShader) : null;
    const bg = shadersEnabled && ghosttyState.backgroundShader ? this.programs.get(ghosttyState.backgroundShader) : null;

    // Fast path: no shaders enabled -> single GPU terminal draw straight to screen!
    if (!tx && !bg) {
      this._drawTerminalPass(null, w, h, cols, rows, bgRgb);
      return;
    }

    // Pass 0: Render crisp full-res ASCII grid into termFbo
    this._drawTerminalPass(this.termFbo, w, h, cols, rows, bgRgb);

    // Pass 1: Optional textShader (runs first on plain terminal, exact Ghostty order)
    let textTex = this.termTex;
    if (tx) {
      if (!bg) {
        this._drawGhosttyPass(tx, this.termTex, null, w, h, timeSec, dtSec, bgRgb, fgRgb);
        return;
      }
      this._drawGhosttyPass(tx, this.termTex, this.pingFbo, w, h, timeSec, dtSec, bgRgb, fgRgb);
      textTex = this.pingTex;
    }

    // Pass 2: Background shader
    const useSplitBg = bgScale < 0.99 && this.shaderSupportsSplitBg.get(ghosttyState.backgroundShader);
    if (useSplitBg) {
      // Update 1x1 dummy background texture (4 bytes!) so verbatim bg shader outputs pure smooth effect
      this.dummyBgPixel[0] = Math.round(bgRgb[0] * 255);
      this.dummyBgPixel[1] = Math.round(bgRgb[1] * 255);
      this.dummyBgPixel[2] = Math.round(bgRgb[2] * 255);
      this.dummyBgPixel[3] = 255;
      gl.bindTexture(gl.TEXTURE_2D, this.dummyBgTex);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, this.dummyBgPixel);

      // Run verbatim bg-*.glsl at scalable resolution (4x-9x fewer fragment evaluations!)
      this._drawGhosttyPass(bg, this.dummyBgTex, this.bgFbo, this.bgW, this.bgH, timeSec, dtSec, bgRgb, fgRgb);
      // Composite bilinearly-upscaled background BEHIND razor-sharp full-res text!
      this._drawCompositePass(this.bgTex, textTex, w, h, bgRgb);
    } else {
      // Full-resolution verbatim pass
      this._drawGhosttyPass(bg, textTex, null, w, h, timeSec, dtSec, bgRgb, fgRgb);
    }
  }
}

function resolveGhosttyState(timeline, elapsed) {
  let ev = timeline[0] || {};
  for (let i = 0; i < timeline.length; i++) {
    if (timeline[i].at <= elapsed) ev = timeline[i];
    else break;
  }
  const palette = DEFAULT_GHOSTTY_PALETTE.map(hexToRgb01);
  for (const entry of ev.palette || []) {
    if (entry.index >= 0 && entry.index < 16) {
      palette[entry.index] = hexToRgb01(entry.color);
    }
  }
  const bgHex = ev.background || '#03040a';
  const fgHex = ev.foreground || '#c5c8c6';
  return {
    label: ev.label || '',
    at: ev.at ?? 0,
    backgroundShader: ev.backgroundShader || null,
    textShader: ev.textShader || null,
    bgHex,
    fgHex,
    bgRgb: hexToRgb01(bgHex),
    fgRgb: hexToRgb01(fgHex),
    palette,
  };
}

function collectTemplateChars(choreography) {
  const chars = new Set();
  const objs = choreography?.templates?.objects || {};
  for (const tpl of Object.values(objs)) {
    const raw = Array.isArray(tpl.shape) ? tpl.shape.join('') : String(tpl.shape || tpl.art || '');
    for (const ch of raw) {
      if (ch !== ' ' && ch !== '\n' && ch !== '\r') chars.add(ch);
    }
  }
  return [...chars];
}

function fmtTime(sec) {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${String(r).padStart(2, '0')}`;
}

const QUALITY_LEVELS = [
  { scale: 0.5, label: 'BG: 50%' },
  { scale: 0.75, label: 'BG: 75%' },
  { scale: 1.0, label: 'BG: 100%' },
  { scale: 0.35, label: 'BG: 35%' },
];

async function boot() {
  const statusEl = document.getElementById('load-status');
  const startBtn = document.getElementById('btn-start');
  const curtain = document.getElementById('curtain');
  const stageCanvas = document.getElementById('stage');
  const hud = document.getElementById('hud');
  const osd = document.getElementById('osd');
  const scrubber = document.getElementById('scrubber');
  const scrubberFill = document.getElementById('scrubber-fill');
  const markerLayer = document.getElementById('scrubber-markers');
  const timeEl = document.getElementById('time-display');
  const actLabelEl = document.getElementById('act-label');
  const btnPlay = document.getElementById('btn-play');
  const btnQuality = document.getElementById('btn-quality');
  const btnShaders = document.getElementById('btn-shaders');
  const btnOsd = document.getElementById('btn-osd');
  const btnFs = document.getElementById('btn-fs');

  statusEl.textContent = 'Loading performance bundle & engine modules…';

  const [
    { ChoreographyManager },
    { ColorSystem },
    { ObjectRenderer },
    { PatternRenderer },
    bundleResp,
  ] = await Promise.all([
    import('./engine/playback/choreography/choreography-manager.js'),
    import('./engine/playback/core/color-system.js'),
    import('./engine/playback/rendering/object-renderer.js'),
    import('./engine/playback/rendering/pattern-renderer.js'),
    fetch('./assets/performance.json'),
  ]);

  if (!bundleResp.ok) throw new Error(`Failed to fetch performance.json (${bundleResp.status})`);
  const bundle = await bundleResp.json();

  document.getElementById('piece-title').textContent = bundle.title;
  document.getElementById('piece-subtitle').textContent = bundle.subtitle;

  const renderManager = new GridRenderManager(
    ColorSystem,
    ObjectRenderer,
    PatternRenderer,
    bundle.choreography.settings
  );

  const prebakeChars = collectTemplateChars(bundle.choreography);
  const compositor = new GhosttyWebGLCompositor(
    stageCanvas,
    bundle.ghostty.shaders,
    prebakeChars,
    renderManager.cellW,
    renderManager.cellH
  );
  if (compositor.compileErrors.length > 0) {
    statusEl.textContent = `Shader warning: ${compositor.compileErrors.map((e) => e.id).join(', ')}`;
  }

  // Default to 50% BG scale on hardware GPU, 35% on software WebGL fallback
  let qualityIdx = compositor.isSoftwareRenderer ? 3 : 0;
  let bgScale = QUALITY_LEVELS[qualityIdx].scale;
  btnQuality.textContent = QUALITY_LEVELS[qualityIdx].label;

  const choreographyManager = new ChoreographyManager(bundle.choreography, renderManager, 60);
  const envFps = bundle.envelopeFps || 30;
  const duration = bundle.duration || bundle.choreography.metadata?.duration || 479;
  const ghosttyTimeline = bundle.ghostty.timeline || [];

  const getAudioDataAt = (timeSec) => {
    const idx = Math.max(0, Math.min(bundle.samples.length - 1, Math.floor(timeSec * envFps)));
    return {
      amplitude: bundle.samples[idx] || 0,
      velocity: bundle.velocities[idx] || 0,
    };
  };

  for (const ev of ghosttyTimeline) {
    if (!ev.at || ev.at <= 0 || ev.at >= duration) continue;
    const tick = document.createElement('div');
    tick.className = 'marker';
    tick.style.left = `${(ev.at / duration) * 100}%`;
    tick.title = `${fmtTime(ev.at)} — ${ev.label}`;
    markerLayer.appendChild(tick);
  }

  // Use preload='metadata' so page load never floods the server with a 19 MB download upfront
  const audio = new Audio();
  audio.preload = 'metadata';
  audio.crossOrigin = 'anonymous';
  audio.src = bundle.audioUrl;

  let started = false;
  let shadersEnabled = true;
  let showOsd = false;
  let lastWallMs = performance.now();
  let lastCurtainRenderMs = 0;
  let lastAudioTime = 0;
  let currentTime = 0;
  let pendingSeekTime = null;
  let fpsAvg = 60;
  let cpuMsAvg = 1.0;
  let lastState = { objects: [] };
  let lastOccupiedCells = 0;
  let idleTimer = null;
  let rafId = null;

  audio.addEventListener('loadedmetadata', () => {
    if (pendingSeekTime !== null) {
      audio.currentTime = Math.min(pendingSeekTime, Math.max(0, (audio.duration || duration) - 0.05));
      pendingSeekTime = null;
    }
  });

  // Cleanly release audio connection on tab close / navigation
  const releaseResources = () => {
    if (rafId !== null) cancelAnimationFrame(rafId);
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
  };
  window.addEventListener('pagehide', releaseResources);

  choreographyManager.start();
  lastState = choreographyManager.seekTo(0, { getAudioData: getAudioDataAt });

  const drawFrame = (elapsed, dt, shaderTime = elapsed) => {
    const t0 = performance.now();
    const { amplitude } = getAudioDataAt(elapsed);
    const gState = resolveGhosttyState(ghosttyTimeline, elapsed);

    lastOccupiedCells = renderManager.updateGrid(
      lastState.objects,
      amplitude,
      elapsed,
      gState.fgHex,
      compositor.atlas
    );
    compositor.render(renderManager, gState, shaderTime, dt, shadersEnabled, bgScale);

    const frameCpuMs = performance.now() - t0;
    cpuMsAvg = cpuMsAvg * 0.9 + frameCpuMs * 0.1;

    timeEl.textContent = `${fmtTime(elapsed)} / ${fmtTime(duration)}`;
    scrubberFill.style.width = `${Math.min(100, Math.max(0, (elapsed / duration) * 100))}%`;
    actLabelEl.textContent = gState.label;

    if (showOsd) {
      const bars = Math.round(amplitude * 24);
      const meter = '█'.repeat(bars) + '░'.repeat(24 - bars);
      osd.innerHTML = [
        `<div><span>TIME</span> ${elapsed.toFixed(2)}s / ${duration.toFixed(1)}s</div>`,
        `<div><span>GRID</span> ${renderManager.cols}×${renderManager.rows} (${renderManager.stageW}×${renderManager.stageH}px, BG ${Math.round(bgScale * 100)}%)</div>`,
        `<div><span>PERF</span> ${fpsAvg.toFixed(0)} FPS | CPU ${cpuMsAvg.toFixed(2)}ms | OBJS ${lastState.objects.length} (${lastOccupiedCells} cells)</div>`,
        `<div><span>GPU</span> ${compositor.rendererInfo.slice(0, 42)} · Atlas ${compositor.atlas.map.size}/${ATLAS_CAPACITY}</div>`,
        `<div><span>AMP</span> ${meter} ${(amplitude * 100).toFixed(0)}%</div>`,
        `<div><span>BG</span> ${shadersEnabled ? (gState.backgroundShader || 'none') : 'OFF'} · <span>TX</span> ${shadersEnabled ? (gState.textShader || 'none') : 'OFF'}</div>`,
        `<div class="osd-act">${gState.label}</div>`,
      ].join('');
    }
  };

  drawFrame(0, 1 / 60, 0);

  // If Google Fonts JetBrains Mono finishes loading after initial paint, refresh glyph atlas once
  if (document.fonts?.ready) {
    document.fonts.ready.then(() => {
      compositor.atlas.rebuild(renderManager.cellW, renderManager.cellH, true);
      drawFrame(currentTime, 1 / 60, currentTime);
    }).catch(() => {});
  }

  const performSeek = (targetSec) => {
    const t = Math.max(0, Math.min(duration - 0.05, targetSec));
    currentTime = t;
    if (Number.isFinite(audio.duration) || audio.readyState >= 1) {
      audio.currentTime = t;
      pendingSeekTime = null;
    } else {
      pendingSeekTime = t;
    }
    lastState = choreographyManager.seekTo(t, { getAudioData: getAudioDataAt });
    choreographyManager.startTime = Date.now() - Math.round(t * 1000);
    lastAudioTime = t;
    drawFrame(t, 1 / 60, t);
  };

  // Expose diagnostic & verification hook
  window.__MEDIOCRE_WEB__ = {
    bundle,
    compositor,
    renderManager,
    choreographyManager,
    seekTo: (t) => performSeek(t),
    renderNow: (t = currentTime) => drawFrame(t, 1 / 60, t),
    getState: () => ({
      started,
      shadersEnabled,
      bgScale,
      rendererInfo: compositor.rendererInfo,
      isSoftwareRenderer: compositor.isSoftwareRenderer,
      atlasGlyphs: compositor.atlas.map.size,
      compileErrors: compositor.compileErrors,
      compiledShaders: [...compositor.programs.keys()],
      cols: renderManager.cols,
      rows: renderManager.rows,
      stageW: renderManager.stageW,
      stageH: renderManager.stageH,
      objects: lastState.objects.length,
      occupiedCells: lastOccupiedCells,
      cpuMsAvg: +cpuMsAvg.toFixed(2),
      fpsAvg: +fpsAvg.toFixed(1),
      time: currentTime,
      audioReadyState: audio.readyState,
    }),
  };

  const togglePlay = async () => {
    if (!started) {
      started = true;
      curtain.classList.add('hidden');
      hud.classList.add('visible');
    }
    if (audio.paused) {
      try {
        if (pendingSeekTime !== null && (Number.isFinite(audio.duration) || audio.readyState >= 1)) {
          audio.currentTime = pendingSeekTime;
          pendingSeekTime = null;
        }
        await audio.play();
        btnPlay.textContent = '❚❚';
        lastWallMs = performance.now();
        currentTime = audio.currentTime;
        lastAudioTime = currentTime;
        choreographyManager.startTime = Date.now() - Math.round(currentTime * 1000);
        drawFrame(currentTime, 1 / 60, currentTime);
      } catch (err) {
        console.error('Audio play failed:', err);
      }
    } else {
      audio.pause();
      btnPlay.textContent = '▶';
    }
  };

  startBtn.disabled = false;
  statusEl.textContent =
    `Ready · GPU Glyph Atlas (${compositor.atlas.map.size} glyphs) · ${compositor.programs.size} WebGL2 shaders · ${fmtTime(duration)}`;

  startBtn.addEventListener('click', () => togglePlay());
  btnPlay.addEventListener('click', () => togglePlay());

  document.querySelectorAll('[data-jump]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const t = parseFloat(btn.dataset.jump);
      if (!started) {
        started = true;
        curtain.classList.add('hidden');
        hud.classList.add('visible');
      }
      performSeek(t);
      if (audio.paused) {
        try {
          await audio.play();
          btnPlay.textContent = '❚❚';
        } catch {}
      }
    });
  });

  const cycleQuality = () => {
    qualityIdx = (qualityIdx + 1) % QUALITY_LEVELS.length;
    bgScale = QUALITY_LEVELS[qualityIdx].scale;
    btnQuality.textContent = QUALITY_LEVELS[qualityIdx].label;
    drawFrame(currentTime, 1 / 60, currentTime);
  };
  btnQuality.addEventListener('click', cycleQuality);

  btnShaders.addEventListener('click', () => {
    shadersEnabled = !shadersEnabled;
    btnShaders.classList.toggle('active', shadersEnabled);
    btnShaders.textContent = shadersEnabled ? 'GLSL: ON' : 'GLSL: OFF';
    drawFrame(currentTime, 1 / 60, currentTime);
  });

  btnOsd.addEventListener('click', () => {
    showOsd = !showOsd;
    btnOsd.classList.toggle('active', showOsd);
    osd.classList.toggle('hidden', !showOsd);
    if (showOsd) drawFrame(currentTime, 1 / 60, currentTime);
  });

  btnFs.addEventListener('click', () => {
    if (!document.fullscreenElement) document.documentElement.requestFullscreen?.();
    else document.exitFullscreen?.();
  });

  let dragging = false;
  const scrubFromPointer = (clientX) => {
    const rect = scrubber.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    performSeek(frac * duration);
  };
  scrubber.addEventListener('pointerdown', (e) => {
    dragging = true;
    scrubber.setPointerCapture(e.pointerId);
    scrubFromPointer(e.clientX);
  });
  scrubber.addEventListener('pointermove', (e) => {
    if (dragging) scrubFromPointer(e.clientX);
  });
  scrubber.addEventListener('pointerup', () => { dragging = false; });

  window.addEventListener('keydown', (e) => {
    if (e.target.tagName === 'INPUT') return;
    if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
    else if (e.code === 'ArrowRight') { e.preventDefault(); performSeek(currentTime + 5); }
    else if (e.code === 'ArrowLeft') { e.preventDefault(); performSeek(currentTime - 5); }
    else if (e.code === 'ArrowUp') { e.preventDefault(); performSeek(currentTime + 20); }
    else if (e.code === 'ArrowDown') { e.preventDefault(); performSeek(currentTime - 20); }
    else if (e.key === 'g' || e.key === 'G') { btnShaders.click(); }
    else if (e.key === 'q' || e.key === 'Q') { cycleQuality(); }
    else if (e.key === 'o' || e.key === 'O') { btnOsd.click(); }
    else if (e.key === 'f' || e.key === 'F') { btnFs.click(); }
    else if (e.key === 'h' || e.key === 'H') { hud.classList.toggle('force-hide'); }
  });

  const bumpHud = () => {
    if (!started) return;
    hud.classList.remove('idle');
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (!audio.paused) hud.classList.add('idle');
    }, 3500);
  };
  window.addEventListener('mousemove', bumpHud);

  window.addEventListener('resize', () => {
    renderManager.resize(window.innerWidth, window.innerHeight);
    lastState = choreographyManager.seekTo(currentTime, { getAudioData: getAudioDataAt });
    choreographyManager.startTime = Date.now() - Math.round(currentTime * 1000);
    drawFrame(currentTime, 1 / 60, currentTime);
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      lastWallMs = performance.now();
      drawFrame(currentTime, 1 / 60, currentTime);
    }
  });

  audio.addEventListener('ended', () => {
    btnPlay.textContent = '▶';
    hud.classList.remove('idle');
  });

  // Main animation loop: zero wasted GPU work when hidden, paused, or idle on curtain
  const tick = (nowMs) => {
    rafId = requestAnimationFrame(tick);
    if (document.hidden) return;

    const wallDt = Math.min(0.1, Math.max(0.001, (nowMs - lastWallMs) / 1000));
    lastWallMs = nowMs;

    if (!started) {
      // Gentle 15 FPS backdrop preview behind opening curtain
      if (nowMs - lastCurtainRenderMs < 66) return;
      lastCurtainRenderMs = nowMs;
      const gState = resolveGhosttyState(ghosttyTimeline, currentTime);
      compositor.render(renderManager, gState, nowMs / 1000, 0.066, shadersEnabled, bgScale);
      return;
    }

    if (audio.paused) {
      // Zero GPU burn while paused! (Redrawn immediately on seek/resize/toggles)
      return;
    }

    fpsAvg = fpsAvg * 0.92 + (1 / wallDt) * 0.08;

    const elapsed = audio.currentTime;
    currentTime = elapsed;
    const audioDt = elapsed - lastAudioTime;
    lastAudioTime = elapsed;

    if (audioDt < -0.15 || audioDt > 1.2) {
      lastState = choreographyManager.seekTo(elapsed, { getAudioData: getAudioDataAt });
      choreographyManager.startTime = Date.now() - Math.round(elapsed * 1000);
    } else if (audioDt > 0) {
      choreographyManager.startTime = Date.now() - Math.round(elapsed * 1000);
      const { amplitude, velocity } = getAudioDataAt(elapsed);
      lastState = choreographyManager.update(audioDt, { amplitude, velocity });
    }

    drawFrame(elapsed, wallDt, elapsed);
  };

  rafId = requestAnimationFrame(tick);
}

boot().catch((err) => {
  console.error(err);
  const el = document.getElementById('load-status');
  if (el) el.textContent = `Error: ${err.message}`;
});
