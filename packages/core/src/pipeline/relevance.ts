/**
 * Small-talk and logistics filter.
 *
 * The lexical question score alone is not enough. "Hi, how are you?" scores a
 * question word (+2), a question mark (+3) and a plausible length (+1) - a
 * comfortable 6, well over the firing threshold. So does "Can you see my
 * screen?" and "Shall we get started?". Every one of those burns a model call
 * and, worse, pushes a real answer off the phone at the moment you need it.
 *
 * These are rejected on pattern rather than on score, because they are not
 * weak questions - they are not questions about anything. An interview opens
 * with several minutes of them.
 *
 * The bar for adding a pattern here: would answering it ever help? If the
 * honest answer is "no, and an answer appearing would be a distraction", it
 * belongs. Anything arguable is left to the scorer, because a missed real
 * question costs far more than an unnecessary answer.
 */

export type RejectReason =
  | 'greeting'
  | 'pleasantry'
  | 'logistics'
  | 'interviewer_speaking'
  | 'meta';

interface Rule {
  reason: RejectReason;
  re: RegExp;
}

const RULES: Rule[] = [
  // --- greetings -----------------------------------------------------------
  // Greetings STACK. "Hello, good morning!" is two of them in a row, and a
  // single-greeting anchor misses it entirely.
  {
    reason: 'greeting',
    re: /^\s*((hi|hey|hello|yo|good\s+(morning|afternoon|evening|day))\b[\s,!.]*)+$/i,
  },
  {
    reason: 'greeting',
    // The tail is ANY "how ..." clause. Anchoring on how's/how is/how are
    // missed "how have you been" and "how did your week go", which are the
    // same pleasantry in a different tense.
    re: /^\s*(hi|hey|hello|good\s+(morning|afternoon|evening))\b[\s,!.]*(there|everyone|all|again|team|folks)?[\s,!.]*(how\b.*)?$/i,
  },
  { reason: 'greeting', re: /\b(nice|great|good|pleasure)\s+to\s+(meet|see|speak\s+with|connect\s+with)\s+you\b/i },
  { reason: 'greeting', re: /^\s*thanks?\s+for\s+(joining|coming|taking|your\s+time|making\s+time)\b/i },

  // --- pleasantries --------------------------------------------------------
  { reason: 'pleasantry', re: /^\s*(so\s+)?how\s+(are|have)\s+you\b((\s+been)|(\s+doing))?\b/i },
  { reason: 'pleasantry', re: /^\s*how('?s|\s+is|\s+has)\s+(it\s+going|your\s+(day|morning|week|weekend)|everything|things)\b/i },
  { reason: 'pleasantry', re: /\bhow\s+was\s+your\s+(weekend|day|holiday|vacation|trip|journey|commute)\b/i },
  { reason: 'pleasantry', re: /^\s*(i'?m|i\s+am)\s+(good|fine|well|great|doing\s+(well|good|fine))\b/i },
  { reason: 'pleasantry', re: /\b(hope|hoping)\s+you('?re|\s+are)\s+(well|doing\s+well|good)\b/i },
  { reason: 'pleasantry', re: /\b(the\s+)?(weather|traffic|rain|heat)\b.*\b(today|out\s+there|terrible|nice|lovely)\b/i },
  // Rhetorical checks the speaker is not actually asking you to answer. Anchored
  // to the END so only the trailing tag form is caught: "..., does that make
  // sense?" is rhetorical, but "would it make sense to shard by tenant?" (a real
  // design question, "make sense" mid-sentence) still fires.
  { reason: 'pleasantry', re: /\b(does|did|would)\s+(that|this|it)\s+make\s+sense\s*\??$/i },
  { reason: 'pleasantry', re: /\byou\s+know\s+what\s+i\s+mean\s*\??$/i },

  // --- audio/video logistics ----------------------------------------------
  // "able to" slips between the verb and the object: "are you ABLE TO hear me".
  {
    reason: 'logistics',
    re: /\b(can|could|are)\s+you\s+(able\s+to\s+)?(hear|see)\s+(me|my|this|that|the\s+screen)\b/i,
  },
  { reason: 'logistics', re: /\b(am\s+i|is\s+my\s+(audio|video|mic|microphone|camera|screen))\s+(audible|visible|clear|working|coming\s+through|ok(ay)?)\b/i },
  { reason: 'logistics', re: /\b(is|are)\s+(the\s+)?(audio|video|sound|connection|screen)\s+(ok(ay)?|clear|fine|good|working)\b/i },
  { reason: 'logistics', re: /\b(let\s+me|i'?ll|i\s+will|shall\s+i)\s+share\s+(my\s+)?screen\b/i },
  { reason: 'logistics', re: /\b(you'?re|you\s+are)\s+(on\s+)?mute(d)?\b/i },
  { reason: 'logistics', re: /\b(one|just\s+a)\s+(second|sec|moment|minute)\b/i },
  { reason: 'logistics', re: /\b(bear|hang)\s+with\s+me\b/i },
  { reason: 'logistics', re: /\bi\s+(can'?t|cannot)\s+(hear|see)\s+you\b/i },
  { reason: 'logistics', re: /\b(can|shall)\s+we\s+(take\s+a\s+break|pause|reschedule)\b/i },
  { reason: 'logistics', re: /\b(you\s+)?(seem|sound)\s+to\s+be\s+(breaking\s+up|cutting\s+out|frozen)\b/i },

  // --- session framing -----------------------------------------------------
  { reason: 'meta', re: /^\s*(so\s+)?(shall|should|can|let'?s|are\s+you\s+ready\s+to)\s+we?\s*(get\s+)?(start(ed)?|begin|kick\s+off|dive\s+in)\b/i },
  { reason: 'meta', re: /\b(we|i)\s+(have|'?ve\s+got)\s+(about\s+)?\d+\s+(minutes|mins|hours)\b/i },
  { reason: 'meta', re: /\bany\s+questions\s+(before|so\s+far)\b/i },
  { reason: 'meta', re: /^\s*(that'?s|that\s+is)\s+(all|it|everything)\b.*$/i },
  { reason: 'meta', re: /\b(thanks?|thank\s+you)\s+(so\s+much\s+)?for\s+your\s+time\b/i },
  { reason: 'meta', re: /\b(we'?ll|i'?ll|someone\s+will)\s+(be\s+)?(in\s+touch|get\s+back\s+to\s+you|follow\s+up)\b/i },

  // --- the interviewer introducing themselves ------------------------------
  // "I'm Sarah, I lead the platform team" reads as content but asks nothing.
  { reason: 'interviewer_speaking', re: /^\s*(i'?m|i\s+am|my\s+name('?s|\s+is))\s+[A-Z][a-z]+/ },
  { reason: 'interviewer_speaking', re: /^\s*i\s+(lead|head|run|manage|work\s+(on|in|with))\s+(the\s+)?\w+/i },
  { reason: 'interviewer_speaking', re: /^\s*(i'?ll|i\s+will)\s+be\s+(your\s+)?(interviewing|interviewer|taking\s+you\s+through)\b/i },
];

export interface RelevanceVerdict {
  relevant: boolean;
  reason?: RejectReason;
  matched?: string;
}

/**
 * A question that survives every rule is worth answering. Nothing here tries
 * to judge whether it is a GOOD question - only whether it is asking anything.
 */
export function assessRelevance(text: string): RelevanceVerdict {
  const t = text.trim();
  if (!t) return { relevant: false, reason: 'pleasantry' };

  for (const rule of RULES) {
    const m = rule.re.exec(t);
    if (m) return { relevant: false, reason: rule.reason, matched: m[0].slice(0, 60) };
  }
  return { relevant: true };
}

/**
 * A greeting bolted onto a real question ("Hi Mahendra, so tell me about your
 * RAG work") must still fire. Strip a leading greeting clause and re-test, so
 * the pleasantry rule cannot swallow the question riding behind it.
 */
const GREETING_PREFIX = /^\s*(hi|hey|hello|yo|good\s+(morning|afternoon|evening|day))\b[\s,!.]*/i;
const DISCOURSE_PREFIX = /^\s*(so|okay|ok|right|alright|well|now|great)\b[\s,]+/i;

/**
 * Remove a leading greeting so the question behind it can be scored and shown
 * cleanly.
 *
 * Two rules learned by getting both wrong:
 *
 *  - The name strip runs ONLY when a greeting was actually removed. Applied
 *    unconditionally it eats any capitalised first word, so "Are you..." became
 *    "you..." and "Design a RAG platform" became "a RAG platform" - which then
 *    scored below threshold and was dropped. A capitalised word is only a name
 *    when it follows a greeting.
 *
 *  - The name pattern is case-SENSITIVE. Under /i, `[A-Z][a-z]+` matches any
 *    lowercase word, so "Hey, walk me through the architecture" lost "walk".
 *
 * This function is for DISPLAY and SCORING only. Relevance must be judged on
 * the original text, because the greeting is exactly what those rules key on.
 */
export function stripLeadingPleasantry(text: string): string {
  const greeting = GREETING_PREFIX.exec(text);

  let out = greeting ? text.slice(greeting[0].length) : text;
  if (greeting) out = out.replace(/^([A-Z][a-z]+)\b[\s,!.]+/, '');
  out = out.replace(DISCOURSE_PREFIX, '');

  // Never return empty: a bare greeting must stay a greeting rather than
  // becoming "" and falling through the length check as something else.
  return out.trim() || text.trim();
}
