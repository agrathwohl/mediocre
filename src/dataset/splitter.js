/**
 * Dataset Splitter
 * Creates stratified train/validation/test splits.
 * 
 * Key invariants:
 * - All samples from one composition go to the SAME split (no leakage)
 * - Stratified by genre hybrid to ensure representation
 * - Deterministic given a seed (reproducible builds)
 */

/**
 * Seeded random number generator (Mulberry32)
 * @param {number} seed
 * @returns {function} Returns number in [0, 1)
 */
function createRng(seed) {
  return function () {
    seed |= 0;
    seed = seed + 0x6D2B79F5 | 0;
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

/**
 * Shuffle array in-place using Fisher-Yates with seeded RNG
 * @param {Array} arr
 * @param {function} rng - Seeded RNG function
 * @returns {Array} Same array, shuffled
 */
function shuffle(arr, rng) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/**
 * Group samples by composition_id
 * @param {Array<Object>} samples - JSONL sample objects
 * @returns {Map<string, Array<Object>>} Map from composition_id → samples
 */
function groupByComposition(samples) {
  const groups = new Map();
  for (const sample of samples) {
    const id = sample.metadata?.composition_id || sample.id;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(sample);
  }
  return groups;
}

/**
 * Group compositions by genre hybrid for stratification
 * @param {Map<string, Array<Object>>} compositionGroups
 * @returns {Map<string, Array<string>>} Map from genre → composition_ids
 */
function groupByGenre(compositionGroups) {
  const genreGroups = new Map();
  for (const [compId, samples] of compositionGroups) {
    const genre = samples[0]?.metadata?.genre_hybrid || 'unknown';
    if (!genreGroups.has(genre)) genreGroups.set(genre, []);
    genreGroups.get(genre).push(compId);
  }
  return genreGroups;
}

/**
 * Create stratified train/validation/test splits
 * 
 * @param {Array<Object>} samples - JSONL sample objects with metadata.composition_id
 * @param {Object} options
 * @param {number} [options.trainRatio=0.9] - Train split ratio
 * @param {number} [options.valRatio=0.05] - Validation split ratio
 * @param {number} [options.testRatio=0.05] - Test split ratio
 * @param {number} [options.seed=42] - Random seed for reproducibility
 * @returns {{ train: Array, validation: Array, test: Array, stats: Object }}
 */
export function createSplits(samples, options = {}) {
  const {
    trainRatio = 0.9,
    valRatio = 0.05,
    testRatio = 0.05,
    seed = 42,
  } = options;

  // Validate ratios
  const total = trainRatio + valRatio + testRatio;
  if (Math.abs(total - 1.0) > 0.001) {
    throw new Error(`Split ratios must sum to 1.0, got ${total}`);
  }

  const rng = createRng(seed);

  // Group by composition (prevents leakage)
  const compositionGroups = groupByComposition(samples);

  // Group by genre for stratification
  const genreGroups = groupByGenre(compositionGroups);

  const trainIds = new Set();
  const valIds = new Set();
  const testIds = new Set();

  // For each genre, split compositions into train/val/test
  for (const [, compIds] of genreGroups) {
    shuffle(compIds, rng);

    const n = compIds.length;
    const nTest = Math.max(1, Math.round(n * testRatio));
    const nVal = Math.max(1, Math.round(n * valRatio));

    // If very few compositions for this genre, at least put 1 in each if possible
    if (n <= 2) {
      // Too few — put all in train
      for (const id of compIds) trainIds.add(id);
      continue;
    }

    let idx = 0;
    for (; idx < nTest && idx < n; idx++) testIds.add(compIds[idx]);
    for (; idx < nTest + nVal && idx < n; idx++) valIds.add(compIds[idx]);
    for (; idx < n; idx++) trainIds.add(compIds[idx]);
  }

  // Distribute samples based on their composition's assignment
  const train = [];
  const validation = [];
  const test = [];

  for (const [compId, compSamples] of compositionGroups) {
    if (testIds.has(compId)) {
      test.push(...compSamples);
    } else if (valIds.has(compId)) {
      validation.push(...compSamples);
    } else {
      train.push(...compSamples);
    }
  }

  // Compute stats
  const genreDistribution = {};
  for (const [genre, compIds] of genreGroups) {
    genreDistribution[genre] = {
      total: compIds.length,
      train: compIds.filter(id => trainIds.has(id)).length,
      val: compIds.filter(id => valIds.has(id)).length,
      test: compIds.filter(id => testIds.has(id)).length,
    };
  }

  return {
    train,
    validation,
    test,
    stats: {
      totalSamples: samples.length,
      totalCompositions: compositionGroups.size,
      totalGenres: genreGroups.size,
      splits: {
        train: { samples: train.length, compositions: trainIds.size },
        validation: { samples: validation.length, compositions: valIds.size },
        test: { samples: test.length, compositions: testIds.size },
      },
      genreDistribution,
    },
  };
}
