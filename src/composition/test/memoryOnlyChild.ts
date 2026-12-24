/**
 * hadron-server#6899 (pull request 4): starts the memory-only server's real entry point (`../memoryOnly/index.ts`) as a
 * child process, as the image runs it, on this test worker's database. A child, not an import: the entry point fills the
 * registers, and the test process has them filled already (`registerHooks.ts`).
 *
 * The child listens on a free port and writes it to a port file (#851); it is ready when `/ready` answers 200.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../..');
export const MEMORY_ONLY_ENTRY = 'src/composition/memoryOnly/index.ts';

/**
 * The child's budget. Its cost is the tsx cold start (compile and imports), about 10 s on a loaded host (#8197); the budget is
 * about five times that.
 */
export const CHILD_START_BUDGET_MS = 60_000;

export interface MemoryOnlyChild {
  readonly url: string;
  /** What the child has written so far, both streams. */
  output(): string;
  /** SIGTERM, then the exit. */
  stop(): Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

export interface ChildExit { code: number | null; signal: NodeJS.Signals | null; output: string }

function launch(env: Record<string, string>): { child: ChildProcess; output: () => string; exited: Promise<ChildExit>; portFile: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'memory-only-6899-'));
  const portFile = join(dir, 'port');
  const child = spawn(process.execPath, ['--import', 'tsx', MEMORY_ONLY_ENTRY], {
    cwd: REPO,
    // NODE_ENV development, not test: the jobs of `auth` and `core` start, as in a deployment.
    env: { ...process.env, NODE_ENV: 'development', PORT: '0', BASE_URL: 'http://127.0.0.1:4000', AMALIT_PORT_FILE: portFile, VITEST: '', VITEST_POOL_ID: '', VITEST_WORKER_ID: '', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let text = '';
  child.stdout!.on('data', (b) => { text += String(b); });
  child.stderr!.on('data', (b) => { text += String(b); });
  const exited = new Promise<ChildExit>((done) => child.once('exit', (code, signal) => done({ code, signal, output: text })));
  return { child, output: () => text, exited, portFile, dir };
}

/** Starts the entry point and waits until it is ready; throws with the child's output when it exits or runs out of time. */
export async function startMemoryOnlyChild(env: Record<string, string> = {}): Promise<MemoryOnlyChild> {
  const { child, output, exited, portFile, dir } = launch(env);
  let exit: ChildExit | null = null;
  void exited.then((e) => { exit = e; });
  const deadline = Date.now() + CHILD_START_BUDGET_MS;
  let url = '';
  try {
    while (Date.now() < deadline) {
      if (exit) throw new Error(`the memory-only server exited before it was ready (${JSON.stringify(exit)})`);
      if (!url) {
        try { const port = readFileSync(portFile, 'utf8').trim(); if (port) url = `http://127.0.0.1:${port}`; } catch { /* not written yet */ }
      }
      if (url) {
        const ready = await fetch(`${url}/ready`).then((r) => r.status, () => 0);
        if (ready === 200) break;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    if (!url || Date.now() >= deadline) throw new Error(`the memory-only server was not ready within ${CHILD_START_BUDGET_MS} ms; output: ${output().slice(-2000)}`);
  } catch (error) {
    child.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  return {
    url,
    output,
    async stop() {
      if (exit === null) child.kill('SIGTERM');
      const kill = setTimeout(() => child.kill('SIGKILL'), 30_000);
      const { code, signal } = await exited;
      clearTimeout(kill);
      rmSync(dir, { recursive: true, force: true });
      return { code, signal };
    },
  };
}

/** Runs the entry point until it exits by itself, for a start that must be refused; kills it if it is still up at the budget. */
export async function runMemoryOnlyChildToExit(env: Record<string, string> = {}): Promise<ChildExit & { timedOut: boolean }> {
  const { child, exited, dir } = launch(env);
  let timedOut = false;
  const kill = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, CHILD_START_BUDGET_MS);
  const result = await exited;
  clearTimeout(kill);
  rmSync(dir, { recursive: true, force: true });
  return { ...result, timedOut };
}
