import { describe, expect, it } from 'vitest';
import { chooseAnswerModel, CHAT_MODELS, type ProviderId } from '@ic/core';

const keys = (...have: ProviderId[]) => (p: ProviderId) => have.includes(p);

describe('answer model routing', () => {
  it('fastest text -> Groq (sub-second), fastest vision -> OpenAI', () => {
    expect(chooseAnswerModel('fastest', false, keys('groq', 'openai', 'anthropic'))).toBe('groq-fast');
    expect(chooseAnswerModel('fastest', true, keys('groq', 'openai', 'anthropic'))).toBe('openai-fast');
  });

  it('never routes a screenshot to a text-only model', () => {
    for (const pref of ['fastest', 'balanced', 'best'] as const) {
      const key = chooseAnswerModel(pref, true, keys('groq', 'openai', 'anthropic'));
      expect(CHAT_MODELS[key].acceptsImages, `${pref} sent a frame to a blind model`).toBe(true);
    }
  });

  it('best stays on Claude', () => {
    expect(chooseAnswerModel('best', false, keys('anthropic'))).toBe('claude-primary');
    expect(chooseAnswerModel('best', true, keys('anthropic'))).toBe('claude-primary');
  });

  it('falls back to Claude for a screenshot when no OpenAI key is present', () => {
    // "Fastest" wants OpenAI for vision, but with only a Claude key the
    // screenshot must still be answered rather than failing.
    const key = chooseAnswerModel('fastest', true, keys('groq', 'anthropic'));
    expect(CHAT_MODELS[key].acceptsImages).toBe(true);
    expect(CHAT_MODELS[key].provider).toBe('anthropic');
  });

  it('falls back for text when the preferred provider has no key', () => {
    // "Fastest" wants Groq for text; without a Groq key it drops to whatever
    // key exists rather than dead-ending.
    const key = chooseAnswerModel('fastest', false, keys('openai'));
    expect(CHAT_MODELS[key].provider).toBe('openai');
  });

  it('balanced uses OpenAI for both when the key is present', () => {
    expect(chooseAnswerModel('balanced', false, keys('openai', 'groq', 'anthropic'))).toBe('openai-fast');
    expect(chooseAnswerModel('balanced', true, keys('openai', 'groq', 'anthropic'))).toBe('openai-fast');
  });

  it('a Groq-only user still gets fast text and a Claude screenshot fallback', () => {
    // The realistic starting point: Groq + Anthropic keys, no OpenAI.
    expect(chooseAnswerModel('fastest', false, keys('groq', 'anthropic'))).toBe('groq-fast');
    const vision = chooseAnswerModel('fastest', true, keys('groq', 'anthropic'));
    expect(CHAT_MODELS[vision].acceptsImages).toBe(true);
  });
});
