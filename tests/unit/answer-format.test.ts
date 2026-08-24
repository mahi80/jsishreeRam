import { describe, it, expect } from 'vitest';
import {
  selectPrompt,
  buildUserMessage,
  shouldInjectPriorAnswer,
  buildSystemPrompt,
  maxTokensForKind,
} from '@ic/core';

describe('selectPrompt', () => {
  it('behavioral prompt is first-person STAR', () => {
    const p = selectPrompt('behavioral', false);
    expect(p).toMatch(/STAR/);
    expect(p).toMatch(/first person/i);
    expect(p).toMatch(/never fabricate/i);
  });
  it('system_design prompt walks requirements -> tradeoffs -> scale', () => {
    const p = selectPrompt('system_design', false);
    expect(p).toMatch(/requirements/i);
    expect(p).toMatch(/tradeoffs/i);
    expect(p).toMatch(/scales/i);
  });
  it('coding prompt demands complexity + runnable code', () => {
    const p = selectPrompt('coding', false);
    expect(p).toMatch(/time and space/i);
    expect(p).toMatch(/complete and runnable/i);
  });
  it('factual prompt prefers a short answer', () => {
    const p = selectPrompt('factual', false);
    expect(p).toMatch(/short correct answer/i);
  });
  it('follow_up and general fall back to the general prompt', () => {
    const general = buildSystemPrompt();
    expect(selectPrompt('general', false)).toBe(general);
    expect(selectPrompt('follow_up', false)).toBe(general);
  });

  // A screenshot means "solve what is on screen": design for a whiteboard photo,
  // coding for everything else - locking in today's image behavior.
  it('an image forces the coding prompt except for system_design', () => {
    expect(selectPrompt('behavioral', true)).toMatch(/time and space/i);
    expect(selectPrompt('factual', true)).toMatch(/time and space/i);
    expect(selectPrompt('system_design', true)).toMatch(/tradeoffs/i);
  });
});

describe('buildUserMessage', () => {
  it('text turn asks the question with context', () => {
    const m = buildUserMessage({ context: 'CTX', question: 'Q?', withImage: false });
    expect(m).toContain('Recent conversation:\nCTX');
    expect(m).toContain('Answer this: Q?');
    expect(m).not.toContain('Screen capture');
  });
  it('image turn references the capture', () => {
    const m = buildUserMessage({ context: 'CTX', question: 'Q?', withImage: true });
    expect(m).toContain('Screen capture above. What is being asked: Q?');
  });
  it('prepends the prior answer for a follow-up', () => {
    const m = buildUserMessage({ context: 'CTX', question: 'why?', withImage: false, priorAnswer: 'PRIOR' });
    expect(m.startsWith('Your previous answer (for a follow-up):\nPRIOR\n\n')).toBe(true);
  });
});

describe('shouldInjectPriorAnswer', () => {
  const now = 1_000_000;
  it('injects a recent prior answer only for follow-ups', () => {
    expect(shouldInjectPriorAnswer('follow_up', now - 1_000, now)).toBe(true);
    expect(shouldInjectPriorAnswer('coding', now - 1_000, now)).toBe(false);
  });
  it('does not inject when stale or absent', () => {
    expect(shouldInjectPriorAnswer('follow_up', now - 200_000, now)).toBe(false);
    expect(shouldInjectPriorAnswer('follow_up', 0, now)).toBe(false);
  });
});

describe('maxTokensForKind', () => {
  it('gives coding and system-design room for a complete answer', () => {
    expect(maxTokensForKind('coding')).toBeGreaterThanOrEqual(8192);
    expect(maxTokensForKind('system_design')).toBeGreaterThanOrEqual(8192);
  });
  it('keeps short kinds lean', () => {
    expect(maxTokensForKind('factual')).toBeLessThan(maxTokensForKind('coding'));
    expect(maxTokensForKind('follow_up')).toBeLessThan(maxTokensForKind('coding'));
  });
});

describe('grounding', () => {
  it('instructs the model to use the background when a profile is given', () => {
    const p = buildSystemPrompt('Led a LangGraph pipeline');
    expect(p).toMatch(/ground your answer in it/i);
    expect(p).toContain('Led a LangGraph pipeline');
  });
  it('adds no grounding block without a profile', () => {
    expect(buildSystemPrompt()).not.toMatch(/ground your answer in it/i);
  });
});
