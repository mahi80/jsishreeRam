/**
 * Ties the licence pieces together and answers one question for the rest of the
 * app: is this copy licensed right now? Everything else (gating sessions,
 * screenshots, pairing, the phone frame path) reads `licensed` off this.
 *
 * Enforcement is deliberately fail-CLOSED when licensing is enabled: an
 * unverifiable or missing receipt means unlicensed. But when licensing is not
 * configured at all (dev builds, see config.ts), it is fail-OPEN - the app runs
 * unlocked so you are never shut out of your own development build.
 *
 * Anti-rollback: all expiry math uses a monotonic effective clock,
 * max(Date.now(), high-water-mark). Winding the OS clock back cannot revive an
 * expired/revoked licence or extend the offline window. A detected backward
 * jump also forces an online re-check. The residual limit (a machine kept
 * permanently offline with a clock frozen at activation time) is inherent to
 * offline licensing and documented in LICENSING.md.
 */
import { join } from 'node:path';
import { LICENSE_CONFIG } from './config.ts';
import { machineFingerprint } from './fingerprint.ts';
import { ReceiptStore } from './store.ts';
import { graceMsForPlan, highWaterMark } from './clock.ts';
import { verifyReceipt } from './receipt.ts';
import { activateLicense, requestTrial, type ActivateResult } from './activate.ts';

const DAY_MS = 86_400_000;

/** A wall-clock jump backwards larger than this is treated as clock tampering. */
const CLOCK_SKEW_MS = 60 * 60 * 1000;

/** Where users are told to go for a new/renewed licence key. */
const SUPPORT = 'kmsb80@gmail.com';

export interface LicenseStatus {
  /** Is licensing enforced in this build at all? */
  enabled: boolean;
  /** Is the app currently allowed to run its gated features? */
  licensed: boolean;
  /** Shown to the user for support / activation. */
  machineId: string;
  plan: string | null;
  /** True while running on a grace-period (stale) receipt. */
  offlineGrace: boolean;
  /** Human-readable note for the gate UI (e.g. why it is locked). */
  message: string | null;
  /**
   * Days left on the built-in free trial, or null when not on one.
   *
   * Exposed as a NUMBER rather than left inside `message`, because the panel
   * only renders `message` while the app is LOCKED - so a trial user, who is
   * licensed, saw a plain "licensed" badge and no hint that a clock was
   * running. The one thing a trial user needs to know was the one thing not
   * on screen.
   */
  trialDaysLeft: number | null;
}

export class LicenseManager {
  private readonly store: ReceiptStore;
  private readonly fp: string;
  private licensedFlag = false;
  private plan: string | null = null;
  private offlineGrace = false;
  private message: string | null = null;
  private trialDaysLeft: number | null = null;

  constructor(
    userDataDir: string,
    private readonly log: (m: string) => void,
  ) {
    this.store = new ReceiptStore(join(userDataDir, 'license.enc'));
    this.fp = machineFingerprint(join(userDataDir, '.machine-id'));
  }

  get enabled(): boolean {
    return LICENSE_CONFIG.enabled;
  }

  get licensed(): boolean {
    // Not enforcing? Always allowed.
    return !this.enabled || this.licensedFlag;
  }

  get machineId(): string {
    return this.fp;
  }

  status(): LicenseStatus {
    return {
      enabled: this.enabled,
      licensed: this.licensed,
      machineId: this.fp,
      plan: this.plan,
      offlineGrace: this.offlineGrace,
      message: this.message,
      trialDaysLeft: this.trialDaysLeft,
    };
  }

  /**
   * Re-evaluate the stored receipt against the monotonic effective clock. Call
   * at boot and periodically. A stale (past-exp, in-grace) or clock-rolled-back
   * receipt triggers a best-effort online refresh, but the app stays usable
   * meanwhile if still inside grace.
   */
  async refresh(): Promise<void> {
    if (!this.enabled) {
      this.licensedFlag = true;
      this.message = null;
      return;
    }
    const stored = this.store.load();
    if (!stored) {
      // Nothing stored: offer the built-in free trial. The server decides
      // whether this machine still has one, so a fresh install on a machine
      // that already used its trial gets nothing.
      this.setUnlicensed('Starting your free trial...');
      await this.tryTrial();
      return;
    }

    const wall = Date.now();
    // The high-water-mark only ever moves FORWARD - that is what stops the
    // clock being wound back to revive a dead receipt - but it must never be
    // recorded ABOVE the instant this receipt is already dead. Past that line
    // the mark proves nothing extra (any value beyond exp+grace refuses the
    // receipt anyway) while it does outlive the clock error that produced it.
    //
    // Without the ceiling, ONE launch under a clock set months ahead wrote that
    // bogus instant to disk permanently: correcting the clock did not help, and
    // neither did issuing a brand-new key, because every path that could lower
    // the mark was a Math.max. The customer was locked out for good with no
    // in-app remedy. Clamping on READ as well as on write also heals an install
    // that was already poisoned by a build without this fix.
    // A TRIAL receipt gets no offline grace. Grace exists so a paying customer
    // is not cut off by a flaky connection; extending it to the trial would
    // silently turn 10 free days into 10 + the 14-day grace.
    const isTrial = this.planFrom(stored.receipt) === 'trial';
    const graceMs = graceMsForPlan(this.planFrom(stored.receipt), LICENSE_CONFIG.graceMs);

    const { effectiveHwmMs, nextHwmMs } = highWaterMark(
      stored.hwmMs,
      wall,
      this.deadOnMs(stored.receipt, graceMs),
    );
    const effectiveNow = Math.max(wall, effectiveHwmMs);
    const rolledBack = wall < effectiveHwmMs - CLOCK_SKEW_MS;
    if (nextHwmMs !== stored.hwmMs) this.store.save({ receipt: stored.receipt, hwmMs: nextHwmMs });
    if (rolledBack) this.log('licence: system clock moved backwards - will re-verify online');

    const result = verifyReceipt(stored.receipt, LICENSE_CONFIG.publicKeyRawB64, {
      nowMs: effectiveNow,
      machineFp: this.fp,
      graceMs,
    });

    if (!result.ok) {
      if (isTrial) {
        // Ask the server whether this machine still has trial left. It answers
        // from ITS clock and ITS record of when the trial began, so this is the
        // only thing that decides - not anything on this machine.
        await this.tryTrial();
        return;
      }
      const why =
        result.reason === 'wrong-machine'
          ? `This licence is registered to a different machine. Contact ${SUPPORT} to move it.`
          : result.reason === 'expired'
            ? `Your licence has expired. Contact ${SUPPORT} for a new licence key.`
            : `Your licence could not be verified. Please re-activate, or contact ${SUPPORT}.`;
      this.setUnlicensed(why);
      if (result.reason === 'expired') void this.tryRenew(stored.receipt);
      return;
    }

    this.licensedFlag = true;
    this.plan = result.payload.plan ?? null;
    this.offlineGrace = result.stale;
    if (isTrial) {
      this.message = this.trialMessage(result.payload.exp, effectiveNow);
    } else {
      // A real licence is not a trial - clear any countdown left from one.
      this.trialDaysLeft = null;
      this.message = result.stale ? 'Licensed (offline). Will re-verify when back online.' : null;
    }
    this.log(`licence OK${isTrial ? ' (trial)' : ''}${result.stale ? ' (offline grace)' : ''}`);
    // Refresh online if the receipt is stale OR the clock was wound back, so a
    // revoked licence cannot be kept alive indefinitely by clock games. A trial
    // re-checks against /trial instead, which is where its clock lives.
    if (result.stale || rolledBack) {
      if (isTrial) void this.tryTrial();
      else void this.tryRenew(stored.receipt);
    }
  }

  /**
   * Activate a freshly entered licence key against the Worker. On success the
   * receipt is stored and the app becomes licensed immediately.
   */
  async activate(licenseKey: string): Promise<ActivateResult> {
    if (!this.enabled) return { ok: true, receipt: '' };
    const result = await activateLicense(LICENSE_CONFIG.activationUrl, licenseKey, this.fp);
    if (result.ok) {
      this.persistReceipt(result.receipt);
      await this.refresh();
      this.log('licence activated for this machine');
    } else {
      this.log(`activation failed: ${result.code}`);
    }
    return result;
  }

  /**
   * Ask the Worker for a free-trial receipt for this machine.
   *
   * The server owns the trial clock: it records when this fingerprint FIRST
   * asked and never rewrites that, so wiping the app's local state, reinstalling
   * it, or changing the system clock buys nothing. Every receipt it hands back
   * expires no later than the original trial end.
   */
  private async tryTrial(): Promise<void> {
    const r = await requestTrial(LICENSE_CONFIG.activationUrl, this.fp);
    if (!r.ok) {
      if (r.code === 'trial-expired') {
        this.setUnlicensed(
          `Your free trial has ended. Email the Machine ID below to ${SUPPORT} for a licence key.`,
        );
      } else {
        // Offline or a server hiccup. Say so honestly rather than implying the
        // trial is over - and leave the door open for a key they already have.
        this.setUnlicensed(`${r.message} Already have a licence key? Enter it below.`);
      }
      return;
    }

    this.persistReceipt(r.receipt);
    const v = verifyReceipt(r.receipt, LICENSE_CONFIG.publicKeyRawB64, {
      nowMs: Date.now(),
      machineFp: this.fp,
      graceMs: 0,
    });
    if (!v.ok) {
      this.setUnlicensed(`Your free trial could not be verified. Contact ${SUPPORT}.`);
      return;
    }
    this.licensedFlag = true;
    this.plan = 'trial';
    this.offlineGrace = false;
    this.message = this.trialMessage(v.payload.exp, Date.now());
    this.log('free trial active');
  }

  /** "Free trial - N days left." Days are rounded up, so day one reads as the full term. */
  private trialMessage(expSec: number, nowMs: number): string {
    const left = Math.max(0, Math.ceil((expSec * 1000 - nowMs) / DAY_MS));
    this.trialDaysLeft = left;
    return `Free trial - ${left} ${left === 1 ? 'day' : 'days'} left. Email ${SUPPORT} to buy a licence.`;
  }

  /** Best-effort silent renewal from a stored receipt's embedded licence id. */
  private async tryRenew(receipt: string): Promise<void> {
    const licenseId = this.licenseIdFrom(receipt);
    if (!licenseId) return;
    const result = await activateLicense(LICENSE_CONFIG.activationUrl, licenseId, this.fp);
    if (!result.ok) {
      // The server DEFINITIVELY rejected it (expired / revoked / now on another
      // machine): lock immediately rather than coasting through offline grace,
      // so an expired licence stops the app at its term, not weeks later.
      // 'offline'/'server' are transient - leave grace intact for genuine
      // offline use.
      if (result.code === 'expired' || result.code === 'revoked' || result.code === 'in-use') {
        this.setUnlicensed(`${result.message} Contact ${SUPPORT} for a new licence key.`);
      }
      return;
    }
    this.persistReceipt(result.receipt);
    const wall = Date.now();
    const stored = this.store.load();
    const effectiveNow = Math.max(wall, stored?.hwmMs ?? 0);
    const v = verifyReceipt(result.receipt, LICENSE_CONFIG.publicKeyRawB64, {
      nowMs: effectiveNow,
      machineFp: this.fp,
      graceMs: LICENSE_CONFIG.graceMs,
    });
    if (v.ok) {
      this.licensedFlag = true;
      this.plan = v.payload.plan ?? null;
      this.offlineGrace = false;
      this.message = null;
      this.log('licence renewed online');
    } else {
      // The server refused to re-issue (e.g. revoked). Lock now rather than
      // waiting for the old receipt's grace to run out.
      this.setUnlicensed(`This licence is no longer valid. Contact ${SUPPORT} for a new licence key.`);
    }
  }

  /**
   * Persist a receipt while advancing the high-water-mark monotonically - and
   * never above the point where THIS receipt is already dead.
   *
   * The clamp is required here too, not just in refresh(): the Date.now() term
   * would otherwise re-poison the mark on the very next renewal while a wrong
   * clock is still set, which is what made the "just mint them a new key"
   * support remedy fail.
   */
  private persistReceipt(receipt: string): void {
    const prev = this.store.load();
    const iatMs = (this.iatFrom(receipt) ?? 0) * 1000;
    // Trial receipts get no grace, so their ceiling is exp itself.
    const graceMs = graceMsForPlan(this.planFrom(receipt), LICENSE_CONFIG.graceMs);
    const hwmMs = Math.min(
      Math.max(prev?.hwmMs ?? 0, Date.now(), iatMs),
      this.deadOnMs(receipt, graceMs),
    );
    this.store.save({ receipt, hwmMs });
  }

  /**
   * One millisecond past the last instant this receipt can be honoured, i.e.
   * the highest high-water-mark that is still evidence rather than guesswork.
   */
  private deadOnMs(receipt: string, graceMs: number): number {
    const exp = this.expFrom(receipt);
    // MAX_SAFE_INTEGER rather than Infinity on purpose: JSON.stringify(Infinity)
    // is `null`, and store.load() reads a non-number back as 0 - which would
    // silently reset the mark and open the rollback hole this guards.
    if (exp === null) return Number.MAX_SAFE_INTEGER;
    return exp * 1000 + graceMs + 1;
  }

  private planFrom(receipt: string): string | null {
    return this.field(receipt, 'plan');
  }

  private licenseIdFrom(receipt: string): string | null {
    return this.field(receipt, 'licenseId');
  }

  private iatFrom(receipt: string): number | null {
    const v = this.field(receipt, 'iat');
    return typeof v === 'number' ? v : null;
  }

  private expFrom(receipt: string): number | null {
    const v = this.field(receipt, 'exp');
    return typeof v === 'number' ? v : null;
  }

  private field(receipt: string, key: 'licenseId' | 'plan'): string | null;
  private field(receipt: string, key: 'iat' | 'exp'): number | null;
  private field(receipt: string, key: string): string | number | null {
    try {
      const payloadB64 = receipt.slice(0, receipt.indexOf('.'));
      const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as Record<string, unknown>;
      const v = payload[key];
      return typeof v === 'string' || typeof v === 'number' ? v : null;
    } catch {
      return null;
    }
  }

  private setUnlicensed(message: string): void {
    this.licensedFlag = false;
    this.plan = null;
    this.offlineGrace = false;
    this.trialDaysLeft = null;
    this.message = message;
  }
}
