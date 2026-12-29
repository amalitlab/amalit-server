/** #4098: deterministic assertions on the commit-safe forward feed; negative interleaving pins deliberately do NOT use this. */
import { vi } from 'vitest';
import type { PrismaClient } from '../../generated/prisma/index.js';
import { thisDatabaseEventHorizon } from '../integrations/db/eventHorizon.js';

/**
 * #4316 item 3: a file whose tests wait on the horizon sets its own 60 s timeout by calling this, replacing the
 * import side effect this module used to have (a top-level `vi.setConfig` on every importer). Another transaction of
 * the test's database (or one not proven to be elsewhere, #8569) can briefly delay an otherwise committed fixture, so
 * waiting can legitimately outgrow the default 5 s. 60 s covers a settle's 20 s budget twice (#5165).
 *
 * #8569 retired the #6101 horizon gate (an instance-wide advisory lock a horizon file held shared and a known long
 * transaction held exclusive): the horizon is now this database's (`thisDatabaseEventHorizon`), so a long transaction
 * in another worker's or another run's database no longer holds it, and the gate protected nothing while its
 * exclusive waits ran out on other runs' horizon files. A pin in resolvers.teamEventHorizonPerDatabase8569.test.ts
 * keeps it from coming back.
 */
export function useTeamEventHorizonTimeout(): void {
  vi.setConfig({ testTimeout: 60_000 });
}

/**
 * Wait budget for one settle. Since #8569 the horizon is this database's (`thisDatabaseEventHorizon`): a transaction proven
 * to be in another worker's or another run's database no longer holds it; one in this database, or unknown, still does.
 */
export const TEAM_EVENT_HORIZON_WAIT_MS = 20_000;
const POLL_MS = 50;
/**
 * #5165: on a timeout, name the holders (test output only, never a product log line). Rows come from
 * pg_stat_activity for the whole instance: since #8569 only those of this database (or unknown) can hold the horizon,
 * and `datname` says which is which. #8837: `may_hold_horizon` says it per row, by the horizon's own rule: a transaction with an
 * id whose database is this one or not known. A session of another database, or one with a snapshot and no id (an
 * autovacuum), cannot. It does not compare the id with the awaited one: a newer id does not block this wait. Those rows come
 * first, after the blockers (#6697). A holder nobody lists (a transaction that ended since, a prepared one) is not in this list.
 */
export async function describeHorizonHolders(db: Pick<PrismaClient, '$queryRaw'>, options: { limit?: number } = {}): Promise<string> {
  const limit = options.limit ?? 10;
  try {
    // #6697: a waiter's blocker may hold no xid or snapshot of its own, so the backends that block a listed one are
    // listed too. `application_name` is `t<run pid> w<slot> <test file>` (perWorkerDb); `blocked_by` is
    // pg_blocking_pids; the times say how long the transaction has been open and idle. A blocker is listed even when
    // it is idle outside a transaction (a session-level advisory lock has no xact_start), and blockers come first, so
    // the LIMIT never cuts one behind other runs' older holders.
    const rows = await db.$queryRaw<Array<Record<string, unknown>>>`
      SELECT a.pid, a.datname, a.application_name, a.state, a.wait_event_type, a.wait_event,
             a.backend_xid::text AS backend_xid, a.backend_xmin::text AS backend_xmin,
             to_char(now() - a.xact_start, 'HH24:MI:SS.MS') AS xact_age,
             a.backend_start, a.xact_start, a.state_change,
             pg_blocking_pids(a.pid) AS blocked_by,
             (a.backend_xid IS NOT NULL AND coalesce(a.datname = current_database(), true)) AS may_hold_horizon,
             left(regexp_replace(a.query, '\s+', ' ', 'g'), 200) AS query
        FROM pg_stat_activity a
       WHERE a.pid <> pg_backend_pid()
         AND ((a.xact_start IS NOT NULL AND (a.backend_xid IS NOT NULL OR a.backend_xmin IS NOT NULL))
              OR a.pid IN (SELECT unnest(pg_blocking_pids(w.pid)) FROM pg_stat_activity w))
       ORDER BY (a.pid IN (SELECT unnest(pg_blocking_pids(w.pid)) FROM pg_stat_activity w)) DESC,
                (a.backend_xid IS NOT NULL AND coalesce(a.datname = current_database(), true)) DESC,
                a.xact_start ASC NULLS LAST LIMIT ${limit}`;
    return rows.length ? JSON.stringify(rows) : 'none visible in pg_stat_activity';
  } catch (error) {
    return `holder lookup failed: ${error instanceof Error ? error.message : String(error)}`;
  }
}
/**
 * #6697: who is refused: the run (vitest main pid), the test's database, its session and its `application_name`.
 * `pid` and `application_name` are those of the pooled connection that runs this lookup, which need not be the one
 * that polled the horizon: read them as "a session of the failing test's database", not as the waiter itself.
 */
async function describeFailingSession(db: Pick<PrismaClient, '$queryRaw'>): Promise<string> {
  try {
    const [row] = await db.$queryRaw<Array<Record<string, unknown>>>`
      SELECT current_database() AS database, pg_backend_pid() AS pid, current_setting('application_name') AS application_name`;
    return JSON.stringify({ run: process.env.AMALIT_TEST_RUN_ID ?? null, ...row });
  } catch (error) {
    return JSON.stringify({ run: process.env.AMALIT_TEST_RUN_ID ?? null, lookup: `failed: ${error instanceof Error ? error.message : String(error)}` });
  }
}
export async function settleTeamEventHorizon(
  db: Pick<PrismaClient, '$queryRaw'>,
  options: { budgetMs?: number } = {},
): Promise<void> {
  await settleTeamEventHorizonAt(db, options);
}
/** #9306: `settleTeamEventHorizon` that also returns the transaction id the horizon is now past, for `raceCheckedHorizonDb`. */
export async function settleTeamEventHorizonAt(
  db: Pick<PrismaClient, '$queryRaw'>,
  options: { budgetMs?: number } = {},
): Promise<string> {
  const budgetMs = options.budgetMs ?? TEAM_EVENT_HORIZON_WAIT_MS;
  const x = await currentXid(db);
  await waitPast(db, x, Date.now() + budgetMs, budgetMs);
  return x;
}
async function currentXid(db: Pick<PrismaClient, '$queryRaw'>): Promise<string> {
  const [{ x }] = await db.$queryRaw<Array<{ x: string }>>`SELECT pg_current_xact_id()::text AS x`;
  return x;
}
/** Poll the shared horizon until it is past `x`, or fail at `deadline` naming the holders (the #5165 message). */
async function waitPast(db: Pick<PrismaClient, '$queryRaw'>, x: string, deadline: number, budgetMs: number): Promise<void> {
  for (;;) {
    const [{ done }] = await db.$queryRaw<Array<{ done: boolean }>>`
      SELECT ${thisDatabaseEventHorizon()} > ${x}::xid8 AS done`;
    if (done) return;
    if (Date.now() >= deadline) break;
    await new Promise(resolve => setTimeout(resolve, POLL_MS));
  }
  throw new Error(
    `team event horizon: an older transaction stayed open for ${Math.round(budgetMs / 1000)} seconds; holders: ${await describeHorizonHolders(db)}; failing: ${await describeFailingSession(db)}`,
  );
}
/**
 * #8569 (Victor's contract, issuecomment-8069408741): a settled forward read, checked. The horizon is this database's,
 * and it may step back between two statements: a transaction of another database that is in the read's snapshot but
 * ends before that statement looks it up in `pg_stat_activity` cannot be proven to be elsewhere, so it holds (as it
 * must). A settle followed by a read can therefore read below the settle. So: settle past `x` (a transaction id taken
 * now); record the transactions still open below `x` (each one proven to be in another database, or the settle would
 * not have passed it); run the read UNCHANGED; then, in a new snapshot, check that every recorded one is still open.
 * If one ended, the read may have been made under a lowered horizon: settle and read again, within the same 20 s
 * budget, and fail as `settleTeamEventHorizon` does when it runs out. A long transaction there that stays open does not
 * cause a re-read.
 *
 * For reads only (it may run `read` more than once), and for absence assertions too: a lowered horizon makes
 * `toEqual([])` pass without proving anything. Never for a read whose point is that a late commit is held back (the
 * two-connection interleavings read directly).
 */
export async function checkedTeamEventRead<T>(
  db: Pick<PrismaClient, '$queryRaw'>,
  read: () => Promise<T>,
  options: {
    budgetMs?: number;
    /**
     * #9306: settle and judge from this transaction id instead of a fresh one: the id an earlier `settleTeamEventHorizon`
     * returned. A fresh id is above the xid of a transaction THIS test holds open on purpose, so waiting past it never ends.
     */
    xid?: string;
    /** Called before each re-read with the recorded xids that ended during the read (the #8569 pins observe it). */
    onReRead?: (ended: string[]) => void;
  } = {},
): Promise<T> {
  const budgetMs = options.budgetMs ?? TEAM_EVENT_HORIZON_WAIT_MS;
  const x = options.xid ?? await currentXid(db);
  const deadline = Date.now() + budgetMs;
  for (;;) {
    await waitPast(db, x, deadline, budgetMs);
    const [{ open }] = await db.$queryRaw<Array<{ open: string[] }>>`
      SELECT coalesce(array_agg(t::text), '{}') AS open FROM pg_snapshot_xip(pg_current_snapshot()) t WHERE t < ${x}::xid8`;
    const result = await read();
    const [{ ended }] = await db.$queryRaw<Array<{ ended: string[] }>>`
      SELECT coalesce(array_agg(r), '{}') AS ended FROM unnest(${open}::text[]) r
       WHERE r::xid8 NOT IN (SELECT pg_snapshot_xip(pg_current_snapshot()))`;
    if (ended.length === 0) return result;
    if (Date.now() >= deadline) {
      throw new Error(
        `team event horizon: other databases' transactions kept ending during the read for ${Math.round(budgetMs / 1000)} seconds; failing: ${await describeFailingSession(db)}`,
      );
    }
    options.onReRead?.(ended);
  }
}
/** #9367: the text that marks a statement as a horizon statement: `thisDatabaseEventHorizon()` always contains it. */
export const HORIZON_STATEMENT_KEY = 'pg_snapshot_xmax';
/** #9367: the repeat's budget when the statement runs on a transaction client (Prisma's interactive-transaction timeout is 5 s). */
export const VIA_CLIENT_REPEAT_BUDGET_MS = 4_000;
/**
 * #9367: whether the values of a tagged `$queryRaw` call include a horizon fragment: a nested `Prisma.sql` value (it is a value of the
 * tagged template; `Prisma.Sql` is not a runtime class to test with) whose text holds {@link HORIZON_STATEMENT_KEY}. The one detection
 * `raceCheckedHorizonDb` uses, and the one its stand-in test uses.
 */
export function embedsEventHorizon(values: readonly unknown[]): boolean {
  return values.some(v => typeof (v as { sql?: unknown } | null)?.sql === 'string' && (v as { sql: string }).sql.includes(HORIZON_STATEMENT_KEY));
}
/**
 * #9306: a client whose horizon statements (a forward read, the #4316 lag probe: any raw statement that embeds
 * `thisDatabaseEventHorizon()`) are run as a `checkedTeamEventRead`. The product statement is NOT race-free in a test
 * cluster (#8569): a transaction of another database that is in the statement's snapshot and ends before the
 * statement looks it up in `pg_stat_activity` cannot be proven elsewhere, so it holds the horizon for that one
 * statement, though a settle just passed it. In a loaded parallel run that is rare (about 1 in 15 runs of the
 * #4316 file under load) and it surfaces as whichever test reads next: a served row missing, a lag line on a caught-up
 * App, or a probe fault (the lowered horizon reaches back to a 58-day-old fixture row whose age overflows the probe's
 * `::int`). Routing the statement through the checked read repeats it when such a transaction ended during it.
 * `settledAt` is the id the test's last settle returned: the check judges from it, so a transaction the test holds open
 * on purpose (opened after the settle, hence above it) does not stall the wait, and a test that has not settled yet is
 * not wrapped. Every other statement passes through untouched, and the checked read's own statements use `base`.
 * `via` is the client the statement itself runs on when that is not `base`: a transaction client of the same database. The repeat then
 * runs inside that interactive transaction, whose Prisma timeout is 5 s by default, so the repeat's own budget is
 * {@link VIA_CLIENT_REPEAT_BUDGET_MS} (4 s), not the 20 s of a settle. It bounds the whole checked read (its waits for the horizon and its
 * repeats), counted from the statement's start, not from the transaction's: it fails as `checkedTeamEventRead` does when it runs out, and
 * a transaction that was already old at the statement can still time out first. Test-side only: the product statement is unchanged.
 */
export function raceCheckedHorizonDb<T extends Pick<PrismaClient, '$queryRaw'>>(base: T, settledAt: () => string | undefined): T;
export function raceCheckedHorizonDb<T extends Pick<PrismaClient, '$queryRaw'>>(
  base: Pick<PrismaClient, '$queryRaw'>,
  settledAt: () => string | undefined,
  via: T,
): T;
export function raceCheckedHorizonDb(
  base: Pick<PrismaClient, '$queryRaw'>,
  settledAt: () => string | undefined,
  via: Pick<PrismaClient, '$queryRaw'> = base,
): Pick<PrismaClient, '$queryRaw'> {
  const checked: Pick<PrismaClient, '$queryRaw'> = Object.create(via);
  const real = via.$queryRaw.bind(via) as unknown as (...args: unknown[]) => Promise<unknown>;
  const repeatBudgetMs = via === base ? undefined : VIA_CLIENT_REPEAT_BUDGET_MS;
  // defineProperty, not assignment: the Prisma client is a Proxy, and an assignment on an object derived from it can
  // reach its `set` trap and replace `$queryRaw` on the client itself (every statement, `base`'s own included).
  Object.defineProperty(checked, '$queryRaw', { configurable: true, writable: true, value: (...args: unknown[]) => {
    const values = args.slice(1);
    const xid = embedsEventHorizon(values) ? settledAt() : undefined;
    if (xid === undefined) return real(...args);
    // A statement that REJECTS under a lowered horizon (the lag probe's `::int` on a fixture row's age) must reach the
    // ended-check too, or the race shows as a fault: its rejection is carried out of the read and thrown after the check.
    type Outcome = { value: unknown } | { error: unknown };
    return checkedTeamEventRead<Outcome>(
      base,
      () => real(...args).then((value): Outcome => ({ value }), (error): Outcome => ({ error })),
      { xid, budgetMs: repeatBudgetMs },
    ).then(outcome => {
      if ('error' in outcome) throw outcome.error;
      return outcome.value;
    });
  } });
  return checked;
}
/** Preserve the real resolvers/gates; a forward read is a checked read (#8569), a newest-first read is direct. */
export function settledTeamEventQueries<T extends Record<string, any>>(queries: T, db: Pick<PrismaClient, '$queryRaw'>): T {
  const wrapped = { ...queries };
  for (const name of ['agentTeamEvents', 'agentTeamEventsPage']) {
    const read = queries[name];
    if (typeof read !== 'function') continue;
    (wrapped as Record<string, any>)[name] = async (...args: any[]) =>
      args[1]?.newestFirst !== true ? checkedTeamEventRead(db, () => read(...args)) : read(...args);
  }
  return wrapped;
}
