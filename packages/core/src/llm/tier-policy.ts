import {
  CHAT_MODELS,
  ROUTING,
  chooseAnswerModel,
  type AnswerPreference,
  type ChatModelKey,
  type ProviderId,
} from './models.ts';
import type { QuestionKind } from '../pipeline/question-kind.ts';

/**
 * Latency circuit breaker for the answer model.
 *
 * Opus 5 gives the best answers but has thinking on by default and no way to
 * cap it with a token budget, so a turn can overrun the 2-3s
 * time-to-first-talking-point the product is judged on. Haiku is reliably fast
 * and noticeably weaker on exactly the system-design questions this is for.
 *
 * You cannot know a turn will be slow until it already is, so this is a
 * feedback loop: run on the primary tier, measure time-to-first-token, and
 * drop to the fast tier only after the primary has actually proven slow.
 *
 * The failure mode to avoid is NOT slowness - it is FLAPPING. Alternating
 * tiers turn by turn gives unpredictable answer quality mid-interview, which
 * is worse than committing to either tier. So:
 *   - downgrade only after N CONSECUTIVE breaches, never on a single spike
 *   - once degraded, stay there for a cooldown rather than retrying instantly
 *   - each repeated downgrade lengthens the cooldown, so a persistently slow
 *     network settles on fast instead of oscillating
 *
 * Pure state machine: the caller supplies `nowMs`. No timers, no clock.
 */

export type Tier = 'primary' | 'fast';

export interface TierPolicyOptions {
  /** What "too slow" means, measured as time to first token. */
  ttftBudgetMs?: number;
  /** Consecutive breaches before downgrading. 1 would flap on a single spike. */
  breachesToDowngrade?: number;
  /** Base time to stay on the fast tier before probing the primary again. */
  baseCooldownMs?: number;
  /** Cooldown ceiling, so a bad night does not lock it out for the session. */
  maxCooldownMs?: number;
}

export interface TierState {
  tier: Tier;
  /** True while the breaker is open (we are on fast because primary was slow). */
  degraded: boolean;
  consecutiveBreaches: number;
  /** When the breaker will next probe the primary tier. */
  retryPrimaryAtMs: number | null;
  /** How many times we have downgraded this session. Drives cooldown growth. */
  downgrades: number;
  /** Set when the operator pinned a tier by hand; disables the breaker. */
  pinned: Tier | null;
}

export class TierPolicy {
  private readonly budgetMs: number;
  private readonly breachesToDowngrade: number;
  private readonly baseCooldownMs: number;
  private readonly maxCooldownMs: number;

  private tier: Tier = 'primary';
  private consecutiveBreaches = 0;
  private retryPrimaryAtMs: number | null = null;
  private downgrades = 0;
  private pinned: Tier | null = null;

  constructor(opts: TierPolicyOptions = {}) {
    this.budgetMs = opts.ttftBudgetMs ?? 3_000;
    this.breachesToDowngrade = opts.breachesToDowngrade ?? 2;
    this.baseCooldownMs = opts.baseCooldownMs ?? 120_000;
    this.maxCooldownMs = opts.maxCooldownMs ?? 600_000;
  }

  /**
   * Which tier the NEXT turn should use. A turn already in flight is never
   * retargeted - switching models mid-stream would strand a partial answer.
   */
  next(nowMs: number): Tier {
    if (this.pinned) return this.pinned;
    if (this.tier === 'fast' && this.retryPrimaryAtMs !== null && nowMs >= this.retryPrimaryAtMs) {
      // Cooldown expired: probe the primary again. If it is still slow, the
      // next breach re-opens the breaker with a longer cooldown.
      this.tier = 'primary';
      this.retryPrimaryAtMs = null;
      this.consecutiveBreaches = 0;
    }
    return this.tier;
  }

  /**
   * Feed back an observed time-to-first-token. `tier` is the tier that turn
   * actually ran on, so a slow FAST turn does not get blamed on the primary.
   */
  record(ttftMs: number, tier: Tier, nowMs: number): void {
    if (this.pinned) return;

    if (tier === 'fast') {
      // The fast tier is the floor - there is nowhere to downgrade to, and a
      // slow fast-turn means the network or provider is the problem, not the
      // model. Do not let it inflate the breach count.
      return;
    }

    if (ttftMs <= this.budgetMs) {
      this.consecutiveBreaches = 0;
      return;
    }

    this.consecutiveBreaches++;
    if (this.consecutiveBreaches < this.breachesToDowngrade) return;

    this.downgrades++;
    this.tier = 'fast';
    this.consecutiveBreaches = 0;
    // Cooldown doubles per downgrade so a persistently slow link settles on
    // fast rather than probing - and flapping - every two minutes.
    const cooldown = Math.min(
      this.baseCooldownMs * 2 ** (this.downgrades - 1),
      this.maxCooldownMs,
    );
    this.retryPrimaryAtMs = nowMs + cooldown;
  }

  /** Operator override from the desktop UI. `null` hands control back. */
  pin(tier: Tier | null): void {
    this.pinned = tier;
    if (tier) {
      this.tier = tier;
      this.consecutiveBreaches = 0;
      this.retryPrimaryAtMs = null;
    }
  }

  get state(): TierState {
    return {
      tier: this.pinned ?? this.tier,
      degraded: !this.pinned && this.tier === 'fast',
      consecutiveBreaches: this.consecutiveBreaches,
      retryPrimaryAtMs: this.retryPrimaryAtMs,
      downgrades: this.downgrades,
      pinned: this.pinned,
    };
  }
}

/** Maps a tier to the configured model key. */
export function modelKeyForTier(tier: Tier, withFrame: boolean): ChatModelKey {
  if (withFrame) {
    // A frame forces a vision-capable model regardless of tier. Both Claude
    // tiers take images, so the tier still applies.
    return tier === 'fast' ? ROUTING.answerFast : ROUTING.answerWithFrame;
  }
  return tier === 'fast' ? ROUTING.answerFast : ROUTING.answerDefault;
}

export interface AnswerModelChoice {
  modelKey: ChatModelKey;
  /** Whether this turn's TTFT should feed the latency breaker (only unforced 'best'). */
  usedBreaker: boolean;
}

/**
 * Pick the answer model for a turn. Coding and screenshot turns are forced to
 * Opus (claude-primary) when `forceOpusForCoding` is set: correctness on a
 * coding problem matters more than latency, so they ignore BOTH the speed
 * preference and the latency breaker. `usedBreaker` tells the caller whether to
 * feed this turn's TTFT back into the breaker - only the unforced 'best' path.
 *
 * The force only applies when there IS an Anthropic key. Without that check an
 * operator running on Groq or OpenAI alone got "no anthropic API key
 * configured" and NO answer on every coding and screenshot turn, where before
 * they were routed down the ladder to a model they could actually reach.
 */
export function answerModelForTurn(args: {
  preference: AnswerPreference;
  tier: Tier;
  needsVision: boolean;
  kind: QuestionKind;
  forceOpusForCoding: boolean;
  hasKey: (p: ProviderId) => boolean;
}): AnswerModelChoice {
  if (
    args.forceOpusForCoding &&
    (args.needsVision || args.kind === 'coding') &&
    args.hasKey('anthropic')
  ) {
    // Honour an explicit 'accurate' choice here too. Without this the forced
    // branch would pin coding turns to Opus and the operator's accuracy
    // preference would apply to everything EXCEPT the answers they most wanted
    // it for.
    const modelKey: ChatModelKey =
      args.preference === 'accurate' ? 'claude-accuracy' : 'claude-primary';
    return { modelKey, usedBreaker: false };
  }
  // Only take the Claude tier ladder when there IS a Claude key. modelKeyForTier
  // can only return claude-fast/claude-primary, so without this guard the
  // default preference ('best') hands an Anthropic model to an operator who has
  // only Groq or OpenAI, and every single turn ends in "no anthropic API key
  // configured" instead of degrading through chooseAnswerModel's ladder.
  if (args.preference === 'best' && args.hasKey('anthropic')) {
    // A turn we deliberately slowed down is not evidence that the primary tier
    // is slow. Coding and system design run at 'xhigh'/'max' effort by choice
    // (see effortForKind), and thinking lands inside the measured TTFT - so
    // feeding them to the breaker makes two hard questions in a row downgrade
    // the whole session to Haiku, on exactly the questions that most need the
    // better model. Only ordinary-effort turns get a vote.
    const deliberatelySlow = args.kind === 'coding' || args.kind === 'system_design';
    return {
      modelKey: modelKeyForTier(args.tier, args.needsVision),
      usedBreaker: !deliberatelySlow,
    };
  }
  return {
    modelKey: chooseAnswerModel(args.preference, args.needsVision, args.hasKey),
    usedBreaker: false,
  };
}

/** Guard: never route a frame to a model that cannot see it. */
export function assertCanSeeFrames(key: ChatModelKey): void {
  if (!CHAT_MODELS[key].acceptsImages) {
    throw new Error(`${key} (${CHAT_MODELS[key].id}) cannot accept images`);
  }
}
