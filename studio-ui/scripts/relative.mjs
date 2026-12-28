// Makes the built page work from any folder: /parts/x becomes ./parts/x
import fs from 'node:fs'; const f = new URL('../dist/index.html', import.meta.url); fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replaceAll('"/parts/', '"./parts/'));
