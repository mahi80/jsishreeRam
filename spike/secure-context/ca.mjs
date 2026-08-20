// Local CA + IP-SAN leaf generation. Pure JS (node-forge) — no OpenSSL, no MSVC.
// This is the prototype for apps/host/src/main/net/tls.ts.
import forge from 'node-forge';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';

const pki = forge.pki;
const CERT_DIR = join(process.cwd(), 'certs');

// RSA-2048 deliberately, not EC P-256: whether Android's user-store installer
// accepts an EC CA is unverified, and RSA is universally accepted.
const KEY_BITS = 2048;

// 397 days. Chrome's 398-day cap applies to publicly-trusted certs, not
// user-installed roots, but staying under it costs nothing.
const LEAF_DAYS = 397;
const CA_DAYS = 3650;

function serial() {
  // Leading 00 keeps the integer positive; a high bit set reads as negative.
  return '00' + forge.util.bytesToHex(forge.random.getBytesSync(16));
}

function validity(days) {
  const notBefore = new Date(Date.now() - 60 * 60 * 1000); // backdate 1h for phone clock skew
  const notAfter = new Date(notBefore.getTime() + days * 24 * 60 * 60 * 1000);
  return { notBefore, notAfter };
}

/** Every IPv4 a phone could plausibly reach us on, best candidate first. */
export function lanAddresses() {
  const skip = /^(vEthernet|WSL|Loopback|Bluetooth|VirtualBox|VMware|Hyper-V|TAP-Windows|OpenVPN|Npcap|ZeroTier|Tailscale)/i;
  const out = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    if (skip.test(name)) continue;
    for (const a of addrs ?? []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      if (a.address.startsWith('169.254.')) continue; // APIPA: link-local, never routable
      if (a.address.startsWith('172.2') || a.address.startsWith('172.3')) {
        // 172.16/12 is where WSL and Docker live. Keep it, but rank it last.
        out.push({ name, address: a.address, rank: 2 });
        continue;
      }
      const rank = a.address.startsWith('192.168.') ? 0 : 1;
      out.push({ name, address: a.address, rank });
    }
  }
  out.sort((x, y) => x.rank - y.rank);
  return out;
}

function createCA() {
  const keys = pki.rsa.generateKeyPair(KEY_BITS);
  const cert = pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = serial();
  Object.assign(cert.validity, validity(CA_DAYS));

  const attrs = [
    { name: 'commonName', value: 'Interview Copilot Local CA' },
    { name: 'organizationName', value: 'Interview Copilot' },
  ];
  cert.setSubject(attrs);
  cert.setIssuer(attrs); // self-signed

  cert.setExtensions([
    { name: 'basicConstraints', cA: true, critical: true },
    { name: 'keyUsage', keyCertSign: true, cRLSign: true, critical: true },
    { name: 'subjectKeyIdentifier' },
  ]);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  return { cert, key: keys.privateKey };
}

function createLeaf(ca, ips) {
  const keys = pki.rsa.generateKeyPair(KEY_BITS);
  const cert = pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = serial();
  Object.assign(cert.validity, validity(LEAF_DAYS));

  cert.setSubject([{ name: 'commonName', value: ips.find((i) => i !== '127.0.0.1') ?? 'localhost' }]);
  cert.setIssuer(ca.cert.subject.attributes);

  // type 7 = iPAddress, type 2 = dNSName. The IP entries are the whole point:
  // Chrome ignores CN entirely and matches only against SAN.
  const altNames = [
    ...ips.map((ip) => ({ type: 7, ip })),
    { type: 2, value: 'localhost' },
  ];

  cert.setExtensions([
    { name: 'basicConstraints', cA: false, critical: true },
    { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, critical: true },
    { name: 'extKeyUsage', serverAuth: true },
    { name: 'subjectAltName', altNames },
    { name: 'subjectKeyIdentifier' },
  ]);
  cert.sign(ca.key, forge.md.sha256.create());
  return { cert, key: keys.privateKey };
}

/**
 * Returns { ca: {pem}, server: {certPem, keyPem}, ips, regenerated }.
 * CA is cached across runs so the phone only ever installs it once.
 * The leaf is regenerated whenever the machine's IP set changes.
 */
export function ensureCerts() {
  mkdirSync(CERT_DIR, { recursive: true });
  const p = (f) => join(CERT_DIR, f);
  const ips = ['127.0.0.1', ...lanAddresses().map((i) => i.address)];

  let ca;
  if (existsSync(p('ca.crt')) && existsSync(p('ca.key'))) {
    ca = {
      cert: pki.certificateFromPem(readFileSync(p('ca.crt'), 'utf8')),
      key: pki.privateKeyFromPem(readFileSync(p('ca.key'), 'utf8')),
    };
  } else {
    ca = createCA();
    writeFileSync(p('ca.crt'), pki.certificateToPem(ca.cert));
    writeFileSync(p('ca.key'), pki.privateKeyToPem(ca.key));
  }

  // Regenerate the leaf if the IP set moved out from under us.
  const stamp = ips.join(',');
  const stampFile = p('.ips');
  const stale =
    !existsSync(p('server.crt')) ||
    !existsSync(stampFile) ||
    readFileSync(stampFile, 'utf8') !== stamp;

  if (stale) {
    const leaf = createLeaf(ca, ips);
    writeFileSync(p('server.crt'), pki.certificateToPem(leaf.cert));
    writeFileSync(p('server.key'), pki.privateKeyToPem(leaf.key));
    writeFileSync(stampFile, stamp);
  }

  return {
    caPem: readFileSync(p('ca.crt'), 'utf8'),
    certPem: readFileSync(p('server.crt'), 'utf8'),
    keyPem: readFileSync(p('server.key'), 'utf8'),
    ips,
    regenerated: stale,
  };
}
