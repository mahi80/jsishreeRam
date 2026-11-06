import { afterEach, describe, expect, it } from 'vitest';
import {
  PROTOCOL_VERSION,
  ScreenFrame,
  MonitorAudio,
  ServerMessage,
  ViewSet,
} from '@ic/protocol';
import { Hub, type PeerSocket } from '../../apps/host/src/main/net/hub.ts';
import { PairingStore } from '../../apps/host/src/main/net/pairing.ts';
import { MonitorMixer, MONITOR_CHUNK } from '../../apps/host/src/main/audio/monitor.ts';

/**
 * The phone-viewer contract: what the host is allowed to send, what the phone
 * is allowed to ask for, and the mixer in between.
 *
 * The size caps here are not decoration. The relay closes a socket that carries
 * a text frame over 512 KB (4009), so a screen JPEG that grows past its cap
 * would present as a random disconnect in the middle of an interview.
 */

const envelope = { v: PROTOCOL_VERSION, seq: 0, ts: 1_800_000_000_000 };

describe('view protocol', () => {
  it('lets the phone ask for screen and monitor independently', () => {
    expect(ViewSet.parse({ ...envelope, t: 'view.set', screen: true }).monitor).toBeUndefined();
    expect(ViewSet.parse({ ...envelope, t: 'view.set', monitor: true }).screen).toBeUndefined();
  });

  it('names the host as the authority with a level-triggered view.state', () => {
    const parsed = ServerMessage.parse({
      ...envelope,
      t: 'view.state',
      screen: true,
      monitor: false,
    });
    expect(parsed).toMatchObject({ t: 'view.state', screen: true, monitor: false });
  });

  it('accepts a frame at the cap and refuses one past it', () => {
    const atCap = 'A'.repeat(420_000);
    expect(ScreenFrame.parse({ ...envelope, t: 'screen.frame', data: atCap, w: 960, h: 540, at: 1, live: true }).data).toHaveLength(420_000);
    expect(() =>
      ScreenFrame.parse({ ...envelope, t: 'screen.frame', data: 'A'.repeat(420_001), w: 960, h: 540, at: 1, live: true }),
    ).toThrow();
  });

  it('keeps the audio chunk under its base64 cap and at 16 kHz', () => {
    const pcm = 'B'.repeat(24_000);
    expect(MonitorAudio.parse({ ...envelope, t: 'monitor.audio', rate: 16_000, pcm, n: 3 }).n).toBe(3);
    expect(() => MonitorAudio.parse({ ...envelope, t: 'monitor.audio', rate: 48_000, pcm, n: 3 })).toThrow();
    expect(() =>
      MonitorAudio.parse({ ...envelope, t: 'monitor.audio', rate: 16_000, pcm: 'B'.repeat(24_001), n: 3 }),
    ).toThrow();
  });
});

class FakePeer implements PeerSocket {
  readyState = 1;
  private handler: ((data: string | Buffer, isBinary: boolean) => void) | null = null;

  send(): void {}
  close(): void {}
  onMessage(cb: (data: string | Buffer, isBinary: boolean) => void): void {
    this.handler = cb;
  }
  onClose(): void {}
  onError(): void {}

  feed(msg: Record<string, unknown>): void {
    this.handler?.(JSON.stringify({ ...envelope, ...msg }), false);
  }
}

describe('hub routing for the viewer', () => {
  let hub: Hub | null = null;

  afterEach(() => {
    hub?.close();
    hub = null;
  });

  it('forwards view.set and screen.snapshot to the host exactly once', () => {
    const seen: string[] = [];
    hub = new Hub(new PairingStore(), { onMessage: (_d, m) => seen.push(m.t) });
    const peer = new FakePeer();
    hub.attachPeer(peer, 'relay-sid', 'relay');

    peer.feed({ t: 'device.hello', name: 'Phone', platform: 'android', caps: ['display'], indicatorMounted: true });
    peer.feed({ t: 'view.set', screen: true, monitor: false });
    peer.feed({ t: 'screen.snapshot' });

    expect(seen).toEqual(['device.hello', 'view.set', 'screen.snapshot']);
  });

  it('drops a malformed view.set instead of guessing what it meant', () => {
    const seen: string[] = [];
    hub = new Hub(new PairingStore(), { onMessage: (_d, m) => seen.push(m.t) });
    const peer = new FakePeer();
    hub.attachPeer(peer, 'relay-sid', 'relay');

    peer.feed({ t: 'view.set', screen: 'yes' });
    expect(seen).toEqual([]);
  });
});

describe('MonitorMixer', () => {
  const chunk = (value: number) => new Int16Array(MONITOR_CHUNK).fill(value);

  it('emits a full chunk only when 200 ms have accumulated', () => {
    const mixer = new MonitorMixer();
    expect(mixer.add('host_mic', chunk(0).subarray(0, 1_600))).toHaveLength(0);
    expect(mixer.pending).toBe(1_600);
    const done = mixer.add('host_mic', chunk(0).subarray(0, 1_600));
    expect(done).toHaveLength(1);
    expect(done[0]).toHaveLength(MONITOR_CHUNK);
    expect(mixer.pending).toBe(0);
  });

  it('sums both channels into ONE chunk on a shared clock', () => {
    const mixer = new MonitorMixer();
    const half = MONITOR_CHUNK / 2;
    // Each source fills its own buffer; nothing can be mixed until both have a
    // whole 200 ms, or the two voices would be offset against each other.
    expect(mixer.add('host_mic', new Int16Array(half).fill(1_000))).toHaveLength(0);
    expect(mixer.add('system_audio', new Int16Array(half).fill(2_000))).toHaveLength(0);
    expect(mixer.add('host_mic', new Int16Array(half).fill(1_000))).toHaveLength(0);
    const done = mixer.add('system_audio', new Int16Array(half).fill(2_000));
    expect(done).toHaveLength(1);
    expect(done[0]![0]).toBe(3_000);
    expect(done[0]!.at(-1)).toBe(3_000);
  });

  it('clips instead of wrapping when two loud channels collide', () => {
    const mixer = new MonitorMixer();
    const half = new Int16Array(MONITOR_CHUNK / 2).fill(30_000);
    mixer.add('host_mic', half);
    mixer.add('system_audio', half);
    mixer.add('host_mic', half);
    const done = mixer.add('system_audio', half);
    // Wrapping would turn a loud moment into a click of the opposite sign.
    expect(done).toHaveLength(1);
    expect(done[0]![0]).toBe(32_767);
    expect(done[0]!.at(-1)).toBe(32_767);
  });

  it('keeps emitting for a lone channel', () => {
    const mixer = new MonitorMixer();
    expect(mixer.add('host_mic', chunk(500))).toHaveLength(1);
    expect(mixer.add('host_mic', chunk(500))).toHaveLength(1);
  });

  it('drops a dead source so the live one keeps flowing', () => {
    const mixer = new MonitorMixer();
    // The system-audio channel registers, then stops (device change) - holding
    // every finished microphone chunk hostage to a channel that is gone.
    mixer.add('system_audio', new Int16Array(1_600), 1_000);
    expect(mixer.add('host_mic', chunk(700), 1_100)).toHaveLength(0);

    const done = mixer.add('host_mic', chunk(700), 2_600);
    expect(done).toHaveLength(2);
    expect(done[0]![0]).toBe(700);
  });

  it('drops a partial chunk on reset rather than splicing it in', () => {
    const mixer = new MonitorMixer();
    mixer.add('host_mic', new Int16Array(MONITOR_CHUNK - 1).fill(500));
    expect(mixer.pending).toBe(MONITOR_CHUNK - 1);
    mixer.reset();
    expect(mixer.pending).toBe(0);
    const done = mixer.add('host_mic', chunk(0));
    expect(done[0]![0]).toBe(0);
  });

  it('splits an oversized frame across chunk boundaries', () => {
    const mixer = new MonitorMixer();
    const done = mixer.add('host_mic', new Int16Array(MONITOR_CHUNK * 2 + 10));
    expect(done).toHaveLength(2);
    expect(mixer.pending).toBe(10);
  });
});
