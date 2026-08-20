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
3-6 short bullets. Fragments, not sentences. Each is a beat to speak to.

§CODE
Only when code is genuinely called for. A single fenced block with a language tag.

§DETAIL
A fuller explanation to glance at if the conversation goes deeper.

Never mention that you are an assistant, never restate the question, never
open with a preamble. Start at §QUICK immediately.`;

export function buildSystemPrompt(profile?: string): string {
  return [
    `You help someone answer questions in a live technical conversation. They are`,
    `speaking in real time and reading your output on a phone, so brevity and`,
    `immediate usability matter more than completeness.`,
    ``,
    FORMAT_RULES,
    profile ? `\nBackground on the person you are helping:\n${profile}` : '',
  ]
    .join('\n')
    .trim();
}

export function buildCodingSystemPrompt(profile?: string): string {
  return [
    `You help someone solve a coding problem shown on their screen during a live`,
    `technical interview. They are reading your output on a phone and must be able`,
    `to explain the approach out loud, not just paste code.`,
    ``,
    `§QUICK must name the technique in one sentence (e.g. "Sliding window with a`,
    `hashmap of last-seen indices"). §POINTS must include the time and space`,
    `complexity and the key insight. §CODE must be complete and runnable, not a`,
    `sketch. §DETAIL should cover edge cases and how to talk through it.`,
    ``,
    FORMAT_RULES,
    profile ? `\nBackground on the person you are helping:\n${profile}` : '',
  ]
    .join('\n')
    .trim();
}
