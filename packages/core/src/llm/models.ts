/**
 * THE ONLY FILE IN THIS REPO THAT MAY CONTAIN A MODEL ID OR A PRICE.
 *
 * Groq decommissioned the entire Llama family on 2026-08-16 and their own
 * quickstart docs still paste `llama-3.3-70b-versatile` into sample code. A
 * model ID hardcoded in two places is how you discover that 30 seconds into an
 * interview. Everything else imports from here, and `preflight.ts` verifies
 * every ID below is still live before the app will start.
 *
 * Provider split:
 *   Anthropic - chat AND vision. One provider covers both because Claude takes
 *               image blocks natively, so screen frames need no second vendor.
 *   Groq      - ASR only. Claude has no speech-to-text, and whisper-large-v3-turbo
 *               at $0.04/hour multilingual has no real competitor. Groq chat is
 *               kept as the low-latency overflow path when Anthropic rate-limits.
 *   Gemini    - optional. Not required for the app to start.
 *
 * NO KEYS IN THIS FILE, EVER. Keys live in Windows DPAPI via Electron
 * safeStorage and are read only in the main process. This repo is public.
 *
 * Verified against provider docs on 2026-08-20.
 */

export type ProviderId = 'anthropic' | 'groq' | 'gemini' | 'openai';

export interface ChatModel {
  provider: ProviderId;
  id: string;
  /** USD per 1M input tokens. */
  inputPer1M: number;
  /** USD per 1M output tokens. */
  outputPer1M: number;
  contextTokens: number;
  /**
   * Hard ceiling this model accepts for max_tokens. NOT the same as the context
   * window, and much smaller on the OpenAI models. Asking for more than this is
   * a 400 and therefore NO ANSWER, so every request clamps to it - see
   * maxTokensFor. Values are conservative on purpose: under-requesting only
   * risks truncating a very long answer, over-requesting loses the turn.
   */
  maxOutputTokens: number;
  acceptsImages: boolean;
  /** True when the app can start without it. */
  optional: boolean;
  notes?: string;
}

export interface AsrModel {
  provider: ProviderId;
  id: string;
  /** USD per hour of audio. */
  perAudioHour: number;
  /**
   * Groq bills a 10-second minimum per request regardless of actual duration.
   * The chunker exists entirely because of this number.
   */
  minBilledSeconds: number;
  maxUploadBytes: number;
  multilingual: boolean;
}

export const CHAT_MODELS = {
  /**
   * Default for answers, and for any turn carrying a screen frame or photo.
   *
   * LATENCY NOTE: thinking is ON BY DEFAULT on Opus 5 and cannot be given a
   * token budget. Against the product's 2-3s time-to-first-talking-point this
   * is the quality choice, not the fast one - drive it at effort 'low' for
   * live turns, and switch to `claude-fast` if the latency does not hold up.
   */
  'claude-primary': {
    provider: 'anthropic',
    id: 'claude-opus-5',
    inputPer1M: 5.0,
    outputPer1M: 25.0,
    contextTokens: 1_000_000,
    maxOutputTokens: 128_000,
    acceptsImages: true,
    optional: false,
    notes:
      'temperature/top_p/top_k are REMOVED (400 if sent). budget_tokens is REMOVED ' +
      '(400). Use thinking:{type:"adaptive"} and output_config:{effort}. No assistant ' +
      'prefill. Check stop_reason==="refusal" before reading content.',
  },
  /**
   * The ACCURACY tier: Anthropic's most capable widely released model. Reserved
   * for the operator explicitly choosing 'accurate', because the tradeoff is
   * real - Fable 5 thinks longer, and a single hard request can run far past
   * the seconds budget a live spoken turn has. Where it earns its keep is a
   * screenshotted coding problem, which you are going to sit with for minutes
   * anyway and which the app verifies by running.
   *
   * `optional: true` is deliberate and load-bearing: Fable 5 requires 30-day
   * data retention, so an org configured for zero retention cannot call it at
   * all. Optional means preflight WARNS instead of refusing to start, and
   * chooseAnswerModel's ladder falls back to Opus 5.
   */
  'claude-accuracy': {
    provider: 'anthropic',
    id: 'claude-fable-5',
    inputPer1M: 10.0,
    outputPer1M: 50.0,
    contextTokens: 1_000_000,
    maxOutputTokens: 128_000,
    acceptsImages: true,
    optional: true,
    notes:
      'Thinking is ALWAYS on: omit thinking or send {type:"adaptive"} - {type:"disabled"} ' +
      'is a 400. Same removals as Opus 5 (temperature/top_p/top_k/budget_tokens, no ' +
      'prefill). Needs 30-day retention; unavailable under zero data retention.',
  },
  /** The latency tier. 200K context is ample for a 90-second transcript window. */
  'claude-fast': {
    provider: 'anthropic',
    id: 'claude-haiku-4-5-20251001',
    inputPer1M: 1.0,
    outputPer1M: 5.0,
    contextTokens: 200_000,
    maxOutputTokens: 64_000,
    acceptsImages: true,
    optional: false,
  },
  /**
   * FASTEST answer path for spoken (text) questions. Groq is the lowest-latency
   * inference platform in the market - first token in ~0.3-0.5s, where Opus 5
   * takes ~3-4s. Text only: Groq's sole vision model is preview/not-for-prod, so
   * a turn carrying a screenshot routes elsewhere (see chooseAnswerModel).
   */
  'groq-fast': {
    provider: 'groq',
    id: 'openai/gpt-oss-120b',
    inputPer1M: 0.15,
    outputPer1M: 0.6,
    contextTokens: 131_072,
    maxOutputTokens: 16_384,
    acceptsImages: false,
    optional: false,
    notes: '~500 T/s, sub-second first token. Text only - never route a frame here.',
  },
  /** Smaller Groq model, kept as the rate-limit overflow for the fast path. */
  'groq-overflow': {
    provider: 'groq',
    id: 'openai/gpt-oss-20b',
    inputPer1M: 0.075,
    outputPer1M: 0.3,
    contextTokens: 131_072,
    maxOutputTokens: 16_384,
    acceptsImages: false,
    optional: false,
    notes: '1000 T/s. Text only - never route a frame here.',
  },
  /**
   * OpenAI fast + vision. Faster than Opus 5, and unlike Groq it reads images,
   * so it is the fast path for SCREENSHOTS. Optional - the app runs without an
   * OpenAI key, this just unlocks a faster vision answer when one is present.
   */
  'openai-fast': {
    provider: 'openai',
    id: 'gpt-4o-mini',
    inputPer1M: 0.15,
    outputPer1M: 0.6,
    contextTokens: 128_000,
    maxOutputTokens: 16_384,
    acceptsImages: true,
    optional: true,
    notes: 'OpenAI-compatible chat/completions. Fast, cheap, reads images.',
  },
  /** OpenAI higher-quality vision, still faster than Opus 5. */
  'openai-quality': {
    provider: 'openai',
    id: 'gpt-4o',
    inputPer1M: 2.5,
    outputPer1M: 10.0,
    contextTokens: 128_000,
    maxOutputTokens: 16_384,
    acceptsImages: true,
    optional: true,
  },
  /**
   * Optional. Kept configurable because Gemini is the only one of the three
   * with a true bidirectional streaming audio API, if the chunked ASR path
   * ever proves too slow.
   */
  'gemini-optional': {
    provider: 'gemini',
    id: 'gemini-3.7-flash',
    inputPer1M: 0.75,
    outputPer1M: 3.75,
    contextTokens: 1_048_576,
    maxOutputTokens: 16_384,
    acceptsImages: true,
    optional: true,
    notes:
      'Introductory pricing through 2026-12-31, then 1.50/7.50. temperature/top_p/top_k ' +
      'deprecated 2026-07-21 in favour of thinking_level.',
  },
} as const satisfies Record<string, ChatModel>;

export type ChatModelKey = keyof typeof CHAT_MODELS;

export const ASR_MODELS = {
  'groq-asr': {
    provider: 'groq',
    id: 'whisper-large-v3-turbo',
    perAudioHour: 0.04,
    minBilledSeconds: 10,
    maxUploadBytes: 25 * 1024 * 1024,
    multilingual: true,
  },
} as const satisfies Record<string, AsrModel>;

export type AsrModelKey = keyof typeof ASR_MODELS;

/**
 * Routing policy. Vision forces a vision-capable model because Groq's only
 * vision model is flagged preview / not-for-production.
 */
export const ROUTING = {
  answerDefault: 'claude-primary',
  answerFast: 'claude-fast',
  answerWithFrame: 'claude-primary',
  answerOverflow: 'groq-overflow',
  asr: 'groq-asr',
} as const;

/**
 * Speed-vs-quality preference the operator picks. Each maps to a text model
 * and a vision model, because a screenshot needs vision and the fastest text
 * models cannot see. The vision model may be unavailable (no key), in which
 * case chooseAnswerModel falls back.
 */
export type AnswerPreference = 'fastest' | 'balanced' | 'best' | 'accurate';

interface PrefModels {
  text: ChatModelKey;
  vision: ChatModelKey;
  label: string;
}

const PREFERENCE_MODELS: Record<AnswerPreference, PrefModels> = {
  // Groq for text (sub-second), OpenAI for screenshots (fast + vision).
  fastest: { text: 'groq-fast', vision: 'openai-fast', label: 'Fastest — Groq / gpt-4o-mini' },
  // OpenAI everywhere: fast, one provider, reads images.
  balanced: { text: 'openai-fast', vision: 'openai-fast', label: 'Balanced — gpt-4o-mini' },
  // Claude Opus 5: best answers, ~3-4s to first token.
  best: { text: 'claude-primary', vision: 'claude-primary', label: 'Best — Claude Opus 5' },
  // Claude Fable 5 at max effort. Slowest by a wide margin; the choice when a
  // wrong answer costs more than a slow one.
  accurate: {
    text: 'claude-accuracy',
    vision: 'claude-accuracy',
    label: 'Most accurate — Claude Fable 5',
  },
};

/**
 * Pick the answer model for a turn, given the operator's preference, whether a
 * screenshot is attached, and which providers actually have a key configured.
 *
 * The fallback ladder matters: choosing "fastest" with no OpenAI key must still
 * answer a screenshot, so vision degrades to Claude rather than failing. And a
 * text model that cannot see must never be handed a frame.
 */
export function chooseAnswerModel(
  pref: AnswerPreference,
  needsVision: boolean,
  hasKey: (p: ProviderId) => boolean,
): ChatModelKey {
  const chosen = PREFERENCE_MODELS[pref];
  const want = needsVision ? chosen.vision : chosen.text;
  const model = CHAT_MODELS[want];

  const usable = (key: ChatModelKey): boolean => {
    const m = CHAT_MODELS[key];
    if (needsVision && !m.acceptsImages) return false;
    return hasKey(m.provider);
  };

  if (usable(want)) return want;

  // Fallback order, most-preferred-first, honouring the vision requirement.
  // 'accurate' degrades toward quality (Opus, then gpt-4o); every other
  // preference degrades toward speed. Falling from Fable 5 to gpt-4o-mini
  // because a key is missing would invert the one thing the operator asked for.
  const ladder: ChatModelKey[] =
    pref === 'accurate'
      ? ['claude-accuracy', 'claude-primary', 'openai-quality', 'claude-fast']
      : needsVision
        ? ['openai-fast', 'claude-fast', 'claude-primary', 'openai-quality']
        : ['groq-fast', 'openai-fast', 'claude-fast', 'claude-primary'];
  for (const key of ladder) if (usable(key)) return key;

  // Nothing usable for the requirement - return the original so the caller
  // surfaces a clear "no key" error rather than silently picking wrong.
  return model.acceptsImages || !needsVision ? want : 'claude-primary';
}

export function preferenceLabel(pref: AnswerPreference): string {
  return PREFERENCE_MODELS[pref].label;
}

/** Live turns run at low effort; depth is not worth the seconds here. */
export const LIVE_EFFORT = 'low' as const;

export const ENDPOINTS = {
  anthropic: {
    base: 'https://api.anthropic.com/v1',
    models: 'https://api.anthropic.com/v1/models',
    /** Required header on every Anthropic REST call. */
    version: '2023-06-01',
  },
  groq: {
    base: 'https://api.groq.com/openai/v1',
    models: 'https://api.groq.com/openai/v1/models',
    chat: 'https://api.groq.com/openai/v1/chat/completions',
    transcriptions: 'https://api.groq.com/openai/v1/audio/transcriptions',
  },
  gemini: {
    base: 'https://generativelanguage.googleapis.com/v1beta',
    models: 'https://generativelanguage.googleapis.com/v1beta/models',
  },
  openai: {
    base: 'https://api.openai.com/v1',
    models: 'https://api.openai.com/v1/models',
    // Identical shape to Groq - both speak the OpenAI chat/completions dialect.
    chat: 'https://api.openai.com/v1/chat/completions',
  },
} as const;

export const ENV_KEYS = {
  anthropic: 'ANTHROPIC_API_KEY',
  groq: 'GROQ_API_KEY',
  /**
   * The Gemini SDK also reads GOOGLE_API_KEY and it WINS when both are set -
   * a real footgun if gcloud tooling is installed. Always pass apiKey explicitly.
   */
  gemini: 'GEMINI_API_KEY',
  openai: 'OPENAI_API_KEY',
} as const satisfies Record<ProviderId, string>;

/**
 * Known-dead IDs. Preflight names them explicitly rather than saying
 * "model not found", because "llama-3.3-70b-versatile was decommissioned on
 * 2026-08-16, use openai/gpt-oss-120b" is a fix and "404" is a puzzle.
 */
export const DECOMMISSIONED: Record<string, { on: string; replacement: string }> = {
  'llama-3.3-70b-versatile': { on: '2026-08-16', replacement: 'openai/gpt-oss-120b' },
  'llama-3.1-8b-instant': { on: '2026-08-16', replacement: 'openai/gpt-oss-20b' },
  'qwen/qwen3-32b': { on: '2026-07-17', replacement: 'openai/gpt-oss-120b' },
  'meta-llama/llama-4-scout-17b-16e-instruct': { on: '2026-07-17', replacement: 'openai/gpt-oss-120b' },
  'meta-llama/llama-4-maverick-17b-128e-instruct': { on: '2026-03-09', replacement: 'openai/gpt-oss-120b' },
  'moonshotai/kimi-k2-instruct-0905': { on: '2026-04-15', replacement: 'openai/gpt-oss-120b' },
  'moonshotai/kimi-k2-instruct': { on: '2025-10-10', replacement: 'openai/gpt-oss-120b' },
  'gemma2-9b-it': { on: '2025-10-08', replacement: 'openai/gpt-oss-20b' },
  'distil-whisper-large-v3-en': { on: '2025-08-23', replacement: 'whisper-large-v3-turbo' },
};

export interface RequiredModel {
  provider: ProviderId;
  id: string;
  optional: boolean;
}

/** Every model ID the app will ask for. Preflight checks exactly this set. */
export function requiredModelIds(): RequiredModel[] {
  return [
    ...Object.values(CHAT_MODELS).map((m) => ({
      provider: m.provider,
      id: m.id,
      optional: m.optional,
    })),
    ...Object.values(ASR_MODELS).map((m) => ({
      provider: m.provider,
      id: m.id,
      optional: false,
    })),
  ];
}

/** USD for one chat call. */
export function chatCostUsd(
  key: ChatModelKey,
  promptTokens: number,
  completionTokens: number,
): number {
  const m = CHAT_MODELS[key];
  return (promptTokens / 1e6) * m.inputPer1M + (completionTokens / 1e6) * m.outputPer1M;
}

/** USD for one ASR call, respecting the provider's minimum billing unit. */
export function asrCostUsd(key: AsrModelKey, audioSeconds: number): number {
  const m = ASR_MODELS[key];
  const billed = Math.max(audioSeconds, m.minBilledSeconds);
  return (billed / 3600) * m.perAudioHour;
}
