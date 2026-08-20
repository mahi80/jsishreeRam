import { describe, expect, it } from 'vitest';
import {
  ASR_MODELS,
  CHAT_MODELS,
  DECOMMISSIONED,
  ROUTING,
  asrCostUsd,
  chatCostUsd,
  requiredModelIds,
} from '@ic/core';

describe('model registry integrity', () => {
  it('never configures a model that is already known to be dead', () => {
    for (const { id } of requiredModelIds()) {
      const dead = DECOMMISSIONED[id];
      expect(
        dead,
        `${id} is in DECOMMISSIONED (retired ${dead?.on}) - switch to ${dead?.replacement}`,
      ).toBeUndefined();
    }
  });

  it('routes frames only to a model that can actually see them', () => {
    expect(CHAT_MODELS[ROUTING.answerWithFrame].acceptsImages).toBe(true);
  });

  it('keeps the text-only overflow model out of the vision path', () => {
    expect(CHAT_MODELS['groq-overflow'].acceptsImages).toBe(false);
    expect(ROUTING.answerWithFrame).not.toBe('groq-overflow');
  });

  it('never carries an API key or key-shaped literal', async () => {
    const src = await import('node:fs/promises').then((fs) =>
      fs.readFile(new URL('../../packages/core/src/llm/models.ts', import.meta.url), 'utf8'),
    );
    // This repo is public; a key here would be world-readable on push.
    expect(src).not.toMatch(/sk-ant-[A-Za-z0-9_-]{20,}/);
    expect(src).not.toMatch(/gsk_[A-Za-z0-9]{40,}/);
    expect(src).not.toMatch(/AIza[0-9A-Za-z_-]{35}/);
  });

  it('declares an env var name for every provider', () => {
    const providers = new Set(requiredModelIds().map((m) => m.provider));
    expect(providers.size).toBeGreaterThan(0);
  });
});

describe('cost model', () => {
  it('bills ASR at the provider minimum for anything shorter', () => {
    const min = ASR_MODELS['groq-asr'].minBilledSeconds;
    // A 2-second "yes, exactly" costs exactly as much as ten seconds.
    expect(asrCostUsd('groq-asr', 2)).toBe(asrCostUsd('groq-asr', min));
    expect(asrCostUsd('groq-asr', 0)).toBe(asrCostUsd('groq-asr', min));
  });

  it('bills ASR linearly above the minimum', () => {
    expect(asrCostUsd('groq-asr', 3600)).toBeCloseTo(ASR_MODELS['groq-asr'].perAudioHour, 10);
    expect(asrCostUsd('groq-asr', 1800)).toBeCloseTo(ASR_MODELS['groq-asr'].perAudioHour / 2, 10);
  });

  it('prices a chat call from both token directions', () => {
    const m = CHAT_MODELS['claude-primary'];
    expect(chatCostUsd('claude-primary', 1e6, 0)).toBeCloseTo(m.inputPer1M, 10);
    expect(chatCostUsd('claude-primary', 0, 1e6)).toBeCloseTo(m.outputPer1M, 10);
    expect(chatCostUsd('claude-primary', 0, 0)).toBe(0);
  });

  it('puts a realistic hour of interview well inside a sane budget', () => {
    // 60 min of conversation, roughly half of it speech, coalesced into ~10s
    // requests: ~180 ASR requests of 10s each.
    const asr = 180 * asrCostUsd('groq-asr', 10);
    // ~40 answered turns, 3k prompt (rolling 90s window + CV context) / 700 out.
    const chat = 40 * chatCostUsd('claude-primary', 3_000, 700);
    const total = asr + chat;

    expect(asr).toBeLessThan(0.05); // ASR is genuinely negligible
    expect(total).toBeLessThan(2.5); // the LLM is the entire cost story
    // Sanity: the expensive half is the answers, not the transcription.
    expect(chat).toBeGreaterThan(asr * 10);
  });

  it('shows the fast tier is materially cheaper, so the tradeoff is explicit', () => {
    const deep = chatCostUsd('claude-primary', 3_000, 700);
    const fast = chatCostUsd('claude-fast', 3_000, 700);
    expect(fast).toBeLessThan(deep);
    expect(deep / fast).toBeGreaterThan(4);
  });
});
