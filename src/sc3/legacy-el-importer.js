/**
 * Non-Destructive Legacy ElevenLabs Asset Converter & Read-Only Loader Hook.
 *
 * Converts pre-unified ElevenLabs vocal/foley manifests (such as legacy `assets_manifest.scd`
 * bridges or `veni_creator_manifest.scd`) into self-contained, SC3 v1.1-compatible
 * `assets_el/<stem>/assets_manifest.scd` + `imported_assets.json` bundles inside a BRAND-NEW
 * output directory.
 *
 * HARD IMMUTABILITY INVARIANTS (enforced unconditionally — never bypassed):
 *   1. Strictly read-only on all source directories and source WAV/manifest files.
 *   2. Refuses to run if `outDir` equals, contains, or is inside `sourceDir`.
 *   3. Refuses to overwrite any existing `imported_assets.json`, `assets_manifest.scd`,
 *      `.scd` patch, or stereo/multitrack `.wav` in `outDir` (uses `wx` / `COPYFILE_EXCL`).
 *   4. Loader hook (`loadImportedElevenLabsAssets`) is strictly read-only.
 */

import fs from 'fs';
import path from 'path';
import { execFileSync, spawnSync } from 'child_process';

/**
 * Measure mean_volume (dB) of a WAV file via ffmpeg volumedetect (read-only).
 * Returns null if ffmpeg fails or the file is pure silence.
 */
export function measureWavMeanDb(wavPath) {
  try {
    const res = spawnSync(
      'ffmpeg',
      ['-hide_banner', '-i', wavPath, '-af', 'volumedetect', '-f', 'null', '-'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
    );
    const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
    const m = combined.match(/mean_volume:\s*([-\d.]+)\s*dB/i);
    return m ? parseFloat(m[1]) : null;
  } catch {
    return null;
  }
}

/**
 * Non-destructively copy `srcWav` into brand-new `destWav`, raising quiet legacy vocal/foley WAVs
 * up toward `targetMeanDb` (default -14.0 dB, matching fresh /v1/music vocal stems) with a
 * transparent -1.0 dBFS peak limiter so transient spikes never clip.
 * NEVER modifies `srcWav` and refuses to overwrite an existing `destWav`.
 */
export function copyAndNormalizeLegacyWav(
  srcWav,
  destWav,
  { normalizeGain = true, targetMeanDb = -14.0, maxBoostDb = 10.0 } = {}
) {
  if (fs.existsSync(destWav)) {
    throw new Error(`REFUSED: target WAV already exists and will NEVER be overwritten: ${destWav}`);
  }
  if (!normalizeGain) {
    fs.copyFileSync(srcWav, destWav, fs.constants.COPYFILE_EXCL);
    return { boostedDb: 0, beforeMeanDb: null, afterMeanDb: null };
  }
  const beforeMeanDb = measureWavMeanDb(srcWav);
  if (beforeMeanDb === null || !Number.isFinite(beforeMeanDb) || beforeMeanDb <= -70) {
    fs.copyFileSync(srcWav, destWav, fs.constants.COPYFILE_EXCL);
    return { boostedDb: 0, beforeMeanDb, afterMeanDb: beforeMeanDb };
  }
  const needed = targetMeanDb - beforeMeanDb;
  const boostDb = Math.max(0, Math.min(maxBoostDb, Number(needed.toFixed(2))));
  if (boostDb < 0.75) {
    fs.copyFileSync(srcWav, destWav, fs.constants.COPYFILE_EXCL);
    return { boostedDb: 0, beforeMeanDb, afterMeanDb: beforeMeanDb };
  }
  // Transparent linear gain + -1.0 dBFS peak ceiling on the NEW copy only (source untouched)
  const filter = `volume=${boostDb.toFixed(2)}dB,alimiter=limit=0.891:attack=2:release=40:level=false`;
  execFileSync(
    'ffmpeg',
    ['-hide_banner', '-loglevel', 'error', '-n', '-i', srcWav, '-af', filter, '-c:a', 'pcm_s24le', destWav],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );
  const afterMeanDb = measureWavMeanDb(destWav);
  return { boostedDb: boostDb, beforeMeanDb, afterMeanDb };
}

function scStr(str) {
  return String(str ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"');
}

function isSubOrSamePath(a, b) {
  const rel = path.relative(a, b);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function sanitizeSlug(raw, fallback = 'clip') {
  return (
    String(raw || fallback)
      .replace(/[^a-zA-Z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '') || fallback
  );
}

/**
 * Parse a structured `~sc3Assets` `assets_manifest.scd` file (read-only) to extract
 * all referenced WAV paths, owned voice indices, counts, and normalized manifest text.
 *
 * @param {string} scdText
 * @param {Object} [opts]
 * @param {boolean} [opts.normalizeDry=true] - Normalize legacy clip dspMode to \dry (preserving \bbcut/\chop on vocalSections)
 */
export function parseSc3AssetsManifestText(scdText, { normalizeDry = true } = {}) {
  const text = String(scdText || '');
  const pathRegex = /\b(path|revPath):\s*"([^"]+\.wav)"/g;
  const wavPaths = new Set();
  let m;
  while ((m = pathRegex.exec(text)) !== null) {
    wavPaths.add(m[2]);
  }

  // Extract section/clip entries to determine ownedVoiceIndices & counts
  const vocalSectionsBlock = (text.match(/vocalSections:\s*\[([\s\S]*?)\n\t\]/) || [])[1] || '';
  const vocalClipsBlock = (text.match(/vocalClips:\s*\[([\s\S]*?)\n\t\]/) || [])[1] || '';
  const foleyBanksBlock = (text.match(/foleyBanks:\s*\(([\s\S]*?)\n\t\)/) || [])[1] || '';
  const foleyTriggersBlock = (text.match(/foleyTriggers:\s*\[([\s\S]*?)\n\t\]/) || [])[1] || '';

  const ownedVoiceSet = new Set();
  const extractOwnedVis = (block) => {
    // Match each clip/section entry starting at `slug:` even when nested `triggers: [(t0: ...)]` parens appear inside
    const entryRe = /\bslug:\s*"[^"]*"([\s\S]*?)(?=\bslug:\s*"|$)/g;
    let em;
    while ((em = entryRe.exec(block)) !== null) {
      const body = em[1];
      const viMatch = body.match(/\bvi:\s*(\d+)/);
      if (!viMatch) continue;
      const vi = Number(viMatch[1]);
      const muteFalse = /\bmuteMidi:\s*false\b/.test(body);
      if (!muteFalse && Number.isFinite(vi)) ownedVoiceSet.add(vi);
    }
  };
  extractOwnedVis(vocalSectionsBlock);
  extractOwnedVis(vocalClipsBlock);

  const vocalSectionCount = (vocalSectionsBlock.match(/\bslug:\s*"/g) || []).length;
  const vocalClipCount = (vocalClipsBlock.match(/\bslug:\s*"/g) || []).length;
  const foleyBankNames = [...foleyBanksBlock.matchAll(/\\([a-zA-Z0-9_]+)\s*:/g)].map((x) => x[1]);
  const foleyTriggerCount = (foleyTriggersBlock.match(/\bt0:\s*[0-9.]+/g) || []).length;

  let normalizedText = text;
  if (normalizeDry) {
    // Keep \bbcut / \chop on vocalSections, normalize forced legacy EQ/whisper/megaphone/distort clip modes to \dry
    // so the unlocked SC3 agent's bespoke FX chains sculpt space cleanly without hardcoded filters.
    normalizedText = normalizedText.replace(/\bdspMode:\s*\\(whisper|megaphone|distort|stacked)\b/g, 'dspMode: \\dry');
  }

  return {
    wavPaths: [...wavPaths],
    ownedVoiceIndices: [...ownedVoiceSet].sort((a, b) => a - b),
    counts: {
      vocalSections: vocalSectionCount,
      vocalClips: vocalClipCount,
      foleyBanks: foleyBankNames.length,
      foleyTriggers: foleyTriggerCount,
    },
    foleyBankNames,
    normalizedText,
  };
}

/**
 * Parse a legacy `IdentityDictionary` manifest (e.g. `veni_creator_manifest.scd`) where
 * `~var[\slug] = "/abs/path.wav";` entries map slugs to WAVs, optionally pairing triggers
 * from a legacy `.scd` file.
 */
export function parseLegacyDictManifestText(dictText, legacyScdText = '', defaultVi = null) {
  if (!Number.isInteger(defaultVi) || defaultVi < 0) {
    throw new Error(
      'REFUSED: raw IdentityDictionary legacy manifests do not encode voice index (vi) — ' +
        'pass an explicit --vi <index> to avoid silently muting vi=0.'
    );
  }
  const entries = [];
  const dictRe = /\[\\([a-zA-Z0-9_]+)\]\s*=\s*"([^"]+\.wav)"/g;
  let m;
  while ((m = dictRe.exec(String(dictText || ''))) !== null) {
    entries.push({ slug: m[1], path: m[2] });
  }

  // Harvest real trigger times `(t0, slug)` from legacyScdText — never invent synthetic timestamps
  const triggersBySlug = new Map();
  if (legacyScdText) {
    const arrRe = /\[\s*([0-9]+(?:\.[0-9]+)?)\s*,\s*\\([a-zA-Z0-9_]+)/g;
    let am;
    while ((am = arrRe.exec(legacyScdText)) !== null) {
      const t0 = Number(am[1]);
      const slug = am[2];
      if (!triggersBySlug.has(slug)) triggersBySlug.set(slug, []);
      triggersBySlug.get(slug).push({ t0, amp: 1.0, pan: 0.0, rate: 1.0, dspMode: 'dry', cutMode: 'full' });
    }
  }

  if (entries.length > 0 && triggersBySlug.size === 0) {
    throw new Error(
      'REFUSED: raw IdentityDictionary legacy manifest has no cue timestamps (and no matching triggers in legacyScdPath). ' +
        'Provide a legacy .scd containing cue times so clips are never dumped at fake timestamps.'
    );
  }

  const vocalClips = entries
    .filter((e) => triggersBySlug.has(e.slug))
    .map((e) => ({
      slug: e.slug,
      vi: defaultVi,
      muteMidi: true,
      dur: 8.0,
      onsets: [0],
      path: e.path,
      triggers: triggersBySlug.get(e.slug),
    }));

  return {
    wavPaths: vocalClips.map((c) => c.path),
    ownedVoiceIndices: vocalClips.length > 0 ? [defaultVi] : [],
    vocalClips,
  };
}

/**
 * Non-destructively convert and copy legacy ElevenLabs vocal/foley assets into a brand-new
 * `<outDir>/assets_el/<stem>/` bundle compatible with the current SC3 v1.1 + NRT pipeline.
 *
 * NEVER modifies source files and NEVER overwrites any existing output files.
 *
 * @param {Object} params
 * @param {string} params.sourceManifestPath - Path to legacy `assets_manifest.scd` or `*_manifest.scd`
 * @param {string} params.outDir - Brand-new output directory (must NOT overlap sourceDir)
 * @param {string} params.stem - Target ABC stem name (e.g. `Harry_Partch_x_The_Bug-score1_mvt1-..._1`)
 * @param {string} [params.legacyScdPath] - Optional legacy `.scd` for dict-manifest trigger extraction
 * @param {number} [params.defaultVi=0] - Default voice index for dict-style manifests
 * @param {boolean} [params.normalizeDry=true] - Normalize forced legacy clip dspMode to \dry
 * @param {boolean} [params.copyWavs=true] - Copy WAVs exclusively into new bundle (always read-only on source)
 */
export function importLegacyElevenLabsAssets({
  sourceManifestPath,
  outDir,
  stem,
  legacyScdPath = null,
  defaultVi = null,
  normalizeDry = true,
  copyWavs = true,
  normalizeGain = true,
  targetMeanDb = -14.0,
  maxBoostDb = 10.0,
}) {
  if (!sourceManifestPath || !outDir || !stem) {
    throw new Error('importLegacyElevenLabsAssets requires sourceManifestPath, outDir, and stem');
  }
  const absSourceManifest = path.resolve(sourceManifestPath);
  if (!fs.existsSync(absSourceManifest)) {
    throw new Error(`Legacy manifest not found: ${absSourceManifest}`);
  }
  const absSourceDir = path.dirname(absSourceManifest);
  const absOutDir = path.resolve(outDir);

  // HARD GUARD 1: Target directory must NEVER equal, contain, or reside inside source directory
  if (isSubOrSamePath(absSourceDir, absOutDir) || isSubOrSamePath(absOutDir, absSourceDir)) {
    throw new Error(
      `REFUSED: outDir (${absOutDir}) overlaps legacy sourceDir (${absSourceDir}). ` +
        `Converter must write into a separate new output directory.`
    );
  }

  // HARD GUARD 2: Never overwrite any existing patch, WAV render, or imported manifest in outDir
  const assetRoot = path.join(absOutDir, 'assets_el', stem);
  const targetManifestPath = path.join(assetRoot, 'assets_manifest.scd');
  const targetMetaPath = path.join(assetRoot, 'imported_assets.json');
  const forbiddenExisting = [
    targetManifestPath,
    targetMetaPath,
    path.join(absOutDir, `${stem}.scd`),
    path.join(absOutDir, `${stem}-stereo-32f-48kHz.wav`),
    path.join(absOutDir, `${stem}-stereo-24bit-48kHz.wav`),
  ];
  for (const fp of forbiddenExisting) {
    if (fs.existsSync(fp)) {
      throw new Error(`REFUSED: target file already exists and will NEVER be overwritten: ${fp}`);
    }
  }

  const rawText = fs.readFileSync(absSourceManifest, 'utf8');
  const isSc3AssetsFormat = /~sc3Assets\s*=\s*\(/.test(rawText);

  let wavPaths = [];
  let ownedVoiceIndices = [];
  let counts = { vocalSections: 0, vocalClips: 0, foleyBanks: 0, foleyTriggers: 0 };
  let manifestBody = '';

  if (isSc3AssetsFormat) {
    const parsed = parseSc3AssetsManifestText(rawText, { normalizeDry });
    wavPaths = parsed.wavPaths;
    ownedVoiceIndices = parsed.ownedVoiceIndices;
    counts = parsed.counts;
    manifestBody = parsed.normalizedText;
  } else {
    const legacyScdText = legacyScdPath && fs.existsSync(legacyScdPath)
      ? fs.readFileSync(legacyScdPath, 'utf8')
      : '';
    const parsed = parseLegacyDictManifestText(rawText, legacyScdText, defaultVi);
    wavPaths = parsed.wavPaths;
    ownedVoiceIndices = parsed.ownedVoiceIndices;
    counts = { vocalSections: 0, vocalClips: parsed.vocalClips.length, foleyBanks: 0, foleyTriggers: 0 };
    const clipLines = parsed.vocalClips.map((c) => {
      const trigStr = c.triggers
        .map(
          (tr) =>
            `(t0: ${tr.t0}, amp: ${tr.amp}, pan: ${tr.pan}, rate: ${tr.rate}, dspMode: \\${tr.dspMode}, cutMode: \\${tr.cutMode})`
        )
        .join(', ');
      return `\t\t(slug: "${scStr(c.slug)}", vi: ${c.vi}, muteMidi: true, dur: ${c.dur}, onsets: [0], path: "${scStr(c.path)}", triggers: [${trigStr}])`;
    });
    manifestBody = [
      `// Converted Legacy ElevenLabs Manifest for ${stem}`,
      `// Source (read-only): ${absSourceManifest}`,
      '(',
      '~sc3Assets = (',
      '\tvocalSections: [],',
      '\tvocalClips: [',
      clipLines.join(',\n'),
      '\t],',
      '\tfoleyBanks: (),',
      '\tfoleyTriggers: []',
      ');',
      ')',
      '',
    ].join('\n');
  }

  // Verify every referenced WAV exists on disk before creating any output files
  const missingWavs = wavPaths.filter((w) => !fs.existsSync(w));
  if (missingWavs.length > 0) {
    throw new Error(`Legacy manifest references ${missingWavs.length} missing WAV(s): ${missingWavs.slice(0, 3).join(', ')}`);
  }

  fs.mkdirSync(assetRoot, { recursive: true });
  const wavDestDir = path.join(assetRoot, 'wavs');
  const pathRemap = new Map();

  const gainStats = { boostedCount: 0, maxBoostDbApplied: 0, targetMeanDb };
  if (copyWavs && wavPaths.length > 0) {
    fs.mkdirSync(wavDestDir, { recursive: true });
    const usedNames = new Set();
    for (let i = 0; i < wavPaths.length; i++) {
      const srcWav = wavPaths[i];
      const base = sanitizeSlug(path.basename(srcWav, '.wav'), `wav_${i}`);
      let destName = `${base}.wav`;
      let suffix = 1;
      while (usedNames.has(destName)) {
        destName = `${base}_${suffix++}.wav`;
      }
      usedNames.add(destName);
      const destWav = path.join(wavDestDir, destName);
      // Exclusive copy + non-destructive gain raise on the NEW copy only — NEVER modifies srcWav
      const g = copyAndNormalizeLegacyWav(srcWav, destWav, { normalizeGain, targetMeanDb, maxBoostDb });
      if (g.boostedDb > 0) {
        gainStats.boostedCount++;
        if (g.boostedDb > gainStats.maxBoostDbApplied) gainStats.maxBoostDbApplied = g.boostedDb;
      }
      pathRemap.set(srcWav, destWav);
    }
  }

  // Rewrite manifest paths to point to our new self-contained copies
  let finalManifest = manifestBody;
  for (const [oldPath, newPath] of pathRemap.entries()) {
    finalManifest = finalManifest.split(`"${oldPath}"`).join(`"${scStr(newPath)}"`);
  }

  // Exclusive write (`wx`) so we can NEVER overwrite an existing file
  fs.writeFileSync(targetManifestPath, finalManifest, { encoding: 'utf8', flag: 'wx' });

  const importedMeta = {
    schemaVersion: 1,
    importedAt: new Date().toISOString(),
    stem,
    sourceManifestPath: absSourceManifest,
    manifestPath: targetManifestPath,
    ownedVoiceIndices,
    counts,
    wavCount: wavPaths.length,
    copiedWavs: copyWavs,
    normalizeDry,
    normalizeGain,
    gainStats,
  };
  fs.writeFileSync(targetMetaPath, JSON.stringify(importedMeta, null, 2) + '\n', {
    encoding: 'utf8',
    flag: 'wx',
  });

  return importedMeta;
}

/**
 * Strictly read-only loader hook for `generate-sc3.js`.
 * Loads `<outDir>/assets_el/<stem>/imported_assets.json` (if present) and returns the exact
 * `elevenLabsAssets` contract expected by `generateSc3PatchSource()` without touching disk or API.
 *
 * @param {Object} params
 * @param {string} params.outDir
 * @param {string} params.stem
 * @returns {Object | null}
 */
export function loadImportedElevenLabsAssets({ outDir, stem }) {
  const assetRoot = path.join(path.resolve(outDir), 'assets_el', stem);
  const metaPath = path.join(assetRoot, 'imported_assets.json');
  const manifestPath = path.join(assetRoot, 'assets_manifest.scd');
  if (!fs.existsSync(metaPath) || !fs.existsSync(manifestPath)) {
    return null;
  }

  const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  const scdText = fs.readFileSync(manifestPath, 'utf8');
  const parsed = parseSc3AssetsManifestText(scdText, { normalizeDry: false });
  const missing = parsed.wavPaths.filter((w) => !fs.existsSync(w));
  if (missing.length > 0) {
    throw new Error(`Imported ElevenLabs bundle has ${missing.length} missing WAV(s): ${missing.slice(0, 3).join(', ')}`);
  }

  const ownedVoiceIndices = Array.isArray(meta.ownedVoiceIndices) && meta.ownedVoiceIndices.length > 0
    ? meta.ownedVoiceIndices
    : parsed.ownedVoiceIndices;

  // Build placeholder arrays with exact counts so generate-sc3 logging & ownedVoiceIndices match seamlessly
  const vocalSections = Array.from({ length: parsed.counts.vocalSections }, (_, i) => ({
    slug: `imported_section_${i}`,
    vi: ownedVoiceIndices[0] ?? 0,
    muteMidi: true,
  }));
  const vocalClips = Array.from({ length: parsed.counts.vocalClips }, (_, i) => ({
    slug: `imported_clip_${i}`,
    vi: ownedVoiceIndices[0] ?? 0,
    muteMidi: true,
  }));
  const foleyBanks = Object.fromEntries(parsed.foleyBankNames.map((b) => [b, []]));

  return {
    enabled: true,
    mode: 'import',
    manifestPath,
    ownedVoiceIndices,
    vocalSections,
    vocalClips,
    foleyBanks,
    foleyTriggers: Array.from({ length: parsed.counts.foleyTriggers }, () => ({})),
    warnings: [],
    stats: {
      musicGenerated: 0,
      musicCached: parsed.counts.vocalSections,
      ttsGenerated: 0,
      ttsCached: parsed.counts.vocalClips,
      sfxGenerated: 0,
      sfxCached: parsed.foleyBankNames.length,
    },
    importedFrom: meta.sourceManifestPath || null,
  };
}
