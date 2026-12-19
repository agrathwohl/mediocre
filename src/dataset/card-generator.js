/**
 * Dataset Card Generator
 * Auto-generates HuggingFace-compatible dataset card (README.md) with YAML frontmatter.
 */

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** @param {number} count */
function getSizeCategory(count) {
  if (count < 1000) return 'n<1K';
  if (count < 10000) return '1K<n<10K';
  if (count < 100000) return '10K<n<100K';
  return '100K<n<1M';
}

/** @param {number} n */
function fmt(n) {
  return (n || 0).toLocaleString('en-US');
}

/**
 * Generate and write a HuggingFace dataset card.
 *
 * @param {object} info
 * @param {string} [info.name='mediocre-music-sft']
 * @param {string} [info.version='1.0.0']
 * @param {object} info.splitStats - { train: { samples }, validation: { samples }, test: { samples } }
 * @param {number} info.totalSamples
 * @param {number} info.uniqueCompositions
 * @param {object} info.genreDistribution - { genre: { total } }
 * @param {object} info.qualityStats - { gold, silver, bronze }
 * @param {object} info.taskTypeDistribution - { taskType: count }
 * @param {string} outputDir
 * @returns {string} Path to generated card
 */
export function generateDatasetCard(info, outputDir) {
  const {
    name = 'mediocre-music-sft',
    version = '1.0.0',
    splitStats = {},
    totalSamples = 0,
    uniqueCompositions = 0,
    genreDistribution = {},
    qualityStats = {},
    taskTypeDistribution = {},
  } = info;

  const trainCount = splitStats.train?.samples || splitStats.train?.compositions || 0;
  const valCount = splitStats.validation?.samples || splitStats.validation?.compositions || 0;
  const testCount = splitStats.test?.samples || splitStats.test?.compositions || 0;

  const topGenres = Object.entries(genreDistribution)
    .sort((a, b) => (b[1].total || b[1]) - (a[1].total || a[1]))
    .slice(0, 20)
    .map(([genre, val]) => {
      const count = typeof val === 'object' ? val.total : val;
      return `| ${genre} | ${fmt(count)} | ${((count / Math.max(uniqueCompositions, 1)) * 100).toFixed(1)}% |`;
    })
    .join('\n');

  const taskTypes = Object.entries(taskTypeDistribution)
    .sort((a, b) => b[1] - a[1])
    .map(([task, count]) => `| ${task} | ${fmt(count)} | ${((count / Math.max(totalSamples, 1)) * 100).toFixed(1)}% |`)
    .join('\n');

  const card = `---
license: cc-by-4.0
task_categories:
  - text-generation
  - text2text-generation
language:
  - en
tags:
  - music
  - abc-notation
  - music-generation
  - genre-fusion
  - synthetic
  - instruction-tuning
pretty_name: ${name}
size_categories:
  - ${getSizeCategory(totalSamples)}
dataset_info:
  features:
    - name: id
      dtype: int64
    - name: src
      dtype: string
    - name: instruction
      dtype: string
    - name: input
      dtype: string
    - name: output
      dtype: string
    - name: metadata
      dtype: string
  splits:
    - name: train
      num_examples: ${trainCount}
    - name: validation
      num_examples: ${valCount}
    - name: test
      num_examples: ${testCount}
---

# ${name}

Genre-hybrid music compositions in ABC notation for instruction-tuning music generation models.

## Overview

This dataset contains **${fmt(totalSamples)} instruction-tuning samples** derived from **${fmt(uniqueCompositions)} unique compositions** in ABC notation. Each composition fuses a classical/avant-garde genre with a modern/electronic genre.

**Version**: ${version}

## Statistics

| Metric | Value |
|--------|-------|
| Total Samples | ${fmt(totalSamples)} |
| Unique Compositions | ${fmt(uniqueCompositions)} |
| Train Split | ${fmt(trainCount)} |
| Validation Split | ${fmt(valCount)} |
| Test Split | ${fmt(testCount)} |

## Quality Tiers

| Tier | Count | Description |
|------|-------|-------------|
| Gold | ${fmt(qualityStats.gold || 0)} | QA score >= 8.0 or human-curated |
| Silver | ${fmt(qualityStats.silver || 0)} | QA score 6.0-7.9 or unscored |
| Bronze | ${fmt(qualityStats.bronze || 0)} | QA score < 6.0 |

## Task Types

| Task Type | Count | Percentage |
|-----------|-------|------------|
${taskTypes}

## Genre Distribution (Top 20)

| Genre Hybrid | Count | Percentage |
|-------------|-------|------------|
${topGenres}

## Sample Format

Each sample follows the Alpaca instruction-tuning format:

\`\`\`json
{
  "id": 1001,
  "src": "mediocre-music-v1",
  "instruction": "Compose a baroque x trap fusion piece in ABC notation.",
  "input": "Key: Dmin\\nTempo: 140 BPM\\nTime Signature: 4/4",
  "output": "X:1\\nT:Fugal 808s\\n...",
  "metadata": {
    "composition_id": "baroque_x_trap-score1-1234567890",
    "task_type": "genre_generation",
    "quality_tier": "gold"
  }
}
\`\`\`

## Task Descriptions

1. **genre_generation**: Generate a composition given genre fusion and musical parameters
2. **description_to_music**: Generate ABC notation from a natural language description
3. **music_to_description**: Analyze ABC notation and produce a musical description
4. **parameter_generation**: Generate ABC notation from specific musical parameters
5. **continuation**: Complete a partial composition maintaining style and structure

## Usage

\`\`\`python
from datasets import load_dataset

dataset = load_dataset("json", data_files={
    "train": "train.jsonl",
    "validation": "validation.jsonl",
    "test": "test.jsonl",
})
\`\`\`

## License

CC-BY-4.0
`;

  const outputPath = join(outputDir, 'README.md');
  writeFileSync(outputPath, card, 'utf-8');
  return outputPath;
}
