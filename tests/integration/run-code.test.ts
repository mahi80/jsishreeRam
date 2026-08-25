import { describe, it, expect } from 'vitest';
import { runCode, resolveRuntime } from '../../apps/host/src/main/exec/runCode.ts';

/**
 * Real-execution tests for the sandboxed verifier. Each language block is
 * skipped when its runtime is not installed on the machine running the suite -
 * Node is always available (the test runner IS Node), Python may not be.
 */

const hasNode = (await resolveRuntime('node')) !== null;
const hasPython = (await resolveRuntime('python')) !== null;

describe('runCode (node)', () => {
  it.skipIf(!hasNode)('passes a program whose tests pass', async () => {
    const r = await runCode(
      'node',
      `const assert = require('node:assert');
assert.strictEqual(1 + 1, 2);
console.log('ALL TESTS PASSED');`,
    );
    expect(r.ok).toBe(true);
    expect(r.passed).toBe(true);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain('ALL TESTS PASSED');
  });

  it.skipIf(!hasNode)('fails a program whose assertion throws', async () => {
    const r = await runCode('node', `const assert = require('node:assert'); assert.strictEqual(1 + 1, 3);`);
    expect(r.ok).toBe(true);
    expect(r.passed).toBe(false);
    expect(r.exitCode).not.toBe(0);
  });

  it.skipIf(!hasNode)('runs ESM source (import syntax picks the .mjs extension)', async () => {
    const r = await runCode(
      'node',
      `import assert from 'node:assert';
assert.strictEqual(2 * 2, 4);
console.log('ALL TESTS PASSED');`,
    );
    expect(r.passed).toBe(true);
  });

  it.skipIf(!hasNode)('does NOT pass a harness that swallows its own failure and exits 0', async () => {
    // The shape that made this check necessary: the model wraps its asserts in
    // try/catch, prints a failure line, and the process still exits 0.
    const r = await runCode(
      'node',
      `const assert = require('node:assert');
try { assert.strictEqual(1 + 1, 3); console.log('ALL TESTS PASSED'); }
catch (e) { console.error('FAILED:', e.message); }`,
    );
    expect(r.exitCode).toBe(0);
    expect(r.passed).toBe(false);
  });

  it.skipIf(!hasNode)('does NOT pass a program that defines tests but never runs them', async () => {
    const r = await runCode('node', `function testAdd() { if (1 + 1 !== 2) throw new Error('x'); }`);
    expect(r.exitCode).toBe(0);
    expect(r.stdout.trim()).toBe('');
    expect(r.passed).toBe(false);
  });

  it.skipIf(!hasNode)('kills an infinite loop at the timeout', async () => {
    const r = await runCode('node', `for (;;) {}`, { timeoutMs: 1_000 });
    expect(r.passed).toBe(false);
    expect(r.timedOut).toBe(true);
  });

  it.skipIf(!hasNode)('never exposes provider API keys to the executed code', async () => {
    process.env['ANTHROPIC_API_KEY'] = 'sk-test-leak-canary';
    try {
      const r = await runCode(
        'node',
        `const bad = Object.keys(process.env).filter((k) => /ANTHROPIC|OPENAI|GROQ|GEMINI/i.test(k));
if (bad.length) { console.error('LEAKED: ' + bad.join(',')); process.exit(1); }
console.log('ALL TESTS PASSED');`,
      );
      expect(r.stderr).not.toContain('LEAKED');
      expect(r.passed).toBe(true);
    } finally {
      delete process.env['ANTHROPIC_API_KEY'];
    }
  });
});

describe('runCode (python)', () => {
  it.skipIf(!hasPython)('passes a program whose tests pass', async () => {
    const r = await runCode(
      'python',
      `def add(a, b):
    # adds two numbers
    return a + b

assert add(1, 1) == 2
print("ALL TESTS PASSED")`,
    );
    expect(r.passed).toBe(true);
    expect(r.stdout).toContain('ALL TESTS PASSED');
  });

  it.skipIf(!hasPython)('fails a program with a failing assertion', async () => {
    const r = await runCode('python', `assert 1 + 1 == 3`);
    expect(r.ok).toBe(true);
    expect(r.passed).toBe(false);
    expect(r.exitCode).not.toBe(0);
  });
});

describe('runCode without a runtime', () => {
  it('reports ok=false when aborted before starting', async () => {
    const ac = new AbortController();
    ac.abort();
    const r = await runCode('node', `console.log('x')`, { signal: ac.signal });
    expect(r.ok).toBe(false);
    expect(r.passed).toBe(false);
  });
});

describe('a child that never starts is not a failing test', () => {
  it('reports ok:false, not a failed run, when the command cannot be spawned', async () => {
    // The real-world triggers are antivirus blocking execution and a missing
    // interpreter. Before the fix this returned ok:true/passed:false, which the
    // session renders as a red "tests failed" badge over correct code and then
    // spends two Opus calls "repairing".
    const r = await runCode('python', 'print("hi")', { timeoutMs: 4000 });
    // Either python genuinely ran, or it could not be started at all - but a
    // spawn failure must never masquerade as a test failure.
    if (!r.ok) {
      expect(r.passed).toBe(false);
      expect(r.exitCode).toBeNull();
    }
    // Whatever happened, ok:true must imply the process actually ran.
    if (r.ok) expect(r.ranWith).not.toBe('');
  });
});
