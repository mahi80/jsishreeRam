import { VadDetector, type VadOptions } from './vad.ts';
import type { Utterance } from './chunker.ts';
import type { AudioSource } from '../pipeline/transcript.ts';

/**
 * Turns a continuous 16 kHz Int16 stream into discrete utterances.
 *
 * Three things here are not obvious and all three are bugs if you get them
 * wrong:
 *
 * 1. PRE-ROLL. VAD only fires once speech is already loud enough, by which
 *    point the first consonant is gone ("...an you explain"). So every frame
 *    is pushed into a ring INCLUDING silent ones, and on speech start we
 *    prepend the preceding ~300 ms. The invariant is easy to break during an
 *    optimisation pass: if you skip ringing silent frames, pre-roll is empty
 *    exactly when it matters.
 *
 * 2. HANGOVER. Closing on the first silent frame shatters normal speech into
 *    fragments at every inter-word pause. Silence must persist before a
 *    segment closes.
 *
 * 3. THE CAP. A monologue with no real pause would otherwise buffer forever.
 *    At the cap we force-flush and start the next segment with a small overlap,
 *    so a word straddling the boundary appears in both halves and survives
 *    transcription instead of being sliced in two.
 */

export interface SegmenterOptions extends VadOptions {
  /**
   * Which channel this instance is reading. One Segmenter per channel, which
   * is what gives us speaker separation for free: system audio is the other
   * person, the microphone is you.
   */
  source: AudioSource;
  sampleRate?: number;
  /** Audio retained before speech onset. */
  preRollMs?: number;
  /** Silence required before a segment is considered finished. */
  hangoverMs?: number;
  /** Discard blips shorter than this - keyboard clicks, door slams. */
  minUtteranceMs?: number;
  /** Force-flush a monologue at this length. */
  maxUtteranceMs?: number;
  /** Audio replayed at the head of the next segment after a forced flush. */
  overlapMs?: number;
}

/** A segmenter's output: the chunker's Utterance plus the audio itself. */
export interface CapturedUtterance extends Utterance {
  pcm: Int16Array;
  /** True when this closed on the length cap rather than on silence. */
  forced: boolean;
  /**
   * Milliseconds the VAD actually called speech, excluding pre-roll and
   * hangover. This is the only honest measure of "was anything said" - the
   * wall duration of a 40ms click is ~740ms once padding is added.
   */
  speechMs: number;
}

function concat(chunks: Int16Array[], totalLength: number): Int16Array {
  const out = new Int16Array(totalLength);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

export class Segmenter {
  private readonly source: AudioSource;
  private readonly vad: VadDetector;
  private readonly sampleRate: number;
  private readonly preRollSamples: number;
  private readonly hangoverMs: number;
  private readonly minUtteranceMs: number;
  private readonly maxUtteranceMs: number;
  private readonly overlapSamples: number;

  /** Pre-roll ring. Fed EVERY frame, speech or not. See note 1 above. */
  private ring: Int16Array[] = [];
  private ringSamples = 0;

  private active: Int16Array[] = [];
  private activeSamples = 0;
  private startMs = 0;
  private lastSpeechMs = 0;
  private speechSamples = 0;
  private open = false;
  private counter = 0;
  private clockMs = 0;

  constructor(opts: SegmenterOptions) {
    this.source = opts.source;
    this.sampleRate = opts.sampleRate ?? 16_000;
    this.vad = new VadDetector(opts);
    this.preRollSamples = Math.round(((opts.preRollMs ?? 300) / 1000) * this.sampleRate);
    this.hangoverMs = opts.hangoverMs ?? 500;
    this.minUtteranceMs = opts.minUtteranceMs ?? 250;
    this.maxUtteranceMs = opts.maxUtteranceMs ?? 15_000;
    this.overlapSamples = Math.round(((opts.overlapMs ?? 500) / 1000) * this.sampleRate);
  }

  get isOpen(): boolean {
    return this.open;
  }

  get noiseFloorDb(): number {
    return this.vad.noiseFloor;
  }

  private samplesToMs(n: number): number {
    return (n / this.sampleRate) * 1000;
  }

  /**
   * Feed one frame of 16 kHz mono Int16. Returns any utterances that closed.
   * `nowMs` is stream time, not wall time, so a file source can run flat out.
   */
  push(frame: Int16Array, nowMs?: number): CapturedUtterance[] {
    const t = nowMs ?? this.clockMs;
    this.clockMs = t + this.samplesToMs(frame.length);

    const { speech } = this.vad.push(frame);
    const out: CapturedUtterance[] = [];

    if (speech && !this.open) {
      // Open, seeded with the pre-roll so the leading consonant survives.
      this.open = true;
      this.active = [...this.ring];
      this.activeSamples = this.ringSamples;
      this.startMs = Math.max(0, t - this.samplesToMs(this.ringSamples));
      this.lastSpeechMs = t;
      this.speechSamples = 0;
    }

    if (this.open) {
      this.active.push(frame);
      this.activeSamples += frame.length;
      if (speech) {
        this.lastSpeechMs = t;
        this.speechSamples += frame.length;
      }

      const lengthMs = this.samplesToMs(this.activeSamples);
      const silentForMs = t - this.lastSpeechMs;

      if (lengthMs >= this.maxUtteranceMs) {
        out.push(this.close(t, true));
      } else if (!speech && silentForMs >= this.hangoverMs) {
        const u = this.close(t, false);
        // Judge on actual speech content, not wall duration: pre-roll and
        // hangover together add ~700ms of padding to even a single click.
        if (u.speechMs >= this.minUtteranceMs) out.push(u);
      }
    }

    // Ring every frame, always. Note 1.
    this.ring.push(frame);
    this.ringSamples += frame.length;
    while (this.ringSamples > this.preRollSamples && this.ring.length > 0) {
      const dropped = this.ring.shift()!;
      this.ringSamples -= dropped.length;
    }

    return out;
  }

  /** End of stream: emit whatever is open. */
  flush(nowMs?: number): CapturedUtterance[] {
    if (!this.open) return [];
    return [this.close(nowMs ?? this.clockMs, false)];
  }

  private close(endMs: number, forced: boolean): CapturedUtterance {
    const pcm = concat(this.active, this.activeSamples);
    const u: CapturedUtterance = {
      id: `utt_${++this.counter}`,
      source: this.source,
      startMs: Math.round(this.startMs),
      endMs: Math.round(endMs),
      pcm,
      forced,
      speechMs: Math.round(this.samplesToMs(this.speechSamples)),
    };

    if (forced && this.overlapSamples > 0 && pcm.length > this.overlapSamples) {
      // Carry the tail into the next segment so a word spanning the cut is
      // transcribed once on each side rather than lost in the middle.
      const tail = pcm.subarray(pcm.length - this.overlapSamples);
      this.active = [tail];
      this.activeSamples = tail.length;
      this.startMs = endMs - this.samplesToMs(tail.length);
      this.lastSpeechMs = endMs;
      this.speechSamples = 0;
      this.open = true;
    } else {
      this.active = [];
      this.activeSamples = 0;
      this.open = false;
    }
    return u;
  }

  reset(): void {
    this.vad.reset();
    this.ring = [];
    this.ringSamples = 0;
    this.active = [];
    this.activeSamples = 0;
    this.speechSamples = 0;
    this.open = false;
    this.clockMs = 0;
  }
}

/** Minimal 16-bit PCM WAV container. Groq accepts wav and it costs nothing to build. */
export function pcmToWav(pcm: Int16Array, sampleRate = 16_000): Uint8Array {
  const bytes = pcm.length * 2;
  const buf = new ArrayBuffer(44 + bytes);
  const dv = new DataView(buf);
  const ascii = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) dv.setUint8(off + i, s.charCodeAt(i));
  };
  ascii(0, 'RIFF');
  dv.setUint32(4, 36 + bytes, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true); // PCM
  dv.setUint16(22, 1, true); // mono
  dv.setUint32(24, sampleRate, true);
  dv.setUint32(28, sampleRate * 2, true); // byte rate
  dv.setUint16(32, 2, true); // block align
  dv.setUint16(34, 16, true); // bits
  ascii(36, 'data');
  dv.setUint32(40, bytes, true);
  new Int16Array(buf, 44).set(pcm);
  return new Uint8Array(buf);
}
