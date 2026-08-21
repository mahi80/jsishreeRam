/**
 * Lexical question-type classifier.
 *
 * The turn gate already recognises question / imperative / task leads to decide
 * WHETHER to answer, but that category was thrown away and every question got
 * one generic prompt. This module names the kind so the response can be shaped
 * to match (a behavioral question wants first-person STAR; a system-design
 * question wants requirements->tradeoffs->scale; a factual one wants a sentence).
 *
 * It is deliberately a pure, dependency-free LEAF module: both `turn.ts` (for
 * scoring) and `llm/answer-format.ts` (for prompt selection) import from here, so
 * the shared leads live in exactly one place and there is no import cycle. No
 * LLM call - a pre-classification round-trip would add latency this live tool
 * cannot spend.
 */

// --- shared leads (moved here from turn.ts so scoring & classification agree) --

export const QUESTION_LEAD =
  /^\s*(what|how|why|when|where|which|who|whom|whose|can|could|would|will|should|shall|do|does|did|is|are|was|were|have|has|had|may|might)\b/i;

export const IMPERATIVE_LEAD =
  /^\s*(tell me|explain|describe|walk me|walk us|give me|give us|talk me|talk us|show me|share|elaborate|expand on|dive into|go through|run me)\b/i;

/**
 * System-design and coding questions arrive as bare imperatives. "Design a RAG
 * platform for ten million documents" has no question mark and no question word.
 */
export const TASK_LEAD =
  /^\s*(design|architect|build|implement|write|code|sketch|outline|model|draw|diagram|refactor|optimi[sz]e|debug|solve|scale)\b/i;

/** Pure acknowledgement. Never a question no matter how it is punctuated. */
export const FILLER_ONLY =
  /^\s*(mm+|hm+|uh+|um+|ah+|oh+|ok|okay|right|yeah|yep|yes|no|nope|sure|got it|i see|cool|nice|great|perfect|exactly|makes sense|thank you|thanks|alright|gotcha|fair enough)[\s.,!?]*$/i;

// --- classification-only leads/hints ------------------------------------------

/**
 * Short, recency-dependent clarifiers. Only treated as a follow-up when the whole
 * utterance is short (see FOLLOWUP_MAX_WORDS) - "why did you choose FAISS over a
 * managed vector database?" opens like a follow-up but is a full question.
 */
const FOLLOWUP_LEAD =
  /^\s*(why\b|how\s+so\b|how\s+come\b|and\s+(why|how)\b|but\s+why\b|what\s+about\b|what\s+if\b|such\s+as\b|for\s+example\b|like\s+what\b|meaning\b|say\s+more\b|go\s+on\b|(can|could)\s+you\s+(elaborate|expand|clarify)\b|elaborate\b|expand\s+on\s+that\b|compared\s+to\s+what\b)/i;

const FOLLOWUP_MAX_WORDS = 6;

const BEHAVIORAL_LEAD =
  /\b(tell\s+me\s+about\s+(a\s+time|yourself)|describe\s+a\s+(time|situation|scenario|project)|have\s+you\s+ever|give\s+(me|us)\s+an\s+example\s+of\s+a\s+time|how\s+did\s+you\s+(handle|deal\s+with|approach|manage)|walk\s+me\s+through\s+(a\s+)?(time|project|situation)|a\s+time\s+(when|where)\s+you|when\s+have\s+you)\b/i;

/** Verbs that almost always mean "write code", not "architect a system". */
const CODING_VERB = /^\s*(implement|write|code|debug|solve|reverse|invert|traverse|sort|compute|calculate)\b/i;

/**
 * Verbs that almost always mean "design a system". "build" lives here, but a
 * coding hint ("build a function") still wins because coding is checked first.
 */
const DESIGN_VERB = /^\s*(design|architect|build|model|diagram|scale)\b/i;

// Bare "stack"/"queue" are deliberately absent - they mean data structures in a
// coding question but message/job queues in a design one, so they mislabel more
// than they help; a real coding-queue question carries a verb ("implement a queue").
const CODING_HINT =
  /\b(algorithm|complexit(y|ies)|big[-\s]?o|o\s*\(|time\s+and\s+space|linked\s+list|binary\s+(tree|search)|\barray\b|\bstring\b|hash\s?map|hash\s?table|recursion|dynamic\s+programming|two\s+pointers?|sliding\s+window|palindrome|fibonacci|lru\s+cache|\bfunction\b|given\s+an?\s+(array|string|list|tree|matrix|graph|integer|number))\b/i;

const DESIGN_HINT =
  /\b(architect(ure)?|scalab(le|ility)|distributed|micro\s?service|high\s+availability|throughput|sharding|shard|partition|replicat(e|ion)|load\s+balanc|data\s+model|schema|database\s+design|caching\s+layer|message\s+queue|event[-\s]driven|api\s+design|rate\s+limit|fault\s+toleran|(billion|million|thousand|\d+\s*[km]?)\s+(users|requests|documents|records|qps|rps)|design\s+a\s+system)\b/i;

const FACTUAL_LEAD =
  /^\s*(what('?s|\s+(is|are))\s+(?!your\b|my\b|our\b|the\s+best\b|a\s+good\b)|define\b|what\s+does\b[\s\S]*\bmean\b|(the\s+)?difference\s+between\b|how\s+does\b[\s\S]*\bwork\b|when\s+(should|would)\s+(you|i|we)\s+use\b)/i;

export type QuestionKind =
  | 'coding'
  | 'system_design'
  | 'behavioral'
  | 'factual'
  | 'follow_up'
  | 'general';

/**
 * Classify a (already greeting-stripped) question. Pure and precedence-ordered:
 * the first matching rule wins and records why. Never throws; unknown shapes
 * fall through to `general`, which the prompt layer treats as the safe default.
 */
export function classifyKind(text: string): { kind: QuestionKind; reasons: string[] } {
  const t = text.trim();
  const words = t.split(/\s+/).filter(Boolean);

  // 1. Short follow-up ("why?", "what about at scale?"). Recency (is there a
  //    prior answer to attach?) is decided by the caller, not here.
  if (words.length <= FOLLOWUP_MAX_WORDS && FOLLOWUP_LEAD.test(t)) {
    return { kind: 'follow_up', reasons: ['follow-up lead'] };
  }
  // 2. Behavioral ("tell me about a time..."). Checked before coding/design so
  //    "tell me about a time you built a cache" stays behavioral.
  if (BEHAVIORAL_LEAD.test(t)) return { kind: 'behavioral', reasons: ['behavioral lead'] };
  // 3. Coding (write-code verb, or a concrete algorithmic hint). Before design,
  //    so "implement a rate limiter that scales to 1M users" is coding.
  if (CODING_VERB.test(t) || CODING_HINT.test(t)) return { kind: 'coding', reasons: ['coding signal'] };
  // 4. System design.
  if (DESIGN_VERB.test(t) || DESIGN_HINT.test(t)) return { kind: 'system_design', reasons: ['design signal'] };
  // 5. Factual / definitional.
  if (FACTUAL_LEAD.test(t)) return { kind: 'factual', reasons: ['factual lead'] };
  // 6. Everything else (open-ended experience/opinion) uses the general prompt.
  return { kind: 'general', reasons: ['general'] };
}
