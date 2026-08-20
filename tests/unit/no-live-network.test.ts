import { describe, expect, it } from 'vitest';
import { useMockNet, json } from '../support/mock-net.ts';

/**
 * A guard, not a feature test.
 *
 * The entire "tests cannot spend money" guarantee rests on one fragile fact:
 * undici's MockAgent must actually intercept Node's BUILT-IN fetch. It does so
 * by writing `Symbol(undici.globalDispatcher.1)` on globalThis, which is the
 * symbol Node's internal undici reads.
 *
 * undici@8 changed that symbol to `.2`. With undici@8 installed,
 * `setGlobalDispatcher` succeeds, `disableNetConnect()` succeeds, every
 * assertion in every other test still passes - and every request silently
 * goes to the real internet. We caught this the hard way: a supposedly mocked
 * call came back with a genuine 401 from api.groq.com.
 *
 * So: `undici` is pinned to ^7, and if a future bump breaks the contract,
 * THIS test fails first and says why.
 */
describe('mock network is actually in force', () => {
  const agent = useMockNet();

  it('intercepts Node built-in fetch (undici major must stay at 7)', async () => {
    agent()
      .get('https://api.anthropic.com')
      .intercept({ path: '/v1/models', method: 'GET' })
      .reply(200, { data: [{ id: 'sentinel-model' }] }, json);

    const res = await fetch('https://api.anthropic.com/v1/models');
    const body = (await res.json()) as { data: { id: string }[] };

    expect(
      body.data?.[0]?.id,
      'MockAgent did not intercept built-in fetch - check the undici major version, ' +
        'it must be ^7. undici@8 writes a different global-dispatcher symbol and ' +
        'every "mocked" call will hit the real API and spend real money.',
    ).toBe('sentinel-model');
  });

  it('turns an unmocked request into a test failure rather than a real call', async () => {
    await expect(fetch('https://api.anthropic.com/v1/messages')).rejects.toThrow();
  });

  it('blocks a request to an origin nobody stubbed at all', async () => {
    await expect(fetch('https://example.com/')).rejects.toThrow();
  });
});
