/**
 * Persists the activation receipt plus an anti-rollback high-water-mark,
 * DPAPI-encrypted (mirroring SecretStore). A receipt is not secret (it is
 * signed, not confidential), but encrypting it with the machine-bound DPAPI key
 * means a copied blob will not decrypt on another machine - a second layer
 * behind the fingerprint check in the receipt.
 *
 * `hwmMs` is the greatest wall-clock time the app has ever observed. The manager
 * uses max(Date.now(), hwmMs) for all expiry math so that winding the OS clock
 * backwards cannot revive an expired/revoked licence or extend the offline
 * window. It only ever moves forward.
 */
import { safeStorage } from 'electron';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export interface StoredLicense {
  receipt: string;
  /** High-water-mark of wall-clock time ever seen, unix ms. Monotonic. */
  hwmMs: number;
}

export class ReceiptStore {
  constructor(private readonly file: string) {}

  load(): StoredLicense | null {
    if (!existsSync(this.file)) return null;
    try {
      if (!safeStorage.isEncryptionAvailable()) return null;
      const raw = readFileSync(this.file);
      const parsed = JSON.parse(safeStorage.decryptString(raw)) as Partial<StoredLicense>;
      if (typeof parsed.receipt !== 'string') return null;
      return { receipt: parsed.receipt, hwmMs: typeof parsed.hwmMs === 'number' ? parsed.hwmMs : 0 };
    } catch {
      // A blob from another machine/user cannot be decrypted - treat as absent.
      return null;
    }
  }

  save(state: StoredLicense): void {
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error('Windows credential encryption (DPAPI) is unavailable; cannot store the licence.');
    }
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, safeStorage.encryptString(JSON.stringify(state)));
  }
}
