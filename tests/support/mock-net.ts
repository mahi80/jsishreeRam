import { MockAgent, setGlobalDispatcher, getGlobalDispatcher, type Dispatcher } from 'undici';
import { afterEach, beforeEach } from 'vitest';

/**
 * Installs an undici MockAgent as the global dispatcher for the current suite
 * and blocks every unmatched request.
 *
 * MIND THE UNDICI MAJOR. Node's built-in `fetch` reads its dispatcher from
 * `Symbol(undici.globalDispatcher.1)`. The npm `undici` package writes that
 * symbol only up to v7 - v8 switched to `.2`, so `setGlobalDispatcher` from
 * undici@8 silently does nothing to built-in fetch and every "mocked" call
 * goes to the real internet. We found this the direct way: a supposedly
 * mocked call returned a genuine 401 from api.groq.com.
 *
 * `undici` is therefore pinned to ^7 in package.json, and
 * `no-live-network.test.ts` fails loudly if a future bump breaks it.
 */
export function useMockNet(): () => MockAgent {
  let agent: MockAgent;
  let previous: Dispatcher;

  beforeEach(() => {
    previous = getGlobalDispatcher();
    agent = new MockAgent();
    // The important line: an unmatched request is a test failure, not a
    // slow test. This is what makes accidental API spend impossible.
    agent.disableNetConnect();
    setGlobalDispatcher(agent);
  });

  afterEach(async () => {
    await agent.close();
    setGlobalDispatcher(previous);
  });

  return () => agent;
}

/** Convenience for the common JSON reply. */
export const json = { headers: { 'content-type': 'application/json' } };
