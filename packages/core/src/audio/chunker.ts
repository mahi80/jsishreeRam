import { ASR_MODELS, type AsrModelKey } from '../llm/models.ts';

/**
 * Coalesces VAD utterances into ASR requests against a provider minimum
 * billing unit.
 *
 * Groq bills a 10-second minimum per transcription request. A 2-second
 * "yes, exactly" therefore costs exactly as much as ten seconds of speech.
 * Sending each utterance as it closes is the obvious implementation and it
 * can cost 4-5x what it needs to over an hour of conversation.
 *
 * The whole design is one tension: hold utterances to fill the billing floor
 * (cheaper, fewer requests) versus emit immediately (lower latency). The hold
 * is bounded by `maxHoldMs`, which is a latency promise, not an optimisation
 * knob - past that deadline we flush whatever we have and eat the cost.
 *
 * Pure state machine. No I/O, no timers, no clock of its own: the caller
 * supplies `nowMs`, which is what makes it exhaustively testable.
 */

export interface Utterance {
  id: string;
  /** Milliseconds since session start. */
  startMs: number;
  endMs: number;
  source: 'system_audio' | 'host_mic' | 'device_mic';
}

export type FlushReason =
  | 'billing_target' // accumulated enough speech to fill the billing floor
  | 'max_chunk' // hit the hard size cap
  | 'hold_deadline' // latency budget expired; flushing under-filled
  | 'explicit'; // session stop, or the operator asked for an answer now

export interface Chunk {
  id: string;
  utterances: Utterance[];
  /** Sum of utterance durations. Silence between them is NOT uploaded. */
  audioMs: number;
  /** What the provider will actually charge for, after the minimum is applied. */
  billedMs: number;
  reason: FlushReason;
  createdAtMs: number;
}

export interface ChunkerOptions {
  asrModel: AsrModelKey;
  /**
   * Stop accumulating once we have this much speech. Defaults to the
   * provider's minimum billing unit - past it, every extra second is
   * paid for anyway, so holding longer only adds latency.
   */
  targetMs?: number;
  /** Hard ceiling on one request, bounding upload size and worst-case latency. */
  maxChunkMs?: number;
  /**
   * Latency promise. Once the oldest held utterance is this old we flush,
   * even though the chunk is under-filled and we will be billed for the
   * full minimum.
   */
  maxHoldMs?: number;
}

export class Chunker {
  private held: Utterance[] = [];
  private heldAudioMs = 0;
  private firstHeldAtMs: number | null = null;
  private counter = 0;

  private readonly minBilledMs: number;
  private readonly targetMs: number;
  private readonly maxChunkMs: number;
  private readonly maxHoldMs: number;

  constructor(opts: ChunkerOptions) {
    this.minBilledMs = ASR_MODELS[opts.asrModel].minBilledSeconds * 1000;
    this.targetMs = opts.targetMs ?? this.minBilledMs;
    this.maxChunkMs = opts.maxChunkMs ?? 25_000;
    this.maxHoldMs = opts.maxHoldMs ?? 4_000;

    if (this.maxChunkMs < this.targetMs) {
      throw new Error('maxChunkMs must be >= targetMs');
    }
  }

  /** Speech held but not yet sent. Exposed for diagnostics and tests. */
  get pendingMs(): number {
    return this.heldAudioMs;
  }

  get pendingCount(): number {
    return this.held.length;
  }

  /**
   * Offer a closed utterance. Returns the chunks that became ready as a
   * result - usually none, sometimes one, and more than one only when a
   * single utterance is longer than maxChunkMs.
   */
  push(u: Utterance, nowMs: number): Chunk[] {
    if (u.endMs < u.startMs) throw new Error(`utterance ${u.id} ends before it starts`);

    // A single utterance longer than the cap cannot be emitted atomically.
    // The segmenter is supposed to cap at 15s, so reaching here means an
    // upstream bug - but dropping or truncating live audio is a far worse
    // failure than a clean split, so slice the time range and carry on.
    // The caller slices its PCM by the same range. No overlap is added here:
    // overlap is the segmenter's job, and adding it would duplicate audio.
    const duration = u.endMs - u.startMs;
    if (duration > this.maxChunkMs) {
      const out: Chunk[] = [];
      let start = u.startMs;
      let part = 0;
      while (start < u.endMs) {
        const end = Math.min(start + this.maxChunkMs, u.endMs);
        out.push(...this.push({ ...u, id: `${u.id}#${part++}`, startMs: start, endMs: end }, nowMs));
        start = end;
      }
      return out;
    }

    const out: Chunk[] = [];
    this.firstHeldAtMs ??= nowMs;
    this.held.push(u);
    this.heldAudioMs += duration;

    // Held audio from earlier utterances plus this one can still cross the cap.
    while (this.held.length > 0 && this.heldAudioMs >= this.maxChunkMs) {
      out.push(this.emit('max_chunk', nowMs));
    }

    if (this.held.length > 0 && this.heldAudioMs >= this.targetMs) {
      out.push(this.emit('billing_target', nowMs));
    }
    return out;
  }

  /**
   * Time-based flush. Call on a timer; it is a no-op unless the latency
   * budget for held audio has actually expired.
   */
  tick(nowMs: number): Chunk[] {
    if (this.held.length === 0 || this.firstHeldAtMs === null) return [];
    if (nowMs - this.firstHeldAtMs < this.maxHoldMs) return [];
    return [this.emit('hold_deadline', nowMs)];
  }

  /** Force everything out - session stop, or a manual answer request. */
  flush(nowMs: number): Chunk[] {
    if (this.held.length === 0) return [];
    return [this.emit('explicit', nowMs)];
  }

  private emit(reason: FlushReason, nowMs: number): Chunk {
    const take: Utterance[] = [];
    let takenMs = 0;

    if (reason === 'max_chunk') {
      // Fill up to the cap, leaving the remainder held for the next chunk.
      while (this.held.length > 0) {
        const next = this.held[0]!;
        const dur = next.endMs - next.startMs;
        if (take.length > 0 && takenMs + dur > this.maxChunkMs) break;
        take.push(this.held.shift()!);
        takenMs += dur;
        if (takenMs >= this.maxChunkMs) break;
      }
    } else {
      take.push(...this.held);
      takenMs = this.heldAudioMs;
      this.held = [];
    }

    this.heldAudioMs -= takenMs;
    this.firstHeldAtMs = this.held.length > 0 ? nowMs : null;

    return {
      id: `chunk_${++this.counter}`,
      utterances: take,
      audioMs: takenMs,
      billedMs: Math.max(takenMs, this.minBilledMs),
      reason,
      createdAtMs: nowMs,
    };
  }
}

/** What a chunk actually costs, in USD. */
export function chunkCostUsd(chunk: Chunk, asrModel: AsrModelKey): number {
  const m = ASR_MODELS[asrModel];
  return (chunk.billedMs / 1000 / 3600) * m.perAudioHour;
}
