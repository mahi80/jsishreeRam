/**
 * A stable, opaque per-machine fingerprint used to bind a licence to one
 * computer. It is a salted SHA-256, so the raw machine identifier never leaves
 * the device - the Worker only ever sees the hash.
 *
 * Primary source: Windows MachineGuid
 * (HKLM\SOFTWARE\Microsoft\Cryptography\MachineGuid), a per-Windows-install id.
 * Reinstalling Windows changes it, which for licensing counts as a new machine -
 * acceptable and expected.
 *
 * Fallback: if the registry read fails, a random id is generated once and
 * persisted next to the app data, so the fingerprint is at least stable for
 * this install. Weaker than MachineGuid (a copied data dir would carry the id),
 * but the DPAPI-bound receipt store already resists being moved between users.
 */
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const SALT = 'jaishreeram-fp-v1:';

function readMachineGuid(): string | null {
  try {
    const out = execFileSync(
      'reg',
      ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'],
      { encoding: 'utf8', windowsHide: true, timeout: 5_000 },
    );
    const m = out.match(/MachineGuid\s+REG_SZ\s+([0-9a-fA-F-]{10,})/);
    return m?.[1]?.trim() ?? null;
  } catch {
    return null;
  }
}

function readOrCreateFallback(fallbackFile: string): string {
  try {
    if (existsSync(fallbackFile)) {
      const v = readFileSync(fallbackFile, 'utf8').trim();
      if (v) return v;
    }
    const id = randomUUID();
    mkdirSync(dirname(fallbackFile), { recursive: true });
    writeFileSync(fallbackFile, id, 'utf8');
    return id;
  } catch {
    // Last resort: a per-process id. Licensing will simply prompt again next
    // launch rather than crash - a poor experience, but never a hard failure.
    return randomUUID();
  }
}

let cached: string | null = null;

/** 32-hex-char fingerprint for this machine. Cached for the process lifetime. */
export function machineFingerprint(fallbackFile: string): string {
  if (cached) return cached;
  const base = readMachineGuid() ?? readOrCreateFallback(fallbackFile);
  cached = createHash('sha256').update(SALT + base).digest('hex').slice(0, 32);
  return cached;
}
