/**
 * Pure relay room state.
 *
 * No Cloudflare APIs here on purpose: the Durable Object is a thin adapter and
 * every lifecycle rule below is exercised by ordinary unit tests. The relay
 * only ever stores HASHES of bearer secrets, so a dump of Durable Object
 * storage cannot be replayed against a live room.
 *
 * The relay is deliberately blind: app frames travel as opaque strings (or
 * base64 for binary), and nothing here parses the protocol inside them.
 */

export const ROOM_ID_BYTES = 16;
export const HOST_TOKEN_BYTES = 24;
export const JOIN_TOKEN_BYTES = 24;
export const TICKET_BYTES = 24;

/** A room outlives an interview but not a day of orphaned sockets. */
export const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
export const MIN_SESSION_TTL_MS = 60 * 60 * 1000;
export const MAX_SESSION_TTL_MS = 24 * 60 * 60 * 1000;

/** Same 120 s one-use window as the LAN pairing code. */
export const JOIN_TOKEN_TTL_MS = 120_000;
/** Long enough for a phone to reload mid-interview without another QR scan. */
export const TICKET_TTL_MS = SESSION_TTL_MS;

/** More phones than this is a different product. */
export const MAX_PHONES = 4;

/**
 * One app frame. Text answers are a few KB; a phone-camera JPEG is base64'd and
 * can reach a few hundred KB, so the cap is generous but still bounded.
 */
export const MAX_TEXT_BYTES = 512 * 1024;

const ROOM_ID_RE = /^[a-f0-9]{32}$/;

export interface TicketRecord {
  peerId: string;
  expiresAt: number;
}

export interface RoomData {
  /** SHA-256 hex of the host bearer token. */
  hostHash: string;
  createdAt: number;
  expiresAt: number;
  /** SHA-256 hex of each unused join token -> expiry. */
  joinTokens: Record<string, number>;
  /** SHA-256 hex of each issued reconnect ticket. */
  tickets: Record<string, TicketRecord>;
}

export function randomId(bytes: number): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  let out = '';
  for (const b of buf) out += b.toString(16).padStart(2, '0');
  return out;
}

export async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Length-independent compare, so a guess costs the same at every prefix. */
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function isRoomId(value: string | null): value is string {
  return value !== null && ROOM_ID_RE.test(value);
}

export function textBytes(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

export function clampTtl(ms: number | undefined): number {
  if (!Number.isFinite(ms) || ms === undefined) return SESSION_TTL_MS;
  return Math.min(MAX_SESSION_TTL_MS, Math.max(MIN_SESSION_TTL_MS, Math.trunc(ms)));
}

export function createRoom(hostHash: string, now: number, ttlMs = SESSION_TTL_MS): RoomData {
  return {
    hostHash,
    createdAt: now,
    expiresAt: now + ttlMs,
    joinTokens: {},
    tickets: {},
  };
}

export function roomExpired(room: RoomData, now: number): boolean {
  return room.expiresAt <= now;
}

/** Drop expired entries so storage cannot grow across a long-lived room. */
export function pruneRoom(room: RoomData, now: number): void {
  for (const [hash, expiresAt] of Object.entries(room.joinTokens)) {
    if (expiresAt <= now) delete room.joinTokens[hash];
  }
  for (const [hash, ticket] of Object.entries(room.tickets)) {
    if (ticket.expiresAt <= now) delete room.tickets[hash];
  }
}

export function addJoinToken(room: RoomData, tokenHash: string, now: number): void {
  pruneRoom(room, now);
  room.joinTokens[tokenHash] = now + JOIN_TOKEN_TTL_MS;
}

export type RedeemResult = 'ok' | 'unknown' | 'expired';

/**
 * One use, like the LAN token. An unknown and an expired token both cost a
 * failed attempt upstream; the distinction is kept only for logging.
 */
export function redeemJoinToken(room: RoomData, tokenHash: string, now: number): RedeemResult {
  const expiresAt = room.joinTokens[tokenHash];
  if (expiresAt === undefined) return 'unknown';
  delete room.joinTokens[tokenHash];
  return expiresAt > now ? 'ok' : 'expired';
}

export function issueTicket(room: RoomData, ticketHash: string, peerId: string, now: number): void {
  pruneRoom(room, now);
  room.tickets[ticketHash] = { peerId, expiresAt: now + TICKET_TTL_MS };
}

/** Returns the peer the ticket belongs to, or null. Reusable until kicked. */
export function redeemTicket(room: RoomData, ticketHash: string, now: number): string | null {
  const ticket = room.tickets[ticketHash];
  if (!ticket) return null;
  if (ticket.expiresAt <= now) {
    delete room.tickets[ticketHash];
    return null;
  }
  return ticket.peerId;
}

/** Kick: every ticket for that phone dies, so it cannot simply reconnect. */
export function revokePeerTickets(room: RoomData, peerId: string): void {
  for (const [hash, ticket] of Object.entries(room.tickets)) {
    if (ticket.peerId === peerId) delete room.tickets[hash];
  }
}

// ---------------------------------------------------------------------------
// Wire frames (relay control and opaque data)
// ---------------------------------------------------------------------------

export interface DataFrame {
  k: 'd';
  /** The app's own frame. Opaque to the relay. */
  p: string;
  /** p is base64-encoded bytes rather than text. */
  b?: boolean;
  /** Target phone for host -> phone traffic. Absent = every phone. */
  to?: string;
}

export interface HostJoinTokenFrame {
  k: 'join-token';
  t: string;
}

export interface HostKickFrame {
  k: 'kick';
  peerId: string;
}

export type HostControlFrame = HostJoinTokenFrame | HostKickFrame;

export function parseDataFrame(raw: string): DataFrame | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const f = value as Record<string, unknown>;
  if (f.k !== 'd' || typeof f.p !== 'string') return null;
  if (f.b !== undefined && typeof f.b !== 'boolean') return null;
  if (f.to !== undefined && typeof f.to !== 'string') return null;
  if (f.to !== undefined && (f.to.length === 0 || f.to.length > 64)) return null;
  return { k: 'd', p: f.p, ...(f.b === true ? { b: true } : {}), ...(typeof f.to === 'string' ? { to: f.to } : {}) };
}

export function parseHostControl(raw: string): HostControlFrame | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const f = value as Record<string, unknown>;
  if (f.k === 'join-token') {
    if (typeof f.t !== 'string' || f.t.length < 16 || f.t.length > 128) return null;
    return { k: 'join-token', t: f.t };
  }
  if (f.k === 'kick') {
    if (typeof f.peerId !== 'string' || f.peerId.length === 0 || f.peerId.length > 64) return null;
    return { k: 'kick', peerId: f.peerId };
  }
  return null;
}

export function dataFrameString(frame: DataFrame): string {
  return JSON.stringify(frame);
}
