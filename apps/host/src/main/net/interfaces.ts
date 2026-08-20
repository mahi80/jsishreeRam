import os from 'node:os';

/**
 * Which IPv4 addresses a phone could plausibly reach this laptop on.
 *
 * A developer laptop is multi-homed in ways that all look identical to
 * `os.networkInterfaces()`: WSL's vEthernet, a stopped VPN's TAP adapter,
 * Docker's bridge, a second disconnected Wi-Fi radio. Handing the phone the
 * wrong one produces a connection that hangs with no error, which is
 * indistinguishable from AP isolation and sends you debugging the wrong thing.
 *
 * On the target machine specifically, WSL holds 172.26.112.1/20 and is
 * host-only - so it is reachable from the laptop and never from the phone.
 */

export interface NetCandidate {
  name: string;
  address: string;
  /** Lower sorts first. */
  rank: number;
  reason: string;
}

/** Virtual and tunnel adapters, by the names Windows actually gives them. */
const VIRTUAL_NAME =
  /^(vEthernet|WSL|Loopback|Bluetooth|VirtualBox|VMware|Hyper-V|TAP-Windows|OpenVPN|Npcap|ZeroTier|Tailscale|Docker|Radmin|Hamachi)/i;

/** Docker and WSL live in 172.16/12. Real LANs there exist but are rare. */
function isContainerRange(ip: string): boolean {
  const m = /^172\.(\d+)\./.exec(ip);
  if (!m) return false;
  const second = Number(m[1]);
  return second >= 16 && second <= 31;
}

export function enumerateCandidates(): NetCandidate[] {
  const out: NetCandidate[] = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family !== 'IPv4' || a.internal) continue;

      // APIPA: the adapter has no DHCP lease. Never routable.
      if (a.address.startsWith('169.254.')) continue;

      if (VIRTUAL_NAME.test(name)) continue;

      if (isContainerRange(a.address)) {
        out.push({ name, address: a.address, rank: 3, reason: 'container/VM range' });
      } else if (a.address.startsWith('192.168.')) {
        out.push({ name, address: a.address, rank: 0, reason: 'home LAN' });
      } else if (a.address.startsWith('10.')) {
        out.push({ name, address: a.address, rank: 1, reason: 'private LAN' });
      } else {
        out.push({ name, address: a.address, rank: 2, reason: 'other' });
      }
    }
  }
  out.sort((x, y) => x.rank - y.rank || x.address.localeCompare(y.address));
  return out;
}

/** Best guess at the address to print on the QR. */
export function primaryAddress(): string | null {
  return enumerateCandidates()[0]?.address ?? null;
}

/**
 * Addresses the phone should race, best first. Capped at 4 because every
 * entry inflates QR density and the QR gets scanned off a laptop screen in
 * whatever light the room happens to have.
 */
export function qrCandidates(): string[] {
  return enumerateCandidates()
    .slice(0, 4)
    .map((c) => c.address);
}

/** Stable signature of the current address set, for change detection. */
export function interfaceSignature(): string {
  return enumerateCandidates()
    .map((c) => c.address)
    .join(',');
}

/** Every address the cert must cover. Loopback matters for the wired USB path. */
export function certAddresses(): string[] {
  return ['127.0.0.1', ...enumerateCandidates().map((c) => c.address)];
}
