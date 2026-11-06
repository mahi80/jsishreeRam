import WebSocket from 'ws';
import type { Hub, PeerSocket } from './hub.ts';
import type { PairingStore } from './pairing.ts';

/**
 * Outbound transport to the Cloudflare relay.
 *
 * The host dials OUT, so there is no inbound port, no certificate, and no
 * same-Wi-Fi requirement. To the rest of the app a relayed phone is an ordinary
 * device: it lands in the same Hub, the same roster, and the same kick path.
 *
 * Frames are wrapped, not interpreted: `{k:'d', p}` carries the app's own JSON
 * verbatim, and base64 (`b:true`) carries binary. The relay cannot tell an
 * answer from a transcript, which is the point.
 */

export interface RelayClientOptions {
  baseUrl: string;
  hub: Hub;
  pairing: PairingStore;
  log(line: string): void;
}

interface SessionResponse {
  room: string;
  hostToken: string;
  expiresAt: number;
  relay: string;
}

export class RelayClient {
  private socket: WebSocket | null = null;
  private room: string | null = null;
  private hostToken: string | null = null;
  private readonly peers = new Map<string, RelayPeer>();
  private retryMs = 1000;
  private retryTimer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(private readonly opts: RelayClientOptions) {}

  get baseUrl(): string {
    return this.opts.baseUrl.replace(/\/+$/, '');
  }

  get roomId(): string | null {
    return this.room;
  }

  /** True once the outbound socket is open and a room exists. */
  get ready(): boolean {
    return this.room !== null && this.socket?.readyState === WebSocket.OPEN;
  }

  async start(): Promise<void> {
    const res = await fetch(`${this.baseUrl}/sessions`, { method: 'POST' });
    if (!res.ok) throw new Error(`relay session failed: HTTP ${res.status}`);
    const body = (await res.json()) as SessionResponse;
    this.room = body.room;
    this.hostToken = body.hostToken;
    this.opts.log(`relay: room ${body.room} via ${this.baseUrl}`);
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.socket?.close();
    this.socket = null;
    for (const peer of this.peers.values()) peer.remoteClose();
    this.peers.clear();
  }

  /**
   * Hand the relay a one-time join token. The QR must not be shown unless this
   * succeeded, or the phone would scan a dead code.
   */
  registerJoinToken(token: string): boolean {
    if (this.socket?.readyState !== WebSocket.OPEN) return false;
    this.socket.send(JSON.stringify({ k: 'join-token', t: token }));
    return true;
  }

  sendTo(peerId: string, data: string | Buffer): void {
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    const frame =
      typeof data === 'string'
        ? { k: 'd', p: data, to: peerId }
        : { k: 'd', p: data.toString('base64'), b: true, to: peerId };
    try {
      this.socket.send(JSON.stringify(frame));
    } catch {
      /* the close handler reconnects */
    }
  }

  kick(peerId: string): void {
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    try {
      this.socket.send(JSON.stringify({ k: 'kick', peerId }));
    } catch {
      /* ignore */
    }
  }

  // -------------------------------------------------------------------------
  // Socket lifecycle
  // -------------------------------------------------------------------------

  private connect(): void {
    if (this.stopped || !this.room || !this.hostToken) return;
    const base = this.baseUrl.replace(/^https:/, 'wss:').replace(/^http:/, 'ws:');
    const url = `${base}/ws?room=${encodeURIComponent(this.room)}&role=host&token=${encodeURIComponent(this.hostToken)}&v=1`;
    const ws = new WebSocket(url);
    this.socket = ws;

    ws.on('open', () => {
      this.retryMs = 1000;
      this.opts.log('relay: connected');
    });
    ws.on('message', (data) => this.onMessage(String(data)));
    ws.on('close', () => {
      this.socket = null;
      if (this.stopped) return;
      this.opts.log(`relay: disconnected; retrying in ${Math.round(this.retryMs / 1000)}s`);
      this.retryTimer = setTimeout(() => this.connect(), this.retryMs);
      this.retryMs = Math.min(this.retryMs * 2, 30_000);
    });
    ws.on('error', (err) => this.opts.log(`relay: socket error: ${err.message}`));
  }

  private onMessage(raw: string): void {
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }

    if (frame['k'] === 'peer') {
      const peerId = typeof frame['peerId'] === 'string' ? frame['peerId'] : '';
      if (!peerId) return;
      if (frame['event'] === 'joined') this.onPeerJoined(peerId);
      else if (frame['event'] === 'left') this.peers.get(peerId)?.remoteClose();
      return;
    }

    if (frame['k'] === 'relay.state') {
      this.opts.log(`relay: room ${String(frame['room'] ?? '')} live`);
      return;
    }

    if (frame['k'] === 'relay.error') {
      this.opts.log(`relay: ${String(frame['code'] ?? 'error')}: ${String(frame['message'] ?? '')}`);
      return;
    }

    if (frame['k'] === 'd' && typeof frame['p'] === 'string') {
      // Host -> phone frames name `to`; phone -> host frames are stamped `from`
      // by the relay from the socket's own attachment.
      const peerId =
        typeof frame['to'] === 'string'
          ? frame['to']
          : typeof frame['from'] === 'string'
            ? frame['from']
            : '';
      const target = peerId ? this.peers.get(peerId) : this.singlePeer();
      if (!target) return;
      const payload = frame['b'] === true ? Buffer.from(frame['p'], 'base64') : frame['p'];
      target.deliver(payload);
    }
  }

  private singlePeer(): RelayPeer | null {
    if (this.peers.size !== 1) return null;
    return this.peers.values().next().value ?? null;
  }

  private onPeerJoined(peerId: string): void {
    const existing = this.peers.get(peerId);
    // The relay re-announces every phone when the host reconnects. A phone that
    // never noticed the outage is still attached, and tearing its device down
    // would lose the hello (name, caps, role) until the phone happened to
    // reconnect - which it has no reason to do.
    if (existing && existing.readyState === WebSocket.OPEN) return;
    // A genuine reconnect of the same phone replaces its previous device.
    existing?.remoteClose();
    const peer = new RelayPeer(this, peerId);
    this.peers.set(peerId, peer);
    const sid = this.opts.pairing.admit('relay');
    this.opts.hub.attachPeer(peer, sid, 'relay');
    this.opts.log(`relay: phone ${peerId} joined`);
  }
}

/** One relayed phone, presented to the Hub as an ordinary device socket. */
export class RelayPeer implements PeerSocket {
  readyState: number = WebSocket.OPEN;
  private announcedClose = false;
  private messageHandlers: ((data: string | Buffer, isBinary: boolean) => void)[] = [];
  private closeHandlers: (() => void)[] = [];
  private errorHandlers: (() => void)[] = [];

  constructor(
    private readonly client: RelayClient,
    readonly peerId: string,
  ) {}

  send(data: string | Buffer): void {
    if (this.readyState !== WebSocket.OPEN) return;
    this.client.sendTo(this.peerId, data);
  }

  close(): void {
    if (this.readyState !== WebSocket.OPEN) return;
    this.readyState = WebSocket.CLOSED;
    this.client.kick(this.peerId);
  }

  onMessage(cb: (data: string | Buffer, isBinary: boolean) => void): void {
    this.messageHandlers.push(cb);
  }

  onClose(cb: () => void): void {
    this.closeHandlers.push(cb);
  }

  onError(cb: () => void): void {
    this.errorHandlers.push(cb);
  }

  /** A frame arrived from the phone. */
  deliver(data: string | Buffer): void {
    const isBinary = typeof data !== 'string';
    for (const cb of this.messageHandlers) cb(data, isBinary);
  }

  /**
   * The relay said the phone left (or the host stopped). The flag is separate
   * from readyState because `close()` has already marked the socket closed;
   * the hub still needs its close event exactly once to drop the device.
   */
  remoteClose(): void {
    if (this.announcedClose) return;
    this.announcedClose = true;
    this.readyState = WebSocket.CLOSED;
    for (const cb of this.closeHandlers) cb();
    this.closeHandlers = [];
    this.messageHandlers = [];
    this.errorHandlers = [];
  }
}
