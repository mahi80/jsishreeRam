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

/** Verbs that almost always mean "write code". "sort" excludes the hedge "sort of". */
const CODING_VERB = /^\s*(implement|write|code|debug|solve|reverse|invert|traverse|sort(?!\s+of\b)|compute|calculate)\b/i;

/** Verbs that almost always mean "design a system". */
const DESIGN_VERB = /^\s*(design|architect|build|model|diagram|scale)\b/i;

// Bare "stack/queue/array/string/function" are deliberately absent - each has a
// common non-coding sense ("a string of outages", "the function of a load
// balancer"). A real coding question carries a verb or a specific hint; the
// function forms below require an article or a relative pronoun.
const CODING_HINT =
  /\b(algorithm|complexit(y|ies)|big[-\s]?o|o\s*\(|time\s+and\s+space|linked\s+list|binary\s+(tree|search)|hash\s?map|hash\s?table|recursion|dynamic\s+programming|two\s+pointers?|sliding\s+window|palindrome|fibonacci|lru\s+cache|(a|an)\s+function\b|function\s+(that|to|which)\b|given\s+an?\s+(array|string|list|tree|matrix|graph|integer|number))\b/i;

// The numeric scale clause requires a k/m suffix or 4+ digits so a casual small
// count ("3 documents") does not read as a scaling requirement.
const DESIGN_HINT =
  /\b(architect(ure)?|scalab(le|ility)|distributed|micro\s?service|high\s+availability|throughput|sharding|shard|partition|replicat(e|ion)|load\s+balanc|data\s+model|schema|database\s+design|caching\s+layer|message\s+queue|event[-\s]driven|api\s+design|rate\s+limit|fault\s+toleran|(billion|million|thousand|\d+\s*[km]\b|\d{4,})\s+(users|requests|documents|records|qps|rps)|design\s+a\s+system)\b/i;

/** Strong definitional patterns - factual even when X is a design/coding term. */
const FACTUAL_DEFN =
  /\bdefine\b|(the\s+)?difference\s+between\b|how\s+does\b[\s\S]*\bwork\b|what\s+does\b[\s\S]*\bmean\b|when\s+(should|would)\s+(you|i|we)\s+use\b/i;

/**
 * Generic "what is/are X". Kept AFTER coding so "what is the time complexity"
 * stays coding, and excludes possessives/subject pronouns so "what are you
 * looking for?" is an open-ended question, not a definition.
 */
const FACTUAL_WHATIS =
  /^\s*what('?s|\s+(is|are))\s+(?!your\b|my\b|our\b|you\b|we\b|i\b|the\s+best\b|a\s+good\b)/i;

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
 *
 * Content kinds (behavioral/coding/design/definitional) are decided BEFORE a
 * short follow-up lead, so a self-contained "why use a linked list?" is coding,
 * not a follow-up.
 */
export function classifyKind(text: string): { kind: QuestionKind; reasons: string[] } {
  // Normalise a typographic apostrophe (mobile autocorrect / some ASR) so the
  // "what's" contraction matches.
  const t = text.trim().replace(/[’]/g, "'");
  const words = t.split(/\s+/).filter(Boolean);

  if (BEHAVIORAL_LEAD.test(t)) return { kind: 'behavioral', reasons: ['behavioral lead'] };
  // Definitional questions ("how does sharding work?") are factual even when the
  // subject is a design/coding term, so this runs before coding/design.
  if (FACTUAL_DEFN.test(t)) return { kind: 'factual', reasons: ['definitional'] };
  if (CODING_VERB.test(t) || CODING_HINT.test(t)) return { kind: 'coding', reasons: ['coding signal'] };
  if (DESIGN_VERB.test(t) || DESIGN_HINT.test(t)) return { kind: 'system_design', reasons: ['design signal'] };
  // A short clause opening with a follow-up word AND no content signal above.
  if (words.length <= FOLLOWUP_MAX_WORDS && FOLLOWUP_LEAD.test(t)) {
    return { kind: 'follow_up', reasons: ['follow-up lead'] };
  }
  if (FACTUAL_WHATIS.test(t)) return { kind: 'factual', reasons: ['factual lead'] };
  return { kind: 'general', reasons: ['general'] };
}
