/**
 * section-extractor.js
 *
 * Extracts section markers from ABC notation files and calculates
 * their timecodes based on tempo, meter, and measure counts.
 *
 * Section format in ABC: % SECTION [ROMAN]: [Title]
 * Example: % SECTION III: Deep Drone Evolution - Extended Sunn O))) section
 */

/**
 * Roman numeral to integer conversion
 */
const ROMAN_VALUES = {
  I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000
};

function romanToInt(roman) {
  let result = 0;
  for (let i = 0; i < roman.length; i++) {
    const current = ROMAN_VALUES[roman[i]] || 0;
    const next = ROMAN_VALUES[roman[i + 1]] || 0;
    if (current < next) {
      result -= current;
    } else {
      result += current;
    }
  }
  return result;
}

/**
 * Integer to roman numeral conversion
 */
function intToRoman(num) {
  const vals = [1000, 900, 500, 400, 100, 90, 50, 40, 10, 9, 5, 4, 1];
  const syms = ['M', 'CM', 'D', 'CD', 'C', 'XC', 'L', 'XL', 'X', 'IX', 'V', 'IV', 'I'];
  let result = '';
  for (let i = 0; i < vals.length; i++) {
    while (num >= vals[i]) {
      result += syms[i];
      num -= vals[i];
    }
  }
  return result;
}

/**
 * Parse tempo from ABC Q: field
 * Formats: Q:1/4=120, Q:120, Q:"Allegro" 1/4=120
 * Returns beats per minute (quarter note basis)
 */
function parseTempo(tempoStr) {
  if (!tempoStr) return 120; // default

  // Match "1/4=120" or just "=120"
  const match = tempoStr.match(/(?:(\d+)\/(\d+)\s*=\s*)?(\d+)/);
  if (!match) return 120;

  const bpm = parseInt(match[3], 10);
  const noteNum = match[1] ? parseInt(match[1], 10) : 1;
  const noteDen = match[2] ? parseInt(match[2], 10) : 4;

  // Normalize to quarter note
  const quarterRatio = (4 / noteDen) * noteNum;
  return bpm * quarterRatio;
}

/**
 * Parse meter from ABC M: field
 * Returns { num, den } or null for free time
 */
function parseMeter(meterStr) {
  if (!meterStr || meterStr === 'none' || meterStr === 'free') {
    return null;
  }

  // Handle common shortcuts
  if (meterStr === 'C') return { num: 4, den: 4 };
  if (meterStr === 'C|') return { num: 2, den: 2 };

  const match = meterStr.match(/(\d+)\/(\d+)/);
  if (!match) return { num: 4, den: 4 };

  return {
    num: parseInt(match[1], 10),
    den: parseInt(match[2], 10)
  };
}

/**
 * Parse note length from ABC L: field
 * Returns fraction as decimal (e.g., 1/8 = 0.125)
 */
function parseNoteLength(lengthStr) {
  if (!lengthStr) return 1 / 8; // default

  const match = lengthStr.match(/(\d+)\/(\d+)/);
  if (!match) return 1 / 8;

  return parseInt(match[1], 10) / parseInt(match[2], 10);
}

/**
 * Calculate measure duration in seconds
 * @param {number} bpm - Beats per minute (quarter note basis)
 * @param {{ num: number, den: number }} meter - Time signature
 * @returns {number} Duration of one measure in seconds
 */
function calculateMeasureDuration(bpm, meter) {
  if (!meter) return 4 * (60 / bpm); // Assume 4/4 for free time

  // Beats per measure = numerator * (4 / denominator)
  // This normalizes to quarter note beats
  const quarterNotesPerMeasure = meter.num * (4 / meter.den);
  const secondsPerQuarter = 60 / bpm;

  return quarterNotesPerMeasure * secondsPerQuarter;
}

/**
 * Count measures in an ABC line (Voice content only)
 * Measures are separated by | or |]
 */
function countMeasuresInLine(line) {
  const trimmed = line.trim();
  // Skip header lines, comments, bare voice declarations, MIDI directives
  if (!trimmed || /^[A-Za-z]:|^%%|^%/.test(trimmed)) {
    return 0;
  }

  // Strip leading inline [V:...] if present, plus inline fields, quoted strings, decorations, comments
  const cleaned = trimmed
    .replace(/^\[V:[^\]]*\]/, '')
    .replace(/%.*$/, '')
    .replace(/"[^"]*"/g, '')
    .replace(/![^!]*!/g, '')
    .replace(/\[[A-Za-z]:[^\]]*\]/g, '')
    .trim();
  if (!cleaned || !/[A-Ga-gzZx]/.test(cleaned)) return 0;

  // Split on compound barlines so || / |] / |: don't double-count; handle Z8 multi-bar rests
  const hasBar = /\|/.test(cleaned);
  const segments = hasBar
    ? cleaned.split(/(?:\|\]|\|\||:\||::|\|:|\[\||\|[0-9]*)/).map(s => s.trim()).filter(Boolean)
    : [cleaned];
  let bars = 0;
  for (const seg of segments) {
    if (!/[A-Ga-gzZx]/.test(seg)) continue;
    const multiRest = seg.match(/^Z(\d*)$/);
    bars += multiRest ? Number(multiRest[1] || 1) : 1;
  }
  return bars;
}

/**
 * Extract sections from ABC content, tracking per-voice measure progress
 * and live tempo/meter changes so multi-voice scores are not inflated by N voices.
 * @param {string} abcContent - Full ABC notation content
 * @returns {Array<{ numeral: string, title: string, startTime: number, measureStart: number }>}
 */
export function extractSections(abcContent) {
  if (!abcContent || typeof abcContent !== 'string') {
    return [];
  }

  const lines = abcContent.split('\n');
  const sections = [];

  // Parse initial header tempo & meter
  let currentTempo = 120;
  let currentMeter = { num: 4, den: 4 };
  let headerTempoSet = false;
  let headerMeterSet = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('Q:') && !headerTempoSet) {
      currentTempo = parseTempo(trimmed.substring(2).trim());
      headerTempoSet = true;
    }
    if (trimmed.startsWith('M:') && !headerMeterSet) {
      const m = parseMeter(trimmed.substring(2).trim());
      if (m) {
        currentMeter = m;
        headerMeterSet = true;
      }
    }
    if (trimmed.startsWith('K:')) break;
  }

  // Track per-voice elapsed measures and time so parallel voices advance together
  // instead of summing sequentially.
  let currentVoice = '__default__';
  const voiceMeasures = new Map();
  const voiceTime = new Map();
  const maxVoiceMeasure = () => (voiceMeasures.size ? Math.max(...voiceMeasures.values()) : 0);
  const maxVoiceTime = () => (voiceTime.size ? Math.max(...voiceTime.values()) : 0);

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    // Section marker format 1: % SECTION [ROMAN]: [Title] or % SEGMENT [N]: [Title]
    const sectionMatch = trimmed.match(/^%\s*(?:SECTION|SEGMENT)\s+([IVXLCDM]+|\d+)\s*:\s*(.+)$/i);
    if (sectionMatch) {
      const rawId = sectionMatch[1].toUpperCase();
      const numeral = /^\d+$/.test(rawId) ? intToRoman(parseInt(rawId, 10)) : rawId;
      const title = sectionMatch[2].trim();
      sections.push({
        numeral,
        title,
        measureStart: maxVoiceMeasure(),
        startTime: maxVoiceTime(),
      });
      continue;
    }

    // Section marker format 2: % [Section Name] - [Description]
    if (trimmed.startsWith('%') && !trimmed.startsWith('%%') &&
        !trimmed.match(/^%\s*MIDI/i) && !trimmed.match(/^%\s*[a-z]+\s*=/i)) {
      const simpleMatch = trimmed.match(/^%\s*([A-Z][A-Za-z0-9\s']+?)(?:\s*[-–—:]\s*(.+))?$/);
      if (simpleMatch && simpleMatch[1].length > 2) {
        const sectionName = simpleMatch[1].trim();
        const description = simpleMatch[2] ? simpleMatch[2].trim() : '';
        const title = description ? `${sectionName} - ${description}` : sectionName;
        const numeral = intToRoman(sections.length + 1);
        sections.push({
          numeral,
          title,
          measureStart: maxVoiceMeasure(),
          startTime: maxVoiceTime(),
        });
        continue;
      }
    }

    // Voice switches
    const bareV = trimmed.match(/^V:\s*([^\s%]+)/);
    if (bareV) {
      currentVoice = bareV[1];
      continue;
    }
    const inlineV = trimmed.match(/^\[V:\s*([^\s\]]+)[^\]]*\]/);
    if (inlineV) {
      currentVoice = inlineV[1];
    }

    // Tempo updates (both standalone Q: after header and inline [Q:...])
    const tempoMatch = trimmed.match(/(?:^|\[)Q:\s*([^\]]+)/);
    if (tempoMatch) {
      currentTempo = parseTempo(tempoMatch[1].trim());
    }

    // Meter updates (inline [M:...] or body M:)
    const meterMatch = trimmed.match(/(?:^|\[)M:\s*([^\]]+)/);
    if (meterMatch) {
      const m = parseMeter(meterMatch[1].trim());
      if (m) currentMeter = m;
    }

    const bars = countMeasuresInLine(line);
    if (bars > 0) {
      const dur = calculateMeasureDuration(currentTempo, currentMeter);
      voiceMeasures.set(currentVoice, (voiceMeasures.get(currentVoice) || 0) + bars);
      voiceTime.set(currentVoice, (voiceTime.get(currentVoice) || 0) + bars * dur);
    }
  }

  if (sections.length > 0 && sections[0].measureStart === 0) {
    sections[0].startTime = 0;
  }

  return sections;
}

/**
 * Extract sections and format for JSON storage
 * @param {string} abcContent - ABC notation content
 * @returns {Array<{ numeral: string, title: string, startTime: number }>}
 */
export function extractSectionsForJson(abcContent) {
  const sections = extractSections(abcContent);

  return sections.map(s => ({
    numeral: s.numeral,
    title: s.title,
    startTime: Math.round(s.startTime * 100) / 100
  }));
}

/**
 * Get total duration estimate from ABC content (longest voice, tracking tempo/meter changes).
 * @param {string} abcContent - ABC notation content
 * @returns {number} Estimated duration in seconds
 */
export function estimateDuration(abcContent) {
  if (!abcContent || typeof abcContent !== 'string') return 0;
  const lines = abcContent.split('\n');
  let currentTempo = 120;
  let currentMeter = { num: 4, den: 4 };
  let currentVoice = '__default__';
  const voiceTime = new Map();

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('%')) continue;

    const bareV = trimmed.match(/^V:\s*([^\s%]+)/);
    if (bareV) { currentVoice = bareV[1]; continue; }
    const inlineV = trimmed.match(/^\[V:\s*([^\s\]]+)[^\]]*\]/);
    if (inlineV) { currentVoice = inlineV[1]; }

    const tempoMatch = trimmed.match(/(?:^|\[)Q:\s*([^\]]+)/);
    if (tempoMatch) currentTempo = parseTempo(tempoMatch[1].trim());
    const meterMatch = trimmed.match(/(?:^|\[)M:\s*([^\]]+)/);
    if (meterMatch) {
      const m = parseMeter(meterMatch[1].trim());
      if (m) currentMeter = m;
    }

    const bars = countMeasuresInLine(line);
    if (bars > 0) {
      const dur = calculateMeasureDuration(currentTempo, currentMeter);
      voiceTime.set(currentVoice, (voiceTime.get(currentVoice) || 0) + bars * dur);
    }
  }

  return voiceTime.size ? Math.max(...voiceTime.values()) : 0;
}

export default {
  extractSections,
  extractSectionsForJson,
  estimateDuration
};
