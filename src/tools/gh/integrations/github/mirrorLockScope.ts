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
  children: Set<{ child: ChildProcess; closed: Promise<void> }>;
  /** Children started as their own process-group leader. */
  groupLeaders: WeakSet<ChildProcess>;
}

const scopes = new AsyncLocalStorage<MirrorLockScope>();

export function newMirrorLockScope(): MirrorLockScope {
  return { aborted: false, children: new Set(), groupLeaders: new WeakSet() };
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

/** Track a child under the current scope until it has closed. */
export function registerLockScopeChild(child: ChildProcess): void {
  const scope = scopes.getStore();
  if (!scope) return;
  if (leadsOwnGroup()) { scope.groupLeaders.add(child); trackGroup(child); }
  const entry = {
    child,
    closed: new Promise<void>((resolve) => {
      // The fence needs the git child itself gone and reaped. 'close' also waits for every stdio pipe, which a helper
      // process git started (a remote helper) can hold open after git is killed; 'exit' does not.
      child.once('exit', () => resolve());
      child.once('error', () => resolve());
    }),
  };
  scope.children.add(entry);
  void entry.closed.then(() => scope.children.delete(entry));
}

/** Abort the scope, SIGKILL every registered git child and wait for each to exit. Helpers git started are not signalled. */
export async function abortMirrorLockScope(scope: MirrorLockScope): Promise<void> {
  scope.aborted = true;
  const live = [...scope.children];
  for (const { child } of live) {
    // Under a lock scope git runs as its own process-group leader (execGit), so the signal reaches the helpers it started
    // (remote helpers, hooks) too; they would otherwise keep working in a checkout this hold no longer owns.
    const running = child.exitCode === null && child.signalCode === null;
    try {
      if (running && child.pid !== undefined && scope.groupLeaders.has(child)) process.kill(-child.pid, 'SIGKILL');
      else child.kill('SIGKILL');
    } catch { try { child.kill('SIGKILL'); } catch { /* already gone */ } }
  }
  await Promise.all(live.map((entry) => entry.closed));
}
