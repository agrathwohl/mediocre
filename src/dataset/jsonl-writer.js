/**
 * JSONL Writer
 * Write JSONL files with validation and progress reporting.
 */

import { mkdirSync, createWriteStream } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * Validate that a sample has all required fields.
 * @param {object} sample
 * @returns {{ valid: boolean, missing: string[] }}
 */
function validateSample(sample) {
  const required = ['id', 'instruction', 'output'];
  const missing = required.filter(f => sample[f] == null || sample[f] === '');
  return { valid: missing.length === 0, missing };
}

/**
 * Write an array of samples to a JSONL file.
 * Each sample is one JSON object per line.
 *
 * @param {Array<object>} samples
 * @param {string} outputPath
 * @param {object} [options]
 * @param {function} [options.onProgress] - Called with (current, total) every 100 samples
 * @param {boolean} [options.validate=true] - Validate required fields
 * @returns {{ path: string, samplesWritten: number, samplesSkipped: number, sizeBytes: number }}
 */
export function writeJSONL(samples, outputPath, options = {}) {
  const { onProgress = null, validate = true } = options;

  mkdirSync(dirname(outputPath), { recursive: true });

  const stream = createWriteStream(outputPath, { encoding: 'utf-8' });
  let written = 0;
  let skipped = 0;
  let sizeBytes = 0;

  for (let i = 0; i < samples.length; i++) {
    const sample = samples[i];

    if (validate) {
      const { valid } = validateSample(sample);
      if (!valid) {
        skipped++;
        continue;
      }
    }

    const line = JSON.stringify(sample) + '\n';
    stream.write(line);
    sizeBytes += Buffer.byteLength(line, 'utf-8');
    written++;

    if (onProgress && written % 100 === 0) {
      onProgress(written, samples.length);
    }
  }

  stream.end();

  return {
    path: outputPath,
    samplesWritten: written,
    samplesSkipped: skipped,
    sizeBytes,
  };
}

/**
 * Write train/validation/test split files to a directory.
 *
 * @param {{ train: Array, validation: Array, test: Array }} splits
 * @param {string} outputDir
 * @param {object} [options] - Same options as writeJSONL
 * @returns {Object<string, { path, samplesWritten, samplesSkipped, sizeBytes }>}
 */
export function writeSplits(splits, outputDir, options = {}) {
  mkdirSync(outputDir, { recursive: true });

  const results = {};

  for (const [splitName, samples] of Object.entries(splits)) {
    if (!Array.isArray(samples)) continue;
    const outputPath = join(outputDir, `${splitName}.jsonl`);
    results[splitName] = writeJSONL(samples, outputPath, options);
  }

  return results;
}
