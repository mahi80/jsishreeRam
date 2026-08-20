import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

const r = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      '@ic/protocol': r('./packages/protocol/src/index.ts'),
      '@ic/core': r('./packages/core/src/index.ts'),
    },
  },
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    // Any test that reaches the real network is a bug, not a slow test.
    testTimeout: 10_000,
  },
});
