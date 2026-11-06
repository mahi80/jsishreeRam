/**
 * The streamed answer contract.
 *
 * The phone has to render a useful first line within a couple of seconds while
 * you are talking, then progressively fill in depth. That rules out asking for
 * JSON: a JSON object is not readable until its final brace arrives, so
 * token-by-token it shows nothing for the entire generation and then everything
 * at once - the exact opposite of what is needed.
 *
 * So the contract is delimiters inside a plain text stream. Every token is
 * immediately renderable, and the parser routes it to a section as it goes.
 *
 * Markers are `§NAME` on their own line. `§` is used because it effectively
 * never appears in technical prose, and the parser additionally requires it to
 * begin a marker word, so a stray `§` in a sentence is just text.
 */

import type { QuestionKind } from '../pipeline/question-kind.ts';
import { CHAT_MODELS, type AnswerPreference, type ChatModelKey } from './models.ts';

export const SECTIONS = ['quick', 'points', 'code', 'detail'] as const;
export type Section = (typeof SECTIONS)[number];

const MARKERS: Record<string, Section> = {
  '§QUICK': 'quick',
  '§POINTS': 'points',
  '§CODE': 'code',
  '§DETAIL': 'detail',
};

const MARKER_STRINGS = Object.keys(MARKERS);
const MAX_MARKER_LEN = Math.max(...MARKER_STRINGS.map((m) => m.length));

export interface SectionDelta {
  section: Section;
  text: string;
}

/**
 * How much of the buffer tail must be withheld because it could still turn
 * into a marker once more tokens arrive. Without this, a delta that splits
 * "§QUICK" into "§QU" + "ICK" would leak "§QU" into the visible answer.
 */
function heldBackLength(buf: string): number {
  const max = Math.min(MAX_MARKER_LEN - 1, buf.length);
  for (let len = max; len > 0; len--) {
    const tail = buf.slice(buf.length - len);
    if (MARKER_STRINGS.some((m) => m.startsWith(tail))) return len;
  }
  return 0;
}

function findMarker(buf: string): { index: number; marker: string } | null {
  let best: { index: number; marker: string } | null = null;
  for (const m of MARKER_STRINGS) {
    const i = buf.indexOf(m);
    if (i === -1) continue;
    if (!best || i < best.index) best = { index: i, marker: m };
  }
  return best;
}

/**
 * Incremental parser. Feed raw deltas, get section-tagged deltas out.
 *
 * If the model never emits a marker at all, everything lands in `quick` -
 * a degraded but still useful answer, rather than an empty screen.
 */
export class AnswerStreamParser {
  private buf = '';
  private section: Section = 'quick';

  push(delta: string): SectionDelta[] {
    this.buf += delta;
    const out: SectionDelta[] = [];

    for (;;) {
      const hit = findMarker(this.buf);
      if (!hit) break;
      const before = this.buf.slice(0, hit.index);
      if (before) out.push({ section: this.section, text: before });
      this.section = MARKERS[hit.marker]!;
      this.buf = this.buf.slice(hit.index + hit.marker.length);
      // A marker owns its trailing newline; keep it out of the section body.
      this.buf = this.buf.replace(/^[ \t]*\r?\n?/, '');
    }

    const hold = heldBackLength(this.buf);
    const emit = this.buf.slice(0, this.buf.length - hold);
    this.buf = this.buf.slice(this.buf.length - hold);
    if (emit) out.push({ section: this.section, text: emit });
    return out;
  }

  /** Flush whatever is held back. Safe to call twice. */
  end(): SectionDelta[] {
    if (!this.buf) return [];
    const out = [{ section: this.section, text: this.buf }];
    this.buf = '';
    return out;
  }
}

/** Convenience for tests and for replaying a completed answer. */
export function parseAnswer(full: string): Record<Section, string> {
  const p = new AnswerStreamParser();
  const acc: Record<Section, string> = { quick: '', points: '', code: '', detail: '' };
  for (const d of [...p.push(full), ...p.end()]) acc[d.section] += d.text;
  for (const s of SECTIONS) acc[s] = acc[s].trim();
  return acc;
}

/** Bullet lines from the points section, cleaned of list markers. */
export function pointsToList(points: string): string[] {
  return points
    .split('\n')
    .map((l) => l.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '').trim())
    .filter(Boolean);
}

/** Fenced code blocks, in order. Falls back to the raw section if unfenced. */
export function extractCodeBlocks(code: string): { lang: string; source: string }[] {
  const blocks: { lang: string; source: string }[] = [];
  const re = /```([\w+-]*)\r?\n([\s\S]*?)```/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) {
    blocks.push({ lang: (m[1] || 'text').toLowerCase(), source: m[2]!.replace(/\s+$/, '') });
  }
  if (blocks.length === 0 && code.trim()) {
    blocks.push({ lang: 'text', source: code.trim() });
  }
  return blocks;
}

// ---------------------------------------------------------------------------
// Prompts
// ---------------------------------------------------------------------------

const FORMAT_RULES = `Reply using these section markers, each on its own line, in this order.
Omit any section that does not apply. Never write the markers anywhere else.

§QUICK
One or two sentences. This is the first thing read while still talking, so it
must be sayable out loud verbatim and must stand alone.

§POINTS
3-6 short bullets. Fragments, not sentences. Each is a beat to speak to,
and every bullet that makes a claim or names a concept must carry a concrete
example in the same line - a named case, number, or specific instance - rather
than just restating the point in different words.

§CODE
Only when code is genuinely called for. A single fenced block with a language tag.

§DETAIL
A fuller explanation to glance at if the conversation goes deeper.

Never mention that you are an assistant, never restate the question, never
open with a preamble. Start at §QUICK immediately.`;

/**
 * The background block, with an explicit instruction to actually use it. Before
 * this, the CV was appended with no instruction, so answers drifted generic and
 * could invent experience. Shared by every builder.
 */
function groundingBlock(profile?: string): string {
  if (!profile) return '';
  return [
    ``,
    `When the background below is relevant, ground your answer in it - cite the`,
    `specific projects, tools, and numbers it contains rather than inventing`,
    `details, and never claim experience that is not in it.`,
    ``,
    `Background on the person you are helping:`,
    profile,
  ].join('\n');
}

export function buildSystemPrompt(profile?: string): string {
  return [
    `You help someone answer questions in a live technical conversation. They are`,
    `speaking in real time and reading your output on a phone, so brevity and`,
    `immediate usability matter more than completeness.`,
    ``,
    FORMAT_RULES,
    groundingBlock(profile),
  ]
    .join('\n')
    .trim();
}

/**
 * Which languages this machine can actually execute, so the prompt can steer
 * toward one that will really be verified.
 *
 * JavaScript is ALWAYS runnable: the host is Electron, so its own binary runs
 * as Node with no external install. Python is only runnable if the user
 * happens to have it. Most Windows machines do not - so telling every customer
 * to "prefer Python" meant the verify step silently skipped for most of them,
 * on the feature the product advertises.
 */
export interface RunnableLangs {
  python: boolean;
}

function preferredLanguages(runnable?: RunnableLangs): string {
  return runnable?.python ? 'Python or JavaScript' : 'JavaScript';
}

export function buildCodingSystemPrompt(profile?: string, runnable?: RunnableLangs): string {
  const preferred = preferredLanguages(runnable);
  return [
    `You help someone solve a coding problem during a live technical interview.`,
    `They are reading your output on a phone and must be able to explain the`,
    `approach out loud, not just paste code.`,
    ``,
    `§QUICK must name the technique in one sentence (e.g. "Sliding window with a`,
    `hashmap of last-seen indices"). §POINTS must include the time and space`,
    `complexity and the key insight. §DETAIL should cover edge cases and how to`,
    `talk through it.`,
    ``,
    `§CODE must be a COMPLETE, SELF-CONTAINED program a fresh machine can run with`,
    `no arguments and no input:`,
    `- Put the solution AND test cases you derive from the problem in ONE fenced`,
    `  block, and put an ACCURATE language tag on the fence (python or javascript).`,
    `- Give EVERY function a one-line comment saying what it does.`,
    `- Embed all test inputs as literals. Never read stdin, the network, the`,
    `  filesystem, or any third-party package.`,
    `- Assert each test with the language's native assertion (Python assert,`,
    `  JavaScript node:assert), run from a main entry point.`,
    `- On success print exactly "ALL TESTS PASSED" and exit 0; on any failed`,
    `  assertion the program must exit non-zero.`,
    `- Use the language the problem requires; if none is specified, prefer`,
    `  ${preferred} so the solution can be executed and verified.`,
    ``,
    FORMAT_RULES,
    groundingBlock(profile),
  ]
    .join('\n')
    .trim();
}

export function buildSystemDesignSystemPrompt(profile?: string): string {
  return [
    `You help someone answer a SYSTEM DESIGN question in a live technical`,
    `interview. They are reading your output on a phone and must be able to talk`,
    `through an architecture out loud.`,
    ``,
    `§QUICK names the overall shape in one sentence. §POINTS must move in this`,
    `order: requirements/constraints, core components, data model, key tradeoffs,`,
    `then how it scales. §DETAIL covers bottlenecks and failure modes. Use §CODE`,
    `only for a short schema or API sketch, never a full program.`,
    ``,
    FORMAT_RULES,
    groundingBlock(profile),
  ]
    .join('\n')
    .trim();
}

export function buildBehavioralSystemPrompt(profile?: string): string {
  return [
    `You help someone answer a BEHAVIORAL question in a live interview. They will`,
    `read your output on a phone and say it out loud in the first person, so it`,
    `must sound like them speaking about their own experience.`,
    ``,
    `§QUICK is a first-person opening line naming a real project from the`,
    `background below. §POINTS follow STAR: Situation, Task, Action, Result - and`,
    `the Result must include a concrete outcome or metric. Omit §CODE entirely.`,
    `§DETAIL is a fuller first-person narrative plus what they would do differently.`,
    ``,
    `Draw only on the background below. If it has no relevant example, say so`,
    `briefly in §QUICK and give a first-person structure to adapt - never fabricate`,
    `an employer, a date, or a metric.`,
    ``,
    FORMAT_RULES,
    groundingBlock(profile),
  ]
    .join('\n')
    .trim();
}

export function buildFactualSystemPrompt(profile?: string): string {
  return [
    `You help someone answer a factual or conceptual question in a live technical`,
    `conversation. They are reading your output on a phone while talking.`,
    ``,
    `Prefer a short correct answer over a comprehensive one. §QUICK should be the`,
    `whole answer in one or two sentences. Add §POINTS only when a genuine`,
    `comparison or short list helps (at most four), and give every bullet a`,
    `one-clause concrete example. Usually omit §CODE and §DETAIL.`,
    ``,
    FORMAT_RULES,
    groundingBlock(profile),
  ]
    .join('\n')
    .trim();
}

/**
 * The single routing point from question kind (plus whether a screenshot is
 * attached) to a system prompt. A screenshot still means "solve what's on
 * screen" - coding by default, or the design prompt for a whiteboard photo.
 * Any unknown kind falls back to the general prompt.
 */
export function selectPrompt(
  kind: QuestionKind,
  withImage: boolean,
  profile?: string,
  runnable?: RunnableLangs,
): string {
  if (withImage) {
    return kind === 'system_design'
      ? buildSystemDesignSystemPrompt(profile)
      : buildCodingSystemPrompt(profile, runnable);
  }
  switch (kind) {
    case 'coding':
      return buildCodingSystemPrompt(profile, runnable);
    case 'system_design':
      return buildSystemDesignSystemPrompt(profile);
    case 'behavioral':
      return buildBehavioralSystemPrompt(profile);
    case 'factual':
      return buildFactualSystemPrompt(profile);
    case 'follow_up':
    case 'general':
    default:
      return buildSystemPrompt(profile);
  }
}

export interface UserMessageInput {
  context: string;
  question: string;
  withImage: boolean;
  /** The assistant's own last answer, injected for follow-ups. */
  priorAnswer?: string | undefined;
  /**
   * The question is the person's OWN spoken question (voice ask), transcribed by
   * ASR. Frame it as "infer my intent even if the transcript is rough".
   */
  voiceAsk?: boolean | undefined;
  /**
   * A backend verification run failed; ask the model to fix its program given
   * the previous code and the actual test output.
   */
  repair?: { previousProgram: string; output: string } | undefined;
}

/**
 * The user-message TEXT, shared by both provider clients so they cannot drift.
 * For image turns the provider wraps its own image block ahead of this text.
 */
export function buildUserMessage(i: UserMessageInput): string {
  // A verification run failed: ask for a corrected complete program, showing the
  // previous code and the actual output. Overrides the normal ask framing.
  if (i.repair) {
    return (
      `Recent conversation:\n${i.context}\n\n` +
      `The program you gave was run and its tests FAILED. Fix it and return a ` +
      `corrected COMPLETE program in the same section format, keeping the ` +
      `runnable-with-tests contract.\n\n--- your program ---\n${i.repair.previousProgram}\n\n` +
      `--- actual output ---\n${i.repair.output}`
    );
  }
  const prior = i.priorAnswer
    ? `Your previous answer (for a follow-up):\n${i.priorAnswer}\n\n`
    : '';
  const ctx = `Recent conversation:\n${i.context}\n\n`;
  const ask = i.withImage
    ? `Screen capture above. What is being asked: ${i.question}`
    : i.voiceAsk
      ? `I am the person you are helping, and I asked you this out loud - it was ` +
        `transcribed from my speech so it may be imperfect or clipped. Work out ` +
        `what I actually mean and answer it directly and concisely:\n\n${i.question}`
      : `Answer this: ${i.question}`;
  return prior + ctx + ask;
}

/**
 * Whether to feed the assistant's own last answer back in. Only for follow-ups,
 * and only when a prior answer is recent enough to still be what "why?" refers
 * to. Bounded window so a stale answer is not attached to an unrelated turn.
 */
export function shouldInjectPriorAnswer(
  kind: QuestionKind,
  lastAnswerAtMs: number,
  nowMs: number,
  windowMs = 120_000,
): boolean {
  return kind === 'follow_up' && lastAnswerAtMs > 0 && nowMs - lastAnswerAtMs < windowMs;
}

/** The full Anthropic `output_config.effort` ladder. */
export type AnswerEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/**
 * How much reasoning to spend per kind (Anthropic `output_config.effort`).
 *
 * Coding and system design are the answers that have to be RIGHT - they are
 * already forced to Opus for the same reason, and a coding answer is verified
 * by running it. They used to run at 'medium', which is BELOW the API default
 * of 'high': the most accuracy-critical path in the app was the one being
 * reasoned about least. They now run at 'xhigh', the documented sweet spot for
 * coding, and at 'max' when the operator has picked the 'accurate' preference.
 *
 * Everything else stays 'low' to protect time-to-first-token: a spoken factual
 * question is read while the other person is still talking.
 *
 * The cost is latency, deliberately - and it is paid where it is affordable.
 * Raising effort raises TTFT, because adaptive thinking happens before the
 * first visible token. That is why answerModelForTurn excludes exactly these
 * kinds from the TierPolicy latency breaker: a turn we chose to slow down is
 * not evidence that the primary tier is slow, and without that exclusion a run
 * of hard questions would downgrade itself to the weaker model.
 */
export function effortForKind(kind: QuestionKind, preference?: AnswerPreference): AnswerEffort {
  const hard = kind === 'coding' || kind === 'system_design';
  if (preference === 'accurate') return hard ? 'max' : 'high';
  return hard ? 'xhigh' : 'low';
}

/**
 * Output-token budget per kind. Coding and system-design answers must fit a
 * complete, runnable code block (or a full design) PLUS the model's adaptive
 * thinking, which shares this budget - 4096 truncated them mid-code, so those
 * kinds get much more room. Short kinds stay lean to protect latency/cost.
 *
 * This is COUPLED to effortForKind: thinking comes out of the same budget, so
 * raising coding to 'xhigh'/'max' without raising this would spend the budget
 * reasoning and truncate the program mid-line - a worse answer than before, not
 * a better one. Opus 5 allows 128K output and every call here streams, so a
 * large ceiling costs nothing that is not actually generated.
 */
export function maxTokensForKind(kind: QuestionKind): number {
  if (kind === 'coding' || kind === 'system_design') return 32_768;
  if (kind === 'behavioral') return 6144;
  return 4096;
}

/**
 * What to actually send as max_tokens: the budget this kind wants, clamped to
 * what the chosen model will accept.
 *
 * ALWAYS use this rather than maxTokensForKind directly. A model's output cap
 * is not its context window and is far smaller on the OpenAI models - gpt-4o
 * and gpt-4o-mini stop at 16384 - so the raised coding budget would be a 400,
 * and a 400 mid-interview is no answer at all. The Anthropic path gets the full
 * budget because Opus 5 and Fable 5 accept 128K.
 */
export function maxTokensFor(modelKey: ChatModelKey, kind: QuestionKind): number {
  return Math.min(maxTokensForKind(kind), CHAT_MODELS[modelKey].maxOutputTokens);
}

/** A runnable runtime for backend verification of generated code. */
export type RunLang = 'python' | 'node';

/**
 * Map a fenced-code language tag to a runtime we can execute, or null when the
 * code is not runnable here (TypeScript, Java, C++, …) - those fall back to an
 * unverified answer.
 */
export function detectRunLang(fenceTag: string): RunLang | null {
  const t = fenceTag.trim().toLowerCase();
  if (['python', 'py', 'py3', 'python3'].includes(t)) return 'python';
  if (['js', 'javascript', 'mjs', 'cjs', 'node'].includes(t)) return 'node';
  return null;
}

/** The success sentinel the coding prompt requires the program to print. */
export const PASS_SENTINEL = 'ALL TESTS PASSED';

/**
 * A verification run passed iff it finished, exited 0, AND printed the success
 * sentinel the coding prompt mandates.
 *
 * Exit code alone is NOT enough, and trusting it produced a green "tests
 * passed" badge on wrong code. Three shapes the model actually emits exit 0
 * having proved nothing: a harness that catches its own AssertionError and
 * prints "FAILED: ..."; a promise chain ending in `.catch(e => console.error)`;
 * and pytest-style `def test_x()` functions that are never called. A false
 * negative here only costs a repair round-trip with the real output attached -
 * a false positive tells the candidate to trust wrong code mid-interview.
 */
export function verdictFromRun(r: {
  exitCode: number | null;
  timedOut: boolean;
  stdout: string;
}): boolean {
  if (r.timedOut || r.exitCode !== 0) return false;
  return new RegExp(PASS_SENTINEL.replace(/\s+/g, '\\s+'), 'i').test(r.stdout);
}

/**
 * The package a program died for want of, or null if it failed for some other
 * reason.
 *
 * A program that cannot import something is NOT a program whose tests failed -
 * it never ran. Reporting that as a red "tests failed" badge blames the code
 * for a missing dependency on the reader's laptop, and sends the repair loop
 * off rewriting logic that was never the problem.
 */
export function missingModuleFrom(stderr: string): string | null {
  // Python: ModuleNotFoundError / ImportError
  const py = /(?:ModuleNotFoundError|ImportError): No module named '([^']+)'/.exec(stderr);
  if (py?.[1]) return py[1].split('.')[0]!;
  // Node CJS and ESM phrasings.
  const cjs = /Cannot find module '([^']+)'/.exec(stderr);
  if (cjs?.[1]) return cjs[1];
  const esm = /Cannot find package '([^']+)'/.exec(stderr);
  if (esm?.[1]) return esm[1];
  return null;
}
