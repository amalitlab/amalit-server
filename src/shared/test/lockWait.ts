/**
 * A deterministic barrier for race tests: resolve once `n` other backends in
 * THIS database are blocked on a lock (row or advisory). It proves the
 * competing transaction is actually waiting, rather than assuming it from a
 * sleep. Each vitest worker has its own database clone, so the count is this
 * test's alone.
 */
import type { PrismaClient } from '../../generated/prisma/index.js';

export async function waitForLockWaiters(db: PrismaClient, n = 1, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const [{ waiting }] = await db.$queryRaw<Array<{ waiting: number }>>`
      SELECT count(*)::int AS waiting FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`;
    if (waiting >= n) return;
    if (Date.now() > deadline) throw new Error(`waitForLockWaiters: no backend blocked on a lock within ${timeoutMs}ms`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** A backend of THIS database waiting on a lock: what it runs, its lock wait event, and the pids `pg_blocking_pids` names. */
export interface LockWaiter { pid: number; query: string; waitEvent: string | null; blockers: number[] }

/**
 * What the waits-for helpers read with: the Prisma client (or a transaction client), or a raw `pg` client or pool. A read
 * inside a transaction (the holder's own, say) is snapshotted: Postgres collects `pg_stat_activity`'s backend list, with each
 * row's `query` and `state`, at the transaction's first read and shows that until the transaction ends (only the wait event is
 * read live). So every read here first drops that snapshot ({@link clearActivitySnapshot}).
 */
export type LockWaitReader = Pick<PrismaClient, '$queryRaw'> | { query(text: string): Promise<{ rows: unknown[] }> };

/**
 * #8213: `pg_stat_clear_snapshot()`, so the next `pg_stat_activity` read in this transaction sees the backends as they are now,
 * not as they were at the transaction's first read. Outside a transaction it is a no-op. Its own statement: inside one
 * statement Postgres does not order it before the read.
 */
async function clearActivitySnapshot(db: LockWaitReader): Promise<void> {
  if ('$queryRaw' in db) await db.$queryRaw`SELECT pg_stat_clear_snapshot()::text`;
  else await db.query('SELECT pg_stat_clear_snapshot()::text');
}

async function readLockWaiters(db: LockWaitReader): Promise<LockWaiter[]> {
  type Row = { pid: number; query: string | null; wait_event: string | null; blockers: number[] };
  await clearActivitySnapshot(db);
  const rows = '$queryRaw' in db
    ? await db.$queryRaw<Row[]>`
        SELECT pid, query, wait_event, pg_blocking_pids(pid) AS blockers FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`
    : (await db.query(`
        SELECT pid, query, wait_event, pg_blocking_pids(pid) AS blockers FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`)).rows as Row[];
  return rows.map((r) => ({ pid: Number(r.pid), query: r.query ?? '', waitEvent: r.wait_event, blockers: r.blockers.map(Number) }));
}

/**
 * #8117 (#8085): the waits-for closure from `holderPid` over one snapshot of lock waiters: every waiter that `holderPid`
 * blocks, directly or through other waiters. Pure, so a test can pin it on rows it builds.
 */
export function waitersBehindIn(waiters: readonly LockWaiter[], holderPid: number): Map<number, LockWaiter> {
  const behind = new Map<number, LockWaiter>();
  const reached = new Set([holderPid]);
  for (let grew = true; grew;) {
    grew = false;
    for (const w of waiters) {
      if (reached.has(w.pid) || !w.blockers.some((b) => reached.has(b))) continue;
      reached.add(w.pid);
      behind.set(w.pid, w);
      grew = true;
    }
  }
  return behind;
}

/**
 * #8117 (#8085): every backend of THIS database that waits behind `holderPid`, directly or queued behind another waiter.
 *
 * Never ask only whether the holder is in `pg_blocking_pids(pid)`: that is one hop. Postgres queues a second waiter on a held row behind the
 * FIRST waiter, not behind the holder. The first takes the row's tuple lock and waits on the holder's transaction id; every
 * later one waits on that tuple lock (`wait_event = 'tuple'`), and `pg_blocking_pids` then names the first waiter only. Any
 * statement that gets in line first (a foreign-key check's `FOR KEY SHARE`, another door, an after-commit write) hides every
 * later waiter from a one-hop check, and a test polling for one then times out under load
 * (`hrn:node:hadronmemory.com:hadron-server:findings:pg-blocking-pids-one-hop-misses-queued-waiters`). Read once, then
 * take the closure.
 *
 * A caller that pairs this read with a second one (`pg_locks` for an exact advisory key, say) reads two snapshots, not one
 * atomic view: a backend can start or stop waiting between them. That can go wrong in two ways.
 * - A false negative: the second read misses what the first saw. Inside a retrying poll it costs one more round.
 * - A false match (#8219): each read matches, but the two facts never held at the same moment. That is excluded only when
 *   the HOLDER keeps the key from before the first read until after the second. A wait on a key whose holder still holds
 *   it ends only by the holder releasing it or by the waiter's statement failing (a lock or statement timeout, or the
 *   deadlock detector picking it), and that failure reaches the test as an error. So while the holder holds the key, a
 *   waiter seen on it is still on it at the later read, and a waiter on a key the holder holds waits behind the holder at
 *   that same moment. Both reads then describe one instant: the later read's.
 *
 * The sites that pair the two reads all have that shape. The holder is a transaction the test itself parks, holding the
 * key, and it releases only after the check returns:
 * - `waitForMemoryKey` in `resolvers.searchReplaceGovernance1213` and `resolvers.governanceMemory1213`. It also re-proves
 *   the holder still holds the key after both reads (`expectHoldsMemoryKey`).
 * - The restore pin in `governanceMemory1213`. `owner` is held until `release.resolve()` in its `finally`.
 * - `nodeLockCompatibility2054`. A is parked at `pauseOn` and released in the `finally`.
 * - `resolvers.attestationSeams3437`. The create is parked at the admission seam until the check returns.
 * - `resolvers.searchReplace`. The bulk write is parked by `pauseBulkAfterWriting` until `paused.release()`.
 * - `blockedBehind` in `races2170`. `first` is held at its fence until `race` releases it.
 * The `restoreUnretire` pair is not such a pair: its `pg_locks` read is a precondition (B holds its insert), and the
 * closure read alone decides the wait. A new pair whose holder can release between the reads must not rely on this: read
 * the lock identity and the waits-for edge in one statement instead.
 */
export async function lockWaitersBehind(db: LockWaitReader, holderPid: number): Promise<Map<number, LockWaiter>> {
  return waitersBehindIn(await readLockWaiters(db), Number(holderPid));
}

/** #8117: whether `waiterPid` waits behind `holderPid`, directly or queued behind other waiters ({@link lockWaitersBehind}). */
export async function isWaitingBehind(db: LockWaitReader, holderPid: number, waiterPid: number): Promise<boolean> {
  return (await lockWaitersBehind(db, holderPid)).has(Number(waiterPid));
}

/**
 * #8575: the pid of the backend `db` runs on, for a lock barrier's holder to hand to {@link waitForLockWaitersBlockedBy}.
 * Call it inside the holder's own transaction (a Prisma interactive transaction pins one connection) or on the one `pg`
 * client that holds the lock; on a pool or the plain Prisma client it names whichever connection answers. Resolve the
 * holder's `holding` promise WITH the result, so a caller that forgets to await `holding` has no pid at all and fails
 * where it reads it, rather than waiting behind a placeholder `0`.
 */
export async function backendPid(db: LockWaitReader): Promise<number> {
  const rows = '$queryRaw' in db
    ? await db.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid()::int AS pid`
    : ((await db.query('SELECT pg_backend_pid()::int AS pid')).rows as Array<{ pid: number }>);
  if (rows.length !== 1 || typeof rows[0].pid !== 'number') throw new Error('backendPid: pg_backend_pid() did not answer one pid');
  return rows[0].pid;
}

/**
 * #4940: resolve once `n` backends in THIS database wait behind the backend `blockerPid`. Use it when a pin must know ITS
 * competitor is waiting on ITS holder: an unrelated waiter, in this database or any other, cannot satisfy it. `blockerPid`
 * is the holder's `SELECT pg_backend_pid()`, read inside its own transaction (a Prisma interactive transaction pins one
 * connection). #8117: "behind" is the waits-for closure ({@link lockWaitersBehind}), so a waiter queued behind another
 * waiter on the same row counts.
 */
export async function waitForLockWaitersBlockedBy(
  db: LockWaitReader,
  blockerPid: number,
  n = 1,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const waiters = await readLockWaiters(db);
    const behind = waitersBehindIn(waiters, Number(blockerPid));
    if (behind.size >= n) return;
    if (Date.now() > deadline) {
      // The same read the count came from, so the message shows what the decision saw.
      throw new Error(`waitForLockWaitersBlockedBy: ${behind.size} of ${n} backend(s) blocked behind pid ${blockerPid} within ${timeoutMs}ms; lock waiters: ${JSON.stringify(waiters)}`);
    }
    await new Promise((r) => setTimeout(r, 5));
  }
}

/**
 * #8117: poll (bounded) until `waiterPid` waits behind `holderPid` ({@link isWaitingBehind}); resolve true when it does,
 * false at the deadline. `waiterPid` may be read late (a function), for a waiter whose pid is only known once it started.
 */
export async function waitUntilWaitingBehind(
  db: LockWaitReader,
  holderPid: number,
  waiterPid: number | (() => number),
  timeoutMs = 10_000,
  intervalMs = 10,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const pid = typeof waiterPid === 'function' ? waiterPid() : waiterPid;
    if (pid && (await isWaitingBehind(db, holderPid, pid))) return true;
    if (Date.now() > deadline) return false;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

/**
 * The typed barrier: resolve once `n` backends in THIS database hold an
 * ungranted lock of `locktype`. Use it when a race stages waits of different
 * kinds in sequence, so an earlier row-lock waiter cannot satisfy a later
 * advisory wait.
 *
 * Scoped by the waiting backend's database, not `pg_locks.database`: that
 * column is NULL for `transactionid` locks, so filtering on it let another
 * vitest worker's row-lock wait (its own database clone) satisfy this count
 * before the test's own blocked write existed (#1470).
 */
export async function waitForLockWaitersOfType(
  db: PrismaClient,
  locktype: 'advisory' | 'transactionid',
  n = 1,
  timeoutMs = 10_000,
  signal?: AbortSignal,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    // #5725: a caller that has given up (a race fixture past its deadline) stops the poll here.
    if (signal?.aborted) throw new Error(`waitForLockWaitersOfType: aborted while waiting for ${n} ${locktype} lock waiter(s)`);
    const [{ waiting }] = await db.$queryRaw<Array<{ waiting: number }>>`
      SELECT count(*)::int AS waiting FROM pg_locks
      WHERE locktype = ${locktype}
        AND NOT granted
        AND pid IN (SELECT pid FROM pg_stat_activity WHERE datname = current_database())`;
    if (waiting >= n) return;
    if (Date.now() > deadline) {
      throw new Error(`waitForLockWaitersOfType: timed out waiting for ${n} ${locktype} lock waiter(s)`);
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** One backend's row from {@link describeLockHolders}. */
export interface LockHolderRow {
  pid: number;
  state: string | null;
  wait_event_type: string | null;
  wait_event: string | null;
  locktype: string;
  relation: string | null;
  mode: string;
  granted: boolean;
  query: string | null;
}

/** What {@link describeLockHolders} read: at most {@link HOLDER_ROW_CAP} rows, and whether more existed. */
export interface LockHolders { rows: LockHolderRow[]; truncated: boolean }
export const HOLDER_ROW_CAP = 40;

/**
 * #3272: who else holds or awaits a lock in THIS database right now, for a NOWAIT probe that just failed. Reads `pg_locks` joined
 * to `pg_stat_activity` (pid, state, wait event, lock type, relation, mode, granted, the backend's last query).
 *
 * Which rows: every backend's locks ON `relation` (the rows that name the holder of the probed table), then, after them, the
 * transactionid, advisory and tuple locks of every backend (a row lock shows as a tuple or transactionid lock, which carries no
 * relation of its own). The relation rows sort FIRST, so a busy database's unrelated lockers cannot push the holder out of the
 * cap; the cap is {@link HOLDER_ROW_CAP}, and `truncated` says when more rows existed. The capture is meant to run on a SEPARATE
 * connection, so its own backend holds none of these (the probing connection's own locks are reported like any other's).
 * It reports; it decides nothing.
 */
export async function describeLockHolders(
  db: Pick<PrismaClient, '$queryRaw'>,
  relation: string,
): Promise<LockHolders> {
  const rows = await db.$queryRaw<LockHolderRow[]>`
    SELECT l.pid, a.state, a.wait_event_type, a.wait_event, l.locktype, l.relation::regclass::text AS relation,
           l.mode, l.granted, left(a.query, 300) AS query
    FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
    WHERE a.datname = current_database()
      AND (l.relation = ${relation}::regclass OR l.locktype IN ('transactionid', 'advisory', 'tuple'))
    ORDER BY (l.relation = ${relation}::regclass) DESC NULLS LAST, l.pid, l.locktype
    LIMIT ${HOLDER_ROW_CAP + 1}`;
  return { rows: rows.slice(0, HOLDER_ROW_CAP), truncated: rows.length > HOLDER_ROW_CAP };
}

const isLockNotAvailable = (e: unknown): boolean => {
  const meta = (e as { meta?: { code?: unknown } } | null)?.meta;
  return meta?.code === '55P03' || /\b55P03\b|could not obtain lock/.test(String((e as { message?: unknown } | null)?.message ?? ''));
};

/**
 * #3272: run a NOWAIT probe; if it fails with 55P03 (lock not available), capture the holders on a SEPARATE connection and rethrow
 * with them in the message and the original error as `cause`. Any other error is rethrown untouched, a probe that succeeds returns
 * its value and reads nothing extra, and a capture that itself fails never hides the original (the message says so). No retry, no
 * budget change: the helper reports, it does not classify the failure.
 */
export async function withLockHolders<T>(
  db: Pick<PrismaClient, '$queryRaw'>,
  relation: string,
  probe: () => Promise<T>,
): Promise<T> {
  try {
    return await probe();
  } catch (err) {
    if (!isLockNotAvailable(err)) throw err;
    let holders: string;
    try {
      const found = await describeLockHolders(db, relation);
      holders = JSON.stringify(found.rows, null, 1) + (found.truncated ? `\n(truncated: more than ${HOLDER_ROW_CAP} rows; relation rows first)` : '');
    } catch (captureErr) {
      holders = `(capture failed: ${String((captureErr as Error)?.message ?? captureErr)})`;
    }
    throw new Error(`${(err as Error).message}\nlock holders on ${relation} at the failure (#3272):\n${holders}`, { cause: err });
  }
}

/**
 * #4676 F7: the advisory-key observers the node-lock tests share. A one-argument key (`pg_advisory_xact_lock(bigint)`, the memory
 * structure lock) shows in `pg_locks` as `objsubid = 1` with the signed 32-bit key split into `classid` (the sign bits) and `objid`;
 * a two-argument key (`pg_advisory_xact_lock(int, int)`, a memory's path locks) as `objsubid = 2`, `classid` the first argument,
 * `objid` the second. Each reads the backend by its exact pid, so a hit is attributed to that backend and no other.
 */
export function advisoryKeyParts(key: number): { classid: number; objid: number } {
  return { classid: key < 0 ? 4_294_967_295 : 0, objid: key >>> 0 };
}

/** True when `pid` waits (not granted) on the one-argument advisory `key`. */
export async function waitingOnAdvisoryKey(db: LockWaitReader, pid: number, key: number): Promise<boolean> {
  const { classid, objid } = advisoryKeyParts(key);
  const sql = `SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
    AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
    AND pid = ${Number(pid)} AND classid = ${classid}::bigint::oid AND objid = ${objid}::bigint::oid AND objsubid = 1) AS hit`;
  return readHit(db, sql);
}

/** True when `pid` holds (granted) the one-argument advisory `key`. */
export async function holdsAdvisoryKey(db: LockWaitReader, pid: number, key: number): Promise<boolean> {
  const { classid, objid } = advisoryKeyParts(key);
  const sql = `SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted
    AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
    AND pid = ${Number(pid)} AND classid = ${classid}::bigint::oid AND objid = ${objid}::bigint::oid AND objsubid = 1) AS hit`;
  return readHit(db, sql);
}

/** True when `pid` waits on a two-argument advisory key `(first, second)` for any `second` in `seconds`. */
export async function waitingOnPathKey(db: LockWaitReader, pid: number, first: number, seconds: readonly number[]): Promise<boolean> {
  if (seconds.length === 0) return false; // `objid IN ()` is not valid SQL, and nothing can match an empty list
  const list = seconds.map((s) => `${s >>> 0}::bigint::oid`).join(', ');
  const sql = `SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
    AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
    AND pid = ${Number(pid)} AND classid = ${first >>> 0}::bigint::oid AND objid IN (${list}) AND objsubid = 2) AS hit`;
  return readHit(db, sql);
}

/** True when `pid` holds the two-argument advisory key `(first, second)`. */
export async function holdsPathKey(db: LockWaitReader, pid: number, first: number, second: number): Promise<boolean> {
  const sql = `SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted
    AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
    AND pid = ${Number(pid)} AND classid = ${first >>> 0}::bigint::oid AND objid = ${second >>> 0}::bigint::oid AND objsubid = 2) AS hit`;
  return readHit(db, sql);
}

/**
 * Runs one `SELECT … AS hit` and reads the boolean. The statements above are built with `Number(pid)` and `>>> 0` integers only, never a
 * caller string, which is why the unsafe raw form is safe here.
 */
type UnsafeReader = { $queryRawUnsafe<T>(query: string): Promise<T> };
const isPrismaReader = (db: LockWaitReader): db is LockWaitReader & UnsafeReader => '$queryRawUnsafe' in db;

async function readHit(db: LockWaitReader, sql: string): Promise<boolean> {
  if (isPrismaReader(db)) return (await db.$queryRawUnsafe<Array<{ hit: boolean }>>(sql))[0]!.hit;
  return ((await (db as Exclude<LockWaitReader, Pick<PrismaClient, '$queryRaw'>>).query(sql)).rows as Array<{ hit: boolean }>)[0]!.hit;
}
