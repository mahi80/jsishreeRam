/**
 * Activation-receipt verification. PURE and dependency-free (only node:crypto)
 * so it is unit-testable without Electron, a network, or the licence server.
 *
 * The flow this belongs to:
 *   1. The Cloudflare Worker is the single authority. On /activate it binds a
 *      licence key to one machine fingerprint (first come, recorded in KV) and
 *      returns a RECEIPT signed with the Ed25519 private key.
 *   2. The app stores that receipt and, on every launch, verifies it OFFLINE
 *      against the embedded public key. No network is needed again until the
 *      receipt's `exp` passes, at which point the app silently re-activates -
 *      which is also how revocation eventually takes effect.
 *
 * A receipt is `base64url(payloadJson) + "." + base64url(signature)`, where the
 * signature is over the UTF-8 bytes of the base64url payload string. The Worker
 * signs exactly those bytes; keep the two in lock-step if either side changes.
 */
import { createPublicKey, verify as edVerify, type KeyObject } from 'node:crypto';

export interface ReceiptPayload {
  /** Format version, so a future change can be detected rather than misparsed. */
  v: number;
  /** The licence key this receipt vouches for. */
  licenseId: string;
  /** Machine fingerprint the licence is bound to. Must match THIS machine. */
  fp: string;
  /** Optional plan label, purely informational for the UI. */
  plan?: string;
  /** Issued-at, unix seconds. */
  iat: number;
  /** Re-check-after, unix seconds. Past this the app should re-activate online. */
  exp: number;
}

export type VerifyResult =
  | { ok: true; payload: ReceiptPayload; stale: boolean }
  | { ok: false; reason: 'malformed' | 'bad-signature' | 'wrong-machine' | 'expired' };

export interface VerifyOptions {
  /** Current time, unix MILLISECONDS. */
  nowMs: number;
  /** This machine's fingerprint (see fingerprint.ts). */
  machineFp: string;
  /**
   * How long past `exp` the receipt still counts as valid while offline, so a
   * user with no internet is not locked out the moment a receipt goes stale.
   * Beyond this window a fresh online activation is required.
   */
  graceMs: number;
}

function publicKeyFromRaw(rawB64: string): KeyObject {
  const raw = Buffer.from(rawB64, 'base64');
  if (raw.length !== 32) throw new Error('licence public key must be 32 raw bytes');
  return createPublicKey({
    key: { kty: 'OKP', crv: 'Ed25519', x: raw.toString('base64url') },
    format: 'jwk',
  });
}

function isPayload(v: unknown): v is ReceiptPayload {
  if (typeof v !== 'object' || v === null) return false;
  const p = v as Record<string, unknown>;
  return (
    typeof p['v'] === 'number' &&
    typeof p['licenseId'] === 'string' &&
    typeof p['fp'] === 'string' &&
    typeof p['iat'] === 'number' &&
    typeof p['exp'] === 'number' &&
    (p['plan'] === undefined || typeof p['plan'] === 'string')
  );
}

/**
 * Verify a receipt string. Returns a discriminated result rather than throwing,
 * because "no valid licence" is an ordinary state the UI must render, not an
 * exception. Signature is checked BEFORE any field is trusted.
 */
export function verifyReceipt(receipt: string, publicKeyRawB64: string, opts: VerifyOptions): VerifyResult {
  const dot = receipt.indexOf('.');
  if (dot <= 0 || dot === receipt.length - 1) return { ok: false, reason: 'malformed' };
  const payloadB64 = receipt.slice(0, dot);
  const sigB64 = receipt.slice(dot + 1);

  let sig: Buffer;
  let payload: unknown;
  try {
    sig = Buffer.from(sigB64, 'base64url');
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  if (!isPayload(payload)) return { ok: false, reason: 'malformed' };

  let signatureOk = false;
  try {
    signatureOk = edVerify(null, Buffer.from(payloadB64, 'utf8'), publicKeyFromRaw(publicKeyRawB64), sig);
  } catch {
    signatureOk = false;
  }
  if (!signatureOk) return { ok: false, reason: 'bad-signature' };

  // Only trust the fingerprint AFTER the signature proves the payload authentic.
  if (payload.fp !== opts.machineFp) return { ok: false, reason: 'wrong-machine' };

  const expMs = payload.exp * 1000;
  if (opts.nowMs > expMs + opts.graceMs) return { ok: false, reason: 'expired' };

  // Past exp but inside the grace window: valid offline, but the caller should
  // try to refresh online when it can.
  const stale = opts.nowMs > expMs;
  return { ok: true, payload, stale };
}
