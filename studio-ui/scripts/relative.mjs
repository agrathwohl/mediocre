// Makes the built page work from any folder: /parts/x becomes ./parts/x
import fs from 'node:fs'; for (const [page, up] of [['index', './'], ['studio/index', '../']]) { const f = new URL(`../dist/${page}.html`, import.meta.url); fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replaceAll('"/parts/', `"${up}parts/`)); }
