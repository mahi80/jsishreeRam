/**
 * Generate the Ed25519 licence keypair.
 *
 *   node scripts/gen-keypair.mjs
 *
 * Prints two values:
 *   - SIGNING_KEY_PKCS8  -> the Worker secret (keep PRIVATE, never in the app)
 *   - PUBLIC_KEY_RAW_B64 -> paste into apps/host/src/main/license/config.ts
 *
 * Run this ONCE. If you regenerate, every already-issued licence stops
 * verifying (the public key in shipped apps no longer matches), so treat the
 * private key like any other production secret.
 */
import { generateKeyPairSync } from 'node:crypto';

const { publicKey, privateKey } = generateKeyPairSync('ed25519');

const pkcs8B64 = privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64');
const jwk = publicKey.export({ format: 'jwk' });
const rawPubB64 = Buffer.from(jwk.x, 'base64url').toString('base64');

console.log('\n=== Ed25519 licence keypair (generated once) ===\n');
console.log('1) Worker secret — run:');
console.log('     npx wrangler secret put SIGNING_KEY_PKCS8');
console.log('   and paste this when prompted (PRIVATE — never commit, never ship):\n');
console.log('   ' + pkcs8B64 + '\n');
console.log('2) App config — paste into apps/host/src/main/license/config.ts,');
console.log('   as publicKeyRawB64 (safe to embed in the shipped app):\n');
console.log('   ' + rawPubB64 + '\n');
console.log('=================================================\n');
