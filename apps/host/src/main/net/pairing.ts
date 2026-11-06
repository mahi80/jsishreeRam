import { randomBytes, timingSafeEqual } from 'node:crypto';
import { PAIR_ATTEMPT_LIMIT, PAIR_ATTEMPT_WINDOW_MS, PAIR_TOKEN_TTL_MS } from '@ic/protocol';

/**
 * Pair-token and session-credential store.
 *
 * Anyone on the same Wi-Fi can port-scan this laptop, so the LAN is not a
 * trust boundary. What protects the session is a short-lived one-time token
 * that only ever exists on screen as a QR code, exchanged immediately for an
 * opaque session id.
 *
 * The token travels in the URL FRAGMENT, never the path or query: fragments
 * are not sent to the server, do not appear in access logs, and are not passed
 * on in a Referer header.
 *
 * Sessions are server-side rows, not JWTs. A JWT cannot be revoked before it
 * expires, and instant revocation is the entire point of the Kick button.
 *
 * Sessions PERSIST across restarts. Holding them only in memory meant every
 * app restart silently invalidated every phone and forced a fresh QR scan,
 * which is the opposite of what a paired device should mean. They are written
 * through an injected encryptor (DPAPI in the app) because a session id is a
 * bearer credential for this machine.
 *
 * What persistence cannot survive is the laptop's IP CHANGING. The credential
 * is a cookie, cookies are scoped per origin, and https://192.168.1.36:18443
 * and https://192.168.1.42:18443 are different origins to every browser ever
 * written. No storage trick avoids that - the fix is a static DHCP reservation
 * so the address never moves.
 */

export interface DeviceSession {
  sid: string;
  createdAt: number;
  lastSeen: number;
  address: string;
  /** Set once the device sends device.hello. */
  deviceId?: string;
  name?: string;
}

export type RedeemResult =
  | { ok: true; sid: string }
  | { ok: false; reason: 'unknown' | 'expired' | 'used' | 'rate_limited' };

interface PairToken {
  token: string;
  expiresAt: number;
  used: boolean;
}

function constantTimeEquals(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  // timingSafeEqual throws on length mismatch, which itself leaks length -
  // but token length is fixed and public, so this is not a real signal.
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

export interface PairingPersistence {
  load(): DeviceSession[] | null;
  save(sessions: DeviceSession[]): void;
}

/** Remembered devices expire eventually; 30 days is a sane outer bound. */
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export class PairingStore {
  private tokens = new Map<string, PairToken>();
  private sessions = new Map<string, DeviceSession>();
  private attempts: number[] = [];
  private persistence: PairingPersistence | null = null;

  /** Attach storage and restore any remembered devices. */
  usePersistence(p: PairingPersistence, now = Date.now()): number {
    this.persistence = p;
    for (const s of p.load() ?? []) {
      if (now - s.createdAt > SESSION_TTL_MS) continue;
      this.sessions.set(s.sid, s);
    }
    return this.sessions.size;
  }

  private flush(): void {
    this.persistence?.save([...this.sessions.values()]);
  }

  /** Mint a token for the QR code. Any previous token is invalidated. */
  issue(now = Date.now()): string {
    this.tokens.clear();
    const token = randomBytes(24).toString('base64url');
    this.tokens.set(token, { token, expiresAt: now + PAIR_TOKEN_TTL_MS, used: false });
    return token;
  }

  get currentToken(): string | null {
    for (const t of this.tokens.values()) {
      if (!t.used && t.expiresAt > Date.now()) return t.token;
    }
    return null;
  }

  /** Exchange a pair token for a session credential. */
  redeem(token: string, address: string, now = Date.now()): RedeemResult {
    // Check the budget BEFORE any lookup, so a guess costs an attempt rather
    // than leaking whether the token existed.
    this.attempts = this.attempts.filter((t) => now - t < PAIR_ATTEMPT_WINDOW_MS);
    if (this.attempts.length >= PAIR_ATTEMPT_LIMIT) return { ok: false, reason: 'rate_limited' };

    // Only FAILURES count against the budget. The limit exists to stop
    // guessing, and a successful redemption is not a guess - counting it would
    // lock you out for pairing a phone and a second laptop in the same minute.
    const fail = (reason: 'unknown' | 'expired' | 'used'): RedeemResult => {
      this.attempts.push(now);
      return { ok: false, reason };
    };

    let found: PairToken | undefined;
    for (const t of this.tokens.values()) {
      if (constantTimeEquals(t.token, token)) {
        found = t;
        break;
      }
    }
    if (!found) return fail('unknown');
    if (found.used) return fail('used');
    if (found.expiresAt <= now) return fail('expired');

    found.used = true;
    const sid = randomBytes(32).toString('base64url');
    this.sessions.set(sid, { sid, createdAt: now, lastSeen: now, address });
    this.flush();
    return { ok: true, sid };
  }

  /**
   * Create a session for a device admitted by the RELAY rather than by this
   * process's token store: the relay checked the one-time token and told us the
   * peer joined. The sid is still local, so Kick/revoke semantics are unchanged.
   */
  admit(address: string, now = Date.now()): string {
    const sid = randomBytes(32).toString('base64url');
    this.sessions.set(sid, { sid, createdAt: now, lastSeen: now, address });
    this.flush();
    return sid;
  }

  validate(sid: string | undefined): DeviceSession | null {
    if (!sid) return null;
    const s = this.sessions.get(sid);
    if (!s) return null;
    s.lastSeen = Date.now();
    return s;
  }

  attach(sid: string, deviceId: string, name: string): void {
    const s = this.sessions.get(sid);
    if (s) {
      s.deviceId = deviceId;
      s.name = name;
      this.flush();
    }
  }

  /** Kick. The credential dies immediately; a new QR is required to return. */
  revoke(sid: string): boolean {
    const gone = this.sessions.delete(sid);
    if (gone) this.flush();
    return gone;
  }

  revokeAll(): void {
    this.sessions.clear();
    this.tokens.clear();
    this.flush();
  }

  /** Devices remembered across restarts, for the desktop UI. */
  get remembered(): { name: string; address: string; lastSeen: number }[] {
    return [...this.sessions.values()].map((s) => ({
      name: s.name ?? 'Unnamed device',
      address: s.address,
      lastSeen: s.lastSeen,
    }));
  }

  get sessionCount(): number {
    return this.sessions.size;
  }

  /** Drop expired tokens. Sessions live until revoked or the app quits. */
  sweep(now = Date.now()): void {
    for (const [k, t] of this.tokens) {
      if (t.expiresAt <= now || t.used) this.tokens.delete(k);
    }
    this.attempts = this.attempts.filter((t) => now - t < PAIR_ATTEMPT_WINDOW_MS);
  }
}
