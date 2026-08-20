/**
 * Voice activity detection over 16 kHz mono Int16 frames.
 *
 * Deliberately energy-based rather than Silero/ONNX. Silero is better in noise,
 * but it drags onnxruntime-web plus a WASM asset and a model file into an
 * Electron bundle with a strict CSP - a real source of load-time failure for a
 * marginal gain on our actual input, which is a single remote voice arriving
 * clean over Zoom's own noise suppression.
 *
 * The interface is the point: `VadDetector` can be swapped for a Silero-backed
 * implementation without touching the segmenter, so this is a starting
 * position, not a ceiling.
 *
 * What makes it work in practice is the adaptive noise floor. A fixed dBFS
 * threshold fails the moment someone joins from a cafe or a fan spins up; this
 * tracks the ambient level during silence and requires speech to clear it by a
 * margin, so it re-calibrates instead of jamming on or off.
 */

export interface VadOptions {
  sampleRate?: number;
  /** How far above the tracked noise floor counts as speech, in dB. */
  speechMarginDb?: number;
  /** Hysteresis: dropping out needs a lower bar than getting in. */
  releaseMarginDb?: number;
  /** Absolute floor. Below this is silence no matter what the noise floor says. */
  absoluteSilenceDb?: number;
  /** Noise floor adaptation rate per frame while silent (0-1, higher = faster). */
  noiseAdaptRate?: number;
}

export interface VadFrameResult {
  speech: boolean;
  db: number;
  noiseFloorDb: number;
}

const MIN_DB = -100;

/** RMS level of an Int16 frame in dBFS. */
export function frameDb(frame: Int16Array): number {
  if (frame.length === 0) return MIN_DB;
  let sum = 0;
  for (let i = 0; i < frame.length; i++) {
    const s = frame[i]! / 32768;
    sum += s * s;
  }
  const rms = Math.sqrt(sum / frame.length);
  if (rms <= 0) return MIN_DB;
  return Math.max(MIN_DB, 20 * Math.log10(rms));
}

export class VadDetector {
  private readonly speechMarginDb: number;
  private readonly releaseMarginDb: number;
  private readonly absoluteSilenceDb: number;
  private readonly noiseAdaptRate: number;

  private noiseFloorDb = -60;
  private inSpeech = false;
  private seenFrames = 0;

  constructor(opts: VadOptions = {}) {
    this.speechMarginDb = opts.speechMarginDb ?? 10;
    this.releaseMarginDb = opts.releaseMarginDb ?? 6;
    this.absoluteSilenceDb = opts.absoluteSilenceDb ?? -55;
    this.noiseAdaptRate = opts.noiseAdaptRate ?? 0.05;

    if (this.releaseMarginDb > this.speechMarginDb) {
      // Release must be the LOWER bar or the hysteresis inverts and the
      // detector chatters on every frame at the boundary.
      throw new Error('releaseMarginDb must be <= speechMarginDb');
    }
  }

  get noiseFloor(): number {
    return this.noiseFloorDb;
  }

  /** Feed one frame. Frames should be a constant size (20-32ms is typical). */
  push(frame: Int16Array): VadFrameResult {
    const db = frameDb(frame);
    this.seenFrames++;

    // Prime the floor from the opening frames instead of trusting the default,
    // otherwise the first second of every session is misclassified.
    if (this.seenFrames <= 10) {
      this.noiseFloorDb = this.seenFrames === 1 ? db : this.noiseFloorDb * 0.7 + db * 0.3;
    }

    const enterAt = this.noiseFloorDb + this.speechMarginDb;
    const leaveAt = this.noiseFloorDb + this.releaseMarginDb;

    if (this.inSpeech) {
      if (db < leaveAt || db < this.absoluteSilenceDb) this.inSpeech = false;
    } else if (db >= enterAt && db >= this.absoluteSilenceDb) {
      this.inSpeech = true;
    }

    // Only adapt while silent. Adapting during speech would let a long
    // monologue drag the floor up until the speaker mutes themselves.
    if (!this.inSpeech) {
      this.noiseFloorDb = this.noiseFloorDb * (1 - this.noiseAdaptRate) + db * this.noiseAdaptRate;
      // Never let the floor chase a loud room so high that speech can't clear it.
      if (this.noiseFloorDb > -20) this.noiseFloorDb = -20;
      if (this.noiseFloorDb < MIN_DB) this.noiseFloorDb = MIN_DB;
    }

    return { speech: this.inSpeech, db, noiseFloorDb: this.noiseFloorDb };
  }

  reset(): void {
    this.noiseFloorDb = -60;
    this.inSpeech = false;
    this.seenFrames = 0;
  }
}
