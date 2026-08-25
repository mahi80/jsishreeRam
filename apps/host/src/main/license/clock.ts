/**
 * Anti-rollback bookkeeping.
 *
 * Deliberately pure and free of Electron so it can be unit-tested directly -
 * LicenseManager reaches DPAPI through the receipt store, which makes the class
 * itself awkward to exercise, and this is the arithmetic that actually decides
 * whether a paying customer keeps working.
 *
 * The high-water-mark records the latest instant the app has ever observed.
 * Expiry is judged against max(wall clock, mark), so winding the system clock
 * backwards cannot revive a receipt that has already died.
 */

export interface HighWaterMark {
  /** The mark to reason with on this pass. */
  effectiveHwmMs: number;
  /** The mark to persist. Equal to the stored one when nothing changed. */
  nextHwmMs: number;
}

/**
 * Advance the mark, bounded above by `ceilingMs` - the instant past which the
 * receipt in hand is already dead.
 *
 * The ceiling is the whole point. A mark beyond it proves nothing extra, since
 * any value past exp+grace refuses the receipt anyway, but it DOES outlive the
 * clock error that produced it. Before this bound existed, one launch under a
 * system clock set months ahead wrote that bogus instant to disk for good:
 * correcting the clock did not help, and neither did issuing a fresh licence
 * key, because every path that touched the mark was a Math.max. The customer
 * was permanently locked out with no in-app remedy.
 *
 * Clamping the STORED value too (not just the new one) is what heals a machine
 * already poisoned by an older build.
 */
/**
 * Offline grace for a receipt, by plan.
 *
 * Grace exists so a PAYING customer is not cut off by a flaky connection. The
 * free trial gets none: with the standard 14-day grace, a 10-day trial would
 * quietly become 24 days for anyone who simply unplugged the network.
 */
export function graceMsForPlan(plan: string | null, defaultGraceMs: number): number {
  return plan === 'trial' ? 0 : defaultGraceMs;
}

export function highWaterMark(storedHwmMs: number, wallMs: number, ceilingMs: number): HighWaterMark {
  const effectiveHwmMs = Math.min(storedHwmMs, ceilingMs);
  const nextHwmMs = Math.min(Math.max(effectiveHwmMs, wallMs), ceilingMs);
  return { effectiveHwmMs, nextHwmMs };
}
