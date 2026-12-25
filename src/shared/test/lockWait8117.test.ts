/**
 * #8117 (#8085): the shared waits-for helpers in `lockWait.ts`. A waiter queued behind an earlier waiter on a held row waits on
 * the row's tuple lock, and `pg_blocking_pids` names that earlier waiter, not the holder; so "waits behind the holder" is the
 * waits-for closure, never one hop. The live pin stages that queue with three raw connections (holder `FOR UPDATE`, first
 * waiter `FOR KEY SHARE`, second waiter `FOR UPDATE`) and shows the one-hop view missing the second waiter while every helper
 * sees it; the pure pins fix the closure on rows built by hand.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import pg from 'pg';
import { db } from '../integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph } from './helpers.js';
import {
  type LockWaiter,
  backendPid,
  isWaitingBehind,
  lockWaitersBehind,
  waitForLockWaitersBlockedBy,
  waitUntilWaitingBehind,
  waitersBehindIn,
} from './lockWait.js';

const w = (pid: number, blockers: number[], waitEvent = 'transactionid'): LockWaiter => ({ pid, query: `q${pid}`, waitEvent, blockers });

describe('#8117 waitersBehindIn (the closure, on rows built by hand)', () => {
  it('takes every waiter reached through other waiters, in any row order, and nothing else', () => {
    // 1 holds; 2 waits on 1; 3 waits on 2 (queued on the tuple lock); 4 waits on 3; 6 waits on 5, which is not behind 1.
    const rows = [w(4, [3], 'tuple'), w(3, [2], 'tuple'), w(6, [5]), w(2, [1])];
    expect([...waitersBehindIn(rows, 1).keys()].sort((a, b) => a - b)).toEqual([2, 3, 4]);
    expect([...waitersBehindIn(rows, 5).keys()]).toEqual([6]);
  });

  it('never lists the holder itself, and a holder nobody waits on has an empty closure', () => {
    const rows = [w(2, [1]), w(1, [2])]; // a deadlock cycle, before the detector breaks it
    expect([...waitersBehindIn(rows, 1).keys()]).toEqual([2]);
    expect(waitersBehindIn([w(2, [3])], 1).size).toBe(0);
  });
});

describe('#8117 live: a waiter queued behind an earlier waiter on a held row', () => {
  let nodeId: string;
  const clients: pg.Client[] = [];

  async function connect(): Promise<{ c: pg.Client; pid: number }> {
    const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await c.connect();
    clients.push(c);
    const { rows: [{ pid }] } = await c.query<{ pid: number }>('SELECT pg_backend_pid()::int AS pid');
    return { c, pid };
  }

  /** Bounded poll until `pid` is waiting on a lock of `event`, read with no helper under test. */
  async function waitingOn(pid: number, event: string): Promise<void> {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const [row] = await db.$queryRaw<Array<{ wait_event: string | null }>>`
        SELECT wait_event FROM pg_stat_activity WHERE pid = ${pid}::int AND wait_event_type = 'Lock'`;
      if (row?.wait_event === event) return;
      if (Date.now() > deadline) throw new Error(`backend ${pid} never waited on a ${event} lock`);
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  beforeEach(async () => {
    await cleanDb(db);
    const { graph } = await createDbOrgAndGraph(db, { orgName: 'lock8117', graphName: 'lockmem8117' });
    nodeId = (await db.node.create({ data: { memoryId: graph.id, loc: 'probe:row', name: 'row', nodeType: 'record', content: 'x' } as never })).id;
  });

  afterEach(async () => {
    // Ending the holder's connection first releases the queue; then the waiters end.
    await Promise.allSettled(clients.splice(0).map((c) => c.end()));
  });

  it('the one-hop view misses the second waiter; every helper finds it behind the holder', async () => {
    const holder = await connect();
    const first = await connect();
    const second = await connect();
    const stranger = await connect(); // holds nothing anyone waits on: the control

    await holder.c.query('BEGIN');
    await holder.c.query('SELECT id FROM nodes WHERE id = $1 FOR UPDATE', [nodeId]);
    await first.c.query('BEGIN');
    const firstWait = first.c.query('SELECT id FROM nodes WHERE id = $1 FOR KEY SHARE', [nodeId]).catch(() => undefined);
    await waitingOn(first.pid, 'transactionid');
    await second.c.query('BEGIN');
    const secondWait = second.c.query('SELECT id FROM nodes WHERE id = $1 FOR UPDATE', [nodeId]).catch(() => undefined);
    await waitingOn(second.pid, 'tuple');

    // The one-hop view: the holder blocks the first waiter only; the second waiter is blocked by the first.
    const [{ blockers }] = await db.$queryRaw<Array<{ blockers: number[] }>>`SELECT pg_blocking_pids(${second.pid}::int) AS blockers`;
    expect(blockers).toEqual([first.pid]);
    expect(blockers).not.toContain(holder.pid);

    // The closure, read through Prisma and through a raw pg client.
    const behind = await lockWaitersBehind(db, holder.pid);
    expect([...behind.keys()].sort((a, b) => a - b)).toEqual([first.pid, second.pid].sort((a, b) => a - b));
    expect(behind.get(second.pid)).toMatchObject({ waitEvent: 'tuple', blockers: [first.pid] });
    expect([...(await lockWaitersBehind(stranger.c, holder.pid)).keys()].sort((a, b) => a - b)).toEqual([first.pid, second.pid].sort((a, b) => a - b));
    expect(await isWaitingBehind(db, holder.pid, second.pid)).toBe(true);
    expect(await waitUntilWaitingBehind(db, holder.pid, () => second.pid, 1_000)).toBe(true);
    await expect(waitForLockWaitersBlockedBy(db, holder.pid, 2, 1_000)).resolves.toBeUndefined();

    // Control: nothing waits behind the stranger, so no helper is satisfied by it.
    expect(await isWaitingBehind(db, stranger.pid, second.pid)).toBe(false);
    expect(await waitUntilWaitingBehind(db, stranger.pid, second.pid, 100)).toBe(false);
    await expect(waitForLockWaitersBlockedBy(db, stranger.pid, 1, 100)).rejects.toThrow(/0 of 1 backend\(s\) blocked behind pid/);
    // And the queue counts no more waiters than it has.
    await expect(waitForLockWaitersBlockedBy(db, holder.pid, 3, 100)).rejects.toThrow(/2 of 3/);

    await holder.c.query('ROLLBACK');
    await firstWait;
    await first.c.query('ROLLBACK');
    await secondWait;
    await second.c.query('ROLLBACK');
  }, 30_000);
});

/**
 * #8213 BLIND P2-1: Postgres collects `pg_stat_activity`'s backend list (and each row's `query`, `state`)
 * once per transaction, at its first read, and shows it until the transaction ends or `pg_stat_clear_snapshot()` runs; only the
 * wait event is read live. So a backend that connects after the first read is missing from every later read in that transaction. A helper polling through the holder's own transaction (a Prisma transaction
 * client, or a raw client after BEGIN) must still see a waiter that started after its first poll.
 */
describe('#8213 a poll inside a transaction sees a waiter that started after its first read', () => {
  let nodeId: string;
  const clients: pg.Client[] = [];

  async function connect(): Promise<{ c: pg.Client; pid: number }> {
    const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await c.connect();
    clients.push(c);
    const { rows: [{ pid }] } = await c.query<{ pid: number }>('SELECT pg_backend_pid()::int AS pid');
    return { c, pid };
  }

  /** Bounded poll, outside any transaction and with no helper under test, until `pid` waits on a lock. */
  async function waiting(pid: number): Promise<void> {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const [row] = await db.$queryRaw<Array<{ p: number }>>`
        SELECT pid AS p FROM pg_stat_activity WHERE pid = ${pid}::int AND wait_event_type = 'Lock'`;
      if (row) return;
      if (Date.now() > deadline) throw new Error(`backend ${pid} never waited on a lock`);
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  beforeEach(async () => {
    await cleanDb(db);
    const { graph } = await createDbOrgAndGraph(db, { orgName: 'lock8213', graphName: 'lockmem8213' });
    nodeId = (await db.node.create({ data: { memoryId: graph.id, loc: 'probe:row', name: 'row', nodeType: 'record', content: 'x' } as never })).id;
  });

  afterEach(async () => {
    await Promise.allSettled(clients.splice(0).map((c) => c.end()));
  });

  it('through a Prisma transaction client (the holder polls in its own transaction)', async () => {
    // #8219: the waiter's query lives outside the transaction callback, so the test awaits it once the holder has ended.
    let blocked: Promise<unknown> | undefined;
    await db.$transaction(async (tx) => {
      const [{ pid: holderPid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid()::int AS pid`;
      await tx.$queryRaw`SELECT id FROM nodes WHERE id = ${nodeId} FOR UPDATE`;
      // The first read, before anyone waits: the transaction's snapshot is taken here.
      expect((await lockWaitersBehind(tx, holderPid)).size).toBe(0);
      // The waiter's backend starts only now, after that snapshot (its wait event is read live, its row is not).
      const waiter = await connect();
      blocked = waiter.c.query('SELECT id FROM nodes WHERE id = $1 FOR UPDATE', [nodeId]);
      // Handled here too, so a failed assertion below (afterEach then ends the client) leaves no unhandled rejection.
      blocked.catch(() => undefined);
      await waiting(waiter.pid);
      expect([...(await lockWaitersBehind(tx, holderPid)).keys()]).toEqual([waiter.pid]);
      expect(await isWaitingBehind(tx, holderPid, waiter.pid)).toBe(true);
      await expect(waitForLockWaitersBlockedBy(tx, holderPid, 1, 1_000)).resolves.toBeUndefined();
    }, { timeout: 20_000 });
    // The holder committed, so the waiter takes the row: its query ends, and ends without an error.
    await expect(blocked).resolves.toMatchObject({ rowCount: 1 });
  }, 30_000);

  it('through a raw pg client inside BEGIN', async () => {
    const holder = await connect();
    await holder.c.query('BEGIN');
    await holder.c.query('SELECT id FROM nodes WHERE id = $1 FOR UPDATE', [nodeId]);
    expect((await lockWaitersBehind(holder.c, holder.pid)).size).toBe(0);
    const waiter = await connect();
    const blocked = waiter.c.query('SELECT id FROM nodes WHERE id = $1 FOR UPDATE', [nodeId]).catch(() => undefined);
    await waiting(waiter.pid);
    expect(await waitUntilWaitingBehind(holder.c, holder.pid, waiter.pid, 1_000)).toBe(true);
    await holder.c.query('ROLLBACK');
    await blocked;
  }, 30_000);
});

describe('#8575 backendPid: the pid of the connection a transaction or a client runs on', () => {
  it('names the backend that holds the transaction, the same on every read inside it', async () => {
    const seen = await db.$transaction(async (tx) => {
      const first = await backendPid(tx);
      const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid()::int AS pid`;
      expect(await backendPid(tx)).toBe(first);
      return { first, pid };
    });
    expect(seen.first).toBe(seen.pid);
    expect(Number.isInteger(seen.first) && seen.first > 0).toBe(true);
  });

  it('names a raw pg client\'s backend, and two held transactions have different pids', async () => {
    const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await c.connect();
    try {
      const mine = await backendPid(c);
      const { rows: [{ pid }] } = await c.query<{ pid: number }>('SELECT pg_backend_pid()::int AS pid');
      expect(mine).toBe(pid);
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      let held!: (pid: number) => void;
      const holding = new Promise<number>((r) => { held = r; });
      const other = db.$transaction(async (tx) => { held(await backendPid(tx)); await gate; });
      const otherPid = await holding;
      release();
      await other;
      expect(otherPid).not.toBe(mine);
    } finally {
      await c.end();
    }
  });
});
