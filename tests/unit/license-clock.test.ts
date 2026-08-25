import { describe, it, expect } from 'vitest';
import { graceMsForPlan, highWaterMark } from '../../apps/host/src/main/license/clock.ts';

/**
 * The anti-rollback mark has to hold two opposing properties at once:
 * a wound-back clock must not revive a dead receipt, and a wound-FORWARD clock
 * must not permanently brick a paying customer. The second half was the bug -
 * one launch under a clock set months ahead pinned the mark to a bogus future
 * instant that nothing could ever lower, so neither fixing the clock nor
 * issuing a brand-new licence key brought the app back.
 */

const DAY = 86_400_000;
// A receipt that dies at t=1000 days; the ceiling is one ms past that.
const CEILING = 1000 * DAY;

describe('highWaterMark', () => {
  it('advances with the wall clock during normal use', () => {
    const r = highWaterMark(100 * DAY, 200 * DAY, CEILING);
    expect(r.effectiveHwmMs).toBe(100 * DAY);
    expect(r.nextHwmMs).toBe(200 * DAY);
  });

  it('does NOT move backwards when the clock is wound back', () => {
    // This is the anti-rollback property; it must survive the fix.
    const r = highWaterMark(500 * DAY, 10 * DAY, CEILING);
    expect(r.effectiveHwmMs).toBe(500 * DAY);
    expect(r.nextHwmMs).toBe(500 * DAY);
  });

  it('still refuses a dead receipt after the clock is wound back', () => {
    // Mark sits at the ceiling because the receipt already expired. Winding the
    // clock back to before expiry must leave the effective time at the ceiling.
    const r = highWaterMark(CEILING, 1 * DAY, CEILING);
    const effectiveNow = Math.max(1 * DAY, r.effectiveHwmMs);
    expect(effectiveNow).toBe(CEILING);
  });

  it('never records a mark above the point the receipt is already dead', () => {
    const wayFuture = 100_000 * DAY;
    const r = highWaterMark(100 * DAY, wayFuture, CEILING);
    expect(r.nextHwmMs).toBe(CEILING);
    expect(r.nextHwmMs).toBeLessThan(wayFuture);
  });

  it('HEALS a mark already poisoned by an older build', () => {
    // The install that a pre-fix build bricked: the stored mark is years past
    // anything the receipt could justify. Reading it must clamp it back down,
    // otherwise correcting the clock and even re-activating stay ineffective.
    const poisoned = 100_000 * DAY;
    const r = highWaterMark(poisoned, 200 * DAY, CEILING);
    expect(r.effectiveHwmMs).toBe(CEILING);
    expect(r.nextHwmMs).toBe(CEILING);
  });

  it('lets a renewal recover once a later receipt raises the ceiling', () => {
    // After tryRenew the server issues a receipt that dies later, so the
    // ceiling rises and the clamped mark is comfortably below it - which is
    // exactly what makes "mint them a new key" work again.
    const poisoned = 100_000 * DAY;
    const clamped = highWaterMark(poisoned, 200 * DAY, CEILING).nextHwmMs;
    const laterCeiling = 1030 * DAY;
    const after = highWaterMark(clamped, 200 * DAY, laterCeiling);
    expect(after.effectiveHwmMs).toBe(CEILING);
    // 200 days is well inside the new receipt's life, so the app licenses again.
    expect(Math.max(200 * DAY, after.effectiveHwmMs)).toBeLessThan(laterCeiling);
  });

  it('leaves the stored value untouched when nothing changed', () => {
    const r = highWaterMark(300 * DAY, 300 * DAY, CEILING);
    expect(r.nextHwmMs).toBe(300 * DAY);
  });

  it('tolerates a receipt with no expiry via a finite sentinel, never Infinity', () => {
    // Infinity would JSON.stringify to null and read back as 0 - a rollback
    // hole. The caller passes MAX_SAFE_INTEGER; check the maths survives it.
    const r = highWaterMark(100 * DAY, 200 * DAY, Number.MAX_SAFE_INTEGER);
    expect(r.nextHwmMs).toBe(200 * DAY);
    expect(Number.isFinite(r.nextHwmMs)).toBe(true);
  });
});

describe('graceMsForPlan', () => {
  const GRACE = 14 * DAY;

  it('gives the free trial NO offline grace', () => {
    // With the normal 14-day grace, a 10-day trial becomes 24 days for anyone
    // who simply unplugs the network. The trial gets none.
    expect(graceMsForPlan('trial', GRACE)).toBe(0);
  });

  it('keeps full grace for a paying customer', () => {
    // Grace exists so a flaky connection never cuts off someone who paid.
    for (const plan of ['standard', 'pro', null]) {
      expect(graceMsForPlan(plan, GRACE)).toBe(GRACE);
    }
  });
});
