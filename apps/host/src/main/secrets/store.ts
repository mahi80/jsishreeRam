import { app, safeStorage } from 'electron';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ProviderId } from '@ic/core';

/**
 * API key storage, backed by Windows DPAPI through Electron's safeStorage.
 *
 * Rules this file exists to enforce:
 *  - Keys live in the main process only. They never cross IPC, never reach the
 *    renderer, and never reach the phone. The renderer sees a masked summary.
 *  - Never a silent plaintext fallback. If DPAPI is unavailable, that is a
 *    visible error - writing keys in the clear because encryption failed is
 *    exactly the outcome this is meant to prevent.
 *  - The blob is user- and machine-bound. Copying it elsewhere fails to
 *    decrypt, which is correct and must read as "re-enter your keys" rather
 *    than as a crash.
 *
 * keytar is deliberately not used: it was archived in December 2022 and needs
 * native compilation, which this machine cannot do.
 */

export type KeyMap = Partial<Record<ProviderId, string>>;

export interface KeySummary {
  provider: ProviderId;
  present: boolean;
  /** Last four characters only - enough to tell two keys apart, useless if leaked. */
  last4: string | null;
  validatedAt: string | null;
}

interface Stored {
  keys: KeyMap;
  validatedAt: Partial<Record<ProviderId, string>>;
  /** Non-secret, but stored here so all persisted config lives in one place. */
  preferredHotkey?: string;
  /** Whether to run & verify generated code in the backend. Default ON. */
  runCodeChecks?: boolean;
}

export class SecretStore {
  private cache: Stored = { keys: {}, validatedAt: {} };
  private loaded = false;

  constructor(private readonly file = join(app.getPath('userData'), 'secrets.enc')) {}

  /**
   * One-time import from a plaintext config file so keys can be pasted ONCE
   * into a file the user controls, rather than re-typed into the UI. Any key
   * found is copied into DPAPI-encrypted storage and the plaintext file is
   * then IGNORED on future runs (the encrypted copy wins). We do not delete
   * the file - that is the user's to manage - but we warn, because a plaintext
   * key on disk is exactly what the secure store exists to avoid.
   *
   * The file lives next to the app data so it is easy to find:
   *   %APPDATA%\interview-copilot\keys.json   e.g. { "anthropic": "...", "groq": "...", "openai": "..." }
   */
  importFromFile(
    path: string,
    readJson: (p: string) => Partial<Record<ProviderId, string>> | null,
    warn: (msg: string) => void,
  ): number {
    this.load();
    const parsed = readJson(path);
    if (!parsed) return 0;
    let imported = 0;
    for (const [provider, value] of Object.entries(parsed) as [ProviderId, string][]) {
      // Only import a key we do not already hold - the encrypted store is the
      // source of truth once populated, so a stale file cannot clobber it.
      if (value && value.trim() && !this.cache.keys[provider]) {
        this.set(provider, value);
        imported++;
      }
    }
    if (imported > 0) {
      warn(
        `imported ${imported} key(s) from ${path} into encrypted storage. ` +
          'You can now delete that plaintext file - the keys are saved securely.',
      );
    }
    return imported;
  }

  private assertAvailable(): void {
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error(
        'Windows credential encryption (DPAPI) is unavailable, so API keys cannot be stored safely. ' +
          'Keys will not be saved to disk.',
      );
    }
  }

  load(): void {
    if (this.loaded) return;
    this.loaded = true;
    if (!existsSync(this.file)) return;
    try {
      this.assertAvailable();
      const raw = readFileSync(this.file);
      this.cache = JSON.parse(safeStorage.decryptString(raw)) as Stored;
    } catch {
      // A blob from another user or machine cannot be decrypted. That is
      // expected, not corruption - start empty and let the user re-enter.
      this.cache = { keys: {}, validatedAt: {} };
    }
  }

  private persist(): void {
    this.assertAvailable();
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, safeStorage.encryptString(JSON.stringify(this.cache)));
  }

  /** Main-process only. Never expose this over IPC. */
  get(provider: ProviderId): string | undefined {
    this.load();
    return this.cache.keys[provider];
  }

  all(): KeyMap {
    this.load();
    return { ...this.cache.keys };
  }

  set(provider: ProviderId, key: string, validatedAt = new Date().toISOString()): void {
    this.load();
    const trimmed = key.trim();
    if (!trimmed) {
      delete this.cache.keys[provider];
      delete this.cache.validatedAt[provider];
    } else {
      this.cache.keys[provider] = trimmed;
      this.cache.validatedAt[provider] = validatedAt;
    }
    this.persist();
  }

  preferredHotkey(): string | undefined {
    this.load();
    return this.cache.preferredHotkey;
  }

  setPreferredHotkey(accel: string): void {
    this.load();
    this.cache.preferredHotkey = accel;
    this.persist();
  }

  /** Backend code verification is ON by default; the user can turn it off. */
  runCodeChecksEnabled(): boolean {
    this.load();
    return this.cache.runCodeChecks ?? true;
  }

  setRunCodeChecks(on: boolean): void {
    this.load();
    this.cache.runCodeChecks = on;
    this.persist();
  }

  clear(provider: ProviderId): void {
    this.set(provider, '');
  }

  /** The only shape that may cross the IPC boundary. */
  summary(providers: ProviderId[]): KeySummary[] {
    this.load();
    return providers.map((p) => {
      const k = this.cache.keys[p];
      return {
        provider: p,
        present: !!k,
        last4: k ? k.slice(-4) : null,
        validatedAt: this.cache.validatedAt[p] ?? null,
      };
    });
  }
}

/**
 * Strips anything key-shaped from a string before it reaches a log file.
 * Wrap every logger call with this - a key in a crash report is a key on a
 * pastebin.
 */
export function redactSecrets(input: string): string {
  return input
    .replace(/sk-ant-[A-Za-z0-9_-]{20,}/g, 'sk-ant-***REDACTED***')
    .replace(/gsk_[A-Za-z0-9]{30,}/g, 'gsk_***REDACTED***')
    .replace(/AIza[0-9A-Za-z_-]{30,}/g, 'AIza***REDACTED***')
    .replace(/Bearer\s+[A-Za-z0-9._-]{20,}/gi, 'Bearer ***REDACTED***');
}
