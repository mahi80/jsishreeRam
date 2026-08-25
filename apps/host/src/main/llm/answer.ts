import Anthropic from '@anthropic-ai/sdk';
import {
  AnswerStreamParser,
  CHAT_MODELS,
  buildUserMessage,
  chatCostUsd,
  effortForKind,
  maxTokensFor,
  modelKeyForTier,
  selectPrompt,
  type AnswerPreference,
  type ChatModelKey,
  type RunnableLangs,
  type QuestionKind,
  type SectionDelta,
  type Tier,
} from '@ic/core';

/**
 * Streaming answer generation.
 *
 * Everything here exists to get a readable first line onto the phone fast.
 * Effort is pinned low for live turns: Opus 5 has thinking on by default with
 * no token budget, and depth is not worth the seconds when the reader is
 * mid-sentence in a conversation.
 *
 * Three parameters that were fine on older models now return a 400 and must
 * never be sent: temperature, top_p, top_k. So must budget_tokens. Assistant
 * prefill is also rejected.
 */

export interface AnswerRequest {
  apiKey: string;
  tier: Tier;
  /**
   * Explicit Claude model. When set, overrides the tier-derived choice - used
   * when the answer-preference router has already picked a specific model.
   */
  modelKey?: ChatModelKey;
  /** Labelled rolling transcript. */
  context: string;
  question: string;
  /** JPEG bytes for a screen or camera capture. Routes to the coding prompt. */
  image?: { data: Buffer; mime: string } | undefined;
  /** CV / background, so answers cite real experience rather than inventing it. */
  profile?: string | undefined;
  /** Question type, so the prompt and answer shape match what was asked. */
  kind?: QuestionKind | undefined;
  /** The assistant's own last answer, injected for a follow-up ("why that?"). */
  priorAnswer?: string | undefined;
  /** The candidate's own spoken question (voice ask) - frame for ASR intent. */
  voiceAsk?: boolean | undefined;
  /** A verification run failed: ask for a corrected program given the output. */
  repair?: { previousProgram: string; output: string } | undefined;
  /**
   * Model to retry with, once, if `modelKey` turns out to be unreachable for
   * THIS key. Fable 5 needs 30-day data retention, so an org on zero retention
   * gets a 4xx for it - and a candidate mid-interview must get an Opus answer,
   * not an error bubble. Only ever used before the first token.
   */
  fallbackModelKey?: ChatModelKey | undefined;
  /** The operator's speed/quality choice, which sets reasoning effort. */
  preference?: AnswerPreference | undefined;
  /** Which languages this machine can actually run, so the prompt can steer. */
  runnable?: RunnableLangs | undefined;
  signal?: AbortSignal;
}

export interface AnswerHandlers {
  onStart?(info: { model: string; tier: Tier }): void;
  onDelta?(d: SectionDelta): void;
  onFirstToken?(ttftMs: number): void;
}

export interface AnswerResult {
  modelKey: ChatModelKey;
  model: string;
  tier: Tier;
  ttftMs: number;
  totalMs: number;
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
  /** Set when the model declined rather than answered. */
  refused: boolean;
  /** Set when the answer was cut off by the token limit. */
  truncated: boolean;
  text: string;
}

export class AnswerError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'AnswerError';
  }
}

export async function generateAnswer(
  req: AnswerRequest,
  handlers: AnswerHandlers = {},
): Promise<AnswerResult> {
  const withImage = !!req.image;
  const modelKey = req.modelKey ?? modelKeyForTier(req.tier, withImage);
  const model = CHAT_MODELS[modelKey];

  if (withImage && !model.acceptsImages) {
    throw new AnswerError(`${model.id} cannot accept images`, 0, false);
  }

  const client = new Anthropic({
    // Explicit, never ambient: an inherited key from the shell would silently
    // override what the user configured in Settings.
    apiKey: req.apiKey,
    maxRetries: 1,
  });

  const system = selectPrompt(req.kind ?? 'general', withImage, req.profile, req.runnable);

  const content: Anthropic.ContentBlockParam[] = [];
  if (req.image) {
    content.push({
      type: 'image',
      source: {
        type: 'base64',
        media_type: req.image.mime as 'image/jpeg' | 'image/png',
        data: req.image.data.toString('base64'),
      },
    });
  }
  content.push({
    type: 'text',
    text: buildUserMessage({
      context: req.context,
      question: req.question,
      withImage,
      priorAnswer: req.priorAnswer,
      voiceAsk: req.voiceAsk,
      repair: req.repair,
    }),
  });

  const parser = new AnswerStreamParser();
  const t0 = Date.now();
  let ttftMs = -1;
  let full = '';

  handlers.onStart?.({ model: model.id, tier: req.tier });

  let final: Anthropic.Message;
  try {
    const stream = client.messages.stream(
      {
        model: model.id,
        max_tokens: maxTokensFor(modelKey, req.kind ?? 'general'),
        system,
        // Adaptive is the only on-mode; budget_tokens is a 400 on this model.
        thinking: { type: 'adaptive' },
        output_config: { effort: effortForKind(req.kind ?? 'general', req.preference) },
        messages: [{ role: 'user', content }],
      },
      { signal: req.signal },
    );

    for await (const event of stream) {
      if (event.type !== 'content_block_delta') continue;
      if (event.delta.type !== 'text_delta') continue;
      if (ttftMs < 0) {
        ttftMs = Date.now() - t0;
        handlers.onFirstToken?.(ttftMs);
      }
      full += event.delta.text;
      for (const d of parser.push(event.delta.text)) handlers.onDelta?.(d);
    }
    for (const d of parser.end()) handlers.onDelta?.(d);
    final = await stream.finalMessage();
  } catch (e) {
    // This key cannot reach this model (not entitled, retention policy, gone).
    // Retry once on the fallback, but ONLY before the first token: after that
    // the phone is already rendering and a second stream would interleave.
    const status = e instanceof Anthropic.APIError ? (e.status ?? 0) : 0;
    const unreachable = status === 400 || status === 403 || status === 404;
    if (
      unreachable &&
      ttftMs < 0 &&
      req.fallbackModelKey &&
      req.fallbackModelKey !== modelKey &&
      !req.signal?.aborted
    ) {
      return generateAnswer(
        { ...req, modelKey: req.fallbackModelKey, fallbackModelKey: undefined },
        handlers,
      );
    }
    if (e instanceof Anthropic.APIError) {
      throw new AnswerError(e.message, status, status === 429 || status >= 500);
    }
    throw new AnswerError(e instanceof Error ? e.message : String(e), 0, true);
  }

  // A policy decline returns HTTP 200 with content that is not an answer, so
  // stop_reason has to be checked explicitly or it renders as a real reply.
  const refused = final.stop_reason === 'refusal';
  const truncated = final.stop_reason === 'max_tokens';

  const promptTokens = final.usage.input_tokens;
  const completionTokens = final.usage.output_tokens;

  return {
    modelKey,
    model: model.id,
    tier: req.tier,
    ttftMs: ttftMs < 0 ? Date.now() - t0 : ttftMs,
    totalMs: Date.now() - t0,
    promptTokens,
    completionTokens,
    costUsd: chatCostUsd(modelKey, promptTokens, completionTokens),
    refused,
    truncated,
    text: full,
  };
}
