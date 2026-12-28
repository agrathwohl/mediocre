#!/usr/bin/env node
/**
 * Build playable native C++ VST3, CLAP, and Standalone plugins directly from a
 * MEDIOCRE `<stem>_bespoke_manifest.json` (produced by `mediocre sc3` / `generate --sc3`).
 *
 * Zero SuperCollider runtime inside the built plugins: every bespoke core-UGen SynthDef
 * is compiled to `.scsyndef`, lowered to lock-free C++20 via `plugins/compiler/compile.py`
 * + `bind.py`, paired with a reactive Ghostty GLSL + ASCII `face.json`, and linked with JUCE 9.
 *
 * Usage:
 *   node plugins/build-from-manifest.mjs --manifest <path> --list
 *   node plugins/build-from-manifest.mjs --manifest <path> --def <defName> [--install] [--build-dir <dir>]
 *   node plugins/build-from-manifest.mjs --manifest <path> --all [--install]
 */

import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { execFileSync, spawnSync } from 'child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGINS_DIR = __dirname;
const DEFAULT_BUILD_DIR = path.join(PLUGINS_DIR, 'build-bespoke');

function parseArgs(argv) {
  const out = { list: false, all: false, install: false, defs: [], noBuild: false, manifest: '', movement: '', buildDir: '', exportsDir: '', samplesRoot: '' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--manifest' || a === '-m') out.manifest = argv[++i] || '';
    else if (a === '--def' || a === '-d') out.defs.push(argv[++i] || '');
    else if (a === '--list' || a === '-l') out.list = true;
    else if (a === '--all') out.all = true;
    else if (a === '--install') out.install = true;
    else if (a === '--no-build') out.noBuild = true;
    else if (a === '--movement') out.movement = argv[++i] || '';
    else if (a === '--build-dir') out.buildDir = argv[++i] || '';
    else if (a === '--exports-dir') out.exportsDir = argv[++i] || '';
    else if (a === '--samples-root') out.samplesRoot = argv[++i] || '';
    else if (a === '--help' || a === '-h') out.help = true;
  }
  return out;
}

function slugify(s) {
  return String(s || '')
    .replace(/^mc(?:Custom|Fx)_?/i, '')
    .replace(/([a-z\d])([A-Z])/g, '$1-$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'bespoke-plugin';
}

function humanTitle(defName) {
  const base = String(defName || '').replace(/^mc(?:Custom|Fx)_?/i, '');
  return base
    .replace(/([a-z\d])([A-Z])/g, '$1 $2')
    .replace(/_/g, ' ')
    .replace(/\s+/g, ' ')
    .trim() || defName;
}

function shortKnobLabel(desc, fallback) {
  const clean = String(desc || '')
    .replace(/\(.*?\)/g, '')
    .replace(/\b(controls?|modulates?|amount of|depth of|intensity of|sweeps?|from|to|0\.\.1)\b/gi, '')
    .replace(/[:;,/]+.*$/, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return fallback;
  const words = clean.split(' ').filter((w) => w.length > 0).slice(0, 3);
  const label = words.join(' ').slice(0, 20).trim();
  return label ? label[0].toUpperCase() + label.slice(1) : fallback;
}

function uniquePluginCode(slug) {
  const hash = crypto.createHash('sha256').update(slug).digest();
  const alpha = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let code = alpha[hash[0] % 26]; // First char uppercase letter (AU/VST3 friendly)
  for (let i = 1; i < 4; i++) code += alpha[hash[i] % alpha.length];
  return code;
}

/**
 * Find a working executable on PATH or (on NixOS) inside `/nix/store`.
 */
function findTool(name, nixPattern) {
  const probe = spawnSync('which', [name], { encoding: 'utf8' });
  if (probe.status === 0 && probe.stdout.trim()) return probe.stdout.trim();
  if (nixPattern && fs.existsSync('/nix/store')) {
    try {
      const dirs = fs.readdirSync('/nix/store').filter((d) => nixPattern.test(d)).sort().reverse();
      for (const d of dirs) {
        const cand = path.join('/nix/store', d, 'bin', name);
        if (fs.existsSync(cand)) return cand;
      }
    } catch { /* ignore */ }
  }
  return null;
}

/**
 * Locate studio_samples/CATALOG.json & master_studio_manifest.scd for hybrid sample+DSP voices.
 */
function resolveSampleZones(bankName, samplesRootHint = '') {
  if (!bankName) return [];
  const candidates = [
    samplesRootHint && path.join(samplesRootHint, 'master_studio_manifest.scd'),
    process.env.SC3_SAMPLE_MANIFEST,
    path.resolve(PLUGINS_DIR, '..', 'studio_samples', 'master_studio_manifest.scd'),
    path.resolve(PLUGINS_DIR, '..', '..', 'mediocre-unfucked-cc', 'studio_samples', 'master_studio_manifest.scd'),
  ].filter(Boolean);

  for (const manifestFile of candidates) {
    if (!fs.existsSync(manifestFile)) continue;
    const text = fs.readFileSync(manifestFile, 'utf8');
    // Extract `~studioSampleManifest[\bankName] = [ ... ];`
    const re = new RegExp(`\\\\${bankName}\\s*\\]\\s*=\\s*\\[([\\s\\S]*?)\\];`);
    const m = text.match(re);
    if (!m) continue;
    const zones = [];
    const entryRe = /\(\s*path\s*:\s*"([^"]+)"[^)]*?rootMidi\s*:\s*([0-9.]+)[^)]*?gain\s*:\s*([0-9.]+)/g;
    let em;
    while ((em = entryRe.exec(m[1])) !== null) {
      if (fs.existsSync(em[1])) {
        zones.push({ srcPath: em[1], root: parseFloat(em[2]), gain: parseFloat(em[3]) });
      }
    }
    if (zones.length === 0) continue;
    // Deduplicate by rounded rootMidi and pick up to 6 evenly spaced zones so binary data stays compact (<15 MB)
    const byRoot = new Map();
    for (const z of zones) {
      const k = Math.round(z.root);
      if (!byRoot.has(k)) byRoot.set(k, z);
    }
    const uniq = [...byRoot.values()].sort((a, b) => a.root - b.root);
    if (uniq.length <= 6) return uniq;
    const picked = [];
    for (let i = 0; i < 6; i++) {
      picked.push(uniq[Math.round((i * (uniq.length - 1)) / 5)]);
    }
    return picked;
  }
  return [];
}

/**
 * Compile a single SC3 SynthDef source snippet into `<outDir>/<defName>.scsyndef` via headless `sclang`.
 */
function compileScdToScsyndef(scdCode, defName, outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const tmpScript = path.join(os.tmpdir(), `mc_plug_${defName}_${process.pid}_${Date.now()}.scd`);
  const dirEsc = outDir.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const patched = String(scdCode || '').trim().replace(/\}\s*\)\s*\.add\s*;?\s*$/, `}).writeDefFile("${dirEsc}");`);
  const script = `(\ntry {\n${patched}\n"WRITE_DEF_OK".postln;\n} { |err| ("WRITE_DEF_ERR: " ++ err.errorString).postln; 1.exit; };\n0.exit;\n)\n`;
  fs.writeFileSync(tmpScript, script, 'utf8');
  try {
    const res = spawnSync('sclang', [tmpScript], {
      input: '',
      encoding: 'utf8',
      timeout: 15000,
      env: { ...process.env, XDG_CONFIG_HOME: '/tmp/sc_no_startup', QT_QPA_PLATFORM: 'offscreen' },
    });
    const out = `${res.stdout || ''}\n${res.stderr || ''}`;
    const defFile = path.join(outDir, `${defName}.scsyndef`);
    if (!out.includes('WRITE_DEF_OK') || !fs.existsSync(defFile)) {
      throw new Error(`sclang failed compiling ${defName}: ${out.slice(-400)}`);
    }
    return defFile;
  } finally {
    try { fs.unlinkSync(tmpScript); } catch { /* ignore */ }
  }
}

/**
 * Adapt a MEDIOCRE in-place insert FX SynthDef (`ReplaceOut.ar(bus, sig)`) to the JUCE plugin
 * bus layout (`In.ar(bus, 2)` reading DAW input on bus 16, `Out.ar(0, sig)` writing plugin output).
 */
export function adaptFxCodeForPlugin(scdCode) {
  return String(scdCode || '').replace(/\bReplaceOut\.ar\s*\(\s*bus\s*,/g, 'Out.ar(0,');
}

/**
 * Build a custom GPU Ghostty GLSL + ASCII faceplate (`face.json`) tailored to this bespoke synth/FX.
 */
export function buildBespokeFace({ title, fromWork, defName, kind, tags = [], quotes = [] }) {
  const isFx = kind === 'fx';
  const shaderCalm = `void mainImage(out vec4 fragColor, in vec2 fragCoord){
  vec2 uv = fragCoord / iResolution.xy;
  vec2 p = uv * 2.0 - 1.0;
  p.x *= iResolution.x / max(iResolution.y, 1.0);
  float r = length(p);
  float a = atan(p.y, p.x);
  float wave = sin(r * 10.0 - iTime * 1.4 + sin(a * 3.0) * (0.4 + iMorph * 1.8));
  float grid = smoothstep(0.95, 1.0, abs(sin(p.x * 14.0))) * 0.14 + smoothstep(0.95, 1.0, abs(sin(p.y * 14.0))) * 0.14;
  vec3 c0 = iBackgroundColor * (0.85 + 0.35 * (1.0 - r));
  vec3 c1 = mix(vec3(${isFx ? '0.95, 0.36, 0.14' : '0.16, 0.78, 0.96'}), vec3(${isFx ? '1.0, 0.84, 0.25' : '0.92, 0.24, 0.56'}), iMorph);
  vec3 bg = c0 + c1 * (0.14 + 0.22 * iRms + 0.16 * iOnset) * (0.5 + 0.5 * wave) * exp(-r * 0.65) + c1 * grid * (0.3 + iMorph * 0.7);
  vec4 term = texture(iChannel0, uv);
  float m = clamp(length(term.rgb - iBackgroundColor) * 2.4, 0.0, 1.0);
  fragColor = vec4(mix(bg, term.rgb, m), 1.0);
}`;
  const shaderPeak = `void mainImage(out vec4 fragColor, in vec2 fragCoord){
  vec2 uv = fragCoord / iResolution.xy;
  vec2 p = uv * 2.0 - 1.0;
  p.x *= iResolution.x / max(iResolution.y, 1.0);
  float r = length(p);
  float ang = atan(p.y, p.x);
  float rings = sin(r * 18.0 - iTime * 3.2 - iOnset * 4.0) * cos(ang * 4.0 + iTime * 0.9);
  vec3 hot = mix(vec3(${isFx ? '1.0, 0.22, 0.28' : '0.52, 0.22, 1.0'}), vec3(1.0, 0.90, 0.45), clamp(iRms * 1.6 + iOnset * 0.6, 0.0, 1.0));
  vec3 bg = iBackgroundColor * 0.65 + hot * (0.20 + 0.35 * iRms + 0.28 * iOnset) * smoothstep(-0.3, 0.9, rings) * exp(-r * 0.45);
  vec4 term = texture(iChannel0, uv);
  float m = clamp(length(term.rgb - iBackgroundColor) * 2.4, 0.0, 1.0);
  fragColor = vec4(mix(bg, term.rgb, m), 1.0);
}`;

  const tagLine = (tags.slice(0, 4).join(' · ') || (isFx ? 'BESPOKE FX' : 'BESPOKE SYNTH')).toUpperCase().slice(0, 34);
  const nameLine = title.toUpperCase().slice(0, 34);
  const pad = (s) => {
    const w = 36;
    const rem = Math.max(0, w - s.length);
    const l = Math.floor(rem / 2);
    return '│' + ' '.repeat(l) + s + ' '.repeat(rem - l) + '│';
  };
  const emblem = [
    '╔════════════════════════════════════╗',
    pad(isFx ? '◈  MEDIOCRE BESPOKE FX  ◈' : '✦  MEDIOCRE BESPOKE SYNTH  ✦'),
    '╟────────────────────────────────────╢',
    pad(nameLine),
    pad(tagLine),
    '╚════════════════════════════════════╝',
  ];
  const halo = isFx
    ? [
        '      ▄▄▄▄▄▄▄▄▄▄▄▄▄▄      ',
        '   ▄▀▀              ▀▀▄   ',
        '  █   ◄──  DSP  ──►    █  ',
        '   ▀▄▄              ▄▄▀   ',
        '      ▀▀▀▀▀▀▀▀▀▀▀▀▀▀      ',
      ]
    : [
        '         ╱╲   ╱╲          ',
        '       ╱╱  ╲ ╱  ╲╲        ',
        '      ◄══  UGEN  ══►      ',
        '       ╲╲  ╱ ╲  ╱╱        ',
        '         ╲╱   ╲╱          ',
      ];
  const label0 = quotes[0] ? quotes[0].slice(0, 72) : `${title} — clean state`;
  const label1 = quotes[1] || quotes[0] ? (quotes[1] || quotes[0]).slice(0, 72) : `${title} — full morph`;

  return {
    work: fromWork || 'MEDIOCRE Bespoke Foundry',
    movement: defName,
    source: 'bespoke_manifest',
    scenes: [
      {
        morph: 0,
        label: label0,
        background: 'foundry_calm',
        text: null,
        bg: isFx ? '#120a09' : '#080e16',
        fg: isFx ? '#f7d6b5' : '#cbe8ff',
        cursor: isFx ? '#ff6a2b' : '#38bdf8',
        palette: { '10': isFx ? '#ff6a2b' : '#38bdf8', '11': '#ffd166', '12': '#ff2e63' },
      },
      {
        morph: 1,
        label: label1,
        background: 'foundry_peak',
        text: null,
        bg: isFx ? '#1f0b0e' : '#14091f',
        fg: '#fff3d6',
        cursor: '#ffd166',
        palette: { '10': '#ffd166', '11': isFx ? '#ff2e63' : '#a855f7', '12': '#00f0ff' },
      },
    ],
    shaders: { foundry_calm: shaderCalm, foundry_peak: shaderPeak },
    art: [
      { name: 'Frame', shape: emblem, color: isFx ? '#ffd166' : '#7dd3fc', motion: 'breathe', morph: [0, 1] },
      { name: 'Core', shape: halo, color: isFx ? '#ff5a2b' : '#e879f9', motion: isFx ? 'strike' : 'drift', morph: [0.15, 1] },
    ],
  };
}

/**
 * Prepare one export directory in `<exportsDir>/<slug>/` from a manifest entry
 * (compiles `.scsyndef`, dry-checks with `compile.py`, writes `plugin.json`, `face.json`, `synths.scd`).
 */
export function prepareExportFromManifestEntry({ manifest, entry, kind, samplesRoot = '', exportsDir = path.join(DEFAULT_BUILD_DIR, 'exports') }) {
  const defName = entry.defName;
  const slug = slugify(defName);
  const title = humanTitle(defName);
  const exportDir = path.join(exportsDir, slug);
  const buildDir = path.join(exportDir, 'build');
  fs.mkdirSync(buildDir, { recursive: true });

  const isFx = kind === 'fx';
  const rawScd = isFx ? entry.scdCode : entry.scdCode;
  const compileScd = isFx ? adaptFxCodeForPlugin(rawScd) : rawScd;
  fs.writeFileSync(path.join(exportDir, 'synths.scd'), compileScd.trim() + '\n', 'utf8');

  // 1. Compile `.scsyndef` via headless sclang
  const scsyndefPath = compileScdToScsyndef(compileScd, defName, buildDir);

  // 2. Verify Claude's plain-C++ compiler (`compile.py`) supports every UGen in this SynthDef BEFORE running CMake!
  const pyCheck = spawnSync(
    'python3',
    [
      '-c',
      'import sys; sys.path.insert(0, sys.argv[1]); import compile; compile.compile_def(sys.argv[2])',
      path.join(PLUGINS_DIR, 'compiler'),
      scsyndefPath,
    ],
    { encoding: 'utf8', timeout: 15000 }
  );
  if (pyCheck.status !== 0) {
    throw new Error(`compile.py rejected ${defName}: ${(pyCheck.stderr || pyCheck.stdout || '').trim()}`);
  }

  // 3. Build plugin.json matching `plugins/FORMATS.md` + `compiler/bind.py`
  const fromStr = `${manifest.title || manifest.stem}`;
  const code = uniquePluginCode(slug);
  let pluginJson;

  if (isFx) {
    const quotes = Array.isArray(entry.scoreQuotes) ? entry.scoreQuotes : [];
    const diffStr = entry.proof?.diffDb != null ? ` (NRT verified Δ=${entry.proof.diffDb} dB)` : '';
    pluginJson = {
      name: title,
      code,
      from: fromStr,
      kind: 'fx',
      fx: [defName],
      wrap: false,
      tail: 6,
      amp: 1,
      set: {
        [defName]: {
          bus: 16,
          sidechainBus: 16,
          amtBus: 'amtBus',
          paramABus: 'paramABus',
          paramBBus: 'paramBBus',
        },
      },
      knobs: [
        { id: 'mix', name: 'Mix', arg: 'amtBus', min: 0, max: 1, def: 0.85 },
        {
          id: 'param_a',
          name: shortKnobLabel(entry.paramADesc, 'Param A'),
          arg: 'paramABus',
          min: 0,
          max: 1,
          def: typeof entry.defaultParamA === 'number' ? entry.defaultParamA : 0.65,
        },
        {
          id: 'param_b',
          name: shortKnobLabel(entry.paramBDesc, 'Param B'),
          arg: 'paramBBus',
          min: 0,
          max: 1,
          def: typeof entry.defaultParamB === 'number' ? entry.defaultParamB : 0.55,
        },
      ],
      morph: { knob: 'mix' },
      tagline: `${entry.description || title}${diffStr}`.slice(0, 180),
      why: quotes.length ? `Score directives: ${quotes.map((q) => `"${q}"`).join(' / ')}` : (entry.description || ''),
    };
  } else {
    const samples = [];
    if (entry.usesSampleBank) {
      const zones = resolveSampleZones(entry.usesSampleBank, samplesRoot);
      for (const z of zones) {
        const destName = `${entry.usesSampleBank}_${Math.round(z.root)}.wav`;
        const destPath = path.join(buildDir, destName);
        if (!fs.existsSync(destPath)) {
          // Ensure clean 16-bit 48kHz WAV copy so JUCE BinaryData stays compact & fast to load
          const ff = spawnSync('ffmpeg', ['-y', '-v', 'error', '-i', z.srcPath, '-ar', '48000', '-sample_fmt', 's16', destPath], {
            encoding: 'utf8',
          });
          if (ff.status !== 0 || !fs.existsSync(destPath)) {
            fs.copyFileSync(z.srcPath, destPath);
          }
        }
        samples.push({ file: destName, root: z.root, gain: z.gain });
      }
    }
    const peakStr = entry.proof?.peakDb != null ? ` (NRT peak=${entry.proof.peakDb} dBFS)` : '';
    // Voices whose pitch/timbre drift ramps linearly across `dur`/`sustain` (e.g. melting tape cello)
    // or one-shot non-looping sample voices sound much better with a playable 8s nominal sustain window.
    const usesDurRamp = /\bX?Line\.(?:kr|ar)\s*\([^)]*(?:dur|sustain)/i.test(rawScd) || (Boolean(entry.usesSampleBank) && /loop\s*:\s*0/.test(rawScd));
    pluginJson = {
      name: title,
      code,
      from: fromStr,
      kind: 'synth',
      voice: defName,
      wrap: true,
      voices: 12,
      hold: usesDurRamp ? 8 : 300,
      tail: 6,
      amp: 0.78,
      set: {
        [defName]: {
          macroA: 'macroA',
          macroB: 'macroB',
          cutBus: 'cutBus',
          resBus: 'resBus',
        },
      },
      knobs: [
        {
          id: 'macro_a',
          name: shortKnobLabel(entry.macroADesc, 'Macro A'),
          arg: 'macroA',
          min: 0,
          max: 1,
          def: typeof entry.defaultMacroA === 'number' ? entry.defaultMacroA : 0.35,
        },
        {
          id: 'macro_b',
          name: shortKnobLabel(entry.macroBDesc, 'Macro B'),
          arg: 'macroB',
          min: 0,
          max: 1,
          def: typeof entry.defaultMacroB === 'number' ? entry.defaultMacroB : 0.30,
        },
        { id: 'cutoff', name: 'Cutoff', arg: 'cutBus', min: 0.05, max: 1, def: 0.72 },
        { id: 'res', name: 'Resonance', arg: 'resBus', min: 0, max: 1, def: 0.35 },
      ],
      ...(samples.length ? { samples } : {}),
      morph: { knob: 'macro_a' },
      tagline: `${entry.description || title}${peakStr}`.slice(0, 180),
      why: entry.description || `Bespoke voice from ${fromStr}`,
    };
  }

  fs.writeFileSync(path.join(exportDir, 'plugin.json'), JSON.stringify(pluginJson, null, 2) + '\n', 'utf8');

  const faceJson = buildBespokeFace({
    title,
    fromWork: fromStr,
    defName,
    kind,
    tags: entry.tags || [],
    quotes: entry.scoreQuotes || [],
  });
  fs.writeFileSync(path.join(exportDir, 'face.json'), JSON.stringify(faceJson, null, 2) + '\n', 'utf8');

  return { slug, targetName: slug.replace(/-/g, '_'), title, defName, kind, exportDir, pluginJson };
}

/**
 * Shell-quote a single argument for `nix-shell --run`.
 */
function shQuote(arg) {
  return `'${String(arg).replace(/'/g, `'\\''`)}'`;
}

/**
 * Determine whether Linux JUCE dev headers are already visible to `pkg-config`,
 * or if we should run inside `nix-shell` on NixOS.
 */
function needsNixShellForJuce() {
  if (process.platform !== 'linux') return false;
  const pc = spawnSync('pkg-config', ['--exists', 'freetype2', 'alsa', 'fontconfig', 'gl'], { encoding: 'utf8' });
  if (pc.status === 0) return false;
  const nix = spawnSync('which', ['nix-shell'], { encoding: 'utf8' });
  return nix.status === 0 && Boolean(nix.stdout.trim());
}

/**
 * Compile one or more prepared export folders into native VST3 + CLAP + Standalone binaries
 * using CMake + Ninja + JUCE 9 (reusing local `plugins/build/_deps` if present).
 */
export function buildExportsWithCmake(preparedList, { buildDir = '', exportsDir = '', install = false } = {}) {
  const outBuild = path.resolve(buildDir || DEFAULT_BUILD_DIR);
  const outExports = path.resolve(exportsDir || path.join(outBuild, 'exports'));
  const cachedJuce = path.join(PLUGINS_DIR, 'build', '_deps', 'juce-src');
  const cachedClap = path.join(PLUGINS_DIR, 'build', '_deps', 'clap_juce-src');
  const useNix = needsNixShellForJuce();

  const exportsArg = preparedList.map((p) => p.slug).join(';');
  const jobs = Math.max(2, Math.min(os.cpus().length, 10));

  if (useNix) {
    const cfgArgs = [
      'cmake',
      '-S', PLUGINS_DIR,
      '-B', outBuild,
      '-G', 'Ninja',
      '-DCMAKE_BUILD_TYPE=Release',
      '-DLTO=OFF',
      `-DEXPORTS_DIR=${outExports}`,
      `-DEXPORTS=${exportsArg}`,
    ];
    if (fs.existsSync(cachedJuce)) cfgArgs.push(`-DJUCE_PATH=${cachedJuce}`);
    if (fs.existsSync(cachedClap)) cfgArgs.push(`-DCLAP_JUCE_PATH=${cachedClap}`);

    const buildArgs = ['cmake', '--build', outBuild, '-j', String(jobs)];
    const nixPkgs = [
      'cmake', 'ninja', 'gcc', 'pkg-config', 'python3', 'expat',
      'freetype', 'fontconfig', 'alsa-lib', 'libGL',
      'libx11', 'libxrandr', 'libxinerama', 'libxi', 'libxfixes',
      'libxcursor', 'libxext', 'libxcomposite', 'libxrender',
    ];
    const runCmd = `${cfgArgs.map(shQuote).join(' ')} && ${buildArgs.map(shQuote).join(' ')}`;
    console.log(`\n🔨 Configuring & building via nix-shell (${preparedList.length} plugin(s): ${preparedList.map((p) => p.slug).join(', ')}, -j${jobs})...`);
    execFileSync('nix-shell', ['-p', ...nixPkgs, '--run', runCmd], { stdio: 'inherit', env: process.env });
  } else {
    const cmakeBin = findTool('cmake', /cmake/);
    const ninjaBin = findTool('ninja', /ninja/);
    const cxxBin = findTool('g++', /gcc-wrapper-14|gcc-wrapper-13|gcc-wrapper/);
    const ccBin = cxxBin ? path.join(path.dirname(cxxBin), 'gcc') : findTool('gcc', /gcc-wrapper-14|gcc-wrapper-13|gcc-wrapper/);
    if (!cmakeBin) throw new Error('cmake not found on PATH');
    if (!cxxBin) throw new Error('g++ not found on PATH');

    const cfgArgs = [
      '-S', PLUGINS_DIR,
      '-B', outBuild,
      ...(ninjaBin ? ['-G', 'Ninja', `-DCMAKE_MAKE_PROGRAM=${ninjaBin}`] : []),
      '-DCMAKE_BUILD_TYPE=Release',
      `-DCMAKE_C_COMPILER=${ccBin}`,
      `-DCMAKE_CXX_COMPILER=${cxxBin}`,
      '-DLTO=OFF',
      `-DEXPORTS_DIR=${outExports}`,
      `-DEXPORTS=${exportsArg}`,
    ];
    if (fs.existsSync(cachedJuce)) cfgArgs.push(`-DJUCE_PATH=${cachedJuce}`);
    if (fs.existsSync(cachedClap)) cfgArgs.push(`-DCLAP_JUCE_PATH=${cachedClap}`);

    const env = { ...process.env };
    const extraPaths = [path.dirname(cxxBin), ninjaBin && path.dirname(ninjaBin), path.dirname(cmakeBin)].filter(Boolean);
    env.PATH = [...new Set([...extraPaths, ...(env.PATH || '').split(':')])].join(':');

    console.log(`\n🔨 Configuring CMake (${preparedList.length} plugin(s): ${preparedList.map((p) => p.slug).join(', ')})...`);
    execFileSync(cmakeBin, cfgArgs, { stdio: 'inherit', env });

    console.log(`\n⚙️  Building native C++20 VST3 + CLAP + Standalone (-j${jobs})...`);
    execFileSync(cmakeBin, ['--build', outBuild, '-j', String(jobs)], { stdio: 'inherit', env });
  }

  const installed = [];
  const vst3Root = path.join(os.homedir(), '.vst3');
  const clapRoot = path.join(os.homedir(), '.clap');
  if (install) {
    fs.mkdirSync(vst3Root, { recursive: true });
    fs.mkdirSync(clapRoot, { recursive: true });
  }

  for (const p of preparedList) {
    const artDir = path.join(outBuild, `${p.targetName}_artefacts`, 'Release');
    const vst3Dir = path.join(artDir, 'VST3');
    const clapDir = path.join(artDir, 'CLAP');
    const standaloneDir = path.join(artDir, 'Standalone');
    const vst3Bundle = fs.existsSync(vst3Dir) ? fs.readdirSync(vst3Dir).find((f) => f.endsWith('.vst3')) : null;
    const clapFile = fs.existsSync(clapDir) ? fs.readdirSync(clapDir).find((f) => f.endsWith('.clap')) : null;
    const standaloneFile = fs.existsSync(standaloneDir) ? fs.readdirSync(standaloneDir)[0] : null;

    const item = {
      ...p,
      vst3Path: vst3Bundle ? path.join(vst3Dir, vst3Bundle) : null,
      clapPath: clapFile ? path.join(clapDir, clapFile) : null,
      standalonePath: standaloneFile ? path.join(standaloneDir, standaloneFile) : null,
      installedVst3: null,
      installedClap: null,
    };

    if (install) {
      if (item.vst3Path) {
        const dst = path.join(vst3Root, vst3Bundle);
        fs.rmSync(dst, { recursive: true, force: true });
        fs.cpSync(item.vst3Path, dst, { recursive: true });
        item.installedVst3 = dst;
      }
      if (item.clapPath) {
        const dst = path.join(clapRoot, clapFile);
        fs.copyFileSync(item.clapPath, dst);
        item.installedClap = dst;
      }
    }
    installed.push(item);
  }
  return installed;
}

/**
 * Collect normalized voice + FX entries from a `<stem>_bespoke_manifest.json`.
 */
export function loadBespokeManifestEntries(manifestPath) {
  const abs = path.resolve(manifestPath);
  const manifest = JSON.parse(fs.readFileSync(abs, 'utf8'));
  const fxCodeMap = new Map((manifest.customFxDefs || []).map((d) => [d.defName, d]));
  const voices = (manifest.customVoiceDefs || []).map((v) => ({ kind: 'synth', entry: v }));
  const fx = (manifest.customFxChains || [])
    .map((c) => {
      const def = fxCodeMap.get(c.defName);
      if (!def?.scdCode) return null;
      return { kind: 'fx', entry: { ...c, scdCode: def.scdCode, description: c.description || def.description, tags: c.tags || def.tags } };
    })
    .filter(Boolean);
  return { manifest, entries: [...voices, ...fx] };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || !opts.manifest) {
    console.log(`Usage:
  node plugins/build-from-manifest.mjs --manifest <stem>_bespoke_manifest.json --list
  node plugins/build-from-manifest.mjs --manifest <stem>_bespoke_manifest.json --def <defName> [--def <defName2>] [--install]
  node plugins/build-from-manifest.mjs --manifest <stem>_bespoke_manifest.json --all [--install]`);
    process.exit(opts.help ? 0 : 1);
  }

  const { manifest, entries } = loadBespokeManifestEntries(opts.manifest);
  if (opts.list || (!opts.all && opts.defs.length === 0)) {
    console.log(`\n🎛️  Bespoke Plugin Candidates in "${manifest.title || manifest.stem}" (${entries.length} total):\n`);
    for (const { kind, entry } of entries) {
      const proof =
        kind === 'fx'
          ? entry.proof?.diffDb != null
            ? `NRT Δ=${entry.proof.diffDb} dB`
            : 'verified'
          : entry.proof?.peakDb != null
            ? `NRT peak=${entry.proof.peakDb} dBFS`
            : 'verified';
      const extra = kind === 'synth' && entry.usesSampleBank ? ` [hybrid:${entry.usesSampleBank}]` : kind === 'fx' && entry.sidechainVi != null ? ` [sc:vi=${entry.sidechainVi}]` : '';
      console.log(`  [${kind.toUpperCase().padEnd(5)}] ${entry.defName}${extra} (${proof})`);
      console.log(`          ${entry.description || ''}`);
    }
    console.log(`\nBuild one & install into REAPER:\n  node plugins/build-from-manifest.mjs --manifest "${path.resolve(opts.manifest)}" --def <defName> --install\n`);
    return;
  }

  const wanted = opts.all
    ? entries
    : entries.filter((x) => opts.defs.some((d) => x.entry.defName.toLowerCase() === d.toLowerCase() || slugify(x.entry.defName) === d.toLowerCase()));

  if (wanted.length === 0) {
    console.error(`No matching SynthDef(s) found for: ${opts.defs.join(', ')}`);
    process.exit(1);
  }

  const outBuild = path.resolve(opts.buildDir || DEFAULT_BUILD_DIR);
  const outExports = path.resolve(opts.exportsDir || path.join(outBuild, 'exports'));
  const prepared = [];
  const skipped = [];
  for (const { kind, entry } of wanted) {
    try {
      const prep = prepareExportFromManifestEntry({ manifest, entry, kind, samplesRoot: opts.samplesRoot, exportsDir: outExports });
      prepared.push(prep);
      console.log(`  ✅ Prepared ${prep.slug} (${prep.kind}) → ${prep.exportDir}`);
    } catch (err) {
      skipped.push({ defName: entry.defName, error: err.message });
      console.warn(`  ⚠️ Skipped ${entry.defName}: ${err.message}`);
    }
  }

  if (prepared.length === 0) {
    console.error('No plugins survived C++ compiler compatibility check.');
    process.exit(1);
  }
  if (opts.noBuild) return;

  const built = buildExportsWithCmake(prepared, { buildDir: outBuild, exportsDir: outExports, install: opts.install });
  console.log('\n🎉 BUILT PLUGINS:');
  for (const b of built) {
    console.log(`  • ${b.title} (${b.kind.toUpperCase()})`);
    if (b.vst3Path) console.log(`      VST3:       ${b.installedVst3 || b.vst3Path}`);
    if (b.clapPath) console.log(`      CLAP:       ${b.installedClap || b.clapPath}`);
    if (b.standalonePath) console.log(`      Standalone: ${b.standalonePath}`);
  }
  if (skipped.length > 0) {
    console.log(`\n⚠️  Skipped ${skipped.length} unsupported SynthDef(s): ${skipped.map((s) => `${s.defName} (${s.error})`).join('; ')}`);
  }
}

if (path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)) {
  main();
}
