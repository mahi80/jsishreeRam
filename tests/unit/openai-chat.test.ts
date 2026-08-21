import { describe, expect, it } from 'vitest';
import { useMockNet } from '../support/mock-net.ts';
import { generateAnswerOpenAiCompat } from '../../apps/host/src/main/llm/openai-chat.ts';

/** Build a Server-Sent-Events body of the OpenAI streaming shape. */
function sse(chunks: string[], usage = { prompt_tokens: 120, completion_tokens: 40 }): string {
  const lines = chunks.map(
    (c) => `data: ${JSON.stringify({ choices: [{ delta: { content: c } }] })}\n\n`,
  );
  lines.push(`data: ${JSON.stringify({ choices: [{ delta: {} }], usage })}\n\n`);
  lines.push('data: [DONE]\n\n');
  return lines.join('');
}

const json = { headers: { 'content-type': 'text/event-stream' } };

describe('OpenAI-compatible streaming chat', () => {
  const agent = useMockNet();

  function stubOpenAi(body: string, status = 200) {
    agent()
      .get('https://api.openai.com')
      .intercept({ path: '/v1/chat/completions', method: 'POST' })
      .reply(status, body, json);
  }

  it('streams section deltas and reports usage', async () => {
    stubOpenAi(
      sse(['§QUICK\n', 'Use a sliding ', 'window.', '\n§POINTS\n', '- O(n) time']),
    );

    const sections: Record<string, string> = {};
    let ttft = -1;
    const result = await generateAnswerOpenAiCompat(
      {
        apiKey: 'test',
        modelKey: 'openai-fast',
        context: 'Them: solve this',
        question: 'solve it',
      },
      {
        onDelta: (d) => (sections[d.section] = (sections[d.section] ?? '') + d.text),
        onFirstToken: (ms) => (ttft = ms),
      },
    );

    expect(sections['quick']?.trim()).toBe('Use a sliding window.');
    expect(sections['points']?.trim()).toBe('- O(n) time');
    expect(result.promptTokens).toBe(120);
    expect(result.completionTokens).toBe(40);
    expect(result.costUsd).toBeGreaterThan(0);
    expect(ttft).toBeGreaterThanOrEqual(0);
    // A marker must never leak to the reader.
    expect(result.text).toContain('§QUICK');
    expect(sections['quick']).not.toContain('§');
  });

  it('handles a delta that splits a section marker across chunks', async () => {
    // The stream can break "§QUICK" into "§QU" + "ICK" - the parser must not
    // leak the partial marker as visible text.
    stubOpenAi(sse(['§QU', 'ICK\n', 'Hello.']));
    const sections: Record<string, string> = {};
    await generateAnswerOpenAiCompat(
      { apiKey: 'test', modelKey: 'openai-fast', context: '', question: 'q' },
      { onDelta: (d) => (sections[d.section] = (sections[d.section] ?? '') + d.text) },
    );
    expect(sections['quick']?.trim()).toBe('Hello.');
    expect(JSON.stringify(sections)).not.toContain('§');
  });

  it('routes a Groq model to the Groq endpoint, not OpenAI', async () => {
    agent()
      .get('https://api.groq.com')
      .intercept({ path: '/openai/v1/chat/completions', method: 'POST' })
      .reply(200, sse(['§QUICK\n', 'Fast.']), json);
    // No OpenAI stub - disableNetConnect means a wrong endpoint fails the test.

    const result = await generateAnswerOpenAiCompat({
      apiKey: 'test',
      modelKey: 'groq-fast',
      context: '',
      question: 'q',
    });
    expect(result.model).toBe('openai/gpt-oss-120b');
  });

  it('estimates completion tokens when the provider omits usage', async () => {
    const body = [
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'a'.repeat(400) } }] })}\n\n`,
      'data: [DONE]\n\n',
    ].join('');
    stubOpenAi(body);
    const result = await generateAnswerOpenAiCompat({
      apiKey: 'test',
      modelKey: 'openai-fast',
      context: '',
      question: 'q',
    });
    expect(result.completionTokens).toBeGreaterThan(0); // ~400/4 = 100
  });

  it('raises a retryable error on 429', async () => {
    stubOpenAi('{"error":"rate limit"}', 429);
    await expect(
      generateAnswerOpenAiCompat({ apiKey: 'test', modelKey: 'openai-fast', context: '', question: 'q' }),
    ).rejects.toMatchObject({ status: 429, retryable: true });
  });

  it('refuses to send a screenshot to a text-only model', async () => {
    await expect(
      generateAnswerOpenAiCompat({
        apiKey: 'test',
        modelKey: 'groq-fast',
        context: '',
        question: 'q',
        image: { data: Buffer.from([1, 2, 3]), mime: 'image/jpeg' },
      }),
    ).rejects.toThrow(/cannot accept images/);
  });

  // The kind picks the system prompt and the prior answer is injected - proving
  // both providers go through the shared selectPrompt/buildUserMessage helpers.
  function captureBody(): () => string {
    let sent = '';
    agent()
      .get('https://api.openai.com')
      .intercept({ path: '/v1/chat/completions', method: 'POST' })
      .reply((opts) => {
        sent = typeof opts.body === 'string' ? opts.body : String(opts.body);
        return { statusCode: 200, data: sse(['§QUICK\n', 'ok']), responseOptions: json };
      });
    return () => sent;
  }

  it('routes a behavioral kind to the STAR prompt and injects the prior answer', async () => {
    const body = captureBody();
    await generateAnswerOpenAiCompat({
      apiKey: 'test',
      modelKey: 'openai-fast',
      context: 'Them: your background',
      question: 'tell me about a time you led a migration',
      kind: 'behavioral',
      priorAnswer: 'We chose FAISS for latency.',
    });
    const msgs = (JSON.parse(body()) as { messages: { role: string; content: string }[] }).messages;
    const system = msgs.find((m) => m.role === 'system')!.content;
    const user = msgs.find((m) => m.role === 'user')!.content;
    expect(system).toMatch(/STAR/);
    expect(user).toContain('Your previous answer (for a follow-up):\nWe chose FAISS for latency.');
    expect(user).toContain('Answer this: tell me about a time you led a migration');
  });

  it('routes a screenshot + system_design kind to the design prompt', async () => {
    const body = captureBody();
    await generateAnswerOpenAiCompat({
      apiKey: 'test',
      modelKey: 'openai-fast',
      context: '',
      question: 'design this',
      kind: 'system_design',
      image: { data: Buffer.from([1, 2, 3]), mime: 'image/jpeg' },
    });
    const msgs = (JSON.parse(body()) as { messages: { role: string; content: unknown }[] }).messages;
    const system = msgs.find((m) => m.role === 'system')!.content as string;
    expect(system).toMatch(/tradeoffs/i);
  });
});
