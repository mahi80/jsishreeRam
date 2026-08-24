import { describe, expect, it } from 'vitest';
import { preflight, CHAT_MODELS, ASR_MODELS } from '@ic/core';
import { useMockNet, json } from '../support/mock-net.ts';

// Every Anthropic model in the registry, so the baseline is "nothing missing".
// 'claude-accuracy' (Fable 5) is optional, but it still shows up in `missing`
// when absent, which is exactly what the optional-gap test below asserts on.
const LIVE_ANTHROPIC = [
  CHAT_MODELS['claude-primary'].id,
  CHAT_MODELS['claude-fast'].id,
  CHAT_MODELS['claude-accuracy'].id,
];
// Every REQUIRED Groq model the registry now depends on, or preflight flags a gap.
const LIVE_GROQ = [
  CHAT_MODELS['groq-fast'].id,
  CHAT_MODELS['groq-overflow'].id,
  ASR_MODELS['groq-asr'].id,
];

describe('preflight', () => {
  const agent = useMockNet();

  function stubAnthropic(ids: string[], status = 200) {
    agent()
      .get('https://api.anthropic.com')
      .intercept({ path: /^\/v1\/models/, method: 'GET' })
      .reply(status, { data: ids.map((id) => ({ id })) }, json);
  }

  function stubGroq(ids: string[], status = 200) {
    agent()
      .get('https://api.groq.com')
      .intercept({ path: '/openai/v1/models', method: 'GET' })
      .reply(status, { data: ids.map((id) => ({ id })) }, json);
  }

  const keys = { anthropic: 'test-anthropic', groq: 'test-groq' };

  it('passes when every required model is live', async () => {
    stubAnthropic(LIVE_ANTHROPIC);
    stubGroq(LIVE_GROQ);

    const r = await preflight(keys);
    expect(r.ok).toBe(true);
    expect(r.missing).toEqual([]);
  });

  it('sends the key as x-api-key with a version header, never in the URL', async () => {
    let sawApiKey: string | undefined;
    let sawVersion: string | undefined;
    let sawPath: string | undefined;

    agent()
      .get('https://api.anthropic.com')
      .intercept({ path: /^\/v1\/models/, method: 'GET' })
      .reply((opts) => {
        const h = opts.headers as Record<string, string>;
        sawApiKey = h['x-api-key'];
        sawVersion = h['anthropic-version'];
        sawPath = String(opts.path);
        return { statusCode: 200, data: { data: LIVE_ANTHROPIC.map((id) => ({ id })) } };
      });
    stubGroq(LIVE_GROQ);

    await preflight(keys);

    expect(sawApiKey).toBe('test-anthropic');
    expect(sawVersion).toBe('2023-06-01');
    // A secret in a query string lands in proxy logs and crash reports.
    expect(sawPath).not.toContain('test-anthropic');
    expect(sawPath).not.toMatch(/[?&]key=/);
  });

  it('fails, and names the replacement, when a model was decommissioned', async () => {
    // Groq serves the ASR and the fast model, but NOT the overflow one.
    stubAnthropic(LIVE_ANTHROPIC);
    stubGroq([CHAT_MODELS['groq-fast'].id, ASR_MODELS['groq-asr'].id, 'llama-3.3-70b-versatile']);

    const r = await preflight(keys);
    expect(r.ok).toBe(false);
    expect(r.missing).toHaveLength(1);
    expect(r.missing[0]!.id).toBe(CHAT_MODELS['groq-overflow'].id);
    expect(r.summary).toContain('GONE');
  });

  it('reports every configured Groq model when Groq serves none of them', async () => {
    stubAnthropic(LIVE_ANTHROPIC);
    stubGroq([]);

    const r = await preflight(keys);
    expect(r.ok).toBe(false);
    // All three required Groq models are absent; each is reported.
    expect(r.missing.map((m) => m.id).sort()).toEqual(
      [CHAT_MODELS['groq-fast'].id, CHAT_MODELS['groq-overflow'].id, ASR_MODELS['groq-asr'].id].sort(),
    );
  });

  it('fails loudly on a 401 rather than pretending the models are fine', async () => {
    stubAnthropic([], 401);
    stubGroq(LIVE_GROQ);

    const r = await preflight(keys);
    expect(r.ok).toBe(false);
    expect(r.probes.find((p) => p.provider === 'anthropic')?.error).toContain('401');
    // Crucially: an unreachable provider must NOT also be reported as
    // "every one of its models is missing" - that buries the real cause.
    expect(r.missing.filter((m) => m.provider === 'anthropic')).toEqual([]);
  });

  it('fails when a key is absent entirely', async () => {
    stubGroq(LIVE_GROQ);
    const r = await preflight({ groq: 'test-groq' });
    expect(r.ok).toBe(false);
    expect(r.probes.find((p) => p.provider === 'anthropic')?.error).toBe('no API key configured');
  });

  it('skips an optional provider the user has opted out of', async () => {
    stubAnthropic(LIVE_ANTHROPIC);
    stubGroq(LIVE_GROQ);
    // No gemini key and no gemini stub. Warning about a provider the user
    // deliberately did not configure is noise on every single boot.
    const r = await preflight(keys);
    expect(r.ok).toBe(true);
    expect(r.probes.map((p) => p.provider).sort()).toEqual(['anthropic', 'groq']);
  });

  it('does probe an optional provider once a key IS configured for it', async () => {
    stubAnthropic(LIVE_ANTHROPIC);
    stubGroq(LIVE_GROQ);
    agent()
      .get('https://generativelanguage.googleapis.com')
      .intercept({ path: /^\/v1beta\/models/, method: 'GET' })
      .reply(200, { models: [{ name: 'models/gemini-3.7-flash' }] }, json);

    const r = await preflight({ ...keys, gemini: 'test-gemini' });
    expect(r.probes.map((p) => p.provider).sort()).toEqual(['anthropic', 'gemini', 'groq']);
    expect(r.ok).toBe(true);
  });

  it('still starts when an OPTIONAL model is missing, but says so', async () => {
    stubAnthropic(LIVE_ANTHROPIC);
    stubGroq(LIVE_GROQ);
    agent()
      .get('https://generativelanguage.googleapis.com')
      .intercept({ path: /^\/v1beta\/models/, method: 'GET' })
      .reply(200, { models: [{ name: 'models/some-other-model' }] }, json);

    const r = await preflight({ ...keys, gemini: 'test-gemini' });
    // Optional gaps warn; they must not block the app from starting.
    expect(r.ok).toBe(true);
    expect(r.missing.map((m) => m.optional)).toEqual([true]);
    expect(r.summary).toContain('warn');
    expect(r.summary).not.toContain('GONE');
  });
});
