/**
 * Dataset Deduplicator
 * Remove exact and near-duplicate compositions using normalized ABC hashing.
 */

import { createHash } from 'crypto';

/**
 * Normalize ABC notation for deduplication
 * Strips metadata that varies between stages/copies while preserving musical content
 * @param {string} abcText - Raw ABC notation
 * @returns {string} Normalized text suitable for hashing
 */
export function normalizeAbc(abcText) {
  return abcText
    .replace(/^X:\s*\d+\s*$/gm, '')          // Remove reference numbers
    .replace(/^T:\s*.+$/gm, '')               // Remove titles (vary across stages)
    .replace(/^C:\s*.+$/gm, '')               // Remove composer
    .replace(/%[^%\n].*$/gm, '')              // Remove inline comments
    .replace(/\s+/g, ' ')                     // Normalize whitespace
    .trim();
}

/**
 * Compute SHA-256 hash of normalized ABC content
 * @param {string} abcText - Raw ABC notation
 * @returns {string} Hex digest
 */
export function hashAbc(abcText) {
  const normalized = normalizeAbc(abcText);
  return createHash('sha256').update(normalized).digest('hex');
}

/**
 * Deduplicate an array of composition records
 * When duplicates exist, keeps the one with the best stage
 * (final > modified > combined > score1)
 * 
 * @param {Array<Object>} compositions - Array of composition objects
 *   Each must have: { compositionId, abcContent, stage?, ... }
 * @returns {{ unique: Array<Object>, duplicateCount: number, duplicateIds: string[] }}
 */
export function deduplicateCompositions(compositions) {
  const STAGE_PRIORITY = { final: 0, modified: 1, combined: 2, score1: 3 };
  const hashMap = new Map(); // hash → best composition
  const duplicateIds = [];

  for (const comp of compositions) {
    if (!comp.abcContent) continue;
    const hash = hashAbc(comp.abcContent);

    if (hashMap.has(hash)) {
      const existing = hashMap.get(hash);
      const existingPriority = STAGE_PRIORITY[existing.stage] ?? 99;
      const newPriority = STAGE_PRIORITY[comp.stage] ?? 99;

      if (newPriority < existingPriority) {
        // New one is better stage — replace
        duplicateIds.push(existing.compositionId);
        hashMap.set(hash, comp);
      } else {
        // Existing is better or same — skip new one
        duplicateIds.push(comp.compositionId);
      }
    } else {
      hashMap.set(hash, comp);
    }
  }

  return {
    unique: Array.from(hashMap.values()),
    duplicateCount: duplicateIds.length,
    duplicateIds,
  };
}

/**
 * Deduplicate JSONL samples by output content
 * All instruction variants from the same composition share the same output,
 * so this deduplicates at the composition level effectively.
 * 
 * @param {Array<Object>} samples - JSONL sample objects with .output field
 * @returns {{ unique: Array<Object>, duplicateCount: number }}
 */
export function deduplicateSamples(samples) {
  const seenOutputHashes = new Set();
  const seenCompositionIds = new Set();
  const unique = [];
  let duplicateCount = 0;

  for (const sample of samples) {
    const compositionId = sample.metadata?.composition_id;

    // If we've already seen this composition, keep the sample
    // (multiple task types for same composition are NOT duplicates)
    if (compositionId && seenCompositionIds.has(compositionId)) {
      unique.push(sample);
      continue;
    }

    if (!sample.output) continue;
    const hash = hashAbc(sample.output);
    if (seenOutputHashes.has(hash)) {
      duplicateCount++;
      continue;
    }

    seenOutputHashes.add(hash);
    if (compositionId) seenCompositionIds.add(compositionId);
    unique.push(sample);
  }

  return { unique, duplicateCount };
}
