// esbuild main + preload -> CJS (Electron). BUILD_SHA injected for
// the about page (commit id first 6 + release page).
import { build } from 'esbuild';
import { execSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let sha = process.env.BUILD_SHA || process.env.GITHUB_SHA || '';
if (!sha) { try { sha = execSync('git rev-parse HEAD', { cwd: root }).toString().trim(); } catch { sha = 'dev'; } }
const opts = {
  bundle: true, platform: 'node', format: 'cjs', target: 'node20',
  sourcemap: true, external: ['electron', 'koffi'],
  define: { BUILD_SHA: JSON.stringify(sha) }, logLevel: 'info',
};
await build({ ...opts, entryPoints: [resolve(root, 'src/main/index.ts')], outfile: resolve(root, 'dist/main.cjs') });
await build({ ...opts, entryPoints: [resolve(root, 'src/main/preload.ts')], outfile: resolve(root, 'dist/preload.cjs') });
console.log(`[main] build done sha=${sha.slice(0, 6)}`);
