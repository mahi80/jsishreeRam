import { describe, expect, it } from 'vitest';
import { assessRelevance, scoreQuestion, stripLeadingPleasantry } from '@ic/core';

const fires = (t: string) => scoreQuestion(t).score >= 3;

describe('small talk is rejected', () => {
  // Every one of these previously scored ABOVE the firing threshold: a
  // question word, a question mark and a plausible length add up to 6.
  const junk = [
    'Hi, how are you?',
    'Hello, good morning!',
    'Hey there, how have you been?',
    "How's it going today?",
    'How was your weekend?',
    'Nice to meet you.',
    'Thanks for joining today.',
    'Good afternoon everyone.',
    "I'm doing well, thanks.",
    'Hope you are doing well.',
  ];

  for (const t of junk) {
    it(`rejects "${t}"`, () => {
      expect(assessRelevance(t).relevant).toBe(false);
      expect(fires(t), 'this would have burned a model call').toBe(false);
    });
  }
});

describe('audio/video logistics is rejected', () => {
  const logistics = [
    'Can you hear me?',
    'Can you see my screen?',
    'Are you able to hear me okay?',
    'Is my audio clear?',
    'Is the video okay?',
    'Let me share my screen.',
    "You're on mute.",
    'Just a second, please.',
    'Bear with me a moment.',
    "I can't hear you.",
  ];

  for (const t of logistics) {
    it(`rejects "${t}"`, () => {
      expect(assessRelevance(t).relevant).toBe(false);
      expect(fires(t)).toBe(false);
    });
  }
});

describe('session framing is rejected', () => {
  for (const t of [
    'Shall we get started?',
    "So let's begin.",
    'We have about 45 minutes today.',
    'Any questions before we start?',
    'Thanks so much for your time.',
    "We'll be in touch.",
    "I'm Sarah, I lead the platform team.",
    'I run the data engineering group.',
  ]) {
    it(`rejects "${t}"`, () => {
      expect(fires(t)).toBe(false);
    });
  }
});

describe('rhetorical checks are rejected', () => {
  for (const t of ['Does that make sense?', 'Did that make sense?', 'You know what I mean?']) {
    it(`rejects "${t}"`, () => {
      expect(assessRelevance(t).relevant).toBe(false);
      expect(fires(t)).toBe(false);
    });
  }
  it('still fires a real question that merely contains "make sense"', () => {
    expect(fires('Does this approach make sense for very large inputs?')).toBe(true);
  });
  it('still fires genuine "would/does it make sense to X" design questions', () => {
    expect(fires('Would it make sense to shard by tenant?')).toBe(true);
    expect(fires('Does it make sense to cache the embeddings?')).toBe(true);
  });
  it('still fires a question that merely contains "you know what I mean"', () => {
    expect(fires('Do you know what I mean by idempotent here?')).toBe(true);
  });
});

describe('real questions still fire', () => {
  // The cost asymmetry matters: an unnecessary answer is a small waste, a
  // MISSED question is the product failing at the only moment it is needed.
  const real = [
    'How would you evaluate a RAG system?',
    'Walk me through your RAG architecture.',
    'Tell me about a time a project failed.',
    'Why did you choose FAISS over a managed vector database?',
    'What would you do if retrieval quality dropped in production?',
    'Explain how LangGraph checkpointing works.',
    'How do you handle PII in that pipeline?',
    'Design a RAG platform for ten million documents.',
    'What is the difference between a conditional edge and a normal edge?',
    'Can you describe your experience with multi-agent systems?',
  ];

  for (const t of real) {
    it(`fires on "${t}"`, () => {
      expect(assessRelevance(t).relevant).toBe(true);
      expect(fires(t), 'a real question was dropped').toBe(true);
    });
  }
});

describe('a greeting wrapped around a real question still fires', () => {
  // The dangerous failure mode of a pattern filter: swallowing the question
  // riding behind the pleasantry.
  const wrapped = [
    'Hi Mahendra, tell me about your RAG work.',
    'Good morning! So how would you scale this to ten million documents?',
    'Hey, walk me through the architecture.',
    "Okay so why did you pick that vector store?",
    'Right, what happens when the checkpointer fails?',
  ];

  for (const t of wrapped) {
    it(`fires on "${t}"`, () => {
      expect(fires(t), 'the greeting swallowed a real question').toBe(true);
    });
  }

  it('strips the greeting from the question shown on the phone', () => {
    const d = scoreQuestion('Hi Mahendra, tell me about your RAG work.');
    expect(d.question).toBe('tell me about your RAG work.');
  });

  it('leaves a bare greeting alone rather than emptying it', () => {
    expect(stripLeadingPleasantry('Hi there')).not.toBe('');
  });
});

describe('rejection is explained, not silent', () => {
  it('names why it was dropped so the log is diagnosable', () => {
    const d = scoreQuestion('Can you see my screen?');
    expect(d.rejectedAs).toBe('logistics');
    expect(d.reasons[0]).toContain('logistics');
  });

  it('classifies a greeting separately from an AV check', () => {
    expect(scoreQuestion('Good morning!').rejectedAs).toBe('greeting');
    expect(scoreQuestion('Can you hear me?').rejectedAs).toBe('logistics');
    expect(scoreQuestion('Shall we get started?').rejectedAs).toBe('meta');
  });
});
