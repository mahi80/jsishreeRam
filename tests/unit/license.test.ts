import { describe, it, expect } from 'vitest';
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { verifyReceipt } from '../../apps/host/src/main/license/receipt.ts';

/**
 * These tests pin the client-side receipt check. The signing helper below is a
 * faithful stand-in for the Cloudflare Worker: both sign the UTF-8 bytes of the
 * base64url payload string. If you change the receipt format on one side, one
 * of these tests should break.
 */

function makeKeypair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const jwk = publicKey.export({ format: 'jwk' }) as { x: string };
  const publicKeyRawB64 = Buffer.from(jwk.x, 'base64url').toString('base64');
  return { publicKey, privateKey, publicKeyRawB64 };
}

interface Payload {
  v: number;
  licenseId: string;
  fp: string;
  plan?: string;
  iat: number;
  exp: number;
}

function signReceipt(payload: Payload, privateKey: KeyObject): string {
  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = sign(null, Buffer.from(payloadB64, 'utf8'), privateKey);
  return `${payloadB64}.${sig.toString('base64url')}`;
}

const NOW_MS = 1_800_000_000_000;
const NOW_SEC = Math.floor(NOW_MS / 1000);
const FP = 'machine-abc-123';

describe('verifyReceipt', () => {
  it('accepts a fresh, correctly-signed receipt for this machine', () => {
    const { privateKey, publicKeyRawB64 } = makeKeypair();
    const receipt = signReceipt(
      { v: 1, licenseId: 'JSR-AAAA-BBBB-CCCC-DDDD', fp: FP, plan: 'standard', iat: NOW_SEC, exp: NOW_SEC + 3600 },
      privateKey,
    );
    const r = verifyReceipt(receipt, publicKeyRawB64, { nowMs: NOW_MS, machineFp: FP, graceMs: 0 });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.stale).toBe(false);
      expect(r.payload.plan).toBe('standard');
      expect(r.payload.licenseId).toBe('JSR-AAAA-BBBB-CCCC-DDDD');
    }
  });

  it('accepts a stale receipt inside the grace window but flags it stale', () => {
    const { privateKey, publicKeyRawB64 } = makeKeypair();
    const receipt = signReceipt({ v: 1, licenseId: 'x', fp: FP, iat: NOW_SEC - 7200, exp: NOW_SEC - 60 }, privateKey);
    const r = verifyReceipt(receipt, publicKeyRawB64, { nowMs: NOW_MS, machineFp: FP, graceMs: 24 * 3600 * 1000 });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.stale).toBe(true);
  });

  it('rejects a receipt past exp + grace', () => {
    const { privateKey, publicKeyRawB64 } = makeKeypair();
    const receipt = signReceipt({ v: 1, licenseId: 'x', fp: FP, iat: NOW_SEC - 100000, exp: NOW_SEC - 90000 }, privateKey);
    const r = verifyReceipt(receipt, publicKeyRawB64, { nowMs: NOW_MS, machineFp: FP, graceMs: 10_000 });
    expect(r).toEqual({ ok: false, reason: 'expired' });
  });

  it('rejects a receipt bound to a different machine', () => {
    const { privateKey, publicKeyRawB64 } = makeKeypair();
    const receipt = signReceipt({ v: 1, licenseId: 'x', fp: 'some-other-machine', iat: NOW_SEC, exp: NOW_SEC + 3600 }, privateKey);
    const r = verifyReceipt(receipt, publicKeyRawB64, { nowMs: NOW_MS, machineFp: FP, graceMs: 0 });
    expect(r).toEqual({ ok: false, reason: 'wrong-machine' });
  });

  it('rejects a receipt signed by a different key', () => {
    const attacker = makeKeypair();
    const real = makeKeypair();
    const receipt = signReceipt({ v: 1, licenseId: 'x', fp: FP, iat: NOW_SEC, exp: NOW_SEC + 3600 }, attacker.privateKey);
    const r = verifyReceipt(receipt, real.publicKeyRawB64, { nowMs: NOW_MS, machineFp: FP, graceMs: 0 });
    expect(r).toEqual({ ok: false, reason: 'bad-signature' });
  });

  it('rejects a tampered payload (fingerprint swapped after signing)', () => {
    const { privateKey, publicKeyRawB64 } = makeKeypair();
    const receipt = signReceipt({ v: 1, licenseId: 'x', fp: FP, iat: NOW_SEC, exp: NOW_SEC + 3600 }, privateKey);
    const [, sig] = receipt.split('.');
    const forgedPayload = Buffer.from(JSON.stringify({ v: 1, licenseId: 'x', fp: FP, iat: NOW_SEC, exp: NOW_SEC + 999999 })).toString('base64url');
    const forged = `${forgedPayload}.${sig}`;
    const r = verifyReceipt(forged, publicKeyRawB64, { nowMs: NOW_MS, machineFp: FP, graceMs: 0 });
    expect(r).toEqual({ ok: false, reason: 'bad-signature' });
  });

  it('rejects malformed input', () => {
    const { publicKeyRawB64 } = makeKeypair();
    for (const bad of ['', 'no-dot', '.', 'a.', '.b', 'not base64!.also-not']) {
      const r = verifyReceipt(bad, publicKeyRawB64, { nowMs: NOW_MS, machineFp: FP, graceMs: 0 });
      expect(r.ok).toBe(false);
    }
  });
});
