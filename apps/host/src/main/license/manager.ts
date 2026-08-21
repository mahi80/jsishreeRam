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
import { verifyReceipt } from './receipt.ts';
import { activateLicense, type ActivateResult } from './activate.ts';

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
}

export class LicenseManager {
  private readonly store: ReceiptStore;
  private readonly fp: string;
  private licensedFlag = false;
  private plan: string | null = null;
  private offlineGrace = false;
  private message: string | null = null;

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
      this.setUnlicensed(`Enter your licence key to activate this machine. Need one? Contact ${SUPPORT}.`);
      return;
    }

    const wall = Date.now();
    const effectiveNow = Math.max(wall, stored.hwmMs);
    const rolledBack = wall < stored.hwmMs - CLOCK_SKEW_MS;
    // Advance and persist the high-water-mark; it only ever moves forward.
    if (wall > stored.hwmMs) this.store.save({ receipt: stored.receipt, hwmMs: wall });
    if (rolledBack) this.log('licence: system clock moved backwards - will re-verify online');

    const result = verifyReceipt(stored.receipt, LICENSE_CONFIG.publicKeyRawB64, {
      nowMs: effectiveNow,
      machineFp: this.fp,
      graceMs: LICENSE_CONFIG.graceMs,
    });

    if (!result.ok) {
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
    this.message = result.stale ? 'Licensed (offline). Will re-verify when back online.' : null;
    this.log(`licence OK${result.stale ? ' (offline grace)' : ''}`);
    // Refresh online if the receipt is stale OR the clock was wound back, so a
    // revoked licence cannot be kept alive indefinitely by clock games.
    if (result.stale || rolledBack) void this.tryRenew(stored.receipt);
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

  /** Persist a receipt while advancing the high-water-mark monotonically. */
  private persistReceipt(receipt: string): void {
    const prev = this.store.load();
    const iatMs = (this.iatFrom(receipt) ?? 0) * 1000;
    const hwmMs = Math.max(prev?.hwmMs ?? 0, Date.now(), iatMs);
    this.store.save({ receipt, hwmMs });
  }

  private licenseIdFrom(receipt: string): string | null {
    return this.field(receipt, 'licenseId');
  }

  private iatFrom(receipt: string): number | null {
    const v = this.field(receipt, 'iat');
    return typeof v === 'number' ? v : null;
  }

  private field(receipt: string, key: 'licenseId'): string | null;
  private field(receipt: string, key: 'iat'): number | null;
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
    this.message = message;
  }
}
