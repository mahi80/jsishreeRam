import { describe, it, expect } from 'vitest';
import { PairPayload, PROTOCOL_VERSION } from '@ic/protocol';
import {
  addJoinToken,
  clampTtl,
  createRoom,
  dataFrameString,
  hashToken,
  issueTicket,
  JOIN_TOKEN_TTL_MS,
  MAX_PHONES,
  MAX_SESSION_TTL_MS,
  MAX_TEXT_BYTES,
  MIN_SESSION_TTL_MS,
  parseDataFrame,
  parseHostControl,
  pruneRoom,
  randomId,
  redeemJoinToken,
  redeemTicket,
  revokePeerTickets,
  roomExpired,
  SESSION_TTL_MS,
  textBytes,
  timingSafeEqual,
} from '../../services/relay/src/core.ts';

/**
 * The relay's lifecycle rules, tested without Cloudflare.
 *
 * Every one of these is a rule that, if broken, is invisible in a demo: a
 * reused join token still admits the second phone, a kicked phone reconnects,
 * a room outlives its alarm. So the checks are deliberately about the
 * transitions, not the happy path.
 */

const NOW = 1_800_000_000_000;

describe('relay ids and hashes', () => {
  it('mints lowercase hex of the requested size', () => {
    expect(randomId(16)).toMatch(/^[a-f0-9]{32}$/);
    expect(randomId(24)).toMatch(/^[a-f0-9]{48}$/);
    expect(randomId(16)).not.toBe(randomId(16));
  });

  it('hashes a token to the same 64-char digest every time', async () => {
    const a = await hashToken('one-time-token');
    expect(a).toMatch(/^[a-f0-9]{64}$/);
    expect(await hashToken('one-time-token')).toBe(a);
    expect(await hashToken('one-time-tokeN')).not.toBe(a);
  });

  it('compares without short-circuiting on a different length', () => {
    expect(timingSafeEqual('abc', 'abc')).toBe(true);
    expect(timingSafeEqual('abc', 'abd')).toBe(false);
    expect(timingSafeEqual('abc', 'abcd')).toBe(false);
    expect(timingSafeEqual('', '')).toBe(true);
  });
});

describe('room lifetime', () => {
  it('defaults to the session TTL and clamps what a caller asks for', () => {
    expect(clampTtl(undefined)).toBe(SESSION_TTL_MS);
    expect(clampTtl(Number.NaN)).toBe(SESSION_TTL_MS);
    expect(clampTtl(1_000)).toBe(MIN_SESSION_TTL_MS);
    expect(clampTtl(10 * 24 * 60 * 60 * 1000)).toBe(MAX_SESSION_TTL_MS);
    expect(clampTtl(2 * 60 * 60 * 1000)).toBe(2 * 60 * 60 * 1000);
  });

  it('expires exactly at the deadline, not a millisecond later', () => {
    const room = createRoom('a'.repeat(64), NOW, 1000);
    expect(room.expiresAt).toBe(NOW + 1000);
    expect(roomExpired(room, NOW + 999)).toBe(false);
    expect(roomExpired(room, NOW + 1000)).toBe(true);
  });
});

describe('join tokens', () => {
  it('admits one phone and then is dead', async () => {
    const room = createRoom('a'.repeat(64), NOW);
    const hash = await hashToken('join-token');
    addJoinToken(room, hash, NOW);

    expect(redeemJoinToken(room, hash, NOW + 1000)).toBe('ok');
    expect(redeemJoinToken(room, hash, NOW + 1000)).toBe('unknown');
  });

  it('refuses an expired token but still burns it', async () => {
    const room = createRoom('a'.repeat(64), NOW);
    const hash = await hashToken('stale-token');
    addJoinToken(room, hash, NOW);

    expect(redeemJoinToken(room, hash, NOW + JOIN_TOKEN_TTL_MS)).toBe('expired');
    expect(redeemJoinToken(room, hash, NOW + JOIN_TOKEN_TTL_MS + 1)).toBe('unknown');
  });

  it('rejects a token that was never registered', () => {
    const room = createRoom('a'.repeat(64), NOW);
    expect(redeemJoinToken(room, 'f'.repeat(64), NOW)).toBe('unknown');
  });
});

describe('reconnect tickets', () => {
  it('keeps a phone on the same peer id across reloads', async () => {
    const room = createRoom('a'.repeat(64), NOW);
    const hash = await hashToken('ticket');
    issueTicket(room, hash, 'peer-1', NOW);

    expect(redeemTicket(room, hash, NOW + 1000)).toBe('peer-1');
    // Tickets are reusable - a reload mid-interview must not need a new QR.
    expect(redeemTicket(room, hash, NOW + 2000)).toBe('peer-1');
  });

  it('drops expired tickets on sight', async () => {
    const room = createRoom('a'.repeat(64), NOW);
    const hash = await hashToken('ticket');
    issueTicket(room, hash, 'peer-1', NOW);

    expect(redeemTicket(room, hash, room.expiresAt)).toBeNull();
    expect(room.tickets[hash]).toBeUndefined();
  });

  it('kills every ticket for a kicked phone, and only that phone', async () => {
    const room = createRoom('a'.repeat(64), NOW);
    const kicked = await hashToken('kicked');
    const kept = await hashToken('kept');
    issueTicket(room, kicked, 'peer-1', NOW);
    issueTicket(room, kept, 'peer-2', NOW);

    revokePeerTickets(room, 'peer-1');

    expect(redeemTicket(room, kicked, NOW)).toBeNull();
    expect(redeemTicket(room, kept, NOW)).toBe('peer-2');
  });

  it('prunes expired rows so a long room cannot grow without bound', () => {
    const room = createRoom('a'.repeat(64), NOW);
    room.joinTokens['old'] = NOW - 1;
    room.tickets['old'] = { peerId: 'p', expiresAt: NOW - 1 };
    room.joinTokens['live'] = NOW + 1000;
    room.tickets['live'] = { peerId: 'p', expiresAt: NOW + 1000 };

    pruneRoom(room, NOW);

    expect(Object.keys(room.joinTokens)).toEqual(['live']);
    expect(Object.keys(room.tickets)).toEqual(['live']);
  });
});

describe('wire frames', () => {
  it('round-trips text and binary data frames', () => {
    const text = dataFrameString({ k: 'd', p: '{"t":"pong"}' });
    expect(parseDataFrame(text)).toEqual({ k: 'd', p: '{"t":"pong"}' });

    const binary = dataFrameString({ k: 'd', p: 'AAAA', b: true, to: 'peer-1' });
    expect(parseDataFrame(binary)).toEqual({ k: 'd', p: 'AAAA', b: true, to: 'peer-1' });
  });

  it('rejects anything that is not a well-shaped data frame', () => {
    expect(parseDataFrame('not json')).toBeNull();
    expect(parseDataFrame('[]')).toBeNull();
    expect(parseDataFrame('{"k":"d"}')).toBeNull();
    expect(parseDataFrame('{"k":"d","p":42}')).toBeNull();
    expect(parseDataFrame('{"k":"d","p":"x","b":"yes"}')).toBeNull();
    expect(parseDataFrame('{"k":"d","p":"x","to":""}')).toBeNull();
    expect(parseDataFrame(`{"k":"d","p":"x","to":"${'a'.repeat(65)}"}`)).toBeNull();
  });

  it('never takes peer attribution from an inbound frame', () => {
    // `from` is stamped by the relay from the socket's attachment; a phone that
    // sends one must not be able to speak as another phone.
    expect(parseDataFrame('{"k":"d","p":"x","from":"peer-9"}')).toEqual({ k: 'd', p: 'x' });
  });

  it('parses host control frames and ignores them from phones', () => {
    expect(parseHostControl('{"k":"join-token","t":"abcdefghijklmnop"}')).toEqual({
      k: 'join-token',
      t: 'abcdefghijklmnop',
    });
    expect(parseHostControl('{"k":"kick","peerId":"peer-1"}')).toEqual({
      k: 'kick',
      peerId: 'peer-1',
    });
    expect(parseHostControl('{"k":"join-token","t":"short"}')).toBeNull();
    expect(parseHostControl('{"k":"kick","peerId":""}')).toBeNull();
    expect(parseHostControl('{"k":"d","p":"x"}')).toBeNull();
  });

  it('measures frames in bytes, not UTF-16 units', () => {
    expect(textBytes('abc')).toBe(3);
    expect(textBytes('é')).toBe(2);
    expect(textBytes('😀')).toBe(4);
    // A 512 KB cap on characters would let a 2-byte-per-char frame through.
    expect(textBytes('é'.repeat(MAX_TEXT_BYTES))).toBe(MAX_TEXT_BYTES * 2);
  });

  it('allows four phones', () => {
    expect(MAX_PHONES).toBe(4);
  });
});

describe('relay pairing payload', () => {
  const base = {
    v: PROTOCOL_VERSION,
    h: ['192.168.1.36'],
    p: 18443,
    t: 'join-token-that-is-long-enough',
    n: 'Interview Copilot',
  };

  it('accepts the relay fields a relay-aware host emits', () => {
    const parsed = PairPayload.parse({
      ...base,
      r: 'https://relay.example.workers.dev',
      room: 'a'.repeat(32),
    });
    expect(parsed.r).toBe('https://relay.example.workers.dev');
    expect(parsed.room).toBe('a'.repeat(32));
  });

  it('still accepts a LAN-only payload, so older QRs keep working', () => {
    const parsed = PairPayload.parse(base);
    expect(parsed.r).toBeUndefined();
    expect(parsed.room).toBeUndefined();
  });

  it('refuses a plaintext relay origin', () => {
    expect(() => PairPayload.parse({ ...base, r: 'http://relay.example' })).toThrow();
  });
});
