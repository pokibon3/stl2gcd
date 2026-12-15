import { defineConfig } from 'vite';
import { readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, relative, sep } from 'node:path';

// Version: MAJOR.MINOR.PATCH — the last digit is bumped for bug fixes.
const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));

export default defineConfig({
  base: './',
  server: { host: true, port: 5173 },
  worker: { format: 'es' },
  define: { __APP_VERSION__: JSON.stringify(version) },
  plugins: [
    {
      // after the build: put the list of every file and a build hash into dist/sw.js
      name: 'precache-all',
      apply: 'build',
      closeBundle() {
        const dist = new URL('./dist', import.meta.url).pathname;
        const files: string[] = [];
        const walk = (d: string) => {
          for (const n of readdirSync(d)) {
            const f = join(d, n);
            if (statSync(f).isDirectory()) walk(f);
            else files.push(relative(dist, f).split(sep).join('/'));
          }
        };
        walk(dist);
        const list = files.filter((f) => f !== 'sw.js' && !f.endsWith('.map')).sort();
        const h = createHash('sha256');
        for (const f of list) h.update(f).update(readFileSync(join(dist, f)));
        const swPath = join(dist, 'sw.js');
        const sw = readFileSync(swPath, 'utf8')
          .replace(/^const CACHE = .*\/\*__CACHE__\*\/$/m, `const CACHE = ${JSON.stringify(`stl2gcd-${version}-${h.digest('hex').slice(0, 10)}`)};`)
          .replace(/^const CORE = .*\/\*__CORE__\*\/$/m, `const CORE = ${JSON.stringify(['./', ...list.map((f) => './' + f)])};`);
        if (sw.includes('__CORE__') || sw.includes('__CACHE__')) throw new Error('sw.js: precache markers not replaced');
        writeFileSync(swPath, sw);
      },
    },
    {
      // the version is read once at start-up: restart the dev server when package.json changes
      name: 'restart-on-package-json',
      configureServer(server) {
        const pkg = new URL('./package.json', import.meta.url).pathname;
        server.watcher.add(pkg);
        server.watcher.on('change', (f) => { if (f === pkg) server.restart(); });
      },
    },
  ],
});
