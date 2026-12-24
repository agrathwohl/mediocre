/**
 * Status Renderer Module
 *
 * Renders a sleek, single-line, zero-overflow terminal HUD / OSD bar pinned to
 * the bottom row of playback without emojis, wrapping, or terminal scroll.
 *
 * @module playback/rendering/status-renderer
 */

/**
 * Default status bar configuration
 * @type {Object}
 */
export const DEFAULT_STATUS_CONFIG = {
  meterWidth: 10,
  showTime: true,
  showLevel: true,
  showObjects: false,
  gradientStartHue: 185, // Cyan
  gradientEndHue: 340,   // Crimson/Magenta
};

/**
 * Box/meter drawing glyphs (all strictly 1-cell monospace width)
 * @type {Object}
 */
export const BOX_CHARS = {
  topLeft: '┌',
  topRight: '┐',
  bottomLeft: '└',
  bottomRight: '┘',
  horizontal: '─',
  vertical: '│',
  filled: '━',
  empty: '─',
  head: '●',
  play: '▸',
  sep: '│',
};

const VU_BLOCKS = [' ', '▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'];

// Truecolor ANSI styling for a dark, translucent-looking waybar/mpv statusline
const BG = '\x1B[48;2;14;16;22m';
const FG_TEXT = '\x1B[38;2;226;232;240m';
const FG_MUTED = '\x1B[38;2;110;120;142m';
const FG_DIM = '\x1B[38;2;68;75;94m';
const FG_ACCENT = '\x1B[38;2;103;232;249m';
const FG_HEAD = '\x1B[38;2;255;255;255m';
const FG_CUE = '\x1B[38;2;196;181;253m';
const RESET = '\x1B[0m';

/**
 * Format seconds as MM:SS
 * @param {number} sec
 * @returns {string}
 */
export function formatTime(sec) {
  const s = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

/**
 * Strip ANSI CSI escape codes for exact visible-column counting
 * @param {string} str
 * @returns {string}
 */
export function stripAnsi(str) {
  return String(str || '').replace(/\x1B\[[0-9;?]*[A-Za-z]/g, '');
}

/**
 * Truncate plain string to maxLen visible characters with single-char ellipsis
 * @param {string} str
 * @param {number} maxLen
 * @returns {string}
 */
function truncate(str, maxLen) {
  const clean = String(str || '').replace(/[\r\n\t]+/g, ' ').trim();
  if (maxLen <= 0) return '';
  if (clean.length <= maxLen) return clean;
  if (maxLen === 1) return '…';
  return clean.slice(0, maxLen - 1) + '…';
}

/**
 * StatusRenderer class for rendering minimal playback HUD elements
 */
export class StatusRenderer {
  /**
   * Creates a new StatusRenderer instance
   * @param {ColorSystem} colorSystem - Color system for generating colors
   * @param {Object} [config={}] - Configuration options
   */
  constructor(colorSystem, config = {}) {
    this.colorSystem = colorSystem;
    this.config = { ...DEFAULT_STATUS_CONFIG, ...config };
    this._vuHistory = new Array(8).fill(0);
  }

  /**
   * Renders a single-row, zero-wrap HUD bar that fills exactly `width` columns.
   * Contains NO leading or trailing newlines so cursor-anchored output never scrolls.
   *
   * @param {number} amplitude - Audio amplitude (0.0 to 1.0)
   * @param {number} elapsed - Elapsed time in seconds
   * @param {Object} [options={}] - Rendering options
   * @param {number} [options.width] - Terminal width
   * @param {number} [options.duration] - Total track duration in seconds
   * @param {string} [options.title] - Track title
   * @param {number} [options.bpm] - Track BPM
   * @param {number} [options.objectCount] - Active ASCII object count
   * @param {string} [options.cueLabel] - Active Ghostty shader / section label
   * @returns {string} Single-line ANSI HUD bar (exact visible length === width)
   */
  renderStatusBar(amplitude, elapsed, options = {}) {
    const width = Math.max(20, Math.floor(options.width || process.stdout.columns || 80));
    const amp = Math.max(0, Math.min(1, Number.isFinite(amplitude) ? amplitude : 0));
    const curSec = Math.max(0, Number.isFinite(elapsed) ? elapsed : 0);
    const durSec = Number.isFinite(options.duration) && options.duration > 0 ? options.duration : null;

    // Shift rolling mini-sparkline VU history (8 smooth columns)
    this._vuHistory.shift();
    this._vuHistory.push(amp);

    const timePlain = durSec
      ? `${formatTime(curSec)}/${formatTime(durSec)}`
      : `${formatTime(curSec)}`;

    // Build compact 8-cell sparkline VU meter
    const vuWidth = width >= 48 ? 8 : 4;
    const vuSlice = this._vuHistory.slice(this._vuHistory.length - vuWidth);
    let vuAnsi = '';
    for (let i = 0; i < vuSlice.length; i++) {
      const v = vuSlice[i];
      const idx = Math.min(VU_BLOCKS.length - 1, Math.max(1, Math.round(v * (VU_BLOCKS.length - 1))));
      const col = v > 0.82
        ? '\x1B[38;2;251;113;133m' // coral peak
        : v > 0.45
          ? FG_ACCENT              // cyan active
          : FG_MUTED;              // slate quiet
      vuAnsi += col + VU_BLOCKS[idx];
    }

    // Ultra-narrow fallback (< 42 cols)
    if (width < 42) {
      const raw = ` ${BOX_CHARS.play} ${timePlain} `;
      const pad = Math.max(0, width - raw.length - vuWidth - 1);
      const clipped = raw.slice(0, Math.max(0, width - vuWidth - 1));
      return `${BG}${FG_ACCENT}${clipped}${vuAnsi}${BG}${' '.repeat(pad + (raw.length - clipped.length))} ${RESET}`;
    }

    // Left section: play icon + title (clamped cleanly)
    const rawTitle = options.title ? String(options.title) : '';
    const maxTitle = width >= 130 ? 28 : width >= 96 ? 20 : width >= 72 ? 14 : 0;
    const titleStr = maxTitle > 0 && rawTitle ? truncate(rawTitle, maxTitle) : '';

    const leftPlain = titleStr
      ? ` ${BOX_CHARS.play} ${titleStr}  ${timePlain} `
      : ` ${BOX_CHARS.play} ${timePlain} `;
    const leftAnsi = titleStr
      ? `${BG} ${FG_ACCENT}${BOX_CHARS.play} ${FG_TEXT}${titleStr}  ${FG_MUTED}${timePlain} `
      : `${BG} ${FG_ACCENT}${BOX_CHARS.play} ${FG_TEXT}${timePlain} `;

    // Optional right-side modules (gracefully dropped as terminal narrows)
    const showHints = width >= 112;
    const hintsPlain = showHints ? '  ←→ 5s  ↑↓ 20s  q' : '';
    const hintsAnsi = showHints ? `  ${FG_DIM}←→ 5s  ↑↓ 20s  q` : '';

    const cueMax = width >= 140 ? 22 : width >= 100 ? 15 : 0;
    const cueClean = cueMax > 0 && options.cueLabel ? truncate(options.cueLabel, cueMax) : '';
    const cuePlain = cueClean ? `  ${BOX_CHARS.sep} ${cueClean}` : '';
    const cueAnsi = cueClean ? `  ${FG_DIM}${BOX_CHARS.sep} ${FG_CUE}${cueClean}` : '';

    const rightPlain = ` ${'x'.repeat(vuWidth)}${cuePlain}${hintsPlain} `;
    const rightAnsi = ` ${vuAnsi}${cueAnsi}${hintsAnsi}${BG} `;

    // Middle: flexible hairline scrub progress bar fills remaining space
    const barBudget = width - leftPlain.length - rightPlain.length;
    let midAnsi = '';
    let midLen = 0;

    if (barBudget >= 8) {
      const barWidth = Math.max(6, barBudget - 2);
      const progress = durSec ? Math.max(0, Math.min(1, curSec / durSec)) : amp;
      const headPos = Math.min(barWidth - 1, Math.floor(progress * barWidth));
      const filledCount = headPos;
      const emptyCount = Math.max(0, barWidth - headPos - 1);

      const barAnsi =
        `${FG_ACCENT}${BOX_CHARS.filled.repeat(filledCount)}` +
        `${FG_HEAD}${BOX_CHARS.head}` +
        `${FG_DIM}${BOX_CHARS.empty.repeat(emptyCount)}`;

      midAnsi = `${BG} ${barAnsi}${BG} `;
      midLen = barWidth + 2;
    } else if (barBudget > 0) {
      midAnsi = `${BG}${' '.repeat(barBudget)}`;
      midLen = barBudget;
    }

    let line = `${leftAnsi}${midAnsi}${rightAnsi}${RESET}`;

    // Defensive exact-width guarantee (never overflow `width` columns)
    const visibleLen = leftPlain.length + midLen + rightPlain.length;
    if (visibleLen > width) {
      const plain = stripAnsi(line).slice(0, width).padEnd(width, ' ');
      return `${BG}${FG_TEXT}${plain}${RESET}`;
    }
    if (visibleLen < width) {
      line = `${leftAnsi}${midAnsi}${rightAnsi}${BG}${' '.repeat(width - visibleLen)}${RESET}`;
    }
    return line;
  }

  /**
   * Renders a simple OSD summary line
   * @param {Object} info - OSD information
   * @returns {string} OSD string
   */
  renderOSD(info = {}) {
    const parts = [];
    if (info.trackName) parts.push(info.trackName);
    if (info.currentTime !== undefined && info.duration !== undefined) {
      parts.push(`${formatTime(info.currentTime)} / ${formatTime(info.duration)}`);
    } else if (info.currentTime !== undefined) {
      parts.push(formatTime(info.currentTime));
    }
    if (info.objectCount !== undefined) {
      parts.push(`${info.objectCount} obj`);
    }
    return parts.join(' │ ');
  }

  /**
   * Creates a gradient amplitude meter
   * @param {number} amplitude - Audio amplitude (0.0 to 1.0)
   * @param {number} width - Meter width
   * @returns {string} Colored meter string
   */
  createGradientMeter(amplitude, width) {
    const amp = Math.max(0, Math.min(1, Number.isFinite(amplitude) ? amplitude : 0));
    const filled = Math.floor(amp * width);
    let meter = '';

    for (let i = 0; i < width; i++) {
      if (i < filled) {
        const hue = this.config.gradientStartHue -
          (i / width) * (this.config.gradientStartHue - this.config.gradientEndHue);
        const color = this.colorSystem.hslToAnsi(hue, 90, 58);
        meter += color + BOX_CHARS.filled;
      } else {
        meter += FG_DIM + BOX_CHARS.empty;
      }
    }

    return meter + RESET;
  }

  /**
   * Renders a simple progress bar
   * @param {number} progress - Progress (0.0 to 1.0)
   * @param {number} width - Bar width
   * @param {string} [label] - Optional label
   * @returns {string} Progress bar string
   */
  renderProgressBar(progress, width, label) {
    const p = Math.max(0, Math.min(1, Number.isFinite(progress) ? progress : 0));
    const filled = Math.floor(p * width);
    const empty = Math.max(0, width - filled);
    const bar = BOX_CHARS.filled.repeat(filled) + BOX_CHARS.empty.repeat(empty);
    return label ? `${label} ${bar}` : bar;
  }

  /**
   * Renders a centered title
   * @param {string} title - Title text
   * @param {number} [width] - Terminal width
   * @returns {string} Centered title string
   */
  renderTitle(title, width) {
    const termWidth = width || (process.stdout.columns || 80);
    const paddedTitle = ` ${title} `;
    const padding = Math.max(0, (termWidth - paddedTitle.length) / 2);
    const leftPad = Math.floor(padding);
    const rightPad = Math.ceil(padding);
    return BOX_CHARS.horizontal.repeat(leftPad) +
           paddedTitle +
           BOX_CHARS.horizontal.repeat(rightPad);
  }

  /**
   * Clears the status bar area
   * @param {number} [lines=1] - Number of lines to clear
   * @returns {string} ANSI escape codes to clear status
   */
  clearStatus(lines = 1) {
    let clear = '';
    for (let i = 0; i < lines; i++) {
      clear += '\x1B[2K' + (i < lines - 1 ? '\n' : '');
    }
    if (lines > 1) clear += `\x1B[${lines - 1}A`;
    return clear;
  }

  updateConfig(newConfig) {
    this.config = { ...this.config, ...newConfig };
  }

  getConfig() {
    return { ...this.config };
  }
}

export default {
  StatusRenderer,
  DEFAULT_STATUS_CONFIG,
  BOX_CHARS,
  formatTime,
  stripAnsi,
};
