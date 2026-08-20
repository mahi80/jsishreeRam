import { ASR_MODELS, ENDPOINTS, asrCostUsd, pcmToWav, type AsrModelKey } from '@ic/core';

/**
 * Groq speech-to-text.
 *
 * File upload, not streaming: Groq has no realtime transcription endpoint at
 * all, so the latency floor is chunk duration plus upload. At a 216x speed
 * factor a 10-second chunk transcribes in ~50ms, which means upload round-trip
 * and chunk size dominate and there is nothing to gain by making chunks
 * smaller - Groq bills a 10-second minimum either way.
 */

export interface TranscribeOptions {
  apiKey: string;
  model?: AsrModelKey;
  /** ISO-639-1. Omit to auto-detect; naming it improves accuracy and latency. */
  language?: string;
  /** Domain vocabulary. Whisper reliably mangles unprompted jargon. */
  prompt?: string;
  signal?: AbortSignal;
}

export interface TranscribeResult {
  text: string;
  audioSeconds: number;
  costUsd: number;
  latencyMs: number;
}

export class AsrError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'AsrError';
  }
}

export async function transcribe(
  pcm: Int16Array,
  opts: TranscribeOptions,
): Promise<TranscribeResult> {
  const key = opts.model ?? 'groq-asr';
  const model = ASR_MODELS[key];
  const audioSeconds = pcm.length / 16_000;
  const wav = pcmToWav(pcm, 16_000);

  if (wav.byteLength > model.maxUploadBytes) {
    throw new AsrError(
      `audio is ${(wav.byteLength / 1e6).toFixed(1)}MB, over the ${model.maxUploadBytes / 1e6}MB limit`,
      413,
      false,
    );
  }

  const form = new FormData();
  form.append('file', new Blob([wav as unknown as BlobPart], { type: 'audio/wav' }), 'audio.wav');
  form.append('model', model.id);
  form.append('response_format', 'json');
  // Whisper hallucinates fluent nonsense on silence; a low temperature and an
  // explicit prompt both reduce it.
  form.append('temperature', '0');
  if (opts.language) form.append('language', opts.language);
  if (opts.prompt) form.append('prompt', opts.prompt);

  const t0 = Date.now();
  let res: Response;
  try {
    res = await fetch(ENDPOINTS.groq.transcriptions, {
      method: 'POST',
      headers: { authorization: `Bearer ${opts.apiKey}` },
      body: form,
      signal: opts.signal ?? AbortSignal.timeout(30_000),
    });
  } catch (e) {
    throw new AsrError(e instanceof Error ? e.message : String(e), 0, true);
  }

  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new AsrError(
      `${res.status} ${res.statusText}${detail ? ` - ${detail.slice(0, 200)}` : ''}`,
      res.status,
      // 429 and 5xx are worth retrying. 401 and 413 will fail identically forever.
      res.status === 429 || res.status >= 500,
    );
  }

  const body = (await res.json()) as { text?: string };
  return {
    text: (body.text ?? '').trim(),
    audioSeconds,
    costUsd: asrCostUsd(key, audioSeconds),
    latencyMs: Date.now() - t0,
  };
}

/**
 * Whisper emits confident boilerplate over silence or noise - subtitle credits
 * are heavily represented in its training data. These are the common ones;
 * letting them through means the turn gate scores a hallucination as a question.
 */
const HALLUCINATIONS = [
  /^thanks? for watching[.!]?$/i,
  /^thank you[.!]?$/i,
  /^you[.!]?$/i,
  /^subtitles? by .*/i,
  /^\[?(music|applause|silence|blank_audio|inaudible)\]?$/i,
  /^please subscribe.*/i,
  /^bye[.!]?$/i,
  /^\.+$/,
];

export function looksHallucinated(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  return HALLUCINATIONS.some((re) => re.test(t));
}
