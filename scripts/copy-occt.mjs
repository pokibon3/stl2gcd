// Copy occt-import-js (STEP/IGES reader, WASM) to public/occt so it can run in a worker.
import { copyFileSync, mkdirSync } from 'node:fs';
const src = new URL('../node_modules/occt-import-js/dist/', import.meta.url);
const dst = new URL('../public/occt/', import.meta.url);
mkdirSync(dst, { recursive: true });
for (const f of ['occt-import-js.js', 'occt-import-js.wasm', 'license.occt.txt', 'license.occt-import-js.txt'])
  copyFileSync(new URL(f, src), new URL(f, dst));
console.log('occt-import-js copied to public/occt');
