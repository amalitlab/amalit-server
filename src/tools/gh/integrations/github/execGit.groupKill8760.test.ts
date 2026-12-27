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
    const { stdout } = await held(() => execGit(['both-8761'], options()));
    expect(stdout.length).toBe(700 * 1024);
  });
});

describe('#8762 which children are signalled as a group', () => {
  const groupSignals = (spy: { mock: { calls: unknown[][] } }, pid: number) => spy.mock.calls.filter(([target]) => target === -pid);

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
    expect(groupSignals(kill, pid)).toHaveLength(1);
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
  }, 20_000);

  it('(b) the same holds on the streaming path', async () => {
    fakeGit('process.exit(0);');
    const kill = vi.spyOn(process, 'kill');
    let pid = 0;
    const { ms } = await timed(() => held(() => execGit(['exit-8762'], options({ timeout: 600, onStdout: () => {}, onSpawn: (p) => { pid = p; } }))));
    expect(groupSignals(kill, pid)).toEqual([]);
    expect(ms).toBeLessThan(SETTLES_WITHIN_MS);
  }, 20_000);
});
