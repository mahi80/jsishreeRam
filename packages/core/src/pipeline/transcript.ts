export type AudioSource = 'system_audio' | 'host_mic' | 'device_mic';

export interface TranscriptEntry {
  id: string;
  text: string;
  startMs: number;
  endMs: number;
  source: AudioSource;
}

/**
 * Rolling transcript window.
 *
 * Bounded on purpose. Sending the whole session to the model each turn is the
 * obvious implementation and it fails twice over: cost grows quadratically
 * across an hour, and Groq's free tier is 8K TPM, which one long transcript
 * exhausts in a single request. A ~90 second window carries the thread of the
 * current exchange, which is all a follow-up like "why did you pick that?"
 * actually needs.
 */
export class TranscriptRing {
  private entries: TranscriptEntry[] = [];
  private readonly windowMs: number;
  private readonly maxEntries: number;

  // Written longhand rather than as constructor parameter properties: those
  // are TypeScript-only sugar, and Node's strip-only type removal rejects
  // them outright, so this file could not be run directly.
  constructor(windowMs = 120_000, maxEntries = 80) {
    this.windowMs = windowMs;
    this.maxEntries = maxEntries;
  }

  add(e: TranscriptEntry): void {
    this.entries.push(e);
    this.evict(e.endMs);
  }

  private evict(nowMs: number): void {
    const cutoff = nowMs - this.windowMs;
    while (this.entries.length > 0 && this.entries[0]!.endMs < cutoff) this.entries.shift();
    while (this.entries.length > this.maxEntries) this.entries.shift();
  }

  get all(): readonly TranscriptEntry[] {
    return this.entries;
  }

  get size(): number {
    return this.entries.length;
  }

  /** Most recent entry from a given channel, if any. */
  lastFrom(source: AudioSource): TranscriptEntry | undefined {
    for (let i = this.entries.length - 1; i >= 0; i--) {
      if (this.entries[i]!.source === source) return this.entries[i];
    }
    return undefined;
  }

  /**
   * The prompt context. Channels are labelled rather than merged, because
   * "who said this" is exactly what makes a follow-up answerable - and it is
   * free here, since the two channels are captured separately.
   */
  contextFor(windowMs = 90_000, nowMs?: number): string {
    const end = nowMs ?? this.entries.at(-1)?.endMs ?? 0;
    const cutoff = end - windowMs;
    return this.entries
      .filter((e) => e.endMs >= cutoff)
      .map((e) => `${e.source === 'system_audio' ? 'Them' : 'Me'}: ${e.text}`)
      .join('\n');
  }

  clear(): void {
    this.entries = [];
  }
}
