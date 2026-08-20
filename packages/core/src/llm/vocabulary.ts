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

/**
 * Deterministic post-transcription correction.
 *
 * Whisper's prompt parameter only BIASES decoding - it does not guarantee the
 * spelling, and some terms are mangled the same way every time regardless.
 * "LangGraph" reliably comes back as "Langrath" or "Lang Graph", "FAISS" as
 * "face", "Qdrant" as "Quadrant". Those are not ambiguous - they are known
 * misfires with one correct target, so a fixed replacement table fixes them
 * completely where a prompt only nudges.
 *
 * Kept deliberately small and high-confidence. A wrong correction is worse
 * than a mangled word, so only near-certain misfires belong here.
 */
const CORRECTIONS: [RegExp, string][] = [
  [/\blang\s?rath\b/gi, 'LangGraph'],
  [/\blang\s?graph\b/gi, 'LangGraph'],
  [/\blang\s?chain\b/gi, 'LangChain'],
  [/\blang\s?smith\b/gi, 'LangSmith'],
  [/\bquadrant\b/gi, 'Qdrant'],
  [/\bq\s?drant\b/gi, 'Qdrant'],
  [/\bpine\s?cone\b/gi, 'Pinecone'],
  [/\bpg\s?vector\b/gi, 'pgvector'],
  [/\bhugging\s?face\b/gi, 'Hugging Face'],
  [/\bkubernetes\b/gi, 'Kubernetes'],
  [/\bfast\s?api\b/gi, 'FastAPI'],
  [/\bpostgres(ql)?\b/gi, 'PostgreSQL'],
  [/\bgraph\s?ql\b/gi, 'GraphQL'],
  [/\bpy(?:\s|-)?dantic\b/gi, 'Pydantic'],
  [/\bnum\s?py\b/gi, 'NumPy'],
  [/\bopen\s?ai\b/gi, 'OpenAI'],
];

/** Apply the correction table to a transcript segment. */
export function correctTranscript(text: string): string {
  let out = text;
  for (const [re, to] of CORRECTIONS) {
    out = out.replace(re, to as string);
  }
  return out;
}
