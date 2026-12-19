/**
 * Quality Filter
 * Hard filters (must-pass) + soft filters (quality tiers) for composition selection.
 */

/**
 * Apply hard filters — composition is excluded if ANY fail.
 * @param {object} enriched - Enriched composition from metadata-enricher
 * @returns {{ passed: boolean, issues: string[] }}
 */
function passesHardFilters(enriched) {
  const issues = [];

  if (!enriched.abcContent) {
    issues.push('No ABC content');
    return { passed: false, issues };
  }

  if (enriched.voiceCount < 1) {
    issues.push(`Voice count too low: ${enriched.voiceCount}`);
  }

  if (enriched.measureCount < 4) {
    issues.push(`Measure count too low: ${enriched.measureCount}`);
  }

  if (enriched.isRejected) {
    issues.push('In thumbs_down directory');
  }

  if (enriched.stage === 'combined') {
    issues.push('Combined stage excluded');
  }

  // Check that ABC has meaningful content beyond just headers
  const contentLength = enriched.abcContent
    .replace(/^[A-Z]:.*$/gm, '')    // Strip headers
    .replace(/^%%.*$/gm, '')        // Strip MIDI directives
    .replace(/^%.*$/gm, '')         // Strip comments
    .replace(/^\[V:\w+[^\]]*\]$/gm, '') // Strip voice headers
    .replace(/\s+/g, '')
    .length;

  if (contentLength < 200) {
    issues.push(`ABC content too short: ${contentLength} chars of notation`);
  }

  return { passed: issues.length === 0, issues };
}

/**
 * Filter a single composition.
 * @param {object} enriched - Enriched composition from metadata-enricher
 * @param {object} [options]
 * @param {number} [options.minQualityScore=0] - Minimum QA score (0 = no filter)
 * @param {string|null} [options.requiredTier=null] - Minimum tier: gold, silver, bronze
 * @param {boolean} [options.excludeRejected=true] - Exclude thumbs_down compositions
 * @returns {{ passed: boolean, tier: string, reasons: string[] }}
 */
export function filterComposition(enriched, options = {}) {
  const {
    minQualityScore = 0,
    requiredTier = null,
    excludeRejected = true,
  } = options;

  const hard = passesHardFilters(enriched);
  if (!hard.passed) {
    return { passed: false, tier: enriched.qualityTier, reasons: hard.issues };
  }

  // Compositions that went through the full QA pipeline (have a session file)
  // are unconditionally included — the QA agent already made the call.
  if (enriched.hasSession) {
    return { passed: true, tier: enriched.qualityTier, reasons: [] };
  }

  if (requiredTier) {
    const tierOrder = ['gold', 'silver', 'bronze', 'rejected'];
    const requiredIdx = tierOrder.indexOf(requiredTier);
    const actualIdx = tierOrder.indexOf(enriched.qualityTier);
    if (actualIdx > requiredIdx) {
      return {
        passed: false,
        tier: enriched.qualityTier,
        reasons: [`Quality tier ${enriched.qualityTier} below required ${requiredTier}`],
      };
    }
  }

  if (minQualityScore > 0 && enriched.overallQualityScore != null) {
    if (enriched.overallQualityScore < minQualityScore) {
      return {
        passed: false,
        tier: enriched.qualityTier,
        reasons: [`Quality score ${enriched.overallQualityScore} below threshold ${minQualityScore}`],
      };
    }
  }

  if (excludeRejected && enriched.qualityTier === 'rejected') {
    return { passed: false, tier: 'rejected', reasons: ['Excluded by reject filter'] };
  }

  return { passed: true, tier: enriched.qualityTier, reasons: [] };
}

/**
 * Filter an array of enriched compositions.
 * @param {Array<object>} compositions
 * @param {object} [options] - Same options as filterComposition
 * @returns {{ passed: Array, filtered: Array, stats: object }}
 */
export function filterCompositions(compositions, options = {}) {
  const results = {
    passed: [],
    filtered: [],
    stats: { total: 0, passed: 0, filtered: 0, byReason: {} },
  };

  for (const comp of compositions) {
    results.stats.total++;
    const result = filterComposition(comp, options);

    if (result.passed) {
      results.passed.push(comp);
      results.stats.passed++;
    } else {
      results.filtered.push({ composition: comp, reasons: result.reasons });
      results.stats.filtered++;
      for (const reason of result.reasons) {
        const key = reason.split(':')[0].trim();
        results.stats.byReason[key] = (results.stats.byReason[key] || 0) + 1;
      }
    }
  }

  return results;
}
