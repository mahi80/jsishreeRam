import {
  AnswerStreamParser,
  CHAT_MODELS,
  ENDPOINTS,
  buildUserMessage,
  chatCostUsd,
  maxTokensFor,
  selectPrompt,
  type ChatModelKey,
  type QuestionKind,
  type RunnableLangs,
  type SectionDelta,
} from '@ic/core';

/**
 * Streaming chat over the OpenAI-compatible `chat/completions` dialect.
 *
 * ONE client serves both OpenAI and Groq - they speak the same wire format, so
 * the only difference is the base URL and the key. That is what makes Groq the
 * fastest answer path (its whole business is low-latency inference) reachable
 * with the same code that talks to OpenAI's gpt-4o-mini for screenshots.
 *
 * Plain fetch + SSE parsing rather than the OpenAI SDK: the SDK is another
 * dependency and native build surface for a protocol that is a dozen lines to
 * parse, and staying on fetch keeps every provider on the same undici mock in
 * tests.
 */

export interface OpenAiChatRequest {
  apiKey: string;
  modelKey: ChatModelKey;
  context: string;
  question: string;
  image?: { data: Buffer; mime: string } | undefined;
  profile?: string | undefined;
  /** Question type, so the prompt and answer shape match what was asked. */
  kind?: QuestionKind | undefined;
  /** The assistant's own last answer, injected for a follow-up ("why that?"). */
  priorAnswer?: string | undefined;
  /** The candidate's own spoken question (voice ask) - frame for ASR intent. */
  voiceAsk?: boolean | undefined;
  /** Which languages this machine can actually run, so the prompt can steer. */
  runnable?: RunnableLangs | undefined;
  signal?: AbortSignal;
}

export interface OpenAiChatHandlers {
  onStart?(info: { model: string }): void;
  onDelta?(d: SectionDelta): void;
  onFirstToken?(ttftMs: number): void;
}

export interface OpenAiChatResult {
  modelKey: ChatModelKey;
  model: string;
  ttftMs: number;
  totalMs: number;
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
  refused: boolean;
  truncated: boolean;
  text: string;
}

export class OpenAiChatError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'OpenAiChatError';
  }
}

interface ChatContentPart {
  type: 'text' | 'image_url';
  text?: string;
  image_url?: { url: string };
}

export async function generateAnswerOpenAiCompat(
  req: OpenAiChatRequest,
  handlers: OpenAiChatHandlers = {},
): Promise<OpenAiChatResult> {
  const model = CHAT_MODELS[req.modelKey];
  const endpoints = ENDPOINTS[model.provider as 'openai' | 'groq'];
  const withImage = !!req.image;

  if (withImage && !model.acceptsImages) {
    throw new OpenAiChatError(`${model.id} cannot accept images`, 0, false);
  }

  const system = selectPrompt(req.kind ?? 'general', withImage, req.profile, req.runnable);
  const userText = buildUserMessage({
    context: req.context,
    question: req.question,
    withImage,
    priorAnswer: req.priorAnswer,
    voiceAsk: req.voiceAsk,
  });

  // OpenAI multimodal content: text plus an inline data-URL image.
  const userContent: string | ChatContentPart[] = req.image
    ? [
        { type: 'image_url', image_url: { url: `data:${req.image.mime};base64,${req.image.data.toString('base64')}` } },
        { type: 'text', text: userText },
      ]
    : userText;

  const body = {
    model: model.id,
    stream: true,
    // Ask the API to meter usage on the final streamed chunk.
    stream_options: { include_usage: true },
    max_tokens: maxTokensFor(req.modelKey, req.kind ?? 'general'),
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: userContent },
    ],
  };

  const parser = new AnswerStreamParser();
  const t0 = Date.now();
  let ttftMs = -1;
  let full = '';
  let promptTokens = 0;
  let completionTokens = 0;
  let finishReason: string | undefined;
  let refusalText = '';

  handlers.onStart?.({ model: model.id });

  let res: Response;
  try {
    res = await fetch(endpoints.chat, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${req.apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: req.signal ?? AbortSignal.timeout(30_000),
    });
  } catch (e) {
    throw new OpenAiChatError(e instanceof Error ? e.message : String(e), 0, true);
  }

  if (!res.ok || !res.body) {
    const detail = await res.text().catch(() => '');
    throw new OpenAiChatError(
      `${res.status} ${res.statusText}${detail ? ` - ${detail.slice(0, 200)}` : ''}`,
      res.status,
      res.status === 429 || res.status >= 500,
    );
  }

  // Parse the SSE stream: lines of `data: {json}`, terminated by `data: [DONE]`.
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });

      let nl: number;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') continue;

        let json: {
          choices?: { delta?: { content?: string; refusal?: string }; finish_reason?: string }[];
          usage?: { prompt_tokens?: number; completion_tokens?: number };
        };
        try {
          json = JSON.parse(payload);
        } catch {
          continue; // partial line; the next chunk completes it
        }

        if (json.usage) {
          promptTokens = json.usage.prompt_tokens ?? promptTokens;
          completionTokens = json.usage.completion_tokens ?? completionTokens;
        }
        const choice = json.choices?.[0];
        // A structured refusal (content_filter, or the `refusal` field) must be
        // surfaced, not stored/rendered as if it were a real answer - the
        // Anthropic path checks stop_reason for the same reason.
        if (choice?.finish_reason) finishReason = choice.finish_reason;
        if (typeof choice?.delta?.refusal === 'string') refusalText += choice.delta.refusal;
        const text = choice?.delta?.content;
        if (text) {
          if (ttftMs < 0) {
            ttftMs = Date.now() - t0;
            handlers.onFirstToken?.(ttftMs);
          }
          full += text;
          for (const d of parser.push(text)) handlers.onDelta?.(d);
        }
      }
    }
    for (const d of parser.end()) handlers.onDelta?.(d);
  } catch (e) {
    if (req.signal?.aborted) throw new OpenAiChatError('aborted', 0, false);
    throw new OpenAiChatError(e instanceof Error ? e.message : String(e), 0, true);
  }

  // Some providers omit usage; estimate from characters so the ledger is never
  // wildly wrong (~4 chars/token is close enough for a cost display).
  if (completionTokens === 0) completionTokens = Math.ceil(full.length / 4);

  return {
    modelKey: req.modelKey,
    model: model.id,
    ttftMs: ttftMs < 0 ? Date.now() - t0 : ttftMs,
    totalMs: Date.now() - t0,
    promptTokens,
    completionTokens,
    costUsd: chatCostUsd(req.modelKey, promptTokens, completionTokens),
    refused: finishReason === 'content_filter' || refusalText.length > 0,
    truncated: finishReason === 'length',
    text: full,
  };
}
