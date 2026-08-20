import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';

// Built into the host's output tree so the Electron app serves it directly
// from disk - no dev server in production, no second origin.
export default defineConfig({
  base: './',
  resolve: {
    alias: {
      '@ic/protocol': fileURLToPath(new URL('../../packages/protocol/src/index.ts', import.meta.url)),
      '@ic/core': fileURLToPath(new URL('../../packages/core/src/index.ts', import.meta.url)),
    },
  },
  build: {
    outDir: fileURLToPath(new URL('../host/out/pwa', import.meta.url)),
    emptyOutDir: true,
    target: 'es2022',
  },
});
