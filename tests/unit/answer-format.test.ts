import { describe, it, expect } from 'vitest';
import {
  selectPrompt,
  buildUserMessage,
  shouldInjectPriorAnswer,
  buildSystemPrompt,
  buildCodingSystemPrompt,
  maxTokensForKind,
  detectRunLang,
  verdictFromRun,
  missingModuleFrom,
  effortForKind,
  maxTokensFor,
  CHAT_MODELS,
  type ChatModelKey,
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
  it('coding prompt demands complexity + a self-contained program', () => {
    const p = selectPrompt('coding', false);
    expect(p).toMatch(/time and space/i);
    expect(p).toMatch(/self-contained/i);
  });
  it('factual prompt prefers a short answer', () => {
    const p = selectPrompt('factual', false);
    expect(p).toMatch(/short correct answer/i);
  });
  it('every bullet must carry a concrete example', () => {
    expect(buildSystemPrompt()).toMatch(/concrete\s+example/i);
    expect(selectPrompt('factual', false)).toMatch(/concrete\s+example/i);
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
  it('frames a voice ask as the speaker’s own transcribed question', () => {
    const m = buildUserMessage({ context: 'CTX', question: 'whats the time complexity', withImage: false, voiceAsk: true });
    expect(m).toMatch(/asked you this out loud/i);
    expect(m).toContain('whats the time complexity');
    expect(m).not.toContain('Answer this:');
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

describe('coding prompt is a runnable, verifiable contract', () => {
  const p = buildCodingSystemPrompt();
  it('requires a self-contained program that signals pass/fail by exit code', () => {
    expect(p).toMatch(/self-contained/i);
    expect(p).toContain('ALL TESTS PASSED');
    expect(p).toMatch(/exit non-zero/i);
  });
  it('forbids stdin/network/filesystem/third-party', () => {
    expect(p).toMatch(/never read stdin/i);
  });
  it('requires a one-line comment on every function', () => {
    expect(p).toMatch(/every function a one-line comment/i);
  });
});

describe('detectRunLang', () => {
  it('maps python/js tags to a runtime', () => {
    for (const t of ['python', 'py', 'py3', 'PYTHON']) expect(detectRunLang(t)).toBe('python');
    for (const t of ['js', 'javascript', 'node', 'mjs']) expect(detectRunLang(t)).toBe('node');
  });
  it('returns null for languages we cannot run here', () => {
    for (const t of ['ts', 'typescript', 'java', 'cpp', 'go', '']) expect(detectRunLang(t)).toBeNull();
  });
});

describe('verdictFromRun', () => {
  const OK = 'ALL TESTS PASSED';

  it('passes only on a clean exit 0 that did not time out and printed the sentinel', () => {
    expect(verdictFromRun({ exitCode: 0, timedOut: false, stdout: OK })).toBe(true);
    expect(verdictFromRun({ exitCode: 1, timedOut: false, stdout: OK })).toBe(false);
    expect(verdictFromRun({ exitCode: 0, timedOut: true, stdout: OK })).toBe(false);
    expect(verdictFromRun({ exitCode: null, timedOut: false, stdout: OK })).toBe(false);
  });

  it('accepts the sentinel among other output, in any case', () => {
    expect(verdictFromRun({ exitCode: 0, timedOut: false, stdout: `case 1 ok\n${OK}\n` })).toBe(true);
    expect(verdictFromRun({ exitCode: 0, timedOut: false, stdout: 'All tests passed!' })).toBe(true);
  });

  /**
   * The reason the sentinel is checked at all: these three shapes all exit 0
   * having proved nothing, and exit code alone reported them as verified.
   */
  it('REJECTS an exit-0 run that never actually proved its tests passed', () => {
    // A harness that swallows its own assertion failure.
    expect(verdictFromRun({ exitCode: 0, timedOut: false, stdout: 'FAILED: 8 !== 3\n' })).toBe(false);
    // pytest-style test functions that are never called - no output at all.
    expect(verdictFromRun({ exitCode: 0, timedOut: false, stdout: '' })).toBe(false);
    // A promise chain whose rejection went to stderr without setting the code.
    expect(verdictFromRun({ exitCode: 0, timedOut: false, stdout: 'running…\n' })).toBe(false);
  });
});

describe('effortForKind', () => {
  it('spends the most reasoning on the answers that have to be RIGHT', () => {
    // Above the API default of 'high' - these are forced to Opus and verified
    // by running the code, so correctness outranks time-to-first-token.
    expect(effortForKind('coding')).toBe('xhigh');
    expect(effortForKind('system_design')).toBe('xhigh');
  });

  it('keeps spoken/short kinds at low effort to protect first-token latency', () => {
    for (const k of ['factual', 'behavioral', 'follow_up', 'general'] as const) {
      expect(effortForKind(k)).toBe('low');
    }
  });

  it("goes to 'max' on the hard kinds when the operator chose accuracy", () => {
    expect(effortForKind('coding', 'accurate')).toBe('max');
    expect(effortForKind('system_design', 'accurate')).toBe('max');
    // Even the short kinds get lifted off the floor under 'accurate'.
    expect(effortForKind('factual', 'accurate')).toBe('high');
  });

  it('is never below the hard-kind default for any other preference', () => {
    for (const p of ['fastest', 'balanced', 'best'] as const) {
      expect(effortForKind('coding', p)).toBe('xhigh');
    }
  });
});

describe('maxTokensForKind', () => {
  it('gives coding and system-design room for a complete answer', () => {
    expect(maxTokensForKind('coding')).toBeGreaterThanOrEqual(8192);
    expect(maxTokensForKind('system_design')).toBeGreaterThanOrEqual(8192);
  });

  /**
   * Coupled to effortForKind: adaptive thinking is drawn from the SAME budget,
   * so high-effort kinds need headroom or the reasoning eats the program and
   * the answer truncates mid-line.
   */
  it('gives the high-effort kinds far more room than the low-effort ones', () => {
    expect(maxTokensForKind('coding')).toBeGreaterThanOrEqual(32_768);
    expect(maxTokensForKind('coding')).toBeGreaterThan(maxTokensForKind('factual') * 4);
  });
});

describe('maxTokensFor (the value actually sent)', () => {
  /**
   * A model's output cap is not its context window. gpt-4o and gpt-4o-mini stop
   * at 16384, so sending the raised coding budget straight through would be a
   * 400 - no answer at all, mid-interview.
   */
  it('never exceeds any model’s own output ceiling, for any kind', () => {
    for (const key of Object.keys(CHAT_MODELS) as ChatModelKey[]) {
      for (const kind of ['coding', 'system_design', 'behavioral', 'factual', 'general'] as const) {
        expect(maxTokensFor(key, kind)).toBeLessThanOrEqual(CHAT_MODELS[key].maxOutputTokens);
        expect(maxTokensFor(key, kind)).toBeLessThanOrEqual(maxTokensForKind(kind));
        expect(maxTokensFor(key, kind)).toBeGreaterThan(0);
      }
    }
  });

  it('clamps a coding turn on gpt-4o-mini but not on Opus 5', () => {
    expect(maxTokensFor('openai-fast', 'coding')).toBe(16_384);
    expect(maxTokensFor('claude-primary', 'coding')).toBe(maxTokensForKind('coding'));
    expect(maxTokensFor('claude-accuracy', 'coding')).toBe(maxTokensForKind('coding'));
  });

  it('leaves the short kinds alone everywhere - they are already under every cap', () => {
    for (const key of Object.keys(CHAT_MODELS) as ChatModelKey[]) {
      expect(maxTokensFor(key, 'factual')).toBe(maxTokensForKind('factual'));
    }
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

describe('coding prompt steers to a language this machine can actually run', () => {
  /**
   * JavaScript is always runnable: the host is Electron, so its own binary runs
   * as Node with no install. Python is not - and most Windows machines do not
   * have it. Telling every customer to "prefer Python" meant the verify step
   * silently skipped for most of them, on the feature the product advertises.
   */
  it('offers Python only when Python is actually available', () => {
    const withPy = buildCodingSystemPrompt(undefined, { python: true });
    expect(withPy).toMatch(/prefer\s+Python or JavaScript/);
  });

  it('steers to JavaScript alone on a machine without Python', () => {
    const noPy = buildCodingSystemPrompt(undefined, { python: false });
    expect(noPy).toMatch(/prefer\s+JavaScript/);
    expect(noPy).not.toMatch(/prefer\s+Python/);
  });

  it('defaults to the safe choice when availability is unknown', () => {
    // No information means assume the worst, so the answer stays verifiable.
    expect(buildCodingSystemPrompt()).toMatch(/prefer\s+JavaScript/);
    expect(buildCodingSystemPrompt()).not.toMatch(/prefer\s+Python/);
  });

  it('still lets the interview dictate the language', () => {
    // A Python interview must get Python even if we cannot run it here.
    expect(buildCodingSystemPrompt(undefined, { python: false })).toMatch(
      /Use the language the problem requires/,
    );
  });
});

describe('missingModuleFrom', () => {
  /**
   * A program that could not import something never ran. Calling that a failing
   * test blames the code for a dependency the laptop lacks, and sends the
   * repair loop rewriting logic that was never the problem.
   */
  it('names the package from a Python import failure', () => {
    expect(missingModuleFrom("ModuleNotFoundError: No module named 'numpy'")).toBe('numpy');
    expect(missingModuleFrom("ImportError: No module named 'requests'")).toBe('requests');
    // Submodule failures should name the installable top-level package.
    expect(missingModuleFrom("ModuleNotFoundError: No module named 'langgraph.graph'")).toBe('langgraph');
  });

  it('names the package from a Node import failure, CJS and ESM', () => {
    expect(missingModuleFrom("Error: Cannot find module 'lodash'")).toBe('lodash');
    expect(missingModuleFrom("Cannot find package 'express' imported from /tmp/x.mjs")).toBe('express');
  });

  it('returns null for a genuine test failure, so those still count as failures', () => {
    expect(missingModuleFrom('AssertionError: 8 !== 3')).toBeNull();
    expect(missingModuleFrom('Traceback: assert add(1,1) == 3')).toBeNull();
    expect(missingModuleFrom('')).toBeNull();
  });
});
