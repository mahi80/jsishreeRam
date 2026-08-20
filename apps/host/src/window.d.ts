import type { IcApi } from './preload/index.ts';

/**
 * Both renderers load the SAME preload, so they see the same bridge. Declaring
 * it twice with different shapes is what TypeScript was objecting to - each
 * renderer only calls the subset it needs, but the type is one thing.
 */
declare global {
  interface Window {
    ic: IcApi;
  }
}

export {};
