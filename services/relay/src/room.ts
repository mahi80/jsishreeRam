import {
  addJoinToken,
  clampTtl,
  createRoom,
  hashToken,
  issueTicket,
  MAX_PHONES,
  MAX_TEXT_BYTES,
  parseDataFrame,
  parseHostControl,
  randomId,
  redeemJoinToken,
  redeemTicket,
  revokePeerTickets,
  roomExpired,
  SESSION_TTL_MS,
  textBytes,
  timingSafeEqual,
  TICKET_BYTES,
  type RoomData,
} from './core.ts';

/**
 * One Durable Object per relay room.
 *
 * Uses the WebSocket Hibernation API: while no frame is moving the object can be
 * evicted, and a socket in a suspended interview costs no duration. All state
 * that must survive eviction lives in storage as hashes/extensions, with role
 * and peer id on each socket's attachment.
 *
 * The relay never parses the app protocol. Data frames are validated for shape
 * and size, then forwarded verbatim.
 */

export interface Env {
  ROOMS: DurableObjectNamespace;
}

interface HostAttachment {
  role: 'host';
}

interface PhoneAttachment {
  role: 'phone';
  peerId: string;
  ticketHash: string;
}

type Attachment = HostAttachment | PhoneAttachment;

const ROOM_KEY = 'room';

/** WebSocket.OPEN. A socket is still listed by getWebSockets() while its own
 * close handler runs, so readiness is the only way to tell it from a live one. */
const SOCKET_OPEN = 1;

export class RoomDurableObject implements DurableObject {
  private room: RoomData | null = null;

  constructor(private readonly ctx: DurableObjectState, _env: Env) {}

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);

    if (url.pathname === '/init' && req.method === 'POST') return this.init(req);
    if (url.pathname === '/ws') return this.upgrade(req, url);
    return new Response('not found', { status: 404 });
  }

  // -------------------------------------------------------------------------
  // Room creation
  // -------------------------------------------------------------------------

  private async init(req: Request): Promise<Response> {
    let body: { hostTokenHash?: unknown; ttlMs?: unknown };
    try {
      body = (await req.json()) as typeof body;
    } catch {
      return new Response('bad request', { status: 400 });
    }
    const hostTokenHash = typeof body.hostTokenHash === 'string' ? body.hostTokenHash : '';
    if (!/^[a-f0-9]{64}$/.test(hostTokenHash)) return new Response('bad request', { status: 400 });

    const existing = await this.load();
    if (existing && !roomExpired(existing, Date.now())) {
      // Room ids are 16 random bytes; a collision is not something to merge.
      return new Response('room exists', { status: 409 });
    }

    const now = Date.now();
    const ttl = clampTtl(typeof body.ttlMs === 'number' ? body.ttlMs : SESSION_TTL_MS);
    const room = createRoom(hostTokenHash, now, ttl);
    await this.save(room);
    await this.ctx.storage.setAlarm(room.expiresAt);
    return Response.json({ expiresAt: room.expiresAt });
  }

  // -------------------------------------------------------------------------
  // Upgrade and admission
  // -------------------------------------------------------------------------

  private async upgrade(req: Request, url: URL): Promise<Response> {
    if ((req.headers.get('Upgrade') ?? '').toLowerCase() !== 'websocket') {
      return new Response('expected websocket', { status: 426 });
    }

    // A browser page on another origin must not be able to open a socket with a
    // stolen token. Non-browser clients (the host) send no Origin.
    const origin = req.headers.get('Origin');
    if (origin) {
      let originHost = '';
      try {
        originHost = new URL(origin).host;
      } catch {
        return new Response('bad origin', { status: 403 });
      }
      if (originHost !== url.host) return new Response('bad origin', { status: 403 });
    }

    const room = await this.load();
    if (!room || roomExpired(room, Date.now())) return new Response('no room', { status: 404 });

    const role = url.searchParams.get('role');
    if (role === 'host') return this.admitHost(url, room);
    if (role === 'phone') return this.admitPhone(url, room);
    return new Response('bad role', { status: 400 });
  }

  private async admitHost(url: URL, room: RoomData): Promise<Response> {
    const token = url.searchParams.get('token') ?? '';
    const hash = await hashToken(token);
    if (!timingSafeEqual(hash, room.hostHash)) return new Response('unauthorized', { status: 401 });

    // A restarted host replaces its old socket rather than sharing the room.
    for (const ws of this.ctx.getWebSockets()) {
      const att = attachmentOf(ws);
      if (att?.role === 'host') this.endSocket(ws, 4002, 'replaced');
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ role: 'host' } satisfies HostAttachment);
    server.send(
      JSON.stringify({ k: 'relay.state', role: 'host', room: url.searchParams.get('room'), expiresAt: room.expiresAt }),
    );
    // Re-announce phones that were already in the room. A host that reconnects
    // after a network blip - or restarts - has no memory of them, and a phone
    // whose socket never dropped has no reason to reconnect itself. Without
    // this they would be connected to the relay but invisible to the host.
    for (const ws of this.phoneSockets()) {
      const att = attachmentOf(ws);
      if (att?.role !== 'phone' || ws.readyState !== SOCKET_OPEN) continue;
      try {
        server.send(JSON.stringify({ k: 'peer', event: 'joined', peerId: att.peerId }));
      } catch {
        /* the host's close handler will retry the whole connection */
      }
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  private async admitPhone(url: URL, room: RoomData): Promise<Response> {
    const phones = this.phoneSockets();
    if (phones.length >= MAX_PHONES) return new Response('room full', { status: 429 });

    const token = url.searchParams.get('token');
    const ticket = url.searchParams.get('ticket');

    let peerId: string;
    let ticketHash: string;
    let newTicket: string | null = null;
    const now = Date.now();

    if (token) {
      ticketHash = await hashToken(token);
      const result = redeemJoinToken(room, ticketHash, now);
      if (result !== 'ok') return new Response('unauthorized', { status: 401 });
      await this.save(room);
      peerId = randomId(8);
      newTicket = randomId(TICKET_BYTES);
      ticketHash = await hashToken(newTicket);
      issueTicket(room, ticketHash, peerId, now);
      await this.save(room);
    } else if (ticket) {
      ticketHash = await hashToken(ticket);
      const found = redeemTicket(room, ticketHash, now);
      if (!found) return new Response('unauthorized', { status: 401 });
      peerId = found;
      // A reload replaces the old socket for the same phone.
      for (const ws of phones) {
        const att = attachmentOf(ws);
        if (att?.role === 'phone' && att.peerId === peerId) this.endSocket(ws, 4002, 'replaced');
      }
    } else {
      return new Response('unauthorized', { status: 401 });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({
      role: 'phone',
      peerId,
      ticketHash,
    } satisfies PhoneAttachment);

    server.send(
      JSON.stringify({
        k: 'relay.state',
        role: 'phone',
        room: url.searchParams.get('room'),
        expiresAt: room.expiresAt,
        ...(newTicket ? { ticket: newTicket } : {}),
      }),
    );

    this.sendToHost({ k: 'peer', event: 'joined', peerId });
    return new Response(null, { status: 101, webSocket: client });
  }

  // -------------------------------------------------------------------------
  // Hibernation handlers
  // -------------------------------------------------------------------------

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const att = attachmentOf(ws);
    if (!att) return;
    if (typeof message !== 'string') {
      // The relay wraps binary as base64 inside a data frame so every forwarded
      // frame stays attributed to a peer and inspectable for size.
      return;
    }
    if (textBytes(message) > MAX_TEXT_BYTES) {
      ws.close(4009, 'frame too large');
      return;
    }

    if (att.role === 'host') {
      const control = parseHostControl(message);
      if (control) return this.onHostControl(control);
      const frame = parseDataFrame(message);
      if (!frame) return;
      this.sendToPhones(frame.to, message);
      return;
    }

    const frame = parseDataFrame(message);
    if (!frame) return;
    // A phone talks only to the host, never to other phones. `to` is dropped
    // and `from` is stamped here, never taken from the frame - otherwise a
    // phone could name another peer and have the host deliver its frame there.
    this.sendToHostRaw(
      JSON.stringify({ k: 'd', p: frame.p, ...(frame.b ? { b: true } : {}), from: att.peerId }),
    );
  }

  async webSocketClose(ws: WebSocket, code: number, _reason: string): Promise<void> {
    const att = attachmentOf(ws);
    if (!att) return;
    if (att.role === 'phone') {
      // 4002 is the relay replacing this socket for the same phone (a reload or
      // a reconnect). Announcing "left" would race the new "joined" and could
      // drop the device the host just admitted.
      if (code !== 4002) this.sendPeerLeft(att.peerId);
    } else if (code !== 4002) {
      // Host gone: phones stay connected and wait for it to come back. Their
      // tickets survive, so a host restart does not force a new QR scan.
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    const att = attachmentOf(ws);
    if (att?.role === 'phone') this.sendPeerLeft(att.peerId);
  }

  async alarm(): Promise<void> {
    for (const ws of this.ctx.getWebSockets()) this.endSocket(ws, 4008, 'room expired');
    this.room = null;
    await this.ctx.storage.deleteAll();
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private async onHostControl(frame: ReturnType<typeof parseHostControl>): Promise<void> {
    if (!frame) return;
    const room = await this.load();
    if (!room) return;
    const now = Date.now();

    if (frame.k === 'join-token') {
      // Same rule as the LAN store: issuing a code kills the previous one, so
      // an old QR cannot be redeemed for the rest of its 120 s window.
      room.joinTokens = {};
      addJoinToken(room, await hashToken(frame.t), now);
      await this.save(room);
      return;
    }

    // kick
    revokePeerTickets(room, frame.peerId);
    await this.save(room);
    for (const ws of this.phoneSockets()) {
      const att = attachmentOf(ws);
      if (att?.role === 'phone' && att.peerId === frame.peerId) this.endSocket(ws, 4003, 'kicked');
    }
  }

  private phoneSockets(): WebSocket[] {
    return this.ctx.getWebSockets().filter((ws) => attachmentOf(ws)?.role === 'phone');
  }

  /**
   * Tell the client why before closing. The close frame alone is not enough: a
   * hibernatable socket's FIN can lag until the object is evicted (measured
   * ~11 s in production), and a phone that keeps showing "recording" for that
   * long is a consent problem, not a cosmetic one.
   */
  private endSocket(ws: WebSocket, code: number, reason: string): void {
    try {
      ws.send(JSON.stringify({ k: 'relay.close', code, reason }));
    } catch {
      /* already gone */
    }
    try {
      ws.close(code, reason);
    } catch {
      /* already gone */
    }
  }

  /**
   * Announce a departure only if the phone is not already back on a newer
   * socket. A reload's old socket can close AFTER the ticket-admitted
   * replacement is attached; a naive `left` there would delete the device the
   * host had just admitted.
   */
  private sendPeerLeft(peerId: string): void {
    const stillHere = this.phoneSockets().some((ws) => {
      const att = attachmentOf(ws);
      return att?.role === 'phone' && att.peerId === peerId && ws.readyState === SOCKET_OPEN;
    });
    if (!stillHere) this.sendToHost({ k: 'peer', event: 'left', peerId });
  }

  private sendToHost(frame: Record<string, unknown>): void {
    this.sendToHostRaw(JSON.stringify(frame));
  }

  private sendToHostRaw(raw: string): void {
    for (const ws of this.ctx.getWebSockets()) {
      if (attachmentOf(ws)?.role === 'host') {
        try {
          ws.send(raw);
        } catch {
          /* the socket's close handler will clean up */
        }
        return;
      }
    }
  }

  private sendToPhones(to: string | undefined, raw: string): void {
    for (const ws of this.phoneSockets()) {
      const att = attachmentOf(ws);
      if (att?.role !== 'phone') continue;
      if (to !== undefined && att.peerId !== to) continue;
      try {
        ws.send(raw);
      } catch {
        /* handled by close */
      }
    }
  }

  private async load(): Promise<RoomData | null> {
    if (this.room) return this.room;
    this.room = (await this.ctx.storage.get<RoomData>(ROOM_KEY)) ?? null;
    return this.room;
  }

  private async save(room: RoomData): Promise<void> {
    this.room = room;
    await this.ctx.storage.put(ROOM_KEY, room);
  }
}

function attachmentOf(ws: WebSocket): Attachment | null {
  const value = ws.deserializeAttachment?.();
  if (typeof value !== 'object' || value === null) return null;
  const att = value as Record<string, unknown>;
  if (att.role === 'host') return { role: 'host' };
  if (att.role === 'phone' && typeof att.peerId === 'string' && typeof att.ticketHash === 'string') {
    return { role: 'phone', peerId: att.peerId, ticketHash: att.ticketHash };
  }
  return null;
}
