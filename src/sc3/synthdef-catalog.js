/**
 * Centralized Self-Expanding SuperCollider SynthDef Registry.
 *
 * Lives alongside the centralized 48 kHz/24-bit studio_samples library by default:
 *   /home/gwohl/code/mediocre-unfucked-cc/studio_synthdefs/
 *     ├── CATALOG.json
 *     ├── master_synthdef_manifest.scd
 *     └── defs/<name>.scd
 *
 * Overridable via `SC3_SYNTHDEF_MANIFEST` or `SC3_SYNTHDEF_DIR`.
 */

import fs from 'fs';
import path from 'path';
import { DEFAULT_STUDIO_MANIFEST } from './voice-mapper.js';

export function getDefaultSynthDefDir() {
  if (process.env.SC3_SYNTHDEF_DIR) return path.resolve(process.env.SC3_SYNTHDEF_DIR);
  if (process.env.SC3_SYNTHDEF_MANIFEST) return path.dirname(path.resolve(process.env.SC3_SYNTHDEF_MANIFEST));
  // Sibling to studio_samples directory!
  const samplesDir = path.dirname(DEFAULT_STUDIO_MANIFEST);
  return path.join(path.dirname(samplesDir), 'studio_synthdefs');
}

export function getSynthDefManifestPath(dir = getDefaultSynthDefDir()) {
  return process.env.SC3_SYNTHDEF_MANIFEST
    ? path.resolve(process.env.SC3_SYNTHDEF_MANIFEST)
    : path.join(dir, 'master_synthdef_manifest.scd');
}

// Known sc3-plugins UGens banned from core-UGen Supernova patches
const BANNED_PLUGIN_UGENS = [
  'JPverb', 'JPverbRaw', 'Greyhole', 'GreyholeRaw', 'NHHall', 'DWGPlucked', 'DWGBowed',
  'MiRings', 'MiPlaits', 'MiClouds', 'MiBraids', 'MiVerb', 'VOSIM', 'SmoothDecimator',
  'CrossoverDistortion', 'AnalogTape', 'AnalogVintageDistortion', 'Rongs', 'Decimator',
  'Disintegrator', 'InsideOut', 'WaveLoss', 'Squiz', 'DFM1', 'VadimFilter', 'MoogVCF',
];

/**
 * Statically lint a SuperCollider SynthDef snippet for 100% core-UGen safety.
 *
 * @param {string} scdCode
 * @param {{ kind?: 'voice' | 'fx' }} [options]
 */
export function lintSynthDefSource(scdCode, options = {}) {
  const kind = options.kind === 'fx' ? 'fx' : 'voice';
  const issues = [];
  const src = String(scdCode || '');
  if (!/SynthDef\s*\(\s*\\[A-Za-z0-9_]+/.test(src)) {
    issues.push('Missing SynthDef(\\name, { ... }).add declaration');
  }
  if (kind === 'fx') {
    if (!/\bIn\.ar\s*\(/.test(src)) {
      issues.push('FX SynthDef must read stereo audio via In.ar(bus, 2)');
    }
    if (!/\b(?:ReplaceOut|Out)\.ar\s*\(/.test(src)) {
      issues.push('FX SynthDef must write stereo audio via ReplaceOut.ar(bus, ...)');
    }
    if (!/\bamtBus\b/.test(src)) {
      issues.push('FX SynthDef must accept amtBus control bus for clean 0..1 dry/wet bypass');
    }
  } else {
    if (!/Out\.ar\s*\(/.test(src)) {
      issues.push('Missing Out.ar(out, ...) audio output');
    }
    if (!/doneAction\s*:\s*2|Done\.freeSelf/.test(src)) {
      issues.push('Missing doneAction: 2 / Done.freeSelf — SynthDef would leak server nodes');
    }
  }
  if (!/Sanitize\.ar\s*\(/.test(src)) {
    issues.push('Wrap output signal in Sanitize.ar(LeakDC.ar(...)) for Supernova safety');
  }
  if (/\.play\s*\b|Server\.default\.boot|s\.boot/.test(src)) {
    issues.push('SynthDef must end with .add; (never .play or s.boot)');
  }
  for (const ugen of BANNED_PLUGIN_UGENS) {
    if (new RegExp(`\\b${ugen}\\b`).test(src)) {
      issues.push(`Banned non-core sc3-plugins UGen detected: ${ugen}`);
    }
  }
  return { ok: issues.length === 0, issues };
}

/**
 * Load `studio_synthdefs/CATALOG.json` if it exists (returns empty catalog otherwise).
 */
export function loadSynthDefCatalog(dir = getDefaultSynthDefDir()) {
  const catalogPath = path.join(dir, 'CATALOG.json');
  try {
    if (fs.existsSync(catalogPath)) {
      const parsed = JSON.parse(fs.readFileSync(catalogPath, 'utf-8'));
      return { dir, manifestPath: getSynthDefManifestPath(dir), defs: parsed.defs || {} };
    }
  } catch {
    // ignore corrupt/missing
  }
  return { dir, manifestPath: getSynthDefManifestPath(dir), defs: {} };
}

/**
 * Promote a verified bespoke SynthDef into the centralized reusable `studio_synthdefs` library
 * and rebuild `master_synthdef_manifest.scd`.
 */
export function promoteSynthDef({ name, scdCode, description = '', tags = [], params = [], prompt = '', dir = getDefaultSynthDefDir() }) {
  const safeName = String(name || '').replace(/^\\/, '').replace(/[^A-Za-z0-9_]/g, '');
  if (!safeName) throw new Error('Invalid SynthDef name');

  const lint = lintSynthDefSource(scdCode);
  if (!lint.ok) {
    throw new Error(`SynthDef failed core-UGen lint: ${lint.issues.join('; ')}`);
  }

  const defsDir = path.join(dir, 'defs');
  fs.mkdirSync(defsDir, { recursive: true });

  const defFile = path.join(defsDir, `${safeName}.scd`);
  fs.writeFileSync(defFile, scdCode.trim() + '\n', 'utf-8');

  const catalog = loadSynthDefCatalog(dir);
  catalog.defs[safeName] = {
    name: safeName,
    file: `defs/${safeName}.scd`,
    description,
    tags: Array.isArray(tags) ? tags : [],
    params: Array.isArray(params) ? params : [],
    prompt,
    promotedAt: new Date().toISOString(),
  };

  fs.writeFileSync(path.join(dir, 'CATALOG.json'), JSON.stringify({
    updatedAt: new Date().toISOString(),
    defs: catalog.defs,
  }, null, 2), 'utf-8');

  // Rebuild canonical master_synthdef_manifest.scd
  const loadLines = Object.values(catalog.defs).map(
    (d) => `\t("${path.join(dir, d.file).replace(/\\/g, '\\\\')}").load;`
  );
  const manifestSrc = `// MEDIOCRE Centralized Reusable Studio SynthDef Manifest (Core SC3 UGens Only)
// Auto-maintained by src/sc3/synthdef-catalog.js
(
~studioSynthDefCatalog = [
${Object.keys(catalog.defs).map((k) => `\t\\${k}`).join(',\n')}
];
~loadStudioSynthDefs = {
${loadLines.join('\n')}
	(">>> [STUDIO SYNTHDEFS] Loaded " ++ ~studioSynthDefCatalog.size ++ " reusable custom SynthDefs.").postln;
};
)
`;
  const manifestPath = getSynthDefManifestPath(dir);
  fs.writeFileSync(manifestPath, manifestSrc, 'utf-8');

  return { entry: catalog.defs[safeName], defFile, manifestPath, catalog };
}
