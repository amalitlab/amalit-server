/**
 * amalit-server#8569 (re-gate CHECKED T3; Victor's spec FIT, AT0.18385.1): the team-event horizon is this database's.
 *
 * `thisDatabaseEventHorizon` starts from the read's snapshot and drops only transactions PROVEN to be in another
 * database (a `pg_stat_activity` row with that `backend_xid` and another `datid`). Everything else still holds: one in
 * this database, the reader's own, and one in the snapshot that no backend shows any more (it committed between the
 * snapshot and the view: the commit race). The pins, one per condition of the gate:
 * - a holder in another database does not delay a read;
 * - a holder in the same database does, and its event is served after it commits;
 * - a transaction in the snapshot but missing from pg_stat_activity still holds (driven with a literal snapshot);
 * - it works under a role with the serve grants only;
 * - one expression: no source outside it writes the instance-wide horizon, and the standby fallback is there;
 * - the retired #6101 horizon gate does not come back (Xabat's addendum, issuecomment-8071180265);
 * - the checked read (Victor's contract, issuecomment-8069408741): an other-database transaction that ends during the
 *   read makes it read again, a long one does not.
 * #4098 and #4084 keep every assertion; their settled reads are the checked read.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { Client } from 'pg';
import { Prisma } from '../../../../../generated/prisma/index.js';
import { db } from '../../../../../shared/integrations/db/client.js';
import { thisDatabaseEventHorizon } from '../../../../../shared/integrations/db/eventHorizon.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { maintenanceUrl } from '../../../../../shared/test/dbWorkers.js';
import { suiteRoleCapabilities } from '../../../../../shared/test/roleCapabilities.js';
import { checkedTeamEventRead, settleTeamEventHorizon, useTeamEventHorizonTimeout } from '../../../../../shared/test/teamEventHorizon.js';
import type { Context } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { agentTaskQueries, type TeamEventsArgs } from './resolvers.agentTask.js';

useTeamEventHorizonTimeout(); // this file waits on the horizon (#4316: its 60 s timeout)
const caps = await suiteRoleCapabilities();

let appId: string;
let userId: string;
const T = Date.UTC(2026, 11, 25);
const context = (): Context => ({ workerCredential: null, db, userId, roles: ['READER'] }) as unknown as Context;
const event = (at: number) => db.agentTeamEvent.create({ data: { appId, type: 'task.created', createdAt: new Date(at) } });
const page = (after?: string) =>
  (agentTaskQueries.agentTeamEventsPage as (p: unknown, a: TeamEventsArgs, c: Context) => Promise<{ events: Array<{ id: string }> }>)(
    {}, { appRef: appId, after, limit: 50 } as TeamEventsArgs, context());

/** A transaction held open on its own session (another database, or this one), with its xid. */
type Holder = { xid: string; end: () => Promise<void> };
const holders: Holder[] = [];
async function hold(url: string): Promise<Holder> {
  const c = new Client({ connectionString: url });
  await c.connect();
  await c.query('BEGIN');
  const { rows } = await c.query<{ x: string }>('SELECT pg_current_xact_id()::text AS x');
  let ended = false;
  const h = { xid: rows[0].x, end: async () => { if (ended) return; ended = true; await c.query('ROLLBACK').catch(() => undefined); await c.end(); } };
  holders.push(h);
  return h;
}
/** The horizon for a literal snapshot `xmin:xmax:xip,...` (the commit-race arm needs a snapshot that is not "now"). */
async function horizonOf(xmin: string, xmax: string, xip: string[]): Promise<string> {
  const snap = Prisma.sql`${`${xmin}:${xmax}:${xip.join(',')}`}::pg_snapshot`;
  const [{ h }] = await db.$queryRaw<Array<{ h: string }>>`SELECT ${thisDatabaseEventHorizon(snap)}::text AS h`;
  return h;
}
const big = (x: string, plus: number) => (BigInt(x) + BigInt(plus)).toString();

beforeEach(async () => {
  await cleanDb(db);
  userId = (await db.user.create({ data: { email: `${generateId()}@horizon8569.test` } })).id;
  appId = (await db.app.create({ data: { ownerUserId: userId, name: 'Horizon', urn: `${generateId().toLowerCase()}:horizon` } })).id;
});
afterEach(async () => { await Promise.all(holders.splice(0).map((h) => h.end())); });

describe('#8569 the expression (literal snapshots)', () => {
  it('drops a transaction proven to be in another database', async () => {
    const other = await hold(maintenanceUrl());
    expect(await horizonOf(other.xid, big(other.xid, 1000), [other.xid])).toBe(big(other.xid, 1000)); // xmax: nothing holds
  });

  it('keeps a transaction of this database', async () => {
    const other = await hold(maintenanceUrl());
    const same = await hold(process.env.DATABASE_URL!);
    expect(await horizonOf(other.xid, big(same.xid, 1000), [other.xid, same.xid])).toBe(same.xid);
  });

  it('the commit race: a transaction in the snapshot that no backend shows any more still holds', async () => {
    const other = await hold(maintenanceUrl());
    // A transaction that has committed by now: it is in this snapshot's list but in no pg_stat_activity row.
    const [{ x: gone }] = await db.$queryRaw<Array<{ x: string }>>`SELECT pg_current_xact_id()::text AS x`;
    expect(BigInt(gone) > BigInt(other.xid)).toBe(true);
    expect(await horizonOf(other.xid, big(gone, 1000), [other.xid, gone])).toBe(gone);
  });

  it('the reader\'s own transaction holds', async () => {
    const own = await db.$transaction(async (tx) => {
      const [{ x }] = await tx.$queryRaw<Array<{ x: string }>>`SELECT pg_current_xact_id()::text AS x`;
      const snap = Prisma.sql`${`${x}:${big(x, 1000)}:`}::pg_snapshot`;
      const [{ h }] = await tx.$queryRaw<Array<{ h: string }>>`SELECT ${thisDatabaseEventHorizon(snap)}::text AS h`;
      return { x, h };
    });
    expect(own.h).toBe(own.x);
  });
});

describe('#8569 the reads', () => {
  it('a holder in another database does not delay a read: the event is served while it is open', async () => {
    await hold(maintenanceUrl());
    const e = await event(T);
    // Before #8569 this ran out: the other database's xid held it. A holder that stays open makes no re-read.
    expect((await checkedTeamEventRead(db, () => page(), { budgetMs: 5_000 })).events.map((r) => r.id)).toEqual([e.id]);
  });

  it('a holder in the same database delays a read, and its event is served after it commits, first', async () => {
    const anchor = await event(T);
    await settleTeamEventHorizon(db);
    const pg = new Client({ connectionString: process.env.DATABASE_URL });
    await pg.connect();
    let open = false;
    try {
      await pg.query('BEGIN'); open = true;
      const olderId = generateId();
      await pg.query(`INSERT INTO agent_team_events(id,app_id,type,created_at) VALUES($1,$2,'task.created',$3::timestamp)`, [olderId, appId, new Date(T + 1000).toISOString()]);
      const newer = await event(T + 2000);
      expect((await page(anchor.id)).events).toEqual([]); // the newer committed row waits behind the open one
      await pg.query('COMMIT'); open = false;
      expect((await checkedTeamEventRead(db, () => page(anchor.id))).events.map((r) => r.id)).toEqual([olderId, newer.id]);
    } finally {
      if (open) await pg.query('ROLLBACK');
      await pg.end();
    }
  });

  // #8028: creates a role (CREATEROLE or a superuser); skips, visibly, under the merge train's role.
  it.skipIf(!caps.createRole)('works under a role with the serve grants only: another database\'s holder does not hold it', async () => {
    const other = await hold(maintenanceUrl());
    // A later transaction commits, so the snapshot's xmax moves past the holder and lists it as running: only then can
    // the horizon pass it (it never passes xmax).
    await event(T);
    const role = `horizon8569_serve_${generateId().toLowerCase()}`;
    const undo = new Error('undo');
    let past: boolean | undefined;
    // The role exists only inside this transaction: roles are shared by the whole cluster.
    await expect(db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`CREATE ROLE "${role}" NOLOGIN`);
      await tx.$executeRawUnsafe(`GRANT USAGE ON SCHEMA public TO "${role}"`);
      await tx.$executeRawUnsafe(`GRANT SELECT ON agent_team_events TO "${role}"`);
      await tx.$executeRawUnsafe(`SET LOCAL ROLE "${role}"`);
      // This transaction has an xid of its own (CREATE ROLE), newer than the holder's, and the holder is in this
      // statement's snapshot as running: the horizon passes it only if the role can see that it is in another database.
      // Under other runs' churn one statement may see the horizon stepped back (a transaction that ends between its
      // snapshot and its pg_stat_activity lookup holds it, E001 BLIND P2): ask again, each statement with a new snapshot.
      // The holder stays open throughout, so a role that cannot prove it is elsewhere never sees `true`.
      for (let i = 0; i < 100 && !past; i++) {
        const [{ p }] = await tx.$queryRaw<Array<{ p: boolean }>>`SELECT ${thisDatabaseEventHorizon()} > ${other.xid}::xid8 AS p`;
        past = p;
        if (!past) await new Promise((res) => setTimeout(res, 20));
      }
      throw undo;
      // Up to 100 statements and 20 ms pauses can outlast Prisma's 5 s default under load (E001 BLIND N3).
    }, { timeout: 30_000 })).rejects.toBe(undo);
    expect(past).toBe(true);
  });
});

describe('#8569 the checked read (Victor\'s contract, item 3)', () => {
  it('a transaction in another database that ends during the read makes it read again', async () => {
    const other = await hold(maintenanceUrl());
    let runs = 0;
    const reReads: string[][] = [];
    await checkedTeamEventRead(db, async () => {
      runs += 1;
      if (runs === 1) await other.end(); // ends after the helper recorded it open, before it checks again
      return runs;
    }, { onReRead: (ended) => reReads.push(ended) });
    // Other runs' transactions may end during a read too (E001 BLIND P2): the pin is that THIS one caused a re-read.
    expect(reReads[0]).toContain(other.xid);
    expect(runs).toBeGreaterThanOrEqual(2);
  });

  it('a long one there, which stays open through the read, does not', async () => {
    const long = await hold(maintenanceUrl());
    const reReads: string[][] = [];
    await checkedTeamEventRead(db, async () => undefined, { onReRead: (ended) => reReads.push(ended) });
    // Other runs' transactions may end during a read and cause a re-read; the long one never does.
    expect(reReads.flat()).not.toContain(long.xid);
  });
});

describe('#8569 the checked read runs out as the settle does', () => {
  it('re-reads past its budget fail with their own error, never a silent last read (E001 BLIND P3)', async () => {
    // A stub client (as teamEventHorizon5165 does): the settle's wait passes at once and a recorded xid always ends during
    // the read. On the real host the first wait can itself run out with a 1 ms budget and throw the settle's error
    // instead (E001 BLIND N1 at f615a6de: 15 in 2,000 first polls), so the pin would test the host, not the contract.
    const asked: string[] = [];
    const stub = {
      $queryRaw: (async (strings: TemplateStringsArray) => {
        const sql = strings.join('?');
        asked.push(sql);
        if (/ AS x\b/.test(sql)) return [{ x: '1000' }];
        if (/ AS done\b/.test(sql)) return [{ done: true }];
        if (/ AS open\b/.test(sql)) return [{ open: ['999'] }];
        if (/ AS ended\b/.test(sql)) return [{ ended: ['999'] }];
        return [{ database: 'stub' }];
      }) as unknown as typeof db.$queryRaw,
    };
    let reads = 0;
    await expect(checkedTeamEventRead(stub, async () => { reads += 1; }, { budgetMs: 1 }))
      .rejects.toThrow(/kept ending during the read/);
    expect(reads).toBeGreaterThanOrEqual(1);
    expect(asked.filter((q) => / AS done\b/.test(q)).length).toBe(reads); // each read waited first, and each wait passed
  });
});

describe('#8569 the horizon stays an index bound (E001 BLIND P2 at f51837b5)', () => {
  it('`tx_id` compared with the horizon is an index condition, not a filter', async () => {
    // A bare CASE around the VOLATILE pg_is_in_recovery() is no constant for the planner, so `tx_id` dropped out of the
    // index condition; the scalar subquery is an InitPlan, a constant per statement. Sequential scans are off and the
    // read is ordered as the lag probe's key, so the pin reads the plan's shape, not the planner's cost choice on a small
    // table.
    const plan = await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET LOCAL enable_seqscan = off');
      await tx.$executeRawUnsafe('SET LOCAL enable_sort = off');
      const rows = await tx.$queryRaw<Array<{ 'QUERY PLAN': unknown }>>`
        EXPLAIN (FORMAT JSON) SELECT id FROM agent_team_events WHERE app_id = ${appId} AND tx_id >= ${thisDatabaseEventHorizon()}
         ORDER BY tx_id, created_at, id LIMIT 50`;
      return JSON.stringify(rows[0]['QUERY PLAN']);
    });
    // Postgres 17 names the InitPlan's output `(InitPlan 1).col1`, Postgres 16 `$0` (E001 BLIND N4); a bare CASE is a Filter.
    expect(plan, plan).toMatch(/"Index Cond":"[^"]*tx_id >= (?:\(InitPlan|\$\d)/);
  });
});

describe('#8569 one expression', () => {
  const src = join(import.meta.dirname, '..', '..', '..', '..', '..');
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) { if (name !== 'generated') walk(path); } else if (name.endsWith('.ts') && !name.endsWith('.test.ts')) files.push(path);
    }
  };
  walk(src);

  it('no source but the shared expression writes the instance-wide horizon', () => {
    const old = /pg_snapshot_xmin\s*\(\s*pg_current_snapshot\s*\(\s*\)\s*\)/;
    const shared = 'shared/integrations/db/eventHorizon.ts'; // its comment names the old form; its SQL takes `snap`
    expect(files.map((f) => relative(src, f)).filter((f) => f !== shared && old.test(readFileSync(join(src, f), 'utf8')))).toEqual([]);
    expect(files.map((f) => relative(src, f))).toContain(shared);
  });

  it('the retired #6101 horizon gate does not come back: no file names it (Xabat condition 3, issuecomment-8071180265)', () => {
    const all: string[] = [];
    const walkAll = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) { if (name !== 'generated') walkAll(path); } else if (name.endsWith('.ts')) all.push(path);
      }
    };
    walkAll(src);
    const gate = /\b(withLongTransactionGate|useTeamEventHorizonGate|acquireTeamEventHorizonGate|LONG_TRANSACTION_GATE_WAIT_MS|HORIZON_GATE_WAIT_MS)\b/;
    const self = relative(src, import.meta.filename);
    expect(all.map((f) => relative(src, f)).filter((f) => f !== self && gate.test(readFileSync(join(src, f), 'utf8')))).toEqual([]);
  });

  it('the three product reads use it', () => {
    const text = readFileSync(join(import.meta.dirname, 'resolvers.agentTask.ts'), 'utf8');
    expect(text.match(/tx_id\s*(<|>=)\s*\$\{thisDatabaseEventHorizon\(\)\}/g)).toHaveLength(3);
  });

  it('falls back to the snapshot xmin on a standby, and reads the snapshot it is given (pg_current_snapshot by default)', () => {
    const sql = thisDatabaseEventHorizon().sql;
    expect(sql).toMatch(/^\(SELECT CASE WHEN pg_is_in_recovery\(\) THEN pg_snapshot_xmin\(pg_current_snapshot\(\)\) ELSE least\(/);
    expect(sql.match(/pg_current_snapshot\(\)/g)).toHaveLength(3);
    expect(sql).not.toMatch(/backend_xmin/);
  });
});
