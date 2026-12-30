import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = dirname(fileURLToPath(import.meta.url));
export default defineConfig({
  root: resolve(root, 'src/renderer'),
  plugins: [react()],
  base: './',
  define: { 'import.meta.env.VITE_BUILD_SHA': JSON.stringify(process.env.VITE_BUILD_SHA || '') },
  build: { outDir: resolve(root, 'dist/renderer'), emptyOutDir: true, target: 'chrome130' },
  server: { port: 5174, strictPort: true },
});
