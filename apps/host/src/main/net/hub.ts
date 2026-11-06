import { randomUUID } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import {
  ClientMessage,
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_STALE_AFTER_MS,
  PROTOCOL_VERSION,
  type Cap,
  type ClientMessage as ClientMsg,
  type RosterEntry,
  type ServerPayload,
} from '@ic/protocol';
import type { PairingStore } from './pairing.ts';

/**
 * The room. An in-process Set of sockets, no broker.
 *
 * At two devices a pub/sub broker is pure overhead; the whole fan-out is a
 * for-loop. Everything here is about the two things that actually go wrong on
 * a phone: the socket dying silently, and the tab being backgrounded.
 */

export interface Device {
  id: string;
  sid: string;
  ws: PeerSocket;
  name: string;
  platform: RosterEntry['platform'];
  caps: Cap[];
  role: RosterEntry['role'];
  address: string;
  joinedAt: number;
  lastSeen: number;
  indicatorMounted: boolean;
  seq: number;
  /** Set when a capture.result header has arrived and its bytes have not. */
  awaitingBinary: { id: string; kind: 'frame' | 'audio'; mime: string } | null;
  /** True between audio.start and audio.stop: raw binary is PCM. */
  streamingAudio: boolean;
}

/**
 * The transport the hub needs from a device. A local WebSocket is wrapped into
 * this; a phone that arrives through the relay is a RelayPeer. Keeping the hub
 * transport-agnostic is what lets one protocol serve both paths.
 */
export interface PeerSocket {
  readonly readyState: number;
  send(data: string | Buffer): void;
  close(): void;
  onMessage(cb: (data: string | Buffer, isBinary: boolean) => void): void;
  onClose(cb: () => void): void;
  onError(cb: () => void): void;
}

export interface HubEvents {
  onJoin?(d: Device): void;
  onLeave?(d: Device, reason: string): void;
  onMessage?(d: Device, msg: ClientMsg): void;
  onBinary?(d: Device, meta: { id: string; kind: string; mime: string }, data: Buffer): void;
  /** 16 kHz mono Int16 PCM from a device microphone. */
  onAudio?(d: Device, pcm: Int16Array): void;
  onAudioState?(d: Device, streaming: boolean): void;
  onRosterChange?(roster: RosterEntry[]): void;
}

export class Hub {
  private wss = new WebSocketServer({ noServer: true });
  private devices = new Map<string, Device>();
  private heartbeat: NodeJS.Timeout | null = null;

  constructor(
    private readonly pairing: PairingStore,
    private readonly events: HubEvents = {},
  ) {
    this.startHeartbeat();
  }

  get deviceList(): Device[] {
    return [...this.devices.values()];
  }

  get roster(): RosterEntry[] {
    const now = Date.now();
    return this.deviceList.map((d) => ({
      deviceId: d.id,
      name: d.name,
      platform: d.platform,
      caps: d.caps,
      role: d.role,
      address: d.address,
      status: now - d.lastSeen > HEARTBEAT_STALE_AFTER_MS ? ('stale' as const) : ('live' as const),
      joinedAt: d.joinedAt,
    }));
  }

  /**
   * The upgrade gate. Four checks, in cost order so a scanner is rejected
   * before it costs us anything.
   */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, allowedOrigins: string[]): void {
    const deny = (code: number, msg: string) => {
      socket.write(`HTTP/1.1 ${code} ${msg}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    };

    // 1. Origin. A browser cannot forge this, so it stops any other page on
    //    the network from opening a socket against us.
    const origin = req.headers.origin;
    if (origin && !allowedOrigins.includes(origin)) return deny(403, 'Forbidden');

    // 2. Host. Blocks DNS-rebinding, where an attacker's domain resolves to
    //    this private IP and their page talks to us as though same-origin.
    const host = (req.headers.host ?? '').split(':')[0] ?? '';
    if (host && !/^[\d.]+$/.test(host) && host !== 'localhost') return deny(403, 'Forbidden');

    // 3. Session credential from the cookie.
    const sid = parseCookie(req.headers.cookie ?? '')['__Host-ic_sid'];
    const session = this.pairing.validate(sid);
    if (!session) return deny(401, 'Unauthorized');

    // 4. Protocol version. A phone that has been in a pocket across a redeploy
    //    is the common case; a half-understood dialect is worse than a refusal.
    const v = Number(new URL(req.url ?? '/', 'https://x').searchParams.get('v'));
    if (v !== PROTOCOL_VERSION) return deny(426, 'Upgrade Required');

    this.wss.handleUpgrade(req, socket, head, (ws) => this.accept(ws, session.sid, session.address));
  }

  private accept(ws: WebSocket, sid: string, address: string): void {
    this.register(wrapWs(ws), sid, address);
  }

  /**
   * Register a transport that did not arrive as a local socket - the relay's
   * outbound connection. Same device lifecycle, same events, same roster.
   */
  attachPeer(peer: PeerSocket, sid: string, address: string): string {
    return this.register(peer, sid, address).id;
  }

  private register(ws: PeerSocket, sid: string, address: string): Device {
    const device: Device = {
      id: randomUUID(),
      sid,
      ws,
      name: 'unknown',
      platform: 'unknown',
      caps: [],
      role: 'viewer',
      address,
      joinedAt: Date.now(),
      lastSeen: Date.now(),
      indicatorMounted: false,
      seq: 0,
      awaitingBinary: null,
      streamingAudio: false,
    };
    this.devices.set(device.id, device);

    ws.onMessage((data, isBinary) => this.onData(device, data, isBinary));
    ws.onClose(() => this.drop(device, 'closed'));
    ws.onError(() => this.drop(device, 'error'));

    this.events.onJoin?.(device);
    this.events.onRosterChange?.(this.roster);
    return device;
  }

  private onData(d: Device, data: string | Buffer, isBinary: boolean): void {
    d.lastSeen = Date.now();

    if (isBinary) {
      // Bytes ride in their own frame right after the JSON header. Base64 in
      // JSON would inflate a 200KB JPEG by a third and force the whole thing
      // through the string parser.
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);

      // A pending capture header always wins - it named these exact bytes.
      const meta = d.awaitingBinary;
      if (meta) {
        d.awaitingBinary = null;
        this.events.onBinary?.(d, meta, buf);
        return;
      }

      if (d.streamingAudio) {
        // Int16 PCM. An odd length means a torn frame, so drop it rather than
        // feed the segmenter a half sample and shift every sample after it.
        if (buf.byteLength % 2 !== 0) return;
        this.events.onAudio?.(
          d,
          new Int16Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)),
        );
        return;
      }
      return; // unsolicited binary: ignore rather than guess
    }

    let parsed: ClientMsg;
    try {
      parsed = ClientMessage.parse(JSON.parse(String(data)));
    } catch {
      // Malformed input from a device is not worth killing the socket over,
      // but it must never reach the pipeline unvalidated.
      return;
    }

    switch (parsed.t) {
      case 'device.hello':
        d.name = parsed.name;
        d.platform = parsed.platform;
        d.caps = parsed.caps;
        d.indicatorMounted = parsed.indicatorMounted;
        d.role = parsed.caps.some((c) => c === 'mic' || c === 'camera') ? 'capture' : 'viewer';
        this.pairing.attach(d.sid, d.id, d.name);
        this.events.onRosterChange?.(this.roster);
        break;
      case 'capture.result':
        d.awaitingBinary = { id: parsed.id, kind: parsed.kind, mime: parsed.mime };
        break;
      case 'audio.start':
        d.streamingAudio = true;
        this.events.onAudioState?.(d, true);
        break;
      case 'audio.stop':
        d.streamingAudio = false;
        this.events.onAudioState?.(d, false);
        break;
      case 'pong':
        break;
    }
    this.events.onMessage?.(d, parsed);
  }

  private drop(d: Device, reason: string): void {
    if (!this.devices.delete(d.id)) return;
    // A device that vanishes mid-stream must not leave its channel armed.
    if (d.streamingAudio) {
      d.streamingAudio = false;
      this.events.onAudioState?.(d, false);
    }
    try {
      d.ws.close();
    } catch {
      /* already gone */
    }
    this.events.onLeave?.(d, reason);
    this.events.onRosterChange?.(this.roster);
  }

  /** Send to one device. */
  send(d: Device, msg: ServerPayload): void {
    if (d.ws.readyState !== WebSocket.OPEN) return;
    const framed = { v: PROTOCOL_VERSION, seq: d.seq++, ts: Date.now(), ...msg };
    try {
      d.ws.send(JSON.stringify(framed));
    } catch {
      this.drop(d, 'send failed');
    }
  }

  /** Send to every device. */
  broadcast(msg: ServerPayload): void {
    for (const d of this.deviceList) this.send(d, msg);
  }

  /** Send to the first device advertising a capability. */
  sendToCapable(cap: Cap, msg: ServerPayload): Device | null {
    const target = this.deviceList.find((d) => d.caps.includes(cap));
    if (target) this.send(target, msg);
    return target ?? null;
  }

  kick(deviceId: string): boolean {
    const d = this.devices.get(deviceId);
    if (!d) return false;
    this.send(d, { t: 'error', code: 'kicked', message: 'Removed by the host.', fatal: true });
    this.pairing.revoke(d.sid);
    this.drop(d, 'kicked');
    return true;
  }

  private startHeartbeat(): void {
    this.heartbeat = setInterval(() => {
      for (const d of this.deviceList) {
        // A stale device is marked stale and nothing more. Android throttles
        // timers in a backgrounded tab, so a phone in a pocket misses pings
        // within seconds - that is normal, not a fault, and must NEVER cost it
        // a capture role.
        this.send(d, { t: 'ping' });
      }
      this.events.onRosterChange?.(this.roster);
    }, HEARTBEAT_INTERVAL_MS);
  }

  close(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    for (const d of this.deviceList) this.drop(d, 'shutdown');
    this.wss.close();
  }
}

/** Adapt the local `ws` socket to the transport the hub consumes. */
function wrapWs(ws: WebSocket): PeerSocket {
  return {
    get readyState() {
      return ws.readyState;
    },
    send: (data) => ws.send(data),
    close: () => ws.close(),
    onMessage: (cb) =>
      ws.on('message', (data: unknown, isBinary: boolean) => {
        const buf = Buffer.isBuffer(data)
          ? data
          : Array.isArray(data)
            ? Buffer.concat(data as Buffer[])
            : Buffer.from(data as ArrayBuffer);
        cb(buf, isBinary);
      }),
    onClose: (cb) => ws.on('close', () => cb()),
    onError: (cb) => ws.on('error', () => cb()),
  };
}

function parseCookie(header: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i === -1) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
