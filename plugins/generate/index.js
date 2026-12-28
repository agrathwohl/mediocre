#!/usr/bin/env node
/** Makes one plugin folder from a sound of a finished work: compiled SynthDefs, plugin.json, names.json and face.json. */
import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import chalk from 'chalk';
import { program } from 'commander';
import { setAntigravity, setClaudeCode } from '../../src/utils/llm-client.js';
import { draftPlugin, fillPlugin, readSynthDef, words } from './knobs.js';
import { scoreLines, scoreVoice, synthSource } from './score.js';
import { buildFace, plainFace } from './face.js';
import { askForProduct } from './product.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (file) => fs.readFileSync(file, 'utf8');
const readJson = (file) => (fs.existsSync(file) ? JSON.parse(read(file)) : null);
const writeJson = (file, data) => { fs.writeFileSync(file, JSON.stringify(data, null, 1) + '\n'); console.log(chalk.green(`✅ ${file}`)); };

function run(command, args, options = {}) {
  const { status, error } = spawnSync(command, args, { stdio: 'inherit', ...options });
  if (error || status !== 0) throw new Error(`${command} failed: ${error?.message ?? `exit ${status}`}`);
}

function compileSynths(patch, folder, names) {
  const source = path.join(folder, 'synths.scd');
  if (path.resolve(patch) !== path.resolve(source)) run('python3', [path.join(here, 'extract.py'), patch, path.join(folder, 'build'), ...names]);
  run('sclang', [source], { timeout: 180000, env: { ...process.env, QTWEBENGINE_DISABLE_SANDBOX: '1', QT_QPA_PLATFORM: 'offscreen' } });
}

function options() {
  const o = program
    .option('--claude-code', 'send the model call through `claude -p`')
    .option('--agy', 'send the model call through `agy`')
    .option('--scd <file>', 'patch that holds the SynthDef')
    .option('--synth <name>', 'SynthDef to turn into a plugin')
    .option('--fx <names>', 'SynthDefs run on the whole sound, in order, separated by commas')
    .option('--scsyndef <file>', 'use a SynthDef that is already compiled')
    .option('--score <abc>', 'score the sound was written for')
    .option('--bible <md>', 'bible of the work')
    .option('--movement <json>', "the movement's published stage file")
    .requiredOption('-o, --output <folder>', 'folder of the plugin')
    .parse().opts();
  const work = [o.score, o.bible, o.movement].filter(Boolean).length;
  if (!o.scsyndef && !(o.scd && o.synth)) program.error('Give --scd and --synth, or --scsyndef.');
  if (work && (work < 3 || !o.scd || !o.synth)) program.error('--score, --bible and --movement go together, with --scd and --synth.');
  if (work && Boolean(o.claudeCode) === Boolean(o.agy)) program.error('Give either --claude-code or --agy: the model is never called through a paid API.');
  return o;
}

async function main() {
  const o = options();
  if (o.claudeCode) setClaudeCode();
  if (o.agy) setAntigravity();
  const build = path.join(o.output, 'build');
  fs.mkdirSync(build, { recursive: true });

  let names = [o.synth, ...(o.fx?.split(',') ?? [])];
  if (o.scsyndef) {
    names = [readSynthDef(fs.readFileSync(o.scsyndef)).name];
    fs.copyFileSync(o.scsyndef, path.join(build, `${names[0]}.scsyndef`));
  } else if (!fs.readdirSync(build).some((f) => f.endsWith('.scsyndef'))) compileSynths(o.scd, o.output, names);
  const defs = names.map((n) => readSynthDef(fs.readFileSync(path.join(build, `${n}.scsyndef`))));

  const pluginPath = path.join(o.output, 'plugin.json');
  const patch = o.scd ? read(o.scd) : '';
  const movement = o.movement && readJson(o.movement);
  const draft = draftPlugin({ defs, patch, from: movement ? `${movement.workTitle}, ${movement.title}` : names[0] });
  const current = () => fillPlugin(draft, readJson(pluginPath));
  if (readJson(pluginPath)?.tagline === '') run('python3', [path.join(here, '..', 'moves', 'live_knobs.py'), o.output]); // from moves/find.py and not named yet: knobs that do nothing go out before the model reads them
  const plugin = current();

  if (movement) {
    const abc = read(o.score), bible = read(o.bible);
    const exportsFolder = path.join(here, '..', 'exports');
    const taken = fs.readdirSync(exportsFolder).filter((f) => path.join(exportsFolder, f) !== path.resolve(o.output)).map((f) => readJson(path.join(exportsFolder, f, 'plugin.json'))?.name).filter(Boolean);
    const product = await askForProduct({
      taken,
      source: names.map((n) => synthSource(patch, n)).join('\n\n'), kind: plugin.kind, knobs: plugin.knobs,
      score: scoreLines(abc, scoreVoice(patch, o.synth)), abc, bible, movement,
    });
    const { name, tagline, why } = product; // plugin.json is read again here: it may have been edited during the call
    writeJson(pluginPath, { morph: { knob: product.morphKnob }, ...current(), name, tagline, why });
    writeJson(path.join(o.output, 'names.json'), product.runnersUp);
    writeJson(path.join(o.output, 'face.json'), buildFace(product, movement, o.movement.replace(/^.*\/(?=docs\/)/, '')));
    console.log(`\n${chalk.bold(name)}: ${tagline}\n${why}\n\nRunners-up:\n${product.runnersUp.map((r) => `- ${r.name}: ${r.line}`).join('\n')}`);
  } else {
    writeJson(pluginPath, { name: words(names[0]), tagline: '', why: '', ...plugin });
    writeJson(path.join(o.output, 'face.json'), plainFace());
  }
  if (plugin.samples?.length === 0) console.warn(chalk.yellow('This SynthDef plays recordings: add them to samples in plugin.json.'));
  const plugins = path.dirname(here), folder = path.basename(o.output);
  if (path.resolve(o.output) !== path.join(plugins, 'exports', folder)) console.warn(chalk.yellow(`CMake builds the folders in ${path.join(plugins, 'exports')}: move this one there first.`));
  console.log(`\nBuild it with:\n  cmake -S ${plugins} -B build -DCMAKE_BUILD_TYPE=Release -DEXPORTS=${folder} && cmake --build build`);
}

main().catch((error) => { console.error(chalk.red(error.message)); process.exit(1); });
