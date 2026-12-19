/**
 * Metadata Enricher
 * Combines ABC parsing + description.json + session.json + _analysis_results.json
 * into rich per-composition metadata for dataset generation.
 */

import { parseAbcMetadata } from '../utils/abc-parser.js';
import { readFileSync, existsSync } from 'node:fs';
import { join, basename, dirname } from 'node:path';

/** @type {Map<string, object>|null} */
let analysisIndex = null;

/**
 * Load and index _analysis_results.json by filename.
 * Cached — call resetAnalysisCache() to clear.
 * @param {string} outputDir - Path to the output directory
 * @returns {Map<string, object>} Map from filename → analysis entry
 */
export function loadAnalysisResults(outputDir) {
  if (analysisIndex) return analysisIndex;

  const analysisPath = join(outputDir, '_analysis_results.json');
  if (!existsSync(analysisPath)) {
    analysisIndex = new Map();
    return analysisIndex;
  }

  const data = JSON.parse(readFileSync(analysisPath, 'utf-8'));
  analysisIndex = new Map();
  for (const entry of data) {
    if (entry.filename) {
      analysisIndex.set(entry.filename, entry);
    }
  }
  return analysisIndex;
}

/**
 * Extract composition stage from filename.
 * Checks longer patterns first (modified-final before modified).
 * @param {string} filename
 * @returns {string}
 */
function extractStage(filename) {
  const stages = ['modified-final', 'score1', 'modified', 'combined', 'final'];
  for (const stage of stages) {
    if (filename.includes(`-${stage}-`)) return stage;
  }
  return 'unknown';
}

/**
 * Derive quality tier from available signals.
 * Gold = QA ≥ 8.0 or in top50/. Silver = QA 6.0-7.9 or unscored. Bronze = QA < 6.0.
 * @param {object} enriched
 * @returns {string}
 */
function deriveQualityTier(enriched) {
  if (enriched.isRejected) return 'rejected';
  if (enriched.isTopPick) return 'gold';

  if (enriched.qaScores) {
    const vals = Object.values(enriched.qaScores).filter(v => typeof v === 'number');
    if (vals.length > 0) {
      const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
      enriched.overallQualityScore = Math.round(avg * 10) / 10;
      if (avg >= 8.0) return 'gold';
      if (avg >= 6.0) return 'silver';
      return 'bronze';
    }
  }

  return 'silver';
}

/**
 * Enrich a single composition with metadata from all available sources.
 *
 * Sources (in priority order):
 * 1. ABC content → parsed headers, voice/measure counts, instruments
 * 2. description.json → genre, style, analysis text
 * 3. session.json → QA scores, orchestrator iterations
 * 4. _analysis_results.json → pre-computed complexity metrics
 *
 * @param {string} baseFilename - Base composition name
 * @param {object} discovered - Output from discoverCompositionFiles()
 * @param {string} outputDir - Output directory path
 * @returns {object} Enriched composition record
 */
export function enrichComposition(baseFilename, discovered, outputDir) {
  const analysis = loadAnalysisResults(outputDir);

  const enriched = {
    compositionId: baseFilename,
    stage: extractStage(baseFilename),

    // ABC metadata (filled by parsing)
    title: null,
    composer: null,
    key: null,
    keyMode: null,
    meter: null,
    defaultNoteLength: null,
    tempoBpm: null,
    voiceCount: 0,
    measureCount: 0,
    midiPrograms: [],
    instruments: [],
    hasDrums: false,
    hasBass: false,
    dynamics: [],
    estimatedDurationSeconds: 0,

    // Description metadata
    genreHybrid: null,
    classicalGenre: null,
    modernGenre: null,
    style: null,
    analysisText: null,
    generationTimestamp: null,

    // Session / QA metadata
    qaScores: null,
    qaVerdict: null,
    orchestratorIterations: null,

    // Pre-computed analysis metrics
    analysisMetrics: null,

    // Quality
    qualityTier: 'silver',
    overallQualityScore: null,

    // Content
    abcContent: null,
    filePaths: {
      abc: null,
      midi: null,
      wav: null,
      description: null,
      markdown: null,
    },

    // Curation flags
    isTopPick: false,
    isRejected: false,
    hasSession: false,
  };

  // ── Source 1: ABC content ──
  const abcSource = discovered.fixedAbc || discovered.abc;
  if (abcSource) {
    enriched.abcContent = abcSource.content;
    enriched.filePaths.abc = abcSource.path;

    const abcMeta = parseAbcMetadata(abcSource.content);
    enriched.title = abcMeta.title;
    enriched.composer = abcMeta.composer;
    enriched.key = abcMeta.key;
    enriched.keyMode = abcMeta.keyMode;
    enriched.meter = abcMeta.meter;
    enriched.defaultNoteLength = abcMeta.defaultNoteLength;
    enriched.tempoBpm = abcMeta.tempoBpm;
    enriched.voiceCount = abcMeta.voiceCount;
    enriched.measureCount = abcMeta.measureCount;
    enriched.midiPrograms = abcMeta.midiPrograms;
    enriched.instruments = abcMeta.instruments;
    enriched.hasDrums = abcMeta.hasDrums;
    enriched.hasBass = abcMeta.hasBass;
    enriched.dynamics = abcMeta.dynamics;
    enriched.estimatedDurationSeconds = abcMeta.estimatedDurationSeconds;

    // Check special directories
    const abcDir = dirname(abcSource.path);
    enriched.isTopPick = abcDir.includes('/top50') || abcDir.includes('\\top50');
    enriched.isRejected = abcDir.includes('/thumbs_down') || abcDir.includes('\\thumbs_down');
  }

  // ── Source 2: Description JSON ──
  if (discovered.description) {
    const desc = discovered.description.content;
    enriched.genreHybrid = desc.genre || null;
    enriched.classicalGenre = desc.classicalGenre || null;
    enriched.modernGenre = desc.modernGenre || null;
    enriched.style = desc.style || null;
    enriched.analysisText = desc.analysis || null;
    enriched.generationTimestamp = desc.timestamp || null;
    enriched.filePaths.description = discovered.description.path;
  }

  // Fallback: extract genre from filename
  if (!enriched.genreHybrid && baseFilename.includes('_x_')) {
    const match = baseFilename.match(/^(.+?)_x_(.+?)-(score1|modified|combined|final|modified-final)/);
    if (match) {
      enriched.classicalGenre = match[1];
      enriched.modernGenre = match[2];
      enriched.genreHybrid = `${match[1]}_x_${match[2]}`;
    }
  }

  // ── Source 3: Session JSON (QA scores) ──
  if (discovered.session) {
    enriched.hasSession = true;
    const session = discovered.session.content;
    if (session.finalScores) {
      enriched.qaScores = { ...session.finalScores };
    }
    enriched.qaVerdict = session.finalVerdict || null;
    if (session.totalIterations != null) {
      enriched.orchestratorIterations = session.totalIterations;
    } else if (session.iterations) {
      enriched.orchestratorIterations = session.iterations.length;
    }
  }

  // ── Source 4: _analysis_results.json ──
  const abcFilename = abcSource ? basename(abcSource.path) : `${baseFilename}.abc`;
  const analysisEntry = analysis.get(abcFilename) || analysis.get(baseFilename);
  if (analysisEntry) {
    enriched.analysisMetrics = {
      lineCount: analysisEntry.line_count,
      voiceCount: analysisEntry.voice_count,
      midiCount: analysisEntry.midi_count,
      midiProgramCount: analysisEntry.midi_program_count,
      sectionCount: analysisEntry.section_count,
      dynamicCount: analysisEntry.dynamic_count,
      ornamentCount: analysisEntry.ornament_count,
      tupletCount: analysisEntry.tuplet_count,
      chordCount: analysisEntry.chord_count,
      chromaticDensity: analysisEntry.chromatic_density,
      barCount: analysisEntry.bar_count,
      compositeScore: analysisEntry.composite_score,
      specialMidi: analysisEntry.special_midi,
    };

    // Fill gaps from analysis results
    if (!enriched.voiceCount && analysisEntry.voice_count) {
      enriched.voiceCount = analysisEntry.voice_count;
    }
    if (!enriched.measureCount && analysisEntry.bar_count) {
      enriched.measureCount = analysisEntry.bar_count;
    }
    if (!enriched.tempoBpm && analysisEntry.tempo) {
      const tempoMatch = analysisEntry.tempo?.match(/=\s*(\d+)/);
      if (tempoMatch) enriched.tempoBpm = parseInt(tempoMatch[1], 10);
    }
    if (analysisEntry.stage) {
      enriched.stage = analysisEntry.stage;
    }
  }

  // ── File paths for other modalities ──
  if (discovered.midi?.length > 0) {
    enriched.filePaths.midi = discovered.midi[0].path;
  }
  if (discovered.wav?.length > 0) {
    enriched.filePaths.wav = discovered.wav[0].path;
  }
  if (discovered.markdown) {
    enriched.filePaths.markdown = discovered.markdown.path;
  }

  // ── Derive quality tier ──
  enriched.qualityTier = deriveQualityTier(enriched);

  return enriched;
}

/** Reset the analysis index cache */
export function resetAnalysisCache() {
  analysisIndex = null;
}
