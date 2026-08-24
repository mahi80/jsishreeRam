import { describe, it, expect } from 'vitest';
import { answerModelForTurn, CHAT_MODELS, type ProviderId } from '@ic/core';

// A hasKey predicate for the given providers.
const keys =
  (...have: ProviderId[]) =>
  (p: ProviderId) =>
    have.includes(p);

describe('answerModelForTurn', () => {
  const all = keys('anthropic', 'groq', 'openai');

  it('forces Opus (no breaker) for a coding turn under EVERY preference', () => {
    for (const preference of ['fastest', 'balanced', 'best'] as const) {
      const r = answerModelForTurn({
        preference,
        tier: 'fast',
        needsVision: false,
        kind: 'coding',
        forceOpusForCoding: true,
        hasKey: all,
      });
      expect(r.modelKey).toBe('claude-primary');
      expect(CHAT_MODELS[r.modelKey].id).toBe('claude-opus-5');
      expect(r.usedBreaker).toBe(false);
    }
  });

  it('forces Opus for a screenshot (vision) turn even if the breaker degraded the tier', () => {
    const r = answerModelForTurn({
      preference: 'best',
      tier: 'fast', // breaker open
      needsVision: true,
      kind: 'general',
      forceOpusForCoding: true,
      hasKey: all,
    });
    expect(r.modelKey).toBe('claude-primary');
    expect(r.usedBreaker).toBe(false);
  });

  it('leaves non-coding routing exactly as before', () => {
    // best + healthy -> primary via the breaker
    expect(
      answerModelForTurn({ preference: 'best', tier: 'primary', needsVision: false, kind: 'general', forceOpusForCoding: true, hasKey: all }),
    ).toEqual({ modelKey: 'claude-primary', usedBreaker: true });
    // fastest text -> Groq, no breaker
    expect(
      answerModelForTurn({ preference: 'fastest', tier: 'primary', needsVision: false, kind: 'factual', forceOpusForCoding: true, hasKey: all }),
    ).toEqual({ modelKey: 'groq-fast', usedBreaker: false });
  });

  it('does not force Opus when the flag is off', () => {
    const r = answerModelForTurn({
      preference: 'fastest',
      tier: 'primary',
      needsVision: false,
      kind: 'coding',
      forceOpusForCoding: false,
      hasKey: all,
    });
    expect(r.modelKey).toBe('groq-fast');
  });
});
