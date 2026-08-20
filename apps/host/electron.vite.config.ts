import { defineConfig, externalizeDepsPlugin } from 'electron-vite';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const r = (p: string) => resolve(here, p);

/**
 * The workspace packages are SOURCE, not published deps. They must be bundled
 * into the output - if externalizeDepsPlugin leaves them external, Electron
 * tries to import raw .ts at runtime and Node's strip-only type removal
 * rejects anything beyond plain annotations.
 */
const WORKSPACE = ['@ic/core', '@ic/protocol'];

const alias = {
  '@ic/protocol': r('../../packages/protocol/src/index.ts'),
  '@ic/core': r('../../packages/core/src/index.ts'),
};

/**
 * Three build targets, plus the PWA which is built separately by apps/pwa and
 * lands in out/pwa. The host serves that directory over HTTPS at runtime, so
 * the phone and the desktop UI are genuinely separate origins with separate
 * bundles - the phone never receives desktop code.
 */
export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin({ exclude: WORKSPACE })],
    resolve: { alias },
    build: {
      // ESM so import.meta.dirname works. Electron 43 supports ESM main.
      rollupOptions: {
        input: { index: r('src/main/index.ts') },
        output: { format: 'es', entryFileNames: '[name].mjs' },
      },
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin({ exclude: WORKSPACE })],
    build: {
      rollupOptions: {
        input: { index: r('src/preload/index.ts') },
        output: { format: 'es', entryFileNames: '[name].mjs' },
      },
    },
  },
  renderer: {
    root: r('src'),
    resolve: { alias },
    build: {
      rollupOptions: {
        input: {
          // The visible control panel...
          index: r('src/renderer/index.html'),
          // ...and the hidden window that owns audio capture.
          capture: r('src/capture/index.html'),
        },
      },
    },
  },
});
