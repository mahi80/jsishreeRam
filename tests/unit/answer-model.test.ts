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

  /**
   * Forcing Opus without an Anthropic key produced "no anthropic API key
   * configured" and NO answer at all on every coding and screenshot turn.
   * Every case above passes hasKey: all, which is why it shipped.
   */
  it('does NOT force Opus when there is no Anthropic key - it routes to a reachable model', () => {
    const groqOnly = keys('groq');
    const coding = answerModelForTurn({
      preference: 'fastest',
      tier: 'primary',
      needsVision: false,
      kind: 'coding',
      forceOpusForCoding: true,
      hasKey: groqOnly,
    });
    expect(coding.modelKey).toBe('groq-fast');
    expect(CHAT_MODELS[coding.modelKey].provider).toBe('groq');

    // A screenshot turn needs vision: it must still land on something that can
    // see, from a provider the operator actually has a key for.
    const shot = answerModelForTurn({
      preference: 'fastest',
      tier: 'primary',
      needsVision: true,
      kind: 'coding',
      forceOpusForCoding: true,
      hasKey: keys('openai'),
    });
    expect(CHAT_MODELS[shot.modelKey].provider).toBe('openai');
    expect(CHAT_MODELS[shot.modelKey].acceptsImages).toBe(true);
  });

  describe("the 'accurate' preference", () => {
    it('forces Fable 5 on the kinds the operator most wants it for', () => {
      for (const [needsVision, kind] of [
        [false, 'coding'],
        [true, 'general'],
      ] as const) {
        const r = answerModelForTurn({
          preference: 'accurate',
          tier: 'fast',
          needsVision,
          kind,
          forceOpusForCoding: true,
          hasKey: all,
        });
        expect(r.modelKey).toBe('claude-accuracy');
        expect(CHAT_MODELS[r.modelKey].id).toBe('claude-fable-5');
        expect(r.usedBreaker).toBe(false);
      }
    });

    it('uses Fable 5 for ordinary turns too, via the preference ladder', () => {
      const r = answerModelForTurn({
        preference: 'accurate',
        tier: 'primary',
        needsVision: false,
        kind: 'factual',
        forceOpusForCoding: true,
        hasKey: all,
      });
      expect(r.modelKey).toBe('claude-accuracy');
    });

    it('still degrades to a reachable model when there is no Anthropic key', () => {
      const r = answerModelForTurn({
        preference: 'accurate',
        tier: 'primary',
        needsVision: false,
        kind: 'coding',
        forceOpusForCoding: true,
        hasKey: keys('openai'),
      });
      // Toward QUALITY, not speed - gpt-4o, not gpt-4o-mini.
      expect(r.modelKey).toBe('openai-quality');
      expect(CHAT_MODELS[r.modelKey].provider).toBe('openai');
    });
  });

  /**
   * The breaker exists to detect a slow PRIMARY TIER. A turn we deliberately
   * ran at xhigh/max effort is slow by choice, so letting it vote meant two
   * system-design questions in a row downgraded the whole session to Haiku -
   * on exactly the questions that most need the better model.
   */
  it('never lets a deliberately-high-effort turn vote in the latency breaker', () => {
    for (const kind of ['coding', 'system_design'] as const) {
      const r = answerModelForTurn({
        preference: 'best',
        tier: 'primary',
        needsVision: false,
        kind,
        forceOpusForCoding: true,
        hasKey: all,
      });
      expect(r.usedBreaker).toBe(false);
    }
  });

  it('still lets ordinary-effort turns vote, so the breaker keeps working', () => {
    for (const kind of ['factual', 'behavioral', 'general', 'follow_up'] as const) {
      const r = answerModelForTurn({
        preference: 'best',
        tier: 'primary',
        needsVision: false,
        kind,
        forceOpusForCoding: true,
        hasKey: all,
      });
      expect(r.usedBreaker).toBe(true);
    }
  });

  /**
   * 'best' is the DEFAULT and is not persisted, so every launch returns to it.
   * modelKeyForTier can only return Anthropic models, so without a hasKey guard
   * an operator with only Groq/OpenAI got "no anthropic API key configured" on
   * every single turn instead of degrading through the ladder.
   */
  it("degrades 'best' to a reachable model when there is no Anthropic key", () => {
    const groqOnly = answerModelForTurn({
      preference: 'best',
      tier: 'primary',
      needsVision: false,
      kind: 'factual',
      forceOpusForCoding: true,
      hasKey: keys('groq'),
    });
    expect(CHAT_MODELS[groqOnly.modelKey].provider).toBe('groq');

    // A screenshot still needs a model that can see.
    const shot = answerModelForTurn({
      preference: 'best',
      tier: 'primary',
      needsVision: true,
      kind: 'general',
      forceOpusForCoding: true,
      hasKey: keys('openai'),
    });
    expect(CHAT_MODELS[shot.modelKey].provider).toBe('openai');
    expect(CHAT_MODELS[shot.modelKey].acceptsImages).toBe(true);
  });

  it("keeps 'best' on Claude when the Anthropic key IS present", () => {
    const r = answerModelForTurn({
      preference: 'best',
      tier: 'primary',
      needsVision: false,
      kind: 'factual',
      forceOpusForCoding: true,
      hasKey: all,
    });
    expect(r.modelKey).toBe('claude-primary');
    expect(r.usedBreaker).toBe(true);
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
