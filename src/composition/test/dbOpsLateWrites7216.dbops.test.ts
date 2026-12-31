/**
 * hadron-server#7216 — a request's count includes the work it starts without awaiting, however late that work finishes.
 *
 * An operation counts in the request's work scope when it FINISHES (`recordDbOperation` in the `finally` of the client's
 * `$allOperations`). Four writes on the measured requests are started and not awaited: the credential path's `lastUsedAt`
 * stamp on the user or App key (every request), the usage-event insert (node reads) and `DueWakes`' wake-ceiling sweep and
 * wake-budget alarm. They are the only commits in
 * otherwise read-only requests, so on a slow runner they are what finishes last, and `ask` used to read the count once it had
 * stood still for 150 ms: a commit slower than that was missed, and one of three asks came out one or two low (the CI
 * failures of #7216: `LiveRevisions` 46, 48, 48; `AgentTeamEventsPage` 10, 9, 10). Since #7223 each of them is registered
 * with the usage-write tracker and `ask` drains it.
 *
 * Each pin makes one of those writes slow on purpose: another connection holds the lock the write needs for HOLD_MS, well past
 * any settle wait, and releases it. Before it commits, the holder proves that the write really waited on it (its backend is
 * listed by `pg_blocking_pids` of another backend), so a pin cannot pass without having tested anything. The ask must count the same as an ask without the hold. A count read on a timer misses
 * the held write; a count read after the request's own work has finished does not.
 *
 * In the db-ops workflow with the budget file (*.dbops.test.ts, `pnpm test:dbops`): it needs the same world.
 */
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { backendPid, waitForLockWaitersBlockedBy } from '../../shared/test/lockWait.js';
import { REQUESTS, ask, seedWorld, server, type Caller, type World } from './dbOpsBudget7101.fixture.js';

const SLOW_MS = 600_000;
/** Longer than any settle wait the fixture has used (150 ms), short enough to keep the file quick. */
const HOLD_MS = 1_000;
/** How long the hold waits for the write under test to queue behind it before it fails the pin (#8792). */
const WAIT_DEADLINE_MS = 30_000;

let world: World;

beforeAll(async () => { await cleanDb(db); world = await seedWorld(); }, SLOW_MS);
afterAll(async () => { await server.stop(); });

/** One step of a measured request, as the budget asks it. */
async function stepOf(request: string, caller: Caller, step: string) {
  const r = REQUESTS.find((x) => x.name === request);
  if (!r) throw new Error(`no measured request ${request}`);
  const s = (await r.steps(world, caller, 0)).find((x) => x.name === step);
  if (!s) throw new Error(`no step ${step} in ${request}`);
  return s;
}

/**
 * Takes `lockSql` in a transaction of its own connection and returns once it is held; the transaction commits HOLD_MS after the write
 * under test is first seen waiting behind it. `released` settles then. (Wrapped in an object: an async
 * function that returned the promise itself would be awaited through, and the lock would be gone before the ask began.)
 *
 * #8792: whether the write waited is DECIDED by a poll behind this backend's pid, with a deadline that fails loudly, not by one
 * look after a fixed sleep: on a loaded runner the ask can reach its lock later than HOLD_MS after the hold began, and a single
 * look then saw nobody. HOLD_MS is only how long the write then keeps waiting (the point of the pin: slower than any settle wait), never the
 * deciding factor. A hold that blocks nobody within the deadline still fails.
 */
async function hold(lockSql: string, params: unknown[] = []): Promise<{ released: Promise<void> }> {
  const pg = new Client({ connectionString: process.env.DATABASE_URL });
  let pid: number;
  try {
    await pg.connect();
    await pg.query('BEGIN');
    await pg.query(lockSql, params);
    pid = await backendPid(pg);
  } catch (err) {
    await pg.end().catch(() => undefined);
    throw err;
  }
  const released = (async () => {
    try {
      // The positive control: some other backend is waiting on this transaction's lock, so the write under test was held by it.
      // #8117: behind this backend directly or queued behind another waiter (the waits-for closure).
      try {
        await waitForLockWaitersBlockedBy(pg, pid, 1, WAIT_DEADLINE_MS);
      } catch (err) {
        throw new Error(`the hold blocked nobody: the write under test never waited on the lock (${(err as Error).message})`);
      }
      // The floor runs from the moment the write was first SEEN waiting, so a write that queues late still waits longer than any
      // settle wait (the pin's meaning), however long the runner took to get it there.
      await new Promise((r) => setTimeout(r, HOLD_MS));
      await pg.query('COMMIT');
    } finally {
      await pg.end().catch(() => undefined);
    }
  })();
  // A hold that fails before the ask awaits it must not surface as an unhandled rejection; the ask's `finally` awaits it.
  released.catch(() => undefined);
  return { released };
}

/** The step's count without a hold (after a warm-up ask), then with `lockSql` held while it runs: the two must agree. */
async function countsWithAndWithoutHold(request: string, caller: Caller, step: string, lockSql: string, params: () => Promise<unknown[]>, beforeAsk: () => Promise<void> = async () => undefined, arm: () => Promise<void> = async () => undefined) {
  const s = await stepOf(request, caller, step);
  const go = async () => { await beforeAsk(); return (await ask(world.keys[caller], s.query, s.variables, world.sessions[caller])).ops; };
  // #9725: a key's use is stamped only past its window, so a pin on the stamp arms it (makes the stored time stale) before each ask,
  // and before the hold is taken: the hold is the lock the armed write queues on, so the arming write itself cannot run under it.
  await arm();
  await go();
  await arm();
  const free = await go();
  await arm();
  const { released } = await hold(lockSql, await params());
  let held: number;
  try {
    held = await go();
  } finally {
    await released;
  }
  return { free, held };
}

describe('#7216 a request counts the work it does not await', () => {
  it("counts the key's lastUsedAt stamp when its commit is slow", async () => {
    const key = await db.userApiKey.findFirstOrThrow({ where: { user: { handle: 'u7101-member' } }, select: { id: true } });
    const { free, held } = await countsWithAndWithoutHold('task list', 'member', 'AgentTaskList',
      'SELECT 1 FROM user_api_keys WHERE id = $1 FOR UPDATE', async () => [key.id], undefined,
      async () => { await db.userApiKey.update({ where: { id: key.id }, data: { lastUsedAt: null } }); });
    expect(held).toBe(free);
  }, SLOW_MS);

  it("counts the App key's lastUsedAt stamp when its commit is slow", async () => {
    const key = await db.appKey.findFirstOrThrow({ where: { appId: world.appId, label: 'orca1' }, select: { id: true } });
    const { free, held } = await countsWithAndWithoutHold('delivery-batch read', 'host-key', 'DeliveryBatches',
      'SELECT 1 FROM app_keys WHERE id = $1 FOR NO KEY UPDATE', async () => [key.id], undefined,
      async () => { await db.appKey.update({ where: { id: key.id }, data: { lastUsedAt: null } }); });
    expect(held).toBe(free);
  }, SLOW_MS);

  it('counts the usage-event insert of a node read when it is slow', async () => {
    const { free, held } = await countsWithAndWithoutHold('node get (small)', 'member', 'CommentSummaries',
      'LOCK TABLE usage_events IN SHARE MODE', async () => []);
    expect(held).toBe(free);
  }, SLOW_MS);

  it("counts DueWakes' wake-ceiling sweep when it is slow", async () => {
    const { free, held } = await countsWithAndWithoutHold('wake poll', 'host-key', 'DueWakes',
      'LOCK TABLE wake_ceiling_episodes IN SHARE MODE', async () => []);
    expect(held).toBe(free);
  }, SLOW_MS);

  it("counts DueWakes' wake-budget alarm when it is slow", async () => {
    // A spent budget makes the poll withhold its wakes, and the day's one alarm is claimed apart from the notice. The claim
    // is per UTC day, and a wake reserved by an earlier poll is shown again, not withheld, so every ask starts from a day with
    // nothing claimed and nothing reserved; the hold is on the alarm's own event insert.
    const resetBudgetDay = async () => {
      await db.appWakeDay.deleteMany({ where: { appId: world.appId } });
      await db.$executeRaw`DELETE FROM app_wake_reservations WHERE app_id = ${world.appId}`;
    };
    await db.app.update({ where: { id: world.appId }, data: { wakeDailyBudget: 0 } });
    try {
      const { free, held } = await countsWithAndWithoutHold('wake poll', 'host-key', 'DueWakes',
        'LOCK TABLE agent_team_events IN SHARE MODE', async () => [],
        resetBudgetDay);
      expect(held).toBe(free);
    } finally {
      await resetBudgetDay();
      await db.app.update({ where: { id: world.appId }, data: { wakeDailyBudget: null } });
    }
  }, SLOW_MS);
});
