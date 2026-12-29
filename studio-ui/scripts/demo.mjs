// Puts one demo folder where the page reads it, and SuperCollider for the browser (scsynth, made by the supersonic-scsynth packages) next to it. usage: node scripts/demo.mjs [folder]   default: sample
import fs from 'node:fs'; import { fileURLToPath } from 'node:url'; import path from 'node:path';
const here = path.dirname(path.dirname(fileURLToPath(import.meta.url))), from = path.resolve(process.argv[2] || path.join(here, 'sample')), to = path.join(here, 'public/run');
fs.rmSync(to, { recursive: true, force: true }); fs.cpSync(from, to, { recursive: true }); fs.copyFileSync(path.join(here, '../plugins/wasm/worklet.js'), path.join(here, 'public/worklet.js')); console.log(`demo uses ${from}`);
const sc = path.join(here, 'public/scsynth'), pack = (n) => path.join(here, 'node_modules', n); fs.rmSync(sc, { recursive: true, force: true });
fs.cpSync(path.join(pack('supersonic-scsynth'), 'dist'), sc, { recursive: true }); fs.copyFileSync(path.join(pack('supersonic-scsynth'), 'LICENSE'), path.join(sc, 'LICENSE'));
for (const d of ['wasm', 'workers']) fs.cpSync(path.join(pack('supersonic-scsynth-core'), d), path.join(sc, 'core', d), { recursive: true });
