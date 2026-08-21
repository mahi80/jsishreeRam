import { describe, it, expect } from 'vitest';
import { classifyKind, type QuestionKind } from '@ic/core';

/**
 * Table-driven, pure, no mocks - mirrors relevance.test.ts. Each block asserts a
 * set of phrases classify to one kind; a final block pins the precedence rules
 * that were easy to get wrong.
 */

function k(text: string): QuestionKind {
  return classifyKind(text).kind;
}

const CASES: Record<QuestionKind, string[]> = {
  follow_up: [
    'why?',
    'why not?',
    'how so?',
    'what about at scale?',
    'such as?',
    'can you elaborate?',
    'and why that one?',
  ],
  behavioral: [
    'tell me about a time you scaled a system',
    'describe a situation where you disagreed with your manager',
    'have you ever missed a deadline?',
    'tell me about yourself',
    'how did you handle a conflict on your team?',
  ],
  coding: [
    'implement an LRU cache',
    'reverse a linked list',
    "what's the time complexity of this?",
    'given an array of integers, find two that sum to a target',
    'write a function that reverses a string',
    'implement a rate limiter that scales to 1M users',
  ],
  system_design: [
    'design a RAG platform for 10 million documents',
    'how would you architect a URL shortener?',
    'scale this to a million users',
    "what's your data model for a chat app?",
    'build a distributed job queue',
  ],
  factual: [
    'what is the CAP theorem?',
    "what's the difference between TCP and UDP?",
    'define idempotency',
    'how does OAuth work?',
  ],
  general: [
    'why did you choose FAISS over a managed store?',
    "what's your approach to handling PII?",
    'what would you do if retrieval quality dropped?',
    'how would you evaluate a RAG system?',
    'tell me about your RAG work',
  ],
};

for (const [kind, phrases] of Object.entries(CASES) as [QuestionKind, string[]][]) {
  describe(`classifyKind -> ${kind}`, () => {
    for (const p of phrases) {
      it(`"${p}"`, () => expect(k(p)).toBe(kind));
    }
  });
}

describe('classifyKind precedence & edges', () => {
  it('a long question opening with a follow-up word is NOT a follow-up', () => {
    expect(k('why did you choose FAISS over a managed vector database?')).not.toBe('follow_up');
  });
  it('behavioral wins over coding when a time-based story is asked', () => {
    expect(k('tell me about a time you built a caching layer')).toBe('behavioral');
  });
  it('coding wins over system_design when a write-code verb leads', () => {
    expect(k('implement a rate limiter that scales to 1M users')).toBe('coding');
  });
  it('coding analysis wins over factual for complexity questions', () => {
    expect(k("what's the time complexity of this solution?")).toBe('coding');
  });
  it('"build a function" is coding, "build a distributed system" is design', () => {
    expect(k('build a function that merges two sorted lists')).toBe('coding');
    expect(k('build a distributed rate limiter')).toBe('system_design');
  });
  it('never throws and always returns a kind', () => {
    expect(k('')).toBe('general');
    expect(k('   ')).toBe('general');
  });
});

describe('classifyKind review-fix edges', () => {
  it('everyday "function"/"array"/"string" are not forced to coding', () => {
    expect(k("what's the function of a load balancer?")).not.toBe('coding');
    expect(k('we had a string of outages last quarter')).not.toBe('coding');
  });
  it('"what are you..." opinion questions are general, not factual', () => {
    expect(k('what are you looking for in this role?')).toBe('general');
    expect(k('what are you working on these days?')).toBe('general');
  });
  it('"how does X work" stays factual even for design/coding subjects', () => {
    expect(k('how does sharding work?')).toBe('factual');
    expect(k('how does a hash table work?')).toBe('factual');
    expect(k('how does OAuth work?')).toBe('factual');
  });
  it('a short question with a real coding signal beats the follow-up lead', () => {
    expect(k('why use a linked list?')).toBe('coding');
  });
  it('a typographic apostrophe still classifies', () => {
    expect(k('what’s the difference between TCP and UDP?')).toBe('factual');
  });
});
