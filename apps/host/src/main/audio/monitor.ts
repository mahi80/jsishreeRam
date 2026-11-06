/**
 * Packs the laptop's own audio for the phone.
 *
 * The phone plays 16 kHz mono PCM through Web Audio. Sending one message per
 * ASR frame (20 ms) would mean dozens of JSON envelopes a second per channel -
 * wasteful, and enough to exhaust the relay's free-plan request budget inside
 * one interview. So the channels are mixed here and emitted as 200 ms chunks:
 * the largest size that still reads as live (~0.4 s end to end including the
 * phone's jitter buffer).
 */

export const MONITOR_RATE = 16_000;
/** 200 ms at 16 kHz. */
export const MONITOR_CHUNK = 3_200;

/**
 * A source that stops for this long is dropped from the mix. The system-audio
 * channel is restarted whenever the default output device changes, and a dead
 * channel must not hold the other one silent forever.
 */
const STALE_SOURCE_MS = 1_500;
/**
 * Bound on a source's finished-chunk backlog. If one channel stalls while the
 * other keeps going, the backlog must not turn into a delayed echo when the
 * stalled one recovers.
 */
const MAX_QUEUED = 5;

interface SourceState {
  /** Samples of the chunk currently being filled. */
  partial: Int16Array;
  filled: number;
  /** Finished chunks waiting for the other sources to catch up. */
  done: Int16Array[];
  lastSeen: number;
}

/**
 * Mixes the system-audio and microphone channels onto one timeline.
 *
 * The two sources are captured separately (that separation is what tells you
 * who spoke), but a viewer only wants to hear the room. Both deliver continuous
 * 20 ms frames on independent clocks, so summing whatever arrives would either
 * concatenate them - microphone, then call audio, at half speed - or drift
 * apart. Each source gets its own buffer, and a chunk is emitted only when every
 * live source has a full 200 ms to contribute. That costs one chunk of latency
 * and buys a mix where both voices are present at once.
 */
export class MonitorMixer {
  private sources = new Map<string, SourceState>();

  /** Add one channel's samples. Returns every mixed chunk this completed. */
  add(source: string, pcm: Int16Array, now = Date.now()): Int16Array[] {
    this.expire(now);
    let st = this.sources.get(source);
    if (!st) {
      st = { partial: new Int16Array(MONITOR_CHUNK), filled: 0, done: [], lastSeen: now };
      this.sources.set(source, st);
    }
    st.lastSeen = now;

    let off = 0;
    while (off < pcm.length) {
      const n = Math.min(MONITOR_CHUNK - st.filled, pcm.length - off);
      st.partial.set(pcm.subarray(off, off + n), st.filled);
      st.filled += n;
      off += n;
      if (st.filled === MONITOR_CHUNK) {
        st.done.push(st.partial);
        if (st.done.length > MAX_QUEUED) st.done.shift();
        st.partial = new Int16Array(MONITOR_CHUNK);
        st.filled = 0;
      }
    }

    const out: Int16Array[] = [];
    for (;;) {
      // Every live source has to supply one full chunk, or the mix would shift
      // one channel in time relative to the other.
      if (this.sources.size === 0) break;
      let ready = true;
      for (const s of this.sources.values()) {
        if (s.done.length === 0) {
          ready = false;
          break;
        }
      }
      if (!ready) break;

      const mix = new Int16Array(MONITOR_CHUNK);
      for (const s of this.sources.values()) {
        const chunk = s.done.shift()!;
        for (let i = 0; i < MONITOR_CHUNK; i++) {
          const sum = mix[i]! + chunk[i]!;
          mix[i] = sum > 32_767 ? 32_767 : sum < -32_768 ? -32_768 : sum;
        }
      }
      out.push(mix);
    }
    return out;
  }

  /** Drop everything - a toggle or a channel restart must not splice. */
  reset(): void {
    this.sources.clear();
  }

  /** Samples currently held back, for tests and status. */
  get pending(): number {
    let total = 0;
    for (const s of this.sources.values()) total += s.filled + s.done.length * MONITOR_CHUNK;
    return total;
  }

  private expire(now: number): void {
    for (const [name, s] of this.sources) {
      if (now - s.lastSeen > STALE_SOURCE_MS) this.sources.delete(name);
    }
  }
}
