import { describe, expect, it } from 'vitest';
import { buildAsrPrompt, extractTerms, TurnGate, scoreQuestion } from '@ic/core';
import type { TranscriptEntry } from '@ic/core';

describe('ASR vocabulary prompt', () => {
  it('primes the jargon Whisper otherwise mangles', () => {
    // Observed on a real run: "Explain me the LangGraph structure" came back as
    // "Explain me the Langrath structure". The prompt is the fix.
    const p = buildAsrPrompt();
    expect(p).toContain('LangGraph');
    expect(p).toContain('FAISS');
    expect(p).toContain('Kubernetes');
    expect(p).toContain('RAG');
  });

  it('stays inside the roughly 224-token window Whisper reads', () => {
    const p = buildAsrPrompt('x '.repeat(5_000));
    expect(p.length).toBeLessThanOrEqual(850);
  });

  it("keeps the caller's own terms when the budget forces a trim", () => {
    // Caller terms sit closest to the audio, where Whisper weights them most,
    // so trimming must eat the generic list first.
    const profile = 'Built Axis Bank origination on LangGraph with Qdrant and CIBIL scoring.';
    const p = buildAsrPrompt(profile);
    expect(p).toContain('Axis');
    expect(p).toContain('CIBIL');
    expect(p.indexOf('CIBIL')).toBeGreaterThan(p.indexOf('LangGraph'));
  });

  it('picks acronyms, CamelCase and proper nouns out of free text', () => {
    const t = extractTerms('We used FAISS and pgvector with LangGraph at Axis Bank for KYC.');
    expect(t).toContain('FAISS');
    expect(t).toContain('LangGraph');
    expect(t).toContain('Axis');
    expect(t).toContain('KYC');
  });

  it('does not duplicate a term the base list already covers', () => {
    const p = buildAsrPrompt('LangGraph LangGraph LangGraph');
    expect(p.match(/LangGraph/g)).toHaveLength(1);
  });
});

let n = 0;
function entry(text: string, source: TranscriptEntry['source']): TranscriptEntry {
  n++;
  return { id: `e${n}`, text, source, startMs: 0, endMs: 2_000 };
}

describe('practice mode', () => {
  const question = 'Explain me the LangGraph structure.';

  it('the phrase that failed in testing does score as a question', () => {
    // "Explain" is an imperative lead with no question mark - exactly the
    // shape an interviewer uses, and exactly what a naive '?' check misses.
    expect(scoreQuestion(question).score).toBeGreaterThanOrEqual(3);
  });

  it('ignores your own microphone by default', () => {
    const g = new TurnGate({ triggerSources: ['system_audio'] });
    expect(g.offer(entry(question, 'host_mic'), 0).fire).toBe(false);
  });

  it('accepts your own microphone in practice mode', () => {
    // Without this the app transcribes you perfectly and then does nothing,
    // which is indistinguishable from a broken build when rehearsing alone.
    const g = new TurnGate({ triggerSources: ['system_audio', 'host_mic'] });
    expect(g.offer(entry(question, 'host_mic'), 0).fire).toBe(true);
  });

  it('still answers the far end in practice mode', () => {
    const g = new TurnGate({ triggerSources: ['system_audio', 'host_mic'] });
    expect(g.offer(entry(question, 'system_audio'), 0).fire).toBe(true);
  });
});
