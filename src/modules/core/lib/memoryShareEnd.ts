/**
 * #6561 (hrn:node:hadronmemory.com:specs:cor:dmo:060:08, Decided): a memory share may carry an end time (`memory_shares.ends_at`),
 * after which the server no longer serves the grantee. The one definition of "the share is live", asked by every door that
 * honors a share, so no door reads a share row without it:
 *
 *  - a single-row door (the record gate, the access predicate's lookup, effectiveAccess) asks {@link findLiveMemoryShare}: the
 *    end time is compared with the database clock IN THE SAME STATEMENT as the lookup;
 *  - a set door (the accessible set, the shared-with-me list, the personal App key's reach, the warning's reader count) puts
 *    {@link liveShareWhere} into its `shares` filter: the instant is the database clock, read once just before the query.
 *    The share is judged at that clock read. A Prisma read waits on no row lock (MVCC), so the only gap between the read and the
 *    query is the round trip: a read that straddles the end time by that much is a read made just before it, which is allowed.
 *    A WRITE (the share mutations) is judged at the write, after its lock wait: see requireFutureShareEnd.
 *
 * Never the application clock, so every door agrees on one instant, and no job removes the row: a lapsed share stays for its
 * owner to list (marked ended), renew or delete, and admits nobody.
 */
import { Prisma, type MemoryShareRole } from '../../../generated/prisma/index.js';

type Db = { $queryRaw: <T = unknown>(query: TemplateStringsArray | Prisma.Sql, ...values: unknown[]) => Prisma.PrismaPromise<T> };

/** The database clock as a naive UTC timestamp, the shape of the timestamp(3) column. */
const DB_NOW = Prisma.sql`(clock_timestamp() AT TIME ZONE 'UTC')`;

/** `(grantee, memory)`'s share when it is live now (no end time, or one still ahead), else null. One statement, one clock. */
export async function findLiveMemoryShare(
  db: Db,
  memoryId: string,
  granteeId: string,
): Promise<{ role: MemoryShareRole } | null> {
  const rows = await db.$queryRaw<Array<{ role: MemoryShareRole }>>(Prisma.sql`
    SELECT role FROM memory_shares
    WHERE memory_id = ${memoryId} AND grantee_id = ${granteeId} AND (ends_at IS NULL OR ends_at > ${DB_NOW})`);
  return rows[0] ?? null;
}

declare const wholeLiveShares: unique symbol;
/**
 * #7726: a grantee's whole live set (every live share on a live personal memory), the only map a batch row gate may be
 * handed as `shareRoles`, since a memory with no entry is judged to have no share. Only the no-`memoryIds` form of
 * {@link findLiveMemoryShares} yields one; a map read for chosen memories is a plain `Map` and does not type-check there.
 */
export type WholeLiveShares = ReadonlyMap<string, MemoryShareRole> & { readonly [wholeLiveShares]: true };

/**
 * #6958: a grantee's live shares, read for a batch in one statement, with the end time judged in it as
 * {@link findLiveMemoryShare} judges one: memory id to role. With `memoryIds`, only those memories; without, every live
 * personal memory shared with the grantee (the candidates of a share listing). An ended share is left out here, so a batch
 * that passes this map on admits exactly what a point read of each share admits.
 */
/** The grantee's whole live set (every live share on a live personal memory): the brand is compile-time only, and says the set was read for this call. */
export async function findLiveMemoryShares(db: Db, granteeId: string): Promise<WholeLiveShares>;
/** The grantee's live shares among the given memories only: a plain map, never a `shareRoles` for a row gate. */
export async function findLiveMemoryShares(db: Db, granteeId: string, memoryIds: readonly string[]): Promise<Map<string, MemoryShareRole>>;
export async function findLiveMemoryShares(
  db: Db,
  granteeId: string,
  memoryIds?: readonly string[],
): Promise<ReadonlyMap<string, MemoryShareRole>> {
  if (memoryIds !== undefined && memoryIds.length === 0) return new Map();
  const rows = await db.$queryRaw<Array<{ memory_id: string; role: MemoryShareRole }>>(memoryIds !== undefined
    ? Prisma.sql`
      SELECT memory_id, role FROM memory_shares
      WHERE grantee_id = ${granteeId} AND memory_id IN (${Prisma.join(memoryIds)}) AND (ends_at IS NULL OR ends_at > ${DB_NOW})`
    : Prisma.sql`
      SELECT s.memory_id, s.role FROM memory_shares s JOIN memories m ON m.id = s.memory_id
      WHERE s.grantee_id = ${granteeId} AND m.class = 'personal' AND m.deleted_at IS NULL
        AND (s.ends_at IS NULL OR s.ends_at > ${DB_NOW})`);
  return new Map(rows.map((r) => [r.memory_id, r.role]));
}

/** The database's current instant, as the naive UTC `Date` a timestamp(3) column compares against. */
export async function databaseNow(db: Db): Promise<Date> {
  const rows = await db.$queryRaw<Array<{ now: Date }>>(Prisma.sql`SELECT ${DB_NOW} AS now`);
  return rows[0]!.now;
}

/** An end time that is not in the future (#6561): refused before anything is written. The code is BAD_USER_INPUT. */
export class ShareEndTimeNotInFutureError extends Error {
  constructor() {
    super('A share\'s end time must be in the future.');
    this.name = 'ShareEndTimeNotInFutureError';
  }
}

/**
 * The end time a client sent, as a `Date`. The DateTime scalar delivers an ISO STRING to a resolver (dateTimeScalar.ts), so a
 * resolver converts at its boundary: `undefined` (leave it) and `null` (clear it) pass, a `Date` passes, a string is parsed, and
 * anything unparseable is refused like a time that is not in the future (BAD_USER_INPUT), never an INTERNAL_SERVER_ERROR.
 */
export function parseShareEnd(value: unknown): Date | null | undefined {
  if (value === undefined || value === null) return value;
  const date = value instanceof Date ? value : typeof value === 'string' ? new Date(value) : new Date(Number.NaN);
  if (Number.isNaN(date.getTime())) throw new ShareEndTimeNotInFutureError();
  return date;
}

/**
 * Refuses an end time at or before the database's now. `undefined` (leave it as it is) and `null` (clear it) pass: only a
 * given instant is judged. Called by both share mutations at the write, inside their transaction after the lock wait. The time is
 * judged when the call arrives at the write: one that passes while the call runs lands as a share that has already ended, which
 * admits nobody, the same state as a write made just before the deadline (ruling on #6843, 2026-12-16).
 */
export async function requireFutureShareEnd(db: Db, endsAt: Date | null | undefined): Promise<void> {
  if (endsAt === undefined || endsAt === null) return;
  if (endsAt.getTime() <= (await databaseNow(db)).getTime()) throw new ShareEndTimeNotInFutureError();
}

/**
 * For a hot path that must not add a round trip per call: `rows` are memories read with the caller's own share row
 * (`shares: { where: { granteeId }, select: { endsAt: true } }`). Keeps those whose share has not ended. The database clock is
 * read ONLY when some share carries an end time, so a read of shares without one costs nothing extra.
 */
export async function keepLiveShared<T extends { shares: Array<{ endsAt: Date | null }> }>(db: Db, rows: T[]): Promise<T[]> {
  if (!rows.some((r) => r.shares.some((s) => s.endsAt !== null))) return rows;
  const now = (await databaseNow(db)).getTime();
  return rows.filter((r) => r.shares.some((s) => s.endsAt === null || s.endsAt.getTime() > now));
}

/**
 * The `where` for a live share, to merge into a `shares: { some: ... }` or a `memoryShare.findMany` filter. It carries no
 * grantee or memory: the caller adds its own.
 */
export async function liveShareWhere(db: Db): Promise<{ OR: Array<{ endsAt: null } | { endsAt: { gt: Date } }> }> {
  const now = await databaseNow(db);
  return { OR: [{ endsAt: null }, { endsAt: { gt: now } }] };
}
