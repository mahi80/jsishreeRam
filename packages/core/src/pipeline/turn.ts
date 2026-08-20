import type { AudioSource, TranscriptEntry } from './transcript.ts';

/**
 * Decides when a finished transcript segment should actually cost an LLM call.
 *
 * The naive version answers every segment. In a real conversation most segments
 * are "mm-hm", "right", "okay so", or the other person thinking out loud, and
 * answering all of them burns the rate limit and floods the phone with noise
 * exactly when it needs to be readable.
 *
 * The single most valuable signal is free here: system audio is the other
 * person and the microphone is you. Capturing them as separate channels means
 * we already know who spoke, so the classic false trigger - confidently
 * answering a question the candidate asked - never arises. No diarization,
 * no speaker embeddings, just two sockets.
 */

const QUESTION_LEAD =
  /^\s*(what|how|why|when|where|which|who|whom|whose|can|could|would|will|should|shall|do|does|did|is|are|was|were|have|has|had|may|might)\b/i;

const IMPERATIVE_LEAD =
  /^\s*(tell me|explain|describe|walk me|walk us|give me|give us|talk me|talk us|show me|share|elaborate|expand on|dive into|go through|run me)\b/i;

/** Pure acknowledgement. Never a question no matter how it is punctuated. */
const FILLER_ONLY =
  /^\s*(mm+|hm+|uh+|um+|ah+|oh+|ok|okay|right|yeah|yep|yes|no|nope|sure|got it|i see|cool|nice|great|perfect|exactly|makes sense|thank you|thanks|alright|gotcha|fair enough)[\s.,!?]*$/i;

export interface TurnGateOptions {
  /** Channels allowed to trigger an answer. Your own mic is excluded by default. */
  triggerSources?: AudioSource[];
  /** Score at or above which a segment fires. */
  threshold?: number;
  /** Minimum gap between answers, so a burst does not stack them. */
  cooldownMs?: number;
  /** Wait this long after a segment for a continuation before firing. */
  debounceMs?: number;
}

export interface TurnDecision {
  fire: boolean;
  score: number;
  reasons: string[];
  question: string;
}

export interface PendingTurn {
  entry: TranscriptEntry;
  decision: TurnDecision;
  /** Wall time at which the debounce expires and it should be sent. */
  fireAtMs: number;
}

export function scoreQuestion(text: string): TurnDecision {
  const t = text.trim();
  const words = t.split(/\s+/).filter(Boolean);
  const reasons: string[] = [];
  let score = 0;

  if (FILLER_ONLY.test(t)) {
    return { fire: false, score: -10, reasons: ['filler'], question: t };
  }
  if (words.length < 3) {
    return { fire: false, score: -10, reasons: ['too short'], question: t };
  }

  if (/\?\s*$/.test(t)) {
    score += 3;
    reasons.push('ends with ?');
  }
  if (QUESTION_LEAD.test(t)) {
    score += 2;
    reasons.push('question word');
  }
  if (IMPERATIVE_LEAD.test(t)) {
    score += 2;
    reasons.push('imperative');
  }
  if (words.length >= 5 && words.length <= 60) {
    score += 1;
    reasons.push('plausible length');
  }
  if (words.length > 90) {
    score -= 2;
    reasons.push('rambling');
  }

  return { fire: false, score, reasons, question: t };
}

export class TurnGate {
  private readonly triggerSources: Set<AudioSource>;
  private readonly threshold: number;
  private readonly cooldownMs: number;
  private readonly debounceMs: number;

  private lastFiredAtMs = -Infinity;
  private pending: PendingTurn | null = null;

  constructor(opts: TurnGateOptions = {}) {
    this.triggerSources = new Set(opts.triggerSources ?? ['system_audio']);
    this.threshold = opts.threshold ?? 3;
    this.cooldownMs = opts.cooldownMs ?? 4_000;
    this.debounceMs = opts.debounceMs ?? 900;
  }

  get pendingTurn(): PendingTurn | null {
    return this.pending;
  }

  /**
   * Offer a finished segment. Returns the decision. A firing segment is held
   * for `debounceMs` first: interviewers routinely tack on "...and why?" a beat
   * later, and answering the first half wastes a call and shows the wrong answer.
   */
  offer(entry: TranscriptEntry, nowMs: number): TurnDecision {
    const decision = scoreQuestion(entry.text);

    if (!this.triggerSources.has(entry.source)) {
      return { ...decision, fire: false, reasons: [...decision.reasons, `source:${entry.source}`] };
    }
    if (decision.score < this.threshold) return { ...decision, fire: false };
    if (nowMs - this.lastFiredAtMs < this.cooldownMs) {
      return { ...decision, fire: false, reasons: [...decision.reasons, 'cooldown'] };
    }

    // A newer question replaces an older pending one rather than queueing.
    // Nobody wants an answer to the question before last.
    this.pending = { entry, decision: { ...decision, fire: true }, fireAtMs: nowMs + this.debounceMs };
    return { ...decision, fire: true };
  }

  /** Call on a timer. Returns a turn once its debounce has elapsed. */
  tick(nowMs: number): PendingTurn | null {
    if (!this.pending || nowMs < this.pending.fireAtMs) return null;
    const p = this.pending;
    this.pending = null;
    this.lastFiredAtMs = nowMs;
    return p;
  }

  /** Manual trigger bypasses scoring, sources, debounce and cooldown entirely. */
  force(entry: TranscriptEntry, nowMs: number): PendingTurn {
    this.pending = null;
    this.lastFiredAtMs = nowMs;
    return {
      entry,
      decision: { fire: true, score: 99, reasons: ['manual'], question: entry.text.trim() },
      fireAtMs: nowMs,
    };
  }

  reset(): void {
    this.pending = null;
    this.lastFiredAtMs = -Infinity;
  }
}
