/**
 * #8760, #8761, #8762: how a held git child is stopped, and what its output limit counts.
 *
 * A stand-in `git` on PATH (a Node script) plays git and the helpers it starts; a lock scope is opened directly, so no
 * database is needed. A helper that inherits git's stdout and stderr holds git's pipes: while it lives the child's
 * 'close' never comes, so a stop that reaches git alone keeps the caller waiting for the helper.
 *
 * - #8760: every stop path under a hold (the streaming deadline, the buffered output limit, a failed output consumer)
 *   stops git's whole process group, as the buffered deadline already did.
 * - #8761: the held output limit counts bytes per stream, as execFile's `maxBuffer` does.
 * - #8762 (a): only a child started detached is signalled as a group. (b): a git that has already been reaped is not
 *   signalled at all, so a reused pid is never signalled as a group.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execGit, GitCommandError, type ExecGitOptions } from './execGit.js';
import { abortMirrorLockScope, newMirrorLockScope, registerLockScopeChild, runInMirrorLockScope } from './mirrorLockScope.js';

let root = '';
let strays: number[] = [];
const HELPER_SECONDS = 8;
/** Well under the helper's sleep: a caller that waited for the helper took HELPER_SECONDS. */
const SETTLES_WITHIN_MS = 4_000;

const helperPidFile = () => join(root, 'helper.pid');
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
const helperPid = (): number => Number(readFileSync(helperPidFile(), 'utf8'));

/** Write the stand-in git (found first on PATH; the rest of PATH stays, for its helper): `body` runs after the helper (if any) has started and recorded its pid. */
function fakeGit(body: string, opts: { helper?: boolean } = {}): void {
  const helper = opts.helper === false ? '' :
    `const helper = require('node:child_process').spawn('sleep', ['${HELPER_SECONDS}'], { stdio: ['ignore', 'inherit', 'inherit'] });\n` +
    `require('node:fs').writeFileSync(${JSON.stringify(helperPidFile())}, String(helper.pid));\n`;
  writeFileSync(join(root, 'bin', 'git'), `#!${process.execPath}\n${helper}${body}\n`, { mode: 0o700 });
}
const options = (over: Partial<ExecGitOptions> = {}): ExecGitOptions => ({ cwd: root, env: { ...process.env, PATH: `${join(root, 'bin')}:${process.env.PATH ?? ''}` }, ...over });
const held = <T,>(work: () => Promise<T>): Promise<T> => runInMirrorLockScope(newMirrorLockScope(), work);

const groupSignals = (spy: { mock: { calls: unknown[][] } }, pid: number) => spy.mock.calls.filter(([target]) => target === -pid);

/** Run, and report how long the call took to settle and how it settled. */
async function timed(work: () => Promise<unknown>): Promise<{ ms: number; outcome: unknown }> {
  const started = Date.now();
  const outcome = await work().then((value) => ({ value }), (error: unknown) => ({ error }));
  return { ms: Date.now() - started, outcome };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'groupkill8760-'));
  mkdirSync(join(root, 'bin'));
  strays = [];
});
afterEach(() => {
  vi.restoreAllMocks();
  if (existsSync(helperPidFile())) strays.push(helperPid());
  for (const pid of strays) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
  rmSync(root, { recursive: true, force: true });
});

describe('#8760 every stop path under a hold stops the group git leads', () => {
  it('the streaming deadline stops a helper that holds git\'s pipes, and the call settles without waiting for it', async () => {
    fakeGit('setInterval(() => {}, 1000);');
    const { ms, outcome } = await timed(() => held(() => execGit(['hold-8760'], options({ timeout: 500, onStdout: () => {} }))));
    expect(outcome).toMatchObject({ error: expect.any(GitCommandError) });
    expect(ms, 'the streaming deadline signalled git alone: the call waited for the helper holding its pipes').toBeLessThan(SETTLES_WITHIN_MS);
    await vi.waitFor(() => expect(alive(helperPid())).toBe(false), { timeout: 2_000 });
  }, 20_000);

  it('the buffered output limit stops a helper that holds git\'s pipes, and the call settles without waiting for it', async () => {
    fakeGit(`process.stdout.write(Buffer.alloc(1100 * 1024, 'x')); setInterval(() => {}, 1000);`);
    const { ms, outcome } = await timed(() => held(() => execGit(['flood-8760'], options())));
    expect(outcome).toMatchObject({ error: expect.any(GitCommandError) });
    expect(ms, 'the output-limit kill signalled git alone: the call waited for the helper holding its pipes').toBeLessThan(SETTLES_WITHIN_MS);
    await vi.waitFor(() => expect(alive(helperPid())).toBe(false), { timeout: 2_000 });
  }, 20_000);

  it('a failed output consumer stops a helper that holds git\'s pipes, and the call settles without waiting for it', async () => {
    fakeGit(`process.stdout.write('first'); setInterval(() => {}, 1000);`);
    const { ms, outcome } = await timed(() => held(() => execGit(['consumer-8760'], options({ onStdout: () => { throw new Error('consumer'); } }))));
    expect(outcome).toMatchObject({ error: expect.any(GitCommandError) });
    expect(ms, 'the consumer-failure kill signalled git alone: the call waited for the helper holding its pipes').toBeLessThan(SETTLES_WITHIN_MS);
    await vi.waitFor(() => expect(alive(helperPid())).toBe(false), { timeout: 2_000 });
  }, 20_000);

  it('the buffered deadline still stops the group (control: it did before #8760)', async () => {
    fakeGit('setInterval(() => {}, 1000);');
    const { ms, outcome } = await timed(() => held(() => execGit(['hold-8760'], options({ timeout: 500 }))));
    expect(outcome).toMatchObject({ error: expect.objectContaining({ signal: 'SIGKILL' }) });
    expect(ms).toBeLessThan(SETTLES_WITHIN_MS);
    await vi.waitFor(() => expect(alive(helperPid())).toBe(false), { timeout: 2_000 });
  }, 20_000);
});

describe('#8761 the held output limit counts bytes per stream, as execFile\'s maxBuffer does', () => {
  // 349525 three-byte euro signs are 1048575 bytes: one ASCII byte more is exactly 1 MiB, two more is one byte over.
  const euros = (tail: string) => `process.stdout.write(Buffer.from('€'.repeat(349525) + ${JSON.stringify(tail)}, 'utf8'));`;

  it('admits non-ASCII output of exactly 1 MiB', async () => {
    fakeGit(euros('x'), { helper: false });
    const { stdout } = await held(() => execGit(['euros-8761'], options()));
    expect(Buffer.byteLength(stdout, 'utf8')).toBe(1024 * 1024);
  });

  it('refuses non-ASCII output one byte over 1 MiB (it is far under 1 Mi UTF-16 units)', async () => {
    fakeGit(euros('xx'), { helper: false });
    await expect(held(() => execGit(['euros-8761'], options())), 'the limit counted UTF-16 units, not bytes')
      .rejects.toBeInstanceOf(GitCommandError);
  });

  it('counts each stream on its own, as execFile does', async () => {
    fakeGit(`process.stdout.write(Buffer.alloc(700 * 1024, 'o')); process.stderr.write(Buffer.alloc(700 * 1024, 'e'));`, { helper: false });
    const { stdout, stderr } = await held(() => execGit(['both-8761'], options()));
    expect(stdout.length).toBe(700 * 1024);
    expect(stderr.length).toBe(700 * 1024);
  });

  it('refuses stderr alone one byte over 1 MiB', async () => {
    fakeGit(`process.stderr.write(Buffer.from('€'.repeat(349525) + 'xx', 'utf8'));`, { helper: false });
    await expect(held(() => execGit(['stderr-8761'], options()))).rejects.toBeInstanceOf(GitCommandError);
  });
});

describe('#8762 which children are signalled as a group', () => {
  it('(a) a child not started detached is never signalled as a group, and is still stopped', async () => {
    const kill = vi.spyOn(process, 'kill');
    const scope = newMirrorLockScope();
    let child!: ChildProcess;
    runInMirrorLockScope(scope, () => {
      child = spawn('sleep', ['30'], { stdio: 'ignore' });
      strays.push(child.pid!);
      registerLockScopeChild(child);
    });
    await abortMirrorLockScope(scope);
    expect(groupSignals(kill, child.pid!), 'a child that shares the server\'s group was tagged a group leader').toEqual([]);
    expect(child.signalCode).toBe('SIGKILL');
  });

  it('(a) a child started detached under a hold is signalled as a group', async () => {
    fakeGit('setInterval(() => {}, 1000);', { helper: false });
    const kill = vi.spyOn(process, 'kill');
    let pid = 0;
    await held(() => execGit(['hold-8762'], options({ timeout: 300, onSpawn: (p) => { pid = p; } }))).catch(() => {});
    expect(pid).toBeGreaterThan(0);
    expect(groupSignals(kill, pid).length).toBeGreaterThan(0);
  });

  it('(b) a git already reaped when the deadline passes is not signalled; the call still settles at the deadline', async () => {
    // git exits at once; its helper keeps git's pipes open past the deadline.
    fakeGit('process.exit(0);');
    const kill = vi.spyOn(process, 'kill');
    let pid = 0;
    const { ms, outcome } = await timed(() => held(() => execGit(['exit-8762'], options({ timeout: 600, onSpawn: (p) => { pid = p; } }))));
    expect(pid).toBeGreaterThan(0);
    expect(groupSignals(kill, pid), 'the deadline signalled the group of a git that had already been reaped').toEqual([]);
    expect(kill.mock.calls.filter(([target]) => target === pid)).toEqual([]);
    expect(ms, 'the call waited for the helper after the deadline').toBeLessThan(SETTLES_WITHIN_MS);
    expect(outcome).toMatchObject({ error: expect.objectContaining({ providerCode: 'ETIMEDOUT' }) });
    // The accepted cost of the rule, pinned in this direction too: the helper that outlived the reaped git is not stopped.
    expect(alive(helperPid()), 'a helper of a reaped git was signalled').toBe(true);
  }, 20_000);

  it('(b) the same holds on the streaming path', async () => {
    fakeGit('process.exit(0);');
    const kill = vi.spyOn(process, 'kill');
    let pid = 0;
    const { ms, outcome } = await timed(() => held(() => execGit(['exit-8762'], options({ timeout: 600, onStdout: () => {}, onSpawn: (p) => { pid = p; } }))));
    expect(pid).toBeGreaterThan(0);
    expect(groupSignals(kill, pid)).toEqual([]);
    expect(ms).toBeLessThan(SETTLES_WITHIN_MS);
    expect(outcome).toMatchObject({ error: expect.objectContaining({ providerCode: 'ETIMEDOUT' }) });
    expect(alive(helperPid()), 'a helper of a reaped git was signalled').toBe(true);
  }, 20_000);
});

describe('#8762 the server-exit handler signals only groups whose leader has not been reaped', () => {
  // The handler is installed on process 'exit' the first time a detached leader is tracked. A fresh module instance makes
  // that happen here, so the handler can be found as the one listener it added and called directly.
  // #9024: the cleanup must survive a failure of the setup itself. `freshExitHandler` installs the handler and can fail its own
  // assertion before the test body runs, so the listeners it added are removed here, whatever failed: every exit listener not
  // in the pre-test set goes, in `afterEach`, never in a `finally` the failing setup would not reach.
  let exitListenersBefore = new Set<(...args: unknown[]) => void>();
  beforeEach(() => {
    exitListenersBefore = new Set(process.listeners('exit') as Array<(...args: unknown[]) => void>);
  });
  afterEach(() => {
    for (const listener of process.listeners('exit')) {
      if (!exitListenersBefore.has(listener as (...args: unknown[]) => void)) process.removeListener('exit', listener);
    }
  });

  async function freshExitHandler(): Promise<{ execGitFresh: typeof execGit; handler: () => void }> {
    vi.resetModules();
    const before = new Set(process.listeners('exit'));
    const { execGit: execGitFresh } = await import('./execGit.js');
    const scope = await import('./mirrorLockScope.js');
    fakeGit('process.exit(0);', { helper: false });
    await scope.runInMirrorLockScope(scope.newMirrorLockScope(), () => execGitFresh(['once-8762'], options()));
    const added = process.listeners('exit').filter((l) => !before.has(l));
    expect(added, 'tracking a detached leader installs one exit handler').toHaveLength(1);
    return { execGitFresh, handler: added[0] as () => void };
  }

  it('stops the group of a held git still running, and not the group of one that has exited', async () => {
    const { execGitFresh, handler } = await freshExitHandler();
    const scope = await import('./mirrorLockScope.js');
    let exited = 0;
    await scope.runInMirrorLockScope(scope.newMirrorLockScope(), () => execGitFresh(['done-8762'], options({ onSpawn: (p) => { exited = p; } })));
    fakeGit('setInterval(() => {}, 1000);', { helper: false });
    let running = 0;
    const pending = scope.runInMirrorLockScope(scope.newMirrorLockScope(), () => execGitFresh(['run-8762'], options({ onSpawn: (p) => { running = p; } })))
      .catch((error: unknown) => error);
    await vi.waitFor(() => expect(running).toBeGreaterThan(0));
    strays.push(running);
    const kill = vi.spyOn(process, 'kill');
    handler();
    expect(groupSignals(kill, exited), 'the exit handler signalled the group number of a git already reaped').toEqual([]);
    expect(groupSignals(kill, running), 'the exit handler left a running held git').toEqual([[-running, 'SIGKILL']]);
    expect(await pending).toMatchObject({ signal: 'SIGKILL' });
  }, 20_000);
});
