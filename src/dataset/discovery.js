/**
 * Robust file discovery for music compositions
 * Handles fragile naming conventions without relying on timestamp manipulation
 * 
 * Naming patterns in corpus:
 * - ABC: {base}.abc or {base}.fixed.abc
 * - MIDI: {base}.mid or {base}1.mid (abc2midi adds "1" suffix sometimes)
 * - WAV: {base}.mid.wav or {base}1.mid.wav
 * - Description: {base}_description.json
 * - Markdown: {base}.md
 * 
 * The key insight: timestamps are 13 digits (Unix milliseconds).
 * Some files have an extra digit appended (abc2midi artifact).
 * We discover by GLOB PATTERNS, not by string manipulation.
 */

import fs from 'fs';
import path from 'path';
import { globSync } from 'glob';

/**
 * Discover all files related to a composition
 * @param {string} baseFilename - Base filename (with or without extension)
 * @param {string} directory - Directory to search
 * @returns {Object} Object with discovered files
 */
export function discoverCompositionFiles(baseFilename, directory) {
  // Normalize: remove extension if provided
  if (baseFilename.includes('.')) {
    baseFilename = baseFilename.substring(0, baseFilename.indexOf('.'));
  }

  // Escape special characters for glob
  const escapedBase = baseFilename.replace(/[[\]*?]/g, '\\$&');

  const discovered = {
    abc: null,
    fixedAbc: null,
    midi: [],
    wav: [],
    description: null,
    markdown: null,
    choreography: null,
    session: null,
    stems: null,
  };

  // ABC files: {base}.abc or {base}.fixed.abc
  const abcPattern = path.join(directory, `${escapedBase}.abc`);
  const abcFiles = globSync(abcPattern);
  if (abcFiles.length > 0) {
    discovered.abc = {
      path: abcFiles[0],
      content: fs.readFileSync(abcFiles[0], 'utf8'),
    };
  }

  const fixedAbcPattern = path.join(directory, `${escapedBase}.fixed.abc`);
  const fixedAbcFiles = globSync(fixedAbcPattern);
  if (fixedAbcFiles.length > 0) {
    discovered.fixedAbc = {
      path: fixedAbcFiles[0],
      content: fs.readFileSync(fixedAbcFiles[0], 'utf8'),
    };
  }

  // MIDI files: {base}.mid or {base}1.mid or {base}.abc.mid
  // Use glob to find all variations
  const midiPatterns = [
    path.join(directory, `${escapedBase}.mid`),
    path.join(directory, `${escapedBase}1.mid`),
    path.join(directory, `${escapedBase}.abc.mid`),
  ];

  for (const pattern of midiPatterns) {
    const midiFiles = globSync(pattern);
    for (const midiFile of midiFiles) {
      if (!discovered.midi.some(m => m.path === midiFile)) {
        discovered.midi.push({
          path: midiFile,
          stats: getFileStats(midiFile),
        });
      }
    }
  }

  // WAV files: {base}.mid.wav or {base}1.mid.wav
  // Note: WAV files may have different timestamps than ABC
  // Try both the base timestamp and with "1" suffix
  const wavPatterns = [
    path.join(directory, `${escapedBase}.mid.wav`),
    path.join(directory, `${escapedBase}1.mid.wav`),
    path.join(directory, `${escapedBase}.wav`),
  ];

  for (const pattern of wavPatterns) {
    const wavFiles = globSync(pattern);
    for (const wavFile of wavFiles) {
      if (!discovered.wav.some(w => w.path === wavFile)) {
        discovered.wav.push({
          path: wavFile,
          stats: getFileStats(wavFile),
        });
      }
    }
  }

  // Description JSON: {base}_description.json
  const descPattern = path.join(directory, `${escapedBase}_description.json`);
  const descFiles = globSync(descPattern);
  if (descFiles.length > 0) {
    discovered.description = {
      path: descFiles[0],
      content: JSON.parse(fs.readFileSync(descFiles[0], 'utf8')),
    };
  }

  // Markdown: {base}.md
  const mdPattern = path.join(directory, `${escapedBase}.md`);
  const mdFiles = globSync(mdPattern);
  if (mdFiles.length > 0) {
    discovered.markdown = {
      path: mdFiles[0],
      content: fs.readFileSync(mdFiles[0], 'utf8'),
    };
  }

  // Choreography: {base}.choreography.json or {base}-choreography*.json
  const chorePatterns = [
    path.join(directory, `${escapedBase}.choreography.json`),
    path.join(directory, `${escapedBase}-choreography*.json`),
  ];

  for (const pattern of chorePatterns) {
    const choreFiles = globSync(pattern);
    if (choreFiles.length > 0) {
      discovered.choreography = {
        path: choreFiles[0],
        content: JSON.parse(fs.readFileSync(choreFiles[0], 'utf8')),
      };
      break;
    }
  }

  // Session: {base}_session.json
  const sessionPattern = path.join(directory, `${escapedBase}_session.json`);
  const sessionFiles = globSync(sessionPattern);
  if (sessionFiles.length > 0) {
    discovered.session = {
      path: sessionFiles[0],
      content: JSON.parse(fs.readFileSync(sessionFiles[0], 'utf8')),
    };
  }

  // Stems directory: {base}_stems/
  const stemsPattern = path.join(directory, `${escapedBase}_stems`);
  if (fs.existsSync(stemsPattern) && fs.statSync(stemsPattern).isDirectory()) {
    discovered.stems = {
      path: stemsPattern,
      files: fs.readdirSync(stemsPattern),
    };
  }

  return discovered;
}

/**
 * Get file stats
 * @param {string} filePath - Path to file
 * @returns {Object} File stats
 */
function getFileStats(filePath) {
  const stats = fs.statSync(filePath);
  return {
    path: filePath,
    basename: path.basename(filePath),
    size: stats.size,
    created: stats.birthtime,
    modified: stats.mtime,
  };
}

/**
 * Discover all compositions in a directory
 * Returns array of base filenames (without extensions)
 * @param {string} directory - Directory to search
 * @returns {Array<string>} Array of unique base filenames
 */
export function discoverAllCompositions(directory) {
  const baseFilenames = new Set();

  // Find all ABC files
  const abcFiles = globSync(path.join(directory, '*.abc'));
  for (const file of abcFiles) {
    const basename = path.basename(file);
    // Remove .abc or .fixed.abc
    const base = basename
      .replace(/\.fixed\.abc$/, '')
      .replace(/\.abc$/, '');
    baseFilenames.add(base);
  }

  // Find all MIDI files
  const midiFiles = globSync(path.join(directory, '*.mid'));
  for (const file of midiFiles) {
    const basename = path.basename(file);
    // Remove .mid or 1.mid or .abc.mid
    const base = basename
      .replace(/1\.mid$/, '')
      .replace(/\.abc\.mid$/, '')
      .replace(/\.mid$/, '');
    baseFilenames.add(base);
  }

  // Find all description files
  const descFiles = globSync(path.join(directory, '*_description.json'));
  for (const file of descFiles) {
    const basename = path.basename(file);
    // Remove _description.json
    const base = basename.replace(/_description\.json$/, '');
    baseFilenames.add(base);
  }

  return Array.from(baseFilenames).sort();
}

/**
 * Validate that a composition has required files
 * @param {Object} discovered - Result from discoverCompositionFiles
 * @param {Object} options - Validation options
 * @returns {Object} Validation result
 */
export function validateDiscovery(discovered, options = {}) {
  const {
    requireAbc = true,
    requireDescription = false,
    requireMidi = false,
    requireWav = false,
  } = options;

  const issues = [];

  if (requireAbc && !discovered.abc) {
    issues.push('Missing ABC notation file');
  }

  if (requireDescription && !discovered.description) {
    issues.push('Missing description JSON');
  }

  if (requireMidi && discovered.midi.length === 0) {
    issues.push('Missing MIDI file');
  }

  if (requireWav && discovered.wav.length === 0) {
    issues.push('Missing WAV file');
  }

  return {
    valid: issues.length === 0,
    issues,
  };
}

export default {
  discoverCompositionFiles,
  discoverAllCompositions,
  validateDiscovery,
};
