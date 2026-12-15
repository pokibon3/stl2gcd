import { defineConfig } from 'vite';
import { readFileSync } from 'node:fs';

// Version: MAJOR.MINOR.PATCH — the last digit is bumped for bug fixes.
const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));

export default defineConfig({
  base: './',
  server: { host: true, port: 5173 },
  worker: { format: 'es' },
  define: { __APP_VERSION__: JSON.stringify(version) },
});
