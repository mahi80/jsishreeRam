import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { Agent, fetch as undiciFetch } from 'undici';
import { PROTOCOL_VERSION } from '@ic/protocol';
import { Hub } from '../../apps/host/src/main/net/hub.ts';
import { PairingStore } from '../../apps/host/src/main/net/pairing.ts';
import { startServer, type ServerHandle } from '../../apps/host/src/main/net/server.ts';
import { ensureCerts } from '../../apps/host/src/main/net/tls.ts';

/**
 * The phone-microphone streaming path.
 *
 * The phone sends audio.start, then raw binary PCM frames on the same socket
 * with no per-frame JSON, then audio.stop. The host must route those bytes to
 * the audio pipeline as Int16 PCM - and ONLY between start and stop, never
 * as an unsolicited blob.
 */

let dir: string;
let pairing: PairingStore;
let hub: Hub;
let server: ServerHandle;
let caPem: string;
let agent: Agent;
const received: { pcm: Int16Array; deviceName: string }[] = [];
const stateChanges: boolean[] = [];

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ic-mic-'));
  const staticDir = join(dir, 'static');
  mkdirSync(staticDir, { recursive: true });
  writeFileSync(join(staticDir, 'index.html'), '<!doctype html><title>stub</title>');

  caPem = ensureCerts(join(dir, 'certs')).caPem;
  pairing = new PairingStore();
  hub = new Hub(pairing, {
    onAudio: (d, pcm) => received.push({ pcm, deviceName: d.name }),
    onAudioState: (_d, streaming) => stateChanges.push(streaming),
  });
  server = await startServer({ certDir: join(dir, 'certs'), staticDir, pairing, hub });
  agent = new Agent({ connect: { ca: caPem } });
});

afterAll(async () => {
  hub.close();
  await server.close();
  await agent.close();
  rmSync(dir, { recursive: true, force: true });
});

async function connectedPhone(): Promise<WebSocket> {
  const res = await undiciFetch(`https://127.0.0.1:${server.port}/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: pairing.issue() }),
    dispatcher: agent,
  });
  const cookie = res.headers.get('set-cookie')!.split(';')[0]!;
  const ws = new WebSocket(`wss://127.0.0.1:${server.port}/?v=${PROTOCOL_VERSION}`, {
    ca: caPem,
    headers: { cookie, origin: `https://127.0.0.1:${server.port}` },
  });
  await new Promise((r, j) => {
    ws.once('open', r);
    ws.once('error', j);
    ws.once('unexpected-response', (_q, res2) => j(new Error(`HTTP ${res2.statusCode}`)));
  });
  ws.send(
    JSON.stringify({
      v: PROTOCOL_VERSION,
      seq: 0,
      ts: Date.now(),
      t: 'device.hello',
      name: 'Test phone',
      platform: 'android',
      caps: ['display', 'mic'],
      indicatorMounted: true,
    }),
  );
  await new Promise((r) => setTimeout(r, 80));
  return ws;
}

function frame(msg: object): string {
  return JSON.stringify({ v: PROTOCOL_VERSION, seq: 1, ts: Date.now(), ...msg });
}

describe('phone microphone streaming', () => {
  it('routes PCM only between audio.start and audio.stop', async () => {
    received.length = 0;
    stateChanges.length = 0;
    const ws = await connectedPhone();

    // Binary BEFORE start must be ignored - not guessed as audio.
    ws.send(new Int16Array([1, 2, 3, 4]).buffer);
    await new Promise((r) => setTimeout(r, 40));
    expect(received).toHaveLength(0);

    ws.send(frame({ t: 'audio.start', sampleRate: 16_000 }));
    await new Promise((r) => setTimeout(r, 40));
    expect(stateChanges).toContain(true);

    // A 320-sample frame (20 ms at 16 kHz).
    const pcm = new Int16Array(320);
    for (let i = 0; i < pcm.length; i++) pcm[i] = ((i * 97) % 2000) - 1000;
    ws.send(pcm.buffer);
    await new Promise((r) => setTimeout(r, 60));

    expect(received.length).toBeGreaterThan(0);
    expect(received[0]!.pcm.length).toBe(320);
    expect(received[0]!.deviceName).toBe('Test phone');
    expect(Array.from(received[0]!.pcm.slice(0, 5))).toEqual(Array.from(pcm.slice(0, 5)));

    ws.send(frame({ t: 'audio.stop' }));
    await new Promise((r) => setTimeout(r, 40));
    expect(stateChanges.at(-1)).toBe(false);

    // Binary AFTER stop is ignored again.
    const before = received.length;
    ws.send(new Int16Array([9, 9]).buffer);
    await new Promise((r) => setTimeout(r, 40));
    expect(received.length).toBe(before);

    ws.close();
  });

  it('drops a torn (odd-byte) frame rather than shifting every sample', async () => {
    received.length = 0;
    const ws = await connectedPhone();
    ws.send(frame({ t: 'audio.start', sampleRate: 16_000 }));
    await new Promise((r) => setTimeout(r, 40));

    // 7 bytes: not a whole number of Int16 samples. Feeding this would offset
    // every subsequent sample by a byte and turn speech into static.
    ws.send(Buffer.from([1, 2, 3, 4, 5, 6, 7]));
    await new Promise((r) => setTimeout(r, 40));
    expect(received).toHaveLength(0);

    ws.close();
  });

  it('clears the streaming flag if the phone vanishes mid-stream', async () => {
    stateChanges.length = 0;
    const ws = await connectedPhone();
    ws.send(frame({ t: 'audio.start', sampleRate: 16_000 }));
    await new Promise((r) => setTimeout(r, 40));
    expect(stateChanges.at(-1)).toBe(true);

    // Yank the socket without an audio.stop - a locked phone, a dead battery.
    ws.terminate();
    await new Promise((r) => setTimeout(r, 80));
    // The channel must not be left armed on a device that is gone.
    expect(stateChanges.at(-1)).toBe(false);
  });
});
