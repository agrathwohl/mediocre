/**
 * Dataset Build Pipeline
 * Orchestrates: discover → enrich → filter → instruct → dedup → split → write
 */

import { discoverAllCompositions, discoverCompositionFiles } from './discovery.js';
import { enrichComposition, loadAnalysisResults, resetAnalysisCache } from './metadata-enricher.js';
import { filterCompositions } from './quality-filter.js';
import { generateInstructions, resetSampleCounter } from './instruction-generator.js';
import { deduplicateCompositions, deduplicateSamples } from './deduplicator.js';
import { createSplits } from './splitter.js';
import { writeSplits } from './jsonl-writer.js';
import { generateDatasetCard } from './card-generator.js';
import { writeFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { writeFile, unlink, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execa } from 'execa';
import { getAbc2midiBinary } from '../utils/llm-client.js';
import chalk from 'chalk';

/**
 * Main dataset building pipeline.
 *
 * @param {object} [options]
 * @param {string} [options.inputDir='../mediocre/output'] - Corpus directory
 * @param {string} [options.outputDir='dataset'] - Output directory for JSONL files
 * @param {number} [options.minQualityScore=0] - Minimum QA score threshold
 * @param {string|null} [options.qualityTier=null] - Required quality tier
 * @param {string[]} [options.taskTypes] - Task types to generate
 * @param {number} [options.variantsPerTask=1] - Instruction variants per task
 * @param {boolean} [options.deduplicate=true] - Enable deduplication
 * @param {number} [options.trainRatio=0.9]
 * @param {number} [options.valRatio=0.05]
 * @param {number} [options.testRatio=0.05]
 * @param {string} [options.version='1.0.0'] - Dataset version
 * @param {boolean} [options.generateCard=true] - Generate README.md
 * @param {boolean} [options.dryRun=false] - Preview without writing
 * @param {number} [options.maxCompositions=0] - Limit compositions (0 = all)
 * @param {string|null} [options.preferredStage=null] - Filter to specific stage
 * @param {number} [options.seed=42] - Random seed for splits
 * @param {function} [options.onProgress] - Progress callback
 * @returns {Promise<object>} Build results
 */
export async function buildDatasetPipeline(options = {}) {
  const {
    inputDir = '../mediocre/output',
    outputDir = 'dataset',
    minQualityScore = 0,
    qualityTier = null,
    taskTypes = ['genre_generation', 'description_to_music', 'music_to_description', 'parameter_generation', 'continuation'],
    variantsPerTask = 1,
    deduplicate = true,
    trainRatio = 0.9,
    valRatio = 0.05,
    testRatio = 0.05,
    version = '1.0.0',
    generateCard = true,
    dryRun = false,
    maxCompositions = 0,
    preferredStage = null,
    seed = 42,
    onProgress = null,
  } = options;

  const log = (msg) => onProgress ? onProgress(msg) : console.log(msg);

  const stats = {
    startTime: Date.now(),
    compositionsDiscovered: 0,
    compositionsEnriched: 0,
    compositionsPassed: 0,
    compositionsFiltered: 0,
    samplesGenerated: 0,
    samplesAfterDedup: 0,
    duration: 0,
  };

  resetAnalysisCache();
  resetSampleCounter();

  // ── Step 1: Discover compositions ──
  log(chalk.cyan('Discovering compositions...'));
  let baseFilenames = discoverAllCompositions(inputDir);
  stats.compositionsDiscovered = baseFilenames.length;
  log(`  Found ${chalk.bold(baseFilenames.length)} compositions`);

  if (maxCompositions > 0) {
    baseFilenames = baseFilenames.slice(0, maxCompositions);
    log(`  Limited to ${chalk.bold(maxCompositions)} compositions`);
  }

  // Pre-load analysis results index
  log(chalk.cyan('Loading analysis results...'));
  const analysis = loadAnalysisResults(inputDir);
  log(`  Indexed ${chalk.bold(analysis.size)} analysis entries`);

  // ── Step 2: Enrich metadata ──
  log(chalk.cyan('Enriching metadata...'));
  const enriched = [];
  for (let i = 0; i < baseFilenames.length; i++) {
    try {
      const discovered = discoverCompositionFiles(baseFilenames[i], inputDir);
      const comp = enrichComposition(baseFilenames[i], discovered, inputDir);
      enriched.push(comp);
    } catch (err) {
      // Skip compositions that fail to enrich — log but don't crash
    }

    if ((i + 1) % 500 === 0 || i === baseFilenames.length - 1) {
      log(`  Enriched ${chalk.bold(i + 1)}/${baseFilenames.length}`);
    }
  }
  stats.compositionsEnriched = enriched.length;

  // ── Step 3: Deduplicate compositions ──
  let uniqueCompositions = enriched;
  if (deduplicate) {
    log(chalk.cyan('Deduplicating compositions...'));
    const dedup = deduplicateCompositions(enriched);
    uniqueCompositions = dedup.unique;
    log(`  ${chalk.bold(dedup.unique.length)} unique (${dedup.duplicateCount} duplicates removed)`);
  }

  // Stage preference filter
  if (preferredStage) {
    uniqueCompositions = uniqueCompositions.filter(c => c.stage === preferredStage);
    log(`  Filtered to stage '${preferredStage}': ${chalk.bold(uniqueCompositions.length)} compositions`);
  }

  // ── Step 4: Quality filter ──
  log(chalk.cyan('Filtering by quality...'));
  const filterResult = filterCompositions(uniqueCompositions, {
    minQualityScore,
    requiredTier: qualityTier,
    excludeRejected: true,
  });
  stats.compositionsPassed = filterResult.stats.passed;
  stats.compositionsFiltered = filterResult.stats.filtered;
  log(`  ${chalk.green(filterResult.stats.passed + ' passed')} (${filterResult.stats.filtered} filtered)`);

  if (Object.keys(filterResult.stats.byReason).length > 0) {
    for (const [reason, count] of Object.entries(filterResult.stats.byReason)) {
      log(`    ${reason}: ${count}`);
    }
  }

  // ── Step 5: Validate ABC with abc2midi (filter segfaults) ──
  log(chalk.cyan('Validating ABC with abc2midi...'));
  const abcTmpDir = await mkdtemp(join(tmpdir(), 'mediocre-abc-'));
  const validatedCompositions = [];
  let segfaultCount = 0;

  const ABC_BATCH = 20;
  for (let i = 0; i < filterResult.passed.length; i += ABC_BATCH) {
    const batch = filterResult.passed.slice(i, i + ABC_BATCH);
    const results = await Promise.all(batch.map(async (comp) => {
      if (!comp.abcContent) return comp;
      const safeName = comp.compositionId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(-40);
      const tmpAbc = join(abcTmpDir, `${safeName}.abc`);
      try {
        await writeFile(tmpAbc, comp.abcContent, 'utf-8');
        const result = await execa(getAbc2midiBinary(), [tmpAbc, '-c'], {
          timeout: 15000,
          reject: false,
        });
        const segfaulted = result.exitCode === 139 || result.signal === 'SIGSEGV';
        return segfaulted ? null : comp;
      } catch {
        return comp;
      } finally {
        await unlink(tmpAbc).catch(() => {});
      }
    }));

    for (const r of results) {
      if (r === null) segfaultCount++;
      else validatedCompositions.push(r);
    }
  }

  await rm(abcTmpDir, { recursive: true, force: true }).catch(() => {});

  if (segfaultCount > 0) {
    log(`  Removed ${chalk.red(segfaultCount)} compositions that segfault abc2midi`);
  }
  log(`  ${chalk.green(validatedCompositions.length)} compositions passed`);

  // ── Step 6: Generate instruction samples ──
  log(chalk.cyan('Generating instruction samples...'));
  const allSamples = [];
  const qualityStats = { gold: 0, silver: 0, bronze: 0 };
  const taskTypeStats = {};

  for (const comp of validatedCompositions) {
    const samples = generateInstructions(comp, { taskTypes, variantsPerTask, datasetVersion: version });
    allSamples.push(...samples);

    qualityStats[comp.qualityTier] = (qualityStats[comp.qualityTier] || 0) + 1;
    for (const sample of samples) {
      const tt = sample.metadata.task_type;
      taskTypeStats[tt] = (taskTypeStats[tt] || 0) + 1;
    }
  }
  stats.samplesGenerated = allSamples.length;
  log(`  Generated ${chalk.bold(allSamples.length)} samples from ${validatedCompositions.length} compositions`);

  // ── Step 7: Deduplicate samples ──
  let finalSamples = allSamples;
  if (deduplicate) {
    log(chalk.cyan('Deduplicating samples...'));
    const sampleDedup = deduplicateSamples(allSamples);
    finalSamples = sampleDedup.unique;
    stats.samplesAfterDedup = finalSamples.length;
    log(`  ${chalk.bold(finalSamples.length)} unique samples (${sampleDedup.duplicateCount} duplicates removed)`);
  } else {
    stats.samplesAfterDedup = finalSamples.length;
  }

  // ── Step 8: Create splits ──
  log(chalk.cyan('Creating train/validation/test splits...'));
  const splits = createSplits(finalSamples, { trainRatio, valRatio, testRatio, seed });
  const ss = splits.stats.splits;
  log(`  Train: ${chalk.bold(ss.train.samples)} | Val: ${chalk.bold(ss.validation.samples)} | Test: ${chalk.bold(ss.test.samples)}`);

  if (dryRun) {
    log(chalk.yellow('\n[DRY RUN] No files written.'));
    stats.duration = Date.now() - stats.startTime;
    return { stats, splits, qualityStats, taskTypeStats };
  }

  // ── Step 9: Write JSONL files ──
  log(chalk.cyan(`Writing JSONL files to ${outputDir}...`));
  const writeResults = writeSplits(
    { train: splits.train, validation: splits.validation, test: splits.test },
    outputDir,
  );

  for (const [split, result] of Object.entries(writeResults)) {
    const sizeMB = (result.sizeBytes / (1024 * 1024)).toFixed(1);
    log(`  ${split}.jsonl: ${chalk.bold(result.samplesWritten)} samples (${sizeMB} MB)`);
  }

  // ── Step 10: Generate dataset card ──
  if (generateCard) {
    log(chalk.cyan('Generating dataset card...'));
    const cardPath = generateDatasetCard({
      name: `mediocre-music-sft-v${version}`,
      version,
      splitStats: ss,
      totalSamples: finalSamples.length,
      uniqueCompositions: filterResult.stats.passed,
      genreDistribution: splits.stats.genreDistribution,
      qualityStats,
      taskTypeDistribution: taskTypeStats,
    }, outputDir);
    log(`  Written to ${cardPath}`);
  }

  // ── Step 11: Write build manifest ──
  mkdirSync(outputDir, { recursive: true });
  const manifest = {
    version,
    buildTimestamp: new Date().toISOString(),
    inputDir,
    outputDir,
    options: { minQualityScore, qualityTier, taskTypes, variantsPerTask, deduplicate, trainRatio, valRatio, testRatio, preferredStage, seed },
    stats: { ...stats, qualityStats, taskTypeDistribution: taskTypeStats },
  };
  writeFileSync(join(outputDir, 'build-manifest.json'), JSON.stringify(manifest, null, 2), 'utf-8');

  stats.duration = Date.now() - stats.startTime;

  log(chalk.green('\n✓ Dataset build complete!'));
  log(`  Duration: ${(stats.duration / 1000).toFixed(1)}s`);
  log(`  Output: ${outputDir}/`);

  return { stats, splits, qualityStats, taskTypeStats, writeResults };
}

/**
 * Validate an existing JSONL dataset.
 * Checks: required fields, split integrity, data leakage.
 *
 * @param {string} datasetDir - Directory containing train/validation/test.jsonl
 * @returns {{ valid: boolean, issues: string[], stats: object }}
 */
export function validateDataset(datasetDir) {
  const issues = [];
  const stats = { train: 0, validation: 0, test: 0, totalSamples: 0 };

  for (const split of ['train', 'validation', 'test']) {
    const filePath = join(datasetDir, `${split}.jsonl`);
    if (!existsSync(filePath)) {
      issues.push(`Missing ${split}.jsonl`);
      continue;
    }

    const lines = readFileSync(filePath, 'utf-8').trim().split('\n');
    stats[split] = lines.length;
    stats.totalSamples += lines.length;

    for (let i = 0; i < lines.length; i++) {
      try {
        const sample = JSON.parse(lines[i]);
        if (!sample.id) issues.push(`${split}.jsonl line ${i + 1}: missing id`);
        if (!sample.instruction) issues.push(`${split}.jsonl line ${i + 1}: missing instruction`);
        if (!sample.output) issues.push(`${split}.jsonl line ${i + 1}: missing output`);
      } catch {
        issues.push(`${split}.jsonl line ${i + 1}: invalid JSON`);
      }
    }
  }

  // Check for data leakage (composition_id in multiple splits)
  const splitCompositions = {};
  for (const split of ['train', 'validation', 'test']) {
    const filePath = join(datasetDir, `${split}.jsonl`);
    if (!existsSync(filePath)) continue;

    const lines = readFileSync(filePath, 'utf-8').trim().split('\n');
    splitCompositions[split] = new Set();

    for (const line of lines) {
      try {
        const sample = JSON.parse(line);
        const compId = sample.metadata?.composition_id;
        if (compId) splitCompositions[split].add(compId);
      } catch { /* skip */ }
    }
  }

  // Cross-check splits
  for (const [s1, ids1] of Object.entries(splitCompositions)) {
    for (const [s2, ids2] of Object.entries(splitCompositions)) {
      if (s1 >= s2) continue;
      for (const id of ids1) {
        if (ids2.has(id)) {
          issues.push(`Data leakage: composition ${id} appears in both ${s1} and ${s2}`);
        }
      }
    }
  }

  return { valid: issues.length === 0, issues, stats };
}

/**
 * Display dataset info/statistics.
 * @param {string} datasetDir
 * @returns {object} Stats
 */
export function datasetInfo(datasetDir) {
  const stats = {
    splits: {},
    totalSamples: 0,
    genres: {},
    taskTypes: {},
    qualityTiers: {},
  };

  for (const split of ['train', 'validation', 'test']) {
    const filePath = join(datasetDir, `${split}.jsonl`);
    if (!existsSync(filePath)) continue;

    const lines = readFileSync(filePath, 'utf-8').trim().split('\n');
    stats.splits[split] = lines.length;
    stats.totalSamples += lines.length;

    for (const line of lines) {
      try {
        const sample = JSON.parse(line);
        const meta = sample.metadata || {};

        if (meta.genre_hybrid) {
          stats.genres[meta.genre_hybrid] = (stats.genres[meta.genre_hybrid] || 0) + 1;
        }
        if (meta.task_type) {
          stats.taskTypes[meta.task_type] = (stats.taskTypes[meta.task_type] || 0) + 1;
        }
        if (meta.quality_tier) {
          stats.qualityTiers[meta.quality_tier] = (stats.qualityTiers[meta.quality_tier] || 0) + 1;
        }
      } catch { /* skip */ }
    }
  }

  // Load manifest if available
  const manifestPath = join(datasetDir, 'build-manifest.json');
  if (existsSync(manifestPath)) {
    stats.manifest = JSON.parse(readFileSync(manifestPath, 'utf-8'));
  }

  return stats;
}
