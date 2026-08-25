import { spawn, execFile } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verdictFromRun, type RunLang } from '@ic/core';

/**
 * Runs a model-generated program to VERIFY it passes its own embedded tests,
 * before the answer is trusted. The program is a complete self-contained script
 * (see buildCodingSystemPrompt) that exits 0 on success and non-zero on a failed
 * assertion, so "passed" is simply a clean exit.
 *
 * SAFETY: this executes code the app did not write. It is NOT a true sandbox on
 * Windows. The mitigations here shrink the blast radius but do not eliminate it:
 *   - a throwaway temp cwd, removed afterwards
 *   - a hard timeout that kills the whole process tree
 *   - output byte caps (an infinite print loop can't exhaust memory)
 *   - a minimal environment built from an allow-list, so NO provider API keys
 *     (ANTHROPIC/GROQ/OPENAI/GEMINI) are ever visible to the executed code
 *   - abortable when a newer turn supersedes this one
 * It still runs with the user's privileges and could reach the network/filesystem
 * within the timeout. Execution is gated behind a user setting.
 */

export interface RunOptions {
  timeoutMs?: number;
  maxOutputBytes?: number;
  signal?: AbortSignal;
}

export interface RunResult {
  /** False when no runtime was available or the run was aborted before finishing. */
  ok: boolean;
  passed: boolean;
  timedOut: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  /** The resolved interpreter label, for logs. */
  ranWith: string;
}

interface Runtime {
  cmd: string;
  baseArgs: string[];
  extraEnv?: Record<string, string>;
  label: string;
}

const runtimeCache = new Map<RunLang, Runtime | null>();

/**
 * An env built from an allow-list, so executed code never sees provider keys.
 * The list must still include the standard Windows machine paths: the `py`
 * launcher (Python Install Manager) needs LOCALAPPDATA/APPDATA to find the
 * existing interpreter - without them it "sees" no install and tries to
 * DOWNLOAD one mid-verification, which is how this list was learned.
 */
function minimalEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  const keep = [
    'SystemRoot',
    'windir',
    'SystemDrive',
    'COMSPEC',
    'TEMP',
    'TMP',
    'PATH',
    'Path',
    'PATHEXT',
    'HOME',
    'USERPROFILE',
    'LOCALAPPDATA',
    'APPDATA',
    'ProgramData',
    'ProgramFiles',
    'ProgramFiles(x86)',
    'NUMBER_OF_PROCESSORS',
    'LANG',
  ];
  const env: NodeJS.ProcessEnv = {};
  for (const k of keep) if (process.env[k] !== undefined) env[k] = process.env[k];
  return { ...env, ...(extra ?? {}) };
}

/**
 * Probe an interpreter. Runs in the OS temp dir, never the app's cwd: a probe
 * is not necessarily side-effect-free. The `py` launcher, when it cannot find
 * an interpreter, downloads one - RELATIVE TO THE WORKING DIRECTORY - and a
 * bare `--version` dropped 168 MB into the repo root before this was pinned.
 */
function probe(cmd: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(
      cmd,
      [...args, '--version'],
      { timeout: 4_000, windowsHide: true, env: minimalEnv(), cwd: tmpdir() },
      (err) => resolve(!err),
    );
  });
}

/** Find (and cache) a runtime for a language, or null if none is installed. */
export async function resolveRuntime(lang: RunLang): Promise<Runtime | null> {
  const cached = runtimeCache.get(lang);
  if (cached !== undefined) return cached;

  let rt: Runtime | null = null;
  if (lang === 'node') {
    // The host IS Electron; run its binary as plain Node - zero external install.
    rt = { cmd: process.execPath, baseArgs: [], extraEnv: { ELECTRON_RUN_AS_NODE: '1' }, label: 'node (electron)' };
  } else {
    const candidates: [string, string[]][] = [
      ['py', ['-3']],
      ['python', []],
      ['python3', []],
    ];
    for (const [cmd, args] of candidates) {
      if (await probe(cmd, args)) {
        rt = { cmd, baseArgs: args, label: `${cmd} ${args.join(' ')}`.trim() };
        break;
      }
    }
  }
  runtimeCache.set(lang, rt);
  return rt;
}

/** Reset the runtime probe cache (tests). */
export function resetRuntimeCache(): void {
  runtimeCache.clear();
}

export async function runCode(lang: RunLang, source: string, opts: RunOptions = {}): Promise<RunResult> {
  const none: RunResult = {
    ok: false,
    passed: false,
    timedOut: false,
    exitCode: null,
    stdout: '',
    stderr: '',
    ranWith: '',
  };
  if (opts.signal?.aborted) return none;

  const rt = await resolveRuntime(lang);
  if (!rt) return none;

  const timeoutMs = opts.timeoutMs ?? 5_000;
  const maxOut = opts.maxOutputBytes ?? 64 * 1024;
  const dir = await mkdtemp(join(tmpdir(), 'ic-exec-'));
  const isEsm = /^\s*import\s|\bexport\s/m.test(source);
  const file = lang === 'python' ? 'solution.py' : isEsm ? 'solution.mjs' : 'solution.cjs';
  const scriptPath = join(dir, file);

  try {
    await writeFile(scriptPath, source, 'utf8');

    const child = spawn(rt.cmd, [...rt.baseArgs, scriptPath], {
      cwd: dir,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: minimalEnv(rt.extraEnv),
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const killTree = (): void => {
      if (process.platform === 'win32' && child.pid) {
        execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
      } else {
        try {
          child.kill('SIGKILL');
        } catch {
          /* already gone */
        }
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
    }, timeoutMs);
    const onAbort = (): void => killTree();
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', (d: Buffer) => {
      if (stdout.length < maxOut) stdout += d.toString('utf8');
      else killTree();
    });
    child.stderr?.on('data', (d: Buffer) => {
      if (stderr.length < maxOut) stderr += d.toString('utf8');
      else killTree();
    });

    // A child that never started is NOT a failing test. Without this flag the
    // 'error' path resolved exitCode null while ok stayed true, so a blocked
    // spawn - antivirus, a missing interpreter, a locked file - was reported to
    // the candidate as a red "tests failed" badge over perfectly good code, and
    // burned two Opus repair calls trying to fix something that never ran.
    let spawnFailed = false;
    const exitCode = await new Promise<number | null>((resolve) => {
      child.on('error', () => {
        spawnFailed = true;
        resolve(null);
      });
      child.on('close', (code) => resolve(code));
    });

    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onAbort);

    const aborted = opts.signal?.aborted ?? false;
    return {
      ok: !aborted && !spawnFailed,
      passed: !aborted && !spawnFailed && verdictFromRun({ exitCode, timedOut, stdout }),
      timedOut,
      exitCode,
      stdout: stdout.slice(0, maxOut),
      stderr: stderr.slice(0, maxOut),
      ranWith: rt.label,
    };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
