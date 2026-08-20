import forge from 'node-forge';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { certAddresses } from './interfaces.ts';

/**
 * Local CA and IP-SAN leaf certificate.
 *
 * The phone cannot use its camera or microphone over plain HTTP:
 * `http://192.168.1.36` is not a secure origin, so Android Chrome leaves
 * `navigator.mediaDevices` undefined outright. Serving HTTPS with a
 * locally-trusted CA is the only way to get a capture-capable phone on a LAN.
 *
 * Two details that are easy to get wrong and fail silently:
 *  - The address must be an iPAddress SAN entry (type 7), not a dNSName.
 *    Chrome ignores CN entirely and matches only SAN.
 *  - RSA-2048, not EC. Whether Android's user-store certificate installer
 *    accepts an EC CA is unverified; RSA is accepted everywhere.
 *
 * Verified working on Android Chrome 151: isSecureContext true, camera and
 * microphone both open.
 *
 * Pure JS on purpose - this machine has no OpenSSL and no C compiler.
 */

const KEY_BITS = 2048;
const LEAF_DAYS = 397;
const CA_DAYS = 3650;

export interface CertBundle {
  caPem: string;
  certPem: string;
  keyPem: string;
  addresses: string[];
  /** True when the leaf was regenerated because the address set moved. */
  regenerated: boolean;
}

function serial(): string {
  // Leading 00 keeps the integer positive; a set high bit reads as negative.
  return '00' + forge.util.bytesToHex(forge.random.getBytesSync(16));
}

function validity(days: number) {
  // Backdate an hour: a phone with a slightly fast clock otherwise rejects a
  // certificate minted seconds ago as not-yet-valid.
  const notBefore = new Date(Date.now() - 3_600_000);
  const notAfter = new Date(notBefore.getTime() + days * 86_400_000);
  return { notBefore, notAfter };
}

function createCA() {
  const keys = forge.pki.rsa.generateKeyPair(KEY_BITS);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = serial();
  Object.assign(cert.validity, validity(CA_DAYS));

  const attrs = [
    { name: 'commonName', value: 'Interview Copilot Local CA' },
    { name: 'organizationName', value: 'Interview Copilot' },
  ];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.setExtensions([
    { name: 'basicConstraints', cA: true, critical: true },
    { name: 'keyUsage', keyCertSign: true, cRLSign: true, critical: true },
    { name: 'subjectKeyIdentifier' },
  ]);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  return { cert, key: keys.privateKey };
}

function createLeaf(
  ca: { cert: forge.pki.Certificate; key: forge.pki.rsa.PrivateKey },
  ips: string[],
) {
  const keys = forge.pki.rsa.generateKeyPair(KEY_BITS);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = serial();
  Object.assign(cert.validity, validity(LEAF_DAYS));

  cert.setSubject([
    { name: 'commonName', value: ips.find((i) => i !== '127.0.0.1') ?? 'localhost' },
  ]);
  cert.setIssuer(ca.cert.subject.attributes);
  cert.setExtensions([
    { name: 'basicConstraints', cA: false, critical: true },
    { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, critical: true },
    { name: 'extKeyUsage', serverAuth: true },
    {
      name: 'subjectAltName',
      // type 7 = iPAddress. Using type 2 (dNSName) here silently fails to match.
      altNames: [...ips.map((ip) => ({ type: 7, ip })), { type: 2, value: 'localhost' }],
    },
    { name: 'subjectKeyIdentifier' },
  ]);
  cert.sign(ca.key, forge.md.sha256.create());
  return { cert, key: keys.privateKey };
}

/**
 * The CA is cached forever so the phone installs it exactly once. The leaf is
 * regenerated whenever the machine's address set changes - which happens on
 * every network switch, and would otherwise produce a cert that no longer
 * matches the address on the QR code.
 */
export function ensureCerts(certDir: string): CertBundle {
  mkdirSync(certDir, { recursive: true });
  const p = (f: string) => join(certDir, f);
  const ips = certAddresses();

  let ca: { cert: forge.pki.Certificate; key: forge.pki.rsa.PrivateKey };
  if (existsSync(p('ca.crt')) && existsSync(p('ca.key'))) {
    ca = {
      cert: forge.pki.certificateFromPem(readFileSync(p('ca.crt'), 'utf8')),
      key: forge.pki.privateKeyFromPem(readFileSync(p('ca.key'), 'utf8')) as forge.pki.rsa.PrivateKey,
    };
  } else {
    ca = createCA();
    writeFileSync(p('ca.crt'), forge.pki.certificateToPem(ca.cert));
    writeFileSync(p('ca.key'), forge.pki.privateKeyToPem(ca.key));
  }

  const stamp = ips.join(',');
  const stale =
    !existsSync(p('server.crt')) ||
    !existsSync(p('.ips')) ||
    readFileSync(p('.ips'), 'utf8') !== stamp;

  if (stale) {
    const leaf = createLeaf(ca, ips);
    writeFileSync(p('server.crt'), forge.pki.certificateToPem(leaf.cert));
    writeFileSync(p('server.key'), forge.pki.privateKeyToPem(leaf.key));
    writeFileSync(p('.ips'), stamp);
  }

  return {
    caPem: readFileSync(p('ca.crt'), 'utf8'),
    certPem: readFileSync(p('server.crt'), 'utf8'),
    keyPem: readFileSync(p('server.key'), 'utf8'),
    addresses: ips,
    regenerated: stale,
  };
}
