import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Agent, fetch as undiciFetch } from 'undici';
import WebSocket from 'ws';
import { PROTOCOL_VERSION, PairPayload, ServerMessage } from '@ic/protocol';
import { Hub } from '../../apps/host/src/main/net/hub.ts';
import { PairingStore } from '../../apps/host/src/main/net/pairing.ts';
import { startServer, type ServerHandle } from '../../apps/host/src/main/net/server.ts';
import { ensureCerts } from '../../apps/host/src/main/net/tls.ts';

/**
 * The virtual phone.
 *
 * A real protocol participant, not a mock: it does the same token exchange,
 * presents the same cookie, negotiates the same protocol version, and parses
 * every frame through the same Zod schemas the phone uses. A protocol change
 * that would break the real device breaks this test first.
 *
 * This is what turns "plug in a phone and squint" into a CI assertion.
 */

let dir: string;
let certDir: string;
let staticDir: string;
let pairing: PairingStore;
let hub: Hub;
let server: ServerHandle;
let caPem: string;
let base: string;
let agent: Agent;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ic-lan-'));
  certDir = join(dir, 'certs');
  staticDir = join(dir, 'static');
  mkdirSync(staticDir, { recursive: true });
  writeFileSync(join(staticDir, 'index.html'), '<!doctype html><title>stub</title>');

  caPem = ensureCerts(certDir).caPem;
  pairing = new PairingStore();
  hub = new Hub(pairing);
  server = await startServer({ certDir, staticDir, pairing, hub });
  base = `https://127.0.0.1:${server.port}`;

  // Trust ONLY our own CA - the same trust decision the phone makes after
  // installing it, so a broken chain fails here rather than on the device.
  agent = new Agent({ connect: { ca: caPem } });
});

afterAll(async () => {
  hub.close();
  await server.close();
  await agent.close();
  rmSync(dir, { recursive: true, force: true });
});

async function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  return undiciFetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
    dispatcher: agent,
  });
}

/** Redeem a token and return the session cookie, as the phone does. */
async function pairPhone(token: string): Promise<string> {
  const res = await post('/pair', { token });
  expect(res.status).toBe(200);
  const cookie = res.headers.get('set-cookie');
  expect(cookie, 'no session cookie issued').toBeTruthy();
  return cookie!.split(';')[0]!;
}

function openSocket(cookie: string, version = PROTOCOL_VERSION): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`wss://127.0.0.1:${server.port}/?v=${version}`, {
      ca: caPem,
      headers: { cookie, origin: `https://127.0.0.1:${server.port}` },
    });
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
    ws.once('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
  });
}

function nextMessage(ws: WebSocket, predicate: (m: unknown) => boolean, ms = 4000) {
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out waiting for message')), ms);
    const onMsg = (raw: WebSocket.RawData) => {
      // Parsed through the SAME schema the phone uses.
      const parsed = ServerMessage.safeParse(JSON.parse(String(raw)));
      if (!parsed.success) return;
      if (!predicate(parsed.data)) return;
      clearTimeout(timer);
      ws.off('message', onMsg);
      resolve(parsed.data as unknown as Record<string, unknown>);
    };
    ws.on('message', onMsg);
  });
}

describe('TLS and serving', () => {
  it('serves over HTTPS validated against the local CA', async () => {
    const res = await undiciFetch(`${base}/healthz`, { dispatcher: agent });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; addresses: string[] };
    expect(body.ok).toBe(true);
    expect(body.addresses).toContain('127.0.0.1');
  });

  it('rejects the connection when the CA is not trusted', async () => {
    // Exactly what a phone WITHOUT the CA installed sees.
    const naked = new Agent();
    await expect(undiciFetch(`${base}/healthz`, { dispatcher: naked })).rejects.toThrow();
    await naked.close();
  });

  it('serves ca.crt so the phone can bootstrap trust', async () => {
    const res = await undiciFetch(`${base}/ca.crt`, { dispatcher: agent });
    expect(res.headers.get('content-type')).toBe('application/x-x509-ca-cert');
    expect(await res.text()).toContain('BEGIN CERTIFICATE');
  });

  it('contains path traversal inside the static directory', async () => {
    for (const p of ['/../../secrets.enc', '/%2e%2e%2f%2e%2e%2fca.key', '/certs/ca.key']) {
      const res = await undiciFetch(`${base}${p}`, { dispatcher: agent });
      const text = await res.text();
      expect(text, `${p} leaked key material`).not.toContain('PRIVATE KEY');
    }
  });
});

describe('pairing', () => {
  it('exchanges a one-time token for a session cookie', async () => {
    const cookie = await pairPhone(pairing.issue());
    expect(cookie).toContain('__Host-ic_sid=');
  });

  it('refuses to reuse a token', async () => {
    const token = pairing.issue();
    await pairPhone(token);
    const again = await post('/pair', { token });
    expect(again.status).toBe(401);
    expect((await again.json()) as { reason: string }).toMatchObject({ reason: 'used' });
  });

  it('refuses an expired token', async () => {
    const token = pairing.issue(Date.now() - 200_000); // issued over 120s ago
    const res = await post('/pair', { token });
    expect(res.status).toBe(401);
    expect((await res.json()) as { reason: string }).toMatchObject({ reason: 'expired' });
  });

  it('rate limits guessing', async () => {
    const fresh = new PairingStore();
    const results = Array.from({ length: 8 }, () => fresh.redeem('wrong', '1.2.3.4'));
    expect(results.filter((r) => !r.ok && r.reason === 'rate_limited').length).toBeGreaterThan(0);
  });
});

describe('websocket gate', () => {
  it('refuses an upgrade with no session cookie', async () => {
    await expect(openSocket('')).rejects.toThrow(/401/);
  });

  it('refuses an upgrade carrying a forged session id', async () => {
    await expect(openSocket('__Host-ic_sid=made-up-value')).rejects.toThrow(/401/);
  });

  it('refuses a protocol version mismatch', async () => {
    // The phone-in-a-pocket-across-a-redeploy case. A hard refusal beats a
    // half-understood dialect.
    const cookie = await pairPhone(pairing.issue());
    await expect(openSocket(cookie, 99)).rejects.toThrow(/426/);
  });

  it('refuses an upgrade from a foreign Origin', async () => {
    const cookie = await pairPhone(pairing.issue());
    await expect(
      new Promise((resolve, reject) => {
        const ws = new WebSocket(`wss://127.0.0.1:${server.port}/?v=${PROTOCOL_VERSION}`, {
          ca: caPem,
          headers: { cookie, origin: 'https://evil.example.com' },
        });
        ws.once('open', () => resolve('opened'));
        ws.once('error', reject);
        ws.once('unexpected-response', (_q, r) => reject(new Error(`HTTP ${r.statusCode}`)));
      }),
    ).rejects.toThrow(/403/);
  });
});

describe('the room', () => {
  it('completes a full pair -> connect -> hello -> roster round trip', async () => {
    const cookie = await pairPhone(pairing.issue());
    const ws = await openSocket(cookie);

    ws.send(
      JSON.stringify({
        v: PROTOCOL_VERSION,
        seq: 0,
        ts: Date.now(),
        t: 'device.hello',
        name: 'Virtual phone',
        platform: 'android',
        caps: ['display', 'camera', 'mic'],
        indicatorMounted: true,
      }),
    );

    await new Promise((r) => setTimeout(r, 150));
    const roster = hub.roster;
    const me = roster.find((d) => d.name === 'Virtual phone');
    expect(me, 'device never appeared in the roster').toBeTruthy();
    // Advertising mic/camera makes it a capture device, not just a viewer.
    expect(me!.role).toBe('capture');
    expect(me!.status).toBe('live');
    ws.close();
  });

  it('broadcasts to every connected viewer identically', async () => {
    const a = await openSocket(await pairPhone(pairing.issue()));
    const b = await openSocket(await pairPhone(pairing.issue()));

    const waitA = nextMessage(a, (m) => (m as { t: string }).t === 'transcript.segment');
    const waitB = nextMessage(b, (m) => (m as { t: string }).t === 'transcript.segment');

    hub.broadcast({
      t: 'transcript.segment',
      segmentId: 'seg1',
      text: 'How would you evaluate a RAG system?',
      startMs: 0,
      endMs: 2000,
      source: 'system_audio',
      final: true,
    });

    const [ma, mb] = await Promise.all([waitA, waitB]);
    expect(ma['text']).toBe(mb['text']);
    expect(ma['text']).toContain('evaluate a RAG system');
    a.close();
    b.close();
  });

  it('kick revokes the credential so the device cannot simply reconnect', async () => {
    const cookie = await pairPhone(pairing.issue());
    const ws = await openSocket(cookie);
    ws.send(
      JSON.stringify({
        v: PROTOCOL_VERSION,
        seq: 0,
        ts: Date.now(),
        t: 'device.hello',
        name: 'Doomed',
        platform: 'android',
        caps: ['display'],
        indicatorMounted: true,
      }),
    );
    await new Promise((r) => setTimeout(r, 150));

    const target = hub.roster.find((d) => d.name === 'Doomed')!;
    expect(hub.kick(target.deviceId)).toBe(true);
    await new Promise((r) => setTimeout(r, 150));
    expect(hub.roster.find((d) => d.name === 'Doomed')).toBeUndefined();

    // The whole point of a server-side session rather than a JWT: the same
    // cookie is dead immediately, so a kicked device cannot walk back in.
    await expect(openSocket(cookie)).rejects.toThrow(/401/);
  });

  it('emits the QR payload the phone can actually parse', () => {
    const payload = {
      v: PROTOCOL_VERSION,
      h: ['192.168.1.36', '10.0.0.7'],
      p: server.port,
      t: pairing.issue(),
      n: 'Interview Copilot',
    };
    const roundTripped = PairPayload.parse(JSON.parse(JSON.stringify(payload)));
    expect(roundTripped.h[0]).toBe('192.168.1.36');
    expect(roundTripped.t.length).toBeGreaterThanOrEqual(16);
  });
});
