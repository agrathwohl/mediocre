/**
 * Object Renderer Module
 * 
 * Renders individual visual objects to the screen buffer.
 * Handles color effects, transformations, and positioning.
 * 
 * @module playback/rendering/object-renderer
 * 
 * @example
 * import { ObjectRenderer } from './object-renderer.js';
 * 
 * const renderer = new ObjectRenderer(colorSystem, artManipulator);
 * renderer.renderObject(obj, buffer, colorBuffer, amplitude, elapsed);
 */

import { mirrorArt, flipArt, invertArt } from '../transformations/basic-transforms.js';
import {
  glitchArt,
  shatterArt,
  pixelateArt,
  corruptArt,
  dissolveArt,
  explodeArt,
  meltArt,
  noiseArt,
  morphArt,
} from '../transformations/effect-transforms.js';
import {
  vortexArt,
  liquifyArt,
  crystallizeArt,
  wormholeArt,
  electricArt,
  fractalArt,
  quantumArt,
  plasmaArt,
  singularityArt,
  inversionArt,
} from '../transformations/advanced-transforms.js';

/**
 * Color effect types
 * @type {string[]}
 */
export const COLOR_EFFECTS = ['rainbow', 'glitch', 'inverted', 'normal'];

/** Effects that use Math.random() and should step at ~14 Hz rather than 60 Hz static */
const STOCHASTIC_EFFECTS = new Set([
  'glitch',
  'shatter',
  'melt',
  'liquify',
  'electric',
  'corrupt',
  'noise',
  'pixelate',
]);

/** Terminal character cell height-to-width ratio (cells are ~2x taller than wide) */
const CELL_ASPECT = 2.0;

/**
 * Remap directional ASCII/Unicode glyphs when rotated so lines and arrows stay oriented.
 * @param {string} ch
 * @param {number} rotation - Rotation in radians
 * @returns {string}
 */
function rotateGlyph(ch, rotation) {
  const norm = ((rotation % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
  const octant = Math.round(norm / (Math.PI / 4)) % 8;
  if (octant === 0) return ch;

  const lineCycle = ['─', '╲', '│', '╱'];
  const lineIdx = lineCycle.indexOf(ch);
  if (lineIdx !== -1) return lineCycle[(lineIdx + octant) % 4];

  const asciiLineCycle = ['-', '\\', '|', '/'];
  const asciiIdx = asciiLineCycle.indexOf(ch);
  if (asciiIdx !== -1) return asciiLineCycle[(asciiIdx + octant) % 4];

  const quarter = Math.round(norm / (Math.PI / 2)) % 4;
  if (quarter === 0) return ch;

  const dblCycle = ['═', '║'];
  const dblIdx = dblCycle.indexOf(ch);
  if (dblIdx !== -1) return dblCycle[(dblIdx + quarter) % 2];

  const triCycle = ['▲', '▶', '▼', '◀'];
  const triIdx = triCycle.indexOf(ch);
  if (triIdx !== -1) return triCycle[(triIdx + quarter) % 4];

  const triOpen = ['△', '▷', '▽', '◁'];
  const triOpenIdx = triOpen.indexOf(ch);
  if (triOpenIdx !== -1) return triOpen[(triOpenIdx + quarter) % 4];

  return ch;
}

/**
 * Scale an ANSI 24-bit foreground color (\x1b[38;2;R;G;Bm) by alpha (0..1).
 * @param {string} ansi
 * @param {number} alpha
 * @returns {string}
 */
function applyAlphaToAnsi(ansi, alpha) {
  if (!ansi || alpha >= 0.999) return ansi;
  const a = Math.max(0, Math.min(1, alpha));
  return ansi.replace(/\x1b\[38;2;(\d+);(\d+);(\d+)m/i, (_, r, g, b) =>
    `\x1b[38;2;${Math.round(Number(r) * a)};${Math.round(Number(g) * a)};${Math.round(Number(b) * a)}m`
  );
}

/**
 * ObjectRenderer class for rendering individual objects
 */
export class ObjectRenderer {
  /**
   * Creates a new ObjectRenderer instance
   * @param {ColorSystem} colorSystem - Color system for generating colors
   * @param {Object} [artManipulator] - Art manipulator for transformations
   */
  constructor(colorSystem, artManipulator = null) {
    this.colorSystem = colorSystem;
    this.artManipulator = artManipulator;
  }

  /**
   * Renders a single object to the screen buffers
   * @param {Object} obj - Object to render
   * @param {Array<Array<string>>} buffer - Screen character buffer
   * @param {Array<Array<string>>} colorBuffer - Screen color buffer
   * @param {number} amplitude - Audio amplitude
   * @param {number} elapsed - Elapsed time
   * @param {number} objectIndex - Index for color offset
   * @param {number} screenWidth - Screen width
   * @param {number} screenHeight - Screen height
   * @returns {Object} Render stats { charsRendered, colorsApplied }
   */
  renderObject(obj, buffer, colorBuffer, amplitude, elapsed, objectIndex, screenWidth, screenHeight) {
    let charsRendered = 0;
    let colorsApplied = 0;

    // Truly hide objects faded to zero alpha instead of painting black silhouettes
    let effectiveAlpha = obj.alpha ?? 1;
    if (obj.audioMap?.property === 'alpha') {
      const inten = obj.audioMap.intensity ?? 1;
      const boost = Math.max(0, Math.min(1, 0.3 + amplitude * 0.9 * inten));
      effectiveAlpha = Math.max(0, Math.min(1, effectiveAlpha * boost));
    }
    if (effectiveAlpha <= 0.02) {
      return { charsRendered: 0, colorsApplied: 0 };
    }

    // Apply ASCII morphs, mirrors/flips, entrance reveals, distortion effects, and live audio-map effects
    const artAfterEffects = this.applyArtEffects(obj, elapsed, amplitude);

    // Effective scale (includes live audio-map scale bounce if active)
    let effectiveScale = obj.scale ?? 1;
    if (obj.audioMap?.property === 'scale') {
      const inten = obj.audioMap.intensity ?? 1;
      effectiveScale = Math.max(0.15, Math.min(6, effectiveScale * (1 + amplitude * 0.5 * inten)));
    }

    // Transform the art (continuous fractional scale & arbitrary signed rotation)
    const transformed = this.transformArt(artAfterEffects, effectiveScale, obj.rotation ?? 0);
    if (transformed.length === 0) {
      return { charsRendered: 0, colorsApplied: 0 };
    }

    // Determine colors (with alpha applied to both hex and ColorSystem colors)
    const colors = this.determineColors(obj, amplitude, elapsed, objectIndex, effectiveAlpha);
    const { borderColor, interiorColor } = colors;

    // Render offset from live audio-map jitter (does not permanently drift obj.x/y)
    let jitterX = 0;
    let jitterY = 0;
    if (obj.audioMap?.property === 'jitter') {
      const vel = obj._liveAudioVelocity ?? amplitude;
      const inten = obj.audioMap.intensity ?? 1;
      if (vel > 0.06) {
        const mag = vel * 4 * inten;
        const tick = Math.floor(elapsed * 20);
        jitterX = Math.sin(tick * 12.9898 + (obj.id || 0)) * mag;
        jitterY = Math.cos(tick * 78.233 + (obj.id || 0)) * mag * 0.5;
      }
    }

    // Anchor transformed art around (obj.x, obj.y) center so scales & spins stay centered
    const rows = transformed.map((line) => Array.from(line));
    const artHeight = rows.length;
    const artWidth = rows.reduce((max, row) => Math.max(max, row.length), 0);
    const startY = Math.round(obj.y + jitterY - artHeight / 2);
    const startX = Math.round(obj.x + jitterX - artWidth / 2);

    // Render each character
    for (let y = 0; y < rows.length; y++) {
      const row = rows[y];
      for (let x = 0; x < row.length; x++) {
        const screenY = startY + y;
        const screenX = startX + x;

        // Check bounds
        if (
          screenY >= 0 &&
          screenY < screenHeight &&
          screenX >= 0 &&
          screenX < screenWidth
        ) {
          const char = row[x];
          if (char !== " ") {
            buffer[screenY][screenX] = char;
            charsRendered++;

            // Determine final color based on effects
            const finalColor = this.determinePixelColor(
              obj,
              rows,
              y,
              x,
              screenX,
              screenY,
              borderColor,
              interiorColor,
              elapsed,
              effectiveAlpha
            );

            colorBuffer[screenY][screenX] = finalColor;
            colorsApplied++;
          }
        }
      }
    }

    return { charsRendered, colorsApplied };
  }

  /**
   * Runs one named ASCII effect function on an { art } wrapper.
   * @param {Object} artObj - { art: string }
   * @param {string} name - Normalized lowercase effect name
   * @param {number} progress - Normalized progress [0..1]
   * @param {number} elapsed - Global elapsed seconds
   * @param {number} intensity - Effect strength multiplier
   * @param {boolean} isExit - True when running as a despawn/destroy exit effect
   * @param {boolean} isPersistent - True when duration === 0 (continuous until cleared)
   * @returns {Object}
   */
  _runNamedArtEffect(artObj, name, progress, elapsed, intensity = 1, isExit = false, isPersistent = false) {
    const inten = Math.max(0.1, Math.min(2.5, Number.isFinite(intensity) ? intensity : 1));
    const p = Math.max(0, Math.min(1, progress));

    switch (name) {
      case 'mirror':
        return mirrorArt(artObj);
      case 'flip':
        return flipArt(artObj);
      case 'invert':
        return invertArt(artObj);
      case 'glitch':
        return glitchArt(artObj, Math.min(0.92, 0.35 * inten));
      case 'shatter':
        return shatterArt(artObj, Math.min(0.85, (isExit ? 0.15 + p * 0.65 : 0.25) * inten));
      case 'pixelate':
        return pixelateArt(artObj);
      case 'corrupt':
        return corruptArt(artObj, Math.min(0.85, 0.25 * inten), Math.min(0.65, 0.15 * inten));
      case 'dissolve':
        return dissolveArt(artObj, Math.min(1, p * inten));
      case 'explode':
        return explodeArt(artObj, Math.min(1.5, (isPersistent ? 0.5 : p) * inten));
      case 'melt':
        return meltArt(artObj, Math.min(1, (isPersistent ? 0.55 : p) * inten));
      case 'liquify':
        return liquifyArt(artObj, Math.min(1, (isPersistent ? 0.55 : p) * inten));
      case 'noise':
        return noiseArt(artObj, Math.min(0.55, 0.12 * inten));
      case 'crystallize':
        return crystallizeArt(artObj);
      case 'electric':
        return electricArt(artObj);
      case 'fractal':
        return fractalArt(artObj);
      case 'inversion':
      case 'inside-out':
        return inversionArt(artObj);
      case 'plasma':
        return plasmaArt(artObj, elapsed * 4.5 * inten);
      case 'quantum':
        return quantumArt(artObj, elapsed * 5.0 * inten);
      case 'vortex': {
        const strength = isExit
          ? p * 0.85 * inten
          : isPersistent
            ? Math.sin(elapsed * 2.2) * 0.45 * inten
            : Math.sin(p * Math.PI) * 0.65 * inten;
        return vortexArt(artObj, strength);
      }
      case 'wormhole': {
        const pull = isExit
          ? Math.min(0.98, p * inten)
          : isPersistent
            ? (0.35 + 0.25 * Math.sin(elapsed * 2.5)) * Math.min(1.4, inten)
            : Math.min(0.92, Math.sin(p * Math.PI) * 0.85 * inten);
        return wormholeArt(artObj, pull);
      }
      case 'singularity': {
        if (p < 0.45) {
          return singularityArt(artObj, 0, Math.min(1, (p / 0.45) * inten));
        }
        return singularityArt(artObj, 1, Math.min(1, ((p - 0.45) / 0.55) * inten));
      }
      default:
        return artObj;
    }
  }

  /**
   * Applies active ASCII art transformations (morph, mirror/flip, entrance reveal,
   * timed/persistent effects, legacy flags, and audio-reactive distortions).
   * @param {Object} obj
   * @param {number} elapsed
   * @param {number} amplitude
   * @returns {string}
   */
  applyArtEffects(obj, elapsed = 0, amplitude = 0) {
    let baseArt = typeof obj.art === 'string' ? obj.art : (obj.art?.art || '');
    if (!baseArt) return baseArt;

    // 1. Shape-to-shape morphing
    if (obj.morphState && obj.morphState.toArt) {
      const m = obj.morphState;
      const progress = m.duration > 0 ? Math.min(1, Math.max(0, m.elapsed / m.duration)) : 1;
      baseArt = morphArt({ art: m.fromArt }, { art: m.toArt }, progress).art;
    }

    let wrapped = { art: baseArt };

    // 2. Persistent geometric mirror / flip
    if (obj.mirrorX) wrapped = mirrorArt(wrapped);
    if (obj.flipY) wrapped = flipArt(wrapped);

    // 3. Entrance reveal (plays in reverse: distorted/dissolved -> solid)
    if (obj.entranceEffect && obj.entranceEffect.name) {
      const ent = obj.entranceEffect;
      const p = ent.duration > 0 ? Math.min(1, Math.max(0, ent.elapsed / ent.duration)) : 1;
      const invP = 1 - p;
      if (invP > 0.01) {
        const entName = ent.name.toLowerCase();
        if (entName === 'dissolve' || entName === 'materialize') {
          wrapped = dissolveArt(wrapped, invP);
        } else if (entName === 'wormhole') {
          wrapped = wormholeArt(wrapped, invP * 0.9);
        } else if (entName === 'quantum') {
          wrapped = quantumArt(wrapped, elapsed * 8);
        } else if (entName === 'glitch') {
          wrapped = glitchArt(wrapped, invP * 0.6);
        } else if (entName === 'shatter') {
          wrapped = shatterArt(wrapped, invP * 0.5);
        }
      }
    }

    // 4. Active named effect (timed or persistent)
    const ae = obj.activeEffect;
    if (ae && ae.name && ae.name !== 'none' && ae.name !== 'rainbow' && ae.name !== 'multiply') {
      const name = ae.name.toLowerCase();
      const isPersistent = !(ae.duration > 0);
      const progress = isPersistent ? 0.5 : Math.min(1, Math.max(0, ae.elapsed / ae.duration));

      if (STOCHASTIC_EFFECTS.has(name)) {
        const tick = Math.floor(elapsed * 14);
        const cacheKey = `${name}:${tick}:${Math.round(progress * 20)}:${wrapped.art.length}`;
        if (obj._effectCacheKey === cacheKey && typeof obj._effectCacheArt === 'string') {
          wrapped = { art: obj._effectCacheArt };
        } else {
          wrapped = this._runNamedArtEffect(wrapped, name, progress, elapsed, ae.intensity ?? 1, !!ae.isExit, isPersistent);
          obj._effectCacheKey = cacheKey;
          obj._effectCacheArt = wrapped.art;
        }
      } else {
        wrapped = this._runNamedArtEffect(wrapped, name, progress, elapsed, ae.intensity ?? 1, !!ae.isExit, isPersistent);
      }
    } else {
      // Legacy boolean flags compatibility (if set directly without activeEffect)
      if (obj.inverted) wrapped = invertArt(wrapped);
      if (obj.pixelated) wrapped = pixelateArt(wrapped);
      if (obj.glitching) wrapped = glitchArt(wrapped, 0.3);
      if (obj.shattered) wrapped = shatterArt(wrapped, 0.25);
      if (obj.exploding) wrapped = explodeArt(wrapped, obj.transformProgress || 0.5);
      if (obj.melting) wrapped = meltArt(wrapped, obj.transformProgress || 0.5);
    }

    // 5. Live audio-map ASCII distortions
    if (obj.audioMap) {
      const inten = obj.audioMap.intensity ?? 1;
      if (obj.audioMap.property === 'wave' && amplitude > 0.05) {
        wrapped = plasmaArt(wrapped, elapsed * (3 + amplitude * 6) * inten);
      } else if (obj.audioMap.property === 'glitch') {
        const vel = obj._liveAudioVelocity ?? amplitude;
        if (vel > 0.1) {
          const tick = Math.floor(elapsed * 16);
          const gKey = `ag:${tick}`;
          if (obj._audioGlitchKey === gKey && typeof obj._audioGlitchArt === 'string') {
            wrapped = { art: obj._audioGlitchArt };
          } else {
            wrapped = glitchArt(wrapped, Math.min(0.85, vel * 0.9 * inten));
            obj._audioGlitchKey = gKey;
            obj._audioGlitchArt = wrapped.art;
          }
        }
      }
    }

    return wrapped.art;
  }

  /**
   * Transforms art with continuous fractional scale and arbitrary signed rotation.
   * @param {Object|string} art - Art string or object with .art property
   * @param {number} scale - Scale factor (supports fractional values like 0.85, 1.15, 1.5)
   * @param {number} rotation - Rotation in radians (supports arbitrary positive/negative angles)
   * @returns {Array<string>} Transformed lines
   */
  transformArt(art, scale = 1, rotation = 0) {
    // Handle both string art and object with art property
    const artString = typeof art === 'string' ? art : (art?.art || '');
    
    // Use art manipulator if available
    if (this.artManipulator && this.artManipulator.transformArt) {
      return this.artManipulator.transformArt(artString, scale, rotation);
    }

    const rawLines = artString.split("\n");
    const safeScale = Number.isFinite(scale) && scale > 0 ? Math.min(scale, 6) : 1;
    const safeRot = Number.isFinite(rotation) ? rotation : 0;
    const normRot = ((safeRot % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
    const hasRotation = normRot > 0.01 && (Math.PI * 2 - normRot) > 0.01;
    const hasScale = Math.abs(safeScale - 1) > 0.01;

    // Fast path: identity transform
    if (!hasScale && !hasRotation) {
      return [...rawLines];
    }

    const srcGrid = rawLines.map((line) => Array.from(line));
    const srcH = srcGrid.length;
    const srcW = srcGrid.reduce((max, row) => Math.max(max, row.length), 0);
    if (srcH === 0 || srcW === 0) return [];

    // Pure scaling fast path: deterministic nearest-neighbor resampling (works for 0.8, 1.15, 1.25, 1.5, 2.0...)
    if (!hasRotation) {
      const outH = Math.max(1, Math.min(120, Math.round(srcH * safeScale)));
      const outW = Math.max(1, Math.min(240, Math.round(srcW * safeScale)));
      const scaled = [];
      for (let oy = 0; oy < outH; oy++) {
        const sy = Math.min(srcH - 1, Math.floor(((oy + 0.5) / outH) * srcH));
        const srcRow = srcGrid[sy];
        let line = "";
        for (let ox = 0; ox < outW; ox++) {
          const sx = Math.min(srcW - 1, Math.floor(((ox + 0.5) / outW) * srcW));
          line += srcRow[sx] ?? " ";
        }
        scaled.push(line);
      }
      return scaled;
    }

    // Continuous 2D affine rotation + scaling with terminal cell aspect compensation
    const cos = Math.cos(safeRot);
    const sin = Math.sin(safeRot);
    const halfW = (srcW - 1) / 2;
    const halfH = (srcH - 1) / 2;

    // Project source corners into visual-square coordinates to compute output bounds
    const corners = [
      [-halfW, -halfH * CELL_ASPECT],
      [halfW, -halfH * CELL_ASPECT],
      [-halfW, halfH * CELL_ASPECT],
      [halfW, halfH * CELL_ASPECT],
    ];
    let maxAbsX = 0;
    let maxAbsY = 0;
    for (const [vx, vy] of corners) {
      const rx = Math.abs((vx * cos - vy * sin) * safeScale);
      const ry = Math.abs((vx * sin + vy * cos) * safeScale);
      if (rx > maxAbsX) maxAbsX = rx;
      if (ry > maxAbsY) maxAbsY = ry;
    }

    const outW = Math.max(1, Math.min(240, Math.ceil(maxAbsX * 2) + 1));
    const outH = Math.max(1, Math.min(120, Math.ceil((maxAbsY / CELL_ASPECT) * 2) + 1));
    const outHalfW = (outW - 1) / 2;
    const outHalfH = (outH - 1) / 2;

    const result = [];
    for (let oy = 0; oy < outH; oy++) {
      const vy = (oy - outHalfH) * CELL_ASPECT;
      let line = "";
      for (let ox = 0; ox < outW; ox++) {
        const vx = ox - outHalfW;
        // Inverse affine: rotate by -safeRot and divide by safeScale
        const sxVisual = (vx * cos + vy * sin) / safeScale;
        const syVisual = (-vx * sin + vy * cos) / safeScale;
        const sx = Math.round(sxVisual + halfW);
        const sy = Math.round(syVisual / CELL_ASPECT + halfH);

        if (sy >= 0 && sy < srcH && sx >= 0 && sx < srcGrid[sy].length) {
          const ch = srcGrid[sy][sx];
          line += ch === " " ? " " : rotateGlyph(ch, safeRot);
        } else {
          line += " ";
        }
      }
      result.push(line);
    }

    return result;
  }

  /**
   * Determines border and interior colors for an object
   * @param {Object} obj - Object
   * @param {number} amplitude - Audio amplitude
   * @param {number} elapsed - Elapsed time
   * @param {number} index - Object index for color offset
   * @param {number} [effectiveAlpha] - Optional overridden alpha (e.g. from audioMap)
   * @returns {Object} { borderColor, interiorColor }
   */
  determineColors(obj, amplitude, elapsed, index, effectiveAlpha = undefined) {
    const alpha = effectiveAlpha ?? obj.alpha ?? 1;
    let borderColor, interiorColor;

    if (obj.audioMap?.property === 'hue') {
      const inten = obj.audioMap.intensity ?? 1;
      const hue = ((elapsed * 45 + amplitude * 240 * inten + index * 37) % 360 + 360) % 360;
      const borderHue = (hue + 40) % 360;
      borderColor = applyAlphaToAnsi(this.colorSystem.hslToAnsi(borderHue, 100, 65), alpha);
      interiorColor = applyAlphaToAnsi(this.colorSystem.hslToAnsi(hue, 90, 52), alpha);
      return { borderColor, interiorColor };
    }

    if (obj.color) {
      if (obj.inverted && obj.color.startsWith('#')) {
        const invHex = this.invertHexColor(obj.color);
        interiorColor = this.parseColorToAnsi(invHex, alpha);
        borderColor = obj.borderColor
          ? this.parseColorToAnsi(obj.borderColor, alpha)
          : this.parseColorToAnsi(obj.color, alpha);
      } else {
        interiorColor = this.parseColorToAnsi(obj.color, alpha);
        borderColor = obj.borderColor
          ? this.parseColorToAnsi(obj.borderColor, alpha)
          : interiorColor;
      }
    } else {
      // Use ColorSystem cycling with alpha dimming applied
      borderColor = applyAlphaToAnsi(
        this.colorSystem.getBorderColor(amplitude + index * 0.1, elapsed),
        alpha
      );
      interiorColor = applyAlphaToAnsi(
        this.colorSystem.getInteriorColor(amplitude + index * 0.15, elapsed),
        alpha
      );
      if (obj.borderColor) {
        borderColor = this.parseColorToAnsi(obj.borderColor, alpha);
      }
    }

    return { borderColor, interiorColor };
  }

  /**
   * Computes RGB complement of a #RGB or #RRGGBB hex string.
   * @param {string} colorStr
   * @returns {string}
   */
  invertHexColor(colorStr) {
    const hex = colorStr.slice(1);
    let r = 255, g = 255, b = 255;
    if (hex.length === 3) {
      r = parseInt(hex[0] + hex[0], 16);
      g = parseInt(hex[1] + hex[1], 16);
      b = parseInt(hex[2] + hex[2], 16);
    } else if (hex.length === 6) {
      r = parseInt(hex.slice(0, 2), 16);
      g = parseInt(hex.slice(2, 4), 16);
      b = parseInt(hex.slice(4, 6), 16);
    }
    const ir = (255 - r).toString(16).padStart(2, '0');
    const ig = (255 - g).toString(16).padStart(2, '0');
    const ib = (255 - b).toString(16).padStart(2, '0');
    return `#${ir}${ig}${ib}`;
  }

  /**
   * Determines final color for a pixel based on effects
   * @param {Object} obj - Object
   * @param {Array<Array<string>>} transformed - Transformed art character rows
   * @param {number} y - Y position in art
   * @param {number} x - X position in art
   * @param {number} screenX - Screen X position
   * @param {number} screenY - Screen Y position
   * @param {string} borderColor - Border color ANSI
   * @param {string} interiorColor - Interior color ANSI
   * @param {number} elapsed - Elapsed time
   * @param {number} [effectiveAlpha] - Optional overridden alpha
   * @returns {string} Final color ANSI
   */
  determinePixelColor(obj, transformed, y, x, screenX, screenY, borderColor, interiorColor, elapsed, effectiveAlpha = undefined) {
    const alpha = effectiveAlpha ?? obj.alpha ?? 1;

    // Rainbow effect
    if (obj.rainbow || obj.activeEffect?.name === 'rainbow') {
      const rainbowHue = ((screenX + screenY + elapsed * 100) * 10) % 360;
      return applyAlphaToAnsi(this.colorSystem.hslToAnsi(rainbowHue, 100, 60), alpha);
    }

    // Glitch effect - erratic glitch hues on ~35% of pixels so object keeps identity while crackling
    const isGlitchActive = obj.glitching || obj.activeEffect?.name === 'glitch' ||
      (obj.audioMap?.property === 'glitch' && (obj._liveAudioVelocity || 0) > 0.12);
    if (isGlitchActive && ((x * 31 + y * 17 + Math.floor(elapsed * 14) * 13) % 10) < 4) {
      const glitchHue = ((x * 73 + y * 137 + Math.floor(elapsed * 14) * 97) % 360 + 360) % 360;
      return applyAlphaToAnsi(this.colorSystem.hslToAnsi(glitchHue, 100, 58), alpha);
    }

    // Electric effect - bright white-cyan spark highlights on lightning glyphs
    if (obj.activeEffect?.name === 'electric') {
      const ch = transformed[y]?.[x];
      if (ch === '⚡' || ch === '↯' || ch === '⌁' || ch === '⟡') {
        return applyAlphaToAnsi('\x1b[38;2;230;250;255m', alpha);
      }
    }

    // Inverted colors
    if (obj.inverted) {
      const isBorder = this.isBorder(transformed, y, x);
      return isBorder ? interiorColor : borderColor;
    }

    // Normal coloring (supports distinct borderColor vs interiorColor)
    const isBorder = this.isBorder(transformed, y, x);
    return isBorder ? borderColor : interiorColor;
  }

  /**
   * Checks if a character is on the border
   * @param {Array<string>} lines - Art lines
   * @param {number} row - Row index
   * @param {number} col - Column index
   * @returns {boolean} True if border
   */
  isBorder(lines, row, col) {
    // Use art manipulator if available
    if (this.artManipulator && this.artManipulator.isBorder) {
      return this.artManipulator.isBorder(lines, row, col);
    }

    // Fallback implementation
    const char = lines[row]?.[col];
    if (!char || char === " ") return false;

    for (let dr = -1; dr <= 1; dr++) {
      for (let dc = -1; dc <= 1; dc++) {
        if (dr === 0 && dc === 0) continue;
        const neighborChar = lines[row + dr]?.[col + dc];
        if (neighborChar === " " || neighborChar === undefined) {
          return true;
        }
      }
    }
    return false;
  }

  /**
   * Parses CSS color string to ANSI
   * @param {string} colorStr - Color string (hex)
   * @returns {string} ANSI color code
   */
  parseColorToAnsi(colorStr, alpha = 1) {
    if (colorStr.startsWith('#')) {
      const hex = colorStr.slice(1);
      let r, g, b;
      if (hex.length === 3) {
        r = parseInt(hex[0] + hex[0], 16);
        g = parseInt(hex[1] + hex[1], 16);
        b = parseInt(hex[2] + hex[2], 16);
      } else {
        r = parseInt(hex.slice(0, 2), 16);
        g = parseInt(hex.slice(2, 4), 16);
        b = parseInt(hex.slice(4, 6), 16);
      }
      return `\x1b[38;2;${Math.round(r * alpha)};${Math.round(g * alpha)};${Math.round(b * alpha)}m`;
    }
    return '\x1b[37m';
  }

  /**
   * Renders multiple objects
   * @param {Array<Object>} objects - Objects to render
   * @param {Array<Array<string>>} buffer - Screen buffer
   * @param {Array<Array<string>>} colorBuffer - Color buffer
   * @param {number} amplitude - Audio amplitude
   * @param {number} elapsed - Elapsed time
   * @param {number} screenWidth - Screen width
   * @param {number} screenHeight - Screen height
   * @returns {Object} Total stats
   */
  renderObjects(objects, buffer, colorBuffer, amplitude, elapsed, screenWidth, screenHeight) {
    let totalChars = 0;
    let totalColors = 0;

    objects.forEach((obj, index) => {
      const stats = this.renderObject(
        obj,
        buffer,
        colorBuffer,
        amplitude,
        elapsed,
        index,
        screenWidth,
        screenHeight
      );
      totalChars += stats.charsRendered;
      totalColors += stats.colorsApplied;
    });

    return { totalChars, totalColors };
  }
}

export default {
  ObjectRenderer,
  COLOR_EFFECTS
};
