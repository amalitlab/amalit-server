/**
 * Per-hold scope of the Git mirror checkout lock (#31).
 *
 * `withPostgresMirrorCheckoutLock` opens one scope for the whole hold. Every
 * git child `execGit` starts under it is registered here, so a lost lock
 * connection can kill the children and wait for them to close, and no new
 * child starts once the scope is aborted.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { ChildProcess } from 'node:child_process';

/** The lock session was lost while the guarded work was running. */
export class MirrorLockLostError extends Error {
  readonly code = 'MIRROR_LOCK_LOST';
  constructor() {
    super('MIRROR_LOCK_LOST');
    this.name = 'MirrorLockLostError';
  }
}

export interface MirrorLockScope {
  aborted: boolean;
}

/** What only this file reads: the children registered under a scope. */
interface ScopeChildren {
  children: Set<{ child: ChildProcess; closed: Promise<void> }>;
}
const registered = new WeakMap<MirrorLockScope, ScopeChildren>();

/**
 * #8762 (a): the children started detached, so each leads its own process group. Only these are signalled as a group:
 * a child that was not started detached shares the server's group, and its pid names no group at all.
 */
const groupLeaders = new WeakSet<ChildProcess>();

const scopes = new AsyncLocalStorage<MirrorLockScope>();

export function newMirrorLockScope(): MirrorLockScope {
  const scope: MirrorLockScope = { aborted: false };
  registered.set(scope, { children: new Set() });
  return scope;
}

export function runInMirrorLockScope<T>(scope: MirrorLockScope, work: () => T): T {
  return scopes.run(scope, work);
}

export function currentMirrorLockScope(): MirrorLockScope | undefined {
  return scopes.getStore();
}

/** Refuse to start work under a scope that lost its lock. */
export function assertMirrorLockHeld(): void {
  if (scopes.getStore()?.aborted) throw new MirrorLockLostError();
}

/** Whether a child started now is made its own process-group leader: only under a lock scope, so a server interrupted outside one is unchanged. */
export function leadsOwnGroup(): boolean { return scopes.getStore() !== undefined; }

/** Group leaders still running: git started in its own group no longer receives a signal sent to the server's group, so the server's exit stops them. */
const liveGroups = new Set<number>();
let exitHandlerInstalled = false;
function trackGroup(child: ChildProcess): void {
  if (child.pid === undefined) return;
  const pid = child.pid;
  liveGroups.add(pid);
  child.once('exit', () => liveGroups.delete(pid));
  if (exitHandlerInstalled) return;
  exitHandlerInstalled = true;
  process.on('exit', () => { for (const group of liveGroups) { try { process.kill(-group, 'SIGKILL'); } catch { /* already gone */ } } });
}

/**
 * Track a child under the current scope until it has closed. `leader` says the child was started detached (#8762 (a)):
 * only then is it tagged a group leader and stopped with the server's exit.
 */
export function registerLockScopeChild(child: ChildProcess, options: { leader?: boolean } = {}): void {
  const scope = scopes.getStore();
  const held = scope && registered.get(scope);
  if (!held) return;
  if (options.leader === true) { groupLeaders.add(child); trackGroup(child); }
  const entry = {
    child,
    closed: new Promise<void>((resolve) => {
      // The fence needs the git child itself gone and reaped. 'close' also waits for every stdio pipe, which a helper
      // process git started (a remote helper) can hold open after git is killed; 'exit' does not.
      child.once('exit', () => resolve());
      child.once('error', () => resolve());
    }),
  };
  held.children.add(entry);
  void entry.closed.then(() => held.children.delete(entry));
}

/**
 * Stop a git child with SIGKILL: the one way every stop path does it (the fence, a deadline, the output limit, a failed
 * output consumer).
 *
 * - #8760: a child that leads its own process group (started detached under a hold) is stopped with its whole group, so
 *   the helpers git started (remote helpers, hooks, an alias's shell) go too. They would otherwise keep working in a
 *   checkout this hold is about to give up, and a helper that holds git's pipes would keep the caller waiting for 'close'.
 * - #8762 (b): a child that has already been reaped is signalled neither as a group nor as a pid. Its pid names our group
 *   only while some member of it still lives, which nothing here can prove; once the group is empty the number may be
 *   handed to another process (the server starts many detached gits, so another hold's git could lead a group by that
 *   number). Our ends of its pipes are closed instead, so a helper that outlived git cannot keep the caller waiting.
 *   Between git's exit and the reap, the zombie still holds the pid, so the group signal is safe.
 */
export function stopGitChild(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) {
    child.stdout?.destroy();
    child.stderr?.destroy();
    return;
  }
  try {
    if (child.pid !== undefined && groupLeaders.has(child)) { process.kill(-child.pid, 'SIGKILL'); return; }
  } catch { /* the group is gone: fall through to the child itself */ }
  try { child.kill('SIGKILL'); } catch { /* already gone */ }
}

/** Abort the scope, stop every registered git child ({@link stopGitChild}) and wait for each to exit. */
export async function abortMirrorLockScope(scope: MirrorLockScope): Promise<void> {
  scope.aborted = true;
  const held = registered.get(scope);
  const live = held ? [...held.children] : [];
  for (const { child } of live) stopGitChild(child);
  await Promise.all(live.map((entry) => entry.closed));
}
