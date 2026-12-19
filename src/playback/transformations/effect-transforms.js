/**
 * Effect Transforms Module
 * 
 * Visual effects for ASCII art animations triggered by collisions:
 * - Glitch: Digital corruption artifacts
 * - Shatter: Breaking into pieces
 * - Pixelate: Blocky pixel effect
 * - Corrupt: Random character replacement
 * - Dissolve: Fading away
 * 
 * @module playback/transformations/effect-transforms
 * 
 * @example
 * import { glitchArt, shatterArt, pixelateArt } from './effect-transforms.js';
 * 
 * // Apply glitch effect
 * const glitched = glitchArt(art);
 * 
 * // Apply shatter effect
 * const shattered = shatterArt(art);
 */

/**
 * Glitch effect - Digital corruption with block characters
 * @param {Object} art - Art object with .art property
 * @param {number} [intensity=0.3] - Glitch probability (0-1)
 * @returns {Object} Glitched art object
 */
export function glitchArt(art, intensity = 0.3) {
  const lines = art.art.split("\n");
  const glitchChars = "▓▒░█▄▌▐▀╔╗╚╝║═┌┐└┘│─";
  const glitched = lines.map((line) =>
    line
      .split("")
      .map((char) =>
        Math.random() < intensity && char !== " "
          ? glitchChars[Math.floor(Math.random() * glitchChars.length)]
          : char,
      )
      .join(""),
  );
  return { ...art, art: glitched.join("\n") };
}

/**
 * Shatter effect - Breaks art into offset pieces with gaps
 * @param {Object} art - Art object
 * @param {number} [gapProbability=0.2] - Probability of creating gaps
 * @returns {Object} Shattered art object
 */
export function shatterArt(art, gapProbability = 0.2) {
  const lines = art.art.split("\n");
  const shattered = lines.map((line, i) => {
    const offset = Math.sin(i * 0.5) * 3;
    return (
      " ".repeat(Math.max(0, Math.floor(offset))) +
      line
        .split("")
        .map((char) => (Math.random() < gapProbability ? " " : char))
        .join("")
    );
  });
  return { ...art, art: shattered.join("\n") };
}

/**
 * Pixelate effect - Converts characters to pixel blocks
 * @param {Object} art - Art object
 * @returns {Object} Pixelated art object
 */
export function pixelateArt(art) {
  const lines = art.art.split("\n");
  const pixels = "▪▫◾◽▬▭";
  const pixelated = lines.map((line, i) =>
    line
      .split("")
      .map((char, j) => {
        if (i % 2 === 0 && j % 2 === 0 && char !== " ") {
          return pixels[Math.floor(Math.random() * pixels.length)];
        }
        return char;
      })
      .join(""),
  );
  return { ...art, art: pixelated.join("\n") };
}

/**
 * Corrupt effect - Random ASCII character replacement
 * @param {Object} art - Art object
 * @param {number} [lineCorruption=0.3] - Probability of corrupting entire lines
 * @param {number} [charCorruption=0.1] - Probability of corrupting individual chars
 * @returns {Object} Corrupted art object
 */
export function corruptArt(art, lineCorruption = 0.3, charCorruption = 0.1) {
  const lines = art.art.split("\n");
  const corrupted = lines.map((line) => {
    if (Math.random() < lineCorruption) {
      // Corrupt entire line
      return line
        .split("")
        .map(() => String.fromCharCode(33 + Math.floor(Math.random() * 94)))
        .join("");
    }
    return line
      .split("")
      .map((char) =>
        Math.random() < charCorruption
          ? String.fromCharCode(33 + Math.floor(Math.random() * 94))
          : char,
      )
      .join("");
  });
  return { ...art, art: corrupted.join("\n") };
}

/**
 * Deterministic spatial hash in [0, 1) for monotonic flicker-free transitions.
 * @param {number} x
 * @param {number} y
 * @returns {number}
 */
function cellHash(x, y) {
  let n = ((x * 374761393) ^ (y * 668265263)) >>> 0;
  n = Math.imul(n ^ (n >>> 13), 1274126177) >>> 0;
  return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
}

/**
 * Dissolve effect - Monotonic spatial fade-out based on progress (0-1)
 * @param {Object} art - Art object
 * @param {number} [progress=0.5] - Dissolve progress (0-1)
 * @returns {Object} Dissolved art object
 */
export function dissolveArt(art, progress = 0.5) {
  const p = Math.max(0, Math.min(1, progress));
  if (p <= 0) return { ...art };
  const lines = art.art.split("\n");
  const maxY = Math.max(1, lines.length);
  const dissolved = lines.map((line, y) => {
    const chars = Array.from(line);
    const maxX = Math.max(1, chars.length);
    return chars
      .map((char, x) => {
        if (char === " ") return " ";
        if (p >= 1) return " ";
        // Combine diagonal sweep with deterministic per-cell noise
        const sweep = ((y / maxY) * 0.45 + (x / maxX) * 0.25 + cellHash(x, y) * 0.30);
        if (sweep < p) return " ";
        if (sweep < p + 0.08) return "░";
        return char;
      })
      .join("");
  });
  return { ...art, art: dissolved.join("\n") };
}

/**
 * Explode effect - Scatters characters radially outward from center
 * @param {Object} art - Art object
 * @param {number} [progress=0.5] - Explosion progress (0-1)
 * @returns {Object} Exploded art object
 */
export function explodeArt(art, progress = 0.5) {
  const p = Math.max(0, Math.min(1, progress));
  const lines = art.art.split("\n").map((l) => Array.from(l));
  const srcH = lines.length;
  const srcW = lines.reduce((m, r) => Math.max(m, r.length), 0);
  if (srcH === 0 || srcW === 0) return { ...art };

  const padX = Math.min(24, Math.round(p * 12));
  const padY = Math.min(12, Math.round(p * 6));
  const outH = Math.min(60, srcH + padY * 2);
  const outW = Math.min(120, srcW + padX * 2);
  const srcCx = (srcW - 1) / 2;
  const srcCy = (srcH - 1) / 2;
  const outCx = (outW - 1) / 2;
  const outCy = (outH - 1) / 2;

  const exploded = Array(outH)
    .fill(null)
    .map(() => Array(outW).fill(" "));
  const debris = ["✦", "✧", "·", "*", "░", "▒", "▪"];

  for (let y = 0; y < srcH; y++) {
    for (let x = 0; x < lines[y].length; x++) {
      const ch = lines[y][x];
      if (!ch || ch === " ") continue;
      const dx = x - srcCx;
      const dy = y - srcCy;
      const h = cellHash(x, y);
      const jitterAngle = (h - 0.5) * 0.65 * p;
      const angle = Math.atan2(dy, dx) + jitterAngle;
      const dist = Math.sqrt(dx * dx + dy * dy);
      const boost = 1 + p * (1.8 + h * 1.4);
      const newX = Math.round(outCx + Math.cos(angle) * (dist * boost + p * 2.5));
      const newY = Math.round(outCy + Math.sin(angle) * (dist * boost + p * 1.2));

      if (newY >= 0 && newY < outH && newX >= 0 && newX < outW) {
        if (p > 0.65 && h < (p - 0.5) * 1.6) {
          exploded[newY][newX] = debris[Math.floor(h * debris.length) % debris.length];
        } else {
          exploded[newY][newX] = ch;
        }
      }
    }
  }

  return { ...art, art: exploded.map((line) => line.join("")).join("\n") };
}

/**
 * Melt effect - Dripping characters downward
 * @param {Object} art - Art object
 * @param {number} [progress=0.5] - Melt progress (0-1)
 * @returns {Object} Melted art object
 */
export function meltArt(art, progress = 0.5) {
  const lines = art.art.split("\n");
  const dropChars = ["▼", "▽", "╲", "╱", "│", "┃", "┆", "┊", "╿"];
  const melted = [];

  for (let y = 0; y < lines.length; y++) {
    let line = "";
    for (let x = 0; x < lines[y].length; x++) {
      const char = lines[y][x];
      if (char !== " ") {
        const dripChance = (y / lines.length) * progress;
        if (Math.random() < dripChance) {
          line += dropChars[Math.floor(Math.random() * dropChars.length)];
        } else {
          line += char;
        }
      } else {
        line += char;
      }
    }
    melted.push(line);

    // Add extra drip lines
    if (Math.random() < progress * 0.3 && y < lines.length - 1) {
      let dripLine = "";
      for (let x = 0; x < line.length; x++) {
        if (line[x] !== " " && Math.random() < 0.2) {
          dripLine += dropChars[Math.floor(Math.random() * dropChars.length)];
        } else {
          dripLine += " ";
        }
      }
      melted.push(dripLine);
    }
  }

  return { ...art, art: melted.join("\n") };
}

/**
 * Rainbow effect - Character substitution for color cycling
 * @param {Object} art - Art object
 * @returns {Object} Rainbow art object
 */
export function rainbowArt(art) {
  const lines = art.art.split("\n");
  const rainbowChars = ["░", "▒", "▓", "█", "▄", "▀", "▌", "▐"];

  const rainbow = lines.map((line) =>
    line
      .split("")
      .map((char) => {
        if (char !== " ") {
          return rainbowChars[Math.floor(Math.random() * rainbowChars.length)];
        }
        return char;
      })
      .join(""),
  );

  return { ...art, art: rainbow.join("\n") };
}

/**
 * Noise effect - Adds random characters to empty spaces
 * @param {Object} art - Art object
 * @param {number} [intensity=0.1] - Noise intensity (0-1)
 * @returns {Object} Noisy art object
 */
export function noiseArt(art, intensity = 0.1) {
  const lines = art.art.split("\n");
  const noiseChars = "░▒░·:∙∘○◌○◯◦";

  const noisy = lines.map((line) =>
    line
      .split("")
      .map((char) => {
        if (char === " " && Math.random() < intensity) {
          return noiseChars[Math.floor(Math.random() * noiseChars.length)];
        }
        return char;
      })
      .join(""),
  );

  return { ...art, art: noisy.join("\n") };
}

/**
 * Morph effect - Deterministic centered cell-by-cell blend between source and target art
 * @param {Object} art - Current art object
 * @param {Object} targetArt - Target art object
 * @param {number} progress - Morph progress (0-1)
 * @returns {Object} Morphed art object
 */
export function morphArt(art, targetArt, progress) {
  const p = Math.max(0, Math.min(1, progress));
  const sourceLines = art.art.split("\n").map((l) => Array.from(l));
  const targetLines = targetArt.art.split("\n").map((l) => Array.from(l));
  const srcH = sourceLines.length;
  const tgtH = targetLines.length;
  const srcW = sourceLines.reduce((m, r) => Math.max(m, r.length), 0);
  const tgtW = targetLines.reduce((m, r) => Math.max(m, r.length), 0);

  const height = Math.max(srcH, tgtH);
  const width = Math.max(srcW, tgtW);
  const srcOffY = Math.floor((height - srcH) / 2);
  const srcOffX = Math.floor((width - srcW) / 2);
  const tgtOffY = Math.floor((height - tgtH) / 2);
  const tgtOffX = Math.floor((width - tgtW) / 2);
  const frontierChars = ["░", "▒", "▓", "◈", "✦"];

  const morphed = [];

  for (let y = 0; y < height; y++) {
    let line = "";
    for (let x = 0; x < width; x++) {
      const sy = y - srcOffY;
      const sx = x - srcOffX;
      const ty = y - tgtOffY;
      const tx = x - tgtOffX;
      const sourceChar = (sy >= 0 && sy < srcH && sx >= 0 && sx < sourceLines[sy].length)
        ? sourceLines[sy][sx] : " ";
      const targetChar = (ty >= 0 && ty < tgtH && tx >= 0 && tx < targetLines[ty].length)
        ? targetLines[ty][tx] : " ";

      if (p <= 0) {
        line += sourceChar;
      } else if (p >= 1) {
        line += targetChar;
      } else {
        const h = cellHash(x, y);
        const threshold = h * 0.75 + (y / Math.max(1, height)) * 0.25;
        if (threshold < p - 0.06) {
          line += targetChar;
        } else if (threshold < p + 0.06 && (sourceChar !== " " || targetChar !== " ") && sourceChar !== targetChar) {
          line += frontierChars[Math.floor(h * frontierChars.length) % frontierChars.length];
        } else {
          line += sourceChar;
        }
      }
    }
    morphed.push(line);
  }

  return { ...art, art: morphed.join("\n") };
}

export default {
  glitchArt,
  shatterArt,
  pixelateArt,
  corruptArt,
  dissolveArt,
  explodeArt,
  meltArt,
  rainbowArt,
  noiseArt,
  morphArt,
};
