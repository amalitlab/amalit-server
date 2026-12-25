/**
 * Serialize work on one Memory's Git checkout across server processes.
 *
 * A process-local queue cannot protect a checkout shared by two workers, and
 * Prisma's pooled connection cannot safely hold a session advisory lock: the
 * unlock might run on a different connection. Use one dedicated PostgreSQL
 * session for the whole Git operation. Closing it releases the lock even when
 * the process dies before the explicit unlock.
 */

import { createHash } from 'crypto';
import { Client } from 'pg';
import { countRawStatement } from '../../../../shared/lib/telemetry/rawStatement.js';
import { GRAPHS_PATH } from '../../../../shared/config.js';
import { withConfiguredCheckoutAnchor } from '../localFs/confinedCheckoutPath.js';
import { abortMirrorLockScope, MirrorLockLostError, newMirrorLockScope, runInMirrorLockScope } from './mirrorLockScope.js';

export { MirrorLockLostError } from './mirrorLockScope.js';

/**
 * R206: the memory is encrypted, or became so before this operation took its
 * row fence. Callers translate it into their typed refusal.
 */
export class EncryptedMemoryFenceError extends Error {
  constructor() {
    super('ENCRYPTED_GIT_SYNC_UNAVAILABLE');
    this.name = 'EncryptedMemoryFenceError';
  }
}

export function mirrorCheckoutLockKey(memoryId: string): string {
  return createHash('sha256')
    .update(`hadron:git-mirror:${memoryId}`)
    .digest()
    .readBigInt64BE()
    .toString();
}

// A burst of Node/Edge events for one Memory must not open one PostgreSQL
// session per waiting event. Only the head of each local queue reaches the
// database; PostgreSQL still serializes heads from different server processes.
const localTails = new Map<string, Promise<void>>();

export async function withMirrorCheckoutLock<T>(
  memoryId: string,
  work: () => Promise<T>,
  opts: { fenceEncryption?: boolean } = {},
): Promise<T> {
  const previous = localTails.get(memoryId) ?? Promise.resolve();
  let release!: () => void;
  const turn = new Promise<void>((resolve) => { release = resolve; });
  const tail = previous.then(() => turn);
  localTails.set(memoryId, tail);
  await previous;
  try {
    return await withPostgresMirrorCheckoutLock(memoryId, () => withConfiguredCheckoutAnchor(GRAPHS_PATH, work), opts.fenceEncryption === true);
  } finally {
    release();
    if (localTails.get(memoryId) === tail) localTails.delete(memoryId);
  }
}

async function withPostgresMirrorCheckoutLock<T>(
  memoryId: string,
  work: () => Promise<T>,
  fenceEncryption: boolean,
): Promise<T> {
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  // #31: while the guarded work runs, a lost lock connection aborts the hold:
  // kill every git child, wait for each to close, then settle the operation
  // with MIRROR_LOCK_LOST. Nothing returns from a hold that lost its lock.
  const scope = newMirrorLockScope();
  let working = false;
  let lost = false;
  let aborted: Promise<void> = Promise.resolve();
  let rejectLost!: (error: MirrorLockLostError) => void;
  const lostSignal = new Promise<never>((_, reject) => { rejectLost = reject; });
  lostSignal.catch(() => {});
  // Any loss of the session after it connected ends the hold, whether or not work has started: a hold that lost its lock
  // refuses to start work, and the unlock of a dead session is skipped.
  const onLoss = (): void => {
    if (lost) return;
    lost = true;
    aborted = abortMirrorLockScope(scope);
    if (working) void aborted.then(() => rejectLost(new MirrorLockLostError()));
  };
  // pg emits an idle-connection error if the database disappears while Git is
  // running. Log it instead of letting an uncaught EventEmitter error kill the
  // process. Reconciliation of an obligation after a lost lock is tracked by #430.
  client.on('error', (error) => {
    console.error('[git-mirror] Checkout lock connection lost:', error);
    onLoss();
  });
  client.on('end', onLoss);
  /**
   * Run the work under this hold's scope. A hold that lost its lock settles ONLY with MIRROR_LOCK_LOST, never with the
   * work's result or with the failure a killed git child produced, and only after every git child has exited. This bounds the
   * git children: the work's own non-git steps already in flight are not stopped, and their result is discarded.
   */
  const guarded = async <R>(run: () => Promise<R>): Promise<R> => {
    if (lost) { await aborted; throw new MirrorLockLostError(); }
    working = true;
    const running = runInMirrorLockScope(scope, run).then((value) => ({ value }), (error: unknown) => ({ error }));
    let outcome: { value: R } | { error: unknown };
    try { outcome = await Promise.race([running, lostSignal]); } finally { working = false; }
    if (lost) { await aborted; throw new MirrorLockLostError(); }
    if ('error' in outcome) throw outcome.error;
    return outcome.value;
  };
  await client.connect();
  const key = mirrorCheckoutLockKey(memoryId);
  let locked = false;
  try {
    // #7100: each statement counted in the enclosing pass or request by a fixed label, never by its SQL, key or memory id.
    await countRawStatement('mirrorCheckoutLock', 'lock', () => client.query('SELECT pg_advisory_lock($1::bigint)', [key]));
    locked = true;
    if (!fenceEncryption) return await guarded(work);
    // R206: hold a KEY SHARE row lock on the Memory for the WHOLE operation.
    // Every encryption flip takes the row FOR UPDATE (encryptMemory, the
    // anonymous promotion), which conflicts with it, so a conversion either
    // commits before this check (typed refusal) or waits until the operation —
    // snapshot, render, commit and push — has finished. KEY SHARE conflicts with
    // nothing else, so ordinary updates to the row are not delayed.
    await countRawStatement('mirrorCheckoutLock', 'begin', () => client.query('BEGIN'));
    try {
      const fence = await countRawStatement('mirrorCheckoutLock', 'fence', () => client.query<{ is_encrypted: boolean }>(
        'SELECT is_encrypted FROM memories WHERE id = $1 FOR KEY SHARE', [memoryId]));
      if (fence.rows[0]?.is_encrypted) throw new EncryptedMemoryFenceError();
      const result = await guarded(work);
      await countRawStatement('mirrorCheckoutLock', 'commit', () => client.query('COMMIT'));
      return result;
    } catch (error) {
      await countRawStatement('mirrorCheckoutLock', 'rollback', () => client.query('ROLLBACK')).catch(() => {});
      throw error;
    }
  } finally {
    try {
      if (locked && !lost) await countRawStatement('mirrorCheckoutLock', 'unlock', () => client.query('SELECT pg_advisory_unlock($1::bigint)', [key]));
    } finally {
      // A lost session may refuse to end cleanly; the settled error is MIRROR_LOCK_LOST.
      await client.end().catch((error) => { if (!lost) throw error; });
    }
  }
}
