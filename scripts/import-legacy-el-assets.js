#!/usr/bin/env node
/**
 * Non-Destructive Legacy ElevenLabs Asset Converter CLI.
 *
 * Usage:
 *   node scripts/import-legacy-el-assets.js \
 *     --source <legacy/assets_manifest.scd> \
 *     --out-dir <brand-new-output-dir> \
 *     --stem <abc-stem> \
 *     [--legacy-scd <legacy.scd>] \
 *     [--default-vi 0] \
 *     [--keep-legacy-dsp-modes]
 *
 * Strictly read-only on source files. Refuses to overwrite any existing files or outputs.
 */

import { importLegacyElevenLabsAssets } from '../src/sc3/legacy-el-importer.js';

const args = process.argv.slice(2);
const opts = { normalizeDry: true, normalizeTruePeak: true, targetTruePeakDbfs: -1.0, defaultVi: null };
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--source' && args[i + 1]) opts.sourceManifestPath = args[++i];
  else if ((a === '--out-dir' || a === '-o') && args[i + 1]) opts.outDir = args[++i];
  else if (a === '--stem' && args[i + 1]) opts.stem = args[++i];
  else if (a === '--legacy-scd' && args[i + 1]) opts.legacyScdPath = args[++i];
  else if ((a === '--default-vi' || a === '--vi') && args[i + 1]) opts.defaultVi = parseInt(args[++i], 10);
  else if (a === '--keep-legacy-dsp-modes') opts.normalizeDry = false;
  else if (a === '--no-tp-normalize' || a === '--no-gain-normalize') opts.normalizeTruePeak = false;
  else if (a === '--target-tp' && args[i + 1]) opts.targetTruePeakDbfs = parseFloat(args[++i]);
  else if (a === '--no-copy') opts.copyWavs = false;
}

try {
  const res = importLegacyElevenLabsAssets(opts);
  const gNote = res.gainStats?.adjustedCount
    ? `, linearTP=${res.gainStats.adjustedCount}/${res.wavCount} -> ${res.targetTruePeakDbfs}dBTP`
    : `, targetTP=${res.targetTruePeakDbfs}dBTP`;
  const wCount = res.loudnessProfile?.windows30s?.length || 0;
  console.log(
    `✅ Imported ${res.wavCount} legacy WAV(s) -> ${res.manifestPath} ` +
      `(ownedVis=[${res.ownedVoiceIndices.join(',')}], sections=${res.counts.vocalSections}, clips=${res.counts.vocalClips}, foleyBanks=${res.counts.foleyBanks}${gNote}, lufsWindows=${wCount})`
  );
} catch (err) {
  console.error(`❌ Legacy import aborted: ${err.message}`);
  process.exit(1);
}
