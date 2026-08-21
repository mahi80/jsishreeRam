import { describe, expect, it } from 'vitest';
import {
  TranscriptRing,
  TurnGate,
  scoreQuestion,
  AnswerStreamParser,
  parseAnswer,
  pointsToList,
  extractCodeBlocks,
  type TranscriptEntry,
} from '@ic/core';

let n = 0;
function entry(text: string, source: TranscriptEntry['source'] = 'system_audio', at = 0): TranscriptEntry {
  n++;
  return { id: `e${n}`, text, source, startMs: at, endMs: at + 2_000 };
}

describe('question scoring', () => {
  it('fires on a plain question', () => {
    expect(scoreQuestion('How would you evaluate a RAG system?').score).toBeGreaterThanOrEqual(3);
  });

  it('fires on an imperative with no question mark', () => {
    // Interviewers say this constantly and it has no '?' to key on.
    expect(scoreQuestion('Walk me through your RAG architecture').score).toBeGreaterThanOrEqual(3);
    expect(scoreQuestion('Tell me about a time a project failed').score).toBeGreaterThanOrEqual(3);
  });

  it('ignores pure acknowledgement however it is punctuated', () => {
    for (const f of ['mm-hm', 'right', 'okay', 'yeah', 'got it', 'makes sense', 'Sure.', 'Exactly!']) {
      expect(scoreQuestion(f).score, f).toBeLessThan(3);
    }
  });

  it('ignores fragments too short to be a question', () => {
    expect(scoreQuestion('and then').score).toBeLessThan(3);
    expect(scoreQuestion('so').score).toBeLessThan(3);
  });

  it('penalises a rambling monologue', () => {
    const rambling = `so ${'the thing about that is '.repeat(20)}?`;
    expect(scoreQuestion(rambling).reasons).toContain('rambling');
  });
});

describe('question kind', () => {
  it('tags the kind alongside the score', () => {
    expect(scoreQuestion('Tell me about a time a project failed').kind).toBe('behavioral');
    expect(scoreQuestion('Design a chat system for a million users').kind).toBe('system_design');
    expect(scoreQuestion('Reverse a linked list in place').kind).toBe('coding');
    expect(scoreQuestion('What is the CAP theorem?').kind).toBe('factual');
  });

  it('lets a bare follow-up fire while an acknowledgement does not', () => {
    const followUp = scoreQuestion('why?');
    expect(followUp.kind).toBe('follow_up');
    expect(followUp.score).toBeGreaterThanOrEqual(3);
    expect(scoreQuestion('right?').score).toBeLessThan(3);
  });

  it('carries the kind through the gate to the fired turn', () => {
    const g = new TurnGate({ debounceMs: 900, cooldownMs: 4_000 });
    g.offer(entry('Tell me about a time you led a migration'), 0);
    const fired = g.tick(900);
    expect(fired?.decision.kind).toBe('behavioral');
  });
});

describe('TurnGate', () => {
  const mk = () => new TurnGate({ debounceMs: 900, cooldownMs: 4_000 });

  it('never fires on your own microphone', () => {
    const g = mk();
    // The single most valuable signal, and it is free: system audio is the
    // other person, the mic is you. No diarization needed.
    const d = g.offer(entry('How would you scale this to ten million documents?', 'host_mic'), 0);
    expect(d.fire).toBe(false);
    expect(d.reasons).toContain('source:host_mic');
  });

  it('fires on the interviewer channel', () => {
    const g = mk();
    expect(g.offer(entry('How would you scale this?', 'system_audio'), 0).fire).toBe(true);
  });

  it('waits out the debounce before releasing the turn', () => {
    const g = mk();
    g.offer(entry('What vector database did you use?'), 0);
    expect(g.tick(500)).toBeNull();
    expect(g.tick(900)).not.toBeNull();
  });

  it('supersedes an earlier pending question rather than answering both', () => {
    const g = mk();
    g.offer(entry('What vector database did you use?'), 0);
    // The classic tacked-on follow-up, arriving inside the debounce.
    g.offer(entry('And why did you choose that one?'), 400);
    const fired = g.tick(1_400);
    expect(fired!.entry.text).toContain('why did you choose');
    // Nobody wants the answer to the question before last.
    expect(g.tick(5_000)).toBeNull();
  });

  it('enforces a cooldown so a burst does not stack answers', () => {
    const g = mk();
    g.offer(entry('How do you evaluate retrieval quality?'), 0);
    g.tick(900);
    const d = g.offer(entry('And how do you measure groundedness?'), 1_500);
    expect(d.fire).toBe(false);
    expect(d.reasons).toContain('cooldown');
  });

  it('a manual trigger bypasses scoring, source and cooldown', () => {
    const g = mk();
    g.offer(entry('What is your approach?'), 0);
    g.tick(900); // burns the cooldown
    const forced = g.force(entry('mm-hm', 'host_mic', 1_000), 1_000);
    expect(forced.decision.fire).toBe(true);
    expect(forced.decision.reasons).toContain('manual');
  });
});

describe('TranscriptRing', () => {
  it('evicts entries older than the window', () => {
    const r = new TranscriptRing(10_000);
    for (let i = 0; i < 10; i++) r.add(entry(`line ${i}`, 'system_audio', i * 3_000));
    expect(r.size).toBeLessThan(10);
    expect(r.all.at(-1)!.text).toBe('line 9');
  });

  it('labels channels so a follow-up is answerable', () => {
    const r = new TranscriptRing();
    r.add(entry('What vector database did you use?', 'system_audio', 0));
    r.add(entry('We used FAISS with an IVF index.', 'host_mic', 2_000));
    r.add(entry('Why that one?', 'system_audio', 4_000));

    const ctx = r.contextFor();
    // "Why that one?" is unanswerable without knowing what "that" refers to,
    // and that lives in the OTHER channel.
    expect(ctx).toContain('Them: What vector database');
    expect(ctx).toContain('Me: We used FAISS');
    expect(ctx).toContain('Them: Why that one?');
  });

  it('finds the last entry from a given channel', () => {
    const r = new TranscriptRing();
    r.add(entry('a', 'system_audio', 0));
    r.add(entry('b', 'host_mic', 1_000));
    r.add(entry('c', 'system_audio', 2_000));
    expect(r.lastFrom('system_audio')!.text).toBe('c');
    expect(r.lastFrom('host_mic')!.text).toBe('b');
    expect(r.lastFrom('device_mic')).toBeUndefined();
  });
});

describe('AnswerStreamParser', () => {
  it('routes sections in a single pass', () => {
    const out = parseAnswer(
      '§QUICK\nRAG combines retrieval with generation.\n§POINTS\n- embed\n- retrieve\n§DETAIL\nLonger text.',
    );
    expect(out.quick).toBe('RAG combines retrieval with generation.');
    expect(out.points).toBe('- embed\n- retrieve');
    expect(out.detail).toBe('Longer text.');
  });

  it('never leaks a partial marker when a delta splits one', () => {
    // This is the whole reason the parser holds back a tail. Streaming
    // token-by-token WILL split "§QUICK" and a naive parser prints "§QU".
    const p = new AnswerStreamParser();
    const acc: Record<string, string> = {};
    let raw = '';
    for (const d of ['§QUI', 'CK\nHello ', 'there.', '\n§POI', 'NTS\n- one']) {
      for (const s of p.push(d)) {
        acc[s.section] = (acc[s.section] ?? '') + s.text;
        raw += s.text;
      }
    }
    for (const s of p.end()) {
      acc[s.section] = (acc[s.section] ?? '') + s.text;
      raw += s.text;
    }

    // Not one byte of a marker reaches the reader.
    expect(raw).not.toContain('§');
    // Deltas arrive piecemeal by design; the client accumulates per section.
    expect(acc['quick']!.trim()).toBe('Hello there.');
    expect(acc['points']!.trim()).toBe('- one');
  });

  it('emits the quick section before later sections have arrived', () => {
    // The product promise is a readable first line in ~2s, so the first
    // section must be emitted without waiting for the rest.
    const p = new AnswerStreamParser();
    const first = p.push('§QUICK\nUse a sliding window.');
    expect(first.some((d) => d.section === 'quick' && d.text.includes('sliding window'))).toBe(true);
  });

  it('degrades to quick when the model ignores the format entirely', () => {
    // A blank phone is the worst outcome; unformatted text is still useful.
    const out = parseAnswer('I would use a hashmap and two pointers.');
    expect(out.quick).toBe('I would use a hashmap and two pointers.');
    expect(out.points).toBe('');
  });

  it('treats a stray section sign in prose as text', () => {
    const out = parseAnswer('§QUICK\nSee §12 of the spec for details.');
    expect(out.quick).toContain('§12');
  });

  it('handles a code section with a fenced block', () => {
    const out = parseAnswer(
      '§QUICK\nSliding window.\n§CODE\n```python\ndef f(s):\n    return len(s)\n```\n§DETAIL\nEdge cases.',
    );
    const blocks = extractCodeBlocks(out.code);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]!.lang).toBe('python');
    expect(blocks[0]!.source).toContain('def f(s):');
    expect(out.detail).toBe('Edge cases.');
  });
});

describe('helpers', () => {
  it('strips list markers from points', () => {
    expect(pointsToList('- one\n* two\n3. three\n• four\n\n')).toEqual(['one', 'two', 'three', 'four']);
  });

  it('falls back to raw text when code is unfenced', () => {
    const b = extractCodeBlocks('print("hi")');
    expect(b).toHaveLength(1);
    expect(b[0]!.source).toBe('print("hi")');
  });
});
