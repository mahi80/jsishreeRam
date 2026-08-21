import { defineConfig, externalizeDepsPlugin } from 'electron-vite';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const r = (p: string) => resolve(here, p);

/**
 * BUNDLE these into the main process rather than leaving them as external
 * node_modules. Two reasons:
 *
 *  1. @ic/core and @ic/protocol are TypeScript SOURCE; if externalised,
 *     Electron would try to import raw .ts at runtime and fail.
 *  2. For the distributable installer, bundling the pure-JS runtime deps
 *     (@anthropic-ai/sdk, node-forge, qrcode, ws) means the packaged app needs
 *     NOTHING from node_modules - sidestepping monorepo hoisting entirely and
 *     keeping the installer self-contained with no native build on any target.
 *
 * Everything NOT listed here (electron, node built-ins) stays external.
 */
const BUNDLE = ['@ic/core', '@ic/protocol', '@anthropic-ai/sdk', 'node-forge', 'qrcode', 'ws'];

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
    plugins: [externalizeDepsPlugin({ exclude: BUNDLE })],
    resolve: { alias },
    // ws optionally requires the native bufferutil/utf-8-validate addons; when
    // ws is bundled, that optional require resolves to a broken stub and the
    // first masked client frame throws "bufferUtil.unmask is not a function".
    // These env checks are ws's own opt-out - baking them in as constants makes
    // the bundle take the pure-JS fallback paths unconditionally.
    define: {
      'process.env.WS_NO_BUFFER_UTIL': '"1"',
      'process.env.WS_NO_UTF_8_VALIDATE': '"1"',
    },
    build: {
      // ESM so import.meta.dirname works. Electron 43 supports ESM main.
      rollupOptions: {
        input: { index: r('src/main/index.ts') },
        output: { format: 'es', entryFileNames: '[name].mjs' },
      },
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin({ exclude: BUNDLE })],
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
