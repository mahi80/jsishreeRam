/**
 * Domain vocabulary for the speech-to-text prompt.
 *
 * Whisper's `prompt` parameter biases decoding toward words it has been shown.
 * Without it, unprompted technical jargon comes back plausibly wrong and
 * confidently spelled - "LangGraph" transcribes as "Langrath", "FAISS" as
 * "face", "Kubernetes" as "communities". The transcript then reads as slightly
 * strange English, the turn gate scores it as a normal question, and the model
 * answers the wrong thing with no error anywhere in the pipeline.
 *
 * This is the single highest-leverage accuracy fix in the whole audio path and
 * it costs nothing per request.
 *
 * Whisper only reads roughly the last 224 tokens of the prompt, so the budget
 * is small and ordering matters: the caller's own terms go LAST, closest to the
 * audio, where they carry the most weight.
 */

/** Terms that are near-universally mangled in this domain. */
const BASE_TERMS = [
  // orchestration / agents
  'LangGraph', 'LangChain', 'MCP', 'A2A', 'agentic', 'multi-agent', 'supervisor',
  'checkpointer', 'HITL', 'tool calling',
  // retrieval
  'RAG', 'retrieval-augmented generation', 'FAISS', 'Qdrant', 'Pinecone', 'pgvector',
  'embeddings', 'reranker', 'chunking', 'groundedness', 'hallucination', 'Recall@K', 'MRR',
  // models / providers
  'Claude', 'Anthropic', 'Opus', 'Sonnet', 'Haiku', 'Groq', 'Whisper', 'Gemini',
  'OpenAI', 'GPT', 'LLM', 'inference', 'token', 'latency', 'p95', 'TTFT',
  // platform
  'Kubernetes', 'Docker', 'Terraform', 'FastAPI', 'PostgreSQL', 'Redis', 'Kafka',
  'Azure', 'AWS', 'GCP', 'Bedrock', 'Vertex', 'CI/CD', 'observability', 'idempotent',
  // engineering
  'API', 'SDK', 'schema', 'async', 'throughput', 'sharding', 'replica', 'webhook',
  'OAuth', 'JWT', 'RBAC', 'PII', 'SLA', 'SLO',
];

/** Roughly four characters per token; Whisper reads about the last 224. */
const MAX_PROMPT_CHARS = 850;

/**
 * Pull likely proper nouns and technical terms out of free text (a pasted CV,
 * project notes). Deliberately crude - a false positive costs nothing, a
 * missing term costs a mangled transcript.
 */
export function extractTerms(text: string): string[] {
  if (!text) return [];
  const found = new Set<string>();
  for (const raw of text.split(/[\s,;:()[\]{}"']+/)) {
    const w = raw.replace(/[.!?]+$/, '').trim();
    if (w.length < 2 || w.length > 32) continue;
    const isAcronym = /^[A-Z0-9][A-Z0-9./-]{1,}$/.test(w);
    const isCamel = /^[A-Za-z]+[A-Z][A-Za-z]*$/.test(w);
    const isProper = /^[A-Z][a-z]{2,}$/.test(w);
    const isDotted = /^[a-z]+\.[a-z]{2,}$/i.test(w);
    if (isAcronym || isCamel || isProper || isDotted) found.add(w);
  }
  return [...found];
}

/**
 * Build the ASR prompt. Caller terms go last - nearest the audio, where
 * Whisper weights them most heavily.
 */
export function buildAsrPrompt(profile?: string, recentTranscript?: string): string {
  const callerTerms = [...extractTerms(profile ?? ''), ...extractTerms(recentTranscript ?? '')];

  // Deduplicate case-insensitively, keeping the first spelling seen.
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const t of [...BASE_TERMS, ...callerTerms]) {
    const k = t.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    ordered.push(t);
  }

  // Trim from the FRONT so the caller's own terms survive the budget.
  let out = ordered.join(', ');
  while (out.length > MAX_PROMPT_CHARS && ordered.length > 1) {
    ordered.shift();
    out = ordered.join(', ');
  }
  return out;
}
