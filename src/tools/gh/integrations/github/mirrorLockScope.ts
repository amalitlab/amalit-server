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
}

const scopes = new AsyncLocalStorage<MirrorLockScope>();

export function newMirrorLockScope(): MirrorLockScope {
  return { aborted: false, children: new Set() };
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

/** Track a child under the current scope until it has closed. */
export function registerLockScopeChild(child: ChildProcess): void {
  const scope = scopes.getStore();
  if (!scope) return;
  const entry = {
    child,
    closed: new Promise<void>((resolve) => {
      child.once('close', () => resolve());
      child.once('error', () => resolve());
    }),
  };
  scope.children.add(entry);
  void entry.closed.then(() => scope.children.delete(entry));
}

/** Abort the scope, SIGKILL every registered child and wait for each to close. */
export async function abortMirrorLockScope(scope: MirrorLockScope): Promise<void> {
  scope.aborted = true;
  const live = [...scope.children];
  for (const { child } of live) {
    try { child.kill('SIGKILL'); } catch { /* already gone */ }
  }
  await Promise.all(live.map((entry) => entry.closed));
}
