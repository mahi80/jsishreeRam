import { describe, expect, it } from 'vitest';
import { TierPolicy, modelKeyForTier, assertCanSeeFrames, CHAT_MODELS } from '@ic/core';

const BUDGET = 3_000;
const COOLDOWN = 120_000;

const p = (over = {}) =>
  new TierPolicy({ ttftBudgetMs: BUDGET, breachesToDowngrade: 2, baseCooldownMs: COOLDOWN, ...over });

describe('TierPolicy', () => {
  it('starts on the primary tier', () => {
    expect(p().next(0)).toBe('primary');
    expect(p().state.degraded).toBe(false);
  });

  it('stays on primary while the budget is met', () => {
    const t = p();
    for (let i = 0; i < 10; i++) {
      expect(t.next(i * 1000)).toBe('primary');
      t.record(1_200, 'primary', i * 1000);
    }
    expect(t.state.degraded).toBe(false);
  });

  it('does NOT downgrade on a single slow turn - that would flap', () => {
    const t = p();
    t.record(9_000, 'primary', 0);
    expect(t.next(1)).toBe('primary');
    expect(t.state.consecutiveBreaches).toBe(1);
  });

  it('downgrades after consecutive breaches', () => {
    const t = p();
    t.record(9_000, 'primary', 0);
    t.record(9_000, 'primary', 1_000);
    expect(t.next(2_000)).toBe('fast');
    expect(t.state.degraded).toBe(true);
  });

  it('resets the breach count when a turn comes back inside budget', () => {
    const t = p();
    t.record(9_000, 'primary', 0);
    t.record(500, 'primary', 1_000); // recovered
    t.record(9_000, 'primary', 2_000);
    // That is 1 breach, then a reset, then 1 breach - never 2 in a row.
    expect(t.next(3_000)).toBe('primary');
  });

  it('a slow FAST turn does not deepen the breaker - the fast tier is the floor', () => {
    const t = p();
    t.record(9_000, 'primary', 0);
    t.record(9_000, 'primary', 1_000);
    expect(t.next(2_000)).toBe('fast');

    // The network is slow, so even Haiku overruns. That is not Opus's fault
    // and must not compound the cooldown.
    const before = t.state.downgrades;
    t.record(9_000, 'fast', 3_000);
    t.record(9_000, 'fast', 4_000);
    expect(t.state.downgrades).toBe(before);
  });

  it('probes the primary again once the cooldown expires', () => {
    const t = p();
    t.record(9_000, 'primary', 0);
    t.record(9_000, 'primary', 1_000);
    expect(t.next(2_000)).toBe('fast');

    // The cooldown runs from the moment of the DOWNGRADE (t=1000), not from
    // whenever we happen to poll next - so read the real deadline rather than
    // assuming it starts now.
    const retryAt = t.state.retryPrimaryAtMs!;
    expect(retryAt).toBe(1_000 + COOLDOWN);

    expect(t.next(retryAt - 1)).toBe('fast'); // still cooling
    expect(t.next(retryAt)).toBe('primary'); // probe
    expect(t.state.degraded).toBe(false);
  });

  it('lengthens the cooldown each downgrade so a slow link settles instead of oscillating', () => {
    const t = p();
    const cooldowns: number[] = [];
    let now = 0;

    for (let round = 0; round < 3; round++) {
      t.next(now);
      t.record(9_000, 'primary', now);
      now += 1_000;
      t.record(9_000, 'primary', now);
      const at = t.state.retryPrimaryAtMs!;
      cooldowns.push(at - now);
      now = at; // jump to the probe
      t.next(now);
    }

    expect(cooldowns[0]).toBe(COOLDOWN);
    expect(cooldowns[1]).toBe(COOLDOWN * 2);
    expect(cooldowns[2]).toBe(COOLDOWN * 4);
  });

  it('caps the cooldown so a bad night cannot lock out the primary all session', () => {
    const t = p({ baseCooldownMs: 100_000, maxCooldownMs: 250_000 });
    let now = 0;
    for (let round = 0; round < 6; round++) {
      t.next(now);
      t.record(9_000, 'primary', now);
      t.record(9_000, 'primary', now + 1);
      const at = t.state.retryPrimaryAtMs!;
      expect(at - (now + 1)).toBeLessThanOrEqual(250_000);
      now = at;
      t.next(now);
    }
  });

  it('an operator pin overrides the breaker entirely', () => {
    const t = p();
    t.pin('primary');
    t.record(30_000, 'primary', 0);
    t.record(30_000, 'primary', 1_000);
    // Pinned means pinned - the user asked for quality and accepted the wait.
    expect(t.next(2_000)).toBe('primary');
    expect(t.state.degraded).toBe(false);
    expect(t.state.pinned).toBe('primary');
  });

  it('unpinning hands control back to the breaker', () => {
    const t = p();
    t.pin('fast');
    expect(t.next(0)).toBe('fast');
    t.pin(null);
    expect(t.next(0)).toBe('fast'); // returns to its own state, not forced
    expect(t.state.pinned).toBeNull();
  });
});

describe('tier -> model routing', () => {
  it('maps each tier to a distinct model', () => {
    expect(modelKeyForTier('primary', false)).toBe('claude-primary');
    expect(modelKeyForTier('fast', false)).toBe('claude-fast');
  });

  it('keeps frames on a vision-capable model in BOTH tiers', () => {
    for (const tier of ['primary', 'fast'] as const) {
      const key = modelKeyForTier(tier, true);
      expect(CHAT_MODELS[key].acceptsImages).toBe(true);
      expect(() => assertCanSeeFrames(key)).not.toThrow();
    }
  });

  it('the guard actually rejects a text-only model', () => {
    expect(() => assertCanSeeFrames('groq-overflow')).toThrow(/cannot accept images/);
  });
});
