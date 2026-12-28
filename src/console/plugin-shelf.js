/**
 * MEDIOCRE Studio — the new sounds of one run as plugins.
 * `<run folder>/studio_plugins/<stem>/web/<slug>/`   plugin.wasm, plugin.json, face.json and samples: playable in the browser
 * `<run folder>/studio_plugins/<stem>/`              <Name>.vst3.zip and <Name>.clap: finished, ready to take
 *
 * Run as a job by the Studio server:
 *   node src/console/plugin-shelf.js web|native MANIFEST --def NAME [--def NAME] [--samples-root DIR] [--build-dir DIR] [--install]
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { parseArgs } from 'util';
import { fileURLToPath } from 'url';
import { loadBespokeManifestEntries, prepareExportFromManifestEntry, buildExportsWithCmake } from '../../plugins/build-from-manifest.mjs';

const PLUGINS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'plugins');
const json = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf-8')); } catch { return null; } };
export const shelfOf = (manifestAbs) => path.join(path.dirname(manifestAbs), 'studio_plugins', path.basename(manifestAbs, '.json').replace(/_bespoke_manifest$/, ''));

/** Every new sound in the manifest, whether it can play in the browser yet, and its finished files */
export function readShelf(manifestAbs) {
  const shelf = shelfOf(manifestAbs);
  const web = json(path.join(shelf, 'web', 'index.json')) || {};
  const files = json(path.join(shelf, 'files.json')) || {};
  return loadBespokeManifestEntries(manifestAbs).entries.map(({ kind, entry }) => {
    const w = web[entry.defName];
    return {
      defName: entry.defName, kind, bank: entry.usesSampleBank || null,
      web: w && fs.existsSync(path.join(shelf, 'web', w.slug, 'plugin.wasm')) ? path.join(shelf, 'web', w.slug) : null,
      silent: !!w?.silent,
      files: (files[entry.defName] || []).map((f) => path.join(shelf, f)).filter((f) => fs.existsSync(f)),
    };
  });
}

function note(file, defName, value) {
  fs.writeFileSync(file, JSON.stringify({ ...json(file), [defName]: value }, null, 2));
}

function makeForBrowser({ manifest, manifestAbs, wanted, samplesRoot }) {
  const home = path.join(shelfOf(manifestAbs), 'web');
  fs.mkdirSync(home, { recursive: true });
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'mediocre-web-plugin-'));
  let failed = 0;
  try {
    for (const { kind, entry } of wanted) {
      console.log(`Preparing ${entry.defName} for the browser`);
      try {
        const { slug, exportDir, pluginJson } = prepareExportFromManifestEntry({ manifest, entry, kind, samplesRoot, exportsDir: work });
        const next = path.join(work, 'ready', slug);
        fs.mkdirSync(next, { recursive: true });
        execFileSync('bash', [path.join(PLUGINS, 'wasm', 'build.sh'), exportDir, path.join(next, 'plugin.wasm')], { stdio: 'inherit' });
        for (const f of ['plugin.json', 'face.json']) fs.copyFileSync(path.join(exportDir, f), path.join(next, f));
        for (const s of pluginJson.samples || []) fs.copyFileSync(path.join(exportDir, 'build', s.file), path.join(next, s.file));
        fs.cpSync(next, path.join(home, slug), { recursive: true });
        const silent = Boolean(entry.usesSampleBank) && !pluginJson.samples?.length;
        note(path.join(home, 'index.json'), entry.defName, { slug, silent });
        console.log(silent ? `Ready, but it has no samples: the bank ${entry.usesSampleBank} was not found on this computer` : `Ready: ${entry.defName}`);
      } catch (err) { failed++; console.error(`${entry.defName} could not be made: ${err.message}`); }
    }
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
  return failed;
}

function makeNative({ manifest, manifestAbs, wanted, samplesRoot, buildDir, install }) {
  const shelf = shelfOf(manifestAbs);
  fs.mkdirSync(shelf, { recursive: true });
  const exportsDir = buildDir ? path.join(path.resolve(buildDir), 'exports') : undefined;
  let failed = 0;
  const prepared = [];
  for (const { kind, entry } of wanted) {
    try { prepared.push(prepareExportFromManifestEntry({ manifest, entry, kind, samplesRoot, exportsDir })); }
    catch (err) { failed++; console.error(`${entry.defName} could not be made: ${err.message}`); }
  }
  if (!prepared.length) return failed;
  for (const p of buildExportsWithCmake(prepared, { buildDir, install })) {
    const files = [];
    if (p.vst3Path) {   // a VST3 is a folder, so it travels as one zip
      const zip = `${path.basename(p.vst3Path)}.zip`;
      execFileSync('python3', ['-m', 'zipfile', '-c', path.join(shelf, zip), path.basename(p.vst3Path)], { cwd: path.dirname(p.vst3Path), stdio: 'inherit' });
      files.push(zip);
    }
    if (p.clapPath) { fs.copyFileSync(p.clapPath, path.join(shelf, path.basename(p.clapPath))); files.push(path.basename(p.clapPath)); }
    if (!files.length) { failed++; console.error(`${p.defName}: the build ended without a VST3 or a CLAP`); continue; }
    note(path.join(shelf, 'files.json'), p.defName, files);
    console.log(`Ready: ${files.join(', ')}`);
  }
  return failed;
}

if (path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)) {
  const { values: o, positionals: [what, file] } = parseArgs({ allowPositionals: true, options: { def: { type: 'string', multiple: true }, 'samples-root': { type: 'string' }, 'build-dir': { type: 'string' }, install: { type: 'boolean' } } });
  if (!['web', 'native'].includes(what) || !file || !o.def?.length) { console.error('usage: plugin-shelf.js web|native MANIFEST --def NAME [--samples-root DIR] [--build-dir DIR] [--install]'); process.exit(1); }
  const manifestAbs = path.resolve(file);
  const { manifest, entries } = loadBespokeManifestEntries(manifestAbs);
  const wanted = entries.filter((x) => o.def.includes(x.entry.defName));
  if (wanted.length !== new Set(o.def).size) { console.error(`Not in this run: ${o.def.filter((d) => !wanted.some((x) => x.entry.defName === d)).join(', ')}`); process.exit(1); }
  const job = { manifest, manifestAbs, wanted, samplesRoot: o['samples-root'] || '', buildDir: o['build-dir'] || process.env.MEDIOCRE_PLUGIN_BUILD_DIR || '', install: Boolean(o.install) };
  process.exit((what === 'web' ? makeForBrowser(job) : makeNative(job)) ? 1 : 0);
}
