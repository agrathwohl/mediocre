/**
 * Instruction Generator
 * Generates instruction-tuning samples (Alpaca format) from enriched compositions.
 * 5 task types with multiple instruction variants each.
 */

import { resolveSystemPrompt } from './prompt-versions.js';

/**
 * Instruction templates keyed by task type.
 * Each template is a function(composition) → instruction string.
 */
const TEMPLATES = {
  genre_generation: [
    (c) => `Generate ABC notation for a ${c.genreHybrid} composition.`,
    (c) => `Compose a ${c.classicalGenre} × ${c.modernGenre} fusion piece in ABC notation.`,
    (c) => `Create a ${c.genreHybrid} hybrid piece fusing ${c.classicalGenre} and ${c.modernGenre}.`,
    (c) => `Write ABC notation for a ${c.genreHybrid} composition blending ${c.classicalGenre} with ${c.modernGenre}.`,
    (c) => `Produce a ${c.genreHybrid} genre fusion composition in ABC notation.`,
  ],

  description_to_music: [
    () => 'Generate ABC notation matching this musical description.',
    () => 'Compose a piece in ABC notation based on the following analysis.',
    () => 'Create ABC notation that realizes the musical concepts described below.',
  ],

  music_to_description: [
    () => 'Analyze this ABC notation composition and describe its genre fusion approach, instrumentation, and structure.',
    () => 'Provide a detailed musical analysis of this ABC notation piece.',
    () => 'Describe the compositional techniques, genre elements, and instrumentation in this ABC notation.',
  ],

  parameter_generation: [
    (c) => `Compose a piece in ${c.key || 'C'} at ${c.tempoBpm || 120} BPM with ${c.voiceCount || 4} voices.`,
    (c) => `Generate ABC notation: key=${c.key || 'C'}, tempo=${c.tempoBpm || 120}, time signature=${c.meter || '4/4'}.`,
    (c) => `Create a ${c.voiceCount || 4}-voice composition using ${(c.instruments || []).slice(0, 3).join(', ') || 'mixed instruments'}.`,
  ],

  continuation: [
    () => 'Continue this composition from where it ends.',
    () => 'Complete this musical piece by adding the remaining sections.',
    () => 'Extend this ABC notation with additional measures that maintain its style and structure.',
  ],
};

/**
 * Build the input field for a sample based on task type.
 * @param {object} composition - Enriched composition
 * @param {string} taskType
 * @returns {string}
 */
function buildInput(composition, taskType) {
  switch (taskType) {
    case 'genre_generation':
      return [
        composition.key ? `Key: ${composition.key}${composition.keyMode === 'minor' ? ' minor' : ''}` : null,
        composition.tempoBpm ? `Tempo: ${composition.tempoBpm} BPM` : null,
        composition.meter ? `Time Signature: ${composition.meter}` : null,
        composition.voiceCount ? `Voices: ${composition.voiceCount}` : null,
        composition.instruments?.length ? `Instruments: ${composition.instruments.join(', ')}` : null,
        composition.style ? `Style: ${composition.style}` : null,
      ].filter(Boolean).join('\n');

    case 'description_to_music':
      return composition.analysisText || composition.genreHybrid || '';

    case 'music_to_description':
      return composition.abcContent;

    case 'parameter_generation':
      return [
        `Voices: ${composition.voiceCount || 4}`,
        composition.instruments?.length ? `Instruments: ${composition.instruments.join(', ')}` : null,
        composition.style ? `Style: ${composition.style}` : null,
        composition.hasDrums ? 'Include drums/percussion' : null,
      ].filter(Boolean).join('\n');

    case 'continuation': {
      // Truncate ABC at roughly halfway through
      const lines = composition.abcContent.split('\n');
      const halfIdx = Math.ceil(lines.length * 0.5);
      return lines.slice(0, halfIdx).join('\n');
    }

    default:
      return '';
  }
}

/**
 * Build the output field for a sample based on task type.
 * @param {object} composition
 * @param {string} taskType
 * @returns {string}
 */
function buildOutput(composition, taskType) {
  if (taskType === 'music_to_description') {
    return composition.analysisText || '';
  }
  return composition.abcContent;
}

/**
 * Check if a composition has enough data for a given task type.
 * @param {object} composition
 * @param {string} taskType
 * @returns {boolean}
 */
function canGenerateTask(composition, taskType) {
  switch (taskType) {
    case 'genre_generation':
      return !!(composition.classicalGenre && composition.modernGenre && composition.abcContent);
    case 'description_to_music':
      return !!(composition.analysisText && composition.abcContent);
    case 'music_to_description':
      return !!(composition.abcContent && composition.analysisText);
    case 'parameter_generation':
      return !!composition.abcContent;
    case 'continuation':
      return !!(composition.abcContent && composition.measureCount >= 8);
    default:
      return false;
  }
}

let sampleCounter = 0;

/**
 * Generate instruction-tuning samples for a single composition.
 *
 * @param {object} composition - Enriched composition from metadata-enricher
 * @param {object} [options]
 * @param {string[]} [options.taskTypes] - Which task types to generate
 * @param {number} [options.variantsPerTask=1] - Instruction variants per task type
 * @param {string} [options.datasetVersion='1.0.0'] - Version tag for metadata
 * @returns {Array<object>} Array of JSONL-ready sample objects
 */
export function generateInstructions(composition, options = {}) {
  const {
    taskTypes = ['genre_generation', 'description_to_music', 'music_to_description', 'parameter_generation', 'continuation'],
    variantsPerTask = 1,
    datasetVersion = '1.0.0',
  } = options;

  const samples = [];

  for (const taskType of taskTypes) {
    if (!canGenerateTask(composition, taskType)) continue;

    const templates = TEMPLATES[taskType];
    if (!templates) continue;

    const numVariants = Math.min(variantsPerTask, templates.length);

    for (let v = 0; v < numVariants; v++) {
      const template = templates[v % templates.length];
      sampleCounter++;

      samples.push({
        id: sampleCounter,
        src: 'mediocre-music-v1',
        system: resolveSystemPrompt(composition),
        instruction: template(composition),
        input: buildInput(composition, taskType),
        output: buildOutput(composition, taskType),
        metadata: {
          composition_id: composition.compositionId,
          task_type: taskType,
          genre_hybrid: composition.genreHybrid,
          classical_genre: composition.classicalGenre,
          modern_genre: composition.modernGenre,
          key: composition.key,
          key_mode: composition.keyMode,
          tempo_bpm: composition.tempoBpm,
          time_signature: composition.meter,
          voice_count: composition.voiceCount,
          measure_count: composition.measureCount,
          estimated_duration_seconds: composition.estimatedDurationSeconds,
          instruments: composition.instruments,
          has_drums: composition.hasDrums,
          has_bass: composition.hasBass,
          quality_tier: composition.qualityTier,
          qa_score: composition.overallQualityScore,
          generation_stage: composition.stage,
          dataset_version: datasetVersion,
          file_paths: composition.filePaths,
        },
      });
    }
  }

  return samples;
}

/** Reset sample counter (for testing or multiple pipeline runs) */
export function resetSampleCounter() {
  sampleCounter = 0;
}
